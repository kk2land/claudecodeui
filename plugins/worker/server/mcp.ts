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

const timeoutSeconds = z.number().int().positive().nullable().optional().describe(
  "start/resume 默认省略，使用所选配置的硬超时。仅当用户明确指定本轮硬超时时传秒数。用户明确要求本轮取消硬超时时传 null",
);
const providerField = z
  .string()
  .optional()
  .describe(
    "普通 codex 的可选独立模型服务；codex-magpie 固定为 magpie 不可覆盖，Pi/agy 请使用完整 model",
  );
const viewField = z
  .enum(["compact"])
  .optional()
  .describe('省略返回完整形状；"compact" 只返回定位与验收所需字段');
const taskRoleValues = WORKER_TASK_ROLES.map((role) => role.value) as [
  WorkerTaskRole,
  ...WorkerTaskRole[],
];

const startShape = {
  taskName: z.string().describe("本轮的简短任务标题，用于列表与运行卡片"),
  // Omitted routes among enabled configs: a role takes the first match in list order with a free
  // concurrency slot for this owner, then the next match (any engine); when every match is full it
  // queues on the first match. A candidate whose AGY quota pool is known to be exhausted is skipped.
  configId: z
    .string()
    .optional()
    .describe("指定配置 id，须存在且启用。故障后为同一任务回退默认配置时，传完整 worker_context 的 settings.defaultConfigId、原 taskRole 和新 requestId。省略 configId 时按已启用配置路由：角色匹配项按配置顺序取第一个尚有并发空位的匹配配置（可跨引擎），都满时在第一个匹配配置排队，不会为了容量改用不含该角色的配置；无角色匹配时默认配置优先。AGY 配置在 Gemini 额度耗尽时按其 Claude 备用模型派发，两个额度组都耗尽时跳过该配置，无可选配置时返回 AGY_QUOTA_REACHED"),
  type: z.enum(["pi", "codex", "codex-magpie", "agy"]).optional(),
  taskRole: z
    .enum(taskRoleValues)
    .optional()
    .describe("按主要交付物选一个角色；用于配置路由（优先选尚有并发空位的匹配配置），并在新建时前置内置职责与回报要求"),
  prompt: z.string(),
  workspace: z.object({
    mode: z.enum(["worktree", "existing"]),
    cwd: z.string().optional(),
    baseRef: z.string().optional(),
    allowDirtySource: z.boolean().optional(),
  }),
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
  return {
    content: [{ type: "text" as const, text: message }],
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
      description: "请求宿主在本次响应后结束当前回合：仅在没有独立工作、只剩等待 Worker 通知时作为最后一次工具调用。请求被接受后不再发最终回复，通知到达时自动唤醒下一轮；宿主不支持、当前暂不能交接（如用户插话尚未落定）或当前没有可唤醒的通知时明确返回未接受，此时先处理用户插话；若只剩等待则按原方式简短结束回合",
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
      description: "获取 owner、计划、项目 Worker 可用性、配置与并发设置、活动任务与待确认通知；配置不含凭据。项目关闭 Worker 时会明确返回 projectWorkers，此时不要派发，自行完成原任务。计划须结合实际 Worker 状态核对，派发后由提醒或终态唤醒再检查进展或验收",
      inputSchema: { view: viewField },
    },
    async ({ view }) => {
      try {
        const context = service.context(ownerId);
        if (view !== "compact") return result(context);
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
        "保存当前父会话与项目的 Markdown 计划。整份替换传 {content,view?}；按任务增量更新传 {task:{id,content},view?}（与顶层 content 互斥，严格匹配对应 ## 任务标题并仅替换其正文、保留标题与其他内容，正文不含 #/## 标题且围栏须闭合，回包默认仅 updatedAt）；只记录，不派发任务或自动验收",
      inputSchema: {
        content: z
          .string()
          .refine((value) => value.trim().length > 0, "计划内容不能为空")
          .optional()
          .describe("完整 Markdown 计划（与 task 互斥）"),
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
              .describe("唯一任务 ID（如 W1）"),
            content: z
              .string()
              .refine((value) => value.trim().length > 0, "任务正文不能为空")
              .describe("替换对应 ## 任务标题下的正文，不能包含 #/## 标题（最低用 ###）或未闭合代码围栏"),
          })
          .optional()
          .describe("按任务增量更新（与顶层 content 互斥）"),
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
      description: "列出当前 owner 的 worker 与待确认通知，可按状态过滤；这不是等待或保活机制，不要用它反复轮询",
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
      description: "异步启动一个 Pi、Codex、Codex Magpie (codex-magpie) 或 Antigravity (agy) 子任务，必须显式选择 worktree 或 existing 工作区。接受后立即返回（可能仍在排队），运行提醒与终态通过 Worker outbox 自动通知父会话，不要轮询保活",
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
      description: "异步续接已确认停止的 worker 原生会话，cwd、home 和原生身份保持不变；纠偏时用同一 workerId 和说明具体偏差、下一步交付物的新 prompt。接受后立即返回，运行提醒和终态自动通知，交还父回合而非轮询",
      inputSchema: {
        workerId: z.string(),
        prompt: z.string(),
        taskName: z
          .string()
          .optional()
          .describe("本轮需求的简短标题；省略时取 prompt 首个非空行。不会重命名历史运行"),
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
      description: "分页读取一次运行的原始事件或 stderr；无 cursor 时可传 tail 读末尾小窗口，用返回的 nextCursor 继续",
      inputSchema: {
        workerId: z.string(),
        runId: z.string().optional(),
        stream: z.enum(["events", "stderr"]).optional(),
        cursor: z.string().optional(),
        limit: z.number().int().positive().max(262144).optional(),
        tail: z
          .boolean()
          .optional()
          .describe("无 cursor 时从末尾读取小窗口；省略时从头读取，cursor 优先"),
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
      description: "等待 Worker 进入终态，最长 25 秒。只在用户明确要求当前回合同步等待时调用一次。",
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
      description: "确认已收到运行提醒或终态通知；仅表示收到，不代表验收",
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
      description: "取消当前 owner 的排队或活动运行并等待停止确认；纠偏时指定 workerIds、pause: false，确认停止后再用新提示词 resume。pause: true 会暂停 owner 的新任务与自动唤醒",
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
      description: "在已核实原生会话停止后，将 unknown 运行恢复为 interrupted",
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
      description: "清理插件创建、干净且已停止的 worktree；保留分支、会话和日志",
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
