import assert from 'node:assert/strict';

import { act, renderHook } from '@testing-library/react';
import { beforeEach, test, vi } from 'vitest';

import { useChatSessionState } from '@/modules/chat/hooks/useChatSessionState';
import { useSessionStore } from '@/modules/chat/hooks/useSessionStore';
import type { ChatMessage, NormalizedMessage, Project, ProjectSession } from '@/shared/types';

const sessionMessages = vi.fn();

vi.mock('@/shared/api', () => ({
  api: { providers: {
    sessionMessages: (...args: unknown[]) => sessionMessages(...args),
    sessionTokenUsage: async () => ({ ok: false }),
  } },
}));
vi.mock('@/shared/selectedProvider', () => ({ readSelectedProvider: () => 'codex' }));

const SESSION = { id: 'session-1' } as ProjectSession;
const SENT_AT = '2026-10-13T11:59:35.000Z';
const ACK_AT = '2026-10-13T11:59:37.000Z';

const prompt = (id = 'client-message-1'): ChatMessage => ({
  id, type: 'user', content: 'Explain how to reproduce it', timestamp: new Date(SENT_AT),
  images: [{ path: '/tmp/screenshot.png' }],
  files: [{ path: '/tmp/notes.txt', name: 'notes.txt' }],
});

const echo = (id = 'client-message-1'): NormalizedMessage => ({
  id, clientMessageId: id, sessionId: SESSION.id, provider: 'codex', kind: 'text', role: 'user',
  content: prompt().content, timestamp: ACK_AT,
  images: prompt().images, files: prompt().files,
});

function renderChat(
  selectedSession: ProjectSession | null = SESSION,
  selectedProject: Project | null = null,
) {
  const sendMessage = vi.fn();
  const resetStreamingState = vi.fn();
  const initialProps: { session: ProjectSession | null; project?: Project | null } = {
    session: selectedSession,
    project: selectedProject,
  };
  return renderHook(({ session, project }: { session: ProjectSession | null; project?: Project | null }) => {
    const store = useSessionStore();
    const chat = useChatSessionState({
      isActive: true, selectedProject: project ?? null, selectedSession: session,
      ws: null, sendMessage, resetStreamingState,
      statusCheckSentAtRef: { current: new Map() },
      lastSeqRef: { current: new Map() },
      sessionStore: store,
    });
    return { chat, store };
  }, { initialProps });
}

beforeEach(() => {
  sessionMessages.mockReset();
  sessionMessages.mockResolvedValue({
    ok: true, json: async () => ({ data: { messages: [], total: 0, hasMore: false } }),
  });
});

test('native user snapshots and reconnect replay update the original bubble, then history takes over', async () => {
  const { result } = renderChat();
  act(() => result.current.chat.addMessage(prompt()));

  // item/started, item/completed and reconnect replay all carry the send's ID.
  for (let seq = 1; seq <= 3; seq++) {
    act(() => result.current.store.appendRealtime(SESSION.id, { ...echo(), seq }));
    const messages = result.current.chat.chatMessages;
    assert.equal(messages.length, 1);
    assert.equal(result.current.store.getMessages(SESSION.id)[0].id, 'client-message-1');
    assert.equal(messages[0].timestamp, SENT_AT);
    assert.deepEqual(messages[0].images, prompt().images);
    assert.deepEqual(messages[0].files, prompt().files);
  }

  const persisted = { ...echo(), transcriptAnchorId: 'turn-1' };
  sessionMessages.mockResolvedValue({
    ok: true, json: async () => ({ data: { messages: [persisted], total: 1, hasMore: false } }),
  });
  await act(async () => { await result.current.store.refreshLatestFromServer(SESSION.id); });
  assert.deepEqual(result.current.store.getMessages(SESSION.id), [persisted]);
  assert.equal(result.current.store.getSessionSlot(SESSION.id)?.realtimeMessages.length, 0);
});

test('the first message keeps its send ID while waiting for the new session to become visible', () => {
  const { result, rerender } = renderChat(null);
  act(() => result.current.chat.addMessage(prompt(), SESSION.id));
  assert.equal(result.current.store.getMessages(SESSION.id).length, 1);

  rerender({ session: SESSION });
  act(() => result.current.store.appendRealtime(SESSION.id, echo()));
  assert.equal(result.current.chat.chatMessages.length, 1);
  assert.equal(result.current.store.getMessages(SESSION.id)[0].id, 'client-message-1');
});

test('the submitted prompt stays ahead of the first reply before selection commits', async () => {
  const { result, rerender } = renderChat(null);
  act(() => result.current.chat.addMessage({
    ...prompt(),
    timestamp: new Date('2026-12-04T02:18:22.000Z'),
  }, SESSION.id));

  // The new session's assistant stream can arrive before the selection render
  // commits. The composer already knows the allocated session id, so the
  // prompt must already be in that session's store ahead of the reply.
  act(() => result.current.store.appendRealtime(SESSION.id, {
    id: 'assistant-1',
    sessionId: SESSION.id,
    provider: 'codex',
    kind: 'text',
    role: 'assistant',
    content: 'I will check the connection selection logic.',
    timestamp: '2026-12-04T02:18:31.630Z',
  }));
  rerender({ session: SESSION });

  assert.deepEqual(
    result.current.chat.chatMessages.map((message) => message.content),
    [prompt().content, 'I will check the connection selection logic.'],
  );

  const persistedUser = {
    ...echo(),
    timestamp: '2026-12-04T02:18:21.333Z',
    transcriptAnchorId: 'turn-1',
  };
  const persistedAssistant: NormalizedMessage = {
    id: 'codex:turn-1:assistant-1',
    sessionId: SESSION.id,
    provider: 'codex',
    kind: 'text',
    role: 'assistant',
    content: 'I will check the connection selection logic.',
    timestamp: '2026-12-04T02:18:31.630Z',
  };
  sessionMessages.mockResolvedValue({
    ok: true,
    json: async () => ({
      data: { messages: [persistedUser, persistedAssistant], total: 2, hasMore: false },
    }),
  });
  await act(async () => { await result.current.store.refreshLatestFromServer(SESSION.id); });

  assert.deepEqual(
    result.current.store.getMessages(SESSION.id).map((message) => message.content),
    [prompt().content, 'I will check the connection selection logic.'],
  );
});

test('a successful retry drops the earlier creation error and keeps prompt before reply', async () => {
  const { result, rerender } = renderChat(null);
  const failure: ChatMessage = {
    type: 'error',
    content: 'Failed to start a new session: boom',
    timestamp: new Date('2026-12-04T02:18:19.000Z'),
  };
  act(() => result.current.chat.addMessage(failure));
  assert.deepEqual(
    result.current.chat.chatMessages.map((message) => message.content),
    [failure.content],
  );

  act(() => result.current.chat.addMessage({
    ...prompt('retry-send'),
    timestamp: new Date('2026-12-04T02:18:22.000Z'),
  }, SESSION.id));

  // The first reply can stream in before the selection render commits; the
  // retried prompt already sits in the allocated session's store.
  act(() => result.current.store.appendRealtime(SESSION.id, {
    id: 'assistant-retry',
    sessionId: SESSION.id,
    provider: 'codex',
    kind: 'text',
    role: 'assistant',
    content: 'I will check the connection selection logic.',
    timestamp: '2026-12-04T02:18:31.630Z',
  }));
  rerender({ session: SESSION });

  const expected = [prompt().content, 'I will check the connection selection logic.'];
  assert.deepEqual(
    result.current.chat.chatMessages.map((message) => message.content),
    expected,
  );

  const persistedUser = {
    ...echo('retry-send'),
    timestamp: '2026-12-04T02:18:21.333Z',
    transcriptAnchorId: 'turn-retry',
  };
  const persistedAssistant: NormalizedMessage = {
    id: 'codex:turn-retry:assistant-retry',
    sessionId: SESSION.id,
    provider: 'codex',
    kind: 'text',
    role: 'assistant',
    content: 'I will check the connection selection logic.',
    timestamp: '2026-12-04T02:18:31.630Z',
  };
  sessionMessages.mockResolvedValue({
    ok: true,
    json: async () => ({
      data: { messages: [persistedUser, persistedAssistant], total: 2, hasMore: false },
    }),
  });
  await act(async () => { await result.current.store.refreshLatestFromServer(SESSION.id); });

  assert.deepEqual(
    result.current.chat.chatMessages.map((message) => message.content),
    expected,
  );
});

test('an existing thread keeps a later turn before its live reply across clock domains', async () => {
  const priorUser: NormalizedMessage = {
    id: 'prior-user',
    sessionId: SESSION.id,
    provider: 'codex',
    kind: 'text',
    role: 'user',
    content: 'Earlier prompt',
    timestamp: '2026-12-04T02:00:00.000Z',
    transcriptAnchorId: 'turn-prior',
  };
  const priorReply: NormalizedMessage = {
    id: 'prior-reply',
    sessionId: SESSION.id,
    provider: 'codex',
    kind: 'text',
    role: 'assistant',
    content: 'Earlier reply',
    timestamp: '2026-12-04T02:00:05.000Z',
  };
  sessionMessages.mockResolvedValue({
    ok: true,
    json: async () => ({
      data: { messages: [priorUser, priorReply], total: 2, hasMore: false },
    }),
  });

  const { result } = renderChat();
  await act(async () => { await result.current.store.refreshLatestFromServer(SESSION.id); });

  act(() => result.current.chat.addMessage({
    ...prompt('later-send'),
    timestamp: new Date('2026-12-04T02:18:22.000Z'),
  }));
  // The native echo has its own row id and a server-clock timestamp, but it
  // still names the composer's send id, so it must stay the same prompt row.
  act(() => result.current.store.appendRealtime(SESSION.id, {
    ...echo('provider-user-row'),
    clientMessageId: 'later-send',
    timestamp: '2026-12-04T02:18:20.900Z',
  }));
  // Live Codex items have no native timestamp; the server stamps them on
  // receipt. A server clock behind the browser must not move the reply ahead
  // of the prompt that was appended before the turn started.
  act(() => result.current.store.appendRealtime(SESSION.id, {
    id: 'live-commentary',
    sessionId: SESSION.id,
    provider: 'codex',
    kind: 'text',
    role: 'assistant',
    content: 'Starting on the later turn.',
    timestamp: '2026-12-04T02:18:21.900Z',
  }));

  assert.deepEqual(
    result.current.store.getMessages(SESSION.id).map((message) => message.content),
    [priorUser.content, priorReply.content, prompt('later-send').content, 'Starting on the later turn.'],
  );
  assert.deepEqual(
    result.current.store.getMessages(SESSION.id).map((message) => message.id),
    [priorUser.id, priorReply.id, 'later-send', 'live-commentary'],
  );

  const persistedUser: NormalizedMessage = {
    ...echo('history-user-row'),
    clientMessageId: 'later-send',
    timestamp: '2026-12-04T02:18:21.333Z',
    transcriptAnchorId: 'turn-later',
  };
  const persistedReply: NormalizedMessage = {
    id: 'history-commentary',
    sessionId: SESSION.id,
    provider: 'codex',
    kind: 'text',
    role: 'assistant',
    content: 'Starting on the later turn.',
    timestamp: '2026-12-04T02:18:22.500Z',
  };
  sessionMessages.mockResolvedValue({
    ok: true,
    json: async () => ({
      data: {
        messages: [priorUser, priorReply, persistedUser, persistedReply],
        total: 4,
        hasMore: false,
      },
    }),
  });
  await act(async () => { await result.current.store.refreshLatestFromServer(SESSION.id); });

  assert.deepEqual(
    result.current.store.getMessages(SESSION.id).map((message) => message.content),
    [priorUser.content, priorReply.content, prompt('later-send').content, 'Starting on the later turn.'],
  );
  assert.deepEqual(
    result.current.store.getMessages(SESSION.id).map((message) => message.id),
    [priorUser.id, priorReply.id, persistedUser.id, persistedReply.id],
  );
});

test('a stale tail refresh does not prune a live reply that repeats the prior turn', async () => {
  const repeatedReply = 'Working on it.';
  const priorUser: NormalizedMessage = {
    id: 'prior-user',
    sessionId: SESSION.id,
    provider: 'codex',
    kind: 'text',
    role: 'user',
    content: 'Earlier prompt',
    timestamp: '2026-12-04T02:00:00.000Z',
    transcriptAnchorId: 'turn-prior',
  };
  const priorReply: NormalizedMessage = {
    id: 'prior-reply',
    sessionId: SESSION.id,
    provider: 'codex',
    kind: 'text',
    role: 'assistant',
    content: repeatedReply,
    timestamp: '2026-12-04T02:00:05.000Z',
  };
  sessionMessages.mockResolvedValue({
    ok: true,
    json: async () => ({
      data: { messages: [priorUser, priorReply], total: 2, hasMore: false },
    }),
  });

  const { result } = renderChat();
  await act(async () => { await result.current.store.refreshLatestFromServer(SESSION.id); });

  act(() => result.current.chat.addMessage({
    ...prompt('later-send'),
    timestamp: new Date('2026-12-04T02:18:22.000Z'),
  }));
  act(() => result.current.store.appendRealtime(SESSION.id, {
    ...echo('provider-user-row'),
    clientMessageId: 'later-send',
    timestamp: '2026-12-04T02:18:20.900Z',
  }));
  const liveReply: NormalizedMessage = {
    id: 'live-commentary',
    sessionId: SESSION.id,
    provider: 'codex',
    kind: 'text',
    role: 'assistant',
    content: repeatedReply,
    timestamp: '2026-12-04T02:18:21.900Z',
  };
  act(() => result.current.store.appendRealtime(SESSION.id, liveReply));

  // Indexing lags: the refresh returns only the prior turn even though the new
  // turn is already streaming. Its reply repeats the previous reply verbatim,
  // so turn attribution decides whether the live row survives.
  await act(async () => { await result.current.store.refreshLatestFromServer(SESSION.id); });
  assert.deepEqual(
    result.current.store.getMessages(SESSION.id).map((message) => message.id),
    [priorUser.id, priorReply.id, 'later-send', liveReply.id],
  );

  // The new prompt is persisted before its reply. The optimistic row hands its
  // identity over, but the still-unindexed reply must keep its place after it.
  const persistedUser: NormalizedMessage = {
    ...echo('history-user-row'),
    clientMessageId: 'later-send',
    timestamp: '2026-12-04T02:18:21.333Z',
    transcriptAnchorId: 'turn-later',
  };
  sessionMessages.mockResolvedValue({
    ok: true,
    json: async () => ({
      data: {
        messages: [priorUser, priorReply, persistedUser],
        total: 3,
        hasMore: false,
      },
    }),
  });
  await act(async () => { await result.current.store.refreshLatestFromServer(SESSION.id); });
  assert.deepEqual(
    result.current.store.getMessages(SESSION.id).map((message) => message.id),
    [priorUser.id, priorReply.id, persistedUser.id, liveReply.id],
  );

  const persistedReply: NormalizedMessage = {
    ...liveReply,
    id: 'history-commentary',
    timestamp: '2026-12-04T02:18:22.500Z',
  };
  sessionMessages.mockResolvedValue({
    ok: true,
    json: async () => ({
      data: {
        messages: [priorUser, priorReply, persistedUser, persistedReply],
        total: 4,
        hasMore: false,
      },
    }),
  });
  await act(async () => { await result.current.store.refreshLatestFromServer(SESSION.id); });
  assert.deepEqual(
    result.current.store.getMessages(SESSION.id).map((message) => message.id),
    [priorUser.id, priorReply.id, persistedUser.id, persistedReply.id],
  );
});

test('a draft failure and its late callback never enter another selected session', async () => {
  const project = {
    projectId: 'project-1',
    displayName: 'Project',
    fullPath: '/tmp/project',
  } as Project;
  const otherSession = { id: 'session-2' } as ProjectSession;
  const otherRow: NormalizedMessage = {
    id: 'other-row',
    sessionId: otherSession.id,
    provider: 'codex',
    kind: 'text',
    role: 'assistant',
    content: 'Existing session row',
    timestamp: '2026-12-04T02:18:18.000Z',
  };
  const hydratedRow = { ...otherRow, content: 'Hydrated session row' };
  let resolveHistory: ((value: unknown) => void) | undefined;
  sessionMessages.mockImplementationOnce(() => new Promise((resolve) => {
    resolveHistory = resolve;
  }));

  const { result, rerender } = renderChat(null, project);
  const failure: ChatMessage = {
    type: 'error',
    content: 'Failed to start a new session: boom',
    timestamp: new Date('2026-12-04T02:18:19.000Z'),
  };
  const lateDraftFailure: ChatMessage = {
    type: 'error',
    content: 'A draft callback failed late',
    timestamp: new Date('2026-12-04T02:18:20.000Z'),
  };
  act(() => result.current.chat.addMessage(failure));
  const addDraftMessage = result.current.chat.addMessage;
  assert.deepEqual(
    result.current.chat.chatMessages.map((message) => message.content),
    [failure.content],
  );

  act(() => result.current.store.appendRealtime(otherSession.id, otherRow));
  rerender({ session: otherSession, project });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

  assert.deepEqual(result.current.chat.chatMessages.map((message) => message.content), [otherRow.content]);
  assert.deepEqual(
    result.current.store.getMessages(otherSession.id).map((message) => message.content),
    [otherRow.content],
  );

  act(() => addDraftMessage(lateDraftFailure));
  assert.deepEqual(result.current.chat.chatMessages.map((message) => message.content), [otherRow.content]);

  await act(async () => {
    resolveHistory?.({
      ok: true,
      json: async () => ({ data: { messages: [hydratedRow], total: 1, hasMore: false } }),
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  assert.deepEqual(result.current.chat.chatMessages.map((message) => message.content), [hydratedRow.content]);
  assert.deepEqual(
    result.current.store.getMessages(otherSession.id).map((message) => message.content),
    [hydratedRow.content],
  );

  rerender({ session: null, project });
  assert.deepEqual(result.current.chat.chatMessages, []);
});

test('separate sends of identical text remain separate after native echoes', () => {
  const { result } = renderChat();
  for (const id of ['first-send', 'second-send']) {
    act(() => result.current.chat.addMessage(prompt(id)));
    act(() => result.current.store.appendRealtime(SESSION.id, echo(id)));
  }
  assert.equal(result.current.chat.chatMessages.length, 2);
  assert.deepEqual(result.current.store.getMessages(SESSION.id).map((message) => message.id), ['first-send', 'second-send']);
});

test('native ack followed by client-ID-less history still leaves one user row', async () => {
  const { result } = renderChat();
  act(() => result.current.chat.addMessage(prompt()));

  // item/started repeats the composer's ID, so it replaces the optimistic row.
  act(() => result.current.store.appendRealtime(SESSION.id, echo()));
  assert.equal(result.current.chat.chatMessages.length, 1);

  // A thread started with historyMode "legacy" returns this turn without a
  // client id, so the ack and the persisted copy carry different identities.
  const persisted = {
    ...echo('provider-generated-id'), clientMessageId: undefined, transcriptAnchorId: 'turn-1',
  };
  sessionMessages.mockResolvedValue({
    ok: true, json: async () => ({ data: { messages: [persisted], total: 1, hasMore: false } }),
  });
  await act(async () => { await result.current.store.refreshLatestFromServer(SESSION.id); });

  const messages = result.current.chat.chatMessages;
  assert.equal(messages.length, 1);
  assert.equal(messages[0].content, persisted.content);
  assert.deepEqual(result.current.store.getMessages(SESSION.id), [persisted]);
  assert.equal(result.current.store.getSessionSlot(SESSION.id)?.realtimeMessages.length, 0);
});

test('native snapshots keep local edit provenance and attachments the echo omits', () => {
  const { result } = renderChat();
  act(() => result.current.chat.addMessage({ ...prompt('edited-send'), replacesAnchorId: 'turn-1' }));

  // The provider's item snapshot is authoritative for content, but it does not
  // know this is a pending replacement or which files the optimistic row holds.
  act(() => result.current.store.appendRealtime(SESSION.id, {
    ...echo('edited-send'), content: 'Edited prompt', images: undefined, files: undefined,
  }));

  const [row] = result.current.store.getMessages(SESSION.id);
  assert.equal(row.content, 'Edited prompt');
  assert.equal(row.timestamp, SENT_AT);
  assert.equal(row.isOptimistic, true);
  assert.equal(row.replacesAnchorId, 'turn-1');
  assert.deepEqual(row.images, prompt().images);
  assert.deepEqual(row.files, prompt().files);

  // Attachments the snapshot does carry are still applied normally.
  act(() => result.current.store.appendRealtime(SESSION.id, {
    ...echo('edited-send'), content: 'Edited prompt again',
    images: [{ path: '/tmp/native.png' }], files: [],
  }));
  const [updated] = result.current.store.getMessages(SESSION.id);
  assert.equal(updated.content, 'Edited prompt again');
  assert.deepEqual(updated.images, [{ path: '/tmp/native.png' }]);
  assert.deepEqual(updated.files, prompt().files);
});

test('a late native ack or replay never re-adds a row history already took over', async () => {
  const { result } = renderChat();
  act(() => result.current.chat.addMessage(prompt()));

  // Legacy history returns the same turn without a client id, so the row that
  // takes the echo over has an identity the composer never saw.
  const persisted = { ...echo('provider-generated-id'), clientMessageId: undefined };
  sessionMessages.mockResolvedValue({
    ok: true, json: async () => ({ data: { messages: [persisted], total: 1, hasMore: false } }),
  });
  await act(async () => { await result.current.store.refreshLatestFromServer(SESSION.id); });
  assert.equal(result.current.chat.chatMessages.length, 1);

  // item/started, item/completed and reconnect replay still carry the send ID.
  for (let seq = 1; seq <= 3; seq++) {
    act(() => result.current.store.appendRealtime(SESSION.id, {
      ...echo(), seq, isStreaming: seq < 3,
    }));
    assert.equal(result.current.chat.chatMessages.length, 1);
    const rows = result.current.store.getMessages(SESSION.id);
    assert.deepEqual(rows.map((message) => message.id), ['provider-generated-id']);
    assert.equal(rows[0].content, persisted.content);
  }
});

test('the first send stays a single row when its history takeover arrives first', async () => {
  const { result, rerender } = renderChat(null);
  act(() => result.current.chat.addMessage(prompt(), SESSION.id));

  const persisted = { ...echo('provider-generated-id'), clientMessageId: undefined };
  sessionMessages.mockResolvedValue({
    ok: true, json: async () => ({ data: { messages: [persisted], total: 1, hasMore: false } }),
  });
  await act(async () => {
    rerender({ session: SESSION });
    await result.current.store.refreshLatestFromServer(SESSION.id);
  });
  assert.equal(result.current.chat.chatMessages.length, 1);

  act(() => result.current.store.appendRealtime(SESSION.id, echo()));
  assert.equal(result.current.chat.chatMessages.length, 1);
  assert.deepEqual(
    result.current.store.getMessages(SESSION.id).map((message) => message.id),
    ['provider-generated-id'],
  );
});

test('a retired history row accounts for only one of two identical sends', async () => {
  const { result } = renderChat();
  act(() => result.current.chat.addMessage(prompt('first-send')));
  act(() => result.current.store.appendRealtime(SESSION.id, echo('first-send')));

  const h1 = { ...echo('history-1'), clientMessageId: undefined };
  sessionMessages.mockResolvedValue({
    ok: true, json: async () => ({ data: { messages: [h1], total: 1, hasMore: false } }),
  });
  await act(async () => { await result.current.store.refreshLatestFromServer(SESSION.id); });
  assert.deepEqual(result.current.store.getMessages(SESSION.id).map((message) => message.id), ['history-1']);

  // The second send repeats the text exactly. H1 belongs to the first send.
  act(() => result.current.chat.addMessage({
    ...prompt('second-send'), timestamp: new Date('2026-10-13T11:59:40.000Z'),
  }));
  assert.deepEqual(
    result.current.store.getMessages(SESSION.id).map((message) => message.id),
    ['history-1', 'second-send'],
  );

  // Legacy readers regenerate the persisted ID on every read.
  const h1ReadAgain = { ...h1, id: 'history-1-regenerated' };
  sessionMessages.mockResolvedValue({
    ok: true, json: async () => ({ data: { messages: [h1ReadAgain], total: 1, hasMore: false } }),
  });
  await act(async () => { await result.current.store.refreshLatestFromServer(SESSION.id); });
  assert.deepEqual(
    result.current.store.getMessages(SESSION.id).map((message) => message.id),
    ['history-1-regenerated', 'second-send'],
  );

  act(() => result.current.store.appendRealtime(SESSION.id, echo('second-send')));
  assert.equal(result.current.chat.chatMessages.length, 2);

  const h2 = { ...echo('history-2'), clientMessageId: undefined, timestamp: '2026-10-13T11:59:42.000Z' };
  sessionMessages.mockResolvedValue({
    ok: true, json: async () => ({
      data: { messages: [h1ReadAgain, h2], total: 2, hasMore: false },
    }),
  });
  await act(async () => { await result.current.store.refreshLatestFromServer(SESSION.id); });
  assert.deepEqual(
    result.current.store.getMessages(SESSION.id).map((message) => message.id),
    ['history-1-regenerated', 'history-2'],
  );
});

test('a native snapshot associates by clientMessageId without merging another send', () => {
  const { result } = renderChat();
  act(() => result.current.chat.addMessage(prompt('local-canonical')));

  // The provider's own item id differs, but it keeps the composer's send ID.
  act(() => result.current.store.appendRealtime(SESSION.id, {
    ...echo('provider-item-id'), clientMessageId: 'local-canonical',
  }));
  let messages = result.current.store.getMessages(SESSION.id);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].id, 'local-canonical');
  assert.equal(messages[0].timestamp, SENT_AT);

  // A different submission with identical text keeps its own client ID.
  act(() => result.current.store.appendRealtime(SESSION.id, {
    ...echo('other-client-id'), id: 'provider-item-id-2', clientMessageId: 'other-client-id',
  }));
  messages = result.current.store.getMessages(SESSION.id);
  assert.equal(messages.length, 2);
  assert.deepEqual(messages.map((message) => message.id), ['local-canonical', 'provider-item-id-2']);
});

test('history without a client ID still replaces the optimistic bubble', async () => {
  const { result } = renderChat();
  act(() => result.current.chat.addMessage(prompt()));
  const persisted = { ...echo('provider-generated-id'), clientMessageId: undefined };
  sessionMessages.mockResolvedValue({
    ok: true, json: async () => ({ data: { messages: [persisted], total: 1, hasMore: false } }),
  });
  await act(async () => { await result.current.store.refreshLatestFromServer(SESSION.id); });
  assert.deepEqual(result.current.store.getMessages(SESSION.id), [persisted]);
});

test('refreshing the first send does not hide a pending identical second send', async () => {
  const { result } = renderChat();
  act(() => {
    result.current.chat.addMessage(prompt('first-send'));
    result.current.store.appendRealtime(SESSION.id, echo('first-send'));
    result.current.chat.addMessage({ ...prompt('second-send'), timestamp: new Date('2026-10-13T11:59:38.000Z') });
  });
  sessionMessages.mockResolvedValue({
    ok: true, json: async () => ({ data: { messages: [echo('first-send')], total: 1, hasMore: false } }),
  });
  await act(async () => { await result.current.store.refreshLatestFromServer(SESSION.id); });
  assert.equal(result.current.chat.chatMessages.length, 2);
  assert.deepEqual(result.current.store.getMessages(SESSION.id).map((message) => message.id), ['first-send', 'second-send']);

  act(() => result.current.store.appendRealtime(SESSION.id, echo('second-send')));
  assert.equal(result.current.chat.chatMessages.length, 2);
});

test('a native echo that arrives before the optimistic row keeps one bubble and its send identity', () => {
  const { result } = renderChat();

  // The provider's item names this send under its own row id and carries the
  // composer's client id; the optimistic row is appended afterwards under that
  // send id and has no client id of its own. Matching only in one direction
  // stacked two identical bubbles here.
  act(() => result.current.store.appendRealtime(SESSION.id, {
    ...echo('provider-item-id'), clientMessageId: 'client-message-1',
  }));
  act(() => result.current.chat.addMessage(prompt('client-message-1')));

  const rows = result.current.store.getMessages(SESSION.id);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, 'provider-item-id');
  // The established native identity survives the late optimistic copy.
  assert.equal(rows[0].clientMessageId, 'client-message-1');
  // First appearance wins the timestamp, whichever side arrived first.
  assert.equal(rows[0].timestamp, ACK_AT);
});

test('a native echo under its own row id associates with an earlier optimistic send id', () => {
  const { result } = renderChat();

  // The ordinary composer order: the optimistic row uses the send id as its row
  // id, then the provider repeats the turn under its own item id.
  act(() => result.current.chat.addMessage(prompt('client-message-1')));
  act(() => result.current.store.appendRealtime(SESSION.id, {
    ...echo('provider-item-id'), clientMessageId: 'client-message-1',
  }));

  const rows = result.current.store.getMessages(SESSION.id);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, 'client-message-1');
  // The native snapshot's identity is recorded on the row the user sees.
  assert.equal(rows[0].clientMessageId, 'client-message-1');
});

test('distinct explicit send IDs stay distinct when a native echo arrives first', () => {
  const { result } = renderChat();

  act(() => result.current.store.appendRealtime(SESSION.id, {
    ...echo('provider-item-a'), clientMessageId: 'first-send',
  }));
  act(() => result.current.store.appendRealtime(SESSION.id, {
    ...echo('provider-item-b'), clientMessageId: 'second-send',
  }));
  // The exact same text was sent twice on purpose; both must remain.
  act(() => result.current.chat.addMessage(prompt('first-send')));
  act(() => result.current.chat.addMessage(prompt('second-send')));

  assert.equal(result.current.chat.chatMessages.length, 2);
  assert.deepEqual(
    result.current.store.getMessages(SESSION.id).map((message) => message.id),
    ['provider-item-a', 'provider-item-b'],
  );
});

test('a replay of a native echo updates the surviving row instead of adding a second one', () => {
  const { result } = renderChat();

  act(() => result.current.store.appendRealtime(SESSION.id, {
    ...echo('provider-item-id'), clientMessageId: 'client-message-1',
  }));
  act(() => result.current.chat.addMessage(prompt('client-message-1')));
  // Reconnect replay repeats the native item, then a `completed` snapshot does.
  act(() => result.current.store.appendRealtime(SESSION.id, {
    ...echo('provider-item-id'), clientMessageId: 'client-message-1', seq: 2,
  }));
  act(() => result.current.store.appendRealtime(SESSION.id, {
    ...echo('provider-item-id'), clientMessageId: 'client-message-1', seq: 3, isStreaming: false,
  }));

  assert.equal(result.current.chat.chatMessages.length, 1);
  assert.equal(result.current.store.getMessages(SESSION.id)[0].id, 'provider-item-id');
});
