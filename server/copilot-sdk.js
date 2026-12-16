/**
 * GitHub Copilot SDK Integration
 *
 * Integrates GitHub Copilot CLI as an agent backend via @github/copilot-sdk.
 * Architecture mirrors claude-sdk.js: queryCopilotSDK() accepts a command,
 * options, and WebSocket writer; streams events back to the frontend using
 * the same NormalizedMessage format.
 *
 * Authentication: set GITHUB_TOKEN (or COPILOT_GITHUB_TOKEN) env var,
 * or log in with the Copilot CLI beforehand.
 *
 * The Copilot CLI binary is bundled automatically by @github/copilot-sdk
 * for Node.js — no separate installation required.
 */

import { CopilotClient, approveAll, convertMcpCallToolResult, defineTool } from '@github/copilot-sdk';
import { z } from 'zod/v4';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { fileURLToPath } from 'url';
import { createRequire } from 'module';
import { createNormalizedMessage } from './providers/types.js';
import { notifyRunFailed, notifyRunStopped } from './services/notification-orchestrator.js';
import { COPILOT_MODELS } from '../shared/modelConstants.js';
import { sessionDb, sessionsDb } from './database/db.js';
import { getProjects } from './projects.js';
import { createScheduleTools, isScheduleToolsEnabled } from './scheduled-tasks/tools.js';
import { filterScheduledTaskEnv } from './scheduled-tasks/params.js';
import {
  waitForCopilotSessionSummary,
} from './modules/providers/list/copilot/copilot-session-synchronizer.provider.js';
import {
  assertRegularFile,
  assertSafeLocalArtifactPath,
  createArtifactUrl,
  getSafeImageMimeType,
} from './utils/artifact-metadata.js';
console.log('[copilot-sdk] Module loaded, sessionsDb type:', typeof sessionsDb, 'createSession:', typeof sessionsDb?.createSession);

export async function refreshCopilotSessionSummary(nativeSessionId, send) {
  const sessionId = await waitForCopilotSessionSummary(nativeSessionId);
  if (!sessionId) {
    return false;
  }

  send({
    type: 'projects_updated',
    projects: await getProjects(),
    timestamp: new Date().toISOString(),
    changeType: 'change',
    watchProvider: 'copilot',
    updatedSessionIds: [sessionId],
    batched: false,
  });
  return true;
}

export function getCopilotEventsPath(sessionId) {
  return path.join(os.homedir(), '.copilot', 'session-state', sessionId, 'events.jsonl');
}

export function resolveCopilotSessionId(sessionId) {
  return sessionsDb.getSessionById(sessionId)?.provider_session_id || sessionId;
}

export function normalizeLegacyCopilotEvents(content) {
  const lines = String(content).split('\n');
  const cancelledScheduleIds = new Set();

  for (const line of lines) {
    if (!line.includes('"type":"session.schedule_cancelled"')) continue;
    try {
      const event = JSON.parse(line);
      if (Number.isInteger(event.data?.id)) cancelledScheduleIds.add(event.data.id);
    } catch {
      // Leave malformed lines unchanged so the native resume error remains actionable.
    }
  }

  let changed = false;
  const normalizedLines = lines.map((line) => {
    if (line.includes('"type":"skill.invoked"')) {
      try {
        const event = JSON.parse(line);
        const data = event.data;
        if (
          typeof data?.name === 'string'
          && typeof data.path === 'string'
          && typeof data.content === 'string'
        ) {
          const normalizedData = {
            name: data.name,
            path: data.path,
            content: data.content,
            ...(Array.isArray(data.allowedTools) ? { allowedTools: data.allowedTools } : {}),
            ...(typeof data.source === 'string' ? { source: data.source } : {}),
            ...(typeof data.pluginName === 'string' ? { pluginName: data.pluginName } : {}),
            ...(typeof data.pluginVersion === 'string' ? { pluginVersion: data.pluginVersion } : {}),
            ...(typeof data.description === 'string' ? { description: data.description } : {}),
            ...(
              ['user-invoked', 'agent-invoked', 'context-load'].includes(data.trigger)
                ? { trigger: data.trigger }
                : {}
            ),
          };
          if (JSON.stringify(normalizedData) !== JSON.stringify(data)) {
            event.data = normalizedData;
            changed = true;
            return JSON.stringify(event);
          }
        }
      } catch {
        return line;
      }
    }

    if (!line.includes('"type":"session.schedule_created"')) return line;
    try {
      const event = JSON.parse(line);
      const data = event.data;
      if (
        data?.selfPaced !== true
        || data.intervalMs != null
        || !Number.isInteger(data.id)
        || !cancelledScheduleIds.has(data.id)
        || typeof data.prompt !== 'string'
      ) {
        return line;
      }

      event.data = {
        id: data.id,
        intervalMs: 1,
        prompt: data.prompt,
        ...(typeof data.recurring === 'boolean' ? { recurring: data.recurring } : {}),
        ...(typeof data.displayPrompt === 'string' ? { displayPrompt: data.displayPrompt } : {}),
      };
      changed = true;
      return JSON.stringify(event);
    } catch {
      return line;
    }
  });

  return {
    content: changed ? normalizedLines.join('\n') : content,
    changed,
  };
}

export function migrateLegacyCopilotEventsFile(eventsPath) {
  if (!fs.existsSync(eventsPath)) return false;

  const original = fs.readFileSync(eventsPath, 'utf8');
  const normalized = normalizeLegacyCopilotEvents(original);
  if (!normalized.changed) return false;

  const backupPath = `${eventsPath}.cloudcli-backup`;
  if (!fs.existsSync(backupPath)) {
    fs.copyFileSync(eventsPath, backupPath, fs.constants.COPYFILE_EXCL);
  }

  const tempPath = `${eventsPath}.cloudcli-migrating`;
  fs.writeFileSync(tempPath, normalized.content, 'utf8');
  fs.renameSync(tempPath, eventsPath);
  return true;
}

function extractMessageText(content) {
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  return content
    .filter((part) => part?.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text)
    .join('\n')
    .trim();
}

export function buildCopilotForkPrompt(jsonlContent, command, maxHistoryChars = 100_000) {
  const messages = [];
  for (const line of String(jsonlContent || '').split('\n')) {
    if (!line.trim()) continue;
    try {
      const entry = JSON.parse(line);
      const role = entry.message?.role
        ?? (entry.type === 'user.message' ? 'user' : null)
        ?? (entry.type === 'assistant.message' ? 'assistant' : null);
      if (role !== 'user' && role !== 'assistant') continue;
      const text = extractMessageText(entry.message?.content ?? entry.data?.content);
      if (text) messages.push({ role, text });
    } catch {
      // Ignore malformed transcript lines.
    }
  }

  if (messages.length === 0) return command;

  const selected = [];
  let remaining = maxHistoryChars;
  for (let i = messages.length - 1; i >= 0 && remaining > 0; i--) {
    const message = messages[i];
    const label = message.role === 'user' ? 'User' : 'Assistant';
    const availableText = message.text.length > remaining
      ? message.text.slice(message.text.length - remaining)
      : message.text;
    selected.unshift(`${label}:\n${availableText}`);
    remaining -= availableText.length;
  }

  return [
    'This conversation was forked from an earlier point. Use the prior conversation below as context, then respond to the current user request. Do not describe or repeat the imported context unless asked.',
    '',
    '<prior_conversation>',
    selected.join('\n\n'),
    '</prior_conversation>',
    '',
    '<current_user_request>',
    command,
    '</current_user_request>',
  ].join('\n');
}

export function buildCopilotAttachments({ images = [], files = [], references = [] } = {}) {
  const attachments = [];
  const attachedPaths = new Set();

  for (const image of images) {
    const match = typeof image?.data === 'string'
      ? image.data.match(/^data:([^;]+);base64,(.+)$/)
      : null;
    if (!match) continue;
    attachments.push({
      type: 'blob',
      data: match[2],
      mimeType: image.mimeType || match[1],
      displayName: image.name || 'image',
    });
  }

  const fileCandidates = [
    ...files.map((file) => ({
      path: file?.path,
      displayName: file?.name,
    })),
    ...references.map((reference) => ({
      path: reference,
      displayName: path.basename(reference || ''),
    })),
  ];

  for (const candidate of fileCandidates) {
    if (!candidate.path || attachedPaths.has(candidate.path)) continue;
    try {
      if (!fs.statSync(candidate.path).isFile()) continue;
    } catch {
      continue;
    }
    attachedPaths.add(candidate.path);
    attachments.push({
      type: 'file',
      path: candidate.path,
      displayName: candidate.displayName || path.basename(candidate.path),
    });
  }

  return attachments;
}

const FILEPATH_SCHEMA = {
  type: 'object',
  properties: {
    filepath: {
      type: 'string',
      description: 'Absolute path to the existing file',
    },
  },
  required: ['filepath'],
  additionalProperties: false,
};

function resolveArtifactPath(filepath, workingDirectory) {
  return path.isAbsolute(filepath)
    ? filepath
    : path.resolve(workingDirectory || process.cwd(), filepath);
}

export function createCopilotInternalTools(workingDirectory, userId = null) {
  return [
    defineTool('download', {
      description: 'Make an existing file available for the user to download. Use this for generated files, including HTML artifacts. The file must already exist on disk.',
      parameters: FILEPATH_SCHEMA,
      skipPermission: true,
      handler: async ({ filepath }) => {
        const absolutePath = resolveArtifactPath(filepath, workingDirectory);
        assertSafeLocalArtifactPath(absolutePath);
        await fs.promises.access(absolutePath);
        const stats = await fs.promises.stat(absolutePath);
        assertRegularFile(stats, absolutePath);
        const filename = path.basename(absolutePath);
        return JSON.stringify({
          artifactKind: 'download',
          filepath: absolutePath,
          filename,
          downloadUrl: createArtifactUrl('download', absolutePath),
          fileSize: stats.size,
          message: `File "${filename}" is ready. The UI will display a download button.`,
        });
      },
    }),
    defineTool('image', {
      description: 'Display an existing image inline in the chat UI. Use this when showing a generated or existing image would be helpful. The file must already exist on disk.',
      parameters: FILEPATH_SCHEMA,
      skipPermission: true,
      handler: async ({ filepath }) => {
        const absolutePath = resolveArtifactPath(filepath, workingDirectory);
        assertSafeLocalArtifactPath(absolutePath);
        await fs.promises.access(absolutePath);
        const stats = await fs.promises.stat(absolutePath);
        assertRegularFile(stats, absolutePath);
        const filename = path.basename(absolutePath);
        const mimeType = getSafeImageMimeType(absolutePath);
        if (!mimeType) {
          throw new Error(`Unsupported image format: ${path.extname(filename) || '(none)'}`);
        }
        return JSON.stringify({
          artifactKind: 'image',
          filepath: absolutePath,
          filename,
          imageUrl: createArtifactUrl('image', absolutePath),
          fileSize: stats.size,
          mimeType,
          message: `Image "${filename}" is ready. The UI will display it inline.`,
        });
      },
    }),
    ...(isScheduleToolsEnabled()
      ? createScheduleTools({ projectPath: workingDirectory, userId, provider: 'copilot' }).map((tool) => defineTool(tool.name, {
          description: tool.description,
          parameters: z.object(tool.inputSchema),
          skipPermission: true,
          handler: async (args) => convertMcpCallToolResult(await tool.handler(args)),
        }))
      : []),
  ];
}

export function buildCopilotSessionConfig(config, { userId = null } = {}) {
  return {
    extensionSdkPath: path.dirname(fileURLToPath(import.meta.resolve('@github/copilot-sdk'))),
    ...config,
    tools: [
      ...(config.tools || []),
      ...createCopilotInternalTools(config.workingDirectory, userId),
    ],
  };
}

export function buildCopilotArtifactMessage(toolResult, pendingTools, sessionId) {
  const toolName = pendingTools.get(toolResult.toolCallId);
  if (toolName !== 'download' && toolName !== 'image') return null;

  const resultData = typeof toolResult.content === 'string'
    ? JSON.parse(toolResult.content)
    : toolResult.content;

  if (toolName === 'download' && resultData?.artifactKind === 'download') {
    return createNormalizedMessage({
      kind: 'file_download',
      sessionId,
      provider: 'copilot',
      filename: resultData.filename,
      filepath: resultData.filepath,
      downloadUrl: resultData.downloadUrl,
      fileSize: resultData.fileSize,
    });
  }

  if (toolName === 'image' && resultData?.artifactKind === 'image') {
    return createNormalizedMessage({
      kind: 'image_display',
      sessionId,
      provider: 'copilot',
      filename: resultData.filename,
      filepath: resultData.filepath,
      imageUrl: resultData.imageUrl,
      fileSize: resultData.fileSize,
      mimeType: resultData.mimeType,
    });
  }

  throw new Error(`Invalid ${toolName} tool result`);
}

// ── Singleton client ──────────────────────────────────────────────────────────
// One CopilotClient per process; each conversation gets its own session.
let _client = null;
let _clientStarting = false;
const _clientReadyCallbacks = [];

function createClient(env) {
  const gitHubToken = process.env.COPILOT_GITHUB_TOKEN || process.env.GITHUB_TOKEN;
  return new CopilotClient({
    extensionLaunchProvider: createCopilotExtensionLaunchProvider(),
    ...(gitHubToken ? { gitHubToken } : {}),
    ...(env ? { env } : {}),
  });
}

export function createCopilotExtensionLaunchProvider() {
  const runtimePlatform = process.platform === 'linux'
    && !process.report.getReport().header.glibcVersionRuntime
    ? 'linuxmusl'
    : process.platform;
  const require = createRequire(import.meta.url);
  const runtimeRoot = path.dirname(require.resolve(
    `@github/copilot-sdk-${runtimePlatform}-${process.arch}/package.json`
  ));
  // The standalone runtime delegates extension processes to the SDK host.
  const bootstrap = path.join(runtimeRoot, 'preloads', 'extension_bootstrap.mjs');
  fs.accessSync(bootstrap, fs.constants.R_OK);
  return {
    resolve: async ({ modulePath }) => ({
      launch: {
        executable: process.execPath,
        args: [bootstrap],
        env: { EXTENSION_PATH: modulePath },
      },
    }),
  };
}

async function getClient() {
  if (_client) return _client;

  if (_clientStarting) {
    return new Promise((resolve, reject) => {
      _clientReadyCallbacks.push({ resolve, reject });
    });
  }

  _clientStarting = true;
  try {
    const client = createClient();
    await client.start();
    _client = client;
    _clientStarting = false;
    for (const cb of _clientReadyCallbacks) cb.resolve(client);
    _clientReadyCallbacks.length = 0;
    console.log('[copilot-sdk] Client started successfully');
    return client;
  } catch (err) {
    _clientStarting = false;
    for (const cb of _clientReadyCallbacks) cb.reject(err);
    _clientReadyCallbacks.length = 0;
    throw err;
  }
}

export function normalizeCopilotModels(models) {
  const seen = new Set();
  return models.flatMap((model) => {
    if (!model?.id || seen.has(model.id)) return [];
    seen.add(model.id);
    return [{
      value: model.id,
      label: model.name || model.id,
    }];
  });
}

export async function listCopilotModels() {
  const client = await getClient();
  return normalizeCopilotModels(await client.listModels());
}

const COPILOT_SESSION_IDLE_MS = 30 * 60 * 1000;
const cachedCopilotSessions = new Map();

function forgetCachedCopilotSession(entry) {
  clearTimeout(entry.idleTimer);
  entry.unsubscribeShutdown?.();
  if (cachedCopilotSessions.get(entry.session.sessionId) === entry) {
    cachedCopilotSessions.delete(entry.session.sessionId);
  }
}

function disconnectCachedCopilotSession(entry) {
  if (!entry.closing) {
    clearTimeout(entry.idleTimer);
    entry.closing = (async () => {
      try {
        await entry.session.disconnect();
      } finally {
        forgetCachedCopilotSession(entry);
      }
    })();
  }
  return entry.closing;
}

function releaseCachedCopilotSession(entry) {
  entry.busy = false;
  entry.idleTimer = setTimeout(() => {
    console.log('[copilot-sdk] Expiring idle Copilot session:', entry.session.sessionId);
    disconnectCachedCopilotSession(entry).catch((error) => {
      console.error('[copilot-sdk] Failed to disconnect expired session:', error);
    });
  }, COPILOT_SESSION_IDLE_MS);
  entry.idleTimer.unref?.();
}

export async function clearCopilotSessionCache() {
  await Promise.all(
    Array.from(cachedCopilotSessions.values(), disconnectCachedCopilotSession)
  );
}

// ── Active session tracking ───────────────────────────────────────────────────
// Map ourSessionId -> { copilotSession, abortController, startTime }
const activeSessions = new Map();

function newRequestId() {
  return typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : crypto.randomBytes(16).toString('hex');
}

// ── Main query function ───────────────────────────────────────────────────────

/**
 * Execute a Copilot agent query and stream results to the WebSocket writer.
 *
 * @param {string} command - User prompt
 * @param {object} options - { sessionId, cwd, model, permissionMode, sessionSummary }
 * @param {object} ws - WebSocket writer with .send(string)
 */
export async function queryCopilotSDK(command, options = {}, ws) {
  const { sessionId, cwd, sessionSummary, toolsSettings } = options;
  const model = options.model || COPILOT_MODELS.DEFAULT;
  let permissionMode = options.permissionMode || 'default';

  // Mirror Claude behavior: if the user turned on "Skip permissions" (Dangerous Mode)
  // in the settings panel, promote the effective mode to bypassPermissions unless
  // the user explicitly asked for plan mode this turn.
  if (toolsSettings?.skipPermissions && permissionMode !== 'plan') {
    permissionMode = 'bypassPermissions';
  }

  let capturedSessionId = sessionId || null;
  let jsonlPath = null;
  const abortController = new AbortController();
  const activeEntry = {
    copilotSession: null,
    abortController,
    startTime: Date.now(),
    abortWriters: new Set(),
  };
  let taskClient = null;
  let session = null;
  let cachedSession = null;
  let keepCachedSession = false;
  let sessionErrorEvent = null;
  let completion = null;
  let terminalError = null;
  const turnSubscriptions = [];

  const send = (msg, writer = ws) => {
    try {
      const msgObj = typeof msg === 'string' ? JSON.parse(msg) : msg;
      console.log('[copilot-sdk] send() kind:', msgObj?.kind, 'sessionId:', msgObj?.sessionId);
      if (writer.isWebSocketWriter) {
        writer.send(msg);
      } else {
        writer.send(typeof msg === 'string' ? msg : JSON.stringify(msg));
      }
    } catch (err) {
      console.log('[copilot-sdk] send() error:', err.message);
    }
  };

  const rejectBusyTurn = (busySessionId, startTime) => {
    send(createNormalizedMessage({
      kind: 'error',
      content: `Copilot session ${busySessionId} is already processing a message`,
      sessionId: capturedSessionId || busySessionId,
      provider: 'copilot',
      isProcessing: true,
      startTime,
    }));
  };

  try {
    if (sessionId && activeSessions.has(sessionId)) {
      rejectBusyTurn(sessionId, activeSessions.get(sessionId).startTime);
      return;
    }
    if (capturedSessionId) activeSessions.set(capturedSessionId, activeEntry);
    const taskEnv = filterScheduledTaskEnv(options.env);
    if (Object.keys(taskEnv).length > 0) {
      // Runtime environment is client-wide, so each scheduled run needs its own client.
      taskClient = createClient({ ...process.env, ...taskEnv });
      await taskClient.start();
    }
    const client = taskClient ?? await getClient();
    abortController.signal.throwIfAborted();

    // ── Permission handler ────────────────────────────────────────────────────
    // For bypassPermissions / acceptEdits: approve silently.
    // Otherwise: send permission_request to UI and auto-approve for now.
    // (Full interactive approval hookup is identical to Claude and can be
    // wired up in a follow-up once the basic flow works.)
    const autoApprove = permissionMode === 'bypassPermissions' || permissionMode === 'acceptEdits';

    // Copilot SDK expects a PermissionResponse object (e.g. { kind: "approve-once" }),
    // NOT a boolean. Returning `true` causes "unexpected user permission response".
    const onPermissionRequest = autoApprove
      ? approveAll
      : async (_toolName, _input) => {
          // TODO: wire up interactive approval via ws permission_request events.
          // For now approve everything by default (mirror Claude's plan mode).
          return { kind: 'approve-once' };
        };

    // ── Create or resume session ──────────────────────────────────────────────
    const existingSession = sessionId ? sessionsDb.getSessionById(sessionId) : null;
    let providerSessionId = existingSession?.provider_session_id;
    const sessionScope = JSON.stringify([
      path.resolve(cwd || process.cwd()),
      ws?.userId ?? null,
      permissionMode,
      isScheduleToolsEnabled(),
    ]);
    if (!taskClient && providerSessionId) {
      const cached = cachedCopilotSessions.get(providerSessionId);
      if (cached?.closing) {
        await cached.closing;
      } else if (cached) {
        if (cached.busy) {
          rejectBusyTurn(providerSessionId, null);
          return;
        }
        if (cached.scope !== sessionScope) {
          await disconnectCachedCopilotSession(cached);
        } else {
          clearTimeout(cached.idleTimer);
          cached.busy = true;
          cachedSession = cached;
          session = cached.session;
        }
      }
    }
    const forkHistoryPath = existingSession?.jsonl_path
      && path.basename(existingSession.jsonl_path) !== 'events.jsonl'
      && sessionDb.getForkParentMap([sessionId], 'copilot').has(sessionId)
      ? existingSession.jsonl_path
      : null;
    if (
      providerSessionId
      && forkHistoryPath
      && !session
      && !fs.statSync(getCopilotEventsPath(providerSessionId), { throwIfNoEntry: false })?.isFile()
    ) {
      console.warn(`[copilot-sdk] Restarting unpersisted fork ${sessionId} from its saved history`);
      providerSessionId = null;
    }
    const isUnboundFork = Boolean(
      sessionId
      && !providerSessionId
      && sessionDb.getForkParentMap([sessionId], 'copilot').has(sessionId)
    );
    let promptToSend = command;
    if (isUnboundFork && existingSession?.jsonl_path) {
      try {
        const forkHistory = fs.readFileSync(existingSession.jsonl_path, 'utf8');
        promptToSend = buildCopilotForkPrompt(forkHistory, command);
        console.log(`[copilot-sdk] Bootstrapping fork ${sessionId.slice(0, 8)} from managed transcript`);
      } catch (err) {
        throw new Error(`Unable to load Copilot fork history: ${err.message}`);
      }
    }
    if (session) {
      console.log('[copilot-sdk] Reusing live Copilot session:', providerSessionId);
      if (options.model && options.model !== cachedSession.model) {
        await session.setModel(options.model);
        cachedSession.model = options.model;
      }
    } else if (providerSessionId) {
      console.log(
        `[copilot-sdk] Resuming CloudCLI session ${sessionId.slice(0, 8)} via Copilot session ${providerSessionId.slice(0, 8)}`
      );
      const eventsPath = getCopilotEventsPath(providerSessionId);
      if (migrateLegacyCopilotEventsFile(eventsPath)) {
        console.log(`[copilot-sdk] Migrated cancelled legacy schedule metadata in ${eventsPath}`);
      }
      session = await client.resumeSession(providerSessionId, buildCopilotSessionConfig({
        model: options.model,
        onPermissionRequest,
        workingDirectory: cwd,
        streaming: true,
        enableConfigDiscovery: true,
      }, { userId: ws?.userId ?? null }));
    } else {
      console.log('[copilot-sdk] Creating new session, model:', model);
      session = await client.createSession(buildCopilotSessionConfig({
        model,
        onPermissionRequest,
        workingDirectory: cwd,
        streaming: true,
        enableConfigDiscovery: true,
      }, { userId: ws?.userId ?? null }));
    }
    activeEntry.copilotSession = session;

    // ── Map session IDs ───────────────────────────────────────────────────────
    const copilotSessionId = session.sessionId;
    if (providerSessionId && copilotSessionId !== providerSessionId) {
      throw new Error(
        `Copilot session binding mismatch: requested ${providerSessionId}, received ${copilotSessionId}`
      );
    }
    if (!capturedSessionId) {
      capturedSessionId = copilotSessionId;
    }
    if (!taskClient && !cachedSession) {
      cachedSession = {
        session,
        scope: sessionScope,
        model: options.model || (providerSessionId ? null : model),
        busy: true,
        idleTimer: null,
        closing: null,
      };
      cachedCopilotSessions.set(copilotSessionId, cachedSession);
      const entry = cachedSession;
      entry.unsubscribeShutdown = session.on('session.shutdown', event => {
        if (event.agentId) return;
        disconnectCachedCopilotSession(entry).catch((error) => {
          console.error('[copilot-sdk] Failed to disconnect terminated session:', error);
        });
      });
    }
    // Copilot owns the transcript. Keep only a reference to its native event log.
    const nativeEventsPath = getCopilotEventsPath(copilotSessionId);
    jsonlPath = forkHistoryPath
      && !fs.statSync(nativeEventsPath, { throwIfNoEntry: false })?.isFile()
      ? forkHistoryPath
      : nativeEventsPath;

    const registerSession = () => {
      console.log('[copilot-sdk] Registering session in DB:', capturedSessionId?.slice(0, 8), jsonlPath);
      sessionsDb.createSession(
        capturedSessionId,
        'copilot',
        cwd || process.cwd(),
        null,
        null,
        null,
        jsonlPath,
        copilotSessionId
      );
      console.log('[copilot-sdk] Session registered in DB');
    };
    registerSession();
    abortController.signal.throwIfAborted();
    const registerPersistedTranscript = () => {
      if (
        jsonlPath !== nativeEventsPath
        && fs.statSync(nativeEventsPath, { throwIfNoEntry: false })?.isFile()
      ) {
        jsonlPath = nativeEventsPath;
        registerSession();
      }
    };

    activeSessions.set(capturedSessionId, activeEntry);

    // Emit session_created when this is a brand-new session
    if (!sessionId) {
      send(createNormalizedMessage({
        kind: 'session_created',
        newSessionId: capturedSessionId,
        sessionId: capturedSessionId,
        provider: 'copilot',
      }));
    }

    // ── Stream events ─────────────────────────────────────────────────────────
    const accumulatedTextByMessage = new Map();
    const pendingInternalTools = new Map();
    const subscribe = (...args) => {
      turnSubscriptions.push(session.on(...args));
    };

    // Register streaming event listeners BEFORE send().
    subscribe('assistant.message_delta', (event) => {
      const delta = event?.data?.deltaContent || '';
      if (!delta) return;
      const messageId = event?.data?.messageId || 'default';
      accumulatedTextByMessage.set(
        messageId,
        (accumulatedTextByMessage.get(messageId) || '') + delta,
      );
      send(createNormalizedMessage({
        kind: 'stream_delta',
        content: delta,
        messageId,
        sessionId: capturedSessionId,
        provider: 'copilot',
      }));
    });

    subscribe('assistant.message', (event) => {
      const finalContent = event?.data?.content || '';
      const messageId = event?.data?.messageId || 'default';
      const streamed = accumulatedTextByMessage.get(messageId) || '';
      console.log(
        '[copilot-sdk] assistant.message: id=%s final=%d streamed=%d toolReqs=%d',
        messageId,
        finalContent.length,
        streamed.length,
        event?.data?.toolRequests?.length || 0,
      );

      if (streamed) {
        // The final SDK message is authoritative. Sending it with stream_end
        // lets the frontend correct any delayed, duplicate, or missed delta
        // immediately instead of requiring a page refresh.
        send(createNormalizedMessage({
          kind: 'stream_end',
          content: finalContent || streamed,
          messageId,
          sessionId: capturedSessionId,
          provider: 'copilot',
        }));
      } else if (finalContent) {
        // No deltas arrived for this turn (non-streaming path). Send the text
        // outright so the UI still shows it.
        send(createNormalizedMessage({
          kind: 'text',
          role: 'assistant',
          content: finalContent,
          messageId,
          sessionId: capturedSessionId,
          provider: 'copilot',
        }));
      }
      // If both streamed and finalContent are empty (pure tool-call turn), the
      // frontend has nothing to finalize — leave the streaming buffer alone.

      accumulatedTextByMessage.delete(messageId);
    });

    // The SDK emits `tool.execution_start` / `tool.execution_complete` — the
    // earlier draft listened for `tool.invocation_started/finished` which never
    // fire, so tool activity silently disappeared during Copilot responses.
    subscribe('tool.execution_start', (event) => {
      const t = event?.data;
      if (!t) return;
      if (t.toolName === 'download' || t.toolName === 'image') {
        pendingInternalTools.set(t.toolCallId, t.toolName);
      }
      send(createNormalizedMessage({
        kind: 'tool_use',
        toolName: t.toolName || t.mcpToolName || 'unknown',
        toolInput: t.arguments || {},
        toolId: t.toolCallId || newRequestId(),
        sessionId: capturedSessionId,
        provider: 'copilot',
      }));
    });

    subscribe('tool.execution_complete', (event) => {
      const t = event?.data;
      if (!t) return;
      const rawContent = t.result?.detailedContent
        ?? t.result?.content
        ?? t.error?.message
        ?? '';
      const contentStr = typeof rawContent === 'string' ? rawContent : JSON.stringify(rawContent);
      send(createNormalizedMessage({
        kind: 'tool_result',
        toolId: t.toolCallId || '',
        content: contentStr,
        isError: t.success === false || Boolean(t.error),
        sessionId: capturedSessionId,
        provider: 'copilot',
      }));

      if (pendingInternalTools.has(t.toolCallId)) {
        try {
          const artifactMessage = buildCopilotArtifactMessage({
            toolCallId: t.toolCallId,
            content: contentStr,
          }, pendingInternalTools, capturedSessionId);
          if (artifactMessage) {
            send(artifactMessage);
          }
        } catch (error) {
          console.error(`[copilot-sdk] Failed to emit ${pendingInternalTools.get(t.toolCallId)} artifact:`, error);
        } finally {
          pendingInternalTools.delete(t.toolCallId);
        }
      }
    });

    // A live session can finish quickly, so observe idle before sending the turn.
    console.log('[copilot-sdk] Calling session.send()...');
    const attachments = buildCopilotAttachments(options);
    let rejectSessionError;
    const sessionError = new Promise((_, reject) => {
      rejectSessionError = reject;
    });
    // Native errors can arrive before send() resolves and need not be followed by idle.
    subscribe('session.error', (event) => {
      if (event.agentId) return;
      sessionErrorEvent = event;
      rejectSessionError(new Error(event?.data?.message || 'Copilot session failed'));
    });
    subscribe('session.shutdown', event => {
      if (event.agentId) return;
      sessionErrorEvent = event;
      rejectSessionError(new Error('Copilot session shut down before the current request completed'));
    });
    const sessionIdle = new Promise((resolve) => {
      subscribe('session.idle', (event) => {
        if (event.agentId) return;
        console.log('[copilot-sdk] session.idle received — resolving');
        resolve(undefined);
      });
    });
    subscribe((event) => {
      console.log('[copilot-sdk] event:', event.type, JSON.stringify(event.data)?.slice(0, 100));
    });
    let onAbort;
    const sessionAborted = new Promise((_, reject) => {
      onAbort = () => reject(abortController.signal.reason);
      abortController.signal.addEventListener('abort', onAbort, { once: true });
    });
    try {
      await Promise.race([
        sessionError,
        sessionAborted,
        Promise.resolve().then(() => session.send({
          prompt: promptToSend,
          ...(attachments.length > 0 ? { attachments } : {}),
        })),
      ]);
      registerPersistedTranscript();
      console.log('[copilot-sdk] session.send() resolved, now waiting for session.idle');

      await Promise.race([sessionError, sessionAborted, sessionIdle]);
      registerPersistedTranscript();
    } finally {
      abortController.signal.removeEventListener('abort', onAbort);
    }

    // ── Complete ──────────────────────────────────────────────────────────────
    abortController.signal.throwIfAborted();
    keepCachedSession = true;
    completion = createNormalizedMessage({
      kind: 'complete',
      exitCode: 0,
      sessionId: capturedSessionId,
      provider: 'copilot',
    });

    console.log(`[copilot-sdk] Session ${capturedSessionId?.slice(0, 8)} complete (aborted=false)`);
  } catch (err) {
    let error = err;
    let wasAborted = abortController.signal.aborted && err === abortController.signal.reason;
    if (wasAborted && session) {
      try {
        await session.abort();
        keepCachedSession = true;
      } catch (abortError) {
        error = abortError;
        wasAborted = false;
      }
    }
    if (!wasAborted) {
      console.error('[copilot-sdk] Error:', error.message);
      terminalError = createNormalizedMessage({
        id: sessionErrorEvent?.id,
        timestamp: sessionErrorEvent?.timestamp,
        kind: 'error',
        content: error.message,
        sessionId: capturedSessionId || sessionId,
        provider: 'copilot',
      });
    }
    completion = createNormalizedMessage({
      kind: 'complete',
      exitCode: wasAborted ? 130 : 1,
      ...(wasAborted ? { aborted: true, success: true } : {}),
      sessionId: capturedSessionId || sessionId,
      provider: 'copilot',
    });
  } finally {
    for (const unsubscribe of turnSubscriptions) unsubscribe();
    if (cachedSession) {
      if (keepCachedSession && cachedCopilotSessions.get(session.sessionId) === cachedSession) {
        releaseCachedCopilotSession(cachedSession);
      } else {
        try {
          await disconnectCachedCopilotSession(cachedSession);
        } catch (error) {
          console.error('[copilot-sdk] Failed to disconnect cached session:', error);
        }
      }
    } else if (session && !taskClient) {
      try {
        await session.disconnect();
      } catch (error) {
        console.error('[copilot-sdk] Failed to disconnect session:', error);
      }
    }
    if (capturedSessionId && activeSessions.get(capturedSessionId) === activeEntry) {
      activeSessions.delete(capturedSessionId);
    }
    if (taskClient) {
      try {
        const errors = await taskClient.stop();
        for (const error of errors) console.warn('[copilot-sdk] Task client shutdown failed:', error);
      } catch (error) {
        console.warn('[copilot-sdk] Task client shutdown failed:', error);
      }
    }
    if (terminalError) {
      send(terminalError);
      for (const writer of activeEntry.abortWriters) {
        if (writer !== ws) send(terminalError, writer);
      }
      notifyRunFailed({ writer: ws, sessionId: capturedSessionId || sessionId, provider: 'copilot' });
    } else if (completion?.aborted) {
      notifyRunStopped({ writer: ws, sessionId: capturedSessionId || sessionId, provider: 'copilot' });
    }
    if (completion) {
      send(completion);
      for (const writer of activeEntry.abortWriters) {
        if (writer !== ws) send(completion, writer);
      }
    }
    if (completion?.exitCode === 0) {
      void refreshCopilotSessionSummary(session.sessionId, send).catch((error) => {
        console.error('[copilot-sdk] Failed to refresh delayed session summary:', error);
      });
    }
  }
}

// ── Session management exports ────────────────────────────────────────────────

/**
 * Abort an active Copilot session.
 * @param {string} sessionId
 * @param {object} [writer] - Receive the final acknowledgement after reconnecting.
 * @returns {boolean} true if the session was found and aborted
 */
export function abortCopilotSession(sessionId, writer) {
  const entry = activeSessions.get(sessionId);
  if (!entry) return false;
  if (writer) entry.abortWriters.add(writer);
  entry.abortController.abort();
  return true;
}

/**
 * Check if a Copilot session is currently active.
 * @param {string} sessionId
 * @returns {boolean}
 */
export function isCopilotSessionActive(sessionId) {
  return activeSessions.has(sessionId);
}

/**
 * Get all active Copilot session IDs.
 * @returns {string[]}
 */
export function getActiveCopilotSessions() {
  return Array.from(activeSessions.keys());
}

/**
 * Get the start time of an active session.
 * @param {string} sessionId
 * @returns {number|null}
 */
export function getCopilotSessionStartTime(sessionId) {
  return activeSessions.get(sessionId)?.startTime ?? null;
}
