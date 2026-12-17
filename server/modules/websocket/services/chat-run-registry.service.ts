import { randomUUID } from 'node:crypto';

import { sessionsDb } from '@/modules/database/index.js';
import { ChatSessionWriter } from '@/modules/websocket/services/chat-session-writer.service.js';
import { broadcastSessionUpserted } from '@/modules/websocket/services/session-upsert-broadcast.service.js';
import type {
  ChatRunDispatch,
  ChatRunSnapshot,
  LLMProvider,
  NormalizedMessage,
  RealtimeClientConnection,
} from '@/shared/index.js';

type ChatRunStatus = 'running' | 'completed';

/**
 * One live (or recently finished) provider run for a single app session.
 *
 * State notes — why each mutable field is essential:
 * - `providerSessionId`: the provider-native id captured mid-run. The abort
 *   handler needs it to address the provider runtime, and the DB mapping is
 *   written from it so history/resume work after the run.
 * - `status`: drives `chat_subscribed.isProcessing`, prevents double sends
 *   into the same session, and guards the synthetic-complete fallback in the
 *   chat handler (only emitted when a runtime died without completing).
 * - `lastSeq` / `events`: the per-run event log. Every live event gets a
 *   monotonically increasing `seq` and is buffered so a reconnecting client
 *   can replay exactly the events it missed via `chat.subscribe`.
 */
type ChatRun = {
  executionId: string;
  appSessionId: string;
  provider: LLMProvider;
  providerSessionId: string | null;
  /**
   * Set when this run replaces the session's provider session instead of
   * continuing it (an edit of the very first prompt). The row moves only once
   * the new session announces itself, so a run that dies first leaves the
   * conversation where it was.
   */
  replacesProviderSession: boolean;
  status: ChatRunStatus;
  /**
   * True for a run the host admitted for a scheduled prompt CLI process. Only the
   * scheduled finish entry may complete it, so a generic abort/complete can never
   * release its busy slot before the process is confirmed stopped.
   */
  external: boolean;
  lastSeq: number;
  events: Map<number, NormalizedMessage>;
  /** First appearance anchors row order; the latest snapshot catches up reconnecting clients. */
  snapshotSeqs: Map<string, { first: number; latest: number }>;
  writer: ChatSessionWriter;
  startedAt: number;
  completedAt: number | null;
  /** Set by any `kind: "error"` event, so a settled turn reports a failure rather than success. */
  hadError: boolean;
  /** True when the terminal `complete` was emitted for an aborted run. */
  aborted: boolean;
  /** Terminal outcome reported by the provider's `complete`; null while the run is open. */
  success: boolean | null;
  exitCode: number | null;
  /** Last provider error text seen for this run, used as the resident terminal reason. */
  errorText: string | null;
  /** Terminal-boundary provider flags (Codex: goal-owned continuation / Stop in progress). */
  goalActive: boolean;
  stopping: boolean;
  /** True only when `complete` reported an explicit Worker handoff, not a success or Stop. */
  workerHandoff: boolean;
  /**
   * True once run-start listeners were told about this run: at reservation for
   * an ordinary turn, or at the native turn boundary for a deferred wake-up.
   */
  startNotified: boolean;
  /**
   * True when this terminal closes a reservation whose native turn never
   * started — a Worker wake-up that yielded to a user message. It reports the
   * release to clients but is neither a Stop nor a failure, so resident
   * settlement must keep the episode and its handoff wait open.
   */
  deferred: boolean;
  dispatch: ChatRunDispatch;
};

/**
 * How long a completed run stays available for replay. Covers the window
 * between a run finishing and the client refreshing history over REST (for
 * example when the browser tab was asleep while the run completed).
 */
const COMPLETED_RUN_RETENTION_MS = 5 * 60 * 1000;

/**
 * Upper bound on replay entries per run. Full row snapshots retain only their
 * first and latest versions, avoiding thousands of growing copies of one reply.
 * When exceeded, the oldest entries are dropped —
 * a reconnecting client whose `lastSeq` predates the buffer falls back to a
 * REST history refresh, which is always the authoritative source.
 */
const MAX_BUFFERED_EVENTS_PER_RUN = 5000;

/** Only full transcript rows replace earlier versions; deltas and controls must replay in full. */
function snapshotReplayKey(message: NormalizedMessage): string | null {
  if (!message.id) return null;
  switch (message.kind) {
    case 'text':
    case 'thinking':
    case 'tool_use':
    case 'tool_result':
      return `${message.kind}:${message.id}`;
    default:
      return null;
  }
}

/**
 * Active and recently-completed runs keyed by app session id.
 *
 * This map is the single in-memory source of truth for "is something running
 * for this session" — the chat websocket handler, abort path, and subscribe
 * path all consult it instead of asking each provider runtime individually.
 */
const runs = new Map<string, ChatRun>();

/**
 * Sessions whose rotation history is being deleted right now. The cleanup
 * holds one token per session from its final eligibility check through the
 * native delete and index-row cleanup; every send entry consults it so no new
 * turn or queue entry can win that window. Process-local by design: a restart
 * abandons the cleanup too.
 */
const historyCleanups = new Map<string, symbol>();

/**
 * Listeners notified once when a run receives its terminal `complete`.
 *
 * The only consumer is the composition-injected scheduled-messages dispatcher,
 * which handles its own asynchronous failures. Notification runs after the run
 * is marked completed so the next queued turn starts from a fresh run entry.
 */
const turnCompletedListeners = new Set<
  (appSessionId: string, snapshot: ChatRunSnapshot) => void
>();

/** Listeners notified once when a run is reserved, before the provider call starts. */
const runStartedListeners = new Set<
  (run: ChatRunSnapshot & { sessionId: string }) => void
>();

/**
 * Subscribes to run admissions; used by the composition root to keep resident
 * bindings' execution id and dispatch snapshot aligned with real turns.
 * Returns an unsubscribe function.
 */
export function onChatRunStarted(
  listener: (run: ChatRunSnapshot & { sessionId: string }) => void,
): () => void {
  runStartedListeners.add(listener);
  return () => { runStartedListeners.delete(listener); };
}

/**
 * Subscribes to terminal run completions; used by the composition root to hand
 * turn-completion notification to the scheduled-messages dispatcher.
 *
 * Returns an unsubscribe function so tests and server shutdown can remove it.
 */
export function onChatRunCompleted(
  listener: (appSessionId: string, snapshot: ChatRunSnapshot) => void,
): () => void {
  turnCompletedListeners.add(listener);
  return () => { turnCompletedListeners.delete(listener); };
}

function announceRunCompleted(appSessionId: string): void {
  const run = runs.get(appSessionId);
  const snapshot = run ? snapshotRun(run) : null;
  if (!snapshot) return;
  for (const listener of turnCompletedListeners) listener(appSessionId, snapshot);
}

/**
 * Answers whether a completed run must stay registered a while longer. Set by
 * the composition root to the provider runtimes' background-work check: a
 * session whose turn ended but whose agents, workflows or commands are still
 * running keeps sending live events through this run's writer, and a tab that
 * subscribes meanwhile needs the run to attach to.
 */
let retainCompletedRun: (appSessionId: string) => boolean = () => false;

/**
 * Drops a run's replay payloads while its object may still be referenced by a
 * longer-lived writer. Recording is ownership-gated, so late events keep
 * flowing to that writer's connections without rebuilding an unreachable cache.
 */
function releaseReplayPayloads(run: ChatRun): void {
  run.events.clear();
  run.snapshotSeqs.clear();
}

/**
 * Schedules one run's eviction. The timer is bound to the run it was armed
 * for: a later run can take the session's slot while this one's retention —
 * re-armed for as long as the guard holds — is still pending, and firing on
 * the slot alone would evict that newer run early.
 */
function evictRunLater(run: ChatRun): void {
  const timer = setTimeout(() => {
    if (run.status !== 'completed') return;
    if (runs.get(run.appSessionId) === run) {
      if (retainCompletedRun(run.appSessionId)) {
        evictRunLater(run);
        return;
      }
      runs.delete(run.appSessionId);
    }
    // The slot may already belong to a newer run; release this run's payloads
    // anyway so its retained writer cannot keep an unreachable cache alive.
    releaseReplayPayloads(run);
  }, COMPLETED_RUN_RETENTION_MS);

  // Never keep the process alive just to evict a buffered run.
  timer.unref?.();
}

/**
 * Decorates one outbound live event for a run and records it in the event log.
 *
 * Responsibilities:
 * 1. Remap `sessionId` (and `actualSessionId` on `complete`) to the stable
 *    app session id — provider-native ids never leave the backend.
 * 2. Assign the next `seq` so clients can detect/replay gaps.
 * 3. Buffer the event for `chat.subscribe` replay.
 * 4. Flip the run to `completed` when the terminal `complete` event passes by.
 */
function decorateAndRecordEvent(run: ChatRun, message: NormalizedMessage): NormalizedMessage | null {
  // Exactly-one-complete contract: when a run is aborted the chat handler
  // emits the terminal `complete` immediately, but the killed runtime may
  // still emit its own `complete` from its exit handler moments later.
  // Whichever arrives first wins; the duplicate is dropped here.
  if (message.kind === 'complete' && run.status === 'completed') {
    return null;
  }

  run.lastSeq += 1;

  const outbound: NormalizedMessage = {
    ...message,
    sessionId: run.appSessionId,
    seq: run.lastSeq,
    executionId: run.executionId,
  };

  if (message.kind === 'error') {
    run.hadError = true;
    const text = typeof message.content === 'string'
      ? message.content
      : typeof message.text === 'string' ? message.text : null;
    if (text) run.errorText = text;
  }

  if (message.kind === 'complete') {
    // The provider may report its own id here; the frontend only ever knows
    // the app id, so the "actual" id is by definition the app id as well.
    outbound.actualSessionId = run.appSessionId;
    run.status = 'completed';
    run.completedAt = Date.now();
    run.aborted = message.aborted === true;
    run.success = message.success === true && !run.aborted;
    run.exitCode = typeof message.exitCode === 'number' ? message.exitCode : null;
    run.goalActive = message.goalActive === true;
    run.stopping = message.stopping === true;
    run.workerHandoff = message.workerHandoff === true;
    evictRunLater(run);
  }

  // Only the session's current run is replayable. A displaced run's writer may
  // still deliver late provider frames, but it must never re-grow its released
  // maps or leak into the newer run's replay.
  if (runs.get(run.appSessionId) !== run) return outbound;

  const snapshotKey = snapshotReplayKey(outbound);
  if (snapshotKey !== null) {
    const previous = run.snapshotSeqs.get(snapshotKey);
    // Keep the first occurrence so an interleaved tool or reply retains its
    // original row position, and keep the latest seq for partial reconnects.
    if (previous && previous.latest !== previous.first) run.events.delete(previous.latest);
    run.snapshotSeqs.set(snapshotKey, { first: previous?.first ?? run.lastSeq, latest: run.lastSeq });
  }
  run.events.set(run.lastSeq, outbound);
  if (run.events.size > MAX_BUFFERED_EVENTS_PER_RUN) {
    const [seq, event] = run.events.entries().next().value!;
    run.events.delete(seq);
    const evictedKey = snapshotReplayKey(event);
    if (evictedKey !== null) {
      const snapshot = run.snapshotSeqs.get(evictedKey)!;
      if (snapshot.latest === seq) run.snapshotSeqs.delete(evictedKey);
      else snapshot.first = snapshot.latest;
    }
  }

  if (message.kind === 'complete') {
    // After recording, so a listener that starts the next turn cannot replace
    // the map entry before this run's own terminal event is buffered.
    announceRunCompleted(run.appSessionId);
  }

  return outbound;
}

function snapshotRun(run: ChatRun): ChatRunSnapshot {
  return {
    executionId: run.executionId,
    appSessionId: run.appSessionId,
    provider: run.provider,
    providerSessionId: run.providerSessionId,
    status: run.status,
    hadError: run.hadError,
    aborted: run.aborted,
    success: run.success,
    exitCode: run.exitCode,
    errorText: run.errorText,
    goalActive: run.goalActive,
    stopping: run.stopping,
    workerHandoff: run.workerHandoff,
    deferred: run.deferred,
    startedAt: run.startedAt,
    completedAt: run.completedAt,
    dispatch: run.dispatch,
  };
}

/**
 * Records the provider-native session id for a run and persists the
 * app-id-to-provider-id mapping so history fetches and future resumes can
 * address the provider transcript.
 *
 * Called from the gateway writer when the runtime either calls
 * `setSessionId(...)` or emits its `session_created` event — whichever
 * happens first wins; later calls with the same id are no-ops.
 */
function recordProviderSessionId(run: ChatRun, providerSessionId: string): void {
  if (!providerSessionId || run.providerSessionId === providerSessionId) {
    return;
  }

  run.providerSessionId = providerSessionId;

  try {
    if (run.replacesProviderSession) {
      sessionsDb.replaceProviderSession(run.appSessionId, providerSessionId);
    } else {
      sessionsDb.assignProviderSessionId(run.appSessionId, providerSessionId);
    }
    void broadcastSessionUpserted(run.appSessionId).catch((error) => {
      const message = error instanceof Error ? error.message : String(error);
      console.error('[ChatRunRegistry] Failed to broadcast canonical session mapping', {
        appSessionId: run.appSessionId,
        providerSessionId,
        error: message,
      });
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error('[ChatRunRegistry] Failed to persist provider session id mapping', {
      appSessionId: run.appSessionId,
      providerSessionId,
      error: message,
    });
  }
}

/**
 * Registry of live provider runs keyed by the stable app session id.
 *
 * The registry is what makes the websocket protocol provider-independent:
 * every run gets a `ChatSessionWriter` that remaps provider-native session
 * ids to the app id, assigns `seq` numbers, and buffers events for replay —
 * regardless of which provider runtime produced them.
 */
export const chatRunRegistry = {
  /** Installs the check that keeps a completed run registered while its session still has background work. */
  setRetentionGuard(guard: (appSessionId: string) => boolean): void {
    retainCompletedRun = guard;
  },

  /**
   * Starts tracking a run and returns it, or `null` when a run is already in
   * progress for the session (callers must reject the duplicate send).
   */
  startRun(input: {
    appSessionId: string;
    provider: LLMProvider;
    providerSessionId: string | null;
    /**
     * The socket that asked for this run, or `null` for one nobody is watching
     * — a scheduled message fires with no browser attached. The writer's event
     * buffer still records everything, so a client that subscribes later
     * replays the run from its start.
     */
    passive?: boolean;
    /** Scheduled prompt CLI run: completion is restricted to `completeExternalRun`. */
    external?: boolean;
    connection: RealtimeClientConnection | null;
    userId: string | number | null;
    /** Dispatch-boundary snapshot; omitted by control/passive runs that never start a turn. */
    dispatch?: ChatRunDispatch;
    /**
     * Leaves the run-start announcement to `announceRunStarted`, for a
     * wake-up the native runtime may still defer: the reservation must not
     * take over the resident episode's execution identity until its turn
     * really starts.
     */
    deferStartNotification?: boolean;
  }): ChatRun | null {
    const existing = runs.get(input.appSessionId);
    if (existing && existing.status === 'running') {
      return null;
    }

    const run: ChatRun = {
      executionId: randomUUID(),
      appSessionId: input.appSessionId,
      provider: input.provider,
      providerSessionId: input.providerSessionId,
      replacesProviderSession: false,
      status: input.passive ? 'completed' : 'running',
      external: input.external === true,
      lastSeq: 0,
      events: new Map(),
      snapshotSeqs: new Map(),
      writer: null as unknown as ChatSessionWriter,
      startedAt: Date.now(),
      completedAt: null,
      hadError: false,
      aborted: false,
      success: null,
      exitCode: null,
      errorText: null,
      goalActive: false,
      stopping: false,
      workerHandoff: false,
      startNotified: input.deferStartNotification !== true,
      deferred: false,
      dispatch: input.dispatch ?? {
        origin: 'foreground',
        permissionMode: null,
        sandboxMode: null,
        model: null,
        effort: null,
        runtimeMode: null,
      },
    };

    run.writer = new ChatSessionWriter({
      connection: input.connection,
      userId: input.userId,
      provider: input.provider,
      providerSessionId: input.providerSessionId,
      onProviderSessionId: (providerSessionId) => {
        recordProviderSessionId(run, providerSessionId);
      },
      decorateOutboundEvent: (message) => decorateAndRecordEvent(run, message),
    });

    existing?.writer.copyConnectionsTo(run.writer);
    run.writer.nextTurn = () => {
      const current = runs.get(input.appSessionId);
      if (current?.status === 'running') return current.writer;
      // The continuation continues a native turn that already started, so it
      // announces its start like any ordinary turn.
      return this.startRun({
        ...input, passive: false, deferStartNotification: false, providerSessionId: run.providerSessionId,
      })!.writer;
    };
    // A completed run may still be retained by an older writer; replacing it
    // makes its replay unreachable, so release those payloads now rather than
    // waiting for a timer a passive run never armed.
    if (existing) releaseReplayPayloads(existing);
    runs.set(input.appSessionId, run);
    if (run.status === 'running' && run.startNotified) {
      const snapshot = snapshotRun(run);
      for (const listener of runStartedListeners) listener({ ...snapshot, sessionId: run.appSessionId });
    }
    return run;
  },

  /**
   * Announces one deferred reservation's start at the native turn boundary.
   * Called by the dispatch that reserved it (Codex app-server, immediately
   * before `turn/start`); a wake-up the runtime deferred never calls it, so it
   * never replaces a resident episode's execution identity.
   */
  announceRunStarted(run: ChatRun): void {
    if (run.startNotified || runs.get(run.appSessionId) !== run || run.status !== 'running') return;
    run.startNotified = true;
    const snapshot = snapshotRun(run);
    for (const listener of runStartedListeners) listener({ ...snapshot, sessionId: run.appSessionId });
  },

  getRun(appSessionId: string): ChatRun | undefined {
    return runs.get(appSessionId);
  },

  /** Stable read-only summary of a session's current (or retained) run. */
  getSnapshot(appSessionId: string): ChatRunSnapshot | null {
    const run = runs.get(appSessionId);
    return run ? snapshotRun(run) : null;
  },

  isProcessing(appSessionId: string): boolean {
    return runs.get(appSessionId)?.status === 'running';
  },

  /**
   * Marks one session as owned by rotation-history cleanup and returns the
   * idempotent release the cleanup runs in its `finally`. Used only by the
   * project-scheduler module's rotation history cleanup.
   */
  beginHistoryCleanup(appSessionId: string): () => void {
    const token = Symbol(appSessionId);
    historyCleanups.set(appSessionId, token);
    return () => {
      if (historyCleanups.get(appSessionId) === token) historyCleanups.delete(appSessionId);
    };
  },

  /**
   * True while a rotation-history cleanup owns this session's delete window.
   * Consulted by the WebSocket, Codex control, detached-turn and queue entry
   * points before they reserve a run or persist a queued message.
   */
  isHistoryCleaning(appSessionId: string): boolean {
    return historyCleanups.has(appSessionId);
  },

  /**
   * True while the session's current run belongs to a scheduled prompt CLI process.
   * Generic write paths consult it so a scheduled message cannot interrupt a run
   * the host does not own, and generic completion skips it below.
   */
  isExternalRun(appSessionId: string): boolean {
    const run = runs.get(appSessionId);
    return Boolean(run && run.external && run.status === 'running');
  },

  listRunningRuns(): Array<{
    sessionId: string;
    provider: LLMProvider;
    startedAt: number;
    lastSeq: number;
  }> {
    return Array.from(runs.values())
      .filter((run) => run.status === 'running')
      .map((run) => ({
        sessionId: run.appSessionId,
        provider: run.provider,
        startedAt: run.startedAt,
        lastSeq: run.lastSeq,
      }));
  },

  /**
   * Adds a websocket connection to a run's live audience.
   *
   * This is the generic replacement for the Claude-only writer reconnect:
   * after a page refresh the new socket subscribes and immediately starts
   * receiving the still-running stream, for every provider.
   *
   * Subscribing does not take the stream away from sockets that were already
   * watching — a session open in two places stays live in both, and the
   * refreshed tab's abandoned socket is dropped when the next event finds it
   * closed. Replay stays per-connection because each client sends its own
   * `lastSeq` with `chat.subscribe`.
   */
  attachConnection(appSessionId: string, connection: RealtimeClientConnection): boolean {
    const run = runs.get(appSessionId);
    if (!run) {
      return false;
    }

    run.writer.updateWebSocket(connection);
    return true;
  },

  /**
   * Returns buffered events with `seq` greater than `afterSeq` in sequence order.
   * Superseded full snapshots are omitted; their first occurrence and latest
   * state preserve transcript placement and reconnect catch-up respectively.
   *
   * An empty array with `run.lastSeq > afterSeq` not covered by the buffer
   * means the buffer was truncated; the client should refresh over REST.
   */
  replayEvents(appSessionId: string, afterSeq: number): NormalizedMessage[] {
    const run = runs.get(appSessionId);
    if (!run) {
      return [];
    }

    return Array.from(run.events.values()).filter((event) => event.seq! > afterSeq);
  },

  /**
   * Emits a synthetic terminal `complete` if (and only if) the run is still
   * marked running. Used when a provider runtime throws or resolves without
   * having produced its own terminal event, and by the abort path.
   */
  completeRun(appSessionId: string, opts: { exitCode: number; aborted?: boolean }): void {
    const run = runs.get(appSessionId);
    if (!run || run.status !== 'running' || run.external) {
      return;
    }

    run.writer.sendComplete(opts);
  },

  /**
   * Safety-net variant of `completeRun` scoped to one specific run: a no-op
   * unless `run` is still the session's current, running run. A runtime
   * promise can resolve after its own `complete` already streamed AND a new
   * run has replaced it in the registry (a queued message sends within
   * milliseconds of the previous turn ending) — the session-keyed
   * `completeRun` would terminate that newer run.
   */
  completeRunIfCurrent(run: ChatRun, opts: { exitCode: number; aborted?: boolean; deferred?: boolean }): void {
    if (runs.get(run.appSessionId) !== run || run.status !== 'running' || run.external) {
      return;
    }

    // Recorded before the terminal is recorded, so completion listeners see it.
    if (opts.deferred) run.deferred = true;
    run.writer.sendComplete({ exitCode: opts.exitCode, aborted: opts.aborted });
  },

  /**
   * The only completion path for a scheduled prompt CLI run. Scoped to the current
   * run's execution id so a stale or duplicate finish cannot release a later run.
   * Returns true only when this call completed the matching external run.
   */
  completeExternalRun(
    appSessionId: string,
    executionId: string,
    opts: { exitCode: number; aborted?: boolean },
  ): boolean {
    const run = runs.get(appSessionId);
    if (
      !run
      || !run.external
      || run.status !== 'running'
      || run.executionId !== executionId
    ) {
      return false;
    }
    run.writer.sendComplete(opts);
    return true;
  },

  /**
   * Test-only escape hatch: clears every tracked run.
   */
  clearAll(): void {
    runs.clear();
    historyCleanups.clear();
  },
};
