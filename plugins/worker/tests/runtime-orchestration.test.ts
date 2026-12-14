import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { afterEach, describe, test } from "node:test";
import type { TestContext } from "node:test";
import { createService, startInput, temporaryRoot } from "./helpers.js";
import { WorkerService } from "../server/service.js";
import type { WorkerSettingsInput } from "../shared/contracts.js";
import type { WorkerTaskSubmitItem } from "../shared/tasks.js";

/**
 * Service-level runtime coverage for `sendTaskMessage`: selector groups, duplicate collapse,
 * the legacy single-task receipt, and idempotent read-only follow-ups of terminal tasks.
 */

const REPORT =
  "结论：runtime 任务完成 | 验证：node --test task-runtime | 证据：plugins/worker/tests/task-runtime.test.ts";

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

function panel(service: WorkerService, taskId: string) {
  return service.taskPanelResult(
    { projectId: "project-1", parentSessionId: "parent-1", limit: 100 },
    taskId,
  );
}

function taskItem(
  taskId: string,
  overrides: Partial<WorkerTaskSubmitItem> = {},
): WorkerTaskSubmitItem {
  return {
    taskId,
    taskName: `task ${taskId}`,
    prompt: `finish ${taskId}`,
    acceptance: `${taskId} verified`,
    dependsOn: [],
    workspace: { mode: "existing" },
    writePaths: [],
    ...overrides,
  };
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function initRepo(root: string): void {
  git(root, "init");
  git(root, "config", "user.email", "fixture@example.com");
  git(root, "config", "user.name", "Fixture");
  fs.writeFileSync(path.join(root, "README.md"), "base\n");
  git(root, "add", "-A");
  git(root, "commit", "-m", "base");
}

function setConcurrency(service: WorkerService, concurrency: number) {
  const current = service.settings();
  service.updateSettings({
    ...current,
    configs: current.configs.map((config) => ({ ...config, concurrency })),
  });
}

function writeCatalog(file: string, targetId: string, target: string): void {
  fs.writeFileSync(
    file,
    JSON.stringify({
      projects: [{ id: targetId, name: "Target", path: target }],
    }),
  );
}

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0))
    fs.rmSync(root, { recursive: true, force: true });
});

describe("worker task runtime messages", () => {
  test("groups expand active runs, collapse duplicates, and keep the plain receipt", async (t: TestContext) => {
    const root = temporaryRoot("worker-runtime-groups-");
    roots.push(root);
    const { service, project, env } = createService(t, root);
    setConcurrency(service, 4);
    const release = path.join(root, "release");
    env.TEST_SCENARIO = "hold";
    env.TEST_RELEASE_FILE = release;
    env.TEST_FINAL_TEXT = REPORT;

    await service.submitTasks("owner-1", {
      planId: "p",
      tasks: [taskItem("A"), taskItem("B")],
    });
    const running = await waitFor(
      () =>
        ["A", "B"].map((taskId) => panel(service, taskId)?.summary.status),
      (statuses) => statuses.every((status) => status === "running"),
      "both tasks running",
    );
    assert.deepEqual(running, ["running", "running"]);

    // A plain single id keeps the historical synchronous per-task receipt.
    const single = service.sendTaskMessage("owner-1", "p", ["A"], "one");
    assert.equal(single.length, 1);
    assert.equal(single[0]?.taskId, "A");
    assert.equal(single[0]?.queued, true);

    // @pi and @all overlap on A/B; the result must contain each task once.
    const grouped = service.sendTaskMessage(
      "owner-1",
      "p",
      ["@pi", "@all", "A"],
      "group",
    );
    assert.deepEqual(
      grouped.map((item) => item.taskId).sort(),
      ["A", "B"],
    );
    assert.ok(grouped.every((item) => item.queued));

    // @worktree uses the anchor's actual directory and still stays inside this plan.
    const workerA = panel(service, "A")!.summary.workerId!;
    const byWorktree = service.sendTaskMessage(
      "owner-1",
      "p",
      [`@worktree:${workerA}`],
      "same dir",
    );
    assert.deepEqual(
      byWorktree.map((item) => item.taskId).sort(),
      ["A", "B"],
    );

    // An engine with no active task, and @idle without a follow-up key, are skipped.
    const skipped = service.sendTaskMessage(
      "owner-1",
      "p",
      ["@codex", "@idle"],
      "skip",
    );
    assert.equal(skipped.length, 2);
    assert.ok(skipped.every((item) => "skipped" in item && item.skipped));

    fs.writeFileSync(release, "go");
    await waitFor(
      () =>
        ["A", "B"].map((taskId) => panel(service, taskId)?.summary.status),
      (statuses) => statuses.every((status) => status === "review"),
      "both tasks review",
    );
    const worker = service.store.worker(panel(service, "A")!.summary.workerId!);
    assert.ok(worker);
    assert.equal(worker?.cwd, fs.realpathSync(project));
    assert.equal(worker.workspace.projectPath, project);
  });

  test("idle follow-ups are read-only, reuse the original checkout, and replay without chaining", async (t: TestContext) => {
    const root = temporaryRoot("worker-runtime-followup-");
    roots.push(root);
    const { service, project, env } = createService(t, root);
    setConcurrency(service, 4);
    env.TEST_FINAL_TEXT = REPORT;

    await service.submitTasks("owner-1", {
      planId: "p",
      tasks: [taskItem("A")],
    });
    const done = await waitFor(
      () => panel(service, "A")?.summary,
      (summary) => summary?.status === "review",
      "A review",
    );
    const sourceWorker = service.store.worker(done.workerId!);
    assert.equal(sourceWorker?.cwd, fs.realpathSync(project));

    const first = await service.sendTaskMessage(
      "owner-1",
      "p",
      ["@idle"],
      "what changed?",
      "follow-key",
    );
    assert.equal(first.length, 1);
    const created = first[0] as { taskId: string; created: boolean };
    assert.equal(created.created, true);
    const follow = panel(service, created.taskId)!;
    assert.deepEqual(follow.task.writePaths, []);
    assert.equal(follow.task.followUp?.taskId, "A");
    assert.equal(follow.task.followUp?.version, done.version);
    assert.equal(follow.task.followUp?.runId, done.runId);
    assert.equal(follow.task.workspace.mode, "existing");
    assert.equal(follow.task.workspace.cwd, sourceWorker?.cwd);
    assert.equal(
      (follow.task.workspace as { setup?: boolean }).setup,
      undefined,
    );

    // Replaying the same key returns the same identity; the new follow-up is never a target, so
    // no chain of follow-ups is created.
    const replay = await service.sendTaskMessage(
      "owner-1",
      "p",
      ["@idle"],
      "what changed?",
      "follow-key",
    );
    assert.equal(replay.length, 1);
    assert.equal((replay[0] as { taskId: string }).taskId, created.taskId);
    assert.equal((replay[0] as { created: boolean }).created, false);
    const all = service.taskPanel({
      projectId: "project-1",
      parentSessionId: "parent-1",
      limit: 100,
    });
    assert.equal(all.items.filter((task) => task.planId === "p").length, 2);
    await waitFor(
      () => panel(service, created.taskId)?.summary.status,
      (status) => status === "review" || status === "accepted",
      "follow-up settled",
    );
  });

  test("cross-project start keeps owner identity and persists the target root across restart", async (t: TestContext) => {
    const root = temporaryRoot("worker-runtime-project-");
    roots.push(root);
    const { service, project, data, env } = createService(t, root);
    const target = path.join(root, "target");
    fs.mkdirSync(target, { recursive: true });
    const catalog = path.join(root, "projects.json");
    fs.writeFileSync(
      catalog,
      JSON.stringify({
        projects: [{ id: "target-id", name: "Target", path: target }],
      }),
    );
    const previous = process.env.CLOUDCLI_PROJECTS_FILE;
    process.env.CLOUDCLI_PROJECTS_FILE = catalog;
    try {
      env.TEST_FINAL_TEXT = REPORT;
      const started = await service.start(
        "owner-1",
        startInput({
          workspace: { mode: "existing", projectId: "target-id" },
        }),
      );
      await waitFor(
        () => service.store.run(started.run.id)?.status,
        (status) => status === "completed",
        "cross-project run",
      );
      assert.equal(started.worker.projectId, "project-1");
      assert.equal(started.worker.cwd, fs.realpathSync(target));
      assert.equal(started.worker.workspace.projectPath, target);
      assert.equal(started.worker.workspace.projectId, "target-id");
      assert.notEqual(started.worker.cwd, fs.realpathSync(project));

      await service.close();
      const reopened = new WorkerService({ dataDirectory: data, environment: env });
      const persisted = reopened.store.worker(started.worker.id);
      assert.equal(persisted?.cwd, fs.realpathSync(target));
      assert.equal(persisted?.workspace.projectPath, target);
      assert.equal(persisted?.workspace.projectId, "target-id");
      await reopened.close();
    } finally {
      if (previous === undefined) delete process.env.CLOUDCLI_PROJECTS_FILE;
      else process.env.CLOUDCLI_PROJECTS_FILE = previous;
    }
  });

  test("resume re-validates the live target mapping instead of reusing a stale root", async (t: TestContext) => {
    const root = temporaryRoot("worker-runtime-resume-");
    roots.push(root);
    const { service, env } = createService(t, root);
    const target = path.join(root, "target");
    const moved = path.join(root, "moved");
    fs.mkdirSync(target, { recursive: true });
    fs.mkdirSync(moved, { recursive: true });
    const catalog = path.join(root, "projects.json");
    writeCatalog(catalog, "target-id", target);
    const previous = process.env.CLOUDCLI_PROJECTS_FILE;
    process.env.CLOUDCLI_PROJECTS_FILE = catalog;
    try {
      env.TEST_FINAL_TEXT = REPORT;
      const started = await service.start(
        "owner-1",
        startInput({ workspace: { mode: "existing", projectId: "target-id" } }),
      );
      await waitFor(
        () => service.store.run(started.run.id)?.status,
        (status) => status === "completed",
        "target run",
      );
      const resume = (requestId: string) =>
        service.resume("owner-1", {
          workerId: started.worker.id,
          prompt: "continue",
          requestId,
        });

      writeCatalog(catalog, "target-id", moved);
      await assert.rejects(resume("resume-moved"), /目标项目目录已变更/);

      writeCatalog(catalog, "other-id", target);
      await assert.rejects(resume("resume-missing"), /未找到本机目标项目/);

      writeCatalog(catalog, "target-id", target);
      service.updateSettings({
        ...service.settings(),
        blockedProjectIds: ["target-id"],
      } as WorkerSettingsInput);
      await assert.rejects(resume("resume-blocked"), /关闭 Worker/);
    } finally {
      if (previous === undefined) delete process.env.CLOUDCLI_PROJECTS_FILE;
      else process.env.CLOUDCLI_PROJECTS_FILE = previous;
    }
  });

  test("a queued cross-project run re-validates the target before launching", async (t: TestContext) => {
    const root = temporaryRoot("worker-runtime-queue-");
    roots.push(root);
    const { service, env } = createService(t, root);
    setConcurrency(service, 1);
    const configId = service.settings().configs.find((config) => config.type === "pi")!.id;
    const target = path.join(root, "target");
    const moved = path.join(root, "moved");
    fs.mkdirSync(target, { recursive: true });
    fs.mkdirSync(moved, { recursive: true });
    const release = path.join(root, "release");
    env.TEST_SCENARIO = "hold";
    env.TEST_RELEASE_FILE = release;
    env.TEST_FINAL_TEXT = REPORT;
    const catalog = path.join(root, "projects.json");
    writeCatalog(catalog, "target-id", target);
    const previous = process.env.CLOUDCLI_PROJECTS_FILE;
    process.env.CLOUDCLI_PROJECTS_FILE = catalog;
    try {
      const running = await service.start(
        "owner-1",
        startInput({
          configId,
          workspace: { mode: "existing", projectId: "target-id" },
        }),
      );
      await waitFor(
        () => service.store.run(running.run.id)?.status,
        (status) => status === "running",
        "first target run",
      );
      const queued = await service.start(
        "owner-1",
        startInput({
          configId,
          workspace: { mode: "existing", projectId: "target-id" },
        }),
      );
      assert.equal(service.store.run(queued.run.id)?.status, "queued");

      writeCatalog(catalog, "target-id", moved);
      fs.writeFileSync(release, "go");
      const failed = await waitFor(
        () => service.store.run(queued.run.id),
        (run) => run?.status === "failed",
        "queued run rejected",
      );
      assert.equal(failed?.error?.code, "PROJECT_PATH_CHANGED");
    } finally {
      if (previous === undefined) delete process.env.CLOUDCLI_PROJECTS_FILE;
      else process.env.CLOUDCLI_PROJECTS_FILE = previous;
    }
  });

  test("follow-up reuses the key after cleanup and falls back to the project root", async (t: TestContext) => {
    const root = temporaryRoot("worker-runtime-cleanup-");
    roots.push(root);
    const { service, project, env } = createService(t, root);
    initRepo(project);
    env.TEST_FINAL_TEXT = REPORT;
    await service.submitTasks("owner-1", {
      planId: "p",
      tasks: [taskItem("A", { workspace: { mode: "worktree" } })],
    });
    const done = await waitFor(
      () => panel(service, "A")?.summary,
      (summary) => summary?.status === "review",
      "worktree task review",
    );
    const worktreeWorker = service.store.worker(done.workerId!);
    assert.ok(worktreeWorker?.workspace.createdByPlugin);

    const first = await service.sendTaskMessage(
      "owner-1",
      "p",
      ["A"],
      "first ask",
      "cleanup-key",
    );
    const follow = first[0] as { taskId: string; created: boolean };
    assert.equal(follow.created, true);
    assert.equal(panel(service, follow.taskId)?.task.workspace.cwd, worktreeWorker?.cwd);
    await waitFor(
      () => panel(service, follow.taskId)?.summary.status,
      (status) => status === "review" || status === "accepted",
      "first follow-up settled",
    );

    await service.cleanup({ workerId: worktreeWorker!.id });
    assert.ok(service.store.workerCleanedAt(worktreeWorker!.id));

    // Replaying the same key after cleanup returns the existing task, not a new one.
    const replay = await service.sendTaskMessage(
      "owner-1",
      "p",
      ["A"],
      "first ask",
      "cleanup-key",
    );
    assert.equal((replay[0] as { taskId: string }).taskId, follow.taskId);
    assert.equal((replay[0] as { created: boolean }).created, false);

    // The same key with different text is an explicit conflict, not a silent reuse.
    const conflict = await service.sendTaskMessage(
      "owner-1",
      "p",
      ["A"],
      "different ask",
      "cleanup-key",
    );
    assert.equal((conflict[0] as { skipped?: boolean }).skipped, true);
    assert.match((conflict[0] as { reason: string }).reason, /FOLLOWUP_CONFLICT/);

    // A new key after cleanup uses the target project's current root, never a new worktree.
    const after = await service.sendTaskMessage(
      "owner-1",
      "p",
      ["A"],
      "after cleanup",
      "cleanup-key-2",
    );
    const fresh = panel(service, (after[0] as { taskId: string }).taskId)!;
    assert.equal(fresh.task.workspace.mode, "existing");
    assert.equal(fresh.task.workspace.cwd, project);
    assert.equal(fresh.task.workspace.setup, undefined);
    assert.equal(service.taskPanel({
      projectId: "project-1",
      parentSessionId: "parent-1",
      limit: 100,
    }).items.filter((task) => task.planId === "p").length, 3);
    await waitFor(
      () => panel(service, (after[0] as { taskId: string }).taskId)?.summary.status,
      (status) => status === "review" || status === "accepted",
      "post-cleanup follow-up settled",
    );
  });

  test("follow-up re-validates the target even while the original checkout exists", async (t: TestContext) => {
    const root = temporaryRoot("worker-runtime-target-check-");
    roots.push(root);
    const { service, env } = createService(t, root);
    const target = path.join(root, "target");
    const moved = path.join(root, "moved");
    fs.mkdirSync(target, { recursive: true });
    fs.mkdirSync(moved, { recursive: true });
    const catalog = path.join(root, "projects.json");
    writeCatalog(catalog, "target-id", target);
    const previous = process.env.CLOUDCLI_PROJECTS_FILE;
    process.env.CLOUDCLI_PROJECTS_FILE = catalog;
    try {
      env.TEST_FINAL_TEXT = REPORT;
      await service.submitTasks("owner-1", {
        planId: "p",
        tasks: [
          taskItem("A", {
            workspace: { mode: "existing", projectId: "target-id" },
          }),
        ],
      });
      const done = await waitFor(
        () => panel(service, "A")?.summary,
        (summary) => summary?.status === "review",
        "target task review",
      );
      const sourceWorker = service.store.worker(done.workerId!);
      assert.equal(sourceWorker?.cwd, fs.realpathSync(target));
      const planCount = () =>
        service.taskPanel({
          projectId: "project-1",
          parentSessionId: "parent-1",
          limit: 100,
        }).items.filter((task) => task.planId === "p").length;

      service.updateSettings({
        ...service.settings(),
        blockedProjectIds: ["target-id"],
      } as WorkerSettingsInput);
      const blocked = await service.sendTaskMessage(
        "owner-1",
        "p",
        ["A"],
        "ask after target change",
        "target-key",
      );
      assert.match((blocked[0] as { reason: string }).reason, /关闭 Worker/);
      assert.equal(planCount(), 1);
      service.updateSettings({
        ...service.settings(),
        blockedProjectIds: [],
      } as WorkerSettingsInput);

      writeCatalog(catalog, "other-id", target);
      const removed = await service.sendTaskMessage(
        "owner-1",
        "p",
        ["A"],
        "ask after target change",
        "target-key",
      );
      assert.match((removed[0] as { reason: string }).reason, /未找到本机目标项目/);
      assert.equal(planCount(), 1);

      writeCatalog(catalog, "target-id", moved);
      const remapped = await service.sendTaskMessage(
        "owner-1",
        "p",
        ["A"],
        "ask after target change",
        "target-key",
      );
      assert.match((remapped[0] as { reason: string }).reason, /目录已变更/);
      assert.equal(planCount(), 1);
      assert.ok(fs.existsSync(target));

      writeCatalog(catalog, "target-id", target);
      const created = await service.sendTaskMessage(
        "owner-1",
        "p",
        ["A"],
        "ask after target change",
        "target-key",
      );
      const follow = created[0] as { taskId: string; created: boolean };
      assert.equal(follow.created, true);
      const detail = panel(service, follow.taskId)!;
      assert.equal(detail.task.workspace.cwd, sourceWorker?.cwd);
      assert.equal(detail.task.followUp?.taskId, "A");
      assert.equal(planCount(), 2);
    } finally {
      if (previous === undefined) delete process.env.CLOUDCLI_PROJECTS_FILE;
      else process.env.CLOUDCLI_PROJECTS_FILE = previous;
    }
  });

  test("a failed startup notification carries the actionable next step", async (t: TestContext) => {
    const root = temporaryRoot("worker-runtime-failure-summary-");
    roots.push(root);
    const { service } = createService(t, root, {}, {
      executablePaths: { pi: path.join(root, "missing-pi") },
    });
    await service.submitTasks("owner-1", {
      planId: "p",
      tasks: [taskItem("A")],
    });
    let summary = await waitFor(
      () => panel(service, "A")?.summary,
      (item) => item?.status === "review" && item.startFailures === 1,
      "first startup failure",
    );
    for (let attempt = 2; attempt <= 3; attempt++) {
      await service.updateTask("owner-1", {
        taskId: "A",
        version: summary.version,
        runId: summary.runId,
        action: "rework",
      });
      summary = await waitFor(
        () => panel(service, "A")?.summary,
        (item) =>
          item?.status === "review" && item.startFailures === attempt,
        `startup failure ${attempt}`,
      );
    }
    const failed = service.store
      .notifications()
      .filter((item) => item.taskId === "A" && item.status === "failed")
      .at(-1);
    assert.ok(failed?.summary);
    assert.match(failed.summary, /下一步：/);
    assert.match(failed.summary, /action=rework, reopen:true/);
    assert.match(failed.summary, /失败/);
  });
});
