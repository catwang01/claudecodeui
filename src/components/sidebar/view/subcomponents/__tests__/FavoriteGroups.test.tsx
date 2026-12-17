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
};
const t = ((key: string) => words[key] || key) as TFunction;
const parent = { id: 'parent', summary: 'Parent', __provider: 'copilot' as const };
const child = { id: 'child', summary: 'Child', __provider: 'copilot' as const, forkParentId: 'parent' };
let groups: Array<{ id: string; name: string; archived: boolean; sessions: Array<typeof parent | typeof child> }>;

beforeEach(() => {
  groups = [
    { id: 'a', name: 'Investigation', archived: false, sessions: [parent, child] },
    { id: 'b', name: 'Another group', archived: false, sessions: [] },
    { id: 'old', name: 'Completed work', archived: true, sessions: [{ ...parent, id: 'old-session', summary: 'Old session' }] },
  ];
  vi.mocked(authenticatedFetch).mockReset();
  vi.mocked(authenticatedFetch).mockImplementation(async (route: string, options?: RequestInit) => {
    const url = String(route);
    if (!options?.method || options.method === 'GET') return new Response(JSON.stringify({ groups }));
    const body = typeof options.body === 'string' ? JSON.parse(options.body) : {};
    if (url === '/api/favorites') {
      groups.push({ id: 'new', name: body.name, archived: false, sessions: [] });
    } else {
      const group = groups.find(item => url.startsWith(`/api/favorites/${item.id}`));
      if (!group) return new Response(JSON.stringify({ error: 'Group not found' }), { status: 404 });
      if (options.method === 'PATCH') group.archived = body.archived;
      if (options.method === 'DELETE') group.sessions = group.sessions.filter(session => !url.includes(`/sessions/${session.id}?`));
      if (options.method === 'POST') group.sessions.push(body.sessionId === 'child' ? child : parent);
    }
    return new Response(null, { status: 204 });
  });
});

function renderFavorites() {
  const onSessionSelect = vi.fn();
  render(
    <FavoriteGroupsProvider t={t}>
      <FavoriteSessionButton session={child} t={t} />
      <FavoriteGroupsView filter="" onSessionSelect={onSessionSelect} t={t} />
    </FavoriteGroupsProvider>,
  );
  return { onSessionSelect };
}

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
