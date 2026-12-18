/**
 * PROJECT DISCOVERY AND MANAGEMENT SYSTEM
 * ========================================
 * 
 * This module manages project discovery for both Claude CLI and Cursor CLI sessions.
 * 
 * ## Architecture Overview
 * 
 * 1. **Claude Projects** (stored in ~/.claude/projects/)
 *    - Each project is a directory named with the project path encoded (/ replaced with -)
 *    - Contains .jsonl files with conversation history including 'cwd' field
 *    - Project metadata stored in ~/.claude/project-config.json
 * 
 * 2. **Cursor Projects** (stored in ~/.cursor/chats/)
 *    - Each project directory is named with MD5 hash of the absolute project path
 *    - Example: /Users/john/myproject -> MD5 -> a1b2c3d4e5f6...
 *    - Contains session directories with SQLite databases (store.db)
 *    - Project path is NOT stored in the database - only in the MD5 hash
 * 
 * ## Project Discovery Strategy
 * 
 * 1. **Claude Projects Discovery**:
 *    - Scan ~/.claude/projects/ directory for Claude project folders
 *    - Extract actual project path from .jsonl files (cwd field)
 *    - Fall back to decoded directory name if no sessions exist
 * 
 * 2. **Cursor Sessions Discovery**:
 *    - For each KNOWN project (from Claude or manually added)
 *    - Compute MD5 hash of the project's absolute path
 *    - Check if ~/.cursor/chats/{md5_hash}/ directory exists
 *    - Read session metadata from SQLite store.db files
 * 
 * 3. **Manual Project Addition**:
 *    - Users can manually add project paths via UI
 *    - Stored in ~/.claude/project-config.json with 'manuallyAdded' flag
 *    - Allows discovering Cursor sessions for projects without Claude sessions
 * 
 * ## Critical Limitations
 * 
 * - **CANNOT discover Cursor-only projects**: From a quick check, there was no mention of
 *   the cwd of each project. if someone has the time, you can try to reverse engineer it.
 * 
 * - **Project relocation breaks history**: If a project directory is moved or renamed,
 *   the MD5 hash changes, making old Cursor sessions inaccessible unless the old
 *   path is known and manually added.
 * 
 * ## Error Handling
 * 
 * - Missing ~/.claude directory is handled gracefully with automatic creation
 * - ENOENT errors are caught and handled without crashing
 * - Empty arrays returned when no projects/sessions exist
 * 
 * ## Caching Strategy
 * 
 * - Project directory extraction is cached to minimize file I/O
 * - Cache is cleared when project configuration changes
 * - Session data is fetched on-demand, not cached
 */

import { promises as fs } from 'fs';
import fsSync from 'fs';
import path from 'path';
import readline from 'readline';
import crypto from 'crypto';
import { spawn } from 'child_process';
import sqlite3 from 'sqlite3';
import { open } from 'sqlite';
import os from 'os';
import sessionManager from './sessionManager.js';
import { applyCustomSessionNames, applyHiddenFromRecents, applyScheduledTaskOrigin, applyReadState, applyForkParent, sessionDb, sessionFileCache, userDb, userSettingsDb } from './database/db.js';
import { projectsDb, sessionsDb } from './modules/database/index.js';
import { canonicalizeProjectPath } from './modules/database/repositories/projects.db.js';
import { claudeSessionSynchronizer } from './modules/providers/list/claude/claude-session-synchronizer.provider.js';
import { matchesExcludePattern } from '../shared/excludePatterns.js';
import { findConversationCandidates } from './utils/conversation-search-candidates.js';

/**
 * Reads project exclude patterns from the first user's settings (server-side).
 * These are stored in user_settings under key 'claude-settings' as JSON
 * { projectExcludePatterns: string[] }.
 * Returns an array of regex pattern strings.
 */
function getServerExcludePatterns() {
  try {
    const firstUser = userDb.getFirstUser();
    if (!firstUser) return [];
    const raw = userSettingsDb.get(firstUser.id, 'claude-settings');
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed?.projectExcludePatterns) ? parsed.projectExcludePatterns : [];
  } catch {
    return [];
  }
}

async function getProjectGitBranch(projectPath) {
  const run = (args) => new Promise((resolve, reject) => {
    const child = spawn('git', args, { cwd: projectPath, shell: false });
    let out = '';
    // Kill the git process after 3s to prevent indefinite hangs (git lock, network, etc.)
    const killTimer = setTimeout(() => { child.kill(); reject(new Error('git timeout')); }, 3000);
    child.stdout.on('data', (d) => { out += d; });
    child.on('close', (code) => { clearTimeout(killTimer); code === 0 ? resolve(out.trim()) : reject(new Error(`exit ${code}`)); });
    child.on('error', (err) => { clearTimeout(killTimer); reject(err); });
  });
  try {
    const branch = await run(['symbolic-ref', '--short', 'HEAD']);
    if (branch) return branch;
  } catch { /* fall through */ }
  try {
    return await run(['rev-parse', '--abbrev-ref', 'HEAD']);
  } catch {
    return null;
  }
}

// Import TaskMaster detection functions
async function detectTaskMasterFolder(projectPath) {
  try {
    const taskMasterPath = path.join(projectPath, '.taskmaster');

    // Check if .taskmaster directory exists
    try {
      const stats = await fs.stat(taskMasterPath);
      if (!stats.isDirectory()) {
        return {
          hasTaskmaster: false,
          reason: '.taskmaster exists but is not a directory'
        };
      }
    } catch (error) {
      if (error.code === 'ENOENT') {
        return {
          hasTaskmaster: false,
          reason: '.taskmaster directory not found'
        };
      }
      throw error;
    }

    // Check for key TaskMaster files
    const keyFiles = [
      'tasks/tasks.json',
      'config.json'
    ];

    const fileStatus = {};
    let hasEssentialFiles = true;

    for (const file of keyFiles) {
      const filePath = path.join(taskMasterPath, file);
      try {
        await fs.access(filePath);
        fileStatus[file] = true;
      } catch (error) {
        fileStatus[file] = false;
        if (file === 'tasks/tasks.json') {
          hasEssentialFiles = false;
        }
      }
    }

    // Parse tasks.json if it exists for metadata
    let taskMetadata = null;
    if (fileStatus['tasks/tasks.json']) {
      try {
        const tasksPath = path.join(taskMasterPath, 'tasks/tasks.json');
        const tasksContent = await fs.readFile(tasksPath, 'utf8');
        const tasksData = JSON.parse(tasksContent);

        // Handle both tagged and legacy formats
        let tasks = [];
        if (tasksData.tasks) {
          // Legacy format
          tasks = tasksData.tasks;
        } else {
          // Tagged format - get tasks from all tags
          Object.values(tasksData).forEach(tagData => {
            if (tagData.tasks) {
              tasks = tasks.concat(tagData.tasks);
            }
          });
        }

        // Calculate task statistics
        const stats = tasks.reduce((acc, task) => {
          acc.total++;
          acc[task.status] = (acc[task.status] || 0) + 1;

          // Count subtasks
          if (task.subtasks) {
            task.subtasks.forEach(subtask => {
              acc.subtotalTasks++;
              acc.subtasks = acc.subtasks || {};
              acc.subtasks[subtask.status] = (acc.subtasks[subtask.status] || 0) + 1;
            });
          }

          return acc;
        }, {
          total: 0,
          subtotalTasks: 0,
          pending: 0,
          'in-progress': 0,
          done: 0,
          review: 0,
          deferred: 0,
          cancelled: 0,
          subtasks: {}
        });

        taskMetadata = {
          taskCount: stats.total,
          subtaskCount: stats.subtotalTasks,
          completed: stats.done || 0,
          pending: stats.pending || 0,
          inProgress: stats['in-progress'] || 0,
          review: stats.review || 0,
          completionPercentage: stats.total > 0 ? Math.round((stats.done / stats.total) * 100) : 0,
          lastModified: (await fs.stat(tasksPath)).mtime.toISOString()
        };
      } catch (parseError) {
        console.warn('Failed to parse tasks.json:', parseError.message);
        taskMetadata = { error: 'Failed to parse tasks.json' };
      }
    }

    return {
      hasTaskmaster: true,
      hasEssentialFiles,
      files: fileStatus,
      metadata: taskMetadata,
      path: taskMasterPath
    };

  } catch (error) {
    console.error('Error detecting TaskMaster folder:', error);
    return {
      hasTaskmaster: false,
      reason: `Error checking directory: ${error.message}`
    };
  }
}

// Cache for extracted project directories
const projectDirectoryCache = new Map();

// TTL cache for expensive per-project operations called on every getProjects() invocation.
// Watcher fires up to every 300-500ms; without caching each call spawns git, opens SQLite,
// reads package.json, etc. for every project, saturating the libuv 4-thread pool.
const PROJECT_META_TTL_MS = 30_000; // 30 seconds

/**
 * Simple concurrency limiter — at most `limit` async tasks run simultaneously.
 * Remaining tasks queue and start as slots free up.
 *
 * Usage:
 *   const run = makeConcurrencyLimiter(3);
 *   await Promise.all(items.map(item => run(() => processItem(item))));
 */
function makeConcurrencyLimiter(limit) {
  let active = 0;
  const queue = [];
  const next = () => {
    if (active < limit && queue.length) {
      active++;
      const { fn, resolve, reject } = queue.shift();
      Promise.resolve().then(fn).then(
        (v) => { active--; resolve(v); next(); },
        (e) => { active--; reject(e); next(); }
      );
    }
  };
  return (fn) => new Promise((resolve, reject) => { queue.push({ fn, resolve, reject }); next(); });
}

// Concurrency-limited, deduplicated fire-and-forget for getSessionFileMeta backfill.
// Without this, buildSessionsFromCache would fire 10,000+ concurrent fs.open calls on
// startup (one per session with cache miss), saturating the fd table and causing
// child_process.spawn to fail with EBADF.
const _runFileMeta = makeConcurrencyLimiter(20); // at most 20 concurrent file opens
const _pendingFileMeta = new Set();              // dedup: skip if already queued

function scheduleSessionFileMeta(filePath) {
  if (_pendingFileMeta.has(filePath)) return;
  _pendingFileMeta.add(filePath);
  _runFileMeta(() => getSessionFileMeta(filePath).catch(() => {}))
    .finally(() => _pendingFileMeta.delete(filePath));
}

function getSessionTitle(row, cached) {
  const message = cached?.last_user_message || cached?.last_assistant_message;
  return row.custom_name
    || row.generated_summary
    || cached?.generated_summary
    || (message ? (message.length > 50 ? message.slice(0, 50) + '...' : message) : null);
}

async function refreshMissingSessionTitles(rows) {
  const cacheMap = sessionFileCache.getBatch(rows.map(row => row.jsonl_path).filter(Boolean));
  const paths = new Set(rows
    .filter(row => {
      if (!row.jsonl_path) return false;
      const cached = cacheMap.get(row.jsonl_path);
      return !cached?.session_id || !getSessionTitle(row, cached);
    })
    .map(row => row.jsonl_path));
  await Promise.all([...paths].map(filePath => _runFileMeta(async () => {
    try {
      await getSessionFileMeta(filePath);
    } catch (error) {
      console.warn(`[WARN] Failed to refresh session title from ${filePath}:`, error.message);
    }
  })));
}

function makeTtlCache() {
  const store = new Map();    // key → { value, time }
  const inflight = new Map(); // key → Promise  (in-flight dedup)
  return {
    get(key) {
      const entry = store.get(key);
      if (!entry) return undefined;
      if (Date.now() - entry.time > PROJECT_META_TTL_MS) { store.delete(key); return undefined; }
      return entry.value;
    },
    set(key, value) { store.set(key, { value, time: Date.now() }); },
    delete(key) { store.delete(key); },
    clear() { store.clear(); inflight.clear(); },
    /**
     * Fetch with dedup: if a fetch for this key is already in-flight, wait for it
     * instead of spawning a parallel fetch (cache stampede prevention).
     * A 5-second timeout guards against hung git/SQLite promises that would otherwise
     * keep all future callers waiting indefinitely (observed: up to 635s / 10 min hangs).
     */
    async fetchOnce(key, fetchFn, timeoutMs = 5000) {
      const cached = this.get(key);
      if (cached !== undefined) return cached;
      if (inflight.has(key)) return inflight.get(key);
      let timerId;
      const timeout = new Promise((_, reject) => {
        timerId = setTimeout(() => reject(new Error(`fetchOnce timeout after ${timeoutMs}ms: ${String(key).slice(-40)}`)), timeoutMs);
      });
      const p = Promise.race([Promise.resolve().then(() => fetchFn()), timeout]).then(value => {
        clearTimeout(timerId);
        this.set(key, value);
        inflight.delete(key);
        return value;
      }).catch(err => {
        clearTimeout(timerId);
        inflight.delete(key);
        throw err;
      });
      inflight.set(key, p);
      return p;
    },
  };
}

const _cursorSessionsCache = makeTtlCache();
const _taskMasterCache    = makeTtlCache();
const _displayNameCache   = makeTtlCache(); // keyed by projectPath; effectively permanent (package.json rarely changes)
const _geminiCliCache     = makeTtlCache();

// In-memory cache for getSessionMessages results, keyed by sessionId.
// Invalidated when the JSONL file's mtime or size changes (active sessions get new writes).
// Entries: { mtime, size, result }
const sessionMessagesCache = new Map(); // sessionId → { mtime, size, messages, usedIds, agentToolsCache }
function _sessionMessagesCacheSet(sessionId, mtime, size, messages, usedIds, agentToolsCache) {
  sessionMessagesCache.set(sessionId, { mtime, size, messages, usedIds, agentToolsCache });
}
function clearSessionMessagesCache(sessionId) {
  if (sessionId) sessionMessagesCache.delete(sessionId);
  else sessionMessagesCache.clear();
}

// Clear cache when needed (called when project files change)
function clearProjectDirectoryCache() {
  projectDirectoryCache.clear();
}

// ── Project path availability (issue #16) ────────────────────────────────────
// A DB project row can point at a directory the user deleted. We surface that as
// project.availability instead of hiding or deleting the project, and only errors
// that prove the path is gone (ENOENT/ENOTDIR) downgrade it to 'missing'.
// Permission/transient errors (EACCES/EPERM/EBUSY/ENOTCONN/EIO/EMFILE/timeout)
// keep the project available with a reason the UI can show, so an unmounted
// external disk or a permissions problem can never make a project disappear or be
// archived by mistake.
const PROJECT_PATH_MISSING_ERROR_CODES = new Set(['ENOENT', 'ENOTDIR']);
const PROJECT_AVAILABILITY_TIMEOUT_MS = 1500;

function statWithTimeout(targetPath, timeoutMs) {
  if (!timeoutMs || timeoutMs <= 0) return fs.stat(targetPath);
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error(`Path check timed out after ${timeoutMs}ms: ${targetPath}`);
      err.code = 'ETIMEDOUT';
      reject(err);
    }, timeoutMs);
  });
  return Promise.race([fs.stat(targetPath), timeout]).finally(() => clearTimeout(timer));
}

/**
 * Classify a project path without ever treating a non-ENOENT error as "missing".
 * @param {string} projectPath
 * @param {{timeoutMs?: number}} [options]
 * @returns {Promise<{status: 'available'|'missing', available: boolean, readable: boolean|null, reason: string|null, errorCode: string|null}>}
 */
async function getProjectPathAvailability(projectPath, { timeoutMs = PROJECT_AVAILABILITY_TIMEOUT_MS } = {}) {
  if (!projectPath || typeof projectPath !== 'string') {
    return { status: 'missing', available: false, readable: false, reason: 'empty_path', errorCode: null };
  }

  try {
    const stats = await statWithTimeout(projectPath, timeoutMs);
    if (!stats.isDirectory()) {
      return { status: 'missing', available: false, readable: false, reason: 'not_a_directory', errorCode: 'ENOTDIR' };
    }
    return { status: 'available', available: true, readable: true, reason: null, errorCode: null };
  } catch (error) {
    if (PROJECT_PATH_MISSING_ERROR_CODES.has(error.code)) {
      return {
        status: 'missing',
        available: false,
        readable: false,
        reason: error.code === 'ENOTDIR' ? 'not_a_directory' : 'not_found',
        errorCode: error.code,
      };
    }

    // The path may still exist — an unmounted volume, a permission problem, an I/O error or a
    // hung stat must NOT hide or archive the project. Keep it available and report the reason.
    const reason = error.code === 'EACCES' || error.code === 'EPERM'
      ? 'permission_denied'
      : (error.code === 'ETIMEDOUT' ? 'check_timeout' : 'check_failed');
    return { status: 'available', available: true, readable: false, reason, errorCode: error.code || null };
  }
}

// Module-level cache for the Codex sessions index.
// buildCodexSessionsIndex() recursively scans and parses all ~/.codex/sessions files,
// which is expensive (can be 10-60s on cold disk). Cache it with a short TTL so
// repeated getProjects() calls (e.g. WebSocket refresh) don't rebuild from scratch.
let _codexIndexCache = null;
let _codexIndexCacheTime = 0;
const CODEX_INDEX_TTL_MS = 30_000; // 30 seconds

async function getCachedCodexIndex() {
  const now = Date.now();
  if (!_codexIndexCache || now - _codexIndexCacheTime > CODEX_INDEX_TTL_MS) {
    _codexIndexCache = await buildCodexSessionsIndex();
    _codexIndexCacheTime = now;
  }
  return _codexIndexCache;
}

function invalidateCodexIndexCache() {
  _codexIndexCache = null;
  _codexIndexCacheTime = 0;
}

// Load project configuration file
async function loadProjectConfig() {
  const configPath = path.join(os.homedir(), '.claude', 'project-config.json');
  try {
    const configData = await fs.readFile(configPath, 'utf8');
    return JSON.parse(configData);
  } catch (error) {
    // Return empty config if file doesn't exist
    return {};
  }
}

// Save project configuration file
async function saveProjectConfig(config) {
  const claudeDir = path.join(os.homedir(), '.claude');
  const configPath = path.join(claudeDir, 'project-config.json');

  // Ensure the .claude directory exists
  try {
    await fs.mkdir(claudeDir, { recursive: true });
  } catch (error) {
    if (error.code !== 'EEXIST') {
      throw error;
    }
  }

  await fs.writeFile(configPath, JSON.stringify(config, null, 2), 'utf8');
}

// Generate better display name from path
async function generateDisplayName(projectName, actualProjectDir = null) {
  // Use actual project directory if provided, otherwise decode from project name
  let projectPath = actualProjectDir || projectName.replace(/-/g, '/');

  // Try to read package.json from the project path
  try {
    const packageJsonPath = path.join(projectPath, 'package.json');
    const packageData = await fs.readFile(packageJsonPath, 'utf8');
    const packageJson = JSON.parse(packageData);

    // Return the name from package.json if it exists
    if (packageJson.name) {
      return packageJson.name;
    }
  } catch (error) {
    // Fall back to path-based naming if package.json doesn't exist or can't be read
  }

  // Extract the last folder name from the path (works for both Unix and Windows paths)
  const basename = path.basename(projectPath);
  return basename || projectPath;
}

// Read the first cwd value found in a JSONL file, then stop reading.
// Awaits actual fd close before returning to prevent pending-close fd accumulation
// when called in a sequential loop (e.g. extractProjectDirectory for many sessions).
function readFirstCwdFromJsonl(filePath) {
  return new Promise((resolve) => {
    const fileStream = fsSync.createReadStream(filePath);
    const rl = readline.createInterface({ input: fileStream, crlfDelay: Infinity });
    let resolved = false;
    let streamClosed = false;

    // Register before any I/O so we never miss the 'close' event.
    fileStream.once('close', () => { streamClosed = true; });

    function finish(cwd) {
      if (resolved) return;
      resolved = true;
      rl.close();
      if (streamClosed) {
        resolve(cwd);
      } else {
        fileStream.once('close', () => resolve(cwd));
        fileStream.destroy();
      }
    }

    rl.on('line', (line) => {
      if (resolved || !line.trim()) return;
      try {
        const entry = JSON.parse(line);
        if (entry.cwd) finish(entry.cwd);
      } catch { /* skip malformed lines */ }
    });

    rl.on('close', () => finish(null));
    fileStream.on('error', () => finish(null));
  });
}

// Converts an absolute project path to the Claude directory name.
// Matches Claude CLI's aO() function: replace(/[^a-zA-Z0-9]/g, "-")
// e.g. Mac:  /Users/foo/myproject   → -Users-foo-myproject
// e.g. Win:  C:\Users\foo\myproject → C--Users-foo-myproject
function pathToClaudeProjectName(absolutePath) {
  return absolutePath.replace(/[^a-zA-Z0-9]/g, '-');
}

// Extract the actual project directory from JSONL sessions (with caching)
async function extractProjectDirectory(projectName) {
  // Check cache first
  if (projectDirectoryCache.has(projectName)) {
    return projectDirectoryCache.get(projectName);
  }

  // Check DB for manually added projects
  try {
    const dbProjects = projectsDb.getAllProjects();
    const match = dbProjects.find(p => pathToClaudeProjectName(p.project_path) === projectName);
    if (match) {
      projectDirectoryCache.set(projectName, match.project_path);
      return match.project_path;
    }
  } catch { /* DB not ready, ignore */ }

  const projectDir = path.join(os.homedir(), '.claude', 'projects', projectName);
  let extractedPath;

  try {
    // Check if the project directory exists
    await fs.access(projectDir);

    const files = await fs.readdir(projectDir);
    const jsonlFiles = files.filter(file => file.endsWith('.jsonl'));

    if (jsonlFiles.length === 0) {
      // Fall back to decoded project name if no sessions
      extractedPath = projectName.replace(/-/g, '/');
    } else {
      // Sort files by mtime descending so we read the most recently used session first.
      // cwd is consistent within a project, so the first cwd we find is the right one.
      const fileStats = await Promise.all(
        jsonlFiles.map(async f => ({
          file: f,
          mtime: (await fs.stat(path.join(projectDir, f))).mtimeMs
        }))
      );
      fileStats.sort((a, b) => b.mtime - a.mtime);

      // Fast path: read just enough of each file to find the first cwd, then stop.
      for (const { file } of fileStats) {
        const cwd = await readFirstCwdFromJsonl(path.join(projectDir, file));
        if (cwd) {
          extractedPath = cwd;
          break;
        }
      }

      if (!extractedPath) {
        extractedPath = projectName.replace(/-/g, '/');
      }
    }

    // Cache the result
    projectDirectoryCache.set(projectName, extractedPath);

    return extractedPath;

  } catch (error) {
    // If the directory doesn't exist, just use the decoded project name
    if (error.code === 'ENOENT') {
      extractedPath = projectName.replace(/-/g, '/');
    } else {
      console.error(`Error extracting project directory for ${projectName}:`, error);
      // Fall back to decoded project name for other errors
      extractedPath = projectName.replace(/-/g, '/');
    }

    // Cache the fallback result too
    projectDirectoryCache.set(projectName, extractedPath);

    return extractedPath;
  }
}

// TTL cache for buildExcludedSessionIds — the set changes very rarely (only when the user
// hides or unhides sessions), but is queried on every fast-path surgicallyUpdateSession call
// (2-3× per second during active sessions). A 15-second TTL eliminates ~90 redundant SQLite
// queries per minute without any staleness risk.
const _excludedSessionIdsCache = new Map(); // provider → { set, time }
const EXCLUDED_IDS_TTL_MS = 15_000;

function invalidateExcludedSessionIdsCache() {
  _excludedSessionIdsCache.clear();
}

// Returns a Set of session IDs that should be excluded from all views:
// user-hidden-from-recents sessions.
// Used by getProjects, getRecentSessions and searchConversations to keep filtering consistent.
function buildExcludedSessionIds(provider = 'claude') {
  const cached = _excludedSessionIdsCache.get(provider);
  if (cached && Date.now() - cached.time < EXCLUDED_IDS_TTL_MS) {
    return cached.set;
  }

  // docs/scheduled-tasks.md section 9.2: scheduled-task sessions are deliberately NOT excluded
  // here. They stay in the payload so /session/<id> can resolve them, and the sidebar filters
  // them client-side according to the same setting.
  const hiddenIds = sessionDb.getAllHiddenSessionIds(provider);
  const result = new Set(hiddenIds);
  _excludedSessionIdsCache.set(provider, { set: result, time: Date.now() });
  return result;
}

/**
 * Process a single dbProject row and return its full ProjectData object.
 * Shared by getProjects (parallel all-projects rebuild) and getProject (targeted single-project refresh).
 */
async function getProjectData(dbProject, codexSessionsIndexRef, sessionExclusionFilter) {
  const _tp = Date.now();
  const projectPath = dbProject.project_path;
  const claudeDirName = dbProject.claude_dir_name || pathToClaudeProjectName(projectPath);

  // Cheap stat on every rebuild so deleting/restoring a directory shows up without a restart.
  // Never throws: unavailable paths degrade to status 'missing', everything else stays available.
  const availability = await getProjectPathAvailability(projectPath);

  // generateDisplayName reads package.json — cache it
  let autoDisplayName = _displayNameCache.get(projectPath);
  if (autoDisplayName === undefined) {
    autoDisplayName = await generateDisplayName(claudeDirName, projectPath);
    _displayNameCache.set(projectPath, autoDisplayName);
  }

  const project = {
    name: claudeDirName,
    path: projectPath,
    displayName: dbProject.custom_project_name || autoDisplayName,
    fullPath: projectPath,
    isCustomName: !!dbProject.custom_project_name,
    availability,
    sessions: [],
    geminiSessions: [],
    cursorSessions: [],
    codexSessions: [],
    copilotSessions: [],
    sessionMeta: { hasMore: false, total: 0 },
  };

  // Read the lightweight DB index for all sessions, then enrich only the newest
  // 45 fork trees. Fork children travel with their root and do not consume slots.
  const allClaudeRows = sessionsDb
    .getSessionsByProjectPath(projectPath)
    .filter(row => row.provider === 'claude' && row.jsonl_path);
  const claudeRows = selectForkTreeRows(allClaudeRows, 'claude', 45);
  await refreshMissingSessionTitles(claudeRows);
  const claudeSessions = buildSessionsFromCache(claudeRows);
  claudeSessions.sort((a, b) => new Date(b.lastActivity) - new Date(a.lastActivity));

  const filteredClaude = sessionExclusionFilter ? sessionExclusionFilter(claudeSessions) : claudeSessions;
  applyCustomSessionNames(filteredClaude, 'claude');
  applyHiddenFromRecents(filteredClaude, 'claude');
  applyScheduledTaskOrigin(filteredClaude, 'claude');
  applyReadState(filteredClaude, 'claude');
  applyForkParent(filteredClaude, 'claude');
  project.sessions = paginateForkTrees(filteredClaude, 15);
  project.sessionMeta = {
    hasMore: countForkTreeRoots(filteredClaude) > 15,
    total: sessionsDb.countSessionsByProjectPath(projectPath),
  };

  // Non-Claude providers: cache expensive I/O (git, SQLite, file reads) with 30s TTL.
  // fetchOnce() deduplicates in-flight requests — prevents cache stampede.
  // If all values are already cached, resolve immediately; otherwise kick off async fetch
  // and use empty/null placeholders so the first response is never blocked by cold I/O.
  const allCached =
    _cursorSessionsCache.get(projectPath) !== undefined &&
    _taskMasterCache.get(projectPath) !== undefined &&
    _geminiCliCache.get(projectPath) !== undefined;
  const promises = allCached
    ? await Promise.allSettled([
        Promise.resolve(_cursorSessionsCache.get(projectPath)),
        getCodexSessions(projectPath, { indexRef: codexSessionsIndexRef }),
        Promise.resolve([...sessionManager.getProjectSessions(projectPath) || [], ..._geminiCliCache.get(projectPath) || []]),
        Promise.resolve(_taskMasterCache.get(projectPath)),
      ])
    : await Promise.allSettled([
        _cursorSessionsCache.fetchOnce(projectPath, () => getCursorSessions(projectPath)),
        getCodexSessions(projectPath, { indexRef: codexSessionsIndexRef }),
        (async () => {
          const uiSessions = sessionManager.getProjectSessions(projectPath) || [];
          const cliSessions = await _geminiCliCache.fetchOnce(projectPath, () => getGeminiCliSessions(projectPath));
          const uiIds = new Set(uiSessions.map(s => s.id));
          return [...uiSessions, ...cliSessions.filter(s => !uiIds.has(s.id))];
        })(),
        _taskMasterCache.fetchOnce(projectPath, () => detectTaskMasterFolder(projectPath)),
      ]);

  const [cursorResult, codexResult, geminiResult, taskMasterResult] = promises;

  project.cursorSessions = cursorResult.status === 'fulfilled' ? cursorResult.value : [];
  applyCustomSessionNames(project.cursorSessions, 'cursor');
  applyHiddenFromRecents(project.cursorSessions, 'cursor');
  applyReadState(project.cursorSessions, 'cursor');

  project.codexSessions = codexResult.status === 'fulfilled' ? codexResult.value : [];
  applyCustomSessionNames(project.codexSessions, 'codex');
  applyHiddenFromRecents(project.codexSessions, 'codex');
  applyReadState(project.codexSessions, 'codex');

  project.geminiSessions = geminiResult.status === 'fulfilled' ? geminiResult.value : [];
  applyCustomSessionNames(project.geminiSessions, 'gemini');
  applyHiddenFromRecents(project.geminiSessions, 'gemini');
  applyReadState(project.geminiSessions, 'gemini');

  // Copilot sessions: read from DB (similar to Claude sessions)
  const allCopilotRows = sessionsDb
    .getSessionsByProjectPath(projectPath)
    .filter(row => row.provider === 'copilot' && row.jsonl_path);
  const copilotRows = selectForkTreeRows(allCopilotRows, 'copilot', 45);
  await refreshMissingSessionTitles(copilotRows);
  const copilotSessions = dedupeCopilotSessionAliases(buildSessionsFromCache(copilotRows));
  copilotSessions.sort((a, b) => new Date(b.lastActivity) - new Date(a.lastActivity));
  applyCustomSessionNames(copilotSessions, 'copilot');
  applyHiddenFromRecents(copilotSessions, 'copilot');
  applyReadState(copilotSessions, 'copilot');
  applyForkParent(copilotSessions, 'copilot');
  project.copilotSessions = paginateForkTrees(copilotSessions, 15);

  if (taskMasterResult.status === 'fulfilled') {
    const r = taskMasterResult.value;
    project.taskmaster = {
      hasTaskmaster: r.hasTaskmaster,
      hasEssentialFiles: r.hasEssentialFiles,
      metadata: r.metadata,
      status: r.hasTaskmaster && r.hasEssentialFiles ? 'configured' : 'not-configured',
    };
  } else {
    project.taskmaster = { hasTaskmaster: false, hasEssentialFiles: false, metadata: null, status: 'error' };
  }

  project.currentBranch = null; // lazy-loaded on demand via GET /api/git/branch

  const _tpElapsed = Date.now() - _tp;
  if (_tpElapsed > 200) console.log(`[SLOW getProjects project] ${path.basename(projectPath)} ${_tpElapsed}ms`);

  return project;
}

/**
 * Refresh only the Claude sessions of a cached project object in-place.
 * Used by flushBroadcast fast path: when a JSONL file changes, only Claude
 * sessions (lastActivity, summary, messageCount) need updating. Git branch,
 * cursor/gemini/taskmaster data are unchanged and should keep their cached values.
 *
 * Returns true if the update succeeded, false if the project was not found in cache or DB.
 */
function refreshProjectSessions(cachedProject, projectPath) {
  const dbProject = projectsDb.getProjectPath(projectPath);
  if (!dbProject || !cachedProject) return false;

  const excludedSessionIds = buildExcludedSessionIds('claude');
  const sessionExclusionFilter = excludedSessionIds.size > 0
    ? (sessions) => sessions.filter(s => !excludedSessionIds.has(s.id))
    : null;

  const allClaudeRows = sessionsDb
    .getSessionsByProjectPath(projectPath)
    .filter(row => row.provider === 'claude' && row.jsonl_path);
  const claudeRows = selectForkTreeRows(allClaudeRows, 'claude', 45);
  const claudeSessions = buildSessionsFromCache(claudeRows);
  claudeSessions.sort((a, b) => new Date(b.lastActivity) - new Date(a.lastActivity));

  const filteredClaude = sessionExclusionFilter ? sessionExclusionFilter(claudeSessions) : claudeSessions;
  applyCustomSessionNames(filteredClaude, 'claude');
  applyHiddenFromRecents(filteredClaude, 'claude');
  applyScheduledTaskOrigin(filteredClaude, 'claude');
  applyReadState(filteredClaude, 'claude');
  applyForkParent(filteredClaude, 'claude');

  cachedProject.sessions = paginateForkTrees(filteredClaude, 15);
  cachedProject.sessionMeta = {
    hasMore: countForkTreeRoots(filteredClaude) > 15,
    total: sessionsDb.countSessionsByProjectPath(projectPath),
  };
  return true;
}

/**
 * Surgically update a single session in a cached project object.
 * O(1) lookups vs refreshProjectSessions's O(N) batch queries over all sessions.
 * Returns true on success, false if the session/project can't be found (caller should fall back).
 */
function surgicallyUpdateSession(cachedProject, sessionId) {
  if (!cachedProject || !sessionId) return false;

  const row = sessionsDb.getSessionById(sessionId);
  if (!row || !row.jsonl_path) return false;

  const excludedSessionIds = buildExcludedSessionIds('claude');

  if (excludedSessionIds.has(sessionId)) {
    // Excluded session — remove from cache if present
    const idx = cachedProject.sessions.findIndex(s => s.id === sessionId);
    if (idx >= 0) cachedProject.sessions.splice(idx, 1);
    return true;
  }

  const cached = sessionFileCache.get(row.jsonl_path);
  let session;
  if (cached?.session_id) {
    const lastActivity = cached.last_activity
      ? new Date(cached.last_activity)
      : new Date(cached.updated_at || 0);
    session = {
      id: row.session_id,
      summary: getSessionTitle(row, cached) || 'New Session',
      messageCount: cached.message_count || 0,
      lastActivity,
      cwd: cached.cwd || '',
      lastUserMessage: cached.last_user_message || null,
      lastAssistantMessage: cached.last_assistant_message || null,
    };
  } else {
    // Cache miss — use what we have from the sessions row, backfill async
    scheduleSessionFileMeta(row.jsonl_path);
    session = {
      id: row.session_id,
      summary: row.custom_name || row.generated_summary || 'New Session',
      messageCount: 0,
      lastActivity: new Date(row.updated_at || 0),
      cwd: row.project_path || '',
      lastUserMessage: null,
      lastAssistantMessage: null,
    };
  }

  // Apply the same decorators as refreshProjectSessions, but on a 1-element array
  const sessionArr = [session];
  applyCustomSessionNames(sessionArr, 'claude');
  applyHiddenFromRecents(sessionArr, 'claude');
  applyScheduledTaskOrigin(sessionArr, 'claude');
  applyReadState(sessionArr, 'claude');
  applyForkParent(sessionArr, 'claude');

  const idx = cachedProject.sessions.findIndex(s => s.id === sessionId);
  if (sessionArr.length === 0) {
    // Filtered out by a decorator (e.g. hidden from recents) — remove from cache
    if (idx >= 0) cachedProject.sessions.splice(idx, 1);
  } else {
    if (idx >= 0) {
      cachedProject.sessions[idx] = sessionArr[0];
    } else {
      cachedProject.sessions.push(sessionArr[0]);
    }
  }

  // Re-sort by lastActivity descending and enforce the 15-session cap
  cachedProject.sessions.sort((a, b) => new Date(b.lastActivity) - new Date(a.lastActivity));
  if (cachedProject.sessions.length > 15) {
    cachedProject.sessions = cachedProject.sessions.slice(0, 15);
  }
  const total = sessionsDb.countSessionsByProjectPath(row.project_path);
  cachedProject.sessionMeta = { hasMore: total > 15, total };

  return true;
}

/**
 * Refresh a single project by its filesystem path (full rebuild including all providers).
 * Used as fallback when the cache is cold or a non-session change occurs.
 * Returns null if the project is not found in the DB.
 */
async function getProject(projectPath) {
  const dbProject = projectsDb.getProjectPath(projectPath);
  if (!dbProject) return null;
  const codexIndex = await getCachedCodexIndex();
  const codexSessionsIndexRef = { sessionsByProject: codexIndex };
  const excludedSessionIds = buildExcludedSessionIds('claude');
  const sessionExclusionFilter = excludedSessionIds.size > 0
    ? (sessions) => sessions.filter(s => !excludedSessionIds.has(s.id))
    : null;
  return getProjectData(dbProject, codexSessionsIndexRef, sessionExclusionFilter);
}

// Inflight dedup: if getProjects() is already running, new callers share the same Promise
// instead of spawning a parallel rebuild. Prevents HTTP + watcher from doubling I/O.
let _getProjectsInflight = null;

async function getProjects(progressCallback = null) {
  if (_getProjectsInflight) return _getProjectsInflight;
  _getProjectsInflight = _getProjectsImpl(progressCallback).finally(() => { _getProjectsInflight = null; });
  return _getProjectsInflight;
}

async function _getProjectsImpl(progressCallback = null) {
  const _t0 = Date.now();

  // Pre-build codex index once before parallel project processing.
  // Without this, Promise.all would trigger N concurrent buildCodexSessionsIndex() calls.
  const codexIndex = await getCachedCodexIndex();
  const codexSessionsIndexRef = { sessionsByProject: codexIndex };

  const excludedSessionIds = buildExcludedSessionIds('claude');
  const sessionExclusionFilter = excludedSessionIds.size > 0
    ? (sessions) => sessions.filter(s => !excludedSessionIds.has(s.id))
    : null;

  let dbProjects = [];
  let hasAnyProjectRows = false;
  try {
    dbProjects = projectsDb.getAllProjects();
    // Issue #16 blocker: the legacy filesystem scan may only be used when the projects table
    // is *completely* empty (no active AND no archived rows). getAllProjects() filters
    // isArchived = 0, so an all-archived table looks empty and the scan would resurrect every
    // archived project whose ~/.claude/projects directory still exists. Archive is
    // non-destructive by design, so those directories normally do exist.
    hasAnyProjectRows = dbProjects.length > 0 || projectsDb.getAllProjectRows().length > 0;
  } catch (err) {
    console.warn('[getProjects] Failed to load DB projects:', err.message);
  }

  // Fall back to the filesystem scan only when the DB has no project rows at all
  // (e.g. the synchronizer has not run yet on a fresh install).
  if (!hasAnyProjectRows) {
    return getProjectsLegacy(progressCallback);
  }

  const totalProjects = dbProjects.length;

  // Limit concurrency to 3 projects at a time to avoid saturating the libuv thread pool.
  // Without a limit, 15 projects × 5 I/O ops each = 75 concurrent ops; the thread pool
  // queues them all and every op shows artificially inflated wait times.
  const runProject = makeConcurrencyLimiter(3);
  const projects = await Promise.all(dbProjects.map((dbProject, i) => runProject(async () => {
    if (progressCallback) {
      progressCallback({
        phase: 'loading',
        current: i + 1,
        total: totalProjects,
        currentProject: path.basename(dbProject.project_path),
      });
    }
    return getProjectData(dbProject, codexSessionsIndexRef, sessionExclusionFilter);
  })));

  if (progressCallback) {
    progressCallback({ phase: 'complete', current: totalProjects, total: totalProjects });
  }

  const _elapsed = Date.now() - _t0;
  if (_elapsed > 500) console.log(`[SLOW getProjects] total=${_elapsed}ms projects=${projects.length}`);

  return projects;
}

async function getProjectsLegacy(progressCallback = null) {
  const claudeDir = path.join(os.homedir(), '.claude', 'projects');
  const projects = [];
  const existingProjects = new Set();
  const codexSessionsIndexRef = { sessionsByProject: null };
  let totalProjects = 0;
  let processedProjects = 0;
  let directories = [];

  const excludedSessionIds = buildExcludedSessionIds('claude');
  const sessionExclusionFilter = excludedSessionIds.size > 0
    ? (sessions) => sessions.filter(s => !excludedSessionIds.has(s.id))
    : null;

  const isUUID = (name) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(name);
  const serverExcludePatterns = getServerExcludePatterns();

  let dbProjects = [];
  // Defense in depth for the legacy scan: never list a path that has an archived row
  // (compare canonical/realpath forms so /var vs /private/var aliases match too).
  let archivedCanonicalPaths = new Set();
  try {
    const allRows = projectsDb.getAllProjectRows();
    dbProjects = allRows.filter((row) => !row.isArchived);
    archivedCanonicalPaths = new Set(
      allRows.filter((row) => row.isArchived).map((row) => canonicalizeProjectPath(row.project_path))
    );
  } catch { /* ignore */ }

  try {
    await fs.access(claudeDir);
    const entries = await fs.readdir(claudeDir, { withFileTypes: true });
    directories = entries.filter(e => e.isDirectory() && !isUUID(e.name));
    directories.forEach(e => existingProjects.add(e.name));

    const manualDbCount = dbProjects.filter(p => !existingProjects.has(p.project_path.replace(/[\\/:\s~_]/g, '-'))).length;
    totalProjects = directories.length + manualDbCount;

    for (const entry of directories) {
      processedProjects++;
      if (progressCallback) {
        progressCallback({ phase: 'loading', current: processedProjects, total: totalProjects, currentProject: entry.name });
      }

      const actualProjectDir = await extractProjectDirectory(entry.name);

      // Skip paths that were explicitly archived/removed (issue #16 blocker).
      if (archivedCanonicalPaths.has(canonicalizeProjectPath(actualProjectDir))) continue;

      // Skip projects whose decoded path matches a user-configured exclude pattern.
      if (matchesExcludePattern(actualProjectDir, serverExcludePatterns)) continue;

      const customName = projectsDb.getProjectPath(actualProjectDir)?.custom_project_name || null;
      const autoDisplayName = await generateDisplayName(entry.name, actualProjectDir);

      const project = {
        name: entry.name,
        path: actualProjectDir,
        displayName: customName || autoDisplayName,
        fullPath: actualProjectDir,
        isCustomName: !!customName,
        availability: await getProjectPathAvailability(actualProjectDir),
        sessions: [],
        geminiSessions: [],
        cursorSessions: [],
        codexSessions: [],
        sessionMeta: { hasMore: false, total: 0 },
      };

      const [sessionResult, cursorSessions, codexSessions, geminiResult, taskMasterResult] =
        await Promise.allSettled([
          getSessions(entry.name, 15, 0, sessionExclusionFilter),
          getCursorSessions(actualProjectDir),
          getCodexSessions(actualProjectDir, { indexRef: codexSessionsIndexRef }),
          (async () => {
            const uiSessions = sessionManager.getProjectSessions(actualProjectDir) || [];
            const cliSessions = await getGeminiCliSessions(actualProjectDir);
            const uiIds = new Set(uiSessions.map(s => s.id));
            return [...uiSessions, ...cliSessions.filter(s => !uiIds.has(s.id))];
          })(),
          detectTaskMasterFolder(actualProjectDir),
        ]);

      if (sessionResult.status === 'fulfilled') {
        project.sessions = sessionResult.value.sessions || [];
        project.sessionMeta = { hasMore: sessionResult.value.hasMore, total: sessionResult.value.total };
      } else {
        console.warn(`Could not load sessions for project ${entry.name}:`, sessionResult.reason?.message);
      }
      applyCustomSessionNames(project.sessions, 'claude');
      applyHiddenFromRecents(project.sessions, 'claude');
      applyScheduledTaskOrigin(project.sessions, 'claude');
      applyReadState(project.sessions, 'claude');
      applyForkParent(project.sessions, 'claude');

      project.cursorSessions = cursorSessions.status === 'fulfilled' ? cursorSessions.value : [];
      applyCustomSessionNames(project.cursorSessions, 'cursor');
      applyHiddenFromRecents(project.cursorSessions, 'cursor');
      applyReadState(project.cursorSessions, 'cursor');

      project.codexSessions = codexSessions.status === 'fulfilled' ? codexSessions.value : [];
      applyCustomSessionNames(project.codexSessions, 'codex');
      applyHiddenFromRecents(project.codexSessions, 'codex');
      applyReadState(project.codexSessions, 'codex');

      project.geminiSessions = geminiResult.status === 'fulfilled' ? geminiResult.value : [];
      applyCustomSessionNames(project.geminiSessions, 'gemini');
      applyHiddenFromRecents(project.geminiSessions, 'gemini');
      applyReadState(project.geminiSessions, 'gemini');

      if (taskMasterResult.status === 'fulfilled') {
        const r = taskMasterResult.value;
        project.taskmaster = {
          hasTaskmaster: r.hasTaskmaster,
          hasEssentialFiles: r.hasEssentialFiles,
          metadata: r.metadata,
          status: r.hasTaskmaster && r.hasEssentialFiles ? 'configured' : 'not-configured',
        };
      } else {
        project.taskmaster = { hasTaskmaster: false, hasEssentialFiles: false, metadata: null, status: 'error' };
      }

      project.currentBranch = null; // lazy-loaded on demand via GET /api/git/branch

      projects.push(project);
    }
  } catch (error) {
    if (error.code !== 'ENOENT') {
      console.error('Error reading projects directory:', error);
    }
    totalProjects = dbProjects.filter(p => !existingProjects.has(p.project_path.replace(/[\\/:\s~_]/g, '-'))).length;
  }

  // Load manually-added projects from DB (not already in file system)
  try {
    for (const dbProject of dbProjects) {
      const encodedName = dbProject.project_path.replace(/[\\/:\s~_]/g, '-');
      if (existingProjects.has(encodedName)) continue;

      processedProjects++;
      if (progressCallback) {
        progressCallback({ phase: 'loading', current: processedProjects, total: totalProjects, currentProject: encodedName });
      }

      const actualProjectDir = dbProject.project_path;
      const project = {
        name: encodedName,
        path: actualProjectDir,
        displayName: dbProject.custom_project_name || await generateDisplayName(encodedName, actualProjectDir),
        fullPath: actualProjectDir,
        isCustomName: !!dbProject.custom_project_name,
        isManuallyAdded: true,
        availability: await getProjectPathAvailability(actualProjectDir),
        sessions: [],
        geminiSessions: [],
        sessionMeta: { hasMore: false, total: 0 },
        cursorSessions: [],
        codexSessions: [],
      };

      const [cursorSessions, codexSessions, geminiResult, taskMasterResult] =
        await Promise.allSettled([
          getCursorSessions(actualProjectDir),
          getCodexSessions(actualProjectDir, { indexRef: codexSessionsIndexRef }),
          (async () => {
            const uiSessions = sessionManager.getProjectSessions(actualProjectDir) || [];
            const cliSessions = await getGeminiCliSessions(actualProjectDir);
            const uiIds = new Set(uiSessions.map(s => s.id));
            return [...uiSessions, ...cliSessions.filter(s => !uiIds.has(s.id))];
          })(),
          detectTaskMasterFolder(actualProjectDir),
        ]);

      project.cursorSessions = cursorSessions.status === 'fulfilled' ? cursorSessions.value : [];
      applyCustomSessionNames(project.cursorSessions, 'cursor');
      applyHiddenFromRecents(project.cursorSessions, 'cursor');
      applyReadState(project.cursorSessions, 'cursor');

      project.codexSessions = codexSessions.status === 'fulfilled' ? codexSessions.value : [];
      applyCustomSessionNames(project.codexSessions, 'codex');
      applyHiddenFromRecents(project.codexSessions, 'codex');
      applyReadState(project.codexSessions, 'codex');

      project.geminiSessions = geminiResult.status === 'fulfilled' ? geminiResult.value : [];
      applyCustomSessionNames(project.geminiSessions, 'gemini');
      applyHiddenFromRecents(project.geminiSessions, 'gemini');
      applyReadState(project.geminiSessions, 'gemini');

      if (taskMasterResult.status === 'fulfilled') {
        const r = taskMasterResult.value;
        project.taskmaster = { status: r.hasTaskmaster && r.hasEssentialFiles ? 'taskmaster-only' : 'not-configured', hasTaskmaster: r.hasTaskmaster, hasEssentialFiles: r.hasEssentialFiles, metadata: r.metadata };
      } else {
        project.taskmaster = { status: 'error', hasTaskmaster: false, hasEssentialFiles: false };
      }

      projects.push(project);
    }
  } catch (err) {
    console.warn('[projectsDb] Failed to load DB projects:', err.message);
  }

  if (progressCallback) {
    progressCallback({ phase: 'complete', current: totalProjects, total: totalProjects });
  }

  return projects;
}

async function getSessions(projectName, limit = 5, offset = 0, preFilter = null, { strict = false } = {}) {
  try {
    const actualProjectDir = await extractProjectDirectory(projectName);
    const claudeProjectDir = path.join(os.homedir(), '.claude', 'projects', projectName);

    // DB-backed: read the lightweight index, then enrich only enough fork trees
    // for this page. Child sessions do not consume limit/offset slots.
    const rootCandidateCount = Math.max((limit + offset) * 3, 30);
    let allSessionRows = sessionsDb.getSessionsByProjectPath(actualProjectDir)
      .filter(row => row.provider === 'claude' && row.jsonl_path);
    let sessionRows = selectForkTreeRows(allSessionRows, 'claude', rootCandidateCount);

    // Sync-on-miss: if DB is empty, try to sync filesystem and re-query
    if (sessionRows.length === 0) {
      try {
        const files = await fs.readdir(claudeProjectDir);
        for (const file of files) {
          if (!file.endsWith('.jsonl') || file.startsWith('agent-')) continue;
          await claudeSessionSynchronizer.synchronizeFile(path.join(claudeProjectDir, file));
        }
        allSessionRows = sessionsDb.getSessionsByProjectPath(actualProjectDir)
          .filter(row => row.provider === 'claude' && row.jsonl_path);
        sessionRows = selectForkTreeRows(allSessionRows, 'claude', rootCandidateCount);
      } catch { /* directory doesn't exist */ }
    }

    // Legacy fallback: if sync still produced nothing (e.g. JSONL files lack cwd field),
    // fall back to the old filesystem scan for backward compatibility
    if (sessionRows.length === 0) {
      return getSessionsLegacy(projectName, limit, offset, preFilter);
    }

    await refreshMissingSessionTitles(sessionRows);
    const sessions = buildSessionsFromCache(sessionRows);

    sessions.sort((a, b) => new Date(b.lastActivity) - new Date(a.lastActivity));

    const filteredSessions = preFilter ? preFilter(sessions) : sessions;
    applyScheduledTaskOrigin(filteredSessions, 'claude');
    applyForkParent(filteredSessions, 'claude');
    const total = countForkTreeRootsForRows(allSessionRows, 'claude');
    const paginatedSessions = paginateForkTrees(filteredSessions, limit, offset);
    const hasMore = offset + limit < total;

    return { sessions: paginatedSessions, hasMore, total, offset, limit };
  } catch (error) {
    console.error(`Error getting sessions for project ${projectName}:`, error);
    // Callers that must not confuse "lookup failed" with "no sessions" (the delete
    // guard) opt into strict mode and handle the failure themselves.
    if (strict) throw error;
    return { sessions: [], hasMore: false, total: 0 };
  }
}

function paginateRecentSessionRows(rows, limit, offset = 0) {
  const indexedSessions = [];

  for (const provider of new Set(rows.map(row => row.provider))) {
    const providerRows = rows.filter(row => row.provider === provider);
    const providerSessions = providerRows.map(row => ({
      id: row.session_id,
      lastActivity: row.updated_at || row.created_at,
    }));
    applyForkParentBatched(providerSessions, provider);
    indexedSessions.push(...providerSessions.map(session => ({
      ...session,
      id: `${provider}:${session.id}`,
      forkParentId: session.forkParentId
        ? `${provider}:${session.forkParentId}`
        : undefined,
    })));
  }

  const paginated = paginateForkTrees(indexedSessions, limit, offset);
  const selectedKeys = new Set(paginated.map(session => session.id));
  return {
    rows: rows.filter(row => selectedKeys.has(`${row.provider}:${row.session_id}`)),
    total: countForkTreeRoots(indexedSessions),
  };
}

export async function getFavoriteSessions(rows) {
  await refreshMissingSessionTitles(rows);
  const result = [];
  for (const provider of new Set(rows.map(row => row.provider))) {
    const providerRows = rows.filter(row => row.provider === provider);
    const cachedById = new Map(buildSessionsFromCache(providerRows).map(session => [session.id, session]));
    const sessions = providerRows.map(row => ({
      ...(cachedById.get(row.session_id) || {
        id: row.session_id,
        summary: row.custom_name || row.generated_summary || 'New Session',
        lastActivity: row.updated_at,
      }),
      __provider: provider,
      projectPath: row.project_path || '',
      __projectName: row.claude_dir_name || (row.project_path || '').replace(/[^a-zA-Z0-9]/g, '-'),
    }));
    applyCustomSessionNames(sessions, provider);
    applyReadState(sessions, provider);
    // Fork metadata can retain native IDs after the session rows are merged.
    const aliases = providerRows
      .filter(row => row.provider_session_id && row.provider_session_id !== row.session_id)
      .map(row => ({ id: row.provider_session_id, managedId: row.session_id }));
    applyForkParentBatched([...sessions, ...aliases], provider);
    const aliasParents = new Map(aliases.map(alias => [alias.managedId, alias.forkParentId]));
    const managedIds = new Map(aliases.map(alias => [alias.id, alias.managedId]));
    for (const session of sessions) {
      const parentId = session.forkParentId || aliasParents.get(session.id);
      if (parentId) session.forkParentId = managedIds.get(parentId) || parentId;
    }
    result.push(...sessions);
  }
  return result;
}

async function getRecentSessions(limit = 50, offset = 0) {
  const excludedByProvider = new Map();
  const allRows = sessionsDb.getAllSessions().filter(row => {
    if (!row.jsonl_path) return false;
    if (!excludedByProvider.has(row.provider)) {
      excludedByProvider.set(row.provider, buildExcludedSessionIds(row.provider));
    }
    return !excludedByProvider.get(row.provider).has(row.session_id);
  });
  const page = paginateRecentSessionRows(allRows, limit, offset);
  const sessions = [];
  await refreshMissingSessionTitles(page.rows);

  for (const provider of new Set(page.rows.map(row => row.provider))) {
    const providerRows = page.rows.filter(row => row.provider === provider);
    const projectPathById = new Map(
      providerRows.map(row => [row.session_id, row.project_path || ''])
    );
    let providerSessions = buildSessionsFromCache(providerRows);
    if (provider === 'copilot') {
      providerSessions = dedupeCopilotSessionAliases(providerSessions);
    }

    applyCustomSessionNames(providerSessions, provider);
    applyHiddenFromRecents(providerSessions, provider);
    applyReadState(providerSessions, provider);
    applyForkParent(providerSessions, provider);
    if (provider === 'claude') {
      applyScheduledTaskOrigin(providerSessions, provider);
    }

    sessions.push(...providerSessions.map(session => ({
      ...session,
      __provider: provider,
      projectPath: projectPathById.get(session.id) || session.cwd,
    })));
  }

  sessions.sort((a, b) => new Date(b.lastActivity) - new Date(a.lastActivity));
  return {
    sessions,
    hasMore: offset + limit < page.total,
    total: page.total,
    offset,
    limit,
  };
}

async function getSessionsLegacy(projectName, limit = 5, offset = 0, preFilter = null) {
  const projectDir = path.join(os.homedir(), '.claude', 'projects', projectName);

  try {
    const files = await fs.readdir(projectDir);
    const jsonlFiles = files.filter(file => file.endsWith('.jsonl') && !file.startsWith('agent-'));

    if (jsonlFiles.length === 0) {
      return { sessions: [], hasMore: false, total: 0 };
    }

    const filesWithMtime = await Promise.all(
      jsonlFiles.map(async (file) => {
        const filePath = path.join(projectDir, file);
        const stats = await fs.stat(filePath);
        return { file, filePath, mtime: stats.mtime };
      })
    );
    filesWithMtime.sort((a, b) => b.mtime - a.mtime);

    const allSessions = new Map();

    for (const { filePath } of filesWithMtime) {
      const meta = await getSessionFileMeta(filePath);
      if (!meta.sessionId) continue;

      if (!allSessions.has(meta.sessionId)) {
        allSessions.set(meta.sessionId, {
          id: meta.sessionId,
          summary: meta.generatedSummary
            || (meta.lastUserMessage
              ? (meta.lastUserMessage.length > 50 ? meta.lastUserMessage.slice(0, 50) + '...' : meta.lastUserMessage)
              : 'New Session'),
          messageCount: meta.messageCount,
          lastActivity: meta.lastActivity ? new Date(meta.lastActivity) : meta.mtime,
          cwd: meta.cwd || '',
          lastUserMessage: meta.lastUserMessage,
          lastAssistantMessage: meta.lastAssistantMessage,
        });
      }

      const effectiveCount = preFilter
        ? preFilter(Array.from(allSessions.values())).length
        : allSessions.size;
      if (effectiveCount >= (limit + offset) * 2) break;
    }

    const sessions = Array.from(allSessions.values())
      .sort((a, b) => new Date(b.lastActivity) - new Date(a.lastActivity));

    const filteredSessions = preFilter ? preFilter(sessions) : sessions;
    applyScheduledTaskOrigin(filteredSessions, 'claude');
    applyForkParent(filteredSessions, 'claude');
    const total = countForkTreeRoots(filteredSessions);
    const paginatedSessions = paginateForkTrees(filteredSessions, limit, offset);
    const hasMore = offset + limit < total;

    return { sessions: paginatedSessions, hasMore, total, offset, limit };
  } catch (error) {
    console.error(`Error reading sessions for project ${projectName}:`, error);
    return { sessions: [], hasMore: false, total: 0 };
  }
}

/**
 * Returns true if a JSONL entry is a subagent-injected user message.
 * Mirrors the frontend logic in useChatMessages.ts:
 *   isSubAgentInput: Boolean(msg.parentToolUseId || msg.isMeta)
 */
function isSubAgentEntry(entry) {
  return Boolean(entry.parentToolUseId || entry.isMeta);
}

/**
 * Build a session list from DB rows + session_file_cache.
 * When a row exists in `sessions` but not in `session_file_cache` (cache miss),
 * we still include the session using the info already available in the DB row,
 * and kick off an async getSessionFileMeta() to populate the cache for next time.
 *
 * @param {Array<{session_id, jsonl_path, custom_name, generated_summary, project_path, updated_at}>} rows
 * @returns {Array<{id, summary, messageCount, lastActivity, cwd, lastUserMessage, lastAssistantMessage}>}
 */
function buildSessionsFromCache(rows) {
  const filePaths = rows.map(r => r.jsonl_path).filter(Boolean);
  const cacheMap = sessionFileCache.getBatch(filePaths);
  const cacheBySessionId = sessionFileCache.getBatchBySessionIds(rows.map(r => r.session_id));

  const sessions = [];
  for (const row of rows) {
    if (!row.jsonl_path) continue;
    const pathCached = cacheMap.get(row.jsonl_path);
    const sessionCached = cacheBySessionId.get(row.session_id);
    const cached = !pathCached || (
      sessionCached
      && new Date(sessionCached.last_activity || 0) > new Date(pathCached.last_activity || 0)
    )
      ? sessionCached
      : pathCached;

    if (!cached?.session_id) {
      // Cache miss: session is in DB but session_file_cache hasn't been populated yet.
      // Include it with whatever we know from the sessions row, and backfill the cache async.
      // Uses scheduleSessionFileMeta (concurrency-limited) to avoid opening 10k+ fds at once.
      scheduleSessionFileMeta(row.jsonl_path);

      sessions.push({
        id: row.session_id,
        transcriptPath: row.jsonl_path,
        summary: row.custom_name || row.generated_summary || 'New Session',
        messageCount: 0,
        lastActivity: new Date(row.updated_at || 0),
        cwd: row.project_path || '',
        lastUserMessage: null,
        lastAssistantMessage: null,
      });
      continue;
    }

    const lastActivity = cached.last_activity
      ? new Date(cached.last_activity)
      : new Date(cached.updated_at || 0);

    sessions.push({
      id: row.session_id,
      transcriptPath: row.jsonl_path,
      summary: getSessionTitle(row, cached) || 'New Session',
      messageCount: cached.message_count || 0,
      lastActivity,
      cwd: cached.cwd || '',
      lastUserMessage: cached.last_user_message || null,
      lastAssistantMessage: cached.last_assistant_message || null,
    });
  }
  return sessions;
}

function getForkTreeRootId(sessionId, byId) {
  const visited = new Set();
  let currentId = sessionId;

  while (!visited.has(currentId)) {
    visited.add(currentId);
    const current = byId.get(currentId);
    const parentId = current?.forkParentId;
    if (!parentId || !byId.has(parentId)) return currentId;
    currentId = parentId;
  }

  return sessionId;
}

function paginateForkTrees(sessions, limit, offset = 0) {
  if (!sessions.length || limit <= 0) return [];

  const byId = new Map(sessions.map(session => [session.id, session]));
  const roots = new Map();

  for (const session of sessions) {
    const rootId = getForkTreeRootId(session.id, byId);
    const activity = new Date(session.lastActivity || session.createdAt || 0).getTime();
    const weight = Number.isFinite(activity) ? activity : 0;
    roots.set(rootId, Math.max(roots.get(rootId) ?? 0, weight));
  }

  const selectedRootIds = new Set(
    [...roots.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(offset, offset + limit)
      .map(([rootId]) => rootId)
  );

  return sessions.filter(session =>
    selectedRootIds.has(getForkTreeRootId(session.id, byId))
  );
}

function countForkTreeRoots(sessions) {
  const byId = new Map(sessions.map(session => [session.id, session]));
  return new Set(sessions.map(session => getForkTreeRootId(session.id, byId))).size;
}

function applyForkParentBatched(sessions, provider) {
  const batchSize = 500;
  for (let start = 0; start < sessions.length; start += batchSize) {
    applyForkParent(sessions.slice(start, start + batchSize), provider);
  }
}

function selectForkTreeRows(rows, provider, rootLimit) {
  const indexedSessions = rows.map(row => ({
    id: row.session_id,
    lastActivity: row.updated_at || row.created_at,
  }));
  applyForkParentBatched(indexedSessions, provider);
  const selectedIds = new Set(
    paginateForkTrees(indexedSessions, rootLimit).map(session => session.id)
  );
  return rows.filter(row => selectedIds.has(row.session_id));
}

function countForkTreeRootsForRows(rows, provider) {
  const indexedSessions = rows.map(row => ({
    id: row.session_id,
    lastActivity: row.updated_at || row.created_at,
  }));
  applyForkParentBatched(indexedSessions, provider);
  return countForkTreeRoots(indexedSessions);
}

function dedupeCopilotSessionAliases(sessions) {
  applyForkParentBatched(sessions, 'copilot');
  const selected = [];

  for (const session of sessions) {
    const isNative = path.basename(session.transcriptPath || '') === 'events.jsonl';
    const activity = new Date(session.lastActivity || 0).getTime();
    const duplicateIndex = selected.findIndex((candidate) => {
      // Forks intentionally share their parent's summary and activity.
      if (session.forkParentId || candidate.forkParentId) return false;
      const candidateIsNative = path.basename(candidate.transcriptPath || '') === 'events.jsonl';
      const candidateActivity = new Date(candidate.lastActivity || 0).getTime();
      return isNative !== candidateIsNative
        && session.summary === candidate.summary
        && Number.isFinite(activity)
        && Number.isFinite(candidateActivity)
        && Math.abs(activity - candidateActivity) <= 10_000;
    });

    if (duplicateIndex === -1) {
      selected.push(session);
    } else {
      const candidate = selected[duplicateIndex];
      const nativeSession = isNative ? session : candidate;
      const managedSession = isNative ? candidate : session;
      try {
        sessionsDb.bindProviderSessionId(managedSession.id, 'copilot', nativeSession.id);
      } catch (error) {
        console.warn(
          `[Copilot] Failed to persist session mapping ${managedSession.id} -> ${nativeSession.id}:`,
          error.message,
        );
      }
      if (!isNative) {
        selected[duplicateIndex] = session;
      }
    }
  }

  for (const session of selected) {
    delete session.transcriptPath;
  }
  return selected;
}

// Incremental .jsonl metadata scan with SQLite cache.
// Reads only the bytes appended since the last scan (append-only assumption).
// Returns { sessionId, cwd, messageCount, lastActivity, generatedSummary, lastUserMessage, lastAssistantMessage, mtime }
async function getSessionFileMeta(filePath) {
  const stat = await fs.stat(filePath);
  const currentSize = stat.size;

  const cached = sessionFileCache.get(filePath);

  // Cache hit — file unchanged
  if (cached?.session_id && cached.file_size === currentSize) {
    return {
      sessionId: cached.session_id,
      cwd: cached.cwd,
      messageCount: cached.message_count,
      lastActivity: cached.last_activity,
      generatedSummary: cached.generated_summary,
      lastUserMessage: cached.last_user_message,
      lastAssistantMessage: cached.last_assistant_message,
      mtime: stat.mtime,
    };
  }

  // Determine read range: read only the delta if file grew, full scan otherwise.
  // When file shrank (replaced), startOffset=0 and we must NOT inherit old cached values.
  const isIncremental = cached?.session_id && cached.file_size < currentSize;
  const startOffset = isIncremental ? cached.file_size : 0;
  const readSize = currentSize - startOffset;

  let meta = {
    sessionId: isIncremental ? (cached?.session_id ?? null) : null,
    cwd: isIncremental ? (cached?.cwd ?? null) : null,
    messageCount: isIncremental ? (cached?.message_count ?? 0) : 0,
    lastActivity: isIncremental ? (cached?.last_activity ?? null) : null,
    generatedSummary: isIncremental ? (cached?.generated_summary ?? null) : null,
    lastUserMessage: isIncremental ? (cached?.last_user_message ?? null) : null,
    lastAssistantMessage: isIncremental ? (cached?.last_assistant_message ?? null) : null,
  };

  if (readSize > 0) {
    const buf = Buffer.allocUnsafe(readSize);
    const fh = await fs.open(filePath, 'r');
    try {
      await fh.read(buf, 0, readSize, startOffset);
    } finally {
      await fh.close();
    }

    // Count newlines for messageCount
    for (let i = 0; i < buf.length; i++) {
      if (buf[i] === 0x0a) meta.messageCount++;
    }

    // Parse lines in delta for metadata
    const text = buf.toString('utf8');
    const lines = text.split('\n');

    // Forward scan: grab sessionId/cwd from first parseable entry if not yet known
    if (!meta.sessionId) {
      // Copilot fallback: extract session ID from path
      // Format: ~/.copilot/session-state/{session-id}/events.jsonl
      if (path.basename(filePath) === 'events.jsonl') {
        const sessionDir = path.dirname(filePath);
        if (path.basename(path.dirname(sessionDir)) === 'session-state') {
          meta.sessionId = path.basename(sessionDir);
        }
      }
      // Claude format: read sessionId/cwd from first entry
      if (!meta.sessionId) {
        for (const line of lines) {
          if (!line.trim()) continue;
          try {
            const e = JSON.parse(line);
            if (e.sessionId) { meta.sessionId = e.sessionId; meta.cwd = e.cwd || null; break; }
            if (e.type === 'session_meta' && e.payload?.id) {
              meta.sessionId = e.payload.id;
              meta.cwd = e.payload.cwd || null;
              break;
            }
          } catch { /* skip malformed */ }
        }
      }
    }

    // Backward scan: grab latest lastActivity, lastUserMessage, lastAssistantMessage from delta
    let needActivity = true;
    let needSummary = !meta.generatedSummary;
    let needUser = true;
    let needAssistant = true;
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i].trim();
      if (!line) continue;
      try {
        const e = JSON.parse(line);
        if (needActivity && e.timestamp) {
          meta.lastActivity = e.timestamp;
          needActivity = false;
        }
        if (needSummary && e.type === 'summary' && typeof e.summary === 'string' && e.summary.trim()) {
          meta.generatedSummary = e.summary.trim();
          needSummary = false;
        }
        // Claude format: { message: { role: 'user', content: '...' } }
        if (needUser && e.message?.role === 'user' && e.message?.content) {
          let text = e.message.content;
          if (Array.isArray(text) && text.length > 0 && text[0].type === 'text') text = text[0].text;
          if (typeof text === 'string' && text.length > 0 && !isSubAgentEntry(e)) {
            const isSystem = text.startsWith('<command-name>') || text.startsWith('<system-reminder>') ||
              text.startsWith('Caveat:') || text.startsWith('This session is being continued') ||
              text.includes('{"subtasks":') || text === 'Warmup';
            if (!isSystem) { meta.lastUserMessage = text.slice(0, 500); needUser = false; }
          }
        }
        // Copilot format: { type: 'user.message', data: { content: '...' } }
        if (needUser && e.type === 'user.message' && e.data?.content) {
          let text = e.data.content;
          if (Array.isArray(text) && text.length > 0) text = text[0]?.text || text[0] || '';
          if (typeof text === 'string' && text.length > 0) {
            meta.lastUserMessage = text.slice(0, 500);
            needUser = false;
          }
        }
        if (needUser && e.type === 'event_msg' && isVisibleCodexUserMessage(e.payload)) {
          meta.lastUserMessage = e.payload.message.slice(0, 500);
          needUser = false;
        }
        // Claude format: { message: { role: 'assistant', content: '...' } }
        if (needAssistant && e.message?.role === 'assistant' && e.message?.content && !e.isApiErrorMessage) {
          let assistantText = null;
          if (Array.isArray(e.message.content)) {
            for (const part of e.message.content) {
              if (part.type === 'text' && part.text) assistantText = part.text;
            }
          } else if (typeof e.message.content === 'string') {
            assistantText = e.message.content;
          }
          if (assistantText && !assistantText.includes('{"subtasks":')) {
            meta.lastAssistantMessage = assistantText.slice(0, 500);
            needAssistant = false;
          }
        }
        // Copilot format: { type: 'assistant.message', data: { content: '...' } }
        if (needAssistant && e.type === 'assistant.message' && e.data?.content) {
          const assistantText = typeof e.data.content === 'string'
            ? e.data.content
            : JSON.stringify(e.data.content);
          if (assistantText && !assistantText.includes('{"subtasks":')) {
            meta.lastAssistantMessage = assistantText.slice(0, 500);
            needAssistant = false;
          }
        }
        if (!needActivity && !needSummary && !needUser && !needAssistant) break;
      } catch { /* skip malformed */ }
    }
  }

  // Persist updated metadata to SQLite cache
  try {
    sessionFileCache.upsert({
      file_path: filePath,
      file_size: currentSize,
      session_id: meta.sessionId,
      cwd: meta.cwd,
      message_count: meta.messageCount,
      last_activity: meta.lastActivity,
      generated_summary: meta.generatedSummary,
      last_user_message: meta.lastUserMessage,
      last_assistant_message: meta.lastAssistantMessage,
    });
  } catch (err) {
    console.warn('[WARN] session_file_cache upsert failed:', err.message);
  }

  return { ...meta, mtime: stat.mtime };
}

// Parse an agent JSONL file and extract tool uses
async function parseAgentTools(filePath) {
  const tools = [];

  const fileStream = fsSync.createReadStream(filePath);
  const rl = readline.createInterface({
    input: fileStream,
    crlfDelay: Infinity
  });

  let streamClosed = false;
  const closedPromise = new Promise(resolve => {
    fileStream.once('close', () => { streamClosed = true; resolve(); });
  });

  try {
    for await (const line of rl) {
      if (line.trim()) {
        try {
          const entry = JSON.parse(line);
          // Look for assistant messages with tool_use
          if (entry.message?.role === 'assistant' && Array.isArray(entry.message?.content)) {
            for (const part of entry.message.content) {
              if (part.type === 'tool_use') {
                tools.push({
                  toolId: part.id,
                  toolName: part.name,
                  toolInput: part.input,
                  timestamp: entry.timestamp
                });
              }
            }
          }
          // Look for tool results
          if (entry.message?.role === 'user' && Array.isArray(entry.message?.content)) {
            for (const part of entry.message.content) {
              if (part.type === 'tool_result') {
                // Find the matching tool and add result
                const tool = tools.find(t => t.toolId === part.tool_use_id);
                if (tool) {
                  tool.toolResult = {
                    content: typeof part.content === 'string' ? part.content :
                      Array.isArray(part.content) ? part.content.map(c => c.text || '').join('\n') :
                        JSON.stringify(part.content),
                    isError: Boolean(part.is_error)
                  };
                }
              }
            }
          }
        } catch (parseError) {
          // Skip malformed lines
        }
      }
    }
  } catch (error) {
    console.warn(`Error parsing agent file ${filePath}:`, error.message);
  } finally {
    rl.close();
    fileStream.destroy();
    if (!streamClosed) await closedPromise;
  }

  return tools;
}

function generateStableMessageId(sessionId, timestamp, content) {
  const str = typeof content === 'string' ? content : JSON.stringify(content ?? '');
  const hash = crypto.createHash('md5').update(str).digest('hex').slice(0, 6);
  return `${sessionId}_${(timestamp || '').replace(/[^0-9]/g, '').slice(0, 14)}_${hash}`;
}

// Get messages for a specific session with pagination support
async function getSessionMessages(projectName, sessionId, limit = null, offset = 0) {
  const projectDir = path.join(os.homedir(), '.claude', 'projects', projectName);

  try {
    const sessionSubagentsDir = path.join(projectDir, sessionId, 'subagents');
    const sessionFile = path.join(projectDir, `${sessionId}.jsonl`);

    let primaryFileStat = null;
    try {
      primaryFileStat = await fs.stat(sessionFile);
    } catch {
      return { messages: [], total: 0, hasMore: false };
    }

    const currentSize = primaryFileStat.size;
    const cached = limit === null ? sessionMessagesCache.get(sessionId) : null;

    // ── Cache hit: file unchanged ──────────────────────────────────────────
    if (cached && cached.size === currentSize) {
      const sortedMessages = cached.messages;
      if (limit === null) return sortedMessages;
      const total = sortedMessages.length;
      const startIndex = Math.max(0, total - offset - limit);
      return { messages: sortedMessages.slice(startIndex, total - offset), total, hasMore: startIndex > 0, offset, limit };
    }

    // ── Read file (full or incremental delta) ──────────────────────────────
    const isIncremental = cached && cached.size < currentSize;
    const startOffset = isIncremental ? cached.size : 0;
    const readSize = currentSize - startOffset;

    let newMessages = [];
    if (readSize > 0) {
      const buf = Buffer.allocUnsafe(readSize);
      const fh = await fs.open(sessionFile, 'r');
      try { await fh.read(buf, 0, readSize, startOffset); } finally { await fh.close(); }
      const text = buf.toString('utf8');
      for (const line of text.split('\n')) {
        if (!line.trim()) continue;
        try { newMessages.push(JSON.parse(line)); } catch { /* skip malformed */ }
      }
    }

    // ── Merge with cached messages ─────────────────────────────────────────
    const messages = isIncremental ? [...cached.messages, ...newMessages] : newMessages;

    // ── Subagent tools (only load new agentIds) ────────────────────────────
    const agentToolsCache = isIncremental ? new Map(cached.agentToolsCache) : new Map();
    const newAgentIds = new Set();
    for (const msg of newMessages) {
      if (msg.toolUseResult?.agentId) newAgentIds.add(msg.toolUseResult.agentId);
    }
    if (!isIncremental) {
      for (const msg of messages) {
        if (msg.toolUseResult?.agentId) newAgentIds.add(msg.toolUseResult.agentId);
      }
    }
    for (const agentId of newAgentIds) {
      if (agentToolsCache.has(agentId)) continue;
      const agentFilePath = path.join(sessionSubagentsDir, `agent-${agentId}.jsonl`);
      try {
        await fs.access(agentFilePath);
        agentToolsCache.set(agentId, await parseAgentTools(agentFilePath));
      } catch { /* agent file doesn't exist */ }
    }
    for (const message of messages) {
      if (message.toolUseResult?.agentId) {
        const tools = agentToolsCache.get(message.toolUseResult.agentId);
        if (tools?.length) message.subagentTools = tools;
      }
    }

    // ── Sort ───────────────────────────────────────────────────────────────
    const sortedMessages = messages.sort((a, b) =>
      new Date(a.timestamp || 0) - new Date(b.timestamp || 0)
    );

    // ── Stable IDs (only assign for new messages) ──────────────────────────
    const usedIds = isIncremental ? new Set(cached.usedIds) : new Set();
    const toAssign = isIncremental ? newMessages : sortedMessages;
    for (const msg of toAssign) {
      if (!msg.id) {
        let candidate = msg.uuid || generateStableMessageId(sessionId, msg.timestamp, msg.message?.content);
        let suffix = 0;
        while (usedIds.has(candidate)) {
          suffix++;
          candidate = `${msg.uuid || generateStableMessageId(sessionId, msg.timestamp, msg.message?.content)}_${suffix}`;
        }
        msg.id = candidate;
        usedIds.add(candidate);
      } else {
        usedIds.add(msg.id);
      }
    }

    // ── Cache update ───────────────────────────────────────────────────────
    if (limit === null) {
      _sessionMessagesCacheSet(sessionId, primaryFileStat.mtimeMs, currentSize, sortedMessages, usedIds, agentToolsCache);
      return sortedMessages;
    }

    const total = sortedMessages.length;
    const startIndex = Math.max(0, total - offset - limit);
    return { messages: sortedMessages.slice(startIndex, total - offset), total, hasMore: startIndex > 0, offset, limit };

  } catch (error) {
    console.error(`Error reading messages for session ${sessionId}:`, error);
    return limit === null ? [] : { messages: [], total: 0, hasMore: false };
  }
}

// Rename a project's display name
async function renameProject(projectName, newDisplayName) {
  const actualPath = await extractProjectDirectory(projectName).catch(() => null);
  if (!actualPath) return false;

  const trimmed = newDisplayName?.trim() || null;
  projectsDb.updateProjectCustomName(actualPath, trimmed);
  return true;
}

// Fork a session without modifying its source transcript.
async function forkSession(projectName, sessionId, forkAfterTimestamp = null, provider = 'claude') {
  const { randomUUID } = await import('crypto');
  const projectDir = path.join(os.homedir(), '.claude', 'projects', projectName);
  const sourceSession = provider === 'copilot' ? sessionsDb.getSessionById(sessionId) : null;
  if (sourceSession && sourceSession.provider !== 'copilot') {
    throw new Error(`Session ${sessionId} is not a Copilot session`);
  }

  const jsonlFile = sourceSession?.jsonl_path || path.join(projectDir, `${sessionId}.jsonl`);
  let content;
  try {
    content = await fs.readFile(jsonlFile, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') {
      throw new Error(`Session ${sessionId} not found`, { cause: error });
    }
    throw error;
  }

  const lines = content.split('\n').filter(line => line.trim());

  // Parse each line once and filter to this session in a single pass.
  let sessionEntries = [];
  for (const line of lines) {
    try {
      const entry = JSON.parse(line);
      if (
        entry.sessionId === sessionId
        || (provider === 'copilot' && (
          !entry.sessionId || entry.sessionId === sourceSession?.provider_session_id
        ))
      ) {
        sessionEntries.push({ line, entry });
      }
    } catch { /* skip malformed */ }
  }

  // If forkAfterTimestamp is provided, truncate history at that point.
  // Include all entries whose timestamp <= forkAfterTimestamp.
  if (forkAfterTimestamp) {
    const cutoffTime = new Date(forkAfterTimestamp).getTime();
    let last = -1;
    for (let i = 0; i < sessionEntries.length; i++) {
      const { timestamp } = sessionEntries[i].entry;
      if (timestamp && new Date(timestamp).getTime() <= cutoffTime) {
        last = i;
      }
    }
    sessionEntries.splice(last + 1);
  }
  if (!sessionEntries.length) {
    throw new Error(`No session history to fork for ${sessionId}`);
  }

  const sessionLines = sessionEntries.map(e => e.line);
  const newSessionId = randomUUID();
  const now = new Date().toISOString();

  // Build a uuid remapping so the forked session has its own unique message IDs.
  // Without this, both sessions share the same first-user-message uuid and the
  // grouping logic in getSessions() collapses them into one group, hiding the original.
  const uuidMap = new Map();
  for (const line of sessionLines) {
    try {
      const entry = JSON.parse(line);
      if (entry.uuid) uuidMap.set(entry.uuid, randomUUID());
      if (provider === 'copilot' && entry.id) uuidMap.set(entry.id, randomUUID());
    } catch {}
  }

  const newLines = sessionLines.map((line, idx) => {
    const entry = JSON.parse(line);
    const newEntry = { ...entry, sessionId: newSessionId };
    if (entry.uuid && uuidMap.has(entry.uuid)) newEntry.uuid = uuidMap.get(entry.uuid);
    if (entry.parentUuid && uuidMap.has(entry.parentUuid)) newEntry.parentUuid = uuidMap.get(entry.parentUuid);
    if (provider === 'copilot') {
      if (entry.id && uuidMap.has(entry.id)) newEntry.id = uuidMap.get(entry.id);
      if (entry.parentId && uuidMap.has(entry.parentId)) newEntry.parentId = uuidMap.get(entry.parentId);
      if (!newEntry.cwd && sourceSession?.project_path) newEntry.cwd = sourceSession.project_path;
      if (entry.type === 'session.start' && entry.data?.sessionId) {
        newEntry.data = { ...entry.data, sessionId: newSessionId };
      }
    }
    // Update the last entry's timestamp to now so the fork sorts to the top of the session list.
    if (idx === sessionLines.length - 1 && newEntry.timestamp) newEntry.timestamp = now;
    return JSON.stringify(newEntry);
  });

  // Managed Copilot snapshots must stay outside provider watch roots, otherwise
  // the Claude synchronizer reclassifies them as Claude sessions.
  const targetDir = provider === 'copilot'
    ? path.join(os.homedir(), '.cloudcli', 'copilot-forks')
    : projectDir;
  await fs.mkdir(targetDir, { recursive: true });
  const newSessionFile = path.join(targetDir, `${newSessionId}.jsonl`);
  await fs.writeFile(newSessionFile, newLines.join('\n') + '\n', 'utf8');

  try {
    if (provider === 'copilot') {
      const cwd = sourceSession?.project_path
        || sessionEntries.find(({ entry }) => entry.cwd)?.entry.cwd;
      if (!cwd) throw new Error(`Missing project path for Copilot session ${sessionId}`);
      sessionsDb.createSession(newSessionId, 'copilot', cwd, null, null, null, newSessionFile);
    }
    sessionDb.markForkParent(newSessionId, sessionId, provider);
  } catch (err) {
    await fs.unlink(newSessionFile).catch((cleanupError) => {
      console.error(`[Fork] Failed to remove snapshot ${newSessionFile}:`, cleanupError);
    });
    if (provider === 'copilot') {
      sessionsDb.deleteSessionById(newSessionId);
    }
    throw new Error(`Failed to register forked session: ${err.message}`, { cause: err });
  }

  return newSessionId;
}

async function deleteSession(projectName, sessionId) {
  const projectDir = path.join(os.homedir(), '.claude', 'projects', projectName);
  const sessionFile = path.join(projectDir, `${sessionId}.jsonl`);

  try {
    await fs.unlink(sessionFile);
  } catch (error) {
    if (error.code !== 'ENOENT') {
      console.error(`Error deleting session ${sessionId} from project ${projectName}:`, error);
      throw error;
    }
    // File already gone — still proceed to clean up DB records
  }
  // Purge fork-tree links referencing this session so the tree stays consistent.
  try {
    sessionDb.removeForkLinks(sessionId, 'claude');
  } catch (err) {
    console.warn(`[Fork] Failed to remove fork links for ${sessionId}:`, err.message);
  }
  return true;
}

// Count every session stored for a project, including sessions hidden from
// recents (getSessions does not apply the sidebar exclusion filter).
//
// Returns null — never 0 — when the count cannot be determined, so callers can
// tell "unknown" apart from a real zero and fail closed before removing data.
async function countProjectSessions(projectName) {
  try {
    // strict: a swallowed lookup error must surface here as null rather than as 0,
    // otherwise an unreadable index would look like an empty project.
    const sessionsResult = await getSessions(projectName, 1, 0, null, { strict: true });
    return sessionsResult.total;
  } catch (error) {
    console.error(`Error counting sessions for project ${projectName}:`, error);
    return null;
  }
}

// Check if a project is empty (has no sessions).
// An unavailable count (null) is treated as "not empty", preserving the previous
// fail-safe behaviour: never delete when emptiness cannot be proven.
async function isProjectEmpty(projectName) {
  return (await countProjectSessions(projectName)) === 0;
}

// Delete a project (force=true to delete even with sessions)
async function deleteProject(projectName, force = false) {
  const projectDir = path.join(os.homedir(), '.claude', 'projects', projectName);

  try {
    const sessionCount = await countProjectSessions(projectName);
    if (sessionCount === null || (sessionCount > 0 && !force)) {
      // Fail closed: an unknown count must never be mistaken for an empty project.
      const error = new Error('Cannot delete project with existing sessions');
      error.code = 'PROJECT_HAS_SESSIONS';
      error.sessionCount = sessionCount ?? undefined;
      throw error;
    }

    const projectPath = await extractProjectDirectory(projectName).catch(() => null);

    // Remove the project directory (includes all Claude sessions)
    await fs.rm(projectDir, { recursive: true, force: true });

    // Delete all Codex sessions associated with this project
    if (projectPath) {
      try {
        const codexSessions = await getCodexSessions(projectPath, { limit: 0 });
        for (const session of codexSessions) {
          try {
            await deleteCodexSession(session.id);
          } catch (err) {
            console.warn(`Failed to delete Codex session ${session.id}:`, err.message);
          }
        }
      } catch (err) {
        console.warn('Failed to delete Codex sessions:', err.message);
      }

      // Delete Cursor sessions directory if it exists
      try {
        const hash = crypto.createHash('md5').update(projectPath).digest('hex');
        const cursorProjectDir = path.join(os.homedir(), '.cursor', 'chats', hash);
        await fs.rm(cursorProjectDir, { recursive: true, force: true });
      } catch (err) {
        // Cursor dir may not exist, ignore
      }

      // Archive the project row and every alias row of the same real directory, so a
      // different spelling (/var vs /private/var) cannot keep it in the list.
      const archivedAliases = projectsDb.archiveProjectAliases(projectPath);
      if (archivedAliases.length === 0) projectsDb.archiveProject(projectPath);
      clearProjectDirectoryCache();
    }

    return true;
  } catch (error) {
    console.error(`Error deleting project ${projectName}:`, error);
    throw error;
  }
}

/**
 * Archive (hide) every active project rooted at `rootPath` or inside it.
 * Called when the file tree deletes a directory: the DB rows must stop being listed
 * immediately (issue #16), otherwise GET /api/projects keeps returning the project and
 * the sidebar re-broadcasts it from _cachedProjectsList.
 * @returns {string[]} archived project paths
 */
function archiveProjectsUnderPath(rootPath) {
  const archived = projectsDb.archiveProjectsUnderPath(rootPath);
  if (archived.length > 0) clearProjectDirectoryCache();
  return archived;
}

/**
 * Archive a single project by its API name (the encoded Claude project dir name).
 *
 * Non-destructive: only projects.isArchived flips to 1 — no session files, no sessions rows
 * and no ~/.claude/projects directory are touched. Idempotent: archiving an already-archived
 * project reports alreadyArchived instead of resurrecting or double-archiving it.
 *
 * The API name is lossy: / : space ~ _ all encode to '-', so one name can match several
 * different real directories (e.g. x_y and x/y). We never guess in that case — the call fails
 * closed with ambiguous: true plus the candidate paths and archives nothing. Callers that know
 * the directory pass requestedPath (exact canonical match); the sidebar always does.
 *
 * Rows for the *same real directory* under different spellings (macOS /var vs /private/var)
 * are archived together, so a removed project cannot linger in the list under another alias.
 *
 * @returns {Promise<{found: boolean, archived: boolean, alreadyArchived: boolean, projectPath: string|null, archivedPaths: string[], ambiguous: boolean, candidatePaths: string[]}>}
 */
async function archiveProjectByName(projectName, { requestedPath = null } = {}) {
  const notFound = {
    found: false, archived: false, alreadyArchived: false,
    projectPath: null, archivedPaths: [], ambiguous: false, candidatePaths: [],
  };

  const rows = projectsDb.getAllProjectRows();

  const archiveActive = (targetRows) => {
    const archivedPaths = [];
    for (const row of targetRows) {
      if (row.isArchived) continue;
      if (projectsDb.archiveProject(row.project_path) > 0) archivedPaths.push(row.project_path);
    }
    clearProjectDirectoryCache();
    return archivedPaths;
  };
  const result = (targetRows, archivedPaths, projectPath) => ({
    found: true,
    archived: archivedPaths.length > 0,
    alreadyArchived: archivedPaths.length === 0,
    projectPath,
    archivedPaths,
    ambiguous: false,
    candidatePaths: [...new Set(targetRows.map((row) => row.project_path))].sort(),
  });

  // Exact directory supplied by the caller: no name-based guessing at all.
  if (typeof requestedPath === 'string' && requestedPath.trim()) {
    const canonical = canonicalizeProjectPath(requestedPath.trim());
    const exactRows = rows.filter((row) => canonicalizeProjectPath(row.project_path) === canonical);
    if (exactRows.length > 0) {
      return result(exactRows, archiveActive(exactRows), exactRows[0].project_path);
    }
    // No row for that directory: fall through to the name path rather than 404 on a stale path.
  }

  const encodedName = typeof projectName === 'string' ? projectName : '';
  if (!encodedName) return notFound;

  // 1) exact claude_dir_name match first, then the encoded project_path (see the docblock).
  let candidates = rows.filter((candidate) => candidate.claude_dir_name === encodedName);
  if (candidates.length === 0) {
    candidates = rows.filter((candidate) => pathToClaudeProjectName(candidate.project_path) === encodedName);
  }
  if (candidates.length === 0) {
    const resolvedPath = await extractProjectDirectory(encodedName).catch(() => null);
    if (resolvedPath) {
      const canonical = canonicalizeProjectPath(resolvedPath);
      candidates = rows.filter((candidate) => canonicalizeProjectPath(candidate.project_path) === canonical);
      if (candidates.length === 0) {
        const exact = projectsDb.getProjectPath(resolvedPath);
        if (exact) candidates = [exact];
      }
    }
  }
  if (candidates.length === 0) return notFound;

  // 2) Ambiguity is judged on the rows the user can actually see (active ones): an archived
  //    sibling under the same lossy name must not turn a valid removal into a 409.
  const activeCandidates = candidates.filter((candidate) => !candidate.isArchived);
  const activeCanonicalKeys = new Set(activeCandidates.map((candidate) => canonicalizeProjectPath(candidate.project_path)));

  if (activeCanonicalKeys.size > 1) {
    return {
      found: true,
      archived: false,
      alreadyArchived: false,
      projectPath: null,
      archivedPaths: [],
      ambiguous: true,
      candidatePaths: [...new Set(activeCandidates.map((candidate) => candidate.project_path))].sort(),
    };
  }

  if (activeCandidates.length === 0) {
    // Everything matching is already archived — idempotent success.
    return result(candidates, [], candidates[0].project_path);
  }

  // 3) Exactly one real directory: expand to every alias row of that directory, then archive.
  const canonicalKeys = new Set(activeCandidates.map((candidate) => canonicalizeProjectPath(candidate.project_path)));
  const aliasRows = rows.filter((candidate) => canonicalKeys.has(canonicalizeProjectPath(candidate.project_path)));
  const targetRows = aliasRows.length > 0 ? aliasRows : activeCandidates;
  return result(targetRows, archiveActive(targetRows), activeCandidates[0].project_path);
}

// Add a project manually to the config (without creating folders)
async function addProjectManually(projectPath, displayName = null) {
  const absolutePath = path.resolve(projectPath);

  try {
    await fs.access(absolutePath);
  } catch (error) {
    throw new Error(`Path does not exist: ${absolutePath}`);
  }

  const projectName = absolutePath.replace(/[\\/:\s~_]/g, '-');

  // Check for conflict in DB
  const existing = projectsDb.getProjectPath(absolutePath);
  if (existing && !existing.isArchived) {
    throw new Error(`Project already configured for path: ${absolutePath}`);
  }

  // Explicit user action: reactivating an archived row is allowed here (and only here).
  const result = projectsDb.createProjectPath(absolutePath, displayName, { reactivateArchived: true });
  if (result.outcome !== 'created' && result.outcome !== 'reactivated_archived') {
    throw new Error(`Project already configured for path: ${absolutePath}`);
  }
  clearProjectDirectoryCache();

  return {
    name: projectName,
    path: absolutePath,
    fullPath: absolutePath,
    displayName: displayName || await generateDisplayName(projectName, absolutePath),
    isManuallyAdded: true,
    // Same availability shape as GET /api/projects so the create response is consistent.
    availability: await getProjectPathAvailability(absolutePath),
    sessions: [],
    cursorSessions: []
  };
}

// Fetch Cursor sessions for a given project path
async function getCursorSessions(projectPath) {
  try {
    // Calculate cwdID hash for the project path (Cursor uses MD5 hash)
    const cwdId = crypto.createHash('md5').update(projectPath).digest('hex');
    const cursorChatsPath = path.join(os.homedir(), '.cursor', 'chats', cwdId);

    // Check if the directory exists
    try {
      await fs.access(cursorChatsPath);
    } catch (error) {
      // No sessions for this project
      return [];
    }

    // List all session directories
    const sessionDirs = await fs.readdir(cursorChatsPath);
    const sessions = [];

    for (const sessionId of sessionDirs) {
      const sessionPath = path.join(cursorChatsPath, sessionId);
      const storeDbPath = path.join(sessionPath, 'store.db');

      try {
        // Check if store.db exists
        await fs.access(storeDbPath);

        // Capture store.db mtime as a reliable fallback timestamp
        let dbStatMtimeMs = null;
        try {
          const stat = await fs.stat(storeDbPath);
          dbStatMtimeMs = stat.mtimeMs;
        } catch (_) { }

        // Open SQLite database
        const db = await open({
          filename: storeDbPath,
          driver: sqlite3.Database,
          mode: sqlite3.OPEN_READONLY
        });

        // Get metadata from meta table
        const metaRows = await db.all(`
          SELECT key, value FROM meta
        `);

        // Parse metadata
        let metadata = {};
        for (const row of metaRows) {
          if (row.value) {
            try {
              // Try to decode as hex-encoded JSON
              const hexMatch = row.value.toString().match(/^[0-9a-fA-F]+$/);
              if (hexMatch) {
                const jsonStr = Buffer.from(row.value, 'hex').toString('utf8');
                metadata[row.key] = JSON.parse(jsonStr);
              } else {
                metadata[row.key] = row.value.toString();
              }
            } catch (e) {
              metadata[row.key] = row.value.toString();
            }
          }
        }

        // Get message count
        const messageCountResult = await db.get(`
          SELECT COUNT(*) as count FROM blobs
        `);

        await db.close();

        // Extract session info
        const sessionName = metadata.title || metadata.sessionTitle || 'Untitled Session';

        // Determine timestamp - prefer createdAt from metadata, fall back to db file mtime
        let createdAt = null;
        if (metadata.createdAt) {
          createdAt = new Date(metadata.createdAt).toISOString();
        } else if (dbStatMtimeMs) {
          createdAt = new Date(dbStatMtimeMs).toISOString();
        } else {
          createdAt = new Date().toISOString();
        }

        sessions.push({
          id: sessionId,
          name: sessionName,
          createdAt: createdAt,
          lastActivity: createdAt, // For compatibility with Claude sessions
          messageCount: messageCountResult.count || 0,
          projectPath: projectPath
        });

      } catch (error) {
        console.warn(`Could not read Cursor session ${sessionId}:`, error.message);
      }
    }

    // Sort sessions by creation time (newest first)
    sessions.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));

    // Return only the first 5 sessions for performance
    return sessions.slice(0, 5);

  } catch (error) {
    console.error('Error fetching Cursor sessions:', error);
    return [];
  }
}


function normalizeComparablePath(inputPath) {
  if (!inputPath || typeof inputPath !== 'string') {
    return '';
  }

  const withoutLongPathPrefix = inputPath.startsWith('\\\\?\\')
    ? inputPath.slice(4)
    : inputPath;
  const normalized = path.normalize(withoutLongPathPrefix.trim());

  if (!normalized) {
    return '';
  }

  const resolved = path.resolve(normalized);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

async function findCodexJsonlFiles(dir) {
  const files = [];

  try {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        files.push(...await findCodexJsonlFiles(fullPath));
      } else if (entry.name.endsWith('.jsonl')) {
        files.push(fullPath);
      }
    }
  } catch (error) {
    // Skip directories we can't read
  }

  return files;
}

async function buildCodexSessionsIndex() {
  const codexSessionsDir = path.join(os.homedir(), '.codex', 'sessions');
  const sessionsByProject = new Map();

  try {
    await fs.access(codexSessionsDir);
  } catch (error) {
    return sessionsByProject;
  }

  const jsonlFiles = await findCodexJsonlFiles(codexSessionsDir);

  for (const filePath of jsonlFiles) {
    try {
      const sessionData = await parseCodexSessionFile(filePath);
      if (!sessionData || !sessionData.id) {
        continue;
      }

      const normalizedProjectPath = normalizeComparablePath(sessionData.cwd);
      if (!normalizedProjectPath) {
        continue;
      }

      const session = {
        id: sessionData.id,
        summary: sessionData.summary || 'Codex Session',
        messageCount: sessionData.messageCount || 0,
        lastActivity: sessionData.timestamp ? new Date(sessionData.timestamp) : new Date(),
        cwd: sessionData.cwd,
        model: sessionData.model,
        filePath,
        provider: 'codex',
      };

      if (!sessionsByProject.has(normalizedProjectPath)) {
        sessionsByProject.set(normalizedProjectPath, []);
      }

      sessionsByProject.get(normalizedProjectPath).push(session);
    } catch (error) {
      console.warn(`Could not parse Codex session file ${filePath}:`, error.message);
    }
  }

  for (const sessions of sessionsByProject.values()) {
    sessions.sort((a, b) => new Date(b.lastActivity) - new Date(a.lastActivity));
  }

  return sessionsByProject;
}

// Fetch Codex sessions for a given project path
async function getCodexSessions(projectPath, options = {}) {
  const { limit = 5, indexRef = null } = options;
  try {
    const normalizedProjectPath = normalizeComparablePath(projectPath);
    if (!normalizedProjectPath) {
      return [];
    }

    if (indexRef && !indexRef.sessionsByProject) {
      indexRef.sessionsByProject = await getCachedCodexIndex();
    }

    const sessionsByProject = indexRef?.sessionsByProject || await getCachedCodexIndex();
    const sessions = sessionsByProject.get(normalizedProjectPath) || [];

    // Return limited sessions for performance (0 = unlimited for deletion)
    return limit > 0 ? sessions.slice(0, limit) : [...sessions];

  } catch (error) {
    console.error('Error fetching Codex sessions:', error);
    return [];
  }
}

function isVisibleCodexUserMessage(payload) {
  if (!payload || payload.type !== 'user_message') {
    return false;
  }

  // Codex logs internal context (environment, instructions) as non-plain user_message kinds.
  if (payload.kind && payload.kind !== 'plain') {
    return false;
  }

  if (typeof payload.message !== 'string' || payload.message.trim().length === 0) {
    return false;
  }
  
  return true;
}

// Read session_meta from the first few lines of a Codex JSONL file, then stop.
function readFirstCodexSessionMeta(filePath) {
  return new Promise((resolve) => {
    const stream = fsSync.createReadStream(filePath);
    const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
    let resolved = false;
    let lineCount = 0;

    function finish(result) {
      if (resolved) return;
      resolved = true;
      rl.close();
      stream.destroy();
      resolve(result);
    }

    rl.on('line', (line) => {
      if (resolved || !line.trim()) return;
      lineCount++;
      try {
        const entry = JSON.parse(line);
        if (entry.type === 'session_meta' && entry.payload) {
          finish({
            id: entry.payload.id,
            cwd: entry.payload.cwd,
            model: entry.payload.model || entry.payload.model_provider,
            timestamp: entry.timestamp,
            git: entry.payload.git
          });
        }
      } catch {}
      if (lineCount >= 20) finish(null);
    });

    rl.on('close', () => finish(null));
    stream.on('error', () => finish(null));
  });
}

// Read the last tailBytes of a Codex JSONL file to extract summary/timestamp.
// Avoids scanning the full file for large sessions.
async function readCodexTailSummary(filePath, tailBytes = 512 * 1024) {
  let lastTimestamp = null;
  let lastUserMessage = null;
  let messageCount = 0;

  try {
    const stat = await fs.stat(filePath);
    const fileSize = stat.size;
    if (fileSize === 0) return { lastTimestamp, lastUserMessage, messageCount };

    const readSize = Math.min(fileSize, tailBytes);
    const buffer = Buffer.alloc(readSize);
    const fd = await fs.open(filePath, 'r');
    try {
      await fd.read(buffer, 0, readSize, fileSize - readSize);
    } finally {
      await fd.close();
    }

    const text = buffer.toString('utf8');
    // Skip the potentially-truncated first line when reading a partial tail.
    const firstNewline = readSize < fileSize ? text.indexOf('\n') : -1;
    const safeText = firstNewline >= 0 ? text.slice(firstNewline + 1) : text;

    for (const line of safeText.split('\n')) {
      if (!line.trim()) continue;
      try {
        const entry = JSON.parse(line);
        if (entry.timestamp) lastTimestamp = entry.timestamp;
        if (entry.type === 'event_msg' && isVisibleCodexUserMessage(entry.payload)) {
          messageCount++;
          if (entry.payload.message) lastUserMessage = entry.payload.message;
        }
        if (entry.type === 'response_item' && entry.payload?.type === 'message' && entry.payload.role === 'assistant') {
          messageCount++;
        }
      } catch {}
    }
  } catch {}

  return { lastTimestamp, lastUserMessage, messageCount };
}

// Parse a Codex session JSONL file to extract metadata.
// Reads only the file head (for session_meta) and tail (for summary/timestamp)
// instead of scanning the entire file.
async function parseCodexSessionFile(filePath) {
  try {
    const sessionMeta = await readFirstCodexSessionMeta(filePath);
    if (!sessionMeta) return null;

    const { lastTimestamp, lastUserMessage, messageCount } = await readCodexTailSummary(filePath);

    return {
      ...sessionMeta,
      timestamp: lastTimestamp || sessionMeta.timestamp,
      summary: lastUserMessage ?
        (lastUserMessage.length > 50 ? lastUserMessage.substring(0, 50) + '...' : lastUserMessage) :
        'Codex Session',
      messageCount
    };

  } catch (error) {
    console.error('Error parsing Codex session file:', error);
    return null;
  }
}

// Get messages for a specific Codex session
async function getCodexSessionMessages(sessionId, limit = null, offset = 0) {
  try {
    const codexSessionsDir = path.join(os.homedir(), '.codex', 'sessions');

    // Find the session file by searching for the session ID
    const findSessionFile = async (dir) => {
      try {
        const entries = await fs.readdir(dir, { withFileTypes: true });
        for (const entry of entries) {
          const fullPath = path.join(dir, entry.name);
          if (entry.isDirectory()) {
            const found = await findSessionFile(fullPath);
            if (found) return found;
          } else if (entry.name.includes(sessionId) && entry.name.endsWith('.jsonl')) {
            return fullPath;
          }
        }
      } catch (error) {
        // Skip directories we can't read
      }
      return null;
    };

    const sessionFilePath = await findSessionFile(codexSessionsDir);

    if (!sessionFilePath) {
      console.warn(`Codex session file not found for session ${sessionId}`);
      return { messages: [], total: 0, hasMore: false };
    }

    const messages = [];
    let tokenUsage = null;
    const fileStream = fsSync.createReadStream(sessionFilePath);
    const rl = readline.createInterface({
      input: fileStream,
      crlfDelay: Infinity
    });

    let _rlClosed = false;
    const _rlClosedP = new Promise(resolve => {
      fileStream.once('close', () => { _rlClosed = true; resolve(); });
    });

    // Helper to extract text from Codex content array
    const extractText = (content) => {
      if (!Array.isArray(content)) return content;
      return content
        .map(item => {
          if (item.type === 'input_text' || item.type === 'output_text') {
            return item.text;
          }
          if (item.type === 'text') {
            return item.text;
          }
          return '';
        })
        .filter(Boolean)
        .join('\n');
    };

    try {
    for await (const line of rl) {
      if (line.trim()) {
        try {
          const entry = JSON.parse(line);

          // Extract token usage from token_count events (keep latest)
          if (entry.type === 'event_msg' && entry.payload?.type === 'token_count' && entry.payload?.info) {
            const info = entry.payload.info;
            if (info.total_token_usage) {
              tokenUsage = {
                used: info.total_token_usage.total_tokens || 0,
                total: info.model_context_window || 200000
              };
            }
          }
          
          // Use event_msg.user_message for user-visible inputs.
          if (entry.type === 'event_msg' && isVisibleCodexUserMessage(entry.payload)) {
            messages.push({
              type: 'user',
              timestamp: entry.timestamp,
              message: {
                role: 'user',
                content: entry.payload.message
              }
            });
          }

          // response_item.message may include internal prompts for non-assistant roles.
          // Keep only assistant output from response_item.
          if (
            entry.type === 'response_item' &&
            entry.payload?.type === 'message' &&
            entry.payload.role === 'assistant'
          ) {
            const content = entry.payload.content;
            const textContent = extractText(content);

            // Only add if there's actual content
            if (textContent?.trim()) {
              messages.push({
                type: 'assistant',
                timestamp: entry.timestamp,
                message: {
                  role: 'assistant',
                  content: textContent
                }
              });
            }
          }

          if (entry.type === 'response_item' && entry.payload?.type === 'reasoning') {
            const summaryText = entry.payload.summary
              ?.map(s => s.text)
              .filter(Boolean)
              .join('\n');
            if (summaryText?.trim()) {
              messages.push({
                type: 'thinking',
                timestamp: entry.timestamp,
                message: {
                  role: 'assistant',
                  content: summaryText
                }
              });
            }
          }

          if (entry.type === 'response_item' && entry.payload?.type === 'function_call') {
            let toolName = entry.payload.name;
            let toolInput = entry.payload.arguments;

            // Map Codex tool names to Claude equivalents
            if (toolName === 'shell_command') {
              toolName = 'Bash';
              try {
                const args = JSON.parse(entry.payload.arguments);
                toolInput = JSON.stringify({ command: args.command });
              } catch (e) {
                // Keep original if parsing fails
              }
            }

            messages.push({
              type: 'tool_use',
              timestamp: entry.timestamp,
              toolName: toolName,
              toolInput: toolInput,
              toolCallId: entry.payload.call_id
            });
          }

          if (entry.type === 'response_item' && entry.payload?.type === 'function_call_output') {
            messages.push({
              type: 'tool_result',
              timestamp: entry.timestamp,
              toolCallId: entry.payload.call_id,
              output: entry.payload.output
            });
          }

          if (entry.type === 'response_item' && entry.payload?.type === 'custom_tool_call') {
            const toolName = entry.payload.name || 'custom_tool';
            const input = entry.payload.input || '';

            if (toolName === 'apply_patch') {
              // Parse Codex patch format and convert to Claude Edit format
              const fileMatch = input.match(/\*\*\* Update File: (.+)/);
              const filePath = fileMatch ? fileMatch[1].trim() : 'unknown';

              // Extract old and new content from patch
              const lines = input.split('\n');
              const oldLines = [];
              const newLines = [];

              for (const line of lines) {
                if (line.startsWith('-') && !line.startsWith('---')) {
                  oldLines.push(line.substring(1));
                } else if (line.startsWith('+') && !line.startsWith('+++')) {
                  newLines.push(line.substring(1));
                }
              }

              messages.push({
                type: 'tool_use',
                timestamp: entry.timestamp,
                toolName: 'Edit',
                toolInput: JSON.stringify({
                  file_path: filePath,
                  old_string: oldLines.join('\n'),
                  new_string: newLines.join('\n')
                }),
                toolCallId: entry.payload.call_id
              });
            } else {
              messages.push({
                type: 'tool_use',
                timestamp: entry.timestamp,
                toolName: toolName,
                toolInput: input,
                toolCallId: entry.payload.call_id
              });
            }
          }

          if (entry.type === 'response_item' && entry.payload?.type === 'custom_tool_call_output') {
            messages.push({
              type: 'tool_result',
              timestamp: entry.timestamp,
              toolCallId: entry.payload.call_id,
              output: entry.payload.output || ''
            });
          }

        } catch (parseError) {
          // Skip malformed lines
        }
      }
    }
    } finally {
      rl.close();
      fileStream.destroy();
      if (!_rlClosed) await _rlClosedP;
    }

    // Sort by timestamp
    messages.sort((a, b) => new Date(a.timestamp || 0) - new Date(b.timestamp || 0));

    const total = messages.length;

    // Apply pagination if limit is specified
    if (limit !== null) {
      const startIndex = Math.max(0, total - offset - limit);
      const endIndex = total - offset;
      const paginatedMessages = messages.slice(startIndex, endIndex);
      const hasMore = startIndex > 0;

      return {
        messages: paginatedMessages,
        total,
        hasMore,
        offset,
        limit,
        tokenUsage
      };
    }

    return { messages, tokenUsage };

  } catch (error) {
    console.error(`Error reading Codex session messages for ${sessionId}:`, error);
    return { messages: [], total: 0, hasMore: false };
  }
}

async function deleteCodexSession(sessionId) {
  try {
    const codexSessionsDir = path.join(os.homedir(), '.codex', 'sessions');

    const findJsonlFiles = async (dir) => {
      const files = [];
      try {
        const entries = await fs.readdir(dir, { withFileTypes: true });
        for (const entry of entries) {
          const fullPath = path.join(dir, entry.name);
          if (entry.isDirectory()) {
            files.push(...await findJsonlFiles(fullPath));
          } else if (entry.name.endsWith('.jsonl')) {
            files.push(fullPath);
          }
        }
      } catch (error) { }
      return files;
    };

    const jsonlFiles = await findJsonlFiles(codexSessionsDir);

    for (const filePath of jsonlFiles) {
      const sessionData = await parseCodexSessionFile(filePath);
      if (sessionData && sessionData.id === sessionId) {
        await fs.unlink(filePath);
        return true;
      }
    }

    throw new Error(`Codex session file not found for session ${sessionId}`);
  } catch (error) {
    console.error(`Error deleting Codex session ${sessionId}:`, error);
    throw error;
  }
}

function extractTextFromContent(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .filter(part => (part.type === 'text' && part.text) || part.type === 'tool_result' || part.type === 'tool_use')
      .map(part => {
        if (part.type === 'text') return part.text;
        if (part.type === 'tool_result') {
          const inner = part.content;
          if (typeof inner === 'string') return inner;
          if (Array.isArray(inner)) return inner.filter(p => p.type === 'text' && p.text).map(p => p.text).join(' ');
        }
        if (part.type === 'tool_use') {
          const parts = [part.name];
          if (part.input && typeof part.input === 'object') {
            parts.push(Object.values(part.input).map(v => (typeof v === 'string' ? v : JSON.stringify(v))).join(' '));
          }
          return parts.filter(Boolean).join(' ');
        }
        return '';
      })
      .filter(Boolean)
      .join(' ');
  }
  return '';
}

async function searchConversations(query, limit = 50, onProjectResult = null, signal = null, excludePatterns = []) {
  const safeQuery = typeof query === 'string' ? query.trim() : '';
  const safeLimit = Math.max(1, Math.min(Number.isFinite(limit) ? limit : 50, 200));
  const claudeDir = path.join(os.homedir(), '.claude', 'projects');
  const results = [];
  let totalMatches = 0;
  const words = safeQuery.toLowerCase().split(/\s+/).filter(w => w.length > 0);

  // Merge request-supplied patterns with server-side user settings patterns.
  const serverPatterns = getServerExcludePatterns();
  const allExcludePatterns = serverPatterns.length > 0
    ? [...new Set([...excludePatterns, ...serverPatterns])]
    : excludePatterns;
  if (words.length === 0) return { results: [], totalMatches: 0, query: safeQuery };

  const excludedSessionIds = new Set(buildExcludedSessionIds('claude'));
  for (const row of sessionsDb.getArchivedSessions()) {
    if (row.provider === 'claude') excludedSessionIds.add(row.session_id);
  }
  const excludedCopilotSessionIds = buildExcludedSessionIds('copilot');
  const excludedCodexSessionIds = buildExcludedSessionIds('codex');

  const isAborted = () => signal?.aborted === true;

  const isSystemMessage = (textContent) => {
    return typeof textContent === 'string' && (
      textContent.startsWith('<command-name>') ||
      textContent.startsWith('<command-message>') ||
      textContent.startsWith('<command-args>') ||
      textContent.startsWith('<local-command-stdout>') ||
      textContent.startsWith('<system-reminder>') ||
      textContent.startsWith('Caveat:') ||
      textContent.startsWith('This session is being continued from a previous') ||
      textContent.startsWith('Invalid API key') ||
      textContent.includes('{"subtasks":') ||
      textContent.includes('CRITICAL: You MUST respond with ONLY a JSON') ||
      textContent === 'Warmup'
    );
  };

  const extractText = extractTextFromContent;

  const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const wordPatternSources = words.map(word => /\p{Script=Han}/u.test(word)
    ? escapeRegex(word)
    : `(?<!\\p{L})${escapeRegex(word)}(?!\\p{L})`);
  const wordPatterns = wordPatternSources.map(source => new RegExp(source, 'u'));
  const allWordsMatch = (textLower) => {
    return wordPatterns.every(p => p.test(textLower));
  };

  const buildSnippet = (text, textLower, snippetLen = 150) => {
    let firstIndex = -1;
    let firstWordLen = 0;
    for (const source of wordPatternSources) {
      const re = new RegExp(source, 'u');
      const m = re.exec(textLower);
      if (m && (firstIndex === -1 || m.index < firstIndex)) {
        firstIndex = m.index;
        firstWordLen = m[0].length;
      }
    }
    if (firstIndex === -1) firstIndex = 0;
    const halfLen = Math.floor(snippetLen / 2);
    let start = Math.max(0, firstIndex - halfLen);
    let end = Math.min(text.length, firstIndex + halfLen + firstWordLen);
    let snippet = text.slice(start, end).replace(/\n/g, ' ');
    const prefix = start > 0 ? '...' : '';
    const suffix = end < text.length ? '...' : '';
    snippet = prefix + snippet + suffix;
    const snippetLower = snippet.toLowerCase();
    const highlights = [];
    for (const source of wordPatternSources) {
      const re = new RegExp(source, 'gu');
      let match;
      while ((match = re.exec(snippetLower)) !== null) {
        highlights.push({ start: match.index, end: match.index + match[0].length });
      }
    }
    highlights.sort((a, b) => a.start - b.start);
    const merged = [];
    for (const h of highlights) {
      const last = merged[merged.length - 1];
      if (last && h.start <= last.end) {
        last.end = Math.max(last.end, h.end);
      } else {
        merged.push({ ...h });
      }
    }
    return { snippet, highlights: merged };
  };

  try {
    const projectRows = projectsDb.getAllProjectRows();
    const projectDirs = projectRows.filter(row => !row.isArchived).map(row => ({
      name: row.claude_dir_name || pathToClaudeProjectName(row.project_path),
      projectPath: row.project_path,
      displayName: row.custom_project_name,
    }));
    // Include unindexed history without rediscovering archived project directories.
    const knownProjectNames = new Set(projectRows.map(row =>
      row.claude_dir_name || pathToClaudeProjectName(row.project_path)));
    try {
      const entries = await fs.readdir(claudeDir, { withFileTypes: true });
      projectDirs.push(...entries.filter(entry => entry.isDirectory() && !knownProjectNames.has(entry.name)));
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    let scannedProjects = 0;
    const totalProjects = new Set(projectDirs.map(project => project.name)).size;
    const scannedProjectNames = new Set();
    const projectResultsByName = new Map();
    const searchProjects = [];
    const sources = [];
    const markProject = projectName => {
      scannedProjectNames.add(projectName);
      scannedProjects = scannedProjectNames.size;
    };
    const publishProject = projectResult => {
      if (!results.includes(projectResult)) results.push(projectResult);
      onProjectResult?.({
        projectResult: { ...projectResult, sessions: [...projectResult.sessions] },
        totalMatches, scannedProjects, totalProjects,
      });
    };

    for (const projectEntry of projectDirs) {
      if (totalMatches >= safeLimit || isAborted()) break;

      const projectName = projectEntry.name;
      const projectDir = path.join(claudeDir, projectName);
      const actualDir = projectEntry.projectPath || await extractProjectDirectory(projectName);

      if (actualDir && matchesExcludePattern(actualDir, allExcludePatterns)) {
        markProject(projectName);
        continue;
      }

      const displayName = projectEntry.displayName
        || await generateDisplayName(projectName, actualDir);

      let files;
      try {
        files = await fs.readdir(projectDir);
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        files = [];
      }

      const indexedRows = actualDir ? sessionsDb.getSessionsByProjectPath(actualDir) : [];
      const indexedById = new Map(indexedRows.map(row => [row.session_id, row]));
      const sessionFiles = files.filter(
        file => file.endsWith('.jsonl') && !file.startsWith('agent-')
      ).map(file => ({
        sessionId: file.slice(0, -6),
        provider: 'claude',
        filePath: path.join(projectDir, file),
        summary: indexedById.get(file.slice(0, -6))?.custom_name
          || indexedById.get(file.slice(0, -6))?.generated_summary,
        updatedAt: indexedById.get(file.slice(0, -6))?.updated_at,
      }));
      if (actualDir) {
        for (const row of indexedRows) {
          if (row.provider !== 'copilot' || !row.jsonl_path) continue;
          sessionFiles.push({
            sessionId: row.session_id,
            provider: 'copilot',
            filePath: row.jsonl_path,
            summary: row.custom_name || row.generated_summary,
            updatedAt: row.updated_at,
          });
        }
      }

      let projectResult = projectResultsByName.get(projectName);
      if (!projectResult) {
        projectResult = { projectName, projectDisplayName: displayName, sessions: [] };
        projectResultsByName.set(projectName, projectResult);
      }
      searchProjects.push({ actualDir, projectResult });
      sources.push(...sessionFiles
        .filter(source => !(source.provider === 'copilot' ? excludedCopilotSessionIds : excludedSessionIds).has(source.sessionId))
        .map(source => ({ ...source, projectResult })));
    }

    if (isAborted() || searchProjects.length === 0) return { results, totalMatches, query: safeQuery };
    const projectsByPath = new Map(searchProjects.map(project => [
      normalizeComparablePath(project.actualDir), project,
    ]));
    for (const filePath of await findCodexJsonlFiles(path.join(os.homedir(), '.codex', 'sessions'))) {
      sources.push({ provider: 'codex', filePath });
    }
    sources.sort((a, b) => new Date(b.updatedAt || 0) - new Date(a.updatedAt || 0));
    const sourcesByPath = new Map();
    for (const source of sources) {
      const key = normalizeComparablePath(source.filePath);
      if (!sourcesByPath.has(key)) sourcesByPath.set(key, source);
    }

    for await (const candidate of findConversationCandidates(
      [...sourcesByPath.values()].map(source => source.filePath), words, signal
    )) {
      if (totalMatches >= safeLimit || isAborted()) break;
      let source = sourcesByPath.get(normalizeComparablePath(candidate));
      if (source.provider === 'codex') {
        let meta;
        try {
          meta = await readFirstCodexSessionMeta(source.filePath);
        } catch (error) {
          if (error.code !== 'ENOENT') throw error;
          console.warn(`[searchConversations] Transcript no longer exists: ${source.filePath}`);
          continue;
        }
        const project = projectsByPath.get(normalizeComparablePath(meta?.cwd));
        if (!project || !meta?.id) continue;
        source = { ...source, sessionId: meta.id, projectResult: project.projectResult };
      }
      const projectResult = source.projectResult;

      // Skip the whole file when its session is excluded (file-level filter).
      // Entry-level filtering is unreliable because the SDK rewrites a forked file using
      // the source session's ID instead of the fork ID.
      const fileSessionId = source.sessionId;
      const excludedIds = source.provider === 'copilot' ? excludedCopilotSessionIds
        : source.provider === 'codex' ? excludedCodexSessionIds : excludedSessionIds;
      if (excludedIds.has(fileSessionId)) continue;

      const filePath = source.filePath;
      // Use filename as the canonical sessionId — avoids duplicates caused by
      // the SDK writing source-session IDs into fork files.
      let fileSummary = source.summary;
      const pendingSummaries = new Map();
      let fileLastMessages = {};
      const fileMatches = [];

      let _sfStream = null, _sfRl = null, _sfClosed = false, _sfClosedP = null;
      try {
        _sfStream = fsSync.createReadStream(filePath);
        _sfClosedP = new Promise(resolve => {
          _sfStream.once('close', () => { _sfClosed = true; resolve(); });
        });
        _sfRl = readline.createInterface({
          input: _sfStream,
          crlfDelay: Infinity
        });

        for await (const line of _sfRl) {
          if (totalMatches >= safeLimit || isAborted()) break;
          if (!line.trim()) continue;

          let entry;
          try {
            entry = JSON.parse(line);
          } catch {
            continue;
          }
          if (source.provider === 'copilot' && (entry.type === 'user.message' || entry.type === 'assistant.message')) {
            entry.message = {
              role: entry.type === 'user.message' ? 'user' : 'assistant',
              content: entry.data?.content,
            };
          }
          if (source.provider === 'codex') {
            const payload = entry.payload;
            if (entry.type === 'event_msg' && isVisibleCodexUserMessage(payload)) {
              entry.message = { role: 'user', content: payload.message };
            } else if (entry.type === 'response_item' && payload?.type === 'message') {
              entry.message = {
                role: payload.role,
                content: Array.isArray(payload.content) ? payload.content
                  .filter(part => part.type === 'input_text' || part.type === 'output_text')
                  .map(part => ({ type: 'text', text: part.text })) : [],
              };
            }
          }

          if (entry.type === 'summary' && entry.summary) {
            fileSummary = entry.summary;
          }

          // Apply pending summary via leafUuid/parentUuid chain
          if (!fileSummary && entry.leafUuid) {
            pendingSummaries.set(entry.leafUuid, entry.summary);
          }
          if (!fileSummary && entry.parentUuid) {
            const pending = pendingSummaries.get(entry.parentUuid);
            if (pending) fileSummary = pending;
          }

          // Track last user/assistant message for fallback title
          if (entry.message?.content && !entry.isApiErrorMessage) {
            const role = entry.message.role;
            if (role === 'user' || role === 'assistant') {
              const text = extractText(entry.message.content);
              if (text && !isSystemMessage(text) && !(role === 'user' && isSubAgentEntry(entry))) {
                if (role === 'user') fileLastMessages.user = text;
                else fileLastMessages.assistant = text;
              }
            }
          }

          if (!entry.message?.content) continue;
          if (entry.message.role !== 'user' && entry.message.role !== 'assistant') continue;
          if (entry.isApiErrorMessage) continue;

          const text = extractText(entry.message.content);
          if (!text || isSystemMessage(text)) continue;

          const textLower = text.toLowerCase();
          if (!allWordsMatch(textLower)) continue;

          if (fileMatches.length < 2) {
            const { snippet, highlights } = buildSnippet(text, textLower);
            fileMatches.push({
              role: entry.message.role,
              snippet,
              highlights,
              timestamp: entry.timestamp || null,
              provider: source.provider,
              messageUuid: entry.uuid || entry.id || null
            });
            totalMatches++;
            if (fileMatches.length === 2 && fileSummary) break;
          }
        }
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        console.warn(`[searchConversations] Transcript no longer exists: ${filePath}`);
      } finally {
        if (_sfRl) _sfRl.close();
        if (_sfStream) _sfStream.destroy();
        if (!_sfClosed && _sfClosedP) await _sfClosedP;
      }

      if (fileMatches.length > 0) {
        const lastMsg = fileLastMessages.user || fileLastMessages.assistant;
        projectResult.sessions.push({
          sessionId: fileSessionId,
          provider: source.provider,
          sessionSummary: fileSummary || (lastMsg
            ? (lastMsg.length > 50 ? lastMsg.substring(0, 50) + '...' : lastMsg)
            : 'New Session'),
          matches: fileMatches
        });
        publishProject(projectResult);
      }
    }

    for (const { actualDir, projectResult } of searchProjects) {
      if (totalMatches >= safeLimit || isAborted()) break;
      const previousSessionCount = projectResult.sessions.length;
      // Search Gemini sessions for this project
      try {
        const actualProjectDir = actualDir;
        if (actualProjectDir && !isAborted() && totalMatches < safeLimit) {
          await searchGeminiSessionsForProject(
            actualProjectDir, projectResult, words, allWordsMatch,
            buildSnippet, safeLimit, () => totalMatches, (n) => { totalMatches += n; }
          );
        }
      } catch {
        // Skip gemini search errors
      }

      markProject(projectResult.projectName);
      if (projectResult.sessions.length > previousSessionCount) {
        publishProject(projectResult);
      } else if (onProjectResult && scannedProjects % 10 === 0) {
        onProjectResult({ projectResult: null, totalMatches, scannedProjects, totalProjects });
      }
    }
  } catch (error) {
    console.error('[searchConversations] Search failed:', error);
    throw error;
  }

  return { results, totalMatches, query: safeQuery };
}

async function searchGeminiSessionsForProject(
  projectPath, projectResult, words, allWordsMatch,
  buildSnippet, limit, getTotalMatches, addMatches
) {
  // 1) Search in-memory sessions (created via UI)
  for (const [sessionId, session] of sessionManager.sessions) {
    if (getTotalMatches() >= limit) break;
    if (session.projectPath !== projectPath) continue;

    const matches = [];
    for (const msg of session.messages) {
      if (getTotalMatches() >= limit) break;
      if (msg.role !== 'user' && msg.role !== 'assistant') continue;

      const text = typeof msg.content === 'string' ? msg.content
        : Array.isArray(msg.content) ? msg.content.filter(p => p.type === 'text').map(p => p.text).join(' ')
        : '';
      if (!text) continue;

      const textLower = text.toLowerCase();
      if (!allWordsMatch(textLower)) continue;

      if (matches.length < 2) {
        const { snippet, highlights } = buildSnippet(text, textLower);
        matches.push({
          role: msg.role, snippet, highlights,
          timestamp: msg.timestamp ? msg.timestamp.toISOString() : null,
          provider: 'gemini'
        });
        addMatches(1);
      }
    }

    if (matches.length > 0) {
      const firstUserMsg = session.messages.find(m => m.role === 'user');
      const summary = firstUserMsg?.content
        ? (typeof firstUserMsg.content === 'string'
          ? (firstUserMsg.content.length > 50 ? firstUserMsg.content.substring(0, 50) + '...' : firstUserMsg.content)
          : 'Gemini Session')
        : 'Gemini Session';

      projectResult.sessions.push({
        sessionId,
        provider: 'gemini',
        sessionSummary: summary,
        matches
      });
    }
  }

  // 2) Search Gemini CLI sessions on disk (~/.gemini/tmp/<project>/chats/*.json)
  const normalizedProjectPath = normalizeComparablePath(projectPath);
  if (!normalizedProjectPath) return;

  const geminiTmpDir = path.join(os.homedir(), '.gemini', 'tmp');
  try {
    await fs.access(geminiTmpDir);
  } catch {
    return;
  }

  const trackedSessionIds = new Set();
  for (const [sid] of sessionManager.sessions) {
    trackedSessionIds.add(sid);
  }

  let projectDirs;
  try {
    projectDirs = await fs.readdir(geminiTmpDir);
  } catch {
    return;
  }

  for (const projectDir of projectDirs) {
    if (getTotalMatches() >= limit) break;

    const projectRootFile = path.join(geminiTmpDir, projectDir, '.project_root');
    let projectRoot;
    try {
      projectRoot = (await fs.readFile(projectRootFile, 'utf8')).trim();
    } catch {
      continue;
    }

    if (normalizeComparablePath(projectRoot) !== normalizedProjectPath) continue;

    const chatsDir = path.join(geminiTmpDir, projectDir, 'chats');
    let chatFiles;
    try {
      chatFiles = await fs.readdir(chatsDir);
    } catch {
      continue;
    }

    for (const chatFile of chatFiles) {
      if (getTotalMatches() >= limit) break;
      if (!chatFile.endsWith('.json')) continue;

      try {
        const filePath = path.join(chatsDir, chatFile);
        const data = await fs.readFile(filePath, 'utf8');
        const session = JSON.parse(data);
        if (!session.messages || !Array.isArray(session.messages)) continue;

        const cliSessionId = session.sessionId || chatFile.replace('.json', '');
        if (trackedSessionIds.has(cliSessionId)) continue;

        const matches = [];
        let firstUserText = null;

        for (const msg of session.messages) {
          if (getTotalMatches() >= limit) break;

          const role = msg.type === 'user' ? 'user'
            : (msg.type === 'gemini' || msg.type === 'assistant') ? 'assistant'
            : null;
          if (!role) continue;

          let text = '';
          if (typeof msg.content === 'string') {
            text = msg.content;
          } else if (Array.isArray(msg.content)) {
            text = msg.content
              .filter(p => p.text)
              .map(p => p.text)
              .join(' ');
          }
          if (!text) continue;

          if (role === 'user' && !firstUserText) firstUserText = text;

          const textLower = text.toLowerCase();
          if (!allWordsMatch(textLower)) continue;

          if (matches.length < 2) {
            const { snippet, highlights } = buildSnippet(text, textLower);
            matches.push({
              role, snippet, highlights,
              timestamp: msg.timestamp || null,
              provider: 'gemini'
            });
            addMatches(1);
          }
        }

        if (matches.length > 0) {
          const summary = firstUserText
            ? (firstUserText.length > 50 ? firstUserText.substring(0, 50) + '...' : firstUserText)
            : 'Gemini CLI Session';

          projectResult.sessions.push({
            sessionId: cliSessionId,
            provider: 'gemini',
            sessionSummary: summary,
            matches
          });
        }
      } catch {
        continue;
      }
    }
  }
}

async function getGeminiCliSessions(projectPath) {
  const normalizedProjectPath = normalizeComparablePath(projectPath);
  if (!normalizedProjectPath) return [];

  const geminiTmpDir = path.join(os.homedir(), '.gemini', 'tmp');
  try {
    await fs.access(geminiTmpDir);
  } catch {
    return [];
  }

  const sessions = [];
  let projectDirs;
  try {
    projectDirs = await fs.readdir(geminiTmpDir);
  } catch {
    return [];
  }

  for (const projectDir of projectDirs) {
    const projectRootFile = path.join(geminiTmpDir, projectDir, '.project_root');
    let projectRoot;
    try {
      projectRoot = (await fs.readFile(projectRootFile, 'utf8')).trim();
    } catch {
      continue;
    }

    if (normalizeComparablePath(projectRoot) !== normalizedProjectPath) continue;

    const chatsDir = path.join(geminiTmpDir, projectDir, 'chats');
    let chatFiles;
    try {
      chatFiles = await fs.readdir(chatsDir);
    } catch {
      continue;
    }

    for (const chatFile of chatFiles) {
      if (!chatFile.endsWith('.json')) continue;
      try {
        const filePath = path.join(chatsDir, chatFile);
        const data = await fs.readFile(filePath, 'utf8');
        const session = JSON.parse(data);
        if (!session.messages || !Array.isArray(session.messages)) continue;

        const sessionId = session.sessionId || chatFile.replace('.json', '');
        const firstUserMsg = session.messages.find(m => m.type === 'user');
        let summary = 'Gemini CLI Session';
        if (firstUserMsg) {
          const text = Array.isArray(firstUserMsg.content)
            ? firstUserMsg.content.filter(p => p.text).map(p => p.text).join(' ')
            : (typeof firstUserMsg.content === 'string' ? firstUserMsg.content : '');
          if (text) {
            summary = text.length > 50 ? text.substring(0, 50) + '...' : text;
          }
        }

        sessions.push({
          id: sessionId,
          summary,
          messageCount: session.messages.length,
          lastActivity: session.lastUpdated || session.startTime || null,
          provider: 'gemini'
        });
      } catch {
        continue;
      }
    }
  }

  return sessions.sort((a, b) =>
    new Date(b.lastActivity || 0) - new Date(a.lastActivity || 0)
  );
}

async function getGeminiCliSessionMessages(sessionId) {
  const geminiTmpDir = path.join(os.homedir(), '.gemini', 'tmp');
  let projectDirs;
  try {
    projectDirs = await fs.readdir(geminiTmpDir);
  } catch {
    return [];
  }

  for (const projectDir of projectDirs) {
    const chatsDir = path.join(geminiTmpDir, projectDir, 'chats');
    let chatFiles;
    try {
      chatFiles = await fs.readdir(chatsDir);
    } catch {
      continue;
    }

    for (const chatFile of chatFiles) {
      if (!chatFile.endsWith('.json')) continue;
      try {
        const filePath = path.join(chatsDir, chatFile);
        const data = await fs.readFile(filePath, 'utf8');
        const session = JSON.parse(data);
        const fileSessionId = session.sessionId || chatFile.replace('.json', '');
        if (fileSessionId !== sessionId) continue;

        return (session.messages || []).map(msg => {
          const role = msg.type === 'user' ? 'user'
            : (msg.type === 'gemini' || msg.type === 'assistant') ? 'assistant'
            : msg.type;

          let content = '';
          if (typeof msg.content === 'string') {
            content = msg.content;
          } else if (Array.isArray(msg.content)) {
            content = msg.content.filter(p => p.text).map(p => p.text).join('\n');
          }

          return {
            type: 'message',
            message: { role, content },
            timestamp: msg.timestamp || null
          };
        });
      } catch {
        continue;
      }
    }
  }

  return [];
}

export {
  getProjects,
  getProject,
  getProjectGitBranch,
  refreshProjectSessions,
  surgicallyUpdateSession,
  getSessions,
  getRecentSessions,
  getSessionMessages,
  getSessionFileMeta,
  renameProject,
  deleteSession,
  forkSession,
  countProjectSessions,
  isProjectEmpty,
  deleteProject,
  addProjectManually,
  loadProjectConfig,
  saveProjectConfig,
  extractProjectDirectory,
  clearProjectDirectoryCache,
  getProjectPathAvailability,
  PROJECT_PATH_MISSING_ERROR_CODES,
  archiveProjectByName,
  archiveProjectsUnderPath,
  clearSessionMessagesCache,
  getCodexSessions,
  getCodexSessionMessages,
  deleteCodexSession,
  getGeminiCliSessions,
  getGeminiCliSessionMessages,
  searchConversations,
  extractTextFromContent,
  dedupeCopilotSessionAliases,
  paginateRecentSessionRows,
  paginateForkTrees,
  invalidateExcludedSessionIdsCache,
  buildExcludedSessionIds,
  matchesExcludePattern
};
