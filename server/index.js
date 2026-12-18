#!/usr/bin/env node
// Load environment variables before other imports execute
import './load-env.js';
import { createWatcherDebounce } from './watcher-debounce.js';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { dirname } from 'path';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const installMode = fs.existsSync(path.join(__dirname, '..', '.git')) ? 'git' : 'npm';

// ── WebSocket 全量日志 ──────────────────────────────────────────────────────
// 环境变量 WS_LOG_FILE 指定路径时启用，例如：WS_LOG_FILE=/tmp/ws.log npm run dev
const WS_LOG_FILE = process.env.WS_LOG_FILE || null;
const wsLogStream = WS_LOG_FILE
    ? fs.createWriteStream(WS_LOG_FILE, { flags: 'a' })
    : null;

function wsLog(direction, sessionId, data) {
    if (!wsLogStream) return;
    const line = JSON.stringify({
        ts: new Date().toISOString(),
        dir: direction,   // 'recv' | 'send'
        sid: sessionId,
        data,
    });
    wsLogStream.write(line + '\n');
}
// ───────────────────────────────────────────────────────────────────────────

// ── HTTP REST API 日志 ──────────────────────────────────────────────────────
// 环境变量 HTTP_LOG_FILE 指定路径时启用，例如：HTTP_LOG_FILE=/tmp/http.log npm run dev
const HTTP_LOG_FILE = process.env.HTTP_LOG_FILE || null;
const httpLogStream = HTTP_LOG_FILE
    ? fs.createWriteStream(HTTP_LOG_FILE, { flags: 'a' })
    : null;

function httpLogMiddleware(req, res, next) {
    if (!httpLogStream) return next();
    const start = Date.now();
    const { method, url } = req;
    res.on('finish', () => {
        const line = JSON.stringify({
            ts: new Date().toISOString(),
            method,
            url,
            status: res.statusCode,
            ms: Date.now() - start,
        });
        httpLogStream.write(line + '\n');
    });
    next();
}
// ───────────────────────────────────────────────────────────────────────────

// ANSI color codes for terminal output
const colors = {
    reset: '\x1b[0m',
    bright: '\x1b[1m',
    cyan: '\x1b[36m',
    green: '\x1b[32m',
    yellow: '\x1b[33m',
    blue: '\x1b[34m',
    dim: '\x1b[2m',
};

const c = {
    info: (text) => `${colors.cyan}${text}${colors.reset}`,
    ok: (text) => `${colors.green}${text}${colors.reset}`,
    warn: (text) => `${colors.yellow}${text}${colors.reset}`,
    tip: (text) => `${colors.blue}${text}${colors.reset}`,
    bright: (text) => `${colors.bright}${text}${colors.reset}`,
    dim: (text) => `${colors.dim}${text}${colors.reset}`,
};

console.log('SERVER_PORT from env:', process.env.SERVER_PORT);

import express from 'express';
import { WebSocketServer, WebSocket } from 'ws';
import os from 'os';
import http from 'http';
import cors from 'cors';
import { promises as fsPromises } from 'fs';
import { spawn } from 'child_process';
import pty from 'node-pty';
import fetch from 'node-fetch';
import mime from 'mime-types';

import { getProjects, getProject, refreshProjectSessions, surgicallyUpdateSession, getSessions, getRecentSessions, renameProject, deleteSession, forkSession, deleteProject, addProjectManually, extractProjectDirectory, clearProjectDirectoryCache, clearSessionMessagesCache, searchConversations, getSessionFileMeta, invalidateExcludedSessionIdsCache, getProjectPathAvailability, archiveProjectByName, archiveProjectsUnderPath } from './projects.js';
import { projectsDb } from './modules/database/index.js';
import { clearFetchHistoryCache } from './providers/claude/adapter.js';
import { queryClaudeSDK, abortClaudeSDKSession, isClaudeSDKSessionActive, getClaudeSDKSessionStartTime, getActiveClaudeSDKSessions, resolveToolApproval, getPendingApprovalsForSession, reconnectSessionWriter } from './claude-sdk.js';
let queryCopilotSDK, abortCopilotSession, isCopilotSessionActive, getCopilotSessionStartTime, getActiveCopilotSessions, listCopilotModels, resolveCopilotSessionId;
let clearCopilotSessionCache;
try {
  const copilotModule = await import('./copilot-sdk.js');
  queryCopilotSDK = copilotModule.queryCopilotSDK;
  abortCopilotSession = copilotModule.abortCopilotSession;
  isCopilotSessionActive = copilotModule.isCopilotSessionActive;
  getCopilotSessionStartTime = copilotModule.getCopilotSessionStartTime;
  getActiveCopilotSessions = copilotModule.getActiveCopilotSessions;
  listCopilotModels = copilotModule.listCopilotModels;
  resolveCopilotSessionId = copilotModule.resolveCopilotSessionId;
  clearCopilotSessionCache = copilotModule.clearCopilotSessionCache;
} catch (e) {
  console.warn('[copilot-sdk] @github/copilot-sdk not available, Copilot features disabled:', e.message);
  queryCopilotSDK = async () => { throw new Error('Copilot SDK not available'); };
  abortCopilotSession = () => {};
  isCopilotSessionActive = () => false;
  getCopilotSessionStartTime = () => null;
  getActiveCopilotSessions = () => [];
  listCopilotModels = async () => { throw new Error('Copilot SDK not available'); };
  resolveCopilotSessionId = (sessionId) => sessionId;
}
import { pendingLocalIdMappings, saveLocalIdMapping } from './localids.js';
import { spawnCursor, abortCursorSession, isCursorSessionActive, getActiveCursorSessions } from './cursor-cli.js';
import { queryCodex, abortCodexSession, isCodexSessionActive, getActiveCodexSessions } from './openai-codex.js';
import { spawnGemini, abortGeminiSession, isGeminiSessionActive, getActiveGeminiSessions } from './gemini-cli.js';
import sessionManager from './sessionManager.js';
import gitRoutes from './routes/git.js';
import authRoutes from './routes/auth.js';
import mcpRoutes from './routes/mcp.js';
import cursorRoutes from './routes/cursor.js';
import taskmasterRoutes from './routes/taskmaster.js';
import mcpUtilsRoutes from './routes/mcp-utils.js';
import commandsRoutes from './routes/commands.js';
import providersRoutes from './routes/providers.js';
import settingsRoutes from './routes/settings.js';
import favoritesRoutes from './routes/favorites.js';
import agentRoutes from './routes/agent.js';
import projectsRoutes, { WORKSPACES_ROOT, validateWorkspacePath } from './routes/projects.js';
import cliAuthRoutes from './routes/cli-auth.js';
import userRoutes from './routes/user.js';
import codexRoutes from './routes/codex.js';
import geminiRoutes from './routes/gemini.js';
import pluginsRoutes from './routes/plugins.js';
import messagesRoutes from './routes/messages.js';
import ttsRoutes from './routes/tts.js';
import sttRoutes from './routes/stt.js';
import scheduledTasksRoutes from './routes/scheduled-tasks.js';
import { createNormalizedMessage } from './providers/types.js';
import { getProvider } from './providers/registry.js';
import { startEnabledPluginServers, stopAllPlugins, getPluginPort } from './utils/plugin-process-manager.js';
import { initializeDatabase, sessionNamesDb, sessionDb, sessionFileCache, sessionsDb, applyCustomSessionNames, applyHiddenFromRecents, applyReadState } from './database/db.js';
import { startScheduledTaskService, stopScheduledTaskService, getRunningTaskCount, getRunningScheduledTasks } from './scheduled-tasks/service.js';
import { onScheduledTaskRunState } from './scheduled-tasks/events.js';
import { stopAllTapSessions, tapViewerProxyForSession } from './tap.js';
import { sessionSynchronizerService, initializeSessionsWatcher, legacyCoveredPaths } from './modules/providers/index.js';
import { configureWebPush } from './services/vapid-keys.js';
import { validateApiKey, authenticateToken, authenticateWebSocket } from './middleware/auth.js';
import { IS_PLATFORM } from './constants/config.js';
import { getConnectableHost } from '../shared/networkHosts.js';

const VALID_PROVIDERS = ['claude', 'codex', 'cursor', 'gemini', 'copilot'];

// File system watchers for provider project/session folders
const PROVIDER_WATCH_PATHS = [
    { provider: 'claude', rootPath: path.join(os.homedir(), '.claude', 'projects') },
    { provider: 'cursor', rootPath: path.join(os.homedir(), '.cursor', 'chats') },
    { provider: 'codex', rootPath: path.join(os.homedir(), '.codex', 'sessions') },
    { provider: 'gemini', rootPath: path.join(os.homedir(), '.gemini', 'projects') }
    // NOTE: no 'gemini_sessions' entry — registry.ts has no synchronizer with that
    // provider name, so synchronizeProviderFile('gemini_sessions', …) always returned
    // null (a dead watcher). Real Gemini CLI sessions live under ~/.gemini/tmp/<project>/chats/
    // and are picked up by the 'gemini' synchronizer.
];
const WATCHER_IGNORED_PATTERNS = [
    '**/node_modules/**',
    '**/.git/**',
    '**/dist/**',
    '**/build/**',
    '**/*.tmp',
    '**/*.swp',
    '**/.DS_Store'
];
const WATCHER_DEBOUNCE_MS = 300;
let projectsWatchers = [];
const connectedClients = new Set();

// Broadcast progress to all connected WebSocket clients
function broadcastProgress(progress) {
    const message = JSON.stringify({
        type: 'loading_progress',
        ...progress
    });
    connectedClients.forEach(client => {
        if (client.readyState === WebSocket.OPEN) {
            client.send(message);
        }
    });
}

/**
 * docs §15: push the running-task count to every open UI as soon as an agent starts
 * or a run finishes, so the badge is live instead of waiting for its poll. The count
 * is computed once here rather than by every client. Best-effort by design.
 */
async function broadcastScheduledTaskRunningCount() {
    try {
        // §22: ship the list alongside the count so an open panel updates live.
        const { count, runs } = await getRunningScheduledTasks();
        const message = JSON.stringify({ type: 'scheduled_task_running_count', count, runs });
        connectedClients.forEach(client => {
            if (client.readyState === WebSocket.OPEN) {
                client.send(message);
            }
        });
    } catch (err) {
        console.error('[scheduled-tasks] running-count broadcast failed:', err && err.message ? err.message : err);
    }
}

// Setup file system watchers for Claude, Cursor, and Codex project/session folders

/**
 * Read the last UUID from a JSONL file. Used as a cursor so we can find
 * the *first* new user message appended after this point.
 */
async function getLastJsonlUUID(projectPath, sessionId) {
    if (!projectPath || !sessionId) return null;
    try {
        const encodedPath = projectPath.replace(/[^a-zA-Z0-9-]/g, '-');
        const jsonlPath = path.join(os.homedir(), '.claude', 'projects', encodedPath, `${sessionId}.jsonl`);
        const content = await fsPromises.readFile(jsonlPath, 'utf8');
        const lines = content.split('\n').filter(l => l.trim());
        for (let i = lines.length - 1; i >= 0; i--) {
            try {
                const entry = JSON.parse(lines[i]);
                if (entry.uuid) return entry.uuid;
            } catch { /* skip */ }
        }
    } catch { /* file doesn't exist yet (new session) */ }
    return null;
}

// When a Claude JSONL file is added or changed, resolve any pending localid mappings
// for that session. By the time chokidar fires (after awaitWriteFinish stabilization),
// the user message is guaranteed to be written to the JSONL.
async function resolveLocalIdIfPending(filePath) {
    if (!filePath.endsWith('.jsonl')) return;
    const sessionId = path.basename(filePath, '.jsonl');

    const pendingIdx = pendingLocalIdMappings.findIndex(p => {
        if (p.sessionId) return p.sessionId === sessionId;
        // New session: match by project directory
        const projectKey = p.projectPath.replace(/[^a-zA-Z0-9-]/g, '-');
        return path.dirname(filePath).endsWith(projectKey);
    });
    if (pendingIdx < 0) return;

    const pending = pendingLocalIdMappings[pendingIdx];
    try {
        const content = await fsPromises.readFile(filePath, 'utf8');
        const lines = content.split('\n').filter(l => l.trim());
        // Find the first user message that appears AFTER the cursor (cursorUUID).
        // cursorUUID is the last UUID we recorded before the SDK was invoked,
        // so the newly written user message is guaranteed to come after it.
        // If cursorUUID is null (new session), start from the beginning of the file.
        let pastCursor = (pending.cursorUUID === null);
        for (const line of lines) {
            try {
                const entry = JSON.parse(line);
                if (!pastCursor) {
                    if (entry.uuid === pending.cursorUUID) pastCursor = true;
                    continue;
                }
                if (entry.type === 'user' && entry.uuid && entry.message?.content) {
                    const hasText = Array.isArray(entry.message.content)
                        ? entry.message.content.some(p => p.type === 'text')
                        : typeof entry.message.content === 'string';
                    if (hasText) {
                        await saveLocalIdMapping(sessionId, pending.localMessageId, entry.uuid);
                        pendingLocalIdMappings.splice(pendingIdx, 1);
                        break;
                    }
                }
            } catch { /* skip malformed line */ }
        }
    } catch { /* JSONL not readable — leave pending for next watcher event */ }
}

// Cached full project list — maintained by flushBroadcast and the HTTP /api/projects handler.
// Allows targeted single-project refresh: when only one project's file changes, we re-run
// getProject() for that project only, replace its entry in this cache, and broadcast the
// updated list — avoiding a full 15-project getProjects() rebuild on every file write.
let _cachedProjectsList = null;

/**
 * Drop every cached view of the project list and push a fresh `projects_updated` payload to all
 * connected WS clients. Called after an explicit project delete/archive so a subsequent
 * fast-path flush cannot re-broadcast the stale cached reference (issue #16).
 */
async function refreshProjectsCacheAndBroadcast(changeType = 'change', watchProvider = 'claude') {
    _cachedProjectsList = null;
    clearProjectDirectoryCache();
    try {
        let projects = await getProjects();
        // getProjects() dedups concurrent rebuilds, so a rebuild that started before this
        // delete/archive may still contain the removed row. Detect that against the live DB and
        // rebuild once more — the second call cannot join a stale in-flight promise.
        const activePaths = new Set(projectsDb.getAllProjects().map((row) => row.project_path));
        if (projects.some((project) => project.path && !activePaths.has(project.path))) {
            projects = await getProjects();
        }
        _cachedProjectsList = projects;
        const message = JSON.stringify({
            type: 'projects_updated',
            projects,
            timestamp: new Date().toISOString(),
            changeType,
            watchProvider,
            updatedSessionIds: [],
            batched: false,
        });
        connectedClients.forEach(client => {
            if (client.readyState === WebSocket.OPEN) client.send(message);
        });
        return projects;
    } catch (error) {
        console.error('[ERROR] refreshProjectsCacheAndBroadcast failed:', error);
        return null;
    }
}

async function setupProjectsWatcher() {
    const chokidar = (await import('chokidar')).default;

    await Promise.all(
        projectsWatchers.map(async (watcher) => {
            try {
                await watcher.close();
            } catch (error) {
                console.error('[WARN] Failed to close watcher:', error);
            }
        })
    );
    projectsWatchers = [];

    // ── Batched broadcast ─────────────────────────────────────────────────────
    // Collect sync results from all providers, then do ONE getProjects() + broadcast
    // per 500 ms window (max wait 2000 ms). This prevents N broadcasts when N files
    // change simultaneously (e.g. bulk write, new session with many hook events).
    const BROADCAST_DEBOUNCE_MS = 500;
    const BROADCAST_MAX_WAIT_MS = 2000;
    let pendingBroadcast = { changeTypes: new Set(), providers: new Set(), sessionIds: new Set() };
    let broadcastDebounceTimer = null;
    let broadcastMaxWaitTimer = null;

    let _flushInflight = null;

    async function flushBroadcast() {
        if (broadcastDebounceTimer) { clearTimeout(broadcastDebounceTimer); broadcastDebounceTimer = null; }
        if (broadcastMaxWaitTimer) { clearTimeout(broadcastMaxWaitTimer); broadcastMaxWaitTimer = null; }

        // Serialise flushes: if a flush is already running, queue this one to run after it.
        // Prevents concurrent fast-path mutations of _cachedProjectsList and double broadcasts.
        if (_flushInflight) {
            await _flushInflight;
            // Only reschedule if there is still pending work accumulated while we were waiting.
            // Calling scheduleBroadcast(null) here previously lost the sessionId context, causing
            // every rescheduled flush to have sessionIds=[] → full getProjects() rebuild instead
            // of the fast-path surgical update.
            if (pendingBroadcast.sessionIds.size > 0 || pendingBroadcast.changeTypes.size > 0) {
                scheduleBroadcast('change', 'claude', null);
            }
            return;
        }

        const { changeTypes, providers, sessionIds } = pendingBroadcast;
        pendingBroadcast = { changeTypes: new Set(), providers: new Set(), sessionIds: new Set() };

        clearProjectDirectoryCache();
        _flushInflight = (async () => {
        try {
            let updatedProjects;

            // Fast path: if we know which sessions changed and have a cached project list,
            // surgically update only those specific sessions instead of rebuilding the whole project.
            // Falls back to full getProjects() if the cache is cold or the project can't be found.
            const changedByProject = new Map(); // projectPath → sessionId[]
            for (const sid of sessionIds) {
                try {
                    const row = sessionsDb.getSessionById(sid);
                    if (row?.project_path) {
                        const arr = changedByProject.get(row.project_path) || [];
                        arr.push(sid);
                        changedByProject.set(row.project_path, arr);
                    }
                } catch { /* ignore lookup errors */ }
            }

            // Capture reference before any awaits — a concurrent full rebuild could replace
            // _cachedProjectsList while we're inside the loop, causing stale writes.
            const cachedRef = _cachedProjectsList;
            let fastPathViable = changedByProject.size > 0 && !!cachedRef;

            if (fastPathViable) {
                // Targeted refresh: only update the changed sessions (from DB/file-cache).
                // Non-Claude providers (git branch, cursor, gemini, taskmaster) are unchanged
                // when a JSONL file is written — skip them entirely to avoid spawning git/SQLite reads.
                const _t0 = Date.now();
                const projectNames = [...changedByProject.keys()].map(p => path.basename(p)).join(',');
                const sidCount = [...changedByProject.values()].reduce((n, a) => n + a.length, 0);
                console.log(`[flushBroadcast] fast-path projects=[${projectNames}] sessions=${sidCount}`);
                outer: for (const [projectPath, sids] of changedByProject) {
                    const idx = cachedRef.findIndex(p => p.path === projectPath);
                    if (idx < 0) {
                        // New project not in cache — fall back to full rebuild
                        fastPathViable = false;
                        break;
                    }
                    // Guard against a project row archived/deleted after this cache was built:
                    // the fast path re-broadcasts the cached reference, which would revive a
                    // deleted project (issue #16). Fall back to a full rebuild that reads the DB.
                    const liveDbRow = projectsDb.getProjectPath(projectPath);
                    if (!liveDbRow || liveDbRow.isArchived) {
                        fastPathViable = false;
                        break;
                    }
                    for (const sid of sids) {
                        const ok = surgicallyUpdateSession(cachedRef[idx], sid);
                        if (!ok) {
                            // Session deleted or unreadable — fall back to full rebuild
                            fastPathViable = false;
                            break outer;
                        }
                    }
                }
                if (fastPathViable) console.log(`[flushBroadcast] fast-path done ${Date.now()-_t0}ms`);
            }

            if (fastPathViable) {
                // If _cachedProjectsList was replaced by a concurrent full rebuild during our
                // awaits, that fresher data wins — don't broadcast our partial update over it.
                updatedProjects = (_cachedProjectsList === cachedRef) ? cachedRef : _cachedProjectsList;
            } else {
                // Full rebuild: cache is cold, sessionId→project lookup failed, or project deleted
                console.log(`[flushBroadcast] full-rebuild  reason: cachedList=${!!_cachedProjectsList} changedProjects=${changedByProject.size} sessionIds=[${[...sessionIds].join(',')}]`);
                updatedProjects = await getProjects();
                _cachedProjectsList = updatedProjects;
            }
            const updateMessage = JSON.stringify({
                type: 'projects_updated',
                projects: updatedProjects,
                timestamp: new Date().toISOString(),
                changeType: [...changeTypes][0] ?? 'change',
                watchProvider: [...providers][0] ?? 'claude',
                updatedSessionIds: [...sessionIds],
                batched: sessionIds.size > 1,
            });
            connectedClients.forEach(client => {
                if (client.readyState === WebSocket.OPEN) client.send(updateMessage);
            });
        } catch (error) {
            console.error('[ERROR] flushBroadcast failed:', error);
        }
        })();
        _flushInflight = _flushInflight.finally(() => { _flushInflight = null; });
        await _flushInflight;
    }

    function scheduleBroadcast(changeType, provider, sessionId) {
        pendingBroadcast.changeTypes.add(changeType);
        pendingBroadcast.providers.add(provider);
        if (sessionId) pendingBroadcast.sessionIds.add(sessionId);

        if (broadcastDebounceTimer) clearTimeout(broadcastDebounceTimer);
        broadcastDebounceTimer = setTimeout(() => { flushBroadcast().catch(() => {}); }, BROADCAST_DEBOUNCE_MS);
        if (!broadcastMaxWaitTimer) {
            broadcastMaxWaitTimer = setTimeout(() => { flushBroadcast().catch(() => {}); }, BROADCAST_MAX_WAIT_MS);
        }
    }
    // ─────────────────────────────────────────────────────────────────────────

    // Helper: build a per-provider debounced handler so provider/rootPath are
    // captured by closure rather than passed as arguments.
    // Uses a per-provider serial promise queue so that immediate 'add' events
    // from multiple providers never race through the shared isGetProjectsRunning guard.
    function makeProviderHandler(provider) {
        let queue = Promise.resolve();

        async function handleEvent(eventType, filePath) {
            try {
                let sessionId = null;
                // Sync changed file to sessions DB so getProjects()/getSessions() read up-to-date data
                if (filePath && (filePath.endsWith('.jsonl') || filePath.endsWith('.json'))) {
                    sessionId = await sessionSynchronizerService.synchronizeProviderFile(provider, filePath)
                        .catch(err => { console.error('[WARN] DB sync failed for', filePath, err); return null; });
                }
                // Schedule batched broadcast (deduped across all providers)
                scheduleBroadcast(eventType, provider, sessionId);
            } catch (error) {
                console.error('[ERROR] Error handling project changes:', error);
            }
        }

        const { handle } = createWatcherDebounce({
            debounceMs: WATCHER_DEBOUNCE_MS,
            callback: (eventType, filePath) => {
                // Serialize events for this provider — never drop, never race
                queue = queue.then(() => handleEvent(eventType, filePath)).catch(() => {});
                return queue;
            }
        });
        return handle;
    }

    for (const { provider, rootPath } of PROVIDER_WATCH_PATHS) {
        try {
            // chokidar v4 emits ENOENT via the "error" event for missing roots and will not auto-recover.
            // Ensure provider folders exist before creating the watcher so watching stays active.
            await fsPromises.mkdir(rootPath, { recursive: true });

            // Each provider gets its own debounced handler (provider captured by closure)
            const handle = makeProviderHandler(provider);

            // Initialize chokidar watcher with optimized settings
            const watcher = chokidar.watch(rootPath, {
                ignored: WATCHER_IGNORED_PATTERNS,
                persistent: true,
                ignoreInitial: true, // Don't fire events for existing files on startup
                followSymlinks: false,
                depth: 1,
                awaitWriteFinish: {
                    stabilityThreshold: 100, // Wait 100ms for file to stabilize
                    pollInterval: 50
                }
            });

            // Set up event listeners
            // NOTE: addDir is intentionally NOT handled here. It produces sessionId=null →
            // scheduleBroadcast(..., null) → sessionIds=[] → a full getProjects() rebuild on every
            // new project/subagent directory creation. The 'add'/'unlink' events for the .jsonl
            // files inside those directories are sufficient to trigger the broadcast with the
            // correct sessionId, enabling the fast-path rebuild.
            // unlinkDir IS handled: directory removal is rare and deleting a project directory
            // must invalidate the extracted-directory cache and push a fresh list, otherwise a
            // stale _cachedProjectsList entry could be re-broadcast (issue #16).
            watcher
                .on('add', (filePath) => { resolveLocalIdIfPending(filePath); if (filePath.endsWith('.jsonl')) handle('add', filePath); })
                .on('change', (filePath) => { resolveLocalIdIfPending(filePath); if (filePath.endsWith('.jsonl')) { const sid = path.basename(filePath, '.jsonl'); clearSessionMessagesCache(sid); clearFetchHistoryCache(sid); getSessionFileMeta(filePath).catch(() => {}); handle('change', filePath); } })
                .on('unlink', (filePath) => { if (filePath.endsWith('.jsonl')) { const sid = path.basename(filePath, '.jsonl'); clearSessionMessagesCache(sid); clearFetchHistoryCache(sid); handle('unlink', filePath); } })
                .on('unlinkDir', () => { clearProjectDirectoryCache(); scheduleBroadcast('unlinkDir', provider, null); })
                .on('error', (error) => {
                    console.error(`[ERROR] ${provider} watcher error:`, error);
                })
                .on('ready', () => {
                });

            projectsWatchers.push(watcher);
        } catch (error) {
            console.error(`[ERROR] Failed to setup ${provider} watcher for ${rootPath}:`, error);
        }
    }

    if (projectsWatchers.length === 0) {
        console.error('[ERROR] Failed to setup any provider watchers');
    }
}


const app = express();
const server = http.createServer(app);

const ptySessionsMap = new Map();
const PTY_SESSION_TIMEOUT = 60 * 60 * 1000; // 1 hour - matches frontend shell pool idle timeout
const SHELL_URL_PARSE_BUFFER_LIMIT = 32768;
const ANSI_ESCAPE_SEQUENCE_REGEX = /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~]|\][^\x07]*(?:\x07|\x1B\\))/g;
const TRAILING_URL_PUNCTUATION_REGEX = /[)\]}>.,;:!?]+$/;

function stripAnsiSequences(value = '') {
    return value.replace(ANSI_ESCAPE_SEQUENCE_REGEX, '');
}

function normalizeDetectedUrl(url) {
    if (!url || typeof url !== 'string') return null;

    const cleaned = url.trim().replace(TRAILING_URL_PUNCTUATION_REGEX, '');
    if (!cleaned) return null;

    try {
        const parsed = new URL(cleaned);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
            return null;
        }
        return parsed.toString();
    } catch {
        return null;
    }
}

function extractUrlsFromText(value = '') {
    const directMatches = value.match(/https?:\/\/[^\s<>"'`\\\x1b\x07]+/gi) || [];

    // Handle wrapped terminal URLs split across lines by terminal width.
    const wrappedMatches = [];
    const continuationRegex = /^[A-Za-z0-9\-._~:/?#\[\]@!$&'()*+,;=%]+$/;
    const lines = value.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i].trim();
        const startMatch = line.match(/https?:\/\/[^\s<>"'`\\\x1b\x07]+/i);
        if (!startMatch) continue;

        let combined = startMatch[0];
        let j = i + 1;
        while (j < lines.length) {
            const continuation = lines[j].trim();
            if (!continuation) break;
            if (!continuationRegex.test(continuation)) break;
            combined += continuation;
            j++;
        }

        wrappedMatches.push(combined.replace(/\r?\n\s*/g, ''));
    }

    return Array.from(new Set([...directMatches, ...wrappedMatches]));
}

function shouldAutoOpenUrlFromOutput(value = '') {
    const normalized = value.toLowerCase();
    return (
        normalized.includes('browser didn\'t open') ||
        normalized.includes('open this url') ||
        normalized.includes('continue in your browser') ||
        normalized.includes('press enter to open') ||
        normalized.includes('open_url:')
    );
}

// Single WebSocket server that handles both paths
const wss = new WebSocketServer({
    server,
    verifyClient: (info) => {
        console.log('WebSocket connection attempt to:', info.req.url);

        // Platform mode: always allow connection
        if (IS_PLATFORM) {
            const user = authenticateWebSocket(null); // Will return first user
            if (!user) {
                console.log('[WARN] Platform mode: No user found in database');
                return false;
            }
            info.req.user = user;
            console.log('[OK] Platform mode WebSocket authenticated for user:', user.username);
            return true;
        }

        // Normal mode: verify token
        // Extract token from query parameters or headers
        const url = new URL(info.req.url, 'http://localhost');
        const token = url.searchParams.get('token') ||
            info.req.headers.authorization?.split(' ')[1];

        // Verify token
        const user = authenticateWebSocket(token);
        if (!user) {
            console.log('[WARN] WebSocket authentication failed');
            return false;
        }

        // Store user info in the request for later use
        info.req.user = user;
        console.log('[OK] WebSocket authenticated for user:', user.username);
        return true;
    }
});

// Make WebSocket server available to routes
app.locals.wss = wss;

app.use(cors({ exposedHeaders: ['X-Refreshed-Token'] }));
app.use(httpLogMiddleware);
app.use(express.json({
    limit: '50mb',
    type: (req) => {
        // Skip multipart/form-data requests (for file uploads like images)
        const contentType = req.headers['content-type'] || '';
        if (contentType.includes('multipart/form-data')) {
            return false;
        }
        return contentType.includes('json');
    }
}));
app.use(express.urlencoded({ limit: '50mb', extended: true }));

// Public health check endpoint (no authentication required)
app.get('/health', (req, res) => {
    res.json({
        status: 'ok',
        timestamp: new Date().toISOString(),
        installMode
    });
});

// Optional API key validation (if configured)
app.use('/api', validateApiKey);

// Authentication routes (public)
app.use('/api/auth', authRoutes);

// Projects API Routes (protected)
app.use('/api/projects', authenticateToken, projectsRoutes);

// Git API Routes (protected)
app.use('/api/git', authenticateToken, gitRoutes);

// MCP API Routes (protected)
app.use('/api/mcp', authenticateToken, mcpRoutes);

// Cursor API Routes (protected)
app.use('/api/cursor', authenticateToken, cursorRoutes);

// TaskMaster API Routes (protected)
app.use('/api/taskmaster', authenticateToken, taskmasterRoutes);

// MCP utilities
app.use('/api/mcp-utils', authenticateToken, mcpUtilsRoutes);

// Commands API Routes (protected)
app.use('/api/commands', authenticateToken, commandsRoutes);
app.use('/api/providers', authenticateToken, providersRoutes);

// Settings API Routes (protected)
app.use('/api/settings', authenticateToken, settingsRoutes);
app.use('/api/favorites', authenticateToken, favoritesRoutes);

// CLI Authentication API Routes (protected)
app.use('/api/cli', authenticateToken, cliAuthRoutes);

// User API Routes (protected)
app.use('/api/user', authenticateToken, userRoutes);

// Codex API Routes (protected)
app.use('/api/codex', authenticateToken, codexRoutes);

// Gemini API Routes (protected)
app.use('/api/gemini', authenticateToken, geminiRoutes);

// Plugins API Routes (protected)
app.use('/api/plugins', authenticateToken, pluginsRoutes);

// Unified session messages route (protected)
app.use('/api/sessions', authenticateToken, messagesRoutes);

// Agent API Routes (uses API key authentication)
app.use('/api/agent', agentRoutes);

// TTS API Routes (protected)
app.use('/api/tts', authenticateToken, ttsRoutes);

// STT API Routes (protected)
app.use('/api/stt', authenticateToken, sttRoutes);

// Scheduled Tasks API Routes (protected)
app.use('/api/scheduled-tasks', authenticateToken, scheduledTasksRoutes);

// claude-tap per-session viewer proxy (protected) — proxies to each session's viewer port
app.use('/api/tap/sessions/:sessionId/viewer', authenticateToken, (req, res) => {
  tapViewerProxyForSession(req.params.sessionId, req, res);
});

// Serve public files (like api-docs.html)
app.use(express.static(path.join(__dirname, '../public')));

// Static files served after API routes
// Add cache control: HTML files should not be cached, but assets can be cached
app.use(express.static(path.join(__dirname, '../dist'), {
    setHeaders: (res, filePath) => {
        if (filePath.endsWith('.html')) {
            // Prevent HTML caching to avoid service worker issues after builds
            res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
            res.setHeader('Pragma', 'no-cache');
            res.setHeader('Expires', '0');
        } else if (filePath.match(/\.(js|css|woff2?|ttf|eot|svg|png|jpg|jpeg|gif|ico)$/)) {
            // Cache static assets for 1 year (they have hashed names)
            res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        }
    }
}));

// API Routes (protected)
// /api/config endpoint removed - no longer needed
// Frontend now uses window.location for WebSocket URLs

// System update endpoint
app.post('/api/system/update', authenticateToken, async (req, res) => {
    try {
        // Get the project root directory (parent of server directory)
        const projectRoot = path.join(__dirname, '..');

        console.log('Starting system update from directory:', projectRoot);

        // Run the update command based on install mode
        const updateCommand = installMode === 'git'
            ? 'git checkout main && git pull && npm install'
            : 'npm install -g @cloudcli-ai/cloudcli@latest';

        const child = spawn('sh', ['-c', updateCommand], {
            cwd: installMode === 'git' ? projectRoot : os.homedir(),
            env: process.env
        });

        let output = '';
        let errorOutput = '';

        child.stdout.on('data', (data) => {
            const text = data.toString();
            output += text;
            console.log('Update output:', text);
        });

        child.stderr.on('data', (data) => {
            const text = data.toString();
            errorOutput += text;
            console.error('Update error:', text);
        });

        child.on('close', (code) => {
            if (code === 0) {
                res.json({
                    success: true,
                    output: output || 'Update completed successfully',
                    message: 'Update completed. Please restart the server to apply changes.'
                });
            } else {
                res.status(500).json({
                    success: false,
                    error: 'Update command failed',
                    output: output,
                    errorOutput: errorOutput
                });
            }
        });

        child.on('error', (error) => {
            console.error('Update process error:', error);
            res.status(500).json({
                success: false,
                error: error.message
            });
        });

    } catch (error) {
        console.error('System update error:', error);
        res.status(500).json({
            success: false,
            error: error.message
        });
    }
});

app.get('/api/copilot/models', authenticateToken, async (_req, res) => {
    try {
        const models = await listCopilotModels();
        res.json({ models });
    } catch (error) {
        console.error('[copilot-sdk] Failed to list models:', error.message);
        res.status(502).json({ error: 'Failed to load Copilot models' });
    }
});

app.get('/api/projects', authenticateToken, async (req, res) => {
    try {
        const silent = req.query.silent === 'true';
        const t0 = Date.now();
        const projects = await getProjects(silent ? undefined : broadcastProgress);
        const elapsed = Date.now() - t0;
        if (elapsed > 500) console.log(`[SLOW getProjects] total=${elapsed}ms projects=${projects.length}`);
        // Keep the cache warm so flushBroadcast can use the fast path immediately after
        _cachedProjectsList = projects;
        res.json(projects);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

app.get('/api/sessions/recent', authenticateToken, async (req, res) => {
    try {
        const limit = Math.min(Math.max(parseInt(req.query.limit) || 50, 1), 100);
        const offset = Math.max(parseInt(req.query.offset) || 0, 0);
        res.json(await getRecentSessions(limit, offset));
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

app.get('/api/projects/:projectName/sessions', authenticateToken, async (req, res) => {
    try {
        const { limit = 5, offset = 0 } = req.query;
        const result = await getSessions(req.params.projectName, parseInt(limit), parseInt(offset));
        applyCustomSessionNames(result.sessions, 'claude');
        applyHiddenFromRecents(result.sessions, 'claude');
        applyReadState(result.sessions, 'claude');
        res.json(result);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// Rename project endpoint
app.put('/api/projects/:projectName/rename', authenticateToken, async (req, res) => {
    try {
        const { displayName } = req.body;
        await renameProject(req.params.projectName, displayName);
        res.json({ success: true });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// Delete session endpoint
app.delete('/api/projects/:projectName/sessions/:sessionId', authenticateToken, async (req, res) => {
    try {
        const { projectName, sessionId } = req.params;
        console.log(`[API] Deleting session: ${sessionId} from project: ${projectName}`);
        const projectDir = path.join(os.homedir(), '.claude', 'projects', projectName);
        const sessionFile = path.join(projectDir, `${sessionId}.jsonl`);
        await deleteSession(projectName, sessionId);
        sessionNamesDb.deleteName(sessionId, 'claude');
        // Clean up DB record and file cache so the session stops appearing in project lists
        sessionsDb.deleteSessionById(sessionId);
        sessionFileCache.delete(sessionFile);
        console.log(`[API] Session ${sessionId} deleted successfully`);
        res.json({ success: true });
    } catch (error) {
        console.error(`[API] Error deleting session ${req.params.sessionId}:`, error);
        res.status(500).json({ error: error.message });
    }
});

// Fork session endpoint
app.post('/api/projects/:projectName/sessions/:sessionId/fork', authenticateToken, async (req, res) => {
    try {
        const { projectName, sessionId } = req.params;
        const { forkAfterTimestamp, provider } = req.body || {};
        if (forkAfterTimestamp !== undefined) {
            if (typeof forkAfterTimestamp !== 'string' || isNaN(new Date(forkAfterTimestamp).getTime())) {
                return res.status(400).json({ error: 'Invalid forkAfterTimestamp' });
            }
        }
        const forkProvider = typeof provider === 'string' && provider ? provider : 'claude';
        console.log(`[API] Forking session: ${sessionId} in project: ${projectName} (provider=${forkProvider}${forkAfterTimestamp ? ` at ${forkAfterTimestamp}` : ''})`);
        const newSessionId = await forkSession(projectName, sessionId, forkAfterTimestamp || null, forkProvider);
        console.log(`[API] Session ${sessionId} forked as ${newSessionId}`);
        res.json({ success: true, newSessionId });
    } catch (error) {
        console.error(`[API] Error forking session ${req.params.sessionId}:`, error);
        res.status(500).json({ error: error.message });
    }
});

// Rename session endpoint
app.put('/api/sessions/:sessionId/rename', authenticateToken, async (req, res) => {
    try {
        const { sessionId } = req.params;
        const safeSessionId = String(sessionId).replace(/[^a-zA-Z0-9._-]/g, '');
        if (!safeSessionId || safeSessionId !== String(sessionId)) {
            return res.status(400).json({ error: 'Invalid sessionId' });
        }
        const { summary, provider } = req.body;
        if (!summary || typeof summary !== 'string' || summary.trim() === '') {
            return res.status(400).json({ error: 'Summary is required' });
        }
        if (summary.trim().length > 500) {
            return res.status(400).json({ error: 'Summary must not exceed 500 characters' });
        }
        if (!provider || !VALID_PROVIDERS.includes(provider)) {
            return res.status(400).json({ error: `Provider must be one of: ${VALID_PROVIDERS.join(', ')}` });
        }
        sessionNamesDb.setName(safeSessionId, provider, summary.trim());
        res.json({ success: true });
    } catch (error) {
        console.error(`[API] Error renaming session ${req.params.sessionId}:`, error);
        res.status(500).json({ error: error.message });
    }
});

// Hide session from recents
app.post('/api/sessions/:sessionId/hide', authenticateToken, (req, res) => {
    try {
        const { sessionId } = req.params;
        const safeSessionId = String(sessionId).replace(/[^a-zA-Z0-9._-]/g, '');
        if (!safeSessionId || safeSessionId !== String(sessionId)) {
            return res.status(400).json({ error: 'Invalid sessionId' });
        }
        const { provider, lastActivity } = req.body;
        if (!provider || !VALID_PROVIDERS.includes(provider)) {
            return res.status(400).json({ error: `Provider must be one of: ${VALID_PROVIDERS.join(', ')}` });
        }
        if (!lastActivity || typeof lastActivity !== 'string') {
            return res.status(400).json({ error: 'lastActivity is required' });
        }
        sessionDb.hideFromRecents(safeSessionId, provider, lastActivity);
        invalidateExcludedSessionIdsCache();
        res.json({ success: true });
    } catch (error) {
        console.error(`[API] Error hiding session ${req.params.sessionId}:`, error);
        res.status(500).json({ error: error.message });
    }
});

// Unhide session from recents
app.delete('/api/sessions/:sessionId/hide', authenticateToken, (req, res) => {
    try {
        const { sessionId } = req.params;
        const safeSessionId = String(sessionId).replace(/[^a-zA-Z0-9._-]/g, '');
        if (!safeSessionId || safeSessionId !== String(sessionId)) {
            return res.status(400).json({ error: 'Invalid sessionId' });
        }
        const { provider } = req.body;
        if (!provider || !VALID_PROVIDERS.includes(provider)) {
            return res.status(400).json({ error: `Provider must be one of: ${VALID_PROVIDERS.join(', ')}` });
        }
        sessionDb.unhideFromRecents(safeSessionId, provider);
        invalidateExcludedSessionIdsCache();
        res.json({ success: true });
    } catch (error) {
        console.error(`[API] Error unhiding session ${req.params.sessionId}:`, error);
        res.status(500).json({ error: error.message });
    }
});

// Delete project endpoint (force=true to delete with sessions)
app.delete('/api/projects/:projectName', authenticateToken, async (req, res) => {
    try {
        const { projectName } = req.params;
        const force = req.query.force === 'true';
        await deleteProject(projectName, force);
        // Issue #16: invalidating _cachedProjectsList is what stops the next fast-path flush from
        // re-broadcasting the deleted project. The fresh list is pushed over WS immediately.
        _cachedProjectsList = null;
        clearProjectDirectoryCache();
        await refreshProjectsCacheAndBroadcast('project-deleted', 'claude');
        res.json({ success: true });
    } catch (error) {
        if (error.code === 'PROJECT_HAS_SESSIONS') {
            // The client's visible session count is not authoritative — answer with a
            // conflict plus the real server count so the UI can re-confirm in force mode.
            return res.status(409).json({
                error: error.message,
                code: 'PROJECT_HAS_SESSIONS',
                sessionCount: error.sessionCount ?? null,
            });
        }
        res.status(500).json({ error: error.message });
    }
});

// Archive project endpoint — non-destructive hide (issue #16).
// Only projects.isArchived flips to 1: session files, session rows and ~/.claude/projects/<name>
// are untouched. Idempotent: an already-archived project returns 200 with alreadyArchived=true.
app.post('/api/projects/:projectName/archive', authenticateToken, async (req, res) => {
    try {
        const { projectName } = req.params;
        // Optional exact directory. The API name is lossy (/ : space ~ _ all become '-'), so
        // x_y and x/y share one name; the sidebar passes the project's path to disambiguate.
        const requestedPath = typeof req.body?.path === 'string' && req.body.path.trim() ? req.body.path.trim() : null;
        const result = await archiveProjectByName(projectName, { requestedPath });
        if (result.ambiguous) {
            // Fail closed: never guess which of several real directories a lossy name means.
            return res.status(409).json({
                error: 'Project name is ambiguous; send an exact path to archive one project',
                code: 'PROJECT_NAME_AMBIGUOUS',
                candidatePaths: result.candidatePaths,
            });
        }
        if (!result.found) {
            return res.status(404).json({ error: 'Project not found', code: 'PROJECT_NOT_FOUND' });
        }
        await refreshProjectsCacheAndBroadcast('project-archived', 'claude');
        res.json({
            success: true,
            archived: result.archived,
            alreadyArchived: result.alreadyArchived,
            path: result.projectPath,
            archivedPaths: result.archivedPaths ?? [],
        });
    } catch (error) {
        console.error('[API] Error archiving project:', error);
        res.status(500).json({ error: error.message });
    }
});

// Create project endpoint
app.post('/api/projects/create', authenticateToken, async (req, res) => {
    try {
        const { path: projectPath } = req.body;

        if (!projectPath || !projectPath.trim()) {
            return res.status(400).json({ error: 'Project path is required' });
        }

        const project = await addProjectManually(projectPath.trim());
        res.json({ success: true, project });
    } catch (error) {
        console.error('Error creating project:', error);
        res.status(500).json({ error: error.message });
    }
});

// Search conversations content (SSE streaming)
app.get('/api/search/conversations', authenticateToken, async (req, res) => {
    const query = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    const parsedLimit = Number.parseInt(String(req.query.limit), 10);
    const limit = Number.isNaN(parsedLimit) ? 50 : Math.max(1, Math.min(parsedLimit, 100));
    const excludePatterns = Array.isArray(req.query.exclude)
        ? req.query.exclude.filter((p) => typeof p === 'string' && p.trim())
        : typeof req.query.exclude === 'string' && req.query.exclude.trim()
          ? [req.query.exclude]
          : [];

    if (query.length < 2) {
        return res.status(400).json({ error: 'Query must be at least 2 characters' });
    }

    res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        'Connection': 'keep-alive',
        'X-Accel-Buffering': 'no',
    });

    let closed = false;
    const abortController = new AbortController();
    req.on('close', () => { closed = true; abortController.abort(); });

    try {
        await searchConversations(query, limit, ({ projectResult, totalMatches, scannedProjects, totalProjects }) => {
            if (closed) return;
            if (projectResult) {
                res.write(`event: result\ndata: ${JSON.stringify({ projectResult, totalMatches, scannedProjects, totalProjects })}\n\n`);
            } else {
                res.write(`event: progress\ndata: ${JSON.stringify({ totalMatches, scannedProjects, totalProjects })}\n\n`);
            }
        }, abortController.signal, excludePatterns);
        if (!closed) {
            res.write(`event: done\ndata: {}\n\n`);
        }
    } catch (error) {
        console.error('Error searching conversations:', error);
        if (!closed) {
            res.write(`event: error\ndata: ${JSON.stringify({ error: 'Search failed' })}\n\n`);
        }
    } finally {
        if (!closed) {
            res.end();
        }
    }
});

const expandWorkspacePath = (inputPath) => {
    if (!inputPath) return inputPath;
    if (inputPath === '~') {
        return WORKSPACES_ROOT;
    }
    if (inputPath.startsWith('~/') || inputPath.startsWith('~\\')) {
        return path.join(WORKSPACES_ROOT, inputPath.slice(2));
    }
    return inputPath;
};

// Browse filesystem endpoint for project suggestions - uses existing getFileTree
app.get('/api/browse-filesystem', authenticateToken, async (req, res) => {
    try {
        const { path: dirPath } = req.query;

        console.log('[API] Browse filesystem request for path:', dirPath);
        console.log('[API] WORKSPACES_ROOT is:', WORKSPACES_ROOT);
        // Default to home directory if no path provided
        const defaultRoot = WORKSPACES_ROOT;
        let targetPath = dirPath ? expandWorkspacePath(dirPath) : defaultRoot;

        // Resolve and normalize the path
        targetPath = path.resolve(targetPath);

        // Security check - ensure path is within allowed workspace root
        const validation = await validateWorkspacePath(targetPath);
        if (!validation.valid) {
            return res.status(403).json({ error: validation.error });
        }
        const resolvedPath = validation.resolvedPath || targetPath;

        // Security check - ensure path is accessible
        try {
            await fs.promises.access(resolvedPath);
            const stats = await fs.promises.stat(resolvedPath);

            if (!stats.isDirectory()) {
                return res.status(400).json({ error: 'Path is not a directory' });
            }
        } catch (err) {
            return res.status(404).json({ error: 'Directory not accessible' });
        }

        // Use existing getFileTree function with shallow depth (only direct children)
        const fileTree = await getFileTree(resolvedPath, 1, 0, false); // maxDepth=1, showHidden=false

        // Filter only directories and format for suggestions
        const directories = fileTree
            .filter(item => item.type === 'directory')
            .map(item => ({
                path: item.path,
                name: item.name,
                type: 'directory'
            }))
            .sort((a, b) => {
                const aHidden = a.name.startsWith('.');
                const bHidden = b.name.startsWith('.');
                if (aHidden && !bHidden) return 1;
                if (!aHidden && bHidden) return -1;
                return a.name.localeCompare(b.name);
            });

        // Add common directories if browsing home directory
        const suggestions = [];
        let resolvedWorkspaceRoot = defaultRoot;
        try {
            resolvedWorkspaceRoot = await fsPromises.realpath(defaultRoot);
        } catch (error) {
            // Use default root as-is if realpath fails
        }
        if (resolvedPath === resolvedWorkspaceRoot) {
            const commonDirs = ['Desktop', 'Documents', 'Projects', 'Development', 'Dev', 'Code', 'workspace'];
            const existingCommon = directories.filter(dir => commonDirs.includes(dir.name));
            const otherDirs = directories.filter(dir => !commonDirs.includes(dir.name));

            suggestions.push(...existingCommon, ...otherDirs);
        } else {
            suggestions.push(...directories);
        }

        res.json({
            path: resolvedPath,
            suggestions: suggestions
        });

    } catch (error) {
        console.error('Error browsing filesystem:', error);
        res.status(500).json({ error: 'Failed to browse filesystem' });
    }
});

app.post('/api/create-folder', authenticateToken, async (req, res) => {
    try {
        const { path: folderPath } = req.body;
        if (!folderPath) {
            return res.status(400).json({ error: 'Path is required' });
        }
        const expandedPath = expandWorkspacePath(folderPath);
        const resolvedInput = path.resolve(expandedPath);
        const validation = await validateWorkspacePath(resolvedInput);
        if (!validation.valid) {
            return res.status(403).json({ error: validation.error });
        }
        const targetPath = validation.resolvedPath || resolvedInput;
        const parentDir = path.dirname(targetPath);
        try {
            await fs.promises.access(parentDir);
        } catch (err) {
            return res.status(404).json({ error: 'Parent directory does not exist' });
        }
        try {
            await fs.promises.access(targetPath);
            return res.status(409).json({ error: 'Folder already exists' });
        } catch (err) {
            // Folder doesn't exist, which is what we want
        }
        try {
            await fs.promises.mkdir(targetPath, { recursive: false });
            res.json({ success: true, path: targetPath });
        } catch (mkdirError) {
            if (mkdirError.code === 'EEXIST') {
                return res.status(409).json({ error: 'Folder already exists' });
            }
            throw mkdirError;
        }
    } catch (error) {
        console.error('Error creating folder:', error);
        res.status(500).json({ error: 'Failed to create folder' });
    }
});

// Read file content endpoint
app.get('/api/projects/:projectName/file', authenticateToken, async (req, res) => {
    try {
        const { projectName } = req.params;
        const { filePath } = req.query;


        // Security: ensure the requested path is inside the project root
        if (!filePath) {
            return res.status(400).json({ error: 'Invalid file path' });
        }

        const projectRoot = await extractProjectDirectory(projectName).catch(() => null);
        if (!projectRoot) {
            return res.status(404).json({ error: 'Project not found' });
        }

        // Handle both absolute and relative paths
        const resolved = path.isAbsolute(filePath)
            ? path.resolve(filePath)
            : path.resolve(projectRoot, filePath);
        const normalizedRoot = path.resolve(projectRoot) + path.sep;
        if (!resolved.startsWith(normalizedRoot)) {
            return res.status(403).json({ error: 'Path must be under project root' });
        }

        const content = await fsPromises.readFile(resolved, 'utf8');
        res.json({ content, path: resolved });
    } catch (error) {
        console.error('Error reading file:', error);
        if (error.code === 'ENOENT') {
            res.status(404).json({ error: 'File not found' });
        } else if (error.code === 'EACCES') {
            res.status(403).json({ error: 'Permission denied' });
        } else {
            res.status(500).json({ error: error.message });
        }
    }
});

// Serve raw file bytes for previews and downloads.
app.get('/api/projects/:projectName/files/content', authenticateToken, async (req, res) => {
    try {
        const { projectName } = req.params;
        const { path: filePath } = req.query;


        // Security: ensure the requested path is inside the project root
        if (!filePath) {
            return res.status(400).json({ error: 'Invalid file path' });
        }

        const projectRoot = await extractProjectDirectory(projectName).catch(() => null);
        if (!projectRoot) {
            return res.status(404).json({ error: 'Project not found' });
        }

        // Match the text reader endpoint so callers can pass either project-relative
        // or absolute paths without changing how the bytes are served.
        const resolved = path.isAbsolute(filePath)
            ? path.resolve(filePath)
            : path.resolve(projectRoot, filePath);
        const normalizedRoot = path.resolve(projectRoot) + path.sep;
        if (!resolved.startsWith(normalizedRoot)) {
            return res.status(403).json({ error: 'Path must be under project root' });
        }

        // Check if file exists
        try {
            await fsPromises.access(resolved);
        } catch (error) {
            return res.status(404).json({ error: 'File not found' });
        }

        // Get file extension and set appropriate content type
        const mimeType = mime.lookup(resolved) || 'application/octet-stream';
        res.setHeader('Content-Type', mimeType);

        // Stream the file
        const fileStream = fs.createReadStream(resolved);
        fileStream.pipe(res);

        fileStream.on('error', (error) => {
            console.error('Error streaming file:', error);
            if (!res.headersSent) {
                res.status(500).json({ error: 'Error reading file' });
            }
        });

    } catch (error) {
        console.error('Error serving binary file:', error);
        if (!res.headersSent) {
            res.status(500).json({ error: error.message });
        }
    }
});

// Save file content endpoint
app.put('/api/projects/:projectName/file', authenticateToken, async (req, res) => {
    try {
        const { projectName } = req.params;
        const { filePath, content } = req.body;


        // Security: ensure the requested path is inside the project root
        if (!filePath) {
            return res.status(400).json({ error: 'Invalid file path' });
        }

        if (content === undefined) {
            return res.status(400).json({ error: 'Content is required' });
        }

        const projectRoot = await extractProjectDirectory(projectName).catch(() => null);
        if (!projectRoot) {
            return res.status(404).json({ error: 'Project not found' });
        }

        // Handle both absolute and relative paths
        const resolved = path.isAbsolute(filePath)
            ? path.resolve(filePath)
            : path.resolve(projectRoot, filePath);
        const normalizedRoot = path.resolve(projectRoot) + path.sep;
        if (!resolved.startsWith(normalizedRoot)) {
            return res.status(403).json({ error: 'Path must be under project root' });
        }

        // Write the new content
        await fsPromises.writeFile(resolved, content, 'utf8');

        res.json({
            success: true,
            path: resolved,
            message: 'File saved successfully'
        });
    } catch (error) {
        console.error('Error saving file:', error);
        if (error.code === 'ENOENT') {
            res.status(404).json({ error: 'File or directory not found' });
        } else if (error.code === 'EACCES') {
            res.status(403).json({ error: 'Permission denied' });
        } else {
            res.status(500).json({ error: error.message });
        }
    }
});

app.get('/api/download', authenticateToken, async (req, res) => {
    const { filepath } = req.query;
    if (!filepath) {
        return res.status(400).json({ error: 'filepath is required' });
    }
    const normalizedPath = path.normalize(filepath);
    if (normalizedPath.includes('..')) {
        return res.status(403).json({ error: 'Invalid path' });
    }
    try {
        await fsPromises.access(normalizedPath);
        const mimeType = mime.lookup(normalizedPath) || 'application/octet-stream';
        const filename = path.basename(normalizedPath);
        res.setHeader('Content-Type', mimeType);
        res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
        fs.createReadStream(normalizedPath).pipe(res);
    } catch (error) {
        if (error.code === 'ENOENT') {
            res.status(404).json({ error: 'File not found' });
        } else {
            res.status(500).json({ error: error.message });
        }
    }
});

app.get('/api/image', authenticateToken, async (req, res) => {
    const { filepath } = req.query;
    if (!filepath) {
        return res.status(400).json({ error: 'filepath is required' });
    }
    const normalizedPath = path.normalize(filepath);
    if (normalizedPath.includes('..')) {
        return res.status(403).json({ error: 'Invalid path' });
    }
    try {
        await fsPromises.access(normalizedPath);
        const mimeType = mime.lookup(normalizedPath) || 'application/octet-stream';
        res.setHeader('Content-Type', mimeType);
        res.setHeader('Content-Disposition', 'inline');
        fs.createReadStream(normalizedPath).pipe(res);
    } catch (error) {
        if (error.code === 'ENOENT') {
            res.status(404).json({ error: 'File not found' });
        } else {
            res.status(500).json({ error: error.message });
        }
    }
});

app.get('/api/projects/:projectName/files', authenticateToken, async (req, res) => {
    try {

        // Using fsPromises from import

        // Use extractProjectDirectory to get the actual project path
        let actualPath;
        try {
            actualPath = await extractProjectDirectory(req.params.projectName);
        } catch (error) {
            console.error('Error extracting project directory:', error);
            // Fallback to simple dash replacement
            actualPath = req.params.projectName.replace(/-/g, '/');
        }

        // Availability check (issue #16): only ENOENT/ENOTDIR count as "missing".
        // Permission or transient stat errors stay available and are reported with their own code
        // instead of masquerading as "Project path not found".
        const availability = await getProjectPathAvailability(actualPath);
        if (availability.status === 'missing') {
            return res.status(404).json({
                error: `Project path not found: ${actualPath}`,
                code: 'PROJECT_PATH_MISSING',
                availability,
            });
        }
        if (!availability.readable) {
            const permissionDenied = availability.reason === 'permission_denied';
            return res.status(permissionDenied ? 403 : 503).json({
                error: `Project path could not be read: ${actualPath}`,
                code: permissionDenied ? 'PROJECT_PATH_UNREADABLE' : 'PROJECT_PATH_CHECK_FAILED',
                availability,
            });
        }

        // Support lazy loading: optional ?path=<subdir>&depth=<n>
        const subPath = req.query.path;
        const depth = Math.min(parseInt(req.query.depth) || 1, 20);

        let targetPath = actualPath;
        if (subPath) {
            targetPath = path.resolve(actualPath, subPath);
            try {
                await validatePathInProject(actualPath, targetPath);
            } catch (e) {
                return res.status(403).json({ error: 'Path is outside project directory' });
            }
        }

        const files = await getFileTree(targetPath, depth, 0, true);
        res.json(files);
    } catch (error) {
        console.error('[ERROR] File tree error:', error.message);
        res.status(500).json({ error: error.message });
    }
});

// ============================================================================
// FILE OPERATIONS API ENDPOINTS
// ============================================================================

/**
 * Validate that a path is within the project root
 * @param {string} projectRoot - The project root path
 * @param {string} targetPath - The path to validate
 * @returns {{ valid: boolean, resolved?: string, error?: string }}
 */
function validatePathInProject(projectRoot, targetPath) {
    const resolved = path.isAbsolute(targetPath)
        ? path.resolve(targetPath)
        : path.resolve(projectRoot, targetPath);
    const normalizedRoot = path.resolve(projectRoot) + path.sep;
    if (!resolved.startsWith(normalizedRoot)) {
        return { valid: false, error: 'Path must be under project root' };
    }
    return { valid: true, resolved };
}

/**
 * Validate filename - check for invalid characters
 * @param {string} name - The filename to validate
 * @returns {{ valid: boolean, error?: string }}
 */
function validateFilename(name) {
    if (!name || !name.trim()) {
        return { valid: false, error: 'Filename cannot be empty' };
    }
    // Check for invalid characters (Windows + Unix)
    const invalidChars = /[<>:"/\\|?*\x00-\x1f]/;
    if (invalidChars.test(name)) {
        return { valid: false, error: 'Filename contains invalid characters' };
    }
    // Check for reserved names (Windows)
    const reserved = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i;
    if (reserved.test(name)) {
        return { valid: false, error: 'Filename is a reserved name' };
    }
    // Check for dots only
    if (/^\.+$/.test(name)) {
        return { valid: false, error: 'Filename cannot be only dots' };
    }
    return { valid: true };
}

// POST /api/projects/:projectName/files/create - Create new file or directory
app.post('/api/projects/:projectName/files/create', authenticateToken, async (req, res) => {
    try {
        const { projectName } = req.params;
        const { path: parentPath, type, name } = req.body;

        // Validate input
        if (!name || !type) {
            return res.status(400).json({ error: 'Name and type are required' });
        }

        if (!['file', 'directory'].includes(type)) {
            return res.status(400).json({ error: 'Type must be "file" or "directory"' });
        }

        const nameValidation = validateFilename(name);
        if (!nameValidation.valid) {
            return res.status(400).json({ error: nameValidation.error });
        }

        // Get project root
        const projectRoot = await extractProjectDirectory(projectName).catch(() => null);
        if (!projectRoot) {
            return res.status(404).json({ error: 'Project not found' });
        }

        // Build and validate target path
        const targetDir = parentPath || '';
        const targetPath = targetDir ? path.join(targetDir, name) : name;
        const validation = validatePathInProject(projectRoot, targetPath);
        if (!validation.valid) {
            return res.status(403).json({ error: validation.error });
        }

        const resolvedPath = validation.resolved;

        // Check if already exists
        try {
            await fsPromises.access(resolvedPath);
            return res.status(409).json({ error: `${type === 'file' ? 'File' : 'Directory'} already exists` });
        } catch {
            // Doesn't exist, which is what we want
        }

        // Create file or directory
        if (type === 'directory') {
            await fsPromises.mkdir(resolvedPath, { recursive: false });
        } else {
            // Ensure parent directory exists
            const parentDir = path.dirname(resolvedPath);
            try {
                await fsPromises.access(parentDir);
            } catch {
                await fsPromises.mkdir(parentDir, { recursive: true });
            }
            await fsPromises.writeFile(resolvedPath, '', 'utf8');
        }

        res.json({
            success: true,
            path: resolvedPath,
            name,
            type,
            message: `${type === 'file' ? 'File' : 'Directory'} created successfully`
        });
    } catch (error) {
        console.error('Error creating file/directory:', error);
        if (error.code === 'EACCES') {
            res.status(403).json({ error: 'Permission denied' });
        } else if (error.code === 'ENOENT') {
            res.status(404).json({ error: 'Parent directory not found' });
        } else {
            res.status(500).json({ error: error.message });
        }
    }
});

// PUT /api/projects/:projectName/files/rename - Rename file or directory
app.put('/api/projects/:projectName/files/rename', authenticateToken, async (req, res) => {
    try {
        const { projectName } = req.params;
        const { oldPath, newName } = req.body;

        // Validate input
        if (!oldPath || !newName) {
            return res.status(400).json({ error: 'oldPath and newName are required' });
        }

        const nameValidation = validateFilename(newName);
        if (!nameValidation.valid) {
            return res.status(400).json({ error: nameValidation.error });
        }

        // Get project root
        const projectRoot = await extractProjectDirectory(projectName).catch(() => null);
        if (!projectRoot) {
            return res.status(404).json({ error: 'Project not found' });
        }

        // Validate old path
        const oldValidation = validatePathInProject(projectRoot, oldPath);
        if (!oldValidation.valid) {
            return res.status(403).json({ error: oldValidation.error });
        }

        const resolvedOldPath = oldValidation.resolved;

        // Check if old path exists
        try {
            await fsPromises.access(resolvedOldPath);
        } catch {
            return res.status(404).json({ error: 'File or directory not found' });
        }

        // Build and validate new path
        const parentDir = path.dirname(resolvedOldPath);
        const resolvedNewPath = path.join(parentDir, newName);
        const newValidation = validatePathInProject(projectRoot, resolvedNewPath);
        if (!newValidation.valid) {
            return res.status(403).json({ error: newValidation.error });
        }

        // Check if new path already exists
        try {
            await fsPromises.access(resolvedNewPath);
            return res.status(409).json({ error: 'A file or directory with this name already exists' });
        } catch {
            // Doesn't exist, which is what we want
        }

        // Rename
        await fsPromises.rename(resolvedOldPath, resolvedNewPath);

        res.json({
            success: true,
            oldPath: resolvedOldPath,
            newPath: resolvedNewPath,
            newName,
            message: 'Renamed successfully'
        });
    } catch (error) {
        console.error('Error renaming file/directory:', error);
        if (error.code === 'EACCES') {
            res.status(403).json({ error: 'Permission denied' });
        } else if (error.code === 'ENOENT') {
            res.status(404).json({ error: 'File or directory not found' });
        } else if (error.code === 'EXDEV') {
            res.status(400).json({ error: 'Cannot move across different filesystems' });
        } else {
            res.status(500).json({ error: error.message });
        }
    }
});

// DELETE /api/projects/:projectName/files - Delete file or directory
app.delete('/api/projects/:projectName/files', authenticateToken, async (req, res) => {
    try {
        const { projectName } = req.params;
        const { path: targetPath, type } = req.body;

        // Validate input
        if (!targetPath) {
            return res.status(400).json({ error: 'Path is required' });
        }

        // Get project root
        const projectRoot = await extractProjectDirectory(projectName).catch(() => null);
        if (!projectRoot) {
            return res.status(404).json({ error: 'Project not found' });
        }

        // Validate path
        const validation = validatePathInProject(projectRoot, targetPath);
        if (!validation.valid) {
            return res.status(403).json({ error: validation.error });
        }

        const resolvedPath = validation.resolved;

        // Check if path exists and get stats
        let stats;
        try {
            stats = await fsPromises.stat(resolvedPath);
        } catch {
            return res.status(404).json({ error: 'File or directory not found' });
        }

        // Prevent deleting the project root itself
        if (resolvedPath === path.resolve(projectRoot)) {
            return res.status(403).json({ error: 'Cannot delete project root directory' });
        }

        // Delete based on type
        let archivedProjects = [];
        if (stats.isDirectory()) {
            await fsPromises.rm(resolvedPath, { recursive: true, force: true });
            // The deleted directory — or any project rooted inside it — can no longer be opened.
            // Archive those rows now so GET /api/projects stops returning them (issue #16).
            archivedProjects = archiveProjectsUnderPath(resolvedPath);
        } else {
            await fsPromises.unlink(resolvedPath);
        }

        if (archivedProjects.length > 0) {
            // Invalidate _cachedProjectsList / projectDirectoryCache and push the fresh list.
            await refreshProjectsCacheAndBroadcast('project-archived', 'claude');
        } else {
            clearProjectDirectoryCache();
        }

        res.json({
            success: true,
            path: resolvedPath,
            type: stats.isDirectory() ? 'directory' : 'file',
            archivedProjects,
            message: 'Deleted successfully'
        });
    } catch (error) {
        console.error('Error deleting file/directory:', error);
        if (error.code === 'EACCES') {
            res.status(403).json({ error: 'Permission denied' });
        } else if (error.code === 'ENOENT') {
            res.status(404).json({ error: 'File or directory not found' });
        } else if (error.code === 'ENOTEMPTY') {
            res.status(400).json({ error: 'Directory is not empty' });
        } else {
            res.status(500).json({ error: error.message });
        }
    }
});

// POST /api/projects/:projectName/files/upload - Upload files
// Dynamic import of multer for file uploads
const uploadFilesHandler = async (req, res) => {
    // Dynamic import of multer
    const multer = (await import('multer')).default;

    const uploadMiddleware = multer({
        storage: multer.diskStorage({
            destination: (req, file, cb) => {
                cb(null, os.tmpdir());
            },
            filename: (req, file, cb) => {
                // Use a unique temp name, but preserve original name in file.originalname
                // Note: file.originalname may contain path separators for folder uploads
                const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1E9);
                // For temp file, just use a safe unique name without the path
                cb(null, `upload-${uniqueSuffix}`);
            }
        }),
        limits: {
            fileSize: 1024 * 1024 * 1024, // 1GB limit
            files: 20 // Max 20 files at once
        }
    });

    // Use multer middleware
    uploadMiddleware.array('files', 20)(req, res, async (err) => {
        if (err) {
            console.error('Multer error:', err);
            if (err.code === 'LIMIT_FILE_SIZE') {
                return res.status(400).json({ error: 'File too large. Maximum size is 1GB.' });
            }
            if (err.code === 'LIMIT_FILE_COUNT') {
                return res.status(400).json({ error: 'Too many files. Maximum is 20 files.' });
            }
            return res.status(500).json({ error: err.message });
        }

        try {
            const { projectName } = req.params;
            const { targetPath, relativePaths } = req.body;

            // Parse relative paths if provided (for folder uploads)
            let filePaths = [];
            if (relativePaths) {
                try {
                    filePaths = JSON.parse(relativePaths);
                } catch (e) {
                    console.log('[DEBUG] Failed to parse relativePaths:', relativePaths);
                }
            }

            console.log('[DEBUG] File upload request:', {
                projectName,
                targetPath: JSON.stringify(targetPath),
                targetPathType: typeof targetPath,
                filesCount: req.files?.length,
                relativePaths: filePaths
            });

            if (!req.files || req.files.length === 0) {
                return res.status(400).json({ error: 'No files provided' });
            }

            // Get project root
            const projectRoot = await extractProjectDirectory(projectName).catch(() => null);
            if (!projectRoot) {
                return res.status(404).json({ error: 'Project not found' });
            }

            console.log('[DEBUG] Project root:', projectRoot);

            // Validate and resolve target path
            // If targetPath is empty or '.', use project root directly
            const targetDir = targetPath || '';
            let resolvedTargetDir;

            console.log('[DEBUG] Target dir:', JSON.stringify(targetDir));

            if (!targetDir || targetDir === '.' || targetDir === './') {
                // Empty path means upload to project root
                resolvedTargetDir = path.resolve(projectRoot);
                console.log('[DEBUG] Using project root as target:', resolvedTargetDir);
            } else {
                const validation = validatePathInProject(projectRoot, targetDir);
                if (!validation.valid) {
                    console.log('[DEBUG] Path validation failed:', validation.error);
                    return res.status(403).json({ error: validation.error });
                }
                resolvedTargetDir = validation.resolved;
                console.log('[DEBUG] Resolved target dir:', resolvedTargetDir);
            }

            // Ensure target directory exists
            try {
                await fsPromises.access(resolvedTargetDir);
            } catch {
                await fsPromises.mkdir(resolvedTargetDir, { recursive: true });
            }

            // Move uploaded files from temp to target directory
            const uploadedFiles = [];
            console.log('[DEBUG] Processing files:', req.files.map(f => ({ originalname: f.originalname, path: f.path })));
            for (let i = 0; i < req.files.length; i++) {
                const file = req.files[i];
                // Use relative path if provided (for folder uploads), otherwise use originalname
                const fileName = (filePaths && filePaths[i]) ? filePaths[i] : file.originalname;
                console.log('[DEBUG] Processing file:', fileName, '(originalname:', file.originalname + ')');
                const destPath = path.join(resolvedTargetDir, fileName);

                // Validate destination path
                const destValidation = validatePathInProject(projectRoot, destPath);
                if (!destValidation.valid) {
                    console.log('[DEBUG] Destination validation failed for:', destPath);
                    // Clean up temp file
                    await fsPromises.unlink(file.path).catch(() => {});
                    continue;
                }

                // Ensure parent directory exists (for nested files from folder upload)
                const parentDir = path.dirname(destPath);
                try {
                    await fsPromises.access(parentDir);
                } catch {
                    await fsPromises.mkdir(parentDir, { recursive: true });
                }

                // Move file (copy + unlink to handle cross-device scenarios)
                await fsPromises.copyFile(file.path, destPath);
                await fsPromises.unlink(file.path);

                uploadedFiles.push({
                    name: fileName,
                    path: destPath,
                    size: file.size,
                    mimeType: file.mimetype
                });
            }

            res.json({
                success: true,
                files: uploadedFiles,
                targetPath: resolvedTargetDir,
                message: `Uploaded ${uploadedFiles.length} file(s) successfully`
            });
        } catch (error) {
            console.error('Error uploading files:', error);
            // Clean up any remaining temp files
            if (req.files) {
                for (const file of req.files) {
                    await fsPromises.unlink(file.path).catch(() => {});
                }
            }
            if (error.code === 'EACCES') {
                res.status(403).json({ error: 'Permission denied' });
            } else {
                res.status(500).json({ error: error.message });
            }
        }
    });
};

app.post('/api/projects/:projectName/files/upload', authenticateToken, uploadFilesHandler);

/**
 * Proxy an authenticated client WebSocket to a plugin's internal WS server.
 * Auth is enforced by verifyClient before this function is reached.
 */
function handlePluginWsProxy(clientWs, pathname) {
    const pluginName = pathname.replace('/plugin-ws/', '');
    if (!pluginName || /[^a-zA-Z0-9_-]/.test(pluginName)) {
        clientWs.close(4400, 'Invalid plugin name');
        return;
    }

    const port = getPluginPort(pluginName);
    if (!port) {
        clientWs.close(4404, 'Plugin not running');
        return;
    }

    const upstream = new WebSocket(`ws://127.0.0.1:${port}/ws`);

    upstream.on('open', () => {
        console.log(`[Plugins] WS proxy connected to "${pluginName}" on port ${port}`);
    });

    // Relay messages bidirectionally
    upstream.on('message', (data) => {
        if (clientWs.readyState === WebSocket.OPEN) clientWs.send(data);
    });
    clientWs.on('message', (data) => {
        if (upstream.readyState === WebSocket.OPEN) upstream.send(data);
    });

    // Propagate close in both directions
    upstream.on('close', () => { if (clientWs.readyState === WebSocket.OPEN) clientWs.close(); });
    clientWs.on('close', () => { if (upstream.readyState === WebSocket.OPEN) upstream.close(); });

    upstream.on('error', (err) => {
        console.error(`[Plugins] WS proxy error for "${pluginName}":`, err.message);
        if (clientWs.readyState === WebSocket.OPEN) clientWs.close(4502, 'Upstream error');
    });
    clientWs.on('error', () => {
        if (upstream.readyState === WebSocket.OPEN) upstream.close();
    });
}

// WebSocket connection handler that routes based on URL path
wss.on('connection', (ws, request) => {
    const url = request.url;
    console.log('[INFO] Client connected to:', url);

    // Parse URL to get pathname without query parameters
    const urlObj = new URL(url, 'http://localhost');
    const pathname = urlObj.pathname;

    if (pathname === '/shell') {
        handleShellConnection(ws);
    } else if (pathname === '/ws') {
        handleChatConnection(ws, request);
    } else if (pathname.startsWith('/plugin-ws/')) {
        handlePluginWsProxy(ws, pathname);
    } else {
        console.log('[WARN] Unknown WebSocket path:', pathname);
        ws.close();
    }
});

/**
 * WebSocket Writer - Wrapper for WebSocket to match SSEStreamWriter interface
 *
 * Provider files use `createNormalizedMessage()` from `providers/types.js` and
 * adapter `normalizeMessage()` to produce unified NormalizedMessage events.
 * The writer simply serialises and sends.
 */
class WebSocketWriter {
    constructor(ws, userId = null) {
        this.ws = ws;
        this.sessionId = null;
        this.userId = userId;
        this.isWebSocketWriter = true;  // Marker for transport detection
    }

    send(data) {
        if (this.ws.readyState === 1) { // WebSocket.OPEN
            wsLog('send', this.sessionId, data);
            this.ws.send(JSON.stringify(data));
        }
    }

    updateWebSocket(newRawWs) {
        this.ws = newRawWs;
    }

    setSessionId(sessionId) {
        this.sessionId = sessionId;
    }

    getSessionId() {
        return this.sessionId;
    }
}

// Handle chat WebSocket connections
function handleChatConnection(ws, request) {
    console.log('[INFO] Chat WebSocket connected');

    // Add to connected clients for project updates
    connectedClients.add(ws);

    // Wrap WebSocket with writer for consistent interface with SSEStreamWriter
    const writer = new WebSocketWriter(ws, request?.user?.id ?? request?.user?.userId ?? null);

    ws.on('message', async (message) => {
        try {
            const data = JSON.parse(message);
            wsLog('recv', writer.getSessionId(), data);

            if (data.type === 'claude-command') {
                console.log('[DEBUG] User message:', data.command || '[Continue/Resume]');
                console.log('📁 Project:', data.options?.projectPath || 'Unknown');
                console.log('🔄 Session:', data.options?.sessionId ? 'Resume' : 'New');

                // Register pending localid mapping to be resolved by the JSONL file watcher.
                // Record the current last UUID in the JSONL as a cursor so the watcher can
                // find the *first* new user message appended after this point, not just the
                // last user message in the whole file (which could be a previous turn).
                if (data.options?.localMessageId) {
                    const cursorUUID = await getLastJsonlUUID(
                        data.options.cwd || data.options.projectPath,
                        data.options.sessionId || null,
                    );
                    pendingLocalIdMappings.push({
                        localMessageId: data.options.localMessageId,
                        sessionId: data.options.sessionId || null,
                        projectPath: data.options.cwd || data.options.projectPath || '',
                        cursorUUID,
                    });
                }

                // Use Claude Agents SDK
                await queryClaudeSDK(data.command, data.options, writer);
            } else if (data.type === 'cursor-command') {
                console.log('[DEBUG] Cursor message:', data.command || '[Continue/Resume]');
                console.log('📁 Project:', data.options?.cwd || 'Unknown');
                console.log('🔄 Session:', data.options?.sessionId ? 'Resume' : 'New');
                console.log('🤖 Model:', data.options?.model || 'default');
                await spawnCursor(data.command, data.options, writer);
            } else if (data.type === 'codex-command') {
                console.log('[DEBUG] Codex message:', data.command || '[Continue/Resume]');
                console.log('📁 Project:', data.options?.projectPath || data.options?.cwd || 'Unknown');
                console.log('🔄 Session:', data.options?.sessionId ? 'Resume' : 'New');
                console.log('🤖 Model:', data.options?.model || 'default');
                await queryCodex(data.command, data.options, writer);
            } else if (data.type === 'copilot-command') {
                console.log('[DEBUG] Copilot message:', data.command || '[Continue/Resume]');
                console.log('[DEBUG] Project:', data.options?.cwd || 'Unknown');
                console.log('[DEBUG] Session:', data.options?.sessionId ? 'Resume' : 'New');
                console.log('[DEBUG] Model:', data.options?.model || 'default');
                await queryCopilotSDK(data.command, data.options, writer);
            } else if (data.type === 'gemini-command') {
                console.log('[DEBUG] Gemini message:', data.command || '[Continue/Resume]');
                console.log('📁 Project:', data.options?.projectPath || data.options?.cwd || 'Unknown');
                console.log('🔄 Session:', data.options?.sessionId ? 'Resume' : 'New');
                console.log('🤖 Model:', data.options?.model || 'default');
                await spawnGemini(data.command, data.options, writer);
            } else if (data.type === 'cursor-resume') {
                // Backward compatibility: treat as cursor-command with resume and no prompt
                console.log('[DEBUG] Cursor resume session (compat):', data.sessionId);
                await spawnCursor('', {
                    sessionId: data.sessionId,
                    resume: true,
                    cwd: data.options?.cwd
                }, writer);
            } else if (data.type === 'abort-session') {
                console.log('[DEBUG] Abort session request:', data.sessionId);
                const provider = data.provider || 'claude';
                let success;

                if (provider === 'cursor') {
                    success = abortCursorSession(data.sessionId);
                } else if (provider === 'codex') {
                    success = abortCodexSession(data.sessionId);
                } else if (provider === 'gemini') {
                    success = abortGeminiSession(data.sessionId);
                } else if (provider === 'copilot') {
                    success = abortCopilotSession(data.sessionId, writer);
                    // The running query sends completion only after abort is acknowledged
                    // and its active/busy state has been released.
                    if (success) {
                        writer.send(createNormalizedMessage({
                            kind: 'status',
                            text: 'Stopping current request...',
                            canInterrupt: false,
                            sessionId: data.sessionId,
                            provider,
                        }));
                        return;
                    }
                } else {
                    // Use Claude Agents SDK
                    success = await abortClaudeSDKSession(data.sessionId);
                }

                writer.send(createNormalizedMessage({ kind: 'complete', exitCode: success ? 0 : 1, aborted: true, success, sessionId: data.sessionId, provider }));
            } else if (data.type === 'claude-permission-response') {
                // Relay UI approval decisions back into the SDK control flow.
                // This does not persist permissions; it only resolves the in-flight request,
                // introduced so the SDK can resume once the user clicks Allow/Deny.
                if (data.requestId) {
                    resolveToolApproval(data.requestId, {
                        allow: Boolean(data.allow),
                        updatedInput: data.updatedInput,
                        message: data.message,
                        rememberEntry: data.rememberEntry
                    });
                }
            } else if (data.type === 'cursor-abort') {
                console.log('[DEBUG] Abort Cursor session:', data.sessionId);
                const success = abortCursorSession(data.sessionId);
                writer.send(createNormalizedMessage({ kind: 'complete', exitCode: success ? 0 : 1, aborted: true, success, sessionId: data.sessionId, provider: 'cursor' }));
            } else if (data.type === 'check-sessions-status') {
                // Batch check multiple sessions at once
                const sessions = data.sessions || [];
                for (const { sessionId, provider: p } of sessions) {
                    const prov = p || 'claude';
                    let isActive;
                    if (prov === 'cursor') {
                        isActive = isCursorSessionActive(sessionId);
                    } else if (prov === 'codex') {
                        isActive = isCodexSessionActive(sessionId);
                    } else if (prov === 'gemini') {
                        isActive = isGeminiSessionActive(sessionId);
                    } else if (prov === 'copilot') {
                        isActive = isCopilotSessionActive(sessionId);
                    } else {
                        isActive = isClaudeSDKSessionActive(sessionId);
                        if (isActive) {
                            reconnectSessionWriter(sessionId, ws);
                        }
                    }
                    // DEBUG: log whether PTY also has this session
                    const ptyMatch = prov === 'claude' && sessionId
                        ? [...ptySessionsMap.entries()].find(([, e]) => e.sessionId === sessionId)
                        : null;
                    console.log(`[SESSION-STATUS] check sessionId=${sessionId} provider=${prov} sdkActive=${isActive} ptyMatch=${ptyMatch ? ptyMatch[0] : 'none'}`);
                    const startTime = isActive
                        ? prov === 'claude'
                            ? getClaudeSDKSessionStartTime(sessionId)
                            : prov === 'copilot'
                                ? getCopilotSessionStartTime(sessionId)
                                : null
                        : null;
                    if (isActive && prov === 'claude' && startTime === null) {
                        console.warn(`[SESSION-STATUS] session ${sessionId} isActive=true but startTime=null — session entry may be missing startTime`);
                    }
                    writer.send({ type: 'session-status', sessionId, provider: prov, isProcessing: isActive, startTime });
                }
            } else if (data.type === 'check-session-status') {
                // Check if a specific session is currently processing
                const provider = data.provider || 'claude';
                const sessionId = data.sessionId;
                let isActive;

                if (provider === 'cursor') {
                    isActive = isCursorSessionActive(sessionId);
                } else if (provider === 'codex') {
                    isActive = isCodexSessionActive(sessionId);
                } else if (provider === 'gemini') {
                    isActive = isGeminiSessionActive(sessionId);
                } else if (provider === 'copilot') {
                    isActive = isCopilotSessionActive(sessionId);
                } else {
                    // Use Claude Agents SDK
                    isActive = isClaudeSDKSessionActive(sessionId);
                    if (isActive) {
                        // Reconnect the session's writer to the new WebSocket so
                        // subsequent SDK output flows to the refreshed client.
                        reconnectSessionWriter(sessionId, ws);
                    }
                }

                writer.send({
                    type: 'session-status',
                    sessionId,
                    provider,
                    isProcessing: isActive,
                    startTime: isActive
                        ? provider === 'claude'
                            ? getClaudeSDKSessionStartTime(sessionId)
                            : provider === 'copilot'
                                ? getCopilotSessionStartTime(sessionId)
                                : null
                        : null,
                });
            } else if (data.type === 'get-pending-permissions') {
                // Return pending permission requests for a session
                const sessionId = data.sessionId;
                if (sessionId && isClaudeSDKSessionActive(sessionId)) {
                    const pending = getPendingApprovalsForSession(sessionId);
                    writer.send({
                        type: 'pending-permissions-response',
                        sessionId,
                        data: pending
                    });
                }
            } else if (data.type === 'get-active-sessions') {
                // Get all currently active sessions
                const activeSessions = {
                    claude: getActiveClaudeSDKSessions(),
                    cursor: getActiveCursorSessions(),
                    codex: getActiveCodexSessions(),
                    gemini: getActiveGeminiSessions(),
                    copilot: getActiveCopilotSessions(),
                };
                const startTimes = {
                    claude: Object.fromEntries(activeSessions.claude.map((sessionId) => [
                        sessionId,
                        getClaudeSDKSessionStartTime(sessionId),
                    ])),
                    copilot: Object.fromEntries(activeSessions.copilot.map((sessionId) => [
                        sessionId,
                        getCopilotSessionStartTime(sessionId),
                    ])),
                };
                writer.send({
                    type: 'active-sessions',
                    sessions: activeSessions,
                    startTimes,
                });
            } else if (data.type === 'mark_session_read') {
                const { sessionId, provider, viewedAt } = data;
                if (sessionId) {
                    sessionDb.markSessionRead(sessionId, provider || 'claude', viewedAt);
                }
            }
        } catch (error) {
            console.error('[ERROR] Chat WebSocket error:', error.message);
            writer.send({
                type: 'error',
                error: error.message
            });
        }
    });

    ws.on('close', () => {
        console.log('🔌 Chat client disconnected');
        // Remove from connected clients
        connectedClients.delete(ws);
    });
}

// Handle shell WebSocket connections
function handleShellConnection(ws) {
    console.log('🐚 Shell client connected');
    let shellProcess = null;
    let ptySessionKey = null;
    let urlDetectionBuffer = '';
    const announcedAuthUrls = new Set();

    ws.on('message', async (message) => {
        try {
            const data = JSON.parse(message);
            console.log('📨 Shell message received:', data.type);

            if (data.type === 'init') {
                const projectPath = data.projectPath || process.cwd();
                const sessionId = data.sessionId;
                const hasSession = data.hasSession;
                const provider = data.provider || 'claude';
                const initialCommand = data.initialCommand;
                const skipPermissions = data.skipPermissions || false;
                const permissionMode = data.permissionMode || 'default';
                const isPlainShell = data.isPlainShell || (!!initialCommand && !hasSession) || provider === 'plain-shell';
                urlDetectionBuffer = '';
                announcedAuthUrls.clear();

                // Login commands (Claude/Cursor auth) should never reuse cached sessions
                const isLoginCommand = initialCommand && (
                    initialCommand.includes('setup-token') ||
                    initialCommand.includes('cursor-agent login') ||
                    initialCommand.includes('auth login')
                );

                // Include command hash in session key so different commands get separate sessions
                const commandSuffix = isPlainShell && initialCommand
                    ? `_cmd_${Buffer.from(initialCommand).toString('base64').slice(0, 16)}`
                    : '';
                ptySessionKey = `${projectPath}_${sessionId || 'default'}${commandSuffix}`;

                // Kill any existing login session before starting fresh
                if (isLoginCommand) {
                    const oldSession = ptySessionsMap.get(ptySessionKey);
                    if (oldSession) {
                        console.log('🧹 Cleaning up existing login session:', ptySessionKey);
                        if (oldSession.timeoutId) clearTimeout(oldSession.timeoutId);
                        if (oldSession.pty && oldSession.pty.kill) oldSession.pty.kill();
                        ptySessionsMap.delete(ptySessionKey);
                    }
                }

                const existingSession = isLoginCommand ? null : ptySessionsMap.get(ptySessionKey);
                if (existingSession) {
                    console.log('♻️  Reconnecting to existing PTY session:', ptySessionKey);
                    shellProcess = existingSession.pty;

                    clearTimeout(existingSession.timeoutId);

                    // Resize the PTY to match the reconnecting client's terminal dimensions.
                    // The client sends the fitted cols/rows in the init message; applying them
                    // here ensures Claude CLI (and other TUI tools) wrap at the correct column
                    // count after a Restart or tab-switch reconnect.
                    // Note: the resize message fired by fitAddon.fit() arrives *before* init
                    // and is silently dropped because shellProcess is still null at that point.
                    if (data.cols && data.rows && shellProcess && shellProcess.resize) {
                        try {
                            shellProcess.resize(data.cols, data.rows);
                            console.log(`📐 PTY resized on reconnect: ${data.cols}x${data.rows}`);
                        } catch (resizeErr) {
                            console.warn('[Shell] PTY resize on reconnect failed:', resizeErr.message);
                        }
                    }

                    ws.send(JSON.stringify({
                        type: 'output',
                        data: `\x1b[36m[Reconnected to existing session]\x1b[0m\r\n`
                    }));

                    if (existingSession.buffer && existingSession.buffer.length > 0) {
                        console.log(`📜 Sending ${existingSession.buffer.length} buffered messages`);
                        existingSession.buffer.forEach(bufferedData => {
                            ws.send(JSON.stringify({
                                type: 'output',
                                data: bufferedData
                            }));
                        });
                    }

                    existingSession.ws = ws;

                    return;
                }

                console.log('[INFO] Starting shell in:', projectPath);
                console.log('📋 Session info:', hasSession ? `Resume session ${sessionId}` : (isPlainShell ? 'Plain shell mode' : 'New session'));
                console.log('🤖 Provider:', isPlainShell ? 'plain-shell' : provider);
                if (initialCommand) {
                    console.log('⚡ Initial command:', initialCommand);
                }

                // First send a welcome message
                let welcomeMsg;
                if (isPlainShell) {
                    welcomeMsg = `\x1b[36mStarting terminal in: ${projectPath}\x1b[0m\r\n`;
                } else {
                    const providerName = provider === 'cursor' ? 'Cursor' : (provider === 'codex' ? 'Codex' : (provider === 'gemini' ? 'Gemini' : (provider === 'copilot' ? 'Copilot' : 'Claude')));
                    welcomeMsg = hasSession ?
                        `\x1b[36mResuming ${providerName} session ${sessionId} in: ${projectPath}\x1b[0m\r\n` :
                        `\x1b[36mStarting new ${providerName} session in: ${projectPath}\x1b[0m\r\n`;
                }

                ws.send(JSON.stringify({
                    type: 'output',
                    data: welcomeMsg
                }));

                try {
                    // Validate projectPath — resolve to absolute and verify it exists
                    const resolvedProjectPath = path.resolve(projectPath);
                    try {
                        const stats = fs.statSync(resolvedProjectPath);
                        if (!stats.isDirectory()) {
                            throw new Error('Not a directory');
                        }
                    } catch (pathErr) {
                        ws.send(JSON.stringify({ type: 'error', message: 'Invalid project path' }));
                        return;
                    }

                    // Validate sessionId — only allow safe characters
                    const safeSessionIdPattern = /^[a-zA-Z0-9_.\-:]+$/;
                    if (sessionId && !safeSessionIdPattern.test(sessionId)) {
                        ws.send(JSON.stringify({ type: 'error', message: 'Invalid session ID' }));
                        return;
                    }

                    // Build shell command — use cwd for project path (never interpolate into shell string)
                    let shellCommand;
                    if (isPlainShell) {
                        // Plain shell mode - run the initial command in the project directory
                        shellCommand = initialCommand;
                    } else if (provider === 'cursor') {
                        if (hasSession && sessionId) {
                            shellCommand = `cursor-agent --resume="${sessionId}"`;
                        } else {
                            shellCommand = 'cursor-agent';
                        }
                    } else if (provider === 'codex') {
                        // Use codex command; attempt to resume and fall back to a new session when the resume fails.
                        if (hasSession && sessionId) {
                            if (os.platform() === 'win32') {
                                // PowerShell syntax for fallback
                                shellCommand = `codex resume "${sessionId}"; if ($LASTEXITCODE -ne 0) { codex }`;
                            } else {
                                shellCommand = `codex resume "${sessionId}" || codex`;
                            }
                        } else {
                            shellCommand = 'codex';
                        }
                    } else if (provider === 'gemini') {
                        const command = initialCommand || 'gemini';
                        let resumeId = sessionId;
                        if (hasSession && sessionId) {
                            try {
                                // Gemini CLI enforces its own native session IDs, unlike other agents that accept arbitrary string names.
                                // The UI only knows about its internal generated `sessionId` (e.g. gemini_1234).
                                // We must fetch the mapping from the backend session manager to pass the native `cliSessionId` to the shell.
                                const sess = sessionManager.getSession(sessionId);
                                if (sess && sess.cliSessionId) {
                                    resumeId = sess.cliSessionId;
                                    // Validate the looked-up CLI session ID too
                                    if (!safeSessionIdPattern.test(resumeId)) {
                                        resumeId = null;
                                    }
                                }
                            } catch (err) {
                                console.error('Failed to get Gemini CLI session ID:', err);
                            }
                        }

                        if (hasSession && resumeId) {
                            shellCommand = `${command} --resume "${resumeId}"`;
                        } else {
                            shellCommand = command;
                        }
                    } else if (provider === 'copilot') {
                        // GitHub Copilot CLI
                        // Use the standalone 'copilot' command (not 'gh copilot')
                        const command = initialCommand || 'copilot';
                        const allowAllFlag = permissionMode === 'bypassPermissions' || skipPermissions ? ' --allow-all' : '';

                        if (hasSession && sessionId) {
                            const nativeSessionId = resolveCopilotSessionId(sessionId);
                            if (!safeSessionIdPattern.test(nativeSessionId)) {
                                ws.send(JSON.stringify({ type: 'error', message: 'Invalid Copilot session ID' }));
                                return;
                            }
                            shellCommand = `${command} --session-id="${nativeSessionId}"${allowAllFlag}`;
                        } else {
                            shellCommand = `${command}${allowAllFlag}`;
                        }
                    } else {
                        // Claude (default provider)
                        const command = initialCommand || 'claude';
                        const skipFlag = skipPermissions ? ' --dangerously-skip-permissions' : '';
                        if (hasSession && sessionId) {
                            if (os.platform() === 'win32') {
                                shellCommand = `claude --resume "${sessionId}"${skipFlag}; if ($LASTEXITCODE -ne 0) { claude${skipFlag} }`;
                            } else {
                                shellCommand = `claude --resume "${sessionId}"${skipFlag} || claude${skipFlag}`;
                            }
                        } else {
                            shellCommand = `${command}${skipFlag}`;
                        }
                    }

                    console.log('🔧 Executing shell command:', shellCommand);

                    // Use appropriate shell based on platform
                    const shell = os.platform() === 'win32' ? 'powershell.exe' : 'bash';
                    const shellArgs = os.platform() === 'win32' ? ['-Command', shellCommand] : ['-c', shellCommand];

                    // Use terminal dimensions from client if provided, otherwise use defaults
                    const termCols = data.cols || 80;
                    const termRows = data.rows || 24;
                    console.log('📐 Using terminal dimensions:', termCols, 'x', termRows);

                    shellProcess = pty.spawn(shell, shellArgs, {
                        name: 'xterm-256color',
                        cols: termCols,
                        rows: termRows,
                        cwd: resolvedProjectPath,
                        env: {
                            ...process.env,
                            TERM: 'xterm-256color',
                            COLORTERM: 'truecolor',
                            FORCE_COLOR: '3'
                        }
                    });

                    console.log('🟢 Shell process started with PTY, PID:', shellProcess.pid);

                    ptySessionsMap.set(ptySessionKey, {
                        pty: shellProcess,
                        ws: ws,
                        buffer: [],
                        timeoutId: null,
                        projectPath,
                        sessionId
                    });

                    // Handle data output
                    shellProcess.onData((data) => {
                        const session = ptySessionsMap.get(ptySessionKey);
                        if (!session) return;

                        if (session.buffer.length < 5000) {
                            session.buffer.push(data);
                        } else {
                            session.buffer.shift();
                            session.buffer.push(data);
                        }

                        if (session.ws && session.ws.readyState === WebSocket.OPEN) {
                            let outputData = data;

                            const cleanChunk = stripAnsiSequences(data);
                            urlDetectionBuffer = `${urlDetectionBuffer}${cleanChunk}`.slice(-SHELL_URL_PARSE_BUFFER_LIMIT);

                            outputData = outputData.replace(
                                /OPEN_URL:\s*(https?:\/\/[^\s\x1b\x07]+)/g,
                                '[INFO] Opening in browser: $1'
                            );

                            const emitAuthUrl = (detectedUrl, autoOpen = false) => {
                                const normalizedUrl = normalizeDetectedUrl(detectedUrl);
                                if (!normalizedUrl) return;

                                const isNewUrl = !announcedAuthUrls.has(normalizedUrl);
                                if (isNewUrl) {
                                    announcedAuthUrls.add(normalizedUrl);
                                    session.ws.send(JSON.stringify({
                                        type: 'auth_url',
                                        url: normalizedUrl,
                                        autoOpen
                                    }));
                                }

                            };

                            const normalizedDetectedUrls = extractUrlsFromText(urlDetectionBuffer)
                                .map((url) => normalizeDetectedUrl(url))
                                .filter(Boolean);

                            // Prefer the most complete URL if shorter prefix variants are also present.
                            const dedupedDetectedUrls = Array.from(new Set(normalizedDetectedUrls)).filter((url, _, urls) =>
                                !urls.some((otherUrl) => otherUrl !== url && otherUrl.startsWith(url))
                            );

                            dedupedDetectedUrls.forEach((url) => emitAuthUrl(url, false));

                            if (shouldAutoOpenUrlFromOutput(cleanChunk) && dedupedDetectedUrls.length > 0) {
                                const bestUrl = dedupedDetectedUrls.reduce((longest, current) =>
                                    current.length > longest.length ? current : longest
                                );
                                emitAuthUrl(bestUrl, true);
                            }

                            // Send regular output
                            session.ws.send(JSON.stringify({
                                type: 'output',
                                data: outputData
                            }));
                        }
                    });

                    // Handle process exit
                    shellProcess.onExit((exitCode) => {
                        console.log('🔚 Shell process exited with code:', exitCode.exitCode, 'signal:', exitCode.signal);
                        const session = ptySessionsMap.get(ptySessionKey);
                        if (session && session.ws && session.ws.readyState === WebSocket.OPEN) {
                            session.ws.send(JSON.stringify({
                                type: 'output',
                                data: `\r\n\x1b[33mProcess exited with code ${exitCode.exitCode}${exitCode.signal ? ` (${exitCode.signal})` : ''}\x1b[0m\r\n`
                            }));
                        }
                        if (session && session.timeoutId) {
                            clearTimeout(session.timeoutId);
                        }
                        ptySessionsMap.delete(ptySessionKey);
                        shellProcess = null;
                    });

                } catch (spawnError) {
                    console.error('[ERROR] Error spawning process:', spawnError);
                    ws.send(JSON.stringify({
                        type: 'output',
                        data: `\r\n\x1b[31mError: ${spawnError.message}\x1b[0m\r\n`
                    }));
                }

            } else if (data.type === 'input') {
                // Send input to shell process
                if (shellProcess && shellProcess.write) {
                    try {
                        shellProcess.write(data.data);
                    } catch (error) {
                        console.error('Error writing to shell:', error);
                    }
                } else {
                    console.warn('No active shell process to send input to');
                }
            } else if (data.type === 'resize') {
                // Handle terminal resize
                if (shellProcess && shellProcess.resize) {
                    console.log('Terminal resize requested:', data.cols, 'x', data.rows);
                    shellProcess.resize(data.cols, data.rows);
                }
            } else if (data.type === 'ping') {
                // Keepalive ping from client — respond with pong to confirm the
                // connection is alive and reset any proxy idle-timeout counters.
                if (ws.readyState === WebSocket.OPEN) {
                    ws.send(JSON.stringify({ type: 'pong' }));
                }
            }
        } catch (error) {
            console.error('[ERROR] Shell WebSocket error:', error.message);
            if (ws.readyState === WebSocket.OPEN) {
                ws.send(JSON.stringify({
                    type: 'output',
                    data: `\r\n\x1b[31mError: ${error.message}\x1b[0m\r\n`
                }));
            }
        }
    });

    ws.on('close', () => {
        console.log('🔌 Shell client disconnected');

        if (ptySessionKey) {
            const session = ptySessionsMap.get(ptySessionKey);
            if (session) {
                console.log('⏳ PTY session kept alive, will timeout in 30 minutes:', ptySessionKey);
                session.ws = null;

                session.timeoutId = setTimeout(() => {
                    console.log('⏰ PTY session timeout, killing process:', ptySessionKey);
                    if (session.pty && session.pty.kill) {
                        session.pty.kill();
                    }
                    ptySessionsMap.delete(ptySessionKey);
                }, PTY_SESSION_TIMEOUT);
            }
        }
    });

    ws.on('error', (error) => {
        console.error('[ERROR] Shell WebSocket error:', error);
    });
}
// Image upload endpoint
app.post('/api/projects/:projectName/upload-images', authenticateToken, async (req, res) => {
    try {
        const multer = (await import('multer')).default;
        const path = (await import('path')).default;
        const fs = (await import('fs')).promises;
        const os = (await import('os')).default;

        // Configure multer for image uploads
        const storage = multer.diskStorage({
            destination: async (req, file, cb) => {
                const uploadDir = path.join(os.tmpdir(), 'claude-ui-uploads', String(req.user.id));
                await fs.mkdir(uploadDir, { recursive: true });
                cb(null, uploadDir);
            },
            filename: (req, file, cb) => {
                const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1E9);
                const sanitizedName = file.originalname.replace(/[^a-zA-Z0-9.-]/g, '_');
                cb(null, uniqueSuffix + '-' + sanitizedName);
            }
        });

        const fileFilter = (req, file, cb) => {
            const allowedMimes = ['image/jpeg', 'image/png', 'image/gif', 'image/webp', 'image/svg+xml'];
            if (allowedMimes.includes(file.mimetype)) {
                cb(null, true);
            } else {
                cb(new Error('Invalid file type. Only JPEG, PNG, GIF, WebP, and SVG are allowed.'));
            }
        };

        const upload = multer({
            storage,
            fileFilter,
            limits: {
                fileSize: 100 * 1024 * 1024, // 100MB
                files: 5
            }
        });

        // Handle multipart form data
        upload.array('images', 5)(req, res, async (err) => {
            if (err) {
                return res.status(400).json({ error: err.message });
            }

            if (!req.files || req.files.length === 0) {
                return res.status(400).json({ error: 'No image files provided' });
            }

            try {
                // Process uploaded images
                const processedImages = await Promise.all(
                    req.files.map(async (file) => {
                        // Read file and convert to base64
                        const buffer = await fs.readFile(file.path);
                        const base64 = buffer.toString('base64');
                        const mimeType = file.mimetype;

                        // Clean up temp file immediately
                        await fs.unlink(file.path);

                        return {
                            name: file.originalname,
                            data: `data:${mimeType};base64,${base64}`,
                            size: file.size,
                            mimeType: mimeType
                        };
                    })
                );

                res.json({ images: processedImages });
            } catch (error) {
                console.error('Error processing images:', error);
                // Clean up any remaining files
                await Promise.all(req.files.map(f => fs.unlink(f.path).catch(() => { })));
                res.status(500).json({ error: 'Failed to process images' });
            }
        });
    } catch (error) {
        console.error('Error in image upload endpoint:', error);
        res.status(500).json({ error: 'Internal server error' });
    }
});

// File upload endpoint (any file type, kept on disk for AI to read)
app.post('/api/projects/:projectName/upload-files', authenticateToken, async (req, res) => {
    try {
        const multer = (await import('multer')).default;
        const path = (await import('path')).default;
        const fs = (await import('fs')).promises;
        const os = (await import('os')).default;

        const storage = multer.diskStorage({
            destination: async (req, file, cb) => {
                const uploadDir = path.join(os.tmpdir(), 'claude-ui-uploads', String(req.user.id));
                await fs.mkdir(uploadDir, { recursive: true });
                cb(null, uploadDir);
            },
            filename: (req, file, cb) => {
                const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1E9);
                const sanitizedName = file.originalname.replace(/[^a-zA-Z0-9._-]/g, '_');
                cb(null, uniqueSuffix + '-' + sanitizedName);
            },
        });

        const upload = multer({
            storage,
            limits: { fileSize: 1024 * 1024 * 1024, files: 10 },
        });

        upload.array('files', 10)(req, res, async (err) => {
            if (err) {
                return res.status(400).json({ error: err.message });
            }
            if (!req.files || req.files.length === 0) {
                return res.status(400).json({ error: 'No files provided' });
            }
            const files = req.files.map((file) => ({
                name: file.originalname,
                path: file.path,
                size: file.size,
            }));
            res.json({ files });
        });
    } catch (error) {
        console.error('Error in file upload endpoint:', error);
        res.status(500).json({ error: 'Internal server error' });
    }
});

// Get token usage for a specific session
app.get('/api/projects/:projectName/sessions/:sessionId/token-usage', authenticateToken, async (req, res) => {
    try {
        const { projectName, sessionId } = req.params;
        const { provider = 'claude' } = req.query;
        const homeDir = os.homedir();

        // Allow only safe characters in sessionId
        const safeSessionId = String(sessionId).replace(/[^a-zA-Z0-9._-]/g, '');
        if (!safeSessionId || safeSessionId !== String(sessionId)) {
            return res.status(400).json({ error: 'Invalid sessionId' });
        }

        // Handle Cursor sessions - they use SQLite and don't have token usage info
        if (provider === 'cursor') {
            return res.json({
                used: 0,
                total: 0,
                breakdown: { input: 0, cacheCreation: 0, cacheRead: 0 },
                unsupported: true,
                message: 'Token usage tracking not available for Cursor sessions'
            });
        }

        // Handle Gemini sessions - they are raw logs in our current setup
        if (provider === 'gemini') {
            return res.json({
                used: 0,
                total: 0,
                breakdown: { input: 0, cacheCreation: 0, cacheRead: 0 },
                unsupported: true,
                message: 'Token usage tracking not available for Gemini sessions'
            });
        }

        // Handle Codex sessions
        if (provider === 'codex') {
            const codexSessionsDir = path.join(homeDir, '.codex', 'sessions');

            // Find the session file by searching for the session ID
            const findSessionFile = async (dir) => {
                try {
                    const entries = await fsPromises.readdir(dir, { withFileTypes: true });
                    for (const entry of entries) {
                        const fullPath = path.join(dir, entry.name);
                        if (entry.isDirectory()) {
                            const found = await findSessionFile(fullPath);
                            if (found) return found;
                        } else if (entry.name.includes(safeSessionId) && entry.name.endsWith('.jsonl')) {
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
                return res.status(404).json({ error: 'Codex session file not found', sessionId: safeSessionId });
            }

            // Read and parse the Codex JSONL file
            let fileContent;
            try {
                fileContent = await fsPromises.readFile(sessionFilePath, 'utf8');
            } catch (error) {
                if (error.code === 'ENOENT') {
                    return res.status(404).json({ error: 'Session file not found', path: sessionFilePath });
                }
                throw error;
            }
            const lines = fileContent.trim().split('\n');
            let totalTokens = 0;
            let contextWindow = 200000; // Default for Codex/OpenAI

            // Find the latest token_count event with info (scan from end)
            for (let i = lines.length - 1; i >= 0; i--) {
                try {
                    const entry = JSON.parse(lines[i]);

                    // Codex stores token info in event_msg with type: "token_count"
                    if (entry.type === 'event_msg' && entry.payload?.type === 'token_count' && entry.payload?.info) {
                        const tokenInfo = entry.payload.info;
                        if (tokenInfo.total_token_usage) {
                            totalTokens = tokenInfo.total_token_usage.total_tokens || 0;
                        }
                        if (tokenInfo.model_context_window) {
                            contextWindow = tokenInfo.model_context_window;
                        }
                        break; // Stop after finding the latest token count
                    }
                } catch (parseError) {
                    // Skip lines that can't be parsed
                    continue;
                }
            }

            return res.json({
                used: totalTokens,
                total: contextWindow
            });
        }

        // Handle Claude sessions (default)
        // Extract actual project path
        let projectPath;
        try {
            projectPath = await extractProjectDirectory(projectName);
        } catch (error) {
            console.error('Error extracting project directory:', error);
            return res.status(500).json({ error: 'Failed to determine project path' });
        }

        // Construct the JSONL file path
        // Claude stores session files in ~/.claude/projects/[encoded-project-path]/[session-id].jsonl
        // The encoding replaces any non-alphanumeric character (except -) with -
        const encodedPath = projectPath.replace(/[^a-zA-Z0-9-]/g, '-');
        const projectDir = path.join(homeDir, '.claude', 'projects', encodedPath);

        const jsonlPath = path.join(projectDir, `${safeSessionId}.jsonl`);

        // Constrain to projectDir
        const rel = path.relative(path.resolve(projectDir), path.resolve(jsonlPath));
        if (rel.startsWith('..') || path.isAbsolute(rel)) {
            return res.status(400).json({ error: 'Invalid path' });
        }

        // Read and parse the JSONL file
        let fileContent;
        try {
            fileContent = await fsPromises.readFile(jsonlPath, 'utf8');
        } catch (error) {
            if (error.code === 'ENOENT') {
                return res.status(404).json({ error: 'Session file not found', path: jsonlPath });
            }
            throw error; // Re-throw other errors to be caught by outer try-catch
        }
        const lines = fileContent.trim().split('\n');

        const parsedContextWindow = parseInt(process.env.CONTEXT_WINDOW, 10);
        const contextWindow = Number.isFinite(parsedContextWindow) ? parsedContextWindow : 160000;
        let inputTokens = 0;
        let cacheCreationTokens = 0;
        let cacheReadTokens = 0;

        // Find the latest assistant message with usage data (scan from end)
        for (let i = lines.length - 1; i >= 0; i--) {
            try {
                const entry = JSON.parse(lines[i]);

                // Only count assistant messages which have usage data
                if (entry.type === 'assistant' && entry.message?.usage) {
                    const usage = entry.message.usage;

                    // Use token counts from latest assistant message only
                    inputTokens = usage.input_tokens || 0;
                    cacheCreationTokens = usage.cache_creation_input_tokens || 0;
                    cacheReadTokens = usage.cache_read_input_tokens || 0;

                    break; // Stop after finding the latest assistant message
                }
            } catch (parseError) {
                // Skip lines that can't be parsed
                continue;
            }
        }

        // Calculate total context usage (excluding output_tokens, as per ccusage)
        const totalUsed = inputTokens + cacheCreationTokens + cacheReadTokens;

        res.json({
            used: totalUsed,
            total: contextWindow,
            breakdown: {
                input: inputTokens,
                cacheCreation: cacheCreationTokens,
                cacheRead: cacheReadTokens
            }
        });
    } catch (error) {
        console.error('Error reading session token usage:', error);
        res.status(500).json({ error: 'Failed to read session token usage' });
    }
});

// Serve React app for all other routes (excluding static files)
app.get('*', (req, res) => {
    // Skip requests for static assets (files with extensions)
    if (path.extname(req.path)) {
        return res.status(404).send('Not found');
    }

    // Only serve index.html for HTML routes, not for static assets
    // Static assets should already be handled by express.static middleware above
    const indexPath = path.join(__dirname, '../dist/index.html');

    // Check if dist/index.html exists (production build available)
    if (fs.existsSync(indexPath)) {
        // Set no-cache headers for HTML to prevent service worker issues
        res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
        res.setHeader('Pragma', 'no-cache');
        res.setHeader('Expires', '0');
        res.sendFile(indexPath);
    } else {
        // In development, redirect to Vite dev server only if dist doesn't exist
        const redirectHost = getConnectableHost(req.hostname);
        res.redirect(`${req.protocol}://${redirectHost}:${VITE_PORT}`);
    }
});

// Helper function to convert permissions to rwx format
function permToRwx(perm) {
    const r = perm & 4 ? 'r' : '-';
    const w = perm & 2 ? 'w' : '-';
    const x = perm & 1 ? 'x' : '-';
    return r + w + x;
}

async function getFileTree(dirPath, maxDepth = 3, currentDepth = 0, showHidden = true) {
    // Using fsPromises from import
    const items = [];

    try {
        const entries = await fsPromises.readdir(dirPath, { withFileTypes: true });

        for (const entry of entries) {
            // Debug: log all entries including hidden files


            // Skip heavy build directories and VCS directories
            if (entry.name === 'node_modules' ||
                entry.name === 'dist' ||
                entry.name === 'build' ||
                entry.name === '.git' ||
                entry.name === '.svn' ||
                entry.name === '.hg') continue;

            const itemPath = path.join(dirPath, entry.name);
            const item = {
                name: entry.name,
                path: itemPath,
                type: entry.isDirectory() ? 'directory' : 'file'
            };

            // Get file stats for additional metadata
            try {
                const stats = await fsPromises.stat(itemPath);
                item.size = stats.size;
                item.modified = stats.mtime.toISOString();

                // Convert permissions to rwx format
                const mode = stats.mode;
                const ownerPerm = (mode >> 6) & 7;
                const groupPerm = (mode >> 3) & 7;
                const otherPerm = mode & 7;
                item.permissions = ((mode >> 6) & 7).toString() + ((mode >> 3) & 7).toString() + (mode & 7).toString();
                item.permissionsRwx = permToRwx(ownerPerm) + permToRwx(groupPerm) + permToRwx(otherPerm);
            } catch (statError) {
                // If stat fails, provide default values
                item.size = 0;
                item.modified = null;
                item.permissions = '000';
                item.permissionsRwx = '---------';
            }

            if (entry.isDirectory() && currentDepth < maxDepth) {
                // Recursively get subdirectories but limit depth
                try {
                    // Check if we can access the directory before trying to read it
                    await fsPromises.access(item.path, fs.constants.R_OK);
                    item.children = await getFileTree(item.path, maxDepth, currentDepth + 1, showHidden);
                } catch (e) {
                    // Silently skip directories we can't access (permission denied, etc.)
                    item.children = [];
                }
            }

            items.push(item);
        }
    } catch (error) {
        // Only log non-permission errors to avoid spam
        if (error.code !== 'EACCES' && error.code !== 'EPERM') {
            console.error('Error reading directory:', error);
        }
    }

    return items.sort((a, b) => {
        if (a.type !== b.type) {
            return a.type === 'directory' ? -1 : 1;
        }
        return a.name.localeCompare(b.name);
    });
}

const SERVER_PORT = process.env.SERVER_PORT || 3001;
const HOST = process.env.HOST || '0.0.0.0';
const DISPLAY_HOST = getConnectableHost(HOST);
const VITE_PORT = process.env.VITE_PORT || 5173;

// Initialize database and start server
async function startServer() {
    try {
        // Initialize authentication database
        await initializeDatabase();

        // Configure Web Push (VAPID keys)
        configureWebPush();

        // Check if running in production mode (dist folder exists)
        const distIndexPath = path.join(__dirname, '../dist/index.html');
        const isProduction = fs.existsSync(distIndexPath);

        // Log Claude implementation mode
        console.log(`${c.info('[INFO]')} Using Claude Agents SDK for Claude integration`);
        console.log('');

        if (isProduction) {
            console.log(`${c.info('[INFO]')} To run in production mode, go to http://${DISPLAY_HOST}:${SERVER_PORT}`);            
        }

        console.log(`${c.info('[INFO]')} To run in development mode with hot-module replacement, go to http://${DISPLAY_HOST}:${VITE_PORT}`);
   
        server.listen(SERVER_PORT, HOST, async () => {
            const appInstallPath = path.join(__dirname, '..');

            console.log('');
            console.log(c.dim('═'.repeat(63)));
            console.log(`  ${c.bright('CloudCLI Server - Ready')}`);
            console.log(c.dim('═'.repeat(63)));
            console.log('');
            console.log(`${c.info('[INFO]')} Server URL:  ${c.bright('http://' + DISPLAY_HOST + ':' + SERVER_PORT)}`);
            console.log(`${c.info('[INFO]')} Installed at: ${c.dim(appInstallPath)}`);
            console.log(`${c.tip('[TIP]')}  Run "cloudcli status" for full configuration details`);
            console.log('');

            // Start watching the projects folder for changes
            await setupProjectsWatcher();

            // Initialize file-based sessions watcher (covers codex/opencode/copilot and
            // the cursor ~/.cursor/projects / gemini ~/.gemini/tmp dirs the legacy
            // watcher does not). legacyCoveredPaths() returns only the legacy paths the
            // legacy depth:1 watcher reliably sees — claude ~/.claude/projects — so those
            // are skipped here, avoiding a duplicate DB sync + double projects_updated
            // broadcast on every change (issue #55). Codex is intentionally NOT covered:
            // its sessions live at ~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl (depth 3),
            // invisible to the legacy depth:1 watcher, so it must stay watched here.
            initializeSessionsWatcher({
                getProjects: async () => getProjects(),
                broadcast: (msg) => {
                    const str = JSON.stringify(msg);
                    connectedClients.forEach(client => {
                        if (client.readyState === WebSocket.OPEN) client.send(str);
                    });
                },
                coveredPaths: legacyCoveredPaths(PROVIDER_WATCH_PATHS),
            });

            // Sync all provider sessions to DB on startup (non-blocking)
            console.log('[DEBUG] About to call sessionSynchronizerService.synchronizeSessions()');
            try {
                await sessionSynchronizerService.synchronizeSessions();
                console.log('[DEBUG] Session synchronization completed successfully');
            } catch (err) {
                console.error('[sessions-sync] Initial sync failed:', err);
                console.error('[sessions-sync] Error stack:', err.stack);
            }

            // docs §15: live running-count push for the sidebar badge (no-op without clients)
            onScheduledTaskRunState(() => { void broadcastScheduledTaskRunningCount(); });

            // Start the scheduled-tasks tick loop (no-op when SCHEDULED_TASKS_ENABLED is off)
            startScheduledTaskService();

            // Start server-side plugin processes for enabled plugins
            startEnabledPluginServers().catch(err => {
                console.error('[Plugins] Error during startup:', err.message);
            });
        });

        // Clean up plugin processes and tap proxy on shutdown
        const shutdownPlugins = async () => {
            stopScheduledTaskService();
            stopAllTapSessions();
            try {
                await clearCopilotSessionCache?.();
            } catch (error) {
                console.error('[copilot-sdk] Failed to clear session cache on shutdown:', error);
            }
            await stopAllPlugins();
            process.exit(0);
        };
        process.on('SIGTERM', () => void shutdownPlugins());
        process.on('SIGINT', () => void shutdownPlugins());
    } catch (error) {
        console.error('[ERROR] Failed to start server:', error);
        process.exit(1);
    }
}

startServer();
