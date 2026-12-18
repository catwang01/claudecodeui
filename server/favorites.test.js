// @vitest-environment node
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import express from 'express';
import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';

let scratch;
let db;
let favoritesDb;
let getFavoriteSessions;
let closeConnection;
const previousDatabase = process.env.DATABASE_PATH;

beforeAll(async () => {
  scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'cloudcli-favorites-test-'));
  process.env.DATABASE_PATH = path.join(scratch, 'auth.db');
  await fs.writeFile(process.env.DATABASE_PATH, '');
  ({ db } = await import('./database/db.js'));
  ({ favoritesDb } = await import('./modules/database/index.js'));
  ({ getFavoriteSessions } = await import('./projects.js'));
  ({ closeConnection } = await import('./modules/database/connection.js'));
});

beforeEach(() => {
  expect(favoritesDb, 'A persistent favorites repository is required').toBeDefined();
  db.exec('DELETE FROM favorite_group_sessions; DELETE FROM favorite_groups; DELETE FROM sessions; DELETE FROM users;');
  db.prepare('INSERT INTO users(id,username,password_hash) VALUES(1,?,?), (2,?,?)')
    .run('first', 'unused-test-hash', 'second', 'unused-test-hash');
  db.prepare("INSERT INTO sessions(session_id,provider,custom_name) VALUES(?, 'copilot', ?)")
    .run('parent', 'Parent conversation');
  db.prepare("INSERT INTO sessions(session_id,provider,custom_name) VALUES(?, 'copilot', ?)")
    .run('child', 'Child conversation');
});

afterAll(async () => {
  closeConnection?.();
  if (previousDatabase === undefined) delete process.env.DATABASE_PATH;
  else process.env.DATABASE_PATH = previousDatabase;
  await fs.rm(scratch, { recursive: true, force: true });
});

test('persists groups and memberships in the database, not just process state', () => {
  const group = favoritesDb.createGroup(1, '  Investigation  ');
  favoritesDb.addSession(1, group.id, 'parent', 'copilot');
  const persisted = new Database(process.env.DATABASE_PATH, { readonly: true });
  try {
    expect(persisted.prepare('SELECT name FROM favorite_groups WHERE id = ?').get(group.id).name).toBe('Investigation');
    expect(persisted.prepare('SELECT session_id FROM favorite_group_sessions WHERE group_id = ?').get(group.id).session_id)
      .toBe('parent');
  } finally {
    persisted.close();
  }
  expect(favoritesDb.getGroups(1)).toMatchObject([
    { id: group.id, name: 'Investigation', archived: false, sessions: [{ session_id: 'parent' }] },
  ]);
});

test('a conversation belongs to at most one group, including archived groups', () => {
  const first = favoritesDb.createGroup(1, 'First');
  const second = favoritesDb.createGroup(1, 'Second');
  favoritesDb.addSession(1, first.id, 'parent', 'copilot');
  favoritesDb.addSession(1, first.id, 'parent', 'copilot');
  favoritesDb.setArchived(1, first.id, true);
  expect(() => favoritesDb.addSession(1, second.id, 'parent', 'copilot'))
    .toThrow(expect.objectContaining({ status: 409 }));
  expect(favoritesDb.getGroups(1).find(group => group.id === second.id).sessions).toHaveLength(0);
});

test('archives and restores a whole group without archiving its conversations', () => {
  const group = favoritesDb.createGroup(1, 'Both');
  favoritesDb.addSession(1, group.id, 'parent', 'copilot');
  favoritesDb.addSession(1, group.id, 'child', 'copilot');
  favoritesDb.setArchived(1, group.id, true);
  expect(favoritesDb.getGroups(1)[0]).toMatchObject({ archived: true, sessions: expect.any(Array) });
  expect(favoritesDb.getGroups(1)[0].sessions).toHaveLength(2);
  expect(db.prepare('SELECT SUM(isArchived) AS count FROM sessions').get().count).toBe(0);
  favoritesDb.setArchived(1, group.id, false);
  expect(favoritesDb.getGroups(1)[0].archived).toBe(false);
});

test('removal affects only the membership, allowing the conversation to join another group', () => {
  const first = favoritesDb.createGroup(1, 'First');
  const second = favoritesDb.createGroup(1, 'Second');
  favoritesDb.addSession(1, first.id, 'parent', 'copilot');
  favoritesDb.removeSession(1, first.id, 'parent', 'copilot');
  favoritesDb.addSession(1, second.id, 'parent', 'copilot');
  expect(db.prepare("SELECT custom_name FROM sessions WHERE session_id='parent'").get().custom_name)
    .toBe('Parent conversation');
  expect(favoritesDb.getGroups(1).find(group => group.id === second.id).sessions).toHaveLength(1);
});

test('groups and mutations are scoped to the authenticated user', () => {
  const group = favoritesDb.createGroup(1, 'Private group');
  expect(favoritesDb.getGroups(2)).toEqual([]);
  expect(() => favoritesDb.addSession(2, group.id, 'child', 'copilot'))
    .toThrow(expect.objectContaining({ status: 404 }));
  expect(() => favoritesDb.setArchived(2, group.id, true))
    .toThrow(expect.objectContaining({ status: 404 }));
  expect(() => favoritesDb.removeSession(2, group.id, 'child', 'copilot'))
    .toThrow(expect.objectContaining({ status: 404 }));
  expect(() => favoritesDb.renameGroup(2, group.id, 'Stolen'))
    .toThrow(expect.objectContaining({ status: 404 }));
  expect(() => favoritesDb.deleteGroup(2, group.id))
    .toThrow(expect.objectContaining({ status: 404 }));
});

test('renames and deletes archived groups without deleting conversations', () => {
  const group = favoritesDb.createGroup(1, 'Old name');
  favoritesDb.addSession(1, group.id, 'parent', 'copilot');
  favoritesDb.setArchived(1, group.id, true);
  expect(() => favoritesDb.renameGroup(1, group.id, ' ')).toThrow(expect.objectContaining({ status: 400 }));
  expect(() => favoritesDb.renameGroup(1, group.id, 'x'.repeat(101))).toThrow(expect.objectContaining({ status: 400 }));
  favoritesDb.renameGroup(1, group.id, '  New name  ');
  expect(favoritesDb.getGroups(1)[0]).toMatchObject({
    name: 'New name', archived: true, sessions: [{ session_id: 'parent' }],
  });
  favoritesDb.deleteGroup(1, group.id);
  expect(favoritesDb.getGroups(1)).toEqual([]);
  expect(db.prepare('SELECT * FROM favorite_group_sessions WHERE group_id = ?').get(group.id)).toBeUndefined();
  expect(db.prepare("SELECT custom_name FROM sessions WHERE session_id='parent'").get().custom_name)
    .toBe('Parent conversation');
  const replacement = favoritesDb.createGroup(1, 'Replacement');
  favoritesDb.addSession(1, replacement.id, 'parent', 'copilot');
  expect(favoritesDb.getGroups(1)[0].sessions).toHaveLength(1);
});

test('persists independent active and archived ordering across new groups and archive changes', () => {
  const first = favoritesDb.createGroup(1, 'First');
  const second = favoritesDb.createGroup(1, 'Second');
  const third = favoritesDb.createGroup(1, 'Third');
  favoritesDb.reorderGroups(1, false, [third.id, first.id, second.id]);
  expect(favoritesDb.getGroups(1).map(group => group.id)).toEqual([third.id, first.id, second.id]);
  const fourth = favoritesDb.createGroup(1, 'Fourth');
  expect(favoritesDb.getGroups(1).map(group => group.id)).toEqual([third.id, first.id, second.id, fourth.id]);
  favoritesDb.setArchived(1, first.id, true);
  favoritesDb.setArchived(1, third.id, true);
  favoritesDb.reorderGroups(1, true, [third.id, first.id]);
  expect(favoritesDb.getGroups(1).map(group => group.id)).toEqual([second.id, fourth.id, third.id, first.id]);
  favoritesDb.setArchived(1, third.id, false);
  expect(favoritesDb.getGroups(1).map(group => group.id)).toEqual([second.id, fourth.id, third.id, first.id]);
  expect(() => favoritesDb.reorderGroups(2, false, [second.id]))
    .toThrow(expect.objectContaining({ status: 409 }));
  expect(() => favoritesDb.reorderGroups(1, false, [second.id, second.id]))
    .toThrow(expect.objectContaining({ status: 400 }));
  expect(() => favoritesDb.reorderGroups(1, false, [second.id]))
    .toThrow(expect.objectContaining({ status: 409 }));
  expect(favoritesDb.getGroups(1).map(group => group.id)).toEqual([second.id, fourth.id, third.id, first.id]);
});

test('rejects invalid names, nonexistent conversations and mismatched providers', () => {
  expect(() => favoritesDb.createGroup(1, '  ')).toThrow(expect.objectContaining({ status: 400 }));
  expect(() => favoritesDb.createGroup(1, 'x'.repeat(101))).toThrow(expect.objectContaining({ status: 400 }));
  const group = favoritesDb.createGroup(1, 'Valid');
  expect(() => favoritesDb.addSession(1, group.id, 'missing', 'copilot'))
    .toThrow(expect.objectContaining({ status: 404 }));
  expect(() => favoritesDb.addSession(1, group.id, 'parent', 'claude'))
    .toThrow(expect.objectContaining({ status: 404 }));
  expect(() => favoritesDb.setArchived(1, group.id, 'false'))
    .toThrow(expect.objectContaining({ status: 400 }));
});

test.each([false, true])('preserves favorite membership when Copilot aliases merge (managed already saved: %s)', async (managedAlreadySaved) => {
  const { sessionsDb } = await import('./modules/database/index.js');
  db.prepare("UPDATE sessions SET provider_session_id='parent' WHERE session_id='parent'").run();
  db.prepare("INSERT INTO sessions(session_id,provider,custom_name) VALUES('managed','copilot','Managed session')").run();
  const nativeGroup = favoritesDb.createGroup(1, 'Native group');
  favoritesDb.addSession(1, nativeGroup.id, 'parent', 'copilot');
  const managedGroup = managedAlreadySaved ? favoritesDb.createGroup(1, 'Managed group') : null;
  if (managedGroup) favoritesDb.addSession(1, managedGroup.id, 'managed', 'copilot');

  sessionsDb.bindProviderSessionId('managed', 'copilot', 'parent');

  const groups = favoritesDb.getGroups(1);
  const expectedGroupId = managedGroup?.id || nativeGroup.id;
  expect(groups.find(group => group.id === expectedGroupId).sessions)
    .toMatchObject([{ session_id: 'managed' }]);
  expect(groups.flatMap(group => group.sessions)).toHaveLength(1);
  expect(db.prepare("SELECT session_id FROM sessions WHERE session_id='parent'").get()).toBeUndefined();
});

test('preserves favorite fork nesting when both parent and child receive managed Copilot IDs', async () => {
  const { sessionsDb } = await import('./modules/database/index.js');
  db.exec("UPDATE sessions SET provider_session_id=session_id; INSERT INTO sessions(session_id,provider) VALUES('managed-parent','copilot'),('managed-child','copilot')");
  db.prepare("INSERT OR REPLACE INTO session_fork_parents(fork_session_id,parent_session_id,provider) VALUES('child','parent','copilot')").run();
  const group = favoritesDb.createGroup(1, 'Alias tree');
  favoritesDb.addSession(1, group.id, 'parent', 'copilot');
  favoritesDb.addSession(1, group.id, 'child', 'copilot');
  sessionsDb.bindProviderSessionId('managed-parent', 'copilot', 'parent');
  sessionsDb.bindProviderSessionId('managed-child', 'copilot', 'child');

  const sessions = await getFavoriteSessions(favoritesDb.getGroups(1)[0].sessions);

  expect(sessions).toHaveLength(2);
  expect(sessions.find(session => session.id === 'managed-child').forkParentId).toBe('managed-parent');
});

test('returns only selected members and preserves their original fork relationships', async () => {
  const group = favoritesDb.createGroup(1, 'Fork investigation');
  db.prepare("INSERT OR REPLACE INTO session_fork_parents(fork_session_id,parent_session_id,provider) VALUES('child','parent','copilot')").run();
  favoritesDb.addSession(1, group.id, 'child', 'copilot');
  let sessions = await getFavoriteSessions(favoritesDb.getGroups(1)[0].sessions);
  expect(sessions).toMatchObject([{ id: 'child', summary: 'Child conversation', forkParentId: 'parent' }]);
  favoritesDb.addSession(1, group.id, 'parent', 'copilot');
  sessions = await getFavoriteSessions(favoritesDb.getGroups(1)[0].sessions);
  expect(sessions).toHaveLength(2);
  expect(sessions.find(session => session.id === 'child').forkParentId).toBe('parent');
});

test('authenticated API creates groups, validates membership and archives without changing source sessions', async () => {
  const { default: router } = await import('./routes/favorites.js');
  const { authenticateToken, generateToken } = await import('./middleware/auth.js');
  const app = express();
  app.use(express.json());
  app.use('/api/favorites', authenticateToken, router);
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const origin = `http://127.0.0.1:${server.address().port}/api/favorites`;
  const token = generateToken({ id: 1, username: 'first' });
  const request = (route, method = 'GET', body) => fetch(origin + route, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  try {
    expect((await fetch(origin)).status).toBe(401);
    expect((await request('', 'POST', { name: '' })).status).toBe(400);
    const created = await request('', 'POST', { name: 'API group' });
    expect(created.status).toBe(201);
    const { id } = await created.json();
    expect((await request(`/${id}/sessions`, 'POST', { sessionId: 'parent', provider: 'copilot' })).status).toBe(204);
    expect((await request(`/${id}/sessions`, 'POST', { sessionId: 'parent', provider: 'unknown' })).status).toBe(400);
    expect((await request(`/${id}`, 'PATCH', { archived: 'false' })).status).toBe(400);
    expect((await request(`/${id}`, 'PATCH', { archived: true })).status).toBe(204);
    expect((await request(`/${id}`, 'PATCH', { name: '' })).status).toBe(400);
    expect((await request(`/${id}`, 'PATCH', { name: 'Renamed', archived: false })).status).toBe(400);
    expect((await request(`/${id}`, 'PATCH', { name: '  Renamed  ' })).status).toBe(204);
    expect((await request('/order', 'PUT', { archived: false, groupIds: [id] })).status).toBe(409);
    expect((await request('/order', 'PUT', { archived: true, groupIds: [id] })).status).toBe(204);
    expect((await request('/order', 'PUT', { archived: true, groupIds: ['other'] })).status).toBe(409);
    const payload = await (await request('')).json();
    expect(payload.groups).toMatchObject([
      { id, name: 'Renamed', archived: true, sessions: [{ id: 'parent', summary: 'Parent conversation', __provider: 'copilot' }] },
    ]);
    const otherToken = generateToken({ id: 2, username: 'second' });
    expect((await fetch(`${origin}/${id}`, { method: 'DELETE', headers: { Authorization: `Bearer ${otherToken}` } })).status).toBe(404);
    expect((await request(`/${id}`, 'DELETE')).status).toBe(204);
    expect((await request(`/${id}`, 'DELETE')).status).toBe(404);
    expect((await (await request('')).json()).groups).toEqual([]);
    expect(db.prepare("SELECT isArchived FROM sessions WHERE session_id='parent'").get().isArchived).toBe(0);
  } finally {
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});
