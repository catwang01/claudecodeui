import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type React from 'react';
import type { TFunction } from 'i18next';
import { api } from '../../../utils/api';
import type { Project, ProjectSession, SessionProvider } from '../../../types/app';
import type {
  AdditionalSessionsByProject,
  DeleteProjectConfirmation,
  LoadingSessionsByProject,
  ProjectSortOrder,
  SessionDeleteConfirmation,
  SessionWithProvider,
} from '../types/types';
import {
  filterProjects,
  getAllSessions,
  loadStarredProjects,
  persistStarredProjects,
  readProjectSortOrder,
  readProjectExcludePatterns,
  readRecentsTagLimit,
  readCleanMode,
  DEFAULT_RECENTS_TAG_LIMIT,
  sortProjects,
} from '../utils/utils';
import { resolveDeleteFailure, resolveDeleteRequest } from '../utils/deleteProject';
import { logger } from '../../../utils/logger';

type SnippetHighlight = {
  start: number;
  end: number;
};

type ConversationMatch = {
  role: string;
  snippet: string;
  highlights: SnippetHighlight[];
  timestamp: string | null;
  provider?: SessionProvider;
  messageUuid?: string | null;
};

type ConversationSession = {
  sessionId: string;
  sessionSummary: string;
  provider?: SessionProvider;
  matches: ConversationMatch[];
};

type ConversationProjectResult = {
  projectName: string;
  projectDisplayName: string;
  sessions: ConversationSession[];
};

export type ConversationSearchResults = {
  results: ConversationProjectResult[];
  totalMatches: number;
  query: string;
};

export type SearchProgress = {
  scannedProjects: number;
  totalProjects: number;
};

type DeleteProjectErrorBody = {
  error?: string;
  code?: string;
  sessionCount?: number | null;
};

type UseSidebarControllerArgs = {
  projects: Project[];
  selectedProject: Project | null;
  selectedSession: ProjectSession | null;
  isLoading: boolean;
  isMobile: boolean;
  t: TFunction;
  onRefresh: () => Promise<void> | void;
  onProjectSelect: (project: Project) => void;
  onSessionSelect: (session: ProjectSession) => void;
  onSessionDelete?: (sessionId: string) => void;
  onProjectDelete?: (projectName: string) => void;
  onNavigateToSession?: (sessionId: string) => void;
  setCurrentProject: (project: Project) => void;
  setSidebarVisible: (visible: boolean) => void;
  sidebarVisible: boolean;
};

export function useSidebarController({
  projects,
  selectedProject,
  selectedSession,
  isLoading,
  isMobile,
  t,
  onRefresh,
  onProjectSelect,
  onSessionSelect,
  onSessionDelete,
  onProjectDelete,
  onNavigateToSession,
  setCurrentProject,
  setSidebarVisible,
  sidebarVisible,
}: UseSidebarControllerArgs) {
  const [expandedProjects, setExpandedProjects] = useState<Set<string>>(new Set());
  const [editingProject, setEditingProject] = useState<string | null>(null);
  const [showNewProject, setShowNewProject] = useState(false);
  const [editingName, setEditingName] = useState('');
  const [loadingSessions, setLoadingSessions] = useState<LoadingSessionsByProject>({});
  const [additionalSessions, setAdditionalSessions] = useState<AdditionalSessionsByProject>({});
  const [initialSessionsLoaded, setInitialSessionsLoaded] = useState<Set<string>>(new Set());
  const [currentTime, setCurrentTime] = useState(new Date());
  const [projectSortOrder, setProjectSortOrder] = useState<ProjectSortOrder>('name');
  const [projectExcludePatterns, setProjectExcludePatterns] = useState<string[]>([]);
  const [recentsTagLimit, setRecentsTagLimit] = useState<number>(DEFAULT_RECENTS_TAG_LIMIT);
  const [cleanMode, setCleanMode] = useState<boolean>(false);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [projectHasMoreOverrides, setProjectHasMoreOverrides] = useState<Record<string, boolean>>({});
  const [editingSession, setEditingSession] = useState<string | null>(null);
  const [editingSessionName, setEditingSessionName] = useState('');
  const [forkingSessionId, setForkingSessionId] = useState<string | null>(null);
  const [searchFilter, setSearchFilter] = useState('');
  const [deletingProjects, setDeletingProjects] = useState<Set<string>>(new Set());
  const [archivingProjects, setArchivingProjects] = useState<Set<string>>(new Set());
  const [deleteConfirmation, setDeleteConfirmation] = useState<DeleteProjectConfirmation | null>(null);
  const [sessionDeleteConfirmation, setSessionDeleteConfirmation] = useState<SessionDeleteConfirmation | null>(null);
  const [isDeletingSession, setIsDeletingSession] = useState(false);
  const [showVersionModal, setShowVersionModal] = useState(false);
  const [starredProjects, setStarredProjects] = useState<Set<string>>(() => loadStarredProjects());
  const [searchMode, setSearchMode] = useState<'projects' | 'conversations' | 'recent' | 'favorites'>('projects');
  const [conversationResults, setConversationResults] = useState<ConversationSearchResults | null>(null);
  const [isSearching, setIsSearching] = useState(false);
  const [searchProgress, setSearchProgress] = useState<SearchProgress | null>(null);
  const searchTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const searchSeqRef = useRef(0);
  const eventSourceRef = useRef<EventSource | null>(null);

  const isSidebarCollapsed = !isMobile && !sidebarVisible;

  useEffect(() => {
    const timer = setInterval(() => {
      setCurrentTime(new Date());
    }, 60000);

    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    // Bail out with the same reference when already empty so a projects reference
    // change cannot turn into an extra (or runaway) render.
    setAdditionalSessions((prev) => (Object.keys(prev).length === 0 ? prev : {}));
    setInitialSessionsLoaded((prev) => (prev.size === 0 ? prev : new Set()));
    setProjectHasMoreOverrides((prev) => (Object.keys(prev).length === 0 ? prev : {}));
  }, [projects]);

  useEffect(() => {
    if (selectedProject) {
      setExpandedProjects((prev) => {
        if (prev.has(selectedProject.name)) {
          return prev;
        }
        const next = new Set(prev);
        next.add(selectedProject.name);
        return next;
      });
    }
  }, [selectedSession, selectedProject]);

  useEffect(() => {
    if (projects.length > 0 && !isLoading) {
      const loadedProjects = new Set<string>();
      projects.forEach((project) => {
        if (project.sessions && project.sessions.length >= 0) {
          loadedProjects.add(project.name);
        }
      });
      setInitialSessionsLoaded(loadedProjects);
    }
  }, [projects, isLoading]);

  useEffect(() => {
    const loadSortOrder = () => {
      setProjectSortOrder(readProjectSortOrder());
    };

    loadSortOrder();

    const handleStorageChange = (event: StorageEvent) => {
      if (event.key === 'claude-settings') {
        loadSortOrder();
      }
    };

    window.addEventListener('storage', handleStorageChange);

    const interval = setInterval(() => {
      if (document.hasFocus()) {
        loadSortOrder();
      }
    }, 1000);

    return () => {
      window.removeEventListener('storage', handleStorageChange);
      clearInterval(interval);
    };
  }, []);

  useEffect(() => {
    const loadExcludePatterns = () => {
      const newPatterns = readProjectExcludePatterns();
      setProjectExcludePatterns((prev) => {
        if (
          prev.length === newPatterns.length &&
          prev.every((p, i) => p === newPatterns[i])
        ) {
          return prev;
        }
        return newPatterns;
      });
    };

    loadExcludePatterns();

    const handleStorageChange = (event: StorageEvent) => {
      if (event.key === 'claude-settings') {
        loadExcludePatterns();
      }
    };

    window.addEventListener('storage', handleStorageChange);

    const interval = setInterval(() => {
      if (document.hasFocus()) {
        loadExcludePatterns();
      }
    }, 1000);

    return () => {
      window.removeEventListener('storage', handleStorageChange);
      clearInterval(interval);
    };
  }, []);

  useEffect(() => {
    const load = () => setRecentsTagLimit(readRecentsTagLimit());
    load();
    const handleStorageChange = (event: StorageEvent) => {
      if (event.key === 'claude-settings') load();
    };
    window.addEventListener('storage', handleStorageChange);
    const interval = setInterval(() => { if (document.hasFocus()) load(); }, 1000);
    return () => {
      window.removeEventListener('storage', handleStorageChange);
      clearInterval(interval);
    };
  }, []);

  useEffect(() => {
    const load = () => setCleanMode(readCleanMode());
    load();
    const handleStorageChange = (event: StorageEvent) => {
      if (event.key === 'claude-settings') load();
    };
    window.addEventListener('storage', handleStorageChange);
    const interval = setInterval(() => { if (document.hasFocus()) load(); }, 1000);
    return () => {
      window.removeEventListener('storage', handleStorageChange);
      clearInterval(interval);
    };
  }, []);

  // Debounced conversation search with SSE streaming
  useEffect(() => {
    if (searchTimeoutRef.current) {
      clearTimeout(searchTimeoutRef.current);
    }
    if (eventSourceRef.current) {
      eventSourceRef.current.close();
      eventSourceRef.current = null;
    }

    const query = searchFilter.trim();
    if ((searchMode !== 'conversations' && searchMode !== 'recent') || query.length < 2) {
      searchSeqRef.current += 1;
      setConversationResults(null);
      setSearchProgress(null);
      setIsSearching(false);
      return;
    }

    setIsSearching(true);
    const seq = ++searchSeqRef.current;

    searchTimeoutRef.current = setTimeout(() => {
      if (seq !== searchSeqRef.current) return;

      const url = api.searchConversationsUrl(query);
      const es = new EventSource(url);
      eventSourceRef.current = es;

      const accumulated: ConversationProjectResult[] = [];
      let totalMatches = 0;

      es.addEventListener('result', (evt) => {
        if (seq !== searchSeqRef.current) { es.close(); return; }
        try {
          const data = JSON.parse(evt.data) as {
            projectResult: ConversationProjectResult;
            totalMatches: number;
            scannedProjects: number;
            totalProjects: number;
          };
          const existingIndex = accumulated.findIndex(
            project => project.projectName === data.projectResult.projectName,
          );
          if (existingIndex === -1) accumulated.push(data.projectResult);
          else accumulated[existingIndex] = data.projectResult;
          totalMatches = data.totalMatches;
          setConversationResults({ results: [...accumulated], totalMatches, query });
          setSearchProgress({ scannedProjects: data.scannedProjects, totalProjects: data.totalProjects });
        } catch {
          // Ignore malformed SSE data
        }
      });

      es.addEventListener('progress', (evt) => {
        if (seq !== searchSeqRef.current) { es.close(); return; }
        try {
          const data = JSON.parse(evt.data) as { totalMatches: number; scannedProjects: number; totalProjects: number };
          totalMatches = data.totalMatches;
          setSearchProgress({ scannedProjects: data.scannedProjects, totalProjects: data.totalProjects });
        } catch {
          // Ignore malformed SSE data
        }
      });

      es.addEventListener('done', () => {
        if (seq !== searchSeqRef.current) { es.close(); return; }
        es.close();
        eventSourceRef.current = null;
        setIsSearching(false);
        setSearchProgress(null);
        if (accumulated.length === 0) {
          setConversationResults({ results: [], totalMatches: 0, query });
        }
      });

      es.addEventListener('error', () => {
        if (seq !== searchSeqRef.current) { es.close(); return; }
        es.close();
        eventSourceRef.current = null;
        setIsSearching(false);
        setSearchProgress(null);
        if (accumulated.length === 0) {
          setConversationResults({ results: [], totalMatches: 0, query });
        }
      });
    }, 400);

    return () => {
      if (searchTimeoutRef.current) {
        clearTimeout(searchTimeoutRef.current);
      }
      if (eventSourceRef.current) {
        eventSourceRef.current.close();
        eventSourceRef.current = null;
      }
    };
  }, [searchFilter, searchMode]);

  const handleTouchClick = useCallback(
    (callback: () => void) =>
      (event: React.TouchEvent<HTMLElement>) => {
        const target = event.target as HTMLElement;
        if (target.closest('.overflow-y-auto') || target.closest('[data-scroll-container]')) {
          return;
        }

        event.preventDefault();
        event.stopPropagation();
        callback();
      },
    [],
  );

  const toggleProject = useCallback((projectName: string) => {
    setExpandedProjects((prev) => {
      const next = new Set<string>();
      if (!prev.has(projectName)) {
        next.add(projectName);
      }
      return next;
    });
  }, []);

  const handleSessionClick = useCallback(
    (session: SessionWithProvider, projectName: string) => {
      onSessionSelect({ ...session, __projectName: projectName });
    },
    [onSessionSelect],
  );

  const toggleStarProject = useCallback((projectName: string) => {
    setStarredProjects((prev) => {
      const next = new Set(prev);
      if (next.has(projectName)) {
        next.delete(projectName);
      } else {
        next.add(projectName);
      }

      persistStarredProjects(next);
      return next;
    });
  }, []);

  const isProjectStarred = useCallback(
    (projectName: string) => starredProjects.has(projectName),
    [starredProjects],
  );

  const getProjectSessions = useCallback(
    (project: Project) => getAllSessions(project, additionalSessions),
    [additionalSessions],
  );

  const projectsWithSessionMeta = useMemo(
    () =>
      projects.map((project) => {
        const hasMoreOverride = projectHasMoreOverrides[project.name];
        if (hasMoreOverride === undefined) {
          return project;
        }

        return {
          ...project,
          sessionMeta: { ...project.sessionMeta, hasMore: hasMoreOverride },
        };
      }),
    [projectHasMoreOverrides, projects],
  );

  const sortedProjects = useMemo(
    () => sortProjects(projectsWithSessionMeta, projectSortOrder, starredProjects, additionalSessions),
    [additionalSessions, projectSortOrder, projectsWithSessionMeta, starredProjects],
  );

  const filteredProjects = useMemo(
    () => filterProjects(sortedProjects, searchFilter, projectExcludePatterns),
    [searchFilter, sortedProjects, projectExcludePatterns],
  );

  const startEditing = useCallback((project: Project) => {
    setEditingProject(project.name);
    setEditingName(project.displayName);
  }, []);

  const cancelEditing = useCallback(() => {
    setEditingProject(null);
    setEditingName('');
  }, []);

  const saveProjectName = useCallback(
    async (projectName: string) => {
      try {
        const response = await api.renameProject(projectName, editingName);
        if (response.ok) {
          if (window.refreshProjects) {
            await window.refreshProjects();
          } else {
            window.location.reload();
          }
        } else {
          logger.error('Failed to rename project');
        }
      } catch (error) {
        logger.error('Error renaming project:', error);
      } finally {
        setEditingProject(null);
        setEditingName('');
      }
    },
    [editingName],
  );

  const showDeleteSessionConfirmation = useCallback(
    (
      projectName: string,
      sessionId: string,
      sessionTitle: string,
      provider: SessionDeleteConfirmation['provider'] = 'claude',
    ) => {
      setSessionDeleteConfirmation({ projectName, sessionId, sessionTitle, provider });
    },
    [],
  );

  const confirmDeleteSession = useCallback(async () => {
    if (!sessionDeleteConfirmation || isDeletingSession) {
      return;
    }

    const { projectName, sessionId, provider } = sessionDeleteConfirmation;

    // Set loading state BEFORE clearing confirmation to keep dialog open
    setIsDeletingSession(true);

    try {
      let response;
      if (provider === 'codex') {
        response = await api.deleteCodexSession(sessionId);
      } else if (provider === 'gemini') {
        response = await api.deleteGeminiSession(sessionId);
      } else {
        response = await api.deleteSession(projectName, sessionId);
      }

      if (response.ok) {
        onSessionDelete?.(sessionId);
        setSessionDeleteConfirmation(null); // Close dialog on success
      } else {
        const errorText = await response.text();
        logger.error('[Sidebar] Failed to delete session:', {
          status: response.status,
          error: errorText,
        });
        alert(t('messages.deleteSessionFailed'));
      }
    } catch (error) {
      logger.error('[Sidebar] Error deleting session:', error);
      alert(t('messages.deleteSessionError'));
    } finally {
      setIsDeletingSession(false);
    }
  }, [onSessionDelete, sessionDeleteConfirmation, isDeletingSession, t]);

  const forkSession = useCallback(async (projectName: string, sessionId: string, provider: SessionProvider = 'claude') => {
    if (forkingSessionId) return; // single-flight
    setForkingSessionId(sessionId);
    try {
      const result = await api.forkSession(projectName, sessionId, null, provider);
      const newSessionId = result?.newSessionId;
      if (!newSessionId) {
        logger.error('[Sidebar] Failed to fork session:', result);
        alert(t('messages.forkSessionFailed'));
        return;
      }
      await onRefresh(); // so the fork shows up in the sidebar
      onNavigateToSession?.(newSessionId);
    } catch (error) {
      logger.error('[Sidebar] Error forking session:', error);
      alert(t('messages.forkSessionError'));
    } finally {
      setForkingSessionId(null);
    }
  }, [forkingSessionId, onRefresh, onNavigateToSession, t]);

  const requestProjectDelete = useCallback(
    (project: Project) => {
      // The sidebar only renders sessions it can see, so the visible count alone
      // would report 0 for a project whose sessions are all hidden. Merge it with
      // the server-reported total so the dialog states the real size.
      const visibleCount = getProjectSessions(project).length;
      const { sessionCount, hiddenSessionCount } = resolveDeleteRequest(project, visibleCount);
      setDeleteConfirmation({
        project,
        sessionCount,
        hiddenSessionCount,
      });
    },
    [getProjectSessions],
  );

  const confirmDeleteProject = useCallback(async () => {
    if (!deleteConfirmation) {
      return;
    }

    const { project, sessionCount, requiresForce } = deleteConfirmation;
    const visibleCount = getProjectSessions(project).length;
    const force = requiresForce ?? (sessionCount > 0);

    setDeleteConfirmation(null);
    setDeletingProjects((prev) => new Set([...prev, project.name]));

    try {
      const response = await api.deleteProject(project.name, force);

      if (response.ok) {
        onProjectDelete?.(project.name);
      } else {
        let body: DeleteProjectErrorBody | null = null;
        try {
          body = (await response.json()) as DeleteProjectErrorBody;
        } catch {
          body = null;
        }

        const failure = resolveDeleteFailure({
          status: response.status,
          body,
          fallbackCount: sessionCount,
          visibleCount,
        });

        if (failure.needsForceConfirmation && requiresForce !== true) {
          // The server still sees sessions the sidebar cannot show. Re-open the
          // dialog with the authoritative count in force mode (cancellable).
          setDeleteConfirmation({
            project,
            sessionCount: failure.sessionCount,
            hiddenSessionCount: failure.hiddenSessionCount,
            requiresForce: true,
          });
        } else {
          // Generic failure, or the server rejected an already-force request.
          // Do not re-open: a forced retry that still conflicts would otherwise
          // loop the dialog forever. Surface the error instead.
          alert(body?.error || t('messages.deleteProjectFailed'));
        }
      }
    } catch (error) {
      logger.error('Error deleting project:', error);
      alert(t('messages.deleteProjectError'));
    } finally {
      setDeletingProjects((prev) => {
        const next = new Set(prev);
        next.delete(project.name);
        return next;
      });
    }
  }, [deleteConfirmation, getProjectSessions, onProjectDelete, t]);

  // Refs keep archiveProject identity stable so memoized project rows do not re-render
  // just because a callback dependency changed (single-flight guard lives in the ref).
  const archiveProjectDepsRef = useRef({ onProjectDelete, onRefresh, t });
  archiveProjectDepsRef.current = { onProjectDelete, onRefresh, t };
  const archivingProjectsRef = useRef<Set<string>>(new Set());

  /**
   * Non-destructive removal of an unavailable project (issue #16): POST
   * /api/projects/:name/archive only flips projects.isArchived — session files/history are kept.
   * The row is then removed from local state and the server list is refreshed.
   */
  const archiveProject = useCallback(async (project: Project) => {
    if (archivingProjectsRef.current.has(project.name)) {
      return;
    }
    archivingProjectsRef.current.add(project.name);
    setArchivingProjects((prev) => new Set([...prev, project.name]));

    const { onProjectDelete: notifyProjectDeleted, onRefresh: refreshProjects, t: translate } = archiveProjectDepsRef.current;

    try {
      // Send the exact directory so a lossy name (x_y vs x/y) can never archive the wrong project.
      const response = await api.archiveProject(project.name, project.path || project.fullPath);
      if (!response.ok) {
        const error = (await response.json().catch(() => ({}))) as { error?: string };
        alert(error.error || translate('messages.archiveProjectFailed'));
        return;
      }

      notifyProjectDeleted?.(project.name);
      await refreshProjects();
    } catch (error) {
      logger.error('[Sidebar] Error archiving project:', error);
      alert(translate('messages.archiveProjectError'));
    } finally {
      archivingProjectsRef.current.delete(project.name);
      setArchivingProjects((prev) => {
        const next = new Set(prev);
        next.delete(project.name);
        return next;
      });
    }
  }, []);

  const loadMoreSessions = useCallback(
    async (project: Project) => {
      const hasMoreOverride = projectHasMoreOverrides[project.name];
      const canLoadMore =
        hasMoreOverride !== undefined ? hasMoreOverride : project.sessionMeta?.hasMore === true;
      if (!canLoadMore || loadingSessions[project.name]) {
        return;
      }

      setLoadingSessions((prev) => ({ ...prev, [project.name]: true }));

      try {
        const loadedSessions = [
          ...(project.sessions || []),
          ...(additionalSessions[project.name] || []),
        ];
        const loadedRootCount = loadedSessions.filter((session) => !session.forkParentId).length;
        const response = await api.sessions(project.name, 15, loadedRootCount);

        if (!response.ok) {
          return;
        }

        const result = (await response.json()) as {
          sessions?: ProjectSession[];
          hasMore?: boolean;
        };

        setAdditionalSessions((prev) => ({
          ...prev,
          [project.name]: [...(prev[project.name] || []), ...(result.sessions || [])],
        }));

        if (result.hasMore === false) {
          // Keep hasMore state in local hook state instead of mutating the project prop object.
          setProjectHasMoreOverrides((prev) => ({ ...prev, [project.name]: false }));
        }
      } catch (error) {
        logger.error('Error loading more sessions:', error);
      } finally {
        setLoadingSessions((prev) => ({ ...prev, [project.name]: false }));
      }
    },
    [additionalSessions, loadingSessions, projectHasMoreOverrides],
  );

  const handleProjectSelect = useCallback(
    (project: Project) => {
      onProjectSelect(project);
      setCurrentProject(project);
    },
    [onProjectSelect, setCurrentProject],
  );

  const refreshProjects = useCallback(async () => {
    setIsRefreshing(true);
    try {
      await onRefresh();
    } finally {
      setIsRefreshing(false);
    }
  }, [onRefresh]);

  const updateSessionSummary = useCallback(
    async (_projectName: string, sessionId: string, summary: string, provider: SessionProvider) => {
      const trimmed = summary.trim();
      if (!trimmed) {
        setEditingSession(null);
        setEditingSessionName('');
        return;
      }
      try {
        const response = await api.renameSession(sessionId, trimmed, provider);
        if (response.ok) {
          await onRefresh();
        } else {
          logger.error('[Sidebar] Failed to rename session:', response.status);
          alert(t('messages.renameSessionFailed'));
        }
      } catch (error) {
        logger.error('[Sidebar] Error renaming session:', error);
        alert(t('messages.renameSessionError'));
      } finally {
        setEditingSession(null);
        setEditingSessionName('');
      }
    },
    [onRefresh, t],
  );

  const collapseSidebar = useCallback(() => {
    setSidebarVisible(false);
  }, [setSidebarVisible]);

  const expandSidebar = useCallback(() => {
    setSidebarVisible(true);
  }, [setSidebarVisible]);

  return {
    isSidebarCollapsed,
    expandedProjects,
    editingProject,
    showNewProject,
    editingName,
    loadingSessions,
    additionalSessions,
    initialSessionsLoaded,
    currentTime,
    projectSortOrder,
    isRefreshing,
    editingSession,
    editingSessionName,
    searchFilter,
    deletingProjects,
    archivingProjects,
    archiveProject,
    deleteConfirmation,
    sessionDeleteConfirmation,
    isDeletingSession,
    showVersionModal,
    starredProjects,
    recentsTagLimit,
    cleanMode,
    filteredProjects,
    toggleProject,
    handleSessionClick,
    toggleStarProject,
    isProjectStarred,
    getProjectSessions,
    startEditing,
    cancelEditing,
    saveProjectName,
    showDeleteSessionConfirmation,
    confirmDeleteSession,
    forkSession,
    forkingSessionId,
    requestProjectDelete,
    confirmDeleteProject,
    loadMoreSessions,
    handleProjectSelect,
    refreshProjects,
    updateSessionSummary,
    collapseSidebar,
    expandSidebar,
    setShowNewProject,
    setEditingName,
    setEditingSession,
    setEditingSessionName,
    searchMode,
    setSearchMode,
    conversationResults,
    isSearching,
    searchProgress,
    clearConversationResults: useCallback(() => {
      searchSeqRef.current += 1;
      if (eventSourceRef.current) {
        eventSourceRef.current.close();
        eventSourceRef.current = null;
      }
      setIsSearching(false);
      setSearchProgress(null);
      setConversationResults(null);
    }, []),
    setSearchFilter,
    setDeleteConfirmation,
    setSessionDeleteConfirmation,
    setShowVersionModal,
  };
}
