import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { TFunction } from 'i18next';
import { beforeEach, expect, test, vi } from 'vitest';
import { FavoriteGroupsProvider, FavoriteGroupsView, FavoriteSessionButton } from '../FavoriteGroups';
import { authenticatedFetch } from '../../../../../utils/api';

vi.mock('../../../../../utils/api', () => ({ authenticatedFetch: vi.fn() }));
const words: Record<string, string> = {
  'favorites.createGroup': 'Create group', 'favorites.groupName': 'Group name',
  'favorites.archive': 'Archive', 'favorites.archiveGroup': 'Archive group',
  'favorites.restoreGroup': 'Restore group', 'favorites.remove': 'Remove from group',
  'favorites.manage': 'Manage favorite', 'favorites.close': 'Close',
  'favorites.renameGroup': 'Rename group', 'favorites.saveGroupName': 'Save group name',
  'favorites.cancelRename': 'Cancel rename', 'favorites.deleteGroup': 'Delete group',
  'favorites.confirmDeleteGroup': 'Confirm delete group',
  'favorites.dragGroup': 'Drag to reorder group', 'favorites.moveUp': 'Move group up',
  'favorites.moveFirst': 'Move group to first', 'favorites.moveLast': 'Move group to last',
};
const t = ((key: string) => words[key] || key) as TFunction;
const parent = { id: 'parent', summary: 'Parent', __provider: 'copilot' as const };
const child = { id: 'child', summary: 'Child', __provider: 'copilot' as const, forkParentId: 'parent' };
let groups: Array<{ id: string; name: string; archived: boolean; sessions: Array<typeof parent | typeof child> }>;

beforeEach(() => {
  groups = [
    { id: 'a', name: 'Investigation', archived: false, sessions: [parent, child] },
    { id: 'b', name: 'Another group', archived: false, sessions: [] },
    { id: 'c', name: 'Third group', archived: false, sessions: [] },
    { id: 'old', name: 'Completed work', archived: true, sessions: [{ ...parent, id: 'old-session', summary: 'Old session' }] },
    { id: 'old2', name: 'Older work', archived: true, sessions: [] },
  ];
  vi.mocked(authenticatedFetch).mockReset();
  vi.mocked(authenticatedFetch).mockImplementation(async (route: string, options?: RequestInit) => {
    const url = String(route);
    if (!options?.method || options.method === 'GET') return new Response(JSON.stringify({ groups }));
    const body = typeof options.body === 'string' ? JSON.parse(options.body) : {};
    if (url === '/api/favorites') {
      groups.push({ id: 'new', name: body.name, archived: false, sessions: [] });
    } else if (url === '/api/favorites/order' && options.method === 'PUT') {
      groups = [...body.groupIds.map((id: string) => groups.find(item => item.id === id)), ...groups.filter(item => item.archived !== body.archived)];
    } else {
      const group = groups.find(item => url.startsWith(`/api/favorites/${item.id}`));
      if (!group) return new Response(JSON.stringify({ error: 'Group not found' }), { status: 404 });
      if (options.method === 'PATCH') {
        if ('archived' in body) group.archived = body.archived;
        if ('name' in body) group.name = body.name;
      }
      if (options.method === 'DELETE') {
        if (url.includes('/sessions/')) group.sessions = group.sessions.filter(session => !url.includes(`/sessions/${session.id}?`));
        else groups = groups.filter(item => item.id !== group.id);
      }
      if (options.method === 'POST') group.sessions.push(body.sessionId === 'child' ? child : parent);
    }
    return new Response(null, { status: 204 });
  });
});

function renderFavorites() {
  const onSessionSelect = vi.fn();
  const { unmount } = render(
    <FavoriteGroupsProvider t={t}>
      <FavoriteSessionButton session={child} t={t} />
      <FavoriteGroupsView filter="" onSessionSelect={onSessionSelect} t={t} />
    </FavoriteGroupsProvider>,
  );
  return { onSessionSelect, unmount };
}

test('moves groups with controls, persists order on reload, and orders archived groups separately', async () => {
  const firstRender = renderFavorites();
  await screen.findByTestId('favorite-group-c');
  fireEvent.click(within(screen.getByTestId('favorite-group-a')).getByRole('button', { name: 'Move group to last' }));
  await waitFor(() => expect(groups.filter(group => !group.archived).map(group => group.id)).toEqual(['b', 'c', 'a']));
  fireEvent.click(within(screen.getByTestId('favorite-group-a')).getByRole('button', { name: 'Move group up' }));
  await waitFor(() => expect(groups.filter(group => !group.archived).map(group => group.id)).toEqual(['b', 'a', 'c']));
  fireEvent.click(within(screen.getByTestId('favorite-group-c')).getByRole('button', { name: 'Move group to first' }));
  await waitFor(() => expect(groups.filter(group => !group.archived).map(group => group.id)).toEqual(['c', 'b', 'a']));
  fireEvent.click(screen.getByRole('button', { name: /Archive \(/ }));
  fireEvent.click(within(screen.getByTestId('favorite-group-old')).getByRole('button', { name: 'Move group to last' }));
  await waitFor(() => expect(groups.filter(group => group.archived).map(group => group.id)).toEqual(['old2', 'old']));
  firstRender.unmount();
  renderFavorites();
  await screen.findByTestId('favorite-group-c');
  expect(screen.getAllByTestId(/^favorite-group-/).map(node => node.dataset.testid))
    .toEqual(['favorite-group-c', 'favorite-group-b', 'favorite-group-a']);
});

test('dragging a group changes order only within its section', async () => {
  renderFavorites();
  await screen.findByTestId('favorite-group-c');
  const handle = within(screen.getByTestId('favorite-group-a')).getByRole('button', { name: 'Drag to reorder group' });
  fireEvent.dragStart(handle, { dataTransfer: { effectAllowed: '', setData: vi.fn() } });
  const target = screen.getByTestId('favorite-group-c');
  vi.spyOn(target.firstElementChild!, 'getBoundingClientRect').mockReturnValue({ top: 0, height: 100 } as DOMRect);
  fireEvent.dragOver(target);
  fireEvent.drop(target, { clientY: 75 });
  await waitFor(() => expect(groups.filter(group => !group.archived).map(group => group.id)).toEqual(['b', 'c', 'a']));
});

test('renames a group, and supports cancelling an edit', async () => {
  renderFavorites();
  await screen.findByRole('button', { name: /Investigation/ });
  const group = screen.getByTestId('favorite-group-a');
  fireEvent.click(within(group).getByRole('button', { name: 'Rename group' }));
  fireEvent.change(within(group).getByRole('textbox', { name: 'Group name' }), { target: { value: '  Renamed  ' } });
  fireEvent.click(within(group).getByRole('button', { name: 'Save group name' }));
  await within(group).findByRole('button', { name: /Renamed/ });
  expect(groups[0].name).toBe('Renamed');
  expect(within(group).getByRole('button', { name: 'Child' })).toBeInTheDocument();
  fireEvent.click(within(group).getByRole('button', { name: 'Rename group' }));
  fireEvent.change(within(group).getByRole('textbox', { name: 'Group name' }), { target: { value: 'Discarded' } });
  fireEvent.click(within(group).getByRole('button', { name: 'Cancel rename' }));
  expect(within(group).getByRole('button', { name: /Renamed/ })).toBeInTheDocument();
});

test('deletes only after confirmation, including archived groups', async () => {
  const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true);
  try {
    renderFavorites();
    await screen.findByRole('button', { name: /Investigation/ });
    fireEvent.click(screen.getByRole('button', { name: /Archive \(/ }));
    const archived = await screen.findByTestId('favorite-group-old');
    fireEvent.click(within(archived).getByRole('button', { name: 'Delete group' }));
    expect(screen.getByTestId('favorite-group-old')).toBeInTheDocument();
    fireEvent.click(within(archived).getByRole('button', { name: 'Delete group' }));
    await waitFor(() => expect(screen.queryByTestId('favorite-group-old')).not.toBeInTheDocument());
    expect(groups.some(group => group.id === 'a')).toBe(true);
  } finally {
    confirm.mockRestore();
  }
});

test('renders original parent-child nesting and makes a child a root after removing only its parent', async () => {
  const { onSessionSelect } = renderFavorites();
  const childButton = await screen.findByRole('button', { name: 'Child' });
  expect(childButton.closest('[data-favorite-depth]')).toHaveAttribute('data-favorite-depth', '1');
  fireEvent.click(childButton);
  expect(onSessionSelect).toHaveBeenCalledWith(expect.objectContaining({ id: 'child', __provider: 'copilot' }));
  const parentRow = screen.getByRole('button', { name: 'Parent' }).closest('[data-favorite-depth]') as HTMLElement;
  fireEvent.click(within(parentRow).getByRole('button', { name: 'Remove from group' }));
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Parent' })).not.toBeInTheDocument());
  expect(screen.getByRole('button', { name: 'Child' }).closest('[data-favorite-depth]'))
    .toHaveAttribute('data-favorite-depth', '0');
});

test('archives and restores the entire group under the Archive hierarchy', async () => {
  renderFavorites();
  await screen.findByRole('button', { name: /Investigation/ });
  const group = screen.getByTestId('favorite-group-a');
  fireEvent.click(within(group).getByRole('button', { name: 'Archive group' }));
  await waitFor(() => expect(screen.queryByTestId('favorite-group-a')).not.toBeInTheDocument());
  fireEvent.click(screen.getByRole('button', { name: /Archive \(/ }));
  const archive = screen.getByTestId('favorite-archive');
  const archived = await within(archive).findByTestId('favorite-group-a');
  expect(within(archived).getByRole('button', { name: 'Child' })).toBeInTheDocument();
  fireEvent.click(within(archived).getByRole('button', { name: 'Restore group' }));
  await waitFor(() => expect(within(archive).queryByTestId('favorite-group-a')).not.toBeInTheDocument());
  expect(screen.getByTestId('favorite-group-a')).toBeInTheDocument();
});

test('requires removal before adding an already grouped conversation elsewhere and does not add its ancestors', async () => {
  renderFavorites();
  await screen.findByRole('button', { name: /Investigation/ });
  fireEvent.click(screen.getByRole('button', { name: 'Manage favorite' }));
  const dialog = screen.getByRole('dialog');
  expect(within(dialog).getByRole('button', { name: 'Another group' })).toBeDisabled();
  fireEvent.click(within(dialog).getByRole('button', { name: 'Remove from group' }));
  await waitFor(() => expect(within(dialog).getByRole('button', { name: 'Another group' })).toBeEnabled());
  fireEvent.click(within(dialog).getByRole('button', { name: 'Another group' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  expect(groups.find(group => group.id === 'b')?.sessions.map(session => session.id)).toEqual(['child']);
});

test('creates a group and displays API errors instead of showing a successful mutation', async () => {
  renderFavorites();
  await screen.findByRole('button', { name: /Investigation/ });
  fireEvent.change(screen.getByRole('textbox', { name: 'Group name' }), { target: { value: 'New collection' } });
  fireEvent.click(screen.getByRole('button', { name: 'Create group' }));
  await screen.findByRole('button', { name: /New collection/ });
  vi.mocked(authenticatedFetch).mockResolvedValueOnce(
    new Response(JSON.stringify({ error: 'Storage unavailable' }), { status: 500 }),
  );
  fireEvent.click(within(screen.getByTestId('favorite-group-a')).getByRole('button', { name: 'Archive group' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('Storage unavailable');
  expect(screen.getByTestId('favorite-group-a')).toBeInTheDocument();
});
