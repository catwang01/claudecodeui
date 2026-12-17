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
    'SELECT id, name, archived, created_at FROM favorite_groups WHERE id = ? AND user_id = ?',
  ).get(groupId, userId) as FavoriteGroupRow | undefined;
  if (!group) throw new FavoriteError(404, 'Favorite group not found');
  return group;
}

export const favoritesDb = {
  createGroup(userId: number, name: unknown) {
    if (typeof name !== 'string' || !name.trim() || name.trim().length > 100) {
      throw new FavoriteError(400, 'Group name must contain 1 to 100 characters');
    }
    const id = randomUUID();
    getConnection().prepare('INSERT INTO favorite_groups(id, user_id, name) VALUES (?, ?, ?)')
      .run(id, userId, name.trim());
    return { ...requireGroup(userId, id), archived: false, sessions: [] };
  },

  getGroups(userId: number) {
    const db = getConnection();
    return db.transaction(() => {
      const groups = db.prepare(
        'SELECT id, name, archived, created_at FROM favorite_groups WHERE user_id = ? ORDER BY created_at, rowid',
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
    const result = getConnection().prepare(
      'UPDATE favorite_groups SET archived = ? WHERE id = ? AND user_id = ?',
    ).run(Number(archived), groupId, userId);
    if (!result.changes) throw new FavoriteError(404, 'Favorite group not found');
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
