import assert from 'node:assert/strict';

import { act, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { useEffect } from 'react';
import type { TFunction } from 'i18next';
import { beforeEach, test, vi } from 'vitest';

import WebSocketContext from '@/shared/context/WebSocketContext';
import type { Project, ProjectSession, RecentConversationListItem, ServerEvent, SessionRowActions } from '@/shared/types';

const mocks = vi.hoisted(() => ({
  recentConversations: vi.fn(),
  loadPins: vi.fn(),
  savePin: vi.fn(),
}));

vi.mock('@/shared/api', () => ({
  api: {
    recentConversations: mocks.recentConversations,
    pinnedSessions: mocks.loadPins,
    setSessionPinned: mocks.savePin,
    archivedProjects: () => Promise.resolve({ ok: true, json: async () => ({ data: { projects: [] } }) }),
    getArchivedSessions: () => Promise.resolve({ ok: true, json: async () => ({ data: { sessions: [] } }) }),
  },
}));
vi.mock('@/shared/hooks/useProviderCapabilities', () => ({
  useProviderCapabilities: () => ({}),
  useSessionForkingProviders: () => new Set(['codex']),
}));
vi.mock('@/modules/sidebar/hooks/useCompactSidebar', () => ({ useCompactSidebar: () => false }));
vi.mock('@/modules/sidebar/SessionOptions', () => ({ default: () => null }));

const { useSidebarController } = await import('@/modules/sidebar/hooks/useSidebarController');
const { SessionPinsProvider } = await import('@/modules/sidebar/SessionPinsProvider');
const { default: SidebarPinnedSessions } = await import('@/modules/sidebar/SidebarPinnedSessions');
const { default: SidebarRecentConversations } = await import('@/modules/sidebar/SidebarRecentConversations');

const t = ((key: string, fallback?: string | { defaultValue?: string }) =>
  typeof fallback === 'string' ? fallback : fallback?.defaultValue ?? key) as TFunction;
const noop = () => {};
const NOW = new Date('2026-12-17T09:00:00Z');
const OLD_ID = 'resident-old';
const NEW_ID = 'resident-new';
const NORMAL_ID = 'normal-session';

const conversation = (sessionId: string, sessionTitle: string): RecentConversationListItem => ({
  sessionId,
  provider: 'codex',
  projectId: 'project-1',
  projectDisplayName: 'Project one',
  sessionTitle,
  lastActivity: '2026-12-17T08:00:00Z',
});
const OLD = conversation(OLD_ID, 'Title old');
const NEW = conversation(NEW_ID, 'Title new');
const NORMAL = conversation(NORMAL_ID, 'Title normal');
const OLD_SESSION: ProjectSession = { id: OLD_ID, summary: OLD.sessionTitle, __provider: 'codex', __projectId: 'project-1' };

const projectWith = (ids: string[]): Project => ({
  projectId: 'project-1',
  path: '/workspace/one',
  fullPath: '/workspace/one',
  displayName: 'Project one',
  isStarred: false,
  sessions: ids.map((id) => ({ id, summary: id === NORMAL_ID ? NORMAL.sessionTitle : `Title ${id === OLD_ID ? 'old' : 'new'}`, __provider: 'codex' as const })),
  sessionMeta: { total: ids.length, hasMore: false },
});

const recentResponse = (conversations: RecentConversationListItem[], total: number) => ({
  ok: true,
  json: async () => ({ data: { conversations, total, hasMore: false } }),
});
const pinResponse = (sessions: RecentConversationListItem[]) => ({
  ok: true,
  json: async () => ({ data: { sessions } }),
});

const actions: SessionRowActions = {
  activeRename: null,
  activeSessions: new Set(),
  backgroundSessionIds: new Set(),
  attentionSessionIds: new Set(),
  onRenameDraftChange: noop,
  onStartEditingSession: noop,
  onCancelEditingSession: noop,
  onSaveEditingSession: noop,
  onArchiveSession: noop,
  onDeleteSession: noop,
};

function createSocketHarness() {
  const listeners = new Set<(event: ServerEvent) => void>();
  const subscribe = vi.fn((listener: (event: ServerEvent) => void) => {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  });
  const value = {
    ws: null as WebSocket | null,
    sendMessage: noop,
    subscribe,
    isConnected: true,
    connectionStatus: 'connected' as const,
  };
  const Provider = ({ children }: { children: ReactNode }) => (
    <WebSocketContext.Provider value={value}>{children}</WebSocketContext.Provider>
  );
  return {
    Provider,
    subscribe,
    emit: (event: ServerEvent) => {
      for (const listener of [...listeners]) listener(event);
    },
  };
}

const INITIAL_PROJECTS = [projectWith([OLD_ID, NORMAL_ID])];
const EMPTY_IDS: ReadonlySet<string> = new Set<string>();
const onRefresh = vi.fn();
const onProjectSelect = vi.fn();
const setCurrentProject = vi.fn();
const setSidebarVisible = vi.fn();

const renderController = (onSessionSelect = vi.fn(), wrapper?: (props: { children: ReactNode }) => ReactNode) =>
  renderHook(() => useSidebarController({
    projects: INITIAL_PROJECTS,
    selectedProject: INITIAL_PROJECTS[0],
    selectedSession: OLD_SESSION,
    activeSessions: EMPTY_IDS,
    backgroundSessionIds: EMPTY_IDS,
    isLoading: false,
    isMobile: false,
    t,
    onRefresh,
    onProjectSelect,
    onSessionSelect,
    setCurrentProject,
    setSidebarVisible,
    sidebarVisible: true,
  }), wrapper ? { wrapper } : undefined);

function RotationSidebar({
  projects,
  selectedSession,
  onSessionSelect,
}: {
  projects: Project[];
  selectedSession: ProjectSession | null;
  onSessionSelect: (session: ProjectSession) => void;
}) {
  const controller = useSidebarController({
    projects,
    selectedProject: projects[0] ?? null,
    selectedSession,
    activeSessions: EMPTY_IDS,
    backgroundSessionIds: EMPTY_IDS,
    isLoading: false,
    isMobile: false,
    t,
    onRefresh,
    onProjectSelect,
    onSessionSelect,
    setCurrentProject,
    setSidebarVisible,
    sidebarVisible: true,
  });
  useEffect(() => {
    controller.setSearchMode('conversations');
  }, [controller.setSearchMode]);

  return (
    <SessionPinsProvider projects={projects}>
      <SidebarPinnedSessions
        selectedSession={selectedSession}
        currentTime={NOW}
        sessionActions={actions}
        onConversationSelect={noop}
        t={t}
      />
      <SidebarRecentConversations
        excludePinned
        conversations={controller.recentConversations}
        total={controller.recentConversationsTotal}
        hasMore={controller.recentConversationsHasMore}
        isLoading={controller.isRecentConversationsLoading}
        isLoadingMore={controller.isLoadingMoreRecentConversations}
        hasError={controller.recentConversationsError}
        selectedSession={selectedSession}
        currentTime={NOW}
        sessionActions={actions}
        onConversationSelect={noop}
        onLoadMore={controller.loadMoreRecentConversations}
        onRetry={controller.reloadRecentConversations}
        t={t}
      />
    </SessionPinsProvider>
  );
}

beforeEach(() => {
  localStorage.clear();
  mocks.recentConversations.mockReset().mockResolvedValue(recentResponse([OLD, NORMAL], 2));
  mocks.loadPins.mockReset().mockResolvedValue(pinResponse([OLD]));
  mocks.savePin.mockReset().mockResolvedValue(pinResponse([]));
});

test('pinned rotation reloads the recent page and shows the migrated pin once', async () => {
  const socket = createSocketHarness();
  const onSessionSelect = vi.fn();
  mocks.recentConversations
    .mockResolvedValueOnce(recentResponse([OLD, NORMAL], 2))
    .mockResolvedValue(recentResponse([NEW, NORMAL], 2));
  mocks.loadPins
    .mockResolvedValueOnce(pinResponse([OLD]))
    .mockResolvedValue(pinResponse([NEW]));

  const { rerender } = render(
    <socket.Provider>
      <RotationSidebar projects={INITIAL_PROJECTS} selectedSession={OLD_SESSION} onSessionSelect={onSessionSelect} />
    </socket.Provider>,
  );

  await waitFor(() => assert.ok(within(screen.getByTestId('pinned-sessions-section')).getByText('Title old')));
  assert.equal(mocks.recentConversations.mock.calls.length, 1);

  act(() => { socket.emit({ kind: 'session_upserted', sessionId: NEW_ID }); });
  assert.equal(mocks.recentConversations.mock.calls.length, 1, 'session_upserted does not refetch recents');

  act(() => {
    socket.emit({ kind: 'session_removed', sessionId: OLD_ID, projectId: 'project-1' });
    socket.emit({ kind: 'session_upserted', sessionId: NEW_ID });
  });
  rerender(
    <socket.Provider>
      <RotationSidebar projects={[projectWith([NEW_ID, NORMAL_ID])]} selectedSession={OLD_SESSION} onSessionSelect={onSessionSelect} />
    </socket.Provider>,
  );

  await waitFor(() => assert.equal(mocks.recentConversations.mock.calls.length, 2));
  const pinned = screen.getByTestId('pinned-sessions-section');
  await waitFor(() => assert.ok(within(pinned).getByText('Title new')), { timeout: 1500 });
  assert.equal(screen.queryByText('Title old'), null, 'the retired row does not return once its pin is gone');
  assert.equal(screen.getAllByText('Title new').length, 1, 'the new pinned row appears exactly once');
  const recent = screen.getByTestId('recent-conversations-list');
  assert.ok(within(recent).getByText('Title normal'));
  assert.equal(within(recent).queryByText('Title new'), null);
  assert.equal(within(recent).queryByText('Title old'), null);
  assert.equal(onSessionSelect.mock.calls.length, 0);
});

test('unpinned rotation reloads the new row into recents without changing selection', async () => {
  const socket = createSocketHarness();
  const onSessionSelect = vi.fn();
  mocks.recentConversations
    .mockResolvedValueOnce(recentResponse([OLD, NORMAL], 2))
    .mockResolvedValue(recentResponse([NEW, NORMAL], 2));
  const { result } = renderController(onSessionSelect, socket.Provider);

  act(() => { result.current.setSearchMode('conversations'); });
  await waitFor(() => assert.deepEqual(result.current.recentConversations.map((row) => row.sessionId), [OLD_ID, NORMAL_ID]));

  act(() => { socket.emit({ kind: 'session_removed', sessionId: OLD_ID, projectId: 'project-1' }); });
  await waitFor(() => assert.deepEqual(result.current.recentConversations.map((row) => row.sessionId), [NEW_ID, NORMAL_ID]));
  assert.equal(result.current.recentConversationsTotal, 2);
  assert.equal(mocks.recentConversations.mock.calls.length, 2);

  act(() => { socket.emit({ kind: 'session_upserted', sessionId: NEW_ID }); });
  assert.equal(mocks.recentConversations.mock.calls.length, 2, 'the follow-up upsert does not refetch');
  assert.equal(onSessionSelect.mock.calls.length, 0);
});

test('hidden session reloads the reduced recent total', async () => {
  const socket = createSocketHarness();
  mocks.recentConversations
    .mockResolvedValueOnce(recentResponse([OLD, NORMAL], 2))
    .mockResolvedValue(recentResponse([NORMAL], 1));
  const { result } = renderController(vi.fn(), socket.Provider);

  act(() => { result.current.setSearchMode('conversations'); });
  await waitFor(() => assert.equal(result.current.recentConversationsTotal, 2));

  act(() => { socket.emit({ kind: 'session_removed', sessionId: OLD_ID, projectId: 'project-1' }); });
  await waitFor(() => assert.deepEqual(result.current.recentConversations.map((row) => row.sessionId), [NORMAL_ID]));
  assert.equal(result.current.recentConversationsTotal, 1);
  assert.equal(mocks.recentConversations.mock.calls.length, 2);
});

test('session_removed only refetches while the conversations recent list is visible', async () => {
  const socket = createSocketHarness();
  const { result } = renderController(vi.fn(), socket.Provider);

  act(() => { socket.emit({ kind: 'session_removed', sessionId: OLD_ID }); });
  assert.equal(mocks.recentConversations.mock.calls.length, 0, 'Projects mode does not fetch recents');

  act(() => { result.current.setSearchMode('conversations'); });
  await waitFor(() => assert.equal(mocks.recentConversations.mock.calls.length, 1));

  act(() => { result.current.setSearchFilter('ab'); });
  act(() => { socket.emit({ kind: 'session_removed', sessionId: OLD_ID }); });
  assert.equal(mocks.recentConversations.mock.calls.length, 1, 'search results replace the recent list');
});
