import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, expect, test, vi } from 'vitest';

import { useChatRealtimeHandlers } from '@/modules/chat/hooks/useChatRealtimeHandlers';
import { useSessionStore } from '@/modules/chat/hooks/useSessionStore';
import type { SessionStore } from '@/modules/chat/hooks/useSessionStore';
import type { NormalizedMessage, ProjectSession, ServerEvent } from '@/shared/types';

const sessionMessages = vi.fn();
vi.mock('@/shared/api', () => ({ api: { providers: { sessionMessages: (...args: unknown[]) => sessionMessages(...args) } } }));

const row = (id: string): NormalizedMessage => ({
  id, kind: 'text', role: 'user', content: id, provider: 'codex',
  sessionId: 'session-1', timestamp: '2026-10-23T05:00:00.000Z',
});

beforeEach(() => {
  sessionMessages.mockResolvedValue({ ok: true, json: async () => ({ data: { messages: [row('history')], total: 1, hasMore: false } }) });
});

test('quota broadcasts during interruption do not poison history or prevent the next turn from becoming idle', async () => {
  let listener: (event: ServerEvent) => void = () => {};
  const idle = vi.fn();
  const busy = vi.fn();
  const { result } = renderHook(() => {
    const store = useSessionStore();
    useChatRealtimeHandlers({
      isActive: true, subscribe: (fn) => { listener = fn; return () => {}; }, provider: 'codex',
      selectedSession: { id: 'session-1' } as ProjectSession, currentSessionId: 'session-1',
      setTokenBudget: () => {}, pendingPermissionRequests: [], setPendingPermissionRequests: () => {},
      streamTimerRef: { current: null }, accumulatedStreamRef: { current: '' },
      lastSeqRef: { current: new Map() }, executionIdsRef: { current: new Map() },
      statusCheckSentAtRef: { current: new Map() }, onSessionProcessing: busy, onSessionIdle: idle,
      onSessionBackground: () => idle(), requestLatestMessages: async () => {}, sessionStore: store,
    });
    return store;
  });
  await act(async () => { await result.current.fetchFromServer('session-1'); });
  const append = vi.spyOn(result.current, 'appendRealtime');

  act(() => {
    listener({ kind: 'status', sessionId: 'session-1', text: 'Working' });
    // This account-level event has neither an id nor a sessionId. It arrives
    // while the turn is running and again as Codex confirms interruption.
    listener({ kind: 'codex_rate_limits_updated', updatedAt: Date.now() });
    listener({ kind: 'future_global_broadcast', id: 'global-not-a-transcript-row' });
    listener({ kind: 'complete', sessionId: 'session-1', aborted: true });
  });
  expect(append).not.toHaveBeenCalled();
  expect(busy).toHaveBeenCalledTimes(1);
  expect(idle).toHaveBeenCalledTimes(1);
  expect(result.current.getMessages('session-1').map((message) => message.id)).toEqual(['history']);

  act(() => {
    result.current.appendRealtime('session-1', row('second-prompt'));
    listener({ kind: 'status', sessionId: 'session-1', text: 'Working' });
    listener({ kind: 'codex_rate_limits_updated', updatedAt: Date.now() });
    listener({ kind: 'complete', sessionId: 'session-1', success: false });
  });
  expect(idle).toHaveBeenCalledTimes(2);
  expect(result.current.getMessages('session-1').map((message) => message.id)).toEqual(['history', 'second-prompt']);
});

test('the store rejects rows with missing, non-string or empty IDs without affecting later valid rows', async () => {
  const { result } = renderHook(() => useSessionStore());
  await act(async () => { await result.current.fetchFromServer('session-1'); });
  act(() => {
    for (const id of [undefined, null, 42, '', '  ']) {
      result.current.appendRealtime('session-1', { ...row('invalid'), id } as unknown as NormalizedMessage);
    }
    result.current.appendRealtime('session-1', row('next-prompt'));
  });
  expect(result.current.getMessages('session-1').map((message) => message.id)).toEqual(['history', 'next-prompt']);
});

test('a stopped Codex turn replaces its truncated preview with the persisted output', async () => {
  let history: NormalizedMessage[] = [row('history')];
  sessionMessages.mockImplementation(async () => ({
    ok: true,
    json: async () => ({ data: { messages: history, total: history.length, hasMore: false } }),
  }));
  let listener: (event: ServerEvent) => void = () => {};
  const idle = vi.fn();

  const { result } = renderHook(() => {
    const store = useSessionStore();
    useChatRealtimeHandlers({
      isActive: true, subscribe: (fn) => { listener = fn; return () => {}; }, provider: 'codex',
      selectedSession: { id: 'session-1' } as ProjectSession, currentSessionId: 'session-1',
      setTokenBudget: () => {}, pendingPermissionRequests: [], setPendingPermissionRequests: () => {},
      streamTimerRef: { current: null }, accumulatedStreamRef: { current: '' },
      lastSeqRef: { current: new Map() }, executionIdsRef: { current: new Map() },
      statusCheckSentAtRef: { current: new Map() }, onSessionIdle: idle,
      onSessionBackground: () => idle(),
      requestLatestMessages: async (sid) => { await store.refreshLatestFromServer(sid); },
      sessionStore: store,
    });
    return store;
  });
  await act(async () => { await result.current.fetchFromServer('session-1'); });

  act(() => {
    listener({ kind: 'stream_delta', sessionId: 'session-1', content: 'abc', seq: 1, executionId: 'exec-1' } as ServerEvent);
  });
  // Stop truncated the live frame; the provider persisted the complete text.
  history = [
    row('history'),
    {
      id: 'assistant-1', kind: 'text', role: 'assistant', content: 'abcdef', provider: 'codex',
      sessionId: 'session-1', timestamp: '2026-10-23T05:00:01.000Z',
    },
  ];

  act(() => {
    listener({
      kind: 'complete', sessionId: 'session-1', aborted: true,
      provider: 'codex', seq: 2, executionId: 'exec-1',
    } as ServerEvent);
  });

  await waitFor(() => {
    const messages = result.current.getMessages('session-1');
    expect(messages.map((message) => message.content)).toEqual(['history', 'abcdef']);
  });
  expect(result.current.getMessages('session-1').some((message) => message.content === 'abc')).toBe(false);
  expect(idle).toHaveBeenCalled();
});

test('a failed persisted-tail refresh keeps the provisional Stop preview', async () => {
  sessionMessages.mockImplementationOnce(async () => ({
    ok: true,
    json: async () => ({ data: { messages: [row('history')], total: 1, hasMore: false } }),
  }));
  sessionMessages.mockRejectedValueOnce(new Error('offline'));
  let listener: (event: ServerEvent) => void = () => {};

  const { result } = renderHook(() => {
    const store = useSessionStore();
    useChatRealtimeHandlers({
      isActive: true, subscribe: (fn) => { listener = fn; return () => {}; }, provider: 'codex',
      selectedSession: { id: 'session-1' } as ProjectSession, currentSessionId: 'session-1',
      setTokenBudget: () => {}, pendingPermissionRequests: [], setPendingPermissionRequests: () => {},
      streamTimerRef: { current: null }, accumulatedStreamRef: { current: '' },
      lastSeqRef: { current: new Map() }, executionIdsRef: { current: new Map() },
      statusCheckSentAtRef: { current: new Map() }, onSessionIdle: () => {},
      onSessionBackground: () => {},
      requestLatestMessages: async (sid) => { await store.refreshLatestFromServer(sid); },
      sessionStore: store,
    });
    return store;
  });
  await act(async () => { await result.current.fetchFromServer('session-1'); });

  act(() => {
    listener({ kind: 'stream_delta', sessionId: 'session-1', content: 'abc', seq: 1, executionId: 'exec-1' } as ServerEvent);
    listener({
      kind: 'complete', sessionId: 'session-1', aborted: true,
      provider: 'codex', seq: 2, executionId: 'exec-1',
    } as ServerEvent);
  });

  await waitFor(() => {
    expect(result.current.getMessages('session-1').map((message) => message.content)).toEqual(['history', 'abc']);
  });
});

test('a stopped Codex turn replaces its capped live tool_result with the persisted output', async () => {
  let history: NormalizedMessage[] = [row('history')];
  sessionMessages.mockImplementation(async () => ({
    ok: true,
    json: async () => ({ data: { messages: history, total: history.length, hasMore: false } }),
  }));
  let listener: (event: ServerEvent) => void = () => {};

  const { result } = renderHook(() => {
    const store = useSessionStore();
    useChatRealtimeHandlers({
      isActive: true, subscribe: (fn) => { listener = fn; return () => {}; }, provider: 'codex',
      selectedSession: { id: 'session-1' } as ProjectSession, currentSessionId: 'session-1',
      setTokenBudget: () => {}, pendingPermissionRequests: [], setPendingPermissionRequests: () => {},
      streamTimerRef: { current: null }, accumulatedStreamRef: { current: '' },
      lastSeqRef: { current: new Map() }, executionIdsRef: { current: new Map() },
      statusCheckSentAtRef: { current: new Map() }, onSessionIdle: () => {},
      onSessionBackground: () => {},
      requestLatestMessages: async (sid) => { await store.refreshLatestFromServer(sid); },
      sessionStore: store,
    });
    return store;
  });
  await act(async () => { await result.current.fetchFromServer('session-1'); });

  // The live command card is capped while the run is in flight.
  act(() => {
    listener({
      kind: 'tool_result', sessionId: 'session-1', id: 'live-tool-1', toolId: 'tool-1',
      toolName: 'Bash', content: 'command output (capped preview)', provider: 'codex',
      seq: 1, executionId: 'exec-1',
    } as ServerEvent);
  });

  // The provider persisted the full result under its own message id.
  history = [
    row('history'),
    {
      id: 'persisted-tool-1', kind: 'tool_result', toolId: 'tool-1', toolName: 'Bash',
      content: 'command output line 1\ncommand output line 2\ncommand output line 3',
      provider: 'codex', sessionId: 'session-1', timestamp: '2026-10-23T05:00:02.000Z',
    },
  ];

  act(() => {
    listener({
      kind: 'complete', sessionId: 'session-1', aborted: true,
      provider: 'codex', seq: 2, executionId: 'exec-1',
    } as ServerEvent);
  });

  await waitFor(() => {
    const toolResults = result.current.getMessages('session-1').filter((message) => message.kind === 'tool_result');
    expect(toolResults.map((message) => message.content)).toEqual([
      'command output line 1\ncommand output line 2\ncommand output line 3',
    ]);
  });
  expect(result.current.getMessages('session-1').some((message) => message.content === 'command output (capped preview)')).toBe(false);
});

test('only a reconnect idle ack for a background session defers its persisted tail refresh', () => {
  let listener: (event: ServerEvent) => void = () => {};
  const requestLatestMessages = vi.fn(async () => {});
  const reconnectRecoverySessionsRef = { current: new Set<string>() };

  renderHook(() => useChatRealtimeHandlers({
    isActive: true, subscribe: (fn) => { listener = fn; return () => {}; }, provider: 'codex',
    selectedSession: { id: 'session-b' } as ProjectSession, currentSessionId: 'session-b',
    setTokenBudget: () => {}, pendingPermissionRequests: [], setPendingPermissionRequests: () => {},
    streamTimerRef: { current: null }, accumulatedStreamRef: { current: '' },
    lastSeqRef: { current: new Map() }, executionIdsRef: { current: new Map() },
    statusCheckSentAtRef: { current: new Map() }, onSessionIdle: () => {},
    onSessionBackground: () => {},
    reconnectRecoverySessionsRef,
    requestLatestMessages,
    sessionStore: {} as unknown as SessionStore,
  }));

  // An ordinary idle ack (initial subscribe or a session switch) is not
  // reconnect recovery and must not finalize or fetch anything.
  act(() => {
    listener({
      kind: 'chat_subscribed', sessionId: 'session-a', isProcessing: false, pendingPermissions: [],
    } as ServerEvent);
  });
  expect(requestLatestMessages).not.toHaveBeenCalled();

  // The reconnect reattached A and its idle ack proves the run ended during
  // the gap: settle it and defer the background tail read.
  reconnectRecoverySessionsRef.current.add('session-a');
  act(() => {
    listener({
      kind: 'chat_subscribed', sessionId: 'session-a', isProcessing: false, pendingPermissions: [],
    } as ServerEvent);
  });
  expect(requestLatestMessages).toHaveBeenCalledWith('session-a', false);
});

test('a peer provider Stop keeps its old behavior and does not read the persisted tail', () => {
  let listener: (event: ServerEvent) => void = () => {};
  const requestLatestMessages = vi.fn(async () => {});

  renderHook(() => useChatRealtimeHandlers({
    isActive: true, subscribe: (fn) => { listener = fn; return () => {}; }, provider: 'claude',
    selectedSession: { id: 'session-1' } as ProjectSession, currentSessionId: 'session-1',
    setTokenBudget: () => {}, pendingPermissionRequests: [], setPendingPermissionRequests: () => {},
    streamTimerRef: { current: null }, accumulatedStreamRef: { current: '' },
    lastSeqRef: { current: new Map() }, executionIdsRef: { current: new Map() },
    statusCheckSentAtRef: { current: new Map() }, onSessionIdle: () => {},
    onSessionBackground: () => {},
    requestLatestMessages,
    sessionStore: {} as unknown as SessionStore,
  }));

  act(() => {
    listener({
      kind: 'complete', sessionId: 'session-1', aborted: true,
      provider: 'claude',
    } as ServerEvent);
  });
  expect(requestLatestMessages).not.toHaveBeenCalled();
});

test('a confirmed Worker handoff waiting notice deduplicates cleanly across live complete and history refresh', async () => {
  let listener: (event: ServerEvent) => void = () => {};
  const idle = vi.fn();
  const handoffNotice: NormalizedMessage = {
    id: 'codex:turn-1:worker_handoff',
    kind: 'task_notification',
    status: 'worker_handoff',
    summary: 'Waiting for Worker',
    provider: 'codex',
    sessionId: 'session-1',
    timestamp: '2026-10-23T05:00:05.000Z',
  };
  sessionMessages.mockResolvedValue({
    ok: true,
    json: async () => ({ data: { messages: [row('history'), handoffNotice], total: 2, hasMore: false } }),
  });

  const { result } = renderHook(() => {
    const store = useSessionStore();
    useChatRealtimeHandlers({
      isActive: true, subscribe: (fn) => { listener = fn; return () => {}; }, provider: 'codex',
      selectedSession: { id: 'session-1' } as ProjectSession, currentSessionId: 'session-1',
      setTokenBudget: () => {}, pendingPermissionRequests: [], setPendingPermissionRequests: () => {},
      streamTimerRef: { current: null }, accumulatedStreamRef: { current: '' },
      lastSeqRef: { current: new Map() }, executionIdsRef: { current: new Map() },
      statusCheckSentAtRef: { current: new Map() }, onSessionProcessing: () => {}, onSessionIdle: idle,
      onSessionBackground: () => idle(),
      requestLatestMessages: async (sid) => { await store.refreshLatestFromServer(sid); },
      sessionStore: store,
    });
    return store;
  });

  await act(async () => { await result.current.fetchFromServer('session-1'); });
  await act(async () => {
    listener(handoffNotice);
    listener({ kind: 'complete', sessionId: 'session-1', aborted: false, success: false, workerHandoff: true });
  });

  const notifications = result.current.getMessages('session-1').filter((message) => message.kind === 'task_notification');
  expect(notifications).toHaveLength(1);
  expect(notifications[0]?.id).toBe('codex:turn-1:worker_handoff');
  expect(notifications[0]?.status).toBe('worker_handoff');
  expect(idle).toHaveBeenCalled();
});
