import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";
import type { TestContext } from "node:test";
import { CodexMagpieProcess } from "../server/codex-magpie.js";
import type { CodexMagpieRunInput } from "../server/codex-magpie.js";

const fixture = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "fixtures/fake-codex-app-server.mjs",
);

type Gateway = {
  child: ChildProcess;
  logFile: string;
  requests: () => Array<Record<string, unknown>>;
};

function gateway(t: TestContext, scenario: string, env: Record<string, string> = {}): Gateway {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-magpie-"));
  const logFile = path.join(root, "requests.jsonl");
  fs.writeFileSync(logFile, "");
  const child = spawn(process.execPath, [fixture], {
    env: { PATH: process.env.PATH, TEST_LOG: logFile, TEST_SCENARIO: scenario, ...env },
    stdio: ["pipe", "pipe", "pipe"],
  });
  t.after(() => child.kill("SIGKILL"));
  return {
    child,
    logFile,
    requests: () =>
      fs
        .readFileSync(logFile, "utf8")
        .split("\n")
        .filter((line) => line.trim())
        .map((line) => JSON.parse(line) as Record<string, unknown>),
  };
}

async function connect(
  child: ChildProcess,
  options: {
    clientName?: string;
    interruptGraceMs?: number;
    releaseTimeoutMs?: number;
    turnStartTimeoutMs?: number;
  } = {},
): Promise<CodexMagpieProcess> {
  return CodexMagpieProcess.connect(
    child,
    async () => {
      child.kill("SIGKILL");
      return true;
    },
    {
      clientName: options.clientName,
      requestTimeoutMs: 5000,
      turnStartTimeoutMs: options.turnStartTimeoutMs ?? 5000,
      interruptGraceMs: options.interruptGraceMs ?? 5_000,
      releaseTimeoutMs: options.releaseTimeoutMs ?? 2000,
    },
  );
}

function runInput(
  events: Array<Record<string, unknown>>,
  overrides: Partial<CodexMagpieRunInput> & { signal?: AbortSignal } = {},
): CodexMagpieRunInput {
  const controller = new AbortController();
  return {
    cwd: "/tmp/project",
    sessionId: null,
    prompt: "do the task",
    model: null,
    effort: null,
    signal: overrides.signal ?? controller.signal,
    onEvent: (event) => events.push(event),
    ...overrides,
  };
}

function methods(requests: Array<Record<string, unknown>>): string[] {
  return requests.map((request) => String(request.method));
}

function paramsOf(request: Record<string, unknown> | undefined): Record<string, unknown> {
  const params = request?.params;
  assert.ok(params && typeof params === "object", "请求缺少 params");
  return params as Record<string, unknown>;
}

function matching(
  events: Array<Record<string, unknown>>,
  type: string,
): Array<Record<string, unknown>> {
  return events.filter((event) => event.type === type);
}

async function waitForRequest(server: Gateway, method: string, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (methods(server.requests()).includes(method)) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`等待请求超时: ${method}`);
}

function waitForEvent(
  events: Array<Record<string, unknown>>,
  type: string,
  timeoutMs = 3000,
): Promise<Record<string, unknown>> {
  const found = events.find((event) => event.type === type);
  if (found) return Promise.resolve(found);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      clearInterval(poll);
      reject(new Error(`等待事件超时: ${type}`));
    }, timeoutMs);
    const poll = setInterval(() => {
      const event = events.find((candidate) => candidate.type === type);
      if (!event) return;
      clearTimeout(timer);
      clearInterval(poll);
      resolve(event);
    }, 10);
  });
}

test("新线程校验 threadSource 后执行一轮并回报累计 usage", async (t) => {
  const server = gateway(t, "ok");
  const process = await connect(server.child);
  const events: Array<Record<string, unknown>> = [];
  const result = await process.run(runInput(events));

  assert.deepEqual(result, { finished: true, error: null });
  assert.equal(process.alive, true);

  const started = matching(events, "thread.started");
  assert.equal(started.length, 1);
  assert.equal(started[0].thread_id, "thread-1");
  assert.equal(started[0].thread_path, "/tmp/thread-1.jsonl");

  const messages = matching(events, "item.completed").filter(
    (event) => (event.item as Record<string, unknown>).type === "agent_message",
  );
  assert.deepEqual(
    messages.map((event) => (event.item as Record<string, unknown>).text),
    ["magpie answer thread-1"],
  );
  // Sibling thread/turn notifications must never leak into this run.
  assert.equal(
    events.some((event) => JSON.stringify(event).includes("sibling")),
    false,
  );
  assert.equal(
    events.some((event) => JSON.stringify(event).includes("other turn")),
    false,
  );

  const completed = matching(events, "turn.completed");
  assert.equal(completed.length, 1);
  assert.deepEqual(completed[0].usage, {
    input_tokens: 100,
    cached_input_tokens: 40,
    cache_write_input_tokens: 10,
    output_tokens: 25,
    reasoning_output_tokens: 5,
    total_tokens: 130,
  });

  const requests = server.requests();
  const order = methods(requests);
  assert.deepEqual(order.slice(0, 2), ["initialize", "initialized"]);
  assert.deepEqual(paramsOf(requests[0]).clientInfo, {
    name: "cloudcli-codex",
    title: "CloudCLI Worker",
    version: "1.0.0",
  });
  assert.equal(order.indexOf("thread/start") < order.indexOf("turn/start"), true);
  const start = requests.find((request) => request.method === "thread/start");
  const startParams = paramsOf(start);
  assert.equal(startParams.threadSource, "cloudcli_worker_codex_magpie");
  assert.equal(startParams.ephemeral, false);
  assert.equal(startParams.sandbox, undefined);
  assert.equal(startParams.approvalPolicy, undefined);
  const turnStart = requests.find((request) => request.method === "turn/start");
  const turnParams = paramsOf(turnStart);
  assert.equal(turnParams.threadId, "thread-1");
  assert.deepEqual(turnParams.input, [{ type: "text", text: "do the task", text_elements: [] }]);
  assert.equal(order.at(-1), "thread/unsubscribe");

  await process.shutdown();
  assert.equal(process.alive, false);
});

test("Codex Magpie uses the configured initialize client name", async (t) => {
  const server = gateway(t, "ok");
  const process = await connect(server.child, { clientName: "cloudcli-codex-alice" });

  assert.deepEqual(paramsOf(server.requests()[0]).clientInfo, {
    name: "cloudcli-codex-alice",
    title: "CloudCLI Worker",
    version: "1.0.0",
  });
  assert.deepEqual(paramsOf(server.requests()[0]).capabilities, {
    experimentalApi: true,
    requestAttestation: false,
  });

  await process.shutdown();
});

test("拒绝非 magpie 来源的新线程且不提交 turn", async (t) => {
  const server = gateway(t, "wrong-source");
  const process = await connect(server.child);
  const events: Array<Record<string, unknown>> = [];
  const result = await process.run(runInput(events));

  assert.equal(result.finished, true);
  assert.match(String(result.error), /threadSource/);
  assert.deepEqual(events, []);
  const names = methods(server.requests());
  assert.equal(names.includes("turn/start"), false);
  // The rejected thread is released before returning.
  assert.equal(names.includes("thread/unsubscribe"), true);
  await process.shutdown();
});

test("续接线程沿用原 ID 并回报会话累计 usage", async (t) => {
  const server = gateway(t, "ok");
  const process = await connect(server.child);
  const events: Array<Record<string, unknown>> = [];
  const result = await process.run(runInput(events, { sessionId: "thread-existing" }));

  assert.deepEqual(result, { finished: true, error: null });
  const requests = server.requests();
  const names = methods(requests);
  assert.equal(names.includes("thread/start"), false);
  const resume = requests.find((request) => request.method === "thread/resume");
  const resumeParams = paramsOf(resume);
  assert.equal(resumeParams.threadId, "thread-existing");
  assert.equal(resumeParams.sandbox, undefined);
  assert.equal(resumeParams.approvalPolicy, undefined);
  const turnStart = requests.find((request) => request.method === "turn/start");
  assert.equal(paramsOf(turnStart).threadId, "thread-existing");

  const started = matching(events, "thread.started");
  assert.equal(started[0].thread_id, "thread-existing");
  assert.equal(matching(events, "turn.completed")[0].usage !== undefined, true);
  await process.shutdown();
});

test("续接遇到 closing 短暂重试", async (t) => {
  const server = gateway(t, "resume-closing");
  const process = await connect(server.child);
  const events: Array<Record<string, unknown>> = [];
  const result = await process.run(runInput(events, { sessionId: "thread-existing" }));

  assert.deepEqual(result, { finished: true, error: null });
  const resumes = server.requests().filter((request) => request.method === "thread/resume");
  assert.equal(resumes.length, 2);
  assert.equal(matching(events, "turn.completed").length, 1);
  await process.shutdown();
});

test("取消只中断本轮并等待终态确认", async (t) => {
  const server = gateway(t, "cancel");
  const process = await connect(server.child, { interruptGraceMs: 2000 });
  const events: Array<Record<string, unknown>> = [];
  const controller = new AbortController();
  const pending = process.run(runInput(events, { signal: controller.signal }));
  await waitForEvent(events, "turn.started");
  controller.abort();
  const result = await pending;

  assert.deepEqual(result, { finished: true, error: "已中断" });
  const requests = server.requests();
  const interrupt = requests.find((request) => request.method === "turn/interrupt");
  assert.equal(paramsOf(interrupt).turnId, "turn-thread-1");
  assert.equal(paramsOf(interrupt).threadId, "thread-1");
  assert.equal(methods(requests).includes("thread/unsubscribe"), true);
  assert.equal(matching(events, "turn.failed").length, 1);
  await process.shutdown();
});

test("中断无终态确认时报告 finished:false", async (t) => {
  const server = gateway(t, "cancel-unconfirmed");
  const process = await connect(server.child, { interruptGraceMs: 200 });
  const events: Array<Record<string, unknown>> = [];
  const controller = new AbortController();
  const pending = process.run(runInput(events, { signal: controller.signal }));
  await waitForEvent(events, "turn.started");
  controller.abort();
  const result = await pending;

  assert.equal(result.finished, false);
  assert.match(String(result.error), /未确认/);
  await process.shutdown();
});

test("并发线程的通知互不串轮", async (t) => {
  const server = gateway(t, "ok");
  const process = await connect(server.child);
  const firstEvents: Array<Record<string, unknown>> = [];
  const secondEvents: Array<Record<string, unknown>> = [];
  const [first, second] = await Promise.all([
    process.run(runInput(firstEvents)),
    process.run(runInput(secondEvents)),
  ]);

  assert.deepEqual(first, { finished: true, error: null });
  assert.deepEqual(second, { finished: true, error: null });
  const ids = [firstEvents, secondEvents].map(
    (events) => matching(events, "thread.started")[0].thread_id,
  );
  assert.deepEqual([...ids].sort(), ["thread-1", "thread-2"]);
  for (const [index, events] of [firstEvents, secondEvents].entries()) {
    const text = matching(events, "item.completed")
      .filter((event) => (event.item as Record<string, unknown>).type === "agent_message")
      .map((event) => (event.item as Record<string, unknown>).text);
    assert.deepEqual(text, [`magpie answer ${ids[index]}`]);
    assert.equal(matching(events, "turn.completed").length, 1);
    assert.equal(matching(events, "turn.failed").length, 0);
  }
  await process.shutdown();
});

test("连接断开时进行中的轮次报告 finished:false", async (t) => {
  const server = gateway(t, "cancel-unconfirmed");
  const process = await connect(server.child);
  const failures: string[] = [];
  const unsubscribe = process.onFailure(() => failures.push("failed"));
  const events: Array<Record<string, unknown>> = [];
  const controller = new AbortController();
  const pending = process.run(runInput(events, { signal: controller.signal }));
  await waitForEvent(events, "turn.started");
  // Simulate the guardian losing the app-server without an interrupt confirmation.
  server.child.kill("SIGKILL");
  const result = await pending;

  assert.equal(result.finished, false);
  assert.match(String(result.error), /退出|关闭/);
  assert.equal(process.alive, false);
  unsubscribe();
  await process.shutdown();
});

test("终态早于 ACK 时立即结束", async (t) => {
  const server = gateway(t, "no-ack");
  const process = await connect(server.child);
  const events: Array<Record<string, unknown>> = [];
  const startedAt = Date.now();
  const result = await process.run(runInput(events));

  assert.deepEqual(result, { finished: true, error: null });
  // The fixture never acknowledges turn/start; only turn/started + the terminal may settle.
  assert.equal(Date.now() - startedAt < 1000, true);
  assert.equal(matching(events, "turn.started").length, 1);
  assert.equal(matching(events, "turn.completed").length, 1);
  await process.shutdown();
});

test("终态后迟到的 ACK 错误不得覆盖成功结果", async (t) => {
  const server = gateway(t, "terminal-then-reject");
  const process = await connect(server.child);
  const events: Array<Record<string, unknown>> = [];
  let settled = 0;
  const result = await process.run(
    runInput(events, { onTurnSettled: () => (settled += 1) }),
  );

  assert.deepEqual(result, { finished: true, error: null });
  assert.equal(settled, 1);
  assert.equal(matching(events, "turn.completed").length, 1);
  assert.equal(matching(events, "turn.failed").length, 0);
  await process.shutdown();
});

test("取消早于 ACK 时只中断本轮并立即结束", async (t) => {
  const server = gateway(t, "cancel-slow-ack");
  const process = await connect(server.child, { interruptGraceMs: 2000 });
  const events: Array<Record<string, unknown>> = [];
  const controller = new AbortController();
  const startedAt = Date.now();
  const pending = process.run(runInput(events, { signal: controller.signal }));
  await waitForEvent(events, "turn.started");
  controller.abort();
  const result = await pending;

  assert.deepEqual(result, { finished: true, error: "已中断" });
  // The ACK is still 400ms away; the terminal notification alone must settle the run.
  assert.equal(Date.now() - startedAt < 400, true);
  const interrupt = server.requests().find((request) => request.method === "turn/interrupt");
  assert.equal(paramsOf(interrupt).turnId, "turn-thread-1");
  assert.equal(matching(events, "turn.failed").length, 1);
  await process.shutdown();
});

test("turn/start 被显式拒绝时说明没有运行中的 turn", async (t) => {
  const server = gateway(t, "turn-rejected");
  const process = await connect(server.child);
  const events: Array<Record<string, unknown>> = [];
  let settled = 0;
  const result = await process.run(
    runInput(events, { onTurnSettled: () => (settled += 1) }),
  );

  assert.equal(result.finished, true);
  assert.match(String(result.error), /没有运行中的 turn/);
  assert.match(String(result.error), /turn rejected by policy/);
  assert.equal(settled, 1);
  assert.equal(matching(events, "turn.started").length, 0);
  assert.equal(matching(events, "turn.failed").length, 1);
  assert.equal(methods(server.requests()).includes("thread/unsubscribe"), true);
  await process.shutdown();
});

test("turn/start 超时且无身份时报告 finished:false", async (t) => {
  const server = gateway(t, "no-identity");
  const process = await connect(server.child, { turnStartTimeoutMs: 150 });
  const events: Array<Record<string, unknown>> = [];
  const result = await process.run(runInput(events));

  assert.equal(result.finished, false);
  assert.match(String(result.error), /未确认/);
  // No turn identity was ever adopted, so no interrupt and no fabricated failure event.
  assert.equal(matching(events, "turn.started").length, 0);
  assert.equal(matching(events, "turn.failed").length, 0);
  assert.equal(methods(server.requests()).includes("turn/interrupt"), false);
  await process.shutdown();
});

test("线程准备期间取消会释放线程且不提交 turn", async (t) => {
  const server = gateway(t, "setup-delayed");
  const process = await connect(server.child);
  const events: Array<Record<string, unknown>> = [];
  const controller = new AbortController();
  const pending = process.run(runInput(events, { signal: controller.signal }));
  setTimeout(() => controller.abort(), 20);
  const result = await pending;

  assert.deepEqual(result, { finished: true, error: "已取消" });
  // The thread may only answer after the abort; the late response is released, never turned.
  await waitForRequest(server, "thread/unsubscribe", 2000);
  const names = methods(server.requests());
  assert.equal(names.includes("turn/start"), false);
  assert.equal(names.includes("thread/unsubscribe"), true);
  assert.deepEqual(events, []);
  await process.shutdown();
});

test("续接 closing 重试等待期间取消立即返回且不再续接", async (t) => {
  const server = gateway(t, "resume-closing");
  const process = await connect(server.child);
  const events: Array<Record<string, unknown>> = [];
  const controller = new AbortController();
  const startedAt = Date.now();
  const pending = process.run(
    runInput(events, { sessionId: "thread-existing", signal: controller.signal }),
  );
  setTimeout(() => controller.abort(), 50);
  const result = await pending;
  const elapsed = Date.now() - startedAt;

  assert.deepEqual(result, { finished: true, error: "已取消" });
  // Must not wait out the 200ms closing retry backoff.
  assert.equal(elapsed < 180, true);
  await new Promise((resolve) => setTimeout(resolve, 250));
  const requests = server.requests();
  assert.equal(methods(requests).includes("turn/start"), false);
  assert.equal(requests.filter((request) => request.method === "thread/resume").length, 1);
  await process.shutdown();
});

test("同线程续跑等待被取消 resume 的迟到释放", async (t) => {
  const server = gateway(t, "resume-delayed");
  const process = await connect(server.child, { releaseTimeoutMs: 2000 });
  const sessionId = "thread-existing";
  const firstEvents: Array<Record<string, unknown>> = [];
  const firstController = new AbortController();
  const first = process.run(
    runInput(firstEvents, { sessionId, signal: firstController.signal }),
  );
  setTimeout(() => firstController.abort(), 20);
  assert.deepEqual(await first, { finished: true, error: "已取消" });

  const secondEvents: Array<Record<string, unknown>> = [];
  const second = await process.run(runInput(secondEvents, { sessionId }));

  assert.deepEqual(second, { finished: true, error: null });
  const requests = server.requests();
  const turnIndex = requests.findIndex((request) => request.method === "turn/start");
  const firstUnsubscribe = requests.findIndex(
    (request) => request.method === "thread/unsubscribe",
  );
  assert.equal(turnIndex >= 0, true);
  // The stale opening's release must finish before the new turn starts on the same thread.
  assert.equal(firstUnsubscribe >= 0, true);
  assert.equal(firstUnsubscribe < turnIndex, true);
  assert.equal(requests.filter((request) => request.method === "thread/resume").length, 2);
  assert.equal(matching(secondEvents, "turn.completed").length, 1);
  await process.shutdown();
});

test("等待同线程迟到释放时仍可取消", async (t) => {
  const server = gateway(t, "resume-delayed");
  const process = await connect(server.child, { releaseTimeoutMs: 2000 });
  const sessionId = "thread-existing";
  const firstEvents: Array<Record<string, unknown>> = [];
  const firstController = new AbortController();
  const first = process.run(
    runInput(firstEvents, { sessionId, signal: firstController.signal }),
  );
  setTimeout(() => firstController.abort(), 20);
  assert.deepEqual(await first, { finished: true, error: "已取消" });

  const secondController = new AbortController();
  const second = process.run(
    runInput([], { sessionId, signal: secondController.signal }),
  );
  setTimeout(() => secondController.abort(), 60);
  assert.deepEqual(await second, { finished: true, error: "已取消" });

  // Let the first opening answer late and release; the cancelled waiter must not resume.
  await new Promise((resolve) => setTimeout(resolve, 200));
  const requests = server.requests();
  assert.equal(requests.filter((request) => request.method === "thread/resume").length, 1);
  assert.equal(methods(requests).includes("turn/start"), false);
  await process.shutdown();
});

test("确定终态先同步通知 onTurnSettled 再等待退订", async (t) => {
  const server = gateway(t, "slow-release");
  const process = await connect(server.child, { releaseTimeoutMs: 4000 });
  const events: Array<Record<string, unknown>> = [];
  const order: string[] = [];
  let settledAt = 0;
  const startedAt = Date.now();
  const result = await process.run(
    runInput(events, {
      onTurnSettled: () => {
        settledAt = Date.now();
        order.push("settled");
      },
      onEvent: (event) => {
        events.push(event);
        if (event.type === "turn.completed") order.push("terminal");
      },
    }),
  );
  const resultAt = Date.now();

  assert.deepEqual(result, { finished: true, error: null });
  assert.deepEqual(order, ["settled", "terminal"]);
  assert.equal(settledAt <= resultAt, true);
  // The unsubscribe response is delayed 200ms, proving the callback led the cleanup wait.
  assert.equal(resultAt - startedAt >= 150, true);
  assert.equal(matching(events, "turn.completed").length, 1);
  await process.shutdown();
});

test("terminal 之后到达的本轮用量写入最终事件", async (t) => {
  const server = gateway(t, "late-usage");
  const process = await connect(server.child, { releaseTimeoutMs: 4000 });
  const events: Array<Record<string, unknown>> = [];
  const result = await process.run(runInput(events));

  assert.deepEqual(result, { finished: true, error: null });
  const completed = matching(events, "turn.completed");
  assert.equal(completed.length, 1);
  // The 5ms trailing snapshot (200) must replace the absence of an earlier snapshot.
  assert.deepEqual(completed[0].usage, {
    input_tokens: 100,
    cached_input_tokens: 40,
    cache_write_input_tokens: 10,
    output_tokens: 25,
    reasoning_output_tokens: 5,
    total_tokens: 200,
  });
  await process.shutdown();
});

test("unsubscribe 返回 notSubscribed 时立即结束", async (t) => {
  const server = gateway(t, "not-subscribed");
  const process = await connect(server.child, { releaseTimeoutMs: 4000 });
  const events: Array<Record<string, unknown>> = [];
  const startedAt = Date.now();
  const result = await process.run(runInput(events));

  assert.deepEqual(result, { finished: true, error: null });
  assert.equal(Date.now() - startedAt < 1000, true);
  assert.equal(methods(server.requests()).includes("thread/unsubscribe"), true);
  await process.shutdown();
});

test("线程准备失败时说明没有运行中的 turn", async (t) => {
  const server = gateway(t, "setup-error");
  const process = await connect(server.child);
  const events: Array<Record<string, unknown>> = [];
  const result = await process.run(runInput(events));

  assert.equal(result.finished, true);
  assert.match(String(result.error), /没有运行中的 turn/);
  assert.match(String(result.error), /thread\/start boom/);
  assert.deepEqual(events, []);
  assert.equal(methods(server.requests()).includes("turn/start"), false);
  await process.shutdown();
});

test("续接返回不同线程时只报失败不释放他人线程", async (t) => {
  const server = gateway(t, "resume-different");
  const process = await connect(server.child);
  const events: Array<Record<string, unknown>> = [];
  const result = await process.run(runInput(events, { sessionId: "thread-existing" }));

  assert.equal(result.finished, true);
  assert.match(String(result.error), /不同 thread_id/);
  const names = methods(server.requests());
  assert.equal(names.includes("turn/start"), false);
  // thread-other may belong to another concurrent task: never unsubscribe it.
  assert.equal(names.includes("thread/unsubscribe"), false);
  await process.shutdown();
});

test("取消时尚未拿到 turn id 也按 interrupt grace 收尾", async (t) => {
  const server = gateway(t, "no-identity");
  const process = await connect(server.child, {
    interruptGraceMs: 150,
    turnStartTimeoutMs: 5000,
  });
  const events: Array<Record<string, unknown>> = [];
  const controller = new AbortController();
  const startedAt = Date.now();
  const pending = process.run(runInput(events, { signal: controller.signal }));
  await waitForRequest(server, "turn/start");
  controller.abort();
  const result = await pending;

  assert.equal(result.finished, false);
  assert.match(String(result.error), /未确认/);
  // Resolved by the grace timer, not by the much longer turn/start request timeout.
  assert.equal(Date.now() - startedAt < 1500, true);
  const names = methods(server.requests());
  assert.equal(names.includes("turn/interrupt"), false);
  assert.equal(names.includes("thread/unsubscribe"), true);
  await process.shutdown();
});

test("thread.started 回调中取消不发 turn 并释放线程", async (t) => {
  const server = gateway(t, "ok");
  const process = await connect(server.child);
  const events: Array<Record<string, unknown>> = [];
  const controller = new AbortController();
  const result = await process.run(
    runInput(events, {
      signal: controller.signal,
      onEvent: (event) => {
        events.push(event);
        if (event.type === "thread.started") controller.abort();
      },
    }),
  );

  assert.deepEqual(result, { finished: true, error: "已取消" });
  assert.equal(matching(events, "thread.started").length, 1);
  await new Promise((resolve) => setTimeout(resolve, 50));
  const names = methods(server.requests());
  assert.equal(names.includes("turn/start"), false);
  assert.equal(names.includes("thread/unsubscribe"), true);
  await process.shutdown();
});

test("unsubscribe 返回 notLoaded 时立即结束", async (t) => {
  const server = gateway(t, "no-close");
  const process = await connect(server.child, { releaseTimeoutMs: 4000 });
  const events: Array<Record<string, unknown>> = [];
  const startedAt = Date.now();
  const result = await process.run(runInput(events));

  assert.deepEqual(result, { finished: true, error: null });
  assert.equal(Date.now() - startedAt < 1500, true);
  assert.equal(methods(server.requests()).includes("thread/unsubscribe"), true);
  await process.shutdown();
});

test("已订阅线程等待 thread/closed 后再结束", async (t) => {
  const server = gateway(t, "subscribed");
  const process = await connect(server.child, { releaseTimeoutMs: 4000 });
  const events: Array<Record<string, unknown>> = [];
  const startedAt = Date.now();
  const result = await process.run(runInput(events));
  const elapsed = Date.now() - startedAt;

  assert.deepEqual(result, { finished: true, error: null });
  assert.equal(elapsed >= 30, true);
  assert.equal(elapsed < 2000, true);
  await process.shutdown();
});

test("保留已报告的工具输出字段", async (t) => {
  const server = gateway(t, "ok");
  const process = await connect(server.child);
  const events: Array<Record<string, unknown>> = [];
  await process.run(runInput(events));

  const completed = matching(events, "item.completed").map(
    (event) => event.item as Record<string, unknown>,
  );
  const command = completed.find((item) => item.type === "command_execution");
  assert.equal(command?.aggregated_output, "hi\n");
  assert.equal(command?.exit_code, 0);
  const patch = completed.find((item) => item.type === "file_change");
  assert.deepEqual(patch?.changes, [{ path: "/tmp/project/a.ts", kind: "update" }]);
  const mcp = completed.find((item) => item.type === "mcp_tool_call");
  assert.deepEqual(mcp?.arguments, { limit: 1 });
  assert.deepEqual(mcp?.result, { items: [] });
  assert.equal("error" in (mcp ?? {}), false);
  await process.shutdown();
});

test("缺失用量字段不补零", async (t) => {
  const server = gateway(t, "partial-usage");
  const process = await connect(server.child);
  const events: Array<Record<string, unknown>> = [];
  await process.run(runInput(events));

  const completed = matching(events, "turn.completed");
  assert.equal(completed.length, 1);
  assert.deepEqual(completed[0].usage, { input_tokens: 100, total_tokens: 130 });
  await process.shutdown();
});
