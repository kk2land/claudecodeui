import assert from "node:assert/strict";
import fs from "node:fs";
import { afterEach, describe, test } from "node:test";
import type { TestContext } from "node:test";
import { TaskLedger } from "../server/task-ledger.js";
import type {
  WorkerTaskScope,
  WorkerTaskSubmitItem,
  WorkerTaskSummary,
} from "../shared/tasks.js";
import type { WorkerTaskGraphItem } from "../shared/contracts.js";
import { createService, temporaryRoot } from "./helpers.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0))
    fs.rmSync(root, { recursive: true, force: true });
});

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor<T>(
  read: () => T,
  accept: (value: T) => boolean,
  label: string,
  timeoutMs = 20000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = read();
    if (accept(value)) return value;
    if (Date.now() > deadline)
      throw new Error(`timed out waiting for ${label}: ${JSON.stringify(value)}`);
    await wait(25);
  }
}

function task(
  overrides: Partial<WorkerTaskSubmitItem> & { taskId: string },
): WorkerTaskSubmitItem {
  return {
    taskName: `task ${overrides.taskId}`,
    prompt: `do ${overrides.taskId}`,
    acceptance: `accept ${overrides.taskId}`,
    workspace: { mode: "existing" },
    writePaths: [],
    ...overrides,
  };
}

/** Drives one ledger task through a successful attempt without touching a real Worker. */
function runSuccess(
  ledger: TaskLedger,
  scope: WorkerTaskScope,
  taskId: string,
  runId: string,
  workerId: string,
): WorkerTaskSummary {
  const decision = ledger.launchDecision(scope, {
    taskId,
    inputVersion: `iv-${taskId}`,
  });
  assert.ok(decision.approved, `launch ${taskId} approved`);
  assert.equal(decision.action, "launch");
  const input = ledger.launchInput(scope, { taskId });
  assert.ok(input);
  ledger.associateRun(scope, {
    taskId,
    version: input.version,
    runId,
    workerId,
    inputVersion: `iv-${taskId}`,
  });
  ledger.finishRun(scope, {
    taskId,
    version: input.version,
    runId,
    outcome: "succeeded",
    conclusion: `${taskId} done`,
    verification: `${taskId} verified`,
    evidence: [`evidence/${taskId}.log`],
  });
  const detail = ledger.panelResult(scope, taskId);
  assert.ok(detail);
  return detail.summary;
}

function accept(
  ledger: TaskLedger,
  scope: WorkerTaskScope,
  taskId: string,
): void {
  const summary = ledger.panelResult(scope, taskId)?.summary;
  assert.ok(summary);
  ledger.update(scope, {
    taskId,
    version: summary.version,
    runId: summary.runId,
    action: "accept",
  });
}

function byTaskId(items: WorkerTaskGraphItem[], taskId: string) {
  return items.find((item) => item.taskId === taskId);
}

function scopeOf(item: WorkerTaskGraphItem): string {
  return `${item.parentSessionId}/${item.projectId}`;
}

describe("worker live task graph", () => {
  test("every open task and its recursive upstream crosses the panel page limit and plan ids without leaking unrelated plans", async (t: TestContext) => {
    const root = temporaryRoot("worker-live-graph-");
    roots.push(root);
    const { service } = createService(t, root);
    let clock = Date.now();
    const ledger = new TaskLedger(service.store, { now: () => clock++ });
    const scopeA: WorkerTaskScope = {
      parentSessionId: "parent-1",
      projectId: "project-1",
    };

    // Two accepted levels of prerequisites: U0 <- U, so recursion must go past one hop.
    ledger.submit(scopeA, {
      planId: "plan-upstream",
      tasks: [
        task({ taskId: "U0", taskName: "更早的已验收前置" }),
        task({ taskId: "U", dependsOn: ["U0"] }),
      ],
    });
    runSuccess(ledger, scopeA, "U0", "run-U0", "worker-U0");
    accept(ledger, scopeA, "U0");
    runSuccess(ledger, scopeA, "U", "run-U", "worker-U");
    accept(ledger, scopeA, "U");
    ledger.submit(scopeA, {
      planId: "plan-open",
      tasks: [task({ taskId: "R", dependsOn: ["U"] })],
    });
    runSuccess(ledger, scopeA, "R", "run-R", "worker-R");
    // Cross-plan dependency inside the same (parent session, project) scope.
    ledger.submit(scopeA, {
      planId: "plan-cross",
      tasks: [task({ taskId: "B1", dependsOn: ["R"] })],
    });
    // 30 waiting tasks so the panel's 25-row page cannot contain the whole graph.
    const bulk = Array.from({ length: 30 }, (_, index) => {
      const taskId = `P${String(index).padStart(2, "0")}`;
      return task({ taskId, dependsOn: ["R"] });
    });
    ledger.submit(scopeA, { planId: "plan-bulk", tasks: bulk });

    // An accepted plan with no open chain must stay out of the graph.
    ledger.submit(scopeA, {
      planId: "plan-old",
      tasks: [task({ taskId: "O" })],
    });
    runSuccess(ledger, scopeA, "O", "run-O", "worker-O");
    accept(ledger, scopeA, "O");

    // Same task id under two other scopes: one shares the parent session, one the project.
    const scopeB: WorkerTaskScope = {
      parentSessionId: "parent-1",
      projectId: "project-2",
    };
    const scopeC: WorkerTaskScope = {
      parentSessionId: "parent-2",
      projectId: "project-1",
    };
    ledger.submit(scopeB, {
      planId: "plan-b",
      tasks: [task({ taskId: "R", taskName: "R in project-2" })],
    });
    ledger.submit(scopeC, {
      planId: "plan-c",
      tasks: [task({ taskId: "R", taskName: "R in parent-2" })],
    });

    const page = service.taskPanel({
      parentSessionId: "parent-1",
      projectId: "project-1",
      limit: 25,
    });
    assert.equal(page.items.length, 25);

    const live = service.overview({
      parentSessionId: "parent-1",
      projectId: "project-1",
    });
    assert.ok(Array.isArray(live.liveTasks));
    const items = live.liveTasks!;
    const ids = items.map((item) => item.taskId);
    // 30 bulk rows + R + B1 are open; U and U0 are included only as accepted prerequisites.
    for (const row of bulk) assert.ok(ids.includes(row.taskId), row.taskId);
    assert.ok(ids.includes("R"));
    assert.ok(ids.includes("B1"));
    assert.ok(ids.includes("U"));
    assert.ok(ids.includes("U0"), "recursion reaches two upstream hops");
    assert.ok(!ids.includes("O"), "unrelated accepted plan stays out");
    assert.equal(items.length, 34);
    assert.ok(
      items.every((item) => scopeOf(item) === "parent-1/project-1"),
      "both scope filters are applied together",
    );
    // No prompt, plan text, report, or evidence leaves the ledger.
    for (const item of items) {
      const keys = Object.keys(item);
      assert.ok(!keys.includes("prompt"));
      assert.ok(!keys.includes("conclusion"));
      assert.ok(!keys.includes("finalText"));
      assert.ok(!keys.includes("evidence"));
    }

    const dependent = byTaskId(items, "B1");
    assert.ok(dependent);
    assert.deepEqual(dependent.dependsOn, ["R"]);
    assert.equal(dependent.status, "waiting");
    assert.equal(dependent.engine, null, "unassigned engine is null");
    assert.equal(dependent.runStatus, null, "unassigned run is null");
    assert.equal(dependent.startedAt, null);
    assert.equal(dependent.finishedAt, null);
    assert.equal(dependent.parentSessionId, "parent-1");
    assert.equal(dependent.projectId, "project-1");

    // The accepted prerequisite is a real upstream node, but the fake run has no store rows.
    const upstream = byTaskId(items, "U");
    assert.ok(upstream);
    assert.equal(upstream.status, "accepted");
    assert.equal(upstream.engine, null);
    assert.equal(upstream.runStatus, null);
    const oldest = byTaskId(items, "U0");
    assert.ok(oldest);
    assert.equal(oldest.status, "accepted");

    // Session scope still keeps project-2 out while project scope keeps parent-2 out.
    const bySession = service.overview({ parentSessionId: "parent-1" }).liveTasks!;
    assert.ok(bySession.some((item) => item.projectId === "project-2"));
    assert.ok(bySession.every((item) => item.parentSessionId === "parent-1"));
    assert.equal(
      bySession.filter((item) => item.projectId === "project-1").length,
      34,
    );
    const byProject = service.overview({ projectId: "project-1" }).liveTasks!;
    assert.ok(byProject.some((item) => item.parentSessionId === "parent-2"));
    assert.ok(byProject.every((item) => item.projectId === "project-1"));

    const global = service.overview().liveTasks!;
    assert.equal(
      global.filter((item) => item.taskId === "R").length,
      3,
      "same-named tasks stay distinct per scope",
    );
    assert.deepEqual(
      new Set(
        global
          .filter((item) => item.taskId === "R")
          .map((item) => scopeOf(item)),
      ),
      new Set(["parent-1/project-1", "parent-1/project-2", "parent-2/project-1"]),
    );
    assert.deepEqual(
      service.overview({ parentSessionId: "parent-empty" }).liveTasks,
      [],
    );
  });

  test("liveTasks reports the real engine, run status, and times of the task's workerId/runId, then null after evidence is cleared", async (t: TestContext) => {
    const root = temporaryRoot("worker-live-graph-run-");
    roots.push(root);
    const { service } = createService(t, root);
    assert.deepEqual(service.overview().liveTasks, []);

    await service.submitTasks("owner-1", {
      planId: "plan-live-run",
      tasks: [
        task({
          taskId: "live-1",
          taskName: "real run task",
          prompt: "do the live run",
        }),
      ],
    });
    const query = { projectId: "project-1", parentSessionId: "parent-1" };
    const summary = await waitFor(
      () => service.taskPanelResult(query, "live-1")?.summary ?? null,
      (value) => value?.status === "review",
      "live-1 to reach review",
    );
    assert.ok(summary);
    assert.ok(summary.workerId);
    assert.ok(summary.runId);
    const worker = service.store.worker(summary.workerId);
    const run = service.store.run(summary.runId);
    assert.ok(worker);
    assert.ok(run);
    assert.equal(run.workerId, worker.id);

    const item = service
      .overview(query)
      .liveTasks!.find((row) => row.taskId === "live-1");
    assert.ok(item);
    assert.equal(item.engine, worker.type);
    assert.equal(item.runStatus, run.status);
    assert.equal(item.startedAt, run.startedAt);
    assert.equal(item.finishedAt, run.finishedAt);
    assert.ok(item.startedAt, "a real run reports its start");
    assert.ok(item.finishedAt, "a real terminal run reports its finish");
    assert.equal(item.workerId, worker.id);
    assert.equal(item.runId, run.id);
    const stored = service.store.taskDatabase()
      .prepare(
        "SELECT updated_at FROM task_ledger_tasks WHERE parent_session_id=? AND project_id=? AND task_id=?",
      )
      .get("parent-1", "project-1", "live-1") as { updated_at: string };
    assert.equal(item.updatedAt, stored.updated_at);

    // Retention clearing the run and its worker leaves no evidence to claim.
    service.store.deleteRun(run);
    assert.equal(service.store.run(run.id), null);
    assert.equal(service.store.worker(worker.id), null);
    const cleared = service
      .overview(query)
      .liveTasks!.find((row) => row.taskId === "live-1");
    assert.ok(cleared);
    assert.equal(cleared.engine, null);
    assert.equal(cleared.runStatus, null);
    assert.equal(cleared.startedAt, null);
    assert.equal(cleared.finishedAt, null);
    // Identity stays visible even though its evidence is gone.
    assert.equal(cleared.workerId, worker.id);
    assert.equal(cleared.runId, run.id);
    assert.equal(cleared.status, "review");
  });

  test("hides a DSH-bound task but keeps a cleaned node, and joins only the task's own worker and run", async (t: TestContext) => {
    const root = temporaryRoot("worker-live-graph-evidence-");
    roots.push(root);
    const { service } = createService(t, root);
    let clock = Date.now();
    const ledger = new TaskLedger(service.store, { now: () => clock++ });
    const scope: WorkerTaskScope = {
      parentSessionId: "parent-1",
      projectId: "project-1",
    };
    const cases = [
      { taskId: "DSH", workerId: "worker-dsh", runId: "run-dsh" },
      { taskId: "GONE", workerId: "worker-gone", runId: "run-gone" },
      { taskId: "REAL", workerId: "worker-pi", runId: "run-pi" },
      { taskId: "OTHER", workerId: "worker-pi2", runId: "run-other" },
      { taskId: "CROSS", workerId: "worker-cross", runId: "run-cross" },
    ];
    ledger.submit(scope, {
      planId: "plan-evidence",
      tasks: cases.map(({ taskId }) => task({ taskId })),
    });
    for (const item of cases)
      runSuccess(ledger, scope, item.taskId, item.runId, item.workerId);

    const db = service.store.taskDatabase();
    const insertWorker = db.prepare(
      "INSERT INTO workers(id, owner_id, parent_session_id, project_id, body, cleaned_at) VALUES(?,?,?,?,?,NULL)",
    );
    const insertRun = db.prepare(
      "INSERT INTO runs(id, worker_id, status, body) VALUES(?,?,?,?)",
    );
    for (const [id, type, project] of [
      ["worker-dsh", "dsh", "project-1"],
      ["worker-pi", "pi", "project-1"],
      ["worker-pi2", "pi", "project-1"],
      ["worker-cross", "pi", "project-2"],
    ] as const)
      insertWorker.run(
        id,
        "owner-1",
        "parent-1",
        project,
        JSON.stringify({ id, type }),
      );
    const startedAt = "2026-01-01T00:00:00.000Z";
    const finishedAt = "2026-01-01T00:01:00.000Z";
    insertRun.run(
      "run-pi",
      "worker-pi",
      "completed",
      JSON.stringify({ id: "run-pi", workerId: "worker-pi", status: "completed", startedAt, finishedAt }),
    );
    // This run exists, but belongs to another worker, so it is not REAL/OTHER evidence.
    insertRun.run(
      "run-other",
      "worker-somebody-else",
      "completed",
      JSON.stringify({
        id: "run-other",
        workerId: "worker-somebody-else",
        status: "completed",
        startedAt: "2026-01-01T00:02:00.000Z",
        finishedAt: "2026-01-01T00:03:00.000Z",
      }),
    );
    // A real run of this task's workerId, but the worker itself lives in another project.
    insertRun.run(
      "run-cross",
      "worker-cross",
      "completed",
      JSON.stringify({
        id: "run-cross",
        workerId: "worker-cross",
        status: "completed",
        startedAt: "2026-01-01T00:04:00.000Z",
        finishedAt: "2026-01-01T00:05:00.000Z",
      }),
    );

    const items = service.overview(scope).liveTasks!;
    assert.ok(
      !items.some((item) => item.taskId === "DSH"),
      "a known DSH-bound task is hidden like every other DSH view",
    );

    const gone = byTaskId(items, "GONE");
    assert.ok(gone, "a cleaned worker still leaves its real ledger node");
    assert.equal(gone.engine, null);
    assert.equal(gone.runStatus, null);
    assert.equal(gone.startedAt, null);
    assert.equal(gone.finishedAt, null);

    const real = byTaskId(items, "REAL");
    assert.ok(real);
    assert.equal(real.engine, "pi");
    assert.equal(real.runStatus, "completed");
    assert.equal(real.startedAt, startedAt);
    assert.equal(real.finishedAt, finishedAt);

    const other = byTaskId(items, "OTHER");
    assert.ok(other);
    assert.equal(other.engine, "pi");
    assert.equal(other.runStatus, null, "another worker's run is not evidence");
    assert.equal(other.startedAt, null);
    assert.equal(other.finishedAt, null);

    const cross = byTaskId(items, "CROSS");
    assert.ok(cross);
    assert.equal(cross.workerId, "worker-cross");
    assert.equal(cross.runId, "run-cross");
    assert.equal(service.store.run("run-cross")?.status, "completed");
    assert.equal(cross.engine, null, "another project's worker is not evidence");
    assert.equal(cross.runStatus, null);
    assert.equal(cross.startedAt, null);
    assert.equal(cross.finishedAt, null);
  });

  test("liveTasks exposes the task row's updatedAt and refreshes it across handoff, rework, and acceptance", (t: TestContext) => {
    const root = temporaryRoot("worker-live-graph-updated-");
    roots.push(root);
    const { service } = createService(t, root);
    let clock = Date.now();
    const ledger = new TaskLedger(service.store, { now: () => clock++ });
    const scope: WorkerTaskScope = {
      parentSessionId: "parent-1",
      projectId: "project-1",
    };
    ledger.submit(scope, {
      planId: "plan-updated",
      tasks: [task({ taskId: "HAND" })],
    });
    runSuccess(ledger, scope, "HAND", "run-hand", "worker-hand");

    const read = () =>
      service.overview(scope).liveTasks!.find((item) => item.taskId === "HAND");
    const row = () =>
      service.store.taskDatabase()
        .prepare(
          "SELECT updated_at FROM task_ledger_tasks WHERE parent_session_id=? AND project_id=? AND task_id=?",
        )
        .get(scope.parentSessionId, scope.projectId, "HAND") as {
        updated_at: string;
      };

    const first = read();
    assert.ok(first);
    assert.equal(first.status, "review");
    assert.equal(first.updatedAt, row().updated_at);
    assert.equal(
      read()?.updatedAt,
      first.updatedAt,
      "an unchanged overview keeps the same marker",
    );

    ledger.update(scope, {
      taskId: "HAND",
      version: first.version,
      runId: first.runId,
      action: "handoff",
      notes: "handed off without a new version",
    });
    const handed = read();
    assert.ok(handed);
    assert.equal(handed.version, first.version, "handoff keeps the version");
    assert.equal(handed.status, "review");
    assert.notEqual(handed.updatedAt, first.updatedAt);
    assert.ok(handed.updatedAt! > first.updatedAt!);
    assert.equal(handed.updatedAt, row().updated_at);

    ledger.update(scope, {
      taskId: "HAND",
      version: handed.version,
      runId: handed.runId,
      action: "rework",
      notes: "needs another pass",
    });
    const reworked = read();
    assert.ok(reworked);
    assert.equal(reworked.version, handed.version + 1);
    assert.equal(reworked.status, "ready");
    assert.ok(reworked.updatedAt! > handed.updatedAt!);
    assert.equal(reworked.updatedAt, row().updated_at);

    runSuccess(ledger, scope, "HAND", "run-hand-2", "worker-hand-2");
    accept(ledger, scope, "HAND");
    assert.equal(read(), undefined, "an accepted task leaves the live graph");
  });
});
