import { useMemo, useState, useEffect, useRef, useCallback, useSyncExternalStore, type ReactNode } from 'react';
import { Clock, Folder, MessageSquare, Search } from 'lucide-react';
import type { TFunction } from 'i18next';
import { ScrollArea } from '../../../../shared/view/ui';
import type { Project, ProjectSession } from '../../../../types/app';
import type { ReleaseInfo } from '../../../../types/sharedTypes';
import type { ConversationSearchResults, SearchProgress } from '../../hooks/useSidebarController';
import SidebarFooter from './SidebarFooter';
import SidebarHeader from './SidebarHeader';
import SidebarProjectList, { type SidebarProjectListProps } from './SidebarProjectList';
import SidebarSessionItem from './SidebarSessionItem';
import { compareSessionActivity, getProjectColor, getSessionTime, hasSessionActivityAfter } from '../../utils/utils';
import { cn } from '../../../../lib/utils';
import { api, authenticatedFetch } from '../../../../utils/api';
import { forkTreeStore } from '../../utils/forkTreeStore';
import { buildForkTree } from '../../utils/forkTree';
import { buildSessionListSignature } from '../../utils/sessionListSignature';
import { FavoriteGroupsProvider, FavoriteGroupsView, FavoriteSessionButton } from './FavoriteGroups';

type SearchMode = 'projects' | 'conversations' | 'recent' | 'favorites';

function HighlightedSnippet({
  snippet,
  highlights,
}: {
  snippet: string;
  highlights: { start: number; end: number }[];
}) {
  const parts: ReactNode[] = [];
  let cursor = 0;
  for (const h of highlights) {
    if (h.start > cursor) {
      parts.push(snippet.slice(cursor, h.start));
    }
    parts.push(
      <mark key={h.start} className="rounded-sm bg-yellow-200 px-0.5 text-foreground dark:bg-yellow-800">
        {snippet.slice(h.start, h.end)}
      </mark>,
    );
    cursor = h.end;
  }
  if (cursor < snippet.length) {
    parts.push(snippet.slice(cursor));
  }
  return <span className="text-xs leading-relaxed text-muted-foreground">{parts}</span>;
}

type SidebarContentProps = {
  isPWA: boolean;
  isMobile: boolean;
  isLoading: boolean;
  projects: Project[];
  searchFilter: string;
  onSearchFilterChange: (value: string) => void;
  onClearSearchFilter: () => void;
  searchMode: SearchMode;
  onSearchModeChange: (mode: SearchMode) => void;
  conversationResults: ConversationSearchResults | null;
  isSearching: boolean;
  searchProgress: SearchProgress | null;
  onConversationResultClick: (
    projectName: string,
    sessionId: string,
    provider: string,
    messageTimestamp?: string | null,
    messageSnippet?: string | null,
  ) => void;
  onRefresh: () => void;
  isRefreshing: boolean;
  onCreateProject: () => void;
  onCollapseSidebar: () => void;
  updateAvailable: boolean;
  releaseInfo: ReleaseInfo | null;
  latestVersion: string | null;
  currentVersion: string;
  onShowVersionModal: () => void;
  onShowSettings: () => void;
  projectListProps: SidebarProjectListProps;
  scrollToProjectToken?: number;
  scrollToProjectName?: string | null;
  recentsTagLimit?: number;
  cleanMode?: boolean;
  t: TFunction;
};

export default function SidebarContent({
  isPWA,
  isMobile,
  isLoading,
  projects,
  searchFilter,
  onSearchFilterChange,
  onClearSearchFilter,
  searchMode,
  onSearchModeChange,
  conversationResults,
  isSearching,
  searchProgress,
  onConversationResultClick,
  onRefresh,
  isRefreshing,
  onCreateProject,
  onCollapseSidebar,
  updateAvailable,
  releaseInfo,
  latestVersion,
  currentVersion,
  onShowVersionModal,
  onShowSettings,
  projectListProps,
  scrollToProjectToken = 0,
  scrollToProjectName = null,
  recentsTagLimit = 10,
  cleanMode = false,
  t,
}: SidebarContentProps) {
  const showConversationSearch =
    (searchMode === 'conversations' || searchMode === 'recent') && searchFilter.trim().length >= 2;
  const hasPartialResults = conversationResults && conversationResults.results.length > 0;

  const RECENT_PAGE_SIZE = 10;
  const RECENT_FETCH_SIZE = 50;
  const [visibleCount, setVisibleCount] = useState(RECENT_PAGE_SIZE);
  const [globalRecentSessions, setGlobalRecentSessions] = useState<ProjectSession[]>([]);
  const [globalRecentOffset, setGlobalRecentOffset] = useState(0);
  const [globalRecentHasMore, setGlobalRecentHasMore] = useState(false);
  const [isLoadingGlobalRecents, setIsLoadingGlobalRecents] = useState(false);
  const isLoadingGlobalRecentsRef = useRef(false);
  const sentinelRef = useRef<HTMLDivElement>(null);
  const scrollAreaRef = useRef<HTMLDivElement>(null);
  const [scrollTargetProject, setScrollTargetProject] = useState<string | null>(null);

  const [hiddenSessions, setHiddenSessions] = useState<Map<string, string>>(new Map());
  // Server default is "hidden" (app_config.scheduled_task_hide_sessions); keep the same
  // initial value so the first paint does not flash the scheduled-task sessions.
  const [hideScheduledTaskSessions, setHideScheduledTaskSessions] = useState(true);
  // Fork-tree state — the toggle now lives in the SidebarHeader (cross-tab),
  // but Recents still reads mode + collapsed set to render its tree.
  const forkTreeMode = useSyncExternalStore(forkTreeStore.subscribe, forkTreeStore.getMode, forkTreeStore.getMode);
  const collapsedForkIds = useSyncExternalStore(
    forkTreeStore.subscribe,
    forkTreeStore.getCollapsed,
    forkTreeStore.getCollapsed,
  );
  const toggleCollapseFork = useCallback((sessionId: string) => {
    forkTreeStore.toggleCollapse(sessionId);
  }, []);

  useEffect(() => {
    authenticatedFetch('/api/settings/automations')
      .then((res) => res.json())
      .then((data) => {
        if (typeof data?.hideScheduledTaskSessions === 'boolean') {
          setHideScheduledTaskSessions(data.hideScheduledTaskSessions);
        }
      })
      .catch(() => {
        /* keep the server-matching default (hidden) */
      });
  }, []);

  useEffect(() => {
    if (searchMode === 'projects' && scrollTargetProject) {
      requestAnimationFrame(() => {
        const el = scrollAreaRef.current?.querySelector<HTMLElement>(
          `[data-project-name="${CSS.escape(scrollTargetProject)}"]`,
        );
        el?.scrollIntoView({ behavior: 'smooth', block: 'start' });
        setScrollTargetProject(null);
      });
    }
  }, [searchMode, scrollTargetProject]);

  useEffect(() => {
    if (!scrollToProjectName || scrollToProjectToken === 0) return;
    onSearchModeChange('projects');
    setScrollTargetProject(scrollToProjectName);
  }, [scrollToProjectToken, scrollToProjectName]);

  const hideSession = useCallback(async (sessionId: string, provider: string, lastActivity: string) => {
    const key = `${sessionId}:${provider}`;
    setHiddenSessions((prev) => new Map(prev).set(key, lastActivity));
    try {
      const response = await authenticatedFetch(`/api/sessions/${sessionId}/hide`, {
        method: 'POST',
        body: JSON.stringify({ provider, lastActivity }),
      });
      if (!response.ok) {
        throw new Error(`Failed to hide session: ${response.status}`);
      }
    } catch (error) {
      console.error('[Sidebar] Failed to hide session:', error);
      setHiddenSessions((prev) => {
        const next = new Map(prev);
        next.delete(key);
        return next;
      });
    }
  }, []);

  const toggleScheduledTaskSessions = useCallback(async () => {
    const next = !hideScheduledTaskSessions;
    setHideScheduledTaskSessions(next);
    try {
      await authenticatedFetch('/api/settings/automations', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ hideScheduledTaskSessions: next }),
      });
    } catch {
      /* keep the optimistic state; the next settings load restores the server value */
    }
    // Hiding is presentation only: the sessions stay in the payload (so a session URL still
    // resolves) and the client filters the list, so no refetch is needed.
  }, [hideScheduledTaskSessions]);

  // A refresh requested while a fetch is already in flight must not be dropped, otherwise a
  // session that arrived mid-load (most visibly a fork) stays invisible until the next view switch.
  const reloadGlobalRecentsPendingRef = useRef(false);

  const loadGlobalRecents = useCallback(async function loadRecents(offset: number, replace: boolean) {
    if (isLoadingGlobalRecentsRef.current) {
      if (replace) reloadGlobalRecentsPendingRef.current = true;
      return;
    }
    isLoadingGlobalRecentsRef.current = true;
    setIsLoadingGlobalRecents(true);
    try {
      const response = await api.recentSessions(RECENT_FETCH_SIZE, offset);
      if (!response.ok) {
        throw new Error(`Failed to load recent sessions: ${response.status}`);
      }
      const result = (await response.json()) as {
        sessions?: ProjectSession[];
        hasMore?: boolean;
        offset?: number;
        limit?: number;
      };
      setGlobalRecentSessions((prev) => (replace ? result.sessions || [] : [...prev, ...(result.sessions || [])]));
      setGlobalRecentOffset((result.offset ?? offset) + (result.limit ?? RECENT_FETCH_SIZE));
      setGlobalRecentHasMore(result.hasMore === true);
    } catch (error) {
      console.error('[Sidebar] Failed to load global recent sessions:', error);
    } finally {
      isLoadingGlobalRecentsRef.current = false;
      setIsLoadingGlobalRecents(false);
      if (reloadGlobalRecentsPendingRef.current) {
        reloadGlobalRecentsPendingRef.current = false;
        void loadRecents(0, true);
      }
    }
  }, []);

  useEffect(() => {
    if (searchMode !== 'recent') return;
    setVisibleCount(RECENT_PAGE_SIZE);
    void loadGlobalRecents(0, true);
  }, [loadGlobalRecents, searchMode]);

  // Recents fetch once when the view opens, so a session that appears afterwards — a fork,
  // or a session created in another tab — never shows up on its own: the Projects list is
  // kept live by the "projects_updated" broadcast, but nothing re-fetches Recents. Watch the
  // set of session IDs the sidebar knows about and refetch when it changes. IDs only, not
  // lastActivity, which mutates on every streamed token.
  const visibleSessionSignature = useMemo(
    () => buildSessionListSignature(projectListProps.projects, projectListProps.getProjectSessions),
    [projectListProps.projects, projectListProps.getProjectSessions],
  );
  const lastSessionSignatureRef = useRef<string | null>(null);

  useEffect(() => {
    if (searchMode !== 'recent') {
      // Reset so re-entering the view uses the mode-entry fetch instead of double-fetching.
      lastSessionSignatureRef.current = null;
      return;
    }
    if (lastSessionSignatureRef.current === null || lastSessionSignatureRef.current === visibleSessionSignature) {
      lastSessionSignatureRef.current = visibleSessionSignature;
      return;
    }
    lastSessionSignatureRef.current = visibleSessionSignature;
    // Debounce: a burst of sessions (bulk indexing) should trigger one refetch.
    const timer = setTimeout(() => {
      void loadGlobalRecents(0, true);
    }, 300);
    return () => clearTimeout(timer);
  }, [visibleSessionSignature, searchMode, loadGlobalRecents]);

  const recentSessions = useMemo(() => {
    if (searchMode !== 'recent') return [];
    const all: Array<{
      session: ReturnType<typeof projectListProps.getProjectSessions>[number];
      project: Project;
    }> = [];
    const includedKeys = new Set<string>();
    const projectsByPath = new Map(
      projectListProps.filteredProjects.map((project) => [
        (project.fullPath || project.path || '').toLocaleLowerCase(),
        project,
      ]),
    );
    for (const session of globalRecentSessions) {
      const project = projectsByPath.get((session.projectPath || '').toLocaleLowerCase());
      if (project && session.__provider) {
        all.push({
          session: { ...session, __provider: session.__provider },
          project,
        });
        includedKeys.add(`${session.id}:${session.__provider}`);
      }
    }
    for (const project of projectListProps.filteredProjects) {
      for (const session of projectListProps.getProjectSessions(project)) {
        const key = `${session.id}:${session.__provider}`;
        const hiddenAt = hiddenSessions.get(key);
        if (
          hiddenAt &&
          !includedKeys.has(key) &&
          hasSessionActivityAfter(session, hiddenAt, projectListProps.processingSessionStartTimes?.get(session.id))
        ) {
          all.push({ session, project });
          includedKeys.add(key);
        }
      }
    }
    return all
      .filter(({ session }) => {
        if (hideScheduledTaskSessions && session.scheduledTaskOrigin) return false;
        const provider = session.__provider || 'claude';
        const hiddenAt = hiddenSessions.get(`${session.id}:${provider}`);
        const hasNewActivity = hiddenAt
          ? hasSessionActivityAfter(session, hiddenAt, projectListProps.processingSessionStartTimes?.get(session.id))
          : false;
        if (session.hiddenFromRecents && !hasNewActivity) return false;
        if (hiddenAt && !hasNewActivity) return false;
        return true;
      })
      .sort((a, b) => compareSessionActivity(a.session, b.session, projectListProps.processingSessionStartTimes));
  }, [searchMode, projectListProps, globalRecentSessions, hiddenSessions, hideScheduledTaskSessions]);

  const filteredProjectListProps = useMemo(() => {
    if (!hideScheduledTaskSessions) return projectListProps;
    return {
      ...projectListProps,
      getProjectSessions: (project: Parameters<typeof projectListProps.getProjectSessions>[0]) =>
        projectListProps.getProjectSessions(project).filter((s) => {
          if (hideScheduledTaskSessions && s.scheduledTaskOrigin) return false;
          return true;
        }),
    };
  }, [projectListProps, hideScheduledTaskSessions]);

  const [selectedProjectFilter, setSelectedProjectFilter] = useState<string | null>(null);

  const projectBadges = useMemo(() => {
    const seen = new Map<string, { project: Project; count: number }>();
    for (const { project } of recentSessions.slice(0, recentsTagLimit)) {
      const existing = seen.get(project.name);
      if (existing) {
        existing.count++;
      } else {
        seen.set(project.name, { project, count: 1 });
      }
    }
    return Array.from(seen.values()).sort((a, b) => b.count - a.count);
  }, [recentSessions, recentsTagLimit]);

  useEffect(() => {
    if (selectedProjectFilter && !projectBadges.some((b) => b.project.name === selectedProjectFilter)) {
      setSelectedProjectFilter(null);
    }
  }, [projectBadges, selectedProjectFilter]);

  useEffect(() => {
    setVisibleCount(RECENT_PAGE_SIZE);
  }, [searchMode, selectedProjectFilter]);

  const filteredRecentSessions = useMemo(() => {
    if (!selectedProjectFilter) return recentSessions;
    return recentSessions.filter(({ project }) => project.name === selectedProjectFilter);
  }, [recentSessions, selectedProjectFilter]);

  // Reorder the flat recents into a fork tree. Sort weight = newest leaf time in
  // each subtree, so a branch that just gained a fresh fork bubbles to the top.
  const recentTree = useMemo(() => {
    type Entry = (typeof filteredRecentSessions)[number];
    // buildForkTree needs SessionLike shape at the top level; wrap and unwrap.
    const wrapped = filteredRecentSessions.map((entry, idx) => ({
      id: entry.session.id,
      forkParentId: entry.session.forkParentId as string | undefined,
      lastActivity: projectListProps.processingSessionStartTimes?.has(entry.session.id)
        ? projectListProps.currentTime.toISOString()
        : getSessionTime(entry.session),
      createdAt: entry.session.createdAt as string | undefined,
      __idx: idx,
    }));
    const nodes = buildForkTree(wrapped, {
      collapsedIds: collapsedForkIds,
      enabled: forkTreeMode,
    });
    return nodes.map((n) => ({
      ...filteredRecentSessions[n.session.__idx],
      depth: n.depth,
      hasChildren: n.hasChildren,
      isCollapsed: n.isCollapsed,
    })) as Array<Entry & { depth: number; hasChildren: boolean; isCollapsed: boolean }>;
  }, [
    filteredRecentSessions,
    forkTreeMode,
    collapsedForkIds,
    projectListProps.currentTime,
    projectListProps.processingSessionStartTimes,
  ]);

  const loadMore = useCallback(() => {
    if (visibleCount < recentTree.length) {
      setVisibleCount((prev) => prev + RECENT_PAGE_SIZE);
    } else if (globalRecentHasMore && !isLoadingGlobalRecents) {
      void loadGlobalRecents(globalRecentOffset, false);
    }
  }, [
    globalRecentHasMore,
    globalRecentOffset,
    isLoadingGlobalRecents,
    loadGlobalRecents,
    recentTree.length,
    visibleCount,
  ]);

  useEffect(() => {
    const sentinel = sentinelRef.current;
    if (!sentinel) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries[0].isIntersecting) loadMore();
      },
      { threshold: 0.1 },
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [loadMore, filteredRecentSessions.length, visibleCount]);

  return (
    <FavoriteGroupsProvider t={t}>
    <div className="flex h-full w-full flex-col bg-background/80 backdrop-blur-sm md:select-none" style={{}}>
      <SidebarHeader
        isPWA={isPWA}
        isMobile={isMobile}
        isLoading={isLoading}
        projectsCount={projects.length}
        searchFilter={searchFilter}
        onSearchFilterChange={onSearchFilterChange}
        onClearSearchFilter={onClearSearchFilter}
        searchMode={searchMode}
        onSearchModeChange={onSearchModeChange}
        onRefresh={onRefresh}
        isRefreshing={isRefreshing}
        onCreateProject={onCreateProject}
        onCollapseSidebar={onCollapseSidebar}
        hideScheduledTaskSessions={hideScheduledTaskSessions}
        onToggleScheduledTaskSessions={() => { void toggleScheduledTaskSessions(); }}
        cleanMode={cleanMode}
        t={t}
      />

      <ScrollArea ref={scrollAreaRef} className="flex-1 overflow-y-auto overscroll-contain md:px-1.5 md:py-2">
        {searchMode === 'favorites' ? (
          <FavoriteGroupsView filter={searchFilter} t={t} onSessionSelect={session => {
            const project = projects.find(item => (item.fullPath || item.path) === session.projectPath);
            projectListProps.onSessionSelect(session, project?.name || session.__projectName || '');
          }} />
        ) : searchMode === 'recent' && !showConversationSearch ? (
          <div className="space-y-1 px-2 py-1">
            {/* Project filter badges */}
            {projectBadges.length > 0 && (
              <div className="flex flex-wrap gap-1.5 pb-2 pt-1">
                {projectBadges.map(({ project, count }) => {
                  const color = getProjectColor(project.name);
                  const isSelected = selectedProjectFilter === project.name;
                  return (
                    <button
                      key={project.name}
                      type="button"
                      aria-pressed={isSelected}
                      onClick={() => setSelectedProjectFilter(isSelected ? null : project.name)}
                      className="flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-medium transition-all"
                      style={{
                        background: isSelected ? color.dot : color.bg,
                        border: `1px solid ${isSelected ? color.dot : color.border}`,
                        color: isSelected ? '#ffffff' : color.text,
                      }}
                    >
                      <span className="max-w-[80px] truncate">{project.displayName || project.name}</span>
                      <span style={{ opacity: isSelected ? 0.85 : 0.7 }}>{count}</span>
                    </button>
                  );
                })}
              </div>
            )}
            {filteredRecentSessions.length === 0 ? (
              <div className="px-4 py-12 text-center">
                <Clock className="mx-auto mb-3 h-8 w-8 text-muted-foreground/40" />
                <p className="text-sm text-muted-foreground">
                  {selectedProjectFilter ? 'No recent sessions for this project' : 'No recent sessions'}
                </p>
              </div>
            ) : (
              recentTree.slice(0, visibleCount).map(({ session, project, depth, hasChildren, isCollapsed }) => {
                const color = getProjectColor(project.name);
                return (
                  <SidebarSessionItem
                    key={`${project.name}-${session.id}`}
                    variant="recents"
                    project={project}
                    session={session}
                    depth={depth}
                    hasChildren={hasChildren}
                    isCollapsed={isCollapsed}
                    onToggleCollapse={() => toggleCollapseFork(session.id)}
                    currentTime={projectListProps.currentTime}
                    isProcessing={projectListProps.processingSessions?.has(session.id) ?? false}
                    processingStartTime={projectListProps.processingSessionStartTimes?.get(session.id)}
                    isRead={session.isRead || (projectListProps.readSessionIds?.has(session.id) ?? false)}
                    projectColorDot={color.dot}
                    projectDisplayName={project.displayName || project.name}
                    onSessionSelect={projectListProps.onSessionSelect}
                    onHideSession={() =>
                      hideSession(
                        session.id,
                        session.__provider || 'claude',
                        session.lastActivity || session.createdAt || '',
                      )
                    }
                    onDeleteSession={projectListProps.onDeleteSession}
                    onForkSession={projectListProps.onForkSession}
                    isForking={projectListProps.forkingSessionId === session.id}
                    onRenameSession={projectListProps.onSaveEditingSession}
                    onProjectNavigate={(proj) => {
                      setScrollTargetProject(proj.name);
                      onSearchModeChange('projects');
                      if (!projectListProps.expandedProjects.has(proj.name)) {
                        projectListProps.onToggleProject(proj.name);
                      }
                    }}
                    t={t}
                  />
                );
              })
            )}
            {(visibleCount < filteredRecentSessions.length || globalRecentHasMore) && (
              <div ref={sentinelRef} className="h-4" />
            )}
          </div>
        ) : showConversationSearch ? (
          isSearching && !hasPartialResults ? (
            <div className="px-4 py-12 text-center md:py-8">
              <div className="mx-auto mb-4 flex h-12 w-12 items-center justify-center rounded-lg bg-muted md:mb-3">
                <div className="h-6 w-6 animate-spin rounded-full border-2 border-muted-foreground border-t-transparent" />
              </div>
              <p className="text-sm text-muted-foreground">{t('search.searching')}</p>
              {searchProgress && (
                <p className="mt-1 text-xs text-muted-foreground/60">
                  {t('search.projectsScanned', {
                    count: searchProgress.scannedProjects,
                  })}
                  /{searchProgress.totalProjects}
                </p>
              )}
            </div>
          ) : !isSearching && conversationResults && conversationResults.results.length === 0 ? (
            <div className="px-4 py-12 text-center md:py-8">
              <div className="mx-auto mb-4 flex h-12 w-12 items-center justify-center rounded-lg bg-muted md:mb-3">
                <Search className="h-6 w-6 text-muted-foreground" />
              </div>
              <h3 className="mb-2 text-base font-medium text-foreground md:mb-1">{t('search.noResults')}</h3>
              <p className="text-sm text-muted-foreground">{t('search.tryDifferentQuery')}</p>
            </div>
          ) : hasPartialResults ? (
            <div className="space-y-3 px-2">
              <div className="flex items-center justify-between px-1">
                <p className="text-xs text-muted-foreground">
                  {t('search.matches', {
                    count: conversationResults.totalMatches,
                  })}
                </p>
                {isSearching && searchProgress && (
                  <div className="flex items-center gap-1.5">
                    <div className="h-3 w-3 animate-spin rounded-full border-[1.5px] border-muted-foreground/40 border-t-primary" />
                    <p className="text-[10px] text-muted-foreground/60">
                      {searchProgress.scannedProjects}/{searchProgress.totalProjects}
                    </p>
                  </div>
                )}
              </div>
              {isSearching && searchProgress && (
                <div className="mx-1 h-0.5 overflow-hidden rounded-full bg-muted">
                  <div
                    className="h-full rounded-full bg-primary/60 transition-all duration-300"
                    style={{
                      width: `${Math.round((searchProgress.scannedProjects / searchProgress.totalProjects) * 100)}%`,
                    }}
                  />
                </div>
              )}
              {conversationResults.results.map((projectResult) => (
                <div key={projectResult.projectName} className="space-y-1">
                  <div className="flex items-center gap-1.5 px-1 py-1">
                    <Folder className="h-3 w-3 flex-shrink-0 text-muted-foreground" />
                    <span className="truncate text-xs font-medium text-foreground">
                      {projectResult.projectDisplayName}
                    </span>
                  </div>
                  {projectResult.sessions.map((session) => (
                    <div key={`${projectResult.projectName}-${session.sessionId}`} className="relative">
                    <button
                      className="w-full rounded-md py-2 pl-2 pr-8 text-left transition-colors hover:bg-accent/50"
                      onClick={() =>
                        onConversationResultClick(
                          projectResult.projectName,
                          session.sessionId,
                          session.provider || session.matches[0]?.provider || 'claude',
                          session.matches[0]?.timestamp,
                          session.matches[0]?.snippet,
                        )
                      }
                    >
                      <div className="mb-1 flex items-center gap-1.5">
                        <MessageSquare className="h-3 w-3 flex-shrink-0 text-primary" />
                        <span className="truncate text-xs font-medium text-foreground">{session.sessionSummary}</span>
                        {session.provider && session.provider !== 'claude' && (
                          <span className="flex-shrink-0 rounded bg-muted px-1 py-0.5 text-[9px] uppercase text-muted-foreground">
                            {session.provider}
                          </span>
                        )}
                      </div>
                      <div className="space-y-1 pl-4">
                        {session.matches.map((match, idx) => (
                          <div key={idx} className="flex items-start gap-1">
                            <span className="mt-0.5 flex-shrink-0 text-[10px] font-medium uppercase text-muted-foreground/60">
                              {match.role === 'user' ? 'U' : 'A'}
                            </span>
                            <HighlightedSnippet snippet={match.snippet} highlights={match.highlights} />
                          </div>
                        ))}
                      </div>
                    </button>
                    <div className="absolute right-0 top-1">
                      <FavoriteSessionButton session={{
                        id: session.sessionId,
                        summary: session.sessionSummary,
                        __provider: session.provider || session.matches[0]?.provider || 'claude',
                      }} t={t} />
                    </div>
                    </div>
                  ))}
                </div>
              ))}
            </div>
          ) : null
        ) : (
          <SidebarProjectList {...filteredProjectListProps} />
        )}
      </ScrollArea>

      <SidebarFooter
        updateAvailable={updateAvailable}
        releaseInfo={releaseInfo}
        latestVersion={latestVersion}
        currentVersion={currentVersion}
        onShowVersionModal={onShowVersionModal}
        onShowSettings={onShowSettings}
        cleanMode={cleanMode}
        t={t}
      />
    </div>
    </FavoriteGroupsProvider>
  );
}
