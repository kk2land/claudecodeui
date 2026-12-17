import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import Database from "better-sqlite3";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ProjectScheduler } from "../server/scheduler.js";
import { SchedulerStore } from "../server/store.js";
import { fakeScheduledHost } from "./host-fixture.js";
import { TelegramNotifier } from "../server/telegram.js";
import { appendLog, readLog } from "../server/logs.js";
import {
  parseTasks,
  defaultSettings,
  updateSettings,
} from "../server/configuration.js";
import {
  DEFAULT_RESIDENT_ROTATION,
  environmentRowsToMap,
} from "../shared/contracts.js";
import type { SchedulerRun, SchedulerSettings } from "../shared/contracts.js";

function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cron-test-"));
  const project = path.join(root, "project");
  fs.mkdirSync(path.join(project, ".cloudcli"), { recursive: true });
  const catalog = path.join(root, "projects.json");
  fs.writeFileSync(
    catalog,
    JSON.stringify({
      generatedAt: Date.now(),
      projects: [{ id: "p1", name: "test-project", path: project }],
    }),
  );
  const store = new SchedulerStore(path.join(root, "data"));
  const host = fakeScheduledHost();
  const scheduler = new ProjectScheduler(store, catalog, undefined, host.host);
  const config = (tasks: unknown[]) =>
    fs.writeFileSync(
      path.join(project, ".cloudcli", "project-schedules.json"),
      JSON.stringify({ version: 1, tasks }),
    );
  t.after(async () => {
    await scheduler.close();
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { root, project, catalog, store, scheduler, config, host };
}
function task(id: string, code = 'console.log("ok")', extra = {}) {
  return {
    id,
    type: "script",
    cron: "0 0 0 1 1 *",
    command: process.execPath,
    args: ["-e", code],
    ...extra,
  };
}
/** Installs a fake Codex binary under the host root the scheduler resolves. */
function fakeCodex(root: string) {
  const cpu = process.arch === "arm64" ? "aarch64" : "x86_64";
  const suffix =
    process.platform === "darwin" ? "apple-darwin" : "unknown-linux-musl";
  const pkg = path.join(
    root,
    "node_modules",
    "@openai",
    "codex-" + process.platform + "-" + process.arch,
  );
  const binary = path.join(pkg, "vendor", cpu + "-" + suffix, "bin", "codex");
  fs.mkdirSync(path.dirname(binary), { recursive: true });
  fs.writeFileSync(path.join(root, "package.json"), "{}");
  fs.writeFileSync(path.join(pkg, "package.json"), "{}");
  return {
    write(events: object[]) {
      fs.writeFileSync(
        binary,
        '#!/usr/bin/env node\nprocess.stdin.resume();process.stdin.on("end",()=>process.stdout.write(' +
          JSON.stringify(
            events.map((event) => JSON.stringify(event)).join("\n") + "\n",
          ) +
          '));',
        { mode: 0o700 },
      );
    },
  };
}
/** Points Codex resolution at one temporary host root and restores it afterwards. */
function hostRoot(t: TestContext, root: string) {
  const previous = process.env.CLOUDCLI_HOST_ROOT;
  process.env.CLOUDCLI_HOST_ROOT = root;
  t.after(() => {
    if (previous === undefined) delete process.env.CLOUDCLI_HOST_ROOT;
    else process.env.CLOUDCLI_HOST_ROOT = previous;
  });
}
function message(id: string, text: string) {
  return { type: "item.completed", item: { id, type: "agent_message", text } };
}
async function waitFor<T>(
  read: () => T,
  valid: (value: T) => boolean,
  timeout = 8000,
): Promise<T> {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const value = read();
    if (valid(value)) return value;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("Timed out waiting for execution");
}

test("imports are idempotent, atomic per project, and preserve running reservations across reload", async (t) => {
  const f = fixture(t);
  f.config([task("slow", "setTimeout(()=>{},2000)")]);
  assert.equal(f.scheduler.load(undefined, false, true)[0]!.added, 1);
  const first = f.scheduler.start("p1", "slow", "manual");
  f.scheduler.load(undefined, false, true);
  assert.equal(f.store.definitions().length, 1);
  f.config([task("slow", 'console.log("new configuration")')]);
  f.scheduler.load(undefined, false, true);
  assert.equal(
    f.scheduler.snapshot(first.id).task?.args[1],
    "setTimeout(()=>{},2000)",
  );
  assert.equal(
    f.scheduler.start("p1", "slow", "manual").status,
    "skipped_overlap",
  );
  f.config([task("other"), task("bad", "", { cron: "60 * * * * *" })]);
  assert.equal(f.scheduler.load(undefined, true, true)[0]!.status, "invalid");
  assert.equal(f.store.definitions()[0]!.taskId, "slow");
  f.scheduler.stop(first.id);
  const done = await waitFor(
    () => f.store.run(first.id),
    (run) => Boolean(run?.endedAt),
  );
  assert.equal(done?.status, "stopped");
});

test("independent project/task gates permit configured overlap and enforce global capacity", async (t) => {
  const f = fixture(t);
  f.store.saveSettings({ ...f.store.settings(), maxConcurrentRuns: 2 });
  f.config([
    task("parallel", "setTimeout(()=>{},1000)", { allowConcurrent: true }),
  ]);
  f.scheduler.load(undefined, false, true);
  const a = f.scheduler.start("p1", "parallel", "manual");
  const b = f.scheduler.start("p1", "parallel", "manual");
  assert.equal(a.status, "running");
  assert.equal(b.status, "running");
  assert.equal(
    f.scheduler.start("p1", "parallel", "manual").status,
    "skipped_capacity",
  );
  await waitFor(
    () => f.store.unfinished().length,
    (count) => count === 0,
  );
  assert.equal(f.store.run(a.id)?.status, "success");
});

test("stdout/stderr are captured separately and stderr does not imply failure", async (t) => {
  const f = fixture(t);
  f.config([
    task("output", 'console.log("中文输出");console.error("diagnostic")'),
  ]);
  f.scheduler.load(undefined, false, true);
  const run = f.scheduler.start("p1", "output", "manual");
  const done = await waitFor(
    () => f.store.run(run.id),
    (run) => Boolean(run?.endedAt),
  );
  assert.equal(done?.status, "success");
  assert.match(f.scheduler.log(run.id, "stdout", 0).text, /中文输出/);
  assert.match(f.scheduler.log(run.id, "stderr", 0).text, /diagnostic/);
});

test("prompt zero exit without a task result records an unconfirmed result and an alert", async (t) => {
  const f = fixture(t);
  f.store.saveSettings({
    ...f.store.settings(),
    telegram: { enabled: true, botToken: "123:test", chatId: "1", proxy: "" },
  });
  const codex = fakeCodex(f.root);
  hostRoot(t, f.root);
  codex.write([
    { type: "thread.started", thread_id: "native-unconfirmed" },
    message("answer", "answer"),
    { type: "turn.completed" },
  ]);
  f.config([
    {
      id: "agent",
      type: "prompt",
      cron: "0 0 0 1 1 *",
      prompt: "hello",
      agent: { provider: "codex", model: "default" },
    },
  ]);
  f.scheduler.load(undefined, false, true);
  const run = f.scheduler.start("p1", "agent", "manual");
  const done = await waitFor(
    () => f.store.run(run.id),
    (run) => Boolean(run?.endedAt),
  );
  assert.equal(done?.status, "failed");
  assert.equal(done?.exitCode, 0);
  assert.equal(done?.alertStatus, "pending");
  // The process exited cleanly but the final answer was not the agreed JSON result.
  assert.match(done?.reason ?? "", /结果未确认：Agent 最终答复不是有效的任务结果 JSON/);
  assert.match(f.scheduler.log(run.id, "stdout", 0).text, /answer/);
});

test("prompt task results persist with the real zero exit code and drive Telegram delivery", async (t) => {
  const f = fixture(t);
  f.store.saveSettings({
    ...f.store.settings(),
    telegram: { enabled: true, botToken: "123:test", chatId: "1", proxy: "" },
  });
  const codex = fakeCodex(f.root);
  hostRoot(t, f.root);
  const scenarios = [
    { id: "completed", text: '{"status":"success","summary":"报告已生成"}', terminal: "completed", success: true },
    { id: "task-failed", text: '{"status":"failed","summary":"接口权限不足"}', terminal: "completed", success: false, reason: /任务未完成：接口权限不足/ },
    { id: "agent-failed", text: '{"status":"success","summary":"报告已生成"}', terminal: "failed", success: false, reason: /Agent 执行失败：request failed/ },
    { id: "unconfirmed", text: "无法确认结果", terminal: "completed", success: false, reason: /结果未确认：.*JSON/ },
    { id: "missing-terminal", text: '{"status":"success","summary":"报告已生成"}', terminal: "missing", success: false, reason: /结果未确认：未收到 Agent 结束状态/ },
  ];
  f.config(scenarios.map(({ id }) => ({
    id, type: "prompt", cron: "0 0 0 1 1 *", prompt: "生成并验收报告",
    agent: { provider: "codex", model: "default" },
  })));
  f.scheduler.load(undefined, false, true);
  const messages: string[] = [];
  const notifier = new TelegramNotifier(f.store, async (_settings, message) => { messages.push(message); });
  for (const scenario of scenarios) {
    // Every persisted Codex run must report the thread it created, then its terminal state.
    const events: object[] = [
      { type: "thread.started", thread_id: "native-" + scenario.id },
      message("answer", scenario.text),
    ];
    if (scenario.terminal === "completed") events.push({ type: "turn.completed" });
    if (scenario.terminal === "failed")
      events.push({ type: "turn.failed", error: { message: "request failed" } });
    codex.write(events);
    const started = f.scheduler.start("p1", scenario.id, "manual");
    const run = await waitFor(() => f.store.run(started.id), (run) => Boolean(run?.endedAt));
    assert.equal(run?.status, scenario.success ? "success" : "failed");
    assert.equal(run?.exitCode, 0);
    assert.equal(run?.alertStatus, scenario.success ? "none" : "pending");
    if (scenario.reason) assert.match(run?.reason ?? "", scenario.reason);
    else assert.equal(run?.reason, null);
    if (scenario.id === "unconfirmed") {
      assert.equal(run?.taskResult, undefined);
      assert.match(run?.reason ?? "", /结果未确认/);
    } else assert.deepEqual(run?.taskResult, JSON.parse(scenario.text));
    assert.deepEqual(f.store.definitions().find((row) => row.taskId === scenario.id)?.lastRun?.taskResult, run?.taskResult);
    const before = messages.length;
    await notifier.flush();
    assert.equal(messages.length, before + (scenario.success ? 0 : 1));
    if (!scenario.success) {
      assert.match(messages.at(-1)!, /退出码：0/);
      assert.ok(messages.at(-1)!.includes(run!.reason!));
      assert.equal(f.store.run(started.id)?.alertStatus, "sent");
    }
  }
});

test("timeout kills an execution and records a distinct terminal result", async (t) => {
  const f = fixture(t);
  f.config([task("hang", "setInterval(()=>{},1000)", { timeoutSeconds: 1 })]);
  f.scheduler.load(undefined, false, true);
  const run = f.scheduler.start("p1", "hang", "manual");
  const done = await waitFor(
    () => f.store.run(run.id),
    (run) => Boolean(run?.endedAt),
  );
  assert.equal(done?.status, "timed_out");
  assert.equal(f.store.unfinished().length, 0);
});

test("process groups are stopped, including grandchildren", async (t) => {
  const f = fixture(t);
  const heartbeat = path.join(f.project, "heartbeat");
  const grandchild =
    'const fs=require("fs");setInterval(()=>fs.appendFileSync(' +
    JSON.stringify(heartbeat) +
    ',"x"),50)';
  f.config([
    task(
      "tree",
      'require("child_process").spawn(process.execPath,["-e",' +
        JSON.stringify(grandchild) +
        '],{stdio:"ignore"});setInterval(()=>{},1000)',
    ),
  ]);
  f.scheduler.load(undefined, false, true);
  const run = f.scheduler.start("p1", "tree", "manual");
  await waitFor(
    () => fs.existsSync(heartbeat) && fs.statSync(heartbeat).size,
    (size) => Boolean(size),
  );
  f.scheduler.stop(run.id);
  await waitFor(() => f.store.run(run.id)?.endedAt, Boolean);
  const size = fs.statSync(heartbeat).size;
  await new Promise((resolve) => setTimeout(resolve, 250));
  assert.equal(fs.statSync(heartbeat).size, size);
});

test("legacy DSH prompt tasks are never scheduled or started, while DSH scripts stay runnable", async (t) => {
  const f = fixture(t);
  // An inherited provider is resolved by the importer, so both forms must be excluded.
  fs.writeFileSync(
    path.join(f.project, ".cloudcli/project-schedules.json"),
    JSON.stringify({
      version: 1,
      defaults: { agent: { provider: "dsh", model: "gateway/default", effort: "high" } },
      tasks: [
        { id: "inherited", type: "prompt", cron: "0 0 9 * * *", prompt: "继承" },
        {
          id: "explicit",
          type: "prompt",
          cron: "0 0 9 * * *",
          prompt: "指定",
          agent: { provider: "dsh", model: "gateway/other", effort: "high" },
        },
        {
          id: "codex",
          type: "prompt",
          cron: "0 0 9 * * *",
          prompt: "Codex",
          agent: { provider: "codex" },
        },
        {
          id: "script",
          type: "script",
          cron: "0 0 9 * * *",
          command: process.execPath,
          args: ["-e", 'console.log("script")'],
        },
      ],
    }),
  );
  assert.equal(f.scheduler.load(undefined, false, true)[0]!.status, "valid");
  const rows = new Map(f.scheduler.inventory().map((row) => [row.taskId, row]));
  assert.equal(rows.get("inherited")!.definition.agent.provider, "dsh");
  assert.equal(rows.get("inherited")!.nextRun, null);
  assert.equal(rows.get("explicit")!.nextRun, null);
  assert.ok(rows.get("codex")!.nextRun);
  assert.ok(rows.get("script")!.nextRun);

  for (const taskId of ["inherited", "explicit"]) {
    assert.throws(
      () => f.scheduler.start("p1", taskId, "manual"),
      /停止支持 DSH 提示词任务/,
    );
    assert.throws(
      () => f.scheduler.start("p1", taskId, "cron"),
      /停止支持 DSH 提示词任务/,
    );
  }
  // Rejections happen before a run row, host session, or alert exists.
  assert.equal(f.store.runs("p1").length, 0);
  assert.equal(f.store.pendingAlerts().length, 0);
  assert.equal(f.host.requests("scheduledPrepare").length, 0);

  // The script form keeps its DSH agent and still executes normally.
  const run = f.scheduler.start("p1", "script", "manual");
  assert.equal(run.status, "running");
  const done = await waitFor(
    () => f.store.run(run.id),
    (value) => Boolean(value?.endedAt),
  );
  assert.equal(done?.status, "success");
});

test("automatic scheduling switches preserve JSON, active runs and project isolation; imports reset them", async (t) => {
  const f = fixture(t);
  f.config([task("toggle", "setTimeout(()=>{},5000)")]);
  const configFile = path.join(f.project, ".cloudcli/project-schedules.json");
  const original = fs.readFileSync(configFile, "utf8");
  f.scheduler.load(undefined, false, true);
  const definition = f.store.definitions()[0]!.definition;
  f.store.importProject("p2", [definition], false);
  const running = f.scheduler.start("p1", "toggle", "manual");
  f.scheduler.setTaskEnabled("p1", "toggle", false);
  assert.equal(fs.readFileSync(configFile, "utf8"), original);
  assert.equal(f.scheduler.inventory()[0]!.definition.enabled, false);
  assert.equal(f.scheduler.inventory()[0]!.nextRun, null);
  assert.equal(f.store.run(running.id)?.status, "running");
  assert.equal(f.store.definitions().find((row) => row.projectId === "p2")!.definition.enabled, true);
  assert.throws(() => f.scheduler.start("p1", "toggle", "cron"), /已关闭/);
  f.scheduler.stop(running.id);
  await waitFor(() => f.store.run(running.id)?.endedAt, Boolean);
  const manual = f.scheduler.start("p1", "toggle", "manual");
  assert.equal(manual.status, "running");
  f.scheduler.stop(manual.id);
  await waitFor(() => f.store.run(manual.id)?.endedAt, Boolean);
  f.scheduler.load(["p1"], false, true);
  assert.equal(f.scheduler.inventory()[0]!.definition.enabled, true);
  assert.ok(f.scheduler.inventory()[0]!.nextRun);
  f.config([task("toggle", "", { enabled: false })]);
  f.scheduler.load(["p1"], false, true);
  f.scheduler.setTaskEnabled("p1", "toggle", true);
  assert.equal(f.scheduler.inventory()[0]!.definition.enabled, true);
  f.scheduler.load(["p1"], false, true);
  assert.equal(f.scheduler.inventory()[0]!.definition.enabled, false);
  assert.throws(() => f.scheduler.setTaskEnabled("unknown", "toggle", false), /项目不存在/);
  assert.throws(() => f.scheduler.setTaskEnabled("p1", "unknown", false), /任务不存在/);
});

test("automatic scheduling switches persist across store restarts and preserve other task fields", (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "cron-toggle-store-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  let store = new SchedulerStore(directory);
  try {
    const definition = parseTasks({ version: 1, tasks: [task("saved")] }, directory, defaultSettings())[0]!;
    store.importProject("p", [definition], false);
    store.setTaskEnabled("p", "saved", false);
    store.close();
    store = new SchedulerStore(directory);
    const row = store.definitions()[0]!;
    assert.deepEqual(row.definition, { ...definition, enabled: false });
    store.setTaskEnabled("p", "saved", true);
    assert.deepEqual(store.definitions()[0]!.definition, definition);
  } finally {
    store.close();
  }
});

test("retention removes completed history but keeps the last result and active records", (t) => {
  const f = fixture(t);
  f.config([task("retained")]);
  f.scheduler.load(undefined, false, true);
  const endedAt = new Date(Date.now() - 40 * 86400000).toISOString();
  const run: SchedulerRun = {
    id: "00000000-0000-4000-8000-000000000001",
    projectId: "p1",
    projectName: "test-project",
    taskId: "retained",
    taskName: "retained",
    status: "failed",
    trigger: "manual",
    scheduledAt: endedAt,
    startedAt: endedAt,
    endedAt,
    exitCode: 1,
    reason: "failed",
    workerPid: null,
    alertStatus: "none",
    alertError: null,
    alertAttempts: 0,
  };
  f.store.saveRun(run);
  const directory = path.join(f.store.directory, "runs", run.id);
  fs.mkdirSync(directory, { recursive: true });
  appendLog(directory, "stdout", Buffer.from("old"));
  assert.deepEqual(f.store.prune(0), []);
  f.scheduler.cleanup();
  assert.equal(f.store.runs("p1", "retained").length, 0);
  assert.equal(f.store.definitions()[0]!.lastRun?.status, "failed");
  assert.equal(f.scheduler.log(run.id, "stdout", 0).expired, true);
});

test("late notification updates cannot replace a more recent result", (t) => {
  const f = fixture(t);
  f.config([task("latest")]);
  f.scheduler.load(undefined, false, true);
  const make = (id: string): SchedulerRun => ({
    id,
    projectId: "p1",
    projectName: "test",
    taskId: "latest",
    taskName: "latest",
    status: "failed",
    trigger: "manual",
    scheduledAt: "2026-01-01",
    startedAt: "2026-01-01",
    endedAt: "2026-01-01",
    exitCode: 1,
    reason: "",
    workerPid: null,
    alertStatus: "pending",
    alertError: null,
    alertAttempts: 0,
  });
  const old = make("old"),
    newer = make("new");
  f.store.saveRun(old);
  f.store.saveRun(newer);
  old.alertStatus = "sent";
  f.store.saveRun(old);
  assert.equal(f.store.definitions()[0]!.lastRun?.id, "new");
});

test("UTF-8 cursors do not split characters and output is capped", (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "cron-log-test-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const text = "中文😀".repeat(15000);
  appendLog(directory, "stdout", Buffer.from(text));
  let offset = 0,
    result = "";
  for (;;) {
    const chunk = readLog(directory, "stdout", offset);
    result += chunk.text;
    offset = chunk.offset;
    if (!chunk.hasMore) break;
  }
  assert.equal(result, text);
  appendLog(directory, "stderr", Buffer.alloc(17 * 1024 * 1024, 65));
  assert.equal(
    fs.statSync(path.join(directory, "stderr.log")).size,
    16 * 1024 * 1024,
  );
  assert.equal(readLog(directory, "stderr", 0).truncated, true);
});

test("invalid types, reserved env, and symlink cwd escapes are rejected", (t) => {
  const f = fixture(t);
  const parse = (tasks: unknown[]) =>
    parseTasks({ version: 1, tasks }, f.project, defaultSettings());
  assert.throws(() => parse([task("same"), task("same")]), /重复/);
  assert.throws(
    () => parse([task("a", "", { allowConcurrent: "false" })]),
    /布尔/,
  );
  assert.throws(
    () =>
      parse([task("a", "", { env: { CLOUDCLI_PLUGIN_TOKEN: "override" } })]),
    /env/,
  );
  fs.symlinkSync(f.root, path.join(f.project, "outside"));
  assert.throws(() => parse([task("a", "", { cwd: "outside" })]), /项目内/);
});

test("exclusive data lease prevents a second scheduler and is released on close", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cron-lease-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = new SchedulerStore(root);
  assert.throws(() => new SchedulerStore(root), /占用/);
  store.close();
  new SchedulerStore(root).close();
});

test("same task ID in different projects has separate concurrency reservations", async (t) => {
  const f = fixture(t);
  const second = path.join(f.root, "second");
  fs.mkdirSync(path.join(second, ".cloudcli"), { recursive: true });
  const entry = task("same", "setTimeout(()=>{},200)");
  f.config([entry]);
  fs.writeFileSync(
    path.join(second, ".cloudcli/project-schedules.json"),
    JSON.stringify({ version: 1, tasks: [entry] }),
  );
  fs.writeFileSync(
    f.catalog,
    JSON.stringify({
      generatedAt: Date.now(),
      projects: [
        { id: "p1", name: "first", path: f.project },
        { id: "p2", name: "second", path: second },
      ],
    }),
  );
  f.scheduler.load(undefined, false, true);
  const a = f.scheduler.start("p1", "same", "manual"),
    b = f.scheduler.start("p2", "same", "manual");
  assert.equal(a.status, "running");
  assert.equal(b.status, "running");
  assert.equal(
    f.scheduler.start("p1", "same", "manual").status,
    "skipped_overlap",
  );
  await waitFor(
    () => f.store.unfinished().length,
    (count) => count === 0,
  );
});

test("log deletion failures leave history available for the next cleanup attempt", (t) => {
  const f = fixture(t),
    endedAt = "2000-01-01T00:00:00.000Z";
  const run: SchedulerRun = {
    id: "retry-cleanup",
    projectId: "p",
    projectName: "project",
    taskId: "t",
    taskName: "task",
    status: "success",
    trigger: "manual",
    scheduledAt: endedAt,
    startedAt: endedAt,
    endedAt,
    exitCode: 0,
    reason: null,
    workerPid: null,
    alertStatus: "none",
    alertError: null,
    alertAttempts: 0,
  };
  f.store.saveRun(run);
  assert.throws(
    () =>
      f.store.prune(1, Date.now(), () => {
        throw new Error("disk unavailable");
      }),
    /disk unavailable/,
  );
  assert.equal(f.store.runs().length, 1);
  assert.equal(f.store.prune(1).length, 1);
});


for (const action of ["stop", "timeout", "close"] as const) {
  test(`${action} kills a TERM-resistant descendant before releasing the run`, {
    skip: process.platform === "win32",
  }, async (t) => {
    const f = fixture(t);
    const heartbeat = path.join(f.project, "resistant-heartbeat");
    const pidFile = path.join(f.project, "resistant-pid");
    const descendant = `const fs = require("fs");
      process.on("SIGTERM", () => {});
      fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
      setInterval(() => fs.appendFileSync(${JSON.stringify(heartbeat)}, "x"), 25);`;
    let descendantPid: number | undefined;
    t.after(() => {
      if (descendantPid) {
        try { process.kill(descendantPid, "SIGKILL"); } catch { /* already gone */ }
      }
    });
    f.config([task("resistant", `require("child_process").spawn(process.execPath,
      ["-e", ${JSON.stringify(descendant)}], {stdio: "ignore"});
      setInterval(() => {}, 1000);`, { timeoutSeconds: action === "timeout" ? 2 : 0 })]);
    f.scheduler.load(undefined, false, true);
    const run = f.scheduler.start("p1", "resistant", "manual");
    await waitFor(() => fs.existsSync(heartbeat), Boolean);
    descendantPid = Number(fs.readFileSync(pidFile, "utf8"));
    let closing: Promise<void> | undefined;
    if (action === "stop") f.scheduler.stop(run.id);
    else if (action === "close") closing = f.scheduler.close();
    else await waitFor(() => Date.now() - Date.parse(run.startedAt) >= 2100, Boolean);
    // The direct parent is gone, but its TERM-resistant child still holds the reservation.
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(f.store.run(run.id)?.status, "running");
    if (action !== "close")
      assert.equal(f.scheduler.start("p1", "resistant", "manual").status, "skipped_overlap");
    await waitFor(() => f.store.run(run.id)?.endedAt, Boolean);
    await closing;
    assert.equal(f.store.run(run.id)?.status, action === "timeout" ? "timed_out" : "stopped");
    const size = fs.statSync(heartbeat).size;
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(fs.statSync(heartbeat).size, size);
  });
}

test("interrupted alerts honor the original run snapshot during recovery and maintenance", (t) => {
  const f = fixture(t);
  f.store.saveSettings({ ...f.store.settings(), telegram: {
    enabled: true, botToken: "123:test", chatId: "1", proxy: "",
  } });
  f.config([task("changed", "")]);
  f.scheduler.load(undefined, false, true);
  const definition = f.store.definitions()[0]!.definition;
  f.store.importProject("p1", [definition, {
    ...definition, id: "disabled", notify: false,
  }], true);
  // Current definitions contradict snapshots, or are absent entirely.
  for (const [index, entry] of [
    { notify: false, taskId: "changed" },
    { notify: true, taskId: "deleted" },
    { notify: true, taskId: "disabled" },
    { notify: undefined, taskId: "missing" },
    { notify: "corrupt", taskId: "broken" },
  ].entries()) {
    const id = `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
    const run: SchedulerRun = {
      id, projectId: "p1", projectName: "test", taskId: entry.taskId,
      taskName: entry.taskId, status: "running", trigger: "manual",
      scheduledAt: new Date().toISOString(), startedAt: new Date().toISOString(),
      endedAt: null, exitCode: null, reason: null, workerPid: index % 2 ? process.pid : null,
      alertStatus: "none", alertError: null, alertAttempts: 0,
    };
    f.store.saveRun(run);
    const directory = path.join(f.store.directory, "runs", id);
    fs.mkdirSync(directory, { recursive: true });
    if (entry.notify !== undefined)
      fs.writeFileSync(path.join(directory, "task.json"), entry.notify === "corrupt"
        ? "invalid json" : JSON.stringify({ ...definition, notify: entry.notify }));
  }
  f.scheduler.recover();
  // Simulate recovered workers exiting without spawning unrelated real processes.
  const kill = process.kill.bind(process);
  t.mock.method(process, "kill", (pid: number, signal?: string | number) => {
    if (pid === process.pid && signal === 0)
      throw Object.assign(new Error("worker exited"), { code: "ESRCH" });
    return kill(pid, signal);
  });
  f.scheduler.maintenance();
  const runs = f.store.runs();
  assert.equal(runs.length, 5);
  for (const run of runs) {
    assert.equal(run.status, "interrupted");
    assert.equal(run.alertStatus, ["deleted", "disabled"].includes(run.taskId) ? "pending" : "none");
  }
});

test("historical settings without env read back as an empty map and saveSettings keeps it", (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "cron-env-store-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const store = new SchedulerStore(directory);
  try {
    // Simulate a row written before the execution environment existed.
    const legacy = { ...defaultSettings() } as Partial<SchedulerSettings>;
    delete legacy.env;
    store.saveSettings(legacy as SchedulerSettings);
    assert.deepEqual(store.settings().env, {});
    const saved = store.settings();
    store.saveSettings({ ...saved, env: { SHARED: "one" } });
    assert.deepEqual(store.settings().env, { SHARED: "one" });
  } finally {
    store.close();
  }
});

test("historical settings without residentRotation read back with defaults and preserve saved policy", (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "cron-rotation-store-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const store = new SchedulerStore(directory);
  try {
    const legacy = { ...defaultSettings() } as Partial<SchedulerSettings>;
    delete legacy.residentRotation;
    store.saveSettings(legacy as SchedulerSettings);
    assert.deepEqual(store.settings().residentRotation, DEFAULT_RESIDENT_ROTATION);

    // A partial historical object fills missing thresholds without losing stored values.
    store.saveSettings({
      ...(legacy as SchedulerSettings),
      residentRotation: { enabled: false } as SchedulerSettings["residentRotation"],
    });
    assert.deepEqual(store.settings().residentRotation, {
      ...DEFAULT_RESIDENT_ROTATION,
      enabled: false,
    });

    const saved = { ...DEFAULT_RESIDENT_ROTATION, maxSizeMB: 100 };
    store.saveSettings({ ...store.settings(), residentRotation: saved });
    assert.deepEqual(store.settings().residentRotation, saved);
  } finally {
    store.close();
  }
});

function seedLegacySettings(directory: string, settings: SchedulerSettings): void {
  fs.mkdirSync(directory, { recursive: true });
  const db = new Database(path.join(directory, "scheduler.db"));
  try {
    db.exec(
      "CREATE TABLE settings (id INTEGER PRIMARY KEY CHECK(id=1), body TEXT NOT NULL)",
    );
    db.prepare("INSERT INTO settings(id,body) VALUES(1,?)").run(
      JSON.stringify(settings),
    );
  } finally {
    db.close();
  }
}

test("startup upgrades only the old 50/24 persisted default once and keeps other fields", (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "cron-rotation-migration-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));

  const custom = {
    ...defaultSettings(),
    retentionDays: 12,
    env: { KEEP: "yes" },
    residentRotation: {
      enabled: false,
      maxSizeMB: 50,
      maxAgeHours: 24,
      historyDays: 3,
      historyMaxMB: 800,
      memoryKB: 32,
    },
  };
  seedLegacySettings(directory, custom);

  const upgraded = new SchedulerStore(directory);
  try {
    const settings = upgraded.settings();
    assert.equal(settings.retentionDays, 12);
    assert.deepEqual(settings.env, { KEEP: "yes" });
    assert.deepEqual(settings.residentRotation, {
      ...custom.residentRotation,
      maxSizeMB: 200,
      maxAgeHours: 0,
    });
    // A later explicit 50/24 choice is kept across restart because the migration ran once.
    upgraded.saveSettings({
      ...settings,
      residentRotation: { ...settings.residentRotation!, maxSizeMB: 50, maxAgeHours: 24 },
    });
  } finally {
    upgraded.close();
  }

  const reopened = new SchedulerStore(directory);
  try {
    assert.equal(reopened.settings().residentRotation?.maxSizeMB, 50);
    assert.equal(reopened.settings().residentRotation?.maxAgeHours, 24);
  } finally {
    reopened.close();
  }
});

test("startup leaves custom rotation combinations and missing policy untouched", (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "cron-rotation-custom-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));

  const combinations = [
    { maxSizeMB: 50, maxAgeHours: 48 },
    { maxSizeMB: 80, maxAgeHours: 24 },
    { maxSizeMB: 50, maxAgeHours: 0 },
  ];
  for (const [index, pair] of combinations.entries()) {
    const data = path.join(directory, String(index));
    seedLegacySettings(data, {
      ...defaultSettings(),
      residentRotation: { ...DEFAULT_RESIDENT_ROTATION, ...pair, enabled: false },
    });
    const reopened = new SchedulerStore(data);
    try {
      assert.deepEqual(reopened.settings().residentRotation, {
        ...DEFAULT_RESIDENT_ROTATION,
        ...pair,
        enabled: false,
      });
    } finally {
      reopened.close();
    }
  }

  const fresh = new SchedulerStore(path.join(directory, "fresh"));
  try {
    assert.deepEqual(fresh.settings().residentRotation, DEFAULT_RESIDENT_ROTATION);
  } finally {
    fresh.close();
  }

  const legacy = { ...defaultSettings() } as Partial<SchedulerSettings>;
  delete legacy.residentRotation;
  seedLegacySettings(path.join(directory, "legacy"), legacy as SchedulerSettings);
  const legacyStore = new SchedulerStore(path.join(directory, "legacy"));
  try {
    assert.deepEqual(legacyStore.settings().residentRotation, DEFAULT_RESIDENT_ROTATION);
  } finally {
    legacyStore.close();
  }
});

test("resident rotation settings allow zero age and validate integer thresholds", () => {
  const previous = defaultSettings();
  const maxed = updateSettings(
    {
      residentRotation: {
        maxSizeMB: 102400,
        maxAgeHours: 8760,
        historyDays: 3650,
        historyMaxMB: 1048576,
        memoryKB: 128,
      },
    },
    previous,
  );
  assert.deepEqual(maxed.residentRotation, {
    enabled: true,
    maxSizeMB: 102400,
    maxAgeHours: 8760,
    historyDays: 3650,
    historyMaxMB: 1048576,
    memoryKB: 128,
  });
  // Omitting the policy or individual fields preserves the stored policy.
  assert.deepEqual(
    updateSettings({}, { ...maxed, residentRotation: { ...maxed.residentRotation!, enabled: false } })
      .residentRotation,
    { ...maxed.residentRotation!, enabled: false },
  );
  const partial = updateSettings({ residentRotation: { maxSizeMB: 12 } }, maxed);
  assert.equal(partial.residentRotation?.maxSizeMB, 12);
  assert.equal(partial.residentRotation?.memoryKB, 128);
  const noAgeLimit = updateSettings(
    { residentRotation: { maxAgeHours: 0 } },
    maxed,
  );
  assert.equal(noAgeLimit.residentRotation?.maxAgeHours, 0);
  assert.equal(noAgeLimit.residentRotation?.maxSizeMB, 102400);

  for (const residentRotation of [
    { enabled: "yes" },
    { maxSizeMB: 0 },
    { maxSizeMB: 102401 },
    { maxSizeMB: 1.5 },
    { maxSizeMB: "50" },
    { maxAgeHours: -1 },
    { maxAgeHours: 1.5 },
    { maxAgeHours: 8761 },
    { historyDays: 0 },
    { historyDays: 3651 },
    { historyMaxMB: 0 },
    { historyMaxMB: 1048577 },
    { memoryKB: 0 },
    { memoryKB: 129 },
    null,
    [],
    "invalid",
  ])
    assert.throws(
      () => updateSettings({ residentRotation }, previous),
      /residentRotation/,
    );
});

test("settings env validation rejects arrays, non-strings, NUL, reserved names and duplicate editor rows", () => {
  const previous = { ...defaultSettings(), env: { KEEP: "old" } };
  for (const env of [
    [],
    { OK: 1 },
    { OK: null },
    { OK: "a\0b" },
    { "1BAD": "x" },
    { "BAD-NAME": "x" },
    { AGENT_EXEC: "x" },
    { CLOUDCLI_HOST_ROOT: "x" },
    { CLOUDCLI_PROJECTS_FILE: "x" },
    { CLOUDCLI_PLUGIN_TOKEN: "x" },
    { CLOUDCLI_SCHEDULER_AGENT: "x" },
    { cloudcli_plugin_token: "x" },
    { Cloudcli_Host_Root: "x" },
  ])
    assert.throws(() => updateSettings({ env }, previous), /env|设置/);
  // A rejected value must not leak into the error message.
  assert.throws(
    () => updateSettings({ env: { SECRET: 42 } }, previous),
    (error: Error) => !error.message.includes("42"),
  );
  assert.deepEqual(
    environmentRowsToMap([
      { name: "A", value: "1" },
      { name: "A", value: "2" },
    ]).error,
    "变量名 “A” 重复，请先修改或删除",
  );
  assert.match(
    environmentRowsToMap([{ name: "A", value: "1" }, { name: "BAD-NAME", value: "2" }])
      .error ?? "",
    /不合法/,
  );
  assert.match(
    environmentRowsToMap([{ name: "CLOUDCLI_PLUGIN_TOKEN", value: "2" }]).error ?? "",
    /保留/,
  );
  // A row added but left completely blank is ignored rather than blocking a save.
  assert.deepEqual(
    environmentRowsToMap([
      { name: "", value: "" },
      { name: "OK", value: "1" },
    ]).env,
    { OK: "1" },
  );
  // A value without a name is still an error.
  assert.match(
    environmentRowsToMap([{ name: "", value: "orphan" }]).error ?? "",
    /变量名不能为空/,
  );
  // Values may be multi-line; they are preserved verbatim.
  assert.deepEqual(
    environmentRowsToMap([{ name: "MULTI", value: "line1\nline2" }]).env,
    { MULTI: "line1\nline2" },
  );
});

test("settings env is preserved when omitted and cleared by an empty object", () => {
  const previous = { ...defaultSettings(), env: { DB: "postgres://local" } };
  assert.deepEqual(updateSettings({}, previous).env, { DB: "postgres://local" });
  assert.deepEqual(updateSettings({ env: {} }, previous).env, {});
  assert.deepEqual(updateSettings({ env: { A: "b" } }, previous).env, { A: "b" });
  // Valid names must not collide with Object.prototype or disappear during conversion.
  const special = Object.fromEntries([["__proto__", "literal"], ["constructor", "value"]]);
  assert.deepEqual(updateSettings({ env: special }, previous).env, special);
  assert.deepEqual(environmentRowsToMap(
    Object.entries(special).map(([name, value]) => ({ name, value })),
  ).env, special);
});

test("global env reaches scripts and prompts, task env wins, and saves apply without reload", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cron-env-run-"));
  const project = path.join(root, "project");
  fs.mkdirSync(path.join(project, ".cloudcli"), { recursive: true });
  const catalog = path.join(root, "projects.json");
  fs.writeFileSync(
    catalog,
    JSON.stringify({
      generatedAt: Date.now(),
      projects: [{ id: "p", name: "project", path: project }],
    }),
  );
  // Fake Codex binary so AGENT_EXEC and the prompt task print the inherited environment.
  const cpu = process.arch === "arm64" ? "aarch64" : "x86_64";
  const suffix =
    process.platform === "darwin" ? "apple-darwin" : "unknown-linux-musl";
  const pkg = path.join(
    root,
    "node_modules",
    "@openai",
    "codex-" + process.platform + "-" + process.arch,
  );
  const binary = path.join(pkg, "vendor", cpu + "-" + suffix, "bin", "codex");
  fs.mkdirSync(path.dirname(binary), { recursive: true });
  fs.writeFileSync(path.join(root, "package.json"), "{}");
  fs.writeFileSync(path.join(pkg, "package.json"), "{}");
  fs.writeFileSync(
    binary,
    '#!/usr/bin/env node\nprocess.stdin.resume();process.stdin.on("end",()=>{console.log(JSON.stringify({type:"thread.started",thread_id:"native-env"}));console.log(JSON.stringify({type:"item.completed",item:{id:"a",type:"agent_message",text:JSON.stringify({status:"success",summary:"codex:"+process.env.GLOBAL_ONLY+"/"+process.env.BOTH})}}));console.log(JSON.stringify({type:"turn.completed"}))});',
    { mode: 0o700 },
  );
  const script =
    'console.log("script:"+process.env.GLOBAL_ONLY+"/"+process.env.BOTH);' +
    'const r=require("child_process").spawnSync(process.env.AGENT_EXEC,["hi"],{encoding:"utf8"});' +
    'process.stdout.write(r.stdout||"");process.stderr.write(r.stderr||"");' +
    "process.exit(r.status??1)";
  const configFile = path.join(project, ".cloudcli/project-schedules.json");
  const config = JSON.stringify({
    version: 1,
    tasks: [
      {
        id: "script",
        type: "script",
        cron: "0 0 0 1 1 *",
        command: process.execPath,
        args: ["-e", script],
        env: { BOTH: "task" },
      },
      {
        id: "prompt",
        type: "prompt",
        cron: "0 0 0 1 1 *",
        prompt: "run",
        agent: { provider: "codex", model: "default" },
        env: { BOTH: "task-prompt" },
      },
    ],
  });
  fs.writeFileSync(configFile, config);
  const originalConfig = fs.readFileSync(configFile, "utf8");
  const previousRoot = process.env.CLOUDCLI_HOST_ROOT;
  const previousToken = process.env.CLOUDCLI_PLUGIN_TOKEN;
  process.env.CLOUDCLI_HOST_ROOT = root;
  process.env.CLOUDCLI_PLUGIN_TOKEN = "host-token";
  const store = new SchedulerStore(path.join(root, "data"));
  const scheduler = new ProjectScheduler(store, catalog, undefined, fakeScheduledHost().host);
  t.after(async () => {
    await scheduler.close();
    store.close();
    if (previousRoot === undefined) delete process.env.CLOUDCLI_HOST_ROOT;
    else process.env.CLOUDCLI_HOST_ROOT = previousRoot;
    if (previousToken === undefined) delete process.env.CLOUDCLI_PLUGIN_TOKEN;
    else process.env.CLOUDCLI_PLUGIN_TOKEN = previousToken;
    fs.rmSync(root, { recursive: true, force: true });
  });
  const wait = (id: string) =>
    waitFor(() => store.run(id), (run) => Boolean(run?.endedAt));
  store.saveSettings({
    ...store.settings(),
    env: { GLOBAL_ONLY: "global-1", BOTH: "global" },
  });
  scheduler.load(undefined, false, true);
  const scriptRun = scheduler.start("p", "script", "manual");
  assert.equal((await wait(scriptRun.id))?.status, "success");
  // Script, its AGENT_EXEC child, and the prompt all see the global value; task.env wins for BOTH.
  assert.match(
    scheduler.log(scriptRun.id, "stdout", 0).text,
    /script:global-1\/task[\s\S]*codex:global-1\/task/,
  );
  // Codex prompt tasks receive the same global variables, and their task env wins.
  const promptRun = scheduler.start("p", "prompt", "manual");
  assert.equal((await wait(promptRun.id))?.status, "success");
  assert.match(
    scheduler.log(promptRun.id, "stdout", 0).text,
    /codex:global-1\/task-prompt/,
  );
  // No reload: the next run reads the newly saved settings.
  store.saveSettings({
    ...store.settings(),
    env: { GLOBAL_ONLY: "global-2", BOTH: "global" },
  });
  const next = scheduler.start("p", "prompt", "manual");
  assert.equal((await wait(next.id))?.status, "success");
  assert.match(
    scheduler.log(next.id, "stdout", 0).text,
    /codex:global-2\/task-prompt/,
  );
  // The token stays stripped and neither project JSON nor run snapshots carry the global env.
  assert.equal(fs.readFileSync(configFile, "utf8"), originalConfig);
  for (const id of [scriptRun.id, promptRun.id, next.id]) {
    const snapshot = scheduler.snapshot(id).task!;
    assert.equal(snapshot.env.GLOBAL_ONLY, undefined);
  }
  // Stored definitions and snapshots keep only task-level env.
  assert.deepEqual(
    Object.fromEntries(
      store.definitions().map((row) => [row.taskId, row.definition.env]),
    ),
    { prompt: { BOTH: "task-prompt" }, script: { BOTH: "task" } },
  );
});
