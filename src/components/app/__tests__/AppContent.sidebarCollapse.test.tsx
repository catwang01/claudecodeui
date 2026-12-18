import { useEffect } from 'react';
import { render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import AppContent from '../AppContent';

let sidebarMountCount = 0;

vi.mock('../../sidebar/view/Sidebar', () => ({
  default: function MockSidebar({
    sidebarVisible = true,
    onSidebarVisibleChange,
  }: {
    sidebarVisible?: boolean;
    onSidebarVisibleChange?: (visible: boolean) => void;
  }) {
    useEffect(() => {
      sidebarMountCount += 1;
    }, []);

    return sidebarVisible ? (
      <div data-testid="sidebar-expanded">
        <button onClick={() => onSidebarVisibleChange?.(false)}>Collapse</button>
      </div>
    ) : (
      <div data-testid="sidebar-collapsed" className="w-12">
        <button onClick={() => onSidebarVisibleChange?.(true)}>Expand</button>
      </div>
    );
  },
}));

vi.mock('../../main-content/view/MainContent', () => ({
  default: () => <div data-testid="main-content" />,
}));

vi.mock('../../common/PermissionToastContainer', () => ({
  PermissionToastContainer: () => null,
}));

vi.mock('../../quick-search/QuickSearchOverlay', () => ({
  default: () => null,
}));

vi.mock('../../../hooks/useBootstrapSettings', () => ({
  useBootstrapSettings: () => {},
}));

vi.mock('../../../hooks/useDeviceSettings', () => ({
  useDeviceSettings: () => ({ isMobile: false, isPWA: false }),
}));

vi.mock('../../../hooks/useQuickSearch', () => ({
  useQuickSearch: () => ({ isOpen: false, close: vi.fn() }),
}));

vi.mock('../../../contexts/WebSocketContext', () => ({
  useWebSocket: () => ({
    ws: null,
    sendMessage: vi.fn(),
    latestMessage: null,
    isConnected: false,
  }),
}));

vi.mock('../../../hooks/useSessionProtection', () => ({
  useSessionProtection: () => ({
    activeSessions: new Set<string>(),
    processingSessions: new Set<string>(),
    chatProcessingSessions: new Set<string>(),
    processingSessionsMap: new Map(),
    processingSessionStartTimes: new Map(),
    markSessionAsActive: vi.fn(),
    markSessionAsInactive: vi.fn(),
    markSessionAsProcessing: vi.fn(),
    batchMarkSessionsAsProcessing: vi.fn(),
    markSessionAsNotProcessing: vi.fn(),
    markShellSessionAsProcessing: vi.fn(),
    markShellSessionAsNotProcessing: vi.fn(),
    replaceTemporarySession: vi.fn(),
  }),
}));

vi.mock('../../../hooks/useProjectsState', () => ({
  useProjectsState: () => ({
    projects: [],
    selectedProject: null,
    selectedSession: null,
    activeTab: 'chat',
    sidebarOpen: false,
    isLoadingProjects: false,
    newSessionToken: 0,
    setActiveTab: vi.fn(),
    setSidebarOpen: vi.fn(),
    setIsInputFocused: vi.fn(),
    setShowSettings: vi.fn(),
    openSettings: vi.fn(),
    refreshProjectsSilently: vi.fn(),
    sidebarSharedProps: {
      projects: [],
      selectedProject: null,
      selectedSession: null,
      onProjectSelect: vi.fn(),
      onSessionSelect: vi.fn(),
      onNewSession: vi.fn(),
      isLoading: false,
      loadingProgress: null,
      onRefresh: vi.fn(),
      onShowSettings: vi.fn(),
      showSettings: false,
      settingsInitialTab: 'tools',
      onCloseSettings: vi.fn(),
      isMobile: false,
    },
    handleSessionSelect: vi.fn(),
    handleProjectSelect: vi.fn(),
  }),
}));

describe('AppContent desktop sidebar collapse width', () => {
  beforeEach(() => {
    localStorage.clear();
    sidebarMountCount = 0;
  });

  it('drops fixed sidebarWidth and hides ResizeHandle when collapsed, then restores width on expand without remounting Sidebar', () => {
    localStorage.setItem('sidebarWidth', '400');

    render(
      <MemoryRouter>
        <AppContent />
      </MemoryRouter>,
    );

    const container = screen.getByTestId('desktop-sidebar-container');
    expect(container.style.width).toBe('400px');
    expect(screen.getByRole('separator', { name: 'Resize panel' })).toBeInTheDocument();
    expect(sidebarMountCount).toBe(1);

    fireEvent.click(screen.getByText('Collapse'));

    expect(screen.getByTestId('sidebar-collapsed')).toBeInTheDocument();
    expect(container.style.width).toBe('');
    expect(container.className).toContain('border-r');
    expect(screen.queryByRole('separator', { name: 'Resize panel' })).not.toBeInTheDocument();
    expect(sidebarMountCount).toBe(1);

    fireEvent.click(screen.getByText('Expand'));

    expect(screen.getByTestId('sidebar-expanded')).toBeInTheDocument();
    expect(container.style.width).toBe('400px');
    expect(screen.getByRole('separator', { name: 'Resize panel' })).toBeInTheDocument();
    expect(sidebarMountCount).toBe(1);
  });

  it('mounts directly in collapsed width when uiPreferences has sidebarVisible=false', () => {
    localStorage.setItem('sidebarWidth', '360');
    localStorage.setItem('uiPreferences', JSON.stringify({ sidebarVisible: false }));

    render(
      <MemoryRouter>
        <AppContent />
      </MemoryRouter>,
    );

    const container = screen.getByTestId('desktop-sidebar-container');
    expect(screen.getByTestId('sidebar-collapsed')).toBeInTheDocument();
    expect(container.style.width).toBe('');
    expect(screen.queryByRole('separator', { name: 'Resize panel' })).not.toBeInTheDocument();
  });
});
