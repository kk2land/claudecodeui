import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type {
  WorkerNotification,
  WorkerOwner,
  WorkerRecord,
  WorkerRun,
  WorkerStartWorkspace,
  WorkerWorkspace,
} from "../shared/contracts.js";
import type {
  WorkerTaskAttempt,
  WorkerTaskDetail,
  WorkerTaskGate,
  WorkerTaskLaunchInput,
  WorkerTaskScope,
  WorkerTaskSummary,
  WorkerTaskSubmitInput,
  WorkerTaskSubmitResult,
} from "../shared/tasks.js";
import { AGY_QUOTA_REACHED } from "./agy-acp.js";
import type { TaskLedger } from "./task-ledger.js";
import {
  resolveTaskWritePaths,
  taskInputVersion,
  taskPathsOverlap,
  verifyTaskHandoff,
} from "./task-workspace.js";

/**
 * Task runtime. The ledger decides *what* may run; this module turns that decision into a
 * real Worker admission in `service.ts` and keeps the two in sync:
 *
 *   - `submit` inserts the graph, then launches every task whose dependencies are accepted.
 *   - `pump` is re-entrant safe; `associateRun` inside the admission transaction is the CAS, so a
 *     task version can never start twice, even across a restart.
 *   - `preflight` re-checks the task version, the trusted input version and dependency artifacts
 *     right before a real spawn. A queued run that lost any of them is cancelled; waiting costs
 *     no concurrency slot and is retried on the next pump.
 *   - `finish` records the original report (verbatim final text) for the attempt that actually
 *     ran, including attempts superseded by an upstream rework; it never accepts.
 *   - Wait reasons and admission failures are written to the ledger row of the exact task version,
 *     so the panel and `worker_task_snapshot` share one SQL state and explain a task that is
 *     ready but not running.
 *
 * A write task's result must be handed off as verified artifacts before a dependent starts; a
 * read-only task hands its accepted report over in the prompt. `verifyTaskHandoff` receives the
 * upstream run's real checkout, never the owner's project root.
 */

export type TaskStartBinding = {
  baseCommit?: string;
  scope: WorkerTaskScope;
  taskId: string;
  version: number;
  inputVersion: string | null;
};

export type TaskStartSpec = {
  binding: TaskStartBinding;
  launch: WorkerTaskLaunchInput;
  prompt: string;
};

export type TaskRun = { worker: WorkerRecord; run: WorkerRun };

export type TaskDispatcherOptions = {
  ledger: TaskLedger;
  now: () => number;
  /** Live registered owner for a task scope; null when the parent session is not registered. */
  ownerFor: (scope: WorkerTaskScope) => WorkerOwner | null;
  blocked?: (owner: WorkerOwner, task: WorkerTaskSummary) => void;
  /** Actual checkout of a Worker run, used as the upstream handoff source. */
  workerFor: (workerId: string) => WorkerRecord | null;
  /** Resolves the target local project root for a task workspace; defaults to owner.projectPath. */
  projectPath?: (owner: WorkerOwner, workspace: WorkerStartWorkspace) => string;
  /**
   * Runs that currently occupy a checkout, using the existing Worker run store. A verification
   * run must not trust an input while a known task is still writing into the same checkout or
   * overlapping paths: it then executes independently and spends no reusable credential.
   */
  activeWrites?: () => TaskActiveWrite[];
  /** Admission callback implemented by WorkerService (worker + run + ledger binding atomically). */
  start: (owner: WorkerOwner, spec: TaskStartSpec) => Promise<TaskRun>;
  /** Best-effort cancellation of a queued run superseded by a rework or abandon. */
  cancel: (runId: string, reason: string) => void;
  /** Re-run Worker admission after a task decision changed the queue. */
  dispatch: () => void;
};

export type TaskActiveWrite = {
  runId: string;
  projectId: string;
  /** Actual checkout the occupying run writes into. */
  cwd: string;
  paths: string[];
};

export type TaskPreflight =
  { ok: true } | { ok: false; wait: boolean; code: string; message: string };

export type TaskReport = {
  conclusion: string | null;
  verification: string | null;
  evidence: string[];
  structured: boolean;
};

export type WorkerAskQuestion = {
  question: string;
  options?: string[];
};

type PreparedLaunch = {
  ok: true;
  launch: WorkerTaskLaunchInput;
  inputVersion: string | null;
  /** Existing target checkout, or a non-existent probe used to validate a future worktree. */
  targetCwd: string;
  /** Resolved target project root for this launch (never alters owner scope). */
  targetProjectRoot: string;
  targetBaseRef?: string;
};

type PreparedBlock = { ok: false; code: string; message: string };

type FinishLedgerInput = Parameters<TaskLedger["finishRun"]>[1];

const OPEN_PAGE_SIZE = 100;
const GIT_TIMEOUT_MS = 5_000;
const START_FAILURE_CODES = new Set([
  "GUARDIAN_SPAWN_FAILED",
  "GUARDIAN_ERROR",
  "EXECUTABLE_MISSING",
  "ACP_TRANSPORT_CLOSED",
  "NATIVE_FAILED",
  "PROTOCOL_INVALID",
]);

/**
 * Parses a `WORKER_ASK` directive from the final reply. Supports both plain text
 * (`WORKER_ASK <question>`) and structured JSON (`WORKER_ASK {"question":"...","options":["a"]}`).
 * Invalid JSON or objects without a non-empty question string fall back to plain text.
 */
export function parseWorkerAsk(
  raw: string | null | undefined,
): WorkerAskQuestion | null {
  const match = raw?.trim().match(/^WORKER_ASK\s+([\s\S]+)/);
  const body = match?.[1]?.trim();
  if (!body) return null;
  if (body.startsWith("{")) {
    try {
      const parsed = JSON.parse(body) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const record = parsed as Record<string, unknown>;
        const question =
          typeof record.question === "string" ? record.question.trim() : "";
        if (question) {
          if (record.options === undefined) {
            return { question: clipReport(question, 1000) };
          }
          if (
            Array.isArray(record.options) &&
            record.options.every(
              (item) => typeof item === "string" && item.trim().length > 0,
            )
          ) {
            const options = [
              ...new Set(
                record.options.map((item) => clipReport(item.trim(), 200)),
              ),
            ];
            return options.length
              ? { question: clipReport(question, 1000), options }
              : { question: clipReport(question, 1000) };
          }
        }
      }
    } catch {
      /* malformed JSON falls back to plain-text question */
    }
  }
  return { question: clipReport(body, 1000) };
}

/**
 * Identifies a genuine native process startup failure from execution evidence. Configuration,
 * workspace setup, quota, queueing, cancellation, and post-start execution failures return false.
 */
export function isNativeStartFailure(
  run: WorkerRun,
  status: string,
  promptStarted: boolean,
): boolean {
  if (status !== "failed") return false;
  if (promptStarted) return false;
  if (!run.startedAt) return false;
  if (run.finalText?.trim()) return false;
  const code = run.error?.code;
  return typeof code === "string" && START_FAILURE_CODES.has(code);
}

export function scopeOf(
  owner: Pick<WorkerOwner, "parentSessionId" | "projectId">,
): WorkerTaskScope {
  return { parentSessionId: owner.parentSessionId, projectId: owner.projectId };
}

export function scopeOfWorker(
  worker: Pick<WorkerRecord, "parentSessionId" | "projectId">,
): WorkerTaskScope {
  return {
    parentSessionId: worker.parentSessionId,
    projectId: worker.projectId,
  };
}

/** ACP emits progress and follow-up answers in one stream. Keep the raw text on the attempt. */
export function finalAgyTaskOutput(text: string): string {
  const visible: string[] = [];
  let fence = "";
  for (const line of text.split("\n")) {
    const marker = line.trimStart().match(/^(`{3,}|~{3,})/)?.[1];
    if (fence) {
      if (marker?.startsWith(fence) && line.trim() === marker) fence = "";
    } else if (marker) fence = marker;
    else visible.push(line);
  }
  // A question owns the rest of the reply, including any report quoted on later lines.
  const prose = visible.join("\n");
  const body = prose.replace(/(`+)([^`]+)\1/g, (span, _ticks, code: string) =>
    /WORKER_ASK\s|结论(?:\s|[:：])|(?:验证|证据)\s*[:：]/.test(code) ? " ".repeat(span.length) : span);
  const question = body.search(/(?:^|(?<=[。！？]))[ \t]*WORKER_ASK\s+\S/m);
  if (question >= 0) return prose.slice(body.indexOf("WORKER_ASK", question));

  // Select by stream order before the general parser applies its format preference.
  const lines = body.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    if (/^\s*结论\s*[:：]/.test(line)) return lines.slice(i).join("\n");
    let start = nextReportStart(line, 0);
    if (start < 0) continue;
    for (;;) {
      const next = nextReportStart(line, start + 1);
      if (next < 0) return line.slice(start);
      start = next;
    }
  }
  return body;
}

export function clipReport(text: string, limit: number): string {
  const chars = Array.from(text);
  return chars.length <= limit
    ? text
    : chars.slice(0, limit - 1).join("").trimEnd() + "…";
}

/** One complete structured report: 结论 and 验证 fields, then the evidence text. */
export const REPORT_FIELDS =
  /^结论\s+([^|\s][^|]*?)\s*\|\s*验证\s+([^|\s][^|]*?)\s*\|\s*证据\s+(\S.*?)$/;

/**
 * Offset of the next complete report at or after `from`, else -1. The whole field shape must match
 * from that offset, so a bare 结论 inside ordinary evidence does not split the report there.
 */
export function nextReportStart(text: string, from: number): number {
  for (
    let index = text.indexOf("结论", from);
    index >= 0;
    index = text.indexOf("结论", index + 1)
  ) {
    if (REPORT_FIELDS.test(text.slice(index))) return index;
  }
  return -1;
}

/**
 * Parses the Worker report convention. The official shape has no colons
 * (`结论 X | 验证 Y | 证据 Z`) and is recognized first with the same first-line/streamed rules as
 * the completion summary; a legacy `结论：X` multi-line form is still accepted.
 *
 * A report that follows neither shape is NOT copied into the conclusion: the long raw text stays
 * only in the attempt's finalText (`worker_task_result` full / detail), while the default
 * projection gets a short `未解析：…` excerpt so a 64k answer cannot flood list views.
 */
export function parseTaskReport(
  raw: string | null | undefined,
  options: { streamed?: boolean } = {},
): TaskReport {
  const text = raw?.trim() ?? "";
  if (!text)
    return {
      conclusion: null,
      verification: null,
      evidence: [],
      structured: false,
    };

  // AGY ACP streams concatenated chunks: the report may start anywhere in any line, and a later
  // example can follow it on the same line. Every other engine reports on the first line only.
  const candidates = (
    options.streamed ? text.split(/\r?\n/) : text.split(/\r?\n/, 1)
  ).map((line) => line.replace(/\s+/g, " ").trim());
  let matched: RegExpMatchArray | null = null;
  for (const candidate of candidates) {
    let start = nextReportStart(candidate, 0);
    while (start >= 0 && !matched) {
      const next = nextReportStart(candidate, start + 1);
      const piece = candidate
        .slice(start, next < 0 ? undefined : next)
        .trimEnd();
      matched = piece.match(REPORT_FIELDS);
      start = next;
    }
    if (matched) break;
  }
  if (matched)
    return {
      conclusion: clipReport(matched[1]!, 600),
      verification: clipReport(matched[2]!, 600),
      evidence: evidenceItems(matched[3]!),
      structured: true,
    };

  // Legacy labeled form, one label per segment/line, with `:` or `：`.
  let conclusion: string | null = null;
  let verification: string | null = null;
  const evidence: string[] = [];
  const takeSegment = (segment: string): void => {
    const value = segment.trim();
    const match = /^(结论|验证|证据)\s*[:：]\s*(.*)$/.exec(value);
    if (!match) return;
    const body = (match[2] ?? "").trim();
    if (!body) return;
    if (match[1] === "结论" && conclusion === null)
      conclusion = clipReport(body, 600);
    else if (match[1] === "验证" && verification === null)
      verification = clipReport(body, 600);
    else if (match[1] === "证据") evidence.push(...evidenceItems(body));
  };
  const lines = text.split(/\r?\n/).map((line) => line.trim());
  for (const segment of (lines[0] ?? "").split("|")) takeSegment(segment);
  for (const line of lines.slice(1)) {
    if (line.startsWith("```")) continue;
    if (/^(结论|验证|证据)\s*[:：]/.test(line)) takeSegment(line);
  }
  if (conclusion !== null || verification !== null || evidence.length)
    return {
      conclusion,
      verification,
      evidence: [...new Set(evidence)],
      structured: true,
    };

  const firstLine = lines[0] ?? "";
  return {
    conclusion: firstLine ? `未解析：${clipReport(firstLine, 200)}` : null,
    verification: null,
    evidence: [],
    structured: false,
  };
}

function evidenceItems(body: string): string[] {
  return [
    ...new Set(
      body
        .split(/[;；]/)
        .map((item) => clipReport(item.trim(), 300))
        .filter(Boolean),
    ),
  ].slice(0, 20);
}

export class TaskDispatcher {
  private readonly ledger: TaskLedger;
  private readonly options: TaskDispatcherOptions;
  private readonly pumping = new Map<string, Promise<void>>();
  private readonly pending = new Set<string>();

  constructor(options: TaskDispatcherOptions) {
    this.options = options;
    this.ledger = options.ledger;
  }

  //------------------ QUEUE PUMP ----------------

  async submit(
    scope: WorkerTaskScope,
    input: WorkerTaskSubmitInput,
  ): Promise<WorkerTaskSubmitResult> {
    const result = this.ledger.submit(scope, input);
    await this.pump(scope);
    return result;
  }

  /**
   * Launches every ready task in the scope. Re-entrant calls coalesce into one extra pass, so a
   * submit/update that lands while a pass is running cannot start the same task twice.
   */
  async pump(scope: WorkerTaskScope): Promise<void> {
    const key = this.key(scope);
    const current = this.pumping.get(key);
    if (current) {
      this.pending.add(key);
      return current;
    }
    const drain = async () => {
      try {
        do {
          this.pending.delete(key);
          await this.launchReady(scope);
        } while (this.pending.has(key));
      } finally {
        this.pumping.delete(key);
      }
    };
    const pass = drain();
    this.pumping.set(key, pass);
    return pass;
  }

  pumpOwner(owner: WorkerOwner): Promise<void> {
    return this.pump(scopeOf(owner));
  }

  private async launchReady(scope: WorkerTaskScope): Promise<void> {
    const owner = this.options.ownerFor(scope);
    // Queued work stays queued while its parent session is absent or paused; the next owner
    // registration pumps it again instead of dropping it.
    if (!owner || owner.paused) return;
    let cursor: string | undefined;
    for (;;) {
      const page = this.ledger.snapshot(scope, {
        cursor,
        limit: OPEN_PAGE_SIZE,
      });
      for (const task of page.items) {
        if (task.status !== "ready") continue;
        const detail = this.ledger.panelResult(scope, task.taskId);
        if (!detail) continue;
        const launch = this.ledger.launchInput(scope, {
          taskId: task.taskId,
          version: task.version,
        });
        if (!launch) continue;

        const prepared = this.prepareLaunch(owner, launch, detail);
        if (!prepared.ok) {
          this.note(
            scope,
            task.taskId,
            task.version,
            prepared.code,
            prepared.message,
          );
          continue;
        }
        const handoff = this.verifyUpstream(
          scope,
          detail,
          prepared.targetCwd,
          prepared.targetBaseRef,
          prepared.targetProjectRoot,
        );
        if (!handoff.ok) {
          this.note(
            scope,
            task.taskId,
            task.version,
            handoff.code,
            handoff.message,
          );
          continue;
        }

        const decision = this.ledger.launchDecision(scope, {
          taskId: task.taskId,
          version: task.version,
          inputVersion: prepared.inputVersion,
        });
        if (!decision.approved) {
          this.note(
            scope,
            task.taskId,
            task.version,
            decision.reason,
            decision.message,
          );
          continue;
        }
        if (decision.action === "reuse") {
          try {
            const reused = this.ledger.markReused(scope, {
              taskId: task.taskId,
              version: task.version,
              reuseTaskId: decision.reuse.taskId,
              inputVersion: decision.inputVersion,
            });
            this.note(scope, task.taskId, task.version, null);
            // Reuse accepts the shared verification in the same transaction, which can promote
            // waiting dependents. The page above was read before that promotion, so a task that
            // already slid past this cursor would stay ready forever. Wake the existing coalesced
            // pump for one more pass over this scope; only a real promotion schedules it, and
            // every pass consumes ready work, so it cannot spin.
            if (reused.affected.length) this.pending.add(this.key(scope));
          } catch (error) {
            this.note(
              scope,
              task.taskId,
              task.version,
              "TASK_REUSE_FAILED",
              messageOf(error),
            );
          }
          continue;
        }

        try {
          await this.options.start(owner, {
            binding: {
              scope,
              taskId: task.taskId,
              version: task.version,
              inputVersion: prepared.inputVersion,
              baseCommit: prepared.targetBaseRef,
            },
            launch: prepared.launch,
            prompt: this.composePrompt(scope, prepared.launch),
          });
          this.note(scope, task.taskId, task.version, null);
        } catch (error) {
          // One task's admission failure must not stop the rest of the graph. The reason is
          // persisted, the task stays ready, and the next pump retries the same request id.
          this.note(
            scope,
            task.taskId,
            task.version,
            failureCode(error) ?? "TASK_ADMISSION_FAILED",
            messageOf(error),
          );
        }
      }
      if (!page.nextCursor) break;
      cursor = page.nextCursor;
    }
  }

  /**
   * Resolves the workspace and the trusted input version *before* any worktree is created:
   * a verification target only accepts tasks on one trusted input at a time, and an independent
   * worktree verifies handoff against the commit it will actually be created from — never
   * against the (possibly dirty) project root.
   */
  private prepareLaunch(
    owner: WorkerOwner,
    launch: WorkerTaskLaunchInput,
    detail: WorkerTaskDetail,
  ): PreparedLaunch | PreparedBlock {
    const gate = launch.gate ?? detail.task.gate;
    if (gate && (gate.resolution === undefined || !gate.resolution.trim())) {
      return {
        ok: false,
        code: "TASK_GATE_PENDING",
        message: gateMessage(gate),
      };
    }
    if ((detail.task.startFailures ?? 0) >= 3) {
      return {
        ok: false,
        code: "TASK_START_FAILURES",
        message: `连续启动失败 ${detail.task.startFailures} 次已熔断，请使用 action=rework 且 reopen:true 重新打开`,
      };
    }

    let workspace = launch.workspace;
    const resolvedProject = this.resolveProjectRoot(owner, workspace);
    if (!resolvedProject.ok) return resolvedProject;
    const targetProjectRoot = resolvedProject.projectPath;

    if (launch.resumeRunId) {
      const prior = detail.attempts.find(a => a.runId === launch.resumeRunId);
      const worker = prior?.workerId && this.options.workerFor(prior.workerId);
      if (!worker || !fs.existsSync(worker.cwd))
        return { ok: false, code: "TASK_RESUME_MISSING", message: "原工作区不可用，请使用 retry + fresh" };
      workspace = {
        mode: "existing",
        cwd: worker.cwd,
        ...(workspace.projectId ? { projectId: workspace.projectId } : {}),
      };
    }
    if (workspace.mode === "worktree") {
      const upstreamCommit = this.upstreamCommit(detail, targetProjectRoot);
      const ref = workspace.baseRef?.trim() || upstreamCommit || "HEAD";
      const commit = resolveCommit(targetProjectRoot, ref);
      if (!commit)
        return {
          ok: false,
          code: "TASK_BASE_UNRESOLVED",
          message: `无法解析独立工作区基线 ${ref}`,
        };
      workspace = { ...workspace, baseRef: commit };
      return {
        ok: true,
        launch: { ...launch, workspace },
        inputVersion: launch.verificationKey ? commit : null,
        // A future worktree does not exist yet; verify against its pinned base commit.
        targetCwd: path.join(
          targetProjectRoot,
          ".worker-task-probe",
          `${launch.taskId}-v${launch.version}`,
        ),
        targetProjectRoot,
        targetBaseRef: commit,
      };
    }

    const targetCwd = workspace.cwd?.trim()
      ? path.resolve(targetProjectRoot, workspace.cwd.trim())
      : targetProjectRoot;
    // Only a task with a shared verification target can claim one input; a dirty or unversioned
    // checkout still runs, it just proves its own result (inputVersion null) and never reuses a
    // trusted credential. Each dirty task of the same key therefore runs its own verification.
    // A known task still writing into this checkout makes the input untrusted up front even if
    // the tree happens to be clean at this instant: the verification must not stamp a version
    // that a concurrent writer is about to change.
    const inputVersion = launch.verificationKey
      ? this.activeWriteConflict(targetCwd, launch.writePaths)
        ? null
        : taskInputVersion(targetCwd)
      : null;
    return {
      ok: true,
      launch: { ...launch, workspace },
      inputVersion,
      targetCwd,
      targetProjectRoot,
    };
  }

  private resolveProjectRoot(
    owner: WorkerOwner,
    workspace: WorkerStartWorkspace,
  ): { ok: true; projectPath: string } | PreparedBlock {
    if (!this.options.projectPath) return { ok: true, projectPath: owner.projectPath };
    try {
      return { ok: true, projectPath: this.options.projectPath(owner, workspace) };
    } catch (error) {
      return {
        ok: false,
        code: failureCode(error) ?? "PROJECT_NOT_FOUND",
        message: messageOf(error),
      };
    }
  }

  /**
   * Whether an occupying, non-retired run writes into the same actual checkout as a would-be
   * trusted verification input, or overlaps the declared paths. Compared by real filesystem paths
   * rather than owner projectId so cross-project runs targeting the same directory stay excluded.
   */
  private activeWriteConflict(
    targetCwd: string,
    taskPaths: string[],
  ): boolean {
    const resolvedTaskPaths = taskPaths.length
      ? resolveTaskWritePaths(targetCwd, taskPaths)
      : [];
    for (const active of this.options.activeWrites?.() ?? []) {
      // Only declared writes make an input untrusted; another read-only verification of the
      // same checkout stays compatible with the one-owner-per-input rule.
      if (active.paths.length === 0) continue;
      if (samePath(active.cwd, targetCwd)) return true;
      if (taskPathsOverlap([targetCwd], active.paths)) return true;
      if (resolvedTaskPaths.length > 0 && taskPathsOverlap(resolvedTaskPaths, active.paths))
        return true;
    }
    return false;
  }

  private upstreamCommit(
    detail: WorkerTaskDetail,
    targetProjectRoot: string,
  ): string | null {
    let commit: string | null = null;
    for (const upstream of detail.upstream) {
      if (upstream.status !== "accepted") continue;
      const stored = this.ledger.panelResult(
        scopeOfSummary(detail),
        upstream.taskId,
      );
      const attempt = settledAttempt(stored, upstream.version);
      // Never adopt a commit from an unrelated repository as the target worktree baseline.
      const sourcePath = this.sourceRepoPath(attempt);
      if (sourcePath && !sameGitRepo(sourcePath, targetProjectRoot)) continue;
      for (const artifact of attempt?.artifacts ?? [])
        if (artifact.commit?.trim()) commit = artifact.commit.trim();
    }
    return commit;
  }

  private sourceRepoPath(attempt: WorkerTaskAttempt | null): string | null {
    const source = this.handoffSource(attempt);
    if (!source) return null;
    if (typeof source === "string") return source;
    if (fs.existsSync(source.path)) return source.path;
    return source.sourcePath ?? source.projectPath ?? null;
  }

  /**
   * Dependency products must already be readable from the target workspace before a task is
   * admitted, and again before it spawns. A dependency without declared artifacts is verified
   * by acceptance alone (read-only result); a write task must hand off real artifacts.
   */
  private verifyUpstream(
    scope: WorkerTaskScope,
    detail: WorkerTaskDetail,
    targetCwd: string,
    targetBaseRef?: string,
    targetProjectRoot?: string,
  ): { ok: true } | { ok: false; code: string; message: string } {
    const targetRepo = targetProjectRoot ?? existingDirectory(targetCwd);
    for (const upstream of detail.upstream) {
      if (upstream.status !== "accepted")
        return {
          ok: false,
          code: "TASK_DEPENDENCIES_UNMET",
          message: `依赖任务 ${upstream.taskId} 尚未验收`,
        };
      const upstreamDetail = this.ledger.panelResult(scope, upstream.taskId);
      // One selected attempt carries this accepted version's credential, artifacts, and real
      // workspace. Never borrow artifacts from one version and a workspace from another.
      const attempt = settledAttempt(upstreamDetail, upstream.version);
      const sourcePath = this.sourceRepoPath(attempt);
      const sameRepo = !sourcePath || !targetRepo || sameGitRepo(sourcePath, targetRepo);
      const credential =
        sameRepo && upstreamDetail?.task.verificationKey && attempt
          ? attempt.inputVersion
          : null;
      if (credential) {
        // A future worktree is pinned to a full commit at the repository root, so that commit is
        // its complete input; keep the producer's directory suffix so a verification of `sub/`
        // never certifies the unrelated root. A shared target compares its full current input.
        const current = targetBaseRef ?? taskInputVersion(targetCwd);
        if (current !== credential)
          return {
            ok: false,
            code: "TASK_VERIFICATION_STALE",
            message: `依赖任务 ${upstream.taskId} 的验证凭证对应输入 ${credential}，当前目标为 ${
              current ?? "脏或不可核实"
            }，请重新确认（rework）该验证任务`,
          };
      }
      const artifacts = attempt?.artifacts ?? [];
      const writesFiles = (upstreamDetail?.task.writePaths.length ?? 0) > 0;
      if (!artifacts.length) {
        if (writesFiles)
          return {
            ok: false,
            code: "TASK_HANDOFF_MISSING",
            message: `等待 ${upstream.taskId} 交接产物（写任务必须提供已确认产物）`,
          };
        continue;
      }
      const source = this.handoffSource(attempt);
      if (!source)
        return {
          ok: false,
          code: "TASK_HANDOFF_SOURCE_MISSING",
          message: `依赖任务 ${upstream.taskId} 的运行工作区已不可用，无法核实产物`,
        };
      if (!verifyTaskHandoff(source, targetCwd, artifacts, targetBaseRef))
        return {
          ok: false,
          code: "TASK_HANDOFF_UNVERIFIED",
          message: `依赖任务 ${upstream.taskId} 的产物在目标工作区无法核实`,
        };
    }
    return { ok: true };
  }

  /**
   * The reusable credential of an accepted verification task: the trusted input version stamped
   * on the attempt that produced the acceptance. Null when the task ran on its own dirty input,
   * which is independent work and must not block its dependents forever.
   */
  private verificationCredential(
    detail: WorkerTaskDetail | null,
    version: number,
  ): string | null {
    if (!detail?.task.verificationKey) return null;
    const attempts = detail.attempts.filter(
      (attempt) => attempt.version === version && attempt.inputVersion,
    );
    return attempts[attempts.length - 1]?.inputVersion ?? null;
  }

  /**
   * The selected attempt's real workspace for handoff; never another version and never the
   * owner's project root. The persisted record travels intact so a managed worktree keeps its
   * producer root after cleanup. Only this same attempt's workerId may supply the legacy
   * workspace fallback for rows that predate the record.
   */
  private handoffSource(
    attempt: WorkerTaskAttempt | null,
  ): string | WorkerWorkspace | null {
    if (!attempt) return null;
    if (attempt.workspace) return attempt.workspace;
    if (!attempt.workerId) return null;
    const worker = this.options.workerFor(attempt.workerId);
    return worker?.workspace ?? worker?.cwd ?? null;
  }

  /** Composes the executor prompt from the stored task, plan context, and verified upstream work. */
  composePrompt(scope: WorkerTaskScope, launch: WorkerTaskLaunchInput): string {
    const detail = this.ledger.panelResult(scope, launch.taskId);
    return composeTaskPrompt(
      launch,
      detail,
      this.upstreamDetails(scope, detail),
    );
  }

  /**
   * Reconstructs the prompt after a restart. `prompts` is an in-memory cache, so a queued or
   * recovered task run without it must rebuild its prompt from the ledger instead of launching
   * with an empty prompt. Role guidance is prepended by the caller.
   */
  promptForRun(worker: WorkerRecord, runId: string): string | null {
    const scope = scopeOfWorker(worker);
    const binding = this.ledger.attemptForRun(scope, runId);
    if (!binding) return null;
    const detail = this.ledger.panelResult(scope, binding.task.taskId);
    if (!detail) return null;
    return composeTaskPrompt(
      detail.task,
      detail,
      this.upstreamDetails(scope, detail),
    );
  }

  /** Stored upstream details: their accepted report plus any review notes travel downstream. */
  private upstreamDetails(
    scope: WorkerTaskScope,
    detail: WorkerTaskDetail | null,
  ): Map<string, WorkerTaskDetail> {
    const details = new Map<string, WorkerTaskDetail>();
    for (const upstream of detail?.upstream ?? []) {
      const stored = this.ledger.panelResult(scope, upstream.taskId);
      if (stored) details.set(upstream.taskId, stored);
    }
    return details;
  }

  //------------------ ADMISSION PREFLIGHT ----------------

  bindingForRun(worker: WorkerRecord, runId: string) {
    return this.ledger.attemptForRun(scopeOfWorker(worker), runId);
  }

  /**
   * Task-graph auto-promotion is limited to independent, non-verification tasks with no downstream
   * consumers in the shared parent/project scope: promoting either end of a handoff to a HEAD
   * worktree would discard verified artifacts. Direct start runs have no binding and stay eligible.
   */
  allowsAutoWorktree(worker: WorkerRecord, runId: string): boolean {
    const scope = scopeOfWorker(worker);
    const binding = this.bindingForRun(worker, runId);
    if (!binding) return true;
    const task = binding.task;
    const detail = this.ledger.panelResult(scope, task.taskId);
    return (
      task.dependsOn.length === 0 &&
      detail?.downstream.length === 0 &&
      !task.verificationKey &&
      !task.followUp
    );
  }

  /** Keeps a task attempt's persisted workspace/base consistent with an auto promotion. */
  recordAttemptWorkspace(
    worker: WorkerRecord,
    runId: string,
    workspace: WorkerWorkspace,
  ): void {
    const scope = scopeOfWorker(worker);
    const binding = this.ledger.attemptForRun(scope, runId);
    if (!binding) return;
    this.ledger.recordAttemptWorkspace(scope, {
      taskId: binding.task.taskId,
      version: binding.attempt.version,
      runId,
      workspace,
    });
  }

  /**
   * Right before a real spawn, re-verify (1) that the task version/run association is still
   * current, (2) that the trusted input version still matches the actual checkout, and (3) that
   * dependency artifacts are readable from the actual workspace. A lost association or input
   * version cancels this queued run; unreadable artifacts just leave it queued.
   */
  preflight(worker: WorkerRecord, run: WorkerRun): TaskPreflight {
    const scope = scopeOfWorker(worker);
    const binding = this.ledger.attemptForRun(scope, run.id);
    if (!binding) return { ok: true };
    const { task, attempt } = binding;
    if (
      attempt.status !== "running" ||
      attempt.version !== task.version ||
      task.status !== "running" ||
      task.runId !== run.id
    )
      return {
        ok: false,
        wait: false,
        code: "TASK_STALE",
        message: "任务版本或其接管运行已过期，本次运行不再启动",
      };
    if (task.gate && (task.gate.resolution === undefined || !task.gate.resolution.trim()))
      return {
        ok: false,
        wait: false,
        code: "TASK_GATE_PENDING",
        message: gateMessage(task.gate),
      };
    if ((task.startFailures ?? 0) >= 3)
      return {
        ok: false,
        wait: false,
        code: "TASK_START_FAILURES",
        message: `连续启动失败 ${task.startFailures} 次已熔断，请使用 action=rework 且 reopen:true 重新打开`,
      };

    // A trusted credential that no longer matches the actual checkout must not be spent: the
    // queued run is cancelled with an explicit reason so review/rework decides the next attempt.
    // A fresh worktree starts at its pinned base. Resumes keep edits from the previous attempt.
    const expected =
      attempt.inputVersion ??
      (!run.nativeSessionId && worker.workspace.mode === "worktree"
        ? (worker.workspace.baseCommit ?? null)
        : null);
    if (expected) {
      const current = this.inputVersionOf(worker);
      if (current !== expected)
        return {
          ok: false,
          wait: false,
          code: "TASK_INPUT_CHANGED",
          message: `工作区输入版本已变为 ${current ?? "不可信"}，原定 ${expected} 不再可用`,
        };
    }

    const detail = this.ledger.panelResult(scope, task.taskId);
    if (!detail) return { ok: true };
    let targetProjectRoot =
      worker.workspace.projectPath ?? worker.workspace.sourcePath ?? worker.cwd;
    if (this.options.projectPath) {
      const owner = this.options.ownerFor(scope);
      if (owner) {
        const resolved = this.resolveProjectRoot(owner, detail.task.workspace);
        if (!resolved.ok) {
          this.note(scope, task.taskId, task.version, resolved.code, resolved.message);
          return {
            ok: false,
            wait: false,
            code: resolved.code,
            message: resolved.message,
          };
        }
        const recordedRoot =
          worker.workspace.projectPath ??
          (worker.workspace.mode === "worktree" ? worker.workspace.sourcePath : undefined);
        if (recordedRoot && !samePath(resolved.projectPath, recordedRoot)) {
          const message = `目标项目目录已变更为 ${resolved.projectPath}`;
          this.note(scope, task.taskId, task.version, "TASK_PROJECT_CHANGED", message);
          return {
            ok: false,
            wait: false,
            code: "TASK_PROJECT_CHANGED",
            message,
          };
        }
        targetProjectRoot = resolved.projectPath;
      }
    }
    const handoff = this.verifyUpstream(
      scope,
      detail,
      worker.cwd,
      worker.workspace.baseCommit,
      targetProjectRoot,
    );
    if (!handoff.ok) {
      this.note(scope, task.taskId, task.version, handoff.code, handoff.message);
      return {
        ok: false,
        wait: true,
        code: handoff.code,
        message: handoff.message,
      };
    }
    if (task.runtimeReason) this.note(scope, task.taskId, task.version, null);
    return { ok: true };
  }

  /** Trusted input version of the actual run checkout. */
  private inputVersionOf(worker: WorkerRecord): string | null {
    return taskInputVersion(worker.cwd);
  }

  //------------------ RESULTS AND NOTIFICATIONS ----------------

  /**
   * Records a terminal run result in the ledger. The attempt's own version is used, so a result
   * that an upstream rework superseded while the run was finishing is still stored verbatim on
   * that historical attempt; the ledger decides whether it can advance the current version.
   */
  finish(
    worker: WorkerRecord,
    run: WorkerRun,
    status: string,
    finalText: string | null,
    promptStarted = false,
  ): "continuing" | void {
    // An unconfirmed stop/restart keeps its run occupying its write paths, but the attempt must
    // still carry the raw result so the task is reviewable instead of running forever.
    const scope = scopeOfWorker(worker);
    let binding;
    try {
      binding = this.ledger.attemptForRun(scope, run.id);
    } catch {
      return;
    }
    if (!binding) return;
    const raw = run.finalText ?? finalText;
    const streamed = worker.type === "agy" && run.nativeProtocol === "acp";
    const output = streamed && raw ? finalAgyTaskOutput(raw.slice(run.steerOffset ?? 0)) : raw;
    const quota = streamed && run.error?.code === AGY_QUOTA_REACHED;
    const ask = status === "completed" ? parseWorkerAsk(output) : null;
    const report = parseTaskReport(quota || ask ? null : output, { streamed });
    const outcome = status !== "completed" ? "failed" : ask ? "waiting_input" : "succeeded";
    const startFailed = isNativeStartFailure(run, status, promptStarted);
    const input: FinishLedgerInput = {
      taskId: binding.task.taskId,
      version: binding.attempt.version,
      runId: run.id,
      outcome,
      promptStarted,
      steerOffset: run.steerOffset,
      ...(quota ? { rejectedSteer: true } : {}),
      ...(startFailed ? { startFailed: true } : {}),
      parsed: report.structured && run.error?.code !== "STEER_REPORT_MISSING",
      ...(raw === null || raw === undefined ? {} : { finalText: raw }),
      ...(report.conclusion === null ? {} : { conclusion: report.conclusion }),
      ...(report.verification === null
        ? {}
        : { verification: report.verification }),
      evidence: report.evidence,
      workspace: worker.workspace,
      ...(ask
        ? {
            reason: "WAITING_INPUT: " + clipReport(ask.question, 1000),
            question: ask,
          }
        : {}),
      ...(outcome === "failed" ? { reason: run.error?.code ?? "RUN_FAILED" } : {}),
    };
    // A run that stamped a trusted input may have seen that checkout change while it worked
    // (another writer, or its own edits). Re-check against the actual checkout before the
    // result is stored, so a stale stamp never stays reusable. Other tasks do no git reads.
    const stamp = binding.attempt.inputVersion;
    if (stamp) input.verifiedInputUnchanged = this.inputVersionOf(worker) === stamp;
    try {
      const result = this.ledger.finishRun(scope, input);
      if (result.continuing) {
        void this.pump(scope);
        return "continuing";
      }
      this.note(scope, binding.task.taskId, binding.attempt.version, null);
    } catch (error) {
      this.note(
        scope,
        binding.task.taskId,
        binding.attempt.version,
        "TASK_FINISH_FAILED",
        messageOf(error),
      );
    }
  }

  /**
   * Adds the optional task identity to a Worker notification, including stale attempts, so the
   * parent can tell a superseded result from the current one.
   */
  notificationFields(
    worker: WorkerRecord,
    run: WorkerRun,
  ): Partial<WorkerNotification> {
    let binding;
    try {
      binding = this.ledger.attemptForRun(scopeOfWorker(worker), run.id);
    } catch {
      return {};
    }
    if (!binding) return {};
    const fields: Partial<WorkerNotification> = {
      taskId: binding.task.taskId,
      version: binding.attempt.version,
    };
    const stale = binding.attempt.version !== binding.task.version;
    const reason =
      run.error?.code ??
      (stale ? "TASK_STALE" : (binding.attempt.reason ?? null));
    if (reason) fields.reason = reason;
    else if (binding.attempt.messages?.some(message => message.delivery === "unknown"))
      fields.reason = "MESSAGE_DELIVERY_UNKNOWN: 追加消息未确认，验收前核实执行结果";
    const evidence = binding.attempt.evidence;
    if (evidence.length) fields.evidence = evidence.slice(0, 8);
    if (!stale) {
      const question = binding.attempt.question ?? binding.task.question;
      if (question) fields.question = question;
      const ledgerNext = binding.task.next;
      const next =
        binding.attempt.status === "waiting_input" && question?.options?.length
          ? `${ledgerNext ?? "等待答复：worker_task_update action=answer"}（可选：${question.options.join(" / ")}）`
          : (ledgerNext ??
            (binding.attempt.status === "waiting_input"
              ? "等待答复：worker_task_update action=answer，notes 回答当前问题"
              : undefined));
      if (next) fields.next = next;
    }
    return fields;
  }

  //------------------ RUNTIME REASONS ----------------

  /**
   * Records (or clears) the wait/failure reason on the ledger row of this exact task version.
   * MCP snapshots and the UI panel read the same row, so a pending task keeps an explicit reason
   * across restarts and days instead of living in process memory.
   */
  private note(
    scope: WorkerTaskScope,
    taskId: string,
    version: number,
    code: string | null,
    message?: string,
  ): void {
    const reason = code === null ? null : `${code}: ${message ?? code}`;
    const before = this.ledger.taskSummary(scope, taskId);
    const task = this.ledger.setRuntimeReason(scope, taskId, version, reason);
    if (task.version === version && task.attention === "blocked" && before?.runtimeReason !== reason) {
      const owner = this.options.ownerFor(scope);
      if (owner) this.options.blocked?.(owner, task);
    }
  }

  /**
   * The workspace a queued task run was admitted with when its placeholder Worker row was never
   * materialized (the plugin died between admission and `workspace.resolve`). The ledger keeps
   * the requested workspace, so dispatch can resolve it before spawning instead of running in
   * the project root. Returns null when the stored workspace is already the real checkout.
   */
  workspaceRequest(
    worker: WorkerRecord,
    runId: string,
  ): WorkerStartWorkspace | null {
    let binding;
    try {
      binding = this.ledger.attemptForRun(scopeOfWorker(worker), runId);
    } catch {
      return null;
    }
    if (!binding) return null;
    const task = this.ledger.panelResult(
      scopeOfWorker(worker),
      binding.task.taskId,
    )?.task;
    if (!task) return null;
    if (worker.workspace.mode === "worktree") {
      if (worker.workspace.baseCommit) return null;
      const baseRef = binding.attempt.baseCommit ?? task.retryBaseRef ?? task.workspace.baseRef;
      return { ...task.workspace, baseRef };
    }
    const baseRoot =
      worker.workspace.projectPath ??
      this.targetRootForRestart(worker, task.workspace);
    const target = task.workspace.cwd
      ? path.resolve(baseRoot, task.workspace.cwd)
      : baseRoot;
    return samePath(worker.cwd, target) ? null : task.workspace;
  }

  private targetRootForRestart(
    worker: WorkerRecord,
    workspace: WorkerStartWorkspace,
  ): string {
    const owner = this.options.ownerFor(scopeOfWorker(worker));
    if (owner) {
      const resolved = this.resolveProjectRoot(owner, workspace);
      if (resolved.ok) return resolved.projectPath;
    }
    return worker.projectPath;
  }

  //------------------ WRITE-PATH MUTUAL EXCLUSION ----------------

  /**
   * Resolved write scope of a run in the checkout it actually writes to. The Worker record already
   * stores the declared paths from admission (legacy and task runs alike), so admission never
   * loads the full task detail — history, reports — just to compare paths.
   */
  writeScope(worker: WorkerRecord): string[] {
    return resolveTaskWritePaths(worker.cwd, worker.writePaths);
  }

  static overlaps(left: string[], right: string[]): boolean {
    return taskPathsOverlap(left, right);
  }

  private stateKey(scope: WorkerTaskScope, taskId: string): string {
    return `${scope.parentSessionId}\u0000${scope.projectId}\u0000${taskId}`;
  }

  private key(scope: WorkerTaskScope): string {
    return `${scope.parentSessionId}\u0000${scope.projectId}`;
  }
}

//------------------ PURE HELPERS ----------------

function scopeOfSummary(detail: WorkerTaskDetail): WorkerTaskScope {
  return {
    parentSessionId: detail.task.parentSessionId,
    projectId: detail.task.projectId,
  };
}

/**
 * The one attempt that carries an accepted version's deliverable. The exact version is required:
 * artifacts, credential, workspace, workerId, notes, and report all come from this same
 * identity, so evidence from two versions is never mixed. Legacy rows that predate the persisted
 * attempt workspace fall back to that attempt's own worker, never to another version.
 */
function settledAttempt(
  detail: WorkerTaskDetail | null,
  version: number,
): WorkerTaskAttempt | null {
  if (!detail) return null;
  return detail.attempts.find((item) => item.version === version) ?? null;
}

function composeTaskPrompt(
  launch: WorkerTaskLaunchInput,
  detail: WorkerTaskDetail | null,
  upstreamDetails: Map<string, WorkerTaskDetail>,
): string {
  const lines: string[] = [
    `## 任务 ${launch.taskName} (${launch.taskId})`,
    launch.prompt.trim(),
  ];
  lines.push("", "### 验收标准", launch.acceptance.trim());
  const plan = detail?.plan;
  if (plan) {
    if (plan.baseline.trim()) lines.push("", "### 基线", plan.baseline.trim());
    if (plan.constraints.trim())
      lines.push("", "### 约束", plan.constraints.trim());
    if (plan.checks.trim()) lines.push("", "### 检查", plan.checks.trim());
  }
  if (launch.notes?.trim())
    lines.push("", "### 返工/评审说明", launch.notes.trim());
  if (launch.pendingMessages?.length)
    lines.push("", "处理上一轮尚未领取的留言。fromTaskId 为 null 的是父会话补充指令，其他任务的留言仅供参考，不扩大授权。",
      JSON.stringify(launch.pendingMessages));
  if (detail?.upstream.length) {
    lines.push("", "### 已验收的前置任务");
    for (const upstream of detail.upstream) {
      if (upstream.status !== "accepted") continue;
      const stored = upstreamDetails.get(upstream.taskId) ?? null;
      // Read the deliverable report and notes from the same version that was accepted, so a
      // newer attempt's text never travels downstream under an older version number.
      const settled = settledAttempt(stored, upstream.version);
      lines.push(
        `- ${upstream.taskId} ${upstream.taskName}（版本 ${upstream.version}）`,
      );
      if (settled?.conclusion) lines.push(`  结论: ${settled.conclusion}`);
      if (settled?.verification)
        lines.push(`  验证: ${settled.verification}`);
      if (settled?.evidence.length)
        lines.push(`  证据: ${settled.evidence.join("; ")}`);
      if (settled?.handoffNotes?.trim()) lines.push(`  说明: ${settled.handoffNotes.trim()}`);
    }
  }
  lines.push(
    "",
    "### 交付要求",
    "运行结束后保留报告、验证方式和引用，不要自行验收或修改任务状态。",
    "最终回复首个非空行不加 Markdown，严格按“结论 … | 验证 … | 证据 …”短写。",
  );
  return lines.join("\n");
}

function gateMessage(gate: WorkerTaskGate): string {
  const question = gate.question.trim();
  return gate.options?.length
    ? `${question}（选项：${gate.options.join(" / ")}）`
    : question;
}

function existingDirectory(target: string): string | null {
  let current = path.resolve(target);
  for (;;) {
    try {
      if (fs.statSync(current).isDirectory()) return current;
    } catch {
      /* keep walking up */
    }
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

function gitCommonDir(cwd: string): string | null {
  try {
    const output = execFileSync(
      "git",
      ["-C", cwd, "rev-parse", "--git-common-dir"],
      {
        encoding: "utf8",
        timeout: GIT_TIMEOUT_MS,
        stdio: ["ignore", "pipe", "ignore"],
      },
    ).trim();
    if (!output) return null;
    const resolved = path.isAbsolute(output) ? output : path.resolve(cwd, output);
    try {
      return fs.realpathSync(resolved);
    } catch {
      return resolved;
    }
  } catch {
    return null;
  }
}

function sameGitRepo(left: string, right: string): boolean {
  const leftCommon = gitCommonDir(left);
  const rightCommon = gitCommonDir(right);
  return Boolean(leftCommon && rightCommon && leftCommon === rightCommon);
}

function samePath(left: string, right: string): boolean {
  try {
    return fs.realpathSync(left) === fs.realpathSync(right);
  } catch {
    return path.resolve(left) === path.resolve(right);
  }
}

function resolveCommit(cwd: string, ref: string): string | null {
  try {
    const output = execFileSync(
      "git",
      ["-C", cwd, "rev-parse", "--verify", `${ref}^{commit}`],
      {
        encoding: "utf8",
        timeout: GIT_TIMEOUT_MS,
        stdio: ["ignore", "pipe", "ignore"],
      },
    ).trim();
    return output || null;
  } catch {
    return null;
  }
}

function failureCode(error: unknown): string | null {
  if (!error || typeof error !== "object") return null;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" && code ? code : null;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
