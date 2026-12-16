import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CopilotClient } from '@github/copilot-sdk';
import { sessionsDb } from './database/db.js';
import { scheduledTasksDb } from './modules/database/index.js';
import { SCHEDULE_TOOL_NAMES } from './scheduled-tasks/tools.js';

const summaryRefreshMocks = vi.hoisted(() => ({
  waitForCopilotSessionSummary: vi.fn(),
  getProjects: vi.fn(),
}));

vi.mock('./modules/providers/list/copilot/copilot-session-synchronizer.provider.js', () => ({
  waitForCopilotSessionSummary: summaryRefreshMocks.waitForCopilotSessionSummary,
}));

vi.mock('./projects.js', () => ({
  getProjects: summaryRefreshMocks.getProjects,
}));

import * as copilotSdk from './copilot-sdk.js';

const {
  buildCopilotAttachments,
  buildCopilotForkPrompt,
  getCopilotEventsPath,
  normalizeCopilotModels,
  queryCopilotSDK,
} = copilotSdk;

const tempPaths = [];

afterEach(async () => {
  await copilotSdk.clearCopilotSessionCache();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  for (const tempPath of tempPaths.splice(0)) {
    fs.rmSync(tempPath, { recursive: true, force: true });
  }
});

describe('normalizeCopilotModels', () => {
  it('maps SDK model metadata to unique selector options', () => {
    expect(normalizeCopilotModels([
      { id: 'gpt-5.5', name: 'GPT-5.5' },
      { id: 'gpt-5.5', name: 'Duplicate' },
      { id: 'claude-sonnet-4.6', name: '' },
      { name: 'Missing ID' },
    ])).toEqual([
      { value: 'gpt-5.5', label: 'GPT-5.5' },
      { value: 'claude-sonnet-4.6', label: 'claude-sonnet-4.6' },
    ]);
  });

  describe('refreshCopilotSessionSummary', () => {
    it('broadcasts updated projects after the completed session gets a native summary', async () => {
      summaryRefreshMocks.waitForCopilotSessionSummary.mockResolvedValue('cloud-session');
      summaryRefreshMocks.getProjects.mockResolvedValue([{ path: 'C:\\repo' }]);
      const messages = [];

      const refreshed = await copilotSdk.refreshCopilotSessionSummary(
        'native-session',
        (message) => messages.push(message)
      );

      expect(refreshed).toBe(true);
      expect(messages).toEqual([{
        type: 'projects_updated',
        projects: [{ path: 'C:\\repo' }],
        timestamp: expect.any(String),
        changeType: 'change',
        watchProvider: 'copilot',
        updatedSessionIds: ['cloud-session'],
        batched: false,
      }]);
    });
  });
});

describe('resolveCopilotSessionId', () => {
  it('uses the native provider session ID for a managed Copilot session', () => {
    vi.spyOn(sessionsDb, 'getSessionById').mockReturnValue({
      session_id: 'managed-session',
      provider: 'copilot',
      provider_session_id: 'native-session',
    });

    expect(copilotSdk.resolveCopilotSessionId('managed-session')).toBe('native-session');
  });

  it('keeps the requested session ID when no native mapping exists', () => {
    vi.spyOn(sessionsDb, 'getSessionById').mockReturnValue(null);

    expect(copilotSdk.resolveCopilotSessionId('unmapped-session')).toBe('unmapped-session');
  });
});

describe('normalizeLegacyCopilotEvents', () => {
  it('normalizes a cancelled self-paced schedule for current resume validation', () => {
    const content = [
      JSON.stringify({
        type: 'session.schedule_created',
        data: {
          id: 1,
          prompt: 'Continue later',
          recurring: true,
          displayPrompt: 'Continue later',
          selfPaced: true,
          origin: 'user',
        },
        id: 'created',
        timestamp: '2026-09-30T03:25:46.010Z',
        parentId: 'previous',
      }),
      JSON.stringify({
        type: 'session.schedule_cancelled',
        data: { id: 1 },
        id: 'cancelled',
        timestamp: '2026-09-30T05:18:19.476Z',
        parentId: 'created',
      }),
    ].join('\n');

    const result = copilotSdk.normalizeLegacyCopilotEvents(content);
    const migrated = JSON.parse(result.content.split('\n')[0]);

    expect(result.changed).toBe(true);
    expect(migrated.data).toEqual({
      id: 1,
      intervalMs: 1,
      prompt: 'Continue later',
      recurring: true,
      displayPrompt: 'Continue later',
    });
  });

  it('does not change an active self-paced schedule', () => {
    const content = JSON.stringify({
      type: 'session.schedule_created',
      data: {
        id: 1,
        prompt: 'Continue later',
        recurring: true,
        selfPaced: true,
        origin: 'user',
      },
    });

    expect(copilotSdk.normalizeLegacyCopilotEvents(content)).toEqual({
      content,
      changed: false,
    });
  });

  it('removes legacy nullable and unsupported skill metadata', () => {
    const content = JSON.stringify({
      type: 'skill.invoked',
      data: {
        name: 'web-search',
        path: 'C:\\skills\\web-search\\SKILL.md',
        content: '# Web Search',
        allowedTools: [],
        source: 'personal-copilot',
        pluginName: null,
        pluginVersion: null,
        description: 'Search the web',
        trigger: 'agent-invoked',
        model: 'gpt-5.6-sol',
        invokedAtTurn: 42,
      },
    });

    const result = copilotSdk.normalizeLegacyCopilotEvents(content);

    expect(result.changed).toBe(true);
    expect(JSON.parse(result.content).data).toEqual({
      name: 'web-search',
      path: 'C:\\skills\\web-search\\SKILL.md',
      content: '# Web Search',
      allowedTools: [],
      source: 'personal-copilot',
      description: 'Search the web',
      trigger: 'agent-invoked',
    });
  });

  it('backs up and migrates a legacy events file before resume', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'copilot-legacy-events-'));
    tempPaths.push(tempDir);
    const eventsPath = path.join(tempDir, 'events.jsonl');
    const content = [
      JSON.stringify({
        type: 'session.schedule_created',
        data: { id: 1, prompt: 'Continue later', selfPaced: true, origin: 'user' },
      }),
      JSON.stringify({ type: 'session.schedule_cancelled', data: { id: 1 } }),
    ].join('\n');
    fs.writeFileSync(eventsPath, content, 'utf8');

    const changed = copilotSdk.migrateLegacyCopilotEventsFile(eventsPath);

    expect(changed).toBe(true);
    expect(fs.readFileSync(`${eventsPath}.cloudcli-backup`, 'utf8')).toBe(content);
    expect(JSON.parse(fs.readFileSync(eventsPath, 'utf8').split('\n')[0]).data).toEqual({
      id: 1,
      intervalMs: 1,
      prompt: 'Continue later',
    });
  });
});

describe('buildCopilotForkPrompt', () => {
  it('imports forked user and assistant history before the current request', () => {
    const history = [
      JSON.stringify({
        type: 'user',
        message: { role: 'user', content: [{ type: 'text', text: 'Inspect the histogram sender.' }] },
      }),
      JSON.stringify({
        type: 'assistant',
        message: { role: 'assistant', content: [{ type: 'text', text: 'The sender is in metrics.cc.' }] },
      }),
    ].join('\n');

    const prompt = buildCopilotForkPrompt(history, 'Now compare its send frequency.');

    expect(prompt).toContain('User:\nInspect the histogram sender.');
    expect(prompt).toContain('Assistant:\nThe sender is in metrics.cc.');
    expect(prompt).toContain('<current_user_request>\nNow compare its send frequency.');
  });

  it('returns the original command when the fork has no usable history', () => {
    expect(buildCopilotForkPrompt('{"type":"progress"}', 'Continue')).toBe('Continue');
  });

  it('imports native Copilot event history', () => {
    const history = [
      JSON.stringify({
        type: 'user.message',
        data: { content: 'Inspect the native Copilot session.' },
      }),
      JSON.stringify({
        type: 'assistant.message',
        data: { content: 'The session is stored under .copilot.' },
      }),
    ].join('\n');

    const prompt = buildCopilotForkPrompt(history, 'Continue.');

    expect(prompt).toContain('User:\nInspect the native Copilot session.');
    expect(prompt).toContain('Assistant:\nThe session is stored under .copilot.');
  });

  it('keeps the newest history when the bootstrap size is capped', () => {
    const history = [
      JSON.stringify({ message: { role: 'user', content: 'old context' } }),
      JSON.stringify({ message: { role: 'assistant', content: 'new context' } }),
    ].join('\n');

    const prompt = buildCopilotForkPrompt(history, 'Continue', 11);

    expect(prompt).not.toContain('old context');
    expect(prompt).toContain('new context');
  });
});

describe('getCopilotEventsPath', () => {
  it('uses the native Copilot session-state directory', () => {
    const eventsPath = getCopilotEventsPath('native-session');

    expect(eventsPath).toBe(
      path.join(os.homedir(), '.copilot', 'session-state', 'native-session', 'events.jsonl')
    );
    expect(eventsPath).not.toContain(`${path.sep}.claude${path.sep}`);
  });
});

describe('queryCopilotSDK native persistence', () => {
  it.each([
    { resume: false, model: undefined },
    { resume: false, model: 'gemini-4-neon' },
    { resume: true, model: undefined },
    { resume: true, model: 'gpt-5.5' },
    { resume: true, model: 'gemini-4-neon' },
  ])('registers native events, selected model and user-scoped tools (resume=$resume, model=$model)', async ({ resume, model }) => {
    vi.stubEnv('SCHEDULED_TASKS_TOOLS', '1');
    const sessionId = `native-${Date.now()}`;
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'copilot-native-session-'));
    tempPaths.push(cwd);
    const encodedCwd = path.resolve(cwd)
      .toLowerCase()
      .replace(/[^a-zA-Z0-9]/g, '-');
    const legacyClaudePath = path.join(
      os.homedir(),
      '.claude',
      'projects',
      encodedCwd,
      `${sessionId}.jsonl`
    );
    const eventHandlers = new Map();
    const fakeSession = {
      sessionId,
      on: vi.fn((eventNameOrHandler, handler) => {
        if (typeof eventNameOrHandler === 'function') {
          return () => {};
        }
        eventHandlers.set(eventNameOrHandler, handler);
        return () => eventHandlers.delete(eventNameOrHandler);
      }),
      send: vi.fn(async () => {
        setTimeout(() => eventHandlers.get('session.idle')?.({
          type: 'session.idle',
          data: {},
        }), 0);
      }),
      disconnect: vi.fn().mockResolvedValue(undefined),
    };

    const startClient = vi.spyOn(CopilotClient.prototype, 'start').mockResolvedValue(undefined);
    const stopClient = vi.spyOn(CopilotClient.prototype, 'stop').mockResolvedValue([]);
    const openSession = vi.spyOn(CopilotClient.prototype, resume ? 'resumeSession' : 'createSession')
      .mockResolvedValue(fakeSession);
    vi.spyOn(sessionsDb, 'getSessionById').mockReturnValue(
      resume ? { session_id: sessionId, provider_session_id: sessionId } : null
    );
    const createSessionSpy = vi.spyOn(sessionsDb, 'createSession').mockReturnValue(sessionId);
    const writer = { send: vi.fn(), userId: 7 };

    await queryCopilotSDK(
      'Use the native Copilot session.',
      {
        cwd,
        model,
        ...(resume ? { sessionId } : {}),
        env: { SCHEDULED_TASK_ID: 'copilot-task', PATH: 'not-allowed' },
      },
      writer
    );

    expect(createSessionSpy).toHaveBeenCalledWith(
      sessionId,
      'copilot',
      cwd,
      null,
      null,
      null,
      path.join(os.homedir(), '.copilot', 'session-state', sessionId, 'events.jsonl'),
      sessionId
    );
    expect(fs.existsSync(legacyClaudePath)).toBe(false);
    expect(startClient.mock.contexts[0].resolvedEnv).toMatchObject({
      SCHEDULED_TASK_ID: 'copilot-task',
      PATH: process.env.PATH,
    });
    expect(process.env.SCHEDULED_TASK_ID).not.toBe('copilot-task');
    expect(stopClient).toHaveBeenCalledOnce();
    const config = openSession.mock.calls[0][resume ? 1 : 0];
    expect(config.model).toBe(resume ? model : model || 'gpt-5.5');
    if (resume) {
      expect(openSession.mock.calls[0][0]).toBe(sessionId);
    }
    const createTool = config.tools.find((tool) => tool.name === 'schedule_create');
    expect(createTool).toBeDefined();
    vi.stubEnv('SCHEDULED_TASKS_WORKSPACE', '0');
    const persistTask = vi.spyOn(scheduledTasksDb, 'createTask').mockImplementation((input) => ({
      id: 'copilot-created-task',
      ...input,
    }));

    const result = await createTool.handler({
      title: 'Copilot reminder',
      prompt: 'Summarize changes',
      every_seconds: 300,
    });

    expect(JSON.parse(result.textResultForLlm)).toMatchObject({
      id: 'copilot-created-task',
      projectPath: cwd,
      provider: 'copilot',
    });
    expect(persistTask).toHaveBeenCalledWith(expect.objectContaining({
      userId: 7,
      projectPath: cwd,
    }));
  });
});

describe('queryCopilotSDK live session cache', () => {
  const idleMs = 30 * 60 * 1000;

  function makeSession() {
    const listeners = new Map();
    const emit = (type, data = {}, extra = {}) => {
      const event = { type, data, ...extra };
      for (const listener of [...(listeners.get(type) || [])]) listener(event);
      for (const listener of [...(listeners.get('*') || [])]) listener(event);
    };
    const session = {
      sessionId: 'native-cached-session',
      on: (type, handler) => {
        const key = typeof type === 'function' ? '*' : type;
        const callback = typeof type === 'function' ? type : handler;
        if (!listeners.has(key)) listeners.set(key, new Set());
        listeners.get(key).add(callback);
        return () => listeners.get(key).delete(callback);
      },
      send: vi.fn(async () => {
        emit('assistant.message_delta', { messageId: 'reply', deltaContent: 'Hello' });
        emit('assistant.message', { messageId: 'reply', content: 'Hello' });
        emit('session.idle');
      }),
      abort: vi.fn().mockResolvedValue(undefined),
      setModel: vi.fn().mockResolvedValue(undefined),
      disconnect: vi.fn().mockResolvedValue(undefined),
    };
    return { session, emit };
  }

  function setup() {
    const fixture = makeSession();
    vi.spyOn(CopilotClient.prototype, 'start').mockResolvedValue(undefined);
    vi.spyOn(CopilotClient.prototype, 'stop').mockResolvedValue([]);
    const create = vi.spyOn(CopilotClient.prototype, 'createSession').mockResolvedValue(fixture.session);
    const resume = vi.spyOn(CopilotClient.prototype, 'resumeSession').mockResolvedValue(fixture.session);
    vi.spyOn(sessionsDb, 'getSessionById').mockReturnValue({
      session_id: 'managed-cached-session',
      provider_session_id: fixture.session.sessionId,
    });
    vi.spyOn(sessionsDb, 'createSession').mockReturnValue('managed-cached-session');
    summaryRefreshMocks.waitForCopilotSessionSummary.mockResolvedValue(null);
    const writer = () => ({ send: vi.fn(), isWebSocketWriter: true, userId: 7 });
    const options = {
      sessionId: 'managed-cached-session',
      cwd: os.tmpdir(),
      model: 'gpt-5.5',
    };
    return { ...fixture, create, resume, writer, options };
  }

  it.each([false, true])('reuses the actual session across turns without retaining the old writer (resume=%s)', async (resumeExisting) => {
    const fixture = setup();
    const firstWriter = fixture.writer();
    const secondWriter = fixture.writer();
    const firstOptions = { ...fixture.options, sessionId: resumeExisting ? fixture.options.sessionId : undefined };
    const nextOptions = {
      ...fixture.options,
      sessionId: resumeExisting ? fixture.options.sessionId : fixture.session.sessionId,
    };

    await queryCopilotSDK('First turn.', firstOptions, firstWriter);
    expect(copilotSdk.isCopilotSessionActive(nextOptions.sessionId)).toBe(false);
    expect(fixture.session.disconnect).not.toHaveBeenCalled();
    const firstMessageCount = firstWriter.send.mock.calls.length;

    await queryCopilotSDK('Second turn.', nextOptions, secondWriter);

    expect(fixture.create).toHaveBeenCalledTimes(resumeExisting ? 0 : 1);
    expect(fixture.resume).toHaveBeenCalledTimes(resumeExisting ? 1 : 0);
    expect(fixture.session.send).toHaveBeenCalledTimes(2);
    expect(firstWriter.send).toHaveBeenCalledTimes(firstMessageCount);
    expect(secondWriter.send).toHaveBeenCalledWith(expect.objectContaining({
      kind: 'stream_delta', content: 'Hello', sessionId: nextOptions.sessionId,
    }));
    expect(secondWriter.send.mock.calls.filter(([frame]) => frame.kind === 'stream_delta')).toHaveLength(1);
    expect(copilotSdk.isCopilotSessionActive(nextOptions.sessionId)).toBe(false);
  });

  it('switches the cached session model without resuming or resetting an unspecified model', async () => {
    const fixture = setup();
    await queryCopilotSDK('First turn.', fixture.options, fixture.writer());
    await queryCopilotSDK('Switch model.', { ...fixture.options, model: 'gemini-4-neon' }, fixture.writer());
    await queryCopilotSDK('Keep model.', { ...fixture.options, model: undefined }, fixture.writer());

    expect(fixture.resume).toHaveBeenCalledOnce();
    expect(fixture.session.setModel).toHaveBeenCalledExactlyOnceWith('gemini-4-neon');
    expect(fixture.session.setModel.mock.invocationCallOrder[0])
      .toBeLessThan(fixture.session.send.mock.invocationCallOrder[1]);
  });

  it('expires and disconnects after 30 idle minutes, resetting expiry after each completed turn', async () => {
    vi.useFakeTimers();
    const fixture = setup();
    await queryCopilotSDK('First turn.', fixture.options, fixture.writer());
    await vi.advanceTimersByTimeAsync(idleMs - 1);
    expect(fixture.session.disconnect).not.toHaveBeenCalled();

    await queryCopilotSDK('Refresh idle expiry.', fixture.options, fixture.writer());
    await vi.advanceTimersByTimeAsync(idleMs - 1);
    expect(fixture.session.disconnect).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(fixture.session.disconnect).toHaveBeenCalledOnce();

    const replacement = makeSession();
    fixture.resume.mockResolvedValue(replacement.session);
    await queryCopilotSDK('Resume after expiry.', fixture.options, fixture.writer());
    expect(fixture.resume).toHaveBeenCalledTimes(2);
    expect(replacement.session.send).toHaveBeenCalledOnce();
  });

  it('does not expire a busy session and starts the idle timeout only after the turn completes', async () => {
    vi.useFakeTimers();
    const fixture = setup();
    await queryCopilotSDK('First turn.', fixture.options, fixture.writer());
    let markSent;
    const sent = new Promise((resolve) => { markSent = resolve; });
    fixture.session.send.mockImplementationOnce(async () => { markSent(); });
    const query = queryCopilotSDK('Long running turn.', fixture.options, fixture.writer());
    await sent;

    await vi.advanceTimersByTimeAsync(idleMs * 2);
    expect(fixture.session.disconnect).not.toHaveBeenCalled();
    expect(copilotSdk.isCopilotSessionActive(fixture.options.sessionId)).toBe(true);
    fixture.emit('session.idle');
    await query;
    await vi.advanceTimersByTimeAsync(idleMs);
    expect(fixture.session.disconnect).toHaveBeenCalledOnce();
  });

  it('waits for an expired connection to detach before resuming the same native session', async () => {
    vi.useFakeTimers();
    const fixture = setup();
    await queryCopilotSDK('First turn.', fixture.options, fixture.writer());
    let finishDisconnect;
    fixture.session.disconnect.mockImplementationOnce(() => new Promise((resolve) => {
      finishDisconnect = resolve;
    }));
    await vi.advanceTimersByTimeAsync(idleMs);
    const replacement = makeSession();
    fixture.resume.mockResolvedValue(replacement.session);

    const query = queryCopilotSDK('Resume after expiry.', fixture.options, fixture.writer());
    await vi.advanceTimersByTimeAsync(0);
    expect(fixture.resume).toHaveBeenCalledOnce();

    finishDisconnect();
    await query;
    expect(fixture.resume).toHaveBeenCalledTimes(2);
    expect(replacement.session.send).toHaveBeenCalledOnce();
  });

  it.each(['error', 'shutdown'])('discards an unusable cached connection after %s', async (outcome) => {
    const fixture = setup();
    await queryCopilotSDK('First turn.', fixture.options, fixture.writer());
    const writer = fixture.writer();
    if (outcome === 'shutdown') {
      fixture.emit('session.shutdown');
    } else {
      fixture.session.send.mockRejectedValueOnce(new Error('Connection lost'));
      await queryCopilotSDK('Failing turn.', fixture.options, writer);
      expect(writer.send).toHaveBeenCalledWith(expect.objectContaining({ kind: 'error', content: 'Connection lost' }));
    }

    const replacement = makeSession();
    fixture.resume.mockResolvedValue(replacement.session);
    await queryCopilotSDK('Try again.', fixture.options, fixture.writer());

    expect(fixture.session.disconnect).toHaveBeenCalledOnce();
    expect(fixture.resume).toHaveBeenCalledTimes(2);
    expect(replacement.session.send).toHaveBeenCalledOnce();
  });

  it.each([false, true])('aborts only the current turn and reuses the connection after acknowledgement (send pending=%s)', async (sendPending) => {
    vi.useFakeTimers();
    const fixture = setup();
    await queryCopilotSDK('First turn.', fixture.options, fixture.writer());
    const writer = fixture.writer();
    let markSent;
    const sent = new Promise((resolve) => { markSent = resolve; });
    fixture.session.send.mockImplementationOnce(() => {
      markSent();
      return sendPending ? new Promise(() => {}) : Promise.resolve();
    });
    let finishAbort;
    fixture.session.abort.mockImplementationOnce(() => new Promise((resolve) => {
      finishAbort = resolve;
    }));

    const query = queryCopilotSDK('Cancelled turn.', fixture.options, writer);
    await sent;
    expect(copilotSdk.abortCopilotSession(fixture.options.sessionId)).toBe(true);
    await vi.advanceTimersByTimeAsync(0);

    expect(fixture.session.abort).toHaveBeenCalledOnce();
    expect(copilotSdk.isCopilotSessionActive(fixture.options.sessionId)).toBe(true);
    expect(fixture.session.disconnect).not.toHaveBeenCalled();

    finishAbort();
    await query;
    expect(writer.send).toHaveBeenCalledWith(expect.objectContaining({ kind: 'complete', exitCode: 130 }));
    expect(writer.send.mock.calls.filter(([frame]) => frame.kind === 'error')).toEqual([]);
    expect(copilotSdk.isCopilotSessionActive(fixture.options.sessionId)).toBe(false);
    const cancelledMessageCount = writer.send.mock.calls.length;

    await queryCopilotSDK('Continue after cancellation.', fixture.options, fixture.writer());

    expect(fixture.resume).toHaveBeenCalledOnce();
    expect(fixture.session.send).toHaveBeenCalledTimes(3);
    expect(fixture.session.disconnect).not.toHaveBeenCalled();
    expect(writer.send).toHaveBeenCalledTimes(cancelledMessageCount);
    await vi.advanceTimersByTimeAsync(idleMs);
    expect(fixture.session.disconnect).toHaveBeenCalledOnce();
  });

  it.each(['create', 'resume'])('keeps a connection cancelled during %s without sending the cancelled prompt', async (stage) => {
    const fixture = setup();
    if (stage === 'create') {
      vi.mocked(sessionsDb.getSessionById).mockReturnValueOnce(null);
    }
    let finishSetup;
    let markStarting;
    const starting = new Promise((resolve) => { markStarting = resolve; });
    fixture[stage].mockImplementationOnce(() => {
      markStarting();
      return new Promise((resolve) => { finishSetup = resolve; });
    });
    const writer = fixture.writer();
    const query = queryCopilotSDK('Cancel before sending.', fixture.options, writer);
    await starting;
    expect(copilotSdk.abortCopilotSession(fixture.options.sessionId)).toBe(true);
    finishSetup(fixture.session);
    await query;

    expect(sessionsDb.createSession).toHaveBeenCalledWith(
      fixture.options.sessionId, 'copilot', fixture.options.cwd,
      null, null, null, expect.any(String), fixture.session.sessionId
    );
    expect(fixture.session.send).not.toHaveBeenCalled();
    expect(fixture.session.abort).toHaveBeenCalledOnce();
    expect(fixture.session.disconnect).not.toHaveBeenCalled();
    expect(writer.send).toHaveBeenCalledWith(expect.objectContaining({ kind: 'complete', exitCode: 130 }));

    await queryCopilotSDK('Continue.', fixture.options, fixture.writer());
    expect(fixture[stage]).toHaveBeenCalledOnce();
    expect(fixture[stage === 'create' ? 'resume' : 'create']).not.toHaveBeenCalled();
    expect(fixture.session.send).toHaveBeenCalledOnce();
  });

  it('reports an abort failure and discards the connection rather than reusing it', async () => {
    const fixture = setup();
    await queryCopilotSDK('First turn.', fixture.options, fixture.writer());
    let markSent;
    const sent = new Promise((resolve) => { markSent = resolve; });
    fixture.session.send.mockImplementationOnce(async () => { markSent(); });
    fixture.session.abort.mockRejectedValueOnce(new Error('Abort request failed'));
    const writer = fixture.writer();
    const query = queryCopilotSDK('Cancelled turn.', fixture.options, writer);
    await sent;
    expect(copilotSdk.abortCopilotSession(fixture.options.sessionId)).toBe(true);
    await query;

    expect(writer.send).toHaveBeenCalledWith(expect.objectContaining({
      kind: 'error', content: 'Abort request failed',
    }));
    expect(writer.send).toHaveBeenCalledWith(expect.objectContaining({ kind: 'complete', exitCode: 1 }));
    expect(fixture.session.disconnect).toHaveBeenCalledOnce();

    const replacement = makeSession();
    fixture.resume.mockResolvedValue(replacement.session);
    await queryCopilotSDK('Try again.', fixture.options, fixture.writer());
    expect(fixture.resume).toHaveBeenCalledTimes(2);
    expect(replacement.session.send).toHaveBeenCalledOnce();
  });

  it('releases the turn before publishing its successful completion', async () => {
    const fixture = setup();
    const writer = fixture.writer();
    const activeAtCompletion = [];
    writer.send.mockImplementation(frame => {
      if (frame.kind === 'complete') {
        activeAtCompletion.push(copilotSdk.isCopilotSessionActive(fixture.options.sessionId));
      }
    });

    await queryCopilotSDK('Finish this turn.', fixture.options, writer);

    expect(activeAtCompletion).toEqual([false]);
    expect(fixture.session.disconnect).not.toHaveBeenCalled();
  });

  it('does not publish a terminal failure while the unusable connection is still detaching', async () => {
    vi.useFakeTimers();
    const fixture = setup();
    await queryCopilotSDK('First turn.', fixture.options, fixture.writer());
    fixture.session.send.mockRejectedValueOnce(new Error('Connection lost'));
    let finishDisconnect;
    fixture.session.disconnect.mockImplementationOnce(() => new Promise(resolve => {
      finishDisconnect = resolve;
    }));
    const writer = fixture.writer();
    const query = queryCopilotSDK('Fail this turn.', fixture.options, writer);
    await vi.advanceTimersByTimeAsync(0);

    const activeWhileDetaching = copilotSdk.isCopilotSessionActive(fixture.options.sessionId);
    const earlyTerminalFrames = writer.send.mock.calls
      .filter(([frame]) => ['error', 'complete'].includes(frame.kind));
    finishDisconnect();
    await query;
    expect(activeWhileDetaching).toBe(true);
    expect(earlyTerminalFrames).toEqual([]);
    expect(copilotSdk.isCopilotSessionActive(fixture.options.sessionId)).toBe(false);
    expect(writer.send).toHaveBeenCalledWith(expect.objectContaining({
      kind: 'error', content: 'Connection lost',
    }));
    expect(writer.send).toHaveBeenCalledWith(expect.objectContaining({ kind: 'complete', exitCode: 1 }));
  });

  it('keeps cancellation busy until acknowledged and releases it before the aborted completion', async () => {
    vi.useFakeTimers();
    const fixture = setup();
    let markSent;
    const sent = new Promise(resolve => { markSent = resolve; });
    fixture.session.send.mockImplementationOnce(async () => { markSent(); });
    let finishAbort;
    fixture.session.abort.mockImplementationOnce(() => new Promise(resolve => { finishAbort = resolve; }));
    const writer = fixture.writer();
    const activeAtCompletion = [];
    writer.send.mockImplementation(frame => {
      if (frame.kind === 'complete') {
        activeAtCompletion.push(copilotSdk.isCopilotSessionActive(fixture.options.sessionId));
      }
    });
    const query = queryCopilotSDK('Cancel this turn.', fixture.options, writer);
    await sent;
    expect(copilotSdk.abortCopilotSession(fixture.options.sessionId)).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(writer.send.mock.calls.filter(([frame]) => frame.kind === 'complete')).toEqual([]);
    expect(copilotSdk.isCopilotSessionActive(fixture.options.sessionId)).toBe(true);

    finishAbort();
    await query;

    expect(activeAtCompletion).toEqual([false]);
    expect(writer.send).toHaveBeenCalledWith(expect.objectContaining({
      kind: 'complete', exitCode: 130, aborted: true,
    }));
    await queryCopilotSDK('Continue.', fixture.options, fixture.writer());
    expect(fixture.resume).toHaveBeenCalledOnce();
    expect(fixture.session.disconnect).not.toHaveBeenCalled();
  });

  it('confirms cancellation to a reconnected writer only after the turn is released', async () => {
    vi.useFakeTimers();
    const fixture = setup();
    let markSent;
    const sent = new Promise(resolve => { markSent = resolve; });
    fixture.session.send.mockImplementationOnce(async () => { markSent(); });
    let finishAbort;
    fixture.session.abort.mockImplementationOnce(() => new Promise(resolve => { finishAbort = resolve; }));
    const originalWriter = fixture.writer();
    const reconnectedWriter = fixture.writer();
    const query = queryCopilotSDK('Stop after reconnecting.', fixture.options, originalWriter);
    await sent;
    expect(copilotSdk.abortCopilotSession(fixture.options.sessionId, reconnectedWriter)).toBe(true);
    expect(copilotSdk.abortCopilotSession(fixture.options.sessionId, reconnectedWriter)).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    const earlyFrames = [...reconnectedWriter.send.mock.calls];
    finishAbort();
    await query;

    expect(earlyFrames).toEqual([]);
    expect(fixture.session.abort).toHaveBeenCalledOnce();
    expect(copilotSdk.isCopilotSessionActive(fixture.options.sessionId)).toBe(false);
    for (const writer of [originalWriter, reconnectedWriter]) {
      expect(writer.send.mock.calls.filter(([frame]) => frame.kind === 'complete')).toEqual([
        [expect.objectContaining({ kind: 'complete', exitCode: 130, aborted: true })],
      ]);
    }
  });

  it.each(['session.idle', 'session.error', 'session.shutdown'])('ignores a subagent %s when waiting for the main turn', async type => {
    vi.useFakeTimers();
    const fixture = setup();
    let markSent;
    const sent = new Promise(resolve => { markSent = resolve; });
    fixture.session.send.mockImplementationOnce(async () => { markSent(); });
    const writer = fixture.writer();
    const query = queryCopilotSDK('Wait for the main agent.', fixture.options, writer);
    await sent;
    fixture.emit(type, { message: 'A child task finished' }, { agentId: 'child-agent' });
    await vi.advanceTimersByTimeAsync(0);
    const earlyTerminalFrames = writer.send.mock.calls
      .filter(([frame]) => ['error', 'complete'].includes(frame.kind));
    const activeAfterChildEvent = copilotSdk.isCopilotSessionActive(fixture.options.sessionId);
    fixture.emit('session.idle');
    await query;

    expect(earlyTerminalFrames).toEqual([]);
    expect(activeAfterChildEvent).toBe(true);
    expect(writer.send).toHaveBeenCalledWith(expect.objectContaining({ kind: 'complete', exitCode: 0 }));
    expect(fixture.session.disconnect).not.toHaveBeenCalled();
  });

  it('releases a running turn when the native session shuts down without an idle event', async () => {
    vi.useFakeTimers();
    const fixture = setup();
    let markSent;
    const sent = new Promise(resolve => { markSent = resolve; });
    fixture.session.send.mockImplementationOnce(async () => { markSent(); });
    const writer = fixture.writer();
    let finished = false;
    const query = queryCopilotSDK('Wait for a disconnected runtime.', fixture.options, writer)
      .then(() => { finished = true; });
    await sent;
    fixture.emit('session.shutdown');
    await vi.advanceTimersByTimeAsync(0);
    const finishedAfterShutdown = finished;
    if (!finished) fixture.emit('session.idle');
    await query;

    expect(finishedAfterShutdown).toBe(true);
    expect(copilotSdk.isCopilotSessionActive(fixture.options.sessionId)).toBe(false);
    expect(writer.send).toHaveBeenCalledWith(expect.objectContaining({
      kind: 'error', content: expect.stringContaining('shut down'),
    }));
    expect(writer.send).toHaveBeenCalledWith(expect.objectContaining({ kind: 'complete', exitCode: 1 }));
    const replacement = makeSession();
    fixture.resume.mockResolvedValue(replacement.session);
    await queryCopilotSDK('Resume after shutdown.', fixture.options, fixture.writer());
    expect(fixture.resume).toHaveBeenCalledTimes(2);
  });

  it.each(['cwd', 'user', 'permissions'])('reopens the connection when its %s scope changes', async (scope) => {
    const fixture = setup();
    await queryCopilotSDK('First turn.', fixture.options, fixture.writer());
    const writer = fixture.writer();
    const options = { ...fixture.options };
    if (scope === 'cwd') options.cwd = path.join(os.tmpdir(), 'other-project');
    if (scope === 'user') writer.userId = 8;
    if (scope === 'permissions') options.permissionMode = 'bypassPermissions';
    const replacement = makeSession();
    fixture.resume.mockResolvedValue(replacement.session);

    await queryCopilotSDK('Changed context.', options, writer);

    expect(fixture.session.disconnect).toHaveBeenCalledOnce();
    expect(fixture.resume).toHaveBeenCalledTimes(2);
    expect(replacement.session.send).toHaveBeenCalledOnce();
  });

  it('rejects overlapping turns without replacing or disconnecting the busy connection', async () => {
    const fixture = setup();
    await queryCopilotSDK('First turn.', fixture.options, fixture.writer());
    let markSent;
    const sent = new Promise((resolve) => { markSent = resolve; });
    fixture.session.send.mockImplementationOnce(async () => { markSent(); });
    const query = queryCopilotSDK('Running turn.', fixture.options, fixture.writer());
    await sent;
    const overlappingWriter = fixture.writer();

    await queryCopilotSDK('Overlapping turn.', fixture.options, overlappingWriter);

    expect(overlappingWriter.send).toHaveBeenCalledWith(expect.objectContaining({
      kind: 'error', content: expect.stringContaining('already processing a message'), isProcessing: true,
    }));
    expect(overlappingWriter.send.mock.calls.filter(([frame]) => frame.kind === 'complete')).toEqual([]);
    expect(fixture.session.disconnect).not.toHaveBeenCalled();
    expect(copilotSdk.isCopilotSessionActive(fixture.options.sessionId)).toBe(true);
    fixture.emit('session.idle');
    await query;
    expect(fixture.resume).toHaveBeenCalledOnce();
    expect(fixture.session.send).toHaveBeenCalledTimes(2);
  });
});

describe('queryCopilotSDK pending session status', () => {
  it.each([
    ['start', 'complete'],
    ['resume', 'complete'],
    ['start', 'fail'],
    ['resume', 'fail'],
    ['start', 'abort'],
    ['resume', 'abort'],
  ])('tracks a session during %s and cleans up on %s', async (stage, outcome) => {
    const sessionId = `copilot-pending-${stage}-${outcome}`;
    const nativeSessionId = `native-${sessionId}`;
    let release;
    let reject;
    const pending = new Promise((resolve, rejectPending) => {
      release = resolve;
      reject = rejectPending;
    });
    let entered;
    const stageEntered = new Promise((resolve) => { entered = resolve; });
    const waitForStage = () => {
      entered();
      return pending;
    };
    const handlers = new Map();
    let runningStartTime;
    const fakeSession = {
      sessionId: nativeSessionId,
      on: (eventName, handler) => {
        if (typeof eventName !== 'string') return () => {};
        handlers.set(eventName, handler);
        return () => handlers.delete(eventName);
      },
      send: vi.fn(async () => {
        runningStartTime = copilotSdk.getCopilotSessionStartTime(sessionId);
        setTimeout(() => handlers.get('session.idle')?.({ type: 'session.idle', data: {} }), 0);
      }),
      abort: vi.fn().mockResolvedValue(undefined),
      disconnect: vi.fn().mockResolvedValue(undefined),
    };
    vi.spyOn(CopilotClient.prototype, 'start')
      .mockImplementation(stage === 'start' ? waitForStage : async () => {});
    vi.spyOn(CopilotClient.prototype, 'stop').mockResolvedValue([]);
    vi.spyOn(CopilotClient.prototype, 'resumeSession')
      .mockImplementation(stage === 'resume' ? waitForStage : async () => fakeSession);
    vi.spyOn(sessionsDb, 'getSessionById').mockReturnValue({
      session_id: sessionId,
      provider_session_id: nativeSessionId,
    });
    vi.spyOn(sessionsDb, 'createSession').mockReturnValue(sessionId);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const messages = [];
    const startedAt = Date.now();
    const query = queryCopilotSDK('Continue.', {
      sessionId,
      cwd: os.tmpdir(),
      env: { SCHEDULED_TASK_ID: 'copilot-status-test' },
    }, { send: frame => messages.push(JSON.parse(frame)) });
    await stageEntered;

    let pendingStartTime;
    try {
      expect(copilotSdk.isCopilotSessionActive(sessionId)).toBe(true);
      expect(copilotSdk.getActiveCopilotSessions()).toContain(sessionId);
      pendingStartTime = copilotSdk.getCopilotSessionStartTime(sessionId);
      expect(pendingStartTime).toBeGreaterThanOrEqual(startedAt);
      expect(pendingStartTime).toBeLessThanOrEqual(Date.now());
      if (outcome === 'abort') {
        expect(copilotSdk.abortCopilotSession(sessionId)).toBe(true);
      }
    } finally {
      if (outcome === 'fail') reject(new Error('Copilot setup failed'));
      else release(stage === 'resume' ? fakeSession : undefined);
      await query;
    }

    expect(copilotSdk.isCopilotSessionActive(sessionId)).toBe(false);
    expect(copilotSdk.getActiveCopilotSessions()).not.toContain(sessionId);
    expect(copilotSdk.getCopilotSessionStartTime(sessionId)).toBeNull();
    expect(messages.filter(frame => frame.kind === 'complete')).toEqual([
      expect.objectContaining({
        sessionId,
        exitCode: outcome === 'complete' ? 0 : outcome === 'abort' ? 130 : 1,
      }),
    ]);
    if (outcome === 'complete') {
      expect(runningStartTime).toBe(pendingStartTime);
    } else {
      expect(fakeSession.send).not.toHaveBeenCalled();
    }
    if (outcome === 'abort') {
      expect(messages.filter(frame => frame.kind === 'error')).toEqual([]);
    }
  });
});

describe('queryCopilotSDK session errors', () => {
  it.each(['during-send', 'after-send', 'without-idle', 'send-rejects'])(
    'reports a native error once and completes as failed (%s)',
    async (timing) => {
      const sessionId = `copilot-error-${timing}`;
      const message = 'Execution failed: CAPIError: 400 invalid request body (Request ID: test-request)';
      const errorEvent = {
        type: 'session.error',
        id: 'native-error-event',
        timestamp: '2026-11-18T09:32:25.556Z',
        data: { errorType: 'query', message, statusCode: 400 },
      };
      const handlers = new Map();
      const emitError = () => handlers.get('session.error')?.(errorEvent);
      const emitIdle = () => handlers.get('session.idle')?.({ type: 'session.idle', data: {} });
      let releaseSend;
      const pendingSend = new Promise((resolve) => { releaseSend = resolve; });
      const fakeSession = {
        sessionId,
        on: (eventName, handler) => {
          if (typeof eventName !== 'string') return () => {};
          handlers.set(eventName, handler);
          return () => handlers.delete(eventName);
        },
        send: async () => {
          if (timing === 'during-send') {
            queueMicrotask(emitError);
            await pendingSend;
          } else if (timing === 'send-rejects') {
            emitError();
            throw new Error(message);
          } else {
            setTimeout(() => {
              emitError();
              if (timing !== 'without-idle') emitIdle();
            }, 0);
          }
        },
        disconnect: async () => {},
      };
      vi.spyOn(CopilotClient.prototype, 'start').mockResolvedValue(undefined);
      vi.spyOn(CopilotClient.prototype, 'stop').mockResolvedValue([]);
      vi.spyOn(CopilotClient.prototype, 'createSession').mockResolvedValue(fakeSession);
      vi.spyOn(sessionsDb, 'createSession').mockReturnValue(sessionId);
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const messages = [];
      // Let the pre-fix implementation finish too, so failure means a missing
      // error frame rather than a hung test.
      const watchdog = setTimeout(() => {
        releaseSend();
        setTimeout(emitIdle, 0);
      }, 500);
      try {
        await queryCopilotSDK('Inspect the configuration.', {
          cwd: os.tmpdir(),
          env: { SCHEDULED_TASK_ID: 'copilot-error-test' },
        }, { send: frame => messages.push(JSON.parse(frame)) });
      } finally {
        clearTimeout(watchdog);
        releaseSend();
      }

      expect(messages.filter(frame => frame.kind === 'error')).toEqual([expect.objectContaining({
        id: 'native-error-event',
        timestamp: '2026-11-18T09:32:25.556Z',
        sessionId,
        provider: 'copilot',
        content: message,
      })]);
      expect(messages.filter(frame => frame.kind === 'complete')).toEqual([expect.objectContaining({
        sessionId,
        provider: 'copilot',
        exitCode: 1,
      })]);
      expect(copilotSdk.isCopilotSessionActive(sessionId)).toBe(false);
      expect(summaryRefreshMocks.waitForCopilotSessionSummary).not.toHaveBeenCalled();
      expect(handlers.has('session.error')).toBe(false);
    },
  );
});

describe('buildCopilotAttachments', () => {
  it('converts uploaded images into SDK blob attachments', () => {
    expect(buildCopilotAttachments({
      images: [{
        name: 'diagram.png',
        mimeType: 'image/png',
        data: 'data:image/png;base64,aGVsbG8=',
      }],
    })).toEqual([{
      type: 'blob',
      data: 'aGVsbG8=',
      mimeType: 'image/png',
      displayName: 'diagram.png',
    }]);
  });

  it('attaches uploaded and referenced files while ignoring directories', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'copilot-attachments-'));
    tempPaths.push(tempDir);
    const uploadedPath = path.join(tempDir, 'uploaded.txt');
    const referencedPath = path.join(tempDir, 'referenced.ts');
    fs.writeFileSync(uploadedPath, 'uploaded');
    fs.writeFileSync(referencedPath, 'referenced');

    expect(buildCopilotAttachments({
      files: [{ name: 'original.txt', path: uploadedPath }],
      references: [referencedPath, tempDir, referencedPath],
    })).toEqual([
      { type: 'file', path: uploadedPath, displayName: 'original.txt' },
      { type: 'file', path: referencedPath, displayName: 'referenced.ts' },
    ]);
  });
});

describe('Copilot internal tools', () => {
  it('launches extensions through the bundled bootstrap with SDK resolution', async () => {
    const provider = copilotSdk.createCopilotExtensionLaunchProvider();
    const modulePath = path.join(os.tmpdir(), 'copilot-extension.mjs');
    const { launch } = await provider.resolve({ modulePath });

    expect(launch.executable).toBe(process.execPath);
    expect(launch.env).toEqual({ EXTENSION_PATH: modulePath });
    expect(launch.args).toHaveLength(1);
    expect(path.basename(launch.args[0])).toBe('extension_bootstrap.mjs');
    expect(fs.existsSync(launch.args[0])).toBe(true);
    expect(fs.existsSync(path.join(path.dirname(launch.args[0]), 'extension_sdk_resolver.mjs'))).toBe(true);
  });

  it('registers download and image tools on every session', () => {
    const config = copilotSdk.buildCopilotSessionConfig({ model: 'gpt-5.5' });

    expect(config.model).toBe('gpt-5.5');
    expect(path.isAbsolute(config.extensionSdkPath)).toBe(true);
    expect(fs.existsSync(path.join(config.extensionSdkPath, 'index.js'))).toBe(true);
    expect(fs.existsSync(path.join(config.extensionSdkPath, 'extension.js'))).toBe(true);
    expect(config.tools.map((tool) => tool.name)).toEqual(expect.arrayContaining(['download', 'image']));
    expect(config.tools.every((tool) => tool.skipPermission === true)).toBe(true);
  });

  describe('Copilot internal schedule tools', () => {
    it('exposes every shared schedule tool with a serializable input schema', () => {
      vi.stubEnv('SCHEDULED_TASKS_TOOLS', '1');
      const config = copilotSdk.buildCopilotSessionConfig({ workingDirectory: 'C:\\repo' });
      const scheduleTools = config.tools.filter((tool) => tool.name.startsWith('schedule_'));

      expect(scheduleTools.map((tool) => tool.name)).toEqual(SCHEDULE_TOOL_NAMES);
      const create = scheduleTools.find((tool) => tool.name === 'schedule_create');
      expect(create.parameters.toJSONSchema()).toMatchObject({
        type: 'object',
        required: ['prompt', 'title'],
        properties: {
          every_seconds: { type: 'number' },
        },
      });
    });

    it('omits scheduling tools when disabled without removing artifact tools', () => {
      vi.stubEnv('SCHEDULED_TASKS_TOOLS', '0');
      const config = copilotSdk.buildCopilotSessionConfig({});

      expect(config.tools.map((tool) => tool.name)).toEqual(['download', 'image']);
    });

    it('keeps task access scoped to the calling project and returns MCP errors to Copilot', async () => {
      vi.stubEnv('SCHEDULED_TASKS_TOOLS', '1');
      vi.spyOn(scheduledTasksDb, 'getTask').mockReturnValue({
        id: 'other-project-task',
        project_path: 'C:\\other-project',
      });
      const config = copilotSdk.buildCopilotSessionConfig({ workingDirectory: 'C:\\repo' });
      const get = config.tools.find((tool) => tool.name === 'schedule_get');
      expect(get).toBeDefined();

      const result = await get.handler({ id: 'other-project-task' });

      expect(JSON.parse(result.textResultForLlm)).toMatchObject({ code: 'not_found' });
    });
  });

  it('returns download metadata for an existing file', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'copilot-download-tool-'));
    tempPaths.push(tempDir);
    const filepath = path.join(tempDir, 'report.html');
    fs.writeFileSync(filepath, '<h1>Report</h1>');
    const downloadTool = copilotSdk.createCopilotInternalTools().find((tool) => tool.name === 'download');

    const result = await downloadTool.handler({ filepath });

    expect(JSON.parse(result)).toEqual({
      artifactKind: 'download',
      filepath,
      filename: 'report.html',
      downloadUrl: `/api/download?filepath=${encodeURIComponent(filepath)}`,
      fileSize: 15,
      message: 'File "report.html" is ready. The UI will display a download button.',
    });
  });

  it('returns image metadata with the correct MIME type', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'copilot-image-tool-'));
    tempPaths.push(tempDir);
    const filepath = path.join(tempDir, 'chart.webp');
    fs.writeFileSync(filepath, 'webp-image');
    const imageTool = copilotSdk.createCopilotInternalTools().find((tool) => tool.name === 'image');

    const result = await imageTool.handler({ filepath });

    expect(JSON.parse(result)).toEqual({
      artifactKind: 'image',
      filepath,
      filename: 'chart.webp',
      imageUrl: `/api/image?filepath=${encodeURIComponent(filepath)}`,
      fileSize: 10,
      mimeType: 'image/webp',
      message: 'Image "chart.webp" is ready. The UI will display it inline.',
    });
  });

  it('rejects directories and active image formats', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'copilot-artifact-validation-'));
    tempPaths.push(tempDir);
    const svgPath = path.join(tempDir, 'active.svg');
    fs.writeFileSync(svgPath, '<svg><script>alert(1)</script></svg>');
    const tools = copilotSdk.createCopilotInternalTools();

    await expect(tools.find((tool) => tool.name === 'download').handler({
      filepath: tempDir,
    })).rejects.toThrow('not a regular file');
    await expect(tools.find((tool) => tool.name === 'image').handler({
      filepath: svgPath,
    })).rejects.toThrow('Unsupported image format');
  });

  it('rejects network paths before accessing the filesystem', async () => {
    const tools = copilotSdk.createCopilotInternalTools();

    await expect(tools.find((tool) => tool.name === 'download').handler({
      filepath: '\\\\attacker.example\\share\\report.html',
    })).rejects.toThrow('Network artifact paths are not allowed');
    await expect(tools.find((tool) => tool.name === 'image').handler({
      filepath: '\\\\attacker.example\\share\\image.png',
    })).rejects.toThrow('Network artifact paths are not allowed');
  });

  it('converts internal tool results into artifact cards only for matching tool calls', () => {
    const pendingTools = new Map([
      ['download-call', 'download'],
      ['image-call', 'image'],
    ]);

    expect(copilotSdk.buildCopilotArtifactMessage({
      toolCallId: 'download-call',
      content: JSON.stringify({
        artifactKind: 'download',
        filepath: 'C:\\reports\\report.html',
        filename: 'report.html',
        downloadUrl: '/api/download?filepath=report.html',
        fileSize: 42,
      }),
    }, pendingTools, 'session-1')).toMatchObject({
      kind: 'file_download',
      provider: 'copilot',
      sessionId: 'session-1',
      filename: 'report.html',
      fileSize: 42,
    });

    expect(copilotSdk.buildCopilotArtifactMessage({
      toolCallId: 'image-call',
      content: JSON.stringify({
        artifactKind: 'image',
        filepath: 'C:\\images\\chart.png',
        filename: 'chart.png',
        imageUrl: '/api/image?filepath=chart.png',
        fileSize: 84,
        mimeType: 'image/png',
      }),
    }, pendingTools, 'session-1')).toMatchObject({
      kind: 'image_display',
      provider: 'copilot',
      sessionId: 'session-1',
      filename: 'chart.png',
      mimeType: 'image/png',
    });

    expect(copilotSdk.buildCopilotArtifactMessage({
      toolCallId: 'other-call',
      content: '{}',
    }, pendingTools, 'session-1')).toBeNull();
  });
});
