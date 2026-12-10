// @vitest-environment node
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, expect, test, vi } from 'vitest';
import { CopilotClient } from '@github/copilot-sdk';

vi.mock('./modules/providers/list/copilot/copilot-session-synchronizer.provider.js', () => ({
  waitForCopilotSessionSummary: async () => null,
}));

let root;
let home;
let projectPath;
let projectName;
let projectDir;
let forkDir;
let forkSession;
let getSessionFileMeta;
let getRecentSessions;
let sessionsDb;
let sessionDb;
let db;
let closeConnection;
let copilotAdapter;
let buildCopilotForkPrompt;
let queryCopilotSDK;
let clearCopilotSessionCache;
let claudeSessionSynchronizer;
const originalDatabasePath = process.env.DATABASE_PATH;
const cutoff = '2026-11-11T07:43:55.457Z';

beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'cloudcli-fork-test-'));
  home = path.join(root, 'home');
  projectPath = path.join(root, 'project');
  projectName = projectPath.replace(/[^a-zA-Z0-9]/g, '-');
  projectDir = path.join(home, '.claude', 'projects', projectName);
  forkDir = path.join(home, '.cloudcli', 'copilot-forks');
  process.env.DATABASE_PATH = path.join(root, 'test.db');
  // An existing empty file prevents connection.js from copying the live app DB.
  await fs.writeFile(process.env.DATABASE_PATH, '');
  vi.spyOn(os, 'homedir').mockReturnValue(home);
  ({ forkSession, getSessionFileMeta, getRecentSessions } = await import('./projects.js'));
  ({ sessionsDb, sessionDb, db } = await import('./database/db.js'));
  ({ closeConnection } = await import('./modules/database/connection.js'));
  ({ copilotAdapter } = await import('./providers/copilot/adapter.js'));
  ({ buildCopilotForkPrompt, queryCopilotSDK, clearCopilotSessionCache } = await import('./copilot-sdk.js'));
  ({ claudeSessionSynchronizer } = await import('./modules/providers/list/claude/claude-session-synchronizer.provider.js'));
});

beforeEach(() => {
  vi.spyOn(os, 'homedir').mockReturnValue(home);
});

afterEach(async () => {
  await clearCopilotSessionCache?.();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  db.exec('DELETE FROM session_fork_parents; DELETE FROM sessions; DELETE FROM session_file_cache;');
  await fs.rm(projectDir, { recursive: true, force: true });
  await fs.rm(forkDir, { recursive: true, force: true });
});

afterAll(async () => {
  closeConnection?.();
  if (originalDatabasePath === undefined) delete process.env.DATABASE_PATH;
  else process.env.DATABASE_PATH = originalDatabasePath;
  await fs.rm(root, { recursive: true, force: true });
});

async function nativeSession(sessionId = 'managed-source') {
  const nativeId = 'native-source';
  const transcriptPath = path.join(home, '.copilot', 'session-state', nativeId, 'events.jsonl');
  const entries = [
    { type: 'session.start', id: 'start', parentId: null, timestamp: '2026-11-11T07:43:50.000Z', data: { sessionId: nativeId } },
    { type: 'user.message', id: 'user-1', parentId: 'start', timestamp: '2026-11-11T07:43:51.000Z', data: { content: 'Inspect the sender.' } },
    { type: 'assistant.message', id: 'assistant-1', parentId: 'user-1', timestamp: cutoff, data: { content: 'The sender is in metrics.cc.' } },
    { type: 'user.message', id: 'user-2', parentId: 'assistant-1', timestamp: '2026-11-11T07:44:00.000Z', data: { content: 'Do not include this later question.' } },
    { type: 'assistant.message', id: 'assistant-2', parentId: 'user-2', timestamp: '2026-11-11T07:44:05.000Z', data: { content: 'Do not include this later answer.' } },
  ];
  const content = entries.map(entry => JSON.stringify(entry)).join('\n') + '\n';
  await fs.mkdir(path.dirname(transcriptPath), { recursive: true });
  await fs.writeFile(transcriptPath, content);
  sessionsDb.createSession(sessionId, 'copilot', projectPath, null, null, null, transcriptPath, nativeId);
  return { sessionId, entries, transcriptPath, content };
}

async function readFork(sessionId) {
  const row = sessionsDb.getSessionById(sessionId);
  const content = await fs.readFile(row.jsonl_path, 'utf8');
  return { row, content, entries: content.trim().split('\n').map(line => JSON.parse(line)) };
}

test.each(['managed-source', 'native-source'])('forks indexed native history at the selected message (%s)', async (sourceId) => {
  const source = await nativeSession(sourceId);
  const forkId = await forkSession(projectName, sourceId, cutoff, 'copilot');
  const fork = await readFork(forkId);

  expect(forkId).not.toBe(sourceId);
  expect(fork.row).toMatchObject({ provider: 'copilot', project_path: projectPath, provider_session_id: null });
  expect(fork.entries).toHaveLength(3);
  expect(fork.entries.every(entry => entry.sessionId === forkId)).toBe(true);
  expect(fork.entries.map(entry => entry.id)).not.toEqual(['start', 'user-1', 'assistant-1']);
  expect(fork.entries[1].parentId).toBe(fork.entries[0].id);
  expect(fork.entries[2].parentId).toBe(fork.entries[1].id);
  expect(sessionDb.getForkParentMap([forkId], 'copilot').get(forkId)).toBe(sourceId);
  expect(await fs.readFile(source.transcriptPath, 'utf8')).toBe(source.content);
  await claudeSessionSynchronizer.synchronize(null);
  expect(sessionsDb.getSessionById(forkId).provider).toBe('copilot');

  const history = await copilotAdapter.fetchHistory(forkId);
  expect(history.messages.map(message => message.content)).toEqual([
    'Inspect the sender.',
    'The sender is in metrics.cc.',
  ]);
  const meta = await getSessionFileMeta(fork.row.jsonl_path);
  expect(meta).toMatchObject({ sessionId: forkId, cwd: projectPath, lastUserMessage: 'Inspect the sender.' });
  const prompt = buildCopilotForkPrompt(fork.content, 'Continue from here.');
  expect(prompt).toContain('The sender is in metrics.cc.');
  expect(prompt).not.toContain('Do not include');
});

test('forks the full native conversation when no cutoff is supplied', async () => {
  const source = await nativeSession();
  const forkId = await forkSession(projectName, source.sessionId, null, 'copilot');
  const history = await copilotAdapter.fetchHistory(forkId);
  expect(history.messages.map(message => message.content)).toEqual([
    'Inspect the sender.',
    'The sender is in metrics.cc.',
    'Do not include this later question.',
    'Do not include this later answer.',
  ]);
});

test('keeps a just-forked conversation separate from its native parent in recents', async () => {
  const source = await nativeSession('native-source');
  await fs.appendFile(source.transcriptPath, JSON.stringify({
    type: 'session.idle', id: 'idle', timestamp: new Date().toISOString(), data: {},
  }) + '\n');
  const forkId = await forkSession(projectName, source.sessionId, null, 'copilot');
  const fork = await readFork(forkId);
  await getSessionFileMeta(source.transcriptPath);
  await getSessionFileMeta(fork.row.jsonl_path);

  const recents = await getRecentSessions();

  expect(recents.sessions.map(session => session.id).sort()).toEqual([forkId, source.sessionId].sort());
  expect(sessionsDb.getSessionById(forkId).provider_session_id).toBeNull();
  expect(sessionsDb.getSessionById(source.sessionId).provider_session_id).toBe('native-source');
});

test('keeps legacy managed Copilot transcripts readable', async () => {
  const transcriptPath = path.join(root, 'legacy-source.jsonl');
  await fs.writeFile(transcriptPath, [
    { type: 'user', sessionId: 'legacy-source', uuid: 'legacy-user', timestamp: '2026-11-11T07:43:51.000Z', message: { role: 'user', content: 'Legacy question' } },
    { type: 'assistant', sessionId: 'legacy-source', uuid: 'legacy-assistant', parentUuid: 'legacy-user', timestamp: cutoff, message: { role: 'assistant', content: 'Legacy answer' } },
  ].map(entry => JSON.stringify(entry)).join('\n'));
  sessionsDb.createSession('legacy-source', 'copilot', projectPath, null, null, null, transcriptPath);

  const forkId = await forkSession(projectName, 'legacy-source', cutoff, 'copilot');
  const fork = await readFork(forkId);
  expect(fork.entries[0].uuid).not.toBe('legacy-user');
  expect(fork.entries[1].parentUuid).toBe(fork.entries[0].uuid);
  expect((await copilotAdapter.fetchHistory(forkId)).messages.map(message => message.content))
    .toEqual(['Legacy question', 'Legacy answer']);
});

test('preserves Claude session filtering and UUID remapping', async () => {
  await fs.mkdir(projectDir, { recursive: true });
  const sourcePath = path.join(projectDir, 'claude-source.jsonl');
  const entries = [
    { sessionId: 'claude-source', uuid: 'original-user', timestamp: '2026-11-11T07:43:51.000Z', message: { role: 'user', content: 'Claude question' } },
    { sessionId: 'other-session', uuid: 'other', timestamp: cutoff, message: { role: 'user', content: 'Unrelated' } },
    { sessionId: 'claude-source', uuid: 'original-assistant', parentUuid: 'original-user', timestamp: cutoff, message: { role: 'assistant', content: 'Claude answer' } },
  ];
  await fs.writeFile(sourcePath, entries.map(entry => JSON.stringify(entry)).join('\n'));

  const forkId = await forkSession(projectName, 'claude-source', cutoff);
  const fork = (await fs.readFile(path.join(projectDir, `${forkId}.jsonl`), 'utf8'))
    .trim().split('\n').map(line => JSON.parse(line));
  expect(fork.map(entry => entry.message.content)).toEqual(['Claude question', 'Claude answer']);
  expect(fork.every(entry => entry.sessionId === forkId)).toBe(true);
  expect(fork[0].uuid).not.toBe('original-user');
  expect(fork[1].parentUuid).toBe(fork[0].uuid);
  expect(sessionDb.getForkParentMap([forkId], 'claude').get(forkId)).toBe('claude-source');
});

test('rejects a cutoff before the history instead of copying later messages', async () => {
  const source = await nativeSession();
  await expect(forkSession(projectName, source.sessionId, '2026-11-11T07:43:00.000Z', 'copilot'))
    .rejects.toThrow('No session history');
  expect(sessionsDb.getAllSessions()).toHaveLength(1);
});

test('does not leave a fork snapshot when session registration fails', async () => {
  const source = await nativeSession();
  vi.spyOn(sessionsDb, 'createSession').mockImplementation(() => { throw new Error('registration failed'); });

  await expect(forkSession(projectName, source.sessionId, cutoff, 'copilot')).rejects.toThrow('registration failed');
  expect(sessionsDb.getAllSessions()).toHaveLength(1);
  expect(await fs.readdir(forkDir)).toEqual([]);
});

test('removes the fork row and snapshot when recording its parent fails', async () => {
  const source = await nativeSession();
  vi.spyOn(sessionDb, 'markForkParent').mockImplementation(() => { throw new Error('parent failed'); });

  await expect(forkSession(projectName, source.sessionId, cutoff, 'copilot')).rejects.toThrow('parent failed');
  expect(sessionsDb.getAllSessions()).toHaveLength(1);
  expect(await fs.readdir(forkDir)).toEqual([]);
});

test('continues a fork in a new native session using only the selected history', async () => {
  const source = await nativeSession();
  const forkId = await forkSession(projectName, source.sessionId, cutoff, 'copilot');
  const snapshotPath = sessionsDb.getSessionById(forkId).jsonl_path;
  const nativeEventsPath = path.join(home, '.copilot', 'session-state', 'native-fork', 'events.jsonl');
  const handlers = new Map();
  let sentPrompt;
  const sdkSession = {
    sessionId: 'native-fork',
    on: (event, handler) => {
      if (typeof event === 'string') handlers.set(event, handler);
      return () => {};
    },
    send: async ({ prompt }) => {
      sentPrompt = prompt;
      expect(sessionsDb.getSessionById(forkId).jsonl_path).toBe(snapshotPath);
      await fs.mkdir(path.dirname(nativeEventsPath), { recursive: true });
      await fs.writeFile(nativeEventsPath, source.content);
      setTimeout(() => handlers.get('session.idle')?.({ type: 'session.idle', data: {} }), 0);
    },
    disconnect: async () => {},
  };
  vi.spyOn(CopilotClient.prototype, 'start').mockResolvedValue(undefined);
  vi.spyOn(CopilotClient.prototype, 'stop').mockResolvedValue([]);
  vi.spyOn(CopilotClient.prototype, 'createSession').mockResolvedValue(sdkSession);
  vi.spyOn(CopilotClient.prototype, 'resumeSession').mockImplementation(() => {
    throw new Error('A fork must not resume its parent');
  });
  const messages = [];

  await queryCopilotSDK('Continue the investigation.', {
    sessionId: forkId,
    cwd: projectPath,
    env: { SCHEDULED_TASK_ID: 'isolated-fork-test' },
  }, { send: message => messages.push(typeof message === 'string' ? JSON.parse(message) : message) });

  expect(sentPrompt).toContain('The sender is in metrics.cc.');
  expect(sentPrompt).toContain('<current_user_request>\nContinue the investigation.');
  expect(sentPrompt).not.toContain('Do not include');
  expect(messages.some(message => message.kind === 'error')).toBe(false);
  expect(sessionsDb.getSessionById(forkId)).toMatchObject({
    provider_session_id: 'native-fork',
    jsonl_path: path.join(home, '.copilot', 'session-state', 'native-fork', 'events.jsonl'),
  });
  expect(sessionsDb.getSessionById(source.sessionId).provider_session_id).toBe('native-source');
  expect(await fs.readFile(source.transcriptPath, 'utf8')).toBe(source.content);
});

test('reuses a live fork connection before its native transcript has been persisted', async () => {
  const source = await nativeSession();
  const forkId = await forkSession(projectName, source.sessionId, cutoff, 'copilot');
  const snapshotPath = sessionsDb.getSessionById(forkId).jsonl_path;
  const handlers = new Map();
  const sdkSession = {
    sessionId: 'live-native-fork',
    on: (event, handler) => {
      if (typeof event !== 'string') return () => {};
      handlers.set(event, handler);
      return () => handlers.delete(event);
    },
    send: vi.fn(async () => { handlers.get('session.idle')?.({ type: 'session.idle', data: {} }); }),
    disconnect: vi.fn().mockResolvedValue(undefined),
  };
  vi.spyOn(CopilotClient.prototype, 'start').mockResolvedValue(undefined);
  const create = vi.spyOn(CopilotClient.prototype, 'createSession').mockResolvedValue(sdkSession);
  const resume = vi.spyOn(CopilotClient.prototype, 'resumeSession').mockRejectedValue(
    new Error('The live fork must not be resumed')
  );
  const options = { sessionId: forkId, cwd: projectPath };
  const writer = { send: () => {} };

  await queryCopilotSDK('Continue.', options, writer);
  await queryCopilotSDK('Continue again.', options, writer);

  expect(create).toHaveBeenCalledOnce();
  expect(resume).not.toHaveBeenCalled();
  expect(sdkSession.send).toHaveBeenCalledTimes(2);
  expect(sdkSession.send.mock.calls[0][0].prompt).toContain('The sender is in metrics.cc.');
  expect(sdkSession.send.mock.calls[1][0].prompt).toBe('Continue again.');
  expect(sdkSession.disconnect).not.toHaveBeenCalled();
  expect(sessionsDb.getSessionById(forkId)).toMatchObject({
    provider_session_id: 'live-native-fork',
    jsonl_path: snapshotPath,
  });
});

test('preserves fork history after an interrupted first send and retries without resuming an unpersisted session', async () => {
  const source = await nativeSession();
  const forkId = await forkSession(projectName, source.sessionId, cutoff, 'copilot');
  const snapshotPath = sessionsDb.getSessionById(forkId).jsonl_path;
  const snapshot = await fs.readFile(snapshotPath, 'utf8');
  vi.spyOn(CopilotClient.prototype, 'start').mockResolvedValue(undefined);
  vi.spyOn(CopilotClient.prototype, 'stop').mockResolvedValue([]);
  const resume = vi.spyOn(CopilotClient.prototype, 'resumeSession').mockRejectedValue(
    new Error('Unpersisted sessions cannot be resumed after a restart')
  );
  const create = vi.spyOn(CopilotClient.prototype, 'createSession').mockImplementation(async () => ({
    sessionId: `unpersisted-fork-${create.mock.calls.length}`,
    on: () => () => {},
    send: async () => { throw new Error('First send interrupted'); },
    disconnect: async () => {},
  }));
  const options = {
    sessionId: forkId,
    cwd: projectPath,
    env: { SCHEDULED_TASK_ID: 'isolated-fork-retry-test' },
  };
  const writer = { send: () => {} };

  await queryCopilotSDK('Continue.', options, writer);

  expect(sessionsDb.getSessionById(forkId).jsonl_path).toBe(snapshotPath);
  expect((await copilotAdapter.fetchHistory(forkId)).messages.map(message => message.content))
    .toEqual(['Inspect the sender.', 'The sender is in metrics.cc.']);

  await queryCopilotSDK('Retry.', options, writer);

  expect(create).toHaveBeenCalledTimes(2);
  expect(resume).not.toHaveBeenCalled();
  expect(await fs.readFile(snapshotPath, 'utf8')).toBe(snapshot);
  expect(sessionsDb.getSessionById(forkId).jsonl_path).toBe(snapshotPath);
});
