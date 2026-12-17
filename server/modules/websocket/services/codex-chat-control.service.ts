import { sessionDraftsDb, sessionRuntimeDb, sessionsDb } from '@/modules/database/index.js';
import { markTodosSubmitted } from '@/modules/todos/index.js';
import { chatRunRegistry } from '@/modules/websocket/services/chat-run-registry.service.js';
import {
  AppError,
  RESIDENT_HISTORY_CLEANING_CODE,
  RESIDENT_HISTORY_CLEANING_MESSAGE,
} from '@/shared/index.js';
import type {
  AnyRecord,
  CodexControlAction,
  CodexSessionState,
  ProviderRuntimeGateway,
  RealtimeClientConnection,
} from '@/shared/index.js';

type ControlInput = {
  sessionId: string | null;
  userId: string | number | null;
  requestId: unknown;
  control: unknown;
  options?: AnyRecord;
};

type ControlDependencies = {
  runtime: ProviderRuntimeGateway;
  connection: RealtimeClientConnection;
  filterAttachments(value: unknown): unknown[];
  /** Requests a dispatch pass when a control makes a queued turn sendable. */
  notifyQueueChanged?(sessionId: string): void;
  /**
   * Confirmed stop of the whole Codex app-server process. The resident host
   * settles the Worker handoff waits whose native turn died with it; the
   * queue hold alone never means a user stop.
   */
  onAppServerStopped?(): void;
};

type ControlResult = {
  kind: 'control_result';
  sessionId: string | null;
  requestId: string;
  ok: boolean;
  delivery?: string;
  error?: string | null;
  /** Typed rejection code (for example a model-service fork requirement); the message stays human-readable. */
  code?: string;
  codexState?: CodexSessionState;
};

/** Validates control input before any native RPC or durable queue mutation. */
function parseControl(raw: AnyRecord): CodexControlAction {
  switch (raw.action) {
    case 'state': case 'stop-app-server': case 'compact': return { action: raw.action };
    case 'mode':
      if (raw.mode === 'default' || raw.mode === 'plan') return { action: 'mode', mode: raw.mode };
      break;
    case 'runtime':
      if (raw.runtime === 'sdk' || raw.runtime === 'app-server') return { action: 'runtime', runtime: raw.runtime };
      break;
    case 'model-provider':
      if (typeof raw.modelProvider === 'string' && raw.modelProvider.trim()
        && (raw.model === null || typeof raw.model === 'string' && raw.model.trim())) {
        return { action: 'model-provider', modelProvider: raw.modelProvider.trim(), model: raw.model === null ? null : raw.model.trim() };
      }
      break;
    case 'goal':
      if (['get', 'set', 'pause', 'resume', 'clear'].includes(raw.operation)
        && (raw.objective === undefined || typeof raw.objective === 'string')
        && (raw.tokenBudget === undefined || Number.isSafeInteger(raw.tokenBudget) && raw.tokenBudget > 0)) {
        return { action: 'goal', operation: raw.operation, objective: raw.objective, tokenBudget: raw.tokenBudget };
      }
      break;
    case 'answer':
      if (typeof raw.requestId === 'string' && raw.answers && typeof raw.answers === 'object' && !Array.isArray(raw.answers)) {
        return { action: 'answer', requestId: raw.requestId, answers: raw.answers };
      }
  }
  throw new AppError('Invalid Codex control request.', { code: 'INVALID_CONTROL', statusCode: 400 });
}

/** The WebSocket chat entry point delegates Codex controls and durable steer receipts here. */
export async function executeCodexChatControl(input: ControlInput, dependencies: ControlDependencies): Promise<ControlResult> {
  const { sessionId, userId } = input;
  const { runtime, connection, filterAttachments, notifyQueueChanged } = dependencies;
  const requestId = typeof input.requestId === 'string' ? input.requestId : '';
  const numericUserId = Number(userId);
  const response = { kind: 'control_result' as const, sessionId, requestId };
  let compactionRun: ReturnType<typeof chatRunRegistry.startRun> = null;
  let steering = false;
  let queueIfTurnEnded = false;
  // Todo sources of the steered queue entry, consumed only after the native
  // steer RPC succeeds; an unknown/rejected outcome keeps them pending.
  let steeringTodoIds: string[] = [];

  try {
    const session = sessionId && sessionsDb.getSessionById(sessionId);
    if (!sessionId || !session || session.provider !== 'codex' || !runtime.control) throw new Error('Codex session controls are unavailable.');
    if (!requestId || requestId.length > 160) throw new Error('A control request id is required.');
    if (!input.control || typeof input.control !== 'object' || Array.isArray(input.control)) throw new Error('A control action is required.');
    const raw = input.control as AnyRecord;

    if (raw.action === 'queue-resume' || raw.action === 'queue-recover') {
      if (!Number.isSafeInteger(numericUserId) || userId === null) throw new Error('Authentication required.');
      if (raw.action === 'queue-recover') {
        const state = runtime.getState?.('codex', sessionId);
        if (chatRunRegistry.isProcessing(sessionId) || state?.goal?.status === 'active' || ['starting', 'running', 'stopping', 'stopFailed'].includes(state?.phase ?? '')) throw new Error('Confirm the current task has stopped before resolving delivery.');
        if (raw.decision !== 'queue' && raw.decision !== 'discard') throw new Error('Choose queue or discard.');
        sessionDraftsDb.recoverUnknown(numericUserId, sessionId, raw.decision);
      } else {
        sessionDraftsDb.resumeQueue(numericUserId, sessionId);
      }
      sessionRuntimeDb.update(sessionId, { queueHeld: false });
      notifyQueueChanged?.(sessionId);
    } else {
      let action: CodexControlAction;
      if (raw.action === 'steer') {
        if (userId === null || !Number.isSafeInteger(numericUserId) || typeof raw.messageId !== 'string' || typeof raw.expectedTurnId !== 'string') throw new Error('A queued message and target turn are required.');
        if (chatRunRegistry.isHistoryCleaning(sessionId)) {
          return { ...response, ok: false, delivery: 'rejected',
            code: RESIDENT_HISTORY_CLEANING_CODE, error: RESIDENT_HISTORY_CLEANING_MESSAGE,
            codexState: runtime.getState?.('codex', sessionId) };
        }
        const claim = sessionDraftsDb.beginSteer(numericUserId, sessionId, raw.messageId, requestId);
        if (!claim.queuedMessage) {
          return { ...response, ok: claim.status === 'accepted', delivery: claim.status, error: claim.error,
            codexState: runtime.getState?.('codex', sessionId) };
        }
        steering = true;
        queueIfTurnEnded = raw.queueIfTurnEnded === true;
        const message = claim.queuedMessage as AnyRecord;
        const claimedOptions = message.options && typeof message.options === 'object' ? message.options as AnyRecord : {};
        steeringTodoIds = Array.isArray(claimedOptions.todoIds)
          ? [...new Set(claimedOptions.todoIds.filter((id): id is string => typeof id === 'string' && Boolean(id.trim())))]
          : [];
        action = { action: 'steer', expectedTurnId: raw.expectedTurnId, requestId, content: typeof message.content === 'string' ? message.content : '',
          attachments: filterAttachments(message.attachments ?? message.images),
          // Only the claimed queue entry's own options may mark a spoken steer;
          // the external control body never carries this flag.
          ...(claimedOptions.inputSource === 'voice' ? { inputSource: 'voice' as const } : {}) };
      } else {
        action = parseControl(raw);
      }
      if (chatRunRegistry.isHistoryCleaning(sessionId) && (
        action.action === 'compact'
        || (action.action === 'goal' && (action.operation === 'set' || action.operation === 'resume'))
      )) {
        return { ...response, ok: false,
          code: RESIDENT_HISTORY_CLEANING_CODE, error: RESIDENT_HISTORY_CLEANING_MESSAGE,
          codexState: runtime.getState?.('codex', sessionId) };
      }
      // Opening or reconnecting a chat requests state even in the SDK runtime.
      if (action.action === 'state') sessionsDb.recordSessionOpened(sessionId);
      if (action.action === 'model-provider') {
        const state = runtime.getState?.('codex', sessionId);
        const currentProvider = state?.modelSelection?.modelProvider ?? state?.activeModelSelection?.modelProvider;
        if (action.modelProvider !== currentProvider && (chatRunRegistry.isProcessing(sessionId)
          || runtime.hasBackgroundWork(sessionId) || state?.goal?.status === 'active'
          || ['starting', 'running', 'stopping', 'stopFailed'].includes(state?.phase ?? '')
          || sessionDraftsDb.hasQueuedMessages(sessionId))) {
          throw new AppError('Finish running tasks and empty the message queue before switching model services.', {
            code: 'CODEX_MODEL_PROVIDER_BUSY', statusCode: 409,
          });
        }
      }
      const runInput = { appSessionId: sessionId, provider: 'codex' as const,
        providerSessionId: session.provider_session_id, connection, userId };
      const run = action.action === 'compact'
        ? chatRunRegistry.startRun({ ...runInput, dispatch: {
          origin: 'control', permissionMode: null, sandboxMode: null, model: null, effort: null, runtimeMode: 'app-server',
        } })
        : chatRunRegistry.getRun(sessionId) ?? chatRunRegistry.startRun({ ...runInput, passive: true });
      if (!run) throw new AppError('Wait for the current turn to finish before compacting.', { code: 'RUN_IN_PROGRESS', statusCode: 409 });
      // Reserve the turn before native resume so another sender cannot start
      // a prompt while the app-server is loading this thread.
      if (action.action === 'compact') compactionRun = run;
      run.writer.updateWebSocket(connection);
      const options = { ...(input.options ?? {}), sessionId, cwd: session.project_path, projectPath: session.project_path };
      await runtime.control('codex', sessionId, action, options, run.writer);
      // The provider returns from a stop only once the process is stopped, so
      // this is the confirmed point where its killed resident turns settle.
      if (action.action === 'stop-app-server') dependencies.onAppServerStopped?.();
      if (steering) {
        sessionDraftsDb.finishSteer(numericUserId, sessionId, requestId, 'accepted');
        if (steeringTodoIds.length) markTodosSubmitted({ userId: numericUserId, sessionId, todoIds: steeringTodoIds });
      }
    }
    return { ...response, ok: true, delivery: steering ? 'accepted' : undefined,
      codexState: runtime.getState?.('codex', sessionId) };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (compactionRun) {
      chatRunRegistry.completeRunIfCurrent(compactionRun, { exitCode: 1 });
    }
    const code = error instanceof AppError ? error.code : undefined;
    let delivery: ControlResult['delivery'];
    if (steering && sessionId) {
      // Only an explicit RPC rejection proves non-delivery. Timeouts and disconnects stay held.
      const rejected = code !== undefined && ['STALE_TURN', 'CODEX_APP_SERVER_REJECTED', 'UNSUPPORTED_RUNTIME_CONTROL', 'CODEX_MODEL_REQUIRED'].includes(code);
      // STALE_TURN also covers a user Stop while the steer was in flight.
      let keepQueuedOnRejection = false;
      if (queueIfTurnEnded && code === 'STALE_TURN' && !sessionRuntimeDb.get(sessionId).queueHeld) {
        const state = runtime.getState?.('codex', sessionId);
        keepQueuedOnRejection = !state?.queueHeld && state?.phase !== 'stopping' && state?.phase !== 'stopFailed';
      }
      delivery = sessionDraftsDb.finishSteer(numericUserId, sessionId, requestId, rejected ? 'rejected' : 'unknown', message, {
        keepQueuedOnRejection,
      });
      if (keepQueuedOnRejection && delivery === 'rejected') notifyQueueChanged?.(sessionId);
    }
    return { ...response, ok: delivery === 'accepted', error: delivery === 'accepted' ? undefined : message, delivery,
      // The UI distinguishes recoverable rejections (fork onto the chosen
      // service) from ordinary control failures by this code.
      ...(code === undefined ? {} : { code }),
      codexState: sessionId ? runtime.getState?.('codex', sessionId) : undefined };
  }
}
