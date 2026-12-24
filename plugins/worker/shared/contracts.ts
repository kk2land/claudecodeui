/**
 * Pure TypeScript contracts shared by the Worker plugin, the Codex host bridge, and the UI.
 *
 * This module contains types and fixed contract constants only: importing it must never pull in
 * plugin runtime code. The host re-exports the subset that it actually consumes from
 * `server/shared/index.ts`; downstream plugin modules should import from this file so the
 * contract stays identical on both sides of the process boundary.
 */

import type { WorkerTaskRole } from "./task-roles.js";
import type { WorkerTaskGate, WorkerTaskSummary } from "./tasks.js";
import type { AgyQuotaGroupKind } from "./agy.js";

export type { WorkerTaskRole };

// The task ledger owns its own contract module; re-export it here so MCP, IPC, the panel API,
// and the client keep importing one shared surface. `export *` (not only types) also exposes the
// stable status/action arrays used for runtime validation.
export * from "./tasks.js";

/** Environment variable that seeds the ACP idle window when no UI value was saved. */
export const ACP_IDLE_TIMEOUT_ENV = "CLOUDCLI_WORKER_ACP_IDLE_TIMEOUT_SECONDS";

/** Default idle window of the AGY ACP process, in seconds. */
export const ACP_IDLE_TIMEOUT_DEFAULT_SECONDS = 300;

/** Largest whole-second idle window whose milliseconds remain below Node's 2,147,483,647 ms timer limit. */
export const ACP_IDLE_TIMEOUT_MAX_SECONDS = 2_147_483;

/**
 * How long an unreferenced native Worker session is kept before cleanup, in milliseconds. Native
 * Pi, AGY, Codex, and Magpie sessions stay independent of the one-day terminal history retention.
 */
export const WORKER_NATIVE_SESSION_RETENTION_MS = 3 * 86_400_000;

//----------------- WORKER IDENTITY AND STATUS ------------

/**
 * Historical worker runner stored on records and runs. `dsh` is retained only so old worker
 * records, logs, and notifications remain readable; it is no longer executable or configurable.
 * `geminidock` is the GeminiDock worker runner, available only when the startup capability
 * `geminidockEnabled` is true.
 */
export type WorkerType =
  | "dsh"
  | "pi"
  | "codex"
  | "codex-magpie"
  | "agy"
  | "geminidock";

/**
 * Native runner that may appear in an executable `WorkerConfig` and accept new starts/resumes.
 * Pi print/JSON, `codex exec`, dedicated Magpie (`codex-magpie`), the Google Antigravity CLI in
 * print/stream-json mode, and GeminiDock when the startup capability is enabled.
 */
export type SupportedWorkerType =
  | "pi"
  | "codex"
  | "codex-magpie"
  | "agy"
  | "geminidock";

/**
 * Engine names the legacy full-map settings input still edits. DSH was removed from executable
 * configuration, so the legacy shape no longer creates or updates a DSH config.
 */
export type LegacyWorkerType = "pi" | "codex";

/**
 * Lifecycle of one run. `queued` waits in FIFO order; `starting`, `running`, `stopping`, and
 * `unknown` hold a concurrency slot. `unknown` also covers an unconfirmed stop failure: a run is
 * never reported `cancelled` until its process group is confirmed exited. `interrupted` is a
 * terminal outcome for a run ended by parent/host interruption or by a verified manual recovery.
 */
export type WorkerStatus =
  | "queued"
  | "starting"
  | "running"
  | "stopping"
  | "completed"
  | "failed"
  | "cancelled"
  | "interrupted"
  | "unknown";

/** Statuses that hold one slot of the `(parentSessionId, projectId, configId)` key. */
export type WorkerOccupyingStatus = Extract<
  WorkerStatus,
  "starting" | "running" | "stopping" | "unknown"
>;

/** `running` marks a soft-budget reminder; the other values describe a terminal result. */
export type WorkerNotificationStatus = "blocked" | "waiting_input" | Extract<
  WorkerStatus,
  "running" | "completed" | "failed" | "cancelled" | "interrupted" | "unknown"
>;

/** Deduplication state of an outbox notification. `batchId` is set once a host claims it. */
export type WorkerNotificationDelivery = "pending" | "delivered" | "held" | "unknown";

/** Machine-readable API/IPC failure; the message is safe to display and never contains tokens. */
export type WorkerError = {
  code: string;
  message: string;
};

//----------------- COLLABORATION PLAN ------------

/**
 * The parent-maintained Markdown plan for one logical parent session and project. Dependencies,
 * acceptance evidence, and Worker/Run references are prose, not scheduler inputs. The plan
 * survives owner generation changes and run retention; updatedAt is a server-issued ISO timestamp.
 */
export type WorkerPlan = {
  content: string;
  updatedAt: string;
};

//----------------- WORKSPACE AND REQUESTS ------------

/** How a worker's working directory is resolved. Existing directories are never created here. */
export type WorkerWorkspaceMode = "worktree" | "existing";

/**
 * Resolved workspace of a worker record. For `worktree`, the plugin created the directory and
 * recorded `baseCommit` when it accepted the start request; cleanup is only allowed when
 * `createdByPlugin` is true and the worktree is clean. For `existing`, only `path` is meaningful.
 */
export type WorkerWorkspace = {
  mode: WorkerWorkspaceMode;
  /** Absolute working directory used as both cwd and project path for the native runner. */
  path: string;
  /** Source repository for `worktree` mode. */
  sourcePath?: string;
  /** Commit resolved from `baseRef` when the start request was accepted. */
  baseCommit?: string;
  /** True only when this plugin created the worktree; cleanup requires it. */
  createdByPlugin?: boolean;
  /** Branch left in place by cleanup. */
  branch?: string;
  /** Target local project id when running against a different catalog project than the owner. */
  projectId?: string;
  /** Target project root directory resolved for this workspace. */
  projectPath?: string;
  /** True when the source repository's local worktree setup preset was enabled. */
  setup?: boolean;
  /** Local port allocated for the worktree setup preset and reported to the task. */
  port?: number;
};

/** Workspace selection in a start request; every start must choose a mode explicitly. */
export type WorkerStartWorkspace = {
  mode: WorkerWorkspaceMode;
  /**
   * Only for `existing` mode: an already-existing directory to run in. Defaults to the project
   * root. The plugin resolves and validates it but never creates it.
   */
  cwd?: string;
  /**
   * Only for `worktree` mode: the Git ref used as the worktree baseline. Defaults to `HEAD`,
   * resolved when the start request is accepted and persisted as `WorkerWorkspace.baseCommit`.
   */
  baseRef?: string;
  /**
   * Only for `worktree` mode: accept a dirty source checkout. Defaults to false so a dirty
   * source rejects the request instead of silently creating a worktree from it.
   */
  allowDirtySource?: boolean;
  /** Target local project id from the host catalog; does not change `owner.projectId`. */
  projectId?: string;
  /**
   * Only for newly created `worktree` mode: explicitly set `true` to run the source repository's
   * local `.git/info/cloudcli-worker.json` setup/copy/port preset.
   */
  setup?: boolean;
};

/**
 * A new worker request. Owner fields (`parentSessionId`, `projectId`, `projectPath`, `userId`,
 * `appServerInstanceId`) are derived from the authenticated owner and cannot be supplied here.
 */
export type WorkerStartInput = {
  /** Short user-visible label for the worker. */
  taskName: string;
  /**
   * Configuration to use for a new worker. An explicit `configId` wins over `type`/`taskRole`,
   * must exist and be enabled, and must agree with an explicit `type`. When omitted, routing
   * considers only enabled configs: an optional explicit `type` narrows the list first, then
   * `taskRole` takes the first matching config in the persisted `configs` order; with no role
   * match, or no `taskRole`, the default config wins when it is a candidate, otherwise the first
   * candidate is used. A matching config whose `concurrency` is already occupied for this owner's
   * `(parentSessionId, projectId, configId)` key yields to the next matching config, across
   * engines, unless an explicit `type` or native selection locks the engine; when every match is
   * full, the first match that passed the AGY quota check is returned so the existing FIFO queue
   * holds it instead of spilling to a config that does not list the role. The chosen config is
   * recorded on the worker. An omitted key is left out
   * of the replay fingerprint entirely (never recorded as null), so a replay keeps its original
   * config.
   */
  configId?: string;
  /**
   * Optional engine filter for a new worker. It only narrows which enabled configs are
   * routable; it never selects an engine independently of a config. With `configId` it must
   * agree with that config's type. With no role match the type-constrained candidates are used.
   * Ignored on resume, which keeps the worker's recorded config.
   */
  type?: WorkerType;
  /**
   * Requested task role; one of `WORKER_TASK_ROLES`. A role narrows which enabled config an
   * omitted `configId`/`type` selects, taking the first match in `configs` order that still has a
   * free concurrency slot for this owner (falling back to the first match when all matches are
   * full), so it applies to new workers only. A new role worker also gets the role's short
   * built-in responsibility and reporting guidance prepended to its launched prompt; the caller's
   * prompt stays intact inside that text and remains the replay identity. A start without a role
   * and every resume launch the prompt exactly as supplied, so a resume never repeats role
   * guidance.
   */
  taskRole?: WorkerTaskRole;
  prompt: string;
  workspace: WorkerStartWorkspace;
  /**
   * Required declared modification scope, relative to the resolved cwd; `[]` means a read-only
   * task. This tells the worker what it may change and scopes review/cleanup checks; it is not an
   * additive filesystem permission beyond the workspace, and parallel workers may share a cwd.
   */
  writePaths: string[];
  /**
   * Optional native model override. Explicit selections win over configured defaults and over
   * Codex extra args. Pi/DSH receive one complete native model identifier (for example
   * `provider/model`) and their CLI/adapter resolves the route; agy receives its native model id
   * from `agy models`. None of these engines has an independent service.
   */
  model?: string;
  /** Optional independent model service for normal `codex` only; fixed engines (including `codex-magpie`) and Pi/agy reject overrides. */
  provider?: string;
  /**
   * Native reasoning effort. DSH requires an explicit model before effort can be applied; Pi
   * accepts only its native thinking levels, and agy accepts its documented levels subject to
   * the fixed effort encoded by some model ids.
   */
  effort?: string;
  /**
   * Hard timeout in seconds for this run. Omitted uses the selected config's
   * `hardTimeoutSeconds` for both start and resume; null explicitly disables the hard timeout.
   */
  timeoutSeconds?: number | null;
  /**
   * Required caller-generated idempotency key. Repeating the same nonblank key returns the
   * original worker/run and must never spawn a second CLI invocation.
   */
  requestId: string;
};

/**
 * A follow-up run for an existing worker. The cwd, home, and native session identity stay fixed;
 * each resume creates its own `runId` and may override model/effort explicitly. An independent
 * provider is Codex-only. Codex resumes its recorded native session id with `codex exec resume`;
 * agy resumes its recorded `conversation_id` with `--conversation`; old non-Codex providers are
 * folded into the full model id for Pi/DSH only.
 */
export type WorkerResumeInput = {
  workerId: string;
  prompt: string;
  /**
   * Short title for this run's requirement. Omitted derives one from the prompt's first
   * non-blank line; it never renames earlier runs or the worker's original task name.
   */
  taskName?: string;
  model?: string;
  /** Optional independent model service for normal `codex` only; fixed engines (including `codex-magpie`) and Pi/agy reject overrides. */
  provider?: string;
  effort?: string;
  /**
   * Hard timeout in seconds for this run. Omitted uses the worker config's current
   * `hardTimeoutSeconds`; null explicitly disables the hard timeout.
   */
  timeoutSeconds?: number | null;
  /**
   * Required caller-generated idempotency key. Repeating the same nonblank key returns the
   * original run and must never spawn a second CLI invocation.
   */
  requestId: string;
};

/** Cancel request shared by the protected UI REST endpoint and host-initiated cancellation. */
export type WorkerCancelInput = {
  workerIds?: string[];
  all?: boolean;
  parentSessionId?: string;
  projectId?: string;
  /** Stop accepting new work for the matching owners while cancelling existing work. */
  pause?: boolean;
};

/** Recovery is only valid after the operator has verified the native session is stopped. */
export type WorkerRecoverInput = {
  workerId: string;
  notes: string;
  confirmedStopped: true;
};

/** Cleanup request for a plugin-created, clean, stopped worktree. */
export type WorkerCleanupInput = {
  workerId: string;
};

/** Retry of outbox notifications the host has not yet delivered. */
export type WorkerNotificationRetryInput = {
  eventIds: string[];
};

//----------------- OWNER, RUN, AND RECORD ------------

/**
 * A host-authenticated parent session. Tokens are exchanged over IPC and are intentionally not
 * part of this public shape. `paused` blocks new starts and automatic wake-ups for this owner.
 */
export type WorkerOwner = {
  id: string;
  parentSessionId: string;
  projectId: string;
  projectPath: string;
  /**
   * Host user identity; string or number because both auth backends are supported. Null means
   * there is no real user id (for example a detached turn) and must never be replaced by a guess.
   */
  userId: string | number | null;
  /** Logical parent runtime identity; preserved across idle transport recycling. */
  appServerInstanceId: string;
  paused: boolean;
  pausedReason?: string;
};

/**
 * One normalized counter snapshot. Every unknown or unreported value is null; a reported zero
 * stays zero and is never confused with an unreported field.
 */
export type WorkerTokenCounters = {
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  totalTokens: number | null;
};

/**
 * Token usage reported by the native runner. The original three fields stay compatible with
 * older records; new parsers always fill `cacheReadTokens` and `cacheWriteTokens`.
 *
 * `inputTokens` keeps the native meaning per engine: DSH/Pi input excludes cache tokens while
 * Codex input already includes them. `totalTokens` prefers the native total. For DSH/Pi the
 * fallback sum is input + output + cache read + cache write, and only when one sample reports
 * all four; Codex falls back to input + output because cache is already inside input. `scope`
 * says whether the counters
 * describe this run or the whole native session, and `partial` means the visible statistics
 * have a gap (interruption, cancellation, or an incompatible counter shape). Unknown values
 * stay null and are never estimated or clipped to zero. Older records may omit the optional
 * keys; readers must treat a missing scope as unknown and a missing partial as false.
 * `cacheWriteTokens` includes the 1h cache write subset where the native source reports it.
 */
export type WorkerUsage = {
  inputTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
  cacheReadTokens?: number | null;
  cacheWriteTokens?: number | null;
  scope?: "run" | "session" | "unknown";
  partial?: boolean;
};

/**
 * Measurement start for Codex session-cumulative counters. A new thread stores a known
 * all-zero `WorkerTokenCounters` baseline (not null); null only means a resume had no trusted
 * baseline. `counters` is the last `total_token_usage` snapshot before launch when trusted;
 * `offset` is the rollout EOF read at launch (0 for a new thread, or the later usable start).
 * The run's native rollout file is `WorkerRun.nativeSessionFile`. The baseline only marks
 * where this run starts: it never fabricates native history, is never derived from a previous
 * run's `usage`, and contains no sensitive data. Runtime must capture it before launch, not
 * while queued; a resume reuses the matching session rollout.
 */
export type WorkerCodexUsageBaseline = {
  counters: WorkerTokenCounters | null;
  offset: number;
};

/**
 * Observable execution progress used by reminders and the UI. `steps` is null when the native
 * runner does not report validated steps; `phase` and `currentTool` are null until the runner
 * reports an actual running phase/tool. The first soft reminder defaults to 600 seconds / 20
 * steps; subsequent reviews use `WorkerSettings.softReminderSeconds` since the latest reminder.
 * `hardTimeoutAt` is null unless a hard timeout was configured.
 */
export type WorkerRunProgress = {
  steps: number | null;
  phase: string | null;
  currentTool: string | null;
  lastEventAt: string | null;
  /** Most recent reminder creation time, or null before the first budget review. */
  softReminderSentAt: string | null;
  hardTimeoutAt: string | null;
};

/**
 * One native CLI invocation. `id` is the plugin-issued run id (distinct from the native session
 * id). Run success is an execution fact, not product acceptance.
 */
export type WorkerRun = {
  id: string;
  workerId: string;
  /**
   * Title for this run's requirement. A start stores its `taskName`; a resume stores the
   * explicit `taskName` or one derived from its prompt. Absent on older runs, whose display
   * falls back to `WorkerRecord.taskName`.
   */
  taskName?: string;
  /** Idempotency key from `WorkerStartInput` / `WorkerResumeInput`, or null for internal runs. */
  requestId: string | null;
  status: WorkerStatus;
  /** ISO-8601 timestamps; both stay null until the run enters that lifecycle phase. */
  startedAt: string | null;
  finishedAt: string | null;
  /**
   * Selection snapshotted at admission. Historical runs migrated from before configs existed
   * keep any recorded value; only a missing value is filled from the run's own reliable
   * `spec.json` argv. Without spec evidence the legacy null is preserved instead of guessing
   * from current settings.
   */
  model: string | null;
  provider: string | null;
  effort: string | null;
  /**
   * Resolved hard timeout snapshot in seconds, chosen when the request was accepted; null means
   * no hard timeout. Persisted so a queued run keeps the duration it was admitted with.
   */
  timeoutSeconds: number | null;
  /** Runner home used for this run, fixed on resume. */
  home: string;
  /** Native session directory used for this run, fixed on resume. */
  sessionsRoot: string;
  /** Native identity; null until it has been validated, never guessed. */
  nativeSessionId: string | null;
  nativeSessionFile: string | null;
  /**
   * `"acp"` marks an AGY or historical Pi run driven over stdio ACP.
   * Absent for standalone CLI runs.
   */
  nativeProtocol?: "acp";
  /**
   * AGY-only: the config's other pool's model this run may switch to while it waits, so a queued
   * run can be picked up by the pool that still has quota. Absent for explicit model requests,
   * historical runs, and configs without a second model.
   */
  agyFallbackModel?: string | null;
  /**
   * Transcript offset used to recover a historical Pi ACP turn's status and usage.
   */
  piTranscriptOffset?: number;
  /**
   * Codex-only measurement start for session-cumulative token counters; absent for other
   * engines and for older records. See `WorkerCodexUsageBaseline`.
   */
  codexUsageBaseline?: WorkerCodexUsageBaseline;
  /**
   * Set only by the schema-2 migration on a Codex run that had no reliable recorded provider
   * (no run value and no spec argv evidence). It preserves the old resume behavior by letting
   * the launch use the worker's current config `modelProvider` as a fallback without ever
   * pretending that provider was the run's historical value. Kept across resumes until an
   * explicit provider is supplied; new runs never set it.
   */
  legacyCodexProvider?: true;
  exitCode: number | null;
  /** Start of the AGY follow-up response in UTF-16 code units. */
  steerOffset?: number;
  /** Final assistant text, or null when the runner produced none. */
  finalText: string | null;
  error: WorkerError | null;
  usage: WorkerUsage | null;
  progress: WorkerRunProgress;
};

/** A persisted worker. `latestRun` is null until the first run has been recorded. */
export type WorkerRecord = {
  id: string;
  type: WorkerType;
  /**
   * Configuration that created this worker; fixed for the worker's lifetime, including every
   * resume. Workers recorded before configs existed are backfilled by the schema-2 migration
   * with the initial config of their `type` in one transaction.
   */
  configId: string;
  /** Snapshot of the config's name at creation, kept for display after later renames. */
  configName: string;
  taskName: string;
  /**
   * Task role recorded at creation; absent on workers created before roles existed. Its short
   * built-in prompt guidance is applied only when the worker is created, never on resume.
   */
  taskRole?: WorkerTaskRole;
  ownerId: string;
  parentSessionId: string;
  projectId: string;
  projectPath: string;
  /**
   * Declared modification scope from the request, relative to cwd; `[]` means read-only. It
   * scopes the worker's task and review checks, not an additive filesystem permission.
   */
  writePaths: string[];
  workspace: WorkerWorkspace;
  cwd: string;
  createdAt: string;
  latestRun: WorkerRun | null;
};

/**
 * A persisted soft-budget reminder (`status: running`) or terminal result waiting for the host
 * to wake the parent session. A running task can produce periodic reminders, with at most one
 * undelivered reminder at a time and one terminal result per run. Notifications live in the
 * plugin outbox and never consume the user's three-message queue.
 */
export type WorkerNotification = {
  projectId?: string;
  parentSessionId?: string;
  taskName?: string;
  id: string;
  ownerId: string;
  workerId: string;
  runId: string;
  summary: string;
  status: WorkerNotificationStatus;
  createdAt: string;
  delivery: WorkerNotificationDelivery;
  /** Set when the host claims the notification in a batch; null before claiming. */
  batchId: string | null;
  /** Task-ledger id when this notification belongs to a submitted task; absent on legacy rows. */
  taskId?: string;
  /** Task version that produced the result; absent on legacy rows. */
  version?: number;
  /** Stable failure/blocking reason supplied by the ledger, when any. */
  reason?: string;
  /** Short verification evidence lines; never the full run log. */
  evidence?: string[];
  /** Short, actionable next step suggested for the parent session. */
  next?: string;
  /** Pre-launch decision gate or `waiting_input` question carried with the notification. */
  question?: WorkerTaskGate;
};

//----------------- WORKER CONFIGS, SETTINGS, COUNTS, AND UI SNAPSHOTS ------------

/**
 * One named, reusable execution configuration. `id` is a stable client-generated UUID chosen
 * when the config is created; renaming keeps it, deletion never allows reuse while worker
 * history still references it, and a config's `type` cannot change while any worker or run
 * history still references it (see `WorkerConfigUsage.referenced`). `configs` is the single
 * canonical source of per-engine settings; there is no separate `engine` field copying `type`.
 *
 * The `configs` array order is the persisted routing priority: a `taskRole` start takes the
 * first enabled matching config in list order that still has a free concurrency slot for the
 * owner's key, then the next matching config (even another engine) when all earlier matches are
 * full; when every match is full it queues on the first match instead of borrowing an unrelated
 * config. The settings UI reorders the list by dragging
 * and saving the whole `configs` array, so no order field or extra API is needed; reordering
 * never changes `defaultConfigId`.
 *
 * `model`/`effort` are the configured defaults used only when a request omits explicit
 * selections; null means the runner's own default. Pi stores the complete native model id,
 * which is often `provider/model`; agy stores a native model id from `agy models` (or an
 * operator-provided custom id).
 * `codex` is present for `type: "codex"` configs only: `modelProvider` is the Codex inference
 * service (null keeps Codex's own default), `env` is merged over the inherited environment for
 * the run, and `legacyExtraArgs` are separate `codex exec` argv entries that were originally
 * configured as extra args. Codex env values never enter `WorkerRun` or MCP-visible output.
 */
export type WorkerConfig = {
  id: string;
  name: string;
  type: SupportedWorkerType;
  enabled: boolean;
  roles: WorkerTaskRole[];
  concurrency: number;
  /** Default hard timeout for each run, initially 600 seconds; null disables it. */
  hardTimeoutSeconds: number | null;
  model: string | null;
  effort: string | null;
  codex?: WorkerCodexConfig;
  agy?: WorkerAgyConfig;
};

/**
 * AGY-only part of a `WorkerConfig`. `model` stays the preferred Gemini model; this optional
 * second model draws from the Claude pool and is only used when the Gemini pool is exhausted.
 * A config without it keeps the single-model behaviour.
 */
export type WorkerAgyConfig = {
  fallbackModel: string | null;
};

/** Codex-only part of a `WorkerConfig`; see `WorkerConfig.codex`. */
export type WorkerCodexConfig = {
  modelProvider: string | null;
  env: Record<string, string>;
  legacyExtraArgs: string[];
};

/**
 * Configured model and native reasoning effort projected for one worker type. Null means the
 * runner's existing native default; no plugin environment variable overrides Pi/DSH selection.
 * Codex uses its config plus configured extra args. Explicit start/resume selections take
 * precedence over these defaults.
 */
export type WorkerDefault = {
  model: string | null;
  effort: string | null;
};

/** Per-type configured defaults, projected from `WorkerConfig` for legacy readers only. */
export type WorkerDefaults = Record<WorkerType, WorkerDefault>;

/**
 * Legacy read-only projection of the Codex config selected by `WorkerSettings`'s per-engine
 * projection rule. It is never persisted on its own and is replaced as a whole only by the
 * legacy settings input. `env` is merged over the inherited environment, with a same-named key
 * replacing the inherited value; `extraArgs` are separate argv entries and are never joined into
 * a shell command. Settings are re-read for each start/resume, while the run's recorded home,
 * cwd, and native session identity stay fixed; explicit model/provider/effort selections win over
 * extra args. Environment values are settings-only and are never copied into `WorkerRun`.
 */
export type WorkerCodexSettings = {
  env: Record<string, string>;
  extraArgs: string[];
};

/**
 * Effective worker settings: the canonical read shape of `GET /state` and `PUT /settings`.
 *
 * Persisted canonical state is `schemaVersion`, `configs`, `defaultConfigId`, and the global
 * retention/reminder values. `schemaVersion` is server-managed and is never supplied by
 * clients. `defaultConfigId` must reference an enabled entry in `configs`.
 *
 * `concurrency`, `enabled`, `roles`, `defaults`, `codex`, `defaultWorkerType`, and
 * `hardTimeoutSeconds` are READ-ONLY
 * compatibility projections, never a second persistence source. Per engine they project the
 * engine's default config when `defaultConfigId` belongs to that engine, otherwise the first
 * config of that engine in list order; when an engine has no config, `enabled` is false, `roles`
 * is `[]`, `concurrency` is 1, `defaults` is null model/effort, and `codex` is empty env/args.
 * `defaultWorkerType` projects the type of `defaultConfigId`. Writers must update `configs`.
 *
 * Concurrency applies per `(parentSessionId, projectId, configId)` key, except GeminiDock which
 * applies its config's limit to the total occupancy of the same macOS user across projects and
 * instances. The first soft reminder defaults to 600 seconds / 20 steps, followed by timed reviews every `softReminderSeconds`.
 * Each config defaults to a 600-second hard timeout; explicit per-run timeouts override it.
 *
 * A config's `enabled` gates both newly accepted starts and newly accepted resumes; a run that
 * was already accepted, including queued work, is unchanged. `roles` only routes the config of a
 * new worker and never changes an existing worker or resume. A replayed request returns its
 * original record instead of reading these settings again.
 *
 * Fresh installs create only `pi-default` (name "pi default") and select it as the default.
 * The schema-2 migration creates the initial fixed configs `dsh-default`, `pi-default`, and
 * `codex-default` (names "dsh#1", "pi#1", "codex#1") from the previous
 * per-type maps and defaults, and sets `defaultConfigId` to the initial config matching the
 * previous `defaultWorkerType` (falling back to `dsh-default`).
 */
export type WorkerSettings = {
  schemaVersion: 2;
  configs: WorkerConfig[];
  defaultConfigId: string;
  /**
   * Startup capability for the GeminiDock Worker engine. True only when the service started
   * with `CLOUDCLI_ENABLE_GEMINIDOCK_WORKER === "true"` and its executable resolved. When false
   * or absent, GeminiDock configs are hidden from this projection and dispatch/resume is
   * forbidden, while the stored configs, default, and history are preserved.
   */
  geminidockEnabled?: boolean;
  /** Read-only projection; see the type comment. */
  readonly concurrency: Record<WorkerType, number>;
  /** Read-only projection of the `defaultConfigId` config's type. */
  readonly defaultWorkerType: WorkerType;
  /** Read-only projection; an engine with no config is false. */
  readonly enabled: Record<WorkerType, boolean>;
  /** Read-only projection; an engine with no config is `[]`. */
  readonly roles: Record<WorkerType, WorkerTaskRole[]>;
  /** Read-only projection; an engine with no config is null model/effort. */
  readonly defaults: WorkerDefaults;
  /** Read-only projection; an engine with no config is empty env/args. */
  readonly codex: WorkerCodexSettings;
  /** Days to retain finished runs and their logs, measured from finishedAt; initially 1. */
  retentionDays: number;
  /**
   * Project ids for which this setting closes the Worker plugin. Every new start or resume in
   * one of these projects is rejected from the persisted settings, including from sessions that
   * were opened before the project was added. Existing runs and history stay readable.
   */
  blockedProjectIds: string[];
  /**
   * Effective idle window of the AGY ACP process. A saved value wins; otherwise it comes from
   * `ACP_IDLE_TIMEOUT_ENV` or the 300-second default.
   */
  acpIdleTimeoutSeconds: number;
  /**
   * Optional newline-delimited `key=value` extra `-c` overrides for dedicated `codex-magpie`
   * app-server launches.
   * New backends always project a string defaulting to `""`; older backends omit it.
   */
  codexMagpieExtraArgs?: string;
  softReminderSeconds: number;
  softReminderSteps: number;
  /** Read-only compatibility projection of the default config's hard timeout. */
  readonly hardTimeoutSeconds: number | null;
};

/**
 * Canonical `PUT /settings` input. `configs` is replaced as a whole and validated atomically
 * before anything is persisted: ids are unique, `defaultConfigId` references an enabled config,
 * and an existing config keeps its `type` while referenced. Reminder values stay server-owned.
 * An omitted config timeout defaults to 600 seconds; null disables it.
 * An omitted `retentionDays` keeps the stored value. An omitted
 * `acpIdleTimeoutSeconds` keeps the saved value, or the environment/default fallback when none
 * was saved; a supplied value must be an integer from 1 through
 * `ACP_IDLE_TIMEOUT_MAX_SECONDS`. An omitted `blockedProjectIds` keeps the stored list; a
 * supplied list replaces it and must contain non-empty project ids.
 */
export type WorkerSettingsUpdate = {
  configs: WorkerConfig[];
  defaultConfigId: string;
  retentionDays?: number;
  acpIdleTimeoutSeconds?: number;
  blockedProjectIds?: string[];
  /**
   * Optional newline-delimited `key=value` overrides for `codex-magpie` app-server launches.
   * Omitted keeps the stored value; an empty or blank string explicitly clears it.
   */
  codexMagpieExtraArgs?: string;
};

/**
 * Legacy `PUT /settings` input, still accepted for older clients. It can only edit the initial
 * fixed configs `dsh-default` / `pi-default` / `codex-default`, matched by id even after they are
 * renamed: each supplied map entry updates the matching initial config, and a supplied
 * `defaultWorkerType` selects its initial config as `defaultConfigId`. If an initial config has
 * since been deleted the whole update is rejected; user-added configs are never editable through
 * this input.
 *
 * Concurrency and defaults stay compatible with older clients: `pi` is required while
 * `codex` is optional and keeps its existing value when omitted. A supplied `defaults` must
 * contain `pi`; a supplied `codex` object must include both `env` and `extraArgs`
 * and replaces the whole Codex launch block: `modelProvider` is re-extracted from the new
 * `extraArgs` and cleared when they no longer name one. Blank or null model/effort values clear
 * that configured default. `retentionDays` must be a positive integer.
 *
 * `enabled` and `roles` are whole-setting optional: when a map is supplied it must contain both
 * `pi` and `codex`; when omitted the stored value is kept. A supplied
 * `defaultWorkerType` must reference an initial config that is enabled afterwards. agy is not
 * part of this legacy shape; it is configured only through the canonical `configs` list.
 */
export type WorkerLegacySettingsInput = {
  concurrency: { pi: number } & { codex?: number };
  defaultWorkerType?: LegacyWorkerType;
  enabled?: Record<LegacyWorkerType, boolean>;
  roles?: Record<LegacyWorkerType, WorkerTaskRole[]>;
  defaults?: { pi: WorkerDefault } & { codex?: WorkerDefault };
  codex?: WorkerCodexSettings;
  retentionDays?: number;
  /** Optional saved idle window; omitted keeps the previous saved value or env fallback. */
  acpIdleTimeoutSeconds?: number;
};

/** `PUT /settings` accepts either the canonical shape or the mapped legacy shape. */
export type WorkerSettingsInput = WorkerSettingsUpdate | WorkerLegacySettingsInput;

/**
 * Credential-free config view exposed to MCP/model-visible context. Codex configs carry only
 * `modelProvider`; `env` and `legacyExtraArgs` remain in the authenticated UI REST/state view.
 */
export type WorkerConfigMcpView = Omit<WorkerConfig, "codex"> & {
  codex?: { modelProvider: string | null };
};

/**
 * MCP-safe settings view: canonical configs without Codex env/args plus the same read-only
 * per-engine projections as `WorkerSettings`, so older MCP guidance and tools keep working.
 */
export type WorkerMcpSettings = {
  configs: WorkerConfigMcpView[];
  defaultConfigId: string;
  defaultWorkerType: WorkerType;
  geminidockEnabled?: boolean;
  enabled: Record<WorkerType, boolean>;
  roles: Record<WorkerType, WorkerTaskRole[]>;
  concurrency: Record<WorkerType, number>;
  defaults: WorkerDefaults;
  retentionDays: number;
  softReminderSeconds: number;
  softReminderSteps: number;
  hardTimeoutSeconds: number | null;
};

//----------------- MODEL CATALOGS ------------

/**
 * One selectable model row. It mirrors the host provider catalog; additional host fields are
 * ignored by the Worker config editor. `effort` lists the real configured levels for this model.
 */
export type WorkerModelOption = {
  value: string;
  label: string;
  description?: string;
  effort?: {
    default?: string;
    values: Array<{ value: string; description?: string }>;
  };
};

/** Read-only provider model catalog used by the config editor. */
export type WorkerModelCatalog = {
  DEFAULT: string;
  OPTIONS: WorkerModelOption[];
  EFFORT_LEVELS?: string[];
};

/** Credential-free Codex inference-service directory from the host provider API. */
export type CodexModelsDirectory = {
  defaultProvider: string;
  providers: Array<{ id: string; name: string }>;
  hasCustomProviders?: boolean;
};

/** Models exposed by one Codex inference service; never carries provider credentials. */
export type CodexServiceModelCatalog = {
  modelProvider: string;
  /** Ids the picker shows by default. */
  models: string[];
  /**
   * Provider-scoped rows, including hidden models; older hosts omit them. Rows come only from
   * this service, so another service's models can never leak into the select.
   */
  items?: Array<WorkerModelOption & { isDefault?: boolean; hidden?: boolean }>;
};

/** One project row served to the settings UI from the host's project catalog. */
export type WorkerProjectOption = {
  /** Stable `project_id`; the blacklist persists this value, never a display name or path. */
  id: string;
  name: string;
  path: string;
};

/** `GET /projects` response used to choose blocked projects in the settings UI. */
export type WorkerProjectCatalog = {
  projects: WorkerProjectOption[];
};

/** One Pi model from the plugin's `GET /catalog/pi` response. */
export type PiModelOption = {
  provider: string;
  id: string;
  reasoning: boolean;
};

/**
 * `GET /catalog/pi` response. Pi stays a Worker execution engine and is not added to the host's
 * global `LLMProvider`; `thinkingLevels` are the native levels accepted as `effort`.
 */
export type PiModelCatalog = {
  models: PiModelOption[];
  thinkingLevels: string[];
};

/** One model from the native Antigravity CLI's own `agy models` directory. */
export type AgyModelOption = {
  /** The native CLI id persisted as a Worker config's `model` (for example `gemini-4-neon-high`). */
  id: string;
  /** The CLI's display name; it never replaces the persisted id. */
  label: string;
};

/**
 * `GET /catalog/agy` response, read from the local `agy models` command in the Worker environment.
 * AGY is a Worker execution engine only; its directory is network-backed, so the route runs on
 * demand instead of on settings load.
 */
export type AgyModelCatalog = {
  models: AgyModelOption[];
};

/** One remaining-quota window (for example weekly or 5-hour) inside an AGY model group. */
export type AgyQuotaBucket = {
  id: string;
  window: string;
  label: string;
  /** Remaining quota percentage clamped to whole numbers 0..100. */
  remainingPercent: number;
  /** ISO-8601 reset timestamp when counting down, or null when full / not scheduled. */
  resetAt: string | null;
};

/** One AGY model group's remaining quota summary. */
export type AgyQuotaGroup = {
  name: string;
  buckets: AgyQuotaBucket[];
};

/**
 * Latest cached AGY account remaining quota served by `GET /quota/agy` and
 * `POST /quota/agy/refresh`. Contains only display-needed quota fields, never raw CLI output
 * or account identifiers.
 */
export type AgyQuotaSnapshot = {
  status: "loading" | "ready" | "error";
  groups: AgyQuotaGroup[];
  /** ISO-8601 timestamp of the latest successful quota fetch, or null before any success. */
  updatedAt: string | null;
  /** Safe user-facing failure summary from the latest failed fetch, or null when healthy. */
  error: string | null;
};

//----------------- SHARED PROCESS CONTROLS ------------

/** The two fixed shared native engines whose process groups the settings UI may stop. */
export const WORKER_SHARED_PROCESS_ENGINES = ["agy-acp", "codex-magpie"] as const;
export type WorkerSharedProcessEngine =
  (typeof WORKER_SHARED_PROCESS_ENGINES)[number];

/** User-facing names for each fixed engine. */
export const WORKER_SHARED_PROCESS_LABELS: Record<
  WorkerSharedProcessEngine,
  string
> = {
  "agy-acp": "AGY ACP",
  "codex-magpie": "Codex Magpie app-server",
};

/**
 * One shared process's current lifecycle. `pid` is the native engine PID reported by the
 * guardian's `started` IPC message, never the guardian PID. `error` is set for unconfirmed
 * shutdowns so the UI cannot present a failed stop as success.
 */
export type WorkerSharedProcessStatus = {
  engine: WorkerSharedProcessEngine;
  label: string;
  state: "running" | "starting" | "stopping" | "unconfirmed" | "stopped";
  pid: number | null;
  error: string | null;
};

/** `GET /processes`: both fixed engines, running or not, without spawning anything. */
export type WorkerSharedProcessSnapshot = {
  processes: WorkerSharedProcessStatus[];
};

/**
 * `POST /processes/stop`: the engine plus the exact native PID the user saw. A mismatched PID
 * is stale and is rejected before any shutdown.
 */
export type WorkerSharedProcessStopInput = {
  engine: WorkerSharedProcessEngine;
  pid: number;
};

/** Result of one stop attempt; `stopped` is true only after confirmed group exit. */
export type WorkerSharedProcessStopResult = {
  engine: WorkerSharedProcessEngine;
  pid: number;
  stopped: boolean;
  process: WorkerSharedProcessStatus;
};

/**
 * Optional authenticated host catalog capabilities. The Worker client adds these as optional
 * `models` / `codexModelProviders` / `codexModelProviderModels` members of `WorkerHost` in
 * `client/api.ts`; a missing capability must read as "catalog unavailable".
 */
export type WorkerHostCatalogCapabilities = {
  models?(provider: "codex"): Promise<WorkerModelCatalog>;
  codexModelProviders?(): Promise<CodexModelsDirectory>;
  codexModelProviderModels?(
    modelProvider: string,
    source?: "gateway",
  ): Promise<CodexServiceModelCatalog>;
};

/** Worker counts keyed by every lifecycle status; absent keys are zero only in serialized data. */
export type WorkerCountsByStatus = Record<WorkerStatus, number>;

/** Number of workers in each lifecycle status; `total` is the sum across all worker types. */
export type WorkerCounts = {
  dsh: WorkerCountsByStatus;
  pi: WorkerCountsByStatus;
  codex: WorkerCountsByStatus;
  "codex-magpie": WorkerCountsByStatus;
  agy: WorkerCountsByStatus;
  geminidock: WorkerCountsByStatus;
  total: WorkerCountsByStatus;
};

/**
 * Reference usage of one config across the WHOLE store, never narrowed by a `GET /state`
 * project/session filter, so the UI can forbid deletion and engine changes reliably.
 * `referenced` is true when any worker record or run history uses the config, which locks its
 * engine and forbids reusing a deleted id. `activeRuns` counts non-terminal runs
 * (queued/starting/running/stopping/unknown) and is what blocks deletion; after a config is
 * deleted, terminal workers keep its name snapshot. Configs with no usage are absent from the
 * map, and ids referenced only by deleted-config history remain present.
 */
export type WorkerConfigUsage = {
  referenced: boolean;
  activeRuns: number;
};

/**
 * `GET /state` payload. Host/MCP control tokens are never present. This authenticated view
 * returns real stored settings including Codex env; the MCP/model-visible view uses
 * `WorkerMcpSettings`, which omits Codex env and extra args.
 */
export type WorkerStateSnapshot = {
  workers: WorkerRecord[];
  counts: WorkerCounts;
  settings: WorkerSettings;
  /** Per-config usage for `settings.configs`, computed from the whole store. */
  configUsage: Record<string, WorkerConfigUsage>;
  notifications: WorkerNotification[];
};

/** One keyset page of Worker history. `nextCursor` is opaque and null on the last page. */
export type WorkerHistoryPage<T> = {
  items: T[];
  nextCursor: string | null;
};

/** History collections exposed by the Worker REST API. */
export type WorkerHistoryKind = "finished" | "notifications";

/**
 * A notification row with its run's task title resolved for the same page, falling back to the
 * owning worker's original task name for older runs. The owning worker's scope lets the UI tell
 * equal task numbers in different projects or parent sessions apart.
 */
export type WorkerHistoryNotification = WorkerNotification & {
  taskName: string;
  projectId?: string;
  parentSessionId?: string;
};

/** Active cooldown of one AGY quota pool, reported to the UI as an ISO deadline. */
export type AgyQuotaCooldown = {
  group: AgyQuotaGroupKind;
  /** ISO-8601 deadline before which new runs of this pool must wait. */
  until: string;
  /**
   * `runtime` when a run's own 429 is still cooling the pool, so the UI can explain a cooldown
   * next to a healthy quota balance. Absent for quota or legacy rows.
   */
  reason?: "runtime";
};

/**
 * One lightweight row of the live task graph. It is the same summary the task panel returns plus
 * the real evidence of the referenced Worker run. `engine` is read from the worker record that
 * belongs to this task's project and parent session; `runStatus`/`startedAt`/`finishedAt` come
 * from that same worker's run. The run fields are null while the task has no run, after retention
 * cleared it, when the worker row is missing, or when the run belongs to another worker, while
 * `engine` may still be known. A task whose recorded worker is a retired DSH worker is omitted
 * like every other DSH view, while a worker row cleared by retention only nulls the evidence.
 * `updatedAt` is the ledger row's own change time, so an open task page can notice a same-version
 * handoff, terminal result, or rework without fetching a full report; hosts and fixtures that
 * predate it may omit it. Only summary fields are carried: no prompt, report, or log.
 */
export type WorkerTaskGraphItem = WorkerTaskSummary & {
  engine: WorkerType | null;
  runStatus: WorkerStatus | null;
  startedAt: string | null;
  finishedAt: string | null;
  updatedAt?: string;
};

/**
 * `GET /state?view=overview` payload. `workers` are the occupied and queued workers; terminal
 * history is paged separately. `agyCooldownUntil` is the earliest active ISO deadline for new
 * agy starts, or null when no cooldown is active; `agyCooldowns` lists each active pool deadline
 * so the UI can report the Gemini and Claude/GPT pools separately. A host that predates
 * `agyCooldowns` leaves it absent, and the legacy single deadline still applies to every pool.
 * `agyQuota` is the same cached account-quota snapshot served by `GET /quota/agy`, so every
 * screen reads balances and effective pool holds from one poll.
 * `liveTasks` is every open task in the same scope plus its recursive upstream rows, unpaged; a
 * host that predates the live graph leaves it absent while a current host always sends an array.
 */
export type WorkerOverviewSnapshot = {
  workers: WorkerRecord[];
  settings: WorkerSettings;
  configUsage: Record<string, WorkerConfigUsage>;
  agyCooldownUntil: string | null;
  agyCooldowns?: AgyQuotaCooldown[];
  agyQuota?: AgyQuotaSnapshot;
  finished: WorkerHistoryPage<WorkerRecord>;
  notifications: WorkerHistoryPage<WorkerHistoryNotification>;
  liveTasks?: WorkerTaskGraphItem[];
};

/** Minimal active-worker row used by the existing UI activity check. */
export type WorkerActivityWorker = {
  id: string;
  projectId: string;
  parentSessionId: string;
  latestRun: { status: WorkerStatus };
};

/** `GET /state?view=activity` payload. */
export type WorkerActivitySnapshot = {
  workers: WorkerActivityWorker[];
};

/** Query parameters for `GET /history`; `cursor` is opaque plugin-issued state. */
export type WorkerHistoryQuery = WorkerStateQuery & {
  kind: WorkerHistoryKind;
  cursor?: string;
};

/**
 * One page of raw run output. `prevCursor` is the byte offset this page starts at and is null when
 * the page starts at the log start, so a reader can walk backwards page by page. `nextCursor` is
 * the offset to continue from and is null when no further page exists.
 */
export type WorkerLogPage = {
  text: string;
  prevCursor: string | null;
  nextCursor: string | null;
  done: boolean;
};

/** Raw output stream exposed by `GET /workers/:workerId/logs`. */
export type WorkerLogStream = "events" | "stderr";

/**
 * Query parameters for one log page; cursors are opaque plugin-issued strings. Without a cursor a
 * page starts at the beginning; `tail` instead reads a bounded window from the end (4 KiB unless
 * `limit` overrides it) so a running log can be followed with the returned cursor. `before` reads
 * one page ending exactly at that offset instead, which is how a reader pages backwards from a
 * tail window; the returned `prevCursor` is the next `before`.
 */
export type WorkerLogQuery = {
  runId?: string;
  stream: WorkerLogStream;
  cursor?: string;
  before?: string;
  limit?: number;
  tail?: boolean;
};

/** Query parameters for `GET /state`. Both filters are optional and may be combined. */
export type WorkerStateQuery = {
  projectId?: string;
  parentSessionId?: string;
};

//----------------- CONVERSATION VIEW ------------

/**
 * One read-only row of a run's conversation view. The Worker plugin parses the run's existing
 * `events.log` JSONL pages into these rows; there is no server-side aggregation, conversation
 * cache, or session mapping behind it. `id` is stable per source row so the same row can be
 * updated in place: a streaming placeholder, tool call, and tool result of one call share it.
 *
 * `role` is limited to what a user can read: `user`, `assistant`, `tool` (a call and/or its
 * result) and `error`. Unknown init/status/system/developer events stay in the raw event log and
 * never become rows. `thinking` marks a reasoning row, `streaming` a not-yet-authoritative row.
 * Tool rows carry `toolId` (the provider's call id), `toolName`, `toolInput`, and `toolOutput`;
 * `isError` marks a failed call or result.
 */
export type WorkerConversationMessage = {
  id: string;
  role: "user" | "assistant" | "tool" | "error";
  text: string;
  thinking?: boolean;
  streaming?: boolean;
  toolId?: string;
  toolName?: string;
  toolInput?: Record<string, unknown>;
  toolOutput?: string;
  isError?: boolean;
};

/**
 * `GET /workers/:workerId/input` response: the prompt this run was actually launched with, or
 * null when no record survives. `prompt.md` in the run directory is the durable source; the
 * plugin's in-memory prompt is only a fallback for a run whose file is not written yet. The
 * request task name and the current configuration are never substituted here.
 */
export type WorkerRunInput = {
  prompt: string | null;
};

/** Query parameters for one run-scoped read; `runId` defaults to the worker's latest run. */
export type WorkerRunQuery = {
  runId?: string;
};

/** Error envelope returned by every protected UI REST endpoint. */
export type WorkerApiError = {
  error: WorkerError;
};

//----------------- HOST IPC PROTOCOL ------------

/** Fixed IPC channel between the Codex host and the Worker plugin. */
export type WorkerIpcChannel = "cloudcli-workers";

/** Payload of each host-to-plugin request, keyed by the fixed action name. */
export type WorkerIpcRequestPayloads = {
  registerOwner: { owner: WorkerOwner; token: string };
  setOwnerPaused: { ownerId: string; paused: boolean; reason?: string };
  closeInstance: { appServerInstanceId: string; reason: string };
  closeAll: { reason: string };
  listNotifications: Record<string, never>;
  claimNotifications: { ownerId: string; eventIds: string[]; batchId: string };
  settleNotifications: { batchId: string; delivery: WorkerNotificationDelivery };
  hasActiveWorkers: { ownerId: string };
  retainedCodexWorkerSessionIds: Record<string, never>;
};

/** Fixed IPC action names. */
export type WorkerIpcAction = keyof WorkerIpcRequestPayloads;

/** Value of a successful response, keyed by action. */
export type WorkerIpcResponseValues = {
  registerOwner: WorkerOwner;
  setOwnerPaused: { confirmed: true };
  closeInstance: { workerIds: string[] };
  closeAll: { workerIds: string[] };
  listNotifications: WorkerNotification[];
  claimNotifications: { batchId: string; notifications: WorkerNotification[] };
  settleNotifications: { settled: true };
  hasActiveWorkers: boolean;
  retainedCodexWorkerSessionIds: string[];
};

/**
 * Inbound host request. `id` is echoed by the response so concurrent requests can be matched.
 * The payload only carries values the host is trusted to assert; ownership is established by
 * `registerOwner` and the plugin's token binding.
 */
export type WorkerIpcRequest = {
  [Action in WorkerIpcAction]: {
    channel: WorkerIpcChannel;
    id: string;
    kind: "request";
    action: Action;
    payload: WorkerIpcRequestPayloads[Action];
  };
}[WorkerIpcAction];

/** Successful IPC response; `value` depends on the request action. */
export type WorkerIpcSuccessResponse = {
  channel: WorkerIpcChannel;
  id: string;
  kind: "response";
  ok: true;
  value: WorkerIpcResponseValues[WorkerIpcAction];
};

/** Failed IPC response; `error` never contains owner tokens or credentials. */
export type WorkerIpcErrorResponse = {
  channel: WorkerIpcChannel;
  id: string;
  kind: "response";
  ok: false;
  error: WorkerError;
};

/** Complete IPC response union. */
export type WorkerIpcResponse = WorkerIpcSuccessResponse | WorkerIpcErrorResponse;

/** Value of a `changed` event: the affected owner and the worker records that changed. */
export type WorkerChangedEventValue = {
  ownerId: string;
  workerIds: string[];
};

/** Event pushed by the plugin; `changed` invalidates state and `notification` is new outbox data. */
export type WorkerIpcEvent =
  | {
      channel: WorkerIpcChannel;
      kind: "event";
      event: "changed";
      value: WorkerChangedEventValue;
    }
  | {
      channel: WorkerIpcChannel;
      kind: "event";
      event: "notification";
      value: WorkerNotification;
    };

//----------------- EXPLICIT TURN HANDOFF ------------

/**
 * Internal request header the CloudCLI proxy adds only after it captured a handoff-capable
 * native turn. It is not part of the MCP allowlist, so a client-supplied value never reaches
 * the plugin.
 */
export const WORKER_YIELD_HEADER = "x-cloudcli-worker-yield";

/** Marker value carried by both the host request header and the plugin response header. */
export const WORKER_YIELD_MARKER = "handoff";

/**
 * Request-header value the CloudCLI proxy sends only for a known, authorized owner whose live
 * turn cannot be handed off at this moment (for example while an accepted user steer has no
 * native user item yet). It never authorizes a handoff; it only lets the plugin answer
 * `YIELD_DEFERRED` instead of the more absolute `YIELD_UNSUPPORTED` that an old host implies.
 */
export const WORKER_YIELD_DEFERRED = "deferred";

/**
 * Internal response header the plugin sets only after an explicit, successful `worker_yield`.
 * The host proxy strips it and hands the captured turn back to its own runtime.
 */
export const WORKER_YIELD_RESPONSE_HEADER = "x-cloudcli-worker-yield-applied";

//----------------- CODEX HOST BRIDGE ------------

/** Arguments the host passes when registering a Codex thread's temporary Worker MCP config. */
export type CodexWorkerPrepareSessionInput = {
  sessionId: string;
  projectPath: string;
  /** Null is a valid detached-turn identity and must not be replaced with a guessed user id. */
  userId: string | number | null;
  /** Logical Codex runtime identity, independent of the current proxy process. */
  appServerInstanceId: string;
};

/**
 * Callbacks the Codex adapter injects into the Worker plugin instead of importing the Worker
 * module directly. `prepareSession` registers the temporary MCP thread config and never injects
 * the user's Codex skill; `activateSession` runs only for an explicit user turn; `stopSession`
 * and `closeAppServer` forward explicit host lifecycle cleanup. Idle transport exits never
 * close the logical owner. A null `prepareSession` result means no override is needed.
 */
export type CodexWorkerBridge = {
  prepareSession: (
    input: CodexWorkerPrepareSessionInput,
  ) => Promise<Record<string, unknown> | null>;
  activateSession: (sessionId: string) => Promise<void>;
  stopSession: (sessionId: string, reason: string) => Promise<boolean>;
  closeAppServer: (appServerInstanceId: string, reason: string) => Promise<void>;
  /**
   * True while this runtime's owner has at least one non-terminal Worker run.
   * Idle transport/proxy recycling consults it without changing Worker state.
   */
  hasActiveWorkers: (sessionId: string) => Promise<boolean>;
  /**
   * True while this parent still has a non-terminal Worker run or a pending
   * result/reminder notification that this turn is not already handling.
   * `handlingBatchId` is the trusted outbox batch of the automatic result turn
   * asking; only that batch's claimed notifications are ignored. A user turn
   * passes none, so every pending notification still blocks its prediction.
   */
  hasUnsettledWorkers?: (sessionId: string, handlingBatchId?: string) => Promise<boolean>;
};
