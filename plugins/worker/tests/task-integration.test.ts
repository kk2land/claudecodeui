import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import express from "express";
import type { Request, Response } from "express";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { parseTaskMail } from "../server/task-mail.js";
import { createService, owner, temporaryRoot } from "./helpers.js";
import { createWorkerMcpServer, uiError } from "../server/mcp.js";
import { parseTaskDetailQuery, parseTaskPanelQuery } from "../server/tasks.js";
import { WorkerService } from "../server/service.js";
import type { WorkerOwner } from "../shared/contracts.js";
import type {
  WorkerTaskDetail,
  WorkerTaskPage,
  WorkerTaskSummary,
} from "../shared/tasks.js";

/**
 * End-to-end task graph over the *real* WorkerService, real MCP HTTP transport and real UI HTTP
 * routes. The boundary-only suite (tasks.test.ts) uses a fake service, so this case covers the
 * production path it cannot see: submit through MCP, notification event identity, batch ack that
 * must not decide the task, automatic downstream start after accept, and the same ledger read
 * through global/project/session panels as through scoped detail.
 */

const REPORT =
  "结论：集成任务完成 | 验证：node --test task-integration | 证据：plugins/worker/tests/task-integration.test.ts";

type Json = { status: number; body: any };

type WorkerNotice = {
  id: string;
  taskId?: string;
  status?: string;
  delivery?: string;
  version: number;
  workerId: string;
  runId: string;
  evidence: string[];
};

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor<T>(
  read: () => Promise<T>,
  accept: (value: T) => boolean,
  label: string,
  timeoutMs = 20000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (accept(value)) return value;
    if (Date.now() > deadline)
      throw new Error(`timed out waiting for ${label}: ${JSON.stringify(value)}`);
    await wait(25);
  }
}

function textOf(result: unknown): any {
  const content = (result as { content?: { type: string; text?: string }[] })
    .content;
  const raw = content?.find((item) => item.type === "text")?.text ?? "";
  return JSON.parse(raw);
}

async function mcpHost(
  service: WorkerService,
  owner: WorkerOwner,
  token: string,
): Promise<{ url: URL; close: () => Promise<void> }> {
  const app = express();
  app.use(express.json());
  app.post("/task-mail", (req, res) => {
    const token = req.header("authorization")?.slice(7);
    res.json(service.taskMail(token, parseTaskMail(req.body)));
  });
  app.post("/api/worker-mcp", async (req, res) => {
    const header = req.header("authorization");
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
  service.mailPort = address.port;
  return {
    url: new URL(`http://127.0.0.1:${address.port}/api/worker-mcp`),
    close: () =>
      new Promise<void>((resolve) => {
        http.closeAllConnections();
        http.close(() => resolve());
      }),
  };
}

async function connected(
  service: WorkerService,
  owner: WorkerOwner,
  token: string,
) {
  const host = await mcpHost(service, owner, token);
  const client = new Client({ name: "task-integration", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(host.url, {
    requestInit: { headers: { authorization: `Bearer ${token}` } },
  });
  await client.connect(transport);
  const call = async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: args });
    return { isError: result.isError === true, value: textOf(result) };
  };
  return { client, call, close: () => client.close().then(() => host.close()) };
}

/** Mirrors entry.ts's UI wrappers over the real service (entry starts a host on import). */
function uiHost(service: WorkerService, token: string) {
  const app = express();
  app.use((req, res, next) => {
    if (req.header("authorization") !== `Bearer ${token}`) {
      res.status(401).json({ error: { code: "UNAUTHORIZED", message: "未授权" } });
      return;
    }
    next();
  });
  const route =
    (handler: (req: Request) => unknown) =>
    async (req: Request, res: Response): Promise<void> => {
      try {
        res.json(await handler(req));
      } catch (error) {
        const failure = uiError(error);
        res.status(failure.status).json(failure.body);
      }
    };
  app.get(
    "/tasks",
    route((req) =>
      service.taskPanel(
        parseTaskPanelQuery(req.query as Record<string, unknown>),
      ),
    ),
  );
  app.get(
    "/tasks/:taskId",
    route((req) =>
      service.taskPanelResult(
        parseTaskDetailQuery(req.query as Record<string, unknown>),
        String(req.params.taskId),
      ),
    ),
  );
  const http = app.listen(0, "127.0.0.1");
  const ready = new Promise<{ port: number }>((resolve) => {
    http.once("listening", () => {
      const address = http.address();
      if (!address || typeof address === "string")
        throw new Error("no UI port");
      resolve({ port: address.port });
    });
  });
  return {
    ready,
    get: async (pathname: string): Promise<Json> => {
      const { port } = await ready;
      const response = await fetch(`http://127.0.0.1:${port}${pathname}`, {
        headers: { authorization: `Bearer ${token}` },
      });
      return { status: response.status, body: await response.json() };
    },
    close: () =>
      new Promise<void>((resolve) => {
        http.closeAllConnections();
        http.close(() => resolve());
      }),
  };
}

const uiToken = "task-integration-ui";
const mcpToken = "task-integration-mcp";

test(
  "real service: MCP submit -> notification event -> batch ack -> accept -> downstream -> UI scopes",
  { timeout: 45000 },
  async (t: TestContext) => {
    const root = temporaryRoot("worker-task-integration-");
    const { service, project, data } = createService(t, root, {
      TEST_FINAL_TEXT: REPORT,
    });
    const owner: WorkerOwner = {
      id: "owner-1",
      parentSessionId: "parent-1",
      projectId: "project-1",
      projectPath: project,
      userId: 7,
      appServerInstanceId: "app-1",
      paused: false,
    };
    const mcp = await connected(service, owner, mcpToken);
    const ui = uiHost(service, uiToken);
    t.after(async () => {
      await mcp.close();
      await ui.close();
    });

    const task = (
      taskId: string,
      dependsOn: string[] = [],
    ): Record<string, unknown> => ({
      taskId,
      taskName: `集成任务 ${taskId}`,
      prompt: `完成 ${taskId}`,
      acceptance: `${taskId} 完成且自检通过`,
      dependsOn,
      workspace: { mode: "existing" },
      writePaths: [],
    });

    // 1. Normal entry: submit through the real MCP tool with the token-scoped owner.
    const submitted = await mcp.call("worker_task_submit", {
      planId: "plan-integration",
      tasks: [task("W"), task("D", ["W"])],
    });
    assert.equal(submitted.isError, false);
    assert.equal(submitted.value.planId, "plan-integration");
    assert.deepEqual(
      submitted.value.tasks.map((item: WorkerTaskSummary) => item.taskId),
      ["W", "D"],
    );

    // 2. The completion event itself must carry the task identity and the attempt version.
    const wEvent = await waitFor<WorkerNotice | undefined>(
      async () => {
        const context = await mcp.call("worker_context", {});
        return (context.value.notifications as WorkerNotice[]).find(
          (item) =>
            item.taskId === "W" &&
            item.status === "completed" &&
            item.delivery !== "delivered",
        );
      },
      (value) => value !== undefined,
      "W completion notification",
    );
    assert.ok(wEvent);
    assert.equal(wEvent.version, 1);
    assert.equal(wEvent.workerId.length > 0, true);
    assert.equal(wEvent.runId.length > 0, true);
    assert.deepEqual(wEvent.evidence, [
      "plugins/worker/tests/task-integration.test.ts",
    ]);

    const wBefore = await ui.get(
      "/tasks/W?projectId=project-1&parentSessionId=parent-1",
    );
    assert.equal(wBefore.status, 200);
    assert.equal(wBefore.body.summary.taskId, "W");
    assert.equal(wBefore.body.summary.version, wEvent.version);
    assert.equal(wBefore.body.summary.runId, wEvent.runId);
    assert.equal(wBefore.body.summary.status, "review");

    // D is downstream and must not run until W is accepted.
    const dBefore = await ui.get(
      "/tasks/D?projectId=project-1&parentSessionId=parent-1",
    );
    assert.equal(dBefore.status, 200);
    assert.notEqual(dBefore.body.summary.status, "review");
    assert.equal(dBefore.body.summary.workerId, null);
    assert.equal(dBefore.body.summary.status, "waiting");
    assert.equal(dBefore.body.attempts.length, 1);
    assert.equal(dBefore.body.attempts[0].runId, null, "downstream has no run before accept");

    // 3. One batch ack acknowledges every pending event for W, and decides nothing:
    //    ack only moves delivery state; the task is still in review afterwards.
    const eventIds = (
      (await mcp.call("worker_context", {})).value.notifications as any[]
    )
      .filter((item) => item.taskId === "W")
      .map((item) => item.id);
    assert.ok(eventIds.includes(wEvent.id), "batch contains the completion event");
    const acked = await mcp.call("worker_ack", { eventIds });
    assert.equal(acked.isError, false);
    assert.equal(acked.value.acknowledged, eventIds.length);

    const afterAck = await mcp.call("worker_context", {});
    for (const item of afterAck.value.notifications as any[])
      if (item.taskId === "W")
        assert.equal(item.delivery, "delivered", "ack settles delivery only");
    const wAfterAck = await ui.get(
      "/tasks/W?projectId=project-1&parentSessionId=parent-1",
    );
    assert.equal(wAfterAck.body.summary.status, "review");
    assert.equal(wAfterAck.body.summary.version, 1);

    // 4. Accept is the ledger decision; only now does D start automatically.
    const accepted = await mcp.call("worker_task_update", {
      taskId: "W",
      version: wEvent.version,
      runId: wEvent.runId,
      action: "accept",
    });
    assert.equal(accepted.isError, false);
    assert.equal(accepted.value.task.status, "accepted");

    const dDone = await waitFor(
      async () => {
        const detail = await ui.get(
          "/tasks/D?projectId=project-1&parentSessionId=parent-1",
        );
        return detail.body as WorkerTaskDetail;
      },
      (detail) => detail.summary.status === "review",
      "D auto-run to review",
    );
    assert.equal(dDone.summary.workerId !== null, true);
    assert.equal(dDone.attempts.length, 1);
    assert.deepEqual(dDone.summary.dependsOn, ["W"]);

    // 5. Short MCP receipt and scoped detail agree on stored report fields.
    const short = await mcp.call("worker_task_result", {
      runId: dDone.summary.runId,
    });
    assert.equal(short.isError, false);
    assert.equal(short.value.conclusion, "集成任务完成");
    assert.equal(short.value.verification, "node --test task-integration");
    assert.deepEqual(short.value.evidence, [
      "plugins/worker/tests/task-integration.test.ts",
    ]);
    assert.equal(short.value.parsed, true);
    assert.equal("detail" in short.value, false, "short receipt omits detail");
    assert.equal(dDone.task.conclusion, short.value.conclusion);

    // 6. Global, project, and parent-session panels read the same ledger rows as scoped detail.
    const expected = new Map<string, WorkerTaskSummary>([
      ["W", accepted.value.task],
      ["D", dDone.summary],
    ]);
    for (const query of [
      "",
      "?projectId=project-1",
      "?projectId=project-1&parentSessionId=parent-1",
      "?parentSessionId=parent-1",
    ]) {
      const listed = await ui.get(`/tasks${query}`);
      assert.equal(listed.status, 200, query);
      const page = listed.body as WorkerTaskPage<WorkerTaskSummary>;
      for (const [taskId, summary] of expected) {
        const row = page.items.find((item) => item.taskId === taskId);
        assert.ok(row, `${taskId} appears in ${query || "global"} panel`);
        assert.equal(row.version, summary.version);
        assert.equal(row.status, summary.status);
        assert.equal(row.runId, summary.runId);
        assert.equal(row.parentSessionId, "parent-1");
        assert.equal(row.projectId, "project-1");
      }
    }

    // 7. Log cleanup must not damage the stored detail or the short receipt.
    const dRunId = dDone.summary.runId;
    const dWorkerId = dDone.summary.workerId;
    assert.ok(dRunId);
    assert.ok(dWorkerId);
    const runDir = path.join(data, "logs", dWorkerId, dRunId);
    fs.rmSync(runDir, { recursive: true, force: true });
    assert.equal(fs.existsSync(runDir), false);

    const afterCleanup = await mcp.call("worker_task_result", {
      runId: dRunId,
    });
    assert.equal(afterCleanup.isError, false);
    assert.equal(afterCleanup.value.conclusion, "集成任务完成");
    assert.equal(afterCleanup.value.verification, "node --test task-integration");
    assert.deepEqual(afterCleanup.value.evidence, [
      "plugins/worker/tests/task-integration.test.ts",
    ]);
    const detailAfter = await ui.get(
      "/tasks/D?projectId=project-1&parentSessionId=parent-1",
    );
    assert.equal(detailAfter.status, 200);
    assert.equal(detailAfter.body.task.conclusion, "集成任务完成");
    assert.equal(detailAfter.body.attempts[0].runId, dDone.summary.runId);
    assert.equal(detailAfter.body.attempts[0].conclusion, "集成任务完成");
  },
);

test(
  "real service: gate blocks, resolve replays, launch carries the decision, follow-up freezes the report",
  { timeout: 45000 },
  async (t: TestContext) => {
    const root = temporaryRoot("worker-task-gate-");
    const { service, project, data } = createService(t, root, {
      TEST_FINAL_TEXT: REPORT,
    });
    const mcp = await connected(service, owner(project), "gate-token");
    t.after(mcp.close);

    const gate = { question: "选择执行模式？", options: ["a", "b"] };
    const submitted = await mcp.call("worker_task_submit", {
      planId: "plan-gate",
      tasks: [
        {
          taskId: "G",
          taskName: "关卡任务",
          prompt: "执行关卡任务",
          acceptance: "按决定执行并通过自检",
          workspace: { mode: "existing" },
          writePaths: [],
          gate,
        },
      ],
    });
    assert.equal(submitted.isError, false);
    assert.equal(submitted.value.tasks[0].status, "ready");

    // Unresolved gates block before any real run and surface the decision in the notification.
    const blocked = await waitFor(
      async () => {
        const context = await mcp.call("worker_context", {});
        return (context.value.notifications as any[]).find(
          (item) => item.taskId === "G" && item.status === "blocked",
        );
      },
      (item) => item !== undefined,
      "gate block notification",
    );
    assert.match(blocked.reason, /^TASK_GATE_PENDING:/);
    assert.deepEqual(blocked.question, gate);
    const before = (await mcp.call("worker_task_result", { taskId: "G" }))
      .value;
    assert.equal(before.summary.status, "ready");
    assert.equal(before.summary.runId, null);
    assert.equal(before.attempt.runId, null);
    assert.deepEqual(before.summary.gate, gate);
    assert.match(before.summary.next, /action=resolve/);

    const decision = {
      taskId: "G",
      version: before.summary.version,
      runId: null,
      action: "resolve",
      notes: "a",
    };
    const resolved = await mcp.call("worker_task_update", decision);
    assert.equal(resolved.isError, false);
    assert.equal(resolved.value.task.gate.resolution, "a");
    const replayed = await mcp.call("worker_task_update", decision);
    assert.equal(replayed.isError, false);
    assert.equal(replayed.value.task.gate.resolution, "a");
    assert.equal(replayed.value.task.version, before.summary.version);

    const done = await waitFor(
      async () =>
        (await mcp.call("worker_task_result", { taskId: "G" })).value,
      (value) => value.summary.status === "review",
      "gated task review",
    );
    assert.ok(done.summary.workerId && done.summary.runId);
    const promptPath = path.join(
      data,
      "logs",
      done.summary.workerId,
      done.summary.runId,
      "prompt.md",
    );
    const prompt = await waitFor(
      async () =>
        fs.existsSync(promptPath) ? fs.readFileSync(promptPath, "utf8") : "",
      (value) => value !== "",
      "launch prompt",
    );
    assert.equal(
      prompt.match(/关卡决定: 选择执行模式？ => a/g)?.length,
      1,
    );
    assert.equal(prompt.match(/选择执行模式？/g)?.length, 1);
    assert.equal(prompt.match(/=> a(?!\w)/g)?.length, 1);

    // A completed report can seed an independent read-only follow-up task; the original stays put.
    const source = {
      taskId: "G",
      version: done.summary.version,
      runId: done.summary.runId,
    };
    const follow = await mcp.call("worker_task_submit", {
      planId: "plan-gate",
      tasks: [
        {
          taskId: "F",
          taskName: "追问任务",
          prompt: "基于原报告补充说明",
          acceptance: "回答基于原报告且不改动原任务",
          workspace: { mode: "existing" },
          writePaths: [],
          followUp: source,
        },
      ],
    });
    assert.equal(follow.isError, false);
    const created = (
      await mcp.call("worker_task_result", { taskId: "F" })
    ).value;
    assert.deepEqual(created.summary.followUp, source);
    assert.deepEqual(created.summary.dependsOn, []);

    const followDone = await waitFor(
      async () =>
        (await mcp.call("worker_task_result", { taskId: "F" })).value,
      (value) => value.summary.status === "review",
      "follow-up review",
    );
    const followPromptPath = path.join(
      data,
      "logs",
      followDone.summary.workerId,
      followDone.summary.runId,
      "prompt.md",
    );
    const followPrompt = fs.readFileSync(followPromptPath, "utf8");
    assert.match(followPrompt, /## 追问来源（只读）/);
    assert.match(followPrompt, /原任务: G 关卡任务/);
    assert.match(followPrompt, /结论: 集成任务完成/);
    assert.match(followPrompt, /证据: plugins\/worker\/tests\/task-integration\.test\.ts/);

    const original = (await mcp.call("worker_task_result", { taskId: "G" }))
      .value;
    assert.equal(original.summary.version, done.summary.version);
    assert.equal(original.summary.status, "review");
    assert.equal(original.summary.runId, done.summary.runId);
    assert.equal(original.conclusion, done.conclusion);
  },
);

test("live mail: parent fan-out, scoped peer send, progress and per-attempt receipts", async t => {
  const dir = temporaryRoot("worker-mail-");
  const release = path.join(dir, "release");
  const { service, data, project } = createService(t, dir, {
    TEST_SCENARIO: "hold", TEST_RELEASE_FILE: release, TEST_SESSION_ID: "",
  });
  const mcp = await connected(service, owner(project), "owner-token");
  t.after(mcp.close);
  const task = (taskId: string) => ({
    taskId, taskName: taskId, prompt: taskId, acceptance: "ok",
    workspace: { mode: "existing" }, writePaths: [],
  });
  await mcp.call("worker_task_submit", { planId: "p", tasks: [task("A"), task("B")] });
  await mcp.call("worker_task_submit", { planId: "other", tasks: [task("C")] });
  const scope = { parentSessionId: "parent-1", projectId: "project-1" };
  const detail = (id: string) => service.taskPanelResult(scope, id);
  const script = (id: string) => {
    const { workerId, runId } = detail(id).summary;
    return path.join(data, "logs", workerId!, runId!, "mail.mjs");
  };
  await waitFor(async () => ["A", "B", "C"].every(id => fs.existsSync(script(id))), Boolean, "mail scripts");
  const mail = async (id: string, ...args: string[]) => {
    const result = await promisify(execFile)(process.execPath, [script(id), ...args]);
    return JSON.parse(result.stdout);
  };
  const sent = await mcp.call("worker_send", { planId: "p", to: ["A", "B", "C"], text: "use v2" });
  assert.deepEqual(sent.value.map((r: { queued: boolean }) => r.queued), [true, true, false]);
  assert.equal((await mail("A", "send", "A", "self")).queued, false);
  assert.equal((await mail("A", "send", "C", "no")).queued, false);
  assert.equal((await mail("A", "send", "B", "ready")).queued, true);
  assert.deepEqual((await mail("B", "progress", "checking")).messages, [
    { fromTaskId: null, text: "use v2", read: true },
    { fromTaskId: "A", text: "ready", read: true },
  ]);
  assert.equal(detail("B").summary.progressNote, "checking");
  const checked = await mail("B", "check");
  assert.deepEqual(checked.messages, []);
  assert.deepEqual(checked.peers, [{ taskId: "A", taskName: "A" }]);
  assert.deepEqual((await mail("C", "check")).messages, []);
  assert.equal(service.notifications("owner-1").length, 0);
  assert.throws(() => service.taskMail("owner-token", { action: "check" }));
  fs.writeFileSync(release, "");
  await waitFor(async () => detail("B").summary.status, status => status === "review", "review");
  assert.equal(detail("B").attempts[0]!.messages?.length, 2);
  assert.equal(detail("A").attempts[0]!.messages?.[0]?.read, false);
});
