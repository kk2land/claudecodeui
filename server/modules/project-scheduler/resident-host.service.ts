import path from 'node:path';

import {
  projectsDb,
  residentBindingsDb,
  sessionRuntimeDb,
  sessionsDb,
} from '@/modules/database/index.js';
import type { ResidentBindingRecord } from '@/modules/database/index.js';
import { chatRunRegistry, onChatRunCompleted, onChatRunStarted } from '@/modules/websocket/index.js';
import type { ChatRunSnapshot, ResidentContinueAdmission } from '@/modules/websocket/index.js';
import { AppError } from '@/shared/utils.js';
import type {
  LLMProvider,
  ProviderRuntimeGateway,
  StageLogPage,
  StageLogQuery,
  ResidentBindingView,
  ResidentContinueResult,
  ResidentIpcEvent,
  ResidentStopCause,
  ResidentStopTarget,
  ResidentTerminal,
} from '@/shared/index.js';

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
    const record = residentBindingsDb.getBySessionId(run.sessionId);
    if (!record) return;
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
    });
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
      runtime: run?.dispatch.runtimeMode ?? settings?.runtime ?? null,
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
    const admission = dependencies.continueTurn({
      sessionId: record.sessionId,
      // Keep the permission/model the binding actually dispatch-recorded; a
      // resume must not silently fall back to provider defaults.
      permissionMode: record.permissionMode,
      model: record.model,
      effort: record.effort,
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

  async function remove(payload: Record<string, unknown>): Promise<{ removed: true; sessionId: string }> {
    const record = requireBinding(readString(payload, 'taskId'));
    if (
      record.status === 'running'
      || record.status === 'stopping'
      || chatRunRegistry.isProcessing(record.sessionId)
    ) {
      throw new AppError('Stop the resident task before removing it.', {
        code: 'active_execution',
        statusCode: 409,
      });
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
    commitTerminal(record, cause, { failed });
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
        try {
          if (suspended || snapshot.dispatch.origin === 'control') return;
          const current = residentBindingsDb.getBySessionId(sessionId);
          if (!current || (current.status !== 'running' && current.status !== 'stopping')) return;
          // A deferred wake-up released a reservation whose native turn never
          // started; it is neither a Stop nor a completion of the episode.
          if (snapshot.deferred) return;
          // An abort confirmed by the provider is a finished episode even when a
          // held queue or a Stop keeps the dispatcher from ever reporting the
          // session settled. A foreground chat.abort lands here too.
          if (snapshot.aborted) {
            commitTerminal(current, current.stopCause ?? 'user_stopped', { failed: false });
            return;
          }
          // An explicit handoff is a middle turn while its Worker continues; it must not
          // settle (or fail) the episode. The Worker notification's ordinary turn settles it.
          // Recorded on the host: the registry's snapshot is replaced by the next run (a
          // manual compaction's control turn) while the handoff is still open.
          if (current.enabled && !current.stopCause && isWaitingForWorkerHandoff(snapshot)) {
            workerHandoffWait.set(current.taskId, snapshot.executionId);
            return;
          }
          // The terminal boundary itself says a Codex goal still owns the thread,
          // or a Stop is still in flight: the next native turn will follow, so
          // this completion is a middle turn, not the finished episode. Never
          // clear the hold for this (that would release the saved queue).
          if (snapshot.goalActive || snapshot.stopping) return;
          // A user-held queue is not pending automatic work: the saved entries
          // wait for an explicit resume, so the monitor must stop here instead of
          // staying "running" forever (and being revived by a restart).
          const settings = sessionRuntimeDb.get(sessionId);
          const nativeState = runtime.getState?.('codex', sessionId);
          const held = Boolean(settings.queueHeld) || Boolean(nativeState?.queueHeld);
          if (!held) return;
          const failed = Boolean(snapshot.hadError || snapshot.success === false);
          commitTerminal(
            current,
            current.stopCause ?? (!current.enabled ? 'disabled' : failed ? 'failed' : 'completed'),
            { failed },
          );
        } catch (error) {
          console.error('[ProjectScheduler] Failed to settle a resident run', { sessionId, error: String(error) });
        }
      });
    },

    async shutdown(): Promise<void> {
      // A shutdown is not a terminal episode: suspend the settle/abort chain and
      // leave `running` rows for the next start's recovery, without committing
      // anything or alerting.
      suspended = true;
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

    isBusy(): boolean {
      return residentBindingsDb.list().some(
        (record) => record.status === 'running' || record.status === 'stopping',
      );
    },

  };
}
