import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createWorkerMcpServer } from "../server/mcp.js";
import type { WorkerService } from "../server/service.js";
import type { WorkerNotification, WorkerOwner } from "../shared/contracts.js";
import { WorkerFailure } from "../server/shared/index.js";

const owner: WorkerOwner = {
  id: "api-owner",
  parentSessionId: "api-parent",
  projectId: "proj-main",
  projectPath: "/tmp/proj-main",
  userId: 1,
  appServerInstanceId: "api-app",
  paused: false,
};

function parseJson(result: unknown): unknown {
  const content = (result as { content?: { type: string; text?: string }[] }).content;
  return JSON.parse(content?.find((item) => item.type === "text")?.text ?? "");
}

async function setup(
  t: test.TestContext,
  overrides: {
    blockedProjectIds?: string[];
    notifications?: WorkerNotification[];
    contextError?: Error;
    sendImpl?: (...args: unknown[]) => unknown;
    submitImpl?: (...args: unknown[]) => unknown;
    updateImpl?: (...args: unknown[]) => unknown;
  } = {},
) {
  const calls: Array<{ method: string; args: unknown[] }> = [];
  const service = {
    context(ownerId: string) {
      calls.push({ method: "context", args: [ownerId] });
      if (overrides.contextError) throw overrides.contextError;
      return {
        owner: { ...owner, id: ownerId },
        plan: null,
        projectWorkers: { enabled: true },
        settings: {},
        counts: {},
        activeWorkers: [],
        notifications: overrides.notifications ?? [],
      };
    },
    settings: () => ({ blockedProjectIds: overrides.blockedProjectIds ?? [] }),
    canHandOffTurn: () => false,
    start(ownerId: string, input: unknown) {
      calls.push({ method: "start", args: [ownerId, input] });
      return Promise.resolve({ worker: { id: "w-1", cwd: "/tmp/proj-aux" }, run: { id: "r-1", status: "queued" } });
    },
    sendTaskMessage(...args: unknown[]) {
      calls.push({ method: "sendTaskMessage", args });
      return overrides.sendImpl ? overrides.sendImpl(...args) : [{ taskId: "W1", queued: true }];
    },
    submitTasks(ownerId: string, input: unknown) {
      calls.push({ method: "submitTasks", args: [ownerId, input] });
      return overrides.submitImpl ? overrides.submitImpl(ownerId, input) : Promise.resolve({ planId: "plan-1", tasks: [] });
    },
    updateTask(ownerId: string, input: unknown) {
      calls.push({ method: "updateTask", args: [ownerId, input] });
      return overrides.updateImpl ? overrides.updateImpl(ownerId, input) : Promise.resolve({ task: { taskId: "W1", version: 1, status: "ready", runId: null }, attempt: null, affected: [] });
    },
  } as unknown as WorkerService;

  const server = createWorkerMcpServer(service, owner);
  const client = new Client({ name: "mcp-orchestration-test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  t.after(async () => {
    await client.close();
    await server.close();
  });
  return { client, calls };
}

type JsonSchema = {
  enum?: string[];
  properties?: Record<string, JsonSchema>;
  items?: JsonSchema;
};

test("tools/list exposes new workspace, gate/followUp, resolve/reopen/configId, projects view, and send selectors", async (t) => {
  const { client } = await setup(t);
  const { tools } = await client.listTools();
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  const toolOf = (name: string) => {
    const tool = byName.get(name);
    assert.ok(tool, `${name} is registered`);
    return tool;
  };
  const propsOf = (name: string) => (toolOf(name).inputSchema as JsonSchema).properties;

  assert.deepEqual(propsOf("worker_context")?.view?.enum, ["compact", "capabilities", "projects"]);

  const startWs = propsOf("worker_start")?.workspace?.properties;
  assert.ok(startWs?.projectId && startWs?.setup);

  const submitItem = propsOf("worker_task_submit")?.tasks?.items?.properties;
  assert.ok(submitItem?.workspace?.properties?.projectId && submitItem?.workspace?.properties?.setup);
  assert.ok(submitItem?.gate && submitItem?.followUp);

  const updateProps = propsOf("worker_task_update");
  assert.ok(updateProps?.action?.enum?.includes("resolve"));
  assert.ok(updateProps?.configId && updateProps?.reopen);

  const sendTool = toolOf("worker_send");
  assert.ok((sendTool.inputSchema as JsonSchema).properties?.followUpId);
  assert.match(sendTool.description ?? "", /@all.*@idle.*@worktree:.*followUpId/);
});

test("worker_context view=projects reads CLOUDCLI_PROJECTS_FILE, filters blocked projects, and enforces owner auth", async (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "worker-mcp-projects-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const catalogFile = path.join(dir, "projects.json");
  fs.writeFileSync(
    catalogFile,
    JSON.stringify({
      projects: [
        { id: "proj-main", name: "Main", path: dir },
        { id: "proj-blocked", name: "Blocked", path: dir },
        { id: "proj-aux", name: "Aux", path: dir },
      ],
    }),
  );
  const prev = process.env.CLOUDCLI_PROJECTS_FILE;
  process.env.CLOUDCLI_PROJECTS_FILE = catalogFile;
  t.after(() => {
    if (prev === undefined) delete process.env.CLOUDCLI_PROJECTS_FILE;
    else process.env.CLOUDCLI_PROJECTS_FILE = prev;
  });

  const { client } = await setup(t, {
    blockedProjectIds: ["proj-blocked"],
    notifications: [
      {
        id: "evt-1",
        ownerId: owner.id,
        workerId: "w-1",
        runId: "r-1",
        summary: "gate pending",
        status: "blocked",
        createdAt: "2026-01-01T00:00:00.000Z",
        delivery: "pending",
        batchId: null,
        taskId: "W1",
        version: 1,
        reason: "TASK_GATE_PENDING",
        next: "resolve gate",
        question: { question: "选方案", options: ["A", "B"] },
      },
    ],
  });

  assert.deepEqual(
    parseJson(await client.callTool({ name: "worker_context", arguments: { view: "projects" } })),
    {
      projects: [
        { id: "proj-main", name: "Main", path: dir },
        { id: "proj-aux", name: "Aux", path: dir },
      ],
    },
  );
  const defaultCtx = parseJson(await client.callTool({ name: "worker_context", arguments: {} })) as Record<string, unknown>;
  assert.equal("projects" in defaultCtx, false);

  const compact = parseJson(await client.callTool({ name: "worker_context", arguments: { view: "compact" } })) as {
    notifications: Array<{ next?: string; question?: unknown }>;
  };
  assert.equal(compact.notifications[0]?.next, "resolve gate");
  assert.deepEqual(compact.notifications[0]?.question, { question: "选方案", options: ["A", "B"] });

  const denied = await setup(t, { contextError: new WorkerFailure("UNKNOWN_OWNER", "denied") });
  const err = await denied.client.callTool({ name: "worker_context", arguments: { view: "projects" } });
  assert.equal(err.isError, true);
});

test("worker_start and worker_task_submit forward workspace/gate/followUp and reject invalid boundary inputs", async (t) => {
  const { client, calls } = await setup(t);

  const started = await client.callTool({
    name: "worker_start",
    arguments: {
      taskName: "cross-project",
      prompt: "run",
      workspace: { mode: "worktree", projectId: "proj-aux", setup: true },
      writePaths: [],
      requestId: "req-1",
      ownerId: "spoofed",
    },
  });
  assert.equal(started.isError, undefined);
  assert.deepEqual(calls.at(-1), {
    method: "start",
    args: [owner.id, { taskName: "cross-project", prompt: "run", workspace: { mode: "worktree", projectId: "proj-aux", setup: true }, writePaths: [], requestId: "req-1" }],
  });

  const badStart = await client.callTool({
    name: "worker_start",
    arguments: { taskName: "bad", prompt: "run", workspace: { mode: "existing", projectId: "  " }, writePaths: [], requestId: "req-2" },
  });
  assert.equal(badStart.isError, true);

  const submitted = await client.callTool({
    name: "worker_task_submit",
    arguments: {
      planId: "plan-1",
      tasks: [
        {
          taskId: "W1",
          taskName: "gated",
          prompt: "do it",
          acceptance: "ok",
          workspace: { mode: "worktree", projectId: "proj-aux", setup: true },
          writePaths: ["src"],
          gate: { question: "协议？", options: ["HTTP", "IPC"], resolution: "stripped" },
        },
        {
          taskId: "W2",
          taskName: "follow-up",
          prompt: "why",
          acceptance: "clear",
          workspace: { mode: "existing" },
          writePaths: [],
          followUp: { taskId: "W0", version: 1, runId: "r-0" },
        },
      ],
    },
  });
  assert.equal(submitted.isError, undefined);
  assert.deepEqual(calls.at(-1), {
    method: "submitTasks",
    args: [
      owner.id,
      {
        planId: "plan-1",
        tasks: [
          {
            taskId: "W1",
            taskName: "gated",
            prompt: "do it",
            acceptance: "ok",
            workspace: { mode: "worktree", projectId: "proj-aux", setup: true },
            writePaths: ["src"],
            gate: { question: "协议？", options: ["HTTP", "IPC"] },
          },
          {
            taskId: "W2",
            taskName: "follow-up",
            prompt: "why",
            acceptance: "clear",
            workspace: { mode: "existing" },
            writePaths: [],
            followUp: { taskId: "W0", version: 1, runId: "r-0" },
          },
        ],
      },
    ],
  });

  const countBefore = calls.length;
  const base = { taskId: "W3", taskName: "t", prompt: "p", acceptance: "a", workspace: { mode: "existing" as const }, writePaths: [] };
  for (const invalid of [
    { ...base, gate: { question: "  " } },
    { ...base, gate: { question: "q", options: [] } },
    { ...base, gate: { question: "q", options: ["A", "  "] } },
    { ...base, gate: { question: "q", options: ["A", " A "] } },
    { ...base, followUp: { taskId: "W0", version: 0, runId: "r-0" } },
    { ...base, workspace: { mode: "existing" as const, projectId: "" } },
  ]) {
    const res = await client.callTool({ name: "worker_task_submit", arguments: { planId: "plan-1", tasks: [invalid] } });
    assert.equal(res.isError, true);
  }
  assert.equal(calls.length, countBefore, "invalid structural inputs do not reach service");

  // Business constraints (e.g. verificationKey + gate) are delegated to ledger, not duplicated here.
  const ledger = await setup(t, { submitImpl: () => { throw new WorkerFailure("TASK_INVALID_INPUT", "conflict"); } });
  const delegated = await ledger.client.callTool({
    name: "worker_task_submit",
    arguments: { planId: "plan-1", tasks: [{ ...base, verificationKey: "vk", gate: { question: "q" } }] },
  });
  assert.equal(delegated.isError, true);
  assert.equal(ledger.calls.length, 1);
  assert.deepEqual(parseJson(delegated), { error: { code: "TASK_INVALID_INPUT", message: "conflict" } });
});

test("worker_task_update forwards resolve, reopen (retry/rework), and configId", async (t) => {
  const { client, calls } = await setup(t);

  for (const args of [
    { taskId: "W1", version: 1, runId: null, action: "resolve", notes: "HTTP" },
    { taskId: "W1", version: 1, runId: null, action: "retry", reopen: true, configId: "codex-alt" },
    { taskId: "W1", version: 2, runId: "r-2", action: "rework", reopen: true, configId: "pi-alt", mode: "fresh" },
  ]) {
    const res = await client.callTool({ name: "worker_task_update", arguments: args });
    assert.equal(res.isError, undefined);
    assert.deepEqual(calls.at(-1), { method: "updateTask", args: [owner.id, args] });
  }

  const before = calls.length;
  const bad = await client.callTool({
    name: "worker_task_update",
    arguments: { taskId: "W1", version: 1, runId: null, action: "retry", configId: "  " },
  });
  assert.equal(bad.isError, true);
  assert.equal(calls.length, before);
});

test("worker_send forwards sync/async followUpId calls and formats sync/async errors", async (t) => {
  const sync = await setup(t, { sendImpl: () => [{ taskId: "W1", queued: true, delivery: "queued" }] });
  const syncRes = await sync.client.callTool({
    name: "worker_send",
    arguments: { planId: "plan-1", to: ["W1", "@pi", "@worktree:w-1"], text: "check" },
  });
  assert.equal(syncRes.isError, undefined);
  assert.deepEqual(parseJson(syncRes), [{ taskId: "W1", queued: true, delivery: "queued" }]);
  assert.deepEqual(sync.calls.at(-1), {
    method: "sendTaskMessage",
    args: [owner.id, "plan-1", ["W1", "@pi", "@worktree:w-1"], "check", undefined],
  });

  const asyncSend = await setup(t, {
    sendImpl: async () => [{ taskId: "W1", followUpTaskId: "W1-fu", created: true }],
  });
  const asyncRes = await asyncSend.client.callTool({
    name: "worker_send",
    arguments: { planId: "plan-1", to: ["@idle"], text: "explain", followUpId: "fu-1" },
  });
  assert.equal(asyncRes.isError, undefined);
  assert.deepEqual(parseJson(asyncRes), [{ taskId: "W1", followUpTaskId: "W1-fu", created: true }]);
  assert.deepEqual(asyncSend.calls.at(-1), {
    method: "sendTaskMessage",
    args: [owner.id, "plan-1", ["@idle"], "explain", "fu-1"],
  });

  const blankKey = await asyncSend.client.callTool({
    name: "worker_send",
    arguments: { planId: "plan-1", to: ["@idle"], text: "explain", followUpId: "  " },
  });
  assert.equal(blankKey.isError, true);

  const syncErr = await setup(t, { sendImpl: () => { throw new WorkerFailure("OWNER_PAUSED", "paused"); } });
  const r1 = await syncErr.client.callTool({ name: "worker_send", arguments: { planId: "plan-1", to: ["@all"], text: "hi" } });
  assert.equal(r1.isError, true);
  assert.deepEqual(parseJson(r1), { error: { code: "OWNER_PAUSED", message: "paused" } });

  const asyncErr = await setup(t, { sendImpl: () => Promise.reject(new WorkerFailure("TASK_INVALID_INPUT", "bad")) });
  const r2 = await asyncErr.client.callTool({ name: "worker_send", arguments: { planId: "plan-1", to: ["@idle"], text: "hi", followUpId: "k" } });
  assert.equal(r2.isError, true);
  assert.deepEqual(parseJson(r2), { error: { code: "TASK_INVALID_INPUT", message: "bad" } });
});
