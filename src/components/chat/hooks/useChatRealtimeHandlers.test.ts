import { renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { useSessionStore } from '../../../stores/useSessionStore';
import { useChatRealtimeHandlers } from './useChatRealtimeHandlers';

const mocks = vi.hoisted(() => ({
  clearSession: vi.fn(),
  subscribeMessages: vi.fn(() => vi.fn()),
}));

vi.mock('../../../contexts/AwaitingPermissionContext', () => ({
  useAwaitingPermissions: () => ({
    setAwaitingPermission: vi.fn(),
    clearByRequestId: vi.fn(),
    clearSession: mocks.clearSession,
  }),
}));

vi.mock('../../../contexts/WebSocketContext', () => ({
  useWebSocket: () => ({ subscribeMessages: mocks.subscribeMessages }),
}));

afterEach(() => {
  vi.clearAllMocks();
  vi.useRealTimers();
});

it.each([true, false])('keeps the owning session busy after a rejected request (viewing owner=%s)', viewingOwner => {
  const callbacks = {
    setIsLoading: vi.fn(),
    setCanAbortSession: vi.fn(),
    setClaudeStatus: vi.fn(),
    onSessionInactive: vi.fn(),
    onSessionNotProcessing: vi.fn(),
    onSessionProcessing: vi.fn(),
    onSessionCreationError: vi.fn(),
  };
  const message = {
    kind: 'error',
    sessionId: 'running-session',
    provider: 'copilot',
    content: 'Copilot session running-session is already processing a message',
    isProcessing: true,
    startTime: 123,
  };
  const appendWsMessage = vi.fn();

  renderHook(() => {
    const store = useSessionStore();
    useChatRealtimeHandlers({
      ...callbacks,
      latestMessage: message,
      provider: 'copilot',
      selectedProject: null,
      selectedSession: null,
      currentSessionId: viewingOwner ? 'running-session' : 'another-session',
      setCurrentSessionId: vi.fn(),
      setTokenBudget: vi.fn(),
      setPendingPermissionRequests: vi.fn(),
      pendingViewSessionRef: { current: null },
      streamTimerRef: { current: new Map() },
      accumulatedStreamMapRef: { current: new Map() },
      sessionStore: { ...store, appendWsMessage },
    });
  });

  expect(callbacks.onSessionProcessing).toHaveBeenCalledWith('running-session', 'copilot', 123);
  expect(callbacks.onSessionInactive).not.toHaveBeenCalled();
  expect(callbacks.onSessionNotProcessing).not.toHaveBeenCalled();
  expect(mocks.clearSession).not.toHaveBeenCalled();
  expect(callbacks.onSessionCreationError).not.toHaveBeenCalled();
  expect(appendWsMessage).toHaveBeenCalledWith('running-session', message);
  if (viewingOwner) {
    expect(callbacks.setIsLoading).toHaveBeenCalledWith(true);
    expect(callbacks.setCanAbortSession).toHaveBeenCalledWith(true);
  } else {
    expect(callbacks.setIsLoading).not.toHaveBeenCalled();
    expect(callbacks.setCanAbortSession).not.toHaveBeenCalled();
  }
});
