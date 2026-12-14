import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { WORKER_TASK_ROLES } from "../shared/task-roles.js";
import type { WorkerTaskRole } from "../shared/task-roles.js";
import {
  WORKER_TASK_ACTIONS,
  type WorkerTaskPanelQuery,
} from "../shared/tasks.js";
import type { WorkerStartWorkspace } from "../shared/contracts.js";
import type { WorkerService } from "./service.js";
import { WorkerFailure } from "./shared/index.js";

/**
 * MCP/UI boundary for the task graph.
 *
 * Shapes are owned by `shared/tasks.ts`, behavior by `WorkerService`. This module only
 * validates external input once and keeps owner/session scope out of every external schema. The
 * task panel routes live in `entry.ts` so they reuse its existing bearer check and error wrapper;
 * no parallel router, port, or service cast is introduced here.
 */

//----------------- BOUNDARY VALIDATION ----------------

const taskRoleValues = WORKER_TASK_ROLES.map((role) => role.value) as [
  WorkerTaskRole,
  ...WorkerTaskRole[],
];

const nonBlank = (message: string) =>
  z.string().refine((value) => value.trim().length > 0, message);

const optionalNonBlank = (message: string) => nonBlank(message).optional();

export const workspaceSchema: z.ZodType<WorkerStartWorkspace> = z
  .object({
    mode: z.enum(["worktree", "existing"]),
    cwd: z.string().optional(),
    baseRef: z.string().optional(),
    allowDirtySource: z.boolean().optional(),
    projectId: optionalNonBlank("workspace.projectId 不能为空").describe(
      "Target local project id from worker_context view=projects; owner projectId stays unchanged",
    ),
    setup: z
      .boolean()
      .optional()
      .describe(
        "Only for new worktree mode: set true to run local worktree setup/copy/port config",
      ),
  })
  .describe("Explicitly choose worktree or existing; fields match worker_start");

const gateOptionsSchema = z
  .array(nonBlank("options 项不能为空"))
  .min(1, "options 不能为空")
  .refine(
    (values) =>
      new Set(values.map((value) => value.trim())).size === values.length,
    "options 不能包含重复项",
  )
  .optional()
  .describe("Optional non-empty unique choices for the decision gate");

const gateSchema = z
  .object({
    question: nonBlank("gate.question 不能为空"),
    options: gateOptionsSchema,
  })
  .optional()
  .describe(
    "Pre-launch decision gate; blocks launch until worker_task_update action=resolve records the decision in notes",
  );

const followUpSchema = z
  .object({
    taskId: nonBlank("followUp.taskId 不能为空"),
    version: z.number().int().positive("followUp.version 必须为正整数"),
    runId: nonBlank("followUp.runId 不能为空"),
  })
  .optional()
  .describe(
    "Independent read-only follow-up of a completed attempt in the same plan; freezes its report without modifying or invalidating it",
  );

const submitTaskSchema = z.object({
  taskId: nonBlank("taskId 不能为空"),
  taskName: nonBlank("taskName 不能为空"),
  prompt: nonBlank("prompt 不能为空"),
  acceptance: nonBlank("acceptance 不能为空"),
  dependsOn: z.array(nonBlank("dependsOn 不能为空")).optional(),
  workspace: workspaceSchema,
  writePaths: z.array(z.string()).describe("Declared write scope; [] means read-only"),
  taskRole: z.enum(taskRoleValues).optional(),
  configId: z.string().optional(),
  verificationKey: z.string().optional(),
  gate: gateSchema,
  followUp: followUpSchema,
});

const taskSubmitSchema = z.object({
  planId: nonBlank("planId 不能为空"),
  baseline: z.string().optional(),
  constraints: z.string().optional(),
  checks: z.string().optional(),
  tasks: z.array(submitTaskSchema).min(1, "tasks 至少包含一个任务"),
});

const sendTaskSchema = z.object({
  planId: nonBlank("planId 不能为空"),
  to: z
    .array(nonBlank("任务编号不能为空"))
    .min(1, "to 至少包含一个目标")
    .describe(
      "Target task ids or selectors in the same plan: taskId, @all, @idle, @pi, @codex, @agy, @codex-magpie, @worktree:<workerId>",
    ),
  text: z.string().trim().min(1).max(2000),
  followUpId: optionalNonBlank("followUpId 不能为空").describe(
    "Explicit idempotency key for independent read-only follow-up on terminal taskId or @idle targets",
  ),
});

const taskUpdateSchema = z.object({
  taskId: nonBlank("taskId 不能为空"),
  version: z.number().int().positive("version 必须为正整数"),
  runId: z.string().nullable(),
  action: z.enum(WORKER_TASK_ACTIONS),
  mode: z.enum(["continue", "fresh"]).optional().describe("Rework: continue in the last native session or start fresh. Defaults to continue for writing or worktree tasks with their own previous run."),
  baseRef: optionalNonBlank("baseRef 不能为空").describe("retry: use an integrated commit for a blocked worktree"),
  configId: optionalNonBlank("configId 不能为空").describe("Optional replacement configId on failed rework or unstarted blocked retry; forces fresh"),
  reopen: z.boolean().optional().describe("rework/retry: set true to explicitly reopen a task circuit-broken after 3 consecutive real start failures"),
  notes: z.string().optional(),
  artifacts: z
    .array(
      z.object({
        path: nonBlank("artifacts.path 不能为空"),
        commit: z.string().optional(),
      }),
    )
    .optional(),
  view: z.enum(["compact"]).optional(),
  eventId: optionalNonBlank("eventId 不能为空"),
});

const taskSnapshotSchema = z.object({
  cursor: optionalNonBlank("cursor 不能为空"),
  limit: z.number().int().positive().max(100).optional(),
});

const taskResultSchema = z.object({
  taskId: optionalNonBlank("taskId 不能为空"),
  runId: optionalNonBlank("runId 不能为空"),
  full: z.boolean().optional(),
  view: z.enum(["compact", "report"]).optional(),
});

const panelQuerySchema = z.object({
  projectId: optionalNonBlank("projectId 不能为空"),
  parentSessionId: optionalNonBlank("parentSessionId 不能为空"),
  cursor: optionalNonBlank("cursor 不能为空"),
  limit: z.coerce
    .number()
    .int("limit 必须为整数")
    .min(1, "limit 必须大于 0")
    .max(100, "limit 不能超过 100")
    .optional(),
});

const detailQuerySchema = panelQuerySchema.extend({
  projectId: nonBlank("projectId 不能为空"),
  parentSessionId: nonBlank("parentSessionId 不能为空"),
});

function parseOrFail<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (parsed.success) return parsed.data;
  throw new WorkerFailure(
    "INVALID_INPUT",
    parsed.error.issues
      .map((issue) => `${issue.path.join(".") || "input"}: ${issue.message}`)
      .join("; "),
  );
}

function compactPanelQuery(parsed: WorkerTaskPanelQuery): WorkerTaskPanelQuery {
  const query: WorkerTaskPanelQuery = {};
  if (parsed.projectId !== undefined) query.projectId = parsed.projectId;
  if (parsed.parentSessionId !== undefined)
    query.parentSessionId = parsed.parentSessionId;
  if (parsed.cursor !== undefined) query.cursor = parsed.cursor;
  if (parsed.limit !== undefined) query.limit = parsed.limit;
  return query;
}

/** UI query builders often serialize unselected filters as empty strings; omit them once. */
function withoutBlankQuery(value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  return Object.fromEntries(
    Object.entries(value).filter(([, item]) => item !== "" && item !== undefined),
  );
}

/**
 * `GET /tasks` accepts every scope dimension independently: global (neither), a project, a parent
 * session, or both. Absence is meaningful and is never filled in by the boundary.
 */
export function parseTaskPanelQuery(value: unknown): WorkerTaskPanelQuery {
  return compactPanelQuery(
    parseOrFail(panelQuerySchema, withoutBlankQuery(value)),
  );
}

/**
 * `GET /tasks/:taskId` needs both dimensions because task ids are stable per
 * (parentSessionId, projectId) scope; without them a same-named task is ambiguous.
 */
export function parseTaskDetailQuery(
  value: unknown,
): WorkerTaskPanelQuery & {
  projectId: string;
  parentSessionId: string;
} {
  const parsed = parseOrFail(detailQuerySchema, value);
  return {
    projectId: parsed.projectId,
    parentSessionId: parsed.parentSessionId,
    ...(parsed.cursor === undefined ? {} : { cursor: parsed.cursor }),
    ...(parsed.limit === undefined ? {} : { limit: parsed.limit }),
  };
}

//----------------- MCP TOOLS ----------------

function result(value: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(value) }],
  };
}

/** Task failures keep the stable machine code; old tools retain their message-only shape. */
function taskFailure(error: unknown) {
  const code =
    error instanceof WorkerFailure
      ? error.code
      : typeof (error as { code?: unknown } | null)?.code === "string"
        ? (error as { code: string }).code
        : "INTERNAL";
  const message = error instanceof Error ? error.message : String(error);
  return {
    content: [
      { type: "text" as const, text: JSON.stringify({ error: { code, message } }) },
    ],
    isError: true,
  };
}

/**
 * Registers the task-graph tools on the authenticated owner's stateless MCP server. Owner and
 * session scope always come from the token-backed owner, never from tool arguments.
 */
export function registerWorkerTaskTools(
  server: McpServer,
  service: WorkerService,
  ownerId: string,
): void {
  server.registerTool(
    "worker_send",
    {
      description:
        "Send guidance to tasks in one plan via taskId or selectors (@all, @idle, @pi, @codex, @agy, @codex-magpie, @worktree:<workerId>). steering means native submission in progress (supported AGY ACP or Magpie), queued means checkpoint pickup or automatic continuation on success. Pass followUpId to launch independent read-only follow-up tasks for terminal taskId or @idle targets without mutating settled results. Inspect full task result for receipts. Unknown delivery must be reviewed before resending.",
      inputSchema: sendTaskSchema.shape,
    },
    async ({ planId, to, text, followUpId }) => {
      try {
        return result(
          await service.sendTaskMessage(ownerId, planId, to, text, followUpId),
        );
      } catch (error) {
        return taskFailure(error);
      }
    },
  );

  server.registerTool(
    "worker_task_submit",
    {
      description:
        "Submit an acceptance-checked task graph with dependencies and dispatch ready tasks asynchronously; returns locators, not prompts. planId identifies the plan; baseline/constraints/checks are shared. Each task needs acceptance and explicit workspace (optional workspace.projectId, workspace.setup:true for new worktree preset); optional gate blocks launch until resolved, optional followUp creates an independent read-only follow-up of a completed attempt (mutually exclusive with verificationKey); unmet dependencies wait, do not poll. Codes: TASK_CONTENT_CONFLICT/TASK_DEPENDENCY_MISSING/TASK_DEPENDENCY_CYCLE/TASK_INVALID_INPUT",
      inputSchema: taskSubmitSchema.shape,
    },
    async (input) => {
      try {
        return result(await service.submitTasks(ownerId, input));
      } catch (error) {
        return taskFailure(error);
      }
    },
  );

  server.registerTool(
    "worker_task_update",
    {
      description:
        "Record an acceptance decision by taskId and version: accept/rework/handoff/abandon/reuse/resolve. Use resolve with notes to answer a pending gate (runId:null when unstarted). For waiting_input use answer with notes to continue. For blocked tasks use retry after resolving the cause, optionally with an integrated baseRef, reopen:true (for rework/retry after 3 consecutive real start failures), or configId (also allowed on failed rework; forces fresh). Retry returns the post-dispatch state; attention=blocked means inspect reason even if status=ready. runId identifies the attempt (null if none); artifacts list evidence paths and commits. Pass view:compact for a compact receipt; pass eventId to ack the matching task/version/run terminal notification in the same call (ack only after a successful CAS). A successful update applies the decision even if ack.acknowledged is false; do not retry the decision. Use standalone worker_ack only for a verified event actually handled that still needs a receipt (for example an old/invalidated terminal record or a reminder with no matching CAS). Codes: TASK_STALE/TASK_NOT_READY/TASK_ALREADY_CLOSED/TASK_INVALID_INPUT",
      inputSchema: taskUpdateSchema.shape,
    },
    async (input) => {
      try {
        return result(await service.updateTask(ownerId, input));
      } catch (error) {
        return taskFailure(error);
      }
    },
  );

  server.registerTool(
    "worker_task_snapshot",
    {
      description:
        "Page this owner's open-task snapshot; use the previous nextCursor; settled tasks/history: worker_task_result; do not poll",
      inputSchema: taskSnapshotSchema.shape,
    },
    async (query) => {
      try {
        return result(await service.taskSnapshot(ownerId, query));
      } catch (error) {
        return taskFailure(error);
      }
    },
  );

  server.registerTool(
    "worker_task_result",
    {
      description:
        "Read a task summary by taskId or runId (both must agree when supplied); raw logs excluded. view:compact returns one selected attempt's review fields (cwd/artifacts/outcome/excerpt, no report/history); view:report adds that attempt's verbatim final text only. Pass full:true only for intentional history; full:true takes precedence over view. Raw events stay in worker_logs. Error: TASK_NOT_FOUND",
      inputSchema: taskResultSchema.shape,
    },
    async (query) => {
      try {
        return result(await service.taskResult(ownerId, query));
      } catch (error) {
        return taskFailure(error);
      }
    },
  );
}

/** Panel filters are the same optional scope/cursor shape as the ledger query. */
export type WorkerTaskPanelFilter = WorkerTaskPanelQuery;
