import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import Database from "better-sqlite3";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseTasks, defaultSettings } from "../server/configuration.js";
import { ProjectScheduler } from "../server/scheduler.js";
import { SchedulerStore } from "../server/store.js";
import { TelegramNotifier } from "../server/telegram.js";
import type { SchedulerRun } from "../shared/contracts.js";

const taskSpec = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  type: "script",
  cron: "0 0 0 1 1 *",
  command: process.execPath,
  args: ["-e", "1"],
  ...extra,
});

const pendingRun = (
  id: string,
  overrides: Partial<SchedulerRun> = {},
): SchedulerRun => ({
  id,
  projectId: "p1",
  projectName: "project-one",
  taskId: "t1",
  taskName: "task-one",
  status: "failed",
  trigger: "cron",
  scheduledAt: "2026-01-01T00:00:00.000Z",
  startedAt: "2026-01-01T00:00:00.000Z",
  endedAt: "2026-01-01T00:00:00.000Z",
  exitCode: 1,
  reason: "exit 1",
  workerPid: null,
  alertStatus: "pending",
  alertError: null,
  alertAttempts: 0,
  ...overrides,
});

function setup(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cron-alert-gap-"));
  const project = path.join(root, "project");
  fs.mkdirSync(path.join(project, ".cloudcli"), { recursive: true });
  const catalog = path.join(root, "projects.json");
  fs.writeFileSync(
    catalog,
    JSON.stringify({
      generatedAt: Date.now(),
      projects: [{ id: "p1", name: "p1", path: project }],
    }),
  );
  const dataDir = path.join(root, "data");
  const store = new SchedulerStore(dataDir);
  store.saveSettings({
    ...defaultSettings(),
    telegram: { enabled: true, botToken: "123:test", chatId: "1", proxy: "" },
  });
  const scheduler = new ProjectScheduler(store, catalog);
  t.after(async () => {
    await scheduler.close();
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { root, project, dataDir, store, scheduler };
}

test("defaults old configs/rows to 3600, validates bounds, and saves explicit values", (t) => {
  const f = setup(t);
  const parsed = parseTasks(
    {
      version: 1,
      tasks: [
        taskSpec("old"),
        taskSpec("zero", { alertIntervalSeconds: 0 }),
        taskSpec("custom", { alertIntervalSeconds: 60 }),
      ],
    },
    f.project,
    defaultSettings(),
  );
  assert.deepEqual(
    parsed.map((x) => x.alertIntervalSeconds),
    [3600, 0, 60],
  );
  for (const bad of [-1, 1.5, "60", null])
    assert.throws(
      () =>
        parseTasks(
          { version: 1, tasks: [taskSpec("bad", { alertIntervalSeconds: bad })] },
          f.project,
          defaultSettings(),
        ),
      /alertIntervalSeconds/,
    );

  // Legacy SQLite row without alertIntervalSeconds reads back as 3600.
  const legacyDir = path.join(f.root, "legacy");
  fs.mkdirSync(legacyDir, { recursive: true });
  const raw = new Database(path.join(legacyDir, "scheduler.db"));
  raw.exec(
    "CREATE TABLE tasks (project_id TEXT NOT NULL, task_id TEXT NOT NULL, definition TEXT NOT NULL, updated_at TEXT NOT NULL, last_run TEXT, PRIMARY KEY(project_id,task_id)); CREATE TABLE task_alert_state (project_id TEXT NOT NULL, task_id TEXT NOT NULL, last_sent_at INTEGER NOT NULL, PRIMARY KEY(project_id,task_id))",
  );
  const legacyDef = { ...parsed[0]! };
  delete (legacyDef as Partial<typeof legacyDef>).alertIntervalSeconds;
  raw
    .prepare(
      "INSERT INTO tasks VALUES('p1','old',?,'2026-01-01T00:00:00.000Z',NULL)",
    )
    .run(JSON.stringify(legacyDef));
  raw
    .prepare(
      "INSERT INTO task_alert_state VALUES('p1','old',12345)",
    )
    .run();
  raw.close();
  const legacyStore = new SchedulerStore(legacyDir);
  try {
    assert.equal(
      legacyStore.taskDefinition("p1", "old")?.alertIntervalSeconds,
      3600,
    );
    assert.equal(legacyStore.lastAlertSentAt("p1", "old"), 12345);
    assert.ok(legacyStore.taskInstanceId("p1", "old"));
  } finally {
    legacyStore.close();
  }

  // Editor save preserves omitted field on disk and loads effective values.
  const text = JSON.stringify(
    {
      version: 1,
      tasks: [
        taskSpec("old"),
        taskSpec("custom", { alertIntervalSeconds: 60 }),
      ],
    },
    null,
    2,
  );
  const saved = f.scheduler.saveConfiguration("p1", text, null)!;
  assert.equal(saved.saved && saved.loaded, true);
  const onDisk = JSON.parse(f.scheduler.readConfiguration("p1")!.text) as {
    tasks: Array<Record<string, unknown>>;
  };
  assert.equal("alertIntervalSeconds" in onDisk.tasks[0]!, false);
  assert.equal(onDisk.tasks[1]!.alertIntervalSeconds, 60);
  assert.equal(
    f.store.taskDefinition("p1", "old")?.alertIntervalSeconds,
    3600,
  );
  assert.equal(
    f.store.taskDefinition("p1", "custom")?.alertIntervalSeconds,
    60,
  );
});

test("enforces strict > interval, skips without backfill, isolates tasks, and keeps resident unchanged", async (t) => {
  const f = setup(t);
  const tasks = parseTasks(
    {
      version: 1,
      tasks: [
        taskSpec("a", { alertIntervalSeconds: 10 }),
        taskSpec("b", { alertIntervalSeconds: 10 }),
      ],
    },
    f.project,
    defaultSettings(),
  );
  f.store.importProject("p1", tasks, true);
  f.store.importProject("p2", [tasks[0]!], true);

  let clock = 1_000_000;
  const sent: string[] = [];
  const notifier = new TelegramNotifier(
    f.store,
    async (_s, text) => {
      sent.push(text);
    },
    () => clock,
  );

  // First sends immediately; other tasks/projects are isolated.
  f.store.saveRun(pendingRun("a1", { taskId: "a" }));
  f.store.saveRun(pendingRun("b1", { taskId: "b" }));
  f.store.saveRun(pendingRun("p2a1", { projectId: "p2", taskId: "a" }));
  await notifier.flush();
  assert.equal(sent.length, 3);
  assert.equal(f.store.lastAlertSentAt("p1", "a"), 1_000_000);

  // Equal (elapsed === 10_000ms) skips and never backfills after time advances.
  clock = 1_010_000;
  f.store.saveRun(pendingRun("a2", { taskId: "a" }));
  await notifier.flush();
  assert.equal(sent.length, 3);
  assert.equal(f.store.run("a2")?.alertStatus, "none");
  assert.equal(f.store.run("a2")?.alertAttempts, 0);

  clock = 1_010_001;
  await notifier.flush();
  assert.equal(sent.length, 3);

  // Strictly exceeded (elapsed === 10_001ms) sends and refreshes timestamp.
  f.store.saveRun(pendingRun("a3", { taskId: "a" }));
  await notifier.flush();
  assert.equal(sent.length, 4);
  assert.equal(f.store.run("a3")?.alertStatus, "sent");
  assert.equal(f.store.lastAlertSentAt("p1", "a"), 1_010_001);

  // Resident tasks are never throttled.
  const res: Partial<SchedulerRun> = {
    taskId: "r",
    trigger: "resident",
    source: "resident",
    residentTaskId: "r",
    sessionId: "s",
    executionId: "e",
    exitCode: null,
  };
  f.store.saveRun(pendingRun("r1", res));
  f.store.saveRun(pendingRun("r2", { ...res, executionId: "e2" }));
  await notifier.flush();
  assert.equal(sent.length, 6);
  assert.equal(f.store.lastAlertSentAt("p1", "r"), null);
});

test("failed sends do not refresh timestamp, keep retries/switch, and state persists across restarts", async (t) => {
  const f = setup(t);
  f.store.importProject(
    "p1",
    parseTasks(
      { version: 1, tasks: [taskSpec("t1", { alertIntervalSeconds: 300 })] },
      f.project,
      defaultSettings(),
    ),
    true,
  );
  t.mock.method(globalThis, "setTimeout", (fn: () => void) => {
    fn();
    return 0 as unknown as NodeJS.Timeout;
  });

  let clock = 5_000_000;
  let fail = true;
  let calls = 0;
  const notifier = new TelegramNotifier(
    f.store,
    async () => {
      calls++;
      if (fail) throw new Error("down");
    },
    () => clock,
  );

  // Failure exhausts 3 retries and leaves lastAlertSentAt null.
  f.store.saveRun(pendingRun("f1"));
  await notifier.flush();
  assert.equal(calls, 3);
  assert.equal(f.store.run("f1")?.alertStatus, "failed");
  assert.equal(f.store.lastAlertSentAt("p1", "t1"), null);

  // Recovery sends immediately and persists timestamp.
  fail = false;
  clock = 5_001_000;
  f.store.saveRun(pendingRun("ok1"));
  await notifier.flush();
  assert.equal(f.store.run("ok1")?.alertStatus, "sent");
  assert.equal(f.store.lastAlertSentAt("p1", "t1"), 5_001_000);

  // Disabled global channel fails without updating timestamp.
  f.store.saveSettings({
    ...f.store.settings(),
    telegram: { ...f.store.settings().telegram, enabled: false },
  });
  clock = 6_000_000;
  f.store.saveRun(pendingRun("off1"));
  await notifier.flush();
  assert.equal(f.store.run("off1")?.alertStatus, "failed");
  assert.equal(f.store.lastAlertSentAt("p1", "t1"), 5_001_000);

  // Reopen store to verify persistence across restart.
  f.store.saveSettings({
    ...f.store.settings(),
    telegram: { ...f.store.settings().telegram, enabled: true },
  });
  await f.scheduler.close();
  f.store.close();
  const reopened = new SchedulerStore(f.dataDir);
  try {
    let sentAfter = 0;
    const notifier2 = new TelegramNotifier(
      reopened,
      async () => {
        sentAfter++;
      },
      () => clock,
    );
    clock = 5_301_000; // exactly 300s -> skip
    reopened.saveRun(pendingRun("after-eq"));
    await notifier2.flush();
    assert.equal(sentAfter, 0);
    assert.equal(reopened.run("after-eq")?.alertStatus, "none");

    clock = 5_301_001; // > 300s -> send
    reopened.saveRun(pendingRun("after-gt"));
    await notifier2.flush();
    assert.equal(sentAfter, 1);
    assert.equal(reopened.run("after-gt")?.alertStatus, "sent");
  } finally {
    reopened.close();
  }
});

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

test("real deletion clears idle state, updates preserve timing, and same-id recreation sends immediately", async (t) => {
  const f = setup(t);
  const parsed = (extra: Record<string, unknown> = {}) =>
    parseTasks(
      { version: 1, tasks: [taskSpec("t1", { alertIntervalSeconds: 60, ...extra })] },
      f.project,
      defaultSettings(),
    );
  f.store.importProject("p1", parsed(), true);
  f.store.importProject("p2", parsed(), true);
  const oldInstance = f.store.taskInstanceId("p1", "t1")!;
  assert.ok(oldInstance);
  f.store.recordAlertSent("p2", "t1", 111);

  let clock = 1_000_000;
  const sent: string[] = [];
  const notifier = new TelegramNotifier(
    f.store,
    async (_s, text) => {
      sent.push(text);
    },
    () => clock,
  );
  f.store.saveRun(pendingRun("first", { taskId: "t1", taskInstanceId: oldInstance }));
  await notifier.flush();
  assert.equal(sent.length, 1);
  assert.equal(f.store.lastAlertSentAt("p1", "t1", oldInstance), 1_000_000);

  // Ordinary update keeps the timestamp; removeMissing:false is never a deletion.
  f.store.importProject("p1", parsed({ name: "renamed", alertIntervalSeconds: 5 }), true);
  assert.equal(f.store.taskInstanceId("p1", "t1"), oldInstance);
  assert.equal(f.store.lastAlertSentAt("p1", "t1"), 1_000_000);
  f.store.importProject("p1", [], false);
  assert.equal(f.store.lastAlertSentAt("p1", "t1"), 1_000_000);
  assert.ok(f.store.taskDefinition("p1", "t1"));

  // No unfinished/pending run exists, so real deletion clears the timing immediately.
  f.store.importProject("p1", [], true);
  assert.equal(f.store.lastAlertSentAt("p1", "t1", oldInstance), null);
  assert.equal(f.store.lastAlertSentAt("p2", "t1"), 111);
  assert.ok(f.store.taskDefinition("p2", "t1"));

  // Same-id recreation is a fresh incarnation whose first alert sends immediately.
  f.store.importProject("p1", parsed(), true);
  const newInstance = f.store.taskInstanceId("p1", "t1")!;
  assert.notEqual(newInstance, oldInstance);
  assert.equal(f.store.lastAlertSentAt("p1", "t1", newInstance), null);
  f.store.saveRun(pendingRun("new1", { taskId: "t1", taskInstanceId: newInstance, alertIntervalSeconds: 60 }));
  clock = 1_000_100;
  await notifier.flush();
  assert.equal(sent.length, 2);
  assert.equal(f.store.run("new1")?.alertStatus, "sent");
  assert.equal(f.store.lastAlertSentAt("p1", "t1", newInstance), 1_000_100);
  assert.equal(f.store.lastAlertSentAt("p1", "t1", oldInstance), null);
});

async function startFailed(f: ReturnType<typeof setup>) {
  const started = f.scheduler.start("p1", "t1", "manual");
  const run = await waitFor(
    () => f.store.run(started.id),
    (value) => Boolean(value?.endedAt),
  );
  assert.equal(run?.status, "failed");
  assert.equal(run?.alertStatus, "pending");
  return run!;
}

test("deleting while the next run is pending keeps old timing, isolates same-id replacement, then cleanup removes orphan", async (t) => {
  const f = setup(t);
  const failing = (alertIntervalSeconds: number) =>
    parseTasks(
      {
        version: 1,
        tasks: [
          taskSpec("t1", {
            alertIntervalSeconds,
            args: ["-e", "process.exit(1)"],
          }),
        ],
      },
      f.project,
      defaultSettings(),
    );
  f.store.importProject("p1", failing(300), true);
  const oldInstance = f.store.taskInstanceId("p1", "t1")!;
  let clock = 10_000_000;
  const sent: string[] = [];
  const notifier = new TelegramNotifier(
    f.store,
    async (_s, text) => {
      sent.push(text);
    },
    () => clock,
  );
  // First alert succeeds and establishes timing.
  const r1 = await startFailed(f);
  assert.equal(r1.alertIntervalSeconds, 300);
  await notifier.flush();
  assert.equal(sent.length, 1);
  assert.equal(f.store.lastAlertSentAt("p1", "t1", oldInstance), 10_000_000);

  // The next run is pending when the task is deleted; old timing must survive.
  const r2 = await startFailed(f);
  f.store.importProject("p1", [], true);
  assert.equal(f.store.lastAlertSentAt("p1", "t1", oldInstance), 10_000_000);

  // Same-id recreation is independent and sends immediately even while the old run is pending.
  f.store.importProject("p1", failing(300), true);
  const newInstance = f.store.taskInstanceId("p1", "t1")!;
  assert.notEqual(newInstance, oldInstance);
  assert.equal(f.store.lastAlertSentAt("p1", "t1", newInstance), null);
  const r3 = await startFailed(f);
  clock = 10_000_001;
  await notifier.flush();
  assert.equal(sent.length, 2);
  assert.equal(f.store.run(r2.id)?.alertStatus, "none");
  assert.equal(f.store.run(r3.id)?.alertStatus, "sent");
  assert.equal(f.store.lastAlertSentAt("p1", "t1", oldInstance), 10_000_000);
  assert.equal(f.store.lastAlertSentAt("p1", "t1", newInstance), 10_000_001);

  // Once the old incarnation has no unfinished/pending run, cleanup drops only its orphan row.
  f.scheduler.cleanup();
  assert.equal(f.store.lastAlertSentAt("p1", "t1", oldInstance), null);
  assert.equal(f.store.lastAlertSentAt("p1", "t1", newInstance), 10_000_001);
});

test("deleted old run sending after the interval writes only orphan timing, cleaned after finishing", async (t) => {
  const f = setup(t);
  f.store.importProject(
    "p1",
    parseTasks(
      { version: 1, tasks: [taskSpec("t1", { alertIntervalSeconds: 300 })] },
      f.project,
      defaultSettings(),
    ),
    true,
  );
  const oldInstance = f.store.taskInstanceId("p1", "t1")!;
  let clock = 20_000_000;
  f.store.recordAlertSent("p1", "t1", clock, oldInstance);
  f.store.saveRun(
    pendingRun("old-later", {
      taskId: "t1",
      taskInstanceId: oldInstance,
      alertIntervalSeconds: 300,
    }),
  );
  f.store.importProject("p1", [], true);
  assert.equal(f.store.lastAlertSentAt("p1", "t1", oldInstance), 20_000_000);

  f.store.importProject(
    "p1",
    parseTasks(
      { version: 1, tasks: [taskSpec("t1", { alertIntervalSeconds: 300 })] },
      f.project,
      defaultSettings(),
    ),
    true,
  );
  const newInstance = f.store.taskInstanceId("p1", "t1")!;
  f.store.saveRun(
    pendingRun("new-later", {
      taskId: "t1",
      taskInstanceId: newInstance,
      alertIntervalSeconds: 300,
    }),
  );
  const sent: string[] = [];
  const notifier = new TelegramNotifier(
    f.store,
    async (_s, text) => {
      sent.push(text);
    },
    () => clock,
  );
  clock = 20_300_001;
  await notifier.flush();
  assert.equal(sent.length, 2);
  assert.equal(f.store.run("old-later")?.alertStatus, "sent");
  assert.equal(f.store.run("new-later")?.alertStatus, "sent");
  assert.equal(f.store.lastAlertSentAt("p1", "t1", oldInstance), 20_300_001);
  assert.equal(f.store.lastAlertSentAt("p1", "t1", newInstance), 20_300_001);

  f.scheduler.cleanup();
  assert.equal(f.store.lastAlertSentAt("p1", "t1", oldInstance), null);
  assert.equal(f.store.lastAlertSentAt("p1", "t1", newInstance), 20_300_001);
});

test("real scheduler runs keep their startup interval after config changes, with strict boundaries", async (t) => {
  for (const [elapsed, shouldSend] of [
    [10_001, false],
    [300_000, false],
    [300_001, true],
  ] as const) {
    const f = setup(t);
    const failing = (alertIntervalSeconds: number) =>
      parseTasks(
        {
          version: 1,
          tasks: [
            taskSpec("t1", {
              alertIntervalSeconds,
              args: ["-e", "process.exit(1)"],
            }),
          ],
        },
        f.project,
        defaultSettings(),
      );
    f.store.importProject("p1", failing(300), true);
    const instance = f.store.taskInstanceId("p1", "t1")!;
    const run = await startFailed(f);
    assert.equal(run.alertIntervalSeconds, 300);
    assert.equal(run.taskInstanceId, instance);

    // The live definition becomes much shorter after startup; the run must not pick it up.
    f.store.importProject("p1", failing(10), true);
    let clock = 2_000_000;
    const sent: string[] = [];
    const notifier = new TelegramNotifier(
      f.store,
      async (_s, text) => {
        sent.push(text);
      },
      () => clock,
    );
    f.store.recordAlertSent("p1", "t1", clock);
    clock += elapsed;
    await notifier.flush();
    assert.equal(sent.length, shouldSend ? 1 : 0);
    assert.equal(f.store.run(run.id)?.alertStatus, shouldSend ? "sent" : "none");
    if (!shouldSend) assert.match(f.store.run(run.id)?.alertError ?? "", /300/);
  }
});

test("real scheduler runs keep their startup interval after task deletion, with strict boundaries", async (t) => {
  for (const [elapsed, shouldSend] of [
    [300_000, false],
    [300_001, true],
  ] as const) {
    const f = setup(t);
    f.store.importProject(
      "p1",
      parseTasks(
        {
          version: 1,
          tasks: [
            taskSpec("t1", {
              alertIntervalSeconds: 300,
              args: ["-e", "process.exit(1)"],
            }),
          ],
        },
        f.project,
        defaultSettings(),
      ),
      true,
    );
    const instance = f.store.taskInstanceId("p1", "t1")!;
    const base = 3_000_000;
    f.store.recordAlertSent("p1", "t1", base, instance);
    const run = await startFailed(f);
    assert.equal(run.alertIntervalSeconds, 300);

    // Deleting while the run is pending keeps its old-incarnation timing.
    f.store.importProject("p1", [], true);
    assert.equal(f.store.taskDefinition("p1", "t1"), null);
    assert.equal(f.store.run(run.id)?.taskInstanceId, instance);
    assert.equal(f.store.lastAlertSentAt("p1", "t1", instance), base);

    const clock = base + elapsed;
    const sent: string[] = [];
    const notifier = new TelegramNotifier(
      f.store,
      async (_s, text) => {
        sent.push(text);
      },
      () => clock,
    );
    await notifier.flush();
    assert.equal(sent.length, shouldSend ? 1 : 0);
    assert.equal(f.store.run(run.id)?.alertStatus, shouldSend ? "sent" : "none");
    assert.equal(
      f.store.lastAlertSentAt("p1", "t1", instance),
      shouldSend ? clock : base,
    );
    f.scheduler.cleanup();
    assert.equal(f.store.lastAlertSentAt("p1", "t1", instance), null);
  }
});

test("legacy runs without a snapshot fall back to the current definition and strict default boundary", async (t) => {
  const f = setup(t);
  f.store.importProject(
    "p1",
    parseTasks(
      { version: 1, tasks: [taskSpec("t1", { alertIntervalSeconds: 10 })] },
      f.project,
      defaultSettings(),
    ),
    true,
  );
  let clock = 4_000_000;
  const sent: string[] = [];
  const notifier = new TelegramNotifier(
    f.store,
    async (_s, text) => {
      sent.push(text);
    },
    () => clock,
  );
  f.store.recordAlertSent("p1", "t1", clock);
  // Historical run rows have neither alertIntervalSeconds nor taskInstanceId.
  f.store.saveRun(pendingRun("legacy-eq"));
  clock = 4_010_000;
  await notifier.flush();
  assert.equal(sent.length, 0);
  assert.equal(f.store.run("legacy-eq")?.alertStatus, "none");

  f.store.saveRun(pendingRun("legacy-gt"));
  clock = 4_010_001;
  await notifier.flush();
  assert.equal(sent.length, 1);
  assert.equal(f.store.run("legacy-gt")?.alertStatus, "sent");

  // A historical run for a task without an explicit interval uses the 3600s default.
  f.store.importProject(
    "p2",
    parseTasks({ version: 1, tasks: [taskSpec("legacy")] }, f.project, defaultSettings()),
    true,
  );
  let legacyClock = 5_000_000;
  const legacySent: string[] = [];
  const legacyNotifier = new TelegramNotifier(
    f.store,
    async (_s, text) => {
      legacySent.push(text);
    },
    () => legacyClock,
  );
  f.store.recordAlertSent("p2", "legacy", legacyClock);
  f.store.saveRun(pendingRun("legacy-default-eq", { projectId: "p2", taskId: "legacy" }));
  legacyClock = 5_000_000 + 3_600_000;
  await legacyNotifier.flush();
  assert.equal(legacySent.length, 0);
  assert.equal(f.store.run("legacy-default-eq")?.alertStatus, "none");
  f.store.saveRun(pendingRun("legacy-default-gt", { projectId: "p2", taskId: "legacy" }));
  legacyClock = 5_000_000 + 3_600_001;
  await legacyNotifier.flush();
  assert.equal(legacySent.length, 1);
  assert.equal(f.store.run("legacy-default-gt")?.alertStatus, "sent");
});
