// @vitest-environment node
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { beforeEach, expect, test } from 'vitest';

const source = readFileSync(new URL('./index.js', import.meta.url), 'utf8');
let routes;
let hidden;
let names;

beforeEach(() => {
  routes = new Map();
  hidden = new Map();
  names = new Map();
  // Exercise the registered handlers without starting the server, watchers or live DB.
  const providers = source.match(/^const VALID_PROVIDERS = .*;$/m)[0];
  const handlers = source.slice(
    source.indexOf('// Rename session endpoint'),
    source.indexOf('// Delete project endpoint'),
  );
  runInNewContext(`${providers}\n${handlers}`, {
    app: Object.fromEntries(['put', 'post', 'delete'].map(method => [
      method,
      (path, _auth, handler) => routes.set(`${method} ${path}`, handler),
    ])),
    authenticateToken: () => {},
    sessionNamesDb: {
      setName: (id, provider, name) => names.set(`${provider}:${id}`, name),
    },
    sessionDb: {
      hideFromRecents: (id, provider, activity) => hidden.set(`${provider}:${id}`, activity),
      unhideFromRecents: (id, provider) => hidden.delete(`${provider}:${id}`),
    },
    invalidateExcludedSessionIdsCache: () => {},
    console,
  });
});

async function request(method, body) {
  const res = {
    statusCode: 200,
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.body = payload; return this; },
  };
  await routes.get(`${method} /api/sessions/:sessionId/${method === 'put' ? 'rename' : 'hide'}`)(
    { params: { sessionId: 'copilot-session' }, body },
    res,
  );
  return res;
}

test('persists and removes a Copilot session hide marker', async () => {
  const lastActivity = '2026-11-10T08:00:00.000Z';
  const hideResponse = await request('post', { provider: 'copilot', lastActivity });
  expect(hideResponse.statusCode).toBe(200);
  expect(hidden.get('copilot:copilot-session')).toBe(lastActivity);

  const unhideResponse = await request('delete', { provider: 'copilot' });
  expect(unhideResponse.statusCode).toBe(200);
  expect(hidden.has('copilot:copilot-session')).toBe(false);
});

test('allows renaming a Copilot session', async () => {
  const response = await request('put', { provider: 'copilot', summary: ' New name ' });
  expect(response.statusCode).toBe(200);
  expect(names.get('copilot:copilot-session')).toBe('New name');
});

test('still rejects an unknown provider without hiding the session', async () => {
  const response = await request('post', {
    provider: 'unknown',
    lastActivity: '2026-11-10T08:00:00.000Z',
  });
  expect(response.statusCode).toBe(400);
  expect(hidden.size).toBe(0);
});
