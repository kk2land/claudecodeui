import { randomBytes, randomUUID } from 'node:crypto';
import path from 'node:path';

import { AppError } from '@/shared/index.js';
import type {
  CodexSessionState,
  CodexWorkerBridge,
  CodexWorkerPrepareSessionInput,
  ProviderSkill,
  ProviderSkillListOptions,
  WorkerCancelFenceInput,
  WorkerNotification,
  WorkerOwner,
  WorkerWakeSource,
  WorkerWakeResult,
  WorkerWakeTurnInput,
  WorkerYieldHandoff,
} from '@/shared/index.js';

import type { WorkerIpcClient } from './worker-ipc.client.js';

type SessionLookup = { project_path: string | null; provider: string } | null;

/** Composition-boundary inputs used only by this service file. */
type WorkerHostDependencies = {
  ipc: WorkerIpcClient;
  /** True only while the bundled Worker plugin is enabled in plugin config. */
  isEnabled(): boolean;
  skills: {
    listProviderSkills(providerName: string, options?: ProviderSkillListOptions): Promise<ProviderSkill[]>;
  };
  /** Absolute MCP URL injected into provider-owned temporary configuration. */
  resolveMcpUrl(): string;
  runtime: {
    isQueueBlocked(sessionId: string): boolean;
    getState?(provider: 'codex', sessionId: string): {
      runtime: string;
      phase: CodexSessionState['phase'] | 'switching';
      queueHeld?: boolean;
      goal?: CodexSessionState['goal'];
    } | undefined;
    hasBackgroundWork(sessionId: string): boolean;
  };
  /**
   * Captures this session's live native Codex turn for an explicit `worker_yield`. Absent when
   * Workers are unavailable, which reports an actual refusal to the plugin.
   */
  codexWorker?: {
    prepareWorkerYield(sessionId: string): WorkerYieldHandoff | null;
  };
  hasActiveRun(sessionId: string): boolean;
  sessions: { getSessionById(sessionId: string): SessionLookup };
  projects: { getProjectPath(projectPath: string): { project_id: string } | null };
  drafts: { hasQueuedMessages(sessionId: string): boolean };
  settings: { get(sessionId: string): { queueHeld: boolean } };
  runTurn(input: WorkerWakeTurnInput): Promise<{ started: boolean; error: string | null }>;
  setTimeout?: typeof setTimeout;
  clearTimeout?: typeof clearTimeout;
  /** Clock used only to compare owner deadlines; tests inject a controlled clock. */
  now?: () => number;
  randomToken?: () => string;
  randomBatchId?: () => string;
  log?: (message: string, detail?: unknown) => void;
};

type RegisteredOwner = {
  owner: WorkerOwner;
  provider: 'codex';
  token: string;
  /** True only after the plugin has acknowledged this owner registration. */
  registered: boolean;
};

/** One owner's pending merge/retry timer plus the absolute time it is due. */
type OwnerTimer = {
  timer: ReturnType<typeof setTimeout>;
  dueAt: number;
};

const RETRY_DELAY_MS = 2_000;
const IDLE_MERGE_MS = 500;

/**
 * Non-obvious qualifiers attached to the status line. Statuses that already say the same thing
 * (failed, cancelled, interrupted, unknown) add nothing, so only checkpoints and acceptance get one.
 */
const WAKE_QUALIFIERS: Record<string, string> = {
  running: 'soft',
  completed: 'needs acceptance',
};

/** Collapse a free-text field to one line so it cannot imitate another wake-up field. */
function wakeLine(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

/**
 * Render one claimed event for the parent prompt. Field order is stable and optional ledger fields
 * disappear entirely when a legacy notification lacks them instead of printing empty placeholders,
 * so the parent never mistakes "not recorded" for an empty reason or evidence list.
 */
function formatWakeResult(result: WorkerWakeResult): string {
  const qualifier = WAKE_QUALIFIERS[result.status];
  const lines = [
    `Worker: ${result.workerId}`,
    `Run: ${result.runId}`,
    `Status: ${result.status}${qualifier ? ` (${qualifier})` : ''}`,
  ];
  if (result.eventId) lines.push(`Event: ${result.eventId}`);
  if (result.taskId) {
    lines.push(`Task: ${result.taskId}${result.version === undefined ? '' : ` v${result.version}`}`);
  } else if (result.version !== undefined) {
    lines.push(`Task version: ${result.version}`);
  }
  if (result.reason) lines.push(`Reason: ${wakeLine(result.reason)}`);
  if (result.evidence?.length) {
    lines.push('Evidence:', ...result.evidence.map((item) => `- ${wakeLine(item)}`));
  }
  lines.push(`Summary: ${wakeLine(result.summary)}`);
  return lines.join('\n');
}

/**
 * Host-side orchestration for the bundled Worker plugin. The returned object
 * satisfies the shared `WorkerHostService` consumed by the MCP/control routes.
 *
 * Responsibilities are limited to the trusted boundary: verifying the real
 * session/project, registering owner tokens, forwarding provider lifecycle
 * cleanup, and waking the parent session with outbox results. Worker execution,
 * concurrency, logs, and persistence stay inside the plugin process.
 */
export function createWorkerHostService(dependencies: WorkerHostDependencies) {
  const owners = new Map<string, RegisteredOwner>();
  const sessionOwners = new Map<string, string>();
  const pendingNotifications = new Map<string, WorkerNotification>();
  const inFlight = new Set<string>();
  const unsubscribe: Array<() => void> = [];
  const schedule = dependencies.setTimeout ?? setTimeout;
  const cancel = dependencies.clearTimeout ?? clearTimeout;
  const now = dependencies.now ?? Date.now;
  const randomToken = dependencies.randomToken ?? (() => randomBytes(32).toString('hex'));
  const randomBatchId = dependencies.randomBatchId ?? randomUUID;
  const log = dependencies.log ?? console.error;
  const ownerTimers = new Map<string, OwnerTimer>();
  let refreshing = false;
  let shuttingDown = false;

  function clearOwnerTimer(ownerId: string): void {
    const scheduled = ownerTimers.get(ownerId);
    if (scheduled) cancel(scheduled.timer);
    ownerTimers.delete(ownerId);
  }

  function clearAllTimers(): void {
    for (const scheduled of ownerTimers.values()) cancel(scheduled.timer);
    ownerTimers.clear();
  }

  /**
   * One timer per owner, always holding the earliest known deadline. A busy owner's later
   * retry can never replace an idle owner's earlier merge window, and repeatedly scanning the
   * outbox (every Worker `changed` refreshes it for all owners) or receiving more same-owner
   * events can no longer postpone the first wakeable deadline: only an earlier deadline
   * replaces the existing timer. Same-owner events still merge because the flush always reads
   * the current candidates.
   */
  function scheduleOwnerFlush(entry: RegisteredOwner, delay: number): void {
    if (shuttingDown) return;
    const ownerId = entry.owner.id;
    const dueAt = now() + delay;
    const existing = ownerTimers.get(ownerId);
    if (existing && existing.dueAt <= dueAt) return;
    clearOwnerTimer(ownerId);
    const timer = schedule(() => {
      ownerTimers.delete(ownerId);
      if (owners.get(ownerId) === entry) void deliverOwner(entry);
    }, delay);
    timer.unref?.();
    ownerTimers.set(ownerId, { timer, dueAt });
  }

  function currentOwners(): RegisteredOwner[] {
    return [...owners.values()];
  }

  async function isSkillEnabled(provider: 'codex', projectPath: string): Promise<boolean> {
    const skills = await dependencies.skills.listProviderSkills(provider, { workspacePath: projectPath });
    return !skills.some((skill) => skill.name === 'cloudcli-workers' && skill.enabled === false);
  }

  function ownerFor(sessionId: string): RegisteredOwner | undefined {
    const ownerId = sessionOwners.get(sessionId);
    return ownerId ? owners.get(ownerId) : undefined;
  }

  function isKnownOwner(ownerId: string): boolean {
    return owners.has(ownerId);
  }

  function isCurrentOwner(entry: RegisteredOwner): boolean {
    return owners.get(entry.owner.id) === entry
      && dependencies.sessions.getSessionById(entry.owner.parentSessionId)?.provider === entry.provider;
  }

  function candidatesFor(entry: RegisteredOwner): WorkerNotification[] {
    return [...pendingNotifications.values()].filter((notification) => notification.ownerId === entry.owner.id);
  }

  function drop(ids: string[]): void {
    for (const id of ids) pendingNotifications.delete(id);
  }

  function removeOwner(entry: RegisteredOwner): void {
    owners.delete(entry.owner.id);
    inFlight.delete(entry.owner.id);
    clearOwnerTimer(entry.owner.id);
    if (sessionOwners.get(entry.owner.parentSessionId) === entry.owner.id) {
      sessionOwners.delete(entry.owner.parentSessionId);
    }
    for (const [id, notification] of pendingNotifications) {
      if (notification.ownerId === entry.owner.id) pendingNotifications.delete(id);
    }
  }

  /** Synchronous local pause used by Stop/fence/restart before any async cleanup. */
  function pauseLocally(entry: RegisteredOwner, reason: string): void {
    entry.owner.paused = true;
    entry.owner.pausedReason = reason;
    clearOwnerTimer(entry.owner.id);
    for (const [id, notification] of pendingNotifications) {
      if (notification.ownerId === entry.owner.id) pendingNotifications.delete(id);
    }
  }

  async function setPaused(entry: RegisteredOwner, paused: boolean, reason?: string): Promise<boolean> {
    if (paused) pauseLocally(entry, reason ?? 'stopped');
    else {
      entry.owner.paused = false;
      entry.owner.pausedReason = undefined;
    }
    // A provisional owner has no remote process yet, so a Stop that lands
    // during startup is already a complete cleanup even if IPC is unavailable.
    if (!entry.registered) return true;
    try {
      await dependencies.ipc.request('setOwnerPaused', {
        ownerId: entry.owner.id,
        paused,
        ...(reason ? { reason } : {}),
      });
      return true;
    } catch (error) {
      log(`[Workers] Could not ${paused ? 'pause' : 'activate'} owner ${entry.owner.id}`, error);
      // A failed pause still keeps the local fence; a failed activation stays
      // paused so an unavailable plugin can never cause an implicit wake-up.
      if (!paused) pauseLocally(entry, 'activation not confirmed');
      return false;
    }
  }

  /**
   * Explicit pause/Stop/lost authority is `held`. Ordinary parent activity is
   * not: it must be waited out and retried until the session becomes idle.
   */
  function holdReason(entry: RegisteredOwner): string | null {
    if (shuttingDown) return 'shutdown';
    if (!isCurrentOwner(entry)) return 'lost-authority';
    if (entry.owner.paused) return 'paused';
    if (isQueueHeld(entry)) return 'queueHeld';
    const state = dependencies.runtime.getState?.(entry.provider, entry.owner.parentSessionId);
    const phase = state?.phase;
    if (phase === 'stopping' || phase === 'stopFailed') return phase;
    return null;
  }

  function isQueueHeld(entry: RegisteredOwner): boolean {
    return dependencies.settings.get(entry.owner.parentSessionId).queueHeld;
  }

  /** Normal parent work that must finish before a Worker result may wake it. */
  function busyReason(entry: RegisteredOwner): string | null {
    if (!isCurrentOwner(entry)) return null;
    const sessionId = entry.owner.parentSessionId;
    if (dependencies.hasActiveRun(sessionId)) return 'active-run';
    const state = dependencies.runtime.getState?.(entry.provider, sessionId);
    if (state && ['starting', 'running', 'switching'].includes(state.phase)) return state.phase;
    if (state?.goal?.status === 'active') return 'goal';
    if (dependencies.runtime.isQueueBlocked(sessionId)) return 'queue-blocked';
    if (dependencies.runtime.hasBackgroundWork(sessionId)) return 'background';
    if (dependencies.drafts.hasQueuedMessages(sessionId)) return 'queued-messages';
    return null;
  }

  async function settle(
    ids: string[],
    batchId: string,
    delivery: 'delivered' | 'pending' | 'held' | 'unknown',
    keepForRetry = false,
  ): Promise<void> {
    try {
      await dependencies.ipc.request('settleNotifications', { batchId, delivery });
    } catch (error) {
      // The batch stays in an unknown state in the plugin; never replay it automatically.
      log(`[Workers] Could not settle notification batch ${batchId} as ${delivery}`, error);
      keepForRetry = false;
    }
    if (!keepForRetry) drop(ids);
  }

  async function claim(owner: RegisteredOwner, ids: string[]): Promise<{ batchId: string; notifications: WorkerNotification[] } | null> {
    const batchId = randomBatchId();
    try {
      const result = await dependencies.ipc.request('claimNotifications', {
        ownerId: owner.owner.id,
        eventIds: ids,
        batchId,
      });
      return { batchId, notifications: result.notifications ?? [] };
    } catch (error) {
      // Claiming is not idempotent across a disconnect: drop the candidates instead of resending.
      log(`[Workers] Could not claim notifications for ${owner.owner.id}`, error);
      drop(ids);
      return null;
    }
  }

  function finalGuard(entry: RegisteredOwner, appServerInstanceId: string): boolean {
    const sessionId = entry.owner.parentSessionId;
    return !shuttingDown
      && isCurrentOwner(entry)
      && entry.owner.appServerInstanceId === appServerInstanceId
      && !entry.owner.paused
      && !isQueueHeld(entry)
      // A user turn queued after this batch was claimed has priority. Returning
      // false here makes the host settle the same batch back to pending; it is
      // a normal delay, not a native failure.
      && !dependencies.drafts.hasQueuedMessages(sessionId);
  }

  async function deliverOwner(entry: RegisteredOwner): Promise<void> {
    const ownerId = entry.owner.id;
    if (inFlight.has(ownerId)) return;
    const candidates = candidatesFor(entry);
    if (!candidates.length) return;

    inFlight.add(ownerId);
    try {
      const ids = candidates.map((notification) => notification.id);
      // Explicit stop/lost authority is settled held. This is the only path
      // besides shutdown that converts a candidate to `held`; ordinary busy
      // states never do.
      if (holdReason(entry)) {
        const claimed = await claim(entry, ids);
        if (claimed) {
          const claimedIds = claimed.notifications.map((notification) => notification.id);
          if (claimedIds.length) await settle(claimedIds, claimed.batchId, 'held');
          drop(ids);
        }
        return;
      }
      // Busy means "retry later" without claiming: an in-flight user turn,
      // queued user messages, a goal, or native background work must retain all
      // its own priority and must never be interrupted by a Worker summary.
      if (busyReason(entry)) {
        scheduleOwnerFlush(entry, RETRY_DELAY_MS);
        return;
      }

      const claimed = await claim(entry, ids);
      if (!claimed) return;
      const notifications = claimed.notifications;
      const claimedIds = notifications.map((notification) => notification.id);
      // Anything the plugin omitted from the batch was acknowledged elsewhere;
      // it is never counted as delivered.
      if (!notifications.length) {
        drop(ids);
        return;
      }
      const stopped = holdReason(entry);
      if (stopped) {
        await settle(claimedIds, claimed.batchId, 'held');
        drop(ids.filter((id) => !claimedIds.includes(id)));
        return;
      }
      if (busyReason(entry)) {
        // A busy race won after the claim. Release the same batch to pending and
        // keep the original notification ids for the next check.
        await settle(claimedIds, claimed.batchId, 'pending', true);
        drop(ids.filter((id) => !claimedIds.includes(id)));
        scheduleOwnerFlush(entry, RETRY_DELAY_MS);
        return;
      }
      const source: WorkerWakeSource = {
        batchId: claimed.batchId,
        results: notifications.map((notification) => ({
          workerId: notification.workerId,
          runId: notification.runId,
          status: notification.status,
          summary: notification.summary,
          eventId: notification.id,
          ...(notification.taskId ? { taskId: notification.taskId } : {}),
          ...(notification.version === undefined ? {} : { version: notification.version }),
          ...(notification.reason ? { reason: notification.reason } : {}),
          ...(notification.evidence?.length ? { evidence: [...notification.evidence] } : {}),
        })),
      };
      const hasReminders = notifications.some((notification) => notification.status === 'running');
      const hasResults = notifications.some((notification) => notification.status !== 'running');
      const kind = hasReminders ? (hasResults ? 'progress + result' : 'progress') : 'result';
      // Boundary plus per-event facts only. Receipt/acceptance rules live in the worker skill, and
      // a "needs acceptance" qualifier already marks a completed event, so no prose repeats them.
      const content = [
        `Worker ${kind} (batch ${source.batchId}).`,
        '',
        source.results.map(formatWakeResult).join('\n\n'),
      ].join('\n');
      const appServerInstanceId = entry.owner.appServerInstanceId;
      try {
        const result = await dependencies.runTurn({
          sessionId: entry.owner.parentSessionId,
          userId: entry.owner.userId,
          content,
          workerSource: source,
          finalGuard: () => finalGuard(entry, appServerInstanceId),
        });
        if (result.started) {
          await settle(claimedIds, claimed.batchId, 'delivered');
        } else if (holdReason(entry)) {
          await settle(claimedIds, claimed.batchId, 'held');
        } else {
          await settle(claimedIds, claimed.batchId, 'pending', true);
        }
      } catch (error) {
        // The turn may have been admitted before the failure; keep it unknown.
        log(`[Workers] Automatic wake-up for ${ownerId} failed`, error);
        await settle(claimedIds, claimed.batchId, 'unknown');
      }
      drop(ids.filter((id) => !claimedIds.includes(id)));
    } finally {
      inFlight.delete(ownerId);
      ensureScheduled();
    }
  }

  function ensureScheduled(): void {
    if (shuttingDown) return;
    for (const entry of currentOwners()) {
      if (inFlight.has(entry.owner.id) || ownerTimers.has(entry.owner.id) || !candidatesFor(entry).length) continue;
      // In-flight owners reschedule themselves when their turn settles.
      scheduleOwnerFlush(entry, busyReason(entry) !== null ? RETRY_DELAY_MS : IDLE_MERGE_MS);
    }
  }

  async function refreshOutbox(): Promise<void> {
    if (shuttingDown || refreshing) return;
    refreshing = true;
    try {
      const listed = await dependencies.ipc.request('listNotifications', {});
      for (const notification of listed) {
        // Only live owners receive automatic or manual delivery decisions.
        if (notification.delivery === 'pending' && isKnownOwner(notification.ownerId)) {
          pendingNotifications.set(notification.id, notification);
        }
      }
      for (const entry of currentOwners()) {
        // A delivery already in flight reschedules itself in `ensureScheduled` once it
        // settles, so refreshing the outbox must not arm a duplicate wake for it.
        if (inFlight.has(entry.owner.id)) continue;
        if (candidatesFor(entry).length) {
          scheduleOwnerFlush(entry, busyReason(entry) !== null ? RETRY_DELAY_MS : IDLE_MERGE_MS);
        }
      }
    } catch (error) {
      log('[Workers] Could not refresh the persisted notification outbox', error);
    } finally {
      refreshing = false;
    }
  }

  async function holdPendingNotifications(): Promise<void> {
    if (!owners.size) return;
    let listed: WorkerNotification[];
    try {
      listed = await dependencies.ipc.request('listNotifications', {});
    } catch (error) {
      log('[Workers] Could not list notifications after plugin restart', error);
      return;
    }
    const known = new Set(owners.keys());
    const pending = listed.filter((notification) => notification.delivery === 'pending' && known.has(notification.ownerId));
    const byOwner = new Map<string, WorkerNotification[]>();
    for (const notification of pending) {
      const list = byOwner.get(notification.ownerId) ?? [];
      list.push(notification);
      byOwner.set(notification.ownerId, list);
    }
    for (const [ownerId, list] of byOwner) {
      const owner = owners.get(ownerId);
      if (!owner) continue;
      const ids = list.map((notification) => notification.id);
      const claimed = await claim(owner, ids);
      if (claimed) {
        await settle(claimed.notifications.map((notification) => notification.id), claimed.batchId, 'held');
        drop(ids);
      }
    }
  }

  async function registerOwner(entry: RegisteredOwner): Promise<boolean> {
    try {
      await dependencies.ipc.request('registerOwner', { owner: entry.owner, token: entry.token });
      return true;
    } catch (error) {
      log(`[Workers] Could not register owner for ${entry.owner.parentSessionId}`, error);
      return false;
    }
  }

  async function restoreOwners(): Promise<void> {
    if (shuttingDown || !owners.size) return;
    // A plugin restart is not an explicit user turn. Pause every live owner
    // locally before the reconnect can deliver anything or re-register.
    for (const entry of currentOwners()) pauseLocally(entry, 'worker plugin restarted');
    if (!await dependencies.ipc.ensureReady()) return;
    for (const entry of currentOwners()) {
      if (!isCurrentOwner(entry)) continue;
      await registerOwner(entry);
    }
    // Historical pending consequences stay held until a genuine user turn
    // reactivates the owner and the user manually retries them.
    await holdPendingNotifications();
  }

  function fenceCancel(input: WorkerCancelFenceInput): number {
    const hasFilter = Boolean(input.parentSessionId || input.projectId);
    if (!input.all && !hasFilter) return 0;
    const targets = currentOwners().filter((entry) => {
      if (input.parentSessionId && entry.owner.parentSessionId !== input.parentSessionId) return false;
      if (input.projectId && entry.owner.projectId !== input.projectId) return false;
      return true;
    });
    if (input.pause !== false) {
      for (const entry of targets) pauseLocally(entry, 'user-cancelled-workers');
    }
    return targets.length;
  }

  async function prepareOwner(input: CodexWorkerPrepareSessionInput): Promise<RegisteredOwner | null> {
    if (!dependencies.isEnabled()) return null;
    const session = dependencies.sessions.getSessionById(input.sessionId);
    const projectPath = session?.project_path ? path.resolve(session.project_path) : null;
    if (!session || session.provider !== 'codex' || !projectPath) return null;
    // The owner may only assert the real project this app session belongs to.
    if (path.resolve(input.projectPath) !== projectPath) return null;
    const project = dependencies.projects.getProjectPath(projectPath);
    if (!project) return null;
    const ownerId = `${input.appServerInstanceId}:${input.sessionId}`;
    const previousOwnerId = sessionOwners.get(input.sessionId);
    const previous = previousOwnerId ? owners.get(previousOwnerId) : undefined;
    // Transport recycling must keep the same authority object and token:
    // an in-flight outbox guard may already refer to this logical owner.
    const reuse = previous?.owner.id === ownerId
      && previous.owner.projectId === project.project_id && previous.owner.projectPath === projectPath
      && previous.owner.userId === input.userId;
    const entry: RegisteredOwner = reuse ? previous : {
      provider: 'codex',
      owner: {
        id: ownerId,
        parentSessionId: input.sessionId,
        projectId: project.project_id,
        projectPath,
        userId: input.userId,
        appServerInstanceId: input.appServerInstanceId,
        paused: previous?.owner.paused ?? false,
        ...(previous?.owner.pausedReason ? { pausedReason: previous.owner.pausedReason } : {}),
      },
      token: randomToken(),
      registered: previous?.owner.id === ownerId ? previous.registered : false,
    };
    const rollback = () => {
      if (owners.get(ownerId) === entry) owners.delete(ownerId);
      if (previous && previous.owner.id === ownerId) owners.set(ownerId, previous);
      if (previousOwnerId) sessionOwners.set(input.sessionId, previousOwnerId);
      else sessionOwners.delete(input.sessionId);
    };

    // Publish before skill lookup or startup so Stop still fences this exact
    // provisional owner while either asynchronous operation is pending.
    owners.set(ownerId, entry);
    sessionOwners.set(input.sessionId, ownerId);
    const skillEnabled = await isSkillEnabled('codex', projectPath).catch((error) => {
      rollback();
      throw error;
    });
    if (!skillEnabled) {
      rollback();
      return null;
    }
    if (reuse && entry.registered && !entry.owner.paused && dependencies.ipc.isReady()) return entry;
    if (!await dependencies.ipc.ensureReady()) {
      rollback();
      return null;
    }
    if (!await registerOwner(entry)) {
      rollback();
      return null;
    }
    entry.registered = true;
    if (entry.owner.paused) {
      // The Stop may have fenced before the plugin acknowledged registration.
      // Re-assert the preserved pause so core and local authority agree.
      try {
        await dependencies.ipc.request('setOwnerPaused', {
          ownerId,
          paused: true,
          reason: entry.owner.pausedReason ?? 'stopped during registration',
        });
      } catch (error) {
        log(`[Workers] Could not preserve pause for owner ${ownerId} after registration`, error);
      }
    }
    if (previous && previous.owner.id !== ownerId) removeOwner(previous);
    return entry;
  }

  const bridge: CodexWorkerBridge = {
    async prepareSession(input) {
      const entry = await prepareOwner(input);
      return entry ? {
        // Per-server override: unrelated MCP servers configured by the user are
        // preserved instead of being replaced by a top-level server table.
        'mcp_servers.cloudcli_workers': {
          url: dependencies.resolveMcpUrl(),
          http_headers: { Authorization: `Bearer ${entry.token}` },
          enabled: true,
        },
      } : null;
    },
    async activateSession(sessionId: string) {
      const entry = ownerFor(sessionId);
      if (!entry || !entry.owner.paused) return;
      await setPaused(entry, false);
    },
    async stopSession(sessionId: string, reason: string) {
      // A replacement can leave the previous owner visible until registration
      // succeeds. Pause every live owner for this session and report an honest
      // aggregate instead of silently succeeding on only the provisional one.
      const targets = currentOwners().filter((entry) => entry.owner.parentSessionId === sessionId);
      if (!targets.length) return true;
      let confirmed = true;
      for (const entry of targets) {
        if (!await setPaused(entry, true, reason)) confirmed = false;
      }
      return confirmed;
    },
    async closeAppServer(appServerInstanceId: string, reason: string) {
      const affected = currentOwners().filter((entry) => entry.owner.appServerInstanceId === appServerInstanceId);
      if (!affected.length) return;
      // Retain the paused owner until cleanup confirms, so a failed explicit
      // Stop stays retryable and cannot automatically wake or admit new work.
      for (const entry of affected) pauseLocally(entry, reason);
      try {
        // A provisional owner cannot have admitted a Worker yet; its pending
        // registration already sees the local pause, even before IPC is ready.
        if (affected.some((entry) => entry.registered)) {
          await dependencies.ipc.request('closeInstance', { appServerInstanceId, reason });
        }
      } catch (error) {
        log(`[Workers] Could not close Worker instance ${appServerInstanceId}`, error);
        throw error;
      }
      for (const entry of affected) removeOwner(entry);
    },
    async hasActiveWorkers(sessionId: string) {
      if (shuttingDown || !dependencies.isEnabled() || !dependencies.ipc.isReady()) return false;
      // Ask only for the exact live owner of this parent session. Another
      // parent's active Worker, or merely having MCP configured, never counts.
      const entries = currentOwners().filter((entry) => entry.owner.parentSessionId === sessionId
        && entry.registered && isCurrentOwner(entry));
      if (!entries.length) return false;
      try {
        const active = await Promise.all(entries.map((entry) =>
          dependencies.ipc.request('hasActiveWorkers', { ownerId: entry.owner.id })));
        return active.some(Boolean);
      } catch (error) {
        // A transient plugin failure must not keep a transport alive or surface
        // as an unhandled rejection from an idle/keepalive timer.
        log(`[Workers] Could not inspect active Workers for ${sessionId}`, error);
        return false;
      }
    },
    async hasUnsettledWorkers(sessionId: string, handlingBatchId?: string) {
      if (shuttingDown || !dependencies.isEnabled()) return false;
      const entries = currentOwners().filter((entry) => entry.owner.parentSessionId === sessionId
        && entry.registered && isCurrentOwner(entry));
      if (!entries.length) return false;
      // A known owner with an unavailable transport has an unknown round, not
      // a settled one. Reporting it unsettled keeps the prediction deferred.
      if (!dependencies.ipc.isReady()) return true;
      const ownerIds = new Set(entries.map((entry) => entry.owner.id));
      // Let an IPC rejection reach the adapter's single prediction boundary;
      // swallowing it here would turn an unknown round into a settled one.
      const [active, listed] = await Promise.all([
        Promise.all(entries.map((entry) =>
          dependencies.ipc.request('hasActiveWorkers', { ownerId: entry.owner.id }))),
        dependencies.ipc.request('listNotifications', {}),
      ]);
      if (active.some(Boolean)) return true;
      // Any pending result or reminder belongs to this Worker round except the
      // claimed batch the automatic turn asking is already handling. A user
      // turn passes no batch, so even other claimed batches still block it.
      return listed.some((notification) => ownerIds.has(notification.ownerId)
        && notification.delivery === 'pending'
        && notification.batchId !== handlingBatchId);
    },
  };

  return {
    bridge,
    fenceCancel,
    /**
     * Trusted owner lookup + native turn capture for one MCP request.
     *
     * The capture is synchronous and happens before the skill check's first await, so a turn
     * that starts while that check is pending can never be the turn this request hands back.
     * The closure re-checks the same owner and turn when the plugin later confirms the handoff.
     * An unknown token returns null and is forwarded unchanged to the plugin. A known owner with
     * no handoff keeps the object: the proxy tells the plugin the turn is deferred for now, which
     * is distinct from a host that cannot negotiate a handoff at all.
     */
    async prepareMcpRequest(authorization: string | undefined): Promise<{ handoff: WorkerYieldHandoff | null } | null> {
      const entry = currentOwners().find((candidate) => authorization === `Bearer ${candidate.token}`);
      if (!entry) return null;
      let handoff: WorkerYieldHandoff | null = null;
      if (isCurrentOwner(entry) && !entry.owner.paused && dependencies.codexWorker) {
        try {
          const captured = dependencies.codexWorker.prepareWorkerYield(entry.owner.parentSessionId);
          if (captured) {
            handoff = {
              async interrupt() {
                if (owners.get(entry.owner.id) !== entry || !isCurrentOwner(entry) || entry.owner.paused) return false;
                return captured.interrupt();
              },
            };
          }
        } catch (error) {
          log('[Workers] worker_yield capture failed', error);
        }
      }
      if (!await isSkillEnabled(entry.provider, entry.owner.projectPath)) {
        throw new AppError('The cloudcli-workers skill is disabled for this session.', {
          code: 'WORKER_SKILL_DISABLED', statusCode: 403,
        });
      }
      return { handoff };
    },
    initialize() {
      unsubscribe.push(
        dependencies.ipc.onEvent((event) => {
          if (event.event === 'notification') {
            if (!isKnownOwner(event.value.ownerId)) return;
            // Manual retry emits the same notification event; it is discoverable
            // here but an explicit retry never unpauses a stopped owner.
            pendingNotifications.set(event.value.id, event.value);
            const entry = owners.get(event.value.ownerId)!;
            scheduleOwnerFlush(entry, busyReason(entry) !== null ? RETRY_DELAY_MS : IDLE_MERGE_MS);
            return;
          }
          // A retry implemented as a persisted-outbox change still has to be
          // discoverable by the host without resuming a paused owner.
          void refreshOutbox();
        }),
        dependencies.ipc.onDisconnect(() => {
          // Shutdown already paused owners and cleared notifications; its
          // closeAll catch reports any unconfirmed cleanup.
          if (shuttingDown) return;
          clearAllTimers();
          // A plugin restart must stop automatic consequences immediately, not
          // only after the reconnect event.
          for (const entry of currentOwners()) pauseLocally(entry, 'worker plugin disconnected');
          pendingNotifications.clear();
          log('[Workers] Worker plugin disconnected; owners are locally paused until a user turn');
        }),
        dependencies.ipc.onReady(() => {
          void restoreOwners();
        }),
      );
    },
    /** Used by the server bootstrap to re-register known owners after a managed plugin restart. */
    restoreOwners,
    async shutdown() {
      if (shuttingDown) return;
      shuttingDown = true;
      clearAllTimers();
      for (const entry of currentOwners()) pauseLocally(entry, 'CloudCLI is shutting down');
      pendingNotifications.clear();
      try {
        await dependencies.ipc.request('closeAll', { reason: 'CloudCLI is shutting down.' });
      } catch (error) {
        log('[Workers] Could not confirm Worker cleanup during shutdown', error);
      }
      owners.clear();
      sessionOwners.clear();
      inFlight.clear();
      for (const stop of unsubscribe) stop();
      unsubscribe.length = 0;
      dependencies.ipc.dispose();
    },
    /** Used by the Worker MCP proxy and diagnostics; never starts the plugin. */
    isReady() {
      return !shuttingDown && dependencies.isEnabled() && dependencies.ipc.isReady();
    },
  };
}
