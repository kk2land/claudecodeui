import { randomUUID } from 'node:crypto';
import path from 'node:path';

import type { WebSocket } from 'ws';

import { sessionDraftsDb, sessionRuntimeDb, sessionsDb } from '@/modules/database/index.js';
import { markTodosSubmitted } from '@/modules/todos/index.js';
import {
  MAX_CONCURRENT_SIDE_QUESTIONS_PER_SESSION,
  providerCapabilitiesService,
  providerModelsService,
  sessionsService,
  sideQuestionsService,
} from '@/modules/providers/index.js';
import { chatRunRegistry } from '@/modules/websocket/services/chat-run-registry.service.js';
import { executeCodexChatControl } from '@/modules/websocket/services/codex-chat-control.service.js';
import {
  closeCongestedChatSocket,
  connectedClients,
  WS_OPEN_STATE,
} from '@/modules/websocket/services/websocket-state.service.js';
import {
  getGlobalImageAssetsDir,
  isImageAttachmentDescriptor,
  normalizeAttachmentDescriptors,
  type ChatAttachmentDescriptor,
} from '@/shared/image-attachments.js';
import type {
  AnyRecord,
  AuthenticatedWebSocketRequest,
  CodexApprovedPlan,
  CodexForkModelSelection,
  LLMProvider,
  ProviderRuntimeGateway,
  ResidentContinueAdmission,
  ProviderRuntimeWriter,
  QueuedChatMessage,
  ResidentStopTarget,
  ResidentRotationAdmission,
  SideQuestion,
  SideQuestionEvent,
  WorkerWakeSource,
} from '@/shared/index.js';
import {
  AppError,
  parseIncomingJsonObject,
  RESIDENT_HISTORY_CLEANING_CODE,
  RESIDENT_HISTORY_CLEANING_MESSAGE,
  SIDE_QUESTION_ID_PATTERN,
} from '@/shared/index.js';

/**
 * Trust boundary for client-supplied image attachments: chat.send options come
 * straight from the browser, and the provider runtimes read the referenced
 * files off disk (Claude base64-encodes them into the prompt). Only images
 * that live directly inside the global upload store (`~/.cloudcli/assets`,
 * where POST /api/assets/images puts them) are allowed through — anything
 * else (absolute paths elsewhere, traversal, subdirectories) is dropped.
 *
 * Exported for tests; `assetsRootOverride` exists only for them.
 */
export function filterAttachmentsToUploadStore(
  attachments: unknown,
  assetsRootOverride?: string,
): ChatAttachmentDescriptor[] {
  const assetsRoot = path.resolve(assetsRootOverride ?? getGlobalImageAssetsDir());

  return normalizeAttachmentDescriptors(attachments).filter((descriptor) => {
    // Relative paths are anchored in the store; absolute ones must already be in it.
    const resolved = path.resolve(assetsRoot, descriptor.path);
    const relative = path.relative(assetsRoot, resolved);
    const isDirectChild =
      relative.length > 0 &&
      !relative.startsWith('..') &&
      !path.isAbsolute(relative) &&
      !relative.includes(path.sep) &&
      !relative.includes('/');

    if (!isDirectChild) {
      console.warn(`[Chat] Dropping attachment outside the upload store: ${descriptor.path}`);
    }
    return isDirectChild;
  });
}

/** Backward-compatible image filter consumed by existing websocket tests. */
export function filterImagesToUploadStore(
  images: unknown,
  assetsRootOverride?: string,
): ChatAttachmentDescriptor[] {
  return filterAttachmentsToUploadStore(images, assetsRootOverride);
}

type ChatWebSocketDependencies = {
  /** Central dispatcher for every provider SDK/CLI runtime. */
  runtime: ProviderRuntimeGateway;
  /**
   * Composition-injected notice that a fallback `chat.send` added a user turn
   * to the durable queue. The scheduled-messages dispatcher is tried right
   * away; the session stays busy here, so this only covers a run that ended in
   * the tiny verify/queue window.
   */
  notifyQueueChanged?: (sessionId: string) => void;
  /**
   * Composition-injected notice that a Codex app-server stop was confirmed.
   * The resident host settles the Worker handoff waits the killed process left
   * behind; a queue hold alone is never treated as a user stop.
   */
  onAppServerStopped?: () => void;
  /**
   * Composition-injected capture of the resident execution a foreground Stop is
   * about to abort. Called synchronously before `runtime.abort`, so the stop is
   * bound to the episode open at request time; null when the session is not
   * resident. `settleResidentStop` then settles exactly that target.
   */
  captureResidentStop?: (sessionId: string) => ResidentStopTarget | null;
  /**
   * Settles the captured resident episode once the provider confirmed the stop.
   * Called only on success and only for the captured execution; returns whether
   * the host committed a terminal.
   */
  settleResidentStop?: (target: ResidentStopTarget) => boolean;
};

/**
 * Extracts the authenticated request user id in the formats currently produced
 * by platform and OSS auth code paths.
 */
function readRequestUserId(
  request: AuthenticatedWebSocketRequest | undefined
): string | number | null {
  const user = request?.user;
  if (!user) {
    return null;
  }

  if (typeof user.id === 'string' || typeof user.id === 'number') {
    return user.id;
  }

  if (typeof user.userId === 'string' || typeof user.userId === 'number') {
    return user.userId;
  }

  return null;
}

function sendJson(ws: WebSocket, payload: unknown): void {
  if (ws.readyState === WS_OPEN_STATE) {
    ws.send(JSON.stringify(payload));
  }
}

/**
 * Reports a protocol-level failure to the requesting client.
 *
 * Protocol errors deliberately use their own `kind` (instead of the provider
 * `error` message kind) so the frontend can distinguish "your request was
 * invalid" from "the model run produced an error" without inspecting text.
 */
function sendProtocolError(
  ws: WebSocket,
  code: string,
  error: string,
  sessionId?: string,
  extra: AnyRecord = {}
): void {
  sendJson(ws, {
    kind: 'protocol_error',
    code,
    error,
    sessionId: sessionId ?? null,
    timestamp: new Date().toISOString(),
    ...extra,
  });
}

function readRequiredSessionId(data: AnyRecord): string | null {
  const sessionId = typeof data.sessionId === 'string' ? data.sessionId.trim() : '';
  return sessionId.length > 0 ? sessionId : null;
}

/**
 * Refuses a new message for a session whose rotation history is being cleaned.
 * Echoes the client's send/request identity so the composer keeps its draft.
 * Consumed by chat.send, chat.edit-send and chat.steer.
 */
function rejectIfHistoryCleaning(
  ws: WebSocket,
  sessionId: string,
  data: AnyRecord,
): boolean {
  if (!chatRunRegistry.isHistoryCleaning(sessionId)) return false;

  const clientOptions = data.options && typeof data.options === 'object'
    ? data.options as AnyRecord
    : null;
  const extra: AnyRecord = {};
  if (typeof clientOptions?.clientMessageId === 'string' && clientOptions.clientMessageId.trim()) {
    extra.clientMessageId = clientOptions.clientMessageId.trim();
  }
  if (typeof data.requestId === 'string' && data.requestId) extra.requestId = data.requestId;
  if (typeof data.messageId === 'string' && data.messageId.trim()) {
    extra.messageId = data.messageId.trim();
  }
  if (typeof data.sideQuestionId === 'string' && data.sideQuestionId) {
    extra.sideQuestionId = data.sideQuestionId;
  }
  sendProtocolError(
    ws,
    RESIDENT_HISTORY_CLEANING_CODE,
    RESIDENT_HISTORY_CLEANING_MESSAGE,
    sessionId,
    extra,
  );
  return true;
}

/** True while the server already owns a turn for this session. */
function isChatTurnBusy(
  sessionId: string,
  provider: LLMProvider,
  runtime: ProviderRuntimeGateway,
): boolean {
  if (chatRunRegistry.isProcessing(sessionId)) {
    return true;
  }
  const state = runtime.getState?.(provider, sessionId);
  return state?.goal?.status === 'active'
    || ['starting', 'running', 'stopping', 'stopFailed'].includes(state?.phase ?? '');
}

/**
 * Persists a `chat.send` that lost the race with an already-running turn.
 *
 * This is deliberately limited to sessions that promise an automatic,
 * Worker-aware queue: Codex app-server threads whose last setup accepted the
 * Worker MCP config. Everything else keeps the existing `RUN_IN_PROGRESS`
 * behaviour for other providers and SDK sessions.
 *
 * The same attachment trust boundary as a normal send applies, and the turn is
 * appended behind every existing user message so a late send cannot jump the
 * FIFO. A ticket already claimed or accepted by the dispatcher/steer receipts
 * is never enqueued or run again. Returns false when the caller must continue
 * with normal dispatch.
 */
function queueBusyChatSend(
  ws: WebSocket,
  userId: string | number | null,
  resolved: ResolvedSendTarget,
  data: AnyRecord,
  dependencies: ChatWebSocketDependencies,
): boolean {
  const { sessionId, provider } = resolved;
  const numericUserId = Number(userId);
  if (!Number.isSafeInteger(numericUserId)) {
    return false;
  }

  if (provider !== 'codex') {
    return false;
  }
  const state = dependencies.runtime.getState?.('codex', sessionId);
  if (state?.runtime !== 'app-server' || state.workerEnabled !== true) {
    return false;
  }
  const codexSettings = sessionRuntimeDb.get(sessionId);
  if (codexSettings.runtime !== 'app-server' || codexSettings.modelSelection?.model === null) {
    return false;
  }

  const clientOptions: AnyRecord = { ...(data.options ?? {}) };
  // Server-owned wake-up markers are never accepted from chat JSON.
  delete clientOptions.workerWakeup;
  delete clientOptions.workerSource;
  delete clientOptions.workerFinalGuard;
  delete clientOptions.userTurn;
  // The turn keeps its todo sources through the queue; validation happens here
  // once, and the dispatcher re-checks at send time before any provider call.
  try {
    readTodoIdsAtBoundary(clientOptions);
  } catch (error) {
    sendProtocolError(ws, 'INVALID_TODO_IDS', (error as Error).message, sessionId);
    return true;
  }
  const clientMessageId = typeof clientOptions.clientMessageId === 'string' && clientOptions.clientMessageId.trim()
    ? clientOptions.clientMessageId.trim()
    : randomUUID();

  // An idle session still has to protect a waiting user FIFO, and an accepted
  // ticket must be reported without running again. Otherwise a normal send
  // proceeds through dispatchRun.
  const busy = isChatTurnBusy(sessionId, provider, dependencies.runtime);
  const hasQueued = sessionDraftsDb.hasQueuedMessages(sessionId);
  const alreadySent = sessionDraftsDb.hasSentChatMessage(numericUserId, sessionId, clientMessageId);
  if (!busy && !hasQueued && !alreadySent) {
    return false;
  }

  const errorExtra = () => provider === 'codex'
    ? { clientMessageId, codexState: dependencies.runtime.getState?.('codex', sessionId) }
    : { clientMessageId };

  const attachmentCandidates = [
    ...normalizeAttachmentDescriptors(clientOptions.images),
    ...normalizeAttachmentDescriptors(clientOptions.files),
    ...normalizeAttachmentDescriptors(clientOptions.attachments),
  ];
  const uniqueAttachments = filterAttachmentsToUploadStore(attachmentCandidates).filter(
    (descriptor, index, all) => all.findIndex((candidate) => candidate.path === descriptor.path) === index,
  );
  const content = typeof data.content === 'string' ? data.content : '';
  if (!content.trim() && uniqueAttachments.length === 0) {
    sendProtocolError(
      ws,
      'CONTENT_REQUIRED',
      'A queued message needs text or at least one valid attachment.',
      sessionId,
      errorExtra(),
    );
    return true;
  }

  const message: QueuedChatMessage = {
    content,
    options: { ...clientOptions, clientMessageId },
    attachments: uniqueAttachments,
  };
  try {
    const queued = sessionDraftsDb.enqueueChatMessage(numericUserId, sessionId, message, clientMessageId);
    if (queued.alreadySent) {
      sendProtocolError(
        ws,
        'MESSAGE_ALREADY_SENT',
        'That message has already been sent for this session.',
        sessionId,
        errorExtra(),
      );
      return true;
    }
    // The frame carries the exact saved record; messageId is its ticket.
    sendJson(ws, {
      kind: 'chat_queued',
      sessionId,
      clientMessageId,
      messageId: queued.queuedMessage.id,
      queuedMessage: queued.queuedMessage,
    });
    if (queued.appended) dependencies.notifyQueueChanged?.(sessionId);
  } catch (error) {
    const code = error instanceof AppError ? error.code : 'QUEUE_REJECTED';
    const text = error instanceof Error ? error.message : String(error);
    sendProtocolError(ws, code, text, sessionId, errorExtra());
  }
  return true;
}

/**
 * Handles `chat.send`: resolves the session row (provider, project path, and
 * provider-native id all come from the database — never from the client),
 * registers the run, and dispatches to the provider runtime.
 */
async function handleChatSend(
  ws: WebSocket,
  userId: string | number | null,
  data: AnyRecord,
  dependencies: ChatWebSocketDependencies
): Promise<void> {
  const resolved = resolveSendTarget(ws, data, dependencies, 'chat.send');
  if (!resolved) {
    return;
  }

  // Composer-approved plan handoff. The client field is read once here, so the
  // rest of the gateway (busy queue, run options, provider runtimes) only ever
  // sees the server-owned argument built from it.
  const plan = readApprovedPlanAtBoundary(ws, data, resolved, dependencies);
  if (plan.status === 'rejected') {
    return;
  }
  if (plan.status === 'accepted') {
    const clientOptions = data.options as AnyRecord | undefined;
    if (clientOptions) delete clientOptions.approvedPlan;
    // The handoff always runs on the native runtime, whatever deployment
    // default the SDK-compat mode names, and the target's own settings are the
    // only place that changes. A route is written only when the client sent the
    // source conversation's real selection.
    sessionRuntimeDb.update(resolved.sessionId, {
      runtime: 'app-server',
      mode: 'default',
      ...(plan.approvedPlan.modelSelection
        ? { modelSelection: plan.approvedPlan.modelSelection }
        : {}),
    });
    await dispatchRun(ws, userId, resolved.sessionId, resolved.session, data, dependencies,
      { approvedPlan: plan.approvedPlan });
    return;
  }

  // A browser that thought the session was idle can still race an existing
  // turn. Worker-enabled Codex sessions keep that turn durable instead of
  // answering RUN_IN_PROGRESS; every other provider keeps the old behaviour.
  if (queueBusyChatSend(ws, userId, resolved, data, dependencies)) {
    return;
  }

  await dispatchRun(ws, userId, resolved.sessionId, resolved.session, data, dependencies);
}

/**
 * True when a client frame carries the composer's approved plan.
 *
 * Every path except a first `chat.send` on a new Codex conversation refuses it,
 * so it is checked before that path can reserve a run, rewind a conversation or
 * interrupt a scheduled turn.
 */
function carriesApprovedPlan(options: unknown): boolean {
  return Boolean(options && typeof options === 'object'
    && (options as AnyRecord).approvedPlan !== undefined);
}

/** Result of reading the approved plan of one `chat.send` frame. */
type ApprovedPlanBoundary =
  | { status: 'absent' }
  | { status: 'rejected' }
  | { status: 'accepted'; approvedPlan: CodexApprovedPlan };

/**
 * Reads the approved plan a `chat.send` may hand to a brand-new Codex thread.
 *
 * This is the single boundary for the field: it refuses a malformed plan, a
 * non-Codex session and a target that is not a fresh conversation, and it
 * reports the refusal as a protocol error instead of silently dropping the
 * plan. The markdown is forwarded exactly as approved — it is the plan the user
 * read, and native `thread/prepareApprovedPlan` decides whether it is accepted.
 */
function readApprovedPlanAtBoundary(
  ws: WebSocket,
  data: AnyRecord,
  resolved: ResolvedSendTarget,
  dependencies: ChatWebSocketDependencies,
): ApprovedPlanBoundary {
  const rawOptions = (data.options ?? {}) as AnyRecord;
  if (!carriesApprovedPlan(rawOptions)) return { status: 'absent' };

  const reject = (code: string, error: string): ApprovedPlanBoundary => {
    sendProtocolError(ws, code, error, resolved.sessionId);
    return { status: 'rejected' };
  };

  if (resolved.provider !== 'codex') {
    return reject('APPROVED_PLAN_UNSUPPORTED', 'An approved plan can only start a Codex conversation.');
  }
  const raw = rawOptions.approvedPlan;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return reject('INVALID_APPROVED_PLAN', 'options.approvedPlan must be an object.');
  }
  const markdown = (raw as AnyRecord).markdown;
  if (typeof markdown !== 'string' || !markdown.trim()) {
    return reject('INVALID_APPROVED_PLAN', 'options.approvedPlan.markdown must be non-empty plan text.');
  }

  const rawSelection = (raw as AnyRecord).modelSelection;
  let modelSelection: CodexForkModelSelection | undefined;
  if (rawSelection !== undefined) {
    const selection = rawSelection as AnyRecord | null;
    if (!selection || typeof selection !== 'object' || Array.isArray(selection)
      || typeof selection.modelProvider !== 'string' || !selection.modelProvider.trim()
      || typeof selection.model !== 'string' || !selection.model.trim()) {
      return reject('INVALID_APPROVED_PLAN', 'options.approvedPlan.modelSelection needs a non-empty modelProvider and model.');
    }
    modelSelection = { modelProvider: selection.modelProvider, model: selection.model };
  }

  // The handoff is the first turn of a new native thread. Anything already
  // started — a native thread, transcript content, a queued message, a running
  // turn — must be refused here instead of being queued or retried later.
  if (resolved.session.provider_session_id || resolved.session.jsonl_path
    || sessionDraftsDb.hasQueuedMessages(resolved.sessionId)) {
    return reject('APPROVED_PLAN_REQUIRES_NEW_THREAD',
      'An approved plan can only start a new conversation. Open a new chat and try again.');
  }
  if (isChatTurnBusy(resolved.sessionId, resolved.provider, dependencies.runtime)) {
    return reject('APPROVED_PLAN_BUSY',
      'This conversation is already running. Wait for it to finish before handing off a plan.');
  }

  return { status: 'accepted', approvedPlan: { markdown, ...(modelSelection ? { modelSelection } : {}) } };
}

type ResolvedSendTarget = {
  sessionId: string;
  session: NonNullable<ReturnType<typeof sessionsDb.getSessionById>>;
  provider: LLMProvider;
};

/**
 * Shared front half of `chat.send` and `chat.edit-send`: the session row and
 * provider come from the database, never from the client.
 */
function resolveSendTarget(
  ws: WebSocket,
  data: AnyRecord,
  dependencies: ChatWebSocketDependencies,
  frameName: string,
): ResolvedSendTarget | null {
  const sessionId = readRequiredSessionId(data);
  if (!sessionId) {
    sendProtocolError(ws, 'SESSION_ID_REQUIRED', `${frameName} requires a sessionId.`);
    return null;
  }

  const session = sessionsDb.getSessionById(sessionId);
  if (!session) {
    sendProtocolError(
      ws,
      'SESSION_NOT_FOUND',
      `Session "${sessionId}" was not found. Create it via POST /api/providers/sessions first.`,
      sessionId
    );
    return null;
  }

  const provider = session.provider as LLMProvider;
  if (!dependencies.runtime.hasRuntime(provider)) {
    sendProtocolError(ws, 'UNSUPPORTED_PROVIDER', `Provider "${provider}" is not available.`, sessionId);
    return null;
  }
  if (rejectIfHistoryCleaning(ws, sessionId, data)) {
    return null;
  }

  return { sessionId, session, provider };
}

/**
 * Reads the todo source ids of one client turn (POST /api/todos prepare output).
 *
 * Wire shape: `options.todoIds: string[]`. Anything malformed is a client bug,
 * so it is refused rather than silently sent without its sources. The value is
 * server-owned after this check and never forwarded to provider runtimes.
 */
function readTodoIdsAtBoundary(options: AnyRecord): string[] {
  const value = options.todoIds;
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((id) => typeof id !== 'string' || !id.trim())) {
    throw new AppError('todoIds must be an array of non-empty strings', {
      code: 'INVALID_TODO_IDS', statusCode: 400,
    });
  }
  return [...new Set((value as string[]).map((id) => id.trim()))];
}

/**
 * The attachments a send names, from any of the option keys clients use,
 * narrowed to files in the upload store and with duplicates dropped.
 */
function readVerifiedAttachments(clientOptions: AnyRecord): ChatAttachmentDescriptor[] {
  const attachmentCandidates = [
    ...normalizeAttachmentDescriptors(clientOptions.images),
    ...normalizeAttachmentDescriptors(clientOptions.files),
    ...normalizeAttachmentDescriptors(clientOptions.attachments),
  ];
  const verifiedAttachments = filterAttachmentsToUploadStore(attachmentCandidates);
  return verifiedAttachments.filter(
    (descriptor, index, all) => all.findIndex((candidate) => candidate.path === descriptor.path) === index,
  );
}

/**
 * Registers the run and hands the turn to the provider runtime.
 *
 * `extraRuntimeOptions` is how an edited message asks the provider to resume
 * partway instead of continuing from the tip; a normal send passes nothing.
 */
async function dispatchRun(
  ws: WebSocket | null,
  userId: string | number | null,
  sessionId: string,
  session: NonNullable<ReturnType<typeof sessionsDb.getSessionById>>,
  data: AnyRecord,
  dependencies: ChatWebSocketDependencies,
  extraRuntimeOptions: AnyRecord = {},
  beforeRun?: (run: NonNullable<ReturnType<typeof chatRunRegistry.startRun>>) => void | Promise<void>,
  onTurnStarting?: () => void,
  /**
   * Server-owned proof that the provider natively accepted this turn's input.
   * When supplied, `started` means accepted, not merely attempted.
   */
  onInputAccepted?: () => void,
): Promise<{ started: boolean; error: string | null; deliveryUnknown?: boolean }> {
  if (chatRunRegistry.isHistoryCleaning(sessionId)) {
    if (ws) rejectIfHistoryCleaning(ws, sessionId, data);
    return { started: false, error: RESIDENT_HISTORY_CLEANING_MESSAGE };
  }
  const provider = session.provider as LLMProvider;
  const codexSettings = provider === 'codex' ? sessionRuntimeDb.get(sessionId) : null;
  if (codexSettings?.runtime === 'app-server' && codexSettings.modelSelection?.model === null) {
    const error = 'Choose a model before sending a prompt.';
    if (ws) sendProtocolError(ws, 'CODEX_MODEL_REQUIRED', error, sessionId);
    return { started: false, error };
  }

  const workerWakeup = extraRuntimeOptions.workerWakeup === true;
  const workerFinalGuard = typeof extraRuntimeOptions.workerFinalGuard === 'function'
    ? extraRuntimeOptions.workerFinalGuard as () => boolean
    : undefined;
  // A Worker wake-up never reserves a turn its trusted gate already refuses.
  // The host distinguishes Stop (held) from a user message (pending retry)
  // from the returned result; no run is registered here.
  if (workerWakeup && workerFinalGuard && !workerFinalGuard()) {
    return { started: false, error: 'The session stopped or is waiting on a user message.' };
  }

  const state = dependencies.runtime.getState?.(provider, sessionId);
  if (state?.runtime === 'app-server' && (state.goal?.status === 'active' || ['stopping', 'stopFailed'].includes(state.phase))) {
    if (ws) sendProtocolError(ws, 'RUN_IN_PROGRESS', 'Pause the active goal or confirm the stop before starting another turn.', sessionId);
    return { started: false, error: 'A run was already in progress for this session.' };
  }
  // Validate every server-owned input that can be refused before reserving the
  // session. This frame is then rejected without a run slot, a queue-hold
  // change, a rewind, or any provider call.
  const clientOptions: AnyRecord = { ...(data.options ?? {}) };
  // Server-owned wake-up markers are never accepted from chat.send/edit JSON.
  // Only the detached dispatcher below re-adds them after a trusted check.
  delete clientOptions.workerWakeup;
  delete clientOptions.workerSource;
  delete clientOptions.workerFinalGuard;
  delete clientOptions.userTurn;
  // Todo sources are consumed here and replaced by a server-owned acceptance
  // callback; no provider runtime ever sees the ids or a client callback.
  let todoIds: string[];
  try {
    todoIds = readTodoIdsAtBoundary(clientOptions);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (ws) sendProtocolError(ws, 'INVALID_TODO_IDS', message, sessionId);
    return { started: false, error: message };
  }
  delete clientOptions.todoIds;
  delete clientOptions.onInputAccepted;

  // Snapshot what this turn really dispatches with. The resident binding copies
  // it, so a restart resumes the same native session, model and permission
  // instead of re-deriving a possibly different choice.
  const permissionMode = typeof clientOptions.permissionMode === 'string'
    ? clientOptions.permissionMode
    : null;
  const dispatchCwd = typeof clientOptions.cwd === 'string' && clientOptions.cwd.trim()
    ? clientOptions.cwd
    : session.project_path ?? null;
  const run = chatRunRegistry.startRun({
    appSessionId: sessionId,
    provider,
    providerSessionId: session.provider_session_id,
    connection: ws,
    userId,
    dispatch: {
      origin: extraRuntimeOptions.residentContinue === true
        ? 'resident'
        : ws ? 'foreground' : 'detached',
      permissionMode,
      // No adapter exposes its resolved sandbox here; the saved permission mode is
      // what the provider adapter maps for real. Never guess this value.
      sandboxMode: null,
      model: codexSettings?.modelSelection?.model
        ?? (typeof clientOptions.model === 'string' ? clientOptions.model : session.model),
      effort: typeof clientOptions.effort === 'string' ? clientOptions.effort : session.effort,
      runtimeMode: codexSettings?.runtime ?? null,
      cwd: dispatchCwd,
    },
    // A Worker wake-up may still be deferred by the native runtime; its
    // reservation becomes a real resident run only at the native turn boundary.
    deferStartNotification: workerWakeup,
  });

  if (!run) {
    if (ws) {
      sendProtocolError(
        ws,
        'RUN_IN_PROGRESS',
        `Session "${sessionId}" already has a run in progress.`,
        sessionId
      );
    }
    return { started: false, error: 'A run is already in progress for this session.' };
  }

  // An admitted user prompt resumes an empty queue after Stop. Saved messages
  // still require explicit queue resume; automatic turns never clear the hold.
  // A resident task may be configured with the exec runtime; its queue hold is
  // the same persisted flag, so an explicit foreground turn releases it too.
  const residentExecHold = provider === 'codex'
    && codexSettings?.runtime === 'sdk'
    && sessionsDb.isSessionResidentProtected(sessionId);
  if (ws && codexSettings?.queueHeld
    && !sessionDraftsDb.hasQueuedMessages(sessionId)
    && (codexSettings.runtime === 'app-server' || residentExecHold)) {
    sessionRuntimeDb.update(sessionId, { queueHeld: false });
  }

  if (codexSettings?.runtime === 'app-server' && codexSettings.modelSelection) {
    // Queue entries retain their old options. The session's confirmed choice
    // owns every not-yet-started turn, so stale options cannot overwrite it.
    clientOptions.model = codexSettings.modelSelection.model;
    // A session allocated by the model picker has no saved effort until its
    // first prompt; retain the composer's current choice in that case.
    clientOptions.effort = session.effort || clientOptions.effort || 'default';
  }
  const command = typeof data.content === 'string' ? data.content : '';

  const uniqueAttachments = readVerifiedAttachments(clientOptions);

  // The provider runtimes receive the stable app session id. When their
  // CLI/SDK needs the provider-native id for resume, they resolve it from the
  // session row themselves (sessionsService.resolveProviderSessionId).
  // Brand-new sessions have no provider id yet, so the runtime starts fresh
  // and announces one, which the gateway writer captures and maps back to the
  // app session id.
  const runtimeOptions: AnyRecord = {
    ...clientOptions,
    ...extraRuntimeOptions,
    // Attachments are re-validated server-side: only direct children of the
    // global upload store may reach provider runtimes or their file tools.
    attachments: uniqueAttachments,
    images: uniqueAttachments.filter(isImageAttachmentDescriptor),
    files: uniqueAttachments.filter((descriptor) => !isImageAttachmentDescriptor(descriptor)),
    sessionId,
    cwd: clientOptions.cwd ?? session.project_path ?? undefined,
    projectPath: session.project_path ?? clientOptions.projectPath,
  };
  // Only an interactive socket turn (or the host's trusted resident continue) may
  // activate a paused Worker owner. A detached/automatic wake-up never counts as
  // an explicit user turn.
  runtimeOptions.userTurn = Boolean(ws) || extraRuntimeOptions.residentContinue === true;
  delete runtimeOptions.workerFinalGuard;
  // Internal marker only: no provider runtime may see it.
  delete runtimeOptions.residentContinue;
  // Todo sources become submitted only when the provider's own raw events prove
  // it took this turn's input. The callback is server-owned, fires at most once
  // per run, and is dropped in `finally` so a later automatic turn (nextTurn)
  // can never inherit this run's sources.
  //
  // The run's own lifecycle is the terminal fence: a runtime may keep its query
  // alive after the app-facing `complete` (Claude background work), and output
  // arriving then belongs to a later/automatic turn, never to this input.
  const numericUserId = Number(userId);
  const wantsTodoAcceptance = todoIds.length > 0 && Number.isSafeInteger(numericUserId);
  let inputAccepted = false;
  if (wantsTodoAcceptance || onInputAccepted) {
    runtimeOptions.onInputAccepted = () => {
      // The run's own lifecycle fences an automatic follow-up turn.
      if (inputAccepted || run.status !== 'running') return;
      inputAccepted = true;
      if (wantsTodoAcceptance) {
        try {
          markTodosSubmitted({ userId: numericUserId, sessionId, todoIds });
        } catch (error) {
          console.error('[Chat] Failed to mark todo sources submitted', { sessionId, error });
        }
      }
      // Server-owned delivery proof (queued voice turns): the provider has
      // natively accepted this exact input, so it may be confirmed as sent.
      onInputAccepted?.();
    };
  }
  // The Codex app-server consults this immediately before creating its native
  // turn, covering a user message that arrived after the Worker gate above.
  if (workerWakeup && workerFinalGuard) runtimeOptions.deferTurn = workerFinalGuard;

  let failure: string | null = null;
  let rejectedByProvider = false;
  let turnStarting = false;
  const markTurnStarting = () => {
    if (turnStarting) return;
    turnStarting = true;
    onTurnStarting?.();
  };
  // This callback is supplied by the server, never by chat.send JSON. Native
  // Codex reports it after resume; other runtimes start delivery at run().
  const waitsForCodexSetup = codexSettings?.runtime === 'app-server' && Boolean(codexSettings.modelSelection);
  delete runtimeOptions.onTurnStarting;
  if (workerWakeup) {
    // A Worker wake-up always defers the guard until the native runtime is
    // immediately before turn/start, even when no model is selected yet.
    runtimeOptions.onTurnStarting = () => {
      if (workerFinalGuard && !workerFinalGuard()) {
        throw new AppError('The Worker owner stopped or lost authority.', {
          code: 'WORKER_WAKE_STOPPED', statusCode: 409,
        });
      }
      // The native turn really starts here, so only now does the reservation
      // take over the session's run — a deferred wake-up never does.
      chatRunRegistry.announceRunStarted(run);
      markTurnStarting();
    };
  } else if (waitsForCodexSetup || onInputAccepted) runtimeOptions.onTurnStarting = markTurnStarting;
  let deferred = false;
  try {
    // Record what this turn runs with so reopening the session later restores the
    // same model and reasoning effort, and so the resume path has a
    // session-scoped model answer to use. The permission mode is backfilled only
    // when it is still missing: a legacy client's Plan Handoff POST names no mode,
    // and an already-allocated session may have no saved mode, so an interactive
    // turn is then the only carrier of the user's choice. Queued, scheduled and
    // detached turns keep their own permission without overwriting a newer saved
    // one. Read the row here, immediately before the write, because resolving an
    // edit anchor can await after this run's session was read. A failed write only
    // costs that restore, so it never fails the turn.
    try {
      const backfillPermissionMode = Boolean(ws)
        && permissionMode !== null
        && providerModelsService.readSessionPermissionMode(sessionId) === null;
      providerModelsService.recordSessionSelection(provider, sessionId, {
        model: clientOptions.model,
        effort: clientOptions.effort,
        ...(backfillPermissionMode ? { permissionMode } : {}),
      });
    } catch (error) {
      console.error('Failed to record the session selection:', error);
    }
    // Runs only now that the session is reserved, because an edit rewinds the
    // conversation here and a rewind for a run that was never admitted cannot
    // be taken back. Inside the try so a rewind that throws still releases the
    // run instead of leaving the session processing forever.
    await beforeRun?.(run);
    await sessionsService.initializeSessionName(sessionId, command);
    // A proof-backed run counts as attempted only once the provider itself says
    // it is about to create the native turn, never before its resume.
    if (!waitsForCodexSetup && !workerWakeup && !onInputAccepted) markTurnStarting();
    await dependencies.runtime.run(provider, command, runtimeOptions, run.writer);
  } catch (error) {
    if (error instanceof AppError && error.code === 'WORKER_WAKE_DEFERRED') {
      // Normal delay: the user queue won the final gate before a native turn
      // existed. It is not a provider failure and must not surface an error.
      deferred = true;
      failure = error.message;
    } else {
      rejectedByProvider = error instanceof AppError && error.code === 'CODEX_APP_SERVER_REJECTED';
      failure = error instanceof Error ? error.message : String(error);
      console.error(`[Chat] Provider runtime "${provider}" failed`, { sessionId, error: failure });
    }
  } finally {
    // The acceptance callback belongs to this run only; it must never fire for
    // an automatic follow-up turn that reuses the runtime options object.
    delete runtimeOptions.onInputAccepted;
    // Safety net: a runtime that crashed (or resolved) without emitting its
    // terminal `complete` would otherwise leave the session stuck in
    // "processing" forever on every connected client. Scoped to THIS run —
    // a queued message can start the session's next run before this promise
    // settles, and the session-keyed completeRun would kill that new run.
    // A deferred Worker wake-up never started a native turn; its reservation is
    // released as an aborted, deferred run: clients drop it as a non-event, and
    // resident settlement keeps the episode and its Worker wait open.
    chatRunRegistry.completeRunIfCurrent(
      run,
      deferred ? { exitCode: 0, aborted: true, deferred: true } : { exitCode: 1 },
    );
  }

  // With a server-owned acceptance callback, "started" means the provider
  // proved delivery. A known acceptance followed by an execution failure is
  // still delivered. Before any native attempt the ticket is safely restorable;
  // after an attempt only an explicit native rejection may be retried at once.
  // A silent return or any other error leaves delivery unproven.
  const attempted = turnStarting;
  const deliveryUnknown = Boolean(onInputAccepted) && !deferred && !inputAccepted
    && attempted && !rejectedByProvider;
  const started = deferred
    ? false
    : onInputAccepted
      ? inputAccepted
      : failure
        ? turnStarting
        : true;
  return deliveryUnknown ? { started, error: failure, deliveryUnknown: true } : { started, error: failure };
}

/**
 * Reports a `chat.side_question` refusal to the asking socket only, in the
 * same `kind` other side-question events use, so the client does not need a
 * second error shape for "this side question never started".
 *
 * `sideQuestion` carries the existing row on a duplicate id, so the asker
 * upserts its real state instead of marking a good answer failed.
 */
function sendSideQuestionError(
  ws: WebSocket,
  sessionId: string,
  sideQuestionId: string,
  error: string,
  sideQuestion?: SideQuestion,
  code?: string,
): void {
  const event: SideQuestionEvent = {
    kind: 'side_question',
    sessionId,
    sideQuestionId,
    phase: 'error',
    error,
    sideQuestion,
    ...(code ? { code } : {}),
    timestamp: new Date().toISOString(),
  };
  sendJson(ws, event);
}

/**
 * A side question's whole text sits in a service-memory row for as long as
 * the session lives, and every character of it broadcasts to every connected
 * tab on `started`. No model takes an input anywhere near this large either,
 * so refusing past it costs nothing a real question would ever hit.
 */
const MAX_SIDE_QUESTION_LENGTH = 100_000;

/**
 * Handles `chat.side_question`: asks a question on the side while a turn
 * runs, or while only background work runs. Unlike `chat.send`, it never
 * calls `chatRunRegistry.startRun`, so it never competes with (or waits
 * behind) the session's main turn.
 *
 * The provider-native session id and project path come from the session row,
 * never from the client; only the question, its id and the model come from
 * the frame.
 */
function handleChatSideQuestion(
  ws: WebSocket,
  data: AnyRecord,
  dependencies: ChatWebSocketDependencies,
): void {
  const sideQuestionId = typeof data.sideQuestionId === 'string' ? data.sideQuestionId : '';
  const idLooksValid = SIDE_QUESTION_ID_PATTERN.test(sideQuestionId);
  const rawSessionId = typeof data.sessionId === 'string' ? data.sessionId.trim() : '';

  const resolved = resolveSendTarget(ws, data, dependencies, 'chat.side_question');
  if (!resolved) {
    // resolveSendTarget already sent its own protocol_error; a valid-looking
    // id additionally gets the side-question-shaped refusal the client reads
    // to clear a pending pair it drew optimistically.
    if (idLooksValid) {
      const cleaning = chatRunRegistry.isHistoryCleaning(rawSessionId);
      sendSideQuestionError(
        ws,
        rawSessionId,
        sideQuestionId,
        cleaning
          ? RESIDENT_HISTORY_CLEANING_MESSAGE
          : 'chat.side_question could not be started for that session.',
        undefined,
        cleaning ? RESIDENT_HISTORY_CLEANING_CODE : undefined,
      );
    }
    return;
  }

  const { sessionId, session, provider } = resolved;

  if (!idLooksValid) {
    sendSideQuestionError(ws, sessionId, sideQuestionId, 'sideQuestionId must be 1 to 100 characters of [A-Za-z0-9_-].');
    return;
  }

  if (!providerCapabilitiesService.getProviderCapabilities(provider).supportsSideQuestions) {
    sendSideQuestionError(ws, sessionId, sideQuestionId, `Provider "${provider}" has no side questions.`);
    return;
  }

  const question = typeof data.question === 'string' ? data.question.trim() : '';
  if (!question) {
    sendSideQuestionError(ws, sessionId, sideQuestionId, 'chat.side_question requires a non-empty question.');
    return;
  }

  if (question.length > MAX_SIDE_QUESTION_LENGTH) {
    sendSideQuestionError(
      ws,
      sessionId,
      sideQuestionId,
      `chat.side_question question must be at most ${MAX_SIDE_QUESTION_LENGTH} characters.`,
    );
    return;
  }

  // Looked up across every session, not just this one, so a duplicate from
  // another session is refused instead of leaking into it. The existing
  // question is only attached to the refusal when it belongs to the asker's
  // own session — never leak another session's question to this one.
  const existing = sideQuestionsService.getById(sideQuestionId);
  if (existing) {
    sendSideQuestionError(
      ws,
      sessionId,
      sideQuestionId,
      'A side question with that id already exists.',
      existing.sessionId === sessionId ? existing : undefined,
    );
    return;
  }

  // Checked here, not inside `ask`, so the refusal stays asker-only like
  // every other pre-start refusal above — `ask`'s own notify broadcasts to
  // every tab, which is right once a question has actually started, not for
  // one that never will. A slot frees as soon as `ask` settles or `dismiss`
  // removes a running question (both delete from the service's `controllers`
  // that `countRunning` reads).
  if (sideQuestionsService.countRunning(sessionId) >= MAX_CONCURRENT_SIDE_QUESTIONS_PER_SESSION) {
    sendSideQuestionError(
      ws,
      sessionId,
      sideQuestionId,
      `No more than ${MAX_CONCURRENT_SIDE_QUESTIONS_PER_SESSION} side questions can run at once in a session.`,
    );
    return;
  }

  const options = (data.options ?? {}) as AnyRecord;
  const model = typeof options.model === 'string' && options.model.trim() ? options.model.trim() : null;

  // Not awaited: the frame is accepted as soon as the question is admitted,
  // and the answer streams in through started/delta/done/error broadcasts.
  // `ask` resolves on every runtime/provider failure (an `error` outcome),
  // but a DB error inside it (create/appendAnswer/finish/getById) still
  // rejects the promise; without this `.catch` that is an unhandled
  // rejection, and Node 26 exits the whole process on one of those — every
  // session on the server would go down for one bad `chat.side_question` frame.
  sideQuestionsService
    .ask(
      {
        sessionId,
        provider,
        providerSessionId: session.provider_session_id,
        projectPath: session.project_path,
        sideQuestionId,
        question,
        model,
      },
      dependencies.runtime,
    )
    .catch((error: unknown) => {
      console.error('[Chat] side question "ask" rejected unexpectedly', { sessionId, sideQuestionId, error });
      sendSideQuestionError(ws, sessionId, sideQuestionId, 'chat.side_question failed unexpectedly.');
    });
}

/**
 * Handles `chat.edit-send`: replaces an already-sent message and everything
 * after it with a new turn.
 *
 * Nothing is deleted. The provider resumes the conversation partway and
 * appends the replacement, so the abandoned attempt stays in the transcript
 * file and is simply no longer part of the live conversation — the same shape
 * Claude Code's rewind and Codex's fork-with-cut-point produce.
 */
async function handleChatEditSend(
  ws: WebSocket,
  userId: string | number | null,
  data: AnyRecord,
  dependencies: ChatWebSocketDependencies
): Promise<void> {
  const resolved = resolveSendTarget(ws, data, dependencies, 'chat.edit-send');
  if (!resolved) {
    return;
  }

  // Replacing a message rewinds a conversation that already has content, so an
  // approved plan can never ride this path. Refused before the anchor lookup or
  // any run/rewind side effect.
  if (carriesApprovedPlan(data.options)) {
    sendProtocolError(ws, 'APPROVED_PLAN_UNSUPPORTED',
      'An approved plan can only be sent as a new chat message, not by editing one.', resolved.sessionId);
    return;
  }

  const { sessionId, session, provider } = resolved;
  const anchorId = typeof data.anchorId === 'string' ? data.anchorId.trim() : '';
  if (!anchorId) {
    sendProtocolError(ws, 'ANCHOR_REQUIRED', 'chat.edit-send requires the anchorId of the message being replaced.', sessionId);
    return;
  }

  let resumeThroughId: string | null;
  try {
    const anchor = await sessionsService.resolveEditAnchor(sessionId, anchorId);
    if (!anchor) {
      sendProtocolError(
        ws,
        'EDIT_NOT_SUPPORTED',
        `Provider "${provider}" cannot replace an already-sent message.`,
        sessionId
      );
      return;
    }
    if (!anchor.found) {
      sendProtocolError(ws, 'ANCHOR_NOT_FOUND', 'That message is no longer in the transcript.', sessionId);
      return;
    }
    resumeThroughId = anchor.resumeThroughId;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    sendProtocolError(ws, 'ANCHOR_LOOKUP_FAILED', `Could not read the transcript: ${message}`, sessionId);
    return;
  }

  // Providers split here on what their runtime can do. Claude resumes its
  // transcript partway, so the anchor rides along as a run option. Codex
  // cannot — a thread only grows — so the conversation is rewound on disk and
  // the run that follows is an ordinary resume of whatever the session then
  // points at. Which of the two applies is decided here; the rewind itself
  // waits until the run has actually been admitted.
  const rewinds = sessionsService.providerRewindsForEdit(sessionId);

  await dispatchRun(
    ws,
    userId,
    sessionId,
    session,
    data,
    dependencies,
    // `null` is meaningful: the edited turn was the first prompt, so the
    // conversation starts over instead of resuming.
    rewinds
      ? {}
      : { resumeAnchorId: resumeThroughId ?? undefined, resumeFromScratch: resumeThroughId === null },
    async (run) => {
      // Emitted through the run's writer so it is sequenced and replayed like
      // any other event — a second tab watching this session has to truncate
      // too.
      //
      // Before the rewind, not after it. A rewind that has to branch spawns a
      // process and waits on a JSON-RPC round trip, and holding the frame
      // until that came back left the message the user had just edited away
      // sitting on screen for about a second — the very flicker this feature
      // exists to avoid. Announcing first is safe because a rewind that fails
      // still ends the run, and the terminal `complete` makes every client
      // re-read the transcript, which puts back anything that turned out not
      // to have been replaced after all.
      run.writer.send({
        kind: 'history_truncated',
        provider,
        sessionId,
        anchorId,
      });

      // Nothing precedes an edited first prompt, so the run starts a new
      // provider session. The row follows it when it announces its id.
      run.replacesProviderSession = !rewinds && resumeThroughId === null;

      if (rewinds) {
        try {
          await sessionsService.rewindSessionForEdit(sessionId, resumeThroughId);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          sendProtocolError(ws, 'EDIT_REWIND_FAILED', `Could not rewind the conversation: ${message}`, sessionId);
          // Ends the run before the provider is asked to continue a
          // conversation that was not rewound after all.
          throw error;
        }
      }
    },
  );
}

// The id a steered message is tracked by becomes its transcript uuid, so it has
// to be one.
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Handles `chat.steer`: delivers a message into the session's running turn
 * instead of starting a new one. The model reads it at its next tool-call
 * boundary and carries on; the provider echoes it on the run's stream at that
 * moment, which is how every attached tab learns it was read. The sender gets
 * `chat_steer_accepted` once the provider has taken it.
 *
 * Refused with `STEER_UNAVAILABLE` (naming the `messageId`) when no turn can
 * take it: the run has ended, its turn has already been reported complete, or
 * the provider cannot write into a running turn. The client then sends the
 * message the ordinary way, so nothing typed is lost to the race.
 */
async function handleChatSteer(
  ws: WebSocket,
  userId: string | number | null,
  data: AnyRecord,
  dependencies: ChatWebSocketDependencies
): Promise<void> {
  const resolved = resolveSendTarget(ws, data, dependencies, 'chat.steer');
  if (!resolved) {
    return;
  }

  const { sessionId, provider } = resolved;
  const requestedId = typeof data.messageId === 'string' ? data.messageId.trim() : '';
  const messageId = UUID_PATTERN.test(requestedId) ? requestedId : randomUUID();
  const content = typeof data.content === 'string' ? data.content : '';
  const clientOptions = (data.options ?? {}) as AnyRecord;
  const attachments = readVerifiedAttachments(clientOptions);

  if (!content.trim() && attachments.length === 0) {
    sendProtocolError(ws, 'MESSAGE_REQUIRED', 'chat.steer requires a message.', sessionId, { messageId });
    return;
  }

  let todoIds: string[];
  try {
    todoIds = readTodoIdsAtBoundary(clientOptions);
  } catch (error) {
    sendProtocolError(ws, 'INVALID_TODO_IDS', (error as Error).message, sessionId, { messageId });
    return;
  }

  // A steered todo turn is submitted only when the provider echoes that exact
  // message (Claude's replay user message, Codex's accepted steer RPC). The
  // callback is server-owned and bound to this message id and app session.
  const numericUserId = Number(userId);
  let accepted = false;
  const onInputAccepted = todoIds.length && Number.isSafeInteger(numericUserId)
    ? () => {
      if (accepted) return;
      accepted = true;
      try {
        markTodosSubmitted({ userId: numericUserId, sessionId, todoIds });
      } catch (error) {
        console.error('[Chat] Failed to mark steered todo sources submitted', { sessionId, error });
      }
    }
    : undefined;

  const run = chatRunRegistry.getRun(sessionId);
  const steered = run?.status === 'running'
    ? await dependencies.runtime.steer(provider, sessionId, content, {
      images: attachments.filter(isImageAttachmentDescriptor),
      files: attachments.filter((descriptor) => !isImageAttachmentDescriptor(descriptor)),
      messageId,
      // Server-owned: the adapter calls this only when the provider proves it
      // read this exact message. A client field of the same name is ignored.
      ...(onInputAccepted ? { onInputAccepted } : {}),
    })
    : false;

  if (!steered) {
    sendProtocolError(
      ws,
      'STEER_UNAVAILABLE',
      `Session "${sessionId}" has no running turn to send the message into.`,
      sessionId,
      { messageId },
    );
    return;
  }

  // Tells the sender the message is on its way into the turn. From here it is
  // the run's: the echo when Claude reads it, or the run ending without it.
  sendJson(ws, {
    kind: 'chat_steer_accepted',
    sessionId,
    messageId,
    timestamp: new Date().toISOString(),
  });
}

/**
 * Handles `chat.abort`: cancels the run for one app session and emits the
 * terminal `complete` on its behalf (runtimes skip their own complete for
 * aborted runs, and the registry drops any duplicate).
 */
async function handleChatAbort(
  ws: WebSocket,
  data: AnyRecord,
  dependencies: ChatWebSocketDependencies
): Promise<void> {
  const sessionId = readRequiredSessionId(data);
  if (!sessionId) {
    sendProtocolError(ws, 'SESSION_ID_REQUIRED', 'chat.abort requires a sessionId.');
    return;
  }

  const run = chatRunRegistry.getRun(sessionId);
  const session = sessionsDb.getSessionById(sessionId);
  const provider = session?.provider as LLMProvider | undefined;
  // Retired providers keep their rows for reading and deletion, but their
  // runtime is gone. Resolve that explicitly instead of letting getState throw
  // into the generic INTERNAL_ERROR path; a session-less abort still falls
  // through to NO_ACTIVE_RUN below.
  if (provider && !dependencies.runtime.hasRuntime(provider)) {
    sendProtocolError(ws, 'UNSUPPORTED_PROVIDER', `Provider "${provider}" is not available.`, sessionId);
    return;
  }
  const state = provider && dependencies.runtime.getState?.(provider, sessionId);
  if (typeof data.executionId === 'string' && run && run.executionId !== data.executionId && state?.goal?.status !== 'active') {
    sendJson(ws, { kind: 'control_result', sessionId, requestId: data.requestId, ok: false,
      error: 'The previous run already ended. This task has a different execution id.', codexState: state });
    return;
  }
  if (!provider || ((!run || run.status !== 'running') && state?.runtime !== 'app-server')) {
    sendProtocolError(ws, 'NO_ACTIVE_RUN', `Session "${sessionId}" has no active run.`, sessionId);
    return;
  }
  // A scheduled prompt CLI run belongs to its plugin process, not to this
  // runtime: there is no native instance for `abort` to reach, so a foreground
  // Stop would report success while the CLI kept running. Refuse before any
  // queue hold or abort side effect; only the scheduler's own stop ends it.
  if (chatRunRegistry.isExternalRun(sessionId)) {
    sendJson(ws, { kind: 'control_result', sessionId, requestId: data.requestId, ok: false,
      code: 'EXTERNAL_RUN',
      error: 'This session is running a scheduled task. Stop it from the scheduled tasks panel.',
      codexState: state });
    return;
  }
  // A resident task must stay stopped whichever configured Codex runtime it
  // uses: the persisted queue hold is the same flag the dispatcher honours, so
  // a foreground Stop on an exec session holds it exactly like app-server.
  if (
    state?.runtime === 'app-server'
    || (provider === 'codex' && sessionsDb.isSessionResidentProtected(sessionId))
  ) {
    sessionRuntimeDb.update(sessionId, { queueHeld: true });
  }
  // Bound before the abort's round trip: the native turn may hand off to its
  // Worker while the stop is in flight, and the completed run this handler
  // captured can no longer be completed (completeRunIfCurrent is a no-op).
  const residentStop = dependencies.captureResidentStop?.(sessionId) ?? null;
  const success = await dependencies.runtime.abort(provider, sessionId);
  // Scoped to the run that was stopped: a stop can take a round trip, and a
  // new run of the session may have started by the time it returns.
  if (success && run) chatRunRegistry.completeRunIfCurrent(run, { exitCode: 0, aborted: true });
  // A confirmed stop of a resident episode that already handed off has no run
  // left to complete, so the binding would stay "running" and be resumed after a
  // restart. Settle only the execution captured above; the host ignores a newer
  // turn and an episode another terminal already ended.
  if (success && residentStop) dependencies.settleResidentStop?.(residentStop);
  sendJson(ws, { kind: 'control_result', sessionId, requestId: data.requestId,
    ok: success, error: success ? undefined : 'Stop has not been confirmed. Retry to check the running task.',
    ...(success ? {} : { code: 'STOP_NOT_CONFIRMED' }),
    codexState: dependencies.runtime.getState?.(provider, sessionId) });
}

/**
 * Handles `chat.stop-task`: stops one background task of a session — an
 * agent, a workflow or a backgrounded command that is still going after its
 * turn ended. Unlike `chat.abort` there is no run to consult: the task lives
 * in the provider's held process, which is the only thing that can stop it.
 * The provider then reports the task as stopped on the session's stream, so
 * nothing is echoed back here on success.
 */
async function handleChatStopTask(
  ws: WebSocket,
  data: AnyRecord,
  dependencies: ChatWebSocketDependencies
): Promise<void> {
  const sessionId = readRequiredSessionId(data);
  if (!sessionId) {
    sendProtocolError(ws, 'SESSION_ID_REQUIRED', 'chat.stop-task requires a sessionId.');
    return;
  }

  const taskId = typeof data.taskId === 'string' ? data.taskId.trim() : '';
  if (!taskId) {
    sendProtocolError(ws, 'TASK_ID_REQUIRED', 'chat.stop-task requires a taskId.', sessionId);
    return;
  }

  const session = sessionsDb.getSessionById(sessionId);
  if (!session) {
    sendProtocolError(ws, 'SESSION_NOT_FOUND', `Session "${sessionId}" was not found.`, sessionId);
    return;
  }

  let stopped: boolean;
  try {
    stopped = await dependencies.runtime.stopBackgroundTask(
      session.provider as LLMProvider,
      sessionId,
      taskId,
    );
  } catch (error) {
    // The stop did not take (task still running, or the CLI could not be reached): say so instead of leaving the ✕ silent.
    console.warn(`[chat] Stopping background task ${taskId} of ${sessionId} failed:`, error);
    sendProtocolError(ws, 'TASK_STOP_FAILED', error instanceof Error ? error.message : String(error), sessionId, { taskId });
    return;
  }
  if (!stopped) {
    sendProtocolError(
      ws,
      'NO_SUCH_TASK',
      `Session "${sessionId}" has no running background task "${taskId}".`,
      sessionId,
      // Names the task so the client can settle a chip whose end it missed.
      { taskId },
    );
  }
}

/**
 * Handles `chat.subscribe`: for each requested session, reports whether a run
 * is processing, re-attaches the live stream to this socket, replays missed
 * events (seq > lastSeq), and includes pending permission requests.
 *
 * This single message replaces the old `check-session-status`,
 * `get-pending-permissions`, and Claude-only writer reconnect flows.
 */
function handleChatSubscribe(
  ws: WebSocket,
  data: AnyRecord,
  dependencies: ChatWebSocketDependencies
): void {
  const targets = Array.isArray(data.sessions) ? data.sessions : [];

  for (const target of targets) {
    if (!target || typeof target !== 'object') {
      continue;
    }

    const sessionId = typeof (target as AnyRecord).sessionId === 'string'
      ? ((target as AnyRecord).sessionId as string).trim()
      : '';
    if (!sessionId) {
      continue;
    }

    const lastSeqRaw = (target as AnyRecord).lastSeq;
    const lastSeq = typeof lastSeqRaw === 'number' && Number.isFinite(lastSeqRaw)
      ? Math.max(0, Math.floor(lastSeqRaw))
      : 0;

    const run = chatRunRegistry.getRun(sessionId);
    const isProcessing = chatRunRegistry.isProcessing(sessionId);

    // Future live events for this run should land on the socket that asked —
    // this is what makes mid-stream page refreshes work for all providers.
    // A session whose turn ended but whose background work is still going
    // keeps producing events through the same writer (task progress, the
    // turn the CLI pushes when a task reports), so a tab opened during that
    // work attaches too; the registry keeps the run while the work lasts.
    if (isProcessing || dependencies.runtime.hasBackgroundWork(sessionId) || run?.provider === 'codex') {
      chatRunRegistry.attachConnection(sessionId, ws);
    }

    // Pending approvals are tracked under the app session id inside the
    // Claude runtime, so they can be looked up directly.
    const pendingPermissions = dependencies.runtime.getPendingApprovalsForSession(sessionId);

    sendJson(ws, {
      kind: 'chat_subscribed',
      sessionId,
      isProcessing,
      lastSeq: run?.lastSeq ?? 0,
      pendingPermissions,
      executionId: run?.executionId,
      codexState: sessionsDb.getSessionById(sessionId)?.provider === 'codex' ? dependencies.runtime.getState?.('codex', sessionId) : undefined,
      timestamp: new Date().toISOString(),
    });

    // Replay only for RUNNING runs, strictly after the ack. Completed runs
    // are fully persisted to the provider transcript and served over REST —
    // replaying them (e.g. after a page reload where the client's lastSeq is
    // 0) would duplicate messages the history fetch already returned.
    if (isProcessing) {
      for (const event of chatRunRegistry.replayEvents(sessionId, (target as AnyRecord).executionId === run?.executionId ? lastSeq : 0)) {
        // Codex-only: a reconnecting tab still draining its old backlog must
        // not gain another unbounded replay enqueue. Closing leaves the
        // delivered prefix ordered; the client reconnects and replays from its
        // advancing lastSeq. Other providers keep the original replay path.
        if (run?.provider === 'codex' && closeCongestedChatSocket(ws)) break;
        sendJson(ws, event);
      }
    }
  }
}

/**
 * Handles `chat.permission-response`: forwards a tool-approval decision to the
 * pending approval resolver (Claude is the only provider with interactive
 * approvals today, but the message is intentionally provider-neutral).
 */
function handlePermissionResponse(data: AnyRecord, dependencies: ChatWebSocketDependencies): void {
  if (typeof data.requestId !== 'string' || data.requestId.length === 0) {
    return;
  }

  dependencies.runtime.resolveToolApproval(data.requestId, {
    allow: Boolean(data.allow),
    nativeDecision: ['accept', 'acceptForSession', 'decline', 'cancel'].includes(data.nativeDecision) ? data.nativeDecision : undefined,
    updatedInput: data.updatedInput,
    message: typeof data.message === 'string' ? data.message : undefined,
    rememberEntry: data.rememberEntry,
  });
}

/**
 * Handles authenticated chat websocket messages used by the main chat panel.
 *
 * Inbound protocol (client to server):
 * - `chat.send`                { sessionId, content, options? }
 * - `chat.side_question`       { sessionId, sideQuestionId, question, options?: { model? } }
 * - `chat.steer`               { sessionId, messageId, content, options? }
 * - `chat.abort`               { sessionId }
 * - `chat.stop-task`           { sessionId, taskId }
 * - `chat.subscribe`           { sessions: [{ sessionId, lastSeq? }] }
 * - `chat.permission-response` { requestId, allow, updatedInput?, message?, rememberEntry? }
 *
 * Outbound protocol (server to client): every frame is `kind`-based — either
 * a provider `NormalizedMessage` (with `seq`) or a gateway event
 * (`chat_subscribed`, `chat_steer_accepted`, `session_upserted`,
 * `loading_progress`, `protocol_error`, `side_question`).
 */
/**
 * Runs a turn for a session with no client attached.
 *
 * Used by scheduled messages, which fire from a timer: there is no socket to
 * report errors to and no audience to stream to. The run is registered exactly
 * like an interactive one, so anyone who opens the session while it is going
 * subscribes and replays it from the start, and the session shows as busy
 * everywhere in the meantime.
 *
 * Resolves when the provider run settles. Returns false when the session has
 * gone away or is busy without `interruptActiveRun`, which the caller reports
 * on the schedule.
 */
export async function runDetachedChatTurn(
  input: {
    sessionId: string;
    userId: string | number | null;
    content: string;
    options?: AnyRecord;
    /**
     * Aborts a run already in progress instead of refusing to start. A
     * scheduled message sets this: the user picked the time knowing it might
     * land mid-run, so the timer outranks whatever is running.
     */
    interruptActiveRun?: boolean;
    /** Queue receipts are accepted only once the runtime can deliver input. */
    onTurnStarting?: () => void;
    /**
     * Opt-in delivery proof for queue entries that must not be confirmed from
     * "input about to start": the callback fires only when the provider has
     * natively accepted this exact input.
     */
    onInputAccepted?: () => void;
    /**
     * Set only by the Worker host bridge after it has claimed an outbox result.
     * These markers are trusted server metadata and never come from chat JSON.
     */
    workerSource?: WorkerWakeSource;
    /** Trusted resident continuation: starts a fresh resident generation as the user's task turn. */
    residentContinue?: boolean;
    /** Trusted final gate consulted immediately before native turn/start. */
    finalGuard?: () => boolean;
  },
  dependencies: ChatWebSocketDependencies,
): Promise<{ started: boolean; error: string | null; deliveryUnknown?: boolean }> {
  if (chatRunRegistry.isHistoryCleaning(input.sessionId)) {
    return { started: false, error: RESIDENT_HISTORY_CLEANING_MESSAGE };
  }
  // A scheduled, queued or detached turn has no new native thread to hand a
  // plan to. Refused before a due message can abort or reserve anything.
  if (carriesApprovedPlan(input.options)) {
    return { started: false, error: 'An approved plan can only be sent as a new chat message.' };
  }
  const session = sessionsDb.getSessionById(input.sessionId);
  if (!session) {
    return { started: false, error: 'The session no longer exists.' };
  }

  const provider = session.provider as LLMProvider;
  if (!dependencies.runtime.hasRuntime(provider)) {
    return { started: false, error: `Provider "${provider}" is not available.` };
  }

  // A due message must not interrupt the current turn when its next model is
  // empty. Queued entries also return to their existing position without delivery.
  const codexSettings = provider === 'codex' ? sessionRuntimeDb.get(input.sessionId) : null;
  if (codexSettings?.runtime === 'app-server' && codexSettings.modelSelection?.model === null) {
    return { started: false, error: 'Choose a model before sending a prompt.' };
  }
  // A Worker wake-up only continues an already admitted session. Stop and a
  // held queue must keep it out even if it raced the claim.
  if (input.workerSource && codexSettings?.queueHeld) {
    return { started: false, error: 'The session stopped or is holding its queue.' };
  }

  const activeRun = chatRunRegistry.getRun(input.sessionId);
  const nativeState = dependencies.runtime.getState?.(provider, input.sessionId);
  // A stopped/held or transitioning session must keep automatic Worker wake-ups
  // out.
  const stoppedOrHeld = Boolean(nativeState?.queueHeld) || ['stopping', 'stopFailed'].includes(nativeState?.phase ?? '');
  if (input.workerSource && stoppedOrHeld) {
    return { started: false, error: 'The session is stopping or holding its queue.' };
  }
  const activePhase = ['starting', 'stopping', 'stopFailed'].includes(nativeState?.phase ?? '');
  // A scheduled prompt CLI run is owned by its plugin process, not this runtime:
  // no detached write may interrupt it, not even a scheduled message's timer.
  if (activeRun?.status === 'running' && chatRunRegistry.isExternalRun(input.sessionId)) {
    return { started: false, error: 'A scheduled task run is in progress for this session.' };
  }
  if (activeRun?.status === 'running' || nativeState?.goal?.status === 'active' || activePhase) {
    if (!input.interruptActiveRun) {
      return { started: false, error: 'A run was already in progress for this session.' };
    }
    // Same shape as `chat.abort`: cancel the provider run and emit the
    // terminal `complete` on its behalf, so every watching client sees the
    // interrupted run end before this turn's stream begins. The interrupted
    // run's own dispatch settles later through completeRunIfCurrent, which is
    // scoped to that run and cannot touch the one started here.
    const aborted = await dependencies.runtime.abort(provider, input.sessionId);
    if (!aborted) {
      return { started: false, error: 'The previous run has not confirmed its stop.' };
    }
    if (activeRun) chatRunRegistry.completeRunIfCurrent(activeRun, { exitCode: 0, aborted: true });
  }

  return dispatchRun(
    null,
    input.userId,
    input.sessionId,
    session,
    { sessionId: input.sessionId, content: input.content, options: input.options ?? {} },
    dependencies,
    input.workerSource
      ? { workerWakeup: true, workerSource: input.workerSource, workerFinalGuard: input.finalGuard }
      : input.residentContinue ? { residentContinue: true } : {},
    undefined,
    input.onTurnStarting,
    input.onInputAccepted,
  );
}

/**
 * Starts exactly one continue turn for a stopped resident binding.
 *
 * Trusted entry: content (`continue`), `userTurn` and queue-resume semantics
 * are server-owned, and the provider-native id comes from the session row, so
 * the same native conversation resumes. It never interrupts and never sends
 * input while a run is active — an active session is reported back instead.
 * The caller releases the held queue only after this admission, preserving
 * queue order behind the continue turn.
 */
export function startResidentContinueTurn(
  input: {
    sessionId: string;
    userId: string | number | null;
    /**
     * Permission/model/effort captured at the binding's real dispatch boundary.
     * The prompt, `userTurn` and queue semantics stay server-owned; these only
     * keep the resumed turn running with the same provider settings.
     */
    permissionMode?: string | null;
    model?: string | null;
    effort?: string | null;
  },
  dependencies: ChatWebSocketDependencies,
): ResidentContinueAdmission {
  const session = sessionsDb.getSessionById(input.sessionId);
  if (!session) {
    return { accepted: false, reason: 'unavailable', error: 'The session no longer exists.' };
  }
  const provider = session.provider as LLMProvider;
  if (!dependencies.runtime.hasRuntime(provider)) {
    return { accepted: false, reason: 'unavailable', error: `Provider "${provider}" is not available.` };
  }
  if (chatRunRegistry.isHistoryCleaning(input.sessionId)) {
    return { accepted: false, reason: 'unavailable', error: RESIDENT_HISTORY_CLEANING_MESSAGE };
  }
  // A resident binding must resume the same native conversation; starting a new
  // one would silently lose the context the user adopted.
  if (!session.provider_session_id) {
    return {
      accepted: false,
      reason: 'unavailable',
      error: 'The original native session id is missing; this task cannot be continued.',
    };
  }
  const codexSettings = provider === 'codex' ? sessionRuntimeDb.get(input.sessionId) : null;
  if (codexSettings?.runtime === 'app-server' && codexSettings.modelSelection?.model === null) {
    return {
      accepted: false,
      reason: 'unavailable',
      error: 'Choose a model before sending a prompt.',
    };
  }
  const previousRun = chatRunRegistry.getRun(input.sessionId);
  const nativeState = dependencies.runtime.getState?.(provider, input.sessionId);
  if (
    previousRun?.status === 'running'
    || nativeState?.goal?.status === 'active'
    || ['starting', 'stopping', 'stopFailed'].includes(nativeState?.phase ?? '')
  ) {
    return { accepted: false, reason: 'already_running', error: 'The resident task is already running.' };
  }

  // dispatchRun reserves the run synchronously, before its first await, so the
  // registry comparison below is the admission result, not the whole turn.
  const options: AnyRecord = {};
  if (input.permissionMode) options.permissionMode = input.permissionMode;
  if (input.model) options.model = input.model;
  if (input.effort) options.effort = input.effort;
  const settled = dispatchRun(
    null,
    input.userId,
    input.sessionId,
    session,
    { sessionId: input.sessionId, content: 'continue', options },
    dependencies,
    { residentContinue: true },
  );
  const admittedRun = chatRunRegistry.getRun(input.sessionId);
  if (!admittedRun || admittedRun === previousRun || admittedRun.status !== 'running') {
    void settled.catch(() => undefined);
    return { accepted: false, reason: 'already_running', error: 'The resident task is already running.' };
  }
  return { accepted: true, executionId: admittedRun.executionId, settled };
}

/**
 * Starts the first turn of a freshly allocated rotation session without
 * waiting for the whole turn to finish. The run slot is registered
 * synchronously inside `runDetachedChatTurn`; the caller uses
 * `onInputAccepted` plus the persisted native id as delivery proof and keeps
 * observing the returned `settled` promise for failures.
 */
export function startResidentRotationTurn(
  input: {
    sessionId: string;
    userId: string | number | null;
    content: string;
    options?: AnyRecord;
    onInputAccepted?: () => void;
  },
  dependencies: ChatWebSocketDependencies,
): ResidentRotationAdmission {
  const session = sessionsDb.getSessionById(input.sessionId);
  if (!session) {
    return { accepted: false, reason: 'unavailable', error: 'The rotation session no longer exists.' };
  }
  if (session.provider_session_id) {
    return {
      accepted: false,
      reason: 'unavailable',
      error: 'A rotation turn must start in a fresh app session.',
    };
  }
  const provider = session.provider as LLMProvider;
  if (!dependencies.runtime.hasRuntime(provider)) {
    return {
      accepted: false,
      reason: 'unavailable',
      error: `Provider "${provider}" is not available.`,
    };
  }
  const settled = runDetachedChatTurn({
    sessionId: input.sessionId,
    userId: input.userId,
    content: input.content,
    options: input.options ?? {},
    interruptActiveRun: false,
    residentContinue: true,
    onInputAccepted: input.onInputAccepted,
  }, dependencies);
  const run = chatRunRegistry.getRun(input.sessionId);
  if (!run || run.status !== 'running') {
    void settled.catch(() => undefined);
    return {
      accepted: false,
      reason: 'unavailable',
      error: 'The rotation turn could not be admitted.',
    };
  }
  return { accepted: true, executionId: run.executionId, settled };
}

export function handleChatConnection(
  ws: WebSocket,
  request: AuthenticatedWebSocketRequest,
  dependencies: ChatWebSocketDependencies
): void {
  console.log('[INFO] Chat WebSocket connected');
  connectedClients.add(ws);

  const userId = readRequestUserId(request);

  ws.on('message', async (rawMessage) => {
    try {
      const parsed = parseIncomingJsonObject(rawMessage);
      if (!parsed) {
        throw new Error('Invalid websocket payload');
      }

      const data = parsed as AnyRecord;
      const messageType = typeof data.type === 'string' ? data.type : '';

      switch (messageType) {
        case 'chat.control':
          sendJson(ws, await executeCodexChatControl({
            sessionId: readRequiredSessionId(data),
            userId,
            requestId: data.requestId,
            control: data.control,
            options: data.options,
          }, {
            runtime: dependencies.runtime,
            connection: ws,
            filterAttachments: filterAttachmentsToUploadStore,
            notifyQueueChanged: dependencies.notifyQueueChanged,
            onAppServerStopped: dependencies.onAppServerStopped,
          }));
          return;
        case 'chat.edit-send':
          await handleChatEditSend(ws, userId, data, dependencies);
          return;
        case 'chat.send':
          await handleChatSend(ws, userId, data, dependencies);
          return;
        case 'chat.side_question':
          handleChatSideQuestion(ws, data, dependencies);
          return;
        case 'chat.steer':
          await handleChatSteer(ws, userId, data, dependencies);
          return;
        case 'chat.abort':
          await handleChatAbort(ws, data, dependencies);
          return;
        case 'chat.stop-task':
          await handleChatStopTask(ws, data, dependencies);
          return;
        case 'chat.subscribe':
          handleChatSubscribe(ws, data, dependencies);
          return;
        case 'chat.permission-response':
          handlePermissionResponse(data, dependencies);
          return;
        default:
          sendProtocolError(ws, 'UNKNOWN_MESSAGE_TYPE', `Unknown message type "${messageType}".`);
          return;
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error('[ERROR] Chat WebSocket error:', message);
      sendProtocolError(ws, 'INTERNAL_ERROR', message);
    }
  });

  ws.on('close', () => {
    console.log('[INFO] Chat client disconnected');
    connectedClients.delete(ws);
  });
}
