import express from 'express';
import { favoritesDb, FavoriteError } from '../modules/database/index.js';
import { getFavoriteSessions } from '../projects.js';

const router = express.Router();
const providers = new Set(['claude', 'copilot', 'codex', 'cursor', 'gemini']);
const handle = action => async (req, res, next) => {
  try {
    await action(req, res);
  } catch (error) {
    next(error);
  }
};

function validateIdentity(sessionId, provider) {
  if (typeof sessionId !== 'string' || !sessionId || sessionId.length > 512 || !providers.has(provider)) {
    throw new FavoriteError(400, 'A conversation ID and supported provider are required');
  }
}

router.get('/', handle(async (req, res) => {
  const groups = favoritesDb.getGroups(req.user.id);
  const sessions = await getFavoriteSessions(groups.flatMap(group => group.sessions));
  const byIdentity = new Map(sessions.map(session => [`${session.__provider}:${session.id}`, session]));
  res.json({
    groups: groups.map(group => ({
      ...group,
      sessions: group.sessions.map(row => byIdentity.get(`${row.provider}:${row.session_id}`)),
    })),
  });
}));

router.post('/', handle((req, res) => {
  res.status(201).json(favoritesDb.createGroup(req.user.id, req.body?.name));
}));

router.put('/order', handle((req, res) => {
  favoritesDb.reorderGroups(req.user.id, req.body?.archived, req.body?.groupIds);
  res.sendStatus(204);
}));

router.patch('/:groupId', handle((req, res) => {
  const body = req.body;
  if (!body || typeof body !== 'object' || Array.isArray(body) ||
      Object.keys(body).length !== 1 || !('name' in body || 'archived' in body)) {
    throw new FavoriteError(400, 'Provide either name or archived');
  }
  if ('name' in body) favoritesDb.renameGroup(req.user.id, req.params.groupId, body.name);
  else favoritesDb.setArchived(req.user.id, req.params.groupId, body.archived);
  res.sendStatus(204);
}));

router.delete('/:groupId', handle((req, res) => {
  favoritesDb.deleteGroup(req.user.id, req.params.groupId);
  res.sendStatus(204);
}));

router.post('/:groupId/sessions', handle((req, res) => {
  const { sessionId, provider } = req.body || {};
  validateIdentity(sessionId, provider);
  favoritesDb.addSession(req.user.id, req.params.groupId, sessionId, provider);
  res.sendStatus(204);
}));

router.delete('/:groupId/sessions/:sessionId', handle((req, res) => {
  validateIdentity(req.params.sessionId, req.query.provider);
  favoritesDb.removeSession(req.user.id, req.params.groupId, req.params.sessionId, req.query.provider);
  res.sendStatus(204);
}));

router.use((error, req, res, _next) => {
  if (error instanceof FavoriteError) {
    return res.status(error.status).json({ error: error.message });
  }
  console.error('[Favorites] Request failed:', error);
  res.status(500).json({ error: 'Unable to update favorite groups' });
});

export default router;
