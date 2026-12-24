/**
 * Durable task ledger for batched Worker submissions.
 *
 * This module is the single owner of the task state machine, task SQLite tables, batch
 * validation, and compare-and-swap updates. `service.ts` wires it to Worker runs and the
 * MCP/panel boundaries; `server/task-workspace.ts` resolves workspaces and trusted input
 * versions. Keeping the ledger independent means every transition is testable without spawning a
 * Worker.
 *
 * Storage follows the existing `WorkerStore` style: one JSON `body` per row plus a handful of
 * indexed columns used for ordering/filtering. No attempt or task text depends on `runs`/logs, so
 * retention deletion never erases the original prompt, verbatim final text, notes, or evidence.
 *
 * Runtime launches resolve the workspace first, call `launchDecision`/`launchInput`, then
 * associate the run inside the caller's owner lock so one task version is never started twice.
 * A decision approves a launch, approves reuse (`markReused` instead of a run), or reports a
 * blocking reason. `attemptForRun` correlates a Worker result back to its real version.
 *
 * Automatic reuse is limited to initial dispatch with the same plan, non-empty `verificationKey` and trusted
 * `inputVersion`, never a dirty/unresolved tree. Only one owner runs at a time: a later task with
 * the same target waits (`OWNER_PENDING`) while the owner is running/review, then reuses after
 * acceptance. A different verification target is independent.
 *
 * `accept`/`handoff` only attach notes/artifacts to the current result; `rework` is the only
 * decision that creates the next attempt, and its notes are delivered through `launchInput.notes`.
 * If an upstream rework invalidates a running/reviewed dependent, the old attempt is kept intact
 * (a late `finishRun` may still record its result) while the new version waits for an explicit
 * reuse/rework; stale CAS packets cannot advance or unlock anything.
 *
 * `accept` is a ledger decision only; it never touches the notification outbox (`ack` is owned by
 * the store's delivery state).
 */

import { createHash } from "node:crypto";
import { WORKER_TASK_ROLES } from "../shared/task-roles.js";
import type { WorkerTaskRole } from "../shared/task-roles.js";
import type {
  WorkerStartWorkspace,
  WorkerStateQuery,
  WorkerStatus,
  WorkerTaskGraphItem,
  WorkerType,
  WorkerWorkspace,
} from "../shared/contracts.js";
import { WORKER_TASK_ACTIONS, WORKER_TASK_OPEN_STATUSES } from "../shared/tasks.js";
import type {
  WorkerTask,
  WorkerTaskArtifact,
  WorkerTaskAttempt,
  WorkerTaskCompactAttempt,
  WorkerTaskCompactResult,
  WorkerTaskDetail,
  WorkerTaskFollowUpSource,
  WorkerTaskGate,
  WorkerTaskLaunchBlockReason,
  WorkerTaskLaunchDecision,
  WorkerTaskLaunchInput,
  WorkerTaskPage,
  WorkerTaskPanelQuery,
  WorkerTaskPlan,
  WorkerTaskResultQuery,
  WorkerTaskResultSummary,
  WorkerTaskScope,
  WorkerTaskSnapshotQuery,
  WorkerTaskStatus,
  WorkerTaskSubmitInput,
  WorkerTaskSubmitItem,
  WorkerTaskSubmitReceipt,
  WorkerTaskSubmitResult,
  WorkerTaskSummary,
  WorkerTaskUpdateInput,
  WorkerTaskUpdateResult,
} from "../shared/tasks.js";
import type { WorkerStore } from "./store.js";
import { WorkerFailure } from "./shared/index.js";

//----------------- ERRORS AND INTERNAL SHAPES ------------

/** Stable ledger failure codes; the service maps them to MCP/API errors verbatim. */
export type TaskLedgerErrorCode =
  | "TASK_INVALID_INPUT"
  | "TASK_NOT_FOUND"
  | "TASK_CONTENT_CONFLICT"
  | "TASK_DEPENDENCY_MISSING"
  | "TASK_DEPENDENCY_CYCLE"
  | "TASK_STALE"
  | "TASK_NOT_READY"
  | "TASK_DEPENDENCIES_UNMET"
  | "TASK_ALREADY_CLOSED"
  | "TASK_RUN_NOT_SUCCEEDED"
  | "TASK_NOTHING_TO_REUSE"
  | "TASK_REUSE_UNAVAILABLE"
  | "TASK_ATTEMPT_MISSING";

/** Typed ledger rejection; extends the existing boundary failure type. */
export class TaskLedgerError extends WorkerFailure {
  constructor(
    override readonly code: TaskLedgerErrorCode,
    message: string,
  ) {
    super(code, message);
    this.name = "TaskLedgerError";
  }
}

type NormalizedTask = {
  taskId: string;
  planId: string;
  taskName: string;
  prompt: string;
  acceptance: string;
  dependsOn: string[];
  workspace: WorkerStartWorkspace;
  writePaths: string[];
  taskRole: WorkerTaskRole | null;
  configId: string | null;
  verificationKey: string | null;
  gate?: WorkerTaskGate;
  followUp?: WorkerTaskFollowUpSource;
  followUpContext?: string;
};

type Cursor = {
  primary: string;
  id: string;
  /** Panel cursors include the scope so equal timestamps/ids across sessions stay unique. */
  parentSessionId?: string;
  projectId?: string;
  /**
   * Panel pages key on the immutable `created_at`, so a row updated after the cursor was issued
   * cannot move behind the boundary. A cursor without this marker was issued while the panel
   * still ordered by `updated_at`; it restarts once at the first page of the new order.
   */
  order?: "createdAt";
};

//----------------- CANONICALIZATION HELPERS ------------

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;
const INPUT_CHANGED_REASON =
  "INPUT_CHANGED_DURING_RUN: the verified input changed while this run was executing; the result needs manual acceptance and cannot be reused";

const roleValues = new Set<string>(WORKER_TASK_ROLES.map((role) => role.value));

function invalid(message: string): never {
  throw new TaskLedgerError("TASK_INVALID_INPUT", message);
}

function asString(value: unknown, field: string): string {
  if (typeof value !== "string") invalid(`${field} must be a string`);
  return value;
}

function nonEmpty(value: unknown, field: string): string {
  const text = asString(value, field);
  if (!text.trim()) invalid(`${field} must not be empty`);
  return text;
}

function optionalString(value: unknown, field: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  return asString(value, field);
}

function optionalNonEmpty(value: unknown, field: string): string | null {
  const text = optionalString(value, field);
  return text === undefined || !text.trim() ? null : text.trim();
}

function stringArray(value: unknown, field: string): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) invalid(`${field} must be an array of strings`);
  return value.map((item, index) => nonEmpty(item, `${field}[${index}]`));
}

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function mergeNotes(
  existing: string | null,
  notes: string | undefined,
): string | null {
  const next = notes?.trim();
  if (!next) return existing;
  if (!existing) return next;
  return existing.split("\n").includes(next)
    ? existing
    : `${existing}\n${next}`;
}

function mergeArtifacts(
  existing: readonly WorkerTaskArtifact[],
  added: readonly WorkerTaskArtifact[],
): WorkerTaskArtifact[] {
  const merged = new Map<string, WorkerTaskArtifact>();
  for (const artifact of [...existing, ...added])
    merged.set(`${artifact.path}\u0000${artifact.commit ?? ""}`, artifact);
  return [...merged.values()];
}

function canonicalArtifacts(value: unknown): WorkerTaskArtifact[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) invalid("artifacts must be an array");
  return value.map((item, index) => {
    if (!item || typeof item !== "object" || Array.isArray(item))
      invalid(`artifacts[${index}] must be an object`);
    const record = item as Record<string, unknown>;
    const commit = optionalNonEmpty(
      record.commit,
      `artifacts[${index}].commit`,
    );
    return {
      path: nonEmpty(record.path, `artifacts[${index}].path`),
      ...(commit ? { commit } : {}),
    };
  });
}

function canonicalWorkspace(
  value: unknown,
  field: string,
): WorkerStartWorkspace {
  if (!value || typeof value !== "object" || Array.isArray(value))
    invalid(`${field} must be an object`);
  const record = value as Record<string, unknown>;
  if (record.mode !== "worktree" && record.mode !== "existing")
    invalid(`${field}.mode must be "worktree" or "existing"`);
  const workspace: WorkerStartWorkspace = { mode: record.mode };
  const cwd = optionalNonEmpty(record.cwd, `${field}.cwd`);
  if (cwd) workspace.cwd = cwd;
  const baseRef = optionalNonEmpty(record.baseRef, `${field}.baseRef`);
  if (baseRef) workspace.baseRef = baseRef;
  if (record.allowDirtySource !== undefined) {
    if (typeof record.allowDirtySource !== "boolean")
      invalid(`${field}.allowDirtySource must be a boolean`);
    workspace.allowDirtySource = record.allowDirtySource;
  }
  const projectId = optionalNonEmpty(record.projectId, `${field}.projectId`);
  if (projectId) workspace.projectId = projectId;
  if (record.setup !== undefined) {
    if (typeof record.setup !== "boolean")
      invalid(`${field}.setup must be a boolean`);
    workspace.setup = record.setup;
  }
  return workspace;
}

/** Clones an already-validated submit gate; the MCP boundary owns structural validation. */
function canonicalGate(gate: WorkerTaskGate): WorkerTaskGate {
  return {
    question: gate.question,
    ...(gate.options?.length ? { options: [...new Set(gate.options)] } : {}),
  };
}

/** Single-line decision text; `mergeNotes` dedupes it across resolve/rework/relaunch. */
function gateDecision(gate: WorkerTaskGate | undefined): string | undefined {
  return gate?.resolution !== undefined
    ? `关卡决定: ${gate.question} => ${gate.resolution}`
    : undefined;
}

function canonicalFollowUp(
  value: unknown,
  field: string,
): WorkerTaskFollowUpSource {
  if (!value || typeof value !== "object" || Array.isArray(value))
    invalid(`${field} must be an object`);
  const record = value as Record<string, unknown>;
  if (!Number.isInteger(record.version) || (record.version as number) < 1)
    invalid(`${field}.version must be a positive integer`);
  return {
    taskId: nonEmpty(record.taskId, `${field}.taskId`),
    version: record.version as number,
    runId: nonEmpty(record.runId, `${field}.runId`),
  };
}

function contentKey(task: {
  planId: string;
  taskName: string;
  prompt: string;
  acceptance: string;
  workspace: WorkerStartWorkspace;
  writePaths: string[];
  dependsOn: string[];
  taskRole: WorkerTaskRole | null;
  configId: string | null;
  verificationKey: string | null;
  gate?: WorkerTaskGate;
  followUp?: WorkerTaskFollowUpSource;
}): string {
  return JSON.stringify({
    planId: task.planId,
    taskName: task.taskName,
    prompt: task.prompt,
    acceptance: task.acceptance,
    workspace: task.workspace,
    writePaths: task.writePaths,
    dependsOn: task.dependsOn,
    taskRole: task.taskRole,
    configId: task.configId,
    verificationKey: task.verificationKey,
    gate: task.gate
      ? { question: task.gate.question, options: task.gate.options ?? [] }
      : null,
    followUp: task.followUp ?? null,
  });
}

function canonicalTask(
  value: WorkerTaskSubmitItem,
  index: number,
  planId: string,
): NormalizedTask {
  if (!value || typeof value !== "object" || Array.isArray(value))
    invalid(`tasks[${index}] must be an object`);
  const taskRole = optionalNonEmpty(value.taskRole, `tasks[${index}].taskRole`);
  if (taskRole && !roleValues.has(taskRole))
    invalid(`tasks[${index}].taskRole is not a known role`);
  const dependsOn = stringArray(value.dependsOn, `tasks[${index}].dependsOn`);
  const gate =
    value.gate === undefined || value.gate === null
      ? undefined
      : canonicalGate(value.gate);
  const followUp =
    value.followUp === undefined || value.followUp === null
      ? undefined
      : canonicalFollowUp(value.followUp, `tasks[${index}].followUp`);
  const verificationKey = optionalNonEmpty(
    value.verificationKey,
    `tasks[${index}].verificationKey`,
  );
  if (verificationKey && (gate || followUp))
    invalid(
      `tasks[${index}] cannot combine verificationKey with gate or followUp`,
    );
  return {
    taskId: nonEmpty(value.taskId, `tasks[${index}].taskId`),
    planId,
    taskName: nonEmpty(value.taskName, `tasks[${index}].taskName`),
    prompt: nonEmpty(value.prompt, `tasks[${index}].prompt`),
    acceptance: nonEmpty(value.acceptance, `tasks[${index}].acceptance`),
    dependsOn: [...new Set(dependsOn)],
    workspace: canonicalWorkspace(value.workspace, `tasks[${index}].workspace`),
    writePaths: stringArray(value.writePaths, `tasks[${index}].writePaths`),
    taskRole: (taskRole as WorkerTaskRole | null) ?? null,
    configId: optionalNonEmpty(value.configId, `tasks[${index}].configId`),
    verificationKey,
    gate,
    followUp,
  };
}

const EXCERPT_LIMIT = 400;

function excerptOf(attempt: WorkerTaskAttempt | null | undefined): string | null {
  const text = attempt?.finalText?.slice(attempt.steerOffset ?? 0);
  if (!text) return null;
  const trimmed = text.trim();
  if (!trimmed) return null;
  return trimmed.length <= EXCERPT_LIMIT
    ? trimmed
    : `${trimmed.slice(0, EXCERPT_LIMIT)}…`;
}

function limitOf(value: number | undefined): number {
  if (value === undefined) return DEFAULT_LIMIT;
  if (!Number.isInteger(value) || value < 1 || value > MAX_LIMIT)
    invalid(`limit must be an integer between 1 and ${MAX_LIMIT}`);
  return value;
}

function encodeCursor(cursor: Cursor): string {
  return Buffer.from(JSON.stringify(cursor)).toString("base64url");
}

function decodeCursor(value: string | undefined): Cursor | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(
      Buffer.from(value, "base64url").toString("utf8"),
    ) as unknown;
    if (
      parsed &&
      typeof parsed === "object" &&
      typeof (parsed as Cursor).primary === "string" &&
      typeof (parsed as Cursor).id === "string" &&
      ((parsed as Cursor).parentSessionId === undefined ||
        typeof (parsed as Cursor).parentSessionId === "string") &&
      ((parsed as Cursor).projectId === undefined ||
        typeof (parsed as Cursor).projectId === "string") &&
      ((parsed as Cursor).order === undefined ||
        (parsed as Cursor).order === "createdAt")
    )
      return parsed as Cursor;
  } catch {
    // fall through to the stable invalid-cursor error
  }
  return invalid("cursor is invalid");
}

/** One selected graph row; trusted ledger JSON is parsed once at this typed boundary. */
type LiveGraphRow = {
  parent_session_id: string;
  project_id: string;
  plan_id: string;
  task_id: string;
  status: WorkerTaskStatus;
  version: number;
  updated_at: string;
  task_name: string | null;
  depends_on: string | null;
  worker_id: string | null;
  run_id: string | null;
  reason: string | null;
  runtime_reason: string | null;
  progress_note: string | null;
  verification_key: string | null;
  worker_type: WorkerType | null;
  run_status: WorkerStatus | null;
  started_at: string | null;
  finished_at: string | null;
};

//----------------- LEDGER ------------

function attention(reason: string | null, runtime?: string | null) {
  if (reason?.startsWith("WAITING_INPUT: ")) return "waiting_input" as const;
  if (runtime && !runtime.startsWith("OWNER_PENDING:")) return "blocked" as const;
  return undefined;
}

/** Short Chinese next step for the summary and failure notifications. */
function nextOf(
  task: WorkerTask,
  attempt: WorkerTaskAttempt | null,
): string | undefined {
  const failures = task.startFailures ?? 0;
  if (task.status === "abandoned") return undefined;
  if (task.gate && task.gate.resolution === undefined) {
    const options = task.gate.options?.length
      ? `（可选：${task.gate.options.join(" / ")}）`
      : "";
    return `先解决关卡：worker_task_update action=resolve，notes 回答「${task.gate.question}」${options}`;
  }
  if (failures >= 3)
    return task.status === "review"
      ? `连续 ${failures} 次启动失败已熔断；worker_task_update action=rework, reopen:true（可附 configId）重新指派`
      : `连续 ${failures} 次启动失败已熔断；worker_task_update action=retry, reopen:true（可附 configId）再启动`;
  if (task.question || task.reason?.startsWith("WAITING_INPUT: "))
    return "等待答复：worker_task_update action=answer，notes 回答当前问题";
  const runtime = task.runtimeReason ?? "";
  const code = runtime.split(":")[0]?.trim() ?? "";
  // OWNER_PENDING is an automatic wait for a shared verification owner, not a failure.
  if (code === "OWNER_PENDING") return undefined;
  if (code === "TASK_HANDOFF_MISSING" || code === "TASK_HANDOFF_SOURCE_MISSING" || code === "TASK_HANDOFF_UNVERIFIED")
    return "上游产物缺失或无法核实：先让上游 worker_task_update action=handoff 补交/确认产物，再重试";
  if (code === "TASK_VERIFICATION_STALE")
    return "上游验证凭证已过期：先 worker_task_update action=rework 上游验证任务，再重试";
  if (code === "TASK_RESUME_MISSING")
    return "原会话已不可用：worker_task_update action=retry, mode=fresh 重新开始";
  if (code === "STOP_UNCONFIRMED")
    return "上次停止未确认：先用 worker_recover 确认停止，再重试";
  switch (task.status) {
    case "waiting":
      return task.dependsOn.length
        ? `等待依赖验收：${task.dependsOn.join(", ")}`
        : undefined;
    case "ready":
      if (runtime.startsWith("START_FAILED"))
        return `启动失败 ${failures}/3；检查后用 action=retry（可附 configId）重试`;
      return runtime
        ? `当前被阻塞：${code || runtime}；处理后用 action=retry 重试`
        : undefined;
    case "review":
      if (attempt?.status !== "failed") return undefined;
      return failures > 0
        ? `启动失败 ${failures}/3；worker_task_update action=rework（可附 configId）重新指派`
        : "运行失败：worker_task_update action=rework（可附 configId）重新指派";
  }
  return undefined;
}

export class TaskLedger {
  private readonly now: () => number;

  constructor(
    private readonly store: WorkerStore,
    options: { now?: () => number } = {},
  ) {
    this.now = options.now ?? Date.now;
  }

  private get db() {
    return this.store.taskDatabase();
  }

  private timestamp(): string {
    return new Date(this.now()).toISOString();
  }

  /**
   * Validates a follow-up source and freezes its accepted report into the new task's prompt.
   * The source stays an independent reference: it is never added to `dependsOn`, and the original
   * task/attempt is never modified. Doing this at submit time keeps the prompt stable across
   * restarts and lets the dispatcher's normal prompt composition carry the fixed context.
   */
  private freezeFollowUp(
    scope: WorkerTaskScope,
    planId: string,
    task: NormalizedTask,
  ): string {
    const source = task.followUp!;
    if (source.taskId === task.taskId)
      invalid(`task ${task.taskId}: followUp cannot reference itself`);
    const origin = this.task(scope, source.taskId);
    if (!origin)
      throw new TaskLedgerError(
        "TASK_NOT_FOUND",
        `task ${task.taskId} followUp source ${source.taskId} does not exist in this scope`,
      );
    if (origin.planId !== planId)
      invalid(
        `task ${task.taskId}: followUp source ${source.taskId} belongs to plan ${origin.planId}`,
      );
    if (task.dependsOn.includes(source.taskId))
      invalid(
        `task ${task.taskId}: followUp source ${source.taskId} cannot also be a dependency`,
      );
    if (
      (origin.workspace.projectId ?? scope.projectId) !==
      (task.workspace.projectId ?? scope.projectId)
    )
      invalid(
        `task ${task.taskId}: followUp must run in the same project as ${source.taskId}`,
      );
    const attempt = this.attempt(scope, source.taskId, source.version);
    if (
      !attempt ||
      attempt.runId !== source.runId ||
      (attempt.status !== "succeeded" && attempt.status !== "reused")
    )
      throw new TaskLedgerError(
        "TASK_RUN_NOT_SUCCEEDED",
        `task ${task.taskId}: followUp source ${source.taskId} v${source.version} run ${source.runId} is not a completed attempt`,
      );
    const finalText = attempt.finalText?.trim();
    const excerpt =
      finalText && finalText.length > 2000
        ? `${finalText.slice(0, 2000)}…`
        : finalText;
    const lines = [
      "## 追问来源（只读）",
      `- 原任务: ${origin.taskId} ${origin.taskName}（版本 ${source.version}，运行 ${source.runId}）`,
      `- 结论: ${attempt.conclusion ?? "(none)"}`,
      `- 验证: ${attempt.verification ?? "(none)"}`,
      `- 证据: ${attempt.evidence.length ? attempt.evidence.join("; ") : "(none)"}`,
    ];
    if (excerpt) lines.push("- 报告摘录:", excerpt);
    return lines.join("\n");
  }

  //----------------- SUBMISSION ------------

  /**
   * Validates and applies one whole batch. Task-id stability, content conflicts, dependency
   * existence, and cycles are checked before the first write; the transaction rolls back on any
   * failure. An identical retry returns the original receipts and creates nothing new.
   */
  submit(
    scope: WorkerTaskScope,
    input: WorkerTaskSubmitInput,
  ): WorkerTaskSubmitResult {
    if (!input || typeof input !== "object" || Array.isArray(input))
      invalid("submit input must be an object");
    const planId = nonEmpty(input.planId, "planId");
    const provided = {
      baseline: input.baseline !== undefined,
      constraints: input.constraints !== undefined,
      checks: input.checks !== undefined,
    };
    const baseline =
      input.baseline === undefined ? "" : asString(input.baseline, "baseline");
    const constraints =
      input.constraints === undefined
        ? ""
        : asString(input.constraints, "constraints");
    const checks =
      input.checks === undefined ? "" : asString(input.checks, "checks");
    if (!Array.isArray(input.tasks) || input.tasks.length === 0)
      invalid("tasks must be a non-empty array");

    const normalized = input.tasks.map((item, index) =>
      canonicalTask(item, index, planId),
    );
    const batchIds = new Set<string>();
    for (const task of normalized) {
      if (batchIds.has(task.taskId))
        invalid(`duplicate taskId in batch: ${task.taskId}`);
      batchIds.add(task.taskId);
    }

    return this.store.transaction(() => {
      const priorPlan = this.plan(scope, planId);
      const fixed = this.fixedPlanInput(priorPlan, provided, {
        baseline,
        constraints,
        checks,
      });
      const fingerprint = hash(
        JSON.stringify({
          plan: { planId, ...fixed },
          tasks: [...normalized]
            .sort((left, right) => left.taskId.localeCompare(right.taskId))
            .map(({ followUpContext: _context, ...task }) => ({
              taskId: task.taskId,
              content: task,
            })),
        }),
      );
      const duplicate = this.db
        .prepare(
          `SELECT result FROM task_ledger_submissions
            WHERE parent_session_id=? AND project_id=? AND fingerprint=?`,
        )
        .get(scope.parentSessionId, scope.projectId, fingerprint) as
        { result: string } | undefined;
      if (duplicate) {
        const stored = JSON.parse(duplicate.result) as WorkerTaskSubmitResult;
        const current = this.taskMap(scope);
        return {
          ...stored,
          reused: true,
          tasks: stored.tasks.map((receipt) => {
            const task = current.get(receipt.taskId);
            if (!task) return { ...receipt, created: false, reused: true };
            const summary = this.summaryOf(task);
            return {
              taskId: task.taskId,
              version: task.version,
              status: task.status,
              dependsOn: [...task.dependsOn],
              created: false,
              reused: true,
              inputVersion: summary.inputVersion ?? null,
              sourceTaskId: summary.sourceTaskId ?? null,
              sourceVersion: summary.sourceVersion ?? null,
            };
          }),
        };
      }

      const existing = this.taskMap(scope);
      for (const task of normalized) {
        const prior = existing.get(task.taskId);
        if (!prior) continue;
        if (prior.planId !== planId)
          throw new TaskLedgerError(
            "TASK_CONTENT_CONFLICT",
            `task ${task.taskId} already belongs to plan ${prior.planId}`,
          );
        if (contentKey(prior) !== contentKey(task))
          throw new TaskLedgerError(
            "TASK_CONTENT_CONFLICT",
            `task ${task.taskId} already exists with different content`,
          );
      }

      const known = new Set([...existing.keys(), ...batchIds]);
      for (const task of normalized) {
        for (const dependency of task.dependsOn) {
          if (dependency === task.taskId)
            throw new TaskLedgerError(
              "TASK_DEPENDENCY_CYCLE",
              `task ${task.taskId} cannot depend on itself`,
            );
          if (!known.has(dependency))
            throw new TaskLedgerError(
              "TASK_DEPENDENCY_MISSING",
              `task ${task.taskId} depends on unknown task ${dependency}`,
            );
        }
      }
      this.assertAcyclic(existing, normalized);

      for (const task of normalized) {
        if (!task.followUp || existing.has(task.taskId)) continue;
        if (task.writePaths.length)
          invalid(
            `task ${task.taskId}: a followUp task is read-only; writePaths must be empty`,
          );
        task.followUpContext = this.freezeFollowUp(scope, planId, task);
      }

      const at = this.timestamp();
      this.savePlan({
        parentSessionId: scope.parentSessionId,
        projectId: scope.projectId,
        planId,
        ...fixed,
        createdAt: priorPlan?.createdAt ?? at,
        updatedAt: priorPlan?.updatedAt ?? at,
      });

      const all = new Map(existing);
      const receipts: WorkerTaskSubmitReceipt[] = [];
      for (const task of normalized) {
        const prior = existing.get(task.taskId);
        if (prior) {
          const summary = this.summaryOf(prior);
          receipts.push({
            taskId: prior.taskId,
            version: prior.version,
            status: prior.status,
            dependsOn: prior.dependsOn,
            created: false,
            reused: true,
            inputVersion: summary.inputVersion ?? null,
            sourceTaskId: summary.sourceTaskId ?? null,
            sourceVersion: summary.sourceVersion ?? null,
          });
          continue;
        }
        const account = this.account(all, task.dependsOn);
        const status: WorkerTaskStatus = account.unmet ? "waiting" : "ready";
        const created: WorkerTask = {
          parentSessionId: scope.parentSessionId,
          projectId: scope.projectId,
          planId,
          taskId: task.taskId,
          taskName: task.taskName,
          prompt: task.prompt,
          acceptance: task.acceptance,
          dependsOn: task.dependsOn,
          workspace: task.workspace,
          writePaths: task.writePaths,
          taskRole: task.taskRole,
          configId: task.configId,
          verificationKey: task.verificationKey,
          status,
          version: 1,
          workerId: null,
          runId: null,
          reason: null,
          runtimeReason: null,
          conclusion: null,
          verification: null,
          evidence: [],
          notes: task.followUpContext ?? null,
          inputVersion: null,
          reusedFromTaskId: null,
          reusedFromVersion: null,
          reuseRequestTaskId: null,
          gate: task.gate,
          followUp: task.followUp,
          followUpContext: task.followUpContext,
          overrideConfigId: null,
          startFailures: 0,
          createdAt: at,
          updatedAt: at,
        };
        this.saveTask(created);
        this.saveAttempt(scope, this.pendingAttempt(created, at, null));
        all.set(created.taskId, created);
        receipts.push({
          taskId: created.taskId,
          version: 1,
          status,
          dependsOn: created.dependsOn,
          created: true,
          reused: false,
          inputVersion: null,
          sourceTaskId: null,
          sourceVersion: null,
        });
      }

      const result: WorkerTaskSubmitResult = {
        parentSessionId: scope.parentSessionId,
        projectId: scope.projectId,
        planId,
        submissionId: fingerprint,
        reused: false,
        tasks: receipts,
      };
      this.db
        .prepare(
          `INSERT INTO task_ledger_submissions
            (parent_session_id,project_id,fingerprint,result,created_at)
           VALUES(?,?,?,?,?)`,
        )
        .run(
          scope.parentSessionId,
          scope.projectId,
          fingerprint,
          JSON.stringify(result),
          at,
        );
      return result;
    });
  }

  //----------------- CAS UPDATE ------------

  /**
   * Applies one reviewer decision. The CAS triple is checked before anything changes; a stale
   * version/runId cannot advance the task or unlock dependents.
   */
  update(
    scope: WorkerTaskScope,
    input: WorkerTaskUpdateInput,
  ): WorkerTaskUpdateResult {
    if (!input || typeof input !== "object")
      invalid("update input must be an object");
    const taskId = nonEmpty(input.taskId, "taskId");
    if (!Number.isInteger(input.version) || input.version < 1)
      invalid("version must be a positive integer");
    if (input.runId !== null && typeof input.runId !== "string")
      invalid("runId must be a string or null");
    if (!(WORKER_TASK_ACTIONS as readonly string[]).includes(input.action))
      invalid(`unknown action: ${String(input.action)}`);
    const notes = optionalString(input.notes, "notes");
    if (notes !== undefined && notes.length > 20_000)
      invalid("notes is too long");
    const artifacts = canonicalArtifacts(input.artifacts);
    const configId =
      input.configId === undefined
        ? undefined
        : nonEmpty(input.configId, "configId");
    if (input.reopen !== undefined && typeof input.reopen !== "boolean")
      invalid("reopen must be a boolean");
    if (input.reopen && input.action !== "retry" && input.action !== "rework")
      invalid("reopen requires retry or rework");
    if (configId && input.action !== "retry" && input.action !== "rework")
      invalid("configId requires retry or rework");

    return this.store.transaction(() => {
      const task = this.requireTask(scope, taskId);
      const at = this.timestamp();

      const duplicate =
        (input.action === "accept" || input.action === "abandon") &&
        task.status ===
          (input.action === "accept" ? "accepted" : "abandoned") &&
        task.version === input.version &&
        task.runId === input.runId;
      if (duplicate) return this.updateResult(scope, task, []);

      // A decided gate stays replayable with the original runId:null even after the task has
      // launched. Only the same version is relaxed; every other action keeps full CAS.
      if (
        input.action === "resolve" &&
        input.runId === null &&
        task.version === input.version &&
        task.gate?.resolution !== undefined
      )
        return this.resolveGate(scope, task, notes, at);

      this.requireCas(task, input.version, input.runId);
      if (task.status === "abandoned")
        throw new TaskLedgerError(
          "TASK_ALREADY_CLOSED",
          `task ${task.taskId} is already abandoned`,
        );

      if (input.baseRef && input.action !== "retry") invalid("baseRef requires retry");
      if (input.mode && input.action !== "rework" && input.action !== "retry") invalid("mode requires rework or retry");
      switch (input.action) {
        case "retry":
          if (task.status !== "ready" || !task.runtimeReason)
            throw new TaskLedgerError("TASK_NOT_READY", "Only blocked, unstarted tasks can retry");
          if ((task.startFailures ?? 0) >= 3 && !input.reopen)
            throw new TaskLedgerError(
              "TASK_NOT_READY",
              "Startup failures are circuit-broken; retry requires reopen=true",
            );
          if (input.reopen) task.startFailures = 0;
          if (configId) task.overrideConfigId = configId;
          if (input.mode === "continue") invalid("retry only accepts fresh");
          if (input.mode === "fresh" || configId) {
            delete task.resumeRunId;
            delete task.pendingMessages;
          }
          if (input.baseRef) {
            if (task.workspace.mode !== "worktree" || task.resumeRunId)
              invalid("baseRef requires a new worktree");
            task.retryBaseRef = input.baseRef;
          }
          if (input.reopen) task.runtimeReason = null;
          task.updatedAt = at;
          this.saveTask(task);
          return this.updateResult(scope, task, []);
        case "answer": {
          const attempt = this.attempt(scope, taskId, task.version);
          if (attempt?.status !== "waiting_input" || !notes?.trim())
            invalid("answer requires a pending question and nonempty notes");
          const options = attempt.question?.options;
          if (options?.length) {
            const chosen = options.find(
              (option) => option.trim() === notes.trim(),
            );
            if (!chosen)
              invalid(`answer must be one of: ${options.join(", ")}`);
          }
          task.resumeRunId = task.runId ?? undefined;
          const answer = "问题 " + task.reason!.slice("WAITING_INPUT: ".length) + "\n答复 " + notes;
          return this.rework(scope, task, answer, at);
        }
        case "accept":
          return this.accept(scope, task, notes, artifacts, at);
        case "rework": {
          if ((task.startFailures ?? 0) >= 3 && !input.reopen)
            throw new TaskLedgerError(
              "TASK_NOT_READY",
              "Startup failures are circuit-broken; rework requires reopen=true",
            );
          const editing = task.workspace.mode === "worktree" || task.writePaths.length > 0;
          const previous = this.attempt(scope, task.taskId, task.version);
          if (configId && previous?.status !== "failed")
            invalid("configId reassignment requires a failed attempt");
          if (configId) task.overrideConfigId = configId;
          if (input.reopen) task.startFailures = 0;
          const started = previous?.promptStarted !== false;
          const mode = configId
            ? "fresh"
            : (input.mode ??
              (editing && task.runId && !task.reusedFromTaskId && started
                ? "continue"
                : "fresh"));
          if (mode === "continue" && (!task.runId || task.reusedFromTaskId))
            invalid("continue requires a run owned by this task");
          task.resumeRunId = mode === "continue" ? task.runId! : undefined;
          if (mode === "fresh") delete task.pendingMessages;
          return this.rework(scope, task, notes, at);
        }
        case "resolve":
          return this.resolveGate(scope, task, notes, at);
        case "handoff":
          return this.handoff(scope, task, notes, artifacts, at);
        case "abandon":
          return this.abandon(scope, task, notes, at);
        case "reuse":
          return this.reuse(scope, task, notes, artifacts, at);
        default:
          return invalid(`unknown action: ${String(input.action)}`);
      }
    });
  }

  /**
   * Answers a pre-launch gate with the reviewer notes. The same answer on the same version is
   * idempotent; a different answer after a decision is a conflict. A closed option set is
   * enforced here so an invalid choice can never reach the launched prompt.
   */
  private resolveGate(
    scope: WorkerTaskScope,
    task: WorkerTask,
    notes: string | undefined,
    at: string,
  ): WorkerTaskUpdateResult {
    const gate = task.gate;
    if (!gate)
      throw new TaskLedgerError(
        "TASK_NOT_READY",
        `task ${task.taskId} has no gate to resolve`,
      );
    const answer = notes?.trim();
    if (!answer) invalid("resolve requires notes containing the chosen answer");
    const chosen = gate.options?.length
      ? gate.options.find((option) => option.trim() === answer)
      : answer;
    if (!chosen)
      invalid(`answer must be one of: ${(gate.options ?? []).join(", ")}`);
    if (gate.resolution !== undefined) {
      if (gate.resolution === chosen)
        return this.updateResult(scope, task, []);
      throw new TaskLedgerError(
        "TASK_CONTENT_CONFLICT",
        `task ${task.taskId} gate was already resolved as ${gate.resolution}`,
      );
    }
    gate.resolution = chosen;
    task.notes = mergeNotes(task.notes ?? null, gateDecision(gate));
    if (task.runtimeReason?.startsWith("TASK_GATE_PENDING"))
      task.runtimeReason = null;
    task.updatedAt = at;
    this.saveTask(task);
    return this.updateResult(scope, task, []);
  }

  private accept(
    scope: WorkerTaskScope,
    task: WorkerTask,
    notes: string | undefined,
    artifacts: WorkerTaskArtifact[],
    at: string,
  ): WorkerTaskUpdateResult {
    if (task.status !== "review")
      throw new TaskLedgerError(
        "TASK_NOT_READY",
        `task ${task.taskId} is ${task.status}, not awaiting review`,
      );
    this.requireDependenciesAccepted(scope, task);
    const attempt = this.attempt(scope, task.taskId, task.version);
    if (!attempt || attempt.status !== "succeeded")
      throw new TaskLedgerError(
        "TASK_RUN_NOT_SUCCEEDED",
        `task ${task.taskId} attempt ${task.version} has no successful result`,
      );
    attempt.notes = mergeNotes(attempt.notes ?? null, notes);
    attempt.handoffNotes = mergeNotes(attempt.handoffNotes ?? null, notes);
    attempt.artifacts = mergeArtifacts(attempt.artifacts, artifacts);
    attempt.updatedAt = at;
    this.saveAttempt(scope, attempt);

    task.status = "accepted";
    task.reason = null;
    task.runtimeReason = null;
    delete task.question;
    task.notes = notes?.trim() || null;
    task.conclusion = attempt.conclusion;
    task.verification = attempt.verification;
    task.evidence = [...attempt.evidence];
    task.updatedAt = at;
    this.saveTask(task);
    return this.updateResult(
      scope,
      task,
      this.refreshReady(scope, task.taskId, at),
    );
  }

  /**
   * The only decision that creates the next attempt. The previous attempt stays readable (with
   * its final text and evidence) but is marked stale so it can never be reused or accepted.
   */
  private rework(
    scope: WorkerTaskScope,
    task: WorkerTask,
    notes: string | undefined,
    at: string,
  ): WorkerTaskUpdateResult {
    if (task.status !== "review" && task.status !== "accepted")
      throw new TaskLedgerError(
        "TASK_NOT_READY",
        `task ${task.taskId} is ${task.status}; only a finished result can be reworked`,
      );
    if (task.resumeRunId) {
      const previous = this.attempt(scope, task.taskId, task.version)!;
      if (previous.promptStarted === false)
        notes = mergeNotes(task.notes ?? null, notes) ?? undefined;
      const unread = previous.messages?.filter(m => !m.read && !m.delivery);
      if (unread?.length) {
        for (const message of unread) {
          (task.pendingMessages ??= []).push({ fromTaskId: message.fromTaskId, text: message.text });
          message.delivery = "pending_resume";
        }
        this.saveAttempt(scope, previous);
      }
    } else {
      delete task.pendingMessages;
    }
    const invalidatedVersion = task.version;
    this.staleAttempts(scope, task.taskId, task.version, at);
    task.version += 1;
    task.status = this.dependenciesAccepted(scope, task.dependsOn)
      ? "ready"
      : "waiting";
    task.runId = null;
    task.workerId = null;
    task.inputVersion = null;
    task.conclusion = null;
    task.verification = null;
    task.evidence = [];
    task.reusedFromTaskId = null;
    task.reusedFromVersion = null;
    task.reuseRequestTaskId = null;
    task.runtimeReason = null;
    delete task.question;
    delete task.progressNote;
    task.reason = notes?.trim() || "REWORK";
    task.notes = mergeNotes(
      mergeNotes(task.followUpContext ?? null, gateDecision(task.gate)),
      notes,
    );
    task.updatedAt = at;
    this.saveTask(task);
    this.saveAttempt(scope, this.pendingAttempt(task, at, task.notes ?? null));
    const affected = this.invalidateDownstream(
      scope,
      task.taskId,
      invalidatedVersion,
      "DEPENDENCY_REWORKED",
      at,
    );
    return this.updateResult(scope, task, affected);
  }

  /** Appends already-confirmed artifacts/notes to the current result; never runs or bumps a version. */
  private handoff(
    scope: WorkerTaskScope,
    task: WorkerTask,
    notes: string | undefined,
    artifacts: WorkerTaskArtifact[],
    at: string,
  ): WorkerTaskUpdateResult {
    if (
      task.status !== "running" &&
      task.status !== "review" &&
      task.status !== "accepted"
    )
      throw new TaskLedgerError(
        "TASK_NOT_READY",
        `task ${task.taskId} is ${task.status}; only an existing result can be handed off`,
      );
    const attempt = this.attempt(scope, task.taskId, task.version);
    if (!attempt)
      throw new TaskLedgerError(
        "TASK_ATTEMPT_MISSING",
        `task ${task.taskId} attempt ${task.version} has no record`,
      );
    attempt.notes = mergeNotes(attempt.notes ?? null, notes);
    attempt.handoffNotes = mergeNotes(attempt.handoffNotes ?? null, notes);
    attempt.artifacts = mergeArtifacts(attempt.artifacts, artifacts);
    attempt.updatedAt = at;
    this.saveAttempt(scope, attempt);
    task.updatedAt = at;
    this.saveTask(task);
    return this.updateResult(scope, task, [], attempt);
  }

  private abandon(
    scope: WorkerTaskScope,
    task: WorkerTask,
    notes: string | undefined,
    at: string,
  ): WorkerTaskUpdateResult {
    const invalidatedVersion = task.version;
    task.status = "abandoned";
    task.reason = notes?.trim() || "ABANDONED";
    task.runtimeReason = null;
    delete task.question;
    task.notes = notes?.trim() || null;
    task.updatedAt = at;
    this.saveTask(task);
    const attempt = this.attempt(scope, task.taskId, task.version);
    if (
      attempt &&
      (attempt.status === "pending" || attempt.status === "running")
    ) {
      attempt.status = "abandoned";
      attempt.notes = mergeNotes(attempt.notes ?? null, notes);
      attempt.updatedAt = at;
      this.saveAttempt(scope, attempt);
    }
    const affected = this.invalidateDownstream(
      scope,
      task.taskId,
      invalidatedVersion,
      "DEPENDENCY_ABANDONED",
      at,
    );
    return this.updateResult(scope, task, affected);
  }

  /**
   * Explicitly restores the latest successful attempt without a new run. Used both for an
   * invalidated version awaiting review and for an upstream-rewritten ready task.
   */
  private reuse(
    scope: WorkerTaskScope,
    task: WorkerTask,
    notes: string | undefined,
    artifacts: WorkerTaskArtifact[],
    at: string,
  ): WorkerTaskUpdateResult {
    if (
      task.status !== "waiting" &&
      task.status !== "ready" &&
      task.status !== "review"
    )
      throw new TaskLedgerError(
        "TASK_NOT_READY",
        `task ${task.taskId} is ${task.status}; only an invalidated task can be reused`,
      );
    this.requireDependenciesAccepted(scope, task);
    if (task.gate && task.gate.resolution === undefined)
      throw new TaskLedgerError(
        "TASK_NOT_READY",
        `task ${task.taskId} has an unresolved gate`,
      );
    if ((task.startFailures ?? 0) >= 3)
      throw new TaskLedgerError(
        "TASK_NOT_READY",
        `task ${task.taskId} is circuit-broken by startup failures`,
      );
    const prior = this.latestSuccessfulAttempt(
      scope,
      task.taskId,
      task.version,
    );
    if (!prior || !prior.runId)
      throw new TaskLedgerError(
        "TASK_NOTHING_TO_REUSE",
        `task ${task.taskId} has no earlier successful attempt to reuse`,
      );
    const sourceTaskId =
      prior.kind === "reuse" ? (prior.sourceTaskId ?? null) : null;
    const sourceVersion =
      prior.kind === "reuse" ? (prior.sourceVersion ?? null) : null;
    const reuseAttempt: WorkerTaskAttempt = {
      ...prior,
      version: task.version,
      kind: "reuse",
      status: "reused",
      sourceTaskId,
      sourceVersion,
      dependsOn: [...task.dependsOn],
      notes: mergeNotes(null, notes),
      handoffNotes: mergeNotes(null, notes),
      artifacts: mergeArtifacts(prior.artifacts, artifacts),
      parsed: prior.parsed ?? this.attemptParsed(prior),
      createdAt: at,
      updatedAt: at,
      reason: notes?.trim() || "REUSED",
    };
    this.saveAttempt(scope, reuseAttempt);

    task.status = "accepted";
    task.workerId = prior.workerId;
    task.runId = prior.runId;
    task.reusedFromTaskId = sourceTaskId;
    task.reusedFromVersion = sourceVersion;
    task.reuseRequestTaskId = null;
    task.reason = null;
    task.runtimeReason = null;
    delete task.question;
    task.notes = notes?.trim() || null;
    task.conclusion = prior.conclusion;
    task.verification = prior.verification;
    task.evidence = [...prior.evidence];
    task.inputVersion = prior.inputVersion;
    task.updatedAt = at;
    this.saveTask(task);
    return this.updateResult(
      scope,
      task,
      this.refreshReady(scope, task.taskId, at),
      reuseAttempt,
    );
  }

  //----------------- LAUNCH / RUN ASSOCIATION ------------

  /**
   * Read-only launch gate. The caller must still hold its owner lock between this decision and
   * `associateRun`/`markReused`; both re-check CAS, so a racing launch cannot start twice.
   */
  launchDecision(
    scope: WorkerTaskScope,
    query: { taskId: string; version?: number; inputVersion?: string | null },
  ): WorkerTaskLaunchDecision {
    const taskId = nonEmpty(query.taskId, "taskId");
    const task = this.task(scope, taskId);
    if (!task)
      return this.blocked(
        "TASK_NOT_FOUND",
        `task ${taskId} does not exist in this scope`,
        null,
      );
    const summary = this.summaryOf(task);
    if (query.version !== undefined && query.version !== task.version)
      return this.blocked(
        "STALE_VERSION",
        `task ${taskId} is version ${task.version}, not ${query.version}`,
        summary,
      );
    if (task.status === "accepted" || task.status === "abandoned")
      return this.blocked(
        "TASK_CLOSED",
        `task ${taskId} is ${task.status}`,
        summary,
      );
    if (task.gate && task.gate.resolution === undefined)
      return this.blocked(
        "TASK_GATE_PENDING",
        `task ${taskId} has an unresolved gate: ${task.gate.question}`,
        summary,
      );
    if ((task.startFailures ?? 0) >= 3)
      return this.blocked(
        "TASK_START_FAILURES",
        `task ${taskId} failed to start ${task.startFailures} times; reopen it before retrying`,
        summary,
      );

    const account = this.account(this.taskMap(scope), task.dependsOn);
    if (account.unmet)
      return this.blocked(
        "DEPENDENCIES_UNMET",
        `task ${taskId} is waiting for: ${account.missing.join(", ")}`,
        summary,
      );
    if (task.status === "waiting")
      return this.blocked(
        "TASK_NOT_READY",
        `task ${taskId} is waiting to be re-planned`,
        summary,
      );
    if (task.status === "running")
      return this.blocked(
        "RUN_ALREADY_ASSOCIATED",
        `task ${taskId} is already running`,
        summary,
      );
    if (task.status === "review")
      return this.blocked(
        "AWAITING_REVIEW",
        `task ${taskId} is awaiting review`,
        summary,
      );

    const inputVersion =
      typeof query.inputVersion === "string" && query.inputVersion.trim()
        ? query.inputVersion.trim()
        : null;
    // Later versions carry a decision or new instructions that a previous check never saw.
    if (inputVersion && task.verificationKey && task.version === 1) {
      const owner = this.ownerCandidate(scope, task, inputVersion);
      if (owner?.status === "accepted" && owner.runId)
        return {
          approved: true,
          action: "reuse",
          task: summary,
          inputVersion,
          reuse: {
            taskId: owner.taskId,
            version: owner.version,
            runId: owner.runId,
            workerId: owner.workerId,
          },
        };
      if (owner)
        return this.blocked(
          "OWNER_PENDING",
          `task ${taskId} must wait for ${owner.taskId} (${owner.status}) to finish the shared verification target`,
          summary,
        );
    }
    return { approved: true, action: "launch", task: summary, inputVersion };
  }

  /** Stored launch input for a ready version; null when the task is not launchable. */
  launchInput(
    scope: WorkerTaskScope,
    query: { taskId: string; version?: number },
  ): WorkerTaskLaunchInput | null {
    const task = this.task(scope, nonEmpty(query.taskId, "taskId"));
    if (!task || task.status !== "ready") return null;
    if (query.version !== undefined && query.version !== task.version)
      return null;
    return {
      planId: task.planId,
      taskId: task.taskId,
      version: task.version,
      taskName: task.taskName,
      prompt: task.prompt,
      acceptance: task.acceptance,
      dependsOn: [...task.dependsOn],
      workspace: task.retryBaseRef ? { ...task.workspace, baseRef: task.retryBaseRef } : task.workspace,
      resumeRunId: task.resumeRunId,
      pendingMessages: task.pendingMessages,
      writePaths: [...task.writePaths],
      taskRole: task.taskRole,
      configId: task.overrideConfigId ?? task.configId,
      verificationKey: task.verificationKey,
      notes: task.notes ?? null,
      gate: task.gate
        ? {
            question: task.gate.question,
            ...(task.gate.options?.length
              ? { options: [...task.gate.options] }
              : {}),
            ...(task.gate.resolution !== undefined
              ? { resolution: task.gate.resolution }
              : {}),
          }
        : undefined,
    };
  }

  /**
   * Associates the Worker run that was actually started. Repeating the exact association is
   * idempotent; a different run or an older version is rejected.
   */
  associateRun(
    scope: WorkerTaskScope,
    input: {
      taskId: string;
      version: number;
      runId: string;
      workerId: string;
      baseCommit?: string;
      inputVersion?: string | null;
      /** Actual config chosen by runtime routing; wins over the task's assignment. */
      configId?: string;
    },
  ): WorkerTaskUpdateResult {
    const taskId = nonEmpty(input.taskId, "taskId");
    const runId = nonEmpty(input.runId, "runId");
    const workerId = nonEmpty(input.workerId, "workerId");
    if (!Number.isInteger(input.version) || input.version < 1)
      invalid("version must be a positive integer");
    return this.store.transaction(() => {
      const task = this.requireTask(scope, taskId);
      if (
        task.status === "running" &&
        task.version === input.version &&
        task.runId === runId
      )
        return this.updateResult(scope, task, []);
      this.requireCas(task, input.version, task.runId);
      if (task.status !== "ready")
        throw new TaskLedgerError(
          "TASK_NOT_READY",
          `task ${taskId} is ${task.status}, not ready to launch`,
        );
      this.requireDependenciesAccepted(scope, task);
      const at = this.timestamp();
      task.status = "running";
      task.runId = runId;
      task.workerId = workerId;
      task.inputVersion = input.inputVersion ?? null;
      task.reason = null;
      task.updatedAt = at;
      this.saveTask(task);
      const attempt =
        this.attempt(scope, taskId, task.version) ??
        this.pendingAttempt(task, at, task.notes ?? null);
      attempt.kind = "run";
      attempt.status = "running";
      attempt.runId = runId;
      attempt.workerId = workerId;
      attempt.configId =
        input.configId ?? task.overrideConfigId ?? task.configId;
      if (input.baseCommit) attempt.baseCommit = input.baseCommit;
      attempt.inputVersion = task.inputVersion;
      attempt.notes = task.notes ?? null;
      attempt.updatedAt = at;
      this.saveAttempt(scope, attempt);
      return this.updateResult(scope, task, [], attempt);
    });
  }

  /** Records the actual auto-promoted workspace/base on the bound attempt before launch. */
  recordAttemptWorkspace(
    scope: WorkerTaskScope,
    input: {
      taskId: string;
      version: number;
      runId: string;
      workspace: WorkerWorkspace;
    },
  ): void {
    const attempt = this.attempt(scope, input.taskId, input.version);
    if (!attempt || attempt.runId !== input.runId) return;
    attempt.workspace = input.workspace;
    if (input.workspace.baseCommit) attempt.baseCommit = input.workspace.baseCommit;
    attempt.updatedAt = this.timestamp();
    this.saveAttempt(scope, attempt);
  }

  /**
   * Records a terminal run result without accepting it. A late packet for a version that an
   * upstream rework already superseded still records the attempt's verbatim result, but never
   * changes the current task version/status.
   */
  finishRun(
    scope: WorkerTaskScope,
    input: {
      taskId: string;
      version: number;
      runId: string;
      outcome: "succeeded" | "waiting_input" | "failed";
      rejectedSteer?: boolean;
      promptStarted?: boolean;
      steerOffset?: number;
      finalText?: string;
      conclusion?: string;
      verification?: string;
      evidence?: string[];
      notes?: string;
      reason?: string;
      artifacts?: WorkerTaskArtifact[];
      /** Actual workspace the worker ran in; retained after the Worker record is deleted. */
      workspace?: WorkerWorkspace;
      /** Explicit parse outcome; defaults to whether structured fields were supplied. */
      parsed?: boolean;
      /**
       * False when the caller's end-of-run check found the workspace input changed during the run.
       * The verified input stamp is then cleared atomically, so the result cannot be auto-reused,
       * but the report is kept and the result remains eligible for manual acceptance.
       */
      verifiedInputUnchanged?: boolean;
      /**
       * True only for a real native startup failure (process/spawn never produced a session).
       * Counts toward the per-task circuit breaker; business/config/environment failures must
       * leave it false so they never accumulate.
       */
      startFailed?: boolean;
      /** Structured question parsed from a `waiting_input` result. */
      question?: { question: string; options?: string[] };
    },
  ): WorkerTaskUpdateResult & { continuing?: true } {
    const taskId = nonEmpty(input.taskId, "taskId");
    const runId = nonEmpty(input.runId, "runId");
    if (input.outcome !== "succeeded" && input.outcome !== "waiting_input" && input.outcome !== "failed")
      invalid("outcome must be succeeded, waiting_input or failed");
    const finalText = optionalString(input.finalText, "finalText") ?? null;
    const conclusion = optionalString(input.conclusion, "conclusion") ?? null;
    const verification =
      optionalString(input.verification, "verification") ?? null;
    const evidence = stringArray(input.evidence, "evidence");
    const notes = optionalString(input.notes, "notes");
    const reason = optionalString(input.reason, "reason") ?? null;
    const artifacts = canonicalArtifacts(input.artifacts);
    const workspace = input.workspace;
    const parsed =
      input.parsed ?? Boolean(conclusion || verification || evidence.length);
    const question = input.question;
    if (input.startFailed !== undefined && typeof input.startFailed !== "boolean")
      invalid("startFailed must be a boolean");
    if (input.startFailed && input.outcome !== "failed")
      invalid("startFailed requires outcome failed");
    if (
      input.verifiedInputUnchanged !== undefined &&
      typeof input.verifiedInputUnchanged !== "boolean"
    )
      invalid("verifiedInputUnchanged must be a boolean");

    return this.store.transaction(() => {
      const task = this.requireTask(scope, taskId);
      const at = this.timestamp();

      // A closed task stays closed: a late terminal packet only annotates its own attempt.
      if (task.version === input.version && task.status === "abandoned") {
        const abandoned = this.attempt(scope, taskId, input.version);
        if (
          !abandoned ||
          abandoned.runId !== runId ||
          (abandoned.status !== "pending" &&
            abandoned.status !== "running" &&
            abandoned.status !== "abandoned")
        )
          throw new TaskLedgerError(
            "TASK_STALE",
            `task ${taskId} is abandoned; run ${runId} has no open attempt`,
          );
        abandoned.conclusion = conclusion;
        abandoned.verification = verification;
        abandoned.evidence = evidence;
        abandoned.artifacts = mergeArtifacts(abandoned.artifacts, artifacts);
        abandoned.notes = mergeNotes(abandoned.notes ?? null, notes);
        abandoned.finalText = finalText;
        abandoned.parsed = parsed;
        if (workspace) abandoned.workspace = workspace;
        abandoned.reason = reason;
        abandoned.updatedAt = at;
        if (input.verifiedInputUnchanged === false)
          this.clearReuseCredential(task, abandoned, at);
        this.saveAttempt(scope, abandoned);
        return this.updateResult(scope, task, [], abandoned);
      }

      if (task.version === input.version) {
        if (task.status === "review" && task.runId === runId)
          return this.updateResult(scope, task, []);
        this.requireCas(task, input.version, runId);
        if (task.status !== "running")
          throw new TaskLedgerError(
            "TASK_NOT_READY",
            `task ${taskId} is ${task.status}, not running`,
          );
        task.status = "review";
        const failures = task.startFailures ?? 0;
        task.startFailures = input.startFailed
          ? failures + 1
          : input.outcome === "succeeded" || input.promptStarted !== false
            ? 0
            : failures;
        if (input.outcome === "waiting_input" && question)
          task.question = question;
        else delete task.question;
        if (input.promptStarted) delete task.pendingMessages;
        task.conclusion = conclusion;
        task.verification = verification;
        task.evidence = evidence;
        task.reason =
          input.outcome === "failed"
            ? reason?.trim() || "RUN_FAILED"
            : reason?.trim() || null;
        task.runtimeReason = null;
        task.reusedFromTaskId = null;
        task.reusedFromVersion = null;
        task.reuseRequestTaskId = null;
        task.updatedAt = at;
        this.saveTask(task);

        const attempt =
          this.attempt(scope, taskId, task.version) ??
          this.pendingAttempt(task, at, task.notes ?? null);
        attempt.status = input.outcome;
        attempt.runId = runId;
        attempt.conclusion = conclusion;
        attempt.verification = verification;
        attempt.evidence = evidence;
        attempt.artifacts = mergeArtifacts(attempt.artifacts, artifacts);
        attempt.notes = mergeNotes(attempt.notes ?? null, notes);
        attempt.finalText = finalText;
        attempt.parsed = parsed;
        if (workspace) attempt.workspace = workspace;
        attempt.reason = reason;
        if (question) attempt.question = question;
        attempt.updatedAt = at;
        if (input.verifiedInputUnchanged === false)
          this.clearReuseCredential(task, attempt, at);
        attempt.promptStarted =
          input.promptStarted ?? (input.startFailed ? false : undefined);
        attempt.steerOffset = input.steerOffset;
        if (input.rejectedSteer) {
          const steered = attempt.messages?.find(m => m.delivery === "delivered");
          if (steered) delete steered.delivery;
        }
        for (const item of attempt.messages ?? []) {
          if (item.delivery === "steering") item.delivery = "unknown";
        }
        this.saveAttempt(scope, attempt);
        if (input.outcome === "succeeded" && attempt.messages?.some(m => !m.read && !m.delivery)) {
          task.resumeRunId = runId;
          const next = this.rework(scope, task, undefined, at);
          return { ...next, continuing: true };
        }
        return this.updateResult(scope, task, [], attempt);
      }

      const historical = this.attempt(scope, taskId, input.version);
      if (!historical || historical.runId !== runId)
        throw new TaskLedgerError(
          "TASK_STALE",
          `task ${taskId} is version ${task.version}; run ${runId} does not belong to version ${input.version}`,
        );
      if (historical.status === input.outcome)
        return this.updateResult(scope, task, [], historical);
      if (historical.status !== "running" && historical.status !== "stale")
        throw new TaskLedgerError(
          "TASK_STALE",
          `task ${taskId} attempt ${input.version} is ${historical.status}`,
        );
      // A result arriving after an explicit rework is recorded for history but stays stale, so it
      // can never be accepted or reused; only an invalidated running attempt becomes succeeded.
      if (historical.status !== "stale") historical.status = input.outcome;
      historical.conclusion = conclusion;
      historical.verification = verification;
      historical.evidence = evidence;
      historical.artifacts = mergeArtifacts(historical.artifacts, artifacts);
      historical.notes = mergeNotes(historical.notes ?? null, notes);
      historical.finalText = finalText;
      historical.parsed = parsed;
      if (workspace) historical.workspace = workspace;
      historical.reason = reason;
      historical.updatedAt = at;
      if (input.verifiedInputUnchanged === false)
        this.clearReuseCredential(task, historical, at);
      this.saveAttempt(scope, historical);
      return this.updateResult(scope, task, [], historical);
    });
  }

  /**
   * Satisfies a reuse decision without starting a run. The target is revalidated here, so only an
   * accepted task with the same plan/key/trusted input version can be inherited.
   */
  markReused(
    scope: WorkerTaskScope,
    input: {
      taskId: string;
      version: number;
      reuseTaskId: string;
      inputVersion: string;
    },
  ): WorkerTaskUpdateResult {
    const taskId = nonEmpty(input.taskId, "taskId");
    const reuseTaskId = nonEmpty(input.reuseTaskId, "reuseTaskId");
    const inputVersion = nonEmpty(input.inputVersion, "inputVersion");
    if (taskId === reuseTaskId)
      throw new TaskLedgerError(
        "TASK_REUSE_UNAVAILABLE",
        "a task cannot reuse its own result",
      );
    return this.store.transaction(() => {
      const task = this.requireTask(scope, taskId);
      if (
        task.status === "accepted" &&
        task.version === input.version &&
        task.reuseRequestTaskId === reuseTaskId
      )
        return this.updateResult(scope, task, []);
      this.requireCas(task, input.version, task.runId);
      if (task.status !== "ready")
        throw new TaskLedgerError(
          "TASK_NOT_READY",
          `task ${taskId} is ${task.status}, not ready to reuse`,
        );
      this.requireDependenciesAccepted(scope, task);
      if (task.gate && task.gate.resolution === undefined)
        throw new TaskLedgerError(
          "TASK_REUSE_UNAVAILABLE",
          `task ${taskId} has an unresolved gate`,
        );
      if ((task.startFailures ?? 0) >= 3)
        throw new TaskLedgerError(
          "TASK_REUSE_UNAVAILABLE",
          `task ${taskId} is circuit-broken by startup failures`,
        );
      if (task.version !== 1 || !task.verificationKey)
        throw new TaskLedgerError(
          "TASK_REUSE_UNAVAILABLE",
          `task ${taskId} requires an initial version with a verification key`,
        );
      const target = this.task(scope, reuseTaskId);
      const targetAttempt = this.attempt(scope, reuseTaskId, 1);
      if (
        !target ||
        target.status !== "accepted" ||
        target.version !== 1 ||
        !targetAttempt || targetAttempt.messages?.length ||
        target.planId !== task.planId ||
        target.verificationKey !== task.verificationKey ||
        target.inputVersion !== inputVersion ||
        (target.workspace.projectId ?? "") !==
          (task.workspace.projectId ?? "") ||
        !target.runId
      )
        throw new TaskLedgerError(
          "TASK_REUSE_UNAVAILABLE",
          `task ${taskId} cannot reuse ${reuseTaskId} for this plan/input`,
        );
      const at = this.timestamp();
      const inherited =
        target.reusedFromTaskId !== null &&
        target.reusedFromTaskId !== target.taskId;
      const sourceTaskId = inherited ? target.reusedFromTaskId : target.taskId;
      const sourceVersion = inherited
        ? (target.reusedFromVersion ?? null)
        : target.version;
      task.status = "accepted";
      task.runId = target.runId;
      task.workerId = target.workerId;
      task.inputVersion = target.inputVersion;
      task.conclusion = target.conclusion;
      task.verification = target.verification;
      task.evidence = [...target.evidence];
      task.reusedFromTaskId = sourceTaskId;
      task.reusedFromVersion = sourceVersion;
      task.reuseRequestTaskId = reuseTaskId;
      task.reason = null;
      task.runtimeReason = null;
      task.notes = null;
      task.updatedAt = at;
      this.saveTask(task);
      const attempt: WorkerTaskAttempt = {
        taskId,
        version: task.version,
        runId: target.runId,
        workerId: target.workerId,
        status: "reused",
        kind: "reuse",
        dependsOn: [...task.dependsOn],
        inputVersion: target.inputVersion,
        verificationKey: task.verificationKey,
        conclusion: target.conclusion,
        verification: target.verification,
        evidence: [...target.evidence],
        artifacts: targetAttempt?.artifacts ?? [],
        notes: null,
        finalText: targetAttempt?.finalText ?? null,
        workspace: targetAttempt?.workspace,
        sourceTaskId,
        sourceVersion,
        reason: "REUSED",
        createdAt: at,
        updatedAt: at,
      };
      this.saveAttempt(scope, attempt);
      return this.updateResult(
        scope,
        task,
        this.refreshReady(scope, task.taskId, at),
        attempt,
      );
    });
  }

  //----------------- READS ------------

  /** Keyset page of open tasks in one owner scope (insertion order). */
  snapshot(
    scope: WorkerTaskScope,
    query: WorkerTaskSnapshotQuery = {},
  ): WorkerTaskPage<WorkerTaskSummary> {
    const limit = limitOf(query.limit);
    const cursor = decodeCursor(query.cursor);
    const rows = cursor
      ? (this.db
          .prepare(
            `SELECT body, created_at AS page_key FROM task_ledger_tasks
              WHERE parent_session_id=? AND project_id=?
                AND status NOT IN ('accepted','abandoned')
                AND (created_at > ? OR (created_at = ? AND task_id > ?))
              ORDER BY created_at ASC, task_id ASC LIMIT ?`,
          )
          .all(
            scope.parentSessionId,
            scope.projectId,
            cursor.primary,
            cursor.primary,
            cursor.id,
            limit + 1,
          ) as { body: string; page_key: string }[])
      : (this.db
          .prepare(
            `SELECT body, created_at AS page_key FROM task_ledger_tasks
              WHERE parent_session_id=? AND project_id=?
                AND status NOT IN ('accepted','abandoned')
              ORDER BY created_at ASC, task_id ASC LIMIT ?`,
          )
          .all(scope.parentSessionId, scope.projectId, limit + 1) as {
          body: string;
          page_key: string;
        }[]);
    return this.page(rows, limit);
  }

  /**
   * Every open task in the requested overview scope plus its recursive upstream rows, unpaged.
   * The panel's page limit never applies: a dependency that sits outside page one must still be
   * present, because the graph has to draw the edge that explains a waiting task. Dependencies
   * are resolved inside the row's own `(parentSessionId, projectId)` scope and may cross plans;
   * an id is never borrowed from another scope that happens to share the name. Only tasks on an
   * open chain are returned, so an unrelated accepted plan stays out.
   *
   * Open rows, their dependencies, engine, and run evidence come from one recursive query over
   * the existing tables. The engine comes from the worker record that belongs to this row's
   * `(parentSessionId, projectId)`, and the run is bound to that same resolved worker and the
   * row's own `run_id`; a run in another scope or owned by another worker never supplies
   * status or times. Run fields are null while the task has no run, after retention cleared it,
   * when the worker row is gone, or when its run belongs to another worker, while the engine may
   * still be known. `updatedAt` is the ledger row's own change time, so an open task page notices
   * same-version handoffs, terminal results, and rework without fetching a full report. A task
   * whose recorded worker is DSH is hidden like every other Worker view; a task whose worker row
   * is gone stays visible with null evidence.
   */
  liveGraph(query: WorkerStateQuery = {}): WorkerTaskGraphItem[] {
    const openStatuses = WORKER_TASK_OPEN_STATUSES.map(
      (status) => `'${status}'`,
    ).join(",");
    // Append the scope filters only when they are requested, like the panel query: a scoped
    // request keeps a plain equality that the existing status index can push into the seed,
    // while the global view stays unconstrained.
    const seed = [`status IN (${openStatuses})`];
    const values: string[] = [];
    if (query.parentSessionId) {
      seed.push("parent_session_id = ?");
      values.push(query.parentSessionId);
    }
    if (query.projectId) {
      seed.push("project_id = ?");
      values.push(query.projectId);
    }
    const rows = this.db
      .prepare(
        `WITH RECURSIVE needed(parent_session_id, project_id, task_id) AS (
           SELECT parent_session_id, project_id, task_id
             FROM task_ledger_tasks
            WHERE ${seed.join(" AND ")}
           UNION
           SELECT needed.parent_session_id, needed.project_id, dep.value
             FROM needed
             JOIN task_ledger_tasks AS task
               ON task.parent_session_id = needed.parent_session_id
              AND task.project_id = needed.project_id
              AND task.task_id = needed.task_id
             JOIN json_each(task.body, '$.dependsOn') AS dep
         )
         SELECT task.parent_session_id, task.project_id, task.plan_id, task.task_id,
                task.status, task.version, task.updated_at,
                json_extract(task.body,'$.taskName') AS task_name,
                json_extract(task.body,'$.dependsOn') AS depends_on,
                json_extract(task.body,'$.workerId') AS worker_id,
                task.run_id,
                json_extract(task.body,'$.reason') AS reason,
                json_extract(task.body,'$.runtimeReason') AS runtime_reason,
                json_extract(task.body,'$.progressNote') AS progress_note,
                json_extract(task.body,'$.verificationKey') AS verification_key,
                json_extract(worker.body,'$.type') AS worker_type,
                run.status AS run_status,
                json_extract(run.body,'$.startedAt') AS started_at,
                json_extract(run.body,'$.finishedAt') AS finished_at
           FROM needed
           JOIN task_ledger_tasks AS task
             ON task.parent_session_id = needed.parent_session_id
            AND task.project_id = needed.project_id
            AND task.task_id = needed.task_id
           LEFT JOIN workers AS worker
             ON worker.id = json_extract(task.body,'$.workerId')
            AND worker.parent_session_id = task.parent_session_id
            AND worker.project_id = task.project_id
           LEFT JOIN runs AS run
             ON run.id = task.run_id
            AND run.worker_id = worker.id
          WHERE json_extract(worker.body,'$.type') IS NOT 'dsh'
          ORDER BY task.created_at ASC, task.parent_session_id ASC, task.project_id ASC, task.task_id ASC`,
      )
      .all(...values) as LiveGraphRow[];
    return rows.map((row) => {
      const dependsOn = JSON.parse(row.depends_on ?? "[]") as string[];
      return {
        planId: row.plan_id,
        taskId: row.task_id,
        taskName: row.task_name ?? row.task_id,
        version: row.version,
        status: row.status,
        dependsOn,
        workerId: row.worker_id,
        runId: row.run_id,
        reason: row.runtime_reason ?? row.reason,
        runtimeReason: row.runtime_reason ?? null,
        attention: attention(row.reason, row.runtime_reason),
        progressNote: row.progress_note ?? undefined,
        verificationKey: row.verification_key ?? null,
        parentSessionId: row.parent_session_id,
        projectId: row.project_id,
        updatedAt: row.updated_at,
        engine: row.worker_type ?? null,
        runStatus: row.run_status ?? null,
        startedAt: row.started_at ?? null,
        finishedAt: row.finished_at ?? null,
      };
    });
  }

  peers(task: WorkerTaskSummary) {
    return this.db.prepare(
      `SELECT task_id AS taskId, json_extract(body, '$.taskName') AS taskName
         FROM task_ledger_tasks
        WHERE parent_session_id=? AND project_id=? AND plan_id=? AND status='running' AND task_id<>?`,
    ).all(task.parentSessionId, task.projectId, task.planId, task.taskId);
  }

  queueMessage(scope: WorkerTaskScope, task: WorkerTaskSummary, message: NonNullable<WorkerTaskAttempt["messages"]>[number]) {
    const attempt = this.attempt(scope, task.taskId, task.version)!;
    const messages = attempt.messages ??= [];
    const index = messages.push(message) - 1;
    this.saveMail(scope, attempt);
    return index;
  }

  setDelivery(scope: WorkerTaskScope, task: WorkerTaskSummary, index: number, delivery: "delivered" | "queued" | "unknown") {
    const attempt = this.attempt(scope, task.taskId, task.version)!;
    const message = attempt.messages![index]!;
    if (delivery === "queued") delete message.delivery;
    else message.delivery = delivery;
    this.saveMail(scope, attempt);
  }

  takeMessages(scope: WorkerTaskScope, task: WorkerTaskSummary) {
    const attempt = this.attempt(scope, task.taskId, task.version)!;
    // A rejected steer returns to this inbox ahead of subsequent messages.
    if (attempt.messages?.some(item => item.delivery === "steering")) return [];
    const unread = attempt.messages?.filter(item => !item.read && !item.delivery) ?? [];
    for (const item of unread) item.read = true;
    if (unread.length) this.saveMail(scope, attempt);
    return unread;
  }

  private saveMail(scope: WorkerTaskScope, attempt: WorkerTaskAttempt) {
    this.saveAttempt(scope, attempt);
    const current = this.requireTask(scope, attempt.taskId);
    current.updatedAt = this.timestamp();
    this.saveTask(current);
  }

  progress(scope: WorkerTaskScope, taskId: string, runId: string, note: string): void {
    const task = this.requireTask(scope, taskId);
    this.requireCas(task, task.version, runId);
    task.progressNote = note;
    task.updatedAt = this.timestamp();
    this.saveTask(task);
  }

  /**
   * Records the dispatcher's wait/block reason for this exact version. The business `reason`
   * (rework/invalidation feedback) is never overwritten: summaries expose the runtime reason
   * first, while detail keeps both. A stale version or a closed task is a no-op so an old packet
   * cannot leave a reason behind, and a version bump/close clears it in the transition itself.
   */
  setRuntimeReason(
    scope: WorkerTaskScope,
    taskId: string,
    version: number,
    reason: string | null,
  ): WorkerTaskSummary {
    const task = this.requireTask(scope, nonEmpty(taskId, "taskId"));
    if (task.version !== version) return this.summaryOf(task);
    const normalized = reason?.trim() || null;
    if (task.status === "accepted" || task.status === "abandoned") {
      if (task.runtimeReason) {
        task.runtimeReason = null;
        task.updatedAt = this.timestamp();
        this.saveTask(task);
      }
      return this.summaryOf(task);
    }
    if ((task.runtimeReason ?? null) === normalized)
      return this.summaryOf(task);
    task.runtimeReason = normalized;
    task.updatedAt = this.timestamp();
    this.saveTask(task);
    return this.summaryOf(task);
  }

  /**
   * Result lookup by task, run, or both. The default projection is locator/conclusion/
   * verification/evidence plus a short excerpt and structured report; verbatim final text is only
   * in `full`, once per attempt inside `detail.attempts`, so a 10k-char run never re-enters a model
   * reply or acceptance receipt by accident. A `runId` query reports the matching attempt's own
   * version and report; when a `taskId` is also supplied the run must belong to that task, otherwise
   * the pair is not found instead of falling back to the task's current attempt.
   */
  result(
    scope: WorkerTaskScope,
    query: WorkerTaskResultQuery & { full: true },
  ): WorkerTaskResultSummary | null;
  result(
    scope: WorkerTaskScope,
    query: WorkerTaskResultQuery & { view?: undefined },
  ): WorkerTaskResultSummary | null;
  result(
    scope: WorkerTaskScope,
    query: WorkerTaskResultQuery & { view: "compact" | "report"; full?: false },
  ): WorkerTaskCompactResult | null;
  result(
    scope: WorkerTaskScope,
    query: WorkerTaskResultQuery,
  ): WorkerTaskResultSummary | WorkerTaskCompactResult | null;
  result(
    scope: WorkerTaskScope,
    query: WorkerTaskResultQuery,
  ): WorkerTaskResultSummary | WorkerTaskCompactResult | null {
    const taskId = query.taskId ? nonEmpty(query.taskId, "taskId") : null;
    const runId = query.runId ? nonEmpty(query.runId, "runId") : null;
    if (!taskId && !runId) return invalid("taskId or runId is required");
    const match = runId
      ? this.attemptForRun(scope, runId, taskId ?? undefined)
      : null;
    // A run outside this scope, or bound to a different task than the requested one, is not this
    // result. Never fall back to the current task attempt for an unproven pair.
    if (runId && !match) return null;
    const task = taskId
      ? this.task(scope, taskId)
      : match
        ? this.task(scope, match.attempt.taskId)
        : null;
    if (!task || (match && match.attempt.taskId !== task.taskId)) return null;
    const rawAttempt = runId
      ? (match?.attempt ?? null)
      : (this.attempt(scope, task.taskId, task.version) ??
        this.latestAttempt(scope, task.taskId));
    const source = runId && rawAttempt ? rawAttempt : task;
    // An invalidated version has no attempt of its own yet; fall back to the retained previous
    // result so the reviewer still sees the old conclusion/evidence at the new version.
    const conclusion = source.conclusion ?? rawAttempt?.conclusion ?? null;
    const verification =
      source.verification ?? rawAttempt?.verification ?? null;
    const evidence = source.evidence.length
      ? [...source.evidence]
      : [...(rawAttempt?.evidence ?? [])];
    const summary = this.summaryOf(task);
    const parsed = rawAttempt ? this.attemptParsed(rawAttempt) : false;
    // `full` always wins so a stale caller adding a view cannot silently lose the report/history.
    const view = query.full ? undefined : query.view;
    if (view === "compact" || view === "report") {
      const compact: WorkerTaskCompactResult = {
        summary,
        attempt: rawAttempt ? this.compactAttempt(rawAttempt) : null,
        conclusion,
        verification,
        evidence,
        parsed,
        excerpt: excerptOf(rawAttempt),
      };
      if (view === "report")
        compact.finalText = rawAttempt?.finalText ?? null;
      return compact;
    }
    const report = this.report(
      task,
      this.attempts(scope, task.taskId),
      runId ? rawAttempt : undefined,
    );
    const base = {
      summary,
      attempt: rawAttempt ? this.attemptView(rawAttempt) : null,
      conclusion,
      verification,
      evidence,
      parsed,
      excerpt: excerptOf(rawAttempt),
      report,
    };
    if (!query.full) return base;
    return {
      ...base,
      detail: this.detail(scope, task, runId ? rawAttempt : undefined),
    };
  }

  /**
   * Panel list; unlike `snapshot`, closed tasks are included. Every filter is optional so the
   * authenticated endpoint can list globally, per project, per parent session, or one combination.
   * Ordering includes the full scope: different sessions can share a taskId and timestamp without
   * dropping or repeating a row across pages. The cursor is the immutable `created_at`, so editing
   * an unviewed row changes its updated time without moving it behind the page boundary.
   */
  panel(query: WorkerTaskPanelQuery = {}): WorkerTaskPage<WorkerTaskSummary> {
    const limit = limitOf(query.limit);
    const cursor = decodeCursor(query.cursor);
    const clauses: string[] = [];
    const values: Array<string | number> = [];
    if (query.parentSessionId !== undefined) {
      clauses.push("parent_session_id=?");
      values.push(nonEmpty(query.parentSessionId, "parentSessionId"));
    }
    if (query.projectId !== undefined) {
      clauses.push("project_id=?");
      values.push(nonEmpty(query.projectId, "projectId"));
    }
    if (cursor) {
      const parent = cursor.parentSessionId;
      const project = cursor.projectId;
      if (parent === undefined || project === undefined)
        invalid("cursor is invalid");
      // A cursor issued before the panel keyed on `created_at` carries an `updated_at` boundary,
      // which cannot be mapped onto the creation order: the two page prefixes differ, so one
      // anchor alone can hide rows that were still unread. Restart such a cursor at the first
      // page of the new order and hand back a `created_at` cursor; this one upgrade page may
      // repeat rows but never drops one, and later pages are exact again.
      if (cursor.order === "createdAt") {
        clauses.push(
          `(created_at < ? OR
            (created_at = ? AND parent_session_id < ?) OR
            (created_at = ? AND parent_session_id = ? AND project_id < ?) OR
            (created_at = ? AND parent_session_id = ? AND project_id = ? AND task_id < ?))`,
        );
        values.push(
          cursor.primary,
          cursor.primary,
          parent,
          cursor.primary,
          parent,
          project,
          cursor.primary,
          parent,
          project,
          cursor.id,
        );
      }
    }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db
      .prepare(
        `SELECT body, created_at AS page_key, parent_session_id, project_id
           FROM task_ledger_tasks ${where}
          ORDER BY created_at DESC, parent_session_id DESC, project_id DESC, task_id DESC
          LIMIT ?`,
      )
      .all(...values, limit + 1) as Array<{
      body: string;
      page_key: string;
      parent_session_id: string;
      project_id: string;
    }>;
    return this.panelPage(rows, limit);
  }

  /** Panel detail; both scope filters are required so a cross-project id cannot be guessed. */
  panelResult(
    query: { projectId: string; parentSessionId: string },
    taskId: string,
  ): WorkerTaskDetail | null {
    const scope: WorkerTaskScope = {
      parentSessionId: nonEmpty(query.parentSessionId, "parentSessionId"),
      projectId: nonEmpty(query.projectId, "projectId"),
    };
    const task = this.task(scope, nonEmpty(taskId, "taskId"));
    return task ? this.detail(scope, task) : null;
  }

  /** Current task summary without the panel's report/history hydration. */
  taskSummary(scope: WorkerTaskScope, taskId: string): WorkerTaskSummary | null {
    const task = this.task(scope, nonEmpty(taskId, "taskId"));
    return task ? this.summaryOf(task) : null;
  }

  /** One exact attempt locator for an update decision, without panel history/report. */
  taskAttempt(
    scope: WorkerTaskScope,
    taskId: string,
    version: number,
  ): WorkerTaskAttempt | null {
    const attempt = this.attempt(scope, nonEmpty(taskId, "taskId"), version);
    return attempt ? this.attemptView(attempt) : null;
  }

  /** Correlates a Worker run with its real attempt/version, even after invalidation. Supplying
   * `taskId` keeps a shared reuse run bound to the task that actually produced that attempt. */
  attemptForRun(
    scope: WorkerTaskScope,
    runId: string,
    taskId?: string,
  ): { task: WorkerTaskSummary; attempt: WorkerTaskAttempt } | null {
    const row = this.db
      .prepare(
        `SELECT body FROM task_ledger_attempts
          WHERE parent_session_id=? AND project_id=? AND run_id=?${taskId ? " AND task_id=?" : ""}
          ORDER BY (kind='run') DESC, updated_at DESC, version DESC LIMIT 1`,
      )
      .get(
        scope.parentSessionId,
        scope.projectId,
        nonEmpty(runId, "runId"),
        ...(taskId ? [nonEmpty(taskId, "taskId")] : []),
      ) as { body: string } | undefined;
    if (!row) return null;
    const attempt = JSON.parse(row.body) as WorkerTaskAttempt;
    const task = this.task(scope, attempt.taskId);
    if (!task) return null;
    return { task: this.summaryOf(task), attempt };
  }

  //----------------- STATE-MACHINE INTERNALS ------------

  private dependenciesAccepted(
    scope: WorkerTaskScope,
    dependsOn: string[],
  ): boolean {
    return !this.account(this.taskMap(scope), dependsOn).unmet;
  }

  private requireDependenciesAccepted(
    scope: WorkerTaskScope,
    task: Pick<WorkerTask, "dependsOn">,
  ): void {
    const account = this.account(this.taskMap(scope), task.dependsOn);
    if (account.unmet)
      throw new TaskLedgerError(
        "TASK_DEPENDENCIES_UNMET",
        `dependencies are not accepted: ${account.missing.join(", ")}`,
      );
  }

  private account(
    tasks: Map<string, WorkerTask>,
    dependsOn: string[],
  ): { unmet: boolean; missing: string[] } {
    const missing = dependsOn.filter(
      (id) => tasks.get(id)?.status !== "accepted",
    );
    return { unmet: missing.length > 0, missing };
  }

  /**
   * The single running/review owner for one verification target, or the accepted owner whose
   * result may be reused. Accepted wins so a completed target is never blocked by a later task.
   */
  private ownerCandidate(
    scope: WorkerTaskScope,
    task: WorkerTask,
    inputVersion: string,
  ): {
    taskId: string;
    status: WorkerTaskStatus;
    version: number;
    runId: string | null;
    workerId: string | null;
  } | null {
    const row = this.db
      .prepare(
        `SELECT t.body FROM task_ledger_tasks t
          WHERE parent_session_id=? AND project_id=? AND plan_id=?
            AND verification_key=? AND input_version=? AND version=1
            AND COALESCE(json_extract(t.body,'$.workspace.projectId'),'')=?
            AND NOT EXISTS (
              SELECT 1 FROM task_ledger_attempts a
              WHERE a.parent_session_id=t.parent_session_id AND a.project_id=t.project_id
                AND a.task_id=t.task_id AND a.version=t.version
                AND json_array_length(a.body,'$.messages')>0
            )
            AND status IN ('accepted','running','review') AND run_id IS NOT NULL
            AND task_id<>?
          ORDER BY CASE status WHEN 'accepted' THEN 0 ELSE 1 END,
                   updated_at DESC, task_id DESC
          LIMIT 1`,
      )
      .get(
        scope.parentSessionId,
        scope.projectId,
        task.planId,
        task.verificationKey,
        inputVersion,
        task.workspace.projectId ?? "",
        task.taskId,
      ) as { body: string } | undefined;
    if (!row) return null;
    const owner = JSON.parse(row.body) as WorkerTask;
    return {
      taskId: owner.taskId,
      status: owner.status,
      version: owner.version,
      runId: owner.runId,
      workerId: owner.workerId,
    };
  }

  /**
   * Promotes waiting tasks whose dependencies were just accepted. Versions are never bumped here:
   * invalidation already advanced the dependent and left it awaiting an explicit reuse/rework.
   */
  private refreshReady(
    scope: WorkerTaskScope,
    rootId: string,
    at: string,
  ): string[] {
    const tasks = this.taskMap(scope);
    const dependents = this.dependents(tasks);
    const affected: string[] = [];
    const queue = [rootId];
    const seen = new Set<string>();
    while (queue.length) {
      const current = queue.shift() as string;
      if (seen.has(current)) continue;
      seen.add(current);
      for (const dependentId of dependents.get(current) ?? []) {
        const dependent = tasks.get(dependentId);
        if (!dependent || dependent.status !== "waiting") continue;
        if (this.account(tasks, dependent.dependsOn).unmet) continue;
        dependent.status = "ready";
        dependent.reason = null;
        dependent.runtimeReason = null;
        dependent.updatedAt = at;
        this.saveTask(dependent);
        affected.push(dependent.taskId);
        queue.push(dependent.taskId);
      }
    }
    return affected;
  }

  /**
   * Invalidates every transitive dependent after a rework/abandon. A dependent that already has a
   * result or a running attempt keeps that attempt as history and moves to the next version in
   * `review`, waiting for the session's explicit reuse/rework. Unstarted dependents return to
   * `waiting` and may run automatically once dependencies are accepted again.
   */
  private invalidateDownstream(
    scope: WorkerTaskScope,
    rootId: string,
    rootVersion: number,
    reason: string,
    at: string,
  ): string[] {
    const tasks = this.taskMap(scope);
    const before = new Map(
      [...tasks.values()].map((task) => [task.taskId, task.version] as const),
    );
    before.set(rootId, rootVersion);
    const dependents = this.dependents(tasks);
    // A reused result is a real dependency edge even when the task did not declare `dependsOn`.
    // Keep only edges whose recorded source version is the one being invalidated, so a task
    // based on an already-superseded version is not bumped again on every later rework.
    for (const task of tasks.values()) {
      if (!task.reusedFromTaskId || task.reusedFromTaskId === task.taskId)
        continue;
      const sourceVersion = before.get(task.reusedFromTaskId);
      if (
        task.reusedFromVersion !== undefined &&
        task.reusedFromVersion !== null &&
        sourceVersion !== undefined &&
        task.reusedFromVersion !== sourceVersion
      )
        continue;
      const list = dependents.get(task.reusedFromTaskId) ?? [];
      if (!list.includes(task.taskId)) list.push(task.taskId);
      dependents.set(task.reusedFromTaskId, list);
    }
    const affected: string[] = [];
    const queue = [...(dependents.get(rootId) ?? [])];
    const seen = new Set<string>();
    while (queue.length) {
      const id = queue.shift() as string;
      if (seen.has(id)) continue;
      seen.add(id);
      const task = tasks.get(id);
      if (!task) continue;
      queue.push(...(dependents.get(id) ?? []));
      if (task.status === "abandoned") continue;
      const hasResult =
        task.status === "running" ||
        task.status === "review" ||
        task.status === "accepted";
      if (hasResult) {
        // Do not stale a running attempt: it may still finish and record its verbatim result.
        // The version bump makes every old CAS packet stale without erasing history.
        task.version += 1;
        task.status = "review";
        task.runId = null;
        task.workerId = null;
        task.inputVersion = null;
        task.conclusion = null;
        task.verification = null;
        task.evidence = [];
        task.reuseRequestTaskId = null;
        task.notes = null;
        task.runtimeReason = null;
        delete task.question;
        task.reason = reason;
        task.updatedAt = at;
        this.saveTask(task);
        affected.push(task.taskId);
      } else {
        task.status = "waiting";
        task.runtimeReason = null;
        task.reuseRequestTaskId = null;
        task.reason = reason;
        task.updatedAt = at;
        this.saveTask(task);
        affected.push(task.taskId);
      }
    }
    return affected;
  }

  private dependents(tasks: Map<string, WorkerTask>): Map<string, string[]> {
    const map = new Map<string, string[]>();
    for (const task of tasks.values()) {
      for (const dependency of task.dependsOn) {
        const list = map.get(dependency) ?? [];
        list.push(task.taskId);
        map.set(dependency, list);
      }
    }
    return map;
  }

  /**
   * Keeps attempt bodies intact while marking them superseded for reuse/accept purposes. Every
   * earlier attempt is included: an invalidated version has no attempt of its own, so otherwise
   * the result that was explicitly reworked away would still be reusable.
   */
  private staleAttempts(
    scope: WorkerTaskScope,
    taskId: string,
    version: number,
    at: string,
  ): void {
    for (const attempt of this.attempts(scope, taskId)) {
      if (attempt.version > version) continue;
      if (
        attempt.status === "stale" ||
        attempt.status === "waiting_input" ||
        attempt.status === "failed" ||
        attempt.status === "abandoned"
      )
        continue;
      attempt.status = "stale";
      attempt.updatedAt = at;
      this.saveAttempt(scope, attempt);
    }
  }

  private pendingAttempt(
    task: WorkerTask,
    at: string,
    notes: string | null,
  ): WorkerTaskAttempt {
    return {
      taskId: task.taskId,
      version: task.version,
      runId: null,
      workerId: null,
      status: "pending",
      kind: "run",
      dependsOn: [...task.dependsOn],
      inputVersion: null,
      verificationKey: task.verificationKey,
      conclusion: null,
      verification: null,
      evidence: [],
      artifacts: [],
      notes,
      finalText: null,
      parsed: false,
      reason: null,
      createdAt: at,
      updatedAt: at,
    };
  }

  private latestAttempt(
    scope: WorkerTaskScope,
    taskId: string,
  ): WorkerTaskAttempt | null {
    const row = this.db
      .prepare(
        `SELECT body FROM task_ledger_attempts
          WHERE parent_session_id=? AND project_id=? AND task_id=?
          ORDER BY version DESC LIMIT 1`,
      )
      .get(scope.parentSessionId, scope.projectId, taskId) as
      { body: string } | undefined;
    return row ? (JSON.parse(row.body) as WorkerTaskAttempt) : null;
  }

  private latestSuccessfulAttempt(
    scope: WorkerTaskScope,
    taskId: string,
    beforeVersion: number,
  ): WorkerTaskAttempt | null {
    const row = this.db
      .prepare(
        `SELECT body FROM task_ledger_attempts
          WHERE parent_session_id=? AND project_id=? AND task_id=?
            AND version < ? AND status IN ('succeeded','reused') AND run_id IS NOT NULL
          ORDER BY version DESC LIMIT 1`,
      )
      .get(scope.parentSessionId, scope.projectId, taskId, beforeVersion) as
      { body: string } | undefined;
    return row ? (JSON.parse(row.body) as WorkerTaskAttempt) : null;
  }

  private assertAcyclic(
    existing: Map<string, WorkerTask>,
    batch: NormalizedTask[],
  ): void {
    const graph = new Map<string, string[]>();
    for (const task of existing.values())
      graph.set(task.taskId, [...task.dependsOn]);
    for (const task of batch) graph.set(task.taskId, [...task.dependsOn]);
    const visiting = new Set<string>();
    const visited = new Set<string>();
    const walk = (id: string, path: string[]): void => {
      if (visited.has(id)) return;
      if (visiting.has(id))
        throw new TaskLedgerError(
          "TASK_DEPENDENCY_CYCLE",
          `dependency cycle: ${[...path, id].join(" -> ")}`,
        );
      visiting.add(id);
      for (const dependency of graph.get(id) ?? [])
        if (graph.has(dependency)) walk(dependency, [...path, id]);
      visiting.delete(id);
      visited.add(id);
    };
    for (const id of graph.keys()) walk(id, []);
  }

  private requireTask(scope: WorkerTaskScope, taskId: string): WorkerTask {
    const task = this.task(scope, taskId);
    if (!task)
      throw new TaskLedgerError(
        "TASK_NOT_FOUND",
        `task ${taskId} does not exist in this scope`,
      );
    return task;
  }

  private requireCas(
    task: WorkerTask,
    version: number,
    runId: string | null,
  ): void {
    if (task.version !== version || task.runId !== runId)
      throw new TaskLedgerError(
        "TASK_STALE",
        `task ${task.taskId} is version ${task.version} run ${task.runId ?? "null"}, not version ${version} run ${runId ?? "null"}`,
      );
  }

  private blocked(
    reason: WorkerTaskLaunchBlockReason,
    message: string,
    task: WorkerTaskSummary | null,
  ): WorkerTaskLaunchDecision {
    return { approved: false, reason, message, task };
  }

  retryResult(scope: WorkerTaskScope, taskId: string): WorkerTaskUpdateResult {
    return this.updateResult(scope, this.requireTask(scope, taskId), []);
  }

  private updateResult(
    scope: WorkerTaskScope,
    task: WorkerTask,
    affected: string[],
    attempt = this.attempt(scope, task.taskId, task.version),
  ): WorkerTaskUpdateResult {
    return {
      task: this.summaryOf(task),
      attempt: attempt ? this.attemptView(attempt) : null,
      parsed: attempt ? this.attemptParsed(attempt) : false,
      excerpt: excerptOf(attempt),
      affected,
    };
  }

  /** Default projection: everything locating the attempt, never its verbatim final text. */
  private attemptView(attempt: WorkerTaskAttempt): WorkerTaskAttempt {
    const { finalText: _verbatim, ...rest } = attempt;
    return { ...rest };
  }

  /** One-attempt review projection; excludes notes, plan, history, and verbatim text. */
  private compactAttempt(attempt: WorkerTaskAttempt): WorkerTaskCompactAttempt {
    return {
      taskId: attempt.taskId,
      version: attempt.version,
      runId: attempt.runId,
      workerId: attempt.workerId,
      status: attempt.status,
      kind: attempt.kind,
      cwd: attempt.workspace?.path ?? null,
      artifacts: attempt.artifacts.map((item) => ({ ...item })),
      reason: attempt.reason,
    };
  }

  private attemptParsed(attempt: WorkerTaskAttempt): boolean {
    if (typeof attempt.parsed === "boolean") return attempt.parsed;
    return Boolean(
      attempt.conclusion ||
      attempt.verification ||
      attempt.evidence.length ||
      attempt.artifacts.length,
    );
  }

  /**
   * Drops the reuse credential from the producing attempt and, when it is still current, from the
   * task. The readable reason stays in history; conclusion/verification/evidence/finalText and
   * manual acceptance are untouched.
   */
  private clearReuseCredential(
    task: WorkerTask,
    attempt: WorkerTaskAttempt,
    at: string,
  ): void {
    if (!attempt.inputVersion) return;
    attempt.inputVersion = null;
    attempt.reason = mergeNotes(attempt.reason, INPUT_CHANGED_REASON);
    attempt.updatedAt = at;
    if (task.version !== attempt.version) return;
    task.inputVersion = null;
    task.reason = mergeNotes(task.reason, INPUT_CHANGED_REASON);
    task.updatedAt = at;
    this.saveTask(task);
  }

  private summaryOf(task: WorkerTask): WorkerTaskSummary {
    const attempt = this.attempt(
      {
        parentSessionId: task.parentSessionId,
        projectId: task.projectId,
      },
      task.taskId,
      task.version,
    );
    return {
      planId: task.planId,
      taskId: task.taskId,
      taskName: task.taskName,
      version: task.version,
      status: task.status,
      dependsOn: [...task.dependsOn],
      workerId: task.workerId,
      runId: task.runId,
      reason: task.runtimeReason ?? task.reason,
      runtimeReason: task.runtimeReason ?? null,
      attention: attention(task.reason, task.runtimeReason),
      progressNote: task.progressNote,
      verificationKey: task.verificationKey,
      inputVersion: attempt?.inputVersion ?? null,
      sourceTaskId: attempt?.sourceTaskId ?? null,
      sourceVersion: attempt?.sourceVersion ?? null,
      targetProjectId: task.workspace.projectId,
      gate: task.gate,
      followUp: task.followUp,
      startFailures: task.startFailures ?? 0,
      question: task.question,
      next: nextOf(task, attempt),
      parentSessionId: task.parentSessionId,
      projectId: task.projectId,
    };
  }

  private detail(
    scope: WorkerTaskScope,
    task: WorkerTask,
    requestedAttempt?: WorkerTaskAttempt | null,
  ): WorkerTaskDetail {
    const attempts = this.attempts(scope, task.taskId);
    const all = this.taskMap(scope);
    const upstream = task.dependsOn
      .map((id) => all.get(id))
      .filter((item): item is WorkerTask => Boolean(item))
      .map((item) => this.summaryOf(item));
    const downstream = [...all.values()]
      .filter((candidate) => candidate.dependsOn.includes(task.taskId))
      .map((candidate) => this.summaryOf(candidate));
    return {
      task,
      plan: this.plan(scope, task.planId),
      attempts,
      summary: this.summaryOf(task),
      upstream,
      downstream,
      report: this.report(task, attempts, requestedAttempt),
    };
  }

  private report(
    task: WorkerTask,
    attempts: WorkerTaskAttempt[],
    requestedAttempt?: WorkerTaskAttempt | null,
  ): string {
    // Deliberately short: locator + outcome lines only. Original prompt/plan live on `detail`,
    // and verbatim final text lives once per attempt on the full view. A run-specific lookup
    // heads the report with that attempt's version and outcome instead of the current task.
    const head = requestedAttempt ?? task;
    const lines = [
      `# ${task.taskName}`,
      "",
      `- taskId: ${task.taskId}`,
      `- version: ${head.version}`,
      `- status: ${head.status}`,
      `- planId: ${task.planId}`,
      `- dependsOn: ${task.dependsOn.length ? task.dependsOn.join(", ") : "(none)"}`,
      `- workerId: ${head.workerId ?? "(none)"}`,
      `- runId: ${head.runId ?? "(none)"}`,
      `- reason: ${requestedAttempt ? (requestedAttempt.reason ?? "(none)") : (task.runtimeReason ?? task.reason ?? "(none)")}`,
      "",
      "## 结论",
      "",
      head.conclusion ?? "(none)",
      "",
      "## 验证",
      "",
      head.verification ?? "(none)",
      "",
      "## 证据",
      "",
      ...(head.evidence.length
        ? head.evidence.map((item) => `- ${item}`)
        : ["(none)"]),
      "",
      "## 尝试",
      "",
    ];
    for (const attempt of attempts) {
      lines.push(
        `### v${attempt.version} ${attempt.kind} ${attempt.status}`,
        "",
        `- runId: ${attempt.runId ?? "(none)"}`,
        `- workerId: ${attempt.workerId ?? "(none)"}`,
        `- notes: ${attempt.notes ?? "(none)"}`,
        `- reason: ${attempt.reason ?? "(none)"}`,
        `- conclusion: ${attempt.conclusion ?? "(none)"}`,
        `- verification: ${attempt.verification ?? "(none)"}`,
        `- evidence: ${attempt.evidence.length ? attempt.evidence.join("; ") : "(none)"}`,
        `- artifacts: ${attempt.artifacts.length ? attempt.artifacts.map((item) => item.path + (item.commit ? `@${item.commit}` : "")).join("; ") : "(none)"}`,
        `- finalText: ${attempt.finalText ? "see attempts[].finalText in the full result" : "(none)"}`,
        "",
      );
    }
    if (!attempts.length) lines.push("(none)", "");
    return lines.join("\n");
  }

  private page(
    rows: Array<{ body: string; page_key: string }>,
    limit: number,
  ): WorkerTaskPage<WorkerTaskSummary> {
    const visible = rows.slice(0, limit);
    const last = visible[visible.length - 1];
    return {
      items: visible.map((row) =>
        this.summaryOf(JSON.parse(row.body) as WorkerTask),
      ),
      nextCursor:
        rows.length > limit && last
          ? encodeCursor({
              primary: last.page_key,
              id: (JSON.parse(last.body) as WorkerTask).taskId,
            })
          : null,
    };
  }

  private panelPage(
    rows: Array<{
      body: string;
      page_key: string;
      parent_session_id: string;
      project_id: string;
    }>,
    limit: number,
  ): WorkerTaskPage<WorkerTaskSummary> {
    const visible = rows.slice(0, limit);
    const last = visible[visible.length - 1];
    return {
      items: visible.map((row) =>
        this.summaryOf(JSON.parse(row.body) as WorkerTask),
      ),
      nextCursor:
        rows.length > limit && last
          ? encodeCursor({
              primary: last.page_key,
              id: (JSON.parse(last.body) as WorkerTask).taskId,
              parentSessionId: last.parent_session_id,
              projectId: last.project_id,
              order: "createdAt",
            })
          : null,
    };
  }

  //----------------- JSON-BODY PERSISTENCE ------------

  /**
   * The shared plan text is fixed by the first batch. Omitted fields keep the stored value;
   * an explicit different value is a conflict and leaves the historical plan/report untouched.
   */
  private fixedPlanInput(
    prior: WorkerTaskPlan | null,
    provided: { baseline: boolean; constraints: boolean; checks: boolean },
    values: { baseline: string; constraints: string; checks: string },
  ): { baseline: string; constraints: string; checks: string } {
    const keys = ["baseline", "constraints", "checks"] as const;
    const fixed = { baseline: "", constraints: "", checks: "" };
    for (const key of keys) {
      if (!prior) {
        fixed[key] = values[key];
        continue;
      }
      if (provided[key] && values[key] !== prior[key])
        throw new TaskLedgerError(
          "TASK_CONTENT_CONFLICT",
          `plan ${prior.planId} already fixed ${key}; history is immutable`,
        );
      fixed[key] = prior[key];
    }
    return fixed;
  }

  private task(scope: WorkerTaskScope, taskId: string): WorkerTask | null {
    const row = this.db
      .prepare(
        `SELECT body FROM task_ledger_tasks
          WHERE parent_session_id=? AND project_id=? AND task_id=?`,
      )
      .get(scope.parentSessionId, scope.projectId, taskId) as
      { body: string } | undefined;
    return row ? (JSON.parse(row.body) as WorkerTask) : null;
  }

  private taskMap(scope: WorkerTaskScope): Map<string, WorkerTask> {
    const rows = this.db
      .prepare(
        `SELECT body FROM task_ledger_tasks
          WHERE parent_session_id=? AND project_id=?`,
      )
      .all(scope.parentSessionId, scope.projectId) as { body: string }[];
    return new Map(
      rows.map((row) => {
        const task = JSON.parse(row.body) as WorkerTask;
        return [task.taskId, task];
      }),
    );
  }

  private saveTask(task: WorkerTask): void {
    this.db
      .prepare(
        `INSERT INTO task_ledger_tasks
          (parent_session_id,project_id,task_id,plan_id,status,version,
           verification_key,input_version,run_id,created_at,updated_at,body)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT(parent_session_id,project_id,task_id) DO UPDATE SET
           plan_id=excluded.plan_id, status=excluded.status, version=excluded.version,
           verification_key=excluded.verification_key, input_version=excluded.input_version,
           run_id=excluded.run_id, updated_at=excluded.updated_at, body=excluded.body`,
      )
      .run(
        task.parentSessionId,
        task.projectId,
        task.taskId,
        task.planId,
        task.status,
        task.version,
        task.verificationKey,
        task.inputVersion,
        task.runId,
        task.createdAt,
        task.updatedAt,
        JSON.stringify(task),
      );
  }

  private attempt(
    scope: WorkerTaskScope,
    taskId: string,
    version: number,
  ): WorkerTaskAttempt | null {
    const row = this.db
      .prepare(
        `SELECT body FROM task_ledger_attempts
          WHERE parent_session_id=? AND project_id=? AND task_id=? AND version=?`,
      )
      .get(scope.parentSessionId, scope.projectId, taskId, version) as
      { body: string } | undefined;
    return row ? (JSON.parse(row.body) as WorkerTaskAttempt) : null;
  }

  private attempts(
    scope: WorkerTaskScope,
    taskId: string,
  ): WorkerTaskAttempt[] {
    const rows = this.db
      .prepare(
        `SELECT body FROM task_ledger_attempts
          WHERE parent_session_id=? AND project_id=? AND task_id=?
          ORDER BY version ASC`,
      )
      .all(scope.parentSessionId, scope.projectId, taskId) as {
      body: string;
    }[];
    return rows.map((row) => JSON.parse(row.body) as WorkerTaskAttempt);
  }

  private saveAttempt(
    scope: WorkerTaskScope,
    attempt: WorkerTaskAttempt,
  ): void {
    this.db
      .prepare(
        `INSERT INTO task_ledger_attempts
          (parent_session_id,project_id,task_id,version,run_id,status,kind,updated_at,body)
         VALUES(?,?,?,?,?,?,?,?,?)
         ON CONFLICT(parent_session_id,project_id,task_id,version) DO UPDATE SET
           run_id=excluded.run_id, status=excluded.status, kind=excluded.kind,
           updated_at=excluded.updated_at, body=excluded.body`,
      )
      .run(
        scope.parentSessionId,
        scope.projectId,
        attempt.taskId,
        attempt.version,
        attempt.runId,
        attempt.status,
        attempt.kind,
        attempt.updatedAt,
        JSON.stringify(attempt),
      );
  }

  private plan(scope: WorkerTaskScope, planId: string): WorkerTaskPlan | null {
    const row = this.db
      .prepare(
        `SELECT body FROM task_ledger_plans
          WHERE parent_session_id=? AND project_id=? AND plan_id=?`,
      )
      .get(scope.parentSessionId, scope.projectId, planId) as
      { body: string } | undefined;
    return row ? (JSON.parse(row.body) as WorkerTaskPlan) : null;
  }

  private savePlan(plan: WorkerTaskPlan): void {
    this.db
      .prepare(
        `INSERT INTO task_ledger_plans
          (parent_session_id,project_id,plan_id,updated_at,body)
         VALUES(?,?,?,?,?)
         ON CONFLICT(parent_session_id,project_id,plan_id) DO UPDATE SET
           updated_at=excluded.updated_at, body=excluded.body`,
      )
      .run(
        plan.parentSessionId,
        plan.projectId,
        plan.planId,
        plan.updatedAt,
        JSON.stringify(plan),
      );
  }
}

/** Convenience factory so the service can share one ledger per store. */
export function createTaskLedger(
  store: WorkerStore,
  options: { now?: () => number } = {},
): TaskLedger {
  return new TaskLedger(store, options);
}
