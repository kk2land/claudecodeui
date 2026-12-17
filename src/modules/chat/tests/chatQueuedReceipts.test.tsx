import assert from 'node:assert/strict';

import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import '@/modules/i18n';
import { useChatRealtimeHandlers } from '@/modules/chat/hooks/useChatRealtimeHandlers';
import { useChatComposerState } from '@/modules/chat/hooks/useChatComposerState';
import { useSessionStore } from '@/modules/chat/hooks/useSessionStore';
import {
  hydrateChatDrafts,
  readDraftMeta,
  readQueuedMessages,
  resetChatDrafts,
  writeDraftMeta,
  writeDraftText,
  writeQueuedMessages,
} from '@/shared/chatDrafts';
import type {
  ChatMessage,
  CodexControls,
  CodexSessionState,
  LLMProvider,
  PermissionMode,
  Project,
  ProjectSession,
  ServerEvent,
  SessionActivityMap,
} from '@/shared/types';

/**
 * Server-owned queue receipts: when only Worker activity makes the session
 * busy, the composer still submits normally. The backend accepts the send and
 * answers `chat_queued`; that receipt must convert the optimistic row into the
 * same durable queue card the dispatcher will later start, without resending
 * or leaking across conversations.
 */

const PROJECT: Project = { projectId: 'project-1', displayName: 'Project One', fullPath: '/tmp/project-one' };
const SESSION_A: ProjectSession = { id: 'session-a' };
const SESSION_B: ProjectSession = { id: 'session-b' };
const UPLOADED = { name: 'notes.txt', path: '/uploads/notes.txt', mimeType: 'text/plain', size: 5 };
const CLEANING_ERROR = '这条历史会话正在清理，消息未发送。请切换到当前会话，或稍后重试。';

type StoredQueueEntry = { id?: string; content: string; options?: Record<string, unknown>; attachments?: unknown[] };

let serverDrafts: Array<{ scope: string; text: string; queuedMessages: StoredQueueEntry[] }> = [];
let saveDraftBodies: Array<Record<string, unknown>> = [];
/** Counts only asset uploads, so a restored descriptor can be shown to skip a second upload. */
let assetUploads = 0;
let emit: ((event: ServerEvent) => void) | null = null;

const subscribe = (listener: (event: ServerEvent) => void) => {
  emit = listener;
  return () => {
    if (emit === listener) emit = null;
  };
};

const json = (body: unknown) => new Response(JSON.stringify(body), {
  status: 200,
  headers: { 'Content-Type': 'application/json' },
});

beforeEach(() => {
  localStorage.clear();
  resetChatDrafts();
  serverDrafts = [];
  saveDraftBodies = [];
  assetUploads = 0;
  emit = null;
  vi.stubGlobal('fetch', vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
    const path = String(url);
    if (path.includes('/api/assets/files')) {
      assetUploads += 1;
      const form = init?.body as FormData;
      return json({
        attachments: (form.getAll('files') as File[]).map((file) => ({
          name: file.name,
          path: `/uploads/${file.name}`,
          mimeType: file.type,
          size: file.size,
        })),
      });
    }
    if (path.endsWith('/api/user/drafts')) {
      if ((init?.method ?? 'GET') === 'PUT') {
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : {};
        saveDraftBodies.push(body);
      }
      return json({ drafts: serverDrafts });
    }
    return json([]);
  }));
});

afterEach(() => {
  cleanup();
  resetChatDrafts();
  vi.unstubAllGlobals();
  localStorage.clear();
});

const codexControls = (state: CodexSessionState): CodexControls => ({
  sessionId: SESSION_A.id,
  state,
  error: null,
  pending: false,
  delivery: null,
  hasActiveWorkers: true,
  control: async () => null,
  steer: async () => undefined,
});

const workerIdleState: CodexSessionState = {
  runtime: 'app-server',
  mode: 'default',
  turnId: null,
  phase: 'idle',
  goal: null,
  questions: [],
  workerEnabled: true,
};

type RenderArgs = {
  session?: ProjectSession;
  isLoading?: boolean;
  provider?: LLMProvider;
  codexState?: CodexSessionState;
  supportsSteering?: boolean;
  processingSessions?: SessionActivityMap;
  onSessionIdle?: () => void;
  onSessionProcessing?: () => void;
};

function renderHarness({
  session = SESSION_A,
  isLoading = false,
  provider = 'codex',
  codexState = workerIdleState,
  supportsSteering = false,
  processingSessions = new Map(),
  onSessionIdle = () => undefined,
  onSessionProcessing = () => undefined,
}: RenderArgs = {}) {
  const sent: Array<Record<string, unknown>> = [];
  const statusCheckSentAtRef = { current: new Map<string, number>() };
  const lastSeqRef = { current: new Map<string, number>() };
  const executionIdsRef = { current: new Map<string, string>() };
  const view = renderHook(() => {
    const store = useSessionStore();
    const composer = useChatComposerState({
      selectedProject: PROJECT,
      selectedSession: session,
      currentSessionId: session.id,
      provider,
      permissionMode: 'default',
      cyclePermissionMode: () => undefined,
      resolvePermissionModeForProvider: () => 'default' as PermissionMode,
      currentProviderModel: 'test-model',
      currentProviderEffort: 'medium',
      isLoading,
      ...(provider === 'codex' ? { codexControls: codexControls(codexState) } : {}),
      canAbortSession: false,
      tokenBudget: null,
      processingSessions,
      supportsSteering,
      sendMessage: (message) => { sent.push(message as Record<string, unknown>); },
      scrollToBottom: () => undefined,
      addMessage: (message: ChatMessage) => {
        const messageId = typeof message.id === 'string' ? message.id : '';
        if (!messageId || message.type === 'error') {
          if (message.type === 'error') {
            store.appendRealtime(session.id, {
              id: `error-${store.getMessages(session.id).length}`,
              sessionId: session.id,
              timestamp: new Date().toISOString(),
              provider,
              kind: 'error',
              content: String(message.content ?? ''),
            });
          }
          return;
        }
        store.appendRealtime(session.id, {
          id: messageId,
          clientMessageId: messageId,
          sessionId: session.id,
          timestamp: new Date(message.timestamp).toISOString(),
          provider,
          kind: 'text',
          role: 'user',
          isOptimistic: true,
          content: message.content,
          images: message.images,
          files: message.files,
        });
      },
      setIsUserScrolledUp: () => undefined,
      setPendingPermissionRequests: () => undefined,
    });
    useChatRealtimeHandlers({
      isActive: true,
      subscribe,
      provider,
      selectedSession: session,
      currentSessionId: session.id,
      setTokenBudget: () => undefined,
      pendingPermissionRequests: [],
      setPendingPermissionRequests: () => undefined,
      streamTimerRef: { current: null },
      accumulatedStreamRef: { current: '' },
      lastSeqRef,
      executionIdsRef,
      statusCheckSentAtRef,
      onSessionProcessing,
      onSessionIdle,
      onSessionBackground: () => undefined,
      onSteerOutcome: composer.handleSteerOutcome,
      getSessionActivity: () => undefined,
      onWebSocketReconnect: () => undefined,
      requestLatestMessages: async () => undefined,
      sessionStore: store,
    });
    return { composer, store };
  });
  const submit = async (text: string, files: File[] = []) => {
    await act(async () => {
      view.result.current.composer.setInput(text);
      view.result.current.composer.setAttachedFiles(files);
    });
    await act(async () => {
      await view.result.current.composer.handleSubmit({ preventDefault: () => undefined } as never);
    });
  };
  const send = async (event: ServerEvent) => {
    await act(async () => {
      emit?.(event);
    });
  };
  return { view, sent, submit, send };
}

const failNextDraftSave = () => {
  const fallback = vi.mocked(fetch).getMockImplementation();
  assert.ok(fallback);
  let failed = false;
  vi.mocked(fetch).mockImplementation(async (url: RequestInfo | URL, init?: RequestInit) => {
    if (!failed && String(url).endsWith('/api/user/drafts') && init?.method === 'PUT') {
      failed = true;
      return new Response(JSON.stringify({
        success: false,
        error: { code: 'RESIDENT_HISTORY_CLEANING', message: CLEANING_ERROR },
      }), { status: 409, headers: { 'Content-Type': 'application/json' } });
    }
    return fallback(url, init);
  });
};

const queueAck = (
  frame: Record<string, unknown>,
  messageId: string,
  queue: StoredQueueEntry[],
  attachments: unknown[] = [],
) => {
  const options = frame.options as Record<string, unknown>;
  const clientMessageId = String(options.clientMessageId);
  serverDrafts = [{ scope: String(frame.sessionId), text: '', queuedMessages: queue }];
  return {
    kind: 'chat_queued',
    sessionId: frame.sessionId,
    clientMessageId,
    messageId,
    queuedMessage: {
      id: messageId,
      content: frame.content,
      options,
      attachments,
    },
  } as ServerEvent;
};

test('worker-only activity still submits a normal chat.send without local queueing', async () => {
  const { view, sent, submit } = renderHarness();

  await submit('deploy the worker');

  assert.equal(sent.filter((frame) => frame.type === 'chat.send').length, 1);
  assert.deepEqual(readQueuedMessages(SESSION_A.id), [], 'the client did not invent a queue entry');
  assert.equal(view.result.current.store.getMessages(SESSION_A.id).length, 1, 'the optimistic turn stays visible until the receipt');
});

test('chat_queued converts the optimistic turn into one queue card without resending', async () => {
  const onSessionIdle = vi.fn();
  const { view, sent, submit, send } = renderHarness({ onSessionIdle });
  const file = new File(['notes'], 'notes.txt', { type: 'text/plain' });
  await submit('deploy the worker', [file]);

  const frame = sent.find((entry) => entry.type === 'chat.send');
  assert.ok(frame);
  await send(queueAck(frame, 'queued-1', [{
    id: 'queued-1',
    content: 'deploy the worker',
    options: frame.options as Record<string, unknown>,
    attachments: [UPLOADED],
  }], [UPLOADED]));

  await waitFor(() => assert.equal(view.result.current.composer.queuedDrafts.length, 1));
  assert.equal(view.result.current.composer.queuedDrafts[0].id, 'queued-1');
  assert.equal(
    view.result.current.composer.queuedDrafts[0].options?.clientMessageId,
    (frame.options as Record<string, unknown>).clientMessageId,
    'the queue card retains the original send identity',
  );
  assert.deepEqual(readQueuedMessages(SESSION_A.id).map(({ id }) => id), ['queued-1']);
  assert.deepEqual(view.result.current.store.getMessages(SESSION_A.id), [], 'the optimistic row is not left beside its queue card');
  assert.equal(sent.filter((entry) => entry.type === 'chat.send').length, 1, 'the accepted message is never resent');
  assert.equal(
    saveDraftBodies.some((body) => Array.isArray(body.queuedMessages)),
    false,
    'the receipt does not PUT a composer queue snapshot over the server-owned queue',
  );
  assert.equal(onSessionIdle.mock.calls.length, 0, 'queueing does not idle an active turn');

  // A fresh composer reads the durable store before any request lands, so the
  // card survives a reload as well as a session switch.
  view.unmount();
  const refreshed = renderHarness({ onSessionIdle });
  assert.equal(refreshed.view.result.current.composer.queuedDrafts[0]?.id, 'queued-1');
});

test('an ACK arriving after hydrate fills its card and edits without a second upload', async () => {
  const { view, sent, submit, send } = renderHarness();
  const file = new File(['notes'], 'notes.txt', { type: 'text/plain' });
  await submit('hydrated before ACK', [file]);
  const frame = sent.find((entry) => entry.type === 'chat.send');
  assert.ok(frame);
  const queued = {
    id: 'early-ticket',
    content: 'hydrated before ACK',
    options: frame.options as Record<string, unknown>,
    attachments: [UPLOADED],
  };

  // The ordinary draft poll lands first and draws the card without a File.
  serverDrafts = [{ scope: SESSION_A.id, text: '', queuedMessages: [queued] }];
  await act(async () => { await hydrateChatDrafts(); });
  await waitFor(() => assert.equal(view.result.current.composer.queuedDrafts.length, 1));
  assert.deepEqual(view.result.current.composer.queuedDrafts[0].attachments, []);

  await send(queueAck(frame, 'early-ticket', [queued], [UPLOADED]));
  await waitFor(() => assert.equal(view.result.current.composer.queuedDrafts[0]?.attachments[0], file));

  // A repeat receipt must not replace the File already retained on this page.
  await send(queueAck(frame, 'early-ticket', [queued], [UPLOADED]));
  await waitFor(() => assert.equal(view.result.current.composer.queuedDrafts[0]?.attachments[0], file));
  assert.equal(
    saveDraftBodies.some((body) => Array.isArray(body.queuedMessages)),
    false,
    'hydrate plus ACK reconciliation does not PUT the queue or the File',
  );

  await act(async () => { view.result.current.composer.editQueuedDraft('early-ticket'); });
  // The ticket was already uploaded: editing restores its descriptor and drops
  // the browser File, so the resend cannot upload the same file again.
  assert.deepEqual(view.result.current.composer.attachedFiles, []);
  assert.deepEqual(view.result.current.composer.storedAttachments, [UPLOADED]);
  await act(async () => {
    await view.result.current.composer.handleSubmit({ preventDefault: () => undefined } as never);
  });
  const resent = sent.filter((entry) => entry.type === 'chat.send')[1];
  assert.ok(resent);
  assert.deepEqual((resent.options as Record<string, unknown>).attachments, [UPLOADED]);
  assert.equal(assetUploads, 1, 'editing the acknowledged card does not upload its file again');
});

test('a dispatched echo retires the queue card and leaves exactly one transcript row', async () => {
  const { view, sent, submit, send } = renderHarness();
  await submit('deploy the worker');
  const frame = sent.find((entry) => entry.type === 'chat.send');
  assert.ok(frame);
  const ack = queueAck(frame, 'queued-1', [{
    id: 'queued-1',
    content: 'deploy the worker',
    options: frame.options as Record<string, unknown>,
  }]);
  await send(ack);
  await waitFor(() => assert.equal(view.result.current.composer.queuedDrafts.length, 1));

  serverDrafts = [];
  await send({
    kind: 'text',
    role: 'user',
    id: 'provider-row-1',
    clientMessageId: ack.clientMessageId,
    sessionId: SESSION_A.id,
    provider: 'codex',
    content: 'deploy the worker',
    timestamp: new Date().toISOString(),
  });
  await waitFor(() => assert.equal(view.result.current.composer.queuedDrafts.length, 0));

  const rows = view.result.current.store.getMessages(SESSION_A.id);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, 'provider-row-1');
  assert.equal(rows[0].content, 'deploy the worker');
});

test('a receipt for another session never appears in the open composer', async () => {
  const { view, sent, send } = renderHarness();
  await act(async () => {
    view.result.current.store.appendRealtime(SESSION_B.id, {
      id: 'client-b',
      clientMessageId: 'client-b',
      sessionId: SESSION_B.id,
      timestamp: new Date().toISOString(),
      provider: 'codex',
      kind: 'text',
      role: 'user',
      isOptimistic: true,
      content: 'for the other chat',
    });
  });
  await act(async () => { view.result.current.composer.setInput('typing here'); });

  serverDrafts = [{ scope: SESSION_B.id, text: '', queuedMessages: [{ id: 'queued-b', content: 'for the other chat' }] }];
  await send({
    kind: 'chat_queued',
    sessionId: SESSION_B.id,
    clientMessageId: 'client-b',
    messageId: 'queued-b',
    queuedMessage: { id: 'queued-b', content: 'for the other chat', attachments: [] },
  });

  await waitFor(() => assert.deepEqual(readQueuedMessages(SESSION_B.id).map(({ id }) => id), ['queued-b']));
  assert.deepEqual(view.result.current.store.getMessages(SESSION_B.id), []);
  assert.deepEqual(view.result.current.composer.queuedDrafts, [], 'the current composer stays untouched');
  assert.equal(view.result.current.composer.input, 'typing here');
  assert.deepEqual(readQueuedMessages(SESSION_A.id), []);
  assert.equal(sent.length, 0);
});

test('multiple accepted sends remain distinct FIFO cards with their own attachments', async () => {
  const { view, sent, submit, send } = renderHarness();
  await submit('first');
  const first = sent.find((entry) => entry.type === 'chat.send');
  assert.ok(first);
  await send(queueAck(first, 'queued-1', [{
    id: 'queued-1', content: 'first', options: first.options as Record<string, unknown>, attachments: [UPLOADED],
  }], [UPLOADED]));
  await waitFor(() => assert.equal(view.result.current.composer.queuedDrafts.length, 1));

  await submit('second');
  const second = sent.filter((entry) => entry.type === 'chat.send')[1];
  assert.ok(second);
  await send(queueAck(second, 'queued-2', [
    { id: 'queued-1', content: 'first', options: first.options as Record<string, unknown>, attachments: [UPLOADED] },
    { id: 'queued-2', content: 'second', options: second.options as Record<string, unknown>, attachments: [] },
  ]));

  await waitFor(() => assert.equal(view.result.current.composer.queuedDrafts.length, 2));
  const stored = readQueuedMessages(SESSION_A.id);
  assert.deepEqual(stored.map(({ id }) => id), ['queued-1', 'queued-2']);
  assert.deepEqual(stored[0]?.attachments, [UPLOADED]);
  assert.deepEqual(stored[1]?.attachments, []);
  assert.equal(sent.filter((entry) => entry.type === 'chat.send').length, 2);
});

test('a queue-limit refusal restores the prompt and its uploaded descriptor without idling the running turn', async () => {
  const onSessionIdle = vi.fn();
  const onSessionProcessing = vi.fn();
  const { view, sent, submit, send } = renderHarness({ onSessionIdle, onSessionProcessing });
  const file = new File(['notes'], 'notes.txt', { type: 'text/plain' });
  await submit('must not be lost', [file]);
  const frame = sent.find((entry) => entry.type === 'chat.send');
  assert.ok(frame);
  const clientMessageId = (frame.options as Record<string, unknown>).clientMessageId;

  await act(async () => {
    onSessionProcessing();
  });
  await send({
    kind: 'protocol_error',
    sessionId: SESSION_A.id,
    clientMessageId,
    code: 'QUEUE_LIMIT_REACHED',
    error: 'Queue is full (3)',
  });

  await waitFor(() => assert.equal(view.result.current.composer.input, 'must not be lost'));
  assert.deepEqual(view.result.current.composer.attachedFiles, [], 'the restored send uses its uploaded descriptor, not a duplicate File');
  assert.deepEqual(view.result.current.composer.storedAttachments, [UPLOADED]);
  assert.deepEqual(readQueuedMessages(SESSION_A.id), []);
  assert.equal(sent.filter((entry) => entry.type === 'chat.send').length, 1, 'refusal never auto-resends');
  assert.equal(onSessionIdle.mock.calls.length, 0, 'the current turn is not marked idle');
  assert.equal(view.result.current.store.getMessages(SESSION_A.id).filter((row) => row.role === 'user').length, 0);
  assert.ok(view.result.current.store.getMessages(SESSION_A.id).some(
    (row) => row.kind === 'error' && /queue is full/i.test(String(row.content)),
  ));

  // A direct retry reuses the uploaded descriptor exactly once.
  await act(async () => {
    await view.result.current.composer.handleSubmit({ preventDefault: () => undefined } as never);
  });
  const retried = sent.filter((entry) => entry.type === 'chat.send')[1];
  assert.ok(retried);
  assert.deepEqual((retried.options as Record<string, unknown>).attachments, [UPLOADED]);
  assert.equal(assetUploads, 1, 'the refused send is not uploaded a second time');
});


test('an idle refusal with an authoritative idle state restores input and ends its optimistic processing', async () => {
  const onSessionIdle = vi.fn();
  const { view, sent, submit, send } = renderHarness({ onSessionIdle });
  const file = new File(['notes'], 'notes.txt', { type: 'text/plain' });
  await submit('idle refused', [file]);
  const frame = sent.find((entry) => entry.type === 'chat.send');
  assert.ok(frame);
  const clientMessageId = (frame.options as Record<string, unknown>).clientMessageId;

  await send({
    kind: 'protocol_error',
    sessionId: SESSION_A.id,
    clientMessageId,
    code: 'QUEUE_LIMIT_REACHED',
    error: 'Queue is full (3)',
    codexState: { ...workerIdleState, turnId: null, phase: 'idle' },
  });

  await waitFor(() => assert.equal(view.result.current.composer.input, 'idle refused'));
  assert.deepEqual(view.result.current.composer.attachedFiles, []);
  assert.deepEqual(view.result.current.composer.storedAttachments, [UPLOADED]);
  assert.equal(onSessionIdle.mock.calls.length, 1, 'the native idle snapshot ends the optimistic turn');
  assert.equal(sent.filter((entry) => entry.type === 'chat.send').length, 1, 'refusal never auto-resends');
  assert.equal(
    view.result.current.store.getMessages(SESSION_A.id).filter((row) => row.role === 'user').length,
    0,
    'the refused optimistic row is removed',
  );
});

test('MESSAGE_ALREADY_SENT keeps the accepted user row without restoring or resending', async () => {
  const { view, sent, submit, send } = renderHarness();
  await submit('accepted once');
  const frame = sent.find((entry) => entry.type === 'chat.send');
  assert.ok(frame);
  const clientMessageId = (frame.options as Record<string, unknown>).clientMessageId;

  await send({
    kind: 'protocol_error',
    sessionId: SESSION_A.id,
    clientMessageId,
    code: 'MESSAGE_ALREADY_SENT',
    error: 'Already accepted',
  });

  assert.equal(view.result.current.composer.input, '', 'the accepted prompt is not restored for a second send');
  assert.deepEqual(readQueuedMessages(SESSION_A.id), []);
  assert.equal(sent.filter((entry) => entry.type === 'chat.send').length, 1, 'the duplicate is not resent');
  assert.equal(
    view.result.current.store.getMessages(SESSION_A.id).filter((row) => row.kind === 'error').length,
    0,
    'an idempotent duplicate is not reported as a send failure',
  );
  assert.equal(
    view.result.current.store.getMessages(SESSION_A.id).filter((row) => row.role === 'user').length,
    1,
    'the accepted optimistic user row stays in the transcript',
  );

  await send({
    kind: 'text',
    role: 'user',
    id: 'provider-row-accepted',
    clientMessageId,
    sessionId: SESSION_A.id,
    provider: 'codex',
    content: 'accepted once',
    timestamp: new Date().toISOString(),
  });
  const rows = view.result.current.store.getMessages(SESSION_A.id).filter((row) => row.role === 'user');
  assert.equal(rows.length, 1, 'the native echo replaces rather than duplicates the accepted row');
  assert.equal(rows[0]?.content, 'accepted once');
});

test('editing an acknowledged queue card resends through its uploaded descriptor', async () => {
  const { view, sent, submit, send } = renderHarness();
  const file = new File(['notes'], 'notes.txt', { type: 'text/plain' });
  await submit('deploy with notes', [file]);
  const frame = sent.find((entry) => entry.type === 'chat.send');
  assert.ok(frame);
  await send(queueAck(frame, 'queued-file', [{
    id: 'queued-file',
    content: 'deploy with notes',
    options: frame.options as Record<string, unknown>,
    attachments: [UPLOADED],
  }], [UPLOADED]));
  await waitFor(() => assert.equal(view.result.current.composer.queuedDrafts.length, 1));

  const queuedId = view.result.current.composer.queuedDrafts[0].id;
  assert.ok(queuedId);
  await act(async () => { view.result.current.composer.editQueuedDraft(queuedId); });

  assert.equal(view.result.current.composer.input, 'deploy with notes');
  // The card is already uploaded: restore its descriptor, never a second File.
  assert.deepEqual(view.result.current.composer.attachedFiles, []);
  assert.deepEqual(view.result.current.composer.storedAttachments, [UPLOADED]);
  assert.deepEqual(view.result.current.composer.queuedDrafts, []);

  await act(async () => {
    await view.result.current.composer.handleSubmit({ preventDefault: () => undefined } as never);
  });
  const resent = sent.filter((entry) => entry.type === 'chat.send')[1];
  assert.ok(resent);
  assert.deepEqual(
    (resent.options as Record<string, unknown>).attachments,
    [UPLOADED],
    'editing and resending reuses the uploaded descriptor',
  );
  assert.equal(assetUploads, 1, 'editing and resending does not upload the file again');
});

test('an in-flight queue PUT preserves a ticket accepted after its snapshot', async () => {
  serverDrafts = [{
    scope: SESSION_A.id,
    text: '',
    queuedMessages: [{ id: 'A', content: 'A' }],
  }];
  const { view } = renderHarness();
  await act(async () => { await hydrateChatDrafts(); });
  assert.deepEqual(readQueuedMessages(SESSION_A.id).map(({ id }) => id), ['A']);

  let releasePut!: () => void;
  let reportPut!: (body: Record<string, unknown>) => void;
  const putStarted = new Promise<Record<string, unknown>>((resolve) => { reportPut = resolve; });
  const fallback = vi.mocked(fetch).getMockImplementation();
  assert.ok(fallback);
  const applySnapshot = (body: Record<string, unknown>) => {
    const scope = String(body.scope);
    const incoming = Array.isArray(body.queuedMessages) ? body.queuedMessages as StoredQueueEntry[] : [];
    const current = serverDrafts.find((draft) => draft.scope === scope)?.queuedMessages ?? [];
    if (!Array.isArray(body.knownQueuedMessageIds)) {
      serverDrafts = [{ scope, text: String(body.text ?? ''), queuedMessages: incoming }];
      return;
    }
    const known = new Set(body.knownQueuedMessageIds.map(String));
    const incomingById = new Map(incoming.map((entry) => [String(entry.id), entry]));
    const next: StoredQueueEntry[] = [];
    for (const entry of current) {
      const id = String(entry.id);
      if (!known.has(id)) {
        next.push(entry);
      } else if (incomingById.has(id)) {
        next.push(incomingById.get(id)!);
        incomingById.delete(id);
      }
    }
    next.push(...incomingById.values());
    serverDrafts = [{ scope, text: String(body.text ?? ''), queuedMessages: next }];
  };
  vi.mocked(fetch).mockImplementation(async (url: RequestInfo | URL, init?: RequestInit) => {
    const path = String(url);
    if (path.endsWith('/api/user/drafts')) {
      if ((init?.method ?? 'GET') === 'PUT') {
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : {};
        saveDraftBodies.push(body);
        reportPut(body);
        await new Promise<void>((resolve) => { releasePut = resolve; });
        applySnapshot(body);
        return json({ success: true });
      }
      return json({ drafts: serverDrafts });
    }
    return fallback(url, init);
  });

  await act(async () => {
    writeQueuedMessages(SESSION_A.id, [{ id: 'A', content: 'A edited' }]);
    await putStarted;
  });
  const oldPut = await putStarted;
  assert.deepEqual(oldPut.knownQueuedMessageIds, ['A'], 'the old snapshot only knows the ticket it edited');
  assert.equal(JSON.stringify(oldPut.knownQueuedMessageIds).includes('"B"'), false, 'the later ticket is not in the old PUT');

  // The server accepts B while A's edit is still in flight.
  serverDrafts = [{
    scope: SESSION_A.id,
    text: '',
    queuedMessages: [{ id: 'A', content: 'A' }, { id: 'B', content: 'B' }],
  }];
  await act(async () => {
    emit?.({
      kind: 'chat_queued',
      sessionId: SESSION_A.id,
      clientMessageId: 'client-b',
      messageId: 'B',
      queuedMessage: { id: 'B', content: 'B', attachments: [] },
    });
  });
  await waitFor(() => assert.deepEqual(
    readQueuedMessages(SESSION_A.id).map(({ id }) => id),
    ['A', 'B'],
    'the acknowledged ticket appears beside the locally edited one',
  ));

  releasePut!();
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  await act(async () => { await hydrateChatDrafts(); });

  assert.deepEqual(
    readQueuedMessages(SESSION_A.id).map(({ id, content }) => [id, content]),
    [['A', 'A edited'], ['B', 'B']],
    'the delayed PUT preserves the server ticket it never saw',
  );
  assert.deepEqual(view.result.current.composer.queuedDrafts.map(({ id }) => id), ['A', 'B']);
});


test('a delayed deletion only removes the ticket its snapshot knew', async () => {
  serverDrafts = [{
    scope: SESSION_A.id,
    text: '',
    queuedMessages: [{ id: 'A', content: 'A' }],
  }];
  const { view } = renderHarness();
  await act(async () => { await hydrateChatDrafts(); });

  let releasePut!: () => void;
  let reportPut!: (body: Record<string, unknown>) => void;
  const putStarted = new Promise<Record<string, unknown>>((resolve) => { reportPut = resolve; });
  const fallback = vi.mocked(fetch).getMockImplementation();
  assert.ok(fallback);
  const applySnapshot = (body: Record<string, unknown>) => {
    const scope = String(body.scope);
    const incoming = Array.isArray(body.queuedMessages) ? body.queuedMessages as StoredQueueEntry[] : [];
    const current = serverDrafts.find((draft) => draft.scope === scope)?.queuedMessages ?? [];
    const known = new Set(Array.isArray(body.knownQueuedMessageIds) ? body.knownQueuedMessageIds.map(String) : []);
    if (!Array.isArray(body.knownQueuedMessageIds)) {
      serverDrafts = [{ scope, text: String(body.text ?? ''), queuedMessages: incoming }];
      return;
    }
    const incomingById = new Map(incoming.map((entry) => [String(entry.id), entry]));
    const next: StoredQueueEntry[] = [];
    for (const entry of current) {
      const id = String(entry.id);
      if (!known.has(id)) next.push(entry);
      else if (incomingById.has(id)) {
        next.push(incomingById.get(id)!);
        incomingById.delete(id);
      }
    }
    next.push(...incomingById.values());
    serverDrafts = [{ scope, text: String(body.text ?? ''), queuedMessages: next }];
  };
  vi.mocked(fetch).mockImplementation(async (url: RequestInfo | URL, init?: RequestInit) => {
    const path = String(url);
    if (path.endsWith('/api/user/drafts')) {
      if ((init?.method ?? 'GET') === 'PUT') {
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : {};
        saveDraftBodies.push(body);
        reportPut(body);
        await new Promise<void>((resolve) => { releasePut = resolve; });
        applySnapshot(body);
        return json({ success: true });
      }
      return json({ drafts: serverDrafts });
    }
    return fallback(url, init);
  });

  await act(async () => {
    writeQueuedMessages(SESSION_A.id, []);
    await putStarted;
  });
  const oldPut = await putStarted;
  assert.deepEqual(oldPut.knownQueuedMessageIds, ['A'], 'an empty snapshot still names the ticket it deleted');

  serverDrafts = [{
    scope: SESSION_A.id,
    text: '',
    queuedMessages: [{ id: 'A', content: 'A' }, { id: 'B', content: 'B' }],
  }];
  await act(async () => {
    emit?.({
      kind: 'chat_queued',
      sessionId: SESSION_A.id,
      clientMessageId: 'client-b',
      messageId: 'B',
      queuedMessage: { id: 'B', content: 'B', attachments: [] },
    });
  });
  await waitFor(() => assert.deepEqual(readQueuedMessages(SESSION_A.id).map(({ id }) => id), ['B']));

  releasePut!();
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  await act(async () => { await hydrateChatDrafts(); });

  assert.deepEqual(readQueuedMessages(SESSION_A.id).map(({ id }) => id), ['B']);
  assert.deepEqual(view.result.current.composer.queuedDrafts.map(({ id }) => id), ['B']);
});

test('a cleaning refusal restores a direct-enqueue-eligible Codex prompt without queueing or resending', async () => {
  const onSessionIdle = vi.fn();
  const { view, sent, submit, send } = renderHarness({ onSessionIdle });
  const file = new File(['notes'], 'notes.txt', { type: 'text/plain' });
  await submit('send during cleanup', [file]);
  const frame = sent.find((entry) => entry.type === 'chat.send');
  assert.ok(frame);
  const clientMessageId = (frame.options as Record<string, unknown>).clientMessageId;

  await send({
    kind: 'protocol_error',
    sessionId: SESSION_A.id,
    clientMessageId,
    code: 'RESIDENT_HISTORY_CLEANING',
    error: CLEANING_ERROR,
  });

  await waitFor(() => assert.equal(view.result.current.composer.input, 'send during cleanup'));
  assert.deepEqual(view.result.current.composer.attachedFiles, []);
  assert.deepEqual(view.result.current.composer.storedAttachments, [UPLOADED]);
  assert.deepEqual(readQueuedMessages(SESSION_A.id), []);
  assert.deepEqual(view.result.current.composer.queuedDrafts, []);
  assert.equal(sent.filter((entry) => entry.type === 'chat.send').length, 1, 'refusal never auto-resends');
  const rows = view.result.current.store.getMessages(SESSION_A.id);
  assert.equal(rows.filter((row) => row.role === 'user').length, 0, 'the refused optimistic row is removed');
  assert.ok(rows.some((row) => row.kind === 'error' && row.content === CLEANING_ERROR), 'the refusal is visible');
  assert.equal(onSessionIdle.mock.calls.length, 1, 'the rejected send does not leave the session processing');
});

test('a cleaning refusal on a Worker-disabled Codex send preserves text typed while waiting', async () => {
  const sdkState: CodexSessionState = { ...workerIdleState, runtime: 'sdk', workerEnabled: false };
  writeDraftMeta(SESSION_A.id, { todoIds: ['todo-1'], attachments: [] });
  writeDraftText(SESSION_A.id, 'refused prompt');
  const { view, sent, submit, send } = renderHarness({ codexState: sdkState });
  const file = new File(['notes'], 'notes.txt', { type: 'text/plain' });
  await submit('refused prompt', [file]);
  const frame = sent.find((entry) => entry.type === 'chat.send');
  assert.ok(frame);
  const clientMessageId = (frame.options as Record<string, unknown>).clientMessageId;
  await act(async () => { view.result.current.composer.setInput('typed while waiting'); });

  await send({
    kind: 'protocol_error',
    sessionId: SESSION_A.id,
    clientMessageId,
    code: 'RESIDENT_HISTORY_CLEANING',
    error: CLEANING_ERROR,
  });

  await waitFor(() => assert.equal(
    view.result.current.composer.input,
    'typed while waiting\n\nrefused prompt',
    'the restored prompt is appended instead of overwriting the current input',
  ));
  assert.deepEqual(view.result.current.composer.attachedFiles, []);
  assert.deepEqual(view.result.current.composer.storedAttachments, [UPLOADED]);
  assert.deepEqual(readDraftMeta(SESSION_A.id)?.todoIds, ['todo-1']);
  assert.deepEqual(readQueuedMessages(SESSION_A.id), []);
  assert.equal(sent.filter((entry) => entry.type === 'chat.send').length, 1, 'refusal never auto-resends');
  const rows = view.result.current.store.getMessages(SESSION_A.id);
  assert.equal(rows.filter((row) => row.role === 'user').length, 0, 'no optimistic user row remains');
  assert.ok(rows.some((row) => row.kind === 'error' && row.content === CLEANING_ERROR));
});

test('a cleaning refusal for another session only reports in that session', async () => {
  const { view, sent, submit, send } = renderHarness({ session: SESSION_B });
  await submit('history prompt');
  const frame = sent.find((entry) => entry.type === 'chat.send');
  assert.ok(frame);
  const clientMessageId = (frame.options as Record<string, unknown>).clientMessageId;

  await send({
    kind: 'protocol_error',
    sessionId: SESSION_B.id,
    clientMessageId,
    code: 'RESIDENT_HISTORY_CLEANING',
    error: CLEANING_ERROR,
  });

  await waitFor(() => assert.equal(view.result.current.composer.input, 'history prompt'));
  assert.equal(view.result.current.store.getMessages(SESSION_A.id).length, 0);
  const otherRows = view.result.current.store.getMessages(SESSION_B.id);
  assert.equal(otherRows.filter((row) => row.role === 'user').length, 0);
  assert.ok(otherRows.some((row) => row.kind === 'error' && row.content === CLEANING_ERROR));
});

test('a cleaning refusal of a queued message rolls back the card and restores the prompt', async () => {
  let releaseSave!: (response: Response) => void;
  vi.mocked(fetch).mockImplementation(async (url: RequestInfo | URL, init?: RequestInit) => {
    const path = String(url);
    if (path.includes('/api/assets/files')) {
      return json({ attachments: [UPLOADED] });
    }
    if (path.endsWith('/api/user/drafts') && init?.method === 'PUT') {
      return new Promise<Response>((resolve) => { releaseSave = resolve; });
    }
    if (path.endsWith('/api/user/drafts')) {
      return json({ drafts: [] });
    }
    return json([]);
  });
  const { view, sent } = renderHarness({ isLoading: true });
  const file = new File(['notes'], 'notes.txt', { type: 'text/plain' });
  await act(async () => {
    view.result.current.composer.setInput('queue during cleanup');
    view.result.current.composer.setAttachedFiles([file]);
  });
  let sending!: Promise<void>;
  await act(async () => {
    sending = view.result.current.composer.handleSubmit({ preventDefault: () => undefined } as never);
  });
  await waitFor(() => assert.ok(releaseSave));
  assert.equal(readQueuedMessages(SESSION_A.id).length, 1, 'the card is visible while the save is pending');
  await act(async () => { view.result.current.composer.setInput('typed while saving'); });

  await act(async () => {
    releaseSave(new Response(JSON.stringify({
      success: false,
      error: { code: 'RESIDENT_HISTORY_CLEANING', message: CLEANING_ERROR },
    }), { status: 409, headers: { 'Content-Type': 'application/json' } }));
    await sending;
  });

  await waitFor(() => assert.equal(
    view.result.current.composer.input,
    'typed while saving\n\nqueue during cleanup',
  ));
  assert.deepEqual(readQueuedMessages(SESSION_A.id), []);
  assert.deepEqual(view.result.current.composer.queuedDrafts, []);
  assert.deepEqual(view.result.current.composer.storedAttachments, [UPLOADED]);
  assert.deepEqual(view.result.current.composer.attachedFiles, []);
  assert.equal(sent.length, 0, 'the refused queue entry is never sent or auto-resent');
  assert.ok(view.result.current.store.getMessages(SESSION_A.id).some(
    (row) => row.kind === 'error' && row.content === CLEANING_ERROR,
  ));
});

test('a cleaning refusal of an in-flight queue restores todo sources for retry', async () => {
  writeDraftMeta(SESSION_A.id, { todoIds: ['todo-queue'], attachments: [] });
  writeDraftText(SESSION_A.id, 'queue with todo');
  failNextDraftSave();
  const { view, sent } = renderHarness({ isLoading: true });

  await act(async () => {
    await view.result.current.composer.handleSubmit({ preventDefault: () => undefined } as never);
  });

  await waitFor(() => assert.equal(view.result.current.composer.input, 'queue with todo'));
  assert.deepEqual(view.result.current.composer.todoSourceIds, ['todo-queue']);
  assert.deepEqual(readDraftMeta(SESSION_A.id)?.todoIds, ['todo-queue']);
  assert.deepEqual(readQueuedMessages(SESSION_A.id), []);
  assert.equal(sent.length, 0);

  await act(async () => {
    await view.result.current.composer.handleSubmit({ preventDefault: () => undefined } as never);
  });

  assert.deepEqual(readQueuedMessages(SESSION_A.id)[0]?.options?.todoIds, ['todo-queue']);
});

test('a cleaning refusal behind background work restores todo sources for retry', async () => {
  writeDraftMeta(SESSION_A.id, { todoIds: ['todo-background'], attachments: [] });
  writeDraftText(SESSION_A.id, 'queue behind background');
  failNextDraftSave();
  const processingSessions: SessionActivityMap = new Map([[
    SESSION_A.id,
    {
      statusText: null,
      canInterrupt: true,
      startedAt: Date.now(),
      background: true,
      tasks: [],
    },
  ]]);
  const { view, sent } = renderHarness({ processingSessions });

  await act(async () => {
    await view.result.current.composer.handleSendMenuChoice('queue');
  });

  await waitFor(() => assert.equal(view.result.current.composer.input, 'queue behind background'));
  assert.deepEqual(view.result.current.composer.todoSourceIds, ['todo-background']);
  assert.deepEqual(readDraftMeta(SESSION_A.id)?.todoIds, ['todo-background']);
  assert.deepEqual(readQueuedMessages(SESSION_A.id), []);
  assert.equal(sent.length, 0);

  await act(async () => {
    await view.result.current.composer.handleSendMenuChoice('queue');
  });

  assert.deepEqual(readQueuedMessages(SESSION_A.id)[0]?.options?.todoIds, ['todo-background']);
});

test('a cleaning refusal of a steer returns it to the composer instead of queueing a replacement turn', async () => {
  writeDraftMeta(SESSION_A.id, { todoIds: ['todo-1'], attachments: [] });
  writeDraftText(SESSION_A.id, 'steer during cleanup');
  const { view, sent, send } = renderHarness({ isLoading: true, supportsSteering: true });
  const file = new File(['notes'], 'notes.txt', { type: 'text/plain' });
  await act(async () => {
    view.result.current.composer.setInput('steer during cleanup');
    view.result.current.composer.setAttachedFiles([file]);
  });
  await act(async () => { await view.result.current.composer.handleSendMenuChoice('steer'); });
  const frame = sent.find((entry) => entry.type === 'chat.steer');
  assert.ok(frame);
  assert.equal(view.result.current.composer.pendingSteers.length, 1);
  await act(async () => { view.result.current.composer.setInput('typed after steer'); });

  await send({
    kind: 'protocol_error',
    sessionId: SESSION_A.id,
    messageId: frame.messageId,
    code: 'RESIDENT_HISTORY_CLEANING',
    error: CLEANING_ERROR,
  });

  await waitFor(() => assert.equal(
    view.result.current.composer.input,
    'typed after steer\n\nsteer during cleanup',
  ));
  assert.deepEqual(view.result.current.composer.pendingSteers, []);
  assert.deepEqual(view.result.current.composer.queuedDrafts, []);
  assert.deepEqual(readQueuedMessages(SESSION_A.id), []);
  assert.deepEqual(view.result.current.composer.storedAttachments, [UPLOADED]);
  assert.deepEqual(view.result.current.composer.attachedFiles, []);
  assert.deepEqual(readDraftMeta(SESSION_A.id)?.todoIds, ['todo-1']);
  assert.equal(sent.filter((entry) => entry.type === 'chat.steer').length, 1);
  assert.equal(sent.filter((entry) => entry.type === 'chat.send').length, 0, 'no replacement turn is sent');
  assert.ok(view.result.current.store.getMessages(SESSION_A.id).some(
    (row) => row.kind === 'error' && row.content === CLEANING_ERROR,
  ));
});

test('a refused steer fallback keeps todo sources through a cleaning rollback and retry', async () => {
  writeDraftMeta(SESSION_A.id, { todoIds: ['todo-steer'], attachments: [] });
  writeDraftText(SESSION_A.id, 'steer fallback with todo');
  failNextDraftSave();
  const { view, sent, send } = renderHarness({ isLoading: true, supportsSteering: true });

  await act(async () => {
    await view.result.current.composer.handleSendMenuChoice('steer');
  });
  const firstSteer = sent.find((entry) => entry.type === 'chat.steer');
  assert.ok(firstSteer);

  await send({
    kind: 'protocol_error',
    sessionId: SESSION_A.id,
    messageId: firstSteer.messageId,
    code: 'STEER_UNAVAILABLE',
    error: 'The running turn already ended.',
  });

  await waitFor(() => assert.equal(view.result.current.composer.input, 'steer fallback with todo'));
  assert.deepEqual(view.result.current.composer.todoSourceIds, ['todo-steer']);
  assert.deepEqual(readDraftMeta(SESSION_A.id)?.todoIds, ['todo-steer']);
  assert.deepEqual(readQueuedMessages(SESSION_A.id), []);
  assert.equal(sent.filter((entry) => entry.type === 'chat.send').length, 0);

  await act(async () => {
    await view.result.current.composer.handleSendMenuChoice('steer');
  });
  const retriedSteer = sent.filter((entry) => entry.type === 'chat.steer')[1];
  assert.ok(retriedSteer);
  assert.deepEqual((retriedSteer.options as Record<string, unknown>).todoIds, ['todo-steer']);
});
