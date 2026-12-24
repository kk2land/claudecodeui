import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import type {
  WorkerConfig,
  WorkerOwner,
  WorkerTaskSubmitItem,
} from "../shared/contracts.js";
import { WorkerService } from "../server/service.js";
import {
  agyAcpFixture,
  createService,
  owner,
  piFixture,
  startInput,
  temporaryRoot,
  waitFor,
  waitStatus,
} from "./helpers.js";

const GIT_ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
};

function git(cwd: string, ...args: string[]): string {
  return execFileSync(
    "git",
    [
      "-c",
      "user.name=Auto Worktree Test",
      "-c",
      "user.email=auto-worktree@example.com",
      "-c",
      "commit.gpgsign=false",
      "-c",
      "init.defaultBranch=main",
      ...args,
    ],
    { cwd, encoding: "utf8", env: GIT_ENV },
  ).trim();
}

function initRepo(project: string): string {
  git(project, "init", "-q");
  fs.writeFileSync(path.join(project, "README.md"), "base\n");
  fs.mkdirSync(path.join(project, "src"), { recursive: true });
  fs.writeFileSync(path.join(project, "src/tracked.txt"), "base\n");
  git(project, "add", "-A");
  git(project, "commit", "-qm", "base");
  return git(project, "rev-parse", "HEAD");
}

function taskItem(
  taskId: string,
  overrides: Partial<WorkerTaskSubmitItem> = {},
): WorkerTaskSubmitItem {
  return {
    taskId,
    taskName: `task ${taskId}`,
    prompt: `finish ${taskId}`,
    acceptance: `${taskId} is verified`,
    workspace: { mode: "existing" },
    writePaths: [],
    ...overrides,
  };
}

function registerParent(
  service: WorkerService,
  project: string,
  parentSessionId: string,
  projectId = "project-1",
): string {
  const id = `owner-${parentSessionId}`;
  const value: WorkerOwner = {
    ...owner(project),
    id,
    parentSessionId,
    projectId,
    appServerInstanceId: `app-${parentSessionId}`,
  };
  service.registerOwner(value, `token-${parentSessionId}`);
  return id;
}

function setConcurrency(
  service: WorkerService,
  type: WorkerConfig["type"],
  concurrency: number,
): void {
  const current = service.settings();
  service.updateSettings({
    configs: current.configs.map((config) =>
      config.type === type ? { ...config, concurrency } : config,
    ),
    defaultConfigId: current.defaultConfigId,
  });
}

function extraConfig(
  service: WorkerService,
  config: WorkerConfig,
  codexMagpieExtraArgs?: string,
): void {
  const current = service.settings();
  service.updateSettings({
    configs: [...current.configs, config],
    defaultConfigId: current.defaultConfigId,
    ...(codexMagpieExtraArgs !== undefined
      ? { codexMagpieExtraArgs }
      : {}),
  });
}

function promptText(
  data: string,
  workerId: string,
  runId: string,
): string {
  return fs.readFileSync(
    path.join(data, "logs", workerId, runId, "prompt.md"),
    "utf8",
  );
}

function worktreePath(data: string, workerId: string): string {
  return path.join(data, "worktrees", workerId);
}

function magpieConfig(id: string): WorkerConfig {
  return {
    id,
    name: id,
    type: "codex-magpie",
    enabled: true,
    roles: [],
    concurrency: 3,
    hardTimeoutSeconds: 600,
    model: null,
    effort: null,
  };
}

function agyConfig(id: string): WorkerConfig {
  return {
    id,
    name: id,
    type: "agy",
    enabled: true,
    roles: [],
    concurrency: 1,
    hardTimeoutSeconds: 600,
    model: null,
    effort: null,
  };
}

function setGlobalCooldown(
  data: string,
  engine: string,
  until: number | null,
): void {
  const db = new Database(path.join(data, "worker.db"));
  try {
    if (until === null)
      db.prepare("DELETE FROM cooldowns WHERE engine=?").run(engine);
    else
      db.prepare(
        "INSERT OR REPLACE INTO cooldowns (engine, until) VALUES (?, ?)",
      ).run(engine, until);
  } finally {
    db.close();
  }
}

function agyBucket(window: string, remaining: number, reset: string) {
  return { window, remaining_fraction: remaining, reset_time: reset };
}

function writeAgyUsage(
  file: string,
  groups: Array<{
    name: string;
    buckets: Array<ReturnType<typeof agyBucket>>;
  }>,
): void {
  fs.writeFileSync(
    file,
    JSON.stringify({
      status: "SUCCESS",
      command: { name: "usage", data: { groups } },
    }),
  );
}

async function waitStarted(
  service: WorkerService,
  workerId: string,
  runId: string,
): Promise<void> {
  await waitFor(
    () => service.store.run(runId)?.status,
    (status) => status === "starting" || status === "running",
  );
  const worker = service.store.worker(workerId);
  assert.ok(worker);
  assert.ok(worker.latestRun?.startedAt);
}

function trackWorktreeResolves(service: WorkerService): Map<string, number> {
  const calls = new Map<string, number>();
  const original = service.workspace.resolve.bind(service.workspace);
  service.workspace.resolve = async (workerId, projectPath, input) => {
    if (input.mode === "worktree")
      calls.set(workerId, (calls.get(workerId) ?? 0) + 1);
    return original(workerId, projectPath, input);
  };
  return calls;
}

function trackDispatchCycles(service: WorkerService): {
  nextCycle: () => Promise<void>;
} {
  const target = service as unknown as { dispatch: () => Promise<void> };
  const original = target.dispatch.bind(service);
  let active = 0;
  let completed = 0;
  const waiters: Array<{ target: number; resolve: () => void }> = [];
  target.dispatch = () => {
    active++;
    const pending = original();
    const done = (): void => {
      active--;
      if (active !== 0) return;
      completed++;
      for (let index = waiters.length - 1; index >= 0; index--) {
        if (waiters[index]!.target > completed) continue;
        waiters.splice(index, 1)[0]!.resolve();
      }
    };
    void pending.then(done, done);
    return pending;
  };
  return {
    nextCycle: () =>
      new Promise<void>((resolve) => {
        const target = completed + Math.max(1, active);
        if (active === 0 && completed >= target) resolve();
        else waiters.push({ target, resolve });
      }),
  };
}

let probeSequence = 0;

/**
 * Starts an unrelated read-only run and waits for it to leave the queue. Because it is queued
 * after the candidate, this proves dispatch evaluated the candidate without relying on a timer.
 */
async function proveDispatchPassed(
  service: WorkerService,
  project: string,
): Promise<void> {
  const probeOwner = registerParent(
    service,
    project,
    `probe-parent-${++probeSequence}`,
  );
  const probe = await service.start(probeOwner, startInput({ writePaths: [] }));
  await waitFor(
    () => service.store.run(probe.run.id)?.status,
    (status) => status !== undefined && status !== "queued",
  );
}

test("task graph promotes an overlapping cross-session writer before its holder releases", async (t) => {
  const root = temporaryRoot("worker-auto-task-");
  const release = path.join(root, "release");
  const { service, project, data } = createService(t, root, {
    TEST_SCENARIO: "hold",
    TEST_RELEASE_FILE: release,
  });
  const head = initRepo(project);
  setConcurrency(service, "pi", 4);
  registerParent(service, project, "parent-2");

  await service.submitTasks("owner-1", {
    planId: "plan-auto",
    tasks: [
      taskItem("P1", {
        writePaths: ["src"],
        prompt: "hold the project checkout",
      }),
    ],
  });
  const first = await waitFor(
    () => service.taskPanelResult({ projectId: "project-1", parentSessionId: "parent-1" }, "P1").summary,
    (summary) => summary.status === "running" && summary.runId !== null,
  );
  await waitStarted(service, first.workerId!, first.runId!);

  await service.submitTasks("owner-parent-2", {
    planId: "plan-auto",
    tasks: [
      taskItem("P2", {
        workspace: { mode: "existing" },
        writePaths: ["src/new.ts"],
        prompt: "work in an isolated checkout",
      }),
    ],
  });
  const second = await waitFor(
    () =>
      service.taskPanelResult(
        { projectId: "project-1", parentSessionId: "parent-2" },
        "P2",
      ).summary,
    (summary) => summary.status === "running" && summary.runId !== null,
  );
  await waitStarted(service, second.workerId!, second.runId!);

  const holder = service.store.run(first.runId!);
  assert.ok(holder && holder.status !== "completed" && holder.status !== "failed");
  const worker = service.store.worker(second.workerId!);
  assert.ok(worker);
  assert.equal(worker.id, second.workerId);
  assert.equal(worker.latestRun?.id, second.runId);
  assert.equal(service.store.runs(worker.id).length, 1);
  assert.equal(worker.workspace.mode, "worktree");
  assert.equal(worker.workspace.createdByPlugin, true);
  assert.equal(worker.workspace.setup, undefined);
  assert.equal(worker.workspace.path, worker.cwd);
  assert.equal(worker.workspace.projectPath, project);
  assert.notEqual(worker.cwd, fs.realpathSync(project));
  assert.equal(worker.workspace.baseCommit, head);
  assert.equal(git(worker.cwd, "status", "--porcelain"), "");
  assert.equal(fs.existsSync(worktreePath(data, worker.id)), true);
  const attempt = service
    .taskPanelResult(
      { projectId: "project-1", parentSessionId: "parent-2" },
      "P2",
    )
    .attempts.find((item) => item.runId === second.runId);
  assert.ok(attempt);
  assert.equal(attempt.baseCommit, head);
  assert.equal(attempt.inputVersion, null);
  assert.equal(attempt.workspace?.mode, "worktree");
  assert.equal(attempt.workspace?.path, worker.cwd);

  const prompt = promptText(data, worker.id, second.runId!);
  assert.match(prompt, new RegExp(worker.cwd.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.match(prompt, new RegExp(head));
  assert.match(prompt, /已暂存、未暂存和未跟踪的改动均未复制/);

  fs.writeFileSync(release, "go");
  await waitStatus(service, first.workerId!, ["completed"]);
  await waitStatus(service, second.workerId!, ["completed"]);
});

test("direct dirty source promotes from committed HEAD without copying dirty edits", async (t) => {
  const root = temporaryRoot("worker-auto-dirty-");
  const release = path.join(root, "release");
  const { service, project, data } = createService(t, root, {
    TEST_SCENARIO: "hold",
    TEST_RELEASE_FILE: release,
  });
  const head = initRepo(project);
  setConcurrency(service, "pi", 4);
  const secondOwner = registerParent(service, project, "parent-2");

  const holder = await service.start(
    "owner-1",
    startInput({
      requestId: "dirty-holder",
      writePaths: ["src"],
    }),
  );
  await waitStarted(service, holder.worker.id, holder.run.id);

  fs.appendFileSync(path.join(project, "README.md"), "unstaged\n");
  fs.writeFileSync(path.join(project, "staged.txt"), "staged\n");
  git(project, "add", "staged.txt");
  fs.writeFileSync(path.join(project, "untracked.txt"), "untracked\n");

  const started = await service.start(
    secondOwner,
    startInput({
      requestId: "dirty-promoted",
      writePaths: ["src/new.ts"],
    }),
  );
  await waitStarted(service, started.worker.id, started.run.id);
  const worker = service.store.worker(started.worker.id);
  assert.ok(worker);
  assert.equal(started.worker.id, worker.id);
  assert.equal(started.run.id, worker.latestRun?.id);
  assert.equal(service.store.runs(worker.id).length, 1);
  assert.equal(worker.workspace.mode, "worktree");
  assert.equal(worker.workspace.baseCommit, head);
  assert.equal(worker.workspace.path, worker.cwd);
  assert.equal(worker.workspace.projectPath, project);
  assert.notEqual(worker.cwd, fs.realpathSync(project));
  assert.equal(fs.readFileSync(path.join(worker.cwd, "README.md"), "utf8"), "base\n");
  assert.equal(fs.existsSync(path.join(worker.cwd, "staged.txt")), false);
  assert.equal(fs.existsSync(path.join(worker.cwd, "untracked.txt")), false);
  assert.equal(git(worker.cwd, "status", "--porcelain"), "");
  assert.equal(fs.readFileSync(path.join(project, "README.md"), "utf8"), "base\nunstaged\n");
  assert.match(
    promptText(data, worker.id, started.run.id),
    /源仓库中已暂存、未暂存和未跟踪的改动均未复制/,
  );

  fs.writeFileSync(release, "go");
  await waitStatus(service, holder.worker.id, ["completed"]);
  await waitStatus(service, started.worker.id, ["completed"]);
});

test("same-session overlap stays queued in the shared checkout", async (t) => {
  const root = temporaryRoot("worker-auto-same-session-");
  const release = path.join(root, "release");
  const { service, project, data } = createService(t, root, {
    TEST_SCENARIO: "hold",
    TEST_RELEASE_FILE: release,
  });
  initRepo(project);
  setConcurrency(service, "pi", 4);
  const worktreeCalls = trackWorktreeResolves(service);

  const holder = await service.start(
    "owner-1",
    startInput({ requestId: "same-holder", writePaths: ["src/a"] }),
  );
  await waitStarted(service, holder.worker.id, holder.run.id);
  const queued = await service.start(
    "owner-1",
    startInput({ requestId: "same-queued", writePaths: ["src"] }),
  );
  await proveDispatchPassed(service, project);
  const worker = service.store.worker(queued.worker.id);
  assert.equal(service.store.run(queued.run.id)?.status, "queued");
  assert.ok(worker);
  assert.equal(worker.workspace.mode, "existing");
  assert.equal(worker.cwd, fs.realpathSync(project));
  assert.equal(worktreeCalls.has(worker.id), false);
  assert.equal(fs.existsSync(worktreePath(data, worker.id)), false);

  fs.writeFileSync(release, "go");
  await waitStatus(service, holder.worker.id, ["completed"]);
  await waitStatus(service, queued.worker.id, ["completed"]);
  const finalWorker = service.store.worker(worker.id);
  assert.equal(finalWorker?.workspace.mode, "existing");
  assert.equal(finalWorker?.cwd, fs.realpathSync(project));
  assert.equal(worktreeCalls.has(worker.id), false);
  assert.equal(fs.existsSync(worktreePath(data, worker.id)), false);
});

test("FIFO queued reservations alone do not trigger promotion", async (t) => {
  const root = temporaryRoot("worker-auto-fifo-");
  const release = path.join(root, "release");
  const { service, project, data } = createService(t, root, {
    TEST_SCENARIO: "hold",
    TEST_RELEASE_FILE: release,
  });
  initRepo(project);
  setConcurrency(service, "pi", 4);
  const secondOwner = registerParent(service, project, "parent-2");
  const worktreeCalls = trackWorktreeResolves(service);

  const holder = await service.start(
    "owner-1",
    startInput({ requestId: "fifo-holder", writePaths: ["src/a"] }),
  );
  await waitStarted(service, holder.worker.id, holder.run.id);
  const earlier = await service.start(
    "owner-1",
    startInput({ requestId: "fifo-earlier", writePaths: ["src"] }),
  );
  await waitFor(
    () => service.store.run(earlier.run.id)?.status,
    (status) => status === "queued",
  );
  const candidate = await service.start(
    secondOwner,
    startInput({ requestId: "fifo-candidate", writePaths: ["src/b"] }),
  );
  await proveDispatchPassed(service, project);
  const worker = service.store.worker(candidate.worker.id);
  assert.equal(service.store.run(candidate.run.id)?.status, "queued");
  assert.ok(worker);
  assert.equal(worker.workspace.mode, "existing");
  assert.equal(worker.cwd, fs.realpathSync(project));
  assert.equal(worktreeCalls.has(worker.id), false);
  assert.equal(fs.existsSync(worktreePath(data, worker.id)), false);

  await service.cancel({ workerIds: [earlier.worker.id] });
  assert.equal(service.store.run(earlier.run.id)?.status, "cancelled");
  await proveDispatchPassed(service, project);
  await waitStarted(service, candidate.worker.id, candidate.run.id);
  const startedWorker = service.store.worker(worker.id);
  assert.equal(startedWorker?.workspace.mode, "existing");
  assert.equal(startedWorker?.cwd, fs.realpathSync(project));
  assert.equal(worktreeCalls.has(worker.id), false);

  fs.writeFileSync(release, "go");
  await waitStatus(service, holder.worker.id, ["completed"]);
  await waitStatus(service, candidate.worker.id, ["completed"]);
  const finalWorker = service.store.worker(worker.id);
  assert.equal(finalWorker?.workspace.mode, "existing");
  assert.equal(finalWorker?.cwd, fs.realpathSync(project));
  assert.equal(worktreeCalls.has(worker.id), false);
  assert.equal(fs.existsSync(worktreePath(data, worker.id)), false);
});

test("held conflict with an earlier queued reservation promotes and recomputes scope", async (t) => {
  const root = temporaryRoot("worker-auto-held-reservation-");
  const release = path.join(root, "release");
  const { service, project } = createService(t, root, {
    TEST_SCENARIO: "hold",
    TEST_RELEASE_FILE: release,
  });
  const head = initRepo(project);
  setConcurrency(service, "pi", 4);
  const secondOwner = registerParent(service, project, "parent-2");

  const holder = await service.start(
    "owner-1",
    startInput({ requestId: "held-holder", writePaths: ["src"] }),
  );
  await waitStarted(service, holder.worker.id, holder.run.id);
  const earlier = await service.start(
    "owner-1",
    startInput({ requestId: "held-earlier", writePaths: ["src/x"] }),
  );
  await waitFor(
    () => service.store.run(earlier.run.id)?.status,
    (status) => status === "queued",
  );
  const candidate = await service.start(
    secondOwner,
    startInput({ requestId: "held-candidate", writePaths: ["src/y"] }),
  );
  await waitStarted(service, candidate.worker.id, candidate.run.id);

  const worker = service.store.worker(candidate.worker.id);
  assert.ok(worker);
  assert.equal(worker.id, candidate.worker.id);
  assert.equal(worker.latestRun?.id, candidate.run.id);
  assert.equal(worker.workspace.mode, "worktree");
  assert.equal(worker.workspace.baseCommit, head);
  assert.equal(service.store.run(earlier.run.id)?.status, "queued");
  const earlierWorker = service.store.worker(earlier.worker.id);
  assert.equal(earlierWorker?.workspace.mode, "existing");
  assert.equal(service.store.run(holder.run.id)?.status !== "completed", true);

  fs.writeFileSync(release, "go");
  await waitStatus(service, holder.worker.id, ["completed"]);
  await waitStatus(service, earlier.worker.id, ["completed"]);
  await waitStatus(service, candidate.worker.id, ["completed"]);
});

test("dependent and verification tasks stay on the existing lock path", async (t) => {
  await t.test("dependsOn", async (subtest) => {
    const root = temporaryRoot("worker-auto-depends-");
    const release = path.join(root, "release");
    const { service, project, data } = createService(subtest, root, {
      TEST_SCENARIO: "hold",
      TEST_RELEASE_FILE: release,
    });
    initRepo(project);
    setConcurrency(service, "pi", 4);
    const secondOwner = registerParent(service, project, "parent-2");
    const query = {
      projectId: "project-1",
      parentSessionId: "parent-2",
      limit: 100,
    };

    await service.submitTasks(secondOwner, {
      planId: "plan-upstream",
      tasks: [
        taskItem("W", {
          writePaths: ["src/dep.txt"],
          prompt: "produce the dependency artifact",
        }),
      ],
    });
    await waitFor(
      () => service.taskPanelResult(query, "W"),
      (detail) =>
        detail.summary.runId !== null &&
        service.store.run(detail.summary.runId)?.status === "running",
    );
    fs.writeFileSync(release, "go");
    const upstream = await waitFor(
      () => service.taskPanelResult(query, "W").summary,
      (summary) => summary.status === "review",
    );
    await waitStatus(service, upstream.workerId!, ["completed"]);
    fs.rmSync(release, { force: true });
    fs.writeFileSync(path.join(project, "src/dep.txt"), "dependency\n");
    service.updateTask(secondOwner, {
      taskId: "W",
      version: upstream.version,
      runId: upstream.runId,
      action: "accept",
      artifacts: [{ path: "src/dep.txt" }],
    });

    const holder = await service.start(
      "owner-1",
      startInput({ requestId: "dependency-holder", writePaths: ["src/hold"] }),
    );
    await waitStarted(service, holder.worker.id, holder.run.id);
    const worktreeCalls = trackWorktreeResolves(service);

    await service.submitTasks(secondOwner, {
      planId: "plan-dependent",
      tasks: [
        taskItem("D", {
          dependsOn: ["W"],
          writePaths: ["src"],
          prompt: "consume the dirty-root dependency artifact",
        }),
      ],
    });
    const dependent = await waitFor(
      () => service.taskPanelResult(query, "D"),
      (detail) => detail.summary.runId !== null,
    );
    const queuedWorker = service.store.worker(dependent.summary.workerId!);
    assert.ok(queuedWorker);
    await proveDispatchPassed(service, project);
    assert.equal(service.store.run(dependent.summary.runId!)?.status, "queued");
    assert.equal(queuedWorker.workspace.mode, "existing");
    assert.equal(queuedWorker.cwd, fs.realpathSync(project));
    assert.equal(worktreeCalls.has(queuedWorker.id), false);
    assert.equal(fs.existsSync(worktreePath(data, queuedWorker.id)), false);

    fs.writeFileSync(release, "go");
    await waitStatus(service, holder.worker.id, ["completed"]);
    const finished = await waitFor(
      () => service.taskPanelResult(query, "D"),
      (detail) => detail.summary.status === "review",
    );
    const worker = service.store.worker(finished.summary.workerId!);
    assert.ok(worker);
    assert.equal(worker.workspace.mode, "existing");
    assert.equal(worker.cwd, fs.realpathSync(project));
    assert.equal(worktreeCalls.has(worker.id), false);
    assert.equal(fs.existsSync(worktreePath(data, worker.id)), false);
    const attempt = finished.attempts.find(
      (item) => item.runId === finished.summary.runId,
    );
    assert.equal(attempt?.workspace?.mode, "existing");
  });

  await t.test("verificationKey", async (subtest) => {
    const root = temporaryRoot("worker-auto-verification-");
    const release = path.join(root, "release");
    const { service, project } = createService(subtest, root, {
      TEST_SCENARIO: "hold",
      TEST_RELEASE_FILE: release,
    });
    initRepo(project);
    setConcurrency(service, "pi", 4);
    const secondOwner = registerParent(service, project, "parent-2");
    const query = {
      projectId: "project-1",
      parentSessionId: "parent-2",
      limit: 100,
    };
    const holder = await service.start(
      "owner-1",
      startInput({ requestId: "verify-holder", writePaths: ["src"] }),
    );
    await waitStarted(service, holder.worker.id, holder.run.id);
    const worktreeCalls = trackWorktreeResolves(service);

    await service.submitTasks(secondOwner, {
      planId: "plan-verify",
      tasks: [
        taskItem("V", {
          verificationKey: "shared-check",
          writePaths: ["src"],
          prompt: "verify the shared target",
        }),
      ],
    });
    const queued = await waitFor(
      () => service.taskPanelResult(query, "V"),
      (detail) => detail.summary.runId !== null,
    );
    await proveDispatchPassed(service, project);
    assert.equal(service.store.run(queued.summary.runId!)?.status, "queued");
    const queuedWorker = service.store.worker(queued.summary.workerId!);
    assert.equal(queuedWorker?.workspace.mode, "existing");
    assert.equal(worktreeCalls.has(queuedWorker!.id), false);

    fs.writeFileSync(release, "go");
    await waitStatus(service, holder.worker.id, ["completed"]);
    const finished = await waitFor(
      () => service.taskPanelResult(query, "V"),
      (detail) => detail.summary.status === "review",
    );
    const worker = service.store.worker(finished.summary.workerId!);
    assert.ok(worker);
    assert.equal(worker.workspace.mode, "existing");
    assert.equal(worker.cwd, fs.realpathSync(project));
    assert.equal(worktreeCalls.has(worker.id), false);
    const attempt = finished.attempts.find(
      (item) => item.runId === finished.summary.runId,
    );
    assert.equal(attempt?.workspace?.mode, "existing");
    assert.equal(attempt?.inputVersion, null);
  });
});

test("non-Git, subdirectory, absolute, escaping, and external-worktree cases stay on the lock path", async (t) => {
  for (const scenario of [
    "non-git",
    "subdirectory",
    "absolute",
    "escaping",
    "symlink",
    "external-worktree",
  ] as const) {
    await t.test(scenario, async (subtest) => {
      const root = temporaryRoot(`worker-auto-${scenario}-`);
      const release = path.join(root, "release");
      const { service, project, data } = createService(subtest, root, {
        TEST_SCENARIO: "hold",
        TEST_RELEASE_FILE: release,
      });
      setConcurrency(service, "pi", 4);
      if (scenario !== "non-git") initRepo(project);
      const secondOwner = registerParent(service, project, "parent-2");
      const worktreeCalls = trackWorktreeResolves(service);
      let external = "";
      if (scenario === "external-worktree") {
        external = path.join(root, "external");
        git(project, "worktree", "add", "-q", "-b", "external-test", external, "HEAD");
      }
      const holder = await service.start(
        "owner-1",
        startInput({
          requestId: `${scenario}-holder`,
          writePaths:
            scenario === "external-worktree"
              ? [path.join(external, "src")]
              : ["src"],
          workspace: { mode: "existing" },
        }),
      );
      await waitStarted(service, holder.worker.id, holder.run.id);

      let workspace: { mode: "existing"; cwd?: string } = { mode: "existing" };
      let writePaths = ["src/new.ts"];
      if (scenario === "subdirectory") {
        workspace = { mode: "existing", cwd: "src" };
        writePaths = ["new.ts"];
      } else if (scenario === "absolute") {
        writePaths = [path.join(project, "src/new.ts")];
      } else if (scenario === "escaping") {
        writePaths = ["src/new.ts", "../outside.txt"];
      } else if (scenario === "symlink") {
        fs.mkdirSync(path.join(project, "real"), { recursive: true });
        fs.symlinkSync("real", path.join(project, "alias"), "dir");
        writePaths = ["src/new.ts", "alias/new.ts"];
        fs.rmSync(path.join(project, "real"), { recursive: true, force: true });
        fs.mkdirSync(path.join(root, "outside"), { recursive: true });
        fs.symlinkSync(path.join(root, "outside"), path.join(project, "real"), "dir");
      } else if (scenario === "external-worktree") {
        workspace = { mode: "existing", cwd: external };
        writePaths = ["src/new.ts"];
      }

      const candidate = await service.start(
        secondOwner,
        startInput({
          requestId: `${scenario}-candidate`,
          workspace,
          writePaths,
        }),
      );
      await proveDispatchPassed(service, project);
      const worker = service.store.worker(candidate.worker.id);
      assert.equal(service.store.run(candidate.run.id)?.status, "queued");
      assert.ok(worker);
      assert.equal(worker.workspace.mode, "existing");
      assert.equal(worktreeCalls.has(worker.id), false);
      assert.equal(fs.existsSync(worktreePath(data, worker.id)), false);

      fs.writeFileSync(release, "go");
      await waitStatus(service, holder.worker.id, ["completed"]);
      await waitStatus(service, candidate.worker.id, ["completed"]);
      const finalWorker = service.store.worker(worker.id);
      assert.equal(finalWorker?.workspace.mode, "existing");
      assert.equal(worktreeCalls.has(worker.id), false);
      assert.equal(fs.existsSync(worktreePath(data, worker.id)), false);
    });
  }
});

test("creation failure is surfaced once and never launches natively or loops", async (t) => {
  const root = temporaryRoot("worker-auto-failure-");
  const { service, project, data } = createService(t, root, {
    TEST_SCENARIO: "hold",
    TEST_RELEASE_FILE: path.join(root, "release"),
  });
  initRepo(project);
  setConcurrency(service, "pi", 4);
  const secondOwner = registerParent(service, project, "parent-2");
  const holder = await service.start(
    "owner-1",
    startInput({ requestId: "failure-holder", writePaths: ["src"] }),
  );
  await waitStarted(service, holder.worker.id, holder.run.id);

  const failed = await service.start(
    secondOwner,
    startInput({ requestId: "failure-candidate", writePaths: ["src/new.ts"] }),
  );
  assert.equal(service.store.run(failed.run.id)?.status, "queued");
  git(project, "branch", `cloudcli-worker/${failed.worker.id}`);
  fs.writeFileSync(path.join(root, "release"), "go");

  const run = await waitFor(
    () => service.store.run(failed.run.id),
    (value) => value?.status === "failed",
  );
  assert.equal(run?.error?.code, "GIT_FAILED");
  assert.equal(service.store.runs(failed.worker.id).length, 1);
  assert.equal(fs.existsSync(worktreePath(data, failed.worker.id)), false);
  assert.equal(
    fs.existsSync(
      path.join(data, "logs", failed.worker.id, failed.run.id, "prompt.md"),
    ),
    false,
  );
  await proveDispatchPassed(service, project);
  assert.equal(service.store.runs(failed.worker.id).length, 1);
  assert.equal(fs.existsSync(worktreePath(data, failed.worker.id)), false);
});

test("a promoted worktree rechecks writePaths to reject a HEAD symlink escape", async (t) => {
  const root = temporaryRoot("worker-auto-head-symlink-");
  const release = path.join(root, "release");
  const { service, project, data } = createService(t, root, {
    TEST_SCENARIO: "hold",
    TEST_RELEASE_FILE: release,
  });
  git(project, "init", "-q");
  fs.writeFileSync(path.join(project, "README.md"), "base\n");
  fs.mkdirSync(path.join(root, "outside"), { recursive: true });
  fs.symlinkSync("../outside", path.join(project, "src"), "dir");
  git(project, "add", "-A");
  git(project, "commit", "-qm", "base");
  fs.unlinkSync(path.join(project, "src"));
  fs.mkdirSync(path.join(project, "src"), { recursive: true });
  fs.mkdirSync(path.join(data, "worktrees", "outside"), { recursive: true });
  setConcurrency(service, "pi", 4);
  const secondOwner = registerParent(service, project, "parent-2");

  const holder = await service.start(
    "owner-1",
    startInput({ requestId: "symlink-holder", writePaths: ["src"] }),
  );
  await waitStarted(service, holder.worker.id, holder.run.id);
  const candidate = await service.start(
    secondOwner,
    startInput({ requestId: "symlink-candidate", writePaths: ["src/new.ts"] }),
  );
  const failed = await waitFor(
    () => service.store.run(candidate.run.id),
    (run) => run?.status === "failed",
  );
  assert.equal(failed?.error?.code, "WORKTREE_WRITE_ESCAPE");
  const worker = service.store.worker(candidate.worker.id);
  assert.ok(worker);
  assert.equal(worker.workspace.mode, "existing");
  assert.equal(worker.cwd, fs.realpathSync(project));
  assert.equal(fs.existsSync(worktreePath(data, worker.id)), false);
  assert.equal(
    fs.existsSync(
      path.join(data, "logs", worker.id, candidate.run.id, "prompt.md"),
    ),
    false,
  );

  fs.writeFileSync(release, "go");
  await waitStatus(service, holder.worker.id, ["completed"]);
});

test("continue rework keeps the worktree while fresh rework re-evaluates promotion", async (t) => {
  const root = temporaryRoot("worker-auto-rework-");
  const releaseHolder = path.join(root, "release-holder");
  const releaseFirst = path.join(root, "release-first");
  const releaseContinue = path.join(root, "release-continue");
  const releaseFresh = path.join(root, "release-fresh");
  const { service, project, env } = createService(t, root, {
    TEST_SCENARIO: "hold",
    TEST_RELEASE_FILE: releaseHolder,
  });
  const head = initRepo(project);
  setConcurrency(service, "pi", 4);
  const secondOwner = registerParent(service, project, "parent-2");

  const holder = await service.start(
    "owner-1",
    startInput({ requestId: "rework-holder", writePaths: ["src"] }),
  );
  await waitStarted(service, holder.worker.id, holder.run.id);

  env.TEST_RELEASE_FILE = releaseFirst;
  await service.submitTasks(secondOwner, {
    planId: "plan-rework",
    tasks: [
      taskItem("T", {
        writePaths: ["src/new.ts"],
        prompt: "first attempt",
      }),
    ],
  });
  const query = { projectId: "project-1", parentSessionId: "parent-2", limit: 100 };
  const first = await waitFor(
    () => service.taskPanelResult(query, "T").summary,
    (summary) => summary.status === "running" && summary.runId !== null,
  );
  await waitStarted(service, first.workerId!, first.runId!);
  const firstWorker = service.store.worker(first.workerId!);
  assert.ok(firstWorker);
  assert.equal(firstWorker.workspace.mode, "worktree");
  assert.equal(firstWorker.workspace.baseCommit, head);
  const firstCwd = firstWorker.cwd;
  const firstRunId = first.runId!;

  fs.writeFileSync(releaseFirst, "go");
  const firstReview = await waitFor(
    () => service.taskPanelResult(query, "T").summary,
    (summary) => summary.status === "review",
  );

  env.TEST_RELEASE_FILE = releaseContinue;
  service.updateTask(secondOwner, {
    taskId: "T",
    version: firstReview.version,
    runId: firstReview.runId,
    action: "rework",
    mode: "continue",
    notes: "continue in the same isolated checkout",
  });
  const continued = await waitFor(
    () => service.taskPanelResult(query, "T").summary,
    (summary) =>
      summary.status === "running" &&
      summary.runId !== null &&
      summary.runId !== firstRunId,
  );
  await waitStarted(service, continued.workerId!, continued.runId!);
  const continuedWorker = service.store.worker(continued.workerId!);
  assert.ok(continuedWorker);
  assert.equal(continuedWorker.id, firstWorker.id);
  assert.equal(continuedWorker.cwd, firstCwd);
  assert.equal(continuedWorker.workspace.path, firstCwd);
  assert.equal(continuedWorker.workspace.mode, "worktree");

  fs.writeFileSync(releaseContinue, "go");
  const continuedReview = await waitFor(
    () => service.taskPanelResult(query, "T").summary,
    (summary) => summary.status === "review",
  );

  env.TEST_RELEASE_FILE = releaseFresh;
  service.updateTask(secondOwner, {
    taskId: "T",
    version: continuedReview.version,
    runId: continuedReview.runId,
    action: "rework",
    mode: "fresh",
    notes: "start again from the original existing request",
  });
  const fresh = await waitFor(
    () => service.taskPanelResult(query, "T").summary,
    (summary) =>
      summary.status === "running" &&
      summary.runId !== null &&
      summary.workerId !== firstWorker.id,
  );
  await waitStarted(service, fresh.workerId!, fresh.runId!);
  const freshWorker = service.store.worker(fresh.workerId!);
  assert.ok(freshWorker);
  assert.notEqual(freshWorker.id, firstWorker.id);
  assert.equal(freshWorker.workspace.mode, "worktree");
  assert.equal(freshWorker.workspace.baseCommit, head);
  assert.equal(freshWorker.workspace.sourcePath, fs.realpathSync(project));
  assert.notEqual(freshWorker.cwd, firstCwd);

  fs.writeFileSync(releaseFresh, "go");
  await waitFor(
    () => service.taskPanelResult(query, "T").summary,
    (summary) => summary.status === "review",
  );
  fs.writeFileSync(releaseHolder, "go");
  await waitStatus(service, holder.worker.id, ["completed"]);
});

test("cancellation during a created worktree leaves run, worker and attempt consistent", async (t) => {
  const root = temporaryRoot("worker-auto-cancel-");
  const release = path.join(root, "release");
  const { service, project, data } = createService(t, root, {
    TEST_SCENARIO: "hold",
    TEST_RELEASE_FILE: release,
  });
  initRepo(project);
  setConcurrency(service, "pi", 4);
  const secondOwner = registerParent(service, project, "parent-2");

  const holder = await service.start(
    "owner-1",
    startInput({ requestId: "cancel-holder", writePaths: ["src"] }),
  );
  await waitStarted(service, holder.worker.id, holder.run.id);

  const query = {
    projectId: "project-1",
    parentSessionId: "parent-2",
    limit: 100,
  };
  const originalResolve = service.workspace.resolve.bind(service.workspace);
  let created!: () => void;
  const creationFinished = new Promise<void>((resolve) => {
    created = resolve;
  });
  let releaseResolve!: () => void;
  const resolveGate = new Promise<void>((resolve) => {
    releaseResolve = resolve;
  });
  service.workspace.resolve = async (id, projectPath, input) => {
    const workspace = await originalResolve(id, projectPath, input);
    if (input.mode === "worktree") {
      created();
      await resolveGate;
    }
    return workspace;
  };
  await service.submitTasks(secondOwner, {
    planId: "plan-cancel",
    tasks: [
      taskItem("C", {
        writePaths: ["src/new.ts"],
        prompt: "cancel while the worktree is being created",
      }),
    ],
  });
  const candidate = await waitFor(
    () => service.taskPanelResult(query, "C"),
    (detail) => detail.summary.runId !== null,
  );
  const workerId = candidate.summary.workerId!;
  const runId = candidate.summary.runId!;
  await waitFor(
    () => service.store.run(runId)?.status,
    (status) => status === "queued",
  );

  await creationFinished;
  const pendingWorker = service.store.worker(workerId);
  assert.ok(pendingWorker);
  assert.equal(pendingWorker.workspace.mode, "existing");
  assert.equal(fs.existsSync(worktreePath(data, workerId)), true);

  await service.cancel({ workerIds: [workerId] });
  assert.equal(service.store.run(runId)?.status, "cancelled");
  const cancelledAttempt = service
    .taskPanelResult(query, "C")
    .attempts.find((attempt) => attempt.runId === runId);
  assert.equal(cancelledAttempt?.workspace?.mode, "existing");

  releaseResolve();
  await waitFor(
    () => service.store.worker(workerId),
    (worker) => worker !== null && !fs.existsSync(worktreePath(data, workerId)),
  );

  const worker = service.store.worker(workerId);
  assert.ok(worker);
  assert.equal(worker.workspace.mode, "existing");
  assert.equal(worker.cwd, fs.realpathSync(project));
  assert.equal(service.store.run(runId)?.status, "cancelled");
  const finalAttempt = service
    .taskPanelResult(query, "C")
    .attempts.find((attempt) => attempt.runId === runId);
  assert.equal(finalAttempt?.workspace?.mode, "existing");
  assert.equal(fs.existsSync(worktreePath(data, workerId)), false);
  assert.equal(
    fs.existsSync(
      path.join(data, "logs", workerId, runId, "prompt.md"),
    ),
    false,
  );
  fs.writeFileSync(release, "go");
  await waitStatus(service, holder.worker.id, ["completed"]);
});

test("a queued run wakes after an awaited promotion fails", async (t) => {
  const root = temporaryRoot("worker-auto-rerun-");
  const release = path.join(root, "release");
  const { service, project, data } = createService(t, root, {
    TEST_SCENARIO: "hold",
    TEST_RELEASE_FILE: release,
  });
  initRepo(project);
  setConcurrency(service, "pi", 4);
  const candidateOwner = registerParent(service, project, "parent-2");
  const laterOwner = registerParent(service, project, "parent-3");

  const holder = await service.start(
    "owner-1",
    startInput({ requestId: "rerun-holder", writePaths: ["src"] }),
  );
  await waitStarted(service, holder.worker.id, holder.run.id);

  const originalResolve = service.workspace.resolve.bind(service.workspace);
  let promotionEntered = false;
  let releasePromotion!: () => void;
  const promotionGate = new Promise<void>((resolve) => {
    releasePromotion = resolve;
  });
  service.workspace.resolve = async (workerId, projectPath, input) => {
    if (input.mode === "worktree") {
      promotionEntered = true;
      await promotionGate;
    }
    return originalResolve(workerId, projectPath, input);
  };

  const candidate = await service.start(
    candidateOwner,
    startInput({
      requestId: "rerun-candidate",
      writePaths: ["src/new.ts"],
    }),
  );
  await waitFor(() => promotionEntered, Boolean);
  git(project, "branch", `cloudcli-worker/${candidate.worker.id}`);

  const later = await service.start(
    laterOwner,
    startInput({ requestId: "rerun-later", writePaths: [] }),
  );
  assert.equal(service.store.run(later.run.id)?.status, "queued");

  releasePromotion();
  const failed = await waitFor(
    () => service.store.run(candidate.run.id),
    (run) => run?.status === "failed",
  );
  assert.equal(failed?.error?.code, "GIT_FAILED");
  await waitStarted(service, later.worker.id, later.run.id);
  assert.ok(
    ["starting", "running"].includes(
      service.store.run(holder.run.id)?.status ?? "",
    ),
  );
  assert.equal(fs.existsSync(worktreePath(data, later.worker.id)), false);

  fs.writeFileSync(release, "go");
  await waitStatus(service, holder.worker.id, ["completed"]);
  await waitStatus(service, later.worker.id, ["completed"]);
});

test("a cancelled stale snapshot entry never launches after an awaited promotion fails", async (t) => {
  const root = temporaryRoot("worker-auto-cancelled-snapshot-");
  const holderRelease = path.join(root, "holder-release");
  const blockerRelease = path.join(root, "blocker-release");
  const { service, project, data, env } = createService(t, root, {
    TEST_SCENARIO: "hold",
    TEST_RELEASE_FILE: holderRelease,
  });
  initRepo(project);
  setConcurrency(service, "pi", 1);
  const sharedOwner = registerParent(service, project, "parent-2");

  const holder = await service.start(
    "owner-1",
    startInput({ requestId: "snapshot-holder", writePaths: ["src"] }),
  );
  await waitStarted(service, holder.worker.id, holder.run.id);
  env.TEST_RELEASE_FILE = blockerRelease;
  const blocker = await service.start(
    sharedOwner,
    startInput({ requestId: "snapshot-blocker", writePaths: ["assets/blocker"] }),
  );
  await waitStarted(service, blocker.worker.id, blocker.run.id);

  const first = await service.start(
    sharedOwner,
    startInput({
      requestId: "snapshot-first",
      writePaths: ["src/first.ts"],
    }),
  );
  const cancelled = await service.start(
    sharedOwner,
    startInput({
      requestId: "snapshot-cancelled",
      writePaths: ["assets/cancelled.ts"],
    }),
  );
  assert.equal(service.store.run(first.run.id)?.status, "queued");
  assert.equal(service.store.run(cancelled.run.id)?.status, "queued");
  git(project, "branch", `cloudcli-worker/${first.worker.id}`);

  const originalResolve = service.workspace.resolve.bind(service.workspace);
  let promotionEntered = false;
  let releasePromotion!: () => void;
  const promotionGate = new Promise<void>((resolve) => {
    releasePromotion = resolve;
  });
  service.workspace.resolve = async (workerId, projectPath, input) => {
    if (input.mode === "worktree") {
      promotionEntered = true;
      await promotionGate;
    }
    return originalResolve(workerId, projectPath, input);
  };
  const dispatch = trackDispatchCycles(service);

  const promotionCycle = dispatch.nextCycle();
  fs.writeFileSync(blockerRelease, "go");
  await waitFor(() => promotionEntered, Boolean);
  await service.cancel({ workerIds: [cancelled.worker.id] });
  assert.equal(service.store.run(cancelled.run.id)?.status, "cancelled");

  releasePromotion();
  await waitFor(
    () => service.store.run(first.run.id)?.status,
    (status) => status === "failed",
  );
  await promotionCycle;
  assert.equal(service.store.run(cancelled.run.id)?.status, "cancelled");
  assert.equal(
    fs.existsSync(
      path.join(
        data,
        "logs",
        cancelled.worker.id,
        cancelled.run.id,
        "prompt.md",
      ),
    ),
    false,
  );

  fs.writeFileSync(holderRelease, "go");
  await waitStatus(service, holder.worker.id, ["completed"]);
});

test("a failed broad candidate does not reserve FIFO in the current snapshot", async (t) => {
  const root = temporaryRoot("worker-auto-fifo-failure-");
  const release = path.join(root, "release");
  const { service, project, data } = createService(t, root, {
    TEST_SCENARIO: "hold",
    TEST_RELEASE_FILE: release,
  });
  initRepo(project);
  setConcurrency(service, "pi", 4);
  const broadOwner = registerParent(service, project, "parent-2");
  const narrowOwner = registerParent(service, project, "parent-3");
  const blockerOwner = registerParent(service, project, "parent-4");

  const holder = await service.start(
    "owner-1",
    startInput({ requestId: "fifo-failure-holder", writePaths: ["src/held.ts"] }),
  );
  await waitStarted(service, holder.worker.id, holder.run.id);

  const originalResolve = service.workspace.resolve.bind(service.workspace);
  let blockerEntered = false;
  let releaseBlocker!: () => void;
  const blockerGate = new Promise<void>((resolve) => {
    releaseBlocker = resolve;
  });
  service.workspace.resolve = async (workerId, projectPath, input) => {
    if (input.mode === "worktree" && !blockerEntered) {
      blockerEntered = true;
      await blockerGate;
    }
    return originalResolve(workerId, projectPath, input);
  };

  const blocker = await service.start(
    blockerOwner,
    startInput({ requestId: "fifo-failure-blocker", writePaths: ["src"] }),
  );
  await waitFor(() => blockerEntered, Boolean);

  const broad = await service.start(
    broadOwner,
    startInput({ requestId: "fifo-failure-broad", writePaths: ["src"] }),
  );
  const narrow = await service.start(
    narrowOwner,
    startInput({
      requestId: "fifo-failure-narrow",
      writePaths: ["src/narrow.ts"],
    }),
  );
  assert.equal(service.store.run(broad.run.id)?.status, "queued");
  assert.equal(service.store.run(narrow.run.id)?.status, "queued");

  service.registerOwner(
    {
      ...owner(project),
      id: broadOwner,
      parentSessionId: "parent-2",
      projectId: "project-1",
      appServerInstanceId: "app-parent-2",
      paused: true,
      pausedReason: "test queue snapshot",
    },
    "token-parent-2-paused",
  );
  service.registerOwner(
    {
      ...owner(project),
      id: narrowOwner,
      parentSessionId: "parent-3",
      projectId: "project-1",
      appServerInstanceId: "app-parent-3",
      paused: true,
      pausedReason: "test queue snapshot",
    },
    "token-parent-3-paused",
  );
  git(project, "branch", `cloudcli-worker/${broad.worker.id}`);

  releaseBlocker();
  await waitStarted(service, blocker.worker.id, blocker.run.id);
  assert.equal(service.store.run(broad.run.id)?.status, "queued");
  assert.equal(service.store.run(narrow.run.id)?.status, "queued");

  service.registerOwner(
    {
      ...owner(project),
      id: broadOwner,
      parentSessionId: "parent-2",
      projectId: "project-1",
      appServerInstanceId: "app-parent-2",
      paused: false,
    },
    "token-parent-2",
  );
  service.registerOwner(
    {
      ...owner(project),
      id: narrowOwner,
      parentSessionId: "parent-3",
      projectId: "project-1",
      appServerInstanceId: "app-parent-3",
      paused: false,
    },
    "token-parent-3",
  );
  await service.setOwnerPaused(narrowOwner, false);

  const failed = await waitFor(
    () => service.store.run(broad.run.id),
    (run) => run?.status === "failed",
  );
  assert.equal(failed?.error?.code, "GIT_FAILED");
  await waitStarted(service, narrow.worker.id, narrow.run.id);
  const narrowWorker = service.store.worker(narrow.worker.id);
  assert.ok(narrowWorker);
  assert.equal(narrowWorker.workspace.mode, "existing");
  assert.equal(narrowWorker.cwd, fs.realpathSync(project));
  assert.equal(fs.existsSync(worktreePath(data, narrow.worker.id)), false);
  assert.ok(
    ["starting", "running"].includes(
      service.store.run(holder.run.id)?.status ?? "",
    ),
  );

  fs.writeFileSync(release, "go");
  for (const started of [holder, blocker, narrow]) {
    await waitStatus(service, started.worker.id, ["completed"]);
  }
});

test("a repository with no commit stays on the existing lock path", async (t) => {
  const root = temporaryRoot("worker-auto-empty-head-");
  const release = path.join(root, "release");
  const { service, project, data } = createService(t, root, {
    TEST_SCENARIO: "hold",
    TEST_RELEASE_FILE: release,
  });
  git(project, "init", "-q");
  setConcurrency(service, "pi", 4);
  const secondOwner = registerParent(service, project, "parent-2");
  const worktreeCalls = trackWorktreeResolves(service);

  const holder = await service.start(
    "owner-1",
    startInput({ requestId: "empty-head-holder", writePaths: ["src"] }),
  );
  await waitStarted(service, holder.worker.id, holder.run.id);

  const candidate = await service.start(
    secondOwner,
    startInput({
      requestId: "empty-head-candidate",
      writePaths: ["src/new.ts"],
    }),
  );
  await proveDispatchPassed(service, project);
  const queuedWorker = service.store.worker(candidate.worker.id);
  assert.equal(service.store.run(candidate.run.id)?.status, "queued");
  assert.ok(queuedWorker);
  assert.equal(queuedWorker.workspace.mode, "existing");
  assert.equal(queuedWorker.cwd, fs.realpathSync(project));
  assert.equal(worktreeCalls.has(queuedWorker.id), false);
  assert.equal(fs.existsSync(worktreePath(data, queuedWorker.id)), false);

  fs.writeFileSync(release, "go");
  await waitStatus(service, holder.worker.id, ["completed"]);
  await waitStatus(service, candidate.worker.id, ["completed"]);
  const startedWorker = service.store.worker(queuedWorker.id);
  assert.equal(service.store.run(candidate.run.id)?.error, null);
  assert.equal(startedWorker?.workspace.mode, "existing");
  assert.equal(startedWorker?.cwd, fs.realpathSync(project));
  assert.equal(worktreeCalls.has(queuedWorker.id), false);
  assert.equal(fs.existsSync(worktreePath(data, queuedWorker.id)), false);
});

test("read-only, disjoint, and already-worktree runs do not auto-promote", async (t) => {
  const root = temporaryRoot("worker-auto-non-conflicts-");
  const release = path.join(root, "release");
  const { service, project, data } = createService(t, root, {
    TEST_SCENARIO: "hold",
    TEST_RELEASE_FILE: release,
  });
  initRepo(project);
  setConcurrency(service, "pi", 4);
  const readOnlyOwner = registerParent(service, project, "parent-2");
  const disjointOwner = registerParent(service, project, "parent-3");
  const worktreeOwner = registerParent(service, project, "parent-4");
  const worktreeCalls = trackWorktreeResolves(service);

  const holder = await service.start(
    "owner-1",
    startInput({ requestId: "non-conflict-holder", writePaths: ["src/a"] }),
  );
  await waitStarted(service, holder.worker.id, holder.run.id);

  const readOnly = await service.start(
    readOnlyOwner,
    startInput({ requestId: "read-only", writePaths: [] }),
  );
  await waitStarted(service, readOnly.worker.id, readOnly.run.id);
  const disjoint = await service.start(
    disjointOwner,
    startInput({ requestId: "disjoint", writePaths: ["assets"] }),
  );
  await waitStarted(service, disjoint.worker.id, disjoint.run.id);
  for (const started of [readOnly, disjoint]) {
    const worker = service.store.worker(started.worker.id);
    assert.ok(worker);
    assert.equal(worker.workspace.mode, "existing");
    assert.equal(worker.cwd, fs.realpathSync(project));
    assert.equal(fs.existsSync(worktreePath(data, worker.id)), false);
  }

  const explicit = await service.start(
    worktreeOwner,
    startInput({
      requestId: "already-worktree",
      workspace: { mode: "worktree" },
      writePaths: [path.join(project, "src/a")],
    }),
  );
  await proveDispatchPassed(service, project);
  const explicitWorker = service.store.worker(explicit.worker.id);
  assert.ok(explicitWorker);
  assert.equal(explicitWorker.workspace.mode, "worktree");
  assert.equal(explicitWorker.workspace.createdByPlugin, true);
  assert.equal(worktreeCalls.get(explicitWorker.id), 1);
  assert.equal(service.store.run(explicit.run.id)?.status, "queued");
  assert.equal(
    fs.readdirSync(path.join(data, "worktrees")).filter(
      (name) => name === explicitWorker.id,
    ).length,
    1,
  );

  fs.writeFileSync(release, "go");
  for (const started of [holder, readOnly, disjoint, explicit]) {
    await waitStatus(service, started.worker.id, ["completed"]);
  }
  const finalExplicit = service.store.worker(explicitWorker.id);
  assert.equal(finalExplicit?.workspace.mode, "worktree");
  assert.equal(worktreeCalls.get(explicitWorker.id), 1);
  assert.equal(
    fs.readdirSync(path.join(data, "worktrees")).filter(
      (name) => name === explicitWorker.id,
    ).length,
    1,
  );
  for (const started of [readOnly, disjoint]) {
    assert.equal(service.store.worker(started.worker.id)?.workspace.mode, "existing");
    assert.equal(worktreeCalls.has(started.worker.id), false);
  }
});

test("concurrency saturation stays queued instead of promoting", async (t) => {
  const root = temporaryRoot("worker-auto-concurrency-");
  const releaseHolder = path.join(root, "release-holder");
  const releaseBlocker = path.join(root, "release-blocker");
  const releaseCandidate = path.join(root, "release-candidate");
  const { service, project, data, env } = createService(t, root, {
    TEST_SCENARIO: "hold",
    TEST_RELEASE_FILE: releaseHolder,
  });
  initRepo(project);
  setConcurrency(service, "pi", 1);
  const secondOwner = registerParent(service, project, "parent-2");
  const worktreeCalls = trackWorktreeResolves(service);

  const holder = await service.start(
    "owner-1",
    startInput({ requestId: "conc-holder", writePaths: ["src"] }),
  );
  await waitStarted(service, holder.worker.id, holder.run.id);
  env.TEST_RELEASE_FILE = releaseBlocker;
  const blocker = await service.start(
    secondOwner,
    startInput({ requestId: "conc-blocker", writePaths: ["assets"] }),
  );
  await waitStarted(service, blocker.worker.id, blocker.run.id);
  env.TEST_RELEASE_FILE = releaseCandidate;
  const candidate = await service.start(
    secondOwner,
    startInput({ requestId: "conc-candidate", writePaths: ["src"] }),
  );
  await proveDispatchPassed(service, project);
  const worker = service.store.worker(candidate.worker.id);
  assert.equal(service.store.run(candidate.run.id)?.status, "queued");
  assert.ok(worker);
  assert.equal(worker.workspace.mode, "existing");
  assert.equal(worker.cwd, fs.realpathSync(project));
  assert.equal(worktreeCalls.has(worker.id), false);
  assert.equal(fs.existsSync(worktreePath(data, worker.id)), false);

  fs.writeFileSync(releaseHolder, "go");
  await waitStatus(service, holder.worker.id, ["completed"]);
  assert.equal(service.store.run(candidate.run.id)?.status, "queued");
  assert.equal(service.store.worker(worker.id)?.workspace.mode, "existing");
  fs.writeFileSync(releaseBlocker, "go");
  fs.writeFileSync(releaseCandidate, "go");
  for (const started of [blocker, candidate]) {
    await waitStatus(service, started.worker.id, ["completed"]);
  }
  const finalWorker = service.store.worker(worker.id);
  assert.equal(finalWorker?.workspace.mode, "existing");
  assert.equal(worktreeCalls.has(worker.id), false);
  assert.equal(fs.existsSync(worktreePath(data, worker.id)), false);
});

test("a paused owner is skipped before write-worktree promotion", async (t) => {
  const root = temporaryRoot("worker-auto-paused-");
  const releaseHolder = path.join(root, "release-holder");
  const releaseBlocker = path.join(root, "release-blocker");
  const releaseCandidate = path.join(root, "release-candidate");
  const { service, project, data, env } = createService(t, root, {
    TEST_SCENARIO: "hold",
    TEST_RELEASE_FILE: releaseHolder,
  });
  initRepo(project);
  setConcurrency(service, "pi", 1);
  const secondOwner = registerParent(service, project, "parent-2");
  const worktreeCalls = trackWorktreeResolves(service);

  const holder = await service.start(
    "owner-1",
    startInput({ requestId: "pause-holder", writePaths: ["src"] }),
  );
  await waitStarted(service, holder.worker.id, holder.run.id);
  env.TEST_RELEASE_FILE = releaseBlocker;
  const blocker = await service.start(
    secondOwner,
    startInput({ requestId: "pause-blocker", writePaths: ["assets"] }),
  );
  await waitStarted(service, blocker.worker.id, blocker.run.id);
  env.TEST_RELEASE_FILE = releaseCandidate;
  const candidate = await service.start(
    secondOwner,
    startInput({ requestId: "pause-candidate", writePaths: ["src"] }),
  );

  service.registerOwner(
    {
      ...owner(project),
      id: secondOwner,
      parentSessionId: "parent-2",
      projectId: "project-1",
      appServerInstanceId: "app-parent-2",
      paused: true,
      pausedReason: "test pause",
    },
    "token-parent-2-paused",
  );
  fs.writeFileSync(releaseHolder, "go");
  fs.writeFileSync(releaseBlocker, "go");
  fs.writeFileSync(releaseCandidate, "go");
  await waitStatus(service, blocker.worker.id, ["completed"]);
  await waitStatus(service, holder.worker.id, ["completed"]);
  await proveDispatchPassed(service, project);
  const worker = service.store.worker(candidate.worker.id);
  assert.equal(service.store.run(candidate.run.id)?.status, "queued");
  assert.ok(worker);
  assert.equal(worker.workspace.mode, "existing");
  assert.equal(worktreeCalls.has(worker.id), false);
  assert.equal(fs.existsSync(worktreePath(data, worker.id)), false);

  service.registerOwner(
    {
      ...owner(project),
      id: secondOwner,
      parentSessionId: "parent-2",
      projectId: "project-1",
      appServerInstanceId: "app-parent-2",
      paused: false,
    },
    "token-parent-2",
  );
  await proveDispatchPassed(service, project);
  await waitStatus(service, candidate.worker.id, ["completed"]);
  const finalWorker = service.store.worker(worker.id);
  assert.equal(finalWorker?.workspace.mode, "existing");
  assert.equal(worktreeCalls.has(worker.id), false);
  assert.equal(fs.existsSync(worktreePath(data, worker.id)), false);
});

test("AGY cooldown is checked before promotion", async (t) => {
  const root = temporaryRoot("worker-auto-agy-cooldown-");
  const releaseHolder = path.join(root, "release-holder");
  const { service, project, data } = createService(t, root, {
    TEST_SCENARIO: "hold",
    TEST_RELEASE_FILE: releaseHolder,
  });
  initRepo(project);
  setConcurrency(service, "pi", 4);
  extraConfig(service, agyConfig("agy-auto"));
  const secondOwner = registerParent(service, project, "parent-2");
  const worktreeCalls = trackWorktreeResolves(service);

  const holder = await service.start(
    "owner-1",
    startInput({ requestId: "cooldown-holder", writePaths: ["src"] }),
  );
  await waitStarted(service, holder.worker.id, holder.run.id);
  const blocker = await service.start(
    secondOwner,
    startInput({
      type: "agy",
      configId: "agy-auto",
      requestId: "cooldown-blocker",
      prompt: "[scenario:hang] hold the AGY slot",
      writePaths: ["assets"],
    }),
  );
  await waitStarted(service, blocker.worker.id, blocker.run.id);
  const candidate = await service.start(
    secondOwner,
    startInput({
      type: "agy",
      configId: "agy-auto",
      requestId: "cooldown-candidate",
      prompt: "candidate work",
      writePaths: ["src"],
    }),
  );
  assert.equal(service.store.run(candidate.run.id)?.status, "queued");

  setGlobalCooldown(data, "agy", Date.now() + 60_000);
  await service.cancel({ workerIds: [blocker.worker.id] });
  await waitStatus(service, blocker.worker.id, ["cancelled"]);
  await proveDispatchPassed(service, project);
  const worker = service.store.worker(candidate.worker.id);
  assert.equal(service.store.run(candidate.run.id)?.status, "queued");
  assert.ok(worker);
  assert.equal(worker.workspace.mode, "existing");
  assert.equal(worktreeCalls.has(worker.id), false);
  assert.equal(fs.existsSync(worktreePath(data, worker.id)), false);

  setGlobalCooldown(data, "agy", null);
  await service.cancel({ workerIds: [candidate.worker.id] });
  fs.writeFileSync(releaseHolder, "go");
  await waitStatus(service, holder.worker.id, ["completed"]);
});

test("magpie profile mismatch is checked before promotion", async (t) => {
  const root = temporaryRoot("worker-auto-magpie-profile-");
  const { service, project, data } = createService(t, root, {
    TEST_SCENARIO: "hold-turn",
    TEST_TURN_DELAY_MS: "2500",
  });
  initRepo(project);
  extraConfig(service, magpieConfig("magpie-a"));
  extraConfig(service, magpieConfig("magpie-b"));
  const secondOwner = registerParent(service, project, "parent-2");
  const worktreeCalls = trackWorktreeResolves(service);

  const holder = await service.start(
    "owner-1",
    startInput({
      type: "codex-magpie",
      configId: "magpie-a",
      requestId: "magpie-profile-holder",
      writePaths: ["src"],
    }),
  );
  await waitStarted(service, holder.worker.id, holder.run.id);
  const blocker = await service.start(
    secondOwner,
    startInput({
      type: "codex-magpie",
      configId: "magpie-a",
      requestId: "magpie-profile-blocker",
      writePaths: ["assets"],
    }),
  );
  await waitStarted(service, blocker.worker.id, blocker.run.id);

  const latest = service.settings();
  service.updateSettings({
    configs: latest.configs,
    defaultConfigId: latest.defaultConfigId,
    codexMagpieExtraArgs: "model_context_window=300000",
  });
  const candidate = await service.start(
    secondOwner,
    startInput({
      type: "codex-magpie",
      configId: "magpie-b",
      requestId: "magpie-profile-candidate",
      writePaths: ["src"],
    }),
  );
  await proveDispatchPassed(service, project);
  const worker = service.store.worker(candidate.worker.id);
  assert.equal(service.store.run(candidate.run.id)?.status, "queued");
  assert.ok(worker);
  assert.equal(worker.workspace.mode, "existing");
  assert.equal(worktreeCalls.has(worker.id), false);
  assert.equal(fs.existsSync(worktreePath(data, worker.id)), false);

  await service.cancel({ workerIds: [candidate.worker.id] });
  await waitStatus(service, holder.worker.id, ["completed"], 8000);
  await waitStatus(service, blocker.worker.id, ["completed"], 8000);
});

test("closing during an awaited promotion does not launch a preserved queued AGY", async (t) => {
  const root = temporaryRoot("worker-auto-closing-");
  const holderRelease = path.join(root, "holder-release");
  const blockerRelease = path.join(root, "blocker-release");
  const { service, project, data, env } = createService(t, root, {
    TEST_SCENARIO: "hold",
    TEST_RELEASE_FILE: holderRelease,
  });
  initRepo(project);
  setConcurrency(service, "pi", 1);
  extraConfig(service, agyConfig("agy-auto"));
  const sharedOwner = registerParent(service, project, "parent-2");
  const agyOwner = registerParent(service, project, "parent-3");

  const holder = await service.start(
    "owner-1",
    startInput({ requestId: "closing-holder", writePaths: ["src"] }),
  );
  await waitStarted(service, holder.worker.id, holder.run.id);
  env.TEST_RELEASE_FILE = blockerRelease;
  const blocker = await service.start(
    sharedOwner,
    startInput({ requestId: "closing-blocker", writePaths: ["assets/blocker"] }),
  );
  await waitStarted(service, blocker.worker.id, blocker.run.id);

  const candidate = await service.start(
    sharedOwner,
    startInput({
      requestId: "closing-candidate",
      writePaths: ["src/candidate.ts"],
    }),
  );
  assert.equal(service.store.run(candidate.run.id)?.status, "queued");

  const originalResolve = service.workspace.resolve.bind(service.workspace);
  let promotionEntered = false;
  let releasePromotion!: () => void;
  const promotionGate = new Promise<void>((resolve) => {
    releasePromotion = resolve;
  });
  service.workspace.resolve = async (workerId, projectPath, input) => {
    if (input.mode === "worktree") {
      promotionEntered = true;
      await promotionGate;
    }
    return originalResolve(workerId, projectPath, input);
  };

  const originalCloseAll = service.closeAll.bind(service);
  let closeAllEntered = false;
  let releaseCloseAll!: () => void;
  const closeAllGate = new Promise<void>((resolve) => {
    releaseCloseAll = resolve;
  });
  service.closeAll = async (reason) => {
    closeAllEntered = true;
    await closeAllGate;
    return originalCloseAll(reason);
  };
  const dispatch = trackDispatchCycles(service);

  env.TEST_SCENARIO = "hang";
  const agyBlocker = await service.start(
    agyOwner,
    startInput({
      type: "agy",
      configId: "agy-auto",
      requestId: "closing-agy-blocker",
      writePaths: [],
    }),
  );
  await waitStarted(service, agyBlocker.worker.id, agyBlocker.run.id);
  const agy = await service.start(
    agyOwner,
    startInput({
      type: "agy",
      configId: "agy-auto",
      requestId: "closing-agy",
      writePaths: [],
    }),
  );
  assert.equal(service.store.run(agy.run.id)?.status, "queued");
  setGlobalCooldown(data, "agy", Date.now() + 60_000);
  const agyBlockerCycle = dispatch.nextCycle();
  await service.cancel({ workerIds: [agyBlocker.worker.id] });
  await agyBlockerCycle;
  assert.equal(service.store.run(agy.run.id)?.status, "queued");
  setGlobalCooldown(data, "agy", null);
  env.TEST_SCENARIO = "hold";

  const promotionCycle = dispatch.nextCycle();
  fs.writeFileSync(blockerRelease, "go");
  await waitFor(() => promotionEntered, Boolean);
  const closing = service.close();
  await waitFor(() => closeAllEntered, Boolean);

  releasePromotion();
  await promotionCycle;
  assert.equal(service.store.run(agy.run.id)?.status, "queued");
  assert.equal(
    fs.existsSync(
      path.join(data, "logs", agy.worker.id, agy.run.id, "prompt.md"),
    ),
    false,
  );

  releaseCloseAll();
  await closing;
});

test("mixed conflicts with a same-session or different-project holder do not promote", async (t) => {
  for (const kind of ["same-session", "different-project"] as const) {
    await t.test(kind, async (subtest) => {
      const root = temporaryRoot(`worker-auto-mixed-${kind}-`);
      const releaseFirst = path.join(root, "release-first");
      const releaseMixed = path.join(root, "release-mixed");
      const releaseCandidate = path.join(root, "release-candidate");
      const { service, project, data, env } = createService(subtest, root, {
        TEST_SCENARIO: "hold",
        TEST_RELEASE_FILE: releaseFirst,
      });
      initRepo(project);
      setConcurrency(service, "pi", 4);
      const secondOwner = registerParent(service, project, "parent-2");
      const worktreeCalls = trackWorktreeResolves(service);
      const thirdOwner =
        kind === "same-session"
          ? secondOwner
          : registerParent(service, project, "parent-3", "project-3");

      const first = await service.start(
        "owner-1",
        startInput({ requestId: `${kind}-first`, writePaths: ["src/a"] }),
      );
      await waitStarted(service, first.worker.id, first.run.id);
      env.TEST_RELEASE_FILE = releaseMixed;
      const mixed = await service.start(
        thirdOwner,
        startInput({ requestId: `${kind}-mixed`, writePaths: ["src/b"] }),
      );
      await waitStarted(service, mixed.worker.id, mixed.run.id);
      env.TEST_RELEASE_FILE = releaseCandidate;
      const candidate = await service.start(
        secondOwner,
        startInput({ requestId: `${kind}-candidate`, writePaths: ["src"] }),
      );
      await proveDispatchPassed(service, project);
      const worker = service.store.worker(candidate.worker.id);
      assert.equal(service.store.run(candidate.run.id)?.status, "queued");
      assert.ok(worker);
      assert.equal(worker.workspace.mode, "existing");
      assert.equal(worker.cwd, fs.realpathSync(project));
      assert.equal(worktreeCalls.has(worker.id), false);
      assert.equal(fs.existsSync(worktreePath(data, worker.id)), false);

      fs.writeFileSync(releaseFirst, "go");
      await waitStatus(service, first.worker.id, ["completed"]);
      assert.equal(service.store.run(candidate.run.id)?.status, "queued");
      assert.equal(service.store.worker(worker.id)?.workspace.mode, "existing");
      assert.equal(worktreeCalls.has(worker.id), false);
      fs.writeFileSync(releaseMixed, "go");
      await waitStatus(service, mixed.worker.id, ["completed"]);
      fs.writeFileSync(releaseCandidate, "go");
      await waitStatus(service, candidate.worker.id, ["completed"]);
      const finalWorker = service.store.worker(worker.id);
      assert.equal(finalWorker?.workspace.mode, "existing");
      assert.equal(worktreeCalls.has(worker.id), false);
      assert.equal(fs.existsSync(worktreePath(data, worker.id)), false);
    });
  }
});

test("a producer with a downstream task stays in the existing checkout and proceeds", async (t) => {
  const root = temporaryRoot("worker-auto-handoff-");
  const releaseHolder = path.join(root, "release-holder");
  const { service, project, data, env } = createService(t, root, {
    TEST_SCENARIO: "hold",
    TEST_RELEASE_FILE: releaseHolder,
  });
  initRepo(project);
  setConcurrency(service, "pi", 4);
  const secondOwner = registerParent(service, project, "parent-2");
  const query = {
    projectId: "project-1",
    parentSessionId: "parent-2",
    limit: 100,
  };
  const holder = await service.start(
    "owner-1",
    startInput({ requestId: "handoff-holder", writePaths: ["src"] }),
  );
  await waitStarted(service, holder.worker.id, holder.run.id);
  env.TEST_SCENARIO = "ok";
  const worktreeCalls = trackWorktreeResolves(service);
  await service.submitTasks(secondOwner, {
    planId: "plan-handoff",
    tasks: [
      taskItem("W", {
        writePaths: ["src"],
        prompt: "produce the handoff artifact",
      }),
      taskItem("D", {
        dependsOn: ["W"],
        writePaths: ["src"],
        prompt: "consume the handoff in the same checkout",
      }),
    ],
  });
  const queued = await waitFor(
    () => service.taskPanelResult(query, "W"),
    (detail) =>
      detail.summary.runId !== null &&
      service.store.run(detail.summary.runId)?.status === "queued",
  );
  const queuedWorker = service.store.worker(queued.summary.workerId!);
  assert.ok(queuedWorker);
  const waiting = service.taskPanelResult(query, "D").summary;
  assert.equal(waiting.status, "waiting");
  assert.equal(waiting.runId, null);
  await proveDispatchPassed(service, project);
  assert.equal(service.store.run(queued.summary.runId!)?.status, "queued");
  assert.equal(queuedWorker.workspace.mode, "existing");
  assert.equal(queuedWorker.cwd, fs.realpathSync(project));
  assert.equal(worktreeCalls.has(queuedWorker.id), false);
  assert.equal(fs.existsSync(worktreePath(data, queuedWorker.id)), false);
  fs.writeFileSync(path.join(queuedWorker.cwd, "src/dep.txt"), "dependency\n");

  fs.writeFileSync(releaseHolder, "go");
  await waitStatus(service, holder.worker.id, ["completed"]);
  const upstream = await waitFor(
    () => service.taskPanelResult(query, "W").summary,
    (summary) => summary.status === "review",
  );
  const producer = service.store.worker(upstream.workerId!);
  assert.ok(producer);
  assert.equal(producer.workspace.mode, "existing");
  assert.equal(producer.cwd, fs.realpathSync(project));
  assert.equal(worktreeCalls.has(producer.id), false);
  assert.equal(fs.existsSync(worktreePath(data, producer.id)), false);

  service.updateTask(secondOwner, {
    taskId: "W",
    version: upstream.version,
    runId: upstream.runId,
    action: "accept",
    artifacts: [{ path: "src/dep.txt" }],
  });
  const finished = await waitFor(
    () => service.taskPanelResult(query, "D"),
    (detail) => detail.summary.status === "review",
  );
  const worker = service.store.worker(finished.summary.workerId!);
  assert.ok(worker);
  assert.equal(worker.workspace.mode, "existing");
  assert.equal(worker.cwd, fs.realpathSync(project));
  assert.equal(worktreeCalls.has(worker.id), false);
  assert.equal(fs.existsSync(worktreePath(data, worker.id)), false);
  const attempt = finished.attempts.find(
    (item) => item.runId === finished.summary.runId,
  );
  assert.equal(attempt?.workspace?.mode, "existing");
  assert.equal(service.store.run(finished.summary.runId!)?.status, "completed");
  assert.equal(
    fs.readFileSync(path.join(project, "src/dep.txt"), "utf8"),
    "dependency\n",
  );
});

test("AGY dispatch-time replan survives auto-worktree promotion", async (t) => {
  const root = temporaryRoot("worker-auto-agy-replan-");
  const payload = path.join(root, "usage.json");
  const releaseHolder = path.join(root, "release-holder");
  const now = Date.parse("2026-11-27T10:00:00Z");
  const reset = new Date(now + 3600_000).toISOString();
  writeAgyUsage(payload, [
    { name: "Gemini Models", buckets: [agyBucket("5h", 0, reset)] },
    {
      name: "Claude and GPT models",
      buckets: [agyBucket("weekly", 1, "1970-01-01T00:00:00Z")],
    },
  ]);
  const quotaExe = path.join(root, "fake-agy-quota.mjs");
  fs.writeFileSync(
    quotaExe,
    "#!/usr/bin/env node\n" +
      "import fs from 'node:fs';\n" +
      "process.stdout.write(fs.readFileSync(" +
      JSON.stringify(payload) +
      ", 'utf8'));\n",
    { mode: 0o755 },
  );
  const { service, project } = createService(
    t,
    root,
    { TEST_SCENARIO: "hold", TEST_RELEASE_FILE: releaseHolder },
    {
      now: () => now,
      executablePaths: {
        agy: quotaExe,
        "agy-acp": agyAcpFixture,
        pi: piFixture,
      },
    },
  );
  const head = initRepo(project);
  setConcurrency(service, "pi", 4);
  extraConfig(service, {
    ...agyConfig("agy-fallback"),
    model: "gemini-4-neon-high",
    agy: { fallbackModel: "claude-sonnet-4-5" },
  });
  await service.refreshAgyQuota();
  const secondOwner = registerParent(service, project, "parent-2");

  const holder = await service.start(
    "owner-1",
    startInput({ requestId: "replan-holder", writePaths: ["src"] }),
  );
  await waitStarted(service, holder.worker.id, holder.run.id);
  const blocker = await service.start(
    secondOwner,
    startInput({
      type: "agy",
      configId: "agy-fallback",
      requestId: "replan-blocker",
      prompt: "[scenario:hang] hold the AGY slot",
      writePaths: ["assets"],
    }),
  );
  await waitStarted(service, blocker.worker.id, blocker.run.id);
  const candidate = await service.start(
    secondOwner,
    startInput({
      type: "agy",
      configId: "agy-fallback",
      requestId: "replan-candidate",
      prompt: "candidate work",
      writePaths: ["src/candidate.ts"],
    }),
  );
  assert.equal(service.store.run(candidate.run.id)?.status, "queued");
  assert.equal(service.store.run(candidate.run.id)?.model, "claude-sonnet-4-5");

  writeAgyUsage(payload, [
    {
      name: "Gemini Models",
      buckets: [agyBucket("5h", 1, "1970-01-01T00:00:00Z")],
    },
    { name: "Claude and GPT models", buckets: [agyBucket("weekly", 0, reset)] },
  ]);
  await service.refreshAgyQuota();
  await service.cancel({ workerIds: [blocker.worker.id] });
  await waitStatus(service, blocker.worker.id, ["cancelled"]);
  const done = await waitStatus(service, candidate.worker.id, ["completed"]);
  const worker = service.store.worker(candidate.worker.id);
  const run = service.store.run(candidate.run.id);
  assert.equal(worker?.workspace.mode, "worktree");
  assert.equal(worker?.workspace.baseCommit, head);
  assert.equal(run?.model, "gemini-4-neon-high");
  assert.match(done.latestRun?.finalText ?? "", /model=gemini-4-neon\b/);

  fs.writeFileSync(releaseHolder, "go");
  await waitStatus(service, holder.worker.id, ["completed"]);
});

test("a stale task and a changed target create no worktree", async (t) => {
  await t.test("stale task", async (subtest) => {
    const root = temporaryRoot("worker-auto-stale-task-");
    const releaseHolder = path.join(root, "release-holder");
    const { service, project, data, env } = createService(subtest, root, {
      TEST_SCENARIO: "hold",
      TEST_RELEASE_FILE: releaseHolder,
    });
    initRepo(project);
    setConcurrency(service, "pi", 1);
    const secondOwner = registerParent(service, project, "parent-2");
    const query = {
      projectId: "project-1",
      parentSessionId: "parent-2",
      limit: 100,
    };
    const holder = await service.start(
      "owner-1",
      startInput({ requestId: "stale-holder", writePaths: ["src"] }),
    );
    await waitStarted(service, holder.worker.id, holder.run.id);
    const blocker = await service.start(
      secondOwner,
      startInput({ requestId: "stale-blocker", writePaths: ["assets"] }),
    );
    await waitStarted(service, blocker.worker.id, blocker.run.id);
    const worktreeCalls = trackWorktreeResolves(service);

    await service.submitTasks(secondOwner, {
      planId: "plan-stale",
      tasks: [
        taskItem("T", {
          writePaths: ["src/candidate.ts"],
          prompt: "stale task",
        }),
      ],
    });
    const pending = await waitFor(
      () => service.taskPanelResult(query, "T"),
      (detail) =>
        detail.summary.runId !== null &&
        service.store.run(detail.summary.runId)?.status === "queued",
    );
    const ledger = (
      service as unknown as {
        taskLedger: {
          update(
            scope: { parentSessionId: string; projectId: string },
            input: {
              taskId: string;
              version: number;
              runId: string;
              action: "abandon";
            },
          ): unknown;
        };
      }
    ).taskLedger;
    ledger.update(
      { parentSessionId: "parent-2", projectId: "project-1" },
      {
        taskId: "T",
        version: pending.summary.version,
        runId: pending.summary.runId!,
        action: "abandon",
      },
    );
    assert.equal(service.store.run(pending.summary.runId!)?.status, "queued");

    env.TEST_SCENARIO = "ok";
    await service.cancel({ workerIds: [blocker.worker.id] });
    await waitStatus(service, blocker.worker.id, ["cancelled"]);
    await proveDispatchPassed(service, project);
    const workerId = pending.summary.workerId!;
    assert.equal(worktreeCalls.has(workerId), false);
    assert.equal(service.store.worker(workerId)?.workspace.mode, "existing");
    assert.equal(fs.existsSync(worktreePath(data, workerId)), false);

    fs.writeFileSync(releaseHolder, "go");
    await waitStatus(service, holder.worker.id, ["completed"]);
    const stale = await waitFor(
      () => service.store.run(pending.summary.runId!),
      (run) => run?.status === "cancelled",
    );
    assert.equal(stale?.error?.code, "TASK_STALE");
    assert.equal(worktreeCalls.has(workerId), false);
    assert.equal(fs.existsSync(worktreePath(data, workerId)), false);
  });

  await t.test("changed target", async (subtest) => {
    const root = temporaryRoot("worker-auto-target-change-");
    const releaseHolder = path.join(root, "release-holder");
    const { service, project, data, env } = createService(subtest, root, {
      TEST_SCENARIO: "hold",
      TEST_RELEASE_FILE: releaseHolder,
    });
    const target = path.join(root, "target");
    const moved = path.join(root, "moved");
    fs.mkdirSync(target, { recursive: true });
    fs.mkdirSync(moved, { recursive: true });
    initRepo(target);
    const catalog = path.join(root, "projects.json");
    const writeCatalog = (dir: string): void => {
      fs.writeFileSync(
        catalog,
        JSON.stringify({
          generatedAt: Date.now(),
          projects: [{ id: "target-id", name: "Target", path: dir }],
        }),
      );
    };
    writeCatalog(target);
    const previous = process.env.CLOUDCLI_PROJECTS_FILE;
    process.env.CLOUDCLI_PROJECTS_FILE = catalog;
    subtest.after(() => {
      if (previous === undefined) delete process.env.CLOUDCLI_PROJECTS_FILE;
      else process.env.CLOUDCLI_PROJECTS_FILE = previous;
    });
    setConcurrency(service, "pi", 1);
    const secondOwner = registerParent(service, project, "parent-2");
    const holder = await service.start(
      "owner-1",
      startInput({
        requestId: "target-holder",
        workspace: { mode: "existing", projectId: "target-id" },
        writePaths: ["src"],
      }),
    );
    await waitStarted(service, holder.worker.id, holder.run.id);
    const blocker = await service.start(
      secondOwner,
      startInput({
        requestId: "target-blocker",
        workspace: { mode: "existing", projectId: "target-id" },
        writePaths: ["assets"],
      }),
    );
    await waitStarted(service, blocker.worker.id, blocker.run.id);
    const worktreeCalls = trackWorktreeResolves(service);
    const candidate = await service.start(
      secondOwner,
      startInput({
        requestId: "target-candidate",
        workspace: { mode: "existing", projectId: "target-id" },
        writePaths: ["src/candidate.ts"],
      }),
    );
    assert.equal(service.store.run(candidate.run.id)?.status, "queued");

    writeCatalog(moved);
    env.TEST_SCENARIO = "ok";
    await service.cancel({ workerIds: [blocker.worker.id] });
    await waitStatus(service, blocker.worker.id, ["cancelled"]);
    await proveDispatchPassed(service, project);
    const failed = await waitFor(
      () => service.store.run(candidate.run.id),
      (run) => run?.status === "failed",
    );
    assert.equal(failed?.error?.code, "PROJECT_PATH_CHANGED");
    assert.equal(worktreeCalls.has(candidate.worker.id), false);
    assert.equal(service.store.worker(candidate.worker.id)?.workspace.mode, "existing");
    assert.equal(
      fs.existsSync(worktreePath(data, candidate.worker.id)),
      false,
    );

    fs.writeFileSync(releaseHolder, "go");
    await waitStatus(service, holder.worker.id, ["completed"]);
  });
});
