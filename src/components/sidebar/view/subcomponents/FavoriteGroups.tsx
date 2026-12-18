import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { Archive, ArchiveRestore, Check, ChevronDown, ChevronRight, ChevronsDown, ChevronsUp, GitFork, GripVertical, MoveUp, Pencil, Plus, Star, Trash2, X } from 'lucide-react';
import type { TFunction } from 'i18next';
import type { ProjectSession } from '../../../../types/app';
import type { SessionWithProvider } from '../../types/types';
import { authenticatedFetch } from '../../../../utils/api';
import { buildForkTree } from '../../utils/forkTree';

type FavoriteGroup = {
  id: string;
  name: string;
  archived: boolean;
  sessions: SessionWithProvider[];
};
type FavoritesState = {
  groups: FavoriteGroup[];
  busy: boolean;
  loading: boolean;
  error: string | null;
  refresh: () => Promise<void>;
  mutate: (route: string, method: string, body?: object) => Promise<boolean>;
  openPicker: (session: SessionWithProvider, trigger: HTMLButtonElement) => void;
};
const FavoritesContext = createContext<FavoritesState | null>(null);

async function request(route: string, method = 'GET', body?: object): Promise<unknown> {
  const response = await authenticatedFetch(`/api/favorites${route}`, {
    method,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!response.ok) {
    const data = await response.json() as { error?: string };
    throw new Error(data.error || `Favorites request failed (${response.status})`);
  }
  return response.status === 204 ? undefined : response.json();
}

export function FavoriteGroupsProvider({ children, t }: { children: ReactNode; t: TFunction }) {
  const [groups, setGroups] = useState<FavoriteGroup[]>([]);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<SessionWithProvider | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const busyRef = useRef(false);
  const loadVersionRef = useRef(0);

  const load = useCallback(async () => {
    const version = ++loadVersionRef.current;
    const data = await request('') as { groups?: FavoriteGroup[] };
    if (!Array.isArray(data.groups)) throw new Error('Invalid favorite groups response');
    if (version === loadVersionRef.current) setGroups(data.groups);
  }, []);
  const refresh = useCallback(async () => {
    try {
      await load();
      setError(null);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setLoading(false);
    }
  }, [load]);
  useEffect(() => {
    void refresh();
    window.addEventListener('focus', refresh);
    return () => window.removeEventListener('focus', refresh);
  }, [refresh]);

  const mutate = useCallback(async (route: string, method: string, body?: object) => {
    if (busyRef.current) return false;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    try {
      await request(route, method, body);
      await load();
      return true;
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
      return false;
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }, [load]);
  const closePicker = () => {
    setSelected(null);
    triggerRef.current?.focus();
  };
  const value: FavoritesState = {
    groups, busy, loading, error, refresh, mutate,
    openPicker: (session, trigger) => {
      triggerRef.current = trigger;
      setError(null);
      setSelected(session);
    },
  };
  const membership = selected && groups.find(group =>
    group.sessions.some(session => session.id === selected.id && session.__provider === selected.__provider));

  return (
    <FavoritesContext.Provider value={value}>
      {children}
      {selected && (
        <div className="fixed inset-0 z-[100] flex items-center justify-center bg-black/50 p-4">
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="favorite-picker-title"
            className="w-full max-w-sm space-y-3 rounded-xl border border-border bg-background p-4 shadow-xl"
            onKeyDown={event => {
              if (event.key === 'Escape' && !busy) closePicker();
              if (event.key !== 'Tab') return;
              const controls = [...event.currentTarget.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled)')];
              const first = controls[0];
              const last = controls[controls.length - 1];
              if (event.shiftKey && document.activeElement === first) {
                event.preventDefault();
                last?.focus();
              } else if (!event.shiftKey && document.activeElement === last) {
                event.preventDefault();
                first?.focus();
              }
            }}
          >
            <div className="flex items-center justify-between gap-2">
              <h2 id="favorite-picker-title" className="text-sm font-semibold">{t('favorites.manage')}</h2>
              <button type="button" onClick={closePicker} disabled={busy} aria-label={t('favorites.close')} autoFocus>
                <X className="h-4 w-4" />
              </button>
            </div>
            <p className="truncate text-xs text-muted-foreground">{selected.summary || selected.title || selected.id}</p>
            {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
            {membership ? (
              <div className="space-y-2 text-xs">
                <p>{t('favorites.belongsTo', { name: membership.name })}</p>
                <button
                  type="button" disabled={busy}
                  className="rounded border border-border px-2 py-1"
                  onClick={() => { void mutate(
                    `/${membership.id}/sessions/${encodeURIComponent(selected.id)}?provider=${selected.__provider}`, 'DELETE',
                  ); }}
                >{t('favorites.remove')}</button>
              </div>
            ) : <p className="text-xs text-muted-foreground">{t('favorites.chooseGroup')}</p>}
            {groups.filter(group => !group.archived).map(group => (
              <button
                type="button" key={group.id} disabled={busy || Boolean(membership)}
                className="block w-full truncate rounded-md border border-border px-3 py-2 text-left text-sm hover:bg-accent disabled:opacity-50"
                onClick={async () => {
                  if (await mutate(`/${group.id}/sessions`, 'POST', { sessionId: selected.id, provider: selected.__provider })) {
                    closePicker();
                  }
                }}
              >{group.name}</button>
            ))}
            <CreateGroup t={t} />
          </div>
        </div>
      )}
    </FavoritesContext.Provider>
  );
}

function CreateGroup({ t }: { t: TFunction }) {
  const favorites = useContext(FavoritesContext)!;
  const [name, setName] = useState('');
  return (
    <form className="flex gap-1" onSubmit={async event => {
      event.preventDefault();
      if (await favorites.mutate('', 'POST', { name: name.trim() })) setName('');
    }}>
      <input
        aria-label={t('favorites.groupName')} placeholder={t('favorites.groupName')}
        value={name} onChange={event => setName(event.target.value)} maxLength={100}
        className="min-w-0 flex-1 rounded-md border border-border bg-background px-2 py-1.5 text-xs"
      />
      <button
        type="submit" disabled={favorites.busy || !name.trim()} title={t('favorites.createGroup')}
        aria-label={t('favorites.createGroup')} className="rounded-md border border-border px-2 disabled:opacity-50"
      ><Plus className="h-4 w-4" /></button>
    </form>
  );
}

export function FavoriteSessionButton({ session, t }: { session: SessionWithProvider; t: TFunction }) {
  const favorites = useContext(FavoritesContext);
  if (!favorites) return null;
  const saved = favorites.groups.some(group =>
    group.sessions.some(member => member.id === session.id && member.__provider === session.__provider));
  return (
    <button
      type="button" title={t('favorites.manage')} aria-label={t('favorites.manage')}
      aria-pressed={saved} disabled={favorites.loading}
      onClick={event => {
        event.stopPropagation();
        favorites.openPicker(session, event.currentTarget);
      }}
      className="flex h-6 w-6 flex-shrink-0 items-center justify-center rounded hover:bg-accent disabled:opacity-50"
    ><Star className={`h-3 w-3 ${saved ? 'fill-amber-400 text-amber-500' : 'text-muted-foreground'}`} /></button>
  );
}

export function FavoriteGroupsView({
  filter, onSessionSelect, t,
}: {
  filter: string;
  onSessionSelect: (session: SessionWithProvider) => void;
  t: TFunction;
}) {
  const favorites = useContext(FavoritesContext)!;
  const [archiveOpen, setArchiveOpen] = useState(false);
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editedName, setEditedName] = useState('');
  const draggedId = useRef<string | null>(null);
  const { refresh } = favorites;
  useEffect(() => { void refresh(); }, [refresh]);
  const query = filter.trim().toLocaleLowerCase();
  const matches = (session: ProjectSession) =>
    (session.summary || session.title || session.id).toLocaleLowerCase().includes(query);
  const groups = favorites.groups.filter(group =>
    group.name.toLocaleLowerCase().includes(query) || group.sessions.some(matches));
  const archived = groups.filter(group => group.archived);
  const reorder = (group: FavoriteGroup, destination: number) => {
    const peers = favorites.groups.filter(item => item.archived === group.archived);
    const ids = peers.map(item => item.id);
    const current = ids.indexOf(group.id);
    if (query || favorites.busy || current < 0 || current === destination) return;
    ids.splice(current, 1);
    ids.splice(destination, 0, group.id);
    void favorites.mutate('/order', 'PUT', { archived: group.archived, groupIds: ids });
  };
  const renderGroup = (group: FavoriteGroup) => {
    const peers = favorites.groups.filter(item => item.archived === group.archived);
    const index = peers.findIndex(item => item.id === group.id);
    const canSort = !query && !favorites.busy;
    const sessions = !query || group.name.toLocaleLowerCase().includes(query)
      ? group.sessions : group.sessions.filter(matches);
    const tree = buildForkTree(sessions.map(session => ({
      id: `${session.__provider}:${session.id}`,
      forkParentId: session.forkParentId ? `${session.__provider}:${session.forkParentId}` : null,
      lastActivity: session.lastActivity,
      original: session,
    })));
    const expanded = !collapsed.has(group.id);
    return (
      <section key={group.id} data-testid={`favorite-group-${group.id}`} className="rounded-md border border-border/60"
        onDragOver={event => {
          if (canSort && peers.some(item => item.id === draggedId.current)) event.preventDefault();
        }}
        onDrop={event => {
          const source = peers.find(item => item.id === draggedId.current);
          if (!canSort || !source) return;
          event.preventDefault();
          const header = event.currentTarget.firstElementChild?.getBoundingClientRect();
          if (!header) return;
          const before = event.clientY < header.top + header.height / 2;
          const sourceIndex = peers.indexOf(source);
          const destination = index + (before ? 0 : 1) - (sourceIndex < index + (before ? 0 : 1) ? 1 : 0);
          reorder(source, destination);
          draggedId.current = null;
        }}
      >
        <div className="flex items-center gap-1 p-1">
          <button type="button" draggable={canSort} disabled={!canSort}
            aria-label={t('favorites.dragGroup')} title={t('favorites.dragGroup')}
            className="cursor-grab text-muted-foreground disabled:cursor-default disabled:opacity-50"
            onDragStart={event => {
              draggedId.current = group.id;
              event.dataTransfer.effectAllowed = 'move';
              event.dataTransfer.setData('text/plain', group.id);
            }}
            onDragEnd={() => { draggedId.current = null; }}
          ><GripVertical className="h-3.5 w-3.5" /></button>
          {editingId === group.id ? (
            <form className="flex min-w-0 flex-1 items-center gap-1" onSubmit={async event => {
              event.preventDefault();
              if (await favorites.mutate(`/${group.id}`, 'PATCH', { name: editedName.trim() })) setEditingId(null);
            }}>
              <input
                autoFocus aria-label={t('favorites.groupName')} maxLength={100}
                value={editedName} onChange={event => setEditedName(event.target.value)}
                onKeyDown={event => { if (event.key === 'Escape') setEditingId(null); }}
                className="min-w-0 flex-1 rounded border border-border bg-background px-2 py-1 text-xs"
              />
              <button type="submit" disabled={favorites.busy || !editedName.trim()}
                aria-label={t('favorites.saveGroupName')} title={t('favorites.saveGroupName')}
                className="rounded p-1 hover:bg-accent disabled:opacity-50"><Check className="h-3.5 w-3.5" /></button>
              <button type="button" disabled={favorites.busy} onClick={() => setEditingId(null)}
                aria-label={t('favorites.cancelRename')} title={t('favorites.cancelRename')}
                className="rounded p-1 hover:bg-accent disabled:opacity-50"><X className="h-3.5 w-3.5" /></button>
            </form>
          ) : (
          <button type="button" aria-expanded={expanded} className="flex min-w-0 flex-1 items-center gap-1 p-1 text-left text-xs font-medium"
            onClick={() => setCollapsed(previous => {
              const next = new Set(previous);
              if (next.has(group.id)) next.delete(group.id); else next.add(group.id);
              return next;
            })}
          >
            {expanded ? <ChevronDown className="h-3 w-3 shrink-0" /> : <ChevronRight className="h-3 w-3 shrink-0" />}
            <span className="truncate">{group.name}</span><span className="text-muted-foreground">({group.sessions.length})</span>
          </button>
          )}
          {editingId !== group.id && <button type="button" disabled={favorites.busy}
            aria-label={t('favorites.renameGroup')} title={t('favorites.renameGroup')}
            className="rounded p-1 text-muted-foreground hover:bg-accent disabled:opacity-50"
            onClick={() => { setEditingId(group.id); setEditedName(group.name); }}
          ><Pencil className="h-3.5 w-3.5" /></button>}
          <button type="button" disabled={!canSort || index === 0}
            aria-label={t('favorites.moveUp')} title={t('favorites.moveUp')}
            className="rounded p-1 text-muted-foreground hover:bg-accent disabled:opacity-50"
            onClick={() => reorder(group, index - 1)}><MoveUp className="h-3.5 w-3.5" /></button>
          <button type="button" disabled={!canSort || index === 0}
            aria-label={t('favorites.moveFirst')} title={t('favorites.moveFirst')}
            className="rounded p-1 text-muted-foreground hover:bg-accent disabled:opacity-50"
            onClick={() => reorder(group, 0)}><ChevronsUp className="h-3.5 w-3.5" /></button>
          <button type="button" disabled={!canSort || index === peers.length - 1}
            aria-label={t('favorites.moveLast')} title={t('favorites.moveLast')}
            className="rounded p-1 text-muted-foreground hover:bg-accent disabled:opacity-50"
            onClick={() => reorder(group, peers.length - 1)}><ChevronsDown className="h-3.5 w-3.5" /></button>
          <button
            type="button" disabled={favorites.busy}
            aria-label={t(group.archived ? 'favorites.restoreGroup' : 'favorites.archiveGroup')}
            title={t(group.archived ? 'favorites.restoreGroup' : 'favorites.archiveGroup')}
            className="rounded p-1 text-muted-foreground hover:bg-accent disabled:opacity-50"
            onClick={() => { void favorites.mutate(`/${group.id}`, 'PATCH', { archived: !group.archived }); }}
          >{group.archived ? <ArchiveRestore className="h-3.5 w-3.5" /> : <Archive className="h-3.5 w-3.5" />}</button>
          <button type="button" disabled={favorites.busy}
            aria-label={t('favorites.deleteGroup')} title={t('favorites.deleteGroup')}
            className="rounded p-1 text-muted-foreground hover:bg-accent disabled:opacity-50"
            onClick={() => {
              if (window.confirm(t('favorites.confirmDeleteGroup', { name: group.name }))) {
                void favorites.mutate(`/${group.id}`, 'DELETE');
              }
            }}
          ><Trash2 className="h-3.5 w-3.5" /></button>
        </div>
        {expanded && <div className="space-y-0.5 px-1 pb-1">
          {tree.map(({ session: node, depth }) => {
            const session = node.original;
            return (
              <div key={node.id} data-favorite-depth={depth} className="flex items-center gap-1"
                style={{ marginLeft: Math.min(depth, 10) * 12 }}>
                {depth > 0 && <GitFork className="h-3 w-3 shrink-0 text-muted-foreground" aria-hidden="true" />}
                <button type="button" className="min-w-0 flex-1 truncate rounded px-2 py-1.5 text-left text-xs hover:bg-accent"
                  title={session.summary || session.title || session.id}
                  onClick={() => onSessionSelect(session)}
                >{session.summary || session.title || session.id}</button>
                <button type="button" disabled={favorites.busy} aria-label={t('favorites.remove')} title={t('favorites.remove')}
                  className="rounded p-1 text-muted-foreground hover:bg-accent disabled:opacity-50"
                  onClick={() => { void favorites.mutate(
                    `/${group.id}/sessions/${encodeURIComponent(session.id)}?provider=${session.__provider}`, 'DELETE',
                  ); }}
                ><X className="h-3 w-3" /></button>
              </div>
            );
          })}
          {sessions.length === 0 && <p className="p-2 text-xs text-muted-foreground">{t('favorites.emptyGroup')}</p>}
        </div>}
      </section>
    );
  };
  return (
    <div className="space-y-3 p-2">
      <CreateGroup t={t} />
      {favorites.error && <div role="alert" className="space-y-1 text-xs text-destructive">
        <p>{favorites.error}</p>
        <button type="button" onClick={() => { void refresh(); }}>{t('favorites.retry')}</button>
      </div>}
      {favorites.loading && <p role="status" className="text-xs text-muted-foreground">{t('favorites.loading')}</p>}
      {!favorites.loading && groups.filter(group => !group.archived).length === 0 && (
        <p className="p-2 text-xs text-muted-foreground">{t('favorites.empty')}</p>
      )}
      {groups.filter(group => !group.archived).map(renderGroup)}
      <section data-testid="favorite-archive" className="space-y-2 border-t border-border pt-2">
        <button type="button" aria-expanded={archiveOpen} onClick={() => setArchiveOpen(value => !value)}
          className="flex w-full items-center gap-1.5 text-left text-xs font-medium text-muted-foreground">
          {archiveOpen ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
          <Archive className="h-3.5 w-3.5" />{t('favorites.archive')} ({archived.length})
        </button>
        {(archiveOpen || Boolean(query)) && <div className="space-y-2 pl-3">{archived.map(renderGroup)}</div>}
      </section>
    </div>
  );
}
