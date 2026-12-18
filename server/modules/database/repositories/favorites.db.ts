import { randomUUID } from 'node:crypto';
import { getConnection } from '@/modules/database/connection.js';

export class FavoriteError extends Error {
  constructor(public status: number, message: string) {
    super(message);
    this.name = 'FavoriteError';
  }
}

type FavoriteGroupRow = {
  id: string;
  name: string;
  archived: number;
  position: number;
  created_at: string;
};

type FavoriteMemberRow = {
  group_id: string;
  session_id: string;
  provider_session_id: string | null;
  provider: string;
  project_path: string | null;
  jsonl_path: string | null;
  custom_name: string | null;
  generated_summary: string | null;
  claude_dir_name: string | null;
  updated_at: string;
};

function requireGroup(userId: number, groupId: string): FavoriteGroupRow {
  const group = getConnection().prepare(
    'SELECT id, name, archived, position, created_at FROM favorite_groups WHERE id = ? AND user_id = ?',
  ).get(groupId, userId) as FavoriteGroupRow | undefined;
  if (!group) throw new FavoriteError(404, 'Favorite group not found');
  return group;
}

function validateName(name: unknown): string {
  if (typeof name !== 'string' || !name.trim() || name.trim().length > 100) {
    throw new FavoriteError(400, 'Group name must contain 1 to 100 characters');
  }
  return name.trim();
}

export const favoritesDb = {
  createGroup(userId: number, name: unknown) {
    const validName = validateName(name);
    const id = randomUUID();
    getConnection().prepare(`INSERT INTO favorite_groups(id, user_id, name, position)
      VALUES (?, ?, ?, (SELECT COALESCE(MAX(position), 0) + 1 FROM favorite_groups WHERE user_id = ? AND archived = 0))`)
      .run(id, userId, validName, userId);
    return { ...requireGroup(userId, id), archived: false, sessions: [] };
  },

  getGroups(userId: number) {
    const db = getConnection();
    return db.transaction(() => {
      const groups = db.prepare(
        'SELECT id, name, archived, position, created_at FROM favorite_groups WHERE user_id = ? ORDER BY archived, position, created_at, rowid',
      ).all(userId) as FavoriteGroupRow[];
      const members = db.prepare(`
        SELECT m.group_id, s.session_id, s.provider_session_id, s.provider, s.project_path, s.jsonl_path,
               s.custom_name, s.generated_summary, s.updated_at, p.claude_dir_name
        FROM favorite_group_sessions m
        JOIN sessions s ON s.session_id = m.session_id AND s.provider = m.provider
        LEFT JOIN projects p ON p.project_path = s.project_path
        WHERE m.user_id = ?
        ORDER BY s.updated_at DESC, s.session_id
      `).all(userId) as FavoriteMemberRow[];
      const byGroup = new Map<string, FavoriteMemberRow[]>();
      for (const member of members) {
        const list = byGroup.get(member.group_id) || [];
        list.push(member);
        byGroup.set(member.group_id, list);
      }
      return groups.map(group => ({
        ...group,
        archived: Boolean(group.archived),
        sessions: byGroup.get(group.id) || [],
      }));
    })();
  },

  setArchived(userId: number, groupId: string, archived: unknown) {
    if (typeof archived !== 'boolean') throw new FavoriteError(400, 'archived must be a boolean');
    const db = getConnection();
    db.transaction(() => {
      const group = requireGroup(userId, groupId);
      if (Boolean(group.archived) === archived) return;
      db.prepare(`UPDATE favorite_groups SET archived = ?, position =
        (SELECT COALESCE(MAX(position), 0) + 1 FROM favorite_groups WHERE user_id = ? AND archived = ?)
        WHERE id = ? AND user_id = ?`).run(Number(archived), userId, Number(archived), groupId, userId);
    })();
  },

  reorderGroups(userId: number, archived: boolean, groupIds: unknown) {
    if (typeof archived !== 'boolean' || !Array.isArray(groupIds) ||
        !groupIds.every(id => typeof id === 'string') || new Set(groupIds).size !== groupIds.length) {
      throw new FavoriteError(400, 'A unique list of group IDs and archived status are required');
    }
    const db = getConnection();
    db.transaction(() => {
      const existing = db.prepare(`SELECT id FROM favorite_groups WHERE user_id = ? AND archived = ?
        ORDER BY position, created_at, rowid`).all(userId, Number(archived)) as { id: string }[];
      if (groupIds.length !== existing.length || !existing.every(({ id }) => groupIds.includes(id))) {
        throw new FavoriteError(409, 'Favorite groups changed; refresh before reordering');
      }
      const update = db.prepare('UPDATE favorite_groups SET position = ? WHERE id = ? AND user_id = ? AND archived = ?');
      groupIds.forEach((id, index) => update.run(index + 1, id, userId, Number(archived)));
    })();
  },

  renameGroup(userId: number, groupId: string, name: unknown) {
    const result = getConnection().prepare(
      'UPDATE favorite_groups SET name = ? WHERE id = ? AND user_id = ?',
    ).run(validateName(name), groupId, userId);
    if (!result.changes) throw new FavoriteError(404, 'Favorite group not found');
  },

  deleteGroup(userId: number, groupId: string) {
    const db = getConnection();
    db.transaction(() => {
      requireGroup(userId, groupId);
      db.prepare('DELETE FROM favorite_group_sessions WHERE user_id = ? AND group_id = ?').run(userId, groupId);
      db.prepare('DELETE FROM favorite_groups WHERE id = ? AND user_id = ?').run(groupId, userId);
    })();
  },

  addSession(userId: number, groupId: string, sessionId: string, provider: string) {
    const db = getConnection();
    db.transaction(() => {
      const group = requireGroup(userId, groupId);
      if (group.archived) throw new FavoriteError(409, 'Restore this group before adding conversations');
      const session = db.prepare('SELECT session_id FROM sessions WHERE session_id = ? AND provider = ?')
        .get(sessionId, provider);
      if (!session) throw new FavoriteError(404, 'Conversation not found');
      const existing = db.prepare(
        'SELECT group_id FROM favorite_group_sessions WHERE user_id = ? AND session_id = ? AND provider = ?',
      ).get(userId, sessionId, provider) as { group_id: string } | undefined;
      if (existing?.group_id === groupId) return;
      if (existing) throw new FavoriteError(409, 'Conversation already belongs to another favorite group');
      db.prepare('INSERT INTO favorite_group_sessions(user_id, group_id, session_id, provider) VALUES (?, ?, ?, ?)')
        .run(userId, groupId, sessionId, provider);
    })();
  },

  removeSession(userId: number, groupId: string, sessionId: string, provider: string) {
    const db = getConnection();
    db.transaction(() => {
      requireGroup(userId, groupId);
      db.prepare(
        'DELETE FROM favorite_group_sessions WHERE user_id = ? AND group_id = ? AND session_id = ? AND provider = ?',
      ).run(userId, groupId, sessionId, provider);
    })();
  },
};
