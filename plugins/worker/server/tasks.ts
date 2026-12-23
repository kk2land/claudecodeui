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
      "Enabled local project id",
    ),
    setup: z
      .boolean()
      .optional()
      .describe("New worktree: run setup preset"),
  });

const gateOptionsSchema = z
  .array(nonBlank("options 项不能为空"))
  .min(1, "options 不能为空")
  .refine(
    (values) =>
      new Set(values.map((value) => value.trim())).size === values.length,
    "options 不能包含重复项",
  )
  .optional()
  .describe("Non-empty unique choices");

const gateSchema = z
  .object({
    question: nonBlank("gate.question 不能为空"),
    options: gateOptionsSchema,
  })
  .optional()
  .describe("Blocks until action=resolve records notes");

const followUpSchema = z
  .object({
    taskId: nonBlank("followUp.taskId 不能为空"),
    version: z.number().int().positive("followUp.version 必须为正整数"),
    runId: nonBlank("followUp.runId 不能为空"),
  })
  .optional()
  .describe("Read-only completed-attempt follow-up");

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
    .min(1, "to 至少包含一个目标"),
  text: z.string().trim().min(1).max(2000),
  followUpId: optionalNonBlank("followUpId 不能为空").describe(
    "Idempotency key for terminal/@idle follow-up",
  ),
});

const taskUpdateSchema = z.object({
  taskId: nonBlank("taskId 不能为空"),
  version: z.number().int().positive("version 必须为正整数"),
  runId: z.string().nullable(),
  action: z.enum(WORKER_TASK_ACTIONS),
  mode: z.enum(["continue", "fresh"]).optional().describe("Rework: continue in the last native session or start fresh. Defaults to continue for writing or worktree tasks with their own previous run."),
  baseRef: optionalNonBlank("baseRef 不能为空").describe("retry: integrated commit"),
  configId: optionalNonBlank("configId 不能为空").describe("Failed rework/unstarted retry; forces fresh"),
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
        "Send guidance: to=[taskId|@all|@idle|@pi|@codex|@agy|@codex-magpie|@geminidock|@worktree:<workerId>]. steering=native submission; queued=checkpoint/continue. followUpId=read-only terminal/@idle follow-up. Check receipts; review unknown before resend.",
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
        "Submit an acceptance-checked task graph; dispatch ready tasks async, return locators. planId names the plan; baseline/constraints/checks shared. gate waits for resolve; followUp reads a completed attempt (not with verificationKey). Unmet deps wait; no polling. Codes: TASK_CONTENT_CONFLICT/TASK_DEPENDENCY_MISSING/TASK_DEPENDENCY_CYCLE/TASK_INVALID_INPUT",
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
        "Decide by taskId+version: accept/rework/handoff/abandon/reuse/resolve; answer waiting_input; retry blocked. resolve needs notes (runId:null if unstarted); runId identifies the attempt; artifacts add paths/commits. view:compact receipt; eventId acks the matching terminal in the CAS. A successful update applies the decision even if ack.acknowledged is false; do not retry the decision. Codes: TASK_STALE/TASK_NOT_READY/TASK_ALREADY_CLOSED/TASK_INVALID_INPUT",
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
        "Page open tasks with nextCursor; settled history: worker_task_result; no polling",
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
        "Read taskId/runId (both must agree); logs: worker_logs. compact=selected attempt review; report=adds verbatim final text. full:true takes precedence over view and returns history. Error: TASK_NOT_FOUND",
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
