import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import MainContentTitle from '../MainContentTitle';
import ShellSessionPool from '../../../../shell-pool/ShellSessionPool';
import type { Project, ProjectSession } from '../../../../../types/app';

const renameSessionMock = vi.fn().mockResolvedValue({});

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => (key === 'mainContent.newSession' ? 'New Session' : key),
  }),
}));

vi.mock('../../../../../contexts/PluginsContext', () => ({
  usePlugins: () => ({
    plugins: [{ name: 'demo', displayName: 'Demo Plugin' }],
  }),
}));

vi.mock('../../../../../hooks/useProjectBranch', () => ({
  useProjectBranch: () => 'fix/shell-session-title',
}));

vi.mock('../../../../../utils/api', () => ({
  api: {
    renameSession: (...args: unknown[]) => renameSessionMock(...args),
  },
}));

vi.mock('../../../../llm-logo-provider/SessionProviderLogo', () => ({
  default: ({ provider }: { provider?: string }) => (
    <span data-testid="provider-logo">{provider ?? 'claude'}</span>
  ),
}));

vi.mock('../../../../shell/view/Shell', () => ({
  default: ({
    selectedProject,
    selectedSession,
  }: {
    selectedProject?: Project | null;
    selectedSession?: ProjectSession | null;
  }) => (
    <div
      data-testid={`shell-${selectedSession?.id ?? 'none'}`}
      data-project={selectedProject?.name ?? ''}
      data-summary={selectedSession?.summary ?? ''}
    />
  ),
}));

const sampleProject: Project = {
  name: 'demo-project',
  displayName: 'Demo Project',
  fullPath: 'C:\\repo\\demo-project',
  path: 'C:\\repo\\demo-project',
};

const sampleSession: ProjectSession = {
  id: 'sess-123',
  summary: 'Debug shell session title',
  __provider: 'copilot',
};

describe('MainContentTitle', () => {
  beforeEach(() => {
    renameSessionMock.mockClear();
  });

  it('displays the conversation title and provider logo in shell mode instead of Project', () => {
    render(
      <MainContentTitle
        activeTab="shell"
        selectedProject={sampleProject}
        selectedSession={sampleSession}
        shouldShowTasksTab={false}
      />,
    );

    expect(screen.getByRole('heading', { name: 'Debug shell session title' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Project' })).not.toBeInTheDocument();
    expect(screen.getByTestId('provider-logo')).toHaveTextContent('copilot');
    expect(screen.getByText('Demo Project')).toBeInTheDocument();
  });

  it('displays New Session when shell mode has no selected session', () => {
    render(
      <MainContentTitle
        activeTab="shell"
        selectedProject={sampleProject}
        selectedSession={null}
        shouldShowTasksTab={false}
      />,
    );

    expect(screen.getByRole('heading', { name: 'New Session' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Project' })).not.toBeInTheDocument();
  });

  it('allows renaming the selected session in shell mode', async () => {
    render(
      <MainContentTitle
        activeTab="shell"
        selectedProject={sampleProject}
        selectedSession={sampleSession}
        shouldShowTasksTab={false}
      />,
    );

    fireEvent.click(screen.getByRole('heading', { name: 'Debug shell session title' }));
    const input = screen.getByDisplayValue('Debug shell session title');
    fireEvent.change(input, { target: { value: 'Renamed in shell' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    await waitFor(() => {
      expect(renameSessionMock).toHaveBeenCalledWith('sess-123', 'Renamed in shell', 'copilot');
    });
    expect(screen.getByRole('heading', { name: 'Renamed in shell' })).toBeInTheDocument();
  });

  it('preserves non-session tab titles for tasks and plugins', () => {
    const { rerender } = render(
      <MainContentTitle
        activeTab="tasks"
        selectedProject={sampleProject}
        selectedSession={sampleSession}
        shouldShowTasksTab={true}
      />,
    );
    expect(screen.getByRole('heading', { name: 'TaskMaster' })).toBeInTheDocument();

    rerender(
      <MainContentTitle
        activeTab="plugin:demo"
        selectedProject={sampleProject}
        selectedSession={sampleSession}
        shouldShowTasksTab={true}
      />,
    );
    expect(screen.getByRole('heading', { name: 'Demo Plugin' })).toBeInTheDocument();
  });
});

describe('ShellSessionPool', () => {
  it('syncs updated session summary while preserving the entry project', () => {
    const otherProject: Project = {
      name: 'other-project',
      displayName: 'Other Project',
      fullPath: 'C:\\repo\\other-project',
      path: 'C:\\repo\\other-project',
    };

    const { rerender } = render(
      <ShellSessionPool
        project={sampleProject}
        activeSession={sampleSession}
        isActive={true}
      />,
    );

    expect(screen.getByTestId('shell-sess-123')).toHaveAttribute('data-summary', 'Debug shell session title');
    expect(screen.getByTestId('shell-sess-123')).toHaveAttribute('data-project', 'demo-project');

    rerender(
      <ShellSessionPool
        project={otherProject}
        activeSession={{ ...sampleSession, summary: 'Updated shell summary' }}
        isActive={true}
      />,
    );

    expect(screen.getByTestId('shell-sess-123')).toHaveAttribute('data-summary', 'Updated shell summary');
    expect(screen.getByTestId('shell-sess-123')).toHaveAttribute('data-project', 'demo-project');
  });
});
