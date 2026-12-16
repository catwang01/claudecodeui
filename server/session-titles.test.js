// @vitest-environment node
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, expect, test, vi } from 'vitest';

let root;
let home;
let getSessionFileMeta;
let getRecentSessions;
let getProject;
let getSessions;
let clearProjectDirectoryCache;
let sessionsDb;
let projectsDb;
let db;
let closeConnection;
const originalDatabasePath = process.env.DATABASE_PATH;

beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'cloudcli-title-test-'));
  home = path.join(root, 'home');
  process.env.DATABASE_PATH = path.join(root, 'titles.db');
  await fs.writeFile(process.env.DATABASE_PATH, '');
  vi.spyOn(os, 'homedir').mockReturnValue(home);
  ({ getSessionFileMeta, getRecentSessions, getProject, getSessions, clearProjectDirectoryCache } = await import('./projects.js'));
  ({ sessionsDb, projectsDb, db } = await import('./database/db.js'));
  ({ closeConnection } = await import('./modules/database/connection.js'));
});

beforeEach(() => {
  vi.spyOn(os, 'homedir').mockReturnValue(home);
  clearProjectDirectoryCache();
});

afterEach(async () => {
  vi.restoreAllMocks();
  db.exec('DELETE FROM sessions; DELETE FROM session_file_cache; DELETE FROM projects;');
  await fs.rm(home, { recursive: true, force: true });
});

afterAll(async () => {
  closeConnection?.();
  if (originalDatabasePath === undefined) delete process.env.DATABASE_PATH;
  else process.env.DATABASE_PATH = originalDatabasePath;
  await fs.rm(root, { recursive: true, force: true });
});

async function createSession(provider = 'copilot', customName = null) {
  const projectPath = path.join(home, 'project');
  const projectName = projectPath.replace(/[^a-zA-Z0-9]/g, '-');
  const id = 'session-with-growing-transcript';
  const file = provider === 'copilot'
    ? path.join(home, '.copilot', 'session-state', id, 'events.jsonl')
    : path.join(home, '.claude', 'projects', projectName, `${id}.jsonl`);
  const header = provider === 'copilot'
    ? { type: 'session.start', data: { sessionId: id } }
    : provider === 'codex'
      ? { type: 'session_meta', payload: { id, cwd: projectPath } }
      : { type: 'system', sessionId: id, cwd: projectPath };
  await fs.mkdir(projectPath, { recursive: true });
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, JSON.stringify(header) + '\n');
  projectsDb.createProjectPath(projectPath);
  sessionsDb.createSession(id, provider, projectPath, customName, null, null, file);
  await getSessionFileMeta(file);
  return { id, file, projectPath, projectName };
}

async function appendEntries(file, entries) {
  await fs.appendFile(file, entries.map(entry => JSON.stringify(entry)).join('\n') + '\n');
}

test.each(['recents', 'project', 'project-sessions'])('refreshes an initialization-only cache before returning titles in %s', async (view) => {
  const provider = view === 'project-sessions' ? 'claude' : 'copilot';
  const session = await createSession(provider);
  const content = 'Investigate the deployment failure';
  await appendEntries(session.file, [provider === 'copilot'
    ? { type: 'user.message', data: { content } }
    : { type: 'user', sessionId: session.id, message: { role: 'user', content } }]);

  const result = view === 'project'
    ? (await getProject(session.projectPath)).copilotSessions
    : view === 'project-sessions'
      ? (await getSessions(session.projectName)).sessions
      : (await getRecentSessions()).sessions;

  expect(result.find(row => row.id === session.id)?.summary).toBe('Investigate the deployment failure');
});

test.each(['custom', 'generated'])('preserves a %s title instead of deriving one from transcript text', async (source) => {
  const session = await createSession('copilot', source === 'custom' ? 'My chosen title' : null);
  if (source === 'generated') {
    sessionsDb.updateSessionGeneratedSummaryIfEmpty(session.id, 'Provider-generated title');
  }
  await appendEntries(session.file, [{
    type: 'user.message', data: { content: 'Do not replace an existing title with this prompt' },
  }]);

  const result = await getRecentSessions();

  expect(result.sessions.find(row => row.id === session.id)?.summary)
    .toBe(source === 'custom' ? 'My chosen title' : 'Provider-generated title');
});

test('uses assistant text when a nonempty conversation has no visible user message', async () => {
  const session = await createSession('claude');
  await appendEntries(session.file, [{
    type: 'assistant', sessionId: session.id,
    message: { role: 'assistant', content: 'Deployment completed successfully' },
  }]);

  const result = await getRecentSessions();

  expect(result.sessions.find(row => row.id === session.id)?.summary).toBe('Deployment completed successfully');
});

test('uses visible Codex user text rather than internal context for a recent-session title', async () => {
  const session = await createSession('codex');
  await appendEntries(session.file, [
    { type: 'event_msg', payload: { type: 'user_message', message: 'Inspect the build failure' } },
    { type: 'event_msg', payload: { type: 'user_message', kind: 'context', message: 'Internal environment instructions' } },
  ]);
  db.prepare('UPDATE session_file_cache SET file_size = ?, session_id = NULL WHERE file_path = ?')
    .run((await fs.stat(session.file)).size, session.file);

  const result = await getRecentSessions();

  expect(result.sessions.find(row => row.id === session.id)?.summary).toBe('Inspect the build failure');
});

test('keeps the placeholder for a genuinely empty conversation', async () => {
  const session = await createSession();

  const result = await getRecentSessions();

  expect(result.sessions.find(row => row.id === session.id)?.summary).toBe('New Session');
});
