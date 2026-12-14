import assert from "node:assert/strict";
import test from "node:test";
import express from "express";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { Request, Response } from "express";
import { createWorkerMcpServer, uiError } from "../server/mcp.js";
import { parseTaskDetailQuery, parseTaskPanelQuery } from "../server/tasks.js";
import type { WorkerService } from "../server/service.js";
import type { WorkerOwner } from "../shared/contracts.js";
import {
  type WorkerTask,
  type WorkerTaskAttempt,
  type WorkerTaskDetail,
  type WorkerTaskPage,
  type WorkerTaskPanelQuery,
  type WorkerTaskSummary,
} from "../shared/tasks.js";
import { WorkerFailure } from "../server/shared/index.js";

const owner: WorkerOwner = {
  id: "task-owner",
  parentSessionId: "task-parent",
  projectId: "task-project",
  projectPath: "/tmp/task-project",
  userId: 1,
  appServerInstanceId: "task-app",
  paused: false,
};

const summary: WorkerTaskSummary = {
  planId: "plan-1",
  taskId: "W1",
  taskName: "fixture task",
  version: 2,
  status: "running",
  dependsOn: ["W0"],
  workerId: "worker-1",
  runId: "run-1",
  reason: null,
  parentSessionId: owner.parentSessionId,
  projectId: owner.projectId,
};

const attempt: WorkerTaskAttempt = {
  taskId: "W1",
  version: 2,
  runId: "run-1",
  workerId: "worker-1",
  status: "running",
  kind: "run",
  dependsOn: ["W0"],
  inputVersion: null,
  verificationKey: null,
  conclusion: null,
  verification: null,
  evidence: [],
  artifacts: [],
  notes: null,
  finalText: null,
  reason: null,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

const task: WorkerTask = {
  ...summary,
  prompt: "do it",
  acceptance: "tests pass",
  workspace: { mode: "existing" },
  writePaths: ["src"],
  taskRole: "development",
  configId: "cfg-1",
  verificationKey: "verify-1",
  conclusion: null,
  verification: null,
  evidence: [],
  notes: null,
  inputVersion: null,
  reusedFromTaskId: null,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

const detail: WorkerTaskDetail = {
  task,
  plan: null,
  attempts: [attempt],
  summary,
  upstream: [],
  downstream: [],
  report: "# fixture",
};
const page: WorkerTaskPage<WorkerTaskSummary> = {
  items: [summary],
  nextCursor: "next-1",
};

type TaskMethods = {
  submitTasks(ownerId: string, input: unknown): unknown;
  updateTask(ownerId: string, input: unknown): unknown;
  taskSnapshot(ownerId: string, query: unknown): unknown;
  taskResult(ownerId: string, query: unknown): unknown;
  taskPanel(query: WorkerTaskPanelQuery): unknown;
  taskPanelResult(
    query: WorkerTaskPanelQuery & {
      projectId: string;
      parentSessionId: string;
    },
    taskId: string,
  ): unknown;
};
type FixtureService = WorkerService & TaskMethods;

const uiToken = "ui-token";

/** Mirrors entry.ts's wrappers; entry itself starts the host on import and is not test-importable. */
function uiOnly(req: Request, res: Response, next: () => void): void {
  if (req.header("authorization") !== `Bearer ${uiToken}`) {
    res.status(401).json({ error: { code: "UNAUTHORIZED", message: "未授权" } });
    return;
  }
  next();
}

const route =
  (handler: (req: Request) => unknown | Promise<unknown>) =>
  async (req: Request, res: Response): Promise<void> => {
    try {
      res.json(await handler(req));
    } catch (error) {
      const failure = uiError(error);
      res.status(failure.status).json(failure.body);
    }
  };

type Fixture = {
  service: FixtureService;
  calls: Array<{ method: keyof TaskMethods; args: unknown[] }>;
  failures: Map<keyof TaskMethods, Error>;
};

/** Minimal structural WorkerService used to exercise the boundary without W3's implementation. */
function fixture(): Fixture {
  const calls: Fixture["calls"] = [];
  const failures = new Map<keyof TaskMethods, Error>();
  const run = <K extends keyof TaskMethods>(
    method: K,
    args: unknown[],
    value: unknown,
  ): unknown => {
    calls.push({ method, args });
    const failure = failures.get(method);
    if (failure) throw failure;
    return value;
  };
  const service = {
    context(ownerId: string) {
      return {
        owner: { id: ownerId },
        plan: null,
        projectWorkers: { enabled: true },
        settings: {},
        counts: {},
        activeWorkers: [],
        notifications: [],
      };
    },
    canHandOffTurn: () => false,
    submitTasks: (ownerId: string, input: unknown) =>
      run("submitTasks", [ownerId, input], { planId: "plan-1", tasks: [summary] }),
    updateTask: (ownerId: string, input: unknown) =>
      run("updateTask", [ownerId, input], {
        task: summary,
        attempt,
        affected: [],
      }),
    taskSnapshot: (ownerId: string, query: unknown) =>
      run("taskSnapshot", [ownerId, query], page),
    taskResult: (ownerId: string, query: unknown) =>
      run("taskResult", [ownerId, query], {
        summary,
        attempt,
        conclusion: null,
        verification: null,
        evidence: [],
      }),
    taskPanel: (query: unknown) => run("taskPanel", [query], page),
    taskPanelResult: (query: unknown, taskId: string) =>
      run("taskPanelResult", [query, taskId], detail),
  } as unknown as Fixture["service"];
  return { service, calls, failures };
}

function raw(result: unknown): string {
  const content = (result as { content?: { type: string; text?: string }[] })
    .content;
  return content?.find((item) => item.type === "text")?.text ?? "";
}

function text(result: unknown): unknown {
  return JSON.parse(raw(result));
}

async function mcpHost(
  service: WorkerService,
  token: string,
): Promise<{ url: URL; close: () => Promise<void> }> {
  const app = express();
  app.use(express.json());
  app.post("/api/worker-mcp", async (req, res) => {
    const header = req.headers.authorization;
    const supplied = header?.startsWith("Bearer ") ? header.slice(7) : undefined;
    if (supplied !== token) {
      res.status(401).json({ error: { code: "UNAUTHORIZED", message: "no" } });
      return;
    }
    const server = createWorkerMcpServer(service, owner);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  });
  const http = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => http.once("listening", resolve));
  const address = http.address();
  if (!address || typeof address === "string") throw new Error("no port");
  return {
    url: new URL(`http://127.0.0.1:${address.port}/api/worker-mcp`),
    close: () =>
      new Promise<void>((resolve) => {
        http.closeAllConnections();
        http.close(() => resolve());
      }),
  };
}

async function connected(service: WorkerService) {
  const host = await mcpHost(service, "task-token");
  const client = new Client({ name: "task-test", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(host.url, {
    requestInit: { headers: { authorization: "Bearer task-token" } },
  });
  await client.connect(transport);
  return {
    client,
    close: async () => {
      await client.close();
      await host.close();
    },
  };
}

test("task MCP tools are discoverable with the agreed input shapes", async () => {
  const { service } = fixture();
  const host = await connected(service);
  try {
    const tools = await host.client.listTools();
    const names = tools.tools.map((tool) => tool.name);
    for (const name of [
      "worker_task_submit",
      "worker_task_update",
      "worker_task_snapshot",
      "worker_task_result",
    ])
      assert.ok(names.includes(name), `${name} is registered`);

    const submit = tools.tools.find(
      (tool) => tool.name === "worker_task_submit",
    )?.inputSchema as {
      required?: string[];
      properties?: Record<string, unknown>;
    };
    assert.deepEqual(submit.required?.sort(), ["planId", "tasks"]);
    const update = tools.tools.find(
      (tool) => tool.name === "worker_task_update",
    )?.inputSchema as {
      required?: string[];
      properties?: { action?: { enum?: string[] } };
    };
    assert.deepEqual(update.required?.sort(), [
      "action",
      "runId",
      "taskId",
      "version",
    ]);
    assert.deepEqual(update.properties?.action?.enum, [
      "accept",
      "rework",
      "handoff",
      "abandon",
      "reuse",
      "answer",
      "retry",
      "resolve",
    ]);
  } finally {
    await host.close();
  }
});

test("worker_task_submit validates once and forwards the authenticated owner", async () => {
  const { service, calls } = fixture();
  const host = await connected(service);
  try {
    const input = {
      planId: "plan-1",
      baseline: "base",
      constraints: "stay scoped",
      checks: "npm test",
      tasks: [
        {
          taskId: "W1",
          taskName: "fixture task",
          prompt: "do it",
          acceptance: "tests pass",
          dependsOn: ["W0"],
          workspace: { mode: "existing" as const },
          writePaths: ["src"],
          taskRole: "code_review" as const,
          configId: "cfg-1",
          verificationKey: "verify-1",
        },
      ],
    };
    const submitted = await host.client.callTool({
      name: "worker_task_submit",
      arguments: input,
    });
    assert.equal(submitted.isError, undefined);
    assert.deepEqual(text(submitted), { planId: "plan-1", tasks: [summary] });
    assert.deepEqual(calls, [
      { method: "submitTasks", args: [owner.id, input] },
    ]);

    const rejected = await host.client.callTool({
      name: "worker_task_submit",
      arguments: { planId: "plan-1", tasks: [] },
    });
    assert.equal(rejected.isError, true);
    assert.equal(calls.length, 1, "boundary rejection never reaches the service");
  } finally {
    await host.close();
  }
});

test("worker_task_update forwards decisions and preserves machine error codes", async () => {
  const { service, calls, failures } = fixture();
  const host = await connected(service);
  try {
    const input = {
      taskId: "W1",
      version: 2,
      runId: null,
      action: "rework" as const,
      notes: "fix the failing case",
      artifacts: [{ path: "src/a.ts", commit: "abc123" }],
    };
    const updated = await host.client.callTool({
      name: "worker_task_update",
      arguments: input,
    });
    assert.deepEqual(text(updated), {
      task: summary,
      attempt,
      affected: [],
    });
    assert.deepEqual(calls, [{ method: "updateTask", args: [owner.id, input] }]);

    const compactInput = {
      ...input,
      view: "compact" as const,
      eventId: "event-1",
    };
    await host.client.callTool({
      name: "worker_task_update",
      arguments: compactInput,
    });
    assert.deepEqual(calls.at(-1), {
      method: "updateTask",
      args: [owner.id, compactInput],
    });

    const invalid = await host.client.callTool({
      name: "worker_task_update",
      arguments: { ...input, action: "approve" },
    });
    assert.equal(invalid.isError, true);
    assert.equal(calls.length, 2, "an unknown action is rejected at the boundary");

    failures.set(
      "updateTask",
      new WorkerFailure("TASK_STALE", "task is stale"),
    );
    const conflict = await host.client.callTool({
      name: "worker_task_update",
      arguments: input,
    });
    assert.equal(conflict.isError, true);
    assert.deepEqual(text(conflict), {
      error: { code: "TASK_STALE", message: "task is stale" },
    });
  } finally {
    await host.close();
  }
});

test("worker_task_snapshot and worker_task_result stay paginated and on-demand", async () => {
  const { service, calls } = fixture();
  const host = await connected(service);
  try {
    const snapshot = await host.client.callTool({
      name: "worker_task_snapshot",
      arguments: { cursor: "cursor-1", limit: 5 },
    });
    assert.deepEqual(text(snapshot), page);
    assert.deepEqual(calls.at(-1), {
      method: "taskSnapshot",
      args: [owner.id, { cursor: "cursor-1", limit: 5 }],
    });

    await host.client.callTool({
      name: "worker_task_snapshot",
      arguments: {
        parentSessionId: "other-session",
        projectId: "other-project",
        ownerId: "attacker",
        cursor: "cursor-2",
      },
    });
    assert.deepEqual(calls.at(-1), {
      method: "taskSnapshot",
      args: [owner.id, { cursor: "cursor-2" }],
    });

    const compact = await host.client.callTool({
      name: "worker_task_result",
      arguments: { taskId: "W1" },
    });
    const compactResult = {
      summary,
      attempt,
      conclusion: null,
      verification: null,
      evidence: [],
    };
    assert.deepEqual(text(compact), compactResult);
    assert.deepEqual(calls.at(-1), {
      method: "taskResult",
      args: [owner.id, { taskId: "W1" }],
    });

    const full = await host.client.callTool({
      name: "worker_task_result",
      arguments: { taskId: "W1", full: true },
    });
    assert.deepEqual(text(full), compactResult);
    assert.deepEqual(calls.at(-1), {
      method: "taskResult",
      args: [owner.id, { taskId: "W1", full: true }],
    });

    await host.client.callTool({
      name: "worker_task_result",
      arguments: { taskId: "W1", view: "report" },
    });
    assert.deepEqual(calls.at(-1), {
      method: "taskResult",
      args: [owner.id, { taskId: "W1", view: "report" }],
    });
  } finally {
    await host.close();
  }
});

async function panelHost(service: FixtureService) {
  const app = express();
  app.use(express.json());
  app.get(
    "/tasks",
    uiOnly,
    route((req) => service.taskPanel(parseTaskPanelQuery(req.query))),
  );
  app.get(
    "/tasks/:taskId",
    uiOnly,
    route((req) =>
      service.taskPanelResult(
        parseTaskDetailQuery(req.query),
        String(req.params.taskId),
      ),
    ),
  );
  const http = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => http.once("listening", resolve));
  const address = http.address();
  if (!address || typeof address === "string") throw new Error("no port");
  return {
    base: `http://127.0.0.1:${address.port}`,
    close: () =>
      new Promise<void>((resolve) => {
        http.closeAllConnections();
        http.close(() => resolve());
      }),
  };
}

test("UI task panel is authenticated, scoped, paginated, and includes settled tasks", async () => {
  const { service, calls, failures } = fixture();
  const host = await panelHost(service);
  try {
    const anonymous = await fetch(`${host.base}/tasks`);
    assert.equal(anonymous.status, 401);
    assert.equal((await anonymous.json()).error.code, "UNAUTHORIZED");
    const wrong = await fetch(`${host.base}/tasks`, {
      headers: { authorization: "Bearer owner-token" },
    });
    assert.equal(wrong.status, 401);

    const listed = await fetch(
      `${host.base}/tasks?projectId=${owner.projectId}&parentSessionId=${owner.parentSessionId}&cursor=c1&limit=2&ownerId=attacker`,
      { headers: { authorization: "Bearer ui-token" } },
    );
    assert.equal(listed.status, 200);
    assert.deepEqual(await listed.json(), page);
    assert.deepEqual(calls.at(-1), {
      method: "taskPanel",
      args: [
        {
          projectId: owner.projectId,
          parentSessionId: owner.parentSessionId,
          cursor: "c1",
          limit: 2,
        },
      ],
    });

    const global = await fetch(`${host.base}/tasks?limit=2&ownerId=attacker`, {
      headers: { authorization: "Bearer ui-token" },
    });
    assert.equal(global.status, 200);
    assert.deepEqual(calls.at(-1), {
      method: "taskPanel",
      args: [{ limit: 2 }],
    });

    const blank = await fetch(
      `${host.base}/tasks?projectId=&parentSessionId=&cursor=&limit=`,
      { headers: { authorization: "Bearer ui-token" } },
    );
    assert.equal(blank.status, 200);
    assert.deepEqual(calls.at(-1), {
      method: "taskPanel",
      args: [{}],
    });

    const byProject = await fetch(
      `${host.base}/tasks?projectId=${owner.projectId}`,
      { headers: { authorization: "Bearer ui-token" } },
    );
    assert.equal(byProject.status, 200);
    assert.deepEqual(calls.at(-1), {
      method: "taskPanel",
      args: [{ projectId: owner.projectId }],
    });

    const bySession = await fetch(
      `${host.base}/tasks?parentSessionId=${owner.parentSessionId}`,
      { headers: { authorization: "Bearer ui-token" } },
    );
    assert.equal(bySession.status, 200);
    assert.deepEqual(calls.at(-1), {
      method: "taskPanel",
      args: [{ parentSessionId: owner.parentSessionId }],
    });

    const found = await fetch(
      `${host.base}/tasks/W1?projectId=${owner.projectId}&parentSessionId=${owner.parentSessionId}`,
      { headers: { authorization: "Bearer ui-token" } },
    );
    assert.equal(found.status, 200);
    assert.deepEqual(await found.json(), detail);
    assert.deepEqual(calls.at(-1), {
      method: "taskPanelResult",
      args: [
        { projectId: owner.projectId, parentSessionId: owner.parentSessionId },
        "W1",
      ],
    });

    for (const query of [
      `parentSessionId=${owner.parentSessionId}`,
      `projectId=${owner.projectId}`,
    ]) {
      const before = calls.length;
      const invalid = await fetch(`${host.base}/tasks/W1?${query}`, {
        headers: { authorization: "Bearer ui-token" },
      });
      assert.equal(invalid.status, 400, query);
      assert.equal((await invalid.json()).error.code, "INVALID_INPUT");
      assert.equal(calls.length, before, "ambiguous detail never reaches service");
    }

    for (const query of [
      `projectId=${owner.projectId}&parentSessionId=${owner.parentSessionId}&limit=0`,
      `projectId=${owner.projectId}&parentSessionId=${owner.parentSessionId}&limit=abc`,
      `limit=101`,
    ]) {
      const before = calls.length;
      const invalid = await fetch(`${host.base}/tasks?${query}`, {
        headers: { authorization: "Bearer ui-token" },
      });
      assert.equal(invalid.status, 400, query);
      assert.equal((await invalid.json()).error.code, "INVALID_INPUT");
      assert.equal(calls.length, before, "invalid queries never reach the service");
    }

    failures.set(
      "taskPanelResult",
      new WorkerFailure("TASK_NOT_FOUND", "missing task"),
    );
    const missing = await fetch(
      `${host.base}/tasks/missing?projectId=${owner.projectId}&parentSessionId=${owner.parentSessionId}`,
      { headers: { authorization: "Bearer ui-token" } },
    );
    assert.equal(missing.status, 400);
    assert.deepEqual(await missing.json(), {
      error: { code: "TASK_NOT_FOUND", message: "missing task" },
    });
  } finally {
    await host.close();
  }
});
