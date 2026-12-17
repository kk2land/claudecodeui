import { randomUUID } from 'node:crypto';
import { stat } from 'node:fs/promises';
import path from 'node:path';

import {
  projectsDb,
  residentBindingsDb,
  residentRotationDb,
  scheduledTaskSessionsDb,
  sessionDraftsDb,
  sessionRuntimeDb,
  sessionsDb,
} from '@/modules/database/index.js';
import type {
  ResidentBindingRecord,
  ResidentRotationHandoffRecord,
} from '@/modules/database/index.js';
import { chatRunRegistry, onChatRunCompleted, onChatRunStarted } from '@/modules/websocket/index.js';
import type {
  ChatRunSnapshot,
  ResidentContinueAdmission,
  ResidentRotationAdmission,
} from '@/modules/websocket/index.js';
import { AppError } from '@/shared/utils.js';
import { DEFAULT_RESIDENT_ROTATION } from '@/shared/index.js';
import type {
  AnyRecord,
  LLMProvider,
  ProviderRuntimeGateway,
  StageLogPage,
  StageLogQuery,
  StageLogInput,
  ResidentBindingView,
  ResidentContinueResult,
  ResidentIpcEvent,
  ResidentRotationDetail,
  ResidentRotationSettings,
  ResidentStopCause,
  ResidentStopTarget,
  ResidentTerminal,
} from '@/shared/index.js';

import {
  cleanupRotationHistory,
  DEFAULT_ROTATION_HANDOFF_TIMEOUT_MS,
  DEFAULT_ROTATION_PROOF_TIMEOUT_MS,
  DEFAULT_ROTATION_SCAN_INTERVAL_MS,
  readRotationMemory,
  readRotationSettings,
  ROTATION_PROOF_POLL_MS,
  rotationContinuationPrompt,
  rotationInstruction,
} from './resident-rotation.service.js';

/**
 * Dependencies the composition root injects into the resident host.
 *
 * Every cross-module capability arrives as a function or a database import so
 * the host never reaches into another module's internals, and provider
 * adapters never import this module.
 */
export type ResidentHostDependencies = {
  runtime: ProviderRuntimeGateway;
  /** Plugin lifecycle: a disabled plugin cannot be served, but its bindings stay protected. */
  isPluginEnabled(): boolean;
  /** Pushes one contract event to the plugin subprocess; a no-op while it is not running. */
  emitEvent(event: ResidentIpcEvent): void;
  /** Trusted detached-turn entry owned by the websocket module (reuses dispatchRun). */
  continueTurn(input: {
    sessionId: string;
    permissionMode?: string | null;
    model?: string | null;
    effort?: string | null;
  }): ResidentContinueAdmission;
  /** Starts the first turn of a freshly allocated rotation session without awaiting it. */
  startRotationTurn?(input: {
    sessionId: string;
    userId: string | number | null;
    content: string;
    options?: AnyRecord;
    onInputAccepted?: () => void;
  }): ResidentRotationAdmission;
  /** Deletes one native Codex thread through the provider owner, never by unlinking JSONL. */
  deleteCodexThread?(threadId: string): Promise<void>;
  /** Clears a provider history cache after a retired rotation session's index row is removed. */
  invalidateSessionHistory?(sessionId: string): void;
  /** Asks the scheduled-messages dispatcher to try this session's queue now. */
  requestQueueDispatch(sessionId: string): void;
  /** Announces a session delta after it becomes visible again. */
  announceSession(sessionId: string): void;
  /** Removes a hidden session from foreground lists without archiving it. */
  announceSessionRemoved(sessionId: string, projectId: string | null): void;
  /** Writes one host lifecycle stage log for a bound session; absent bindings are ignored. */
  logSystem?(input: { sessionId: string; content: string; status: string; phase?: string }): void;
  /** Reads one newest-first log page for a task (7-day window, opaque cursor). */
  logs?(query: StageLogQuery): StageLogPage;
  /** Injectable clock for rotation age/history tests. */
  now?(): number;
  /** Rotation scan cadence; tests drive `runRotationMaintenance` directly. */
  rotationScanIntervalMs?: number;
  /** How long a pending handoff may wait before alerting without interrupting the run. */
  rotationHandoffTimeoutMs?: number;
  /** How long to wait for a native id after input acceptance before treating the result as unknown. */
  rotationProofTimeoutMs?: number;
};

/** The single host-side authority for resident bindings; consumed by the IPC service and bootstrap. */
export type ResidentHostService = ReturnType<typeof createResidentHostService>;

/**
 * Whether this terminal was a deliberate Worker handoff and the episode must stay open.
 *
 * The native turn was interrupted on purpose while its Worker still runs, so the next ordinary
 * turn is the Worker notification. A native failure, a user Stop, a disabled binding, a
 * non-zero exit or an active Goal keeps its own terminal meaning instead. The host records
 * this wait per task, so a later control turn (manual compaction) cannot erase it.
 */
function isWaitingForWorkerHandoff(run: ChatRunSnapshot | null | undefined): boolean {
  return Boolean(run?.workerHandoff
    && !run.hadError
    && !run.aborted
    && run.exitCode === 0
    && !run.goalActive
    && !run.stopping);
}

/** Causes whose terminal must alert. Deliberate user actions stay silent. */
function causeAlerts(cause: ResidentStopCause): boolean {
  return cause === 'completed' || cause === 'failed' || cause === 'recovery_failed';
}

const ROTATION_MCP_UNAVAILABLE = '当前 app-server 会话未加载 stage_log MCP，无法轮换；已保留原会话，请重新加载后再试。';

function terminalStatus(
  cause: ResidentStopCause,
  hadError: boolean,
): ResidentTerminal['status'] {
  if (cause === 'completed') return hadError ? 'failed' : 'success';
  if (cause === 'failed' || cause === 'recovery_failed') return 'failed';
  return 'stopped';
}

/**
 * Whether a stored binding's provider still exists in this build. Only Codex can
 * be resident now, so a binding from a retired provider keeps its recorded
 * provider (never rewritten to Codex) and is ended locally instead of dispatched.
 * Consumers: adopt, continue/enable, stop, restart recovery.
 */
function isSupportedResidentProvider(provider: string): boolean {
  return provider === 'codex';
}

/** Typed refusal for a continue/re-enable entry of a retired provider binding. */
function retiredProviderError(): AppError {
  return new AppError(
    'This resident task uses an Agent that is no longer available; remove it to clean up.',
    { code: 'unsupported_provider', statusCode: 409 },
  );
}

function readString(payload: Record<string, unknown>, key: string): string {
  const value = payload[key];
  if (typeof value !== 'string' || !value.trim()) {
    throw new AppError(`"${key}" is required.`, { code: 'invalid_request', statusCode: 400 });
  }
  return value;
}

function readBoolean(payload: Record<string, unknown>, key: string): boolean {
  const value = payload[key];
  if (typeof value !== 'boolean') {
    throw new AppError(`"${key}" must be a boolean.`, { code: 'invalid_request', statusCode: 400 });
  }
  return value;
}

/**
 * Creates the resident host: adoption, execution tracking, terminal episodes,
 * stop/continue/remove, restart recovery, and the session projection the UI
 * reads. It owns every write to `resident_bindings`; the plugin only keeps task
 * metadata and a terminal cursor.
 */
export function createResidentHostService(dependencies: ResidentHostDependencies) {
  const { runtime } = dependencies;
  const now = dependencies.now ?? (() => Date.now());
  let rotationSettings: ResidentRotationSettings = { ...DEFAULT_RESIDENT_ROTATION };
  /** Automatic rotation and cleanup wait for the plugin's `configureRotation` sync. */
  let rotationPolicySynced = false;
  let rotationTimer: ReturnType<typeof setInterval> | null = null;
  const rotationInFlight = new Set<string>();

  /** Lifecycle logging is best-effort and must never change a state transition. */
  function logSystem(sessionId: string, content: string, status: string, phase?: string): void {
    try {
      dependencies.logSystem?.({ sessionId, content, status, phase });
    } catch (error) {
      console.error('[ProjectScheduler] Resident log write failed', { sessionId, error: String(error) });
    }
  }
  let unsubscribeRunStarted: (() => void) | null = null;
  let unsubscribeRunCompleted: (() => void) | null = null;
  /** Set at shutdown: no terminal may be committed while providers are closing. */
  let suspended = false;
  /** Restart recovery is a bootstrap step for this host instance, never a plugin event. */
  let recovered = false;
  /**
   * Task ids whose episode is paused for a Worker handoff, mapped to the execution that
   * handed off. The registry keeps one snapshot per session and a control run (manual
   * compaction) replaces it, so this host-side record — not the latest snapshot — is what
   * keeps the episode open until its own ordinary turn, a stop, or a terminal.
   */
  const workerHandoffWait = new Map<string, string>();

  /** Whether this episode's recorded handoff wait is still current for its execution. */
  function isHoldingWorkerHandoff(record: ResidentBindingRecord): boolean {
    return Boolean(record.enabled
      && !record.stopCause
      && record.executionId
      && workerHandoffWait.get(record.taskId) === record.executionId);
  }

  function toView(record: ResidentBindingRecord): ResidentBindingView {
    // The linked session is the title's single source of truth: a sidebar rename
    // must show here on the next projection read. The adoption snapshot stays as
    // the fallback for a session with no usable (or missing) custom name.
    const currentTitle = sessionsDb.getSessionById(record.sessionId)?.custom_name?.trim();
    return {
      taskId: record.taskId,
      name: currentTitle || record.name,
      sessionId: record.sessionId,
      projectId: record.projectId,
      enabled: record.enabled,
      visible: record.visible,
      status: record.status,
      executionId: record.executionId,
      stopCause: record.stopCause,
      runtime: {
        provider: record.provider as ResidentBindingView['runtime']['provider'],
        permissionMode: record.permissionMode,
        sandboxMode: record.sandboxMode,
      },
      terminal: record.terminal,
      rotationEnabled: record.rotationEnabled ?? false,
      rotationCount: record.rotationCount ?? 0,
      rotationError: record.rotationError ?? null,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
    };
  }

  function requireBinding(taskId: string): ResidentBindingRecord {
    const record = residentBindingsDb.getByTaskId(taskId);
    if (!record) {
      throw new AppError('Unknown resident task.', { code: 'not_found', statusCode: 404 });
    }
    return record;
  }

  function emitChanged(taskIds: string[]): void {
    dependencies.emitEvent({ channel: 'cloudcli-scheduler-resident', kind: 'event', event: 'changed', value: { taskIds } });
  }

  function generationOf(record: ResidentBindingRecord): number {
    return record.rotationCount ?? 0;
  }

  function generationStartedAt(record: ResidentBindingRecord): number {
    const raw = record.generationStartedAt ?? record.createdAt;
    const parsed = Date.parse(raw);
    return Number.isFinite(parsed) ? parsed : now();
  }

  async function sessionSizeBytes(sessionId: string): Promise<number> {
    const session = sessionsDb.getSessionById(sessionId);
    if (!session?.jsonl_path) return 0;
    try {
      return (await stat(session.jsonl_path)).size;
    } catch {
      return 0;
    }
  }

  function hasOwedWork(record: ResidentBindingRecord): boolean {
    if (workerHandoffWait.has(record.taskId)) return true;
    if (sessionDraftsDb.hasQueuedMessages(record.sessionId)) return true;
    const settings = sessionRuntimeDb.get(record.sessionId);
    const state = runtime.getState?.('codex', record.sessionId);
    return Boolean(
      settings.queueHeld
      || state?.queueHeld
      || state?.goal?.status === 'active'
      || ['starting', 'stopping', 'stopFailed'].includes(state?.phase ?? ''),
    );
  }

  function rotationAllowed(record: ResidentBindingRecord): boolean {
    return dependencies.isPluginEnabled()
      && rotationPolicySynced
      && rotationSettings.enabled
      && record.enabled
      && Boolean(record.rotationEnabled)
      && !record.stopCause;
  }

  function rotationStageLogAvailable(
    sessionId: string,
    runtimeMode?: string | null,
    allowStarting = false,
  ): boolean {
    const mode = runtimeMode ?? sessionRuntimeDb.get(sessionId).runtime;
    if (mode !== 'app-server') return true;
    const state = runtime.getState?.('codex', sessionId);
    return state?.stageLogEnabled === true
      || (allowStarting && state?.phase === 'starting');
  }

  function handoffMatches(record: ResidentBindingRecord, handoff: ResidentRotationHandoffRecord | null): boolean {
    return Boolean(
      handoff
      && handoff.sessionId === record.sessionId
      && handoff.providerSessionId === record.providerSessionId
      && handoff.executionId === (record.executionId ?? '')
      && handoff.generation === generationOf(record),
    );
  }

  function announceCandidateRemoved(handoff: ResidentRotationHandoffRecord): void {
    if (!handoff.candidateSessionId) return;
    const binding = residentBindingsDb.getByTaskId(handoff.taskId);
    sessionsDb.updateSessionIsArchived(handoff.candidateSessionId, true);
    dependencies.announceSessionRemoved(handoff.candidateSessionId, binding?.projectId || null);
  }

  function abandonRotationHandoffSync(taskId: string): void {
    const handoff = residentRotationDb.getHandoff(taskId);
    if (!handoff) return;
    if (handoff.candidateSessionId) announceCandidateRemoved(handoff);
    residentRotationDb.deleteHandoff(taskId);
  }

  async function stopRotationCandidate(taskId: string): Promise<boolean> {
    const handoff = residentRotationDb.getHandoff(taskId);
    if (!handoff || !handoff.candidateSessionId) return true;
    const candidateSessionId = handoff.candidateSessionId;
    const run = chatRunRegistry.getRun(candidateSessionId);
    const nativeState = runtime.getState?.('codex', candidateSessionId);
    const active = run?.status === 'running'
      || runtime.hasBackgroundWork(candidateSessionId)
      || ['starting', 'running', 'stopping', 'stopFailed'].includes(nativeState?.phase ?? '');
    if (!active) return true;
    let stopped = false;
    try {
      stopped = await runtime.abort('codex', candidateSessionId);
    } catch (error) {
      console.error('[ProjectScheduler] Rotation candidate abort failed', {
        taskId,
        sessionId: candidateSessionId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    if (!stopped) {
      const reason = '轮换候选未能确认停止；候选保留并继续隐藏。';
      residentRotationDb.updateHandoff(taskId, { error: reason });
      residentBindingsDb.update(taskId, { rotationError: reason });
      emitChanged([taskId]);
      return false;
    }
    if (run?.status === 'running') {
      chatRunRegistry.completeRunIfCurrent(run, { exitCode: 0, aborted: true });
    }
    return true;
  }

  async function cancelRotationHandoff(
    taskId: string,
    options: { stopCandidate?: boolean; error?: string | null } = {},
  ): Promise<boolean> {
    const handoff = residentRotationDb.getHandoff(taskId);
    if (!handoff) return true;
    if (options.stopCandidate !== false && !(await stopRotationCandidate(taskId))) {
      return false;
    }
    const latest = residentRotationDb.getHandoff(taskId);
    if (!latest) return true;
    if (latest.candidateSessionId) announceCandidateRemoved(latest);
    residentRotationDb.deleteHandoff(taskId);
    if (options.error !== undefined && residentBindingsDb.getByTaskId(taskId)) {
      residentBindingsDb.update(taskId, { rotationError: options.error });
    }
    return true;
  }

  function recordRotationError(record: ResidentBindingRecord, message: string): void {
    const current = residentBindingsDb.getByTaskId(record.taskId);
    if (!current) return;
    residentBindingsDb.update(record.taskId, { rotationError: message });
    logSystem(current.sessionId, `轮换失败：${message}`, 'rotation_failed', 'rotation');
    emitChanged([record.taskId]);
  }

  function commitRotationFailure(record: ResidentBindingRecord, reason: string): void {
    const current = residentBindingsDb.getByTaskId(record.taskId);
    if (!current) return;
    residentBindingsDb.update(current.taskId, { rotationError: reason });
    if (current.status === 'running' || current.status === 'stopping') {
      commitTerminal(current, 'failed', {
        reason,
        executionId: current.executionId,
        failed: true,
      });
    } else {
      logSystem(current.sessionId, `轮换失败：${reason}`, 'rotation_failed', 'rotation');
      emitChanged([current.taskId]);
    }
  }

  async function markRotationUnknown(
    record: ResidentBindingRecord,
    reason: string,
  ): Promise<void> {
    const stopped = await stopRotationCandidate(record.taskId);
    const latest = residentRotationDb.getHandoff(record.taskId);
    if (stopped && latest?.candidateSessionId) {
      sessionsDb.updateSessionIsArchived(latest.candidateSessionId, true);
      dependencies.announceSessionRemoved(latest.candidateSessionId, record.projectId || null);
    }
    residentRotationDb.updateHandoff(record.taskId, { status: 'unknown', error: reason });
    recordRotationError(record, reason);
    commitRotationFailure(record, reason);
  }

  async function waitForRotationAcceptance(
    accepted: Promise<void>,
    settled: Promise<{ started: boolean; error: string | null; deliveryUnknown?: boolean }>,
    timeoutMs: number,
  ): Promise<
    | { kind: 'accepted' }
    | { kind: 'failed'; error: string }
    | { kind: 'timeout' }
  > {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const timeout = new Promise<{ kind: 'timeout' }>((resolve) => {
      timer = setTimeout(() => resolve({ kind: 'timeout' }), timeoutMs);
      timer.unref?.();
    });
    try {
      return await Promise.race([
        accepted.then(() => ({ kind: 'accepted' as const })),
        settled.then((result) => (
          result.started
            ? { kind: 'accepted' as const }
            : { kind: 'failed' as const, error: result.error ?? 'The rotation turn could not start.' }
        )),
        timeout,
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async function waitForCandidateNativeId(
    sessionId: string,
    timeoutMs: number,
  ): Promise<string | null> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() <= deadline) {
      const session = sessionsDb.getSessionById(sessionId);
      if (session?.provider_session_id) return session.provider_session_id;
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, ROTATION_PROOF_POLL_MS);
        timer.unref?.();
      });
    }
    return null;
  }

  /**
   * Commits one terminal episode. `terminal.id` is stable for the execution, so
   * a repeated delivery cannot create a second run in the plugin. The latest
   * terminal is kept independently of a later admission (only `stop_cause` is
   * cleared then), which is what lets an unread episode still be processed.
   */
  function commitTerminal(
    record: ResidentBindingRecord,
    cause: ResidentStopCause,
    options: {
      reason?: string | null;
      executionId?: string | null;
      /** Provider-reported failure independent of the cause (a completed run can fail). */
      failed?: boolean;
    } = {},
  ): ResidentBindingRecord {
    const executionId = options.executionId ?? record.executionId;
    const latestRun = chatRunRegistry.getSnapshot(record.sessionId);
    const run = latestRun?.dispatch.origin === 'control' ? null : latestRun;
    const failed = options.failed ?? Boolean(run?.hadError || run?.success === false);
    // A provider that reported an unsuccessful terminal is a failure even when
    // no earlier `error` event arrived; an aborted run stays a silent stop.
    const effectiveCause: ResidentStopCause = cause === 'completed' && failed ? 'failed' : cause;
    const terminal: ResidentTerminal = {
      id: `${record.taskId}:${executionId ?? 'unstarted'}`,
      taskId: record.taskId,
      sessionId: record.sessionId,
      executionId: executionId ?? '',
      status: terminalStatus(effectiveCause, failed),
      cause: effectiveCause,
      alert: causeAlerts(effectiveCause),
      endedAt: new Date().toISOString(),
      reason: options.reason
        ?? (failed
          ? run?.errorText ?? (typeof run?.exitCode === 'number'
            ? `The provider exited with code ${run.exitCode}.`
            : null)
          : null),
      usage: null,
    };
    const updated = residentBindingsDb.update(record.taskId, {
      status: 'stopped',
      stopCause: effectiveCause,
      terminal,
      executionId,
    })!;
    // The settlement is committed before the handoff wait is released.
    workerHandoffWait.delete(record.taskId);
    logSystem(
      record.sessionId,
      terminal.reason
        ? `运行结束：${effectiveCause}（${terminal.status}）：${terminal.reason}`
        : `运行结束：${effectiveCause}（${terminal.status}）`,
      effectiveCause,
      terminal.status,
    );
    dependencies.emitEvent({
      channel: 'cloudcli-scheduler-resident',
      kind: 'event',
      event: 'terminal',
      value: terminal,
    });
    emitChanged([record.taskId]);
    return updated;
  }

  /**
   * A run was admitted for a bound session. Keep the binding's execution id and
   * dispatch snapshot aligned with the real turn; a new admission clears the
   * stop cause but never the unprocessed latest terminal.
   */
  function trackRunStarted(run: ChatRunSnapshot & { sessionId: string }): void {
    if (run.dispatch.origin === 'control') return;
    // A run in a retired generation is explicit reuse, not mere history viewing.
    if (residentRotationDb.markHistoryReused(run.sessionId)) {
      dependencies.announceSession(run.sessionId);
    }
    const candidateHandoff = residentRotationDb.getHandoffByCandidateSession(run.sessionId);
    if (candidateHandoff) {
      residentRotationDb.updateHandoff(candidateHandoff.taskId, {
        candidateExecutionId: run.executionId,
      });
      return;
    }
    const record = residentBindingsDb.getBySessionId(run.sessionId);
    if (!record) return;
    const settings = sessionRuntimeDb.get(run.sessionId);
    // Every real run in the bound session is tracked, whoever asked for it: the
    // user continues the same conversation from the foreground, so a new turn
    // must show as running and be able to recover after a restart. A disabled
    // task still records truth, it just never resumes or alerts on its own.
    residentBindingsDb.update(record.taskId, {
      status: 'running',
      executionId: run.executionId,
      stopCause: null,
      permissionMode: run.dispatch.permissionMode,
      sandboxMode: run.dispatch.sandboxMode,
      model: run.dispatch.model,
      effort: run.dispatch.effort,
      runtime: run.dispatch.runtimeMode,
      cwd: run.dispatch.cwd ?? record.cwd ?? sessionsDb.getSessionById(run.sessionId)?.project_path ?? null,
      mode: settings.mode,
      modelProvider: settings.modelSelection?.modelProvider ?? record.modelProvider ?? null,
    });
    const handoff = residentRotationDb.getHandoff(record.taskId);
    if (handoff && handoff.executionId !== run.executionId) {
      void cancelRotationHandoff(record.taskId, { stopCandidate: true });
    }
    // An ordinary new turn — the Worker wake included — supersedes the handoff wait;
    // a control turn never reaches here, which is what keeps that episode open.
    workerHandoffWait.delete(record.taskId);
    // After the binding update: the entry belongs to THIS execution, never the previous one.
    logSystem(run.sessionId, '运行开始', 'running', 'run');
    emitChanged([record.taskId]);
  }

  /** Whether the session currently has an active provider run the host must not interrupt. */
  function hasActiveRun(sessionId: string): boolean {
    if (chatRunRegistry.isProcessing(sessionId)) return true;
    const state = runtime.getState?.('codex', sessionId);
    const goalActive = state?.goal?.status === 'active';
    return Boolean(goalActive || ['starting', 'stopping', 'stopFailed'].includes(state?.phase ?? ''));
  }

  /**
   * Releases the persisted Codex queue hold. `queue_held` is stored per session
   * for both configured runtimes (`app-server` and `sdk`, the existing Codex
   * exec adapter) and is what the queue dispatcher reads, so release it for
   * whichever runtime the session actually uses.
   */
  function releaseCodexQueueHold(sessionId: string): void {
    sessionRuntimeDb.update(sessionId, { queueHeld: false });
  }

  /** Stops a running binding silently; the caller owns whether the cause is user/disabled/deleted. */
  async function stopBinding(
    record: ResidentBindingRecord,
    cause: ResidentStopCause,
  ): Promise<ResidentBindingRecord> {
    // A candidate may have started while the old turn was ending. Stopping or
    // disabling the task must stop that hidden candidate too, never leave it
    // running after the binding is marked stopped.
    const handoff = residentRotationDb.getHandoff(record.taskId);
    const rotating = rotationInFlight.has(record.taskId) || Boolean(handoff);
    if (handoff) {
      if (!(await cancelRotationHandoff(record.taskId, { stopCandidate: true }))) {
        throw new AppError('The rotation candidate did not confirm its stop.', {
          code: 'stop_failed',
          statusCode: 409,
        });
      }
    }
    if (
      rotating
      && (record.status === 'running' || record.status === 'stopping')
      && !hasActiveRun(record.sessionId)
    ) {
      return commitTerminal(record, cause, { failed: false });
    }
    // The database can say `stopped` while the user is chatting in the original
    // session; a stop must still reach that real run. Without an actual run (and
    // without an open binding episode) there is nothing to stop.
    const provider = record.provider as LLMProvider;
    if (
      record.status !== 'running'
      && record.status !== 'stopping'
      && !hasActiveRun(record.sessionId)
    ) {
      return record;
    }
    // A retired provider has no adapter in this build to abort. Close the stored
    // episode locally so the binding reads as stopped instead of a failed stop;
    // no provider call and no alert is produced.
    if (!isSupportedResidentProvider(provider)) {
      return commitTerminal(record, cause, { failed: false });
    }
    // The cause is persisted before the abort: an abort that completes quickly
    // must never be reported as a natural completion or an error.
    residentBindingsDb.update(record.taskId, { status: 'stopping', stopCause: cause });
    // A deliberate stop must keep holding for the configured Codex runtime, so
    // a pending queue cannot immediately run again while the run winds down.
    if (provider === 'codex') {
      sessionRuntimeDb.update(record.sessionId, { queueHeld: true });
    }
    const stopped = await runtime.abort(provider, record.sessionId).catch(() => false);
    if (!stopped) {
      residentBindingsDb.update(record.taskId, { status: 'running', stopCause: null });
      throw new AppError('The resident run did not confirm its stop.', {
        code: 'stop_failed',
        statusCode: 409,
      });
    }
    chatRunRegistry.completeRun(record.sessionId, { exitCode: 0, aborted: true });
    const current = residentBindingsDb.getByTaskId(record.taskId)!;
    // The terminal complete above already committed this episode through the
    // abort listener; only commit here when it did not (no live registry run).
    if (current.status === 'stopped' && current.terminal?.cause === cause) {
      return current;
    }
    return commitTerminal(current, cause, { failed: false });
  }

  function adopt(payload: Record<string, unknown>): ResidentBindingView {
    const taskId = readString(payload, 'taskId');
    const sessionId = readString(payload, 'sessionId');
    if (residentBindingsDb.getByTaskId(taskId) || residentBindingsDb.getBySessionId(sessionId)) {
      throw new AppError('This session already has a resident task.', {
        code: 'already_resident',
        statusCode: 409,
      });
    }
    const session = sessionsDb.getSessionById(sessionId);
    if (!session) {
      throw new AppError('The session no longer exists.', { code: 'session_unavailable', statusCode: 404 });
    }
    const provider = session.provider as LLMProvider;
    if (!isSupportedResidentProvider(provider)) {
      throw new AppError('Only Codex (app-server or exec) sessions can be resident.', {
        code: 'unsupported_provider',
        statusCode: 400,
      });
    }
    if (!session.provider_session_id) {
      throw new AppError('The session has no native id yet.', { code: 'session_unavailable', statusCode: 409 });
    }
    const run = chatRunRegistry.getSnapshot(sessionId);
    if ((run?.status === 'running' && run.dispatch.origin === 'control') || !hasActiveRun(sessionId)) {
      throw new AppError('Only a running session can become resident.', {
        code: 'not_running',
        statusCode: 409,
      });
    }

    const project = session.project_path ? projectsDb.getProjectPath(session.project_path) : null;
    const settings = provider === 'codex' ? sessionRuntimeDb.get(sessionId) : null;
    const runtimeMode = run?.dispatch.runtimeMode ?? settings?.runtime ?? null;
    const stageLogReady = rotationStageLogAvailable(sessionId, runtimeMode, true);
    const record = residentBindingsDb.insert({
      taskId,
      sessionId,
      projectId: project?.project_id ?? '',
      // The original session title is the name; the plugin never invents one.
      name: session.custom_name?.trim()
        || path.basename(session.project_path ?? '') || sessionId,
      provider,
      providerSessionId: session.provider_session_id,
      enabled: true,
      visible: true,
      status: run?.status === 'running' ? 'running' : 'idle',
      executionId: run?.executionId ?? null,
      stopCause: null,
      terminal: null,
      permissionMode: run?.dispatch.permissionMode ?? null,
      sandboxMode: run?.dispatch.sandboxMode ?? null,
      model: run?.dispatch.model ?? session.model,
      effort: run?.dispatch.effort ?? session.effort,
      runtime: runtimeMode,
      rotationEnabled: rotationSettings.enabled && stageLogReady,
      rotationCount: 0,
      rotationError: rotationSettings.enabled && !stageLogReady
        ? ROTATION_MCP_UNAVAILABLE
        : null,
      rotationMemory: null,
      rotationMemoryAt: null,
      generationStartedAt: new Date(run?.startedAt ?? now()).toISOString(),
      cwd: run?.dispatch.cwd ?? session.project_path ?? null,
      mode: settings?.mode ?? null,
      modelProvider: settings?.modelSelection?.modelProvider ?? null,
    });
    logSystem(sessionId, '已设为常驻任务', 'adopted', 'adopt');
    emitChanged([taskId]);
    // Publish the new projection so every sidebar stops offering adoption now.
    dependencies.announceSession(sessionId);
    return toView(record);
  }

  function status(payload: Record<string, unknown>): { bindings: ResidentBindingView[] } {
    const taskId = typeof payload.taskId === 'string' && payload.taskId.trim()
      ? payload.taskId
      : null;
    if (taskId) {
      return { bindings: [toView(requireBinding(taskId))] };
    }
    return { bindings: residentBindingsDb.list().map(toView) };
  }

  async function setEnabled(payload: Record<string, unknown>): Promise<{ binding: ResidentBindingView }> {
    const taskId = readString(payload, 'taskId');
    const enabled = readBoolean(payload, 'enabled');
    let record = requireBinding(taskId);
    if (!enabled) {
      // Disabling a running task stops it silently; the cause is recorded as
      // `disabled`, so the episode never alerts and the binding stays protected.
      if (record.status === 'running' || record.status === 'stopping') {
        await stopBinding(record, 'disabled');
      } else if (residentRotationDb.getHandoff(taskId)) {
        if (!(await cancelRotationHandoff(taskId, { stopCandidate: true }))) {
          throw new AppError('The rotation candidate did not confirm its stop.', {
            code: 'stop_failed',
            statusCode: 409,
          });
        }
      } else {
        emitChanged([taskId]);
      }
      record = residentBindingsDb.update(taskId, { enabled: false })!;
      return { binding: toView(record) };
    }
    // Re-enabling a binding whose provider was retired is refused explicitly: no
    // dispatch entry in this build can serve it, and the flag must not imply one.
    if (!isSupportedResidentProvider(record.provider)) {
      throw retiredProviderError();
    }
    record = residentBindingsDb.update(taskId, { enabled: true })!;
    // Re-enabling a stopped task resumes the original native session exactly
    // once; an active one is reported as-is and never fed a second input.
    if (record.status === 'stopped' || record.status === 'idle') {
      await resume(record);
      record = residentBindingsDb.getByTaskId(taskId)!;
    }
    return { binding: toView(record) };
  }

  function setVisible(payload: Record<string, unknown>): { binding: ResidentBindingView } {
    const taskId = readString(payload, 'taskId');
    const visible = readBoolean(payload, 'visible');
    const record = residentBindingsDb.update(taskId, { visible })!;
    if (visible) {
      // Showing a resident session performs the existing restore operation when
      // its row was archived; visibility itself never borrows isArchived.
      const session = sessionsDb.getSessionById(record.sessionId);
      if (session?.isArchived) {
        sessionsDb.updateSessionIsArchived(record.sessionId, false);
      }
      dependencies.announceSession(record.sessionId);
    } else {
      // The binding hides the row; the sidebar drops it and its counts now,
      // while lookup by id and deletion protection stay untouched.
      dependencies.announceSessionRemoved(record.sessionId, record.projectId || null);
    }
    emitChanged([taskId]);
    return { binding: toView(record) };
  }

  async function stop(payload: Record<string, unknown>): Promise<{ binding: ResidentBindingView }> {
    const record = requireBinding(readString(payload, 'taskId'));
    const stopped = await stopBinding(record, 'user_stopped');
    return { binding: toView(stopped) };
  }

  /**
   * Reads the session's current dispatch settings so rotation and resume never
   * reuse a stale binding snapshot after the user tightened or changed them.
   * The binding is only the fallback for fields the session row cannot supply;
   * runtime and mode use the runtime settings' own deployment defaults.
   */
  function currentBindingSelection(record: ResidentBindingRecord) {
    const session = sessionsDb.getSessionById(record.sessionId);
    const settings = sessionRuntimeDb.get(record.sessionId);
    return {
      permissionMode: session?.permission_mode ?? record.permissionMode ?? null,
      model: session?.model ?? record.model ?? null,
      effort: session?.effort ?? record.effort ?? null,
      runtime: settings.runtime,
      mode: settings.mode,
      modelProvider: settings.modelSelection?.modelProvider ?? record.modelProvider ?? null,
      cwd: record.cwd ?? session?.project_path ?? null,
    };
  }

  /** Sends one trusted continue turn in the original native session, then releases the held queue. */
  async function resume(record: ResidentBindingRecord): Promise<ResidentContinueResult> {
    // A retired provider cannot be continued here; report it instead of asking a
    // runtime that no longer exists for a turn.
    if (!isSupportedResidentProvider(record.provider)) {
      throw retiredProviderError();
    }
    if (!record.enabled) {
      return { accepted: false, executionId: null, reason: 'disabled' };
    }
    if (
      record.status === 'running'
      || record.status === 'stopping'
      || hasActiveRun(record.sessionId)
    ) {
      return { accepted: false, executionId: null, reason: 'already_running' };
    }
    const selection = currentBindingSelection(record);
    const admission = dependencies.continueTurn({
      sessionId: record.sessionId,
      // Resume with the session's current settings; the binding snapshot is
      // only a fallback for fields the session row does not carry.
      permissionMode: selection.permissionMode,
      model: selection.model,
      effort: selection.effort,
    });
    if (!admission.accepted) {
      if (admission.reason === 'already_running') {
        return { accepted: false, executionId: null, reason: 'already_running' };
      }
      throw new AppError(admission.error, { code: 'continue_failed', statusCode: 409 });
    }
    // The admission is answered immediately, but the dispatch promise still owns
    // the real outcome. If it never starts, the episode is a failure (and alerts
    // for a recovery); if it started, the settled/abort chain closes it once.
    const executionId = admission.executionId;
    void admission.settled
      .then((result) => {
        if (result.started) return;
        const current = residentBindingsDb.getByTaskId(record.taskId);
        if (!current || current.executionId !== executionId) return;
        commitTerminal(current, 'failed', {
          reason: result.error ?? 'The resident turn could not start.',
          executionId,
        });
      })
      .catch((error: unknown) => {
        const current = residentBindingsDb.getByTaskId(record.taskId);
        if (!current || current.executionId !== executionId) return;
        commitTerminal(current, 'failed', {
          reason: error instanceof Error ? error.message : String(error),
          executionId,
        });
      });
    residentBindingsDb.update(record.taskId, {
      status: 'running',
      executionId: admission.executionId,
      stopCause: null,
    });
    logSystem(record.sessionId, '继续运行已接纳', 'running', 'continue');
    // Admitted first, so a queued turn can never overtake the continue input;
    // the queue keeps its own order behind this run.
    releaseCodexQueueHold(record.sessionId);
    dependencies.requestQueueDispatch(record.sessionId);
    emitChanged([record.taskId]);
    return { accepted: true, executionId: admission.executionId, reason: null };
  }

  async function continueTask(payload: Record<string, unknown>): Promise<{
    result: ResidentContinueResult;
    binding: ResidentBindingView;
  }> {
    const record = requireBinding(readString(payload, 'taskId'));
    const result = await resume(record);
    return { result, binding: toView(residentBindingsDb.getByTaskId(record.taskId)!) };
  }

  function rotationDetail(payload: Record<string, unknown>): ResidentRotationDetail {
    const record = requireBinding(readString(payload, 'taskId'));
    return {
      memory: record.rotationMemory ?? '',
      history: residentRotationDb.listHistoryForTask(record.taskId).map((row) => ({
        sessionId: row.sessionId,
        rotatedAt: row.rotatedAt,
        sizeBytes: row.sizeBytes,
        original: row.original,
      })),
    };
  }

  async function configureRotation(payload: Record<string, unknown>): Promise<{ configured: true }> {
    const settings = readRotationSettings(payload);
    rotationSettings = settings;
    rotationPolicySynced = true;
    if (!settings.enabled) {
      let failed = false;
      for (const handoff of residentRotationDb.listHandoffs()) {
        if (!(await cancelRotationHandoff(handoff.taskId, { stopCandidate: true }))) {
          failed = true;
        }
      }
      if (failed) {
        throw new AppError('A rotation candidate did not confirm its stop.', {
          code: 'stop_failed',
          statusCode: 409,
        });
      }
    }
    return { configured: true };
  }

  async function setRotation(payload: Record<string, unknown>): Promise<{ binding: ResidentBindingView }> {
    const taskId = readString(payload, 'taskId');
    const enabled = readBoolean(payload, 'enabled');
    const existing = requireBinding(taskId);
    if (enabled && !isSupportedResidentProvider(existing.provider)) {
      throw retiredProviderError();
    }
    if (enabled && rotationSettings.enabled) {
      const mode = existing.runtime ?? sessionRuntimeDb.get(existing.sessionId).runtime;
      const active = existing.status === 'running'
        || existing.status === 'stopping'
        || hasActiveRun(existing.sessionId);
      if (active && !rotationStageLogAvailable(existing.sessionId, mode)) {
        residentBindingsDb.update(taskId, {
          rotationEnabled: false,
          rotationError: ROTATION_MCP_UNAVAILABLE,
        });
        emitChanged([taskId]);
        throw new AppError(ROTATION_MCP_UNAVAILABLE, {
          code: 'rotation_mcp_unavailable',
          statusCode: 409,
        });
      }
    }
    if (!enabled && residentRotationDb.getHandoff(taskId)) {
      if (!(await cancelRotationHandoff(taskId, { stopCandidate: true }))) {
        throw new AppError('The rotation candidate did not confirm its stop.', {
          code: 'stop_failed',
          statusCode: 409,
        });
      }
    }
    const record = residentBindingsDb.update(taskId, {
      rotationEnabled: enabled,
      rotationError: null,
    })!;
    emitChanged([taskId]);
    return { binding: toView(record) };
  }

  function handleRotationStageLog(
    sessionId: string,
    input: StageLogInput,
  ): Record<string, unknown> | null {
    const record = residentBindingsDb.getBySessionId(sessionId);
    if (!record) return null;
    const handoff = residentRotationDb.getHandoff(record.taskId);
    if (!handoffMatches(record, handoff)) return null;
    if (
      handoff!.status === 'requested'
      || handoff!.status === 'timed_out'
      || handoff!.status === 'memory_received'
    ) {
      const fields = readRotationMemory(input);
      if (fields) {
        const memory = JSON.stringify(fields, null, 2);
        const maxBytes = rotationSettings.memoryKB * 1024;
        if (Buffer.byteLength(memory, 'utf8') > maxBytes) {
          return {
            pending: true,
            accepted: false,
            error: `交接记忆超过 ${rotationSettings.memoryKB} KB，请缩减后重新提交。`,
            maxMemoryKB: rotationSettings.memoryKB,
            instruction: rotationInstruction(rotationSettings.memoryKB),
          };
        }
        residentRotationDb.updateHandoff(record.taskId, {
          status: 'memory_received',
          memory,
          error: null,
        });
        residentBindingsDb.update(record.taskId, { rotationError: null });
        logSystem(sessionId, '已接收轮换交接记忆', 'rotation_memory', 'rotation');
        emitChanged([record.taskId]);
        return {
          pending: false,
          accepted: true,
          instruction: '交接记忆已接收，请结束当前轮次。',
        };
      }
      if (handoff!.status !== 'memory_received') {
        return {
          pending: true,
          status: handoff!.status,
          maxMemoryKB: rotationSettings.memoryKB,
          instruction: rotationInstruction(rotationSettings.memoryKB),
        };
      }
    }
    if (handoff!.status === 'memory_received') {
      return {
        pending: false,
        accepted: true,
        instruction: '交接记忆已接收，请结束当前轮次。',
      };
    }
    return {
      pending: false,
      status: handoff!.status,
      instruction: '轮换已进入切换阶段，请勿重复提交。',
    };
  }

  /**
   * Completes one rotation after the old turn has genuinely settled. The old
   * run is never interrupted; the candidate starts in a fresh app session,
   * proves native input acceptance and a persisted native id, and only then
   * replaces both binding ids in one transaction.
   */
  async function rotateAfterSettle(
    record: ResidentBindingRecord,
    handoff: ResidentRotationHandoffRecord,
  ): Promise<string | null> {
    const taskId = record.taskId;
    const memory = handoff.memory;
    const oldSession = sessionsDb.getSessionById(record.sessionId);
    const projectPath = oldSession?.project_path ?? '';
    const candidateName = oldSession?.custom_name?.trim() || record.name;
    const candidateSessionId = randomUUID();

    if (!memory || !rotationAllowed(record) || !handoffMatches(record, handoff) || !dependencies.startRotationTurn) {
      const reason = !dependencies.startRotationTurn
        ? '轮换入口不可用，已保留原绑定。'
        : '轮换条件已变化，已保留原绑定。';
      residentRotationDb.deleteHandoff(taskId);
      commitRotationFailure(record, reason);
      return null;
    }

    try {
      sessionsDb.createAppSession(candidateSessionId, record.provider, projectPath, candidateName);
      const selection = currentBindingSelection(record);
      const {
        runtime: runtimeMode,
        mode,
        model,
        effort,
        permissionMode,
        modelProvider,
      } = selection;
      const candidateCwd = selection.cwd ?? projectPath ?? null;
      if (model) sessionsDb.setSessionModel(candidateSessionId, model);
      if (effort) sessionsDb.setSessionEffort(candidateSessionId, effort);
      if (permissionMode) sessionsDb.setSessionPermissionMode(candidateSessionId, permissionMode);
      sessionRuntimeDb.update(candidateSessionId, {
        runtime: runtimeMode,
        mode,
        queueHeld: false,
        ...(modelProvider ? { modelSelection: { modelProvider, model } } : {}),
      });

      // Persist the candidate before starting its run: visibility queries and
      // the run-start listener both need to recognize it as hidden work.
      residentRotationDb.updateHandoff(taskId, {
        status: 'candidate_starting',
        candidateSessionId,
        candidateExecutionId: null,
        error: null,
      });

      let resolveAccepted: (() => void) | null = null;
      const acceptedPromise = new Promise<void>((resolve) => { resolveAccepted = resolve; });
      const admission = dependencies.startRotationTurn({
        sessionId: candidateSessionId,
        userId: null,
        content: rotationContinuationPrompt(memory),
        options: {
          ...(permissionMode ? { permissionMode } : {}),
          ...(model ? { model } : {}),
          ...(effort ? { effort } : {}),
          cwd: candidateCwd ?? undefined,
          projectPath: projectPath || undefined,
        },
        onInputAccepted: () => {
          resolveAccepted?.();
        },
      });
      if (!admission.accepted) {
        await cancelRotationHandoff(taskId, { stopCandidate: true });
        commitRotationFailure(record, admission.error);
        return null;
      }
      residentRotationDb.updateHandoff(taskId, {
        candidateExecutionId: admission.executionId,
      });

      const timeoutMs = dependencies.rotationHandoffTimeoutMs ?? DEFAULT_ROTATION_HANDOFF_TIMEOUT_MS;
      const outcome = await waitForRotationAcceptance(acceptedPromise, admission.settled, timeoutMs);
      if (outcome.kind !== 'accepted') {
        if (outcome.kind === 'timeout') {
          const reason = '轮换候选启动结果不明；已保留原绑定并停止重派。';
          await markRotationUnknown(record, reason);
          return null;
        }
        await cancelRotationHandoff(taskId, { stopCandidate: true });
        commitRotationFailure(record, outcome.error);
        return null;
      }

      const proofTimeout = dependencies.rotationProofTimeoutMs ?? DEFAULT_ROTATION_PROOF_TIMEOUT_MS;
      const nativeId = await waitForCandidateNativeId(candidateSessionId, proofTimeout);
      if (!nativeId) {
        const reason = '轮换候选未确认原生会话 id；已保留原绑定并停止重派。';
        await markRotationUnknown(record, reason);
        return null;
      }

      const oldSizeBytes = await sessionSizeBytes(record.sessionId);
      const current = residentBindingsDb.getByTaskId(taskId);
      const latestHandoff = residentRotationDb.getHandoff(taskId);
      if (
        !current
        || !latestHandoff
        || !handoffMatches(current, latestHandoff)
        || latestHandoff.candidateSessionId !== candidateSessionId
        || latestHandoff.candidateExecutionId !== admission.executionId
        || !rotationAllowed(current)
        || current.status !== 'running'
      ) {
        const cancelled = await cancelRotationHandoff(taskId, { stopCandidate: true });
        if (
          current?.status === 'running'
          && !current.stopCause
          && current.executionId === handoff.executionId
          && !chatRunRegistry.isProcessing(current.sessionId)
        ) {
          commitRotationFailure(
            current,
            cancelled
              ? '轮换切换时条件已变化；已保留原绑定。'
              : '轮换候选未能确认停止；候选保留并继续隐藏。',
          );
        }
        return null;
      }

      const rotatedAt = new Date(now()).toISOString();
      const updated = residentBindingsDb.completeRotation({
        taskId,
        expected: {
          sessionId: current.sessionId,
          providerSessionId: current.providerSessionId,
          executionId: current.executionId,
          generation: generationOf(current),
        },
        next: {
          sessionId: candidateSessionId,
          providerSessionId: nativeId,
          executionId: admission.executionId,
        },
        memory,
        rotatedAt,
        oldSizeBytes,
        original: generationOf(current) === 0,
        snapshot: {
          permissionMode,
          model,
          effort,
          runtime: runtimeMode,
          mode,
          modelProvider,
          cwd: candidateCwd,
        },
      });
      if (!updated) {
        const cancelled = await cancelRotationHandoff(taskId, { stopCandidate: true });
        commitRotationFailure(
          current,
          cancelled
            ? '轮换切换时绑定已变化；已保留原绑定。'
            : '轮换候选未能确认停止；候选保留并继续隐藏。',
        );
        return null;
      }

      if (current.visible) {
        dependencies.announceSessionRemoved(current.sessionId, current.projectId || null);
      }
      if (updated.visible) {
        dependencies.announceSession(updated.sessionId);
      }
      logSystem(updated.sessionId, '常驻任务已轮换到新会话', 'rotated', 'rotation');
      emitChanged([taskId]);
      return candidateSessionId;
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      const cancelled = await cancelRotationHandoff(taskId, { stopCandidate: true });
      commitRotationFailure(
        record,
        cancelled
          ? `轮换失败：${reason}`
          : '轮换候选未能确认停止；候选保留并继续隐藏。',
      );
      return null;
    }
  }

  async function checkRotationTimeouts(): Promise<void> {
    const timeoutMs = dependencies.rotationHandoffTimeoutMs ?? DEFAULT_ROTATION_HANDOFF_TIMEOUT_MS;
    for (const handoff of residentRotationDb.listHandoffs()) {
      if (handoff.status !== 'requested' && handoff.status !== 'memory_received') continue;
      const requestedAt = Date.parse(handoff.requestedAt);
      if (!Number.isFinite(requestedAt) || now() - requestedAt < timeoutMs) continue;
      const reason = '轮换交接超时，当前运行保留且不会强制中断。';
      residentRotationDb.updateHandoff(handoff.taskId, { status: 'timed_out', error: reason });
      const record = residentBindingsDb.getByTaskId(handoff.taskId);
      if (record) recordRotationError(record, reason);
    }
  }

  async function scanActiveRotations(): Promise<void> {
    const maxSizeBytes = rotationSettings.maxSizeMB * 1024 * 1024;
    const maxAgeMs = rotationSettings.maxAgeHours > 0
      ? rotationSettings.maxAgeHours * 3_600_000
      : null;
    for (const record of residentBindingsDb.list()) {
      if (suspended || rotationInFlight.has(record.taskId)) continue;
      if (!rotationAllowed(record) || record.status !== 'running') continue;
      if (!chatRunRegistry.isProcessing(record.sessionId)) continue;
      if (hasOwedWork(record)) continue;
      const existing = residentRotationDb.getHandoff(record.taskId);
      if (existing) {
        if (handoffMatches(record, existing)) continue;
        await cancelRotationHandoff(record.taskId, { stopCandidate: true });
        continue;
      }
      const sizeBytes = await sessionSizeBytes(record.sessionId);
      const current = residentBindingsDb.getByTaskId(record.taskId);
      if (
        !current
        || !rotationAllowed(current)
        || current.status !== 'running'
        || !chatRunRegistry.isProcessing(current.sessionId)
        || hasOwedWork(current)
        || residentRotationDb.getHandoff(current.taskId)
      ) {
        continue;
      }
      const ageMs = Math.max(0, now() - generationStartedAt(current));
      const ageReached = maxAgeMs !== null && ageMs >= maxAgeMs;
      if (sizeBytes < maxSizeBytes && !ageReached) continue;
      const mode = current.runtime ?? sessionRuntimeDb.get(current.sessionId).runtime;
      if (mode === 'app-server' && !rotationStageLogAvailable(current.sessionId, mode)) {
        if (current.rotationEnabled || current.rotationError !== ROTATION_MCP_UNAVAILABLE) {
          residentBindingsDb.update(current.taskId, {
            rotationEnabled: false,
            rotationError: ROTATION_MCP_UNAVAILABLE,
          });
          logSystem(current.sessionId, ROTATION_MCP_UNAVAILABLE, 'rotation_unavailable', 'rotation');
          emitChanged([current.taskId]);
        }
        continue;
      }
      const snapshot = chatRunRegistry.getSnapshot(current.sessionId);
      const executionId = snapshot?.executionId ?? current.executionId;
      if (!executionId) continue;

      residentRotationDb.createHandoff({
        taskId: current.taskId,
        generation: generationOf(current),
        sessionId: current.sessionId,
        providerSessionId: current.providerSessionId,
        executionId,
        requestedAt: new Date(now()).toISOString(),
      });
      logSystem(
        current.sessionId,
        `达到轮换阈值（${sizeBytes} 字节 / ${Math.floor(ageMs / 60_000)} 分钟），已请求交接记忆`,
        'rotation_requested',
        'rotation',
      );
      emitChanged([current.taskId]);

      const session = sessionsDb.getSessionById(current.sessionId);
      const state = runtime.getState?.('codex', current.sessionId);
      const run = chatRunRegistry.getRun(current.sessionId);
      if (
        mode === 'app-server'
        && state?.turnId
        && run?.writer
        && runtime.control
      ) {
        void runtime.control(
          'codex',
          current.sessionId,
          {
            action: 'steer',
            expectedTurnId: state.turnId,
            requestId: randomUUID(),
            content: rotationInstruction(rotationSettings.memoryKB),
            attachments: [],
          },
          {
            sessionId: current.sessionId,
            cwd: current.cwd ?? session?.project_path ?? undefined,
            projectPath: session?.project_path ?? undefined,
          },
          run.writer,
        ).catch((error: unknown) => {
          logSystem(
            current.sessionId,
            `轮换 steer 未送达：${error instanceof Error ? error.message : String(error)}`,
            'rotation_steer_failed',
            'rotation',
          );
        });
      }
    }
  }

  let maintenanceInFlight: Promise<void> | null = null;
  async function runRotationMaintenance(): Promise<void> {
    if (
      suspended
      || !dependencies.isPluginEnabled()
      || !rotationPolicySynced
    ) {
      return;
    }
    if (maintenanceInFlight) return maintenanceInFlight;
    maintenanceInFlight = (async () => {
      if (!rotationSettings.enabled) {
        for (const handoff of residentRotationDb.listHandoffs()) {
          await cancelRotationHandoff(handoff.taskId, { stopCandidate: true });
        }
        return;
      }
      await checkRotationTimeouts();
      await scanActiveRotations();
      await cleanupRotationHistory({
        settings: rotationSettings,
        now,
        runtime,
        deleteCodexThread: dependencies.deleteCodexThread,
        invalidateSessionHistory: dependencies.invalidateSessionHistory,
      });
    })().finally(() => { maintenanceInFlight = null; });
    return maintenanceInFlight;
  }

  async function remove(payload: Record<string, unknown>): Promise<{ removed: true; sessionId: string }> {
    const record = requireBinding(readString(payload, 'taskId'));
    if (
      record.status === 'running'
      || record.status === 'stopping'
      || rotationInFlight.has(record.taskId)
      || chatRunRegistry.isProcessing(record.sessionId)
    ) {
      throw new AppError('Stop the resident task before removing it.', {
        code: 'active_execution',
        statusCode: 409,
      });
    }
    if (residentRotationDb.getHandoff(record.taskId)) {
      if (!(await cancelRotationHandoff(record.taskId, { stopCandidate: true }))) {
        throw new AppError('The rotation candidate did not confirm its stop.', {
          code: 'stop_failed',
          statusCode: 409,
        });
      }
    }
    const history = residentRotationDb.listHistoryForTask(record.taskId);
    residentRotationDb.removeHistoryByTask(record.taskId);
    for (const row of history) {
      const ownedElsewhere = residentBindingsDb.isSessionProtected(row.sessionId)
        || residentBindingsDb.isProviderSessionProtected('codex', row.providerSessionId)
        || scheduledTaskSessionsDb.isSessionProtected(row.sessionId)
        || scheduledTaskSessionsDb.isProviderSessionProtected('codex', row.providerSessionId);
      if (row.original || row.reused || ownedElsewhere) {
        dependencies.announceSession(row.sessionId);
      } else {
        sessionsDb.updateSessionIsArchived(row.sessionId, true);
        dependencies.announceSessionRemoved(row.sessionId, record.projectId || null);
      }
    }
    residentBindingsDb.remove(record.taskId);
    workerHandoffWait.delete(record.taskId);
    // The session is kept and becomes an ordinary visible session again.
    dependencies.announceSession(record.sessionId);
    emitChanged([record.taskId]);
    return { removed: true, sessionId: record.sessionId };
  }

  /**
   * Commits a stopped episode once the dispatcher proves the session settled.
   * A still-running run, an owed queued turn, a scheduled priority turn, or an
   * active goal/stop transition keeps the binding open; a plain turn completion
   * is only a candidate.
   */
  function onSessionSettled(sessionId: string): void {
    if (suspended) return;
    const record = residentBindingsDb.getBySessionId(sessionId);
    if (!record) return;
    if (record.status !== 'running' && record.status !== 'stopping') return;
    if (rotationInFlight.has(record.taskId)) return;
    if (chatRunRegistry.isProcessing(sessionId)) return;
    const latestRun = chatRunRegistry.getSnapshot(sessionId);
    const run = latestRun?.dispatch.origin === 'control' ? null : latestRun;
    // An explicit handoff ended the native turn only so its Worker could continue: the episode
    // is still running and the Worker's notification starts the ordinary settling turn. The wait
    // is host state, because a control run (manual compaction) replaced the snapshot without it.
    if (isHoldingWorkerHandoff(record)) return;
    // A deferred Worker wake-up never started a native turn: it neither ends the
    // episode nor does it settle the session, so it is not a candidate at all.
    if (run?.deferred) return;
    // A foreground stop (chat.abort) is a deliberate user action even though it
    // reaches the host only as a terminal complete: report it silently. A
    // provider terminal that failed (`success: false`, non-zero exit or an
    // error event) is a failure even without a preceding error message.
    const failed = Boolean(run?.hadError || run?.success === false);
    const cause: ResidentStopCause = record.stopCause
      ?? (!record.enabled
        ? 'disabled'
        : run?.aborted
          ? 'user_stopped'
          : failed ? 'failed' : 'completed');

    const handoff = residentRotationDb.getHandoff(record.taskId);
    if (handoff) {
      const canRotate = !failed
        && cause === 'completed'
        && rotationAllowed(record)
        && handoffMatches(record, handoff);
      if (canRotate) {
        if (handoff.memory && (handoff.status === 'memory_received' || handoff.status === 'timed_out')) {
          rotationInFlight.add(record.taskId);
          let switchedSessionId: string | null = null;
          void rotateAfterSettle(record, handoff)
            .then((candidateSessionId) => {
              switchedSessionId = candidateSessionId;
            })
            .catch((error: unknown) => {
              const reason = error instanceof Error ? error.message : String(error);
              commitRotationFailure(record, `轮换失败：${reason}`);
            })
            .finally(() => {
              rotationInFlight.delete(record.taskId);
              const completedSnapshot = switchedSessionId
                ? chatRunRegistry.getSnapshot(switchedSessionId)
                : null;
              if (switchedSessionId && completedSnapshot?.status === 'completed') {
                queueMicrotask(() => settleCompletedRun(
                  switchedSessionId!,
                  completedSnapshot,
                  true,
                ));
              }
            });
          return;
        }
        if (handoff.candidateSessionId) {
          void cancelRotationHandoff(record.taskId, { stopCandidate: true });
        } else {
          residentRotationDb.deleteHandoff(record.taskId);
        }
        const reason = '轮换交接未提供结构化记忆，已保留原绑定。';
        residentBindingsDb.update(record.taskId, { rotationError: reason });
        commitTerminal(record, 'failed', { reason, failed: true });
        return;
      }
      // A stop, disable, policy change or stale generation cancels the
      // handoff; the ordinary terminal path below keeps its original meaning.
      if (handoff.candidateSessionId) {
        void cancelRotationHandoff(record.taskId, { stopCandidate: true });
      } else {
        residentRotationDb.deleteHandoff(record.taskId);
      }
    }
    commitTerminal(record, cause, { failed });
  }

  /**
   * Applies the completion listener's full terminal gate. Rotation candidates
   * can finish before their binding switch, so their completed snapshot is
   * replayed here once the new binding exists; idle candidates then settle
   * exactly like an ordinary resident run.
   */
  function settleCompletedRun(
    sessionId: string,
    snapshot: ChatRunSnapshot,
    settleWhenIdle = false,
  ): void {
    try {
      if (suspended || snapshot.dispatch.origin === 'control') return;
      const current = residentBindingsDb.getBySessionId(sessionId);
      if (!current || (current.status !== 'running' && current.status !== 'stopping')) return;
      if (settleWhenIdle && current.executionId !== snapshot.executionId) return;
      if (snapshot.deferred) return;
      if (snapshot.aborted) {
        void cancelRotationHandoff(current.taskId, { stopCandidate: true });
        commitTerminal(current, current.stopCause ?? 'user_stopped', { failed: false });
        return;
      }
      if (
        current.enabled
        && !current.stopCause
        && isWaitingForWorkerHandoff(snapshot)
      ) {
        void cancelRotationHandoff(current.taskId, { stopCandidate: true });
        workerHandoffWait.set(current.taskId, snapshot.executionId);
        return;
      }
      if (snapshot.goalActive || snapshot.stopping) {
        void cancelRotationHandoff(current.taskId, { stopCandidate: true });
        return;
      }
      const settings = sessionRuntimeDb.get(sessionId);
      const nativeState = runtime.getState?.('codex', sessionId);
      const held = Boolean(settings.queueHeld) || Boolean(nativeState?.queueHeld);
      if (!held) {
        if (
          settleWhenIdle
          && !runtime.hasBackgroundWork(sessionId)
          && !hasOwedWork(current)
        ) {
          onSessionSettled(sessionId);
        }
        return;
      }
      void cancelRotationHandoff(current.taskId, { stopCandidate: true });
      const failed = Boolean(snapshot.hadError || snapshot.success === false);
      commitTerminal(
        current,
        current.stopCause ?? (!current.enabled ? 'disabled' : failed ? 'failed' : 'completed'),
        { failed },
      );
    } catch (error) {
      console.error('[ProjectScheduler] Failed to settle a resident run', {
        sessionId,
        error: String(error),
      });
    }
  }

  /**
   * Settles the Worker handoff waits that a confirmed app-server stop left
   * without a native turn. The stop covers the whole Codex app-server process,
   * so every app-server binding waiting on a Worker handoff is affected, not
   * only the session that asked for the stop: the native turn died with the
   * process and can never report its own completion. The episode ends as a
   * silent user stop, which also keeps a restart from resuming it. Bindings in
   * another runtime, and bindings whose episode already ended, are untouched.
   *
   * Called by the composition root through the websocket chat dependency once
   * the provider confirms the stop; the queue hold alone is never a Stop.
   */
  function onAppServerStopped(): void {
    if (suspended) return;
    for (const taskId of [...workerHandoffWait.keys()]) {
      const record = residentBindingsDb.getByTaskId(taskId);
      if (!record || (record.status !== 'running' && record.status !== 'stopping')) {
        workerHandoffWait.delete(taskId);
        continue;
      }
      if (!isHoldingWorkerHandoff(record)) continue;
      if (sessionRuntimeDb.get(record.sessionId).runtime !== 'app-server') continue;
      commitTerminal(record, 'user_stopped', { failed: false });
    }
    for (const handoff of residentRotationDb.listHandoffs()) {
      const record = residentBindingsDb.getByTaskId(handoff.taskId);
      if (
        record?.runtime === 'app-server'
        || sessionRuntimeDb.get(handoff.sessionId).runtime === 'app-server'
      ) {
        abandonRotationHandoffSync(handoff.taskId);
      }
    }
  }

  /**
   * Captures the resident execution a foreground Stop targets, before the abort's round
   * trip. Returns null when the session has no open binding episode, so an ordinary
   * chat Stop costs the host nothing.
   *
   * Called by the chat handler through composition; the matching settle call follows
   * only after the provider confirms the stop.
   */
  function captureStopTarget(sessionId: string): ResidentStopTarget | null {
    const record = residentBindingsDb.getBySessionId(sessionId);
    if (!record || !record.executionId) return null;
    if (record.status !== 'running' && record.status !== 'stopping') return null;
    return { taskId: record.taskId, executionId: record.executionId };
  }

  /**
   * Settles the episode a confirmed foreground Stop was aimed at. It commits only
   * while the SAME binding execution is still waiting for a Worker handoff: a turn
   * admitted meanwhile has its own execution and a terminal already committed by the
   * ordinary completion path, so this cannot end that newer episode or repeat a
   * settlement. Until now the handoff wait kept the episode open and a restart would
   * have resumed it, even though the user asked for a stop.
   *
   * Called by the chat handler through composition; returns whether it settled.
   */
  function settleStopTarget(target: ResidentStopTarget): boolean {
    if (suspended) return false;
    const record = residentBindingsDb.getByTaskId(target.taskId);
    if (!record || record.executionId !== target.executionId) return false;
    if (record.status !== 'running' && record.status !== 'stopping') return false;
    if (workerHandoffWait.get(record.taskId) !== target.executionId) return false;
    void cancelRotationHandoff(record.taskId, { stopCandidate: true });
    commitTerminal(record, 'user_stopped', { failed: false });
    return true;
  }

  /**
   * Restarts recovery: only bindings that were running and enabled when the
   * host stopped are resumed, in their original native session. A binding that
   * ended, failed or was stopped/disabled is never revived, and an explicit
   * failure is reported as an alerting terminal instead of a new session. A
   * binding from a provider retired from this build is never resumed either: its
   * episode ends silently as `disabled` and stays removable.
   */
  async function recoverAfterRestart(): Promise<void> {
    if (recovered) return;
    recovered = true;
    // A candidate whose start result was never proven must not be followed by
    // blindly resuming the old generation. Keep the original binding, surface
    // the alert, and let an explicit user action decide what happens next.
    const blockedRotationTasks = new Map<string, string>();
    for (const handoff of residentRotationDb.listHandoffs()) {
      if (
        handoff.candidateSessionId
        || handoff.status === 'candidate_starting'
        || handoff.status === 'unknown'
      ) {
        const reason = '重启时轮换候选结果不明；已保留原绑定，不会继续旧代。';
        residentRotationDb.updateHandoff(handoff.taskId, { status: 'unknown', error: reason });
        blockedRotationTasks.set(handoff.taskId, reason);
      } else {
        // A request that never started a candidate died with the previous
        // process. Drop its stale memory and resume the normal generation.
        residentRotationDb.deleteHandoff(handoff.taskId);
      }
    }
    // A persisted `running` row belongs to the previous host process: there is no
    // live registry run for it here. Mark those rows stopped first so the normal
    // continue gate (which refuses an active binding) admits exactly one turn.
    // A retired provider can also leave `stopping` behind: its stop had no adapter
    // left to confirm it, and the host would otherwise skip a row it must clear.
    // A Codex `stopping` row keeps its existing behavior and is never touched here.
    const leftovers = residentBindingsDb.list().filter(
      (record) => record.status === 'running'
        || (record.status === 'stopping' && !isSupportedResidentProvider(record.provider)),
    );
    for (const leftover of leftovers) {
      residentBindingsDb.update(leftover.taskId, { status: 'stopped', stopCause: null });
    }
    // The plugin switch is independent of a task's `enabled`: with the plugin
    // off the host must not drive a continue. Leave the binding (and its
    // protection) alone without a terminal; reopening the plugin only syncs.
    const pluginEnabled = dependencies.isPluginEnabled();
    for (const leftover of leftovers) {
      const record = residentBindingsDb.getByTaskId(leftover.taskId);
      if (!record) continue;
      // A binding from a retired provider keeps its provider, history and session,
      // but cannot be resumed: end the persisted episode silently (never as a
      // recovery failure) and leave cleanup to the ordinary remove flow.
      if (!isSupportedResidentProvider(record.provider)) {
        logSystem(record.sessionId, '重启恢复：Agent 已停用，常驻绑定不再运行', 'disabled', 'recovery');
        commitTerminal(record, 'disabled', { reason: '该 Agent 已停用，常驻任务不会自动恢复。' });
        continue;
      }
      if (!record.enabled) {
        commitTerminal(record, 'disabled');
        continue;
      }
      const blockedReason = blockedRotationTasks.get(record.taskId);
      if (blockedReason) {
        residentBindingsDb.update(record.taskId, { rotationError: blockedReason });
        logSystem(record.sessionId, `重启恢复失败：${blockedReason}`, 'recovery_failed', 'recovery');
        commitTerminal(record, 'recovery_failed', { reason: blockedReason });
        continue;
      }
      if (!pluginEnabled) continue;
      logSystem(record.sessionId, '重启恢复：尝试继续', 'recovering', 'recovery');
      try {
        const result = await resume(record);
        if (result.accepted) {
          logSystem(record.sessionId, '重启恢复：已继续运行', 'recovered', 'recovery');
          continue;
        }
        if (result.reason === 'already_running') {
          // A live run already exists for this session; keep tracking it and do
          // not send a second continue.
          residentBindingsDb.update(record.taskId, { status: 'running' });
          continue;
        }
        logSystem(record.sessionId, '重启恢复失败：恢复被拒绝', 'recovery_failed', 'recovery');
        commitTerminal(record, 'recovery_failed', { reason: 'Recovery was refused.' });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        logSystem(record.sessionId, `重启恢复失败：${message}`, 'recovery_failed', 'recovery');
        commitTerminal(record, 'recovery_failed', { reason: message });
      }
    }
  }

  return {
    initialize(): void {
      if (unsubscribeRunStarted) return;
      unsubscribeRunStarted = onChatRunStarted((run) => {
        try {
          trackRunStarted(run);
        } catch (error) {
          console.error('[ProjectScheduler] Failed to track a resident run', { sessionId: run.sessionId, error: String(error) });
        }
      });
      unsubscribeRunCompleted = onChatRunCompleted((sessionId, snapshot) => {
        settleCompletedRun(sessionId, snapshot);
      });
      if (!rotationTimer) {
        rotationTimer = setInterval(() => {
          void runRotationMaintenance().catch((error: unknown) => {
            console.error('[ProjectScheduler] Rotation maintenance failed', {
              error: error instanceof Error ? error.message : String(error),
            });
          });
        }, dependencies.rotationScanIntervalMs ?? DEFAULT_ROTATION_SCAN_INTERVAL_MS);
        rotationTimer.unref?.();
      }
    },

    async shutdown(): Promise<void> {
      // A shutdown is not a terminal episode: suspend the settle/abort chain and
      // leave `running` rows for the next start's recovery, without committing
      // anything or alerting.
      suspended = true;
      if (rotationTimer) {
        clearInterval(rotationTimer);
        rotationTimer = null;
      }
      unsubscribeRunStarted?.();
      unsubscribeRunStarted = null;
      unsubscribeRunCompleted?.();
      unsubscribeRunCompleted = null;
    },

    onSessionSettled,
    onAppServerStopped,
    captureStopTarget,
    settleStopTarget,
    recoverAfterRestart,

    /** Shape-validated plugin request dispatch; every error becomes a typed IPC failure. */
    async handleRequest(action: string, payload: Record<string, unknown>): Promise<unknown> {
      switch (action) {
        case 'adopt': return { binding: adopt(payload) };
        case 'status': return status(payload);
        case 'setEnabled': return setEnabled(payload);
        case 'setVisible': return setVisible(payload);
        case 'configureRotation': return configureRotation(payload);
        case 'setRotation': return setRotation(payload);
        case 'rotationDetail': return rotationDetail(payload);
        case 'stop': return stop(payload);
        case 'continue': return continueTask(payload);
        case 'remove': return remove(payload);
        case 'logs': {
          if (!dependencies.logs) {
            throw new AppError('Resident logs are unavailable.', { code: 'not_found', statusCode: 404 });
          }
          return dependencies.logs(payload as StageLogQuery);
        }
        default:
          throw new AppError('Unknown resident action.', { code: 'invalid_request', statusCode: 400 });
      }
    },

    /** Snapshot pushed to the plugin on every (re)start: reconcile, never resume. */
    snapshot(): { bindings: ResidentBindingView[] } {
      return { bindings: residentBindingsDb.list().map(toView) };
    },

    /** Rotation MCP hook used by the stage-log bridge. */
    handleRotationStageLog,
    /** Exposed for focused integration tests; production drives this on a timer. */
    runRotationMaintenance,

    isBusy(): boolean {
      return rotationInFlight.size > 0 || residentBindingsDb.list().some(
        (record) => record.status === 'running' || record.status === 'stopping',
      );
    },

  };
}
