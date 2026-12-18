import type { Database } from 'better-sqlite3';
import { getConnection } from '@/modules/database/connection.js';
import {
  API_KEYS_TABLE_SCHEMA_SQL,
  AUTO_DOC_SESSIONS_SCHEMA_SQL,
  FAVORITE_GROUPS_SCHEMA_SQL,
  GITHUB_TOKENS_TABLE_SCHEMA_SQL,
  LAST_SCANNED_AT_SQL,
  PROJECTS_TABLE_SCHEMA_SQL,
  PUSH_SUBSCRIPTIONS_TABLE_SCHEMA_SQL,
  SCHEDULED_TASK_PRESET_TASKS_TABLE_SCHEMA_SQL,
  SCHEDULED_TASK_PRESETS_TABLE_SCHEMA_SQL,
  SCHEDULED_TASK_RUNS_TABLE_SCHEMA_SQL,
  SCHEDULED_TASKS_TABLE_SCHEMA_SQL,
  SESSION_FILE_CACHE_SCHEMA_SQL,
  SESSION_FORK_PARENTS_SCHEMA_SQL,
  SESSION_HIDDEN_FROM_RECENTS_SCHEMA_SQL,
  SESSION_NAMES_SCHEMA_SQL,
  SESSION_READ_STATE_SCHEMA_SQL,
  SESSION_SUMMARY_STATE_SCHEMA_SQL,
  SESSIONS_TABLE_SCHEMA_SQL,
  USER_CREDENTIALS_TABLE_SCHEMA_SQL,
  USER_NOTIFICATION_PREFERENCES_TABLE_SCHEMA_SQL,
  USER_SETTINGS_TABLE_SCHEMA_SQL,
  USER_TABLE_SCHEMA_SQL,
  VAPID_KEYS_TABLE_SCHEMA_SQL,
} from '@/modules/database/schema.js';

type TableInfoRow = { name: string; pk: number };

const tableExists = (db: Database, name: string): boolean =>
  Boolean(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(name));

const columnExists = (db: Database, table: string, column: string): boolean => {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as TableInfoRow[];
  return cols.some(c => c.name === column);
};

const addColumnIfMissing = (db: Database, table: string, column: string, type: string): void => {
  if (!columnExists(db, table, column)) {
    console.log(`Running migration: Adding ${column} to ${table}`);
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
  }
};

const migrateLegacySessionNames = (db: Database): void => {
  if (!tableExists(db, 'session_names')) return;
  if (tableExists(db, 'sessions')) {
    // Copy data to sessions but keep session_names alive until all callers are migrated
    console.log('Running migration: Copying session_names into sessions (keeping session_names for backward compat)');
    db.exec(`
      INSERT INTO sessions (session_id, provider, custom_name, created_at, updated_at)
      SELECT session_id, COALESCE(provider,'claude'), custom_name,
             COALESCE(created_at, CURRENT_TIMESTAMP), COALESCE(updated_at, CURRENT_TIMESTAMP)
      FROM session_names WHERE true
      ON CONFLICT(session_id) DO UPDATE SET
        custom_name = COALESCE(excluded.custom_name, sessions.custom_name),
        updated_at  = COALESCE(excluded.updated_at, sessions.updated_at)
    `);
  } else {
    console.log('Running migration: Renaming session_names to sessions');
    db.exec('ALTER TABLE session_names RENAME TO sessions');
  }
};

const migrateLegacyAutoSummary = (db: Database): void => {
  if (tableExists(db, 'auto_summary_sessions')) {
    db.exec('INSERT OR IGNORE INTO auto_doc_sessions SELECT * FROM auto_summary_sessions');
    db.exec('DROP TABLE auto_summary_sessions');
  }
  const configKeyMap: Record<string, string> = {
    auto_summary_interval_ms: 'auto_doc_interval_ms',
    auto_summary_prompt: 'auto_doc_prompt',
    auto_summary_min_message_count: 'auto_doc_min_message_count',
    auto_summary_hide_sessions: 'auto_doc_hide_sessions',
  };
  for (const [old, next] of Object.entries(configKeyMap)) {
    const row = db.prepare('SELECT value FROM app_config WHERE key=?').get(old) as { value: string } | undefined;
    if (row) {
      db.prepare('INSERT INTO app_config (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(next, row.value);
      db.prepare('DELETE FROM app_config WHERE key=?').run(old);
    }
  }
};

export function runMigrations(): void {
  const db = getConnection();

  // Core tables
  db.exec(USER_TABLE_SCHEMA_SQL);
  db.exec(API_KEYS_TABLE_SCHEMA_SQL);
  db.exec(USER_CREDENTIALS_TABLE_SCHEMA_SQL);
  db.exec(USER_NOTIFICATION_PREFERENCES_TABLE_SCHEMA_SQL);
  db.exec(VAPID_KEYS_TABLE_SCHEMA_SQL);
  db.exec(PUSH_SUBSCRIPTIONS_TABLE_SCHEMA_SQL);
  db.exec(GITHUB_TOKENS_TABLE_SCHEMA_SQL);
  db.exec(PROJECTS_TABLE_SCHEMA_SQL);
  db.exec(SESSIONS_TABLE_SCHEMA_SQL);
  db.exec(LAST_SCANNED_AT_SQL);

  // Local-only tables
  db.exec(USER_SETTINGS_TABLE_SCHEMA_SQL);
  db.exec(SESSION_SUMMARY_STATE_SCHEMA_SQL);
  db.exec(AUTO_DOC_SESSIONS_SCHEMA_SQL);
  db.exec(SESSION_FORK_PARENTS_SCHEMA_SQL);
  db.exec(SESSION_FILE_CACHE_SCHEMA_SQL);
  db.exec(SESSION_HIDDEN_FROM_RECENTS_SCHEMA_SQL);
  db.exec(SESSION_NAMES_SCHEMA_SQL);
  db.exec(SESSION_READ_STATE_SCHEMA_SQL);
  db.exec(FAVORITE_GROUPS_SCHEMA_SQL);
  const favoriteColumns = db.prepare('PRAGMA table_info(favorite_groups)').all() as { name: string }[];
  if (!favoriteColumns.some(column => column.name === 'position')) {
    db.exec('ALTER TABLE favorite_groups ADD COLUMN position INTEGER NOT NULL DEFAULT 0');
  }
  db.exec(SCHEDULED_TASKS_TABLE_SCHEMA_SQL);
  db.exec(SCHEDULED_TASK_RUNS_TABLE_SCHEMA_SQL);
  // Presets (docs section 10.2), in foreign-key order.
  db.exec(SCHEDULED_TASK_PRESETS_TABLE_SCHEMA_SQL);
  db.exec(SCHEDULED_TASK_PRESET_TASKS_TABLE_SCHEMA_SQL);

  // Indexes
  db.exec('CREATE INDEX IF NOT EXISTS idx_users_username ON users(username)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_api_keys_key ON api_keys(api_key)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_api_keys_user_id ON api_keys(user_id)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_sessions_project_path ON sessions(project_path)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_projects_path ON projects(project_path)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_session_file_cache_session ON session_file_cache(session_id)');
  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_session_fork_parents_identity
    ON session_fork_parents(fork_session_id, provider)
  `);

  // Session origin lookup (docs section 9.1). Databases created before this feature get the
  // index here as well as through the table schema string above; both are idempotent.
  db.exec('CREATE INDEX IF NOT EXISTS idx_scheduled_task_runs_session ON scheduled_task_runs(session_id)');

  // Column additions (idempotent)
  addColumnIfMissing(db, 'users', 'git_name', 'TEXT');
  addColumnIfMissing(db, 'users', 'git_email', 'TEXT');
  addColumnIfMissing(db, 'users', 'has_completed_onboarding', 'BOOLEAN DEFAULT 0');
  addColumnIfMissing(db, 'projects', 'claude_dir_name', 'TEXT DEFAULT NULL');
  addColumnIfMissing(db, 'sessions', 'generated_summary', 'TEXT');
  addColumnIfMissing(db, 'session_file_cache', 'generated_summary', 'TEXT');
  const hadProviderSessionId = columnExists(db, 'sessions', 'provider_session_id');
  addColumnIfMissing(db, 'sessions', 'provider_session_id', 'TEXT');
  if (!hadProviderSessionId) {
    db.exec(`
      UPDATE sessions
      SET provider_session_id = session_id
      WHERE provider = 'copilot' AND provider_session_id IS NULL
    `);
  }
  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_sessions_provider_session
    ON sessions(provider, provider_session_id)
    WHERE provider_session_id IS NOT NULL
  `);

  // Script gate columns (docs section 7). Databases created before the feature keep
  // their rows untouched: the new columns default to NULL and behave as before.
  addColumnIfMissing(db, 'scheduled_tasks', 'command', 'TEXT');
  addColumnIfMissing(db, 'scheduled_tasks', 'command_timeout_seconds', 'INTEGER');
  addColumnIfMissing(db, 'scheduled_task_runs', 'script_exit_code', 'INTEGER');
  addColumnIfMissing(db, 'scheduled_task_runs', 'script_output', 'TEXT');
  addColumnIfMissing(db, 'scheduled_task_runs', 'prompt_used', 'TEXT');

  // Preset installation link (docs section 10.2). Rows created before the feature keep
  // NULL and behave exactly as before. The index is created here (not in the table DDL)
  // because on an existing database the column only appears through the ALTER above.
  addColumnIfMissing(db, 'scheduled_tasks', 'preset_id', 'TEXT');
  addColumnIfMissing(db, 'scheduled_tasks', 'preset_task_id', 'TEXT');
  db.exec('CREATE INDEX IF NOT EXISTS idx_scheduled_tasks_preset ON scheduled_tasks(preset_id)');

  // Parametrized scheduled tasks (docs section 12.4). Additive only: existing rows
  // keep NULL, which reads as [] and reproduces the pre-§12 environment exactly.
  addColumnIfMissing(db, 'scheduled_tasks', 'params_json', 'TEXT');
  addColumnIfMissing(db, 'scheduled_task_runs', 'params_json', 'TEXT');
  addColumnIfMissing(db, 'scheduled_task_preset_tasks', 'params_json', 'TEXT');

  // Running count (docs section 14.1). Additive: existing runs keep agent_started_at
  // NULL and therefore never count as "running" after the upgrade.
  addColumnIfMissing(db, 'scheduled_task_runs', 'agent_started_at', 'TEXT');

  // Conflict policy (docs section 17). Additive with a non-null default so every
  // existing task reads as 'skip', exactly the pre-§17 behaviour.
  addColumnIfMissing(db, 'scheduled_tasks', 'conflict_policy', "TEXT NOT NULL DEFAULT 'skip'");

  // Tags (docs section 19). Additive: existing rows keep NULL, which reads as [].
  addColumnIfMissing(db, 'scheduled_tasks', 'tags_json', 'TEXT');

  // Multi-project tasks (docs section 22). Additive: existing tasks keep NULL and
  // read as a single-project task (projectPaths = [project_path]); existing runs
  // keep project_path NULL and read as the task's project_path.
  addColumnIfMissing(db, 'scheduled_tasks', 'project_paths_json', 'TEXT');
  addColumnIfMissing(db, 'scheduled_task_runs', 'project_path', 'TEXT');

  // Data migrations
  migrateLegacySessionNames(db);

  const autoMigrate = db.transaction(() => migrateLegacyAutoSummary(db));
  autoMigrate();

  // Clear stale Copilot session_file_cache entries where session_id was not extracted
  // (old bug: getSessionFileMeta did not handle Copilot events.jsonl format, leaving
  //  session_id = NULL which caused buildSessionsFromCache to always show "New Session").
  // Deleting these rows forces a re-scan with the fixed parser on next access.
  const staleCount = db.prepare(
    `DELETE FROM session_file_cache
     WHERE file_path LIKE '%session-state%events.jsonl'
       AND session_id IS NULL`
  ).run().changes;
  if (staleCount > 0) {
    console.log(`Migration: Cleared ${staleCount} stale Copilot session_file_cache entries (will re-scan on next access).`);
  }

  console.log('Database migrations completed');
}
