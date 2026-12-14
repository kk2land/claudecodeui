import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { WorkerService } from "./service.js";
import type {
  WorkerNotification,
  WorkerOwner,
  WorkerRecord,
  WorkerRun,
  WorkerStartInput,
} from "./shared/index.js";
import { WorkerFailure } from "./shared/index.js";
import { WORKER_TASK_ROLES } from "../shared/task-roles.js";
import type { WorkerTaskRole } from "../shared/task-roles.js";
import { workerProjects } from "./task-projects.js";
import { registerWorkerTaskTools, workspaceSchema } from "./tasks.js";

const timeoutSeconds = z.number().int().positive().nullable().optional().describe(
  "Omit for the config hard timeout; pass seconds only when this turn's hard timeout is explicit; null removes it",
);
const providerField = z
  .string()
  .optional()
  .describe(
    "Optional model service for codex; codex-magpie is fixed to magpie; Pi/agy use full model",
  );
const viewField = z
  .enum(["compact"])
  .optional()
  .describe("Omit for full; compact returns locating and acceptance fields only");
const contextViewField = z
  .enum(["compact", "capabilities", "projects"])
  .optional()
  .describe(
    "Omit for full; compact returns locating/acceptance fields; capabilities returns projectWorkers and capabilities only; projects lists enabled local catalog projects",
  );
const taskRoleValues = WORKER_TASK_ROLES.map((role) => role.value) as [
  WorkerTaskRole,
  ...WorkerTaskRole[],
];

const startShape = {
  taskName: z.string().describe("Short task title for lists and run cards"),
  // Omitted routes among enabled configs: a role takes the first match in list order with a free
  // concurrency slot for this owner, then the next match (any engine); when every match is full it
  // queues on the first match. A candidate whose AGY quota pool is known to be exhausted is skipped.
  configId: z
    .string()
    .optional()
    .describe("Config id; omit to route by taskRole, free capacity, and quota. Failure fallback: routing.md"),
  type: z.enum(["pi", "codex", "codex-magpie", "agy"]).optional(),
  taskRole: z
    .enum(taskRoleValues)
    .optional()
    .describe("Role by main deliverable; affects config routing and built-in duties"),
  prompt: z.string(),
  workspace: workspaceSchema,
  writePaths: z.array(z.string()),
  model: z.string().optional(),
  provider: providerField,
  effort: z.string().optional(),
  timeoutSeconds,
  requestId: z.string(),
  view: viewField,
};

function result(value: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(value) }],
  };
}

function failure(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  const code =
    error instanceof WorkerFailure
      ? error.code
      : typeof (error as { code?: unknown } | null)?.code === "string"
        ? (error as { code: string }).code
        : null;
  return {
    content: [{ type: "text" as const, text: message }],
    // Yield is the one legacy refusal callers must branch on; keep every other old shape intact.
    ...(code?.startsWith("YIELD_") ? { structuredContent: { code } } : {}),
    isError: true,
  };
}

//----------------- MCP VIEW PROJECTION ----------------

/**
 * Locating projection reused by compact context active workers and compact list workers. The
 * current run only locates the worker; history, final text, error, and usage need the omitted
 * `view` request.
 */
function compactWorker(worker: WorkerRecord) {
  const run = worker.latestRun;
  return {
    id: worker.id,
    // The current run's own requirement title, or the original name for older runs.
    taskName: run?.taskName ?? worker.taskName,
    cwd: worker.cwd,
    latestRun: run ? { id: run.id, status: run.status } : null,
  };
}

/**
 * Compact outbox view. Delivered notifications are already consumed by the parent session, so
 * they are dropped; held, pending, and unknown deliveries stay visible with their owner scope.
 */
function compactNotifications(notifications: WorkerNotification[]) {
  return notifications
    .filter((item) => item.delivery !== "delivered")
    .map((item) => ({
      id: item.id,
      workerId: item.workerId,
      runId: item.runId,
      status: item.status,
      delivery: item.delivery,
      summary: item.summary,
      ...(item.taskId ? { taskId: item.taskId, version: item.version, reason: item.reason } : {}),
      ...(item.next ? { next: item.next } : {}),
      ...(item.question ? { question: item.question } : {}),
    }));
}

/** Compact start/resume receipt: these ids belong to the run the service actually accepted. */
function compactReceipt(worker: WorkerRecord, run: WorkerRun) {
  return {
    workerId: worker.id,
    runId: run.id,
    status: run.status,
    cwd: worker.cwd,
  };
}

/**
 * Creates one stateless MCP server bound to a token-authenticated owner. The owner fields are
 * never accepted from tool arguments, so a worker cannot claim another parent or project.
 */
export function createWorkerMcpServer(
  service: WorkerService,
  owner: WorkerOwner,
  options: {
    /**
     * The host's trusted answer for this request, read once from the internal request header.
     * `unsupported` means the header was absent: an old host, or an unknown token the plugin
     * rejects itself. `deferred` means the host knows this authorized owner but this exact
     * turn cannot be handed off yet, which is a temporary refusal, not a missing capability.
     */
    hostYield?: "ready" | "deferred" | "unsupported";
    /** Called once, synchronously, after a successful `worker_yield` so the host ends the turn. */
    onYield?: () => void;
  } = {},
): McpServer {
  const server = new McpServer({ name: "cloudcli-workers", version: "0.1.0" });
  const ownerId = owner.id;

  server.registerTool(
    "worker_yield",
    {
      description: "With no independent work left and only Worker notifications to await, request handoff as the last call; on acceptance the host ends the turn and wakes on a notification. Codes: YIELD_DEFERRED/YIELD_UNSUPPORTED/YIELD_IDLE",
      inputSchema: {},
    },
    async () => {
      try {
        if (options.hostYield === "deferred") {
          return failure(new WorkerFailure("YIELD_DEFERRED", "当前回合暂不能交接，先处理收到的用户输入并继续，确认只剩等待后再申请"));
        }
        if (options.hostYield !== "ready") {
          return failure(new WorkerFailure("YIELD_UNSUPPORTED", "宿主不支持回合交接，请按原方式简短结束回合"));
        }
        if (!service.canHandOffTurn(ownerId)) {
          return failure(new WorkerFailure("YIELD_IDLE", "当前没有可自动唤醒的 Worker 运行或待领取通知，未交接，请按原方式简短结束回合"));
        }
        options.onYield?.();
        return result({ handoffRequested: true });
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    "worker_context",
    {
      description: "Read owner, plan, configs/concurrency, active tasks, and pending notifications; do not dispatch when projectWorkers is off. view=compact returns locators/acceptance; capabilities returns projectWorkers+capabilities only; projects lists enabled local catalog projects",
      inputSchema: { view: contextViewField },
    },
    async ({ view }) => {
      try {
        const context = service.context(ownerId);
        const capabilities = { taskGraph: true } as const;
        if (view === "capabilities")
          return result({ projectWorkers: context.projectWorkers, capabilities });
        if (view === "projects") {
          const blocked = new Set(service.settings().blockedProjectIds);
          return result({
            projects: workerProjects().filter((project) => !blocked.has(project.id)),
          });
        }
        if (view !== "compact")
          return result({ ...context, capabilities });
        return result({
          owner: context.owner,
          projectWorkers: context.projectWorkers,
          plan: context.plan ? { updatedAt: context.plan.updatedAt } : null,
          activeWorkers: context.activeWorkers.map(compactWorker),
          notifications: compactNotifications(context.notifications),
        });
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    "worker_plan_save",
    {
      description:
        "Save the current parent session/project Markdown plan; full replace with content, per-task update with task:{id,content}; record only, no dispatch. Error: INVALID_PLAN",
      inputSchema: {
        content: z
          .string()
          .refine((value) => value.trim().length > 0, "计划内容不能为空")
          .optional()
          .describe("Full Markdown plan (mutually exclusive with task)"),
        task: z
          .object({
            id: z
              .string()
              .refine(
                (value) => {
                  const trimmed = value.trim();
                  return trimmed.length > 0 && !/\s/.test(trimmed);
                },
                "task.id 不能为空且不能包含空白字符",
              )
              .describe("Unique task id (e.g. W1)"),
            content: z
              .string()
              .refine((value) => value.trim().length > 0, "任务正文不能为空")
              .describe("Replace that ## task body; no #/## headings or unclosed fences"),
          })
          .optional()
          .describe("Incremental task update (mutually exclusive with top-level content)"),
        view: viewField,
      },
    },
    async ({ content, task, view }) => {
      try {
        if ((content !== undefined) === (task !== undefined)) {
          return failure(
            new WorkerFailure("INVALID_PLAN", "content 与 task 必须二选一且不能同时提供"),
          );
        }
        const plan = task
          ? service.savePlan(ownerId, task.content, task.id.trim())
          : service.savePlan(ownerId, content!);
        return result(
          task !== undefined || view === "compact"
            ? { updatedAt: plan.updatedAt }
            : plan,
        );
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    "worker_list",
    {
      description: "List this owner's workers and pending notifications, optionally by status; do not poll for liveness",
      inputSchema: {
        status: z
          .enum([
            "queued",
            "starting",
            "running",
            "stopping",
            "completed",
            "failed",
            "cancelled",
            "interrupted",
            "unknown",
          ])
          .optional(),
        view: viewField,
      },
    },
    async ({ status, view }) => {
      try {
        const snapshot = service.state({
          projectId: owner.projectId,
          parentSessionId: owner.parentSessionId,
        });
        const workers = snapshot.workers.filter(
          (worker) =>
            worker.parentSessionId === owner.parentSessionId &&
            worker.projectId === owner.projectId &&
            (!status || worker.latestRun?.status === status),
        );
        const notifications = service.notificationsForScope(ownerId);
        return result(
          view === "compact"
            ? {
                workers: workers.map(compactWorker),
                notifications: compactNotifications(notifications),
              }
            : { workers, notifications },
        );
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    "worker_start",
    {
      description: "Start a Pi, Codex, Codex Magpie, or Antigravity subtask asynchronously; explicitly choose worktree or existing (optional workspace.projectId for another enabled local project, workspace.setup:true for new worktree preset). Returns immediately; notifications wake. Routing: configId/taskRole; code: AGY_QUOTA_REACHED",
      inputSchema: startShape,
    },
    async ({ view, ...input }) => {
      try {
        const accepted = await service.start(ownerId, input as WorkerStartInput);
        return result(
          view === "compact" ? compactReceipt(accepted.worker, accepted.run) : accepted,
        );
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    "worker_resume",
    {
      description: "Resume a confirmed-stopped Worker native session asynchronously; cwd/home/identity stay. For correction, use the same workerId and a new prompt. Returns immediately; notifications wake",
      inputSchema: {
        workerId: z.string(),
        prompt: z.string(),
        taskName: z
          .string()
          .optional()
          .describe("Short title for this turn; defaults to the first non-empty prompt line; does not rename past runs"),
        model: z.string().optional(),
        provider: providerField,
        effort: z.string().optional(),
        timeoutSeconds,
        requestId: z.string(),
        view: viewField,
      },
    },
    async ({ view, ...input }) => {
      try {
        const accepted = await service.resume(ownerId, input);
        return result(
          view === "compact" ? compactReceipt(accepted.worker, accepted.run) : accepted,
        );
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    "worker_logs",
    {
      description: "Page a run's raw events or stderr; without cursor, tail reads the end; continue with nextCursor",
      inputSchema: {
        workerId: z.string(),
        runId: z.string().optional(),
        stream: z.enum(["events", "stderr"]).optional(),
        cursor: z.string().optional(),
        limit: z.number().int().positive().max(262144).optional(),
        tail: z
          .boolean()
          .optional()
          .describe("Without cursor, read a small window from the end; omitted reads from the start; cursor wins"),
      },
    },
    async ({ workerId, runId, stream, cursor, limit, tail }) => {
      try {
        return result(
          service.logs(
            workerId,
            { runId, stream: stream ?? "events", cursor, limit, tail },
            ownerId,
          ),
        );
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    "worker_wait",
    {
      description: "Wait up to 25s for a Worker terminal state; call once only when the user asks for synchronous waiting this turn",
      inputSchema: {
        workerId: z.string(),
        timeoutSeconds: z.number().int().positive().max(25).optional(),
      },
    },
    async ({ workerId, timeoutSeconds: seconds }) => {
      try {
        return result({
          ...(await service.wait(workerId, seconds ?? 25, ownerId)),
          notifications: service.notificationsForWorker(workerId, ownerId),
        });
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    "worker_ack",
    {
      description: "Acknowledge a run reminder or terminal notification; not acceptance",
      inputSchema: { eventIds: z.array(z.string()) },
    },
    async ({ eventIds }) => {
      try {
        return result(service.ack(ownerId, eventIds));
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    "worker_cancel",
    {
      description: "Cancel this owner's queued/active runs and await stop; for correction pass workerIds and pause:false, then resume. pause:true pauses new tasks and auto-wake",
      inputSchema: {
        workerIds: z.array(z.string()).optional(),
        all: z.boolean().optional(),
        projectId: z.string().optional(),
        pause: z.boolean().optional(),
      },
    },
    async (input) => {
      try {
        const workerIds = await service.cancel(
          { ...input, parentSessionId: owner.parentSessionId },
          "ui",
          ownerId,
        );
        return result({ workerIds });
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    "worker_recover",
    {
      description: "After confirming the native session stopped, mark an unknown run interrupted",
      inputSchema: {
        workerId: z.string(),
        notes: z.string(),
        confirmedStopped: z.literal(true),
      },
    },
    async (input) => {
      try {
        service.get(input.workerId, ownerId);
        return result(service.recover(input));
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    "worker_cleanup",
    {
      description: "Remove plugin-created, clean, stopped worktrees; keep branches, sessions, and logs",
      inputSchema: { workerId: z.string() },
    },
    async ({ workerId }) => {
      try {
        service.get(workerId, ownerId);
        return result(await service.cleanup({ workerId }));
      } catch (error) {
        return failure(error);
      }
    },
  );

  registerWorkerTaskTools(server, service, ownerId);

  return server;
}

export function uiError(error: unknown): { status: number; body: unknown } {
  if (error instanceof WorkerFailure)
    return { status: 400, body: { error: { code: error.code, message: error.message } } };
  return {
    status: 500,
    body: {
      error: {
        code: "INTERNAL",
        message: error instanceof Error ? error.message : "内部错误",
      },
    },
  };
}
