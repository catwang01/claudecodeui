// @vitest-environment node
import { promises as fs } from 'node:fs';
import fsSync from 'node:fs';
import childProcess from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, expect, test, vi } from 'vitest';

let root;
let home;
let searchConversations;
let clearProjectDirectoryCache;
let invalidateExcludedSessionIdsCache;
let projectsDb;
let sessionsDb;
let sessionDb;
let db;
let closeConnection;
const originalDatabasePath = process.env.DATABASE_PATH;

beforeAll(async () => {
  root = path.resolve(await fs.mkdtemp('.conversation-search-test-'));
  home = path.join(root, 'home');
  process.env.DATABASE_PATH = path.join(root, 'search.db');
  await fs.writeFile(process.env.DATABASE_PATH, '');
  vi.spyOn(os, 'homedir').mockReturnValue(home);
  ({ searchConversations, clearProjectDirectoryCache, invalidateExcludedSessionIdsCache } = await import('./projects.js'));
  ({ projectsDb, sessionsDb, sessionDb, db } = await import('./database/db.js'));
  ({ closeConnection } = await import('./modules/database/connection.js'));
});

beforeEach(() => {
  vi.spyOn(os, 'homedir').mockReturnValue(home);
  clearProjectDirectoryCache();
  invalidateExcludedSessionIdsCache();
});

afterEach(async () => {
  vi.restoreAllMocks();
  db.exec('DELETE FROM session_hidden_from_recents; DELETE FROM sessions; DELETE FROM projects;');
  await fs.rm(home, { recursive: true, force: true });
});

afterAll(async () => {
  closeConnection?.();
  if (originalDatabasePath === undefined) delete process.env.DATABASE_PATH;
  else process.env.DATABASE_PATH = originalDatabasePath;
  await fs.rm(root, { recursive: true, force: true });
});

async function writeSession(provider, entries, {
  id = 'managed-session', indexed = true, projectPath = path.join(home, 'dragon'),
} = {}) {
  const projectName = projectPath.replace(/[^a-zA-Z0-9]/g, '-');
  const file = provider === 'copilot'
    ? path.join(home, '.copilot', 'session-state', id, 'events.jsonl')
    : path.join(home, '.claude', 'projects', projectName, `${id}.jsonl`);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, entries.map(entry => JSON.stringify(entry)).join('\n') + '\n');
  if (indexed) {
    sessionsDb.createSession(id, provider, projectPath, 'Deployment discussion', null, null, file);
  }
  return { id, file, projectPath, projectName };
}

test.each(['native', 'legacy'])('finds dragon in %s Copilot history without any Claude project directory', async (format) => {
  const message = format === 'native'
    ? { type: 'user.message', id: 'native-message', data: { content: 'Check dragon deployment.' } }
    : { type: 'user', uuid: 'native-message', message: { role: 'user', content: [{ type: 'text', text: 'Check dragon deployment.' }] } };
  const session = await writeSession('copilot', [message]);
  const streamed = [];

  const result = await searchConversations('dragon', 50, event => streamed.push(event));

  expect(result.totalMatches).toBe(1);
  expect(result.results).toEqual([expect.objectContaining({
    projectName: session.projectName,
    sessions: [expect.objectContaining({
      sessionId: session.id,
      provider: 'copilot',
      sessionSummary: 'Deployment discussion',
      matches: [expect.objectContaining({
        role: 'user',
        snippet: 'Check dragon deployment.',
        highlights: [{ start: 6, end: 12 }],
        messageUuid: 'native-message',
      })],
    })],
  })]);
  expect(streamed).toEqual([expect.objectContaining({
    projectResult: result.results[0], totalMatches: 1, scannedProjects: 0, totalProjects: 1,
  })]);
  expect((await searchConversations('drag')).totalMatches).toBe(0);
});

test('matches Chinese text inside a sentence and highlights the matched characters', async () => {
  await writeSession('claude', [{
    type: 'user', message: { role: 'user', content: '正在重新连接服务器' },
  }]);

  const result = await searchConversations('连接');

  expect(result.totalMatches).toBe(1);
  const match = result.results[0].sessions[0].matches[0];
  expect(match.snippet.slice(match.highlights[0].start, match.highlights[0].end)).toBe('连接');
});

test.each(['hidden-session', 'archived-session', 'archived-project', 'excluded-project'])('does not expose a matching Copilot %s', async (filter) => {
  const session = await writeSession('copilot', [{
    type: 'assistant.message', id: 'answer', data: { content: 'dragon deployment is ready' },
  }]);
  let excludePatterns = [];
  if (filter === 'hidden-session') {
    sessionDb.hideFromRecents(session.id, 'copilot', '2026-12-10T00:00:00Z');
  } else if (filter === 'archived-session') {
    db.prepare('UPDATE sessions SET isArchived = 1 WHERE session_id = ?').run(session.id);
  } else if (filter === 'archived-project') {
    projectsDb.archiveProject(session.projectPath);
  } else {
    excludePatterns = ['dragon'];
  }

  const result = await searchConversations('dragon', 50, null, null, excludePatterns);

  expect(result.results).toEqual([]);
  expect(result.totalMatches).toBe(0);
});

test('applies the result limit and cancellation to Copilot history', async () => {
  await writeSession('copilot', [
    { type: 'user.message', id: 'question', data: { content: 'dragon deployment' } },
    { type: 'assistant.message', id: 'answer', data: { content: 'dragon is ready' } },
  ]);
  expect((await searchConversations('dragon', 1)).totalMatches).toBe(1);
  expect((await searchConversations('dragon', 50, null, AbortSignal.abort())).totalMatches).toBe(0);
});

test('retains filesystem-only Claude search before the project index is populated', async () => {
  const session = await writeSession('claude', [{
    type: 'user', cwd: path.join(home, 'dragon'),
    message: { role: 'user', content: 'Check dragon deployment.' },
  }], { indexed: false });

  const result = await searchConversations('dragon');

  expect(result.totalMatches).toBe(1);
  expect(result.results[0].sessions[0]).toMatchObject({ sessionId: session.id, provider: 'claude' });
});

test.each(['active', 'archived'])('discovers filesystem-only Claude projects alongside %s indexed projects', async (state) => {
  const indexed = await writeSession('claude', [{
    type: 'user', message: { role: 'user', content: state === 'archived' ? 'needleword' : 'unrelated' },
  }], { id: 'indexed-session' });
  if (state === 'archived') projectsDb.archiveProject(indexed.projectPath);
  const projectPath = path.join(home, 'filesystem-only');
  await writeSession('claude', [{
    type: 'user', cwd: projectPath, message: { role: 'user', content: 'needleword' },
  }], { id: 'filesystem-only-session', indexed: false, projectPath });

  const result = await searchConversations('needleword');

  expect(result.totalMatches).toBe(1);
  expect(result.results.flatMap(project => project.sessions.map(session => session.sessionId)))
    .toEqual(['filesystem-only-session']);
});

test('does not expose an archived Claude session whose transcript remains on disk', async () => {
  const session = await writeSession('claude', [{
    type: 'user', message: { role: 'user', content: 'needleword' },
  }]);
  db.prepare('UPDATE sessions SET isArchived = 1 WHERE session_id = ?').run(session.id);

  const result = await searchConversations('needleword');

  expect(result.totalMatches).toBe(0);
  expect(result.results).toEqual([]);
});

test('streams one cumulative group for projects with colliding encoded names', async () => {
  await writeSession('copilot', [{
    type: 'user.message', data: { content: 'needleword flat project' },
  }], { id: 'flat-session', projectPath: path.join(home, 'path-name') });
  await writeSession('copilot', [{
    type: 'user.message', data: { content: 'needleword nested project' },
  }], { id: 'nested-session', projectPath: path.join(home, 'path', 'name') });
  const streamed = [];

  const result = await searchConversations('needleword', 50, event => {
    streamed.push(event.projectResult.sessions.map(session => session.sessionId));
  });

  expect(result.totalMatches).toBe(2);
  expect(result.results).toHaveLength(1);
  expect(result.results[0].sessions.map(session => session.sessionId).sort())
    .toEqual(['flat-session', 'nested-session']);
  expect(streamed).toHaveLength(2);
  expect(streamed[0]).toHaveLength(1);
  expect(streamed[1].sort()).toEqual(['flat-session', 'nested-session']);
});

test('does not parse transcripts that ripgrep rules out', async () => {
  const unrelated = await writeSession('copilot', [{
    type: 'user.message', data: { content: '\u001b[0m Discuss the release checklist in C:\\Users\\developer\\project' },
  }], { id: 'unrelated' });
  const matching = await writeSession('copilot', [{
    type: 'user.message', data: { content: 'Investigate the needleword failure' },
  }], { id: 'matching' });
  const reads = vi.spyOn(fsSync, 'createReadStream');

  const result = await searchConversations('needleword');

  expect(result.totalMatches).toBe(1);
  expect(result.results[0].sessions[0].sessionId).toBe(matching.id);
  expect(reads.mock.calls.some(([file]) => file === unrelated.file)).toBe(false);
});

test('pushes a completed session before reading the rest of its project', async () => {
  await writeSession('copilot', [{
    type: 'user.message', data: { content: 'needleword first conversation' },
  }], { id: 'first' });
  const second = await writeSession('copilot', [{
    type: 'user.message', data: { content: 'needleword second conversation' },
  }], { id: 'second' });
  db.prepare("UPDATE sessions SET updated_at = '2030-01-01' WHERE session_id = 'first'").run();
  const reads = vi.spyOn(fsSync, 'createReadStream');
  const events = [];
  let secondReadAtFirstEvent;

  await searchConversations('needleword', 50, event => {
    if (events.length === 0) {
      secondReadAtFirstEvent = reads.mock.calls.some(([file]) => file === second.file);
    }
    events.push(event.projectResult.sessions.map(session => session.sessionId));
  });

  expect(secondReadAtFirstEvent).toBe(false);
  expect(events).toEqual([['first'], ['first', 'second']]);
});

test('stops reading a named session after its two displayed matches', async () => {
  await writeSession('copilot', [
    { type: 'user.message', data: { content: 'needleword first match' } },
    { type: 'assistant.message', data: { content: 'needleword second match' } },
    { type: 'user.message', data: { content: 'needleword should not be parsed' } },
  ]);
  const parse = vi.spyOn(JSON, 'parse');

  const result = await searchConversations('needleword');

  expect(result.totalMatches).toBe(2);
  expect(parse.mock.calls.some(([text]) => text.includes('should not be parsed'))).toBe(false);
});

test.each([
  ['dragon', 'drag\\u006fn'],
  ['连接', '\\u8fde\\u63a5'],
  ['folder\\file', 'folder\\\\file'],
  ['a/b', String.raw`a\/b`],
  ['https://example.com/a/b', String.raw`https:\/\/example.com/a\/b`],
  ['i\u0307stanbul', '\u0130stanbul'],
  ['bizi', 'biz\u0130'],
  ['kelvin', '\\u212aelvin'],
  ['a\0b', 'a\\u0000b'],
  ['a'.repeat(127) + '\u{1F600}b', 'a'.repeat(127) + '\u{1F600}b'],
])('does not lose %s when coarse filtering JSON-encoded text', async (query, encoded) => {
  const session = await writeSession('copilot', []);
  await fs.writeFile(session.file, `{"type":"user.message","data":{"content":"${encoded}"}}\n`);

  expect((await searchConversations(query)).totalMatches).toBe(1);
});

test('still validates message content and all query words after coarse filtering', async () => {
  await writeSession('copilot', [
    { type: 'session.start', data: { cwd: 'needleword dragon' } },
    { type: 'user.message', data: { content: 'needleword only' } },
    { type: 'assistant.message', data: { content: 'dragon only' } },
  ]);

  expect((await searchConversations('needleword dragon')).totalMatches).toBe(0);
});

test('finds Codex messages in the correct project without rescanning their metadata for every project', async () => {
  const session = await writeSession('copilot', []);
  projectsDb.createProjectPath(path.join(home, 'another-project'));
  const file = path.join(home, '.codex', 'sessions', 'rollout.jsonl');
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, [
    { type: 'session_meta', payload: { id: 'codex-session', cwd: session.projectPath } },
    { type: 'event_msg', payload: { type: 'user_message', message: 'needleword question' } },
    { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'needleword answer' }] } },
  ].map(entry => JSON.stringify(entry)).join('\n') + '\n');
  const reads = vi.spyOn(fsSync, 'createReadStream');

  const result = await searchConversations('needleword');

  expect(result.totalMatches).toBe(2);
  expect(result.results[0].projectName).toBe(session.projectName);
  expect(result.results[0].sessions[0]).toMatchObject({
    sessionId: 'codex-session', provider: 'codex',
    matches: [{ role: 'user' }, { role: 'assistant' }],
  });
  expect(reads.mock.calls.filter(([filePath]) => filePath === file)).toHaveLength(2);
});

test('cancels the candidate process and stops parsing when the search is aborted', async () => {
  await writeSession('copilot', [{
    type: 'user.message', data: { content: 'needleword first conversation' },
  }], { id: 'first' });
  await writeSession('copilot', [{
    type: 'user.message', data: { content: 'needleword second conversation' },
  }], { id: 'second' });
  const spawn = vi.spyOn(childProcess, 'spawn');
  const controller = new AbortController();

  const result = await searchConversations('needleword', 50, () => controller.abort(), controller.signal);

  expect(result.totalMatches).toBe(1);
  expect(spawn).toHaveBeenCalledTimes(1);
  const child = spawn.mock.results[0].value;
  expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
});

test('retains search with an explicit warning when ripgrep is unavailable', async () => {
  await writeSession('copilot', [{
    type: 'user.message', data: { content: 'needleword fallback' },
  }]);
  const spawn = childProcess.spawn;
  vi.spyOn(childProcess, 'spawn').mockImplementation((_, args, options) =>
    spawn(path.join(root, 'missing-ripgrep'), args, options));
  const warning = vi.spyOn(console, 'warn');

  expect((await searchConversations('needleword')).totalMatches).toBe(1);
  expect(warning).toHaveBeenCalledWith(
    '[searchConversations] ripgrep unavailable; using transcript scan.',
  );
});
