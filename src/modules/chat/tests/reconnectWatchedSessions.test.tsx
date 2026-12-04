import assert from 'node:assert/strict';

import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import type { Project, ProjectSession, SessionActivityMap } from '@/shared/types';

/**
 * A single browser socket can watch several sessions at once: the selected one
 * plus any that are still producing output in the background. Closing the
 * socket drops every subscription, so the reconnect must reattach each watched
 * running session from its own cursor — not just the one now on screen — while
 * leaving already-finished history alone.
 */

vi.mock('@/shared/api', () => ({
  api: {
    providers: {
      sessionTokenUsage: () => Promise.resolve({ ok: false, json: async () => ({}) }),
    },
  },
}));

const project: Project = {
  projectId: 'project-1',
  path: '/repo',
  fullPath: '/repo',
  displayName: 'Repo',
  isStarred: false,
};

const session = (id: string): ProjectSession => ({
  id,
  summary: id,
  lastActivity: '2026-01-01T00:00:00.000Z',
  messageCount: 1,
} as ProjectSession);

const store = {
  fetchFromServer: vi.fn(async () => ({
    fetchedAt: 1, status: 'idle' as const, total: 0, hasMore: false, offset: 0,
  })),
  fetchMore: vi.fn(),
  appendRealtime: vi.fn(),
  refreshLatestFromServer: vi.fn(async () => ({ applied: true, changed: false, deferred: false })),
  setActiveSession: vi.fn(),
  isStale: vi.fn(() => false),
  updateStreaming: vi.fn(),
  finalizeStreaming: vi.fn(),
  getMessages: vi.fn(() => []),
  getSessionSlot: vi.fn(() => undefined),
};

async function renderSessionState(initialSelected: ProjectSession | null = session('session-a')) {
  const { useChatSessionState } = await import('@/modules/chat/hooks/useChatSessionState');
  const sent: Array<{ type: string; sessions: Array<Record<string, unknown>> }> = [];
  const lastSeqRef = { current: new Map([
    ['session-a', 7],
    ['session-b', 12],
    ['session-c', 3],
  ]) };
  const executionIdsRef = { current: new Map([
    ['session-a', 'exec-a'],
    ['session-b', 'exec-b'],
    ['session-c', 'exec-c'],
  ]) };
  const sendMessage = (message: unknown) => { sent.push(message as never); };
  const resetStreamingState = vi.fn();
  const statusCheckSentAtRef = { current: new Map<string, number>() };
  const reconnectRecoverySessionsRef = { current: new Set<string>() };
  const socket = {} as WebSocket;
  const reconnectedSocket = {} as WebSocket;
  const runningBoth = new Map([
    ['session-a', { statusText: null, canInterrupt: true, startedAt: 1 }],
    ['session-b', { statusText: null, canInterrupt: true, startedAt: 1 }],
  ]) as SessionActivityMap;
  const runningBOnly = new Map([
    ['session-b', { statusText: null, canInterrupt: true, startedAt: 1 }],
  ]) as SessionActivityMap;

  const hook = renderHook(
    ({ selectedSession, ws, processing }: {
      selectedSession: ProjectSession | null;
      ws: WebSocket | null;
      processing: SessionActivityMap;
    }) =>
      useChatSessionState({
        isActive: true,
        selectedProject: project,
        selectedSession,
        ws,
        sendMessage,
        resetStreamingState,
        statusCheckSentAtRef,
        lastSeqRef,
        executionIdsRef,
        reconnectRecoverySessionsRef,
        sessionStore: store as never,
        processingSessions: processing,
      }),
    {
      initialProps: {
        selectedSession: initialSelected,
        ws: socket as WebSocket | null,
        processing: runningBoth,
      },
    },
  );

  return {
    hook, sent, socket, reconnectedSocket, lastSeqRef, executionIdsRef,
    reconnectRecoverySessionsRef, runningBoth, runningBOnly,
  };
}

beforeEach(() => {
  vi.stubGlobal('requestAnimationFrame', () => 0);
  vi.stubGlobal('cancelAnimationFrame', () => undefined);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

test('a reconnect reattaches every watched running session with its own cursor', async () => {
  const { hook, sent, socket, reconnectedSocket, runningBoth } = await renderSessionState();

  assert.deepEqual(sent[0], {
    type: 'chat.subscribe',
    sessions: [{ sessionId: 'session-a', lastSeq: 7, executionId: 'exec-a' }],
  });

  // Watch an idle historic session, then the one the user is on now.
  await act(async () => { hook.rerender({ selectedSession: session('session-c'), ws: socket, processing: runningBoth }); });
  await act(async () => { hook.rerender({ selectedSession: session('session-b'), ws: socket, processing: runningBoth }); });
  assert.deepEqual(sent.at(-1), {
    type: 'chat.subscribe',
    sessions: [{ sessionId: 'session-b', lastSeq: 12, executionId: 'exec-b' }],
  });

  // The socket drops and reopens. The UI still shows B; A is running in the
  // background and must be reattached too, while idle C stays out.
  await act(async () => { hook.rerender({ selectedSession: session('session-b'), ws: null, processing: runningBoth }); });
  const beforeReconnect = sent.length;
  await act(async () => { hook.rerender({ selectedSession: session('session-b'), ws: reconnectedSocket, processing: runningBoth }); });

  assert.equal(sent.length, beforeReconnect + 1, 'one reconnect subscribe, not one per watched session');
  const reconnect = sent.at(-1);
  assert.equal(reconnect?.type, 'chat.subscribe');
  const bySession = new Map(reconnect?.sessions.map((entry) => [entry.sessionId, entry]));
  assert.deepEqual(bySession.get('session-a'), { sessionId: 'session-a', lastSeq: 7, executionId: 'exec-a' });
  assert.deepEqual(bySession.get('session-b'), { sessionId: 'session-b', lastSeq: 12, executionId: 'exec-b' });
  assert.equal(bySession.has('session-c'), false);
});

test('a session that finished while the socket was down is still reattached from its cursor', async () => {
  const {
    hook, sent, socket, reconnectedSocket, reconnectRecoverySessionsRef,
    runningBoth, runningBOnly,
  } = await renderSessionState();

  // A runs while the user moves to an idle historic C and then to B.
  await act(async () => { hook.rerender({ selectedSession: session('session-c'), ws: socket, processing: runningBoth }); });
  await act(async () => { hook.rerender({ selectedSession: session('session-b'), ws: socket, processing: runningBoth }); });

  // The socket drops, and while it is gone the running-sessions poll drops A
  // because its run ended. No complete frame reached this view.
  await act(async () => { hook.rerender({ selectedSession: session('session-b'), ws: null, processing: runningBoth }); });
  await act(async () => { hook.rerender({ selectedSession: session('session-b'), ws: null, processing: runningBOnly }); });

  const beforeReconnect = sent.length;
  await act(async () => { hook.rerender({ selectedSession: session('session-b'), ws: reconnectedSocket, processing: runningBOnly }); });

  assert.equal(sent.length, beforeReconnect + 1);
  const reconnect = sent.at(-1);
  const bySession = new Map(reconnect?.sessions.map((entry) => [entry.sessionId, entry]));
  // A is retained from before the gap despite the poll dropping it, so its
  // own cursor and execution still restore; idle historic C stays out.
  assert.deepEqual(bySession.get('session-a'), { sessionId: 'session-a', lastSeq: 7, executionId: 'exec-a' });
  assert.deepEqual(bySession.get('session-b'), { sessionId: 'session-b', lastSeq: 12, executionId: 'exec-b' });
  assert.equal(bySession.has('session-c'), false);
  assert.deepEqual([...reconnectRecoverySessionsRef.current].sort(), ['session-a', 'session-b']);
});

test('an open new-chat view restores a watched background session on reconnect', async () => {
  // First connect with no selected session subscribes nothing.
  const { hook, sent, socket, reconnectedSocket, runningBoth } = await renderSessionState(null);
  assert.equal(sent.length, 0);

  // Select A, then open a new chat while A keeps running in the background.
  await act(async () => { hook.rerender({ selectedSession: session('session-a'), ws: socket, processing: runningBoth }); });
  assert.deepEqual(sent.at(-1), {
    type: 'chat.subscribe',
    sessions: [{ sessionId: 'session-a', lastSeq: 7, executionId: 'exec-a' }],
  });
  const afterSelect = sent.length;
  await act(async () => { hook.rerender({ selectedSession: null, ws: socket, processing: runningBoth }); });
  assert.equal(sent.length, afterSelect, 'opening a new chat on the same socket subscribes nothing');

  // The socket drops and reopens while the new-chat view is still open; A must
  // still be reattached from its own cursor.
  await act(async () => { hook.rerender({ selectedSession: null, ws: null, processing: runningBoth }); });
  await act(async () => { hook.rerender({ selectedSession: null, ws: reconnectedSocket, processing: runningBoth }); });

  assert.equal(sent.length, afterSelect + 1);
  assert.deepEqual(sent.at(-1), {
    type: 'chat.subscribe',
    sessions: [{ sessionId: 'session-a', lastSeq: 7, executionId: 'exec-a' }],
  });
});
