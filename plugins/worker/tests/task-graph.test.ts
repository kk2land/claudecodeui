import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { afterEach, describe, test } from "node:test";
import {
  agyAcpFixture,
  agyFixture,
  codexFixture,
  codexMagpieFixture,
  createService,
  guardianSource,
  owner,
  piFixture,
  startInput,
  temporaryRoot,
  tsxLoader,
} from "./helpers.js";
import type { TestContext } from "node:test";
import { WorkerService } from "../server/service.js";
import type {
  WorkerOwner,
  WorkerNotification,
  WorkerRecord,
  WorkerRun,
  WorkerSettingsInput,
  WorkerTaskPanelQuery,
  WorkerTaskSubmitItem,
} from "../shared/contracts.js";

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

function panelQuery(parentSessionId = "parent-1"): WorkerTaskPanelQuery {
  return { projectId: "project-1", parentSessionId, limit: 100 };
}

function taskItem(
  service: WorkerService,
  parentSessionId: string,
  taskId: string,
  overrides: Partial<WorkerTaskSubmitItem> = {},
): WorkerTaskSubmitItem {
  return {
    taskId,
    taskName: `task ${taskId}`,
    prompt: `finish ${taskId}`,
    acceptance: `${taskId} is verified`,
    dependsOn: [],
    workspace: { mode: "existing" },
    writePaths: [],
    ...overrides,
  };
}

function detail(service: WorkerService, parentSessionId: string, taskId: string) {
  return service.taskPanelResult(panelQuery(parentSessionId), taskId);
}

async function waitTaskStatus(
  service: WorkerService,
  parentSessionId: string,
  taskId: string,
  statuses: string[],
  timeoutMs = 20000,
) {
  return waitFor(
    () => detail(service, parentSessionId, taskId).summary,
    (summary) => statuses.includes(summary.status),
    `${taskId} to reach ${statuses.join("/")}`,
    timeoutMs,
  );
}

function runsOf(service: WorkerService, workerId: string) {
  return service.store.runs(workerId).sort((a, b) => a.id.localeCompare(b.id));
}

function promptText(service: WorkerService, data: string, workerId: string, runId: string) {
  return fs.readFileSync(
    path.join(data, "logs", workerId, runId, "prompt.md"),
    "utf8",
  );
}

function setConcurrency(service: WorkerService, concurrency: number) {
  const current = service.settings();
  service.updateSettings({
    ...current,
    configs: current.configs.map((config) => ({ ...config, concurrency })),
  } as WorkerSettingsInput);
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function initRepo(root: string): string {
  git(root, "init");
  git(root, "config", "user.email", "fixture@example.com");
  git(root, "config", "user.name", "Fixture");
  fs.writeFileSync(path.join(root, "README.md"), "base\n");
  fs.mkdirSync(path.join(root, "sub"), { recursive: true });
  fs.writeFileSync(path.join(root, "sub/file.txt"), "base\n");
  git(root, "add", "-A");
  git(root, "commit", "-m", "base");
  return git(root, "rev-parse", "HEAD");
}

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function root(prefix: string): string {
  const value = temporaryRoot(prefix);
  roots.push(value);
  return value;
}

// A restart instance sees the same database through its own process. Reuse the real engine
// fixtures: a Pi fixture standing in for AGY/Codex writes the CLI's `-p`/`--version` arguments
// back into the repository root when quota or catalog probes run.
function reopenService(data: string, env: NodeJS.ProcessEnv): WorkerService {
  return new WorkerService({
    dataDirectory: data,
    environment: env,
    executablePaths: {
      pi: piFixture,
      codex: codexFixture,
      agy: agyFixture,
      "agy-acp": agyAcpFixture,
      "codex-magpie": codexMagpieFixture,
    },
    guardianCommand: [process.execPath, "--import", tsxLoader, guardianSource],
  });
}

describe("worker task panel", () => {
  test("global, project, and session scopes share one SQL ledger and keep versioned reasons", async (t: TestContext) => {
    const { service, project, data, env } = createService(t, root("worker-task-panel-"));
    initRepo(project);
    const second = path.join(path.dirname(project), "second-project");
    fs.mkdirSync(second, { recursive: true });

    await service.submitTasks("owner-1", {
      planId: "plan-panel",
      tasks: [
        taskItem(service, "parent-1", "W", { writePaths: ["src/panel"], prompt: "write W" }),
        taskItem(service, "parent-1", "D", {
          dependsOn: ["W"],
          workspace: { mode: "existing", cwd: path.join(project, "sub") },
        }),
      ],
    });
    const done = await waitTaskStatus(service, "parent-1", "W", ["review"]);
    service.updateTask("owner-1", {
      taskId: "W",
      version: done.version,
      runId: done.runId,
      action: "accept",
    });
    // A write dependency without handoff artifacts keeps D ready with a durable reason.
    const waiting = await waitFor(
      () => service.taskPanelResult(panelQuery("parent-1"), "D"),
      (value) => /TASK_HANDOFF_MISSING/.test(value.task.runtimeReason ?? value.task.reason ?? ""),
      "D waiting for handoff",
    );
    assert.equal(waiting.summary.status, "ready");

    const secondOwner: WorkerOwner = {
      ...owner(second),
      id: "owner-2",
      parentSessionId: "parent-2",
      projectId: "project-2",
    };
    service.registerOwner(secondOwner, "owner-token-2");
    await service.submitTasks("owner-2", {
      planId: "plan-panel-2",
      tasks: [taskItem(service, "parent-2", "O")],
    });
    await waitFor(
      () => service.taskPanelResult({ projectId: "project-2", parentSessionId: "parent-2", limit: 100 }, "O"),
      (value) => value.summary.status === "review",
      "second project task review",
    );

    const global = service.taskPanel({ limit: 100 });
    assert.ok(global.items.some((item) => item.parentSessionId === "parent-1"));
    assert.ok(global.items.some((item) => item.parentSessionId === "parent-2"));
    const byProject = service.taskPanel({ projectId: "project-1", limit: 100 });
    assert.ok(byProject.items.every((item) => item.projectId === "project-1"));
    assert.ok(byProject.items.some((item) => item.taskId === "D"));
    const bySession = service.taskPanel(panelQuery("parent-1"));
    assert.ok(bySession.items.every((item) => item.parentSessionId === "parent-1"));
    assert.ok(!bySession.items.some((item) => item.taskId === "O"));
    assert.throws(
      () => service.taskPanelResult({ projectId: "project-1", limit: 100 }, "D"),
      /详情/,
    );

    // A fresh instance over the same database sees the same SQL reason after a restart.
    const reopened = reopenService(data, env);
    try {
      const row = reopened
        .taskPanel({ parentSessionId: "parent-1", limit: 100 })
        .items.find((item) => item.taskId === "D");
      assert.match((row?.runtimeReason ?? row?.reason) ?? "", /TASK_HANDOFF_MISSING/);
    } finally {
      reopened.close();
    }
  });
});

describe("worker task update acknowledgement", () => {
  test("acks only the matching terminal event after a successful CAS", async (t: TestContext) => {
    const { service, project } = createService(t, root("worker-task-ack-"));
    initRepo(project);
    await service.submitTasks("owner-1", {
      planId: "ack",
      tasks: [
        taskItem(service, "parent-1", "A"),
        taskItem(service, "parent-1", "B"),
      ],
    });
    const a = await waitTaskStatus(service, "parent-1", "A", ["review"]);
    const b = await waitTaskStatus(service, "parent-1", "B", ["review"]);
    const terminal = service
      .notifications("owner-1")
      .filter((item) => item.status !== "running");
    const aEvent = terminal.find((item) => item.taskId === "A");
    const bEvent = terminal.find((item) => item.taskId === "B");
    assert.ok(aEvent);
    assert.ok(bEvent);

    const clone = (
      id: string,
      overrides: Partial<WorkerNotification>,
    ): WorkerNotification => ({
      ...aEvent,
      id,
      delivery: "pending",
      batchId: null,
      ...overrides,
    });
    const stale = clone("event-stale", { runId: "run-old" });
    const soft = clone("event-soft", { status: "running" });
    const foreign = clone("event-foreign", {
      ownerId: "owner-2",
      workerId: "worker-other",
    });
    service.store.saveNotification(stale);
    service.store.saveNotification(soft);
    service.store.saveNotification(foreign);

    const handoff = (eventId: string) =>
      service.updateTask("owner-1", {
        taskId: "A",
        version: a.version,
        runId: a.runId,
        action: "handoff",
        eventId,
      });

    assert.equal(handoff(bEvent.id).ack?.acknowledged, false);
    assert.equal(service.store.notification(bEvent.id)?.delivery, "pending");
    assert.equal(handoff(stale.id).ack?.acknowledged, false);
    assert.equal(service.store.notification(stale.id)?.delivery, "pending");
    assert.equal(handoff(soft.id).ack?.acknowledged, false);
    assert.equal(service.store.notification(soft.id)?.delivery, "pending");
    assert.equal(handoff(foreign.id).ack?.acknowledged, false);
    assert.equal(service.store.notification(foreign.id)?.delivery, "pending");

    // Standalone ack is unchanged: it settles delivery without deciding the task.
    assert.deepEqual(service.ack("owner-1", [soft.id]), { acknowledged: 1 });
    assert.equal(service.store.notification(soft.id)?.delivery, "delivered");

    // The default update receipt is unchanged; a matching event still acknowledges without a view.
    const plain = service.updateTask("owner-1", {
      taskId: "A",
      version: a.version,
      runId: a.runId,
      action: "handoff",
    });
    assert.equal(plain.ack, undefined);
    assert.equal(plain.task.status, "review");
    assert.ok(plain.attempt);
    const handoffAck = service.updateTask("owner-1", {
      taskId: "A",
      version: a.version,
      runId: a.runId,
      action: "handoff",
      eventId: aEvent.id,
    });
    assert.equal(handoffAck.ack?.acknowledged, true);
    assert.equal(service.store.notification(aEvent.id)?.delivery, "delivered");

    const accepted = service.updateTask("owner-1", {
      taskId: "A",
      version: a.version,
      runId: a.runId,
      action: "accept",
      view: "compact",
      eventId: aEvent.id,
    });
    assert.equal(accepted.ack?.acknowledged, true);
    assert.equal(accepted.taskId, "A");
    assert.equal(accepted.version, a.version);
    assert.equal(accepted.status, "accepted");
    assert.equal(accepted.runId, a.runId);
    assert.equal(accepted.workerId, a.workerId);
    assert.ok(!("attempt" in accepted));
    assert.ok(!("excerpt" in accepted));
    assert.equal(service.store.notification(aEvent.id)?.delivery, "delivered");

    // A failed CAS never reaches the ack step.
    const late = clone("event-late", {});
    service.store.saveNotification(late);
    assert.throws(() =>
      service.updateTask("owner-1", {
        taskId: "A",
        version: a.version + 1,
        runId: a.runId,
        action: "accept",
        eventId: late.id,
      }),
    );
    assert.equal(service.store.notification(late.id)?.delivery, "pending");
    assert.equal(service.store.notification(bEvent.id)?.delivery, "pending");
    assert.equal(
      service.taskPanelResult(panelQuery("parent-1"), "B").summary.version,
      b.version,
    );

    // A compact receipt after rework describes the exact post-CAS version, not the old attempt.
    const reworked = service.updateTask("owner-1", {
      taskId: "B",
      version: b.version,
      runId: b.runId,
      action: "rework",
      notes: "redo",
      view: "compact",
      eventId: bEvent.id,
    });
    assert.equal(reworked.taskId, "B");
    assert.equal(reworked.version, b.version + 1);
    assert.equal(reworked.status, "ready");
    assert.equal(reworked.runId, null);
    assert.equal(reworked.workerId, null);
    assert.equal(reworked.ack?.acknowledged, true);
    assert.ok(!("attempt" in reworked));
    assert.ok(!("excerpt" in reworked));
    assert.equal(service.store.notification(bEvent.id)?.delivery, "delivered");
    await waitTaskStatus(service, "parent-1", "B", ["review"]);
  });
});

describe("worker task graph", () => {
  test("accepting a dependency starts the downstream task with the upstream report", async (t: TestContext) => {
    const { service, data } = createService(t, root("worker-task-chain-"));
    const submitted = await service.submitTasks("owner-1", {
      planId: "plan-chain",
      tasks: [
        taskItem(service, "parent-1", "A", { taskName: "上游任务" }),
        taskItem(service, "parent-1", "B", {
          taskName: "下游任务",
          dependsOn: ["A"],
        }),
      ],
    });
    assert.equal(submitted.tasks.length, 2);
    const first = await waitTaskStatus(service, "parent-1", "A", ["review"]);
    assert.equal(detail(service, "parent-1", "B").summary.status, "waiting");
    assert.equal(detail(service, "parent-1", "B").task.workerId, null);

    service.updateTask("owner-1", {
      taskId: "A",
      version: first.version,
      runId: first.runId,
      action: "accept",
      notes: "报告符合验收",
    });
    const second = await waitTaskStatus(service, "parent-1", "B", ["review"]);
    const bDetail = detail(service, "parent-1", "B");
    assert.equal(bDetail.task.dependsOn.length, 1);
    assert.equal(bDetail.summary.workerId, second.workerId);
    assert.ok(bDetail.task.runId);
    const prompt = promptText(service, data, second.workerId!, bDetail.task.runId!);
    // Read-only upstreams hand off their accepted report as the downstream input.
    assert.match(prompt, /pi answer/);
    assert.match(prompt, /报告符合验收/);
    assert.equal(runsOf(service, first.workerId!).length, 1);
  });

  test("a write dependency without handoff artifacts keeps the downstream waiting, durably", async (t: TestContext) => {
    const { service, data, project, env } = createService(t, root("worker-task-pending-"));
    await service.submitTasks("owner-1", {
      planId: "plan-writes",
      tasks: [
        taskItem(service, "parent-1", "W", { writePaths: ["src"] }),
        taskItem(service, "parent-1", "D", { dependsOn: ["W"] }),
      ],
    });
    const reviewed = await waitTaskStatus(service, "parent-1", "W", ["review"]);
    service.updateTask("owner-1", {
      taskId: "W",
      version: reviewed.version,
      runId: reviewed.runId,
      action: "accept",
    });
    const waiting = await waitFor(
      () => detail(service, "parent-1", "D").summary,
      (summary) => summary.runId === null && /TASK_HANDOFF_MISSING/.test(summary.reason ?? ""),
      "downstream to wait for handoff artifacts",
    );
    assert.match(waiting.reason ?? "", /等待 W 交接产物/);

    // A fresh process (same data directory) must report the same durable reason, not lose it.
    const reopened = reopenService(data, env);
    try {
      reopened.registerOwner(owner(project), "owner-token-2");
      const after = reopened.taskSnapshot("owner-1", { limit: 100 }).items.find(
        (item) => item.taskId === "D",
      );
      assert.ok(after);
      assert.match(after.reason ?? "", /TASK_HANDOFF_MISSING/);
      assert.equal(after.runId, null);
    } finally {
      await reopened.close();
    }
  });

  test("overlapping write paths are serialized across parent sessions", async (t: TestContext) => {
    const { service, env, project } = createService(t, root("worker-task-paths-"));
    setConcurrency(service, 4);
    const release = path.join(project, "release");
    env.TEST_SCENARIO = "hold";
    env.TEST_RELEASE_FILE = release;
    const secondOwner: WorkerOwner = {
      ...owner(project),
      id: "owner-2",
      parentSessionId: "parent-2",
    };
    service.registerOwner(secondOwner, "owner-token-2");

    await service.submitTasks("owner-1", {
      planId: "plan-paths",
      tasks: [taskItem(service, "parent-1", "P1", { writePaths: ["src/app"] })],
    });
    await service.submitTasks("owner-2", {
      planId: "plan-paths",
      tasks: [taskItem(service, "parent-2", "P2", { writePaths: ["src/app/sub"] })],
    });
    const first = await waitFor(
      () => detail(service, "parent-1", "P1").summary,
      (summary) => summary.status === "running" && summary.runId !== null,
      "first task running",
    );
    // The ledger row reaches `running` at admission; wait for the physical run so the occupancy
    // assertions below cannot read a still-unstarted process on a busy machine.
    await waitFor(
      () => service.store.run(first.runId!)?.status,
      (status) => status === "starting" || status === "running",
      "first run started",
    );
    await waitFor(
      () => detail(service, "parent-2", "P2").summary,
      (summary) => summary.status === "running" && summary.runId !== null,
      "second task admitted",
    );
    // The second admission must not have begun: the first run still holds the write scope.
    const queued = await waitFor(
      () => {
        const summary = detail(service, "parent-2", "P2").summary;
        return summary.runId ? service.store.run(summary.runId) : null;
      },
      (run) => run?.status === "queued",
      "second run queued behind the write scope",
    );
    assert.equal(queued?.startedAt, null);
    assert.ok(["starting", "running"].includes(service.store.run(first.runId!)?.status ?? ""));

    // An unconfirmed stop keeps occupying the same paths.
    const held = service.store.run(first.runId!);
    assert.ok(held);
    held.status = "unknown";
    held.finishedAt = new Date().toISOString();
    service.store.saveRun(held);
    await wait(300);
    const stillQueued = service.store.run(queued!.id);
    assert.equal(stillQueued?.status, "queued");

    fs.writeFileSync(release, "go");
    await waitFor(
      () => detail(service, "parent-2", "P2").summary,
      (summary) => summary.status === "review",
      "second task eventually runs",
    );
  });

  test("handoff appends artifacts to the same version without cancelling the run", async (t: TestContext) => {
    const { service, env, project } = createService(t, root("worker-task-handoff-"));
    const release = path.join(project, "release");
    env.TEST_SCENARIO = "hold";
    env.TEST_RELEASE_FILE = release;
    await service.submitTasks("owner-1", {
      planId: "plan-handoff",
      tasks: [taskItem(service, "parent-1", "H")],
    });
    const running = await waitFor(
      () => detail(service, "parent-1", "H"),
      (value) => value.summary.status === "running" && value.summary.runId !== null,
      "task running",
    );
    await waitFor(
      () => service.store.run(running.summary.runId!)?.status,
      (status) => status === "running",
      "run to start",
    );
    const updated = service.updateTask("owner-1", {
      taskId: "H",
      version: running.summary.version,
      runId: running.summary.runId,
      action: "handoff",
      notes: "补交证据",
      artifacts: [{ path: "README.md", commit: "deadbeef" }],
    });
    assert.equal(updated.task.status, "running");
    assert.equal(updated.task.version, 1);
    assert.equal(updated.task.runId, running.summary.runId);
    assert.equal(service.store.run(running.summary.runId!)?.status, "running");

    fs.writeFileSync(release, "go");
    await waitFor(
      () => detail(service, "parent-1", "H").summary,
      (summary) => summary.status === "review",
      "handed-off task reviewed",
    );
    const final = detail(service, "parent-1", "H");
    assert.equal(final.task.version, 1);
    assert.equal(final.attempts.length, 1);
    assert.equal(final.attempts[0]?.artifacts.length, 1);
    assert.match(final.task.conclusion ?? "", /pi answer/);
  });

  test("rework starts the next version and keeps the previous attempt report", async (t: TestContext) => {
    const { service, data } = createService(t, root("worker-task-rework-"));
    await service.submitTasks("owner-1", {
      planId: "plan-rework",
      tasks: [taskItem(service, "parent-1", "R")],
    });
    const first = await waitTaskStatus(service, "parent-1", "R", ["review"]);
    service.updateTask("owner-1", {
      taskId: "R",
      version: first.version,
      runId: first.runId,
      action: "rework",
      notes: "补上边界用例",
    });
    const second = await waitFor(
      () => detail(service, "parent-1", "R"),
      (value) => value.summary.status === "review" && value.task.version === 2,
      "reworked version reviewed",
    );
    assert.equal(second.attempts.length, 2);
    const previous = second.attempts.find((attempt) => attempt.version === 1);
    assert.ok(previous);
    // A rework supersedes the old attempt, but its raw report stays attached for review.
    assert.equal(previous.status, "stale");
    assert.match(previous.finalText ?? "", /pi answer/);
    assert.match(previous.conclusion ?? "", /pi answer/);
    const prompt = promptText(service, data, second.task.workerId!, second.task.runId!);
    assert.match(prompt, /补上边界用例/);
    assert.equal(runsOf(service, second.task.workerId!).length, 1);
  });

  test("a dirty verification target runs independently instead of borrowing the clean HEAD", async (t: TestContext) => {
    const { service, project } = createService(t, root("worker-task-dirty-"));
    initRepo(project);
    fs.writeFileSync(path.join(project, "sub/file.txt"), "dirty\n");
    await service.submitTasks("owner-1", {
      planId: "plan-dirty",
      tasks: [
        taskItem(service, "parent-1", "S", {
          workspace: { mode: "existing", cwd: path.join(project, "sub") },
          verificationKey: "dirty-input",
        }),
        taskItem(service, "parent-1", "S2", {
          workspace: { mode: "existing", cwd: path.join(project, "sub") },
          verificationKey: "dirty-input",
        }),
      ],
    });
    // Both dirty tasks of the same key still execute; neither may claim the trusted HEAD.
    const reviewed = await waitTaskStatus(service, "parent-1", "S", ["review"]);
    const second = await waitTaskStatus(service, "parent-1", "S2", ["review"]);
    assert.equal(detail(service, "parent-1", "S").task.inputVersion, null);
    assert.equal(detail(service, "parent-1", "S2").task.inputVersion, null);
    assert.notEqual(reviewed.runId, second.runId);
    assert.equal(service.store.run(reviewed.runId!)?.status, "completed");
    assert.equal(service.store.run(second.runId!)?.status, "completed");
  });

  test("a trusted input that turns dirty before launch is cancelled instead of spent", async (t: TestContext) => {
    const { service, project, env } = createService(t, root("worker-task-changed-"));
    initRepo(project);
    const release = path.join(path.dirname(project), "release");
    env.TEST_SCENARIO = "hold";
    env.TEST_RELEASE_FILE = release;
    const settings = service.settings();
    service.updateSettings({
      ...settings,
      configs: settings.configs.map((config) => ({ ...config, concurrency: 1 })),
    });
    // A trusted task is admitted, then a holder keeps the concurrency bucket busy so the task
    // stays queued while the checkout changes underneath it.
    const holder = await service.start(
      "owner-1",
      startInput({ workspace: { mode: "existing" } }),
    );
    await waitFor(
      () => service.store.run(holder.run.id)?.status,
      (status) => status === "running",
      "holder running",
    );
    await service.submitTasks("owner-1", {
      planId: "plan-changed",
      tasks: [taskItem(service, "parent-1", "C", { verificationKey: "trusted" })],
    });
    const queued = await waitFor(
      () => detail(service, "parent-1", "C").summary,
      (summary) =>
        summary.runId !== null && service.store.run(summary.runId)?.status === "queued",
      "trusted task queued",
    );
    fs.writeFileSync(path.join(project, "README.md"), "changed\n");
    fs.writeFileSync(release, "go");
    await waitFor(
      () => service.store.run(holder.run.id)?.status,
      (status) => status === "completed",
      "holder finished",
    );
    const cancelled = await waitFor(
      () => detail(service, "parent-1", "C"),
      (value) => value.summary.status === "review",
      "changed input recorded for review",
    );
    assert.match(cancelled.summary.reason ?? "", /TASK_INPUT_CHANGED/);
    assert.equal(service.store.run(queued.runId!)?.status, "cancelled");
  });

  test("a restart marks an interrupted task attempt reviewable while its unknown run keeps the paths", async (t: TestContext) => {
    const { service, data, project, env } = createService(t, root("worker-task-restart-"));
    const release = path.join(project, "release");
    env.TEST_SCENARIO = "hold";
    env.TEST_RELEASE_FILE = release;
    await service.submitTasks("owner-1", {
      planId: "plan-restart",
      tasks: [taskItem(service, "parent-1", "R1", { writePaths: ["src"] })],
    });
    const running = await waitFor(
      () => detail(service, "parent-1", "R1").summary,
      (summary) => summary.status === "running" && summary.runId !== null,
      "task run admitted",
    );
    await waitFor(
      () => service.store.run(running.runId!)?.status,
      (status) => status === "running",
      "task run started",
    );

    const reopened = reopenService(data, env);
    try {
      reopened.recoverFromDisk();
      const interrupted = detail(service, "parent-1", "R1");
      assert.equal(interrupted.summary.status, "review");
      assert.match(interrupted.summary.reason ?? "", /RESTART_UNKNOWN/);
      assert.equal(service.store.run(running.runId!)?.status, "unknown");

      const secondOwner: WorkerOwner = {
        ...owner(project),
        id: "owner-2",
        parentSessionId: "parent-2",
      };
      reopened.registerOwner(secondOwner, "owner-token-2");
      await reopened.submitTasks("owner-2", {
        planId: "plan-restart",
        tasks: [taskItem(reopened, "parent-2", "R2", { writePaths: ["src"] })],
      });
      await wait(400);
      const blocked = reopened.taskPanelResult(panelQuery("parent-2"), "R2").summary;
      assert.ok(blocked.runId);
      assert.equal(reopened.store.run(blocked.runId!)?.status, "queued");

      // Releasing the original process does not retract the unknown occupancy on its own.
      fs.writeFileSync(release, "go");
      assert.equal(reopened.store.run(blocked.runId!)?.status, "queued");
    } finally {
      await reopened.close();
    }
  });

  test("a placeholder admitted before a crash is resolved to its real checkout before launch", async (t: TestContext) => {
    const { service, project, env } = createService(t, root("worker-task-repair-"));
    const release = path.join(project, "release");
    env.TEST_SCENARIO = "hold";
    env.TEST_RELEASE_FILE = release;
    const sub = path.join(project, "sub");
    fs.mkdirSync(sub, { recursive: true });
    service.updateSettings({
      ...service.settings(),
      configs: service.settings().configs.map((config) => ({ ...config, concurrency: 1 })),
    });
    const holder = await service.start("owner-1", startInput());
    await waitFor(
      () => service.store.run(holder.run.id)?.status,
      (status) => status === "running",
      "holder running",
    );
    await service.submitTasks("owner-1", {
      planId: "plan-repair",
      tasks: [
        taskItem(service, "parent-1", "R", {
          workspace: { mode: "existing", cwd: sub },
          writePaths: ["result.txt"],
        }),
      ],
    });
    const queued = await waitFor(
      () => detail(service, "parent-1", "R").summary,
      (summary) => summary.runId !== null && service.store.run(summary.runId)?.status === "queued",
      "task queued",
    );
    // Simulate the crash window: the row exists, but the workspace placeholder still points at
    // the project root as if `workspace.resolve` never finished.
    const placeholder = service.store.worker(queued.workerId!);
    assert.ok(placeholder);
    service.store.replaceWorkspace(placeholder.id, {
      mode: "existing",
      path: project,
    });
    fs.writeFileSync(release, "go");
    await waitFor(
      () => service.store.run(holder.run.id)?.status,
      (status) => status === "completed",
      "holder finished",
    );
    await waitFor(
      () => detail(service, "parent-1", "R").summary,
      (summary) => summary.status === "review",
      "repaired task ran",
    );
    assert.equal(
      fs.realpathSync(service.store.worker(queued.workerId!)?.cwd ?? ""),
      fs.realpathSync(sub),
    );
  });

  test("a queued task run survives a restart with its role prompt and workspace", async (t: TestContext) => {
    const { service, data, project, env } = createService(t, root("worker-task-queued-"));
    const release = path.join(project, "release");
    env.TEST_SCENARIO = "hold";
    env.TEST_RELEASE_FILE = release;
    const secondOwner: WorkerOwner = {
      ...owner(project),
      id: "owner-2",
      parentSessionId: "parent-2",
    };
    service.registerOwner(secondOwner, "owner-token-2");
    await service.submitTasks("owner-1", {
      planId: "plan-queued",
      tasks: [taskItem(service, "parent-1", "Q1", { writePaths: ["src"] })],
    });
    await waitFor(
      () => detail(service, "parent-1", "Q1").summary,
      (summary) => summary.runId !== null,
      "blocking task admitted",
    );
    await service.submitTasks("owner-2", {
      planId: "plan-queued",
      tasks: [
        taskItem(service, "parent-2", "Q2", {
          taskRole: "development",
          writePaths: ["src"],
        }),
      ],
    });
    const queued = await waitFor(
      () => detail(service, "parent-2", "Q2").summary,
      (summary) =>
        summary.runId !== null && service.store.run(summary.runId)?.status === "queued",
      "second task queued",
    );
    assert.equal(service.store.run(queued.runId!)?.startedAt, null);
    const queuedWorker = service.store.worker(queued.workerId!);
    assert.ok(queuedWorker);
    // The restart process regains the owner on registration; pausing/unpausing re-runs dispatch
    // with an empty in-memory prompt cache once the blocking run settles.

    const reopened = reopenService(data, env);
    try {
      reopened.recoverFromDisk();
      reopened.registerOwner(secondOwner, "owner-token-3");
      const recoveredRun = reopened.store.run(queued.runId!);
      assert.equal(recoveredRun?.status, "queued");
      assert.equal(reopened.store.worker(queued.workerId!)?.taskRole, "development");

      fs.writeFileSync(release, "go");
      await reopened.setOwnerPaused("owner-2", false);
      await waitFor(
        () => reopened.taskPanelResult(panelQuery("parent-2"), "Q2").summary,
        (summary) => summary.status === "review",
        "queued task launches after restart",
      );
      const prompt = promptText(service, data, queued.workerId!, queued.runId!);
      assert.match(prompt, /开发/);
      assert.match(prompt, /finish Q2/);
    } finally {
      await reopened.close();
    }
  });

  test("only one task per trusted verification input runs at a time", async (t: TestContext) => {
    const { service, project, env } = createService(t, root("worker-task-verify-"));
    initRepo(project);
    const release = path.join(path.dirname(project), "release");
    env.TEST_SCENARIO = "hold";
    env.TEST_RELEASE_FILE = release;
    await service.submitTasks("owner-1", {
      planId: "plan-verify",
      tasks: [
        taskItem(service, "parent-1", "V1", { verificationKey: "shared" }),
        taskItem(service, "parent-1", "V2", { verificationKey: "shared" }),
      ],
    });
    const first = await waitFor(
      () => detail(service, "parent-1", "V1").summary,
      (summary) => summary.runId !== null,
      "first verification owner admitted",
    );
    await waitFor(
      () => service.store.run(first.runId!)?.status,
      (status) => status === "running",
      "first verification owner running",
    );
    const blocked = await waitFor(
      () => detail(service, "parent-1", "V2").summary,
      (summary) => /OWNER_PENDING/.test(summary.reason ?? ""),
      "second verification owner waits",
    );
    assert.equal(blocked.runId, null);

    fs.writeFileSync(release, "go");
    const reviewed = await waitTaskStatus(service, "parent-1", "V1", ["review"]);
    service.updateTask("owner-1", {
      taskId: "V1",
      version: reviewed.version,
      runId: reviewed.runId,
      action: "accept",
    });
    // The second owner of the same trusted input reuses the accepted result once it is free.
    const reused = await waitTaskStatus(service, "parent-1", "V2", ["accepted", "review"]);
    assert.equal(reused.status, "accepted");
  });

  test("an explicit worktree base ref is resolved and pinned before the run starts", async (t: TestContext) => {
    const { service, project } = createService(t, root("worker-task-worktree-"));
    const base = initRepo(project);
    await service.submitTasks("owner-1", {
      planId: "plan-worktree",
      tasks: [
        taskItem(service, "parent-1", "T", {
          workspace: { mode: "worktree", baseRef: base },
          verificationKey: "pin",
        }),
      ],
    });
    const reviewed = await waitTaskStatus(service, "parent-1", "T", ["review"]);
    const worker = service.store.worker(reviewed.workerId!);
    assert.ok(worker);
    assert.equal(worker.workspace.baseCommit, base);
    assert.notEqual(worker.cwd, project);
    const run = service.store.run(reviewed.runId!);
    assert.ok(run?.startedAt);
  });
});

describe("worker task reports and late handoffs", () => {
  test("a 64k unstructured answer stays short by default and appears verbatim once in full", async (t: TestContext) => {
    const { service, env } = createService(t, root("worker-task-report-"));
    const raw = "x".repeat(65536);
    env.TEST_FINAL_TEXT = raw;
    await service.submitTasks("owner-1", {
      planId: "plan-report",
      tasks: [taskItem(service, "parent-1", "L")],
    });
    const reviewed = await waitTaskStatus(service, "parent-1", "L", ["review"]);
    const base = service.taskResult("owner-1", { taskId: "L" });
    assert.ok(base);
    assert.equal(base.parsed, false);
    assert.match(base.conclusion ?? "", /^未解析：/);
    assert.ok((base.excerpt ?? "").length <= 401);
    assert.ok(!JSON.stringify(base).includes(raw));
    assert.equal(base.detail, undefined);
    assert.throws(
      () =>
        service.taskResult("owner-1", {
          taskId: "L",
          runId: "run-other",
        }),
      (error: unknown) =>
        (error as { code?: string }).code === "TASK_NOT_FOUND",
    );

    const full = service.taskResult("owner-1", { taskId: "L", full: true });
    assert.ok(full?.detail);
    assert.equal(full.detail.attempts[0]?.finalText, raw);
    assert.equal(JSON.stringify(full).split(raw).length - 1, 1);
    assert.equal(full.summary.version, reviewed.version);
  });

  test("the official no-colon report fills structured acceptance fields", async (t: TestContext) => {
    const { service, env } = createService(t, root("worker-task-report-official-"));
    env.TEST_FINAL_TEXT =
      "结论 完成迁移 | 验证 单元测试全部通过 | 证据 out/a.txt;out/b.txt";
    await service.submitTasks("owner-1", {
      planId: "plan-official",
      tasks: [taskItem(service, "parent-1", "R")],
    });
    await waitTaskStatus(service, "parent-1", "R", ["review"]);
    const result = service.taskResult("owner-1", { taskId: "R" });
    assert.ok(result);
    assert.equal(result.parsed, true);
    assert.equal(result.conclusion, "完成迁移");
    assert.equal(result.verification, "单元测试全部通过");
    assert.deepEqual(result.evidence, ["out/a.txt", "out/b.txt"]);
  });

  test("a handoff still verifies after retention deletes the upstream run, worker and log", async (t: TestContext) => {
    const { service, data, project, env } = createService(t, root("worker-task-retained-"));
    initRepo(project);
    env.TEST_FINAL_TEXT = "结论 上游完成 | 验证 已测 | 证据 src/fix.txt";
    await service.submitTasks("owner-1", {
      planId: "plan-retained",
      tasks: [taskItem(service, "parent-1", "A", { writePaths: ["src"] })],
    });
    const reviewed = await waitTaskStatus(service, "parent-1", "A", ["review"]);
    fs.mkdirSync(path.join(project, "src"), { recursive: true });
    fs.writeFileSync(path.join(project, "src/fix.txt"), "fixed\n");
    service.updateTask("owner-1", {
      taskId: "A",
      version: reviewed.version,
      runId: reviewed.runId,
      action: "accept",
    });

    const workerId = reviewed.workerId!;
    const runId = reviewed.runId!;
    service.store.deleteRun(service.store.run(runId)!);
    fs.rmSync(path.join(data, "logs", workerId), { recursive: true, force: true });
    assert.equal(service.store.worker(workerId), null);
    assert.equal(service.store.run(runId), null);

    const reopened = reopenService(data, env);
    try {
      reopened.recoverFromDisk();
      reopened.registerOwner(owner(project), "owner-token");
      const accepted = detail(reopened, "parent-1", "A").summary;
      assert.equal(accepted.status, "accepted");
      reopened.updateTask("owner-1", {
        taskId: "A",
        version: accepted.version,
        runId: accepted.runId,
        action: "handoff",
        notes: "产物已补齐",
        artifacts: [{ path: "src/fix.txt" }],
      });
      await reopened.submitTasks("owner-1", {
        planId: "plan-retained",
        tasks: [
          taskItem(reopened, "parent-1", "B", {
            dependsOn: ["A"],
            writePaths: ["src"],
          }),
        ],
      });
      const downstream = await waitTaskStatus(reopened, "parent-1", "B", ["review"]);
      assert.ok(downstream.workerId);
      const bPrompt = promptText(reopened, data, downstream.workerId!, downstream.runId!);
      assert.match(bPrompt, /上游完成/);
      assert.match(bPrompt, /产物已补齐/);
    } finally {
      await reopened.close();
    }
  });

  test("rework and new starts refuse to bypass an unconfirmed old run until recovery", async (t: TestContext) => {
    const { service, data, project, env } = createService(t, root("worker-task-unconfirmed-"));
    const release = path.join(project, "release");
    env.TEST_SCENARIO = "hold";
    env.TEST_RELEASE_FILE = release;
    await service.submitTasks("owner-1", {
      planId: "plan-unconfirmed",
      tasks: [taskItem(service, "parent-1", "A", { writePaths: ["src"] })],
    });
    const running = await waitTaskStatus(service, "parent-1", "A", ["running"]);
    await waitFor(
      () => service.store.run(running.runId!)?.status,
      (status) => status === "running",
      "A run started",
    );

    const reopened = reopenService(data, env);
    try {
      reopened.recoverFromDisk();
      const interrupted = detail(reopened, "parent-1", "A").summary;
      assert.equal(interrupted.status, "review");
      assert.match(interrupted.reason ?? "", /RESTART_UNKNOWN/);
      assert.equal(reopened.store.run(running.runId!)?.status, "unknown");

      assert.throws(
        () =>
          reopened.updateTask("owner-1", {
            taskId: "A",
            version: interrupted.version,
            runId: interrupted.runId,
            action: "rework",
            notes: "retry",
          }),
        /尚未确认停止/,
      );

      const secondOwner: WorkerOwner = {
        ...owner(project),
        id: "owner-2",
        parentSessionId: "parent-2",
      };
      reopened.registerOwner(secondOwner, "owner-token-2");
      await reopened.submitTasks("owner-2", {
        planId: "plan-unconfirmed",
        tasks: [taskItem(reopened, "parent-2", "B", { writePaths: ["src"] })],
      });
      const queued = await waitFor(
        () => reopened.taskPanelResult(panelQuery("parent-2"), "B").summary,
        (summary) => summary.runId !== null,
        "B admitted",
      );
      assert.equal(reopened.store.run(queued.runId!)?.status, "queued");

      reopened.updateTask("owner-1", {
        taskId: "A",
        version: interrupted.version,
        runId: interrupted.runId,
        action: "abandon",
        notes: "无法确认运行",
      });
      assert.equal(detail(reopened, "parent-1", "A").summary.status, "abandoned");
      await wait(300);
      assert.equal(reopened.store.run(queued.runId!)?.status, "queued");

      reopened.recover({
        workerId: running.workerId!,
        notes: "宿主确认已停止",
        confirmedStopped: true,
      });
      const downstream = await waitTaskStatus(reopened, "parent-2", "B", ["running"]);
      assert.equal(downstream.runId, queued.runId);
      fs.writeFileSync(release, "go");
      await waitTaskStatus(reopened, "parent-2", "B", ["review"]);
      assert.equal(detail(reopened, "parent-1", "A").summary.status, "abandoned");
    } finally {
      await reopened.close();
    }
  });
});


describe("retired DSH occupancy", () => {
  test("a legacy DSH unknown row with non-empty paths does not block a live Pi task", async (t: TestContext) => {
    const { service, project } = createService(t, root("worker-task-dsh-legacy-"));
    const at = new Date().toISOString();
    const legacy: WorkerRecord = {
      id: "dsh-worker",
      type: "dsh",
      configId: "dsh",
      configName: "DSH",
      taskName: "legacy dsh task",
      ownerId: "owner-1",
      parentSessionId: "parent-1",
      projectId: "project-1",
      projectPath: project,
      writePaths: ["src"],
      workspace: { mode: "existing", path: project },
      cwd: project,
      createdAt: at,
      latestRun: null,
    };
    const legacyRun: WorkerRun = {
      id: "dsh-run",
      workerId: "dsh-worker",
      requestId: "dsh-legacy",
      status: "unknown",
      startedAt: at,
      finishedAt: null,
      model: null,
      provider: null,
      effort: null,
      timeoutSeconds: null,
      home: project,
      sessionsRoot: project,
      nativeSessionId: null,
      nativeSessionFile: null,
      exitCode: null,
      finalText: null,
      error: { code: "RESTART_UNKNOWN", message: "legacy dsh" },
      usage: null,
      progress: {
        steps: null,
        phase: null,
        currentTool: null,
        lastEventAt: null,
        softReminderSentAt: null,
        hardTimeoutAt: null,
      },
    };
    service.store.createWorker(
      legacy,
      legacyRun,
      "parent-1\u0000project-1",
      "dsh-legacy",
      "start",
      "dsh-fingerprint",
    );
    const before = service.store.run("dsh-run");
    assert.equal(before?.status, "unknown");

    await service.submitTasks("owner-1", {
      planId: "plan-dsh",
      tasks: [taskItem(service, "parent-1", "P", { writePaths: ["src"] })],
    });
    const reviewed = await waitTaskStatus(service, "parent-1", "P", ["review"]);
    assert.ok(reviewed.runId);
    assert.notEqual(reviewed.workerId, "dsh-worker");

    assert.deepEqual(service.store.run("dsh-run"), before);
    assert.deepEqual(service.store.worker("dsh-worker")?.writePaths, ["src"]);
  });
});

describe("worker verification input trust", () => {
  test("a verification run started clean loses its credential when the checkout changes while it runs", async (t: TestContext) => {
    const { service, project, env } = createService(t, root("worker-task-drift-"));
    const base = initRepo(project);
    const release = path.join(path.dirname(project), "release");
    env.TEST_SCENARIO = "hold";
    env.TEST_RELEASE_FILE = release;

    await service.submitTasks("owner-1", {
      planId: "plan-drift",
      tasks: [taskItem(service, "parent-1", "V", { verificationKey: "drift" })],
    });
    const running = await waitTaskStatus(service, "parent-1", "V", ["running"]);
    assert.equal(detail(service, "parent-1", "V").task.inputVersion, base);
    assert.ok(running.runId);
    await waitFor(
      () => service.store.run(running.runId!)?.status,
      (status) => status === "running",
      "verification spawned",
    );
    // An external writer (the reported real-world case) changes the checkout mid-run.
    fs.writeFileSync(path.join(project, "sub/file.txt"), "changed while running\n");
    fs.writeFileSync(release, "go");

    const reviewed = await waitTaskStatus(service, "parent-1", "V", ["review"]);
    const stored = detail(service, "parent-1", "V");
    const attempt = stored.attempts.find((item) => item.version === 1);
    assert.equal(attempt?.inputVersion, null);
    assert.match(attempt?.reason ?? "", /INPUT_CHANGED_DURING_RUN/);
    assert.equal(stored.task.inputVersion, null);
    service.updateTask("owner-1", {
      taskId: "V",
      version: reviewed.version,
      runId: reviewed.runId,
      action: "accept",
    });

    // The same verification key cannot inherit the cleared credential: a new task runs instead.
    await service.submitTasks("owner-1", {
      planId: "plan-drift",
      tasks: [taskItem(service, "parent-1", "C", { verificationKey: "drift" })],
    });
    const next = await waitTaskStatus(service, "parent-1", "C", ["review"]);
    assert.ok(next.runId);
    assert.notEqual(next.runId, reviewed.runId);
    assert.equal(detail(service, "parent-1", "C").task.reusedFromTaskId, null);
  });

  test("a verification run does not claim a trusted input while a known writer occupies the checkout", async (t: TestContext) => {
    const { service, project, env } = createService(t, root("worker-task-busy-"));
    initRepo(project);
    const release = path.join(path.dirname(project), "release");
    env.TEST_SCENARIO = "hold";
    env.TEST_RELEASE_FILE = release;
    setConcurrency(service, 3);

    const writer = await service.start(
      "owner-1",
      startInput({ workspace: { mode: "existing" }, writePaths: ["sub"] }),
    );
    await waitFor(
      () => service.store.run(writer.run.id)?.status,
      (status) => status === "running",
      "writer running",
    );
    await service.submitTasks("owner-1", {
      planId: "plan-busy",
      tasks: [taskItem(service, "parent-1", "V", { verificationKey: "busy" })],
    });
    const admitted = await waitFor(
      () => detail(service, "parent-1", "V").summary,
      (summary) => summary.runId !== null,
      "verification admitted",
    );
    await waitFor(
      () => service.store.run(admitted.runId!)?.status,
      (status) => status === "running",
      "verification running independently",
    );
    assert.notEqual(admitted.runId, writer.run.id);
    assert.equal(detail(service, "parent-1", "V").task.inputVersion, null);
    fs.writeFileSync(release, "go");
    await waitTaskStatus(service, "parent-1", "V", ["review"]);
    fs.rmSync(path.join(project, "sub/file.txt"), { force: true });
  });

  test("an unchanged clean commit keeps allowing a dependent of an accepted verification", async (t: TestContext) => {
    const { service, project } = createService(t, root("worker-task-clean-"));
    initRepo(project);
    await service.submitTasks("owner-1", {
      planId: "plan-clean",
      tasks: [
        taskItem(service, "parent-1", "V", { verificationKey: "clean-cred" }),
        taskItem(service, "parent-1", "B", { dependsOn: ["V"] }),
      ],
    });
    const verified = await waitTaskStatus(service, "parent-1", "V", ["review"]);
    service.updateTask("owner-1", {
      taskId: "V",
      version: verified.version,
      runId: verified.runId,
      action: "accept",
    });
    const dependent = await waitTaskStatus(service, "parent-1", "B", ["review"]);
    assert.ok(dependent.runId);
    assert.equal(detail(service, "parent-1", "B").task.inputVersion, null);
  });

  test("an accepted credential at c1 blocks a c2 dependent until the verification is re-reviewed", async (t: TestContext) => {
    const { service, project } = createService(t, root("worker-task-stale-"));
    initRepo(project);
    await service.submitTasks("owner-1", {
      planId: "plan-stale",
      tasks: [taskItem(service, "parent-1", "V", { verificationKey: "cred" })],
    });
    const verified = await waitTaskStatus(service, "parent-1", "V", ["review"]);
    service.updateTask("owner-1", {
      taskId: "V",
      version: verified.version,
      runId: verified.runId,
      action: "accept",
    });
    // The target advances after V was accepted; the old credential must not auto-allow B.
    fs.writeFileSync(path.join(project, "sub/file.txt"), "c2\n");
    git(project, "add", "-A");
    git(project, "commit", "-m", "c2");

    await service.submitTasks("owner-1", {
      planId: "plan-stale",
      tasks: [taskItem(service, "parent-1", "B", { dependsOn: ["V"] })],
    });
    const blocked = await waitFor(
      () => detail(service, "parent-1", "B").summary,
      (summary) =>
        summary.runId === null &&
        /TASK_VERIFICATION_STALE/.test(summary.reason ?? ""),
      "dependent blocked on stale credential",
    );
    assert.equal(blocked.status, "ready");
    assert.equal(detail(service, "parent-1", "B").task.workerId, null);

    service.updateTask("owner-1", {
      taskId: "V",
      version: verified.version,
      runId: verified.runId,
      action: "rework",
      notes: "target moved to c2, re-verify",
    });
    const reverified = await waitTaskStatus(service, "parent-1", "V", ["review"]);
    service.updateTask("owner-1", {
      taskId: "V",
      version: reverified.version,
      runId: reverified.runId,
      action: "accept",
    });
    const resumed = await waitTaskStatus(service, "parent-1", "B", ["review"]);
    assert.ok(resumed.runId);
    // The historical report stays attached to the superseded attempt, unmodified.
    const history = detail(service, "parent-1", "V").attempts.find(
      (attempt) => attempt.version === 1,
    );
    assert.match(history?.finalText ?? "", /pi answer/);
  });
});

describe("worker task execution regressions", () => {
  const reasonOf = (value: { task: { runtimeReason?: string | null }; summary: { reason?: string | null } }) =>
    value.task.runtimeReason ?? value.summary.reason ?? "";

  test("abandoning a running task stops its own run and keeps the attempt history", async (t: TestContext) => {
    const { service, project, env } = createService(t, root("worker-task-abandon-"));
    initRepo(project);
    const release = path.join(path.dirname(project), "release");
    env.TEST_SCENARIO = "hold";
    env.TEST_RELEASE_FILE = release;
    await service.submitTasks("owner-1", {
      planId: "plan-abandon",
      tasks: [taskItem(service, "parent-1", "A", { writePaths: ["sub"] })],
    });
    const running = await waitFor(
      () => detail(service, "parent-1", "A").summary,
      (summary) => summary.runId !== null,
      "abandoned task admitted",
    );
    const runId = running.runId!;
    await waitFor(
      () => service.store.run(runId)?.status,
      (status) => status === "running",
      "abandoned task run started",
    );

    const decision = service.updateTask("owner-1", {
      taskId: "A",
      version: running.version,
      runId,
      action: "abandon",
      notes: "不再需要该结果",
    });
    assert.equal(decision.task.status, "abandoned");
    // The abort must stop the real attempt, not only its own ledger row.
    const stopped = await waitFor(
      () => service.store.run(runId)?.status,
      (status) => status === "cancelled",
      "abandoned run stopped",
    );
    assert.equal(stopped, "cancelled");

    // Releasing the fixture must never turn the stopped attempt into a completed result.
    fs.writeFileSync(release, "go");
    await wait(400);
    assert.equal(service.store.run(runId)?.status, "cancelled");

    const after = detail(service, "parent-1", "A");
    assert.equal(after.summary.status, "abandoned");
    const attempt = after.attempts.find((item) => item.runId === runId);
    assert.equal(attempt?.status, "abandoned");
  });

  test("a verification taken in a subdirectory does not certify the repository root", async (t: TestContext) => {
    const { service, project } = createService(t, root("worker-task-subdir-"));
    initRepo(project);
    await service.submitTasks("owner-1", {
      planId: "plan-subdir",
      tasks: [
        taskItem(service, "parent-1", "V", {
          workspace: { mode: "existing", cwd: path.join(project, "sub") },
          verificationKey: "scoped-input",
        }),
        taskItem(service, "parent-1", "RootExisting", {
          workspace: { mode: "existing" },
          dependsOn: ["V"],
        }),
        taskItem(service, "parent-1", "RootWorktree", {
          workspace: { mode: "worktree" },
          dependsOn: ["V"],
        }),
      ],
    });
    const verified = await waitTaskStatus(service, "parent-1", "V", ["review"]);
    // The credential names its directory, so a same-commit root checkout is a different input.
    assert.match(detail(service, "parent-1", "V").task.inputVersion ?? "", /:sub$/);
    service.updateTask("owner-1", {
      taskId: "V",
      version: verified.version,
      runId: verified.runId,
      action: "accept",
    });

    const settled = (value: { summary: { runId: string | null } }) =>
      value.summary.runId !== null;
    const existing = await waitFor(
      () => detail(service, "parent-1", "RootExisting"),
      (value) => settled(value) || /TASK_VERIFICATION_STALE/.test(reasonOf(value)),
      "existing root dependent blocked",
    );
    const worktree = await waitFor(
      () => detail(service, "parent-1", "RootWorktree"),
      (value) => settled(value) || /TASK_VERIFICATION_STALE/.test(reasonOf(value)),
      "future worktree dependent blocked",
    );
    for (const [name, value] of [
      ["existing", existing],
      ["worktree", worktree],
    ] as const) {
      assert.equal(value.summary.runId, null, `${name} root must not reuse a subdirectory input`);
      assert.match(reasonOf(value), /TASK_VERIFICATION_STALE/);
    }
  });

  test("a queued worktree run rechecks the actual checkout before spawning", async (t: TestContext) => {
    const { service, project, env } = createService(t, root("worker-task-queued-dirty-"));
    initRepo(project);
    setConcurrency(service, 1);
    await service.submitTasks("owner-1", {
      planId: "plan-queued-dirty",
      tasks: [taskItem(service, "parent-1", "V", { verificationKey: "inputs" })],
    });
    const verified = await waitTaskStatus(service, "parent-1", "V", ["review"]);
    service.updateTask("owner-1", {
      taskId: "V",
      version: verified.version,
      runId: verified.runId,
      action: "accept",
    });

    const release = path.join(path.dirname(project), "release");
    env.TEST_SCENARIO = "hold";
    env.TEST_RELEASE_FILE = release;
    const holder = await service.start(
      "owner-1",
      startInput({ workspace: { mode: "existing" }, writePaths: [] }),
    );
    await waitFor(
      () => service.store.run(holder.run.id)?.status,
      (status) => status === "running",
      "capacity holder running",
    );
    await service.submitTasks("owner-1", {
      planId: "plan-queued-dirty",
      tasks: [
        taskItem(service, "parent-1", "D", {
          workspace: { mode: "worktree" },
          dependsOn: ["V"],
        }),
      ],
    });
    const queued = await waitFor(
      () => detail(service, "parent-1", "D").summary,
      (summary) =>
        summary.runId !== null && service.store.run(summary.runId)?.status === "queued",
      "dependent queued behind capacity",
    );
    const worker = service.store.worker(queued.workerId!);
    assert.ok(worker);
    // Change the real checkout this run would spawn in; the source repository stays clean.
    fs.writeFileSync(path.join(worker.cwd, "sub/file.txt"), "changed while queued\n");
    assert.equal(git(project, "status", "--porcelain"), "");
    fs.writeFileSync(release, "go");

    const settled = await waitFor(
      () => detail(service, "parent-1", "D"),
      (value) =>
        /TASK_VERIFICATION_STALE|TASK_INPUT_CHANGED/.test(reasonOf(value)) ||
        ["completed", "failed", "cancelled"].includes(
          service.store.run(queued.runId!)?.status ?? "",
        ),
      "queued checkout rechecked",
    );
    const run = service.store.run(queued.runId!);
    assert.notEqual(run?.status, "completed");
    assert.ok(!["starting", "running"].includes(run?.status ?? ""));
    assert.equal(run?.startedAt, null);
    assert.match(reasonOf(settled), /TASK_VERIFICATION_STALE|TASK_INPUT_CHANGED/);
  });

  test("an automatically reused verification schedules its newly ready dependent", async (t: TestContext) => {
    const { service, project } = createService(t, root("worker-task-reuse-"));
    initRepo(project);
    await service.submitTasks("owner-1", {
      planId: "plan-reuse",
      tasks: [taskItem(service, "parent-1", "V1", { verificationKey: "lint" })],
    });
    const first = await waitTaskStatus(service, "parent-1", "V1", ["review"]);
    service.updateTask("owner-1", {
      taskId: "V1",
      version: first.version,
      runId: first.runId,
      action: "accept",
    });

    await service.submitTasks("owner-1", {
      planId: "plan-reuse",
      tasks: [
        taskItem(service, "parent-1", "V2", { verificationKey: "lint" }),
        taskItem(service, "parent-1", "V3", { verificationKey: "lint" }),
        taskItem(service, "parent-1", "D", { dependsOn: ["V2", "V3"] }),
        taskItem(service, "parent-1", "D2", { dependsOn: ["D"] }),
      ],
    });
    const reused = await waitTaskStatus(service, "parent-1", "V2", ["accepted", "review"]);
    assert.equal(reused.status, "accepted");
    assert.equal(detail(service, "parent-1", "V2").task.reusedFromTaskId, "V1");
    // V2 and V3 both reuse V1 in this pump; D only turns ready once both are accepted.
    const third = await waitTaskStatus(service, "parent-1", "V3", ["accepted", "review"], 10000);
    assert.equal(third.status, "accepted");

    // The same dispatch turn that auto-accepts V3 must reconsider D, without another submission.
    const downstream = await waitTaskStatus(service, "parent-1", "D", ["review"], 10000);
    assert.ok(downstream.runId);
    assert.equal(service.store.run(downstream.runId)?.status, "completed");
    assert.equal(detail(service, "parent-1", "V2").summary.sourceTaskId, "V1");
    assert.equal(detail(service, "parent-1", "V3").summary.sourceTaskId, "V1");
    assert.equal(detail(service, "parent-1", "D2").summary.status, "waiting");

    // Accepting D schedules the next level through the ordinary decision path.
    service.updateTask("owner-1", {
      taskId: "D",
      version: downstream.version,
      runId: downstream.runId,
      action: "accept",
    });
    const second = await waitTaskStatus(service, "parent-1", "D2", ["review"], 10000);
    assert.ok(second.runId);
  });

  test("an automatically reused verification wakes a dependent behind a full snapshot page", async (t: TestContext) => {
    const { service, project } = createService(t, root("worker-task-reuse-page-"));
    initRepo(project);
    await service.submitTasks("owner-1", {
      planId: "plan-reuse-page",
      tasks: [taskItem(service, "parent-1", "V1", { verificationKey: "lint" })],
    });
    const first = await waitTaskStatus(service, "parent-1", "V1", ["review"]);
    service.updateTask("owner-1", {
      taskId: "V1",
      version: first.version,
      runId: first.runId,
      action: "accept",
    });

    // A full open page: HOLD stays in review, so its 99 dependents stay waiting and the
    // dispatcher's first page ends exactly before V2/D.
    const held = Array.from({ length: 99 }, (_, index) =>
      taskItem(service, "parent-1", `a${String(index).padStart(2, "0")}`, {
        dependsOn: ["HOLD"],
      }),
    );
    await service.submitTasks("owner-1", {
      planId: "plan-reuse-page",
      tasks: [taskItem(service, "parent-1", "HOLD"), ...held],
    });
    assert.equal(service.taskSnapshot("owner-1", { limit: 100 }).items.length, 100);

    await service.submitTasks("owner-1", {
      planId: "plan-reuse-page",
      tasks: [
        taskItem(service, "parent-1", "V2", { verificationKey: "lint" }),
        taskItem(service, "parent-1", "D", { dependsOn: ["V2"] }),
      ],
    });

    // V2 is only reachable on page two; the stale cursor has already passed D. The wakeup pass
    // restarts from the first page and admits D without another submission.
    const d = await waitTaskStatus(service, "parent-1", "D", ["review"], 15000);
    assert.ok(d.runId);
    assert.equal(detail(service, "parent-1", "V2").summary.status, "accepted");
    assert.equal(detail(service, "parent-1", "V2").summary.sourceTaskId, "V1");
    assert.equal(detail(service, "parent-1", "HOLD").summary.status, "review");
  });

  test("a dependent verifies a committed artifact after the managed worktree is removed", async (t: TestContext) => {
    const { service, project } = createService(t, root("worker-task-cleanup-"));
    initRepo(project);
    await service.submitTasks("owner-1", {
      planId: "plan-cleanup",
      tasks: [
        taskItem(service, "parent-1", "P", {
          workspace: { mode: "worktree" },
          writePaths: ["product.txt"],
        }),
      ],
    });
    const reviewed = await waitTaskStatus(service, "parent-1", "P", ["review"]);
    const worker = service.store.worker(reviewed.workerId!);
    assert.ok(worker);
    fs.writeFileSync(path.join(worker.cwd, "product.txt"), "confirmed artifact\n");
    git(worker.cwd, "add", "product.txt");
    git(worker.cwd, "commit", "-m", "handoff product");
    const sha = git(worker.cwd, "rev-parse", "HEAD");
    git(project, "merge", "--ff-only", sha);
    service.updateTask("owner-1", {
      taskId: "P",
      version: reviewed.version,
      runId: reviewed.runId,
      action: "accept",
      artifacts: [{ path: "product.txt", commit: sha }],
    });

    // The documented cleanup removes the producer checkout after the commit reached the target.
    await service.cleanup({ workerId: reviewed.workerId! });
    assert.equal(fs.existsSync(worker.cwd), false);
    assert.equal(git(project, "rev-parse", "HEAD"), sha);
    assert.equal(git(project, "show", "HEAD:product.txt"), "confirmed artifact");

    await service.submitTasks("owner-1", {
      planId: "plan-cleanup",
      tasks: [taskItem(service, "parent-1", "C", { dependsOn: ["P"] })],
    });
    const downstream = await waitFor(
      () => detail(service, "parent-1", "C").summary,
      (summary) => summary.runId !== null,
      "handoff verified from the target repository",
      10000,
    );
    assert.ok(downstream.runId);
    await waitTaskStatus(service, "parent-1", "C", ["review"], 10000);
  });

  test("plan and task identities with separators produce independent requests", async (t: TestContext) => {
    const { service, project } = createService(t, root("worker-task-request-key-"));
    initRepo(project);
    await service.submitTasks("owner-1", {
      planId: "mobile:ios",
      tasks: [taskItem(service, "parent-1", "smoke")],
    });
    const first = await waitTaskStatus(service, "parent-1", "smoke", ["review"]);
    assert.ok(first.runId);

    // `mobile:ios / smoke` and `mobile / ios:smoke` are two distinct identities. The second
    // tuple's old-style escape `task:mobile:ios:smoke:v1` collides with a pre-upgrade receipt,
    // which must keep naming its own run while the ambiguous tuple binds its disjoint v2 key.
    const scope = "parent-1\u0000project-1";
    const legacyKey = "task:mobile:ios:smoke:v1";
    service.store.addRequest(
      scope,
      legacyKey,
      first.workerId!,
      first.runId!,
      "start",
      "legacy-fingerprint",
    );
    await service.submitTasks("owner-1", {
      planId: "mobile",
      tasks: [taskItem(service, "parent-1", "ios:smoke")],
    });
    const second = await waitFor(
      () => detail(service, "parent-1", "ios:smoke").summary,
      (summary) => summary.runId !== null,
      "separator-distinct request admitted",
      10000,
    );
    assert.ok(second.runId);
    assert.notEqual(second.runId, first.runId);
    assert.equal(second.version, 1);
    assert.equal(service.store.request(scope, legacyKey)?.runId, first.runId);
    const tupleKey = `task-v2:${JSON.stringify(["mobile", "ios:smoke", second.version])}`;
    assert.equal(service.store.request(scope, tupleKey)?.runId, second.runId);
    await service.submitTasks("owner-1", {
      planId: "mobile",
      tasks: [taskItem(service, "parent-1", "ios:smoke")],
    });
    assert.equal(detail(service, "parent-1", "ios:smoke").summary.runId, second.runId);
    assert.equal(service.store.request(scope, legacyKey)?.runId, first.runId);
    const completed = await waitTaskStatus(service, "parent-1", "ios:smoke", ["review"], 10000);
    assert.equal(service.store.run(completed.runId!)?.status, "completed");
  });
});

test("a question releases capacity and the answer continues in the dirty worktree", async t => {
  const { service, project, data, env } = createService(t, root("worker-answer-"), {
    TEST_FINAL_TEXT: "WORKER_ASK 要保留旧字段吗？",
    TEST_SCENARIO: "sleep",
  });
  initRepo(project);
  await service.submitTasks("owner-1", {
    planId: "ask",
    tasks: [taskItem(service, "parent-1", "A", { workspace: { mode: "worktree" }, writePaths: ["draft"] })],
  });
  const [sent] = service.sendTaskMessage("owner-1", "ask", ["A"], "禁止新增数据表");
  assert.equal(sent?.delivery, "queued");
  const first = await waitTaskStatus(service, "parent-1", "A", ["review"]);
  assert.equal(first.attention, "waiting_input");
  const event = service.notifications("owner-1")[0]!;
  assert.equal(event.status, "waiting_input");
  assert.match(event.reason!, /保留旧字段/);
  assert.equal(service.hasActiveWorkers("owner-1"), false);
  const target = { taskId: "A", version: first.version, runId: first.runId };
  assert.throws(() => service.updateTask("owner-1", { ...target, action: "accept" }));
  const old = service.get(first.workerId!).worker;
  fs.writeFileSync(path.join(old.cwd, "draft"), "unfinished");
  delete env.TEST_FINAL_TEXT;
  delete env.TEST_SCENARIO;
  service.updateTask("owner-1", { ...target, action: "answer", notes: "保留", eventId: event.id });
  assert.throws(() => service.updateTask("owner-1", { ...target, action: "answer", notes: "删除" }));
  const second = await waitTaskStatus(service, "parent-1", "A", ["review"]);
  assert.equal(second.workerId, first.workerId, JSON.stringify(second));
  assert.equal(second.version, 2);
  assert.equal(second.reason, null);
  assert.equal(service.get(second.workerId!).worker.latestRun?.nativeSessionId, old.latestRun?.nativeSessionId);
  const answer = promptText(service, data, second.workerId!, second.runId!);
  assert.match(answer, /答复 保留/);
  assert.equal(answer.match(/禁止新增数据表/g)?.length, 1);
  assert.equal(detail(service, "parent-1", "A").attempts.find(a => a.version === 1)?.messages?.[0]?.delivery, "pending_resume");
  service.updateTask("owner-1", { taskId: "A", version: 2, runId: second.runId, action: "rework" });
  const third = await waitTaskStatus(service, "parent-1", "A", ["review"]);
  assert.equal(third.workerId, first.workerId);
  assert.equal(fs.readFileSync(path.join(service.get(third.workerId!).worker.cwd, "draft"), "utf8"), "unfinished");
  service.updateTask("owner-1", { taskId: "A", version: 3, runId: third.runId, action: "rework", mode: "fresh" });
  const fresh = await waitTaskStatus(service, "parent-1", "A", ["review"]);
  assert.notEqual(fresh.workerId, first.workerId);
  assert.equal(fs.existsSync(path.join(service.get(fresh.workerId!).worker.cwd, "draft")), false);
});

test("divergent upstreams wake the parent once and retry on an integrated ref", async t => {
  const { service, project } = createService(t, root("worker-integration-base-"), { TEST_SESSION_ID: "" });
  initRepo(project);
  const ids = ["A", "B"];
  await service.submitTasks("owner-1", {
    planId: "merge",
    tasks: [...ids, "C"].map(id => taskItem(service, "parent-1", id, {
      workspace: { mode: "worktree" }, dependsOn: id === "C" ? ids : [], writePaths: id === "C" ? [] : [id],
    })),
  });
  for (const id of ids) {
    const task = await waitTaskStatus(service, "parent-1", id, ["review"]);
    const cwd = service.get(task.workerId!).worker.cwd;
    fs.writeFileSync(path.join(cwd, id), id);
    git(cwd, "add", id);
    git(cwd, "commit", "-qm", id);
    const commit = git(cwd, "rev-parse", "HEAD");
    service.updateTask("owner-1", {
      taskId: id, version: task.version, runId: task.runId, action: "accept",
      artifacts: [{ path: id, commit }], eventId: service.notifications("owner-1").find(n => n.taskId === id)!.id,
    });
    git(project, "merge", "--no-edit", commit);
  }
  const blocked = await waitFor(() => detail(service, "parent-1", "C").summary, s => s.attention === "blocked", "blocked");
  assert.match(blocked.reason!, /TASK_HANDOFF_UNVERIFIED/);
  const retry = { taskId: "C", version: 1, runId: null, action: "retry" as const };
  const notice = service.notificationsForScope("owner-1").find(n => n.status === "blocked")!;
  const stillBlocked = await service.updateTask("owner-1", { ...retry, view: "compact", eventId: notice.id });
  assert.equal(stillBlocked.attention, "blocked");
  assert.match(stillBlocked.reason!, /TASK_HANDOFF_UNVERIFIED/);
  assert.equal(stillBlocked.ack?.acknowledged, true);
  assert.equal(service.notifications("owner-1").filter(n => n.status === "blocked").length, 1);
  const result = await service.updateTask("owner-1", { ...retry, baseRef: "HEAD" });
  assert.equal(result.task.attention, undefined);
  assert.ok(result.task.runId);
  const complete = await waitTaskStatus(service, "parent-1", "C", ["review"]);
  assert.equal(complete.reason, null);
  const cwd = service.get(complete.workerId!).worker.cwd;
  for (const id of ids) assert.equal(fs.readFileSync(path.join(cwd, id), "utf8"), id);
});

for (const engine of ["agy", "codex-magpie", "codex"] as const) {
  test(`task guidance chooses the native delivery path for ${engine}`, async t => {
    const dir = temporaryRoot("task-guidance-");
    const marker = path.join(dir, "active");
    const log = path.join(dir, "rpc.log");
    const { service, data } = createService(t, dir, {
      TEST_SCENARIO: engine === "agy" ? "steer" : engine === "codex-magpie" ? "hold-turn" : "sleep",
      TEST_FIRST_PROMPT: marker, TEST_LOG: log, TEST_CAPTURE_FILE: marker,
      TEST_DELAY_MS: "450", TEST_TURN_DELAY_MS: "900",
    });
    const configs = service.settings().configs;
    const config = configs.find(c => c.type === engine) ?? {
      id: engine + "-default", type: engine, name: engine, enabled: true, concurrency: 1,
      hardTimeoutSeconds: 8, roles: [], model: null, effort: null,
    };
    if (!configs.includes(config)) configs.push(config);
    service.updateSettings({ configs, defaultConfigId: config.id });
    await service.submitTasks("owner-1", {
      planId: "guide", tasks: [taskItem(service, "parent-1", "A", { configId: config.id })],
    });
    const read = () => detail(service, "parent-1", "A");
    await waitFor(() => read().summary, s => {
      if (!s.runId) return false;
      if (engine !== "codex-magpie") return fs.existsSync(marker);
      const events = path.join(data, "logs", s.workerId!, s.runId, "events.log");
      return fs.existsSync(events) && fs.readFileSync(events, "utf8").includes("turn.started");
    }, "native turn started", 4500);
    const [receipt] = service.sendTaskMessage("owner-1", "guide", ["A"], "only v2");
    assert.equal(receipt?.delivery, engine === "codex" ? "queued" : "steering");
    const result = await waitFor(read, d => d.summary.status === "review" || !!d.summary.attention, "review", 6500);
    assert.equal(result.summary.reason, null);
    const first = result.attempts.find(a => a.version === 1)!;
    assert.equal(first.messages?.[0]?.delivery, engine === "codex" ? "pending_resume" : "delivered");
    assert.equal(service.notifications("owner-1").length, 1);
    if (engine === "codex") {
      assert.equal(result.summary.version, 2);
      assert.equal(result.summary.workerId, first.workerId);
      const captured = JSON.parse(fs.readFileSync(marker, "utf8"));
      assert.ok(captured.argv.includes("resume"));
      assert.match(captured.prompt, /only v2/);
    } else {
      assert.equal(result.summary.version, 1);
      if (engine === "agy") assert.match(first.finalText!, /steered.*[\s\S]*only v2/);
      else assert.match(fs.readFileSync(log, "utf8"), /turn\/steer.*only v2/);
    }
  });
}

for (const version of ["1.4.0", "1.5.30"]) {
  test(`AGY ${version} unavailable or rejected steering continues once after completion`, async t => {
    const dir = temporaryRoot("task-agy-fallback-");
    const marker = path.join(dir, "active");
    const { service, data } = createService(t, dir, {
      TEST_SCENARIO: "reject-steer", TEST_FIRST_PROMPT: marker, TEST_AGY_VERSION: version,
    });
    const config = { ...service.settings().configs[0]!, id: "agy-test", name: "agy", type: "agy" as const };
    service.updateSettings({ configs: [config], defaultConfigId: config.id });
    await service.submitTasks("owner-1", { planId: "guide", tasks: [taskItem(service, "parent-1", "A")] });
    await waitFor(() => fs.existsSync(marker), Boolean, "AGY first prompt", 4000);
    const [receipt] = service.sendTaskMessage("owner-1", "guide", ["A"], "only v2");
    assert.equal(receipt?.delivery, version === "1.4.0" ? "queued" : "steering");
    const done = await waitTaskStatus(service, "parent-1", "A", ["review"], 5000);
    assert.equal(done.version, 2);
    assert.equal(service.notifications("owner-1").length, 1);
    assert.match(promptText(service, data, done.workerId!, done.runId!), /only v2/);
    assert.equal(service.store.run(done.runId!)?.nativeSessionId, fs.readFileSync(marker, "utf8"));
  });
}

test("AGY tasks use the final streamed question or report in both review and notification", async t => {
  const { service, env } = createService(t, temporaryRoot("agy-final-"), { TEST_SCENARIO: "report-lines" });
  const config = { ...service.settings().configs[0]!, id: "agy-test", name: "agy", type: "agy" as const };
  service.updateSettings({ configs: [config], defaultConfigId: config.id });
  const run = async (taskId: string, chunks: string[]) => {
    env.TEST_AGY_REPORT_CHUNKS = JSON.stringify(chunks);
    await service.submitTasks("owner-1", { planId: "stream", tasks: [taskItem(service, "parent-1", taskId)] });
    await waitTaskStatus(service, "parent-1", taskId, ["review"]);
    return detail(service, "parent-1", taskId);
  };
  const ask = await run("ask", ["正在检查字段。\n", "WORKER_", "ASK 保留旧字段吗？"]);
  assert.equal(ask.summary.attention, "waiting_input");
  assert.equal(service.notifications("owner-1")[0]!.status, "waiting_input");
  assert.throws(() => service.updateTask("owner-1", {
    taskId: "ask", version: 1, runId: ask.summary.runId, action: "accept",
  }));
  const glued = await run("glued", ["检查完成。", "WORKER_ASK 更新吗？"]);
  assert.equal(glued.summary.attention, "waiting_input");
  const old = "结论 旧结果 | 验证 通过 | 证据 v1";
  const latest = "结论 新结果 | 验证 失败 | 证据 v2";
  const report = await run("report", [old + "\n", latest]);
  assert.equal(report.task.conclusion, "新结果");
  assert.equal(report.task.verification, "失败");
  assert.deepEqual(report.task.evidence, ["v2"]);
  assert.equal(report.attempts[0]!.finalText, old + "\n" + latest);
  assert.equal(service.notifications("owner-1").find(n => n.taskId === "report")!.summary, latest);
  const joined = await run("joined", [old, latest, "\n```\n", old, "\n```"]);
  assert.deepEqual(joined.task.evidence, ["v2"]);
  const legacy = "结论：后续失败\n验证：失败\n证据：`结论.md`";
  const mixed = await run("mixed", [old + "\n", legacy]);
  assert.equal(mixed.task.conclusion, "后续失败");
  assert.equal(service.notifications("owner-1").find(n => n.taskId === "mixed")!.summary,
    "结论 后续失败 | 验证 失败 | 证据 `结论.md`");
  const reverse = await run("reverse", [legacy + "\n", latest]);
  assert.equal(reverse.task.conclusion, "新结果");
  assert.deepEqual(reverse.task.evidence, ["v2"]);
  const quota = await run("quota", [
    old + "\n", "⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1h39m16s.",
  ]);
  assert.equal(quota.summary.reason, "AGY_QUOTA_REACHED");
  assert.equal(quota.attempts[0]?.status, "failed");
  assert.deepEqual(quota.task.evidence, []);
});

for (const cancel of [false, true]) {
  test(cancel ? "Magpie cancellation during late steer prevents continuation" :
    "Magpie waits for a late steer rejection and resumes with the missed message once", async t => {
    const dir = temporaryRoot("magpie-late-");
    const log = path.join(dir, "rpc.log");
    const { service, data } = createService(t, dir, {
      TEST_LOG: log,
      TEST_SCENARIO: "hold-turn", TEST_TURN_DELAY_MS: "350", TEST_REJECT_STEER_AFTER_CLOSE: "1",
    });
    const config = { ...service.settings().configs[0]!, id: "magpie-test", name: "magpie", type: "codex-magpie" as const };
    service.updateSettings({ configs: [config], defaultConfigId: config.id });
    await service.submitTasks("owner-1", { planId: "guide", tasks: [taskItem(service, "parent-1", "M")] });
    const first = await waitFor(() => detail(service, "parent-1", "M").summary, s => {
      if (!s.runId) return false;
      const file = path.join(data, "logs", s.workerId!, s.runId, "events.log");
      return fs.existsSync(file) && fs.readFileSync(file, "utf8").includes("turn.started");
    }, "first Magpie turn");
    const [sent] = service.sendTaskMessage("owner-1", "guide", ["M"], "use v2");
    assert.equal(sent?.delivery, "steering");
    if (cancel) {
      await waitFor(() => fs.readFileSync(log, "utf8"), text => text.includes("thread/unsubscribe"), "terminal");
      await service.cancel({ workerIds: [first.workerId!], pause: false });
      const task = detail(service, "parent-1", "M");
      assert.equal(task.summary.version, 1);
      assert.equal(task.summary.status, "review");
      assert.equal(task.attempts[0]?.messages?.[0]?.delivery, undefined);
      assert.equal(service.store.runs(first.workerId!).length, 1);
      return;
    }
    const done = await waitTaskStatus(service, "parent-1", "M", ["review"]);
    assert.equal(done.version, 2);
    assert.equal(done.workerId, first.workerId);
    assert.equal(promptText(service, data, done.workerId!, done.runId!).match(/use v2/g)?.length, 1);
    assert.deepEqual(service.notifications("owner-1").map(n => n.version), [2]);
  });
}

for (const quota of ["warning", "429", "unstructured"]) {
  test(`AGY steering failure (${quota}) cannot validate the original report`, async t => {
    const dir = temporaryRoot("agy-steer-quota-");
    const marker = path.join(dir, "active");
    const { service } = createService(t, dir, {
      TEST_SCENARIO: quota === "unstructured" ? "steer-failure" : "steer-quota", TEST_FIRST_PROMPT: marker, TEST_STEER_429: quota === "429" ? "1" : "",
    });
    const config = { ...service.settings().configs[0]!, id: "agy-test", name: "agy", type: "agy" as const };
    service.updateSettings({ configs: [config], defaultConfigId: config.id });
    await service.submitTasks("owner-1", { planId: "p", tasks: [taskItem(service, "parent-1", "A")] });
    await waitFor(() => fs.existsSync(marker), Boolean, "AGY initial report");
    assert.equal(service.sendTaskMessage("owner-1", "p", ["A"], "verify v2")[0]?.delivery, "steering");
    assert.equal(service.sendTaskMessage("owner-1", "p", ["A"], "second")[0]?.delivery, "queued");
    const done = await waitTaskStatus(service, "parent-1", "A", ["review"]);
    const attempt = detail(service, "parent-1", "A").attempts[0]!;
    const missing = quota === "unstructured";
    assert.equal(done.reason, missing ? "STEER_REPORT_MISSING" : "AGY_QUOTA_REACHED");
    assert.equal(attempt.status, "failed");
    assert.equal(attempt.messages?.[0]?.delivery, missing ? "delivered" : undefined);
    assert.equal(attempt.messages?.[1]?.delivery, undefined);
    assert.match(attempt.finalText!, /旧结果/);
    const summary = service.notifications("owner-1")[0]!.summary;
    assert.doesNotMatch(summary, /旧结果/);
    assert.match(summary, missing ? /缺少有效报告/ : /quota/i);
    if (missing) assert.match(attempt.conclusion!, /revised tests failed/);
    if (quota === "warning") assert.match(attempt.finalText!, /Individual quota reached/);
    assert.notEqual(attempt.conclusion, "旧结果");
    assert.deepEqual(attempt.evidence, []);
    assert.throws(() => service.updateTask("owner-1", { taskId: "A", version: 1, runId: done.runId, action: "accept" }));
  });
}

test("AGY inline examples never open a decision request", async t => {
  const chunks = ["结论 修复完成 | 验证 通过 | 证据 src/test.ts\n", "示例命令是 `WORKER_ASK 是否继续？`。"];
  const { service } = createService(t, temporaryRoot("agy-inline-"), {
    TEST_SCENARIO: "report-lines", TEST_AGY_REPORT_CHUNKS: JSON.stringify(chunks),
  });
  const config = { ...service.settings().configs[0]!, id: "agy-test", name: "agy", type: "agy" as const };
  service.updateSettings({ configs: [config], defaultConfigId: config.id });
  await service.submitTasks("owner-1", { planId: "p", tasks: [taskItem(service, "parent-1", "A")] });
  const done = await waitTaskStatus(service, "parent-1", "A", ["review"]);
  assert.equal(done.attention, undefined);
  assert.equal(detail(service, "parent-1", "A").task.conclusion, "修复完成");
});

test("pending guidance cannot borrow a cached verification when the checkout becomes clean", async t => {
  const { service, project, data, env } = createService(t, temporaryRoot("worker-recheck-"), { TEST_SESSION_ID: "" });
  initRepo(project);
  const submit = (id: string) => service.submitTasks("owner-1", {
    planId: "p", tasks: [taskItem(service, "parent-1", id, { verificationKey: "shared" })],
  });
  await submit("A");
  const a = await waitTaskStatus(service, "parent-1", "A", ["review"]);
  service.updateTask("owner-1", { taskId: "A", version: 1, runId: a.runId, action: "accept" });
  const draft = path.join(project, "draft");
  fs.writeFileSync(draft, "uncommitted");
  env.TEST_SCENARIO = "hold";
  env.TEST_RELEASE_FILE = path.join(data, "release");
  await submit("B");
  await waitFor(() => detail(service, "parent-1", "B").summary,
    b => !!b.runId && service.store.run(b.runId)?.status === "running", "dirty verification");
  service.sendTaskMessage("owner-1", "p", ["B"], "verify additional case");
  fs.unlinkSync(draft);
  fs.writeFileSync(env.TEST_RELEASE_FILE, "");
  const b = await waitTaskStatus(service, "parent-1", "B", ["review", "accepted"]);
  assert.equal(b.version, 2);
  assert.equal(b.status, "review");
  assert.notEqual(b.runId, a.runId);
  assert.match(promptText(service, data, b.workerId!, b.runId!), /verify additional case/);
  assert.ok(service.notifications("owner-1").some(n => n.taskId === "B" && n.version === 2));
});

for (const mode of ["continue", "fresh"] as const) {
  test(`cancelled task rework handles unread messages in ${mode} mode`, async t => {
    const { service, env, data } = createService(t, temporaryRoot("cancel-mail-"), { TEST_SCENARIO: "hang" });
    await service.submitTasks("owner-1", { planId: "p", tasks: [taskItem(service, "parent-1", "A")] });
    const first = await waitFor(() => detail(service, "parent-1", "A").summary,
      a => !!a.runId && !!service.store.run(a.runId)?.nativeSessionId, "Pi session");
    service.sendTaskMessage("owner-1", "p", ["A"], "ONLY_V2");
    await service.cancel({ workerIds: [first.workerId!], pause: false });
    delete env.TEST_SCENARIO;
    service.updateTask("owner-1", { taskId: "A", version: 1, runId: first.runId, action: "rework", mode, notes: "fix and finish" });
    const after = await waitTaskStatus(service, "parent-1", "A", ["review"]);
    const text = promptText(service, data, after.workerId!, after.runId!);
    assert.match(text, /fix and finish/);
    assert.equal(text.match(/ONLY_V2/g)?.length ?? 0, mode === "continue" ? 1 : 0);
    assert.equal(after.workerId === first.workerId, mode === "continue");
  });
}

test("restart after retry admission preserves the resolved integration commit", async t => {
  const { service, project, data, env } = createService(t, temporaryRoot("retry-snapshot-"));
  const base = initRepo(project);
  git(project, "branch", "integration");
  await service.submitTasks("owner-1", { planId: "p", tasks: [
    taskItem(service, "parent-1", "A", { workspace: { mode: "worktree", baseRef: "missing" } }),
  ] });
  const copy = path.join(data, "recovered");
  fs.mkdirSync(copy);
  service.workspace.resolve = async () => {
    await service.store.taskDatabase().backup(path.join(copy, "worker.db"));
    throw new Error("simulated stop after database snapshot");
  };
  await service.updateTask("owner-1", { taskId: "A", version: 1, runId: null, action: "retry", baseRef: "integration" });
  git(project, "commit", "--allow-empty", "-qm", "advance");
  git(project, "branch", "-f", "integration", "HEAD");
  const restored = reopenService(copy, env);
  try {
    restored.recoverFromDisk();
    restored.registerOwner(owner(project), "owner-token-2");
    await restored.setOwnerPaused("owner-1", false);
    const after = await waitTaskStatus(restored, "parent-1", "A", ["review"]);
    assert.equal(after.reason, null);
    assert.equal(restored.get(after.workerId!).worker.workspace.baseCommit, base);
  } finally {
    await restored.close();
  }
});

test("AGY delivers one native instruction and resumes only the second", async t => {
  const dir = temporaryRoot("agy-inbox-");
  const marker = path.join(dir, "active");
  const { service, data } = createService(t, dir, { TEST_SCENARIO: "steer", TEST_FIRST_PROMPT: marker });
  const config = { ...service.settings().configs[0]!, id: "agy-test", name: "agy", type: "agy" as const };
  service.updateSettings({ configs: [config], defaultConfigId: config.id });
  await service.submitTasks("owner-1", { planId: "p", tasks: [taskItem(service, "parent-1", "A")] });
  await waitFor(() => fs.existsSync(marker), Boolean, "AGY active");
  assert.equal(service.sendTaskMessage("owner-1", "p", ["A"], "NATIVE_ONLY")[0]?.delivery, "steering");
  assert.equal(service.sendTaskMessage("owner-1", "p", ["A"], "NEXT_ONLY")[0]?.delivery, "queued");
  const done = await waitTaskStatus(service, "parent-1", "A", ["review"]);
  assert.equal(done.version, 2);
  const text = promptText(service, data, done.workerId!, done.runId!);
  assert.match(text, /NEXT_ONLY/);
  assert.doesNotMatch(text, /NATIVE_ONLY/);
});

test("private guidance cannot become a verification source or a downstream instruction", async t => {
  const { service, project, data, env } = createService(t, temporaryRoot("guided-source-"), {
    TEST_SCENARIO: "hold", TEST_SESSION_ID: "",
  });
  initRepo(project);
  env.TEST_RELEASE_FILE = path.join(data, "release");
  const check = (id: string) => taskItem(service, "parent-1", id, { verificationKey: "suite" });
  await service.submitTasks("owner-1", { planId: "p", tasks: [
    check("A"), taskItem(service, "parent-1", "B", { dependsOn: ["A"] }),
  ] });
  service.sendTaskMessage("owner-1", "p", ["A"], "A_ONLY");
  fs.writeFileSync(env.TEST_RELEASE_FILE, "");
  const a = await waitTaskStatus(service, "parent-1", "A", ["review"]);
  assert.equal(a.version, 2);
  service.updateTask("owner-1", { taskId: "A", version: 2, runId: a.runId, action: "accept", notes: "PUBLIC" });
  const b = await waitTaskStatus(service, "parent-1", "B", ["review"]);
  const text = promptText(service, data, b.workerId!, b.runId!);
  assert.match(text, /PUBLIC/);
  assert.doesNotMatch(text, /A_ONLY/);
  await service.submitTasks("owner-1", { planId: "p", tasks: [check("C")] });
  const c = await waitTaskStatus(service, "parent-1", "C", ["review", "accepted"]);
  assert.equal(c.status, "review");
  assert.notEqual(c.runId, a.runId);
});

test("fresh retry drops pending mail from a blocked continuation", async t => {
  const { service, data, env } = createService(t, temporaryRoot("fresh-retry-"), { TEST_SCENARIO: "hold" });
  env.TEST_RELEASE_FILE = path.join(data, "release");
  await service.submitTasks("owner-1", { planId: "p", tasks: [taskItem(service, "parent-1", "A")] });
  const first = await waitFor(() => detail(service, "parent-1", "A").summary,
    a => !!a.runId && !!service.store.run(a.runId)?.nativeSessionId, "Pi session");
  service.sendTaskMessage("owner-1", "p", ["A"], "OLD_MESSAGE");
  const { configs, defaultConfigId } = service.settings();
  const current = service.get(first.workerId!).worker.configId;
  service.updateSettings({ configs: configs.map(c => ({ ...c, enabled: c.id !== current })),
    defaultConfigId: configs.find(c => c.id !== current)!.id });
  fs.writeFileSync(env.TEST_RELEASE_FILE, "");
  const blocked = await waitFor(() => detail(service, "parent-1", "A").summary,
    a => a.attention === "blocked", "blocked continuation");
  service.updateSettings({ configs, defaultConfigId });
  service.updateTask("owner-1", { taskId: "A", version: blocked.version, runId: blocked.runId, action: "retry", mode: "fresh" });
  const done = await waitTaskStatus(service, "parent-1", "A", ["review"]);
  assert.doesNotMatch(promptText(service, data, done.workerId!, done.runId!), /OLD_MESSAGE/);
});

test("cancelling a queued continuation keeps its answer and undelivered mail for continue", async t => {
  const { service, data, env } = createService(t, temporaryRoot("queued-mail-"), {
    TEST_SCENARIO: "hold", TEST_SESSION_ID: "",
  });
  setConcurrency(service, 1);
  const release = path.join(data, "first");
  env.TEST_RELEASE_FILE = release;
  env.TEST_FINAL_TEXT = "WORKER_ASK which database?";
  const submit = (id: string) => service.submitTasks("owner-1", { planId: "p", tasks: [taskItem(service, "parent-1", id)] });
  await submit("A");
  const read = () => detail(service, "parent-1", "A").summary;
  const first = await waitFor(read, a => !!a.runId && !!service.store.run(a.runId)?.nativeSessionId, "Pi session");
  delete env.TEST_FINAL_TEXT;
  env.TEST_RELEASE_FILE = path.join(data, "second");
  await submit("B");
  service.sendTaskMessage("owner-1", "p", ["A"], "KEEP_ME");
  fs.writeFileSync(release, "");
  const ask = await waitTaskStatus(service, "parent-1", "A", ["review"]);
  service.updateTask("owner-1", { taskId: "A", version: 1, runId: ask.runId, action: "answer", notes: "USE_SQLITE" });
  const queued = await waitFor(read, a => a.version === 2 && !!a.runId &&
    service.store.run(a.runId)?.status === "queued", "queued continuation");
  await service.cancel({ workerIds: [first.workerId!], pause: false });
  await waitTaskStatus(service, "parent-1", "A", ["review"]);
  assert.equal(service.store.run(queued.runId!)?.startedAt, null);
  service.updateTask("owner-1", { taskId: "A", version: 2, runId: queued.runId, action: "rework", mode: "continue", notes: "RESUME_NOW" });
  fs.writeFileSync(env.TEST_RELEASE_FILE, "");
  const done = await waitTaskStatus(service, "parent-1", "A", ["review"]);
  assert.equal(done.version, 3);
  const text = promptText(service, data, done.workerId!, done.runId!);
  assert.equal(text.match(/KEEP_ME/g)?.length, 1);
  assert.match(text, /which database\?[\s\S]*USE_SQLITE[\s\S]*RESUME_NOW/);
  assert.equal(detail(service, "parent-1", "A").task.pendingMessages, undefined);
});

test("a queued instruction stays ahead of newer guidance when AGY becomes ready", async t => {
  const dir = temporaryRoot("agy-order-");
  const marker = path.join(dir, "active");
  const { service, data } = createService(t, dir, { TEST_SCENARIO: "reject-steer", TEST_FIRST_PROMPT: marker });
  const config = { ...service.settings().configs[0]!, id: "agy-test", name: "agy", type: "agy" as const };
  service.updateSettings({ configs: [config], defaultConfigId: config.id });
  await service.submitTasks("owner-1", { planId: "p", tasks: [taskItem(service, "parent-1", "A")] });
  const send = (text: string) => service.sendTaskMessage("owner-1", "p", ["A"], text)[0]?.delivery;
  assert.equal(send("USE_V1"), "queued");
  await waitFor(() => fs.existsSync(marker), Boolean, "AGY active");
  assert.equal(send("USE_V2"), "queued");
  const done = await waitTaskStatus(service, "parent-1", "A", ["review"]);
  assert.equal(done.version, 2);
  assert.match(promptText(service, data, done.workerId!, done.runId!), /USE_V1.*USE_V2/);
});

for (const [name, reply] of [
  ["question", "WORKER_ASK 是否接受这份报告：结论 示例 | 验证 通过 | 证据 v1.log"],
  ["multiline question", "WORKER_ASK 是否接受这份报告：\n结论 示例 | 验证 通过 | 证据 v1.log"],
  ["inline example", "格式示例：`结论 示例 | 验证 通过 | 证据 v1.log`。\n实际检查失败，未完成。"],
  ["mixed formats", "结论 旧工作完成 | 验证 通过 | 证据 old.log\n结论：新工作失败\n验证：失败\n证据：new.log"],
  ["fenced example", "```text\n结论 示例 | 验证 通过 | 证据 v1.log\n```\nThe actual tests failed."],
  ["verification only", "验证：失败"],
  ["evidence only", "证据：无"],
  ["complete legacy report", "结论：修复完成\n验证：通过\n证据：v2.log"],
] as const) {
  test("AGY native follow-up handles " + name, async t => {
    const dir = temporaryRoot("agy-validate-");
    const marker = path.join(dir, "active");
    const { service } = createService(t, dir, {
      TEST_SCENARIO: "steer-failure", TEST_FIRST_PROMPT: marker, TEST_STEER_REPLY: reply,
    });
    const config = { ...service.settings().configs[0]!, id: "agy-test", name: "agy", type: "agy" as const };
    service.updateSettings({ configs: [config], defaultConfigId: config.id });
    await service.submitTasks("owner-1", { planId: "p", tasks: [taskItem(service, "parent-1", "A")] });
    await waitFor(() => fs.existsSync(marker), Boolean, "AGY initial report");
    assert.equal(service.sendTaskMessage("owner-1", "p", ["A"], "verify v2")[0]?.delivery, "steering");
    const done = await waitTaskStatus(service, "parent-1", "A", ["review"]);
    const attempt = detail(service, "parent-1", "A").attempts[0]!;
    assert.ok(attempt.finalText?.endsWith(reply));
    const accept = () => service.updateTask("owner-1", { taskId: "A", version: 1, runId: done.runId, action: "accept" });
    if (name === "mixed formats") {
      assert.equal(attempt.conclusion, "新工作失败");
      assert.equal(attempt.verification, "失败");
      assert.deepEqual(attempt.evidence, ["new.log"]);
      assert.equal(service.notifications("owner-1")[0]!.summary, "结论 新工作失败 | 验证 失败 | 证据 new.log");
      return;
    }
    if (name === "complete legacy report") {
      assert.equal(attempt.conclusion, "修复完成");
      assert.deepEqual(attempt.evidence, ["v2.log"]);
      assert.equal(service.notifications("owner-1")[0]!.summary, "结论 修复完成 | 验证 通过 | 证据 v2.log");
      assert.equal(accept().task.status, "accepted");
      return;
    }
    const notice = service.notifications("owner-1")[0]!;
    assert.doesNotMatch(notice.summary, /旧结果|示例/);
    assert.notEqual(attempt.conclusion, "示例");
    assert.equal(attempt.parsed, false);
    assert.throws(accept);
    if (name === "question" || name === "multiline question") {
      assert.equal(notice.status, "waiting_input");
      assert.equal(done.attention, "waiting_input");
      assert.match(done.reason!, /是否接受这份报告/);
    } else {
      assert.equal(done.reason, "STEER_REPORT_MISSING");
      assert.equal(attempt.status, "failed");
    }
  });
}

test("failed native spawn keeps the pending message for the next continuation", async t => {
  const dir = temporaryRoot("launch-mail-");
  const executable = path.join(dir, "pi.mjs");
  fs.symlinkSync(piFixture, executable);
  const release = path.join(dir, "release");
  const { service, data } = createService(t, dir, { TEST_SCENARIO: "hold", TEST_RELEASE_FILE: release },
    { executablePaths: { pi: executable, codex: codexFixture, agy: agyFixture,
      "agy-acp": agyAcpFixture, "codex-magpie": codexMagpieFixture } });
  await service.submitTasks("owner-1", { planId: "p", tasks: [taskItem(service, "parent-1", "A")] });
  await waitFor(() => detail(service, "parent-1", "A").summary,
    a => !!a.runId && !!service.store.run(a.runId)?.nativeSessionId, "Pi session");
  service.sendTaskMessage("owner-1", "p", ["A"], "MUST_KEEP");
  fs.unlinkSync(executable);
  fs.writeFileSync(release, "");
  const failed = await waitTaskStatus(service, "parent-1", "A", ["review"], 6000);
  assert.equal(failed.version, 2);
  assert.ok(service.store.run(failed.runId!)?.startedAt);
  assert.equal(service.store.run(failed.runId!)?.status, "failed");
  fs.symlinkSync(piFixture, executable);
  service.updateTask("owner-1", { taskId: "A", version: 2, runId: failed.runId, action: "rework", mode: "continue" });
  const done = await waitTaskStatus(service, "parent-1", "A", ["review"]);
  assert.equal(done.version, 3);
  assert.equal(promptText(service, data, done.workerId!, done.runId!).match(/MUST_KEEP/g)?.length, 1);
  assert.equal(detail(service, "parent-1", "A").task.pendingMessages, undefined);
});
