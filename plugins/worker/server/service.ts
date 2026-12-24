import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { mailInstructions, type TaskMail } from "./task-mail.js";
import { WorkerStore } from "./store.js";
import { WorkspaceManager } from "./worktree.js";
import { resolveTaskProject } from "./task-projects.js";
import {
  codexBaseline,
  codexEnvironment,
  findCodexSessionFile,
  nativeHome,
  newProgress,
  parseCodex,
  parseAgy,
  parseDsh,
  parsePi,
  prepareLaunch,
  resolveExecutable,
  trackProgress,
  zeroCodexCounters,
  PI_THINKING_LEVELS,
} from "./native.js";
import type { ProgressTracker } from "./native.js";
import {
  ACP_SETUP_TIMEOUT_MS,
  AcpConfigError,
  AcpConnection,
  AcpProtocolError,
  AcpRpcError,
  AcpTransportError,
  LazyAcpProcess,
  LazyProcess,
} from "./acp.js";
import type { AcpEvent, AcpSessionHandle, LazyProcessRegister } from "./acp.js";
import { CodexMagpieProcess } from "./codex-magpie.js";
import { appendLog, readEventLines, readLogPage } from "./logs.js";
import { parseHistoricalPiAcp } from "./pi-history.js";
import { readAgyCatalog } from "./agy-catalog.js";
import {
  AGY_QUOTA_POLL_INTERVAL_MS,
  agyEarliestDeadline,
  agyFallbackForRun,
  agyPoolCooldowns,
  agyPoolStatuses,
  agyQuotaFailure,
  agyResumeCandidates,
  agyStartCandidates,
  applyAgyQuota,
  planAgyDispatch,
  planAgyStart,
  readAgyFailureText,
  readAgyQuota,
  registerAgyFailure,
} from "./agy-quota.js";
import type {
  AgyBlockedPool,
  AgyLimitContext,
  AgyPoolStatus,
  AgyStartPlan,
} from "./agy-quota.js";
import {
  AGY_QUOTA_REACHED,
  parseAgyAcpRun,
  planAgyAcpConfig,
  AgyAcpSelectionError,
} from "./agy-acp.js";
import { readPiCatalog } from "./pi-catalog.js";
import {
  parseGeminiDock,
  resolveGeminiDockExecutable,
} from "./geminidock.js";
import { sweepNativeSessions } from "./native-retention.js";
import {
  INITIAL_CONFIG_IDS,
  LEGACY_WORKER_TYPES,
  SUPPORTED_WORKER_TYPES,
  configById,
  codexWorkerSkillConfig,
  extractCodexLaunch,
  normalizeBlockedProjectIds,
  normalizeCodexMagpieExtraArgs,
  acpIdleTimeoutSecondsFromEnvironment,
  projectSettings,
  sanitizeNormalCodexConfig,
  validAcpIdleTimeoutSeconds,
  validateConfigEffort,
} from "./settings.js";
import type { WorkerHistoryCursor } from "./store.js";
import type {
  AcpSessionEvidence,
  AgyModelCatalog,
  AgyQuotaCooldown,
  AgyQuotaSnapshot,
  LegacyWorkerType,
  RunEvidence,
  WorkerCancelInput,
  WorkerCleanupInput,
  WorkerCodexConfig,
  WorkerAgyConfig,
  WorkerConfig,
  WorkerDefaults,
  WorkerLegacySettingsInput,
  WorkerSettingsRecord,
  WorkerSettingsUpdate,
  WorkerLogQuery,
  WorkerMcpSettings,
  WorkerNotification,
  WorkerNotificationDelivery,
  WorkerActivitySnapshot,
  WorkerHistoryNotification,
  WorkerHistoryPage,
  WorkerHistoryQuery,
  WorkerOverviewSnapshot,
  PiModelCatalog,
  SupportedWorkerType,
  WorkerOwner,
  WorkerPlan,
  WorkerRecord,
  WorkerRecoverInput,
  WorkerResumeInput,
  WorkerRun,
  WorkerRunInput,
  WorkerRunQuery,
  WorkerSettings,
  WorkerSettingsInput,
  WorkerStartInput,
  WorkerStartWorkspace,
  WorkerStateQuery,
  WorkerStateSnapshot,
  WorkerStatus,
  WorkerType,
  WorkerWorkspace,
  WorkerSharedProcessEngine,
  WorkerSharedProcessSnapshot,
  WorkerSharedProcessStopInput,
  WorkerSharedProcessStopResult,
  WorkerSharedProcessStatus,
} from "./shared/index.js";
import { WorkerFailure } from "./shared/index.js";
import { WORKER_SHARED_PROCESS_LABELS } from "../shared/contracts.js";
import { WORKER_TASK_ROLES } from "../shared/task-roles.js";
import type { WorkerTaskRole } from "../shared/task-roles.js";
import { TaskLedger, TaskLedgerError } from "./task-ledger.js";
import {
  codexNpmPackageRoot,
  codexManagedEnvironment,
  describeCodexPackage,
} from "../../../shared/codex-native-package.js";
import {
  REPORT_FIELDS,
  TaskDispatcher,
  clipReport,
  finalAgyTaskOutput,
  parseTaskReport,
  nextReportStart,
  scopeOf as taskScopeOf,
} from "./task-dispatch.js";
import type {
  TaskActiveWrite,
  TaskDispatcherOptions,
  TaskStartBinding,
  TaskStartSpec,
} from "./task-dispatch.js";
import type {
  WorkerTaskAck,
  WorkerTaskCompactReceipt,
  WorkerTaskCompactResult,
  WorkerTaskDetail,
  WorkerTaskPage,
  WorkerTaskPanelQuery,
  WorkerTaskResultQuery,
  WorkerTaskResultSummary,
  WorkerTaskScope,
  WorkerTaskSnapshot,
  WorkerTaskSnapshotQuery,
  WorkerTaskSubmitItem,
  WorkerTaskSubmitInput,
  WorkerTaskSubmitResult,
  WorkerTaskSummary,
  WorkerTaskUpdateInput,
  WorkerTaskUpdateResponse,
  WorkerTaskUpdateResult,
} from "../shared/tasks.js";
import type { WorkerTaskPanelFilter } from "./tasks.js";
import {
  agyEffortConflict,
  agyIsClaudeModel,
  agyIsGeminiModel,
} from "../shared/agy.js";
import type { AgyQuotaGroupKind } from "../shared/agy.js";

const STATUSES: WorkerStatus[] = [
  "queued",
  "starting",
  "running",
  "stopping",
  "completed",
  "failed",
  "cancelled",
  "interrupted",
  "unknown",
];
const OCCUPYING: WorkerStatus[] = ["starting", "running", "stopping", "unknown"];
const ACTIVE_REFERENCES: WorkerStatus[] = ["queued", ...OCCUPYING];

/**
 * Short built-in guidance prepended to a new role worker's prompt. Each entry states the role's
 * responsibility and the evidence it must report; the parent session already owns planning and
 * design, so the guidance never restates a task plan. A start without a role and every resume
 * keep the caller's prompt exactly as supplied.
 */
const TASK_ROLE_PROMPTS: Record<WorkerTaskRole, string> = {
  development:
    "角色：开发。职责：实现改动并自测。证据：改动文件、关键行、测试命令和结果。",
  testing:
    "角色：测试。职责：编写并运行验证。覆盖验收条件。证据：测试命令、结果和覆盖项。",
  ui_design:
    "角色：UI 设计。职责：完成界面布局、视觉样式和交互设计。证据：改动文件、界面位置和验证方式。",
  plan_research:
    "角色：方案调研。职责：调研现状和可选方案。比较取舍。证据：事实来源、选项对比和建议。",
  plan_review:
    "角色：方案审核。职责：只读审核主代理已有的整体方案。证据：问题位置、原因和可执行建议。",
  code_review:
    "角色：代码审核。职责：审查已完成代码和测试。先报高风险问题。证据：文件和行号、风险及依据。",
};

/** Shared closing line for every role prompt so acceptance evidence stays uniform. */
const TASK_ROLE_REPORT =
  "最终回复首个非空行不加 Markdown，严格按“结论 … | 验证 … | 证据 …”短写（未实测写未验证，证据写短相对路径或无）；正文按需补充验收所需信息。";

/** Tool activity must survive the progress-save throttle so reminders see the active tool. */
const TOOL_PROGRESS_PHASES = new Set([
  "tool_execution_start",
  "tool_execution_end",
  "tool_call",
  "tool_call_update",
  "tool_result",
  "item.started",
  "item.completed",
  "step_update",
]);

const TERMINAL: WorkerStatus[] = [
  "completed",
  "failed",
  "cancelled",
  "interrupted",
];
const MAX_WAIT_MS = 25_000;
/** Node's `setTimeout` clamps delays above 2^31 - 1 ms (~24.85 days) to 1 ms. */
const MAX_TIMEOUT_MS = 2_147_483_647;

type RegisteredOwner = { owner: WorkerOwner; token: string };
/** One guarded shared ACP process generation, identified without any host/database schema. */
type AcpGeneration = {
  id: string;
  directory: string;
};

/** Identity of the shared Magpie app-server: one CODEX_HOME plus the validated argv overrides. */
type CodexMagpieProfile = { home: string; extraArgs: string };

type NativeSelection = {
  model: string | null;
  provider: string | null;
  effort: string | null;
};

type ImmediateTaskUpdate = WorkerTaskUpdateInput & {
  action: Exclude<WorkerTaskUpdateInput["action"], "retry">;
};

type TaskMessageDelivery = {
  taskId: string;
  runId?: string;
  queued: boolean;
  engine?: WorkerType;
  delivery?: string;
};

type TaskSelectorSkip = {
  taskId: string;
  queued: false;
  skipped: true;
  reason: string;
};

type TaskMessageReceipt = TaskMessageDelivery | TaskSelectorSkip;

type TaskFollowUpOutcome =
  | {
      taskId: string;
      sourceTaskId: string;
      version: number;
      status: string;
      created: boolean;
      followUpId: string;
    }
  | { taskId: string; sourceTaskId: string; skipped: true; reason: string };

type RunHandle = {
  steer?: AcpSessionHandle["steer"];
  runId: string;
  workerId: string;
  ownerId: string;
  requestStop: (reason?: "cancelled" | "timeout") => void;
  ended: Promise<void>;
  resolveEnded: () => void;
  finalized: boolean;
  holdNotification: boolean;
  stopRequested: boolean;
  progress: ProgressTracker;
  expectedSessionId: string | null;
  expectedAction: "new" | "resume" | null;
  lastProgressSave: number;
  stopTimer?: NodeJS.Timeout;
};

type HeldWriteScope = {
  runId: string;
  parentSessionId: string;
  targetProjectId: string;
  targetProjectRoot: string;
  paths: string[];
};

export type WorkerServiceOptions = {
  dataDirectory: string;
  environment?: NodeJS.ProcessEnv;
  /** Tests may inject fixture executables in place of PATH lookup. */
  executablePaths?: Partial<Record<WorkerType | "agy-acp", string>>;
  /** Tests inject a source guardian invocation; production uses compiled guardian.mjs. */
  guardianCommand?: string[];
  now?: () => number;
  /** Test/diagnostic hook mirroring IPC events; never exposes tokens. */
  onEvent?: (event: unknown) => void;
  /** Optional override for background AGY quota polling interval (defaults to 5 minutes). */
  agyQuotaPollIntervalMs?: number;
  /** Tests may isolate the GeminiDock OS lock directory; production uses DARWIN_USER_TEMP_DIR. */
  geminidockLockDirectory?: string;
};

/** Typed execution service shared by MCP, protected UI REST, and host IPC. */
export class WorkerService {
  readonly store: WorkerStore;
  readonly workspace: WorkspaceManager;
  /** Task graph runtime shared by the MCP task tools and the UI panel. */
  private readonly taskLedger: TaskLedger;
  private readonly tasks: TaskDispatcher;
  mailPort?: number;
  private readonly mailTokens = new Map<string, string>();
  private readonly environment: NodeJS.ProcessEnv;
  private readonly now: () => number;
  private readonly owners = new Map<string, RegisteredOwner>();
  private readonly tokens = new Map<string, string>();
  private readonly handles = new Map<string, RunHandle>();
  private readonly prompts = new Map<string, string>();
  private readonly pendingAdmissions = new Set<string>();
  private agyAcpProcess: LazyAcpProcess | null = null;
  /** One dedicated Codex app-server shared by every `codex-magpie` run in this service. */
  private codexMagpieProcess: LazyProcess<CodexMagpieProcess> | null = null;
  private codexMagpieBlocked: AcpTransportError | null = null;
  /** Native app-server PID retained when a failed handshake could not confirm group exit. */
  private codexMagpieBlockedPid: number | null = null;
  /** Profile of the live or starting shared app-server; null before the first launch. */
  private codexMagpieProfile: CodexMagpieProfile | null = null;
  private readonly acpGenerations = new WeakMap<AcpConnection, AcpGeneration>();
  private readonly codexMagpieGenerations = new WeakMap<
    CodexMagpieProcess,
    AcpGeneration
  >();
  private agyAcpBlocked: AcpTransportError | null = null;
  /** Native ACP PID retained when a failed handshake could not confirm group exit. */
  private agyAcpBlockedPid: number | null = null;
  /**
   * Effective idle window for every shared native process (agy ACP, Codex Magpie). A saved value wins;
   * absent it, this starts at the environment/default fallback and is never persisted implicitly.
   */
  private acpIdleTimeoutSeconds: number;
  private readonly reminderTimer: NodeJS.Timeout;
  private readonly retentionTimer: NodeJS.Timeout;
  private cooldownTimer: NodeJS.Timeout | null = null;
  private nativeRetentionTimer: NodeJS.Timeout | null = null;
  private nativeRetentionSweep: Promise<void> | null = null;
  private agyQuotaTimer: NodeJS.Timeout | null = null;
  private agyQuotaAbort: AbortController | null = null;
  private agyQuotaFetch: Promise<AgyQuotaSnapshot> | null = null;
  /** Last successful `agy models` directory, reused for a minute from that successful read. */
  private agyCatalogCache: { catalog: AgyModelCatalog; expiresAt: number } | null = null;
  private agyQuotaState: AgyQuotaSnapshot = {
    status: "loading",
    groups: [],
    updatedAt: null,
    error: null,
  };
  /** What the latest `/usage` read knows about each pool; unknown until it reports the group. */
  private agyPoolStatuses: Record<AgyQuotaGroupKind, AgyPoolStatus> = {
    gemini: "unknown",
    "claude-gpt": "unknown",
  };
  private dispatching = false;
  private dispatchRerun = false;
  private readonly geminidockEnabled: boolean;
  private readonly geminidockExecutable: string | null;
  /** Explicit reason kept when GeminiDock was requested but its executable is invalid. */
  private readonly geminidockStartupError: WorkerFailure | null;
  private geminidockLockDirectoryValue: string | null = null;
  /** Open lock-file descriptors acquired for runs that have not yet handed them to a guardian. */
  private readonly geminidockLocks = new Map<string, number>();
  /** Slot indexes held for locally tracked GeminiDock runs; keeps unknown runs from double-counting. */
  private readonly geminidockRunSlots = new Map<string, number>();
  private geminidockRetryTimer: NodeJS.Timeout | null = null;
  private closing = false;
  private recovering = false;
  private storeClosed = false;

  constructor(private readonly options: WorkerServiceOptions) {
    this.environment = options.environment ?? process.env;
    // Strict capability: when requested, resolve the executable once. An invalid executable
    // disables only GeminiDock so unrelated engines keep working; its explicit error is reported
    // by GeminiDock starts, resumes, and config saves instead of falling back to another engine.
    let geminidockExecutable: string | null = null;
    let geminidockStartupError: WorkerFailure | null = null;
    if (this.environment.CLOUDCLI_ENABLE_GEMINIDOCK_WORKER === "true") {
      try {
        geminidockExecutable = resolveGeminiDockExecutable(this.environment);
      } catch (error) {
        geminidockStartupError =
          error instanceof WorkerFailure
            ? error
            : new WorkerFailure(
                "GEMINIDOCK_EXECUTABLE_INVALID",
                error instanceof Error ? error.message : String(error),
              );
      }
    }
    this.geminidockExecutable = geminidockExecutable;
    this.geminidockStartupError = geminidockStartupError;
    this.geminidockEnabled = geminidockExecutable !== null;
    this.acpIdleTimeoutSeconds = acpIdleTimeoutSecondsFromEnvironment(
      this.environment,
    );
    this.store = new WorkerStore(options.dataDirectory, {
      acpIdleTimeoutSeconds: this.acpIdleTimeoutSeconds,
      geminidockEnabled: this.geminidockEnabled,
    });
    // Complete the schema-2 migration before workers read settings; a saved UI value wins over
    // the environment fallback from this point on.
    this.acpIdleTimeoutSeconds =
      this.store.settings().acpIdleTimeoutSeconds;
    this.workspace = new WorkspaceManager(options.dataDirectory);
    this.now = options.now ?? Date.now;
    // The ledger lives in the same SQLite database as workers/runs; the dispatcher only turns
    // ledger decisions into Worker admissions and never writes task state itself.
    this.taskLedger = new TaskLedger(this.store, { now: this.now });
    const dispatcherOptions: TaskDispatcherOptions = {
      ledger: this.taskLedger,
      now: this.now,
      ownerFor: (scope) => this.taskOwner(scope),
      workerFor: (workerId) => this.store.worker(workerId),
      // The owner scope stays on the source project; this callback only resolves the checkout
      // the run executes in, so a target project can never borrow the owner's identity.
      projectPath: (owner, workspace) => this.resolveProjectPath(owner, workspace),
      // Occupying runs are the existing record of who is writing where; a verification run
      // consults it at admission so it never stamps an input a live writer is changing.
      activeWrites: () => {
        const writes: TaskActiveWrite[] = [];
        for (const run of this.store.occupyingRuns()) {
          const worker = this.store.worker(run.workerId);
          if (!worker || worker.type === "dsh") continue;
          writes.push({
            runId: run.id,
            projectId: worker.projectId,
            cwd: worker.cwd,
            paths: this.tasks.writeScope(worker),
          });
        }
        return writes;
      },
      start: (owner, spec) => this.startTaskRun(owner, spec),
      blocked: (owner, task) => {
        const gate =
          task.gate && !task.gate.resolution ? task.gate : null;
        const gatePending =
          Boolean(gate) ||
          Boolean(task.runtimeReason?.startsWith("TASK_GATE_PENDING"));
        const event: WorkerNotification = {
          id: randomUUID(), ownerId: owner.id, workerId: task.workerId ?? "", runId: task.runId ?? "",
          projectId: task.projectId, parentSessionId: task.parentSessionId, taskName: task.taskName,
          taskId: task.taskId, version: task.version, status: "blocked",
          reason: task.runtimeReason!, delivery: "pending", batchId: null,
          createdAt: new Date(this.now()).toISOString(),
          summary: gatePending
            ? "决策关卡未解决，先用 worker_task_update action=resolve 回答后才会启动"
            : task.runId ? "已排队，检查依赖产物，修正后补交 handoff"
            : "未启动。检查产物，必要时准备包含全部提交的集成基线后 worker_task_update retry，runId=null，可指定 baseRef",
          ...(task.next ? { next: task.next } : {}),
          ...(gate
            ? { question: gate }
            : task.question
              ? { question: task.question }
              : {}),
        };
        this.store.saveNotification(event);
        this.emitNotification(event);
      },
      cancel: (runId, reason) => this.cancelTaskRun(runId, reason),
      dispatch: () => void this.dispatch(),
    };
    this.tasks = new TaskDispatcher(dispatcherOptions);
    // Pi and AGY own lazy ACP processes; Codex Magpie owns a lazy app-server. None spawn here.
    this.reminderTimer = setInterval(() => this.checkReminders(), 1000);
    this.reminderTimer.unref?.();
    this.retentionTimer = setInterval(() => this.pruneHistory(), 60_000);
    this.retentionTimer.unref?.();
    this.scheduleAgyWake();
  }

  //------------------ OWNERS AND SETTINGS ----------------

  registerOwner(owner: WorkerOwner, token: string): WorkerOwner {
    if (!owner || typeof owner !== "object")
      throw new WorkerFailure("INVALID_OWNER", "owner 必须为对象");
    for (const key of [
      "id",
      "parentSessionId",
      "projectId",
      "projectPath",
      "appServerInstanceId",
    ] as const) {
      if (typeof owner[key] !== "string" || !owner[key].trim())
        throw new WorkerFailure("INVALID_OWNER", "owner." + key + " 不能为空");
    }
    if (typeof token !== "string" || !token.trim())
      throw new WorkerFailure("INVALID_TOKEN", "owner token 不能为空");
    if (owner.userId !== null && !["string", "number"].includes(typeof owner.userId))
      throw new WorkerFailure("INVALID_OWNER", "owner.userId 必须是字符串、数字或 null");
    if (this.tokens.has(token) && this.tokens.get(token) !== owner.id)
      throw new WorkerFailure("TOKEN_CONFLICT", "owner token 已被占用");
    // Copy only contract fields so a stray token in the owner object is never persisted.
    const stored: WorkerOwner = {
      id: owner.id,
      parentSessionId: owner.parentSessionId,
      projectId: owner.projectId,
      projectPath: owner.projectPath,
      userId: owner.userId,
      appServerInstanceId: owner.appServerInstanceId,
      paused: Boolean(owner.paused),
      pausedReason: owner.pausedReason ?? undefined,
    };
    const previous = this.owners.get(stored.id);
    if (previous) this.tokens.delete(previous.token);
    this.owners.set(stored.id, { owner: stored, token });
    this.tokens.set(token, stored.id);
    this.store.saveOwner(stored);
    if (stored.paused) this.holdPendingNotifications(stored.id);
    // A new owner generation takes over waiting tasks of the same session/project.
    void this.tasks.pumpOwner(stored);
    return stored;
  }

  ownerForToken(token: string | undefined): WorkerOwner | null {
    if (!token) return null;
    const id = this.tokens.get(token);
    return id ? this.owners.get(id)?.owner ?? null : null;
  }

  owner(ownerId: string): WorkerOwner | null {
    return this.owners.get(ownerId)?.owner ?? null;
  }

  settings(): WorkerSettings {
    return this.store.settings();
  }

  /** Startup capability for GeminiDock; safe for MCP handshakes without projecting all settings. */
  geminidockAvailable(): boolean {
    return this.geminidockEnabled;
  }

  /** Current native PIDs of the two fixed shared engines; reads only, never spawns. */
  sharedProcesses(): WorkerSharedProcessSnapshot {
    return {
      processes: [
        this.sharedProcessStatus("agy-acp"),
        this.sharedProcessStatus("codex-magpie"),
      ],
    };
  }

  /**
   * Stops one shared engine after the caller's expected native PID still matches. Detaching is
   * synchronous; success requires guardian group-exit evidence. The sibling slot and queued
   * runs are untouched, and a confirmed stop leaves the slot ready to lazily spawn again.
   */
  async stopSharedProcess(
    input: WorkerSharedProcessStopInput,
  ): Promise<WorkerSharedProcessStopResult> {
    const engine = input?.engine;
    if (engine !== "agy-acp" && engine !== "codex-magpie")
      throw new WorkerFailure("INVALID_INPUT", "engine 必须是 agy-acp 或 codex-magpie");
    const pid = input.pid;
    if (!Number.isSafeInteger(pid) || pid <= 0)
      throw new WorkerFailure("INVALID_INPUT", "pid 必须是正整数");
    const current = this.sharedProcessStatus(engine);
    // A repeat or late click can arrive while this exact PID is already draining. That is not a
    // PID change: report the stop state so the UI never claims another process replaced it.
    if (
      current.pid === pid &&
      (current.state === "stopping" || current.state === "unconfirmed")
    ) {
      const detail =
        current.state === "stopping"
          ? "正在停止，尚未确认退出"
          : "退出未确认" + (current.error ? "：" + current.error : "");
      throw new WorkerFailure(
        "STOP_UNCONFIRMED",
        `${current.label}（PID ${pid}）${detail}`,
      );
    }
    if (
      current.pid !== pid ||
      (current.state !== "running" && current.state !== "starting")
    )
      throw new WorkerFailure(
        "STALE_PID",
        current.pid === null
          ? current.state === "running"
            ? `${current.label} 尚未报告原生 PID，未执行停止`
            : `${current.label} 已不再运行，未执行停止`
          : `${current.label} 的 PID 已变化（当前 ${current.pid}），未执行停止`,
      );
    const slot =
      engine === "agy-acp" ? this.agyAcpProcess : this.codexMagpieProcess;
    if (!slot)
      throw new WorkerFailure("STALE_PID", `${current.label} 已不再运行，未执行停止`);
    const result = await slot.stopExpectedPid(pid);
    if (!result.matched)
      throw new WorkerFailure("STALE_PID", `${current.label} 已不再运行，未执行停止`);
    if (!result.confirmed)
      throw new WorkerFailure(
        "STOP_UNCONFIRMED",
        `${current.label} 进程组尚未确认退出`,
      );
    return {
      engine,
      pid,
      stopped: true,
      process: this.sharedProcessStatus(engine),
    };
  }

  private sharedProcessStatus(
    engine: WorkerSharedProcessEngine,
  ): WorkerSharedProcessStatus {
    const label = WORKER_SHARED_PROCESS_LABELS[engine];
    const blocked =
      engine === "agy-acp" ? this.agyAcpBlocked : this.codexMagpieBlocked;
    if (blocked)
      return {
        engine,
        label,
        state: "unconfirmed",
        pid:
          engine === "agy-acp"
            ? this.agyAcpBlockedPid
            : this.codexMagpieBlockedPid,
        error: blocked.message,
      };
    const slot =
      engine === "agy-acp" ? this.agyAcpProcess : this.codexMagpieProcess;
    const status = slot?.status ?? { state: "stopped", pid: null, error: null };
    return { engine, label, ...status };
  }

  /** Reads the Pi agent home's configured models without starting the native CLI. */
  async piCatalog(): Promise<PiModelCatalog> {
    const environment = this.guardianEnvironment(this.environment);
    const { home } = nativeHome("pi", this.options.dataDirectory, environment);
    return readPiCatalog(home);
  }

  /**
   * Reads the local Antigravity CLI's model directory. `agy models` is network-backed, so the
   * settings page only calls this route when an agy config exists; the executable is resolved
   * exactly like a Worker run's and inherits the same stripped environment. Only a successful
   * read is cached, for one minute from its completion; failures are never cached and retry at once.
   */
  async agyCatalog(): Promise<AgyModelCatalog> {
    if (this.agyCatalogCache && this.now() < this.agyCatalogCache.expiresAt) {
      return this.agyCatalogCache.catalog;
    }
    const environment = this.guardianEnvironment(this.environment);
    const catalog = await readAgyCatalog(
      this.executable("agy", environment),
      environment,
    );
    this.agyCatalogCache = { catalog, expiresAt: this.now() + 60_000 };
    return catalog;
  }

  /**
   * Returns the latest AGY account remaining quota. If a refresh is already in flight, awaits
   * that same result even when an older cache exists so overlapping polls never serve stale data.
   */
  async agyQuota(): Promise<AgyQuotaSnapshot> {
    if (this.agyQuotaFetch) return this.agyQuotaFetch;
    if (this.agyQuotaState.status === "loading") return this.refreshAgyQuota();
    return this.agyQuotaState;
  }

  /**
   * Immediately executes `agy -p /usage --output-format json` (joining any already in-flight run),
   * replaces the cached snapshot wholesale, and returns only display-needed quota fields or a safe error.
   */
  refreshAgyQuota(): Promise<AgyQuotaSnapshot> {
    if (this.closing || this.storeClosed) {
      return Promise.resolve(this.agyQuotaState);
    }
    if (this.agyQuotaFetch) return this.agyQuotaFetch;
    const abort = new AbortController();
    this.agyQuotaAbort = abort;
    const task: Promise<AgyQuotaSnapshot> = (async (): Promise<AgyQuotaSnapshot> => {
      try {
        const environment = this.guardianEnvironment(this.environment);
        const parsed = await readAgyQuota(
          this.executable("agy", environment),
          environment,
          { signal: abort.signal },
        );
        const now = this.now();
        this.agyQuotaState = {
          status: "ready",
          groups: parsed.groups,
          updatedAt: new Date(now).toISOString(),
          error: null,
        };
        this.agyPoolStatuses = agyPoolStatuses(parsed);
        // Each pool cools down independently; a pool with no exhausted window keeps starting.
        if (!this.closing && !this.storeClosed) {
          applyAgyQuota(this.store, parsed, this.agyPoolStatuses, now);
          // A read that released a pool must hand its queue to dispatch, even while another
          // pool keeps a later deadline: start decisions are made per run's own pool.
          this.scheduleAgyWake();
          void this.dispatch();
        }
      } catch (error) {
        this.agyQuotaState = {
          status: "error",
          groups: this.agyQuotaState.groups,
          updatedAt: this.agyQuotaState.updatedAt,
          error:
            error instanceof WorkerFailure
              ? error.message
              : "agy 额度查询失败",
        };
      }
      return this.agyQuotaState;
    })().finally(() => {
      this.agyQuotaAbort = null;
      this.agyQuotaFetch = null;
    });
    this.agyQuotaFetch = task;
    return task;
  }

  updateSettings(input: WorkerSettingsInput): WorkerSettings {
    if (!input || typeof input !== "object")
      throw new WorkerFailure("INVALID_SETTINGS", "设置请求体无效");
    if (
      input.acpIdleTimeoutSeconds !== undefined &&
      !validAcpIdleTimeoutSeconds(input.acpIdleTimeoutSeconds)
    )
      throw new WorkerFailure(
        "INVALID_SETTINGS",
        "acpIdleTimeoutSeconds 必须是 1 到 2147483 之间的整数秒",
      );
    const canonical =
      "configs" in input || "defaultConfigId" in input;
    return canonical
      ? this.updateCanonicalSettings(input as WorkerSettingsUpdate)
      : this.updateLegacySettings(input as WorkerLegacySettingsInput);
  }

  /** Replaces the full canonical config list atomically; legacy maps are never persisted. */
  private updateCanonicalSettings(input: WorkerSettingsUpdate): WorkerSettings {
    if (!Array.isArray(input.configs) || !input.configs.length)
      throw new WorkerFailure("INVALID_SETTINGS", "configs 必须是非空数组");
    if (
      input.retentionDays !== undefined &&
      (!Number.isSafeInteger(input.retentionDays) || input.retentionDays < 1)
    )
      throw new WorkerFailure("INVALID_SETTINGS", "retentionDays 必须是正整数");
    const current = this.store.settingsRecord();
    const previousById = new Map(
      current.configs.map((config) => [config.id, config]),
    );
    const incoming = input.configs.map((value) =>
      this.normalizeConfig(value, previousById),
    );
    if (incoming.filter((config) => config.type === "geminidock").length > 1)
      throw new WorkerFailure(
        "INVALID_SETTINGS",
        "只能保留一个 geminidock 配置",
      );
    // When the GeminiDock capability is off its configs are hidden from the client. Keep the
    // stored rows (and their original relative order) instead of dropping them on a settings save.
    let configs = incoming;
    if (!this.geminidockEnabled) {
      configs = [...incoming];
      for (let index = 0; index < current.configs.length; index++) {
        const hidden = current.configs[index]!;
        if (hidden.type !== "geminidock") continue;
        configs.splice(Math.min(index, configs.length), 0, hidden);
      }
    }
    const seen = new Set<string>();
    for (const config of configs) {
      if (seen.has(config.id))
        throw new WorkerFailure("INVALID_SETTINGS", "configs 的 id 不能重复");
      seen.add(config.id);
    }
    const defaultConfigId = clean(input.defaultConfigId);
    // The submitted default must name a visible enabled config; hidden GeminiDock configs are
    // not selectable while the capability is off.
    const defaultCandidates = this.geminidockEnabled ? configs : incoming;
    const defaultConfig = defaultCandidates.find(
      (config) => config.id === defaultConfigId,
    );
    if (!defaultConfigId || !defaultConfig)
      throw new WorkerFailure("INVALID_SETTINGS", "defaultConfigId 必须引用已存在的配置");
    if (!defaultConfig.enabled)
      throw new WorkerFailure("INVALID_SETTINGS", "defaultConfigId 必须指向已启用的配置");
    if (!defaultCandidates.some((config) => config.enabled))
      throw new WorkerFailure("INVALID_SETTINGS", "至少需要一个已启用的配置");
    this.assertConfigReferences(current.configs, configs);
    // A saved GeminiDock default stays authoritative while its config is hidden; the projection
    // falls back to a visible default and re-exposes the saved one when the capability returns.
    const projectedDefaultConfigId = projectSettings(
      current,
      this.acpIdleTimeoutSeconds,
      { geminidockEnabled: this.geminidockEnabled },
    ).defaultConfigId;
    const preserveHiddenDefault =
      !this.geminidockEnabled &&
      defaultConfigId === projectedDefaultConfigId &&
      current.configs.some(
        (config) =>
          config.id === current.defaultConfigId &&
          config.type === "geminidock" &&
          config.enabled,
      );
    const blockedProjectIds =
      input.blockedProjectIds === undefined
        ? current.blockedProjectIds
        : normalizeBlockedProjectIds(input.blockedProjectIds);
    if (!blockedProjectIds)
      throw new WorkerFailure(
        "INVALID_SETTINGS",
        "blockedProjectIds 必须是项目 ID 字符串数组",
      );
    const codexMagpieExtraArgs =
      input.codexMagpieExtraArgs === undefined
        ? current.codexMagpieExtraArgs
        : normalizeCodexMagpieExtraArgs(input.codexMagpieExtraArgs) || undefined;
    const record: WorkerSettingsRecord = {
      schemaVersion: 2,
      configs,
      defaultConfigId: preserveHiddenDefault
        ? current.defaultConfigId
        : defaultConfigId,
      retentionDays: input.retentionDays ?? current.retentionDays,
      blockedProjectIds,
      softReminderSeconds: current.softReminderSeconds,
      softReminderSteps: current.softReminderSteps,
      acpIdleTimeoutSeconds:
        input.acpIdleTimeoutSeconds ?? current.acpIdleTimeoutSeconds,
      codexMagpieExtraArgs,
    };
    this.store.saveSettings(record);
    if (input.acpIdleTimeoutSeconds !== undefined)
      this.applyAcpIdleTimeoutSeconds(input.acpIdleTimeoutSeconds);
    this.pruneHistory();
    void this.dispatch();
    return projectSettings(record, this.acpIdleTimeoutSeconds, {
      geminidockEnabled: this.geminidockEnabled,
    });
  }

  /**
   * Maps the legacy full-map update onto the fixed initial config ids. Renamed initial configs
   * keep their id and stay editable; a missing initial config rejects the update instead of
   * silently creating a replacement.
   */
  private updateLegacySettings(input: WorkerLegacySettingsInput): WorkerSettings {
    const pi = input.concurrency?.pi;
    const codexConcurrency = input.concurrency?.codex;
    if (!Number.isSafeInteger(pi) || (pi as number) < 1)
      throw new WorkerFailure(
        "INVALID_SETTINGS",
        "concurrency.pi 必须是正整数",
      );
    if (
      codexConcurrency !== undefined &&
      (!Number.isSafeInteger(codexConcurrency) || codexConcurrency < 1)
    )
      throw new WorkerFailure(
        "INVALID_SETTINGS",
        "concurrency.codex 必须是正整数",
      );
    if (
      input.defaultWorkerType !== undefined &&
      !LEGACY_WORKER_TYPES.includes(input.defaultWorkerType)
    )
      throw new WorkerFailure(
        "INVALID_SETTINGS",
        "defaultWorkerType 必须是 pi 或 codex",
      );
    if (
      input.retentionDays !== undefined &&
      (!Number.isSafeInteger(input.retentionDays) || input.retentionDays < 1)
    )
      throw new WorkerFailure("INVALID_SETTINGS", "retentionDays 必须是正整数");
    if (input.enabled !== undefined) {
      const value = input.enabled;
      if (!value || typeof value !== "object" || Array.isArray(value))
        throw new WorkerFailure("INVALID_SETTINGS", "enabled 必须包含 pi、codex 的布尔值");
      if (LEGACY_WORKER_TYPES.some((type) => typeof value[type] !== "boolean"))
        throw new WorkerFailure("INVALID_SETTINGS", "enabled 必须包含 pi、codex 的布尔值");
    }
    if (input.roles !== undefined) {
      const value = input.roles;
      if (!value || typeof value !== "object" || Array.isArray(value))
        throw new WorkerFailure("INVALID_SETTINGS", "roles 必须包含 pi、codex 的 role 数组");
      for (const type of LEGACY_WORKER_TYPES) {
        const entries = value[type];
        if (
          !Array.isArray(entries) ||
          entries.some(
            (role) =>
              typeof role !== "string" ||
              !WORKER_TASK_ROLES.some((item) => item.value === role),
          )
        )
          throw new WorkerFailure("INVALID_SETTINGS", "roles 必须包含 pi、codex 的 role 数组");
      }
    }
    const current = this.store.settingsRecord();
    const configs = current.configs.map((config): WorkerConfig => {
      const copy: WorkerConfig = {
        id: config.id,
        name: config.name,
        type: config.type,
        enabled: config.enabled,
        roles: [...config.roles],
        concurrency: config.concurrency,
        hardTimeoutSeconds: config.hardTimeoutSeconds,
        model: config.model,
        effort: config.effort,
      };
      if (config.codex)
        copy.codex = {
          modelProvider: config.codex.modelProvider,
          env: { ...config.codex.env },
          legacyExtraArgs: [...config.codex.legacyExtraArgs],
        };
      if (config.agy)
        copy.agy = { fallbackModel: config.agy.fallbackModel };
      return copy;
    });
    const byId = new Map(configs.map((config) => [config.id, config]));
    const initial = (type: SupportedWorkerType): WorkerConfig => {
      const config = byId.get(INITIAL_CONFIG_IDS[type]);
      if (!config)
        throw new WorkerFailure(
          "INVALID_SETTINGS",
          "初始配置 " + INITIAL_CONFIG_IDS[type] + " 已不存在，旧版设置无法更新",
        );
      return config;
    };
    initial("pi").concurrency = pi as number;
    if (codexConcurrency !== undefined)
      initial("codex").concurrency = codexConcurrency;
    if (input.enabled)
      for (const type of LEGACY_WORKER_TYPES)
        initial(type).enabled = input.enabled[type];
    if (input.roles)
      for (const type of LEGACY_WORKER_TYPES)
        initial(type).roles = [...input.roles[type]];
    if (input.defaults !== undefined) {
      const currentCodex: WorkerDefaults["codex"] = {
        model: initial("codex").model,
        effort: initial("codex").effort,
      };
      const defaults = this.validateDefaults(input.defaults, currentCodex);
      for (const type of LEGACY_WORKER_TYPES) {
        if (type === "codex" && input.defaults.codex === undefined) continue;
        initial(type).model = defaults[type].model;
        initial(type).effort = defaults[type].effort;
      }
    }
    if (input.codex !== undefined) {
      const value = input.codex;
      if (!value || typeof value !== "object" || Array.isArray(value))
        throw new WorkerFailure("INVALID_SETTINGS", "codex 必须是配置对象");
      const env = value.env;
      if (!env || typeof env !== "object" || Array.isArray(env))
        throw new WorkerFailure("INVALID_SETTINGS", "codex.env 必须是字符串映射");
      const normalizedEnv: Record<string, string> = {};
      for (const [key, item] of Object.entries(env))
        if (typeof item !== "string")
          throw new WorkerFailure("INVALID_SETTINGS", "codex.env 必须是字符串映射");
        else normalizedEnv[key] = item;
      const extraArgs = value.extraArgs;
      if (!Array.isArray(extraArgs) || extraArgs.some((item) => typeof item !== "string"))
        throw new WorkerFailure("INVALID_SETTINGS", "codex.extraArgs 必须是字符串数组");
      if (
        extraArgs.some(
          (item) =>
            item === "--cd" || item.startsWith("--cd=") || item.startsWith("-C"),
        )
      )
        throw new WorkerFailure(
          "INVALID_SETTINGS",
          "工作目录由任务工作区控制，额外参数不支持 -C/--cd",
        );
      // The legacy Codex block replaces the whole launch view: the service is re-extracted from
      // the new args and cleared when they no longer name one, and legacy Magpie / proxy-bypass
      // injections are stripped so the old settings API cannot write them back.
      const extracted = extractCodexLaunch([...extraArgs]);
      const codexTarget = initial("codex");
      codexTarget.codex = {
        modelProvider: extracted.modelProvider,
        env: normalizedEnv,
        legacyExtraArgs: extracted.legacyExtraArgs,
      };
      const sanitized = sanitizeNormalCodexConfig(codexTarget).config;
      codexTarget.model = sanitized.model;
      codexTarget.effort = sanitized.effort;
      codexTarget.codex = sanitized.codex;
    }
    const defaultConfigId =
      input.defaultWorkerType === undefined
        ? current.defaultConfigId
        : initial(input.defaultWorkerType).id;
    const defaultConfig = configs.find((config) => config.id === defaultConfigId);
    if (!defaultConfig || !defaultConfig.enabled)
      throw new WorkerFailure("INVALID_SETTINGS", "defaultWorkerType 必须为已启用的类型");
    if (!configs.some((config) => config.enabled))
      throw new WorkerFailure("INVALID_SETTINGS", "至少需要一个已启用的配置");
    const record: WorkerSettingsRecord = {
      schemaVersion: 2,
      configs,
      defaultConfigId,
      retentionDays: input.retentionDays ?? current.retentionDays,
      blockedProjectIds: current.blockedProjectIds,
      softReminderSeconds: current.softReminderSeconds,
      softReminderSteps: current.softReminderSteps,
      acpIdleTimeoutSeconds:
        input.acpIdleTimeoutSeconds ?? current.acpIdleTimeoutSeconds,
      codexMagpieExtraArgs: current.codexMagpieExtraArgs,
    };
    this.store.saveSettings(record);
    if (input.acpIdleTimeoutSeconds !== undefined)
      this.applyAcpIdleTimeoutSeconds(input.acpIdleTimeoutSeconds);
    this.pruneHistory();
    void this.dispatch();
    return projectSettings(record, this.acpIdleTimeoutSeconds, {
      geminidockEnabled: this.geminidockEnabled,
    });
  }

  /** Updates both shared-process idle windows without resetting either current idle start. */
  private applyAcpIdleTimeoutSeconds(seconds: number): void {
    this.acpIdleTimeoutSeconds = seconds;
    this.agyAcpProcess?.setIdleTimeoutMs(seconds * 1000);
    this.codexMagpieProcess?.setIdleTimeoutMs(seconds * 1000);
  }

  /** Validates one canonical config and normalizes its Codex launch view. */
  private normalizeConfig(
    value: unknown,
    previousById?: Map<string, WorkerConfig>,
  ): WorkerConfig {
    if (!value || typeof value !== "object" || Array.isArray(value))
      throw new WorkerFailure("INVALID_SETTINGS", "configs 的每一项必须是配置对象");
    const entry = value as Record<string, unknown>;
    const id = clean(entry.id as string | undefined);
    const name = clean(entry.name as string | undefined);
    if (!id) throw new WorkerFailure("INVALID_SETTINGS", "配置 id 不能为空");
    if (!name) throw new WorkerFailure("INVALID_SETTINGS", "配置 name 不能为空");
    const type = entry.type as SupportedWorkerType;
    if (!SUPPORTED_WORKER_TYPES.includes(type))
      throw new WorkerFailure(
        "INVALID_SETTINGS",
        "配置 type 必须是 pi、codex、codex-magpie、agy 或 geminidock；DSH 已停止支持",
      );
    if (typeof entry.enabled !== "boolean")
      throw new WorkerFailure("INVALID_SETTINGS", "配置 enabled 必须是布尔值");
    if (!Array.isArray(entry.roles) || entry.roles.some(
      (role) =>
        typeof role !== "string" ||
        !WORKER_TASK_ROLES.some((item) => item.value === role),
    ))
      throw new WorkerFailure("INVALID_SETTINGS", "配置 roles 必须是合法任务角色数组");
    if (!Number.isSafeInteger(entry.concurrency) || (entry.concurrency as number) < 1)
      throw new WorkerFailure("INVALID_SETTINGS", "配置 concurrency 必须是正整数");
    if (
      entry.hardTimeoutSeconds !== undefined &&
      entry.hardTimeoutSeconds !== null &&
      (!Number.isSafeInteger(entry.hardTimeoutSeconds) || (entry.hardTimeoutSeconds as number) < 1)
    )
      throw new WorkerFailure("INVALID_SETTINGS", "配置 hardTimeoutSeconds 必须是正整数或 null");
    if (entry.model !== undefined && entry.model !== null && typeof entry.model !== "string")
      throw new WorkerFailure("INVALID_SETTINGS", "配置 model 必须是字符串或 null");
    if (entry.effort !== undefined && entry.effort !== null && typeof entry.effort !== "string")
      throw new WorkerFailure("INVALID_SETTINGS", "配置 effort 必须是字符串或 null");
    const model = clean(entry.model as string | null | undefined);
    const effort = clean(entry.effort as string | null | undefined);
    const config: WorkerConfig = {
      id,
      name,
      type,
      enabled: entry.enabled,
      roles: [...(entry.roles as WorkerConfig["roles"])],
      concurrency: entry.concurrency as number,
      hardTimeoutSeconds: entry.hardTimeoutSeconds === undefined
        ? 600
        : entry.hardTimeoutSeconds as number | null,
      model,
      effort,
    };
    const before = previousById?.get(id);
    const preservesLegacyEffort =
      effort !== null &&
      before !== undefined &&
      before.type === type &&
      before.effort === effort;
    if (type === "pi" && effort && !(PI_THINKING_LEVELS as readonly string[]).includes(effort))
      throw new WorkerFailure(
        "INVALID_SETTINGS",
        "Pi 配置的 effort 必须是受支持的 thinking 级别",
      );
    const effortProblem = validateConfigEffort(type, model, effort, {
      allowLegacy: preservesLegacyEffort,
    });
    if (effortProblem)
      throw new WorkerFailure("INVALID_SETTINGS", effortProblem);
    if (type === "geminidock") {
      if (this.geminidockStartupError) throw this.geminidockStartupError;
      if (!this.geminidockEnabled)
        throw new WorkerFailure("WORKER_TYPE_DISABLED", "GeminiDock Worker 未启用");
      if (effort !== null)
        throw new WorkerFailure(
          "INVALID_SETTINGS",
          "geminidock 配置不支持 effort",
        );
      if (entry.codex !== undefined && entry.codex !== null)
        throw new WorkerFailure(
          "INVALID_SETTINGS",
          "geminidock 配置不能包含 codex 配置对象",
        );
      if (entry.agy !== undefined && entry.agy !== null)
        throw new WorkerFailure(
          "INVALID_SETTINGS",
          "geminidock 配置不能包含 agy 配置对象",
        );
      if (entry.provider !== undefined && entry.provider !== null)
        throw new WorkerFailure(
          "INVALID_SETTINGS",
          "geminidock 配置不支持 provider",
        );
      if (entry.apiKey !== undefined && entry.apiKey !== null)
        throw new WorkerFailure(
          "INVALID_SETTINGS",
          "geminidock 配置不支持 apiKey",
        );
      return config;
    }
    if (type === "codex") {
      if (!entry.codex || typeof entry.codex !== "object" || Array.isArray(entry.codex))
        throw new WorkerFailure("INVALID_SETTINGS", "Codex 配置必须包含 codex 对象");
      config.codex = this.normalizeCodexConfig(entry.codex as Record<string, unknown>);
      return sanitizeNormalCodexConfig(config).config;
    }
    if (type === "codex-magpie") {
      if (entry.codex !== undefined && entry.codex !== null)
        throw new WorkerFailure(
          "INVALID_SETTINGS",
          "codex-magpie 配置不能包含普通 codex 配置对象",
        );
    }
    if (type === "agy") {
      const agy = this.normalizeAgyConfig(entry.agy);
      if (agy.fallbackModel) {
        // The two rows are different model families on purpose: a Claude fallback only makes
        // sense behind a concrete Gemini choice, never behind another Claude or the runner
        // default, and both rows share the config's single effort.
        if (!agyIsGeminiModel(model))
          throw new WorkerFailure(
            "INVALID_SETTINGS",
            "agy 配置使用 Claude 备用时必须先选择一个具体的 Gemini 模型",
          );
        for (const id of [model, agy.fallbackModel]) {
          const conflict = agyEffortConflict(id, effort);
          if (conflict) throw new WorkerFailure("INVALID_SETTINGS", conflict);
        }
        config.agy = agy;
      }
    }
    return config;
  }

  /**
   * Reads the optional AGY fallback model. It must be a Claude id the ACP selection accepts, so
   * an unusable fallback is rejected at save time instead of silently narrowing the config to one
   * pool; an absent value keeps the single-model behaviour.
   */
  private normalizeAgyConfig(value: unknown): WorkerAgyConfig {
    if (value === undefined || value === null) return { fallbackModel: null };
    if (typeof value !== "object" || Array.isArray(value))
      throw new WorkerFailure("INVALID_SETTINGS", "agy 必须是配置对象");
    const record = value as Record<string, unknown>;
    if (
      record.fallbackModel !== undefined &&
      record.fallbackModel !== null &&
      typeof record.fallbackModel !== "string"
    )
      throw new WorkerFailure(
        "INVALID_SETTINGS",
        "agy.fallbackModel 必须是字符串或 null",
      );
    const fallbackModel = clean(record.fallbackModel as string | null | undefined);
    if (!fallbackModel) return { fallbackModel: null };
    if (!agyIsClaudeModel(fallbackModel))
      throw new WorkerFailure(
        "INVALID_SETTINGS",
        "agy 备用模型只能是 Claude 模型，Gemini 与 GPT 不在备用范围",
      );
    try {
      planAgyAcpConfig({ model: fallbackModel, effort: null });
    } catch (error) {
      throw new WorkerFailure(
        "INVALID_SETTINGS",
        error instanceof Error ? error.message : String(error),
      );
    }
    return { fallbackModel };
  }

  private normalizeCodexConfig(value: Record<string, unknown>): WorkerCodexConfig {
    const env = value.env;
    if (!env || typeof env !== "object" || Array.isArray(env))
      throw new WorkerFailure("INVALID_SETTINGS", "codex.env 必须是字符串映射");
    const normalizedEnv: Record<string, string> = {};
    for (const [key, item] of Object.entries(env))
      if (typeof item !== "string")
        throw new WorkerFailure("INVALID_SETTINGS", "codex.env 必须是字符串映射");
      else normalizedEnv[key] = item;
    const extraArgs = value.legacyExtraArgs;
    if (!Array.isArray(extraArgs) || extraArgs.some((item) => typeof item !== "string"))
      throw new WorkerFailure("INVALID_SETTINGS", "codex.legacyExtraArgs 必须是字符串数组");
    if (
      extraArgs.some(
        (item) =>
          item === "--cd" || item.startsWith("--cd=") || item.startsWith("-C"),
      )
    )
      throw new WorkerFailure(
        "INVALID_SETTINGS",
        "工作目录由任务工作区控制，额外参数不支持 -C/--cd",
      );
    if (
      value.modelProvider !== undefined &&
      value.modelProvider !== null &&
      typeof value.modelProvider !== "string"
    )
      throw new WorkerFailure("INVALID_SETTINGS", "codex.modelProvider 必须是字符串或 null");
    const extracted = extractCodexLaunch([...extraArgs]);
    return {
      modelProvider:
        clean(value.modelProvider as string | null | undefined) ??
        extracted.modelProvider,
      env: normalizedEnv,
      legacyExtraArgs: extracted.legacyExtraArgs,
    };
  }

  /**
   * Workers lock a config's engine and id against reuse; active runs block deletion. Terminal
   * history may outlive a deleted config because the worker keeps its name snapshot.
   */
  private assertConfigReferences(
    previous: WorkerConfig[],
    next: WorkerConfig[],
  ): void {
    const usage = this.store.configUsage();
    const previousById = new Map(previous.map((config) => [config.id, config]));
    const nextIds = new Set(next.map((config) => config.id));
    for (const config of next) {
      const before = previousById.get(config.id);
      if (!before && usage[config.id]?.referenced)
        throw new WorkerFailure(
          "INVALID_SETTINGS",
          "配置 id 已被历史记录引用，不能复用",
        );
      if (before && before.type !== config.type && usage[config.id]?.referenced)
        throw new WorkerFailure(
          "INVALID_SETTINGS",
          "已引用的配置不能修改执行引擎",
        );
    }
    for (const config of previous)
      if (!nextIds.has(config.id) && (usage[config.id]?.activeRuns ?? 0) > 0)
        throw new WorkerFailure(
          "INVALID_SETTINGS",
          "配置仍有活动运行，不能删除",
        );
  }

  /** Validates the legacy pi/codex defaults and normalizes blank strings to null. */
  private validateDefaults(
    value: NonNullable<WorkerLegacySettingsInput["defaults"]>,
    currentCodex: WorkerDefaults["codex"],
  ): Record<LegacyWorkerType, WorkerDefaults["codex"]> {
    if (!value || typeof value !== "object" || Array.isArray(value))
      throw new WorkerFailure(
        "INVALID_SETTINGS",
        "defaults 必须包含 pi 和 codex 配置对象",
      );
    const result = {} as Record<LegacyWorkerType, WorkerDefaults["codex"]>;
    for (const type of LEGACY_WORKER_TYPES) {
      if (type === "codex" && value.codex === undefined) {
        result.codex = currentCodex;
        continue;
      }
      const entry = value[type];
      if (!entry || typeof entry !== "object" || Array.isArray(entry))
        throw new WorkerFailure(
          "INVALID_SETTINGS",
          "defaults." + type + " 必须是配置对象",
        );
      const model = entry.model;
      const effort = entry.effort;
      if (model !== undefined && model !== null && typeof model !== "string")
        throw new WorkerFailure(
          "INVALID_SETTINGS",
          "defaults." + type + ".model 必须是字符串或 null",
        );
      if (effort !== undefined && effort !== null && typeof effort !== "string")
        throw new WorkerFailure(
          "INVALID_SETTINGS",
          "defaults." + type + ".effort 必须是字符串或 null",
        );
      const normalizedModel = clean(model);
      const normalizedEffort = clean(effort);
      if (
        type === "pi" &&
        normalizedEffort &&
        !(PI_THINKING_LEVELS as readonly string[]).includes(normalizedEffort)
      )
        throw new WorkerFailure(
          "INVALID_SETTINGS",
          "defaults.pi.effort 必须是受支持的 Pi thinking 级别",
        );
      result[type] = { model: normalizedModel, effort: normalizedEffort };
    }
    return result;
  }

  //------------------ START AND RESUME ----------------

  async start(
    ownerId: string,
    input: WorkerStartInput,
  ): Promise<{ worker: WorkerRecord; run: WorkerRun }> {
    return this.startInternal(ownerId, input, null);
  }

  /**
   * Shared admission for direct `worker_start` and task dispatch. A task admission binds the new
   * run to its ledger task version inside the same store transaction, so a task can never be
   * marked running without a real run or vice versa.
   */
  private async startInternal(
    ownerId: string,
    input: WorkerStartInput,
    binding: TaskStartBinding | null,
  ): Promise<{ worker: WorkerRecord; run: WorkerRun }> {
    const owner = this.requireOwner(ownerId);
    if (owner.paused)
      throw new WorkerFailure("OWNER_PAUSED", "owner 已暂停，不接受新任务");
    this.validateStart(input);
    const requestId = input.requestId.trim();
    const requestKey = this.requestKey(owner);
    const fingerprint = this.fingerprint("start", this.startFingerprint(input));
    const existing = this.store.request(requestKey, requestId);
    if (existing) {
      this.assertReplay(existing, "start", fingerprint);
      // The original admission already bound (or never bound) this run; only repair a binding
      // that is missing because the request predates the task ledger.
      if (binding)
        this.associateTaskRun(
          binding,
          existing.runId,
          existing.workerId,
          this.store.worker(existing.workerId)?.configId,
        );
      return this.resultOf(existing.workerId, existing.runId);
    }
    // Resolve mutable settings only after replay lookup: an omitted config must not reinterpret a
    // request whose original run already exists. The same fresh snapshot gates the project and
    // resolves config so an accepted request keeps its retry receipt after a later blacklist save.
    const settings = this.store.settings();
    this.assertProjectWorkersAllowed(owner, settings);
    // Resolve the target checkout before creating any row: a bad local project id, a blocked
    // target, or a conflicting actual path fails the request instead of leaving a placeholder.
    const targetProjectPath = this.resolveProjectPath(owner, input.workspace);
    const { config, plan, geminidockLock } = this.resolveStartConfig(
      input,
      settings,
      owner,
    );
    const type = config.type;
    let selection!: NativeSelection;
    let agyFallbackModel: string | null;
    let timeoutSeconds: number | null;
    let homes: ReturnType<typeof nativeHome>;
    try {
      this.rejectNonCodexProvider(type, input.provider);
      selection = this.startSelection(type, input, config, plan?.model ?? null);
      this.validateSelection(type, selection);
      agyFallbackModel =
        plan === null
          ? null
          : agyFallbackForRun(
              agyStartCandidates(config),
              plan.model,
              clean(input.model),
              selection.effort,
            );
      timeoutSeconds = this.timeoutFor(input.timeoutSeconds, config);
      homes = nativeHome(
        type,
        this.options.dataDirectory,
        this.nativeEnvironment(type, config),
      );
    } catch (error) {
      if (geminidockLock)
        this.closeGeminidockLock(geminidockLock.fd);
      throw error;
    }
    const id = randomUUID();
    const runId = randomUUID();
    if (geminidockLock) {
      this.geminidockLocks.set(runId, geminidockLock.fd);
      this.geminidockRunSlots.set(runId, geminidockLock.slot);
    }
    const createdAt = new Date(this.now()).toISOString();
    const placeholderWorkspace: WorkerWorkspace = {
      mode: input.workspace.mode,
      path: targetProjectPath,
      projectPath: targetProjectPath,
      ...(input.workspace.projectId !== undefined
        ? { projectId: input.workspace.projectId }
        : {}),
    };
    const run: WorkerRun = {
      id: runId,
      workerId: id,
      taskName: input.taskName.trim(),
      requestId,
      status: "queued",
      startedAt: null,
      finishedAt: null,
      model: selection.model,
      provider: selection.provider,
      effort: selection.effort,
      timeoutSeconds,
      home: homes.home,
      sessionsRoot: homes.sessionsRoot,
      nativeSessionId: null,
      nativeSessionFile: null,
      ...(type === "agy" ? { nativeProtocol: "acp" as const } : {}),
      ...(agyFallbackModel ? { agyFallbackModel } : {}),
      exitCode: null,
      finalText: null,
      error: null,
      usage: null,
      progress: {
        steps: null,
        phase: null,
        currentTool: null,
        lastEventAt: null,
        softReminderSentAt: null,
        hardTimeoutAt: null,
      },
    };
    const worker: WorkerRecord = {
      id,
      type,
      configId: config.id,
      configName: config.name,
      taskName: input.taskName.trim(),
      taskRole: input.taskRole,
      ownerId,
      parentSessionId: owner.parentSessionId,
      projectId: owner.projectId,
      projectPath: owner.projectPath,
      writePaths: [...input.writePaths],
      workspace: placeholderWorkspace,
      cwd: targetProjectPath,
      createdAt,
      latestRun: null,
    };
    // Admission is synchronous so a concurrent duplicate cannot observe a half-created worker.
    // A task binding joins the same transaction: the ledger associates this exact run/version or
    // neither row is written, so a restart can never re-launch an already-bound task version.
    try {
      this.store.transaction(() => {
        this.store.createWorker(
          worker,
          run,
          requestKey,
          requestId,
          "start",
          fingerprint,
        );
        if (binding) this.associateTaskRun(binding, runId, id, worker.configId);
      });
    } catch (error) {
      this.geminidockRunSlots.delete(runId);
      this.releaseGeminidockLock(runId);
      throw error;
    }
    this.prompts.set(
      runId,
      // Computed only after the replay check above, so an accepted request always launches with
      // the role guidance while its original prompt remains the replay identity.
      input.taskRole
        ? `${TASK_ROLE_PROMPTS[input.taskRole]}\n${TASK_ROLE_REPORT}\n\n${input.prompt}`
        : input.prompt,
    );
    this.pendingAdmissions.add(runId);
    try {
      const workspace = await this.workspace.resolve(
        id,
        targetProjectPath,
        input.workspace,
      );
      workspace.projectPath = targetProjectPath;
      if (input.workspace.projectId !== undefined)
        workspace.projectId = input.workspace.projectId;
      worker.workspace = workspace;
      worker.cwd = workspace.path;
      this.store.replaceWorkspace(id, workspace);
    } catch (error) {
      this.finishAdmissionFailure(run, error);
      return this.resultOf(id, runId);
    } finally {
      this.pendingAdmissions.delete(runId);
    }
    // A task start that lost its ledger race (reworked before admission) is cancelled by the
    // dispatcher preflight, so it must still enter the queue to be resolved there.
    void this.dispatch();
    return this.resultOf(id, runId);
  }

  /**
   * Associates a run with its task version idempotently. A stale/closed task rolls the caller's
   * transaction back instead of leaving an unowned run behind.
   */
  private associateTaskRun(
    binding: TaskStartBinding,
    runId: string,
    workerId: string,
    configId?: string,
  ): void {
    try {
      this.taskLedger.associateRun(binding.scope, {
        taskId: binding.taskId,
        version: binding.version,
        runId,
        workerId,
        inputVersion: binding.inputVersion,
        baseCommit: binding.baseCommit,
        ...(configId ? { configId } : {}),
      });
    } catch (error) {
      throw workerTaskFailure(error);
    }
  }

  /** Task admission: composes the stored task into a normal Worker start request. */
  private startTaskRun(
    owner: WorkerOwner,
    spec: TaskStartSpec,
  ): Promise<{ worker: WorkerRecord; run: WorkerRun }> {
    const { binding, launch, prompt } = spec;
    // A deterministic request id makes a retried admission of the same task version idempotent.
    // Plain identifiers keep the historical `task:<plan>:<task>:v<n>` form so existing receipts
    // still replay. An identifier containing the separator moves to the disjoint `task-v2:`
    // namespace with a JSON tuple, because any `task:`-shaped escape can collide with an old key
    // such as `task:3:a:b:1:c:v1` built from `plan=3:a:b:1`, `task=c`.
    const ambiguous = [launch.planId, launch.taskId].some((part) =>
      part.includes(":"),
    );
    const requestId = ambiguous
      ? `task-v2:${JSON.stringify([launch.planId, launch.taskId, launch.version])}`
      : `task:${launch.planId}:${launch.taskId}:v${launch.version}`;
    if (launch.resumeRunId) {
      const prior = this.store.run(launch.resumeRunId);
      if (!prior || this.store.latestRun(prior.workerId)?.id !== prior.id)
        throw new WorkerFailure("TASK_RESUME_MISSING", "原会话已变更，请使用 retry + fresh");
      return this.resume(owner.id, { workerId: prior.workerId, requestId, prompt, taskName: launch.taskName }, binding);
    }
    return this.startInternal(
      owner.id,
      {
        taskName: launch.taskName,
        prompt,
        requestId,
        workspace: launch.workspace,
        writePaths: launch.writePaths,
        ...(launch.taskRole ? { taskRole: launch.taskRole } : {}),
        ...(launch.configId ? { configId: launch.configId } : {}),
      },
      binding,
    );
  }

  /**
   * Cancels a run the ledger has superseded (rework/handoff/abandon). A confirmed stop lands as a
   * cancelled run; its late `finishRun` is rejected by CAS and only re-checked, never forced back.
   */
  private cancelTaskRun(runId: string, reason: string): void {
    const run = this.store.run(runId);
    if (!run || TERMINAL.includes(run.status)) return;
    const worker = this.store.worker(run.workerId);
    if (!worker || worker.type === "dsh") return;
    if (run.status === "queued") {
      this.finalizeQueued(run, true, {
        code: "TASK_SUPERSEDED",
        message: reason,
      });
      return;
    }
    const handle = this.handles.get(runId);
    if (!handle) return;
    handle.holdNotification = true;
    handle.stopRequested = true;
    run.status = "stopping";
    run.progress.phase = "stopping";
    this.store.saveRun(run);
    this.emitChanged(worker.id);
    handle.requestStop("cancelled");
  }

  async resume(
    ownerId: string,
    input: WorkerResumeInput,
    binding?: TaskStartBinding,
  ): Promise<{ worker: WorkerRecord; run: WorkerRun }> {
    const owner = this.requireOwner(ownerId);
    if (owner.paused)
      throw new WorkerFailure("OWNER_PAUSED", "owner 已暂停，不接受新任务");
    this.validateResume(input);
    const requestId = input.requestId.trim();
    const requestKey = this.requestKey(owner);
    const fingerprint = this.fingerprint("resume", this.resumeFingerprint(input));
    const existing = this.store.request(requestKey, requestId);
    if (existing) {
      this.assertReplay(existing, "resume", fingerprint);
      return this.resultOf(existing.workerId, existing.runId);
    }
    // Keep retry receipts intact: the gate and config lookup share one settings snapshot after replay.
    const settings = this.store.settings();
    this.assertProjectWorkersAllowed(owner, settings);
    const worker = this.ownedWorker(ownerId, input.workerId);
    if (worker.type === "dsh")
      throw new WorkerFailure(
        "WORKER_TYPE_UNSUPPORTED",
        "DSH Worker 已停止支持；历史记录仍可读取，但不能续接",
      );
    if (worker.type === "geminidock" && this.geminidockStartupError)
      throw this.geminidockStartupError;
    if (worker.type === "geminidock" && !this.geminidockEnabled)
      throw new WorkerFailure(
        "WORKER_TYPE_DISABLED",
        "GeminiDock Worker 未启用，不能续接",
      );
    this.assertTargetProjectCurrent(worker);
    const config = configById(settings, worker.configId);
    if (!config || !config.enabled)
      throw new WorkerFailure("WORKER_TYPE_DISABLED", "该 worker 类型已禁用或配置不存在，不能续接");
    this.rejectNonCodexProvider(worker.type, input.provider);
    if (this.store.workerCleanedAt(worker.id))
      throw new WorkerFailure("WORKSPACE_CLEANED", "worktree 已清理，请为后续任务创建新的 worker");
    const previous = this.store.latestRun(worker.id);
    if (!previous)
      throw new WorkerFailure("RUN_NOT_FOUND", "worker 尚无运行记录");
    if (!TERMINAL.includes(previous.status))
      throw new WorkerFailure("ACTIVE_RUN", "worker 仍有活动运行，不能续接");
    if (!previous.nativeSessionId)
      throw new WorkerFailure(
        "NATIVE_SESSION_UNKNOWN",
        "上一次运行没有可核实的原生会话身份，不能续接",
      );
    const selection = this.resumeSelection(worker.type, input, previous);
    // A resume stays on this worker's engine and its effective model pool. Its recorded model is
    // preferred, and only when it is one of this config's models may the other pool stand in;
    // when every usable pool is cooling down, reject before creating the run.
    let agyFallbackModel: string | null = null;
    if (worker.type === "agy") {
      const candidates = agyResumeCandidates(config, previous.model);
      const plan = planAgyStart(this.agyContext(), {
        candidates,
        requestedModel: clean(input.model),
        effort: selection.effort,
      });
      if (plan.blockedUntil !== null) throw agyQuotaFailure(plan.blocked);
      selection.model = plan.model;
      agyFallbackModel = agyFallbackForRun(
        candidates,
        plan.model,
        clean(input.model),
        selection.effort,
      );
    }
    this.validateSelection(worker.type, selection);
    const runId = randomUUID();
    const timeoutSeconds = this.timeoutFor(input.timeoutSeconds, config);
    // Each resumed requirement gets its own title; the worker's original name stays the fallback
    // so earlier runs and the native session identity are never renamed.
    const taskName = input.taskName?.trim() ?? taskTitleFromPrompt(input.prompt);
    const run: WorkerRun = {
      id: runId,
      workerId: worker.id,
      taskName,
      requestId,
      status: "queued",
      startedAt: null,
      finishedAt: null,
      model: selection.model,
      provider: selection.provider,
      effort: selection.effort,
      timeoutSeconds,
      home: previous.home,
      sessionsRoot: previous.sessionsRoot,
      nativeSessionId: previous.nativeSessionId,
      nativeSessionFile: previous.nativeSessionFile,
      ...(worker.type === "agy" ? { nativeProtocol: "acp" as const } : {}),
      ...(agyFallbackModel ? { agyFallbackModel } : {}),
      legacyCodexProvider:
        worker.type === "codex" &&
        previous.legacyCodexProvider === true &&
        selection.provider === null
          ? true
          : undefined,
      exitCode: null,
      finalText: null,
      error: null,
      usage: null,
      progress: {
        steps: null,
        phase: null,
        currentTool: null,
        lastEventAt: null,
        softReminderSentAt: null,
        hardTimeoutAt: null,
      },
    };
    const rebound: WorkerRecord = {
      ...worker,
      ownerId: owner.id,
      parentSessionId: owner.parentSessionId,
      projectId: owner.projectId,
    };
    this.store.transaction(() => {
      // An explicit resume rebinds only this stopped worker to the current generation.
      this.store.saveWorker(rebound);
      this.store.insertRun(run);
      if (binding)
        this.associateTaskRun(binding, run.id, worker.id, worker.configId);
      this.store.addRequest(
        requestKey,
        requestId,
        worker.id,
        run.id,
        "resume",
        fingerprint,
      );
    });
    this.prompts.set(runId, input.prompt);
    void this.dispatch();
    return this.resultOf(worker.id, runId);
  }

  private validateStart(input: WorkerStartInput): void {
    if (!input || typeof input !== "object")
      throw new WorkerFailure("INVALID_INPUT", "请求体无效");
    if (typeof input.taskName !== "string" || !input.taskName.trim())
      throw new WorkerFailure("INVALID_INPUT", "taskName 不能为空");
    if (
      input.type !== undefined &&
      !SUPPORTED_WORKER_TYPES.includes(input.type as SupportedWorkerType)
    )
      throw new WorkerFailure(
        "INVALID_INPUT",
        "type 必须是 pi、codex、codex-magpie、agy 或 geminidock；DSH 已停止支持",
      );
    if (typeof input.prompt !== "string" || !input.prompt.trim())
      throw new WorkerFailure("INVALID_INPUT", "prompt 不能为空");
    if (typeof input.requestId !== "string" || !input.requestId.trim())
      throw new WorkerFailure("INVALID_INPUT", "requestId 不能为空");
    if (!input.workspace || typeof input.workspace !== "object")
      throw new WorkerFailure("INVALID_INPUT", "workspace 不能为空");
    if (input.workspace.mode !== "worktree" && input.workspace.mode !== "existing")
      throw new WorkerFailure(
        "INVALID_INPUT",
        "workspace.mode 必须显式选择 worktree 或 existing",
      );
    if (!Array.isArray(input.writePaths) || input.writePaths.some((item) => typeof item !== "string"))
      throw new WorkerFailure("INVALID_INPUT", "writePaths 必须是字符串数组");
    if (input.workspace.cwd !== undefined && typeof input.workspace.cwd !== "string")
      throw new WorkerFailure("INVALID_INPUT", "workspace.cwd 必须是字符串");
    if (input.workspace.baseRef !== undefined && typeof input.workspace.baseRef !== "string")
      throw new WorkerFailure("INVALID_INPUT", "workspace.baseRef 必须是字符串");
    if (
      input.workspace.allowDirtySource !== undefined &&
      typeof input.workspace.allowDirtySource !== "boolean"
    )
      throw new WorkerFailure("INVALID_INPUT", "allowDirtySource 必须是布尔值");
    if (input.timeoutSeconds !== undefined && input.timeoutSeconds !== null) {
      if (!Number.isSafeInteger(input.timeoutSeconds) || input.timeoutSeconds <= 0)
        throw new WorkerFailure("INVALID_INPUT", "timeoutSeconds 必须是正整数或 null");
    }
    if (input.configId !== undefined && typeof input.configId !== "string")
      throw new WorkerFailure("INVALID_INPUT", "configId 必须是字符串");
    this.validateOptionalSelection(input);
  }

  private validateResume(input: WorkerResumeInput): void {
    if (!input || typeof input !== "object")
      throw new WorkerFailure("INVALID_INPUT", "请求体无效");
    if (typeof input.workerId !== "string" || !input.workerId.trim())
      throw new WorkerFailure("INVALID_INPUT", "workerId 不能为空");
    if (typeof input.prompt !== "string" || !input.prompt.trim())
      throw new WorkerFailure("INVALID_INPUT", "prompt 不能为空");
    if (typeof input.requestId !== "string" || !input.requestId.trim())
      throw new WorkerFailure("INVALID_INPUT", "requestId 不能为空");
    if (
      input.taskName !== undefined &&
      (typeof input.taskName !== "string" || !input.taskName.trim())
    )
      throw new WorkerFailure("INVALID_INPUT", "taskName 不能为空");
    if (input.timeoutSeconds !== undefined && input.timeoutSeconds !== null) {
      if (!Number.isSafeInteger(input.timeoutSeconds) || input.timeoutSeconds <= 0)
        throw new WorkerFailure("INVALID_INPUT", "timeoutSeconds 必须是正整数或 null");
    }
    this.validateOptionalSelection(input);
  }

  private validateOptionalSelection(input: {
    model?: string;
    provider?: string;
    effort?: string;
  }): void {
    for (const key of ["model", "provider", "effort"] as const)
      if (input[key] !== undefined && typeof input[key] !== "string")
        throw new WorkerFailure("INVALID_INPUT", key + " 必须是字符串");
  }

  private fingerprint(operation: string, payload: unknown): string {
    return createHash("sha256")
      .update(JSON.stringify({ operation, payload }))
      .digest("hex");
  }

  private startFingerprint(input: WorkerStartInput): unknown {
    return {
      taskName: input.taskName.trim(),
      type: input.type,
      taskRole: input.taskRole,
      prompt: input.prompt,
      workspace: {
        mode: input.workspace.mode,
        cwd: clean(input.workspace.cwd),
        baseRef: clean(input.workspace.baseRef),
        allowDirtySource: input.workspace.allowDirtySource === true,
        // Omitted keys stay absent so pre-project replay hashes remain identical.
        ...(input.workspace.projectId !== undefined
          ? { projectId: input.workspace.projectId }
          : {}),
        ...(input.workspace.setup === true ? { setup: true } : {}),
      },
      writePaths: [...input.writePaths],
      model: clean(input.model),
      provider: clean(input.provider),
      effort: clean(input.effort),
      timeoutSeconds:
        input.timeoutSeconds === undefined ? "default" : input.timeoutSeconds,
      // Omitted configId stays absent so pre-config replay hashes remain identical.
      ...(input.configId !== undefined ? { configId: input.configId } : {}),
    };
  }

  private resumeFingerprint(input: WorkerResumeInput): unknown {
    return {
      workerId: input.workerId.trim(),
      prompt: input.prompt,
      // JSON.stringify drops an undefined value, so an omitted taskName keeps legacy hashes.
      taskName: input.taskName?.trim(),
      model: clean(input.model),
      provider: clean(input.provider),
      effort: clean(input.effort),
      timeoutSeconds:
        input.timeoutSeconds === undefined ? "default" : input.timeoutSeconds,
    };
  }

  private assertReplay(
    existing: {
      operation: string;
      fingerprint: string;
      workerId: string;
      runId: string;
    },
    operation: string,
    fingerprint: string,
  ): void {
    if (
      existing.operation !== operation ||
      existing.fingerprint !== fingerprint
    )
      throw new WorkerFailure(
        "REQUEST_ID_CONFLICT",
        "requestId 已用于不同的请求内容或操作",
      );
  }

  /**
   * Chooses the config for a new worker. An explicit `configId` is authoritative; otherwise only
   * enabled configs route, optionally narrowed by an explicit `type`, then by `taskRole`. A role
   * match takes the first matching config in persisted list order (the list order the settings UI
   * maintains); no role match, or no `taskRole`, falls back to the default config when it is in
   * the candidate set, otherwise to the first candidate.
   *
   * Each candidate's own engine reports the model it would launch with and whether a known quota
   * cooldown blocks it; a blocked AGY candidate is skipped in that order, so routing continues
   * with the other AGY pool or a later Pi/Codex config. Only cached/persisted state decides this:
   * no quota command runs per dispatch, and missing quota data never blocks a candidate. An
   * explicit native selection (model/provider/effort) keeps its meaning by limiting any fallback
   * to the first candidate's engine.
   *
   * Role matches are the eligible prefix. One pass spends this owner's synchronous
   * `(parentSessionId, projectId, configId)` capacity snapshot only on runnable matches, spilling
   * across matching engines when the request is not type- or native-locked. A matching GeminiDock
   * config whose global occupancy has reached its configured limit is skipped in the same pass.
   * If every runnable match is full, the first one keeps the existing FIFO queue rather than
   * moving the task to a config that does not list the role; only when no match is runnable does
   * the pre-existing non-matching fallback apply.
   */
  private resolveStartConfig(
    input: WorkerStartInput,
    settings: WorkerSettings,
    owner: WorkerOwner,
  ): {
    config: WorkerConfig;
    plan: AgyStartPlan | null;
    geminidockLock?: { fd: number; slot: number };
  } {
    const configs = settings.configs;
    if (input.configId !== undefined) {
      const configId = input.configId.trim();
      const config = configs.find((candidate) => candidate.id === configId);
      if (!config) {
        const hidden =
          !this.geminidockEnabled &&
          this.store
            .settingsRecord()
            .configs.some(
              (candidate) =>
                candidate.id === configId && candidate.type === "geminidock",
            );
        if (hidden)
          throw new WorkerFailure(
            this.geminidockStartupError?.code ?? "WORKER_TYPE_DISABLED",
            this.geminidockStartupError?.message ?? "GeminiDock Worker 未启用",
          );
        throw new WorkerFailure("CONFIG_NOT_FOUND", "worker 配置不存在");
      }
      if (input.type !== undefined && input.type !== config.type)
        throw new WorkerFailure("INVALID_INPUT", "configId 与 type 不一致");
      if (!config.enabled)
        throw new WorkerFailure("WORKER_TYPE_DISABLED", "该 worker 配置已停用");
      const plan = this.agyStartPlan(
        config,
        clean(input.model),
        clean(input.effort) ?? clean(config.effort),
      );
      if (plan && plan.blockedUntil !== null)
        throw agyQuotaFailure(plan.blocked);
      return { config, plan };
    }
    let candidates = configs.filter((config) => config.enabled);
    if (input.type !== undefined) {
      if (input.type === "geminidock" && this.geminidockStartupError)
        throw this.geminidockStartupError;
      if (input.type === "geminidock" && !this.geminidockEnabled)
        throw new WorkerFailure("WORKER_TYPE_DISABLED", "GeminiDock Worker 未启用");
      candidates = candidates.filter((config) => config.type === input.type);
      if (!candidates.length)
        throw new WorkerFailure("WORKER_TYPE_DISABLED", "该 worker 类型已禁用");
    }
    if (!candidates.length)
      throw new WorkerFailure("WORKER_TYPE_DISABLED", "没有可用的 worker 配置");
    const ordered = this.orderedStartCandidates(input, settings, candidates);
    const lockedType = this.explicitSelection(input) ? ordered[0]!.type : null;
    const eligible =
      lockedType === null
        ? ordered
        : ordered.filter((config) => config.type === lockedType);
    const blocked: AgyBlockedPool[] = [];
    const role = input.taskRole;
    let counts: Map<string, number> | null = null;
    let geminidockBusy: boolean | null = null;
    let queueTarget: { config: WorkerConfig; plan: AgyStartPlan | null } | null =
      null;
    for (const config of eligible) {
      const matchesRole = role !== undefined && config.roles.includes(role);
      // Role matches form the eligible prefix; once a runnable match is waiting for a slot, a
      // non-matching config must not borrow the task past that queue.
      if (!matchesRole && queueTarget) break;
      const plan = this.agyStartPlan(
        config,
        clean(input.model),
        clean(input.effort) ?? clean(config.effort),
      );
      if (plan && plan.blockedUntil !== null) {
        blocked.push(...plan.blocked);
        continue;
      }
      if (!matchesRole) return { config, plan };
      if (
        config.type === "geminidock" &&
        input.type === undefined &&
        lockedType === null
      ) {
        if (geminidockBusy === null) {
          const lock = this.acquireGeminidockLock(config.concurrency);
          if (lock === "busy") geminidockBusy = true;
          else return { config, plan, geminidockLock: lock };
        }
        if (geminidockBusy) {
          queueTarget ??= { config, plan };
          continue;
        }
      }
      counts ??= this.startCapacityCounts(owner);
      if ((counts.get(config.id) ?? 0) < config.concurrency)
        return { config, plan };
      queueTarget ??= { config, plan };
    }
    if (queueTarget) return queueTarget;
    throw agyQuotaFailure(blocked);
  }

  /**
   * Synchronous capacity snapshot for one owner: occupying runs plus same-key tasks still resolving
   * their workspace. Other queued runs (waiting for a slot or an AGY cooldown) are not occupying,
   * and the dispatch loop remains the only final admission authority.
   */
  private startCapacityCounts(owner: WorkerOwner): Map<string, number> {
    const counts = new Map<string, number>();
    for (const worker of this.store.activeWorkers({
      parentSessionId: owner.parentSessionId,
      projectId: owner.projectId,
    })) {
      const run = worker.latestRun;
      if (!run) continue;
      if (
        !OCCUPYING.includes(run.status) &&
        !(run.status === "queued" && this.pendingAdmissions.has(run.id))
      )
        continue;
      counts.set(worker.configId, (counts.get(worker.configId) ?? 0) + 1);
    }
    return counts;
  }

  /**
   * Candidate order for automatic routing: the existing role-match/default preference first, then
   * the remaining enabled configs in persisted list order so a skipped pool can fall through.
   */
  private orderedStartCandidates(
    input: WorkerStartInput,
    settings: WorkerSettings,
    candidates: WorkerConfig[],
  ): WorkerConfig[] {
    const preferred = candidates.find(
      (config) => config.id === settings.defaultConfigId,
    );
    const defaultFirst = (list: WorkerConfig[]): WorkerConfig[] =>
      preferred && list.includes(preferred)
        ? [preferred, ...list.filter((config) => config !== preferred)]
        : list;
    if (input.taskRole === undefined) return defaultFirst(candidates);
    const role = input.taskRole;
    const matches = candidates.filter((config) => config.roles.includes(role));
    if (!matches.length) return defaultFirst(candidates);
    // The persisted configs order is the routing priority, so the default config does not
    // override an earlier role match; the default still leads the remaining fallbacks.
    return [
      ...matches,
      ...defaultFirst(candidates.filter((config) => !config.roles.includes(role))),
    ];
  }

  /** True when an explicit native selection must not fall back to a different engine. */
  private explicitSelection(input: {
    model?: string;
    provider?: string;
    effort?: string;
  }): boolean {
    return (
      clean(input.model) !== null ||
      clean(input.provider) !== null ||
      clean(input.effort) !== null
    );
  }

  /** New runs snapshot the explicit request first, then the selected config's defaults. */
  private startSelection(
    type: WorkerType,
    input: {
      model?: string;
      provider?: string;
      effort?: string;
    },
    config: WorkerConfig,
    plannedModel: string | null = null,
  ): NativeSelection {
    return {
      model: clean(input.model) ?? plannedModel ?? clean(config.model),
      // Only normal `codex` accepts an optional service; `codex-magpie` is fixed to `magpie`.
      // Pi receives its full model id and DSH routes from the model patch.
      provider:
        type === "codex"
          ? clean(input.provider) ?? config.codex?.modelProvider ?? null
          : type === "codex-magpie"
            ? "magpie"
            : null,
      effort: clean(input.effort) ?? clean(config.effort),
    };
  }

  /**
   * Resume uses the recorded run plus explicit overrides; it never re-applies current config
   * models. Old Pi independent providers are folded into a full model id for this new run.
   */
  private resumeSelection(
    type: WorkerType,
    input: { model?: string; provider?: string; effort?: string },
    previous: WorkerRun,
  ): NativeSelection {
    const explicitModel = clean(input.model);
    const effort = clean(input.effort) ?? previous.effort;
    if (type === "codex") {
      return {
        model: explicitModel ?? previous.model,
        provider: clean(input.provider) ?? previous.provider,
        effort,
      };
    }
    if (type === "codex-magpie") {
      return {
        model: explicitModel ?? previous.model,
        provider: "magpie",
        effort,
      };
    }
    if (type === "geminidock") {
      return {
        model: explicitModel ?? previous.model,
        provider: null,
        effort,
      };
    }
    if (explicitModel)
      return { model: explicitModel, provider: null, effort };
    let model = previous.model;
    if (type === "pi") {
      if (model && previous.provider) {
        const prefix = previous.provider + "/";
        if (!model.toLowerCase().startsWith(prefix.toLowerCase()))
          model = prefix + model;
      }
      return { model, provider: null, effort };
    }
    // agy model ids are native CLI ids (for example `gemini-3.8-flash-low`) and never carry an
    // independent provider.
    return { model, provider: null, effort };
  }

  /** Rejects a non-empty independent provider for engines that do not support one. */
  private rejectNonCodexProvider(
    type: WorkerType,
    provider: string | undefined,
  ): void {
    if (type !== "codex" && clean(provider))
      throw new WorkerFailure(
        "PROVIDER_UNSUPPORTED",
        type === "codex-magpie"
          ? "codex-magpie 固定使用 magpie 服务，不支持覆盖 provider"
          : "provider 仅普通 codex 支持；codex-magpie 固定为 magpie 不可覆盖，Pi/agy/geminidock 请使用完整 model",
      );
  }

  private validateSelection(
    type: SupportedWorkerType,
    selection: NativeSelection,
  ): void {
    if (type === "geminidock") {
      if (selection.effort)
        throw new WorkerFailure("INVALID_INPUT", "geminidock 不支持 effort");
      return;
    }
    if (
      type === "pi" && selection.effort &&
      !(PI_THINKING_LEVELS as readonly string[]).includes(selection.effort)
    ) {
      throw new WorkerFailure("INVALID_INPUT", "不支持的 Pi thinking 级别");
    }
    const effortProblem = validateConfigEffort(type, selection.model, selection.effort);
    if (effortProblem) throw new WorkerFailure("INVALID_INPUT", effortProblem);
    if (type === "agy") {
      try {
        planAgyAcpConfig({
          model: selection.model,
          effort: selection.effort,
        });
      } catch (error) {
        throw new WorkerFailure(
          "INVALID_INPUT",
          error instanceof AgyAcpSelectionError
            ? error.message
            : error instanceof Error
              ? error.message
              : String(error),
        );
      }
    }
  }

  private timeoutFor(
    value: number | null | undefined,
    config: WorkerConfig,
  ): number | null {
    return value === undefined ? config.hardTimeoutSeconds : value;
  }

  //------------------ DISPATCH AND GUARDIAN ----------------

  private async dispatch(): Promise<void> {
    if (this.closing || this.recovering) return;
    if (this.dispatching) {
      this.dispatchRerun = true;
      return;
    }
    this.dispatching = true;
    try {
      const skipped = new Set<string>();
      for (;;) {
        const queued = this.store.queuedRuns().filter((run) => !skipped.has(run.id));
        if (!queued.length) {
          if (!this.dispatchRerun || this.closing || this.recovering) return;
          this.dispatchRerun = false;
          skipped.clear();
          continue;
        }
        const settings = this.store.settings();
        const configs = new Map(
          settings.configs.map((config) => [config.id, config]),
        );
        const occupied = this.store.occupyingRuns();
        const counts = new Map<string, number>();
        for (const run of occupied) {
          const worker = this.store.worker(run.workerId);
          if (!worker) continue;
          // Retired DSH rows stay readable but never consume capacity of live engines.
          if (worker.type === "dsh") continue;
          const key = [worker.parentSessionId, worker.projectId, worker.configId].join("\u0000");
          counts.set(key, (counts.get(key) ?? 0) + 1);
        }
        let selected: WorkerRun | null = null;
        let heldConflicts: HeldWriteScope[] = [];
        // Actual write scopes of everything already occupying admission. Unknown and unconfirmed
        // stops keep occupying, while read-only runs and disjoint worktrees never conflict.
        const heldScopes: HeldWriteScope[] = [];
        for (const active of occupied) {
          const activeWorker = this.store.worker(active.workerId);
          if (!activeWorker) continue;
          // A retired DSH unknown/stopping run keeps its stored paths but must not block a live
          // Worker that legitimately reuses the same project directories.
          if (activeWorker.type === "dsh") continue;
          heldScopes.push({
            runId: active.id,
            parentSessionId: activeWorker.parentSessionId,
            targetProjectId:
              activeWorker.workspace.projectId ?? activeWorker.projectId,
            targetProjectRoot: this.workspaceRoot(activeWorker),
            paths: this.tasks.writeScope(activeWorker),
          });
        }
        for (const run of queued) {
          const currentRun = this.store.run(run.id);
          if (!currentRun || currentRun.status !== "queued") {
            skipped.add(run.id);
            continue;
          }
          // Worktree admission is still resolving; never spawn from a placeholder cwd.
          if (this.pendingAdmissions.has(currentRun.id)) continue;
          const worker = this.store.worker(currentRun.workerId);
          if (!worker) {
            skipped.add(currentRun.id);
            continue;
          }
          if (worker.type === "dsh") {
            // Retired DSH rows stay untouched and never occupy admission.
            skipped.add(currentRun.id);
            continue;
          }
          if (worker.type === "geminidock" && !this.geminidockEnabled) {
            // Capability off forbids dispatch but keeps the queued row and history intact.
            skipped.add(currentRun.id);
            continue;
          }
          if (worker.type === "codex-magpie") {
            // One shared app-server can only serve the profile it was spawned with. While it is
            // busy, leave runs admitted under another profile queued so a matching run or another
            // engine can start; the late lease release wakes this loop again.
            const profile: CodexMagpieProfile = {
              home: currentRun.home,
              extraArgs: settings.codexMagpieExtraArgs ?? "",
            };
            const active = this.codexMagpieProfile;
            if (
              active !== null &&
              !this.sameCodexMagpieProfile(active, profile) &&
              this.codexMagpieProcess?.hasTasks
            ) {
              skipped.add(currentRun.id);
              continue;
            }
          }
          // A cool-down pool blocks only runs that can draw from it; the other pool and every
          // other engine keep their own queues. Re-planning here lets a queued automatic run be
          // taken by this config's other pool instead of waiting for the closed one.
          if (worker.type === "agy") {
            const decision = planAgyDispatch(this.agyContext(), currentRun);
            if (decision.blockedUntil !== null) {
              skipped.add(currentRun.id);
              continue;
            }
            currentRun.model = decision.model;
          }
          const registered = this.owners.get(worker.ownerId);
          if (!registered || registered.owner.paused) {
            skipped.add(currentRun.id);
            continue;
          }
          const key = [worker.parentSessionId, worker.projectId, worker.configId].join("\u0000");
          const limit = configs.get(worker.configId)?.concurrency ?? 1;
          if ((counts.get(key) ?? 0) >= limit) continue;
          // A cross-session writer in a Git project root may leave the shared checkout before
          // launch. Every earlier gate above (profile, quota, owner, concurrency) still runs first.
          // An actual eligible conflict selects for deferred promotion before queued FIFO
          // reservations, because its future worktree paths will not overlap those reservations.
          const queuedRunId = currentRun.id;
          const writeScope = this.tasks.writeScope(worker);
          heldConflicts = writeScope.length
            ? heldScopes.filter(
                (held) =>
                  held.runId !== queuedRunId &&
                  TaskDispatcher.overlaps(writeScope, held.paths),
              )
            : [];
          if (heldConflicts.length) {
            if (
              !this.autoWorktreeEligible(
                worker,
                currentRun,
                writeScope,
                heldConflicts,
              )
            )
              continue;
          } else if (
            writeScope.length &&
            this.queuedWriteReservation(
              currentRun.id,
              writeScope,
              queued,
              skipped,
            )
          )
            continue;
          selected = currentRun;
          break;
        }
        if (!selected) {
          if (!this.dispatchRerun || this.closing || this.recovering) return;
          this.dispatchRerun = false;
          skipped.clear();
          continue;
        }
        const worker = this.store.worker(selected.workerId);
        const owner = worker ? this.owners.get(worker.ownerId)?.owner : null;
        if (!worker || !owner) {
          skipped.add(selected.id);
          continue;
        }
        // Re-validate the live target mapping before recovery or setup: a removed, disabled, or
        // moved project must fail this run instead of launching from its stale cached root.
        try {
          this.assertTargetProjectCurrent(worker);
        } catch (error) {
          this.finishAdmissionFailure(selected, error);
          continue;
        }
        // A crash between admission and `workspace.resolve` leaves the placeholder row in the
        // project root. Re-resolve the ledger's requested workspace before any launch so the run
        // never starts in the wrong checkout; its role prompt is rebuilt from the ledger as well.
        const workspaceRequest = this.tasks.workspaceRequest(worker, selected.id);
        if (workspaceRequest) {
          try {
            const targetProjectPath = this.workspaceRoot(worker);
            const resolved = await this.workspace.resolve(
              worker.id,
              targetProjectPath,
              workspaceRequest,
            );
            resolved.projectPath = targetProjectPath;
            if (workspaceRequest.projectId !== undefined)
              resolved.projectId = workspaceRequest.projectId;
            worker.workspace = resolved;
            worker.cwd = resolved.path;
            this.store.replaceWorkspace(worker.id, resolved);
          } catch (error) {
            this.finishAdmissionFailure(selected, error);
            continue;
          }
        }
        // Task preflight runs before any launch state changes: a superseded version is cancelled,
        // while dependency artifacts that are not readable yet leave the run queued.
        const preflight = this.tasks.preflight(worker, selected);
        if (!preflight.ok) {
          if (preflight.wait) {
            skipped.add(selected.id);
            continue;
          }
          this.finalizeQueued(selected, true, {
            code: preflight.code,
            message: preflight.message,
          });
          continue;
        }
        if (heldConflicts.length > 0) {
          try {
            await this.autoWorktree(worker, selected);
          } catch (error) {
            this.finishAdmissionFailure(selected, error);
          }
          if (this.closing || this.recovering) return;
          // Re-enter selection from the persisted worktree so AGY quota/model decisions and all
          // launch checks are recomputed instead of carrying a stale pre-promotion snapshot.
          this.dispatchRerun = false;
          skipped.clear();
          continue;
        }
        // Queued Pi runs created by an older plugin also launch through the CLI.
        if (worker.type === "pi") delete selected.nativeProtocol;
        if (worker.type === "geminidock") {
          if (!this.geminidockLocks.has(selected.id)) {
            let lock: { fd: number; slot: number } | "busy";
            try {
              lock = this.acquireGeminidockLock(
                configs.get(worker.configId)?.concurrency ?? 1,
              );
            } catch (error) {
              this.finishAdmissionFailure(selected, error);
              continue;
            }
            if (lock === "busy") {
              // GeminiDock global occupancy already reached the configured limit. Keep this run
              // queued and retry before starting; the queue wait stays outside its timeout.
              skipped.add(selected.id);
              this.scheduleGeminidockRetry();
              continue;
            }
            this.geminidockLocks.set(selected.id, lock.fd);
            this.geminidockRunSlots.set(selected.id, lock.slot);
          }
          const latest = this.store.run(selected.id);
          if (
            !latest ||
            latest.status !== "queued" ||
            this.closing ||
            this.recovering
          ) {
            this.releaseGeminidockLock(selected.id);
            skipped.add(selected.id);
            continue;
          }
          selected = latest;
        }
        selected.status = "starting";
        selected.startedAt = new Date(this.now()).toISOString();
        selected.progress.hardTimeoutAt = selected.timeoutSeconds === null
          ? null
          : new Date(Date.parse(selected.startedAt) + selected.timeoutSeconds * 1000).toISOString();
        this.store.saveRun(selected);
        try {
          this.launch(worker, owner, selected);
        } catch (error) {
          this.releaseGeminidockLock(selected.id);
          this.finishAdmissionFailure(selected, error);
        }
      }
    } finally {
      for (const runId of [...this.geminidockLocks.keys()]) {
        if (!this.pendingAdmissions.has(runId))
          this.releaseGeminidockLock(runId);
      }
      this.dispatching = false;
      this.dispatchRerun = false;
    }
  }

  /**
   * Whether a queued existing-root writer can safely move to a plugin worktree. The source must
   * be the main checkout at the logical target root, every declared path must stay inside it, and
   * every actual conflicting holder must be another session in that same logical project. Mixed
   * conflicts deliberately stay on the ordinary lock path.
   */
  private autoWorktreeEligible(
    worker: WorkerRecord,
    run: WorkerRun,
    writeScope: string[],
    heldConflicts: HeldWriteScope[],
  ): boolean {
    if (
      !writeScope.length ||
      !heldConflicts.length ||
      worker.workspace.mode !== "existing" ||
      run.nativeSessionId
    )
      return false;
    const targetRoot = realPath(this.workspaceRoot(worker));
    const targetProjectId = worker.workspace.projectId ?? worker.projectId;
    if (
      heldConflicts.some(
        (held) =>
          held.parentSessionId === worker.parentSessionId ||
          held.targetProjectId !== targetProjectId ||
          realPath(held.targetProjectRoot) !== targetRoot,
      )
    )
      return false;
    const declared = worker.writePaths
      .map((entry) => entry.trim())
      .filter(Boolean);
    if (!declared.length || declared.some((entry) => path.isAbsolute(entry)))
      return false;
    if (realPath(worker.cwd) !== targetRoot) return false;
    if (this.tasks.workspaceRequest(worker, run.id)) return false;
    if (!this.tasks.allowsAutoWorktree(worker, run.id)) return false;
    if (writeScope.some((entry) => !pathWithin(targetRoot, entry))) return false;
    return mainGitRoot(targetRoot) === targetRoot && gitHead(targetRoot) !== null;
  }

  /**
   * Creates the plugin worktree for one eligible queued writer. If the run stopped being queued
   * while creation was in flight, remove the unstarted worktree; if removal fails, persist it so
   * normal worker cleanup can manage it.
   */
  private async autoWorktree(
    worker: WorkerRecord,
    run: WorkerRun,
  ): Promise<void> {
    const projectPath = this.workspaceRoot(worker);
    const targetRoot = realPath(projectPath);
    const projectId = worker.workspace.projectId;
    const persist = (workspace: WorkerWorkspace): void =>
      this.persistAutoWorktreeWorkspace(
        worker,
        run,
        workspace,
        projectPath,
        projectId,
      );
    this.pendingAdmissions.add(run.id);
    try {
      const head = gitHead(targetRoot);
      if (!head)
        throw new WorkerFailure("NOT_A_REPOSITORY", "无法解析自动 worktree 基线提交");
      const workspace = await this.workspace.resolve(worker.id, projectPath, {
        mode: "worktree",
        baseRef: head,
        allowDirtySource: true,
        setup: false,
      });
      const currentRun = this.store.run(run.id);
      if (!currentRun || currentRun.status !== "queued") {
        try {
          await this.workspace.cleanup({ ...worker, workspace });
        } catch {
          persist(workspace);
        }
        return;
      }
      const scope = this.tasks.writeScope({
        ...worker,
        cwd: workspace.path,
        workspace,
      });
      if (scope.some((entry) => !pathWithin(workspace.path, entry))) {
        try {
          await this.workspace.cleanup({ ...worker, workspace });
        } catch {
          persist(workspace);
        }
        throw new WorkerFailure(
          "WORKTREE_WRITE_ESCAPE",
          "自动 worktree 的写入路径越出工作区",
        );
      }
      persist(workspace);
    } finally {
      this.pendingAdmissions.delete(run.id);
    }
  }

  private persistAutoWorktreeWorkspace(
    worker: WorkerRecord,
    run: WorkerRun,
    workspace: WorkerWorkspace,
    targetProjectPath: string,
    projectId: string | undefined,
  ): void {
    if (!this.store.worker(worker.id)) return;
    workspace.projectPath = targetProjectPath;
    if (projectId !== undefined) workspace.projectId = projectId;
    this.store.replaceWorkspace(worker.id, workspace);
    const saved = this.store.worker(worker.id);
    if (saved) this.tasks.recordAttemptWorkspace(saved, run.id, saved.workspace);
  }

  /** Earlier queued existing-root paths retain FIFO order without triggering worktree promotion. */
  private queuedWriteReservation(
    runId: string,
    writeScope: string[],
    queued: WorkerRun[],
    skipped: Set<string>,
  ): boolean {
    for (const earlier of queued) {
      if (earlier.id === runId) break;
      if (skipped.has(earlier.id)) continue;
      const current = this.store.run(earlier.id);
      if (!current || current.status !== "queued") continue;
      const earlierWorker = this.store.worker(current.workerId);
      if (!earlierWorker) continue;
      if (
        TaskDispatcher.overlaps(
          writeScope,
          this.tasks.writeScope(earlierWorker),
        )
      )
        return true;
    }
    return false;
  }

  /**
   * Scans numbered slots once in ascending order, keeping the first free fd reserved while counting
   * later busy slots. Returns that reservation when occupancy (busy slots plus locally untracked
   * occupying runs, including `unknown` ones with no fd) is below `limit`; otherwise releases it.
   * Slot 0 keeps the original lock file name and guardian fd 3 inheritance.
   */
  private acquireGeminidockLock(
    limit: number,
  ): { fd: number; slot: number } | "busy" {
    let reservation: { fd: number; slot: number } | null = null;
    try {
      const directory = this.geminidockLockDirectory();
      fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
      const slots = new Set<number>([0]);
      for (const name of fs.readdirSync(directory)) {
        const match = /^cloudcli-geminidock-worker(?:-(\d+))?\.lock$/.exec(name);
        if (match) {
          const slot = match[1] ? Number(match[1]) : 0;
          if (Number.isSafeInteger(slot)) slots.add(slot);
        }
      }
      const ordered = [...slots].sort((a, b) => a - b);
      const busySlots = new Set<number>();
      for (const slot of ordered) {
        const fd = this.tryGeminidockSlot(directory, slot);
        if (fd === "busy") busySlots.add(slot);
        else if (!reservation) reservation = { fd, slot };
        else this.closeGeminidockLock(fd);
      }
      const countedSlots = new Set<number>();
      let untracked = 0;
      for (const run of this.store.occupyingRuns()) {
        if (this.store.worker(run.workerId)?.type !== "geminidock") continue;
        const slot = this.geminidockRunSlots.get(run.id);
        if (slot !== undefined && busySlots.has(slot) && !countedSlots.has(slot))
          countedSlots.add(slot);
        else untracked++;
      }
      if (!reservation && busySlots.size + untracked < limit) {
        const slot = ordered[ordered.length - 1]! + 1;
        const fd = this.tryGeminidockSlot(directory, slot);
        if (fd !== "busy") reservation = { fd, slot };
      }
      if (reservation && busySlots.size + untracked < limit) return reservation;
      if (reservation) this.closeGeminidockLock(reservation.fd);
      return "busy";
    } catch (error) {
      if (reservation) this.closeGeminidockLock(reservation.fd);
      if (error instanceof WorkerFailure) throw error;
      throw new WorkerFailure(
        "GEMINIDOCK_LOCK_FAILED",
        "GeminiDock 全局锁获取失败：" +
          (error instanceof Error ? error.message : String(error)),
      );
    }
  }

  private tryGeminidockSlot(directory: string, slot: number): number | "busy" {
    const lockPath = path.join(
      directory,
      slot === 0
        ? "cloudcli-geminidock-worker.lock"
        : `cloudcli-geminidock-worker-${slot}.lock`,
    );
    const lockFd = fs.openSync(lockPath, "a", 0o600);
    let acquired = false;
    try {
      const result = spawnSync(
        "/usr/bin/lockf",
        ["-t", "0", "3"],
        { stdio: ["ignore", "ignore", "ignore", lockFd] },
      );
      if (result.error) throw result.error;
      if (result.status === 0) {
        acquired = true;
        return lockFd;
      }
      if (result.status === 75) return "busy";
      throw new WorkerFailure(
        "GEMINIDOCK_LOCK_FAILED",
        "GeminiDock 全局锁获取失败（lockf 退出码 " +
          (result.status ?? `signal ${result.signal}`) +
          "）",
      );
    } finally {
      if (!acquired) this.closeGeminidockLock(lockFd);
    }
  }

  /** Closes this process's copy of a run's lock descriptor; the guardian keeps its own copy. */
  private releaseGeminidockLock(runId: string): void {
    const fd = this.geminidockLocks.get(runId);
    if (fd === undefined) return;
    this.geminidockLocks.delete(runId);
    this.closeGeminidockLock(fd);
  }

  private closeGeminidockLock(fd: number): void {
    try {
      fs.closeSync(fd);
    } catch {
      /* the descriptor may already be closed */
    }
  }

  private geminidockLockDirectory(): string {
    if (this.geminidockLockDirectoryValue)
      return this.geminidockLockDirectoryValue;
    if (this.options.geminidockLockDirectory)
      return (this.geminidockLockDirectoryValue =
        this.options.geminidockLockDirectory);
    try {
      const directory = execFileSync("/usr/bin/getconf", ["DARWIN_USER_TEMP_DIR"], {
        encoding: "utf8",
        timeout: 5_000,
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
      if (directory) return (this.geminidockLockDirectoryValue = directory);
    } catch {
      /* non-macOS hosts fall back to the platform temp directory */
    }
    return (this.geminidockLockDirectoryValue = os.tmpdir());
  }

  private scheduleGeminidockRetry(): void {
    if (this.geminidockRetryTimer || this.closing || this.storeClosed) return;
    this.geminidockRetryTimer = setTimeout(() => {
      this.geminidockRetryTimer = null;
      void this.dispatch();
    }, 1000);
    this.geminidockRetryTimer.unref?.();
  }

  private launch(worker: WorkerRecord, owner: WorkerOwner, run: WorkerRun): void {
    const runDirectory = this.runDirectory(worker.id, run.id);
    fs.mkdirSync(runDirectory, { recursive: true, mode: 0o700 });
    let prompt = this.prompts.get(run.id) ?? "";
    // The prompt cache is in-memory only; a run admitted before a restart must rebuild its task
    // prompt from the ledger instead of launching with an empty prompt.
    if (!prompt) {
      const body = this.tasks.promptForRun(worker, run.id);
      if (body)
        prompt = worker.taskRole
          ? `${TASK_ROLE_PROMPTS[worker.taskRole]}\n${TASK_ROLE_REPORT}\n\n${body}`
          : body;
    }
    if (!prompt) throw new WorkerFailure("PROMPT_MISSING", "运行 prompt 已丢失");
    // A setup script may have reserved a localhost port for this workspace. The run must know it,
    // including a direct start and a task rebuilt after restart, so it never guesses another one.
    const assignedPort = worker.workspace.port;
    if (typeof assignedPort === "number")
      prompt += `\n\n本机可用端口：${assignedPort}。执行需要时请自行设置环境变量 PORT=${assignedPort}。`;
    if (worker.workspace.mode === "worktree" && worker.workspace.createdByPlugin) {
      const source = worker.workspace.sourcePath
        ? `；源仓库：${worker.workspace.sourcePath}`
        : "";
      const copied =
        worker.workspace.setup === true
          ? "源仓库中已暂存、未暂存和未跟踪的改动不会整体复制到这个 worktree；只有本机预设 copy 列出的文件会按初始化规则复制。"
          : "源仓库中已暂存、未暂存和未跟踪的改动均未复制到这个 worktree。";
      prompt +=
        `\n\n独立工作区说明：实际 cwd=${worker.cwd}；基线提交=${
          worker.workspace.baseCommit ?? "未记录"
        }${source}。${copied}`;
    }
    if (this.mailPort) {
      const binding = this.taskLedger.attemptForRun(taskScopeOf(worker), run.id);
      if (binding) {
        const token = randomUUID();
        this.mailTokens.set(run.id, token);
        prompt += mailInstructions(runDirectory, this.mailPort, token);
      }
    }
    fs.writeFileSync(path.join(runDirectory, "prompt.md"), prompt, { mode: 0o600 });
    // Admission snapshots the native identity so queued resumes survive history expiration.
    const previous = run.nativeSessionId ? run : null;
    // Read settings for every native invocation so PATH, Codex env, and extra args stay current.
    const settings = this.store.settings();
    const config = configById(settings, worker.configId);
    const safeEnvironment = this.nativeEnvironment(worker.type, config);
    if (worker.type === "agy" && run.nativeProtocol === "acp") {
      this.launchAgyAcp(worker, run, runDirectory, prompt, previous, safeEnvironment);
      return;
    }
    if (worker.type === "codex-magpie") {
      this.launchCodexMagpie(
        worker,
        run,
        runDirectory,
        prompt,
        previous,
        safeEnvironment,
        settings.codexMagpieExtraArgs ?? "",
      );
      return;
    }
    const executable = this.executable(worker.type, safeEnvironment);
    if (worker.type === "codex") {
      this.captureCodexBaseline(run);
      this.store.saveRun(run);
    }
    const launch = prepareLaunch({
      type: worker.type,
      run,
      cwd: worker.cwd,
      prompt,
      previous,
      dataDirectory: this.options.dataDirectory,
      runDirectory,
      executable,
      baseEnvironment: safeEnvironment,
      codexExtraArgs:
        worker.type === "codex" ? config?.codex?.legacyExtraArgs ?? [] : null,
      codexLegacyProvider:
        worker.type === "codex" &&
        run.legacyCodexProvider === true &&
        run.provider === null
          ? config?.codex?.modelProvider ?? null
          : null,
    });
    if (!run.nativeSessionFile && launch.sessionFile) {
      // Persist the explicit Pi session file before spawning so retention protects it.
      run.nativeSessionFile = launch.sessionFile;
      this.store.saveRun(run);
    }
    const specPath = path.join(runDirectory, "spec.json");
    fs.writeFileSync(
      specPath,
      JSON.stringify({
        argv: launch.argv,
        cwd: launch.cwd,
        prompt,
        timeoutSeconds: run.timeoutSeconds,
        runDirectory,
        executable: launch.argv[0],
      }),
      { mode: 0o600 },
    );
    const [command, ...prefix] = this.guardianCommand();
    const lockFd = this.geminidockLocks.get(run.id);
    const child = spawn(command!, [...prefix, specPath], {
      cwd: runDirectory,
      env: launch.env,
      // GeminiDock's lock descriptor is inherited as fd 3 by the guardian for its lifetime; the
      // IPC channel moves to fd 4 for that launch only.
      stdio:
        lockFd === undefined
          ? ["ignore", "pipe", "pipe", "ipc"]
          : ["ignore", "pipe", "pipe", lockFd, "ipc"],
      detached: true,
    });
    if (lockFd !== undefined) this.releaseGeminidockLock(run.id);
    let resolveEnded!: () => void;
    const ended = new Promise<void>((resolve) => (resolveEnded = resolve));
    const handle: RunHandle = {
      runId: run.id,
      workerId: worker.id,
      ownerId: worker.ownerId,
      requestStop: () => {
        try {
          child.send?.({ type: "stop" });
        } catch {
          // A closed IPC channel already triggers guardian disconnect cleanup.
        }
      },
      ended,
      resolveEnded,
      finalized: false,
      holdNotification: false,
      stopRequested: false,
      progress: newProgress(),
      expectedSessionId: launch.expectedSessionId,
      expectedAction: null,
      lastProgressSave: 0,
    };
    this.handles.set(run.id, handle);
    child.stderr?.on("data", (chunk: Buffer) => {
      // Guardian diagnostics stay in the plugin stderr, never in the user-facing event log.
      process.stderr.write(chunk);
    });
    child.on("message", (message: { type?: string; line?: string; pid?: unknown }) => {
      if (message?.type === "line" && typeof message.line === "string")
        this.onEventLine(handle, message.line);
      if (
        message?.type !== "started" ||
        worker.type !== "geminidock" ||
        typeof message.pid !== "number" ||
        !Number.isSafeInteger(message.pid) ||
        message.pid <= 0 ||
        this.storeClosed
      )
        return;
      const current = this.store.run(run.id);
      if (!current || current.status !== "starting") return;
      current.status = "running";
      this.store.saveRun(current);
      this.emitChanged(worker.id);
    });
    child.once("error", (error) => {
      if (this.storeClosed) return;
      this.finalizeRun(run.id, null, "无法启动监护进程: " + error.message);
    });
    child.once("exit", () => {
      if (this.storeClosed) return;
      const evidence = this.readEvidence(run.id);
      this.finalizeRun(run.id, evidence, null);
    });
  }

  /**
   * Captures the rollout baseline at actual launch, never while queued: a resumed thread reads
   * the last cumulative snapshot and the rollout EOF, while a new thread uses known zero.
   */
  private captureCodexBaseline(run: WorkerRun): void {
    const file =
      run.nativeSessionFile && fs.existsSync(run.nativeSessionFile)
        ? run.nativeSessionFile
        : findCodexSessionFile(run.sessionsRoot, run.nativeSessionId);
    if (file) run.nativeSessionFile = file;
    run.codexUsageBaseline = run.nativeSessionId
      ? codexBaseline(file)
      : { counters: zeroCodexCounters(), offset: 0 };
  }

  private agyAcpCommand(environment: NodeJS.ProcessEnv): { executable: string; args: string[] } {
    const injected = this.options.executablePaths?.["agy-acp"];
    return {
      executable: injected ? path.resolve(injected) : resolveExecutable("agy", environment),
      args: ["acp", "--dangerously-skip-permissions"],
    };
  }

  /**
   * Starts one shared process (agy ACP or Codex Magpie app-server) under its own detached
   * guardian. The caller speaks directly to the native process over the guardian's pipes; the
   * returned `stop` ends the whole process group through guardian IPC and only resolves true
   * after its final evidence confirms group exit.
   */
  private startGuardedSharedProcess(options: {
    label: string;
    guardianDirectory: string;
    argv: string[];
    cwd: string;
    environment: NodeJS.ProcessEnv;
    cleanupAllowed?: () => boolean;
  }): {
    child: ReturnType<typeof spawn>;
    stop: () => Promise<boolean>;
    nativePid: () => number | null;
  } {
    const guardianDirectory = options.guardianDirectory;
    fs.mkdirSync(guardianDirectory, { recursive: true, mode: 0o700 });
    const finalPath = path.join(guardianDirectory, "final.json");
    const specPath = path.join(guardianDirectory, `spec-${randomUUID()}.json`);
    fs.writeFileSync(
      specPath,
      JSON.stringify({
        // Guardian "acp" mode inherits this process's stdio, keeping the native protocol on the
        // pipes below without the guardian parsing or rewriting it. It never applies a hard
        // timeout; the run service owns per-turn timeouts.
        mode: "acp",
        argv: options.argv,
        cwd: options.cwd,
        timeoutSeconds: null,
        runDirectory: guardianDirectory,
        executable: options.argv[0],
      }),
      { mode: 0o600 },
    );
    const [guardian, ...prefix] = this.guardianCommand();
    const child = spawn(guardian!, [...prefix, specPath], {
      cwd: guardianDirectory,
      env: options.environment,
      detached: process.platform !== "win32",
      stdio: ["pipe", "pipe", "pipe", "ipc"],
    });
    // The guardian reports the native engine's PID over IPC. The guardian's own PID is never
    // used: only `started.pid` identifies the process group the UI may stop.
    let nativePid: number | null = null;
    child.on("message", (message: { type?: string; pid?: unknown }) => {
      if (message?.type !== "started") return;
      if (typeof message.pid !== "number" || !Number.isSafeInteger(message.pid)) return;
      if (message.pid <= 0) return;
      nativePid = message.pid;
    });
    // The guardian owns the native process group, so a fork-bomb of tools cannot outlive it.
    // Its stderr stays service-level; it is never mixed into a run's logs.
    child.stderr?.on("data", (chunk: Buffer) => process.stderr.write(chunk));
    let stopPromise: Promise<boolean> | null = null;
    const stop = (): Promise<boolean> =>
      (stopPromise ??= (async () => {
        try {
          child.stdin?.end();
        } catch {
          /* already closed */
        }
        try {
          if (child.connected) child.send({ type: "stop" });
        } catch {
          /* already exited */
        }
        const exited = await new Promise<boolean>((resolve) => {
          if (child.exitCode !== null || child.signalCode !== null) {
            resolve(true);
            return;
          }
          const timer = setTimeout(() => {
            child.off("exit", onExit);
            resolve(false);
          }, 15_000);
          const onExit = () => {
            clearTimeout(timer);
            resolve(true);
          };
          child.once("exit", onExit);
        });
        if (!exited) {
          try {
            if (process.platform !== "win32" && child.pid) process.kill(-child.pid, "SIGKILL");
            else child.kill("SIGKILL");
          } catch {
            /* already gone */
          }
          await new Promise<void>((resolve) => {
            if (child.exitCode !== null || child.signalCode !== null) {
              resolve();
              return;
            }
            const timer = setTimeout(resolve, 2_000);
            child.once("exit", () => {
              clearTimeout(timer);
              resolve();
            });
          });
        }
        let confirmed = false;
        try {
          const value = JSON.parse(fs.readFileSync(finalPath, "utf8")) as {
            groupExited?: unknown;
          };
          confirmed = value.groupExited === true;
        } catch {
          return false;
        }
        if (confirmed && (options.cleanupAllowed?.() ?? true)) {
          try {
            fs.rmSync(guardianDirectory, { recursive: true, force: true });
          } catch (error) {
            process.stderr.write(
              `worker ${options.label} guardian directory cleanup failed: ` +
                String(error) +
                "\n",
            );
          }
        }
        return confirmed;
      })());
    return { child, stop, nativePid: () => nativePid };
  }

  /** Spawns the shared AGY agent under its own process-group guardian. */
  private spawnAgyAcpProcess(register: LazyProcessRegister): Promise<AcpConnection> {
    const safeEnvironment = this.guardianEnvironment(this.environment);
    const command = this.agyAcpCommand(safeEnvironment);
    const guardianDirectory = path.join(
      this.options.dataDirectory,
      "agy-acp-guardian",
      `process-${randomUUID()}`,
    );
    const generation: AcpGeneration = {
      id: path.basename(guardianDirectory),
      directory: guardianDirectory,
    };
    const { child, stop: stopGuardian, nativePid } = this.startGuardedSharedProcess({
      label: "acp",
      guardianDirectory,
      argv: [command.executable, ...command.args],
      cwd: this.options.dataDirectory,
      environment: safeEnvironment,
      cleanupAllowed: () => !this.acpGenerationInUse(generation.id),
    });
    // Register the exact attempt before its handshake so the UI sees the native PID while
    // initialize is still unanswered and can stop that same guarded group.
    register({ nativePid, stop: stopGuardian });
    return AcpConnection.connect(child, {
      clientInfo: { name: "cloudcli-worker", version: "1.0.0" },
      initializeTimeoutMs: 15_000,
      closeTimeoutMs: 2_000,
      detached: process.platform !== "win32",
      reaper: stopGuardian,
      nativePid,
    }).then((connection) => {
      this.acpGenerations.set(connection, generation);
      return connection;
    }).catch(async (error) => {
      // A failed handshake must reclaim the whole guarded group, not just signal the guardian.
      const reaped = await stopGuardian();
      if (!reaped) {
        this.agyAcpBlockedPid = nativePid();
        this.agyAcpBlocked = new AcpTransportError({
          kind: "shutdown",
          message: "上一个 AGY ACP 进程未能确认退出，拒绝启动新进程",
          exitCode: null,
          signal: null,
        });
      }
      throw error;
    });
  }

  private agyAcpSlot(): LazyAcpProcess {
    if (this.agyAcpBlocked) throw this.agyAcpBlocked;
    this.agyAcpProcess ??= new LazyAcpProcess((register) =>
      this.spawnAgyAcpProcess(register), {
      idleTimeoutMs: this.acpIdleTimeoutSeconds * 1000,
    });
    return this.agyAcpProcess;
  }

  private codexMagpieCommand(
    environment: NodeJS.ProcessEnv,
    extraArgs: string,
  ): {
    executable: string;
    args: string[];
    environment: NodeJS.ProcessEnv;
  } {
    const injected = this.options.executablePaths?.["codex-magpie"];
    const args = ["app-server"];
    for (const override of extraArgs.split("\n")) {
      if (override) args.push("-c", override);
    }
    // These overrides come last to fix the provider, thread unload delay, and model catalog.
    // The host waits for thread/closed when releasing a thread.
    args.push(
      "-c",
      'model_provider="magpie"',
      "-c",
      "thread_unload_delay_secs=0",
      "-c",
      'model_catalog_json="/Users/agent/.codex/magpie-models.json"',
    );
    args.push("-c", codexWorkerSkillConfig(environment, args));
    if (injected)
      return { executable: path.resolve(injected), args, environment };

    const resolved = resolveExecutable("codex", environment);
    const packageRoot = codexNpmPackageRoot(resolved);
    if (!packageRoot)
      return { executable: resolved, args, environment };
    const installed = describeCodexPackage(packageRoot);
    if (!installed)
      return { executable: resolved, args, environment };
    if (!installed.native)
      throw new WorkerFailure(
        "CODEX_INSTALL_BROKEN",
        "检测到 @openai/codex 安装，但缺少当前平台的原生二进制: " + packageRoot,
      );
    // Run the native binary from this exact installation instead of its Node launcher, so the
    // guardian owns the app-server PID and helper tools stay on PATH. The recognized install's
    // owning package-manager metadata is preserved without changing the selected install.
    const nativeEnvironment = codexManagedEnvironment(
      environment,
      packageRoot,
      installed.native.pathDirs,
    );
    return {
      executable: installed.native.executablePath,
      args,
      environment: nativeEnvironment,
    };
  }

  /**
   * The one lazy app-server shared by this service's Magpie runs. It spawns with the recorded
   * profile (CODEX_HOME + validated startup overrides); the profile only changes while idle.
   */
  private codexMagpieSlot(): LazyProcess<CodexMagpieProcess> {
    if (this.codexMagpieBlocked) throw this.codexMagpieBlocked;
    if (this.codexMagpieProcess) return this.codexMagpieProcess;
    const slot = new LazyProcess<CodexMagpieProcess>(
      (register) => this.spawnCodexMagpieProcess(register),
      {
        alive: (connection) => connection.alive,
        onFailure: (connection, listener) => connection.onFailure(listener),
        reap: (connection) => connection.reap(),
        shutdown: (connection) => connection.shutdown(),
        nativePid: (connection) => connection.nativePid,
      },
      {
        idleTimeoutMs: this.acpIdleTimeoutSeconds * 1000,
        messages: {
          closed: "Codex Magpie app-server 槽位已关闭",
          draining: "上一个 Codex Magpie app-server 未能确认退出，拒绝启动新进程",
          startingClosed: "Codex Magpie app-server 在初始化期间已关闭",
        },
      },
    );
    this.codexMagpieProcess = slot;
    return slot;
  }

  private sameCodexMagpieProfile(
    left: CodexMagpieProfile,
    right: CodexMagpieProfile,
  ): boolean {
    return left.home === right.home && left.extraArgs === right.extraArgs;
  }

  /** Spawns the dedicated app-server under the guardian with the fixed Magpie environment. */
  private async spawnCodexMagpieProcess(
    register: LazyProcessRegister,
  ): Promise<CodexMagpieProcess> {
    // The profile is captured before the lazy slot acquires, so a resume after a restart spawns
    // under the run's recorded home and a settings save only affects the next replacement.
    const profile: CodexMagpieProfile = this.codexMagpieProfile ?? {
      home: nativeHome("codex", this.options.dataDirectory, this.environment).home,
      extraArgs: this.store.settings().codexMagpieExtraArgs ?? "",
    };
    const home = profile.home;
    const environment = this.guardianEnvironment({
      ...this.environment,
      CODEX_HOME: home,
      CODEX_PROXY_BYPASS: "1",
    });
    const command = this.codexMagpieCommand(environment, profile.extraArgs);
    const guardianDirectory = path.join(
      this.options.dataDirectory,
      "codex-magpie-guardian",
      `process-${randomUUID()}`,
    );
    const generation: AcpGeneration = {
      id: path.basename(guardianDirectory),
      directory: guardianDirectory,
    };
    const { child, stop, nativePid } = this.startGuardedSharedProcess({
      label: "codex-magpie",
      guardianDirectory,
      argv: [command.executable, ...command.args],
      cwd: this.options.dataDirectory,
      environment: command.environment,
      cleanupAllowed: () => !this.acpGenerationInUse(generation.id),
    });
    // Same startup registration as AGY ACP: the native app-server PID is stoppable before its
    // initialize reply arrives.
    register({ nativePid, stop });
    try {
      const cloudcliUser = environment.CLOUDCLI_USER?.trim();
      const connection = await CodexMagpieProcess.connect(child, stop, {
        clientName: cloudcliUser ? `cloudcli-codex-${cloudcliUser}` : undefined,
        nativePid,
      });
      this.codexMagpieGenerations.set(connection, generation);
      return connection;
    } catch (error) {
      // A failed initialize must reclaim the whole guarded group, not leave an orphan. If the
      // guardian cannot confirm exit, keep refusing new app-servers just like AGY ACP does.
      const reaped = await stop();
      if (!reaped) {
        this.codexMagpieBlockedPid = nativePid();
        this.codexMagpieBlocked = new AcpTransportError({
          kind: "shutdown",
          message: "上一个 Codex Magpie app-server 未能确认退出，拒绝启动新进程",
          exitCode: null,
          signal: null,
        });
      }
      throw error;
    }
  }

  /**
   * Executes one `codex-magpie` turn on the shared app-server. Cancellation and the hard timeout
   * abort only this run: the adapter interrupts its own threadId+turnId and unsubscribes, while
   * sibling threads on the same process keep running.
   */
  private launchCodexMagpie(
    worker: WorkerRecord,
    run: WorkerRun,
    runDirectory: string,
    prompt: string,
    previous: WorkerRun | null,
    safeEnvironment: NodeJS.ProcessEnv,
    extraArgs: string,
  ): void {
    const profile: CodexMagpieProfile = { home: run.home, extraArgs };
    const command = this.codexMagpieCommand(
      {
        ...safeEnvironment,
        CODEX_HOME: profile.home,
        CODEX_PROXY_BYPASS: "1",
      },
      profile.extraArgs,
    );
    this.captureCodexBaseline(run);
    this.store.saveRun(run);
    const specPath = path.join(runDirectory, "spec.json");
    fs.writeFileSync(
      specPath,
      JSON.stringify({
        argv: [command.executable, ...command.args],
        cwd: worker.cwd,
        prompt,
        timeoutSeconds: run.timeoutSeconds,
        runDirectory,
        executable: command.executable,
        codexAppServer: {
          threadSource: "cloudcli_worker_codex_magpie",
          threadId: run.nativeSessionId,
        },
      }),
      { mode: 0o600 },
    );

    let slot: LazyProcess<CodexMagpieProcess>;
    try {
      slot = this.codexMagpieSlot();
    } catch (error) {
      // A blocked or draining slot is a transport condition; the admission failure must keep that
      // code instead of collapsing into the generic WORKSPACE_FAILED bucket.
      throw error instanceof AcpTransportError
        ? new WorkerFailure("ACP_TRANSPORT_CLOSED", error.message)
        : error;
    }
    // One shared app-server serves exactly one profile (CODEX_HOME + fixed overrides). A busy
    // process keeps a differently-profiled run queued; an idle process is recycled through the
    // slot's existing drain so the next acquire spawns the new profile only after group exit.
    const current = this.codexMagpieProfile;
    if (current === null) {
      this.codexMagpieProfile = profile;
    } else if (!this.sameCodexMagpieProfile(current, profile)) {
      // Detaches a live connection into the existing draining promise; acquire() waits for it.
      if (slot.isActive) slot.recycleIdle();
      this.codexMagpieProfile = profile;
    }
    const controller = new AbortController();
    let stopReason: AcpSessionEvidence["reason"] | null = null;
    let stopError: string | null = null;
    let turnStarted = false;
    let settled = false;
    const triggerStop = (reason: "cancelled" | "timeout", error?: string): void => {
      // A confirmed terminal outcome already ended this turn; a later hard timer or stop request
      // must not relabel it as an unconfirmed cancellation.
      if (settled) return;
      if (stopReason === null) {
        stopReason = reason;
        if (error) stopError = error;
      }
      if (!controller.signal.aborted) controller.abort();
    };

    let resolveEnded!: () => void;
    const ended = new Promise<void>((resolve) => (resolveEnded = resolve));
    const handle: RunHandle = {
      runId: run.id,
      workerId: worker.id,
      ownerId: worker.ownerId,
      requestStop: (reason = "cancelled") => triggerStop(reason),
      ended,
      resolveEnded,
      finalized: false,
      holdNotification: false,
      stopRequested: false,
      progress: newProgress(),
      expectedSessionId: run.nativeSessionId,
      expectedAction: previous ? "resume" : "new",
      lastProgressSave: 0,
    };
    this.handles.set(run.id, handle);

    let hardTimer: NodeJS.Timeout | undefined;
    if (run.timeoutSeconds && run.timeoutSeconds > 0) {
      hardTimer = setTimeout(
        () => triggerStop("timeout", "超过硬超时 " + run.timeoutSeconds + " 秒"),
        run.timeoutSeconds * 1000,
      );
      hardTimer.unref?.();
    }

    void (async () => {
      let finished = false;
      let error: string | null = null;
      let connection: CodexMagpieProcess | null = null;
      let leaseHeld = false;
      let leasePending: Promise<CodexMagpieProcess> | null = null;
      let leased = false;
      let enteredRun = false;
      try {
        if (!controller.signal.aborted) {
          // beginTask() increments the slot's active count before it waits for a spawn, so the
          // release must be armed first: a failed handshake still ends the task and starts idle.
          leaseHeld = true;
          const acquisition = slot.beginTask();
          leasePending = acquisition;
          // A cancellation during spawn/initialize must stop this run immediately; the late
          // acquire only releases its lease and never starts a turn on an abandoned connection.
          connection = await new Promise<CodexMagpieProcess>((resolve, reject) => {
            if (controller.signal.aborted) {
              reject(new Error("已取消"));
              return;
            }
            const onAbort = () => reject(new Error("已取消"));
            controller.signal.addEventListener("abort", onAbort, { once: true });
            acquisition.then(
              (value) => {
                controller.signal.removeEventListener("abort", onAbort);
                leased = true;
                resolve(value);
              },
              (failure) => {
                controller.signal.removeEventListener("abort", onAbort);
                reject(failure);
              },
            );
          });
          const generation = this.codexMagpieGenerations.get(connection);
          if (generation) this.recordAcpGeneration(runDirectory, generation);
          if (!controller.signal.aborted) {
            enteredRun = true;
            const result = await connection.run({
              cwd: worker.cwd,
              sessionId: run.nativeSessionId,
              prompt,
              model: run.model,
              effort: run.effort,
              signal: controller.signal,
              // The adapter confirms the outcome before its bounded unsubscribe wait; disarming
              // the hard timeout here keeps a slow thread close from turning a completed turn
              // into a TIMEOUT. Errors forwarded by run() are still applied below.
              onSteerReady: steer => { handle.steer = steer; },
              onTurnSettled: () => {
                delete handle.steer;
                settled = true;
                clearTimeout(hardTimer);
              },
              onEvent: (event) => {
                if (event.type === "turn.started") turnStarted = true;
                try {
                  appendLog(
                    runDirectory,
                    "events",
                    Buffer.from(JSON.stringify(event) + "\n", "utf8"),
                  );
                } catch (writeError) {
                  if (stopReason === null) {
                    stopReason = "error";
                    stopError = "日志写入失败: " + String(writeError);
                  }
                  triggerStop("cancelled", stopError ?? undefined);
                  return;
                }
                this.onEventObject(handle, event);
              },
            });
            finished = result.finished;
            error = result.error;
          }
        }
      } catch (runError) {
        error = runError instanceof Error ? runError.message : String(runError);
      } finally {
        clearTimeout(hardTimer);
        if (leaseHeld) {
          if (leased) slot.endTask();
          else if (leasePending)
            void leasePending.then(
              () => {
                slot.endTask();
                // A queued run with another profile may have been skipped while this aborted
                // lease was still counted; releasing it is the point where it can start.
                if (!this.storeClosed) void this.dispatch();
              },
              () => {
                slot.endTask();
                if (!this.storeClosed) void this.dispatch();
              },
            );
          else slot.endTask();
        }
      }
      if (this.storeClosed) return;
      let sessionClosed = finished || !enteredRun;
      if (!sessionClosed && connection !== null && !connection.alive) {
        // The connection died or the slot was force-closed after this run entered. The shared
        // reaper is the only evidence that its process group actually exited, so wait for it
        // instead of persisting an unknown stop for a group that is already gone.
        sessionClosed = await connection.reap();
      }
      const evidence: AcpSessionEvidence = {
        kind: "acp_session",
        reason: stopReason ?? "exit",
        // A finished run that still reports an error failed natively; treating it as exit 0 would
        // relabel thread/setup failures as PROTOCOL_INVALID in finalizeRun.
        exitCode: finished ? (error ? 1 : 0) : null,
        signal: null,
        startedAt: run.startedAt,
        finishedAt: new Date(this.now()).toISOString(),
        // A confirmed terminal turn or a released thread proves this run no longer owns a turn.
        // A spawn/handshake failure before `run()` never started one; only an entered run whose
        // interrupt/exit is unconfirmed must stay unknown.
        sessionClosed,
        promptStarted: turnStarted,
        error: stopError ?? error,
      };
      try {
        this.writeRunEvidence(runDirectory, evidence);
      } catch (writeError) {
        process.stderr.write(
          "worker codex-magpie final evidence write failed: " + String(writeError) + "\n",
        );
      }
      this.finalizeRun(run.id, evidence, null);
    })();
  }

  /** Executes an AGY turn on the shared ACP process, with session-scoped cancellation. */
  private launchAgyAcp(
    worker: WorkerRecord,
    run: WorkerRun,
    runDirectory: string,
    prompt: string,
    previous: WorkerRun | null,
    safeEnvironment: NodeJS.ProcessEnv,
  ): void {
    const command = this.agyAcpCommand(safeEnvironment);
    const { configOptions } = planAgyAcpConfig({ model: run.model, effort: run.effort });
    const sessionId = previous?.nativeSessionId ?? null;

    // Persist the launch spec (same observability contract as native guardians); the ACP agent
    // runs in the shared process, so this is the only per-run record of the prompt and choices.
    fs.writeFileSync(
      path.join(runDirectory, "spec.json"),
      JSON.stringify({
        argv: [command.executable, ...command.args],
        cwd: worker.cwd,
        prompt,
        timeoutSeconds: run.timeoutSeconds,
        runDirectory,
        acp: { sessionId, configOptions },
      }),
      { mode: 0o600 },
    );

    let session: AcpSessionHandle | null = null;
    let stopReason: AcpSessionEvidence["reason"] | null = null;
    let stopError: string | null = null;
    let cancelTriggered = false;
    let promptStarted = false;
    let leaseReleased = false;
    let exitWatch: Promise<boolean> | null = null;
    let hardTimer: NodeJS.Timeout | undefined;
    let settleTimer: NodeJS.Timeout | undefined;
    let forceSettle!: () => void;
    // Hard timeout/cancel is bounded: an ACP server that ignores session/cancel must not keep a
    // run "running" forever. The race below settles it unconfirmed (unknown), never as stopped.
    const settled = new Promise<void>((resolve) => (forceSettle = resolve));

    const triggerStop = (reason: "cancelled" | "timeout", error?: string): void => {
      if (stopReason === null) {
        stopReason = reason;
        if (error) stopError = error;
      }
      if (cancelTriggered) return;
      cancelTriggered = true;
      if (session && !session.closed) {
        void session.cancel({ graceMs: 1500 }).catch(() => {});
      }
      if (!promptStarted) {
        // No turn exists yet: setup is interrupted, not an unconfirmable prompt. Settle now and
        // let its late acquire/open result close only its own session when it eventually arrives.
        forceSettle();
      } else {
        settleTimer = setTimeout(() => forceSettle(), 4000);
        settleTimer.unref?.();
      }
    };

    let resolveEnded!: () => void;
    const ended = new Promise<void>((resolve) => (resolveEnded = resolve));
    const handle: RunHandle = {
      runId: run.id,
      workerId: worker.id,
      ownerId: worker.ownerId,
      requestStop: (reason = "cancelled") => triggerStop(reason),
      ended,
      resolveEnded,
      finalized: false,
      holdNotification: false,
      stopRequested: false,
      progress: newProgress(),
      expectedSessionId: sessionId,
      expectedAction: previous ? "resume" : "new",
      lastProgressSave: 0,
    };
    this.handles.set(run.id, handle);

    if (run.timeoutSeconds && run.timeoutSeconds > 0) {
      hardTimer = setTimeout(
        () => triggerStop("timeout", "超过硬超时 " + run.timeoutSeconds + " 秒"),
        run.timeoutSeconds * 1000,
      );
      hardTimer.unref?.();
    }

    let acceptingEvents = true;
    const emitAcpEvent = (event: AcpEvent): void => {
      // Late setup/close results after terminal evidence must not append to an ended run.
      if (!acceptingEvents) return;
      try {
        appendLog(runDirectory, "events", Buffer.from(JSON.stringify(event) + "\n", "utf8"));
      } catch (error) {
        if (stopReason === null) {
          stopReason = "error";
          stopError = "日志写入失败: " + String(error);
        }
        triggerStop("cancelled", stopError ?? undefined);
        return;
      }
      this.onAcpEvent(handle, event);
    };

    const emitInitFailure = (error: unknown): void => {
      emitAcpEvent({
        protocol: "acp",
        type: "acp_error",
        stage:
          error instanceof AcpTransportError && error.failure.kind === "protocol_error"
            ? "protocol"
            : "initialize",
        code:
          error instanceof AcpTransportError
            ? error.failure.kind === "protocol_error"
              ? "PROTOCOL_INVALID"
              : error.errorCode
            : error instanceof AcpProtocolError || error instanceof AcpConfigError
              ? error.errorCode
              : error instanceof AcpRpcError
                ? error.rpcCode
                : null,
        message: acpErrorText(error),
      });
    };

    void (async () => {
      let slot: LazyAcpProcess | null = null;
      let conn: AcpConnection | null = null;
      let sessionClosed = false;
      let exitCode: number | null = 0;
      let signal: string | null = null;
      let setupAbandoned = false;
      const acquired: { conn: AcpConnection | null } = { conn: null };
      const releaseLease = (): void => {
        if (leaseReleased) return;
        leaseReleased = true;
        slot?.endTask();
      };
      try {
        slot = this.agyAcpSlot();
        const setup = (async (): Promise<AcpSessionHandle | null> => {
          acquired.conn = await slot!.beginTask();
          const generation = this.acpGenerations.get(acquired.conn);
          if (generation) this.recordAcpGeneration(runDirectory, generation);
          if (cancelTriggered) return null;
          const opened = await acquired.conn.openSession({
            cwd: worker.cwd,
            sessionId,
            configOptions,
            onEvent: emitAcpEvent,
            timeoutMs: ACP_SETUP_TIMEOUT_MS,
            shouldAbort: () => cancelTriggered,
          });
          if (cancelTriggered) {
            if (!opened.closed) await opened.close().catch(() => {});
            return null;
          }
          return opened;
        })();
        const setupOutcome = await Promise.race([
          setup.then((value) => ({ kind: "ready" as const, value })),
          settled.then(() => ({ kind: "settled" as const })),
        ]);
        if (setupOutcome.kind === "settled") {
          // The run stops now without a prompt. The late acquire/open still owns its lease and
          // may only close its own session; it must never start the prompt or touch siblings.
          setupAbandoned = true;
          sessionClosed = true;
          exitCode = 0;
          void setup
            .then(async (late) => {
              if (late && !late.closed) await late.close().catch(() => {});
            })
            .catch(() => {})
            .finally(releaseLease);
          return;
        }
        conn = acquired.conn;
        session = setupOutcome.value;
        if (!session || !conn) {
          sessionClosed = true;
          exitCode = 0;
          return;
        }
        if (cancelTriggered) {
          await session.close().catch(() => {});
          sessionClosed = true;
          return;
        }
        handle.steer = session.steer;
        promptStarted = true;
        const outcome = await Promise.race([
          session.prompt(prompt).then(() => "prompt" as const),
          settled.then(() => "settled" as const),
        ]);
        if (outcome === "settled") {
          // Best-effort detach; the prompt was never confirmed finished, so evidence stays false
          // until this exact shared process generation's guardian confirms group exit.
          await session.close().catch(() => {});
          sessionClosed = false;
          exitCode = 0;
          exitWatch = conn.whenReaped();
          return;
        }
        await session.close();
        sessionClosed = true;
        exitCode = 0;
      } catch (error) {
        const activeConn = acquired.conn;
        if (error instanceof AcpTransportError) {
          exitCode = error.failure.exitCode;
          signal = error.failure.signal;
          stopError = stopError ?? error.message;
          if (!activeConn) emitInitFailure(error);
          // Reap/confirm the broken process group exited before finalizing so replacement runs never race it.
          sessionClosed = activeConn ? await activeConn.reap() : true;
        } else {
          exitCode = 0;
          stopError = stopError ?? acpErrorText(error);
          if (!activeConn) emitInitFailure(error);
          if (session && !session.closed) {
            await session.close().catch(() => {});
          }
          sessionClosed = true;
        }
      } finally {
        acceptingEvents = false;
        clearTimeout(hardTimer);
        clearTimeout(settleTimer);
        // Session cleanup is complete here; the last task starts the AGY idle clock.
        if (!setupAbandoned) releaseLease();
        const evidence: AcpSessionEvidence = {
          kind: "acp_session",
          reason: stopReason ?? "exit",
          exitCode,
          signal,
          startedAt: run.startedAt,
          finishedAt: new Date(this.now()).toISOString(),
          sessionClosed,
          promptStarted,
          error: stopError,
        };
        try {
          this.writeRunEvidence(runDirectory, evidence);
        } catch (writeError) {
          process.stderr.write(
            "worker acp final evidence write failed: " + String(writeError) + "\n",
          );
        }
        if (!this.storeClosed) {
          this.finalizeRun(run.id, evidence, null);
        }
        if (exitWatch) {
          const watch = exitWatch;
          void watch
            .then((reaped) => {
              if (!reaped || this.storeClosed) return;
              const current = this.store.run(run.id);
              if (!current || current.status !== "unknown") return;
              const confirmed: AcpSessionEvidence = {
                ...evidence,
                sessionClosed: true,
                groupExited: true,
              };
              this.writeRunEvidence(runDirectory, confirmed);
              this.finalizeRun(run.id, confirmed, null);
            })
            .catch(() => {});
        }
      }
    })();
  }

  private writeRunEvidence(runDirectory: string, evidence: RunEvidence): void {
    const target = path.join(runDirectory, "final.json");
    const temporary = `${target}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify(evidence), { mode: 0o600 });
    fs.renameSync(temporary, target);
  }

  private guardianCommand(): string[] {
    if (this.options.guardianCommand?.length) return [...this.options.guardianCommand];
    const override = clean(this.environment.CLOUDCLI_WORKER_GUARDIAN);
    if (override) return [process.execPath, override];
    return [
      process.execPath,
      fileURLToPath(new URL("./guardian.mjs", import.meta.url)),
    ];
  }

  /**
   * Merges the selected config's Codex env first, then strips control tokens from the final
   * native environment. A config deleted after a terminal run falls back to the inherited env.
   */
  private nativeEnvironment(
    type: WorkerType,
    config: WorkerConfig | null,
  ): NodeJS.ProcessEnv {
    if (type === "codex")
      return codexEnvironment(this.environment, {
        env: config?.codex?.env ?? {},
      });
    return this.guardianEnvironment(this.environment);
  }

  /** Removes every plugin control token before the native CLI or guardian can inherit it. */
  private guardianEnvironment(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
    const environment: NodeJS.ProcessEnv = { ...base };
    for (const key of Object.keys(environment))
      if (key.startsWith("CLOUDCLI_PLUGIN_")) delete environment[key];
    return environment;
  }

  private executable(
    type: WorkerType,
    environment: NodeJS.ProcessEnv = this.environment,
  ): string {
    if (type === "geminidock") {
      if (!this.geminidockEnabled || !this.geminidockExecutable)
        throw new WorkerFailure("WORKER_TYPE_DISABLED", "GeminiDock Worker 未启用");
      return this.geminidockExecutable;
    }
    const injected = this.options.executablePaths?.[type];
    if (injected) return path.resolve(injected);
    return resolveExecutable(type, environment);
  }

  private userHome(): string {
    return (
      clean(this.environment.HOME) ??
      clean(this.environment.USERPROFILE) ??
      os.homedir()
    );
  }

  /** Consumes an already-validated in-process `AcpEvent` without JSON round-tripping or re-validation. */
  private onAcpEvent(handle: RunHandle, event: AcpEvent): void {
    if (this.storeClosed) return;
    const run = this.store.run(handle.runId);
    if (!run || TERMINAL.includes(run.status)) return;
    trackProgress("agy", event, handle.progress);
    const identityChanged = event.type === "acp_session" && !run.nativeSessionId;
    if (identityChanged) run.nativeSessionId = event.sessionId;
    this.recordProgress(handle, run, identityChanged, "agy");
  }

  private onEventLine(handle: RunHandle, line: string): void {
    let event: unknown;
    try {
      event = JSON.parse(line);
    } catch {
      return;
    }
    this.onEventObject(handle, event);
  }

  /** Applies one already-parsed native event; shared by guardian lines and in-process turns. */
  private onEventObject(handle: RunHandle, event: unknown): void {
    if (this.storeClosed) return;
    const run = this.store.run(handle.runId);
    if (!run || TERMINAL.includes(run.status)) return;
    const worker = this.store.worker(handle.workerId);
    trackProgress(worker?.type ?? "dsh", event, handle.progress);
    let identityChanged = false;
    const value = event as Record<string, unknown> | null;
    if (worker && !run.nativeSessionId) {
      if (worker.type === "dsh" || worker.type === "pi") {
        const id = value?.type === "session"
          ? (worker.type === "pi" ? value.id : value.sessionId)
          : null;
        const cwd = value?.type === "session" ? value.cwd : null;
        if (
          typeof id === "string" &&
          id.trim() &&
          path.basename(id) === id &&
          typeof cwd === "string" &&
          path.isAbsolute(cwd) &&
          path.resolve(cwd) === path.resolve(worker.cwd)
        ) {
          run.nativeSessionId = id;
          identityChanged = true;
        }
      } else if (
        (worker.type === "codex" || worker.type === "codex-magpie") &&
        value?.type === "thread.started" &&
        typeof value.thread_id === "string" &&
        value.thread_id.trim()
      ) {
        run.nativeSessionId = value.thread_id.trim();
        identityChanged = true;
        if (
          worker.type === "codex-magpie" &&
          typeof value.thread_path === "string" &&
          path.isAbsolute(value.thread_path)
        )
          run.nativeSessionFile = value.thread_path;
      } else if (worker.type === "agy" && value?.event === "init") {
        const init =
          value.init && typeof value.init === "object" && !Array.isArray(value.init)
            ? (value.init as Record<string, unknown>)
            : null;
        const id = value.conversation_id;
        const cwd = init?.cwd;
        if (
          typeof id === "string" &&
          id.trim() &&
          path.basename(id) === id &&
          typeof cwd === "string" &&
          path.isAbsolute(cwd) &&
          path.resolve(cwd) === path.resolve(worker.cwd)
        ) {
          run.nativeSessionId = id;
          identityChanged = true;
        }
      }
    }
    this.recordProgress(handle, run, identityChanged, worker?.type);
  }

  private recordProgress(
    handle: RunHandle,
    run: WorkerRun,
    identityChanged: boolean,
    type: WorkerType | undefined,
  ): void {
    run.progress.steps = handle.progress.steps ? handle.progress.steps : null;
    run.progress.phase = handle.progress.phase;
    run.progress.currentTool = handle.progress.currentTool;
    run.progress.lastEventAt = new Date(this.now()).toISOString();
    if (run.status === "starting") run.status = "running";
    const timestamp = this.now();
    const important =
      identityChanged ||
      TOOL_PROGRESS_PHASES.has(handle.progress.phase ?? "") ||
      handle.progress.phase === "acp_session" ||
      handle.progress.phase === "acp_prompt_result" ||
      handle.progress.phase === "turn_end" ||
      handle.progress.phase === "turn.completed" ||
      handle.progress.phase === "turn.failed" ||
      handle.progress.phase === "final" ||
      handle.progress.phase === "result" ||
      handle.progress.phase === "error";
    if (important || timestamp - handle.lastProgressSave >= 250) {
      handle.lastProgressSave = timestamp;
      this.store.saveRun(run, identityChanged && type === "agy" ? run.nativeSessionId : null);
      this.emitChanged(run.workerId);
    }
  }

  /** Persists the exact shared ACP generation in the run's existing spec before any session RPC. */
  private recordAcpGeneration(runDirectory: string, generation: AcpGeneration): void {
    const specPath = path.join(runDirectory, "spec.json");
    const spec = JSON.parse(fs.readFileSync(specPath, "utf8")) as Record<string, unknown>;
    const acp =
      spec.acp && typeof spec.acp === "object" && !Array.isArray(spec.acp)
        ? (spec.acp as Record<string, unknown>)
        : {};
    spec.acp = { ...acp, generationId: generation.id };
    const temporary = `${specPath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify(spec), { mode: 0o600 });
    fs.renameSync(temporary, specPath);
  }

  /** Reads a run's persisted generation link; malformed or historical specs have none. */
  private acpGenerationForRun(run: WorkerRun): AcpGeneration | null {
    const worker = this.store.worker(run.workerId);
    if (!worker) return null;
    let root: string | null = null;
    if (worker.type === "codex-magpie") root = "codex-magpie-guardian";
    else if (
      run.nativeProtocol === "acp" &&
      (worker.type === "pi" || worker.type === "agy")
    )
      root = `${worker.type}-acp-guardian`;
    if (!root) return null;
    try {
      const spec = JSON.parse(
        fs.readFileSync(path.join(this.runDirectory(run.workerId, run.id), "spec.json"), "utf8"),
      ) as Record<string, unknown> | null;
      const acp =
        spec?.acp && typeof spec.acp === "object" && !Array.isArray(spec.acp)
          ? (spec.acp as Record<string, unknown>)
          : null;
      const id = acp?.generationId;
      if (
        typeof id !== "string" ||
        !id.startsWith("process-") ||
        path.basename(id) !== id
      )
        return null;
      return {
        id,
        directory: path.join(this.options.dataDirectory, root, id),
      };
    } catch {
      return null;
    }
  }

  private readAcpGenerationEvidence(run: WorkerRun): RunEvidence | null {
    const generation = this.acpGenerationForRun(run);
    if (!generation) return null;
    try {
      const finalFile = path.join(generation.directory, "final.json");
      if (fs.lstatSync(finalFile).isSymbolicLink()) return null;
      const value = JSON.parse(fs.readFileSync(finalFile, "utf8")) as Record<string, unknown> | null;
      if (
        !value ||
        value.groupExited !== true ||
        !["exit", "timeout", "cancelled", "disconnect", "error"].includes(String(value.reason))
      )
        return null;
      return value as RunEvidence;
    } catch {
      return null;
    }
  }

  /** True while an occupying run still needs this generation's confirmed guardian evidence. */
  private acpGenerationInUse(generationId: string): boolean {
    for (const run of this.store.activeRuns()) {
      if (!OCCUPYING.includes(run.status)) continue;
      if (this.acpGenerationForRun(run)?.id === generationId) return true;
    }
    return false;
  }

  private readEvidence(runId: string): RunEvidence | null {
    if (this.storeClosed) return null;
    const run = this.store.run(runId);
    if (!run) return null;
    let perRun: RunEvidence | null = null;
    try {
      const value = JSON.parse(
        fs.readFileSync(path.join(this.runDirectory(run.workerId, runId), "final.json"), "utf8"),
      ) as Record<string, unknown> | null;
      if (value && typeof value === "object") {
        if (value.kind === "acp_session" && typeof value.sessionClosed === "boolean")
          perRun = value as AcpSessionEvidence;
        else if (
          (value.kind === undefined || value.kind === "guardian") &&
          typeof value.groupExited === "boolean"
        )
          perRun = value as RunEvidence;
      }
    } catch {
      /* Missing per-run evidence may still be recoverable from its persisted generation. */
    }
    if (perRun?.kind === "acp_session") {
      if (perRun.sessionClosed) return perRun;
      // A confirmed generation group exit proves the turn is closed, but it must not overwrite
      // the per-run outcome (timeout, cancellation, or its error).
      const generation = this.readAcpGenerationEvidence(run);
      if (!generation) return perRun;
      return {
        ...perRun,
        sessionClosed: true,
        groupExited: true,
      };
    }
    if (perRun) return perRun;
    // A service killed during an active turn has no per-run final; its exact generation's
    // confirmed guardian evidence supplies the existing disconnect/interrupted outcome.
    const generation = this.readAcpGenerationEvidence(run);
    if (!generation) return null;
    return {
      kind: "acp_session",
      reason: generation.reason,
      exitCode: generation.exitCode,
      signal: generation.signal,
      startedAt: generation.startedAt ?? run.startedAt,
      finishedAt: generation.finishedAt,
      sessionClosed: true,
      groupExited: true,
      error: generation.error,
    };
  }

  //------------------ TERMINAL STATE ----------------

  /**
   * Applies one terminal outcome. Unknown evidence keeps the slot and leaves the record open so
   * a later guardian exit or verified recovery can settle it.
   */
  private finalizeRun(
    runId: string,
    evidence: RunEvidence | null,
    spawnError: string | null,
  ): void {
    if (this.storeClosed) return;
    const run = this.store.run(runId);
    if (!run || TERMINAL.includes(run.status)) return;
    const worker = this.store.worker(run.workerId);
    if (!worker) return;
    const handle = this.handles.get(runId);
    if (handle?.finalized) return;
    if (handle) handle.finalized = true;
    // A live handle carries the exact expected identity and action for this launch, including
    // explicit null / "new" for a first run. Handle-less recovery passes expectedAction: null so
    // a recovered brand-new ACP session with a persisted sessionId is never misclassified as resume.
    const expectedSessionId = handle ? handle.expectedSessionId : run.nativeSessionId;
    const expectedAction = handle ? handle.expectedAction : null;
    const parsed =
      run.status === "queued"
        ? null
        : this.parseRun(worker, run, expectedSessionId, expectedAction);
    let status: WorkerStatus;
    let error: WorkerFailure | null = null;
    let hold = handle?.holdNotification ?? false;
    if (this.owners.get(worker.ownerId)?.owner.paused) hold = true;
    const evidenceConfirmed = evidence ? isEvidenceConfirmed(evidence) : false;
    if (!evidence) {
      if (spawnError) {
        status = "failed";
        error = new WorkerFailure("GUARDIAN_SPAWN_FAILED", spawnError);
      } else {
        status = "unknown";
        error = new WorkerFailure(
          "EVIDENCE_MISSING",
          "未找到监护进程的最终退出证据，运行状态未知",
        );
      }
    } else if (!evidenceConfirmed) {
      status = "unknown";
      error = new WorkerFailure(
        "STOP_UNCONFIRMED",
        evidence.kind === "acp_session"
          ? "无法确认 ACP 会话已经结束"
          : "无法确认原生进程组已经退出",
      );
    } else if (evidence.reason === "cancelled") {
      status = "cancelled";
      error = new WorkerFailure("CANCELLED", "运行已取消");
    } else if (evidence.reason === "timeout") {
      status = "failed";
      error = new WorkerFailure("TIMEOUT", evidence.error || "运行超过硬超时");
    } else if (evidence.reason === "error") {
      status = "failed";
      error = new WorkerFailure(
        "GUARDIAN_ERROR",
        evidence.error || "监护进程报告执行错误",
      );
    } else if (evidence.reason === "disconnect") {
      if (evidence.exitCode === 0 && parsed?.success) status = "completed";
      else {
        status = "interrupted";
        hold = true;
        error = new WorkerFailure(
          "INTERRUPTED",
          parsed?.error || evidence.error || "插件断开时运行尚未成功完成",
        );
      }
    } else if (evidence.exitCode === 0 && parsed?.success) {
      status = "completed";
    } else {
      status = "failed";
      const code =
        parsed?.errorCode === "PROTOCOL_INVALID" ||
        parsed?.errorCode === "ACP_CONFIG_UNSUPPORTED" ||
        parsed?.errorCode === "PI_TRANSCRIPT_UNCONFIRMED" ||
        parsed?.errorCode === "ACP_TRANSPORT_CLOSED" ||
        parsed?.errorCode === "TIMEOUT"
          ? parsed.errorCode
          : evidence.exitCode === 0
            ? (parsed?.errorCode ?? "PROTOCOL_INVALID")
            : "NATIVE_FAILED";
      error = new WorkerFailure(
        code,
        parsed?.error ||
          evidence.error ||
          "原生执行器退出码 " + String(evidence.exitCode),
      );
    }
    // A turn may have ended while its steer receipts were still outstanding when Stop arrived.
    if (status === "completed" && run.status === "stopping" && this.tasks.bindingForRun(worker, run.id)) {
      status = "cancelled";
      error = new WorkerFailure("CANCELLED", "任务已取消，不再续接");
    }
    const newAgySessionId = worker.type === "agy" && !run.nativeSessionId
      ? parsed?.nativeSessionId ?? null
      : null;
    if (parsed) {
      run.nativeSessionId = parsed.nativeSessionId ?? run.nativeSessionId;
      run.nativeSessionFile = parsed.nativeSessionFile ?? run.nativeSessionFile;
      run.finalText = parsed.finalText;
      if (parsed.steerOffset !== undefined) {
        const binding = this.tasks.bindingForRun(worker, run.id);
        const delivered = binding?.attempt.messages?.some(m => m.delivery === "delivered");
        if (delivered || parsed.errorCode === AGY_QUOTA_REACHED) run.steerOffset = parsed.steerOffset;
        if (delivered && status === "completed") {
          const reply = finalAgyTaskOutput((run.finalText ?? "").slice(parsed.steerOffset));
          const report = parseTaskReport(reply, { streamed: true });
          if (!/^WORKER_ASK\s+\S/.test(reply.trim()) &&
              (!report.structured || !report.conclusion || !report.verification || !report.evidence.length)) {
            status = "failed";
            error = new WorkerFailure("STEER_REPORT_MISSING", "追加指令后缺少有效报告，请复核");
          }
        }
      }
      run.usage = parsed.usage;
    }
    run.exitCode = evidence?.exitCode ?? run.exitCode;
    if (!handle && (status === "cancelled" || status === "interrupted")) hold = true;
    run.status = status;
    if (status !== "completed" && run.usage)
      run.usage = { ...run.usage, partial: true };
    if (status !== "unknown") run.finishedAt = new Date(this.now()).toISOString();
    run.error =
      error && status !== "completed" ? { code: error.code, message: error.message } : null;
    run.progress.phase = status;
    run.progress.currentTool = null;
    this.store.saveRun(run, newAgySessionId);
    if (status !== "unknown") this.geminidockRunSlots.delete(runId);
    // Settle a rate-limit cooldown before dispatch can release the next queued item.
    if (worker.type === "agy" && status === "failed")
      this.registerAgyCooldown(
        worker,
        run,
        parsed?.errorCode === AGY_QUOTA_REACHED ? parsed.error : null,
      );
    if (handle) {
      clearTimeout(handle.stopTimer);
      this.handles.delete(runId);
      this.prompts.delete(runId);
      handle.resolveEnded();
    }
    // Record the original report/verification/evidence before notifying; a stale task version is
    // re-checked and dropped instead of advancing the task.
    this.mailTokens.delete(runId);
    const promptStarted = evidence?.promptStarted ?? (status === "completed" || !!run.progress.lastEventAt);
    const next = this.tasks.finish(
      worker,
      run,
      status,
      parsed?.finalText ?? null,
      promptStarted,
    );
    if (status !== "unknown" && next !== "continuing")
      this.notify(worker, run, status, hold);
    this.emitChanged(worker.id);
    if (status !== "unknown") void this.dispatch();
  }

  private parseRun(
    worker: WorkerRecord,
    run: WorkerRun,
    expectedSessionId: string | null,
    expectedAction: "new" | "resume" | null = null,
  ): (ReturnType<typeof parseDsh> & { steerOffset?: number }) | null {
    const events = path.join(this.runDirectory(worker.id, run.id), "events.log");
    // GeminiDock may exit without stdout (failure or timeout) while its per-run state and
    // result file still carry the authoritative outcome, so parse before requiring events.log.
    if (worker.type === "geminidock") {
      try {
        return parseGeminiDock(
          events,
          expectedSessionId,
          worker.cwd,
          this.runDirectory(worker.id, run.id),
        );
      } catch {
        return null;
      }
    }
    if (!fs.existsSync(events)) return null;
    try {
      if (run.nativeProtocol === "acp") {
        if (worker.type === "agy") {
          const parsed = parseAgyAcpRun(
            readEventLines(events),
            expectedSessionId,
            worker.cwd,
            { expectedAction: expectedAction ?? undefined },
          );
          return {
            success: parsed.success,
            nativeSessionId: parsed.validatedSessionId,
            nativeSessionFile: null,
            finalText: parsed.finalText,
            steerOffset: parsed.steerOffset,
            usage: parsed.usage,
            error: parsed.error,
            errorCode: parsed.errorCode,
          };
        }
        return parseHistoricalPiAcp(events, expectedSessionId, worker.cwd, {
          sessionsRoot: run.sessionsRoot,
          sessionFile: run.nativeSessionFile,
          transcriptOffset: run.piTranscriptOffset ?? null,
          userHome: this.userHome(),
          expectedAction,
        });
      }
      if (worker.type === "dsh")
        return parseDsh(events, expectedSessionId, worker.cwd, run.sessionsRoot);
      if (worker.type === "codex" || worker.type === "codex-magpie")
        return parseCodex(events, expectedSessionId, {
          baseline: run.codexUsageBaseline ?? null,
          sessionFile: run.nativeSessionFile,
          sessionsRoot: run.sessionsRoot,
        });
      if (worker.type === "agy")
        return parseAgy(events, expectedSessionId, worker.cwd);
      return parsePi(
        events,
        expectedSessionId,
        worker.cwd,
        run.nativeSessionFile ??
          path.join(run.sessionsRoot, run.id + ".jsonl"),
      );
    } catch {
      return null;
    }
  }

  private finishAdmissionFailure(run: WorkerRun, failure: unknown): void {
    this.geminidockRunSlots.delete(run.id);
    this.releaseGeminidockLock(run.id);
    const current = this.store.run(run.id);
    if (!current || TERMINAL.includes(current.status)) return;
    const message = failure instanceof Error ? failure.message : String(failure);
    const code = failure instanceof WorkerFailure ? failure.code : "WORKSPACE_FAILED";
    current.status = "failed";
    current.finishedAt = new Date(this.now()).toISOString();
    current.error = { code, message };
    current.progress.phase = "failed";
    this.store.saveRun(current);
    const worker = this.store.worker(current.workerId);
    if (worker) {
      this.tasks.finish(worker, current, "failed", null, false);
      this.notify(worker, current, "failed", false);
      this.emitChanged(worker.id);
    }
    this.prompts.delete(current.id);
    void this.dispatch();
  }

  private notify(
    worker: WorkerRecord,
    run: WorkerRun,
    status: WorkerNotification["status"],
    hold: boolean,
    reminderSummary?: string,
  ): void {
    const notifications = this.store.notifications().filter((item) => item.runId === run.id);
    const reminder = status === "running";
    // Timed reviews may repeat; each run still has only one terminal result.
    if (!reminder && notifications.some((item) => item.status !== "running" && item.status !== "blocked")) return;
    // A result supersedes a reminder still waiting behind the parent's user queue.
    // Keep its history, but only the result should automatically wake that parent.
    if (!reminder) for (const item of notifications) {
      if (item.status !== "running" || item.delivery !== "pending") continue;
      item.delivery = "held";
      this.store.updateNotification(item);
    }
    const fields = this.tasks.notificationFields(worker, run);
    const summary =
      reminderSummary ??
      (status === "completed"
        ? completedSummary(run, worker.type, Boolean(fields.taskId))
        : runTaskName(worker, run) +
          " " +
          status +
          (run.steerOffset !== undefined && run.error
            ? ": " + run.error.message
            : run.finalText
            ? ": " + run.finalText.replace(/\s+/g, " ").slice(0, 240)
            : run.error
              ? ": " + run.error.message
              : ""));
    const notification: WorkerNotification = {
      id: randomUUID(),
      ownerId: worker.ownerId,
      workerId: worker.id,
      runId: run.id,
      summary,
      status,
      createdAt: new Date(this.now()).toISOString(),
      delivery: hold ? "held" : "pending",
      batchId: null,
      ...fields,
    };
    if (run.error?.code === AGY_QUOTA_REACHED) notification.summary = run.error.message;
    if (
      notification.status === "failed" &&
      fields.next &&
      !notification.summary.includes(fields.next)
    )
      notification.summary += `。下一步：${fields.next}`;
    if (notification.reason?.startsWith("WAITING_INPUT: ")) {
      notification.status = "waiting_input";
      const options = notification.question?.options;
      notification.summary =
        "请用 worker_task_update action=answer，notes 填答复，或选择 abandon" +
        (options?.length ? "；选项：" + options.join(" / ") : "");
    }
    this.store.saveNotification(notification);
    this.emitNotification(notification);
  }

  //------------------ TASK GRAPH --------------

  /**
   * Sends one message to a task, or to a selector group (`@all`, `@idle`, an engine, or
   * `@worktree:<workerId>`). Without `followUpId` this keeps the historical synchronous
   * per-task receipt. With `followUpId` it creates independent read-only follow-up tasks for
   * terminal results and returns their new identities, or a reason each target was skipped.
   */
  sendTaskMessage(
    ownerId: string,
    planId: string,
    to: string[],
    text: string,
  ): TaskMessageDelivery[];
  sendTaskMessage(
    ownerId: string,
    planId: string,
    to: string[],
    text: string,
    followUpId: string,
  ): Promise<TaskFollowUpOutcome[]>;
  sendTaskMessage(
    ownerId: string,
    planId: string,
    to: string[],
    text: string,
    followUpId?: string,
  ): TaskMessageReceipt[] | Promise<TaskFollowUpOutcome[]>;
  sendTaskMessage(
    ownerId: string,
    planId: string,
    to: string[],
    text: string,
    followUpId?: string,
  ): TaskMessageReceipt[] | Promise<TaskFollowUpOutcome[]> {
    const owner = this.requireOwner(ownerId);
    if (owner.paused) throw new WorkerFailure("OWNER_PAUSED", "owner 已暂停");
    this.assertProjectWorkersAllowed(owner, this.store.settings());
    const scope = this.taskScope(owner);
    if (followUpId === undefined) {
      const { ids, skipped } = this.selectMessageTargets(
        scope,
        planId,
        to,
        null,
        false,
      );
      return [
        ...ids.map((id) => this.enqueueMessage(scope, planId, id, text, null)),
        ...skipped,
      ];
    }
    if (!followUpId.trim())
      throw new WorkerFailure("INVALID_INPUT", "followUpId 不能为空");
    return this.followUpTasks(owner, scope, planId, to, text, followUpId.trim());
  }

  /** Every task in one plan/owner scope, closed results included, paged through the panel. */
  private planTaskSummaries(
    scope: WorkerTaskScope,
    planId: string,
  ): WorkerTaskSummary[] {
    const items: WorkerTaskSummary[] = [];
    let cursor: string | undefined;
    for (;;) {
      const page = this.taskLedger.panel({
        parentSessionId: scope.parentSessionId,
        projectId: scope.projectId,
        cursor,
        limit: 200,
      });
      items.push(...page.items.filter((task) => task.planId === planId));
      if (!page.nextCursor) break;
      cursor = page.nextCursor;
    }
    return items;
  }

  /** True when no native run for this task is still occupying its checkout. */
  private taskIdle(task: WorkerTaskSummary): boolean {
    const worker = task.workerId ? this.store.worker(task.workerId) : null;
    // A retained ledger result without a live Worker row has no active native process.
    if (!worker) return true;
    const latest = this.store.latestRun(worker.id);
    return !latest || !ACTIVE_REFERENCES.includes(latest.status);
  }

  /** The task's current attempt really succeeded; a failed/waiting result is never a follow-up. */
  private taskSucceeded(
    scope: WorkerTaskScope,
    task: WorkerTaskSummary,
  ): boolean {
    if (!task.runId) return false;
    const attempt = this.taskLedger.taskAttempt(
      scope,
      task.taskId,
      task.version,
    );
    return attempt?.status === "succeeded" || attempt?.status === "reused";
  }

  /**
   * Expands selectors to concrete task ids. Overlapping selectors and duplicate ids collapse to
   * one delivery; the sender is always excluded. `@idle` is only valid for an explicit follow-up,
   * and a follow-up never targets another follow-up (so replaying one key cannot chain new asks).
   */
  private selectMessageTargets(
    scope: WorkerTaskScope,
    planId: string,
    to: string[],
    fromTaskId: string | null,
    forFollowUp: boolean,
  ): {
    ids: string[];
    skipped: TaskSelectorSkip[];
  } {
    const ids = new Set<string>();
    const skipped: TaskSelectorSkip[] = [];
    const skip = (taskId: string, reason: string) =>
      skipped.push({ taskId, queued: false, skipped: true, reason });
    let tasks: WorkerTaskSummary[] | null = null;
    const planTasks = (): WorkerTaskSummary[] =>
      (tasks ??= this.planTaskSummaries(scope, planId));
    const workerOf = (task: WorkerTaskSummary) =>
      task.workerId ? this.store.worker(task.workerId) : null;
    const add = (task: WorkerTaskSummary) => {
      if (task.taskId !== fromTaskId) ids.add(task.taskId);
    };
    for (const raw of to) {
      const token = raw?.trim();
      if (!token) continue;
      if (!token.startsWith("@")) {
        if (token !== fromTaskId) ids.add(token);
        continue;
      }
      if (forFollowUp && token !== "@idle") {
        skip(token, "追问只支持终态任务ID或 @idle");
        continue;
      }
      if (!forFollowUp && token === "@idle") {
        skip(token, "@idle 需要显式 followUpId 发起独立只读追问");
        continue;
      }
      let matches: WorkerTaskSummary[] = [];
      if (token === "@all") {
        matches = planTasks();
      } else if (token === "@idle") {
        matches = planTasks().filter(
          (task) =>
            (task.status === "review" || task.status === "accepted") &&
            !task.followUp &&
            this.taskIdle(task) &&
            this.taskSucceeded(scope, task),
        );
      } else if (token.startsWith("@worktree:")) {
        const reference = this.store.worker(token.slice("@worktree:".length).trim());
        // The anchor must be a real task in this same plan; a worker from another plan or
        // project never supplies a directory to message.
        if (
          reference &&
          planTasks().some((task) => task.workerId === reference.id)
        ) {
          matches = planTasks().filter((task) => {
            const worker = workerOf(task);
            return Boolean(worker && path.resolve(worker.cwd) === path.resolve(reference.cwd));
          });
        }
      } else {
        const engine = token.slice(1);
        if (SUPPORTED_WORKER_TYPES.includes(engine as SupportedWorkerType)) {
          matches = planTasks().filter((task) => workerOf(task)?.type === engine);
        }
      }
      // A normal group message only reaches tasks that can actually accept a steer now.
      if (!forFollowUp)
        matches = matches.filter((task) => task.status === "running");
      const matchedBeforeSender = matches.length > 0;
      if (fromTaskId)
        matches = matches.filter((task) => task.taskId !== fromTaskId);
      if (!matches.length) {
        skip(
          token,
          matchedBeforeSender
            ? "选择器只匹配到发送者"
            : "选择器没有匹配到同计划任务",
        );
        continue;
      }
      for (const task of matches) add(task);
    }
    return { ids: [...ids], skipped };
  }

  /**
   * Creates independent read-only follow-up tasks through the normal submit path. Each task
   * references one completed attempt in this plan and reuses that task's execution project; it
   * never resumes the writable native session and never becomes a dependency of the original.
   */
  private async followUpTasks(
    owner: WorkerOwner,
    scope: WorkerTaskScope,
    planId: string,
    to: string[],
    text: string,
    followUpId: string,
  ) {
    const { ids, skipped } = this.selectMessageTargets(
      scope,
      planId,
      to,
      null,
      true,
    );
    type Outcome =
      | {
          taskId: string;
          sourceTaskId: string;
          version: number;
          status: string;
          created: boolean;
          followUpId: string;
        }
      | { taskId: string; sourceTaskId: string; skipped: true; reason: string };
    const outcomes: Outcome[] = skipped.map((item) => ({
      taskId: item.taskId,
      sourceTaskId: item.taskId,
      skipped: true,
      reason: item.reason,
    }));
    const skip = (sourceTaskId: string, reason: string) =>
      outcomes.push({ taskId: sourceTaskId, sourceTaskId, skipped: true, reason });
    const pending: { source: WorkerTaskSummary; task: WorkerTaskSubmitItem }[] = [];
    for (const sourceTaskId of ids) {
      const source = this.taskLedger.taskSummary(scope, sourceTaskId);
      if (!source || source.planId !== planId) {
        skip(sourceTaskId, "任务不存在或不在该计划");
        continue;
      }
      if (source.followUp) {
        skip(sourceTaskId, "追问任务不能再作为追问目标");
        continue;
      }
      if (
        (source.status !== "review" && source.status !== "accepted") ||
        !source.runId ||
        !this.taskSucceeded(scope, source)
      ) {
        skip(sourceTaskId, "仅成功完成且可引用的任务可以追问");
        continue;
      }
      const detail = this.taskLedger.panelResult(scope, sourceTaskId);
      if (!detail) {
        skip(sourceTaskId, "任务详情不可用");
        continue;
      }
      const taskId =
        "followup-" +
        createHash("sha256")
          .update(
            [
              planId,
              followUpId,
              sourceTaskId,
              source.version,
              source.runId,
            ].join("\u0000"),
          )
          .digest("hex")
          .slice(0, 24);
      // The workspace is deliberately not part of the key: a task created before its worktree
      // was cleaned must still be reused by the same follow-up id afterwards.
      const existing = this.taskLedger.taskSummary(scope, taskId);
      if (existing) {
        const prior = this.taskLedger.panelResult(scope, taskId);
        if (
          existing.followUp?.taskId !== sourceTaskId ||
          !prior ||
          prior.task.prompt.trim() !== text.trim()
        ) {
          skip(
            sourceTaskId,
            "FOLLOWUP_CONFLICT: 同一 followUpId 已用于不同内容",
          );
          continue;
        }
        outcomes.push({
          taskId,
          sourceTaskId,
          version: existing.version,
          status: existing.status,
          created: false,
          followUpId,
        });
        continue;
      }
      const worker = source.workerId
        ? this.store.worker(source.workerId)
        : null;
      const projectId = detail.task.workspace.projectId;
      // Always resolve the live target mapping before creating a new follow-up: a disabled,
      // removed, or remapped project must skip this source instead of carrying the old report
      // into a different checkout. This also runs when the original cwd still exists.
      let resolvedRoot: string;
      try {
        resolvedRoot = this.resolveProjectPath(owner, detail.task.workspace);
      } catch (error) {
        skip(
          sourceTaskId,
          error instanceof Error ? error.message : String(error),
        );
        continue;
      }
      const attempt = detail.attempts.find(
        (item) => item.version === source.version && item.runId === source.runId,
      );
      const previousRoot =
        attempt?.workspace?.projectPath ?? worker?.workspace.projectPath;
      if (
        projectId !== undefined &&
        previousRoot !== undefined &&
        path.resolve(resolvedRoot) !== path.resolve(previousRoot)
      ) {
        skip(
          sourceTaskId,
          "目标项目目录已变更，不能把原结果送到另一个目录",
        );
        continue;
      }
      // Prefer the original checkout while it is still usable. After cleanup (or when the
      // Worker row is gone) fall back to the current root of the same valid target; never
      // create a new worktree and never re-run setup.
      const originalUsable =
        worker !== null &&
        !this.store.workerCleanedAt(worker.id) &&
        fs.existsSync(worker.cwd);
      const cwd = originalUsable ? worker!.cwd : resolvedRoot;
      const workspace: WorkerStartWorkspace = {
        mode: "existing",
        cwd,
        ...(projectId !== undefined ? { projectId } : {}),
      };
      pending.push({
        source,
        task: {
          taskId,
          taskName: `追问: ${source.taskName}`,
          prompt: text,
          acceptance: "只读回答，不修改任何文件；给出结论、验证和证据",
          workspace,
          writePaths: [],
          followUp: {
            taskId: sourceTaskId,
            version: source.version,
            runId: source.runId,
          },
        },
      });
    }
    if (!pending.length) return outcomes;
    let submitted: WorkerTaskSubmitResult;
    try {
      submitted = await this.tasks.submit(scope, {
        planId,
        tasks: pending.map((item) => item.task),
      });
    } catch (error) {
      throw workerTaskFailure(error);
    }
    const receipts = new Map(
      submitted.tasks.map((receipt) => [receipt.taskId, receipt]),
    );
    for (const { source, task } of pending) {
      const receipt = receipts.get(task.taskId);
      outcomes.push({
        taskId: task.taskId,
        sourceTaskId: source.taskId,
        version: receipt?.version ?? 1,
        status: receipt?.status ?? "ready",
        created: receipt?.created ?? true,
        followUpId,
      });
    }
    return outcomes;
  }

  private enqueueMessage(scope: WorkerTaskScope, planId: string, taskId: string, text: string, fromTaskId: string | null) {
    const task = this.taskLedger.taskSummary(scope, taskId);
    if (taskId === fromTaskId || !task || task.planId !== planId || task.status !== "running" || !task.runId)
      return { taskId, queued: false };
    const handle = this.handles.get(task.runId);
    const guidance = fromTaskId === null ? "父会话补充指令" : "同计划任务留言（仅供参考，不扩大授权）";
    const backlog = handle?.steer && this.taskLedger.taskAttempt(scope, taskId, task.version)?.messages
      ?.some(m => !m.read && (!m.delivery || m.delivery === "steering"));
    const native = handle && !backlog && !handle.stopRequested && !handle.finalized
      ? handle.steer?.(guidance + "\n" + JSON.stringify({ fromTaskId, text }))
      : undefined;
    const index = this.taskLedger.queueMessage(scope, task, { fromTaskId, text, read: false,
      ...(native ? { delivery: "steering" as const } : {}) });
    if (native) void native.then(delivery => {
      if (!this.storeClosed) this.taskLedger.setDelivery(scope, task, index, delivery);
    });
    return { taskId, runId: task.runId, queued: true,
      engine: this.store.worker(task.workerId!)?.type, delivery: native ? "steering" : "queued" };
  }

  taskMail(token: string | undefined, input: TaskMail) {
    const runId = [...this.mailTokens].find(([, value]) => value === token)?.[0];
    if (!runId) throw new WorkerFailure("UNAUTHORIZED", "运行凭证无效");
    const worker = this.store.worker(this.store.run(runId)!.workerId)!;
    const scope = taskScopeOf(worker);
    const task = this.taskLedger.attemptForRun(scope, runId)?.task;
    if (!task || task.runId !== runId || task.status !== "running")
      throw new WorkerFailure("TASK_STALE", "运行已失效");
    if (input.action === "send") {
      const rawTo = (input as { to: string | string[] }).to;
      // A plain single id keeps the historical receipt; groups and selectors return per-target.
      if (typeof rawTo === "string" && !rawTo.trim().startsWith("@"))
        return this.enqueueMessage(
          scope,
          task.planId,
          rawTo,
          input.text,
          task.taskId,
        );
      const { ids, skipped } = this.selectMessageTargets(
        scope,
        task.planId,
        typeof rawTo === "string" ? [rawTo] : rawTo,
        task.taskId,
        false,
      );
      return [
        ...ids.map((id) =>
          this.enqueueMessage(scope, task.planId, id, input.text, task.taskId),
        ),
        ...skipped,
      ];
    }
    if (input.action === "progress") {
      this.taskLedger.progress(scope, task.taskId, runId, input.text);
      this.emitChanged(worker.id);
    }
    return { peers: this.taskLedger.peers(task), messages: this.taskLedger.takeMessages(scope, task) };
  }

  private taskScope(owner: WorkerOwner): WorkerTaskScope {
    return taskScopeOf(owner);
  }

  /** Newest registered owner generation for a task scope; waiting work follows the live owner. */
  private taskOwner(scope: WorkerTaskScope): WorkerOwner | null {
    let found: WorkerOwner | null = null;
    for (const registered of this.owners.values())
      if (
        registered.owner.parentSessionId === scope.parentSessionId &&
        registered.owner.projectId === scope.projectId
      )
        found = registered.owner;
    return found;
  }

  async submitTasks(
    ownerId: string,
    input: WorkerTaskSubmitInput,
  ): Promise<WorkerTaskSubmitResult> {
    const owner = this.requireOwner(ownerId);
    if (owner.paused)
      throw new WorkerFailure("OWNER_PAUSED", "owner 已暂停，不接受新任务");
    this.assertProjectWorkersAllowed(owner, this.store.settings());
    try {
      return await this.tasks.submit(this.taskScope(owner), input);
    } catch (error) {
      throw workerTaskFailure(error);
    }
  }

  updateTask(ownerId: string, input: WorkerTaskUpdateInput & { action: "retry"; view: "compact" }): Promise<WorkerTaskCompactReceipt>;
  updateTask(ownerId: string, input: WorkerTaskUpdateInput & { action: "retry"; view?: undefined }): Promise<WorkerTaskUpdateResult>;
  updateTask(ownerId: string, input: ImmediateTaskUpdate & { view: "compact" }): WorkerTaskCompactReceipt;
  updateTask(ownerId: string, input: ImmediateTaskUpdate & { view?: undefined }): WorkerTaskUpdateResult;
  updateTask(ownerId: string, input: WorkerTaskUpdateInput): WorkerTaskUpdateResponse | Promise<WorkerTaskUpdateResponse>;
  updateTask(
    ownerId: string,
    input: WorkerTaskUpdateInput,
  ): WorkerTaskUpdateResponse | Promise<WorkerTaskUpdateResponse> {
    const owner = this.requireOwner(ownerId);
    const scope = this.taskScope(owner);
    const before = this.taskLedger.taskSummary(scope, input.taskId);
    // Reassignment must name a live, enabled config; otherwise the next launch would only fail
    // admission and leave the task blocked instead of applying the explicit decision.
    if (input.configId !== undefined) {
      const config = configById(this.store.settings(), input.configId);
      if (!config)
        throw new WorkerFailure("CONFIG_NOT_FOUND", "worker 配置不存在");
      if (!config.enabled)
        throw new WorkerFailure("WORKER_TYPE_DISABLED", "该 worker 配置已停用");
    }
    // Rework creates a new run immediately. A previous run that still occupies its paths without
    // a confirmed stop (unknown after restart, or stopping with no live handle) must not be
    // bypassed by a second Worker: refuse until recover()/stop confirmation releases it.
    if ((input.action === "rework" || input.action === "answer") && before?.runId) {
      const previous = this.store.run(before.runId);
      if (
        previous &&
        (previous.status === "unknown" ||
          (previous.status === "stopping" && !this.handles.has(previous.id)))
      )
        throw new WorkerFailure(
          "TASK_RUN_UNCONFIRMED",
          "上一次运行尚未确认停止，需先完成恢复或确认停止后再重做",
        );
    }
    let result: WorkerTaskUpdateResult;
    try {
      result = this.taskLedger.update(scope, input);
    } catch (error) {
      throw workerTaskFailure(error);
    }
    // Rework/abandon supersede the attempt behind the current runId. Abandon keeps that runId in
    // its history, so the same-version attempt — not a changed runId — decides whether a run is
    // this task's own: a reused attempt borrows the producing task's run, which must keep running
    // for that task. Handoff only appends confirmed artifacts, so it neither cancels the run nor
    // creates a new ready version.
    const previousRunId = before?.runId ?? null;
    const current =
      previousRunId && before
        ? this.taskLedger.taskAttempt(scope, input.taskId, before.version)
        : null;
    const attempt = current?.runId === previousRunId ? current : null;
    if (
      previousRunId &&
      attempt?.kind === "run" &&
      (input.action === "rework" || input.action === "abandon")
    )
      this.cancelTaskRun(previousRunId, "TASK_SUPERSEDED");
    // Any decision may unblock dependents: accept/handoff supply reviewed artifacts and rework
    // publishes the next version. The pump only launches tasks the ledger marks ready.
    const pass = this.tasks.pump(scope);
    void this.dispatch();
    if (input.action === "retry") {
      return pass.then(() => this.taskReceipt(ownerId, input, this.taskLedger.retryResult(scope, input.taskId)));
    }
    return this.taskReceipt(ownerId, input, result);
  }

  private taskReceipt(ownerId: string, input: WorkerTaskUpdateInput, result: WorkerTaskUpdateResult) {
    const ack = this.ackTaskEvent(ownerId, input);
    if (input.view === "compact")
      return {
        taskId: result.task.taskId,
        version: result.task.version,
        status: result.task.status,
        runId: result.task.runId,
        workerId: result.task.workerId,
        affected: result.affected,
        ...(input.action === "retry" && result.task.reason
          ? { attention: result.task.attention, reason: result.task.reason } : {}),
        ...(ack ? { ack } : {}),
      };
    return { ...result, ...(ack ? { ack } : {}) };
  }

  taskSnapshot(ownerId: string, query: WorkerTaskSnapshotQuery): WorkerTaskSnapshot {
    const scope = this.taskScope(this.requireOwner(ownerId));
    return this.taskLedger.snapshot(scope, query);
  }

  taskResult(
    ownerId: string,
    query: WorkerTaskResultQuery & { full: true },
  ): WorkerTaskResultSummary;
  taskResult(
    ownerId: string,
    query: WorkerTaskResultQuery & { view?: undefined },
  ): WorkerTaskResultSummary;
  taskResult(
    ownerId: string,
    query: WorkerTaskResultQuery & { view: "compact" | "report"; full?: false },
  ): WorkerTaskCompactResult;
  taskResult(
    ownerId: string,
    query: WorkerTaskResultQuery,
  ): WorkerTaskResultSummary | WorkerTaskCompactResult;
  taskResult(
    ownerId: string,
    query: WorkerTaskResultQuery,
  ): WorkerTaskResultSummary | WorkerTaskCompactResult {
    const scope = this.taskScope(this.requireOwner(ownerId));
    const result = this.taskLedger.result(scope, query);
    if (!result) throw new WorkerFailure("TASK_NOT_FOUND", "任务不存在或尝试已过期");
    return result;
  }

  /**
   * UI panel over one ledger: global, project, or parent-session scope, settled tasks included.
   * Every row carries its own scope, so a cross-project list never borrows another task's reason.
   */
  taskPanel(query: WorkerTaskPanelQuery): WorkerTaskPage<WorkerTaskSummary> {
    return this.taskLedger.panel(query);
  }

  taskPanelResult(query: WorkerTaskPanelFilter, taskId: string): WorkerTaskDetail {
    const { projectId, parentSessionId } = query;
    if (!projectId || !parentSessionId)
      throw new WorkerFailure(
        "TASK_SCOPE_REQUIRED",
        "任务详情需要 projectId 与 parentSessionId",
      );
    const scope: WorkerTaskScope = { projectId, parentSessionId };
    const detail = this.taskLedger.panelResult(scope, taskId);
    if (!detail) throw new WorkerFailure("TASK_NOT_FOUND", "任务不存在");
    return detail;
  }

  //------------------ QUERIES ----------------

  state(query: WorkerStateQuery = {}): WorkerStateSnapshot {
    const workers = this.store
      .workers(query)
      .filter((worker) => worker.type !== "dsh");
    const counts = {
      dsh: Object.fromEntries(STATUSES.map((status) => [status, 0])),
      pi: Object.fromEntries(STATUSES.map((status) => [status, 0])),
      codex: Object.fromEntries(STATUSES.map((status) => [status, 0])),
      "codex-magpie": Object.fromEntries(STATUSES.map((status) => [status, 0])),
      agy: Object.fromEntries(STATUSES.map((status) => [status, 0])),
      geminidock: Object.fromEntries(STATUSES.map((status) => [status, 0])),
      total: Object.fromEntries(STATUSES.map((status) => [status, 0])),
    } as WorkerStateSnapshot["counts"];
    for (const worker of workers) {
      const status = worker.latestRun?.status;
      if (!status) continue;
      (counts[worker.type] as Record<WorkerStatus, number>)[status]++;
      counts.total[status]++;
    }
    const ids = new Set(workers.map((worker) => worker.id));
    const notifications =
      query.projectId || query.parentSessionId
        ? this.store.notifications().filter((item) => ids.has(item.workerId) ||
            (item.status === "blocked" && (!query.projectId || query.projectId === item.projectId)
              && (!query.parentSessionId || query.parentSessionId === item.parentSessionId)))
        : this.store.notifications();
    return {
      workers,
      counts,
      settings: this.store.settings(),
      configUsage: this.store.configUsage(),
      notifications,
    };
  }

  /**
   * Active overview: occupied and queued workers plus the first page of terminal history and
   * notifications. Terminal workers move out of `workers` so callers never have to filter the
   * two lists themselves. `liveTasks` is the same scope's full open-task graph, unpaged and
   * accompanied by real run evidence; it is read-only and never starts or changes a task.
   */
  overview(query: WorkerStateQuery = {}): WorkerOverviewSnapshot {
    const workers = this.store.activeWorkers(query);
    return {
      workers,
      settings: this.store.settings(),
      configUsage: this.store.configUsage(),
      agyCooldownUntil: this.agyCooldownUntil(),
      agyCooldowns: this.agyCooldowns(),
      agyQuota: this.agyQuotaState,
      finished: this.finishedHistory(query),
      notifications: this.notificationHistory(query),
      liveTasks: this.taskLedger.liveGraph(query),
    };
  }

  /** Minimal activity rows used by the existing UI; `queued` stays visible for client checks. */
  activity(query: WorkerStateQuery = {}): WorkerActivitySnapshot {
    const workers = this.store.activeWorkers(query).map((worker) => ({
      id: worker.id,
      projectId: worker.projectId,
      parentSessionId: worker.parentSessionId,
      latestRun: { status: worker.latestRun!.status },
    }));
    return { workers };
  }

  /** One history page; cursors are opaque and pages hold at most 20 items. */
  history(
    query: WorkerHistoryQuery,
  ): WorkerHistoryPage<WorkerRecord | WorkerHistoryNotification> {
    const cursor = this.decodeCursor(query.cursor);
    if (query.kind === "finished") {
      const page = this.store.finishedPage(query, cursor, 20);
      const last = page.items[page.items.length - 1];
      return {
        items: page.items,
        nextCursor:
          page.hasMore && last
            ? this.encodeCursor(
                last.latestRun?.finishedAt ?? last.createdAt ?? "",
                last.id,
              )
            : null,
      };
    }
    if (query.kind === "notifications") {
      const page = this.store.notificationsPage(query, cursor, 20);
      const last = page.items[page.items.length - 1];
      return {
        items: page.items,
        nextCursor:
          page.hasMore && last
            ? this.encodeCursor(last.createdAt ?? "", last.id)
            : null,
      };
    }
    throw new WorkerFailure(
      "INVALID_INPUT",
      "kind 必须是 finished 或 notifications",
    );
  }

  private finishedHistory(
    query: WorkerStateQuery,
  ): WorkerHistoryPage<WorkerRecord> {
    return this.history({ ...query, kind: "finished" }) as WorkerHistoryPage<WorkerRecord>;
  }

  private notificationHistory(
    query: WorkerStateQuery,
  ): WorkerHistoryPage<WorkerHistoryNotification> {
    return this.history({
      ...query,
      kind: "notifications",
    }) as WorkerHistoryPage<WorkerHistoryNotification>;
  }

  private decodeCursor(cursor?: string): WorkerHistoryCursor | null {
    if (!cursor) return null;
    try {
      const value = JSON.parse(
        Buffer.from(cursor, "base64url").toString("utf8"),
      ) as { t?: unknown; i?: unknown };
      if (typeof value.t === "string" && value.t && typeof value.i === "string" && value.i)
        return { time: value.t, id: value.i };
    } catch {
      /* fall through to the validation failure */
    }
    throw new WorkerFailure("INVALID_CURSOR", "cursor 无效");
  }

  private encodeCursor(time: string, id: string): string {
    return Buffer.from(JSON.stringify({ t: time, i: id })).toString("base64url");
  }

  //------------------ AGY COOLDOWN ----------------

  /** The AGY pool rules own every grouping, deadline, and model choice; this only feeds them. */
  private agyContext(): AgyLimitContext {
    return {
      store: this.store,
      now: this.now(),
      statuses: this.agyPoolStatuses,
    };
  }

  /** Active pool cooldowns as ISO deadlines, earliest first; a legacy row counts per pool. */
  agyCooldowns(): AgyQuotaCooldown[] {
    return agyPoolCooldowns(this.agyContext());
  }

  /**
   * Earliest active agy deadline across every pool as an ISO string, or null when new agy starts
   * may proceed in at least their own pool.
   */
  agyCooldownUntil(): string | null {
    const until = agyEarliestDeadline(this.agyContext());
    return until === null ? null : new Date(until).toISOString();
  }

  /** Wakes dispatch when the earliest stored deadline expires, re-arming across Node's timer ceiling. */
  private scheduleAgyWake(): void {
    if (this.closing || this.storeClosed) return;
    if (this.cooldownTimer) {
      clearTimeout(this.cooldownTimer);
      this.cooldownTimer = null;
    }
    const until = agyEarliestDeadline(this.agyContext());
    if (until === null) return;
    const remaining = until - this.now();
    const timer = setTimeout(() => {
      this.cooldownTimer = null;
      if (this.closing || this.storeClosed) return;
      // The expired pool can start now even if another pool's later deadline stays armed, so
      // wake startable runs and only then re-arm for whatever deadline remains.
      this.scheduleAgyWake();
      void this.dispatch();
    }, Math.min(remaining, MAX_TIMEOUT_MS));
    timer.unref?.();
    this.cooldownTimer = timer;
  }

  /**
   * Reads the failed run's own evidence (or its classified quota message) into its pool's SQLite
   * deadline. The run itself stays failed and resumable; the stored maximum survives restarts and
   * is shared by every CloudCLI instance using this data directory.
   */
  private registerAgyCooldown(
    worker: WorkerRecord,
    run: WorkerRun,
    classifiedQuotaText: string | null = null,
  ): void {
    const applied = registerAgyFailure({
      store: this.store,
      now: this.now(),
      model: run.model,
      text:
        classifiedQuotaText ??
        readAgyFailureText(this.runDirectory(worker.id, run.id)),
      classified: classifiedQuotaText !== null,
    });
    if (!applied) return;
    this.scheduleAgyWake();
    this.emitChanged(worker.id);
  }

  /** Pool judgement for a fresh start of this config; null keeps other engines untouched. */
  private agyStartPlan(
    config: WorkerConfig,
    requestedModel: string | null,
    effort: string | null,
  ): AgyStartPlan | null {
    if (config.type !== "agy") return null;
    return planAgyStart(this.agyContext(), {
      candidates: agyStartCandidates(config),
      requestedModel,
      effort,
    });
  }

  get(workerId: string, ownerId?: string): { worker: WorkerRecord; runs: WorkerRun[] } {
    const worker = this.ownedWorker(ownerId, workerId);
    return { worker, runs: this.store.runs(worker.id) };
  }

  // The inferred return type stays the single description of this shape: the MCP boundary
  // projects it without declaring a second public contract.
  context(ownerId: string) {
    const owner = this.requireOwner(ownerId);
    const snapshot = this.state({
      projectId: owner.projectId,
      parentSessionId: owner.parentSessionId,
    });
    return {
      owner,
      plan: this.store.plan(owner.parentSessionId, owner.projectId),
      projectWorkers: this.projectWorkerAccess(owner, snapshot.settings),
      // MCP context is model-visible; configs are projected without Codex env/extra args.
      settings: this.mcpSettings(snapshot.settings),
      counts: snapshot.counts,
      activeWorkers: snapshot.workers.filter((worker) =>
        worker.latestRun ? OCCUPYING.includes(worker.latestRun.status) : false,
      ),
      notifications: snapshot.notifications,
    };
  }

  /** Credential-free settings view: Codex configs expose only the selected service. */
  private mcpSettings(settings: WorkerSettings): WorkerMcpSettings {
    return {
      configs: settings.configs.map((config) => ({
        id: config.id,
        name: config.name,
        type: config.type,
        enabled: config.enabled,
        roles: [...config.roles],
        concurrency: config.concurrency,
        hardTimeoutSeconds: config.hardTimeoutSeconds,
        model: config.model,
        effort: config.effort,
        ...(config.type === "codex"
          ? { codex: { modelProvider: config.codex?.modelProvider ?? null } }
          : {}),
      })),
      defaultConfigId: settings.defaultConfigId,
      defaultWorkerType: settings.defaultWorkerType,
      geminidockEnabled: settings.geminidockEnabled === true,
      enabled: settings.enabled,
      roles: settings.roles,
      concurrency: settings.concurrency,
      defaults: settings.defaults,
      retentionDays: settings.retentionDays,
      softReminderSeconds: settings.softReminderSeconds,
      softReminderSteps: settings.softReminderSteps,
      hardTimeoutSeconds: settings.hardTimeoutSeconds,
    };
  }

  /** Saves Markdown validated by the MCP boundary; ownership comes from the authenticated caller. */
  savePlan(ownerId: string, content: string, taskId?: string): WorkerPlan {
    const owner = this.requireOwner(ownerId);
    if (taskId === undefined) {
      const plan: WorkerPlan = { content, updatedAt: new Date(this.now()).toISOString() };
      this.store.savePlan(owner.parentSessionId, owner.projectId, plan);
      return plan;
    }
    return this.store.transaction(() => {
      const existing = this.store.plan(owner.parentSessionId, owner.projectId);
      if (!existing) {
        throw new WorkerFailure(
          "PLAN_NOT_FOUND",
          "当前会话与项目尚无已保存计划，请先用 content 保存完整计划",
        );
      }
      const plan: WorkerPlan = {
        content: replacePlanTaskSection(existing.content, taskId, content),
        updatedAt: new Date(this.now()).toISOString(),
      };
      this.store.savePlan(owner.parentSessionId, owner.projectId, plan);
      return plan;
    });
  }

  notificationsForWorker(
    workerId: string,
    ownerId: string,
  ): WorkerNotification[] {
    const worker = this.ownedWorker(ownerId, workerId);
    return this.store
      .notifications()
      .filter((item) => item.workerId === worker.id);
  }

  notificationsForScope(ownerId: string): WorkerNotification[] {
    const owner = this.requireOwner(ownerId);
    return this.store.notifications().filter((item) => {
      if (item.status === "blocked")
        return item.projectId === owner.projectId && item.parentSessionId === owner.parentSessionId;
      const worker = this.store.worker(item.workerId);
      return (
        worker !== null &&
        worker.parentSessionId === owner.parentSessionId &&
        worker.projectId === owner.projectId
      );
    });
  }

  logs(workerId: string, query: WorkerLogQuery, ownerId?: string) {
    const worker = this.ownedWorker(ownerId, workerId);
    if (query.stream !== "events" && query.stream !== "stderr")
      throw new WorkerFailure("INVALID_STREAM", "stream 必须是 events 或 stderr");
    const run = query.runId
      ? this.store.run(query.runId)
      : this.store.latestRun(worker.id);
    if (!run || run.workerId !== worker.id)
      throw new WorkerFailure("RUN_NOT_FOUND", "运行记录不存在");
    return readLogPage(this.runDirectory(worker.id, run.id), query.stream, {
      cursor: query.cursor,
      before: query.before,
      limit: query.limit,
      done: TERMINAL.includes(run.status),
      tail: query.tail === true,
    });
  }

  /**
   * The prompt one run was launched with. `prompt.md` in the run directory is the durable
   * record; a run that is still queued has not written it yet and falls back to the accepted
   * prompt held in memory. No record means null, never the task name or a current config value.
   */
  input(workerId: string, query: WorkerRunQuery, ownerId?: string): WorkerRunInput {
    const worker = this.ownedWorker(ownerId, workerId);
    const run = query.runId
      ? this.store.run(query.runId)
      : this.store.latestRun(worker.id);
    if (!run || run.workerId !== worker.id)
      throw new WorkerFailure("RUN_NOT_FOUND", "运行记录不存在");
    const file = path.join(this.runDirectory(worker.id, run.id), "prompt.md");
    if (fs.existsSync(file)) return { prompt: fs.readFileSync(file, "utf8") };
    return { prompt: this.prompts.get(run.id) ?? null };
  }

  async wait(
    workerId: string,
    timeoutSeconds: number,
    ownerId?: string,
  ): Promise<{ worker: WorkerRecord; run: WorkerRun }> {
    const worker = this.ownedWorker(ownerId, workerId);
    const deadline =
      this.now() + Math.min(MAX_WAIT_MS, Math.max(1, timeoutSeconds) * 1000);
    for (;;) {
      const current = this.store.worker(worker.id);
      const run = this.store.latestRun(worker.id);
      if (!current || !run)
        throw new WorkerFailure("WORKER_NOT_FOUND", "worker 不存在");
      if (TERMINAL.includes(run.status) || this.now() >= deadline)
        return { worker: current, run };
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  //------------------ CANCEL, PAUSE, RECOVER, CLEANUP ----------------

  async cancel(
    input: WorkerCancelInput,
    source: "ui" | "host" = "ui",
    scopeOwnerId?: string,
  ): Promise<string[]> {
    if (!input || typeof input !== "object")
      throw new WorkerFailure("INVALID_INPUT", "取消请求无效");
    const workers = this.cancelTargets(input, scopeOwnerId);
    if (input.pause) {
      const ownerIds = new Set(workers.map((worker) => worker.ownerId));
      for (const candidate of this.store.owners()) {
        if (scopeOwnerId && candidate.id !== scopeOwnerId) continue;
        if (input.parentSessionId && candidate.parentSessionId !== input.parentSessionId)
          continue;
        if (input.projectId && candidate.projectId !== input.projectId) continue;
        if (
          !input.parentSessionId &&
          !input.projectId &&
          scopeOwnerId === undefined
        )
          continue;
        ownerIds.add(candidate.id);
      }
      if (scopeOwnerId) ownerIds.add(scopeOwnerId);
      for (const ownerId of ownerIds)
        this.setPaused(ownerId, true, "取消并暂停新任务");
    }
    const ids: string[] = [];
    const hold = source === "host" || input.pause === true;
    const stops: Promise<void>[] = [];
    let unconfirmed = false;
    for (const worker of workers) {
      const run = this.store.latestRun(worker.id);
      if (!run || TERMINAL.includes(run.status)) continue;
      ids.push(worker.id);
      if (run.status === "queued") {
        this.finalizeQueued(run, hold);
        continue;
      }
      const handle = this.handles.get(run.id);
      if (!handle) {
        // No live guardian (for example after a restart): cancellation cannot confirm exit.
        run.status = "unknown";
        run.error = {
          code: "STOP_UNCONFIRMED",
          message: "没有可用的监护进程证据，无法确认停止",
        };
        this.store.saveRun(run);
        this.emitChanged(worker.id);
        unconfirmed = true;
        continue;
      }
      handle.holdNotification = hold || handle.holdNotification;
      handle.stopRequested = true;
      run.status = "stopping";
      run.progress.phase = "stopping";
      this.store.saveRun(run);
      this.emitChanged(worker.id);
      handle.requestStop("cancelled");
      stops.push(
        (async () => {
          const settled = await this.settleHandle(handle);
          const current = this.store.run(run.id);
          if (!settled) {
            if (current && !TERMINAL.includes(current.status)) {
              current.status = "unknown";
              current.error = {
                code: "STOP_UNCONFIRMED",
                message: "取消请求已发出，但未确认进程组退出",
              };
              this.store.saveRun(current);
              this.emitChanged(worker.id);
            }
            unconfirmed = true;
            return;
          }
          if (!current || !TERMINAL.includes(current.status)) unconfirmed = true;
        })(),
      );
    }
    await Promise.all(stops);
    if (unconfirmed)
      throw new WorkerFailure(
        "STOP_UNCONFIRMED",
        "至少一个原生进程组尚未确认停止",
      );
    return [...new Set(ids)];
  }

  private cancelTargets(
    input: WorkerCancelInput,
    scopeOwnerId?: string,
  ): WorkerRecord[] {
    const owner = scopeOwnerId
      ? this.owners.get(scopeOwnerId)?.owner ?? this.store.owner(scopeOwnerId)
      : null;
    const inAuthenticatedScope = (worker: WorkerRecord) =>
      !scopeOwnerId ||
      (worker.ownerId === scopeOwnerId &&
        (owner === null ||
          (worker.parentSessionId === owner.parentSessionId &&
            worker.projectId === owner.projectId)));
    const matches = (worker: WorkerRecord) =>
      inAuthenticatedScope(worker) &&
      (!input.projectId || worker.projectId === input.projectId) &&
      (!input.parentSessionId ||
        worker.parentSessionId === input.parentSessionId);
    const workers = this.store.workers().filter((worker) => worker.type !== "dsh");
    if (input.all) return workers.filter(matches);
    if (input.workerIds !== undefined) {
      if (!Array.isArray(input.workerIds) || input.workerIds.some((id) => typeof id !== "string"))
        throw new WorkerFailure("INVALID_INPUT", "workerIds 必须是字符串数组");
      const wanted = new Set(input.workerIds);
      return workers.filter((worker) => wanted.has(worker.id) && matches(worker));
    }
    if (input.projectId === undefined && input.parentSessionId === undefined)
      throw new WorkerFailure(
        "INVALID_CANCEL",
        "取消必须指定 workerIds、all、parentSessionId 或 projectId",
      );
    return workers.filter(matches);
  }

  private finalizeQueued(
    run: WorkerRun,
    hold: boolean,
    reason: { code: string; message: string } = {
      code: "CANCELLED",
      message: "排队中的运行已取消",
    },
  ): void {
    this.geminidockRunSlots.delete(run.id);
    this.releaseGeminidockLock(run.id);
    const worker = this.store.worker(run.workerId);
    run.status = "cancelled";
    run.finishedAt = new Date(this.now()).toISOString();
    run.error = { ...reason };
    run.progress.phase = "cancelled";
    this.store.saveRun(run);
    this.prompts.delete(run.id);
    const queuedHandle = this.handles.get(run.id);
    this.handles.delete(run.id);
    queuedHandle?.resolveEnded();
    if (worker) {
      this.tasks.finish(worker, run, "cancelled", null);
      this.notify(worker, run, "cancelled", hold);
      this.emitChanged(worker.id);
    }
  }

  private setPaused(ownerId: string, paused: boolean, reason?: string): void {
    const stored = this.store.owner(ownerId);
    const registered = this.owners.get(ownerId);
    const owner = registered?.owner ?? stored;
    if (!owner) return;
    const value: WorkerOwner = {
      ...owner,
      paused,
      pausedReason: paused ? reason ?? owner.pausedReason : undefined,
    };
    this.store.saveOwner(value);
    if (registered) registered.owner = value;
    if (paused) this.holdPendingNotifications(ownerId);
  }

  private holdPendingNotifications(ownerId: string): void {
    for (const notification of this.store.notifications(ownerId)) {
      if (notification.delivery !== "pending") continue;
      notification.delivery = "held";
      this.store.updateNotification(notification);
      this.emitNotification(notification);
    }
  }

  async setOwnerPaused(
    ownerId: string,
    paused: boolean,
    reason?: string,
  ): Promise<{ confirmed: true }> {
    if (!this.owners.has(ownerId) && !this.store.owner(ownerId))
      throw new WorkerFailure("OWNER_NOT_FOUND", "owner 未注册");
    this.setPaused(ownerId, paused, reason);
    if (paused) {
      const workers = this.store.workers().filter((worker) => worker.ownerId === ownerId);
      const stops: Promise<void>[] = [];
      for (const worker of workers) {
        if (worker.type === "dsh") continue;
        const run = this.store.latestRun(worker.id);
        if (!run || TERMINAL.includes(run.status)) continue;
        if (run.status === "queued") {
          this.finalizeQueued(run, true);
          continue;
        }
        stops.push(this.stopForHost(worker.id, run));
      }
      const outcomes = await Promise.allSettled(stops);
      const failed = outcomes.find(
        (outcome): outcome is PromiseRejectedResult =>
          outcome.status === "rejected",
      );
      if (failed) throw failed.reason;
    } else {
      void this.dispatch();
    }
    return { confirmed: true };
  }

  private settleHandle(handle: RunHandle): Promise<boolean> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), 12_500);
      void handle.ended.then(() => {
        clearTimeout(timer);
        resolve(true);
      });
    });
  }

  private async stopForHost(workerId: string, run: WorkerRun): Promise<void> {
    const handle = this.handles.get(run.id);
    if (!handle) {
      run.status = "unknown";
      run.error = {
        code: "STOP_UNCONFIRMED",
        message: "没有可用的监护进程证据，无法确认停止",
      };
      this.store.saveRun(run);
      this.emitChanged(workerId);
      throw new WorkerFailure(
        "STOP_UNCONFIRMED",
        "没有可用的监护进程证据，无法确认停止",
      );
    }
    handle.holdNotification = true;
    handle.stopRequested = true;
    run.status = "stopping";
    run.progress.phase = "stopping";
    this.store.saveRun(run);
    this.emitChanged(workerId);
    handle.requestStop("cancelled");
    const settled = await this.settleHandle(handle);
    if (!settled) {
      const current = this.store.run(run.id);
      if (current && !TERMINAL.includes(current.status)) {
        current.status = "unknown";
        current.error = {
          code: "STOP_UNCONFIRMED",
          message: "停止请求已发出，但未确认进程组退出",
        };
        this.store.saveRun(current);
        this.emitChanged(workerId);
      }
      throw new WorkerFailure(
        "STOP_UNCONFIRMED",
        "停止请求已发出，但未确认进程组退出",
      );
    }
    const current = this.store.run(run.id);
    if (!current || !TERMINAL.includes(current.status))
      throw new WorkerFailure(
        "STOP_UNCONFIRMED",
        "监护进程已退出，但运行结果仍为未知",
      );
  }

  async closeInstance(
    appServerInstanceId: string,
    reason: string,
  ): Promise<{ workerIds: string[] }> {
    const owners = this.store
      .owners()
      .filter((owner) => owner.appServerInstanceId === appServerInstanceId);
    for (const owner of owners) this.setPaused(owner.id, true, reason);
    // Authority is gone synchronously even if process cleanup later fails.
    for (const owner of owners) this.retireOwner(owner.id);
    return {
      workerIds: await this.cancelOwners(
        owners.map((owner) => owner.id),
        reason,
      ),
    };
  }

  async closeAll(reason: string): Promise<{ workerIds: string[] }> {
    const ids = new Set(this.store.owners().map((owner) => owner.id));
    for (const worker of this.store.workers()) ids.add(worker.ownerId);
    for (const id of ids) this.setPaused(id, true, reason);
    for (const id of [...this.owners.keys()]) this.retireOwner(id);
    return { workerIds: await this.cancelOwners([...ids], reason) };
  }

  private async cancelOwners(ownerIds: string[], reason: string): Promise<string[]> {
    const ids: string[] = [];
    const stops: Promise<void>[] = [];
    for (const ownerId of ownerIds) {
      const workers = this.store
        .workers()
        .filter((worker) => worker.ownerId === ownerId);
      for (const worker of workers) {
        if (worker.type === "dsh") continue;
        const run = this.store.latestRun(worker.id);
        if (!run || TERMINAL.includes(run.status)) continue;
        // Shutdown and instance retirement leave an unstarted agy run for its cooldown.
        if (run.status === "queued" && worker.type === "agy") continue;
        ids.push(worker.id);
        if (run.status === "queued") this.finalizeQueued(run, true);
        else stops.push(this.stopForHost(worker.id, run));
      }
    }
    void reason;
    const outcomes = await Promise.allSettled(stops);
    if (outcomes.some((outcome) => outcome.status === "rejected"))
      throw new WorkerFailure(
        "STOP_UNCONFIRMED",
        "至少一个原生进程组尚未确认停止",
      );
    return [...new Set(ids)];
  }

  recover(input: WorkerRecoverInput): WorkerRecord {
    this.validateRecover(input);
    const worker = this.store.worker(input.workerId);
    if (!worker) throw new WorkerFailure("WORKER_NOT_FOUND", "worker 不存在");
    const run = this.store.latestRun(worker.id);
    if (!run) throw new WorkerFailure("RUN_NOT_FOUND", "worker 尚无运行记录");
    if (run.status !== "unknown")
      throw new WorkerFailure("RECOVER_NOT_ALLOWED", "只有 unknown 运行可以人工恢复");
    if (this.handles.has(run.id))
      throw new WorkerFailure("PROCESS_ALIVE", "监护进程尚未确认退出，不能恢复");
    run.status = "interrupted";
    run.finishedAt = new Date(this.now()).toISOString();
    run.error = {
      code: "RECOVERED",
      message: input.notes.trim().slice(0, 2000),
    };
    run.progress.phase = "interrupted";
    this.store.saveRun(run);
    this.tasks.finish(worker, run, "interrupted", run.finalText ?? null);
    this.notify(worker, run, "interrupted", true);
    this.emitChanged(worker.id);
    void this.dispatch();
    return this.store.worker(worker.id)!;
  }

  private validateRecover(input: WorkerRecoverInput): void {
    if (!input || typeof input !== "object")
      throw new WorkerFailure("INVALID_INPUT", "恢复请求无效");
    if (typeof input.workerId !== "string" || !input.workerId.trim())
      throw new WorkerFailure("INVALID_INPUT", "workerId 不能为空");
    if (typeof input.notes !== "string" || !input.notes.trim())
      throw new WorkerFailure("INVALID_INPUT", "notes 不能为空");
    if (input.confirmedStopped !== true)
      throw new WorkerFailure("NOT_CONFIRMED", "必须确认原生会话已停止");
  }

  async cleanup(input: WorkerCleanupInput): Promise<WorkerRecord> {
    if (!input || typeof input.workerId !== "string" || !input.workerId.trim())
      throw new WorkerFailure("INVALID_INPUT", "workerId 不能为空");
    const worker = this.store.worker(input.workerId);
    if (!worker) throw new WorkerFailure("WORKER_NOT_FOUND", "worker 不存在");
    const run = this.store.latestRun(worker.id);
    if (run && !TERMINAL.includes(run.status))
      throw new WorkerFailure("ACTIVE_RUN", "worker 尚未停止，不能清理");
    if (this.store.workerCleanedAt(worker.id))
      throw new WorkerFailure("ALREADY_CLEANED", "worktree 已清理");
    const target = realPath(worker.cwd);
    for (const other of this.store.workers()) {
      if (other.type === "dsh") continue;
      if (other.id === worker.id || realPath(other.cwd) !== target) continue;
      const otherRun = this.store.latestRun(other.id);
      if (
        otherRun &&
        ACTIVE_REFERENCES.includes(otherRun.status)
      )
        throw new WorkerFailure(
          "WORKSPACE_IN_USE",
          "同一工作目录仍有活动 worker，拒绝清理",
        );
    }
    await this.workspace.cleanup(worker);
    this.store.markCleaned(worker.id);
    this.emitChanged(worker.id);
    return this.store.worker(worker.id)!;
  }

  //------------------ NOTIFICATIONS ----------------

  /** Keepalive/close policy consults only this exact runtime owner, never another parent's work. */
  hasActiveWorkers(ownerId: string): boolean {
    const owner = this.requireOwner(ownerId);
    return this.store
      .workers({ projectId: owner.projectId, parentSessionId: owner.parentSessionId })
      .filter((worker) => worker.type !== "dsh")
      .some((worker) => worker.ownerId === ownerId
        && Boolean(worker.latestRun && ACTIVE_REFERENCES.includes(worker.latestRun.status)));
  }

  /**
   * Native Codex/Magpie session ids still referenced by any stored run, read-only. The host uses
   * them to protect those sessions from native cleanup until the last reference is pruned.
   */
  retainedCodexWorkerSessionIds(): string[] {
    return this.store.retainedCodexWorkerSessionIds();
  }

  /**
   * True while ending this owner's turn can still be woken by a Worker event: a run that may
   * still notify (`unknown` is excluded because it cannot be confirmed), or an unclaimed
   * pending notification this owner would auto-wake for. Held, delivered, old-owner and
   * already-claimed notifications cannot wake a turn, so they do not make a handoff useful.
   */
  canHandOffTurn(ownerId: string): boolean {
    const owner = this.requireOwner(ownerId);
    if (this.owners.get(ownerId)?.owner.paused) return false;
    const hasRun = this.store
      .workers({ projectId: owner.projectId, parentSessionId: owner.parentSessionId })
      .filter((worker) => worker.type !== "dsh")
      .some((worker) => worker.ownerId === ownerId
        && Boolean(worker.latestRun
          && worker.latestRun.status !== "unknown"
          && ACTIVE_REFERENCES.includes(worker.latestRun.status)));
    if (hasRun) return true;
    return this.store.notifications(ownerId).some((notification) =>
      notification.ownerId === ownerId
      && notification.delivery === "pending"
      && notification.batchId === null);
  }

  notifications(ownerId?: string): WorkerNotification[] {
    return this.store.notifications(ownerId);
  }

  claimNotifications(
    ownerId: string,
    eventIds: string[],
    batchId: string,
  ): { batchId: string; notifications: WorkerNotification[] } {
    if (typeof ownerId !== "string" || !ownerId)
      throw new WorkerFailure("INVALID_OWNER", "ownerId 不能为空");
    const registered = this.owners.get(ownerId);
    if (!registered)
      throw new WorkerFailure("OWNER_NOT_LIVE", "owner 不在当前宿主进程");
    if (registered.owner.paused)
      throw new WorkerFailure("OWNER_PAUSED", "owner 已暂停，不能领取通知");
    if (typeof batchId !== "string" || !batchId.trim())
      throw new WorkerFailure("INVALID_BATCH", "batchId 不能为空");
    if (!Array.isArray(eventIds) || eventIds.some((id) => typeof id !== "string"))
      throw new WorkerFailure("INVALID_INPUT", "eventIds 必须是字符串数组");
    return {
      batchId,
      notifications: this.store.claimNotifications(ownerId, eventIds, batchId),
    };
  }

  settleNotifications(
    batchId: string,
    delivery: WorkerNotificationDelivery,
  ): { settled: true } {
    if (!["delivered", "pending", "held", "unknown"].includes(delivery))
      throw new WorkerFailure("INVALID_DELIVERY", "delivery 值无效");
    this.store.settleBatch(batchId, delivery);
    return { settled: true };
  }

  ack(ownerId: string, eventIds: string[]): { acknowledged: number } {
    if (!Array.isArray(eventIds) || eventIds.some((id) => typeof id !== "string"))
      throw new WorkerFailure("INVALID_INPUT", "eventIds 必须是字符串数组");
    let acknowledged = 0;
    for (const id of eventIds) {
      const item = this.store.notification(id);
      if (!item || !this.canAck(ownerId, item)) continue;
      item.delivery = "delivered";
      this.store.updateNotification(item);
      acknowledged++;
    }
    return { acknowledged };
  }

  /**
   * Acknowledge the one terminal event that matches a successful task update. Reminders
   * (`status: running`), another task/version/run, or an event outside this owner's scope are
   * reported as not acknowledged and never change delivery.
   */
  private ackTaskEvent(
    ownerId: string,
    input: WorkerTaskUpdateInput,
  ): WorkerTaskAck | null {
    if (!input.eventId) return null;
    const item = this.store.notification(input.eventId);
    if (
      !item ||
      !this.canAck(ownerId, item) ||
      item.status === "running" ||
      item.taskId !== input.taskId ||
      item.version !== input.version ||
      (item.runId || null) !== input.runId
    )
      return { eventId: input.eventId, acknowledged: false };
    item.delivery = "delivered";
    this.store.updateNotification(item);
    return { eventId: input.eventId, acknowledged: true };
  }

  private canAck(ownerId: string, item: WorkerNotification): boolean {
    const owner = this.owners.get(ownerId)?.owner ?? this.store.owner(ownerId);
    const worker = this.store.worker(item.workerId);
    return (
      item.ownerId === ownerId ||
      (item.status === "blocked" && owner !== null && item.projectId === owner.projectId && item.parentSessionId === owner.parentSessionId) ||
      (owner !== null && worker !== null && this.inScope(worker, ownerId, owner))
    );
  }

  retryNotifications(eventIds: string[]): { retried: number } {
    if (!Array.isArray(eventIds) || eventIds.some((id) => typeof id !== "string"))
      throw new WorkerFailure("INVALID_INPUT", "eventIds 必须是字符串数组");
    let retried = 0;
    for (const id of eventIds) {
      const notification = this.store.notification(id);
      if (!notification) continue;
      const worker = this.store.worker(notification.workerId);
      // Explicit retry may move a historical event to the live generation of the same scope.
      const live = worker ? this.liveOwnerForWorker(worker) : null;
      if (live) notification.ownerId = live.id;
      notification.delivery = "pending";
      notification.batchId = null;
      this.store.updateNotification(notification);
      this.emitNotification(notification);
      retried++;
    }
    return { retried };
  }

  //------------------ RECOVERY, SHUTDOWN, EVENTS ----------------

  /** Restores persisted records without ever re-running an old task. */
  recoverFromDisk(): void {
    this.recovering = true;
    try {
      for (const run of this.store.activeRuns()) {
        const activeWorker = this.store.worker(run.workerId);
        // Retired DSH rows are never recovered, finalized, or rewritten.
        if (!activeWorker || activeWorker.type === "dsh") continue;
        if (run.status === "queued") {
          // A task run admitted before the restart never launched. Keep it queued: its prompt is
          // rebuilt from the ledger and preflight re-checks the task version before spawning.
          if (this.tasks.bindingForRun(activeWorker, run.id)) continue;
          // An unstarted agy run waits for its persisted cooldown instead of being cancelled.
          if (activeWorker.type === "agy") continue;
          // With the capability off a queued GeminiDock run is preserved but never dispatched.
          if (
            activeWorker.type === "geminidock" &&
            !this.geminidockEnabled
          )
            continue;
          this.finalizeQueued(run, true);
          continue;
        }
        const evidence = this.readEvidence(run.id);
        if (evidence) {
          this.finalizeRun(run.id, evidence, null);
          continue;
        }
        const worker = activeWorker;
        // Recovery always re-reads statistics, even when the native identity is already known.
        const parsed = this.parseRun(worker, run, run.nativeSessionId);
        run.nativeSessionId = parsed?.nativeSessionId ?? run.nativeSessionId;
        run.nativeSessionFile = parsed?.nativeSessionFile ?? run.nativeSessionFile;
        if (parsed?.usage) run.usage = parsed.usage;
        if (run.usage) run.usage = { ...run.usage, partial: true };
        run.status = "unknown";
        run.error = {
          code: "RESTART_UNKNOWN",
          message: "插件重启且没有可核实的进程退出证据",
        };
        run.progress.phase = "unknown";
        this.store.saveRun(run);
        // A task attempt interrupted by the restart is recorded with its unconfirmed result and
        // the raw error, so the task becomes reviewable. The run itself stays unknown and keeps
        // occupying its write paths until an explicit stop is confirmed.
        this.tasks.finish(worker, run, "unknown", null);
        this.emitChanged(worker.id);
      }
      // Historical pending/claimed events for a paused owner stay held across restart.
      for (const owner of this.store.owners())
        if (owner.paused) this.holdPendingNotifications(owner.id);
    } finally {
      this.recovering = false;
    }
    this.store.backfillAgySessions();
    this.pruneHistory();
    this.startNativeSessionCleanup();
    this.startAgyQuotaPolling();
    // A persisted agy queue may become runnable immediately when its deadline already passed.
    void this.dispatch();
  }

  /** Starts one immediate AGY quota check and a 5-minute polling timer, once per service. */
  private startAgyQuotaPolling(): void {
    if (this.closing || this.storeClosed || this.agyQuotaTimer) return;
    const interval =
      this.options.agyQuotaPollIntervalMs ?? AGY_QUOTA_POLL_INTERVAL_MS;
    this.agyQuotaTimer = setInterval(() => void this.refreshAgyQuota(), interval);
    this.agyQuotaTimer.unref?.();
    void this.refreshAgyQuota();
  }

  /** Starts one immediate sweep and a per-instance 24-hour timer, once per service. */
  private startNativeSessionCleanup(): void {
    if (this.closing || this.storeClosed || this.nativeRetentionTimer) return;
    this.nativeRetentionTimer = setInterval(
      () => void this.runNativeSessionCleanup(),
      24 * 60 * 60 * 1000,
    );
    this.nativeRetentionTimer.unref?.();
    void this.runNativeSessionCleanup();
  }

  private runNativeSessionCleanup(): Promise<void> {
    if (this.closing || this.storeClosed) return Promise.resolve();
    if (this.nativeRetentionSweep) return this.nativeRetentionSweep;
    const sweep = (async () => {
      // Yield once so a concurrent trigger observes the in-flight sweep.
      await Promise.resolve();
      try {
        sweepNativeSessions({
          dataDirectory: this.options.dataDirectory,
          environment: this.environment,
          now: this.now(),
          agySessions: this.store,
          activeRuns: this.store.activeRuns().flatMap((run) => {
            const type = this.store.worker(run.workerId)?.type;
            if (type !== "pi" && type !== "agy") return [];
            return [{
              type,
              // AGY conversations live under the recorded CLI home, whatever sessionsRoot was stored.
              sessionsRoot:
                type === "agy" ? path.join(run.home, "conversations") : run.sessionsRoot,
              nativeSessionId: run.nativeSessionId,
              nativeSessionFile: run.nativeSessionFile,
            }];
          }),
          log: (message) => this.logNativeSessionCleanup(message),
        });
      } catch (error) {
        this.logNativeSessionCleanup(
          "native session cleanup failed: " + String(error),
        );
      } finally {
        this.nativeRetentionSweep = null;
      }
    })();
    this.nativeRetentionSweep = sweep;
    return sweep;
  }

  private logNativeSessionCleanup(message: string): void {
    process.stderr.write("worker " + message + "\n");
  }

  private pruneHistory(): void {
    try {
      const cutoff = this.now() - this.store.settings().retentionDays * 86_400_000;
      for (const run of this.store.expiredRuns(cutoff)) {
        const worker = this.store.worker(run.workerId)!;
        const directory = this.runDirectory(worker.id, run.id);
        fs.rmSync(directory, { recursive: true, force: true });
        this.store.deleteRun(run);
        if (!this.store.worker(worker.id))
          fs.rmSync(path.dirname(directory), { recursive: true, force: true });
        this.send({
          channel: "cloudcli-workers",
          kind: "event",
          event: "changed",
          value: { ownerId: worker.ownerId, workerIds: [worker.id] },
        });
      }
      this.pruneAcpGuardianDirectories(cutoff);
    } catch (error) {
      // Keep failed deletions eligible for the next sweep without breaking the plugin timer/API.
      process.stderr.write("worker history cleanup failed: " + String(error) + "\n");
    }
  }

  /**
   * Cleans up leftover shared ACP guardian directories whose own final.json confirms
   * `groupExited === true` and `finishedAt <= cutoff`. Live or unconfirmed directories stay intact.
   */
  private pruneAcpGuardianDirectories(cutoff: number): void {
    for (const name of [
      "pi-acp-guardian",
      "agy-acp-guardian",
      "codex-magpie-guardian",
    ]) {
      const root = path.join(this.options.dataDirectory, name);
      let entries: fs.Dirent[];
      try {
        if (fs.lstatSync(root).isSymbolicLink()) continue;
        entries = fs.readdirSync(root, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
        if (!entry.name.startsWith("process-")) continue;
        if (this.acpGenerationInUse(entry.name)) continue;
        const directory = path.join(root, entry.name);
        const finalFile = path.join(directory, "final.json");
        try {
          if (fs.lstatSync(finalFile).isSymbolicLink()) continue;
          const evidence = JSON.parse(fs.readFileSync(finalFile, "utf8")) as {
            groupExited?: unknown;
            finishedAt?: unknown;
          };
          if (evidence.groupExited !== true) continue;
          if (typeof evidence.finishedAt !== "string") continue;
          const finishedAt = Date.parse(evidence.finishedAt);
          if (!Number.isFinite(finishedAt) || finishedAt > cutoff) continue;
          fs.rmSync(directory, { recursive: true, force: true });
        } catch {
          /* missing, unreadable, or unconfirmed evidence keeps the directory intact */
        }
      }
    }
  }

  async close(): Promise<void> {
    if (this.closing) return;
    this.closing = true;
    if (this.cooldownTimer) {
      clearTimeout(this.cooldownTimer);
      this.cooldownTimer = null;
    }
    if (this.geminidockRetryTimer) {
      clearTimeout(this.geminidockRetryTimer);
      this.geminidockRetryTimer = null;
    }
    for (const runId of [...this.geminidockLocks.keys()])
      this.releaseGeminidockLock(runId);
    this.geminidockRunSlots.clear();
    clearInterval(this.reminderTimer);
    clearInterval(this.retentionTimer);
    if (this.nativeRetentionTimer) {
      clearInterval(this.nativeRetentionTimer);
      this.nativeRetentionTimer = null;
    }
    if (this.agyQuotaTimer) {
      clearInterval(this.agyQuotaTimer);
      this.agyQuotaTimer = null;
    }
    this.agyQuotaAbort?.abort();
    this.agyQuotaAbort = null;
    let failure: unknown;
    try {
      await this.nativeRetentionSweep;
      const stopPromise = this.closeAll("插件进程退出");
      const shared: Array<{
        slot: LazyProcess<unknown> | null;
        unconfirmed: string;
      }> = [
        { slot: this.agyAcpProcess as LazyProcess<unknown> | null, unconfirmed: "ACP 进程组尚未确认退出" },
        {
          slot: this.codexMagpieProcess as LazyProcess<unknown> | null,
          unconfirmed: "Codex Magpie app-server 进程组尚未确认退出",
        },
      ];
      const active = shared.filter((entry) => entry.slot?.isActive);
      if (active.length) {
        // Let cooperative sessions finish targeted cancel briefly; then reap each shared process
        // group so even a cancel-resistant turn/grandchild cannot hang shutdown.
        await Promise.race([
          stopPromise.then(
            () => undefined,
            () => undefined,
          ),
          new Promise<void>((resolve) => setTimeout(resolve, 1000)),
        ]);
        for (const entry of active) {
          if (!(await entry.slot!.close()) && !failure)
            failure = new WorkerFailure("STOP_UNCONFIRMED", entry.unconfirmed);
        }
      }
      await stopPromise;
      for (const entry of shared) {
        if (entry.slot && !(await entry.slot.close()) && !failure)
          failure = new WorkerFailure("STOP_UNCONFIRMED", entry.unconfirmed);
      }
    } catch (error) {
      failure = error;
      await this.agyAcpProcess?.close().catch(() => false);
      await this.codexMagpieProcess?.close().catch(() => false);
    } finally {
      this.storeClosed = true;
      this.store.close();
    }
    if (failure)
      process.stderr.write(
        "worker shutdown cleanup unconfirmed: " +
          (failure instanceof Error ? failure.message : String(failure)) +
          "\n",
      );
  }

  private checkReminders(): void {
    if (this.closing || this.storeClosed) return;
    // A guardian from the previous plugin generation may finish writing evidence after restart.
    for (const unknown of this.store.activeRuns()) {
      if (unknown.status !== "unknown" || this.handles.has(unknown.id)) continue;
      const unknownWorker = this.store.worker(unknown.workerId);
      if (!unknownWorker || unknownWorker.type === "dsh") continue;
      const evidence = this.readEvidence(unknown.id);
      // Only re-finalize once final.json proves the run or process group actually ended;
      // unconfirmed evidence (guardian groupExited=false or open ACP session) stays unknown.
      if (evidence && isEvidenceConfirmed(evidence))
        this.finalizeRun(unknown.id, evidence, null);
    }
    const settings = this.store.settings();
    for (const handle of this.handles.values()) {
      const run = this.store.run(handle.runId);
      if (!run || run.status !== "running") continue;
      const reviewStartedAt = run.progress.softReminderSentAt ?? run.startedAt;
      const dueTime =
        reviewStartedAt !== null &&
        this.now() - Date.parse(reviewStartedAt) >= settings.softReminderSeconds * 1000;
      // Progress writes are throttled; use validated live steps so a long tool
      // call after the threshold does not postpone its reminder until completion.
      const steps = handle.progress.steps || null;
      const dueSteps =
        run.progress.softReminderSentAt === null && steps !== null && steps >= settings.softReminderSteps;
      if (!dueTime && !dueSteps) continue;
      // Wait for delivery of the previous review instead of piling up wakeups
      // behind a busy, paused, or unconfirmed parent session.
      if (this.store.notifications().some((item) => item.runId === run.id
        && item.status === "running" && item.delivery !== "delivered")) continue;
      run.progress.steps = steps;
      run.progress.softReminderSentAt = new Date(this.now()).toISOString();
      this.store.saveRun(run);
      const worker = this.store.worker(run.workerId)!;
      const elapsed = run.startedAt === null ? 0 : Math.floor((this.now() - Date.parse(run.startedAt)) / 1000);
      // Live phase/tool locate the current step without waiting for a throttled progress save.
      const phase = handle.progress.phase?.slice(0, 40);
      const tool = handle.progress.currentTool?.slice(0, 40);
      const since = run.progress.lastEventAt === null
        ? null
        : Math.floor((this.now() - Date.parse(run.progress.lastEventAt)) / 1000);
      this.notify(worker, run, "running", this.owners.get(worker.ownerId)?.owner.paused === true,
        `${runTaskName(worker, run)}: soft budget reached (${elapsed}s elapsed`
        + (steps === null ? "" : `, ${steps} steps`)
        + (phase ? `, phase ${phase}` : "")
        + (tool ? `, tool ${tool}` : "")
        + (since === null ? "" : `, last event ${since}s ago`)
        + ")");
      // The reminder wakes an idle parent for review; it never cancels the run.
      this.emitChanged(run.workerId);
    }
  }

  private emitChanged(workerId: string): void {
    const worker = this.store.worker(workerId);
    if (!worker) return;
    this.send({
      channel: "cloudcli-workers",
      kind: "event",
      event: "changed",
      value: { ownerId: worker.ownerId, workerIds: [worker.id] },
    });
  }

  private emitNotification(notification: WorkerNotification): void {
    this.send({
      channel: "cloudcli-workers",
      kind: "event",
      event: "notification",
      value: notification,
    });
  }

  private send(message: unknown): void {
    this.options.onEvent?.(message);
    if (!process.connected) return;
    try {
      process.send?.(message);
    } catch {
      /* host restarting; persisted state remains authoritative */
    }
  }

  //------------------ HELPERS ----------------

  /** Model-visible signal that this project's sessions must not delegate to a Worker. */
  private projectWorkerAccess(
    owner: WorkerOwner,
    settings: WorkerSettings,
  ):
    | { enabled: true; code: null; message: null }
    | { enabled: false; code: string; message: string } {
    const blocked = settings.blockedProjectIds.includes(owner.projectId);
    return blocked
      ? {
          enabled: false,
          code: "PROJECT_WORKERS_BLOCKED",
          message:
            "该项目已在 CloudCLI Worker 设置中关闭 Worker，请主代理自行完成本次任务，不要重试 worker_start 或 worker_resume。",
        }
      : { enabled: true, code: null, message: null };
  }

  /**
   * Authoritative per-request gate: reads the persisted settings on every start/resume so an old
   * session, cached tool description, or pre-existing token cannot bypass a newly blocked project.
   */
  private assertProjectWorkersAllowed(
    owner: WorkerOwner,
    settings: WorkerSettings,
  ): void {
    const access = this.projectWorkerAccess(owner, settings);
    if (!access.enabled)
      throw new WorkerFailure(access.code, access.message);
  }

  /**
   * Resolves the checkout root for a start request. The owner keeps its own project identity;
   * only the workspace root moves. A blocked target or an unknown local project id is refused
   * here, before any worktree is created or any native process can start from a stale cwd.
   */
  private resolveProjectPath(
    owner: Pick<WorkerOwner, "projectId" | "projectPath">,
    workspace: WorkerStartWorkspace,
  ): string {
    try {
      return resolveTaskProject(
        owner,
        workspace,
        this.store.settings().blockedProjectIds,
      );
    } catch (error) {
      if (error instanceof WorkerFailure) throw error;
      throw new WorkerFailure(
        "PROJECT_PATH_INVALID",
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  /** Actual checkout root a Worker executes in; never its source project identity. */
  private workspaceRoot(worker: WorkerRecord): string {
    return worker.workspace.projectPath ?? worker.projectPath;
  }

  /**
   * Re-checks a cross-project worker against the live catalog before it launches again. A target
   * that was removed, disabled, or moved must not start from its old cached root; the owner's own
   * project keeps the existing host behavior for already-started workers.
   */
  private assertTargetProjectCurrent(worker: WorkerRecord): void {
    const projectId = worker.workspace.projectId;
    if (projectId === undefined || projectId === worker.projectId) return;
    const root = this.resolveProjectPath(worker, {
      mode: worker.workspace.mode,
      projectId,
    });
    if (path.resolve(root) !== path.resolve(this.workspaceRoot(worker)))
      throw new WorkerFailure(
        "PROJECT_PATH_CHANGED",
        "目标项目目录已变更，请重新提交任务",
      );
  }

  private requireOwner(ownerId: string): WorkerOwner {
    const owner = this.owners.get(ownerId)?.owner ?? this.store.owner(ownerId);
    if (!owner) throw new WorkerFailure("OWNER_NOT_FOUND", "owner 未注册");
    return owner;
  }

  private ownedWorker(ownerId: string | undefined, workerId: string): WorkerRecord {
    const worker = this.store.worker(workerId);
    if (!worker) throw new WorkerFailure("WORKER_NOT_FOUND", "worker 不存在");
    if (ownerId) {
      const owner = this.owners.get(ownerId)?.owner ?? this.store.owner(ownerId);
      if (!this.inScope(worker, ownerId, owner))
        throw new WorkerFailure("WORKER_NOT_FOUND", "worker 不存在");
    }
    return worker;
  }

  /** Historical access follows the logical parent+project; destructive live control does not. */
  private inScope(
    worker: WorkerRecord,
    ownerId: string,
    owner: WorkerOwner | null,
  ): boolean {
    if (worker.ownerId === ownerId) return true;
    return (
      owner !== null &&
      worker.parentSessionId === owner.parentSessionId &&
      worker.projectId === owner.projectId
    );
  }

  /** Removes live authority only; persisted owner/worker/run records stay untouched. */
  private retireOwner(ownerId: string): void {
    const registered = this.owners.get(ownerId);
    if (!registered) return;
    this.tokens.delete(registered.token);
    this.owners.delete(ownerId);
  }

  private liveOwnerForWorker(worker: WorkerRecord): WorkerOwner | null {
    // Prefer the most recently registered generation in the same logical scope.
    for (const registered of [...this.owners.values()].reverse()) {
      if (
        registered.owner.parentSessionId === worker.parentSessionId &&
        registered.owner.projectId === worker.projectId
      )
        return registered.owner;
    }
    return null;
  }

  private requestKey(owner: WorkerOwner): string {
    return owner.parentSessionId + "\u0000" + owner.projectId;
  }

  private resultOf(
    workerId: string,
    runId: string,
  ): { worker: WorkerRecord; run: WorkerRun } {
    const worker = this.store.worker(workerId);
    const run = this.store.run(runId);
    if (!worker || !run) throw new WorkerFailure("WORKER_NOT_FOUND", "worker 不存在");
    return { worker, run };
  }

  private runDirectory(workerId: string, runId: string): string {
    return path.join(this.options.dataDirectory, "logs", workerId, runId);
  }
}


function isEvidenceConfirmed(evidence: RunEvidence): boolean {
  return evidence.kind === "acp_session"
    ? evidence.sessionClosed
    : evidence.groupExited;
}

function realPath(value: string): string {
  try {
    return fs.realpathSync(value);
  } catch {
    return path.resolve(value);
  }
}

/** True when a canonical target stays at or below the canonical root. */
function pathWithin(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return (
    relative === "" ||
    (relative !== ".." &&
      !relative.startsWith(".." + path.sep) &&
      !path.isAbsolute(relative))
  );
}

/**
 * Canonical root only when cwd is the top-level checkout of a primary repository, not a plain
 * directory, subdirectory, or an external linked worktree whose Git dirs differ.
 */
function mainGitRoot(cwd: string): string | null {
  const git = (args: string[]): string =>
    execFileSync("git", ["-C", cwd, ...args], {
      encoding: "utf8",
      timeout: 5_000,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  try {
    const top = git(["rev-parse", "--show-toplevel"]);
    if (!top) return null;
    const root = realPath(path.resolve(cwd, top));
    if (root !== realPath(cwd)) return null;
    const gitDir = git(["rev-parse", "--git-dir"]);
    const commonDir = git(["rev-parse", "--git-common-dir"]);
    if (
      !gitDir ||
      !commonDir ||
      realPath(path.resolve(cwd, gitDir)) !==
        realPath(path.resolve(cwd, commonDir))
    )
      return null;
    return root;
  } catch {
    return null;
  }
}

function gitHead(cwd: string): string | null {
  try {
    return (
      execFileSync("git", ["-C", cwd, "rev-parse", "--verify", "HEAD^{commit}"], {
        encoding: "utf8",
        timeout: 5_000,
        stdio: ["ignore", "pipe", "ignore"],
      }).trim() || null
    );
  } catch {
    return null;
  }
}

function clean(value: string | null | undefined): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/** Title shown for one run: its own recorded title, else the worker's original task name. */
function runTaskName(worker: WorkerRecord, run: WorkerRun): string {
  return run.taskName ?? worker.taskName;
}

function completedSummary(run: WorkerRun, type: WorkerType, task: boolean): string {
  const raw = (run.finalText ?? "").slice(run.steerOffset ?? 0).trimStart();
  const text = task && type === "agy" && run.nativeProtocol === "acp" ? finalAgyTaskOutput(raw) : raw;
  // AGY ACP has no final-message boundary: streamed chunks persist as concatenated text, so the
  // report can start anywhere in a line and a later example can follow it on that same line. Take
  // the first complete report and end its evidence at the next one. Historical AGY CLI output and
  // every other engine keep the first line only.
  const lines = (
    type === "agy" && run.nativeProtocol === "acp"
      ? text.split(/\r?\n/)
      : text.split(/\r?\n/, 1)
  ).map((item) => item.replace(/\s+/g, " ").trim());
  let matched: RegExpMatchArray | null = null;
  for (const candidate of lines) {
    let start = nextReportStart(candidate, 0);
    while (start >= 0 && !matched) {
      const next = nextReportStart(candidate, start + 1);
      const piece = candidate.slice(start, next < 0 ? undefined : next).trimEnd();
      matched = piece.match(REPORT_FIELDS);
      start = next;
    }
    if (matched) break;
  }
  if (!matched && task && type === "agy" && run.nativeProtocol === "acp") {
    const report = parseTaskReport(text, { streamed: true });
    if (report.conclusion && report.verification && report.evidence.length)
      return clipReport("结论 " + report.conclusion + " | 验证 " + report.verification +
        " | 证据 " + report.evidence.join("; "), 240);
  }
  if (!matched) {
    const line = lines[0] ?? "";
    const conclusion = line ? clipReport(line, 200) : "无最终回复（仅运行结束）";
    return `结论 ${conclusion} | 验证 未提供 | 证据 未提供`;
  }
  const structured = `结论 ${matched[1]!} | 验证 ${matched[2]!} | 证据 ${matched[3]!}`;
  if (Array.from(structured).length <= 240) return structured;
  const evidence = clipReport(matched[3]!, 90);
  const rest = 225 - Array.from(evidence).length;
  const conclusionCap = Math.ceil(rest / 2);
  return `结论 ${clipReport(matched[1]!, conclusionCap)} | 验证 ${clipReport(matched[2]!, rest - conclusionCap)} | 证据 ${evidence}`;
}

/**
 * Short title for a resume that supplied none: the prompt's first non-blank line, whitespace
 * collapsed and capped at 80 Unicode characters. The prompt itself is never rewritten.
 */
function taskTitleFromPrompt(prompt: string): string {
  const line =
    prompt.split(/\r?\n/).map((item) => item.trim()).find(Boolean) ?? "";
  return Array.from(line.replace(/\s+/g, " ")).slice(0, 80).join("");
}

/** Keeps raw JSON-RPC error data (for example a 429 RESOURCE_EXHAUSTED envelope) in evidence. */
function acpErrorText(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  if (!(error instanceof AcpRpcError) || error.data === undefined) return message;
  let data = error.data;
  // ACP often repeats the same message in the error and its data envelope. Keep one copy so
  // evidence scanners do not read a reset hint twice and double the cooldown.
  if (data && typeof data === "object" && !Array.isArray(data)) {
    const record = data as Record<string, unknown>;
    if (typeof record.message === "string" && message.includes(record.message)) {
      const { message: _duplicate, ...rest } = record;
      data = rest;
    }
  }
  if (data && typeof data === "object" && Object.keys(data).length === 0)
    return message;
  return message + " " + JSON.stringify(data);
}

type PlanHeading = { level: number; text: string; start: number; end: number; eol: string };
type PlanScan = { headings: PlanHeading[]; openFenceStart: number | null };

/** Scans ATX headings outside fenced code blocks (` ``` ` / ` ~~~ `), recording exact offsets and any unclosed fence start. */
function scanPlanHeadings(markdown: string): PlanScan {
  const headings: PlanHeading[] = [];
  let fence: { char: string; len: number; start: number } | null = null;
  for (const match of markdown.matchAll(/([^\r\n]*)(\r\n|\n|\r|$)/g)) {
    const line = match[1]!;
    const eol = match[2]!;
    const start = match.index!;
    if (line.length === 0 && eol.length === 0) break;
    if (fence) {
      const close = line.match(/^[ ]{0,3}(`{3,}|~{3,})[ \t]*$/);
      if (close && close[1]![0] === fence.char && close[1]!.length >= fence.len) fence = null;
      continue;
    }
    const open = line.match(/^[ ]{0,3}(`{3,}|~{3,})/);
    if (open && (open[1]![0] === "~" || !line.slice(open[0].length).includes("`"))) {
      fence = { char: open[1]![0]!, len: open[1]!.length, start };
      continue;
    }
    const heading = line.match(/^[ ]{0,3}(#{1,6})[ \t]+(.+?)[ \t]*$/);
    if (heading) {
      const text = heading[2]!.replace(/[ \t]+#+[ \t]*$/, "").trim();
      if (text) headings.push({ level: heading[1]!.length, text, start, end: start + line.length + eol.length, eol });
    }
  }
  return { headings, openFenceStart: fence ? fence.start : null };
}

/** Replaces one unique level-2 task heading's body while preserving its heading, other sections, and EOLs. */
function replacePlanTaskSection(existing: string, taskId: string, body: string): string {
  const scanned = scanPlanHeadings(existing);
  const matches = scanned.headings.filter(
    (h) =>
      h.level === 2 &&
      (h.text === taskId ||
        (h.text.startsWith(taskId) && /^[\s:：]/.test(h.text.slice(taskId.length)))),
  );
  if (matches.length === 0) {
    throw new WorkerFailure("PLAN_TASK_NOT_FOUND", `计划中未找到任务标题：${taskId}`);
  }
  if (matches.length > 1) {
    throw new WorkerFailure(
      "PLAN_TASK_CONFLICT",
      `计划中存在重复的任务标题（${matches.length} 处）：${taskId}`,
    );
  }
  const target = matches[0]!;
  const bodyScan = scanPlanHeadings(body);
  if (bodyScan.openFenceStart !== null) {
    throw new WorkerFailure(
      "INVALID_PLAN_TASK_BODY",
      "任务正文包含未闭合的代码围栏，已拒绝更新以避免影响后续内容",
    );
  }
  if (bodyScan.headings.some((h) => h.level <= target.level)) {
    throw new WorkerFailure(
      "INVALID_PLAN_TASK_BODY",
      `任务正文不能包含同级或上级标题（当前任务为 ${"#".repeat(target.level)}，子标题请从 ### 开始）`,
    );
  }
  const next = scanned.headings.find((h) => h.start > target.start && h.level <= target.level);
  const sectionEnd = next ? next.start : existing.length;
  if (
    scanned.openFenceStart !== null &&
    scanned.openFenceStart >= target.end &&
    scanned.openFenceStart < sectionEnd
  ) {
    throw new WorkerFailure(
      "INVALID_PLAN",
      `计划中任务 ${taskId} 正文存在未闭合的代码围栏，无法安全判定边界，请先用 content 全量保存修复`,
    );
  }
  // Preserve blank lines immediately preceding the next sibling/parent heading (or EOF).
  const bodySlice = existing.slice(target.end, sectionEnd);
  const trailingBlanks = bodySlice.match(/(?:^|(?<=\n|\r(?!\n)))(?:[ \t]*(?:\r\n|\n|\r))+$/);
  const suffixStart = Math.max(target.end, sectionEnd - (trailingBlanks ? trailingBlanks[0].length : 0));

  const eol = target.eol || (existing.includes("\r\n") ? "\r\n" : "\n");
  const normalizedBody = body.replace(/(?:\r\n|\r|\n)+$/, "").replace(/\r\n|\r|\n/g, eol);
  const prefix = target.eol ? existing.slice(0, target.end) : existing.slice(0, target.end) + eol;
  const suffix = existing.slice(suffixStart);
  const trailingEol = suffix.length > 0 || /[\r\n]$/.test(existing) ? eol : "";
  return prefix + normalizedBody + trailingEol + suffix;
}

/** Keeps ledger error codes stable across MCP/HTTP boundaries. */
function workerTaskFailure(error: unknown): WorkerFailure {
  if (error instanceof WorkerFailure) return error;
  if (error instanceof TaskLedgerError)
    return new WorkerFailure(error.code, error.message);
  return new WorkerFailure(
    "TASK_FAILED",
    error instanceof Error ? error.message : String(error),
  );
}
