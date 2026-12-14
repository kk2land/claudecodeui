/**
 * Shared task-graph contracts for the Worker plugin's task ledger.
 *
 * The task ledger is the durable, deterministic record that sits between the parent session's
 * plan and individual Worker runs. It owns:
 *
 * - the shared plan text (`baseline`, `constraints`, `checks`) for one stable owner scope;
 * - each task's original prompt/acceptance text and per-version dependency snapshot;
 * - the association between a task version and the Worker run that executed it;
 * - each attempt's verbatim final text, notes, conclusion, verification, and evidence, kept
 *   independently of run-log retention so invalidated/in-flight runs still leave a readable record.
 *
 * A task is identified by `(parentSessionId, projectId, taskId)`. `taskId` is stable for that
 * whole scope: re-submitting an existing id is only accepted when every immutable field matches,
 * so task history can never be silently rewritten. Dependencies may only reference tasks in the
 * same scope.
 *
 * Lifecycle (`WorkerTaskStatus`):
 *
 * - `waiting`    – at least one dependency has not been accepted yet; nothing may launch.
 * - `ready`      – every dependency is accepted and the current version has no run yet.
 * - `running`    – the current version is associated with a Worker run.
 * - `review`     – that run reached a terminal state; the result waits for accept/rework/handoff.
 * - `accepted`   – a reviewer accepted the result (or an explicit reuse restored one).
 * - `abandoned`  – the task was closed without acceptance.
 *
 * `waiting`/`ready`/`running`/`review` are open; `accepted`/`abandoned` are closed. Result
 * notification acknowledgement is independent from accepting a task: accepting here records a
 * decision only, while the Worker outbox keeps its own delivery state.
 *
 * `accept` and `handoff` attach reviewer notes/artifacts to the current result; neither starts a
 * run. `rework` is the only decision that creates the next attempt, and its notes are carried into
 * `WorkerTaskLaunchInput.notes` for that attempt. `reuse` restores an earlier successful attempt
 * without a run. A running/reviewed dependent invalidated by upstream rework keeps its old attempt
 * (which may still finish) as history, while its new version waits for an explicit reuse/rework.
 *
 * These contracts are model-visible through MCP `worker_task_*` tools and through the Worker
 * panel endpoints. Optional notification fields (`taskId`, `version`, `reason`, `evidence`) let a
 * host correlate a Worker result with the task that produced it without parsing free text.
 */

import type { WorkerStartWorkspace, WorkerWorkspace } from "./contracts.js";
import type { WorkerTaskRole } from "./task-roles.js";

/** Every task lifecycle status. */
export const WORKER_TASK_STATUSES = [
  "waiting",
  "ready",
  "running",
  "review",
  "accepted",
  "abandoned",
] as const;

/** Lifecycle of one task version. */
export type WorkerTaskStatus = (typeof WORKER_TASK_STATUSES)[number];

/** Statuses that have not been closed by accept/abandon. */
export const WORKER_TASK_OPEN_STATUSES = [
  "waiting",
  "ready",
  "running",
  "review",
] as const satisfies readonly WorkerTaskStatus[];

/** Closed statuses; the panel includes these, the default snapshot excludes them. */
export const WORKER_TASK_CLOSED_STATUSES = [
  "accepted",
  "abandoned",
] as const satisfies readonly WorkerTaskStatus[];

/** Explicit reviewer/owner decisions accepted by `worker_task_update`. */
export const WORKER_TASK_ACTIONS = [
  "accept",
  "rework",
  "handoff",
  "abandon",
  "reuse",
  "answer",
  "retry",
  "resolve",
] as const;

/** One decision applied to the task version identified by the CAS triple. */
export type WorkerTaskAction = (typeof WORKER_TASK_ACTIONS)[number];

/** Terminal (or in-flight) state of one task attempt/version. */
export const WORKER_TASK_ATTEMPT_STATUSES = [
  "pending",
  "running",
  "succeeded",
  "waiting_input",
  "failed",
  "reused",
  "abandoned",
  "stale",
] as const;

/**
 * State of one attempt. `pending` has no run yet, `running` is associated with a run,
 * `succeeded`/`failed` are terminal run outcomes awaiting review, `reused` records an explicit
 * reuse or whole-package verification reuse, `abandoned` was closed with the task, and `stale`
 * marks a result invalidated by an upstream rework/handoff/abandon.
 */
export type WorkerTaskAttemptStatus =
  (typeof WORKER_TASK_ATTEMPT_STATUSES)[number];

/** Kind of attempt: a real Worker run, or a recorded reuse without a new run. */
export type WorkerTaskAttemptKind = "run" | "reuse";

/**
 * A decision the parent session must make before a task may start. `options` is an optional
 * closed set of acceptable answers. `resolution` is written only by
 * `worker_task_update.action = "resolve"` and is carried into the launched prompt, so a restart
 * keeps the same decision. A gate without a resolution blocks `launchDecision`.
 */
export type WorkerTaskGate = {
  question: string;
  options?: string[];
  resolution?: string;
};

/**
 * Source identity of an independent follow-up task. The referenced attempt must be a completed
 * (succeeded/reused) run in the same plan and owner scope; it is frozen into the new task's prompt
 * notes and is never turned into a dependency.
 */
export type WorkerTaskFollowUpSource = {
  taskId: string;
  version: number;
  runId: string;
};

/** Stable owner scope; tasks never cross this boundary. */
export type WorkerTaskScope = {
  parentSessionId: string;
  projectId: string;
};

/** Shared plan text submitted with a batch. All three fields are free-form strings. */
export type WorkerTaskPlanInput = {
  planId: string;
  baseline?: string;
  constraints?: string;
  checks?: string;
};

/** One task in a batch submission. */
export type WorkerTaskSubmitItem = {
  /** Stable for the whole owner scope; reuse with different content is rejected. */
  taskId: string;
  taskName: string;
  prompt: string;
  acceptance: string;
  /** Task ids in the same scope; omitted/empty means no prerequisites. */
  dependsOn?: string[];
  workspace: WorkerStartWorkspace;
  writePaths: string[];
  taskRole?: WorkerTaskRole;
  configId?: string;
  /**
   * Stable key for the review target. Only tasks with the same non-empty key, the same plan,
   * and the same trusted input version may reuse a result; a different target is independent.
   */
  verificationKey?: string;
  /** Decision the parent must resolve before this task may launch. */
  gate?: WorkerTaskGate;
  /**
   * Read-only follow-up of a completed attempt. Mutually exclusive with `verificationKey`.
   * The source is frozen into this task's prompt notes; it is not an implicit dependency.
   */
  followUp?: WorkerTaskFollowUpSource;
};

/** `worker_task_submit` input; `baseline`/`constraints`/`checks` are shared plan text. */
export type WorkerTaskSubmitInput = WorkerTaskPlanInput & {
  tasks: WorkerTaskSubmitItem[];
};

/** `worker_task_update` input; the triple is the compare-and-swap identity. */
export type WorkerTaskUpdateInput = {
  taskId: string;
  version: number;
  runId: string | null;
  action: WorkerTaskAction;
  mode?: "continue" | "fresh";
  baseRef?: string;
  notes?: string;
  artifacts?: WorkerTaskArtifact[];
  /**
   * Explicit engine config assignment. Allowed with `rework`/`retry` to force a fresh attempt
   * under a different config while keeping the task identity/history.
   */
  configId?: string;
  /**
   * Explicitly clear the persisted startup-failure circuit breaker. Required after three
   * consecutive real startup failures before rework/retry may create another attempt.
   */
  reopen?: boolean;
  /** Return the compact receipt instead of the default attempt snapshot. */
  view?: "compact";
  /**
   * Optional terminal notification to acknowledge in the same call. Acknowledged only after the
   * CAS decision succeeds and only when the event matches this task/version/run.
   */
  eventId?: string;
};

/** One artifact handed off with an update; paths are repository-relative or absolute. */
export type WorkerTaskArtifact = {
  path: string;
  commit?: string;
};

/** Snapshot query; the default only returns open tasks. */
export type WorkerTaskSnapshotQuery = {
  cursor?: string;
  limit?: number;
};

/** Result query; `runId` locates that attempt, and `taskId` must belong to the same task. */
export type WorkerTaskResultQuery = {
  taskId?: string;
  runId?: string;
  /** Full report: plan text, original prompt, every attempt, and the composed report. */
  full?: boolean;
  /**
   * Compact review (no report/history/plan) or the selected attempt's verbatim final text
   * (no plan and no other attempts). Omitted keeps the existing summary result.
   */
  view?: "compact" | "report";
};

/** Panel query; the project/session scope is mandatory and never filtered away. */
export type WorkerTaskPanelQuery = {
  /** Panel reads are always scoped to one project and parent session. */
  projectId?: string;
  parentSessionId?: string;
  cursor?: string;
  limit?: number;
};

/** Everyone may read the ledger's persisted plan text. */
export type WorkerTaskPlan = {
  parentSessionId: string;
  projectId: string;
  planId: string;
  baseline: string;
  constraints: string;
  checks: string;
  createdAt: string;
  updatedAt: string;
};

/** One version's dependency snapshot and its Worker run association. */
export type WorkerTaskAttempt = {
  /** Pinned before workspace creation, including a retry on a movable branch. */
  baseCommit?: string;
  messages?: {
    fromTaskId: string | null;
    text: string;
    read: boolean;
    delivery?: "steering" | "delivered" | "unknown" | "pending_resume";
  }[];
  taskId: string;
  version: number;
  runId: string | null;
  workerId: string | null;
  status: WorkerTaskAttemptStatus;
  kind: WorkerTaskAttemptKind;
  dependsOn: string[];
  inputVersion: string | null;
  verificationKey: string | null;
  conclusion: string | null;
  verification: string | null;
  evidence: string[];
  artifacts: WorkerTaskArtifact[];
  /** Reviewer/rework notes attached to this attempt. */
  notes?: string | null;
  handoffNotes?: string | null;
  promptStarted?: boolean;
  steerOffset?: number;
  /** Verbatim final text from the run, including any unparsable output or markers. */
  finalText?: string | null;
  /** Actual workspace used by the run, retained even after the Worker record/log is deleted. */
  workspace?: WorkerWorkspace;
  /** Real producing task/version when this attempt inherited a result (never a self-reference). */
  sourceTaskId?: string | null;
  sourceVersion?: number | null;
  reason: string | null;
  /** True when the final text yielded structured conclusion/verification/evidence. */
  parsed?: boolean;
  /** Structured question returned with `waiting_input`, retained for review. */
  question?: { question: string; options?: string[] };
  /** Engine config that actually ran this attempt, retained as history after reassignment. */
  configId?: string | null;
  createdAt: string;
  updatedAt: string;
};

/** Full persisted task, including original text and the current attempt association. */
export type WorkerTask = {
  pendingMessages?: { fromTaskId: string | null; text: string }[];
  resumeRunId?: string;
  retryBaseRef?: string;
  progressNote?: string;
  parentSessionId: string;
  projectId: string;
  planId: string;
  taskId: string;
  taskName: string;
  prompt: string;
  acceptance: string;
  dependsOn: string[];
  workspace: WorkerStartWorkspace;
  writePaths: string[];
  taskRole: WorkerTaskRole | null;
  configId: string | null;
  verificationKey: string | null;
  status: WorkerTaskStatus;
  version: number;
  workerId: string | null;
  runId: string | null;
  reason: string | null;
  /**
   * Runtime wait/block reason for the current version, set by the dispatcher. It never overwrites
   * the business `reason` (rework feedback or invalidation cause); summaries expose it as `reason`
   * and both fields stay available on the full task.
   */
  runtimeReason?: string | null;
  conclusion: string | null;
  verification: string | null;
  evidence: string[];
  /** Rework feedback for the next attempt; cleared once that attempt is accepted/abandoned. */
  notes?: string | null;
  /** Trusted clean input version recorded at launch; null for an unresolved/dirty tree. */
  inputVersion: string | null;
  /** Real producing task for an inherited result; never this task's own id. */
  reusedFromTaskId: string | null;
  /** Real producing version for `reusedFromTaskId` (null on legacy records). */
  reusedFromVersion?: number | null;
  /** Immediate task named by an explicit `reuse`; used only for idempotency. */
  reuseRequestTaskId?: string | null;
  /** Pre-launch decision gate; unresolved gates block launch. */
  gate?: WorkerTaskGate;
  /** Original completed attempt this task was created as an independent follow-up of. */
  followUp?: WorkerTaskFollowUpSource;
  /** Frozen read-only report carried into the prompt notes; not part of submission identity. */
  followUpContext?: string;
  /** Explicit engine config reassignment; launch prefers it over the submitted `configId`. */
  overrideConfigId?: string | null;
  /** Consecutive real startup failures on this task; reset by reopen or a real run. */
  startFailures?: number;
  /** Structured question from the latest `waiting_input` result. */
  question?: { question: string; options?: string[] };
  /** Optional persisted next-step hint; summaries derive the current one from state. */
  next?: string;
  createdAt: string;
  updatedAt: string;
};

/**
 * Locating projection shared by MCP tools and the panel. It deliberately omits prompt/acceptance
 * and evidence; callers that need them request `full`.
 */
export type WorkerTaskSummary = {
  attention?: "blocked" | "waiting_input";
  progressNote?: string;
  planId: string;
  taskId: string;
  taskName: string;
  version: number;
  status: WorkerTaskStatus;
  dependsOn: string[];
  workerId: string | null;
  runId: string | null;
  /** Effective reason: `runtimeReason` when set, otherwise the persisted business reason. */
  reason: string | null;
  /** The business reason even while a runtime reason shadows it. */
  runtimeReason?: string | null;
  /** Stable review target; null/absent when the task is not eligible for whole-package reuse. */
  verificationKey?: string | null;
  /**
   * Input stamp actually verified for this version's attempt, not a claim about the current HEAD
   * or any other version. Null while unresolved, dirty, not yet run, or after the credential was
   * cleared because the input changed during execution.
   */
  inputVersion?: string | null;
  /** Real producing task/version for an inherited attempt; null for a direct run. */
  sourceTaskId?: string | null;
  sourceVersion?: number | null;
  /** Target local project id resolved from the workspace, when one was requested. */
  targetProjectId?: string;
  gate?: WorkerTaskGate;
  followUp?: WorkerTaskFollowUpSource;
  startFailures?: number;
  /** Structured question awaiting an `answer`, mirrored from the task. */
  question?: { question: string; options?: string[] };
  /** Short, actionable Chinese next step derived from the current state. */
  next?: string;
  parentSessionId: string;
  projectId: string;
};

/** Keyset page used by the ledger's snapshot and panel queries. */
export type WorkerTaskPage<T> = {
  items: T[];
  nextCursor: string | null;
};

/** One task created/reused by a batch submission. */
export type WorkerTaskSubmitReceipt = {
  taskId: string;
  version: number;
  status: WorkerTaskStatus;
  dependsOn: string[];
  /** True only for the call that actually inserted the task/plan rows. */
  created: boolean;
  /** True when this call found an existing identical submission/task. */
  reused: boolean;
  /** See `WorkerTaskSummary.inputVersion`; null for a fresh task with no verified attempt yet. */
  inputVersion?: string | null;
  sourceTaskId?: string | null;
  sourceVersion?: number | null;
};

/** `worker_task_submit` result. `reused` is true when the whole batch was a retry. */
export type WorkerTaskSubmitResult = {
  parentSessionId: string;
  projectId: string;
  planId: string;
  submissionId: string;
  reused: boolean;
  tasks: WorkerTaskSubmitReceipt[];
};

/** `worker_task_update` result; `affected` lists downstream tasks invalidated/refreshed. */
export type WorkerTaskUpdateResult = {
  task: WorkerTaskSummary;
  /** Short attempt projection: no verbatim `finalText`; request `full` to expand it. */
  attempt: WorkerTaskAttempt | null;
  /** Parse outcome of the attempt's final text. */
  parsed?: boolean;
  /** Short excerpt for receipts; verbatim text stays behind a `full` result. */
  excerpt?: string | null;
  affected: string[];
  /** Present only when the update carried an `eventId`. */
  ack?: WorkerTaskAck;
};

/** Explicit acknowledgement outcome for an `eventId` sent with `worker_task_update`. */
export type WorkerTaskAck = {
  eventId: string;
  acknowledged: boolean;
};

/** Compact attempt locator; carries only review fields, never the verbatim final text. */
export type WorkerTaskCompactAttempt = {
  taskId: string;
  version: number;
  runId: string | null;
  workerId: string | null;
  status: WorkerTaskAttemptStatus;
  kind: WorkerTaskAttemptKind;
  /** Actual cwd used by this attempt's worktree, when the host recorded one. */
  cwd: string | null;
  artifacts: WorkerTaskArtifact[];
  reason: string | null;
};

/**
 * Compact review of one selected attempt: current task state plus the exact attempt locator,
 * actual cwd/artifacts, and the short outcome fields. No report, plan, or attempt history.
 */
export type WorkerTaskCompactResult = {
  summary: WorkerTaskSummary;
  attempt: WorkerTaskCompactAttempt | null;
  conclusion: string | null;
  verification: string | null;
  evidence: string[];
  parsed: boolean;
  excerpt: string | null;
  /** Verbatim selected attempt text; present only for `view: "report"`. */
  finalText?: string | null;
};

/**
 * Compact `worker_task_update` receipt: the exact post-CAS task locator plus affected ids and the
 * optional acknowledgement. Retry reports the outcome of the dispatch pass.
 */
export type WorkerTaskCompactReceipt = {
  attention?: WorkerTaskSummary["attention"];
  reason?: string | null;
  taskId: string;
  version: number;
  status: WorkerTaskStatus;
  runId: string | null;
  workerId: string | null;
  affected: string[];
  ack?: WorkerTaskAck;
};

/** `worker_task_update` response: unchanged default receipt, compact receipt, and optional ack. */
export type WorkerTaskUpdateResponse =
  | WorkerTaskUpdateResult
  | WorkerTaskCompactReceipt;

/** A launch is either safe to start, safe to satisfy by reuse, or blocked with a stable code. */
export type WorkerTaskLaunchDecision =
  | {
      approved: true;
      action: "launch";
      task: WorkerTaskSummary;
      /** Input version trusted for this launch; null means the workspace is dirty/unresolved. */
      inputVersion: string | null;
    }
  | {
      approved: true;
      action: "reuse";
      task: WorkerTaskSummary;
      inputVersion: string;
      reuse: {
        taskId: string;
        version: number;
        runId: string;
        workerId: string | null;
      };
    }
  | {
      approved: false;
      reason: WorkerTaskLaunchBlockReason;
      message: string;
      task: WorkerTaskSummary | null;
    };

/** Stable reasons a launch is not approved. */
export const WORKER_TASK_LAUNCH_BLOCKS = [
  "TASK_NOT_FOUND",
  "STALE_VERSION",
  "DEPENDENCIES_UNMET",
  "TASK_NOT_READY",
  "RUN_ALREADY_ASSOCIATED",
  "AWAITING_REVIEW",
  "OWNER_PENDING",
  "TASK_CLOSED",
  "TASK_GATE_PENDING",
  "TASK_START_FAILURES",
] as const;

/** Why a task cannot launch; callers may surface this verbatim. */
export type WorkerTaskLaunchBlockReason =
  (typeof WORKER_TASK_LAUNCH_BLOCKS)[number];

/** Everything the runtime needs to create the Worker run for a `launch` decision. */
export type WorkerTaskLaunchInput = {
  resumeRunId?: string;
  planId: string;
  taskId: string;
  version: number;
  taskName: string;
  prompt: string;
  acceptance: string;
  dependsOn: string[];
  workspace: WorkerStartWorkspace;
  writePaths: string[];
  taskRole: WorkerTaskRole | null;
  configId: string | null;
  verificationKey: string | null;
  pendingMessages?: WorkerTask["pendingMessages"];
  /** Rework notes that must be delivered to this attempt. */
  notes?: string | null;
  /** Gate (with resolution, once decided) carried to the dispatcher/prompt. */
  gate?: WorkerTaskGate;
};

/** `worker_task_snapshot` / panel item payload. */
export type WorkerTaskSnapshot = WorkerTaskPage<WorkerTaskSummary>;

/** `worker_task_result` / `taskPanelResult` detail payload. */
export type WorkerTaskDetail = {
  task: WorkerTask;
  plan: WorkerTaskPlan | null;
  attempts: WorkerTaskAttempt[];
  summary: WorkerTaskSummary;
  /** Tasks this task depends on, resolved in the same scope. */
  upstream: WorkerTaskSummary[];
  /** Tasks depending on this task, resolved in the same scope. */
  downstream: WorkerTaskSummary[];
  /** Composed Markdown report; always present in detail views. */
  report: string;
};

/** `worker_task_result` default (summary) projection. */
export type WorkerTaskResultSummary = {
  summary: WorkerTaskSummary;
  /** The attempt matched by `runId`/`taskId`, or the current-version attempt when none was given. */
  attempt: WorkerTaskAttempt | null;
  conclusion: string | null;
  verification: string | null;
  evidence: string[];
  /** True when structured fields came from the final text; false marks raw/unparsed output. */
  parsed: boolean;
  /** Short, single-value excerpt for the default projection; the verbatim text stays in `full`. */
  excerpt: string | null;
  /** Short structured report (no verbatim final text); always safe to send to a model. */
  report?: string;
  /** Present only when `full` was requested; each attempt carries its verbatim final text. */
  detail?: WorkerTaskDetail;
};

/**
 * Optional capability shape a host may expose in its worker context. `taskGraph: true` means the
 * `worker_task_*` tools and panel endpoints are available; older hosts omit the field, so clients
 * must treat absence as unsupported rather than assume the ledger exists.
 */
export type WorkerTaskCapabilities = {
  taskGraph: true;
};
