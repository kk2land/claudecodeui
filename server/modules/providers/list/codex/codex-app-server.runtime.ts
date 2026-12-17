import { randomUUID } from 'node:crypto';

import { notifyRunFailed, notifyRunStopped } from '@/modules/notifications/index.js';
import { sessionRuntimeDb, sessionDraftsDb } from '@/modules/database/index.js';
import { codexAppServerTransport } from '@/modules/providers/list/codex/codex-app-server.transport.js';
import {
  createCodexWorkerHandoffMessage,
  isPureCodexWorkerYieldAppServerItem,
  normalizeAppServerItem,
  VOICE_INPUT_CUE,
} from '@/modules/providers/list/codex/codex-app-server.events.js';
import { CodexComposerPredictions } from '@/modules/providers/list/codex/codex-composer-predictions.provider.js';
import { CodexPredictionConfigProvider } from '@/modules/providers/list/codex/codex-prediction-config.provider.js';
import { CodexSessionsProvider } from '@/modules/providers/list/codex/codex-sessions.provider.js';
import { codexModelProviderService } from '@/modules/providers/list/codex/codex-model-provider.service.js';
import { stageLogThreadConfig } from '@/modules/providers/list/codex/codex-stage-log.js';
import { appendFilesInputTag, normalizeAttachmentDescriptors, isImageAttachmentDescriptor } from '@/shared/image-attachments.js';
import { AppError, createCompleteMessage, createNormalizedMessage, isCodexGoalEnabled } from '@/shared/index.js';
import type {
  AnyRecord,
  CodexApprovedPlan,
  CodexComposerPredictionReason,
  CodexControlAction,
  CodexGoal,
  CodexModelSelection,
  CodexRpcClient,
  CodexRpcFrame,
  CodexSessionState,
  CodexUserInputRequest,
  CodexWorkerBridge,
  IProviderRuntime,
  NormalizedMessage,
  ProviderPermissionDecision,
  ProviderRuntimeContext,
  ProviderRuntimeWriter,
  StageLogBridge,
  SessionRuntimeSettings,
  WorkerYieldHandoff,
} from '@/shared/index.js';

/**
 * Maximum command output length (UTF-16 code units, i.e. `String.length`, not
 * bytes) kept in memory and sent for live rendering. 65536 code units keeps
 * ordinary build/test output intact while making one runaway command's live
 * cost predictable; non-ASCII text can occupy up to ~3 bytes per unit.
 * Codex history files keep the full transcript; only the live adapter snapshot
 * is shortened.
 *
 * Exported for the focused output-burst tests.
 */
export const CODEX_LIVE_COMMAND_OUTPUT_LIMIT = 64 * 1024;

/**
 * Appended only when live command output was actually shortened, so the UI can
 * tell a partial snapshot from the command's canonical small output.
 *
 * Exported for the focused output-burst tests.
 */
export const CODEX_COMMAND_OUTPUT_OMISSION_MARKER = '\n\n[output truncated for live view]';

/**
 * Coalesces command-output deltas before normalization and JSON serialization.
 * 50 ms is fast enough to look live but turns hundreds of deltas per second
 * into at most twenty latest-state snapshots per second.
 */
const COMMAND_OUTPUT_FLUSH_MS = 50;
const COMMAND_OUTPUT_TRUNCATED = '__codexCommandOutputTruncated';

/**
 * Returns an owned copy of the first `limit` code units. A bare `slice` can be
 * a V8 sliced string that keeps the entire oversized source alive, so encode
 * through a Buffer to detach it from that backing store. UTF-16LE preserves
 * code units exactly, including lone surrogates, instead of replacement.
 */
function copyBoundedPrefix(value: string, limit: number): string {
  return Buffer.from(value.slice(0, limit), 'utf16le').toString('utf16le');
}

/** Keeps an oversized command snapshot bounded without concatenating the whole delta. */
function boundCommandOutput(item: AnyRecord): void {
  const output = typeof item.aggregatedOutput === 'string' ? item.aggregatedOutput : '';
  if (output.length <= CODEX_LIVE_COMMAND_OUTPUT_LIMIT) return;
  item.aggregatedOutput = copyBoundedPrefix(output, CODEX_LIVE_COMMAND_OUTPUT_LIMIT) + CODEX_COMMAND_OUTPUT_OMISSION_MARKER;
  item[COMMAND_OUTPUT_TRUNCATED] = true;
}

/**
 * Appends one delta and stops retaining bytes once the live limit is reached.
 * Callers skip deltas once the item is capped, so this always consumes one.
 */
function appendCommandOutput(item: AnyRecord, delta: string): void {
  const current = typeof item.aggregatedOutput === 'string' ? item.aggregatedOutput : '';
  const room = CODEX_LIVE_COMMAND_OUTPUT_LIMIT - current.length;
  if (delta.length <= room) {
    item.aggregatedOutput = current + delta;
    return;
  }
  const kept = current + delta.slice(0, Math.max(0, room));
  item.aggregatedOutput = copyBoundedPrefix(kept, kept.length) + CODEX_COMMAND_OUTPUT_OMISSION_MARKER;
  item[COMMAND_OUTPUT_TRUNCATED] = true;
}


type NativeTurn = {
  id: string | null;
  writer: ProviderRuntimeWriter;
  /**
   * The in-flight turn or compaction start RPC, present until its ack or rejection.
   * Stop awaits it to distinguish "not acknowledged yet" from "result unknown";
   * it must never hold the longer `turn.done` wait of the whole run.
   */
  starting?: Promise<AnyRecord> | null;
  done: Promise<void>;
  finish(): void;
  terminal: boolean;
  items: Map<string, AnyRecord>;
  /** This run's chat.send opted into a native composer prediction for its turn. */
  composerPredictions: boolean;
  /**
   * Trusted outbox batch this automatic Worker turn is handling. Captured from
   * `workerSource` for this exact turn so a later options mutation cannot make
   * another claimed batch look like the one being processed.
   */
  workerBatchId?: string;
  /**
   * This turn was ended by an explicit `worker_yield` handoff rather than by the user. Its
   * native `turn/completed` still arrives as `interrupted`, but the outward completion must not
   * look like a user Stop (no stop notice, no suggestion) and must clear busy like a normal end.
   */
  handoff?: boolean;
  /**
   * Server-owned delivery proof bound to this exact turn. Fired once by either
   * the matching `turn/started` notification or a `turn/start` acknowledgement
   * that returned this turn's id. Absent on turns this adapter did not submit
   * (for example an autonomous goal continuation), so those never inherit it.
   */
  onInputAccepted?: () => void;
  /**
   * The input this adapter submitted for the turn, and the ID sent with it.
   * Native user items may arrive without `clientId`; correlation uses this
   * record so the first input keeps the composer's identity. Absent for turns
   * this adapter did not submit (autonomous goal continuations), which must
   * never inherit an ID.
   */
  submittedInput?: NativeSubmittedInput;
  /**
   * Steer client IDs whose native `turn/steer` RPC was already sent but whose matching
   * `userMessage.clientId` native item has not arrived yet. Codex can drop such a steer when
   * the turn is interrupted, so a Worker handoff waits until this set is empty. An entry is
   * only removed by a native echo or an explicit RPC failure; an unknown outcome keeps it for
   * the rest of this turn (a new turn starts with a fresh set) instead of guessing.
   */
  pendingSteers: Set<string>;
  /**
   * Single in-flight pure `worker_yield` item ID held in `turn.items` while the
   * handoff outcome is undecided. Confirmed handoffs drop it so the live stream
   * never flashes an internal tool card or "aborted by user" error; refusals,
   * user Stops, failures, and continued turn activity flush it intact.
   */
  pendingYieldItemId?: string | null;
  /** Command item IDs with deltas waiting for the next coalesced snapshot. */
  pendingCommandOutputs: Set<string>;
  /** The single turn-wide timer that emits those command snapshots. */
  commandOutputTimer: ReturnType<typeof setTimeout> | null;
};

type NativeSubmittedInput = {
  clientId: string;
  input: AnyRecord[];
  /** Native item that already claimed this submission; later items cannot. */
  boundItemId?: string;
};

/**
 * The single outstanding composer-prediction request of a live session.
 *
 * `threadId` and `sourceTurnId` are the request identity; `controller` aborts
 * the ephemeral fork/turn when the parent turn is replaced, stopped or closed.
 * Every asynchronous continuation re-checks this exact object, so a late fork
 * acknowledgement or result can never overwrite a newer turn's state.
 */
type NativePredictionRequest = {
  threadId: string;
  sourceTurnId: string;
  controller: AbortController;
  /** Overrides every invalidation point so a replaced request's timer dies. */
  timer?: ReturnType<typeof setTimeout>;
};

type NativeSession = {
  id: string;
  threadId: string | null;
  writer: ProviderRuntimeWriter;
  context: ProviderRuntimeContext;
  options: AnyRecord;
  startedAt: number;
  state: CodexSessionState;
  model: string;
  /** Native model provider reported by start/resume; null when a CLI omits it. */
  modelProvider: string | null;
  setup: Promise<void> | null;
  goalMutation: Promise<void> | null;
  turn: NativeTurn | null;
  /** Outstanding composer-prediction request; cleared by every invalidation point. */
  prediction: NativePredictionRequest | null;
  /** Last explicit turn's opt-in, inherited by this session's automatic Worker result turns. */
  composerPredictionsOptIn: boolean;
  // Fresh threads have no readable turns until native execution accepts input.
  historyReady: boolean;
  completedTurns: Set<string>;
  children: Set<string>;
  stop: Promise<boolean> | null;
  stopRequested: boolean;
  /**
   * Counts input accepted into the current native turn (a new turn's start or a user steer).
   * A captured Worker handoff compares it before interrupting so input the user added after
   * the capture is never ended by that handoff.
   */
  inputEpoch: number;
  /** Native turn this adapter is currently interrupting for an explicit `worker_yield`. */
  yieldTurnId: string | null;
};

/**
 * Whether a CLI build advertises the stable prediction fork protocol.
 *
 * The fork fields shipped in public 0.163.0; the desktop's internal alpha
 * threshold is intentionally not reused because it is not a public guarantee.
 * Prerelease and unknown identities stay unsupported rather than risk a fork
 * that silently ignores `experimentalPredictionMode`.
 */
function supportsComposerPredictions(version: string | null): boolean {
  if (!version) return false;
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version.trim());
  if (!match) return false;
  const [major, minor, patch] = match.slice(1).map(Number);
  if (major !== 0) return major > 0;
  return minor > 163 || (minor === 163 && patch >= 0);
}

type NativeRequest = {
  id: string;
  rpcId: string | number;
  session: NativeSession;
  threadId: string;
  turnId: string;
  kind: 'question' | 'command' | 'file' | 'permissions';
  params: AnyRecord;
  resolve(result: unknown): void;
};

/**
 * Builds the native input parts shared by `turn/start` and `turn/steer`.
 *
 * A spoken turn receives {@link VOICE_INPUT_CUE} as its own trailing Text part,
 * exactly once. Start and steer both call this so `submittedInput`, the native
 * payload and the immediate normalized echo always agree.
 */
function buildInput(command: string, attachments: unknown, voiceInput = false): AnyRecord[] {
  const files = normalizeAttachmentDescriptors(attachments);
  const text = appendFilesInputTag(command, files.filter((file) => !isImageAttachmentDescriptor(file)));
  const input = [
    { type: 'text', text: text.trim() ? text : 'Please analyze the attached file(s).', text_elements: [] },
    ...files.filter(isImageAttachmentDescriptor).map((file) => ({ type: 'localImage', path: file.path })),
  ];
  if (voiceInput) input.push({ type: 'text', text: VOICE_INPUT_CUE, text_elements: [] });
  return input;
}

/**
 * Whether a native rejection means the running CLI build does not implement the
 * method at all (JSON-RPC "method not found"), so the handoff is reported as an
 * unsupported feature instead of a failed plan.
 */
function isUnknownMethodError(error: unknown): boolean {
  if (!(error instanceof AppError) || error.code !== 'CODEX_APP_SERVER_REJECTED') return false;
  const details = error.details as { rpcCode?: unknown } | undefined;
  return details?.rpcCode === -32601 || /unknown method|method not found/i.test(error.message);
}

/**
 * Whether a CLI build implements the experimental approved-plan handoff.
 *
 * `thread/prepareApprovedPlan` first shipped in stable 0.169.1, so older and
 * unknown/pre-release identities report unsupported. This only gates whether the
 * composer offers the handoff: an actual prepare is still decided by the native
 * runtime, which reports its own explicit error instead of simulating support.
 */
function supportsPlanHandoff(version: string | null): boolean {
  if (!version) return false;
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version.trim());
  if (!match) return false;
  const [major, minor, patch] = match.slice(1).map(Number);
  if (major !== 0) return major > 0;
  return minor > 169 || (minor === 169 && patch >= 1);
}

/**
 * Whether a native user item describes the input this adapter submitted.
 *
 * Only semantics are compared: ordered part types and their text or path.
 * Native items carry extra metadata (`text_elements`, timestamps) that must not
 * prevent correlation, and the submitted text is compared untrimmed because
 * that is exactly what `turn/start` received. Anything unrecognized fails the
 * comparison rather than risking an unrelated item being bound to this send.
 */
function matchesSubmittedInput(nativeContent: unknown, submittedInput: AnyRecord[]): boolean {
  if (!Array.isArray(nativeContent) || nativeContent.length !== submittedInput.length) return false;
  return nativeContent.every((part: AnyRecord, index) => {
    const expected = submittedInput[index];
    if (!part || part.type !== expected.type) return false;
    if (part.type === 'text') return part.text === expected.text;
    if (part.type === 'localImage') return part.path === expected.path;
    return false;
  });
}

/** Provider router uses this native runtime; injectable RPC/settings make lifecycle races testable. */
export class CodexAppServerRuntime implements IProviderRuntime {
  private sessions = new Map<string, NativeSession>();
  private nativeTerminals = new Set<string>();
  private terminalWaiters = new Map<string, () => void>();
  private failures = new Map<string, { state: CodexSessionState; writer: ProviderRuntimeWriter }>();
  private requests = new Map<string, NativeRequest>();
  private controls = new Map<string, Promise<CodexSessionState>>();
  private stopVersions = new Map<string, number>();
  private threadClosures = new Map<string, () => void>();
  private stopExitWaiters = new Map<() => void, NativeSession>();
  private unsubscribe: Array<() => void>;
  private readonly configProvider: Pick<CodexPredictionConfigProvider, 'load'>;
  private readonly predictions: CodexComposerPredictions;
  private readonly providerEligible: (provider: string | null) => boolean;
  private readonly random: () => number;
  private readonly readCliVersion: () => string | null;
  private readonly modelProviders: Pick<typeof codexModelProviderService, 'list' | 'models'>;
  // Incremented on every app-server exit and turned invalid by close(). A
  // prediction run captures it up front so its cleanup can never address a
  // replacement process with the old thread ids.
  private connectionEpoch = 1;
  // Injected by the server composition root; providers must not import workers.
  private workerBridge: CodexWorkerBridge | null = null;
  // Worker ownership belongs to this runtime, not to a proxy process that can
  // exit after an idle timeout. A later native resume keeps the same owner.
  private readonly workerRuntimeInstanceId = `codex:${randomUUID()}`;
  // Resident-log tokens are scoped to this logical runtime too. A proxy idle
  // exit keeps them, so a resumed thread keeps the temp config the host issued.
  private readonly stageLogRuntimeInstanceId = `codex-stage-log:${randomUUID()}`;
  // Injected by the server composition root; stage logging stays host-owned.
  private stageLogBridge: StageLogBridge | null = null;
  // The proxy owns its own native idle timer; a loaded-list RPC during an
  // active Worker run is the smallest protocol activity that refreshes it.
  private keepaliveTimer: ReturnType<typeof setInterval> | null = null;
  private keepalivePending = false;
  // Stop/close invalidate any in-flight check so it cannot send after teardown.
  private keepaliveGeneration = 0;
  // The route a native thread was last seen running with. A persisted
  // `modelSelection` may name a different service the user wants to branch
  // onto; this keeps the *actual* source visible in a rejected control snapshot.
  private readonly nativeRoutes = new Map<string, CodexModelSelection>();
  private readonly keepaliveIntervalMs: number;

  constructor(
    private readonly client: CodexRpcClient = codexAppServerTransport,
    private readonly settings: Pick<typeof sessionRuntimeDb, 'get' | 'update'> & Partial<Pick<typeof sessionRuntimeDb, 'recordWorkerHandoffTurn'>> = sessionRuntimeDb,
    private readonly stopTimeoutMs = 10_000,
    private readonly confirmSteer = (sessionId: string, requestId: string) => sessionDraftsDb.confirmSteer(sessionId, requestId),
    private readonly readStoredMessages = async (sessionId: string): Promise<NormalizedMessage[]> =>
      (await new CodexSessionsProvider().fetchHistory(sessionId)).messages,
    // Bounds how long a native prediction may stay pending; tests inject a
    // short value instead of waiting out the production deadline.
    private readonly predictionTimeoutMs = 30_000,
    // Prediction dependencies are injectable so tests never read real
    // credentials or wait out the network. Production uses the defaults.
    options: {
      configProvider?: Pick<CodexPredictionConfigProvider, 'load'>;
      predictions?: CodexComposerPredictions;
      /** Test-only provider gate; production accepts only Codex's own provider. */
      providerEligible?: (provider: string | null) => boolean;
      random?: () => number;
      /** Test-only CLI identity; production reads the running launcher's version. */
      cliVersion?: () => string | null;
      /** Configured model directory, injectable so protocol tests never use real credentials. */
      modelProviders?: Pick<typeof codexModelProviderService, 'list' | 'models'>;
      /** Worker keepalive cadence; 30s is well below the proxy's 10m default. */
      keepaliveIntervalMs?: number;
    } = {},
  ) {
    this.configProvider = options.configProvider ?? new CodexPredictionConfigProvider();
    this.predictions = options.predictions
      ?? new CodexComposerPredictions(client, () => this.connectionLive(), predictionTimeoutMs, () => this.connectionEpoch);
    this.providerEligible = options.providerEligible ?? ((provider) => provider === 'openai');
    this.random = options.random ?? Math.random;
    this.readCliVersion = options.cliVersion ?? (() => this.client.status?.cliVersion ?? null);
    this.modelProviders = options.modelProviders ?? codexModelProviderService;
    this.keepaliveIntervalMs = options.keepaliveIntervalMs ?? 30_000;
    this.unsubscribe = [
      client.onNotification((frame) => this.onNotification(frame)),
      client.onRequest((frame) => this.onRequest(frame)),
      client.onExit((error, _instanceId, threadIds) => {
        // A new process may serve a later request; anything already in flight
        // belongs to the dead generation and must never be replayed against it.
        this.connectionEpoch += 1;
        const stopped = error instanceof AppError && error.code === 'CODEX_APP_SERVER_STOPPED';
        const cleanExit = error instanceof AppError && error.code === 'CODEX_APP_SERVER_CLEAN_EXIT';
        // Transport loss never owns Worker cleanup. Explicit Stop and runtime
        // shutdown call stopWorkers; an idle proxy can disappear independently.
        for (const [exited, session] of this.stopExitWaiters) {
          if (!threadIds || session.threadId && threadIds.has(session.threadId)) exited();
        }
        for (const [threadId, closed] of this.threadClosures) {
          if (!threadIds || threadIds.has(threadId)) closed();
        }
        if (!client.status?.running) this.stopKeepalive();
        for (const session of this.sessions.values()) {
          if (threadIds && (!session.threadId || !threadIds.has(session.threadId))) continue;
          const idleExit = cleanExit && session.state.phase === 'idle' && session.state.goal?.status !== 'active';
          if (stopped || session.state.phase !== 'idle' || session.state.goal?.status === 'active') this.settings.update(session.id, { queueHeld: true });
          // Cancel work already awaiting setup/model resolution before process exit.
          if (stopped) this.stopVersions.set(session.id, (this.stopVersions.get(session.id) ?? 0) + 1);
          session.state.error = stopped || idleExit ? undefined : error.message;
          session.state.phase = stopped ? 'stopping' : idleExit ? 'idle' : 'failed';
          session.stopRequested = !idleExit;
          if (stopped) session.state.goal = null;
          // A dropped prediction must not survive the process that would have answered it.
          this.clearPrediction(session);
          if (session.turn && !session.turn.terminal) this.complete(session, stopped ? 'interrupted' : 'failed', stopped ? undefined : error.message);
          this.cancelRequests(session);
          session.state.phase = stopped || idleExit ? 'idle' : 'failed';
          this.publish(session);
          if (stopped) this.failures.delete(session.id);
          else this.failures.set(session.id, { state: this.getState(session.id), writer: session.writer });
          this.sessions.delete(session.id);
        }
      }),
    ];
  }

  /** The composition root installs the Worker bridge; native runtimes never import workers. */
  setWorkerBridge(bridge: CodexWorkerBridge | null): void {
    this.workerBridge = bridge;
  }

  /** The composition root installs the stage-log bridge independently of the Worker bridge. */
  setStageLogBridge(bridge: StageLogBridge | null): void {
    this.stageLogBridge = bridge;
  }

  /** The provider router and shutdown use this only for an explicit lifecycle stop. */
  async stopWorkers(reason = 'Codex app-server stopped.'): Promise<void> {
    this.stopKeepalive();
    // There may be no proxy to emit onExit while a run is resolving its model
    // or Worker config. Cancel that setup at the same boundary as a live exit.
    const sessionIds = new Set([...this.stopVersions.keys(), ...this.sessions.keys(), ...this.controls.keys()]);
    for (const sessionId of sessionIds) this.stopVersions.set(sessionId, (this.stopVersions.get(sessionId) ?? 0) + 1);
    for (const session of this.sessions.values()) {
      session.stopRequested = true;
      if (session.setup) this.sessions.delete(session.id);
    }
    await this.workerBridge?.closeAppServer(this.workerRuntimeInstanceId, reason);
  }

  /**
   * Registers the temporary Worker MCP thread config. A missing or disabled
   * plugin returns null so Codex keeps working without Worker tools; the user's
   * global Codex config and skill directories are never modified.
   */
  private async prepareWorkerConfig(
    sessionId: string,
    options: AnyRecord,
    writer: ProviderRuntimeWriter,
  ): Promise<Record<string, unknown> | null> {
    if (!this.workerBridge) return null;
    try {
      return await this.workerBridge.prepareSession({
        sessionId,
        projectPath: String(options.projectPath ?? options.cwd ?? ''),
        userId: writer.userId ?? null,
        appServerInstanceId: this.workerRuntimeInstanceId,
      });
    } catch {
      // Worker registration is optional; a bridge failure must not block Codex.
      return null;
    }
  }

  /**
   * Registers the temporary stage-log MCP thread config.
   *
   * The host decides eligibility; null keeps Codex working without the tool and
   * never touches the user's global config. The same runtime instance id is
   * reused for every prepare so a token survives an idle proxy exit, and the
   * host can release exactly this runtime's tokens on shutdown.
   */
  private async prepareStageLogConfig(
    sessionId: string,
    options: AnyRecord,
    writer: ProviderRuntimeWriter,
  ): Promise<Record<string, unknown> | null> {
    if (!this.stageLogBridge) return null;
    try {
      const connection = await this.stageLogBridge.prepareSession({
        sessionId,
        projectPath: String(options.projectPath ?? options.cwd ?? ''),
        provider: 'codex',
        userId: writer.userId ?? null,
        runtimeInstanceId: this.stageLogRuntimeInstanceId,
      });
      return stageLogThreadConfig(connection);
    } catch {
      // Logging is optional; a bridge failure must not block Codex.
      return null;
    }
  }

  getState(sessionId: string): CodexSessionState {
    const session = this.sessions.get(sessionId);
    const predictionSupported = this.predictionSupported();
    // Read from the CLI identity already negotiated by `initialize`, so an
    // unloaded session reports capability without starting a process.
    const planHandoffSupported = this.planHandoffSupported();
    const settings = this.settings.get(sessionId);
    if (session) return { ...session.state, ...settings, diagnostics: this.client.statusForThread?.(session.threadId) ?? this.client.status, predictionSupported, planHandoffSupported,
      ...(session.modelProvider && session.model ? { activeModelSelection: { modelProvider: session.modelProvider, model: session.model } } : {}),
      goal: session.state.goal ? { ...session.state.goal, threadId: session.id } : null, questions: [...session.state.questions], ...(session.state.prediction ? { prediction: { ...session.state.prediction } } : {}) };
    const failure = this.failures.get(sessionId);
    const nativeRoute = this.nativeRoutes.get(sessionId);
    // The failure snapshot names the exited process; pool status may belong to another service.
    if (failure) return { ...failure.state, ...settings, predictionSupported, planHandoffSupported,
      ...(nativeRoute ? { activeModelSelection: nativeRoute } : {}) };
    return { ...settings, diagnostics: this.client.status, predictionSupported, planHandoffSupported, phase: 'idle', turnId: null, goal: null, questions: [],
      ...(nativeRoute ? { activeModelSelection: nativeRoute } : {}) };
  }

  private publish(session: NativeSession): void {
    session.writer.send(createNormalizedMessage({
      provider: 'codex', sessionId: session.id, kind: 'status', text: 'codex_control', codexState: this.getState(session.id),
    }));
  }

  private assertLiveSession(session: NativeSession): void {
    if (this.sessions.get(session.id) !== session) {
      throw new AppError('Codex app-server session was closed.', { code: 'CODEX_APP_SERVER_SESSION_CLOSED', statusCode: 409 });
    }
  }

  /**
   * The session-held copy of run options never keeps the per-run delivery
   * callback. It closes over the run's todo ids/user id, while the gateway can
   * only delete its own runtime-options key; the current turn still binds the
   * callback from the raw options passed to `run`.
   */
  private persistedOptions(options: AnyRecord): AnyRecord {
    const persisted = { ...options };
    delete persisted.onInputAccepted;
    // An approved plan belongs to the one turn it starts; the loaded session
    // must never replay it into a later goal or Worker turn.
    delete persisted.approvedPlan;
    return persisted;
  }

  private async ensure(sessionId: string, options: AnyRecord, writer: ProviderRuntimeWriter, context: ProviderRuntimeContext,
    selection = this.settings.get(sessionId).modelSelection): Promise<NativeSession> {
    let session = this.sessions.get(sessionId);
    const providerId = context.resolveProviderSessionId(sessionId);
    if (session && session.threadId && session.threadId !== providerId) {
      if (session.turn && !session.turn.terminal) throw new Error('Cannot replace an active Codex thread.');
      // Editing/forking replaces the mapping, but the old thread may still own tools or a goal.
      // This internal stop must not turn an open queue into a user Stop; keep any
      // hold that was already present unless a real Stop raced the replacement.
      const queueHeld = this.settings.get(sessionId).queueHeld;
      const stopVersion = this.stopVersions.get(sessionId) ?? 0;
      if (!await this.abort(sessionId, false)) throw new Error('Stop the previous Codex thread before replacing it.');
      if (stopVersion === (this.stopVersions.get(sessionId) ?? 0)) this.settings.update(sessionId, { queueHeld });
      this.sessions.delete(sessionId);
      session = undefined;
    }
    if (session) {
      session.writer = writer;
      session.options = { ...session.options, ...this.persistedOptions(options) };
      await session.setup;
      return session;
    }
    session = {
      id: sessionId, threadId: providerId, writer, context, options: this.persistedOptions(options), startedAt: Date.now(),
      state: { ...this.getState(sessionId), runtime: 'app-server', phase: 'starting', error: undefined, stageLogEnabled: false }, model: '', modelProvider: null,
      setup: null, goalMutation: null, turn: null, prediction: null, composerPredictionsOptIn: false, historyReady: Boolean(providerId), completedTurns: new Set(), children: new Set(), stop: null, stopRequested: Boolean(providerId) && this.settings.get(sessionId).queueHeld, inputEpoch: 0, yieldTurnId: null,
    };
    this.failures.delete(sessionId);
    this.sessions.set(sessionId, session);
    const target = session;
    this.publish(target);
    target.setup = (async () => {
      target.model = selection?.model ?? await context.resolveResumeModel(sessionId, options.model) ?? '';
      // New threads inherit the current global default; an explicit session
      // selection wins. Existing threads resume without a global override here.
      const requestedModelProvider = selection?.modelProvider
        ?? (!providerId ? (await this.modelProviders.list()).defaultProvider : undefined);
      this.assertLiveSession(target);
      if (target.stopRequested && !providerId) return;
      const permission = this.permissionOptions(options);
      // The Worker owner/token is registered once per loaded thread. The
      // returned map is a temporary thread config override, never config.toml.
      const workerConfig = await this.prepareWorkerConfig(sessionId, options, writer);
      // Resident logging is independent of Worker enablement and merges into the
      // same temporary thread config without replacing the user's own servers.
      const stageLogConfig = await this.prepareStageLogConfig(sessionId, options, writer);
      this.assertLiveSession(target);
      if (target.stopRequested && !providerId) return;
      const threadConfig = { ...(workerConfig ?? {}), ...(stageLogConfig ?? {}) };
      const result = await this.client.request(providerId ? 'thread/resume' : 'thread/start', {
        // Select readable history for new threads; this creation-only setting
        // cannot migrate existing threads. Resume reads their history separately.
        ...(providerId ? { threadId: providerId, excludeTurns: true } : { historyMode: 'legacy' }),
        cwd: options.cwd ?? options.projectPath,
        ...(requestedModelProvider ? { modelProvider: requestedModelProvider } : {}),
        ...(target.model ? { model: target.model } : {}), ...permission,
        ...(Object.keys(threadConfig).length ? { config: threadConfig } : {}),
      });
      this.assertLiveSession(target);
      if (!result.thread?.id) throw new Error('Codex did not return a thread id.');
      target.threadId = result.thread.id;
      // Only the native thread's accepted config proves Worker tools exist.
      target.state.workerEnabled = Boolean(workerConfig);
      target.state.stageLogEnabled = Boolean(stageLogConfig);
      this.syncKeepalive();
      target.model = result.model || result.thread.model || target.model;
      target.modelProvider = typeof result.modelProvider === 'string' ? result.modelProvider : null;
      if (selection && target.modelProvider !== selection.modelProvider) {
        throw new Error('Codex did not apply the selected model provider. No message was sent.');
      }
      writer.setSessionId?.(target.threadId!);
      if (!providerId) writer.send(createNormalizedMessage({ provider: 'codex', sessionId, kind: 'session_created', newSessionId: target.threadId! }));
      const { goal } = isCodexGoalEnabled()
        ? await this.client.request('thread/goal/get', { threadId: target.threadId })
        : { goal: null };
      this.assertLiveSession(target);
      target.state.goal = goal ?? null;
      if (providerId && goal?.status === 'active') {
        // Restoring a persisted thread after a backend restart must not resume its goal implicitly.
        target.stopRequested = true;
        this.settings.update(sessionId, { queueHeld: true });
      }
      if (target.stopRequested && goal?.status === 'active') {
        const paused = await this.client.request('thread/goal/set', { threadId: target.threadId, status: 'paused' });
        target.state.goal = paused.goal;
      }
      target.state.phase = target.stopRequested ? 'stopping' : 'idle';
      this.publish(target);
    })().catch((error: Error) => {
      if (this.sessions.get(sessionId) === target) {
        target.state.phase = 'failed';
        target.state.error = error.message;
        this.publish(target);
        this.sessions.delete(sessionId);
      }
      throw error;
    });
    await target.setup;
    target.setup = null;
    if (target.stopRequested && target.threadId) await this.abort(sessionId, false);
    if (!target.threadId) this.sessions.delete(sessionId);
    return target;
  }

  private permissionOptions(options: AnyRecord) {
    return {
      sandbox: options.permissionMode === 'bypassPermissions' ? 'danger-full-access' : 'workspace-write',
      approvalPolicy: options.permissionMode === 'acceptEdits' || options.permissionMode === 'bypassPermissions' ? 'never' : 'on-request',
    };
  }

  private turnPermissions(options: AnyRecord) {
    return {
      approvalPolicy: this.permissionOptions(options).approvalPolicy,
      sandboxPolicy: options.permissionMode === 'bypassPermissions' ? { type: 'dangerFullAccess' } : {
        type: 'workspaceWrite', writableRoots: [options.cwd ?? options.projectPath].filter(Boolean),
        networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false,
      },
    };
  }

  /**
   * Collaboration settings for one native turn. `developer_instructions` must
   * stay null: both native presets ship their own non-empty instructions, and
   * a non-null value replaces them instead of adding to them.
   */
  private collaboration(session: NativeSession) {
    return { mode: session.state.mode, settings: {
      model: session.model,
      reasoning_effort: session.options.effort && session.options.effort !== 'default' ? session.options.effort : null,
      developer_instructions: null,
    } };
  }

  /** Ordinary turns and goal activation resolve the saved model while preserving the requested effort. */
  private async configureModel(session: NativeSession, context: ProviderRuntimeContext, selection?: CodexModelSelection): Promise<void> {
    session.model = selection?.model ?? await context.resolveResumeModel(session.id, session.options.model) ?? session.model;
  }

  /**
   * Reads the inference route a native thread really runs with.
   *
   * Only the native thread is authoritative here: a persisted
   * `modelSelection` is a target for a future branch, not evidence of the
   * service the existing rollout uses.
   */
  private async readNativeRoute(threadId: string): Promise<CodexModelSelection | null> {
    const result = await this.client.request('thread/read', { threadId }) as { thread?: AnyRecord } | undefined;
    const thread = result?.thread;
    const modelProvider = typeof thread?.modelProvider === 'string' ? thread.modelProvider : '';
    // Older rollouts can name a provider without a model. The provider alone is
    // still the thread's actual route, and treating a missing model as "no
    // route" would hide exactly the mismatch this check exists for.
    if (!modelProvider) return null;
    return { modelProvider, model: typeof thread?.model === 'string' && thread.model ? thread.model : null };
  }

  /**
   * Resolves and remembers the route a native thread really runs with.
   * A loaded session already reports it; otherwise one read is issued. The
   * remembered copy keeps the route visible in a rejection snapshot even when
   * no session was loaded.
   */
  private async resolveNativeRoute(sessionId: string, threadId: string | null): Promise<CodexModelSelection | null> {
    if (!threadId) return null;
    const loaded = this.sessions.get(sessionId);
    const route = loaded?.threadId === threadId && loaded.modelProvider
      ? { modelProvider: loaded.modelProvider, model: loaded.model || null }
      : await this.readNativeRoute(threadId);
    if (route) this.nativeRoutes.set(sessionId, route);
    return route;
  }

  /**
   * Refuses a persisted selection that names another service than the native
   * thread already runs.
   *
   * Codex cannot change a thread's provider on resume — hot or cold — so this
   * must be an explicit branch instead of a silent service switch or a fallback
   * to the CLI default. Checked before any release/unload, Worker preparation or
   * Goal activation so the source thread and its owner stay untouched. The
   * actual route is remembered for the rejection snapshot, while the pending
   * selection stays published as the branch target the UI can recover from.
   */
  private async assertSelectionMatchesNative(sessionId: string, threadId: string | null, selection?: CodexModelSelection): Promise<void> {
    // Only the app-server runtime has native thread routes to compare against;
    // an SDK selection is applied by that runtime's own process.
    if (!selection || !threadId || this.settings.get(sessionId).runtime !== 'app-server') return;
    // An unreadable route is left to the post-resume response check; refusing
    // here would block sessions whose native metadata is not available yet.
    const route = await this.resolveNativeRoute(sessionId, threadId);
    if (!route) return;
    if (route.modelProvider === selection.modelProvider) return;
    throw new AppError(`This conversation runs on "${route.modelProvider}". Create a branch to use "${selection.modelProvider}".`, {
      code: 'CODEX_MODEL_PROVIDER_FORK_REQUIRED',
      statusCode: 409,
    });
  }

  /**
   * Converts the composer's approved plan into the prompt of this turn.
   *
   * `thread/prepareApprovedPlan` (already enabled by the `experimentalApi`
   * initialize capability) creates no turn: it only translates the exact
   * markdown the user approved into the prompt `turn/start` must submit. A
   * build that does not implement the method, or an empty conversion, fails
   * loudly instead of falling back to sending the raw markdown.
   */
  private async prepareApprovedPlan(session: NativeSession, plan: CodexApprovedPlan): Promise<string> {
    let result: AnyRecord | undefined;
    try {
      result = await this.client.request('thread/prepareApprovedPlan', {
        threadId: session.threadId,
        markdown: plan.markdown,
      }) as AnyRecord | undefined;
    } catch (error) {
      if (isUnknownMethodError(error)) {
        throw new AppError('This Codex CLI build does not support native plan handoff. Update the bundled CLI and try again.', {
          code: 'CODEX_PLAN_HANDOFF_UNSUPPORTED', statusCode: 501,
        });
      }
      throw error;
    }
    const prompt = typeof result?.prompt === 'string' ? result.prompt : '';
    if (!prompt.trim()) {
      throw new AppError('Codex did not return a prompt for the approved plan. No message was sent.', {
        code: 'CODEX_PLAN_HANDOFF_FAILED', statusCode: 502,
      });
    }
    return prompt;
  }

  /**
   * Ends a run whose approved plan never became a prompt.
   *
   * No native turn exists at this point, so there is nothing to interrupt or
   * reconcile: the run reports the provider's own error and its terminal frame
   * directly, which also releases the gateway's run slot.
   */
  private failApprovedPlan(session: NativeSession, writer: ProviderRuntimeWriter, error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    session.state.phase = 'failed';
    session.state.error = message;
    this.publish(session);
    writer.send(createNormalizedMessage({ provider: 'codex', sessionId: session.id, kind: 'error', content: message }));
    writer.send({ ...createCompleteMessage({ provider: 'codex', sessionId: session.id, exitCode: 1 }), success: false, turnId: null });
    notifyRunFailed({
      userId: writer.userId ?? null,
      provider: 'codex',
      sessionId: session.options.sessionId ?? session.id,
      sessionName: session.options.sessionSummary ?? null,
      error: error instanceof Error ? error : new Error(message),
    });
  }

  private newTurn(session: NativeSession, writer: ProviderRuntimeWriter, id: string | null, composerPredictions = false, workerBatchId?: string): NativeTurn {
    let finish!: () => void;
    const done = new Promise<void>((resolve) => { finish = resolve; });
    const previous = session.turn;
    if (previous) this.discardPendingCommandOutput(previous);
    const turn: NativeTurn = {
      id, writer, done, finish, terminal: false, items: new Map(), composerPredictions, workerBatchId,
      pendingSteers: new Set(), pendingCommandOutputs: new Set(), commandOutputTimer: null,
    };
    // Anything still pending belongs to the turn this one replaces, including
    // a suggestion already shown for it, and a handoff captured for it.
    this.clearPrediction(session);
    session.yieldTurnId = null;
    session.turn = turn;
    session.writer = writer;
    session.state.turnId = id;
    session.state.error = undefined;
    session.state.phase = session.stopRequested ? 'stopping' : id ? 'running' : 'starting';
    return turn;
  }

  async run(command: string, options: AnyRecord, writer: ProviderRuntimeWriter, context: ProviderRuntimeContext): Promise<void> {
    const sessionId = options.sessionId ?? randomUUID();
    const stopVersion = this.stopVersions.get(sessionId) ?? 0;
    // Register before the first await so a process Stop also reaches runs
    // waiting for a control before they have a NativeSession.
    this.stopVersions.set(sessionId, stopVersion);
    // A confirmed provider/model choice is one snapshot for this turn. Changes
    // made while setup or inference is running belong to the following turn.
    await this.controls.get(sessionId)?.catch(() => {});
    if (stopVersion !== (this.stopVersions.get(sessionId) ?? 0)) {
      writer.send(createCompleteMessage({ provider: 'codex', sessionId, exitCode: 0, aborted: true }));
      return;
    }
    const selection = this.settings.get(sessionId).modelSelection;
    if (selection?.model === null) throw new AppError('Choose a model before sending a prompt.', {
      code: 'CODEX_MODEL_REQUIRED', statusCode: 409,
    });
    let session: NativeSession;
    try {
      // A conversation can only run where its native thread already runs. The
      // selection may name another service the user wants to branch onto, so
      // refuse before tearing anything down or preparing a Worker owner.
      await this.assertSelectionMatchesNative(sessionId, context.resolveProviderSessionId(sessionId), selection);
      if (stopVersion !== (this.stopVersions.get(sessionId) ?? 0)) {
        throw new AppError('Codex app-server was stopped.', { code: 'CODEX_APP_SERVER_STOPPED', statusCode: 409 });
      }
      session = await this.ensure(sessionId, options, writer, context, selection);
    } catch (error) {
      if (stopVersion !== (this.stopVersions.get(sessionId) ?? 0) && error instanceof AppError
        && ['CODEX_APP_SERVER_STOPPED', 'CODEX_APP_SERVER_SESSION_CLOSED'].includes(error.code)) {
        writer.send(createCompleteMessage({ provider: 'codex', sessionId, exitCode: 0, aborted: true }));
        return;
      }
      if (selection && stopVersion === (this.stopVersions.get(sessionId) ?? 0)) {
        this.settings.update(sessionId, { queueHeld: true });
        const state: CodexSessionState = { ...this.getState(sessionId), phase: 'failed', error: error instanceof Error ? error.message : String(error) };
        const loaded = this.sessions.get(sessionId);
        if (loaded) Object.assign(loaded.state, { phase: state.phase, error: state.error });
        this.failures.set(sessionId, { state, writer });
        writer.send(createNormalizedMessage({ provider: 'codex', sessionId, kind: 'status', text: 'codex_control', codexState: state }));
      }
      throw error;
    }
    // Stop may have finished while thread initialization was still pending. Only
    // a new user submission, captured after that Stop, may clear its intent.
    if (stopVersion !== (this.stopVersions.get(sessionId) ?? 0)) {
      writer.send({ ...createCompleteMessage({ provider: 'codex', sessionId, exitCode: 0, aborted: true }), stopping: session.state.phase !== 'idle' });
      return;
    }
    const workerWakeup = options.workerWakeup === true;
    // An automatic Worker wake-up may continue only an active, unpaused owner;
    // it must never clear a Stop or a held queue.
    if (workerWakeup && (session.stopRequested || this.settings.get(sessionId).queueHeld)) {
      throw new AppError('The session stopped or is holding its queue.', {
        code: 'CODEX_WORKER_WAKE_STOPPED', statusCode: 409,
      });
    }
    if (session.stopRequested) {
      if (session.stop || session.state.phase !== 'idle') throw new Error('The previous Codex stop has not been confirmed.');
      session.stopRequested = false;
      // Stop cleared the timer; a confirmed explicit turn on the same loaded
      // thread must resume keepalive before its next Worker becomes active.
      this.syncKeepalive();
    }
    // Only an explicit user turn after confirmed cleanup re-activates Worker delivery.
    if (!workerWakeup && options.userTurn === true) {
      await this.workerBridge?.activateSession(sessionId).catch(() => {});
    }
    if (session.turn && !session.turn.terminal) throw new Error('Codex already has an active turn.');
    if (options.collaborationMode === 'plan' || options.collaborationMode === 'default') {
      session.state.mode = options.collaborationMode;
      this.settings.update(sessionId, { mode: options.collaborationMode });
    }
    await this.configureModel(session, context, selection);
    if (stopVersion !== (this.stopVersions.get(sessionId) ?? 0)) {
      writer.send({ ...createCompleteMessage({ provider: 'codex', sessionId, exitCode: 0, aborted: true }), stopping: session.state.phase !== 'idle' });
      return;
    }
    // An approved plan becomes the prompt of this thread's first native turn,
    // so the runtime order is thread/start -> thread/prepareApprovedPlan ->
    // turn/start. A refusal here leaves zero native turns; the target thread
    // stays as it was started, and a retry from the source is a new target.
    const approvedPlan = options.approvedPlan as CodexApprovedPlan | undefined;
    let turnCommand = command;
    if (approvedPlan) {
      try {
        turnCommand = await this.prepareApprovedPlan(session, approvedPlan);
      } catch (error) {
        this.failApprovedPlan(session, writer, error);
        return;
      }
      // The existing Stop fence applies after this await too: a Stop that landed
      // while prepare was in flight ends the run before any turn exists.
      if (stopVersion !== (this.stopVersions.get(sessionId) ?? 0)) {
        writer.send({ ...createCompleteMessage({ provider: 'codex', sessionId, exitCode: 0, aborted: true }), stopping: session.state.phase !== 'idle' });
        return;
      }
    }
    // A Worker wake-up consults its trusted final gate immediately before the
    // native turn exists. A user message that arrived after the Worker batch was
    // claimed defers this turn normally: no native turn is created, so there is
    // no failed state, no error event and no failure notification. The host
    // puts the same batch back to pending and retries it later.
    const deferTurn = typeof options.deferTurn === 'function'
      ? options.deferTurn as () => boolean
      : null;
    if (deferTurn && !deferTurn()) {
      throw new AppError('The Worker wake-up was deferred until the session is idle.', {
        code: 'WORKER_WAKE_DEFERRED', statusCode: 409,
      });
    }
    // An automatic Worker result turn is still the same user-authorized round:
    // it follows the last explicit opt-in instead of hard-coding the option.
    // Every non-wake turn records the choice captured with it for later wakes.
    if (!workerWakeup) session.composerPredictionsOptIn = options.composerPredictions === true;
    // Only the trusted Worker source may identify the batch this turn settles.
    const workerBatchId = workerWakeup && typeof options.workerSource?.batchId === 'string'
      ? options.workerSource.batchId
      : undefined;
    const turn = this.newTurn(session, writer, null,
      workerWakeup ? session.composerPredictionsOptIn : options.composerPredictions === true, workerBatchId);
    // Only this run's own turn carries the callback; the once behaviour lives
    // in the gateway, and a later turn starts without it.
    turn.onInputAccepted = typeof options.onInputAccepted === 'function'
      ? options.onInputAccepted as () => void
      : undefined;
    this.publish(session);
    try {
      // Recorded before the RPC but inside the guarded block: item notifications
      // can arrive while turn/start is still awaiting its reply, and they must
      // find this identity, while a build failure keeps the existing cleanup.
      const clientUserMessageId: string = options.clientMessageId ?? randomUUID();
      // The prepared plan prompt is both what the native turn receives and what
      // `submittedInput` records, so the native user echo correlates even when it
      // carries no client id.
      const input = buildInput(turnCommand, options.attachments ?? [...(options.images ?? []), ...(options.files ?? [])],
        options.inputSource === 'voice' && !approvedPlan);
      turn.submittedInput = { clientId: clientUserMessageId, input };
      session.inputEpoch += 1;
      // Queue dispatch keeps its receipt reserved until input can actually be
      // delivered. A failed provider resume must leave that message queued.
      options.onTurnStarting?.();
      const starting = this.client.request('turn/start', {
        threadId: session.threadId,
        input,
        clientUserMessageId,
        collaborationMode: this.collaboration(session),
        ...this.turnPermissions(options),
      });
      turn.starting = starting;
      let result: AnyRecord | undefined;
      try {
        // A native terminal can arrive before the proxy acknowledges turn/start;
        // release the run rather than waiting out the acknowledgement budget.
        result = await Promise.race([starting, turn.done.then(() => undefined)]);
      } finally {
        turn.starting = null;
      }
      if (turn.terminal) return;
      if (!result?.turn?.id) throw new Error('Codex did not return a turn id.');
      session.historyReady = true;
      turn.id = result.turn.id;
      // A returned turn id is native proof this exact input was accepted. A
      // short turn may already have completed before this acknowledgement; the
      // matching `turn/started` then already consumed the same callback.
      const acceptOnAck = turn.onInputAccepted;
      if (acceptOnAck) { turn.onInputAccepted = undefined; acceptOnAck(); }
      if (!turn.terminal) {
        session.state.turnId = turn.id;
        session.state.phase = session.stopRequested ? 'stopping' : 'running';
        this.publish(session);
      }
      // Let the Stop that is already settling observe this id; a Stop that
      // already returned uncertain owns no coordinator, so reconcile it here.
      if (session.stopRequested) {
        const continuing = session.stop;
        if (continuing) await continuing;
        if (this.sessions.get(session.id) === session && session.turn === turn
          && session.stopRequested && !session.stop && session.state.phase !== 'idle') {
          void this.abort(session.id, false);
        }
      }
      await turn.done;
    } catch (error) {
      if (turn.terminal && error instanceof AppError && error.code === 'CODEX_APP_SERVER_STOPPED') return;
      // An uncertain start must be reconciled instead of opening a duplicate turn.
      if (error instanceof AppError && error.code === 'CODEX_APP_SERVER_TIMEOUT') {
        // A native terminal or a turn/started id proves this turn exists; a
        // slow proxy acknowledgement is not an uncertain stop. Only an RPC with
        // no native evidence keeps the resultUnknown/stopFailed protection.
        if (!turn.terminal && !turn.id) {
          session.state.phase = 'stopFailed';
          session.state.error = error.message;
          this.publish(session);
        }
        await turn.done;
      } else {
        this.complete(session, 'failed', error instanceof Error ? error.message : String(error));
        throw error;
      }
    }
  }

  private complete(session: NativeSession, status: string, error?: string): void {
    const turn = session.turn;
    if (!turn || turn.terminal) return;
    // A coalesced command snapshot is part of this turn's output, so it must
    // precede the terminal frame; the timer cannot outlive the turn.
    this.flushPendingCommandOutput(session, turn, turn.id ?? 'starting');
    turn.terminal = true;
    session.yieldTurnId = null;
    if (turn.id) session.completedTurns.add(turn.id);
    if (session.completedTurns.size > 100) session.completedTurns.delete(session.completedTurns.values().next().value!);
    this.cancelRequests(session, turn.id ?? undefined, session.threadId ?? undefined);
    session.state.turnId = null;
    session.state.phase = session.stopRequested ? 'stopping' : status === 'failed' ? 'failed' : 'idle';
    // An explicit handoff is not a user Stop: its native terminal is still real, but the
    // outward completion clears busy without the stop notice, aborted flag or suggestion.
    // Only the expected interrupted terminal is a handoff: a native failure, a user Stop, or a
    // Goal that became active while the interrupt was in flight keeps its own meaning.
    const handoff = turn.handoff === true
      && status === 'interrupted'
      && !error
      && !session.stopRequested
      && session.state.goal?.status !== 'active';
    if (handoff) {
      turn.pendingYieldItemId = null;
    } else if (turn.pendingYieldItemId) {
      this.flushPendingYieldItem(session, turn, turn.id ?? 'starting');
    }
    if (error) {
      session.state.error = error;
      turn.writer.send(createNormalizedMessage({ provider: 'codex', sessionId: session.id, kind: 'error', content: error }));
    } else if (status === 'completed' && !session.stopRequested) {
      // A normal completion supersedes an earlier startup-acknowledgement
      // warning; a failed or stopped turn keeps its own error instead.
      session.state.error = undefined;
    }
    this.publish(session);
    if (handoff && turn.id) {
      // Persist synchronously before `complete` triggers a history refresh so live
      // and reopened transcripts agree immediately; isolate DB errors so terminal
      // completion and Worker wake-up never stall.
      try {
        this.settings.recordWorkerHandoffTurn?.(session.id, turn.id);
      } catch (recordError) {
        console.warn(`[CodexAppServer] Failed to record Worker handoff for ${session.id}/${turn.id}:`, recordError);
      }
      turn.writer.send(createCodexWorkerHandoffMessage(session.id, turn.id));
    }
    const success = status === 'completed' && !['blocked', 'usageLimited', 'budgetLimited'].includes(session.state.goal?.status ?? '');
    turn.writer.send({ ...createCompleteMessage({ provider: 'codex', sessionId: session.id, exitCode: status === 'failed' ? 1 : 0, aborted: !handoff && status === 'interrupted', workerHandoff: handoff }),
      goalActive: session.state.goal?.status === 'active', stopping: session.stopRequested, turnId: turn.id,
      success });
    // Exactly one terminal notice per actual run: a goal-continued turn belongs
    // to the same run, so only the turn that ends it reports, and the goal guard
    // keeps automatic continuations from sending their own.
    const notice = { userId: turn.writer.userId ?? null, provider: 'codex', sessionId: session.options.sessionId ?? session.id, sessionName: session.options.sessionSummary ?? null };
    if (handoff) {
      // The Worker outbox owns the next turn; no run-stopped or completed push belongs here.
    } else if (status === 'failed') {
      if (session.state.goal?.status !== 'active') notifyRunFailed({ ...notice, error: error ?? 'Codex turn failed.' });
    } else if (session.stopRequested) {
      // A Stop ends this run; the same one-shot path the SDK adapter reports.
      notifyRunStopped({ ...notice, stopReason: 'aborted' });
    } else if (status === 'completed' && session.state.goal?.status !== 'active') {
      notifyRunStopped({ ...notice, stopReason: session.state.goal?.status ?? 'completed' });
    }
    // Only an ordinary, successful, still-live turn asks for a suggestion. A
    // failed, interrupted, stopping or goal-continued turn, or a runtime the
    // user has already left, must never start one. The prediction itself is an
    // ordinary model turn on an ephemeral fork, so it is detached from this
    // run promise and can never fail, delay or extend the user's turn.
    if (!handoff && turn.composerPredictions && success && !session.stopRequested && !error
      && session.state.goal?.status !== 'active' && this.sessions.get(session.id) === session) {
      this.requestPredictionAfterWorkers(session, turn);
    }
    turn.finish();
    // The turn is terminal and history is on disk; its item snapshots are no
    // longer needed for live aggregation or replay.
    turn.items.clear();
  }

  /**
   * Holds one prediction until this parent's Worker round is settled.
   *
   * A dispatch turn ends while its Workers still run, and a single finished
   * Worker or soft reminder can wake the parent before its siblings finish.
   * Neither may produce a suggestion: only when the owner has no non-terminal
   * run and no pending result outside the batch this turn is handling does the
   * final result-handling turn predict. A follow-up Worker dispatched by that
   * turn keeps the same deferral.
   *
   * Ordinary chats without Worker ownership have no bridge to consult and
   * keep the original synchronous timing.
   */
  private requestPredictionAfterWorkers(session: NativeSession, turn: NativeTurn): void {
    if (!turn.id) return;
    const bridge = this.workerBridge;
    if (!session.state.workerEnabled || !bridge?.hasUnsettledWorkers) {
      this.requestPrediction(session, turn.id);
      return;
    }
    void bridge.hasUnsettledWorkers(session.id, turn.workerBatchId).then((unsettled) => {
      // A Worker lookup is asynchronous: a new turn, Stop, runtime close or
      // goal change in that gap must not resurrect this finished turn's hint.
      if (unsettled || this.sessions.get(session.id) !== session || session.turn !== turn
        || session.stopRequested || session.state.goal?.status === 'active') return;
      this.requestPrediction(session, turn.id);
    }).catch(() => {
      // An unavailable or rejected Worker query leaves the round unknown. No
      // suggestion is safer than treating an unknown round as settled.
    });
  }

  /**
   * Clears the session's prediction state and aborts its request. Every point
   * that ends the turn it belongs to (new turn, stop, runtime handoff, process
   * exit, close) calls this so a late fork or result cannot resurrect an old
   * suggestion.
   */
  private clearPrediction(session: NativeSession): void {
    session.prediction?.controller.abort();
    if (session.prediction?.timer) clearTimeout(session.prediction.timer);
    session.prediction = null;
    if (session.state.prediction) session.state.prediction = undefined;
  }

  private settlePrediction(
    session: NativeSession,
    request: NativePredictionRequest,
    value:
      | { status: 'ready'; text: string }
      | { status: 'unavailable'; reason: CodexComposerPredictionReason; error?: string },
  ): void {
    // Identity is re-checked at the point of use: a stale result for a previous
    // turn, a replaced request, or a closed/replaced session must not publish.
    if (session.prediction !== request || this.sessions.get(session.id) !== session) return;
    if (request.timer) clearTimeout(request.timer);
    session.prediction = null;
    session.state.prediction = { sourceTurnId: request.sourceTurnId, ...value };
    this.publish(session);
  }

  /**
   * Starts one detached prediction request for a completed parent turn.
   *
   * The UI is moved to `pending` immediately, then the remote configuration and
   * the parent's eligibility decide whether an ephemeral fork is created. No
   * path substitutes a fresh thread, and no path joins the run promise.
   */
  private requestPrediction(session: NativeSession, sourceTurnId: string | null): void {
    const threadId = session.threadId;
    if (!sourceTurnId || !threadId) return;
    // Never restart a stopped app-server merely to fetch a suggestion. A client
    // without status (scripted tests) is assumed live.
    if (!this.connectionLive()) return;
    this.clearPrediction(session);
    if (!this.predictionSupported()) {
      session.state.prediction = { sourceTurnId, status: 'unavailable', reason: 'unsupported' };
      this.publish(session);
      return;
    }
    if (!this.predictionsEligible(session)) {
      session.state.prediction = { sourceTurnId, status: 'unavailable', reason: 'ineligible' };
      this.publish(session);
      return;
    }
    const request: NativePredictionRequest = { threadId, sourceTurnId, controller: new AbortController() };
    session.prediction = request;
    session.state.prediction = { sourceTurnId, status: 'pending' };
    this.publish(session);
    // One overall deadline covers the remote config, any token refresh, the fork
    // and the turn. When it fires, the whole request is aborted and reported as
    // a timeout; the executor's own deadline no longer has to bound config I/O.
    request.timer = setTimeout(() => {
      request.controller.abort();
      this.settlePrediction(session, request, { status: 'unavailable', reason: 'timeout', error: 'Prediction timed out.' });
    }, Math.max(1, this.predictionTimeoutMs));
    request.timer.unref?.();
    void this.runPrediction(session, request).catch(() => {
      // Every failure is classified into the snapshot; nothing reaches chat.
      this.settlePrediction(session, request, { status: 'unavailable', reason: 'request_failed' });
    }).finally(() => { if (request.timer) clearTimeout(request.timer); });
  }

  /**
   * Resolves configuration, checks this parent's eligibility and forks.
   *
   * The parent thread is never resumed or modified here: its mode, model and
   * provider were established by `ensure`, and a stopped session is never
   * restarted just to check whether it could accept a prediction.
   */
  private async runPrediction(session: NativeSession, request: NativePredictionRequest): Promise<void> {
    const { signal } = request.controller;
    const unavailable = (reason: CodexComposerPredictionReason) =>
      this.settlePrediction(session, request, { status: 'unavailable', reason });

    if (!this.predictionsEligible(session)) {
      unavailable('ineligible');
      return;
    }
    const loaded = await this.configProvider.load({
      signal,
      // app-server owns token refresh: ask it to refresh, then the loader
      // re-reads auth.json itself rather than writing credentials anywhere.
      refreshCredentials: async () => {
        if (!this.connectionLive()) throw new Error('Codex app-server is not running.');
        await this.client.request('account/read', { refreshToken: true });
      },
    });
    if (signal.aborted) return;
    // Eligibility may have changed while the remote config was loading: a Plan
    // switch or an active Goal must not start a fork after the fact.
    if (session.prediction !== request || this.sessions.get(session.id) !== session) return;
    if (!this.predictionsEligible(session)) {
      unavailable('ineligible');
      return;
    }
    if (loaded.status !== 'ready') {
      unavailable(loaded.reason);
      return;
    }
    const config = loaded.config;
    if (!config.isEnabled || config.unsupportedModels.includes(session.model)) {
      unavailable('ineligible');
      return;
    }
    const rate = config.liveSampleRate ?? config.sampleRate;
    // A sampling miss is an ordinary "no suggestion", not an account/model
    // ineligibility: the user did nothing wrong, the draw simply declined.
    if (rate < 1 && this.random() >= rate) {
      unavailable('empty');
      return;
    }
    const outcome = await this.predictions.generate({
      parentThreadId: request.threadId,
      sourceTurnId: request.sourceTurnId,
      config,
      model: session.model,
      modelProvider: session.modelProvider,
      isolateMcp: session.state.workerEnabled === true,
      effort: this.effortOf(session),
      signal,
    });
    if (signal.aborted) return;
    if (outcome.status === 'ready') {
      this.settlePrediction(session, request, { status: 'ready', text: outcome.text });
      return;
    }
    unavailable(outcome.reason);
  }

  /**
   * Whether this parent turn may still produce a prediction.
   *
   * Plan mode and an active Goal are user-intent boundaries: neither may start
   * or keep a suggestion. A non-OpenAI provider is likewise excluded. Checked
   * both when a prediction is requested and again after any asynchronous
   * configuration load.
   */
  private predictionsEligible(session: NativeSession): boolean {
    const selected = this.settings.get(session.id).modelSelection;
    return session.state.mode !== 'plan'
      && session.state.goal?.status !== 'active'
      && (!selected || selected.modelProvider === session.modelProvider && selected.model === session.model)
      && this.providerEligible(session.modelProvider);
  }

  /** Effective reasoning effort of the parent turn; `default` means unset. */
  private effortOf(session: NativeSession): string | null {
    const effort = session.options.effort;
    return typeof effort === 'string' && effort !== 'default' ? effort : null;
  }

  /** True when this connection may still accept RPCs, without starting one. */
  private connectionLive(): boolean {
    return !this.client.status || this.client.status.running;
  }

  /** One runtime-level timer, only while a Worker-enabled thread is loaded. */
  private syncKeepalive(): void {
    const eligible = [...this.sessions.values()].some((session) => session.state.workerEnabled
      && !session.stopRequested && !['stopping', 'stopFailed'].includes(session.state.phase));
    if (!eligible) this.stopKeepalive();
    else this.startKeepalive();
  }

  private startKeepalive(): void {
    if (this.keepaliveTimer || this.keepaliveIntervalMs <= 0) return;
    const generation = ++this.keepaliveGeneration;
    const timer = setInterval(() => { void this.refreshKeepalive(generation); }, this.keepaliveIntervalMs);
    timer.unref?.();
    this.keepaliveTimer = timer;
  }

  private stopKeepalive(): void {
    this.keepaliveGeneration += 1;
    if (this.keepaliveTimer) clearInterval(this.keepaliveTimer);
    this.keepaliveTimer = null;
    this.keepalivePending = false;
  }

  /**
   * Sends one loaded-list RPC only when this runtime still has an active
   * Worker and the existing app-server is ready. It never spawns a proxy,
   * publishes UI state, or touches the parent's turn/phase/queue.
   */
  private async refreshKeepalive(generation: number): Promise<void> {
    if (generation !== this.keepaliveGeneration || this.keepalivePending) return;
    const sessions = [...this.sessions.values()].filter((session) => session.state.workerEnabled
      && session.threadId && !session.stopRequested && !['stopping', 'stopFailed'].includes(session.state.phase));
    if (!sessions.length) { this.stopKeepalive(); return; }
    if (!this.connectionLive()) return;
    this.keepalivePending = true;
    try {
      const active = await Promise.all(sessions.map((session) =>
        this.workerBridge?.hasActiveWorkers(session.id).catch(() => false) ?? false));
      // Stop/close, a proxy exit, or the last Worker may invalidate this check
      // while the bridge is answering.
      const stillEligible = sessions.some((session) => this.sessions.get(session.id) === session
        && !session.stopRequested && !['stopping', 'stopFailed'].includes(session.state.phase));
      if (generation !== this.keepaliveGeneration || !active.some(Boolean) || !stillEligible || !this.connectionLive()) return;
      await this.client.request('thread/loaded/list', {});
    } catch {
      // A timeout or proxy exit is expected during idle recycling; the next
      // tick re-checks Worker activity against the then-current connection.
    } finally {
      this.keepalivePending = false;
    }
  }

  /**
   * Public stable builds from 0.163.0 on carry the prediction fork fields.
   *
   * This is deliberately not the desktop's internal alpha threshold: the
   * adapter needs a documented, stable protocol. Unknown and prerelease
   * identities stay unsupported so no build silently degrades to a plain turn.
   */
  private predictionSupported(): boolean {
    return supportsComposerPredictions(this.readCliVersion());
  }

  private planHandoffSupported(): boolean {
    return supportsPlanHandoff(this.readCliVersion());
  }

  private onNotification(frame: CodexRpcFrame): void {
    const p = frame.params ?? {};
    // A composer prediction lives on a temporary ephemeral fork. Its events are
    // read by that executor alone and must never touch the parent transcript,
    // child set, turn state or queue.
    if (this.predictions.ownsThread(p.threadId)) return;
    // A late `thread/started` can arrive after its fork acknowledgement; the
    // analytics source identifies it even when the id is not yet known here.
    if (frame.method === 'thread/started' && p.thread?.threadSource === 'composer_predictions') return;
    if (frame.method === 'thread/closed') this.threadClosures.get(p.threadId)?.();
    if (frame.method === 'turn/completed') {
      const key = `${p.threadId}:${p.turn?.id}`;
      this.nativeTerminals.add(key);
      if (this.nativeTerminals.size > 1000) this.nativeTerminals.delete(this.nativeTerminals.values().next().value!);
      this.terminalWaiters.get(key)?.();
      this.terminalWaiters.delete(key);
    }
    if (frame.method === 'thread/started') {
      const parent = p.thread?.parentThreadId ?? p.thread?.source?.subagent?.thread_spawn?.parent_thread_id;
      const owner = [...this.sessions.values()].find((candidate) => candidate.threadId === parent || candidate.children.has(parent));
      if (owner && p.thread?.id) {
        owner.children.add(p.thread.id);
        if (owner.stopRequested && !owner.stop) void this.abort(owner.id);
      }
      return;
    }
    const session = [...this.sessions.values()].find((candidate) => candidate.threadId === p.threadId || candidate.children.has(p.threadId));
    if (!session) return;
    if (frame.method === 'serverRequest/resolved') {
      for (const request of this.requests.values()) if (request.session === session && request.threadId === p.threadId && request.rpcId === p.requestId) this.cancelRequest(request);
      return;
    }
    // Child interactions belong to this UI session, but child turns and goals
    // must never replace the parent's execution state or complete its writer.
    if (session.threadId !== p.threadId) {
      if (frame.method === 'turn/completed') this.cancelRequests(session, p.turn?.id, p.threadId);
      if (frame.method === 'thread/closed') {
        this.cancelRequests(session, undefined, p.threadId);
        session.children.delete(p.threadId);
      }
      return;
    }
    if (frame.method === 'thread/goal/updated' || frame.method === 'thread/goal/cleared') {
      // A saved goal must not keep a disabled deployment's ordinary chat busy.
      session.state.goal = !isCodexGoalEnabled() || frame.method.endsWith('cleared') ? null : p.goal;
      // An active Goal owns the conversation; no suggestion may start or remain.
      if (session.state.goal?.status === 'active') this.clearPrediction(session);
      this.publish(session);
      return;
    }
    if (frame.method === 'thread/tokenUsage/updated') {
      const usage = p.tokenUsage ?? p.usage;
      // Like Codex TUI, context occupancy uses the last request, not lifetime usage.
      // This is a thread notification and can arrive after turn/completed.
      if (usage?.last) (session.turn?.writer ?? session.writer).send(createNormalizedMessage({ provider: 'codex', sessionId: session.id, kind: 'status', text: 'token_budget',
        tokenBudget: { used: usage.last.totalTokens, total: usage.modelContextWindow, inputTokens: usage.last.inputTokens, outputTokens: usage.last.outputTokens } }));
      return;
    }
    const turnId: string | undefined = p.turnId ?? p.turn?.id;
    if (frame.method === 'turn/started') {
      if (!turnId || session.completedTurns.has(turnId)) return;
      if (!session.turn || session.turn.terminal) this.newTurn(session, session.writer.nextTurn?.() ?? session.writer, turnId);
      if (session.turn!.id && session.turn!.id !== turnId) return;
      session.historyReady = true;
      session.turn!.id = turnId;
      // The matching native turn exists: this turn's submitted input was
      // accepted even if `turn/start` has not acknowledged yet (short turns can
      // finish first). Consumed once here so a later acknowledgement is a no-op.
      if (session.turn!.onInputAccepted) {
        const acceptOnStart = session.turn!.onInputAccepted;
        session.turn!.onInputAccepted = undefined;
        acceptOnStart();
      }
      session.state.turnId = turnId;
      session.state.phase = session.stopRequested ? 'stopping' : 'running';
      // A running native turn proves the start was accepted; retire the stale
      // startup-timeout warning. A stopping or failed turn keeps its own error.
      if (!session.stopRequested) session.state.error = undefined;
      this.publish(session);
      if (session.stopRequested) {
        void this.interrupt(session, session.turn!).then(() => { if (!session.stop) void this.abort(session.id); })
          .catch((error: Error) => { session.state.error = error.message; session.state.phase = 'stopFailed'; this.publish(session); });
      }
      return;
    }
    const turn = session.turn;
    if (!turn || turn.terminal || (turnId && turn.id && turnId !== turn.id)) return;
    if (frame.method === 'turn/completed') { if (!turn.id && turnId) turn.id = turnId; this.complete(session, p.turn.status, p.turn.error?.message); return; }
    if (frame.method === 'error') {
      if (!p.willRetry) turn.writer.send(createNormalizedMessage({ provider: 'codex', sessionId: session.id, kind: 'error', content: p.error?.message ?? 'Codex error' }));
      return;
    }
    if (frame.method === 'turn/plan/updated') {
      turn.writer.send(createNormalizedMessage({ provider: 'codex', sessionId: session.id, id: `codex:${turn.id}:steps`, kind: 'tool_use', toolName: 'TodoWrite', toolId: `codex:${turn.id}:steps`,
        toolInput: { todos: (p.plan ?? []).map((step: AnyRecord) => ({ content: step.step, status: step.status === 'inProgress' ? 'in_progress' : step.status })) } }));
      return;
    }
    // A completion is the authoritative final snapshot for this one command,
    // so it supersedes that command's pending snapshot. Only that id is
    // dropped: flushing every pending command here would let a burst of short
    // commands defeat the coalescing timer for unrelated long output.
    const completedCommandId = frame.method === 'item/completed' && p.item?.type === 'commandExecution'
      ? String(p.item.id ?? '')
      : '';
    if (completedCommandId) turn.pendingCommandOutputs.delete(completedCommandId);
    let item: AnyRecord | undefined;
    if (frame.method === 'item/started' || frame.method === 'item/completed') {
      const snapshot: AnyRecord = { ...p.item, completed: frame.method === 'item/completed' };
      if (snapshot.type === 'commandExecution') boundCommandOutput(snapshot);
      item = snapshot;
    } else if (p.itemId && typeof p.delta === 'string') {
      const existing = turn.items.get(p.itemId);
      // Once the live prefix is capped, further deltas cannot change the
      // snapshot; discard them without copying or scheduling another flush.
      if (frame.method === 'item/commandExecution/outputDelta'
        && existing?.[COMMAND_OUTPUT_TRUNCATED] === true) {
        return;
      }
      item = { ...existing, id: p.itemId };
      if (frame.method === 'item/agentMessage/delta' || frame.method === 'item/plan/delta') {
        item.type = frame.method.includes('/plan/') ? 'plan' : 'agentMessage';
        item.text = (item.text ?? '') + p.delta;
      } else if (frame.method === 'item/reasoning/summaryTextDelta' || frame.method === 'item/reasoning/textDelta') {
        item.type = 'reasoning';
        const field = frame.method.includes('summary') ? 'summary' : 'content';
        const index = p.summaryIndex ?? p.contentIndex ?? 0;
        item[field] = [...(item[field] ?? [])];
        item[field][index] = (item[field][index] ?? '') + p.delta;
      } else if (frame.method === 'item/commandExecution/outputDelta') {
        item.type = 'commandExecution';
        appendCommandOutput(item, p.delta);
      } else return;
    }
    if (item?.id) {
      if (item.type === 'collabAgentToolCall' && item.tool === 'spawnAgent') for (const child of item.receiverThreadIds ?? []) if (child !== session.threadId) session.children.add(child);
      if (item.type === 'userMessage') this.correlateSubmittedInput(turn, item);
      if (item.type === 'userMessage' && item.clientId) {
        this.confirmSteer(session.id, item.clientId);
        // A native echo proves this steer actually entered the turn, so a later interrupt can
        // no longer drop it. Only the synthetic outward event and an RPC acknowledgement are
        // not proof; those never reach this native notification path.
        turn.pendingSteers.delete(item.clientId);
      }
      turn.items.set(item.id, item);
      const effectiveTurnId = turn.id ?? turnId ?? 'starting';
      const itemId = String(item.id);
      if (frame.method === 'item/commandExecution/outputDelta') {
        this.scheduleCommandOutputFlush(session, turn, itemId);
        return;
      }
      if (isPureCodexWorkerYieldAppServerItem(item)) {
        if (turn.pendingYieldItemId && turn.pendingYieldItemId !== itemId) {
          this.flushPendingYieldItem(session, turn, effectiveTurnId);
        }
        turn.pendingYieldItemId = itemId;
        if (item.completed && (!turn.handoff || session.stopRequested)) {
          this.flushPendingYieldItem(session, turn, effectiveTurnId);
        }
        return;
      }
      for (const message of normalizeAppServerItem(item, session.id, effectiveTurnId)) turn.writer.send(message);
    }
  }

  /** Flushes the held pure `worker_yield` snapshot from `turn.items` once handoff is ruled out. */
  private flushPendingYieldItem(session: NativeSession, turn: NativeTurn, turnId: string): void {
    const itemId = turn.pendingYieldItemId;
    turn.pendingYieldItemId = null;
    if (!itemId) return;
    const held = turn.items.get(itemId);
    if (!held) return;
    for (const message of normalizeAppServerItem(held, session.id, turnId)) turn.writer.send(message);
  }

  /** Coalesces a command's deltas into one latest-state snapshot per cadence. */
  private scheduleCommandOutputFlush(session: NativeSession, turn: NativeTurn, itemId: string): void {
    turn.pendingCommandOutputs.add(itemId);
    if (turn.commandOutputTimer) return;
    turn.commandOutputTimer = setTimeout(() => {
      turn.commandOutputTimer = null;
      this.flushPendingCommandOutput(session, turn, turn.id ?? 'starting');
    }, COMMAND_OUTPUT_FLUSH_MS);
    turn.commandOutputTimer.unref?.();
  }

  /**
   * Emits the latest coalesced snapshot for every dirty command. Called by the
   * cadence timer and at turn completion or interruption; a terminal turn
   * never emits afterwards.
   */
  private flushPendingCommandOutput(session: NativeSession, turn: NativeTurn, turnId: string): void {
    if (turn.commandOutputTimer) {
      clearTimeout(turn.commandOutputTimer);
      turn.commandOutputTimer = null;
    }
    if (turn.terminal || turn.pendingCommandOutputs.size === 0) {
      turn.pendingCommandOutputs.clear();
      return;
    }
    const itemIds = [...turn.pendingCommandOutputs];
    turn.pendingCommandOutputs.clear();
    for (const itemId of itemIds) {
      const item = turn.items.get(itemId);
      if (!item || item.completed) continue;
      for (const message of normalizeAppServerItem(item, session.id, turnId)) turn.writer.send(message);
    }
  }

  /** Drops a replaced turn's un-emitted command snapshots and timer. */
  private discardPendingCommandOutput(turn: NativeTurn): void {
    if (turn.commandOutputTimer) clearTimeout(turn.commandOutputTimer);
    turn.commandOutputTimer = null;
    turn.pendingCommandOutputs.clear();
  }

  /**
   * Gives a native user item the identity this adapter submitted under.
   *
   * A provider-supplied `clientId` is always authoritative. When it names this
   * adapter's own submission, that item owns the submission, so a later item
   * with equal text cannot claim it; the matching ID alone is sufficient, since
   * the provider may normalize the displayed content. Otherwise the item
   * inherits the ID already associated with the same native item ID — that is
   * how a `completed` snapshot repeats what `started` established — and only
   * then may it claim the still-unbound submitted input, provided the content
   * matches what `turn/start` actually received. One native item owns that
   * submission; other items keep their native ID so a repeated-looking turn
   * never reuses it. Turns without a submitted record (autonomous goal
   * continuations) are left untouched.
   */
  private correlateSubmittedInput(turn: NativeTurn, item: AnyRecord): void {
    const submitted = turn.submittedInput;
    if (item.clientId) {
      if (submitted && !submitted.boundItemId && item.clientId === submitted.clientId) {
        submitted.boundItemId = item.id;
      }
      return;
    }

    // A `completed` snapshot repeats the item `started` established; carry the
    // ID that snapshot settled on, whichever source it came from.
    const knownForItem = turn.items.get(item.id)?.clientId;
    if (typeof knownForItem === 'string' && knownForItem.length > 0) {
      item.clientId = knownForItem;
      return;
    }

    if (!submitted) return;

    if (submitted.boundItemId) {
      if (submitted.boundItemId !== item.id) return;
    } else {
      if (!matchesSubmittedInput(item.content, submitted.input)) return;
      submitted.boundItemId = item.id;
    }

    item.clientId = submitted.clientId;
  }

  /**
   * Captures the exact live native turn an explicit `worker_yield` may end.
   *
   * The returned closure is bound to that turn and to the input it had already accepted, so a
   * later turn, a user Stop, or a user steer can never be ended by a handoff that was decided
   * for the old state. A steer the RPC accepted but the model has not received yet has no native
   * user item, so it keeps this method returning null and `interrupt` refusing until the real
   * `userMessage` notification confirms it. `interrupt` sends a native `turn/interrupt` only for
   * that turn and reports `true` once the native RPC acknowledges it; the real `turn/completed`
   * notification still owns the idle transition, so it never marks the session idle itself. An
   * unconfirmed interrupt rejects with the host-facing `WORKER_HANDOFF_UNCONFIRMED` code while
   * keeping the fence.
   */
  prepareWorkerYield(sessionId: string): WorkerYieldHandoff | null {
    const session = this.sessions.get(sessionId);
    const turn = session?.turn;
    if (!session || !turn || !turn.id || turn.terminal) return null;
    if (!this.canEndTurnForHandoff(session)) return null;
    // A steer whose RPC is acknowledged but whose native echo is still pending may still be
    // dropped by an interrupt. Defer the handoff until that input is provably in the turn.
    if (turn.pendingSteers.size > 0) return null;
    const turnId = turn.id;
    const epoch = session.inputEpoch;
    return {
      interrupt: async () => {
        if (this.sessions.get(sessionId) !== session || session.turn !== turn) return false;
        if (turn.terminal || session.inputEpoch !== epoch || !this.canEndTurnForHandoff(session)) return false;
        if (turn.pendingSteers.size > 0) return false;
        // A duplicate handoff for the same turn is already in flight; never resend the RPC.
        if (session.yieldTurnId === turnId) return false;
        // Synchronous, before the RPC: a steer that starts afterwards is rejected with
        // STALE_TURN and its draft stays queued for the next turn.
        session.yieldTurnId = turnId;
        turn.handoff = true;
        try {
          await this.interrupt(session, turn);
        } catch (error) {
          // A timeout or unconfirmed result may still have reached the native turn: keep the
          // fence so a late interrupt cannot end a turn that already accepted new input.
          // Only a deterministic failure proves no interrupt is pending, so it may release.
          if (!this.interruptOutcomeUnknown(error)) {
            if (session.yieldTurnId === turnId) session.yieldTurnId = null;
            turn.handoff = false;
            if (turn.pendingYieldItemId && turn.items.get(turn.pendingYieldItemId)?.completed) {
              this.flushPendingYieldItem(session, turn, turn.id ?? turnId);
            }
            throw error;
          }
          // Report the provider-independent outcome: the host must not interpret Codex
          // transport details. The fence stays, and this never claims idle or delivery.
          throw new AppError('The native turn interrupt was sent but its result is unconfirmed.', {
            code: 'WORKER_HANDOFF_UNCONFIRMED', statusCode: 504,
          });
        }
        // The native completion notification owns the idle transition; a handoff never
        // reports idle on its own, and `true` means only that the RPC was acknowledged.
        return true;
      },
    };
  }

  /**
   * Whether a rejected `turn/interrupt` may still be applied by the native turn.
   *
   * A timeout (or an RPC flagged `resultUnknown`) leaves the request in flight: releasing the
   * handoff fence there would let a late interrupt end a later turn that already took new
   * input. A deterministic rejection cannot be pending, so its fence may be released.
   */
  private interruptOutcomeUnknown(error: unknown): boolean {
    if (!(error instanceof AppError)) return false;
    if (error.code === 'CODEX_APP_SERVER_TIMEOUT') return true;
    return (error.details as { resultUnknown?: unknown } | null | undefined)?.resultUnknown === true;
  }

  /**
   * A handoff may only end a running turn of an enabled Worker session. A user Stop, an active
   * or changing Goal, a paused/held queue and every non-running phase keep the turn alive, so
   * the existing user queue and Goal continuation stay authoritative.
   */
  private canEndTurnForHandoff(session: NativeSession): boolean {
    if (!session.state.workerEnabled || session.state.phase !== 'running') return false;
    if (session.stopRequested || session.goalMutation) return false;
    return session.state.goal?.status !== 'active';
  }

  private async interrupt(session: NativeSession, turn: NativeTurn): Promise<void> {
    if (!turn.id || turn.terminal) return;
    this.assertLiveSession(session);
    await this.client.request('turn/interrupt', { threadId: session.threadId, turnId: turn.id });
  }


  async abort(sessionId: string, invalidateControls = true): Promise<boolean> {
    if (invalidateControls) this.stopVersions.set(sessionId, (this.stopVersions.get(sessionId) ?? 0) + 1);
    // Start both independent cleanups immediately. Worker cleanup must never
    // delay setting native Stop intent or interrupting the native turn.
    const workerCleanup = this.workerBridge
      ? this.workerBridge.stopSession(sessionId, 'session-stop').catch(() => false)
      : Promise.resolve(true);
    const session = this.sessions.get(sessionId);
    if (!session) return await workerCleanup;
    if (session.stop) return (await session.stop) && (await workerCleanup);
    // Stop hides any suggestion immediately, before the native turn confirms.
    this.clearPrediction(session);
    session.stopRequested = true;
    session.state.phase = 'stopping';
    this.settings.update(sessionId, { queueHeld: true });
    this.publish(session);
    const nativeStop = (async () => {
      const deadline = Date.now() + this.stopTimeoutMs;
      // Process exit settles parent/child waits and invalidates their remaining cleanup RPCs.
      let processExited = false;
      let onExit!: () => void;
      const exited = new Promise<void>((resolve) => {
        onExit = () => { processExited = true; resolve(); };
      });
      this.stopExitWaiters.set(onExit, session);
      const exitError = new AppError('Codex app-server session was closed.', { code: 'CODEX_APP_SERVER_SESSION_CLOSED', statusCode: 409 });
      const bounded = async <T>(promise: Promise<T>): Promise<T> => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          const result = await Promise.race([promise, exited.then(() => { throw exitError; }), new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error('Codex has not confirmed the stop. Retry to check its state.')), Math.max(1, deadline - Date.now()));
          })]);
          if (processExited) throw exitError;
          return result;
        } finally { clearTimeout(timer); }
      };
      const request = (method: string, params: AnyRecord): Promise<AnyRecord> => {
        // Check before creating the promise: request() can lazily spawn a process.
        this.assertLiveSession(session);
        return bounded(this.client.request(method, params));
      };
      try {
        await bounded(session.setup ?? Promise.resolve());
        // A goal/set already sent may activate a turn after Stop. Let it settle, then pause it.
        await bounded(session.goalMutation?.catch(() => {}) ?? Promise.resolve());
        let pauseError: unknown;
        if (session.threadId && session.state.goal && !['paused', 'complete'].includes(session.state.goal.status)) {
          try {
            const result = await request('thread/goal/set', { threadId: session.threadId, status: 'paused' });
            session.state.goal = result.goal;
          } catch (error) { pauseError = error; }
        }
        // An unacknowledged start has no native id to interrupt yet. Wait for
        // the RPC to settle or the turn to end natively before reconciling.
        // The starter classifies a rejected RPC as terminal or uncertain.
        const startingTurn = session.turn;
        if (startingTurn && !startingTurn.terminal && !startingTurn.id && startingTurn.starting) {
          await bounded(Promise.race([startingTurn.starting.catch(() => undefined), startingTurn.done]));
        }
        // Retrying an uncertain start recovers its id before interrupting it.
        const pendingTurn = session.turn;
        if (session.threadId && pendingTurn && !pendingTurn.terminal && !pendingTurn.id && !session.setup) {
          const result = await request('thread/read', { threadId: session.threadId, includeTurns: true });
          const active = result.thread?.turns?.find((turn: AnyRecord) => turn.status === 'inProgress');
          if (active) pendingTurn.id = active.id;
        }
        do {
          while (session.turn && !session.turn.terminal) {
            const turn = session.turn;
            try { await bounded(this.interrupt(session, turn)); }
            catch (error) { if (!turn.terminal) throw error; }
            await bounded(turn.done);
          }
          if (pauseError) throw pauseError;
          // Subagents own native turns too. Interrupt only this thread's descendants.
          const cleaned = new Set<string>();
          while ([...session.children].some((id) => !cleaned.has(id))) {
            for (const childId of session.children) {
              if (cleaned.has(childId)) continue;
              const { thread } = await request('thread/read', { threadId: childId, includeTurns: true });
              if (isCodexGoalEnabled() && !thread?.ephemeral) {
                const { goal } = await request('thread/goal/get', { threadId: childId });
                if (goal?.status === 'active') await request('thread/goal/set', { threadId: childId, status: 'paused' });
              }
              const childTurn = thread?.turns?.find((entry: AnyRecord) => entry.status === 'inProgress');
              if (childTurn) {
                const key = `${childId}:${childTurn.id}`;
                const done = new Promise<void>((resolve) => { this.terminalWaiters.set(key, resolve); });
                try {
                  if (!this.nativeTerminals.has(key)) {
                    await request('turn/interrupt', { threadId: childId, turnId: childTurn.id });
                    if (!this.nativeTerminals.has(key)) await bounded(done);
                  }
                } finally { this.terminalWaiters.delete(key); }
              }
              await request('thread/backgroundTerminals/clean', { threadId: childId });
              cleaned.add(childId);
            }
          }
          if (session.threadId) await request('thread/backgroundTerminals/clean', { threadId: session.threadId });
        } while (session.turn && !session.turn.terminal);
        this.cancelRequests(session);
        return true;
      } catch (error) {
        // Exit already published the terminal state. Old stops must not overwrite a replacement session.
        if (processExited) return true;
        session.state.phase = 'stopFailed';
        session.state.error = error instanceof Error ? error.message : String(error);
        this.publish(session);
        return false;
      } finally {
        this.stopExitWaiters.delete(onExit);
      }
    })();
    // One Stop is confirmed only when both native interruption and Worker
    // cleanup finish. Join both without short-circuiting, and keep the shared
    // promise alive until the slower cleanup settles.
    let combined!: Promise<boolean>;
    combined = (async () => {
      const [nativeStopped, workersStopped] = await Promise.all([nativeStop, workerCleanup]);
      // Keep Stop visible while either cleanup is pending. A process exit may
      // already have discarded this session, so never publish over its replacement.
      if (this.sessions.get(sessionId) === session) {
        if (!workersStopped) {
          session.state.phase = 'stopFailed';
          session.state.error = 'Worker cleanup was not confirmed. Retry the stop before sending another turn.';
          this.publish(session);
        } else if (nativeStopped) {
          session.state.phase = 'idle';
          session.state.error = undefined;
          this.publish(session);
        }
      }
      if (session.stop === combined) session.stop = null;
      this.syncKeepalive();
      return nativeStopped && workersStopped;
    })();
    session.stop = combined;
    return session.stop;
  }

  async control(sessionId: string, action: CodexControlAction, options: AnyRecord, writer: ProviderRuntimeWriter, context: ProviderRuntimeContext): Promise<CodexSessionState> {
    if (action.action !== 'goal' && action.action !== 'mode' && action.action !== 'model-provider' && action.action !== 'compact') return this.applyControl(sessionId, action, options, writer, context);
    const version = this.stopVersions.get(sessionId) ?? 0;
    const previous = this.controls.get(sessionId);
    const operation = (async () => {
      await previous?.catch(() => {});
      if (version !== (this.stopVersions.get(sessionId) ?? 0) && (action.action === 'mode' || action.action === 'compact' || action.action === 'goal' && ['set', 'resume'].includes(action.operation))) {
        throw new Error('This control was cancelled by Stop.');
      }
      return this.applyControl(sessionId, action, options, writer, context, version);
    })();
    this.controls.set(sessionId, operation);
    try { return await operation; }
    finally { if (this.controls.get(sessionId) === operation) this.controls.delete(sessionId); }
  }

  private async restoreHistory(session: NativeSession): Promise<void> {
    // session_created refreshes can race the first turn/start. Defer the RPC
    // itself until its acknowledgement or a native auto-turn proves readiness.
    if (!session.historyReady) return;
    let thread: AnyRecord | undefined;
    try {
      ({ thread } = await this.client.request('thread/read', { threadId: session.threadId, includeTurns: true }));
    } catch (error) {
      if (!(error instanceof AppError) || error.code !== 'CODEX_APP_SERVER_REJECTED') throw error;
      // Resumed threads may still be empty, and persistence can lag the first
      // turn acknowledgement. Do not confirm receipts or alter the pending
      // turn; later refreshes must still retry native history.
      if (error.message.includes('is not materialized yet; includeTurns is unavailable before first user message')) return;
      // Opening/reconnecting restores receipts, not active-turn state. Only this
      // known history limitation can use the same persisted rows as the UI;
      // Stop still requires native confirmation and other RPC errors propagate.
      if (!error.message.includes('list_turns is not supported yet')) throw error;
      for (const message of await this.readStoredMessages(session.id)) {
        if (message.role === 'user' && typeof message.clientMessageId === 'string' && message.clientMessageId) {
          this.confirmSteer(session.id, message.clientMessageId);
        }
        if (message.subagent?.id && message.subagent.id !== session.threadId) session.children.add(message.subagent.id);
      }
      return;
    }
    for (const turn of thread?.turns ?? []) for (const item of turn.items ?? []) {
      if (item.type === 'collabAgentToolCall' && item.tool === 'spawnAgent') {
        for (const child of item.receiverThreadIds ?? []) if (child !== session.threadId) session.children.add(child);
      }
      if (item.type === 'userMessage' && item.clientId) this.confirmSteer(session.id, item.clientId);
    }
  }

  private async applyControl(sessionId: string, action: CodexControlAction, options: AnyRecord, writer: ProviderRuntimeWriter, context: ProviderRuntimeContext, stopVersion?: number): Promise<CodexSessionState> {
    if (action.action === 'state') return this.getState(sessionId);
    if (action.action === 'model-provider') {
      const currentProvider = this.settings.get(sessionId).modelSelection?.modelProvider ?? this.sessions.get(sessionId)?.modelProvider;
      if (action.modelProvider !== currentProvider && this.hasNativeWork(sessionId)) {
        throw new AppError('Finish running tasks before switching model services.', { code: 'CODEX_MODEL_PROVIDER_BUSY', statusCode: 409 });
      }
      // Choosing another service for a thread that already exists is a branch
      // decision, not a live switch: the native thread keeps its provider.
      await this.assertSelectionMatchesNative(sessionId,
        this.sessions.get(sessionId)?.threadId ?? context.resolveProviderSessionId(sessionId),
        { modelProvider: action.modelProvider, model: action.model ?? '' });
      // Switching services in an existing conversation must offer exactly what
      // that service accepts: a configured gateway's own `/models` listing, not
      // Codex's native catalog. A service without a gateway address keeps the
      // native branch inside the service. The chosen id is stored verbatim and
      // reused by later turns, including ids only the gateway advertises.
      const catalog = await this.modelProviders.models(action.modelProvider, 'gateway');
      // Keep a shared model, otherwise require a new choice in the composer.
      // Never substitute the service's first model or the CLI default.
      const modelSelection: CodexModelSelection = { modelProvider: action.modelProvider,
        model: action.model !== null && catalog.models.includes(action.model) ? action.model : null };
      this.settings.update(sessionId, { modelSelection });
      const existing = this.sessions.get(sessionId);
      if (existing) {
        this.clearPrediction(existing);
        this.publish(existing);
      } else writer.send(createNormalizedMessage({ provider: 'codex', sessionId, kind: 'status', text: 'codex_control', codexState: this.getState(sessionId) }));
      return this.getState(sessionId);
    }
    const selected = this.settings.get(sessionId).modelSelection;
    const loaded = this.sessions.get(sessionId);
    if (selected?.model === null) {
      // Reconnect must keep the empty choice instead of resuming with a CLI
      // default. Existing work can still be paused/cleared on its loaded thread.
      if (action.action === 'goal' && action.operation === 'get') {
        // A read still reports the thread's real route while the model is
        // unchosen, so the UI can show the pending target next to the actual
        // source. Nothing is resumed, no Worker is prepared, no Goal starts.
        if (this.settings.get(sessionId).runtime === 'app-server') {
          await this.resolveNativeRoute(sessionId,
            this.sessions.get(sessionId)?.threadId ?? context.resolveProviderSessionId(sessionId));
        }
        return this.getState(sessionId);
      }
      if (action.action === 'steer' || action.action === 'goal' && (!loaded || ['set', 'resume'].includes(action.operation))) {
        throw new AppError('Choose a model before sending a prompt.', { code: 'CODEX_MODEL_REQUIRED', statusCode: 409 });
      }
    }
    // Keep read/pause/clear available for reconciling goals saved before disablement.
    if (action.action === 'goal' && ['set', 'resume'].includes(action.operation) && !isCodexGoalEnabled()) {
      throw new AppError('Codex Goals are disabled. Set CLOUDCLI_CODEX_GOAL_ENABLED=true to enable them.', {
        code: 'CODEX_GOAL_DISABLED', statusCode: 403,
      });
    }
    if (action.action === 'runtime' || action.action === 'stop-app-server') throw new Error('Process and runtime controls belong to the provider router.');
    if (action.action === 'steer') {
      const session = this.sessions.get(sessionId);
      const turn = session?.turn;
      if (!session || session.stopRequested || !turn || turn.terminal || turn.id !== action.expectedTurnId) {
        throw new AppError('The target turn ended or is stopping. Your message is still queued.', { code: 'STALE_TURN', statusCode: 409 });
      }
      // An explicit Worker handoff already ended this turn natively. Keep the same stale-turn
      // contract so the caller requeues the steer draft instead of accepting input that this
      // handoff is about to interrupt.
      if (session.yieldTurnId === action.expectedTurnId) {
        throw new AppError('The target turn ended or is stopping. Your message is still queued.', { code: 'STALE_TURN', statusCode: 409 });
      }
      // Invalidates any Worker handoff captured before this input: the user's steer wins.
      session.inputEpoch += 1;
      const input = buildInput(action.content, action.attachments, action.inputSource === 'voice');
      // Register before the RPC: an acknowledgement is not proof that the turn accepted the
      // input, and a handoff must not interrupt until the native userMessage echo arrives. Only
      // an explicit rejection proves the steer never entered; a timeout/unknown keeps the entry
      // so it defers this turn's handoff rather than risking the user's input.
      turn.pendingSteers.add(action.requestId);
      try {
        await this.client.request('turn/steer', { threadId: session.threadId, expectedTurnId: action.expectedTurnId,
          clientUserMessageId: action.requestId, input });
      } catch (error) {
        if (!(error instanceof AppError && error.code === 'CODEX_APP_SERVER_TIMEOUT')) turn.pendingSteers.delete(action.requestId);
        throw error;
      }
      // Steer acceptance can precede its native userMessage item by an entire model call.
      for (const message of normalizeAppServerItem({ type: 'userMessage', id: action.requestId, clientId: action.requestId, content: input }, sessionId, action.expectedTurnId)) session.writer.send(message);
      return this.getState(sessionId);
    }
    if (action.action === 'answer') {
      const request = this.requests.get(action.requestId);
      if (!request || request.session.id !== sessionId || request.kind !== 'question') throw new AppError('This question has already been resolved.', { code: 'STALE_QUESTION', statusCode: 409 });
      const questions = request.params.questions as CodexUserInputRequest['questions'];
      for (const question of questions) {
        const answer = action.answers[question.id];
        if (!answer || !Array.isArray(answer.answers) || !answer.answers.every((value) => typeof value === 'string') || !answer.answers.length) {
          throw new AppError('Please answer every question.', { code: 'INVALID_ANSWERS', statusCode: 400 });
        }
      }
      this.resolveRequest(request, { answers: Object.fromEntries(questions.map((q) => [q.id, action.answers[q.id]])) });
      return this.getState(sessionId);
    }
    if (action.action === 'mode') {
      const existing = this.sessions.get(sessionId);
      if (action.mode === 'plan' && existing?.state.goal?.status === 'active') {
        if (!await this.abort(sessionId)) throw new Error('Could not pause the current goal.');
      }
      this.settings.update(sessionId, { mode: action.mode });
      if (existing) {
        existing.state.mode = action.mode;
        // Plan never shows or starts a suggestion; retire any pending/ready one.
        if (action.mode === 'plan') this.clearPrediction(existing);
        this.publish(existing);
      }
      return this.getState(sessionId);
    }
    if (action.action === 'compact') {
      const threadId = context.resolveProviderSessionId(sessionId);
      if (!threadId) throw new AppError('Send a message in this Codex conversation before compacting it.', { code: 'CODEX_COMPACTION_NEEDS_SESSION', statusCode: 409 });
      if (selected?.model === null) throw new AppError('Choose a model before compacting the context.', { code: 'CODEX_MODEL_REQUIRED', statusCode: 409 });
      if (this.hasNativeWork(sessionId)) throw new AppError('Wait for the current Codex work to finish before compacting.', { code: 'RUN_IN_PROGRESS', statusCode: 409 });

      await this.assertSelectionMatchesNative(sessionId, threadId, selected);
      if (stopVersion !== (this.stopVersions.get(sessionId) ?? 0)) throw new Error('This compaction was cancelled by Stop.');
      const session = await this.ensure(sessionId, options, writer, context, selected);
      this.assertLiveSession(session);
      if (stopVersion !== (this.stopVersions.get(sessionId) ?? 0) || session.stopRequested && session.state.phase !== 'idle') {
        throw new Error('Wait for Codex to confirm it has stopped.');
      }
      session.stopRequested = false;
      this.syncKeepalive();
      const turn = this.newTurn(session, writer, null);
      this.publish(session);
      // Confirm admission to the composer while the proxy waits for a slot.
      // The run writer reports native progress and any subsequent failure.
      turn.starting = this.client.request('thread/compact/start', { threadId: session.threadId });
      void Promise.race([turn.starting, turn.done])
        .catch((error: unknown) => {
          if (turn.terminal) return;
          if (error instanceof AppError && error.code === 'CODEX_APP_SERVER_TIMEOUT') {
            if (!turn.id) {
              // A native notification may still confirm the request.
              session.state.phase = 'stopFailed';
              session.state.error = error.message;
              this.publish(session);
            }
            return;
          }
          this.complete(session, 'failed', error instanceof Error ? error.message : String(error));
        })
        .finally(() => { turn.starting = null; });
      return this.getState(sessionId);
    }
    if (action.operation === 'get' && !context.resolveProviderSessionId(sessionId) && !this.sessions.has(sessionId)) return this.getState(sessionId);
    if (['get', 'set', 'resume'].includes(action.operation) && selected) {
      // A Goal read or activation resumes the same thread and installs its
      // Worker owner, so the service rule applies before any of that work.
      await this.assertSelectionMatchesNative(sessionId,
        this.sessions.get(sessionId)?.threadId ?? context.resolveProviderSessionId(sessionId), selected);
    }
    const session = await this.ensure(sessionId, options, writer, context);
    this.assertLiveSession(session);
    if (action.operation === 'get') {
      const { goal } = isCodexGoalEnabled()
        ? await this.client.request('thread/goal/get', { threadId: session.threadId })
        : { goal: null };
      this.assertLiveSession(session);
      session.state.goal = goal ?? null;
      // A goal read is authoritative even without a notification: an active or
      // new intent retires any pending/ready suggestion.
      if (goal?.status === 'active') this.clearPrediction(session);
      await this.restoreHistory(session);
    } else if (action.operation === 'pause' || action.operation === 'clear') {
      if (!await this.abort(sessionId)) throw new Error(session.state.error ?? 'Could not stop Codex.');
      if (action.operation === 'clear') {
        await this.client.request('thread/goal/clear', { threadId: session.threadId });
        session.state.goal = null;
      }
    } else {
      if (stopVersion !== (this.stopVersions.get(sessionId) ?? 0)) throw new Error('This control was cancelled by Stop.');
      if (session.stop || ['stopping', 'stopFailed'].includes(session.state.phase)) throw new Error('Wait for Codex to confirm it has stopped.');
      if (action.operation === 'set' && (!action.objective?.trim() || action.objective.length > 4000)) throw new Error('A goal must contain 1–4000 characters.');
      if (action.tokenBudget !== undefined && (!Number.isSafeInteger(action.tokenBudget) || action.tokenBudget <= 0)) throw new Error('Token budget must be a positive integer.');
      if (action.operation === 'resume' && (!session.state.goal || session.state.goal.status === 'complete')) throw new Error('There is no unfinished goal to resume.');
      if (action.operation === 'resume' && session.state.mode === 'plan') throw new Error('Switch to execution mode before resuming the goal.');
      const nextBudget = action.tokenBudget ?? session.state.goal?.tokenBudget;
      if (action.operation === 'resume' && nextBudget != null && nextBudget <= (session.state.goal?.tokensUsed ?? 0)) throw new Error('Increase the goal budget before resuming.');
      session.stopRequested = false;
      // Stop cleared the timer; an explicit Goal action on the same loaded
      // thread is another confirmed resume path that must restore it.
      this.syncKeepalive();
      // A new explicit Goal intent retires any pending/ready suggestion before
      // the async settings/model/goal RPCs run (a paused goal still counts).
      this.clearPrediction(session);
      if (!session.turn || session.turn.terminal) session.state.phase = 'starting';
      this.publish(session);
      session.goalMutation = (async () => {
        await this.configureModel(session, context, selected);
        if (session.stopRequested) throw new Error('This goal action was cancelled by Stop.');
        await this.client.request('thread/settings/update', { threadId: session.threadId,
          collaborationMode: this.collaboration(session), ...this.turnPermissions(session.options) });
        if (session.stopRequested) throw new Error('This goal action was cancelled by Stop.');
        const result = await this.client.request('thread/goal/set', {
          threadId: session.threadId,
          ...(action.operation === 'set' ? { objective: action.objective } : {}),
          status: session.state.mode === 'plan' ? 'paused' : 'active',
          ...(action.tokenBudget !== undefined ? { tokenBudget: action.tokenBudget } : {}),
        });
        session.state.goal = result.goal;
        // The RPC result may activate the goal without a notification.
        if (result.goal?.status === 'active') this.clearPrediction(session);
      })();
      try { await session.goalMutation; }
      finally {
        session.goalMutation = null;
        if (session.state.phase === 'starting' && (!session.turn || session.turn.terminal)) session.state.phase = 'idle';
        this.publish(session);
      }
    }
    this.publish(session);
    return this.getState(sessionId);
  }

  private onRequest(frame: CodexRpcFrame): Promise<unknown> {
    const p = frame.params ?? {};
    // A prediction turn must never surface an approval or question to the user.
    // Refuse it with the shape each reverse-request contract expects and end
    // that prediction's turn; an unknown method is explicitly rejected.
    if (this.predictions.ownsThread(p.threadId)) {
      this.predictions.cancelThread(p.threadId);
      if (frame.method === 'item/tool/requestUserInput') return Promise.resolve({ answers: {} });
      if (frame.method === 'item/permissions/requestApproval') return Promise.resolve({ permissions: {}, scope: 'turn' });
      if (frame.method === 'item/commandExecution/requestApproval' || frame.method === 'item/fileChange/requestApproval') {
        return Promise.resolve({ decision: 'cancel' });
      }
      return Promise.reject(new Error(`Unsupported Codex request: ${frame.method}`));
    }
    const session = [...this.sessions.values()].find((candidate) => candidate.threadId === p.threadId || candidate.children.has(p.threadId));
    const kind = frame.method === 'item/tool/requestUserInput' ? 'question'
      : frame.method === 'item/commandExecution/requestApproval' ? 'command'
        : frame.method === 'item/fileChange/requestApproval' ? 'file'
          : frame.method === 'item/permissions/requestApproval' ? 'permissions' : null;
    if (!kind) return Promise.reject(new Error(`Unsupported Codex request: ${frame.method}`));
    if (!session || session.stopRequested || (session.threadId === p.threadId && (session.turn?.terminal || (session.turn?.id && session.turn.id !== p.turnId)))) {
      return Promise.resolve(kind === 'question' ? { answers: {} } : kind === 'permissions' ? { permissions: {}, scope: 'turn' } : { decision: 'cancel' });
    }
    const id = `codex:${randomUUID()}`;
    return new Promise((resolve) => {
      const request: NativeRequest = { id, rpcId: frame.id!, session, threadId: p.threadId, turnId: p.turnId, kind, params: p, resolve };
      this.requests.set(id, request);
      if (kind === 'question') {
        session.state.questions.push({ requestId: id, turnId: p.turnId, isBlocking: p.isBlocking !== false, questions: p.questions });
        this.publish(session);
      } else {
        session.writer.send(createNormalizedMessage({ provider: 'codex', sessionId: session.id, kind: 'permission_request', requestId: id,
          toolName: kind === 'command' ? 'Bash' : kind === 'file' ? 'FileChange' : 'Permissions', input: p,
          context: { provider: 'codex', availableDecisions: p.availableDecisions ?? ['accept', 'decline', 'cancel'] } }));
      }
    });
  }

  private resolveRequest(request: NativeRequest, response: unknown): void {
    if (!this.requests.delete(request.id)) return;
    request.session.state.questions = request.session.state.questions.filter((q) => q.requestId !== request.id);
    request.resolve(response);
    if (request.kind === 'question') this.publish(request.session);
    else request.session.writer.send(createNormalizedMessage({ provider: 'codex', sessionId: request.session.id, kind: 'permission_resolved', requestId: request.id }));
  }

  private cancelRequest(request: NativeRequest): void {
    this.resolveRequest(request, request.kind === 'question' ? { answers: {} } : request.kind === 'permissions' ? { permissions: {}, scope: 'turn' } : { decision: 'cancel' });
  }

  private cancelRequests(session: NativeSession, turnId?: string, threadId?: string): void {
    for (const request of this.requests.values()) if (request.session === session && (!turnId || request.turnId === turnId) && (!threadId || request.threadId === threadId)) {
      this.cancelRequest(request);
    }
  }

  readonly permissions = {
    resolve: (requestId: string, decision: ProviderPermissionDecision) => {
      const request = this.requests.get(requestId);
      if (!request || request.kind === 'question') return;
      if (request.kind === 'permissions') {
        this.resolveRequest(request, { permissions: decision.allow ? request.params.permissions : {}, scope: 'turn' });
        return;
      }
      const nativeDecision = decision.nativeDecision ?? (decision.allow ? 'accept' : 'decline');
      const allowed: unknown[] = request.params.availableDecisions ?? ['accept', 'acceptForSession', 'decline', 'cancel'];
      // Never broaden an "allow once" into a session-wide or saved policy approval.
      if (!allowed.includes(nativeDecision)) return;
      this.resolveRequest(request, { decision: nativeDecision });
    },
    listPending: (sessionId: string) => [...this.requests.values()].filter((r) => r.session.id === sessionId && r.kind !== 'question')
      .map((r) => ({ requestId: r.id, provider: 'codex', toolName: r.kind === 'command' ? 'Bash' : r.kind === 'file' ? 'FileChange' : 'Permissions', input: r.params, context: { provider: 'codex', availableDecisions: r.params.availableDecisions ?? ['accept', 'acceptForSession', 'decline', 'cancel'] } })),
  };

  /** Session status polling must include native goal gaps and uncertain stopping states. */
  listActiveSessions() {
    return [...this.sessions.values()]
      .filter((session) => session.state.goal?.status === 'active' || ['starting', 'running', 'stopping', 'stopFailed'].includes(session.state.phase))
      .map((session) => ({ sessionId: session.id, startedAt: session.startedAt, statusText: session.state.phase === 'stopFailed' ? 'Stop not confirmed' : session.state.phase === 'stopping' ? 'Stopping…' : undefined }));
  }

  private hasNativeWork(sessionId?: string): boolean {
    return [...this.sessions.values()].some((s) => (!sessionId || s.id === sessionId) && Boolean(s.setup || s.stop || s.goalMutation || ['stopping', 'stopFailed'].includes(s.state.phase) || (s.turn && !s.turn.terminal) || s.state.goal?.status === 'active'))
      || [...this.requests.values()].some((request) => !sessionId || request.session.id === sessionId);
  }

  /** The router checks session activity before switching runtimes. */
  isBusy(sessionId?: string): boolean {
    return this.hasNativeWork(sessionId) || (sessionId ? this.controls.has(sessionId) : this.controls.size > 0);
  }

  /** The router releases the native writer/cache before allowing the SDK to append to its rollout. */
  async releaseSession(sessionId: string, providerThreadId: string | null): Promise<void> {
    if (this.isBusy(sessionId)) throw new Error('Stop this session before changing its runtime.');
    await this.unloadSession(sessionId, providerThreadId);
  }

  /** Run/runtime handoff and serialized goal activation both resume only after native closure. */
  private async unloadSession(sessionId: string, providerThreadId: string | null): Promise<void> {
    const session = this.sessions.get(sessionId);
    const threadId = session?.threadId ?? providerThreadId;
    const queueHeld = this.settings.get(sessionId).queueHeld;
    const stopVersion = this.stopVersions.get(sessionId) ?? 0;
    // Even without a cached native session, a runtime handoff must stop the
    // Worker owner; it must still perform the existing thread/unsubscribe
    // history handoff when a provider thread id is known.
    if (!session) {
      if (!await this.abort(sessionId, false)) throw new Error('Could not stop the previous Worker cleanup.');
    } else if (!await this.abort(sessionId, false)) throw new Error('Could not stop the previous Codex runtime.');
    if (!threadId) return;
    if (session) this.assertLiveSession(session);
    if (session) { session.state.phase = 'stopping'; this.publish(session); }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const closed = new Promise<void>((resolve, reject) => {
      this.threadClosures.set(threadId, resolve);
      timer = setTimeout(() => reject(new Error('Codex has not confirmed that the thread was unloaded. Retry changing its runtime.')), this.stopTimeoutMs);
    });
    try {
      // Unsubscribe acknowledges detachment before shutdown finishes. Wait for
      // thread/closed too, so a quick SDK round trip cannot reuse stale history.
      await Promise.all([closed, this.client.request('thread/unsubscribe', { threadId }).then((result) => {
        if (result.status === 'notLoaded') this.threadClosures.get(threadId)?.();
        else if (!['unsubscribed', 'notSubscribed'].includes(result.status)) throw new Error('Codex did not confirm thread unsubscription.');
      })]);
    } finally {
      clearTimeout(timer);
      this.threadClosures.delete(threadId);
      // Even an uncertain unsubscribe must force a fresh resume on the next use.
      if (session) this.cancelRequests(session);
      // The SDK continues the same rollout, so no native suggestion may survive the handoff.
      if (session) this.clearPrediction(session);
      this.sessions.delete(sessionId);
      this.failures.delete(sessionId);
      if (stopVersion === (this.stopVersions.get(sessionId) ?? 0)) this.settings.update(sessionId, { queueHeld });
      this.syncKeepalive();
    }
  }

  async close(): Promise<void> {
    this.stopKeepalive();
    // The host logs unconfirmed Worker cleanup; shutdown must still close the
    // native transport, predictions and subscriptions.
    await this.stopWorkers('Codex runtime closed.').catch(() => {});
    // An ordinary turn, Stop or thread unload is not a runtime teardown: only
    // closing this runtime releases its stage-log tokens.
    try { await this.stageLogBridge?.closeRuntime?.(this.stageLogRuntimeInstanceId); } catch { /* host bookkeeping only */ }
    if (this.client === codexAppServerTransport) {
      await Promise.all(this.listActiveSessions().map(({ sessionId }) => this.abort(sessionId)));
      await codexAppServerTransport.close();
      // Closing the real transport emits onExit, which already bumped the epoch.
    }
    for (const session of this.sessions.values()) this.clearPrediction(session);
    // Close must not invalidate an injected client's still-live cleanup by
    // bumping the epoch ahead of it; the executor cancels every run and the
    // onExit handler is the only thing that advances the generation.
    await this.predictions.close();
    for (const unsubscribe of this.unsubscribe) unsubscribe();
    this.unsubscribe = [];
  }
}

/** Codex's provider router and fork client share the same process and event subscription. */
export const codexAppServerRuntime = new CodexAppServerRuntime();
