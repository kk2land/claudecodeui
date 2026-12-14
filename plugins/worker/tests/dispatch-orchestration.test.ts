import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test, type TestContext } from "node:test";
import type {
  WorkerOwner,
  WorkerRecord,
  WorkerRun,
  WorkerTaskSummary,
  WorkerWorkspace,
} from "../shared/contracts.js";
import { WorkerStore } from "../server/store.js";
import {
  finalAgyTaskOutput,
  isNativeStartFailure,
  parseWorkerAsk,
  TaskDispatcher,
  type TaskActiveWrite,
  type TaskStartSpec,
} from "../server/task-dispatch.js";
import { TaskLedger } from "../server/task-ledger.js";
import { mailInstructions, parseTaskMail } from "../server/task-mail.js";
import { resolveTaskProject, workerProjects } from "../server/task-projects.js";
import { verifyTaskHandoff } from "../server/task-workspace.js";

const GIT_ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
};

function tempDir(t: TestContext, prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function git(cwd: string, args: string[]): string {
  return execFileSync(
    "git",
    [
      "-c",
      "user.name=Dispatch Test",
      "-c",
      "user.email=dispatch@example.com",
      "-c",
      "commit.gpgsign=false",
      "-c",
      "init.defaultBranch=main",
      ...args,
    ],
    {
      cwd,
      encoding: "utf8",
      env: GIT_ENV,
      stdio: ["ignore", "pipe", "pipe"],
    },
  ).trim();
}

function initRepo(t: TestContext, name = "repo"): { repo: string; head: string } {
  const root = tempDir(t, `ocx-dispatch-${name}-`);
  const repo = path.join(root, name);
  fs.mkdirSync(repo, { recursive: true });
  git(repo, ["init", "-q"]);
  fs.writeFileSync(path.join(repo, "README.md"), `base-${name}\n`);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-qm", "init"]);
  return { repo, head: git(repo, ["rev-parse", "HEAD"]) };
}

function makeOwner(
  projectId: string,
  projectPath: string,
  parentSessionId = "parent-1",
): WorkerOwner {
  return {
    id: `owner-${projectId}`,
    parentSessionId,
    projectId,
    projectPath,
    userId: null,
    appServerInstanceId: "app-1",
    paused: false,
  };
}

function makeRun(
  workerId: string,
  runId: string,
  overrides: Partial<WorkerRun> = {},
): WorkerRun {
  return {
    id: runId,
    workerId,
    requestId: `req-${runId}`,
    status: "running",
    startedAt: "2026-12-14T00:00:00.000Z",
    finishedAt: null,
    model: null,
    provider: null,
    effort: null,
    timeoutSeconds: 600,
    home: "/tmp",
    sessionsRoot: "/tmp",
    nativeSessionId: null,
    nativeSessionFile: null,
    exitCode: null,
    finalText: null,
    error: null,
    usage: null,
    progress: {
      steps: null,
      phase: "running",
      currentTool: null,
      lastEventAt: null,
      softReminderSentAt: null,
      hardTimeoutAt: null,
    },
    ...overrides,
  };
}

function makeWorker(
  owner: WorkerOwner,
  workerId: string,
  workspace: WorkerWorkspace,
  overrides: Partial<WorkerRecord> = {},
): WorkerRecord {
  return {
    id: workerId,
    type: "pi",
    configId: "pi-default",
    configName: "pi default",
    taskName: "task",
    ownerId: owner.id,
    parentSessionId: owner.parentSessionId,
    projectId: owner.projectId,
    projectPath: owner.projectPath,
    writePaths: [],
    workspace,
    cwd: workspace.path,
    createdAt: "2026-12-14T00:00:00.000Z",
    latestRun: null,
    ...overrides,
  };
}

function createHarness(
  t: TestContext,
  owner: WorkerOwner,
  options: {
    blockedProjectIds?: string[] | (() => string[]);
    activeWrites?: () => TaskActiveWrite[];
  } = {},
) {
  const blockedIds = () =>
    typeof options.blockedProjectIds === "function"
      ? options.blockedProjectIds()
      : (options.blockedProjectIds ?? []);
  const dataDir = tempDir(t, "ocx-dispatch-store-");
  const store = new WorkerStore(dataDir);
  t.after(() => store.close());
  const ledger = new TaskLedger(store);
  const workers = new Map<string, WorkerRecord>();
  const started: { spec: TaskStartSpec; worker: WorkerRecord; run: WorkerRun }[] = [];
  const blocked: WorkerTaskSummary[] = [];
  let seq = 0;

  const dispatcher = new TaskDispatcher({
    ledger,
    now: () => Date.now(),
    ownerFor: (scope) =>
      scope.parentSessionId === owner.parentSessionId &&
      scope.projectId === owner.projectId
        ? owner
        : null,
    workerFor: (id) => workers.get(id) ?? null,
    projectPath: (currentOwner, workspace) =>
      resolveTaskProject(currentOwner, workspace, blockedIds()),
    activeWrites: options.activeWrites,
    blocked: (_owner, task) => {
      blocked.push(task);
    },
    start: async (currentOwner, spec) => {
      seq += 1;
      const workerId = `w-${seq}`;
      const runId = `r-${seq}`;
      const targetRoot = resolveTaskProject(
        currentOwner,
        spec.launch.workspace,
        blockedIds(),
      );
      const workspace: WorkerWorkspace =
        spec.launch.workspace.mode === "worktree"
          ? {
              mode: "worktree",
              path: targetRoot,
              sourcePath: targetRoot,
              projectPath: targetRoot,
              projectId: spec.launch.workspace.projectId,
              baseCommit: spec.binding.baseCommit,
              createdByPlugin: true,
              setup: spec.launch.workspace.setup,
            }
          : {
              mode: "existing",
              path: spec.launch.workspace.cwd
                ? path.resolve(targetRoot, spec.launch.workspace.cwd)
                : targetRoot,
              projectPath: targetRoot,
              projectId: spec.launch.workspace.projectId,
            };
      const run = makeRun(workerId, runId);
      const worker = makeWorker(currentOwner, workerId, workspace, {
        writePaths: spec.launch.writePaths,
        latestRun: run,
      });
      workers.set(workerId, worker);
      ledger.associateRun(spec.binding.scope, {
        taskId: spec.binding.taskId,
        version: spec.binding.version,
        runId,
        workerId,
        inputVersion: spec.binding.inputVersion,
        baseCommit: spec.binding.baseCommit,
      });
      started.push({ spec, worker, run });
      return { worker, run };
    },
    cancel: () => {},
    dispatch: () => {},
  });

  return {
    scope: { parentSessionId: owner.parentSessionId, projectId: owner.projectId },
    store,
    ledger,
    dispatcher,
    workers,
    started,
    blocked,
  };
}

function withProjectsFile(
  t: TestContext,
  projects: Array<{ id: string; name: string; path: string }>,
): string {
  const dir = tempDir(t, "ocx-projects-file-");
  const file = path.join(dir, "projects.json");
  fs.writeFileSync(file, JSON.stringify({ generatedAt: Date.now(), projects }));
  const prev = process.env.CLOUDCLI_PROJECTS_FILE;
  process.env.CLOUDCLI_PROJECTS_FILE = file;
  t.after(() => {
    if (prev === undefined) delete process.env.CLOUDCLI_PROJECTS_FILE;
    else process.env.CLOUDCLI_PROJECTS_FILE = prev;
  });
  return file;
}

describe("task-projects", () => {
  test("reads CLOUDCLI_PROJECTS_FILE and resolves local target projects with blacklist checks", (t) => {
    const dirA = tempDir(t, "proj-a-");
    const dirB = tempDir(t, "proj-b-");
    const missing = path.join(dirB, "does-not-exist");

    const prev = process.env.CLOUDCLI_PROJECTS_FILE;
    delete process.env.CLOUDCLI_PROJECTS_FILE;
    t.after(() => {
      if (prev === undefined) delete process.env.CLOUDCLI_PROJECTS_FILE;
      else process.env.CLOUDCLI_PROJECTS_FILE = prev;
    });
    assert.deepEqual(workerProjects(), []);

    // Owner's own project resolves without needing CLOUDCLI_PROJECTS_FILE.
    const owner = makeOwner("proj-a", dirA);
    assert.equal(resolveTaskProject(owner, { mode: "existing" }, []), dirA);
    assert.equal(
      resolveTaskProject(owner, { mode: "existing", projectId: "proj-a" }, []),
      dirA,
    );
    assert.throws(
      () => resolveTaskProject(owner, { mode: "existing" }, ["proj-a"]),
      (error: { code?: string }) => error.code === "PROJECT_WORKERS_BLOCKED",
    );

    withProjectsFile(t, [
      { id: "proj-a", name: "Alpha", path: dirA },
      { id: "proj-b", name: "Beta", path: dirB },
      { id: "proj-b", name: "Duplicate Beta", path: dirA },
      { id: "proj-missing", name: "Missing", path: missing },
    ]);

    const catalog = workerProjects();
    assert.equal(catalog.length, 3);
    assert.deepEqual(catalog[1], { id: "proj-b", name: "Beta", path: dirB });

    assert.equal(
      resolveTaskProject(owner, { mode: "existing", projectId: "proj-b" }, []),
      dirB,
    );
    assert.throws(
      () =>
        resolveTaskProject(owner, { mode: "existing", projectId: "proj-b" }, [
          "proj-a",
        ]),
      (error: { code?: string }) => error.code === "PROJECT_WORKERS_BLOCKED",
    );
    assert.throws(
      () =>
        resolveTaskProject(owner, { mode: "existing", projectId: "proj-b" }, [
          "proj-b",
        ]),
      (error: { code?: string }) => error.code === "PROJECT_WORKERS_BLOCKED",
    );
    assert.throws(
      () =>
        resolveTaskProject(owner, { mode: "existing", projectId: "unknown" }, []),
      (error: { code?: string }) => error.code === "PROJECT_NOT_FOUND",
    );
    assert.throws(
      () =>
        resolveTaskProject(
          owner,
          { mode: "existing", projectId: "proj-missing" },
          [],
        ),
      (error: { code?: string }) => error.code === "PATH_INVALID",
    );
    assert.throws(
      () =>
        resolveTaskProject(owner, { mode: "existing", projectId: "   " }, []),
      (error: { code?: string }) => error.code === "INVALID_INPUT",
    );
  });
});

describe("task-mail", () => {
  test("parses group selectors, rejects followUpId, and documents group messaging and structured WORKER_ASK", (t) => {
    assert.deepEqual(parseTaskMail({ action: "check", text: "" }), {
      action: "check",
    });
    assert.deepEqual(
      parseTaskMail({ action: "send", to: "@all", text: "sync" }),
      { action: "send", to: "@all", text: "sync" },
    );
    assert.deepEqual(
      parseTaskMail({
        action: "send",
        to: ["@pi", "@worktree:w-1"],
        text: "update",
      }),
      { action: "send", to: ["@pi", "@worktree:w-1"], text: "update" },
    );
    assert.throws(
      () =>
        parseTaskMail({
          action: "send",
          to: "@idle",
          text: "followup",
          followUpId: "f-1",
        }),
      (error: { code?: string }) => error.code === "INVALID_INPUT",
    );

    const runDir = tempDir(t, "mail-dir-");
    const instructions = mailInstructions(runDir, 4567, "tok-1");
    assert.ok(fs.existsSync(path.join(runDir, "mail.mjs")));
    assert.match(instructions, /@all/);
    assert.match(instructions, /@pi/);
    assert.match(instructions, /@codex-magpie/);
    assert.match(instructions, /@worktree:<workerId>/);
    assert.match(instructions, /WORKER_ASK \{"question":/);
    assert.match(instructions, /禁止递归派发/);
    assert.match(instructions, /不支持终态追问或子派发/);
  });
});

describe("WORKER_ASK parsing and AGY compatibility", () => {
  test("supports structured JSON options, plain text, malformed fallback, and AGY streaming", () => {
    assert.deepEqual(
      parseWorkerAsk(
        'WORKER_ASK {"question":"选择数据库？","options":["SQLite","Postgres","SQLite"]}',
      ),
      { question: "选择数据库？", options: ["SQLite", "Postgres"] },
    );
    assert.deepEqual(parseWorkerAsk('WORKER_ASK {"question":"仅问题"}'), {
      question: "仅问题",
    });
    assert.deepEqual(parseWorkerAsk("WORKER_ASK 直接纯文本问题"), {
      question: "直接纯文本问题",
    });
    assert.deepEqual(parseWorkerAsk("WORKER_ASK {not-json"), {
      question: "{not-json",
    });
    assert.equal(parseWorkerAsk("结论 完成 | 验证 通过 | 证据 a.ts"), null);

    const streamed = [
      "说明文档里提到 `WORKER_ASK {\"question\":\"示例\"}`。",
      "```",
      'WORKER_ASK {"question":"代码块里的示例"}',
      "```",
      '检查完成。WORKER_ASK {"question":"真正的问题","options":["A","B"]}',
    ].join("\n");
    assert.deepEqual(parseWorkerAsk(finalAgyTaskOutput(streamed)), {
      question: "真正的问题",
      options: ["A", "B"],
    });
  });

  test("records structured question on finishRun and surfaces options and next on notifications", async (t) => {
    const { repo } = initRepo(t, "ask");
    const owner = makeOwner("proj-a", repo);
    const { scope, ledger, dispatcher, started } = createHarness(t, owner);

    await dispatcher.submit(scope, {
      planId: "p-ask",
      tasks: [
        {
          taskId: "t-ask",
          taskName: "ask task",
          prompt: "decide",
          acceptance: "clear",
          workspace: { mode: "existing" },
          writePaths: [],
        },
      ],
    });
    assert.equal(started.length, 1);
    const { worker, run } = started[0]!;
    run.nativeProtocol = "acp";
    worker.type = "agy";
    run.finalText =
      '分析完毕。WORKER_ASK {"question":"保留旧字段吗？","options":["保留","移除"]}';

    dispatcher.finish(worker, run, "completed", run.finalText, true);

    const summary = ledger.taskSummary(scope, "t-ask")!;
    assert.equal(summary.status, "review");
    assert.equal(summary.reason, "WAITING_INPUT: 保留旧字段吗？");
    assert.deepEqual(summary.question, {
      question: "保留旧字段吗？",
      options: ["保留", "移除"],
    });

    const fields = dispatcher.notificationFields(worker, run);
    assert.equal(fields.reason, "WAITING_INPUT: 保留旧字段吗？");
    assert.deepEqual(fields.question, {
      question: "保留旧字段吗？",
      options: ["保留", "移除"],
    });
    assert.match(fields.next ?? "", /保留 \/ 移除/);
  });
});

describe("gates, follow-ups, and restart prompt preservation", () => {
  test("blocks unresolved gate once, unblocks after resolve, and preserves gate + follow-up context across restart", async (t) => {
    const { repo } = initRepo(t, "gate");
    const owner = makeOwner("proj-a", repo);
    const { scope, ledger, dispatcher, started, blocked } = createHarness(
      t,
      owner,
    );

    await dispatcher.submit(scope, {
      planId: "p-gate",
      tasks: [
        {
          taskId: "t-gate",
          taskName: "gated task",
          prompt: "implement chosen strategy",
          acceptance: "matches choice",
          workspace: { mode: "existing" },
          writePaths: [],
          gate: { question: "采用哪种缓存？", options: ["内存", "磁盘"] },
        },
      ],
    });
    assert.equal(started.length, 0);
    assert.equal(blocked.length, 1);
    assert.match(blocked[0]!.runtimeReason ?? "", /^TASK_GATE_PENDING:/);

    // Repeated pumps must not duplicate the gate blocked notification.
    await dispatcher.pump(scope);
    assert.equal(blocked.length, 1);

    // Resolve the gate and pump: task launches with the resolved decision in the prompt.
    ledger.update(scope, {
      taskId: "t-gate",
      version: 1,
      runId: null,
      action: "resolve",
      notes: "磁盘",
    });
    await dispatcher.pump(scope);
    assert.equal(started.length, 1);
    const launchPrompt = started[0]!.spec.prompt;
    assert.equal(
      launchPrompt.split("关卡决定: 采用哪种缓存？ => 磁盘").length - 1,
      1,
    );

    // Restart prompt reconstruction retains the resolved gate decision once.
    const rebuiltGatePrompt = dispatcher.promptForRun(
      started[0]!.worker,
      started[0]!.run.id,
    );
    assert.equal(rebuiltGatePrompt, launchPrompt);

    // Finish and accept t-gate, then create an independent read-only follow-up task.
    started[0]!.run.finalText =
      "结论 已实现磁盘缓存 | 验证 单测通过 | 证据 cache.ts";
    dispatcher.finish(
      started[0]!.worker,
      started[0]!.run,
      "completed",
      started[0]!.run.finalText,
      true,
    );
    ledger.update(scope, {
      taskId: "t-gate",
      version: 1,
      runId: started[0]!.run.id,
      action: "accept",
    });

    await dispatcher.submit(scope, {
      planId: "p-gate",
      tasks: [
        {
          taskId: "t-followup",
          taskName: "follow-up check",
          prompt: "解释缓存失效策略",
          acceptance: "只读解释",
          workspace: { mode: "existing" },
          writePaths: [],
          followUp: {
            taskId: "t-gate",
            version: 1,
            runId: started[0]!.run.id,
          },
        },
      ],
    });
    assert.equal(started.length, 2);
    const followUpPrompt = started[1]!.spec.prompt;
    assert.equal(followUpPrompt.split("## 追问来源（只读）").length - 1, 1);
    assert.match(followUpPrompt, /已实现磁盘缓存/);
    assert.equal(
      dispatcher.promptForRun(started[1]!.worker, started[1]!.run.id),
      followUpPrompt,
    );
  });
});

describe("native startup failure classification and circuit breaker", () => {
  test("classifies only real pre-prompt native startup failures", () => {
    const baseRun = makeRun("w-1", "r-1", {
      status: "failed",
      startedAt: "2026-12-14T00:00:00.000Z",
      error: { code: "GUARDIAN_SPAWN_FAILED", message: "ENOENT" },
    });
    assert.equal(isNativeStartFailure(baseRun, "failed", false), true);
    assert.equal(
      isNativeStartFailure(
        { ...baseRun, error: { code: "GUARDIAN_ERROR", message: "spawn ENOENT" } },
        "failed",
        false,
      ),
      true,
    );
    assert.equal(
      isNativeStartFailure(
        { ...baseRun, error: { code: "EXECUTABLE_MISSING", message: "missing" } },
        "failed",
        false,
      ),
      true,
    );
    assert.equal(
      isNativeStartFailure(
        { ...baseRun, error: { code: "ACP_TRANSPORT_CLOSED", message: "closed" } },
        "failed",
        false,
      ),
      true,
    );
    assert.equal(
      isNativeStartFailure(
        { ...baseRun, error: { code: "NATIVE_FAILED", message: "handshake failed" } },
        "failed",
        false,
      ),
      true,
    );

    // Excluded: post-prompt execution failure, config/workspace/quota/timeout/not-started/cancelled.
    assert.equal(isNativeStartFailure(baseRun, "failed", true), false);
    assert.equal(
      isNativeStartFailure({ ...baseRun, startedAt: null }, "failed", false),
      false,
    );
    assert.equal(
      isNativeStartFailure(
        { ...baseRun, finalText: "some output" },
        "failed",
        false,
      ),
      false,
    );
    for (const code of [
      "WORKSPACE_FAILED",
      "SETUP_FAILED",
      "ACP_CONFIG_UNSUPPORTED",
      "AGY_QUOTA_REACHED",
      "TIMEOUT",
      "PROMPT_MISSING",
      "DIRTY_SOURCE",
    ]) {
      assert.equal(
        isNativeStartFailure(
          { ...baseRun, error: { code, message: "excluded" } },
          "failed",
          false,
        ),
        false,
        `${code} must not count as a startup failure`,
      );
    }
    assert.equal(isNativeStartFailure(baseRun, "cancelled", false), false);
    assert.equal(isNativeStartFailure(baseRun, "interrupted", false), false);
  });

  test("trips circuit breaker after 3 real startup failures, ignores business failures, and resets on reopen", async (t) => {
    const { repo } = initRepo(t, "breaker");
    const owner = makeOwner("proj-a", repo);
    const { scope, ledger, dispatcher, started } = createHarness(t, owner);

    await dispatcher.submit(scope, {
      planId: "p-brk",
      tasks: [
        {
          taskId: "t-brk",
          taskName: "flaky native",
          prompt: "run",
          acceptance: "ok",
          workspace: { mode: "existing" },
          writePaths: [],
        },
      ],
    });

    // A normal post-start execution failure must NOT increment startFailures.
    assert.equal(started.length, 1);
    started[0]!.run.status = "failed";
    started[0]!.run.error = { code: "NATIVE_FAILED", message: "test failed" };
    dispatcher.finish(started[0]!.worker, started[0]!.run, "failed", null, true);
    assert.equal(ledger.taskSummary(scope, "t-brk")!.startFailures, 0);
    ledger.update(scope, {
      taskId: "t-brk",
      version: 1,
      runId: started[0]!.run.id,
      action: "rework",
    });
    await dispatcher.pump(scope);

    for (let attempt = 1; attempt <= 3; attempt++) {
      assert.equal(started.length, attempt + 1);
      const { worker, run } = started[attempt]!;
      run.status = "failed";
      run.error = { code: "GUARDIAN_ERROR", message: "spawn ENOENT" };
      dispatcher.finish(worker, run, "failed", null, false);

      const summary = ledger.taskSummary(scope, "t-brk")!;
      assert.equal(summary.status, "review");
      assert.equal(summary.startFailures, attempt);

      const fields = dispatcher.notificationFields(worker, run);
      assert.ok(fields.next, `attempt ${attempt} notification should carry next`);

      if (attempt < 3) {
        assert.match(fields.next ?? "", new RegExp(`${attempt}/3`));
        ledger.update(scope, {
          taskId: "t-brk",
          version: summary.version,
          runId: summary.runId,
          action: "rework",
        });
        await dispatcher.pump(scope);
      } else {
        assert.match(fields.next ?? "", /reopen:true/);
        assert.throws(
          () =>
            ledger.update(scope, {
              taskId: "t-brk",
              version: summary.version,
              runId: summary.runId,
              action: "rework",
            }),
          (error: { code?: string }) => error.code === "TASK_NOT_READY",
        );
        ledger.update(scope, {
          taskId: "t-brk",
          version: summary.version,
          runId: summary.runId,
          action: "rework",
          reopen: true,
        });
        await dispatcher.pump(scope);
        assert.equal(started.length, 5);
        assert.equal(ledger.taskSummary(scope, "t-brk")!.startFailures, 0);
      }
    }
  });
});

describe("cross-project dispatch, path conflict, baseline isolation, and restart workspaceRequest", () => {
  test("resolves target project, isolates baselines and verification cache, checks conflicts by actual path, and rebuilds restart workspaceRequest", async (t) => {
    const repoA = initRepo(t, "repo-a");
    const repoB = initRepo(t, "repo-b");
    const subB = path.join(repoB.repo, "pkg");
    fs.mkdirSync(subB, { recursive: true });
    fs.writeFileSync(path.join(subB, "index.ts"), "export const b = 1;\n");
    git(repoB.repo, ["add", "."]);
    git(repoB.repo, ["commit", "-qm", "add pkg"]);
    const headB = git(repoB.repo, ["rev-parse", "HEAD"]);

    // Also create a clone of Repo A to verify cache isolation even with identical commit SHAs.
    const cloneRoot = tempDir(t, "repo-a-clone-");
    const clonePath = path.join(cloneRoot, "clone");
    git(cloneRoot, ["clone", "-q", repoA.repo, clonePath]);

    withProjectsFile(t, [
      { id: "proj-a", name: "Repo A", path: repoA.repo },
      { id: "proj-b", name: "Repo B", path: repoB.repo },
      { id: "proj-clone", name: "Clone A", path: clonePath },
    ]);

    let active: TaskActiveWrite[] = [];
    const owner = makeOwner("proj-a", repoA.repo);
    const { scope, ledger, dispatcher, started, blocked } = createHarness(
      t,
      owner,
      {
        blockedProjectIds: ["proj-blocked"],
        activeWrites: () => active,
      },
    );

    // 1. Blocked target project is caught during prepareLaunch and triggers blocked notification.
    await dispatcher.submit(scope, {
      planId: "p-cross",
      tasks: [
        {
          taskId: "t-blocked-proj",
          taskName: "blocked project",
          prompt: "nope",
          acceptance: "nope",
          workspace: { mode: "existing", projectId: "proj-blocked" },
          writePaths: [],
        },
      ],
    });
    assert.equal(started.length, 0);
    assert.equal(blocked.length, 1);
    assert.match(blocked[0]!.runtimeReason ?? "", /^PROJECT_WORKERS_BLOCKED:/);

    // 2. Read-only upstream verification in Repo A flows to downstream in Repo B without stale error.
    await dispatcher.submit(scope, {
      planId: "p-cross",
      tasks: [
        {
          taskId: "t-ro-a",
          taskName: "analyze A",
          prompt: "inspect A",
          acceptance: "report",
          workspace: { mode: "existing" },
          writePaths: [],
          verificationKey: "shared-check",
        },
        {
          taskId: "t-use-b",
          taskName: "work in B",
          prompt: "use A report in B",
          acceptance: "done",
          dependsOn: ["t-ro-a"],
          workspace: { mode: "worktree", projectId: "proj-b", setup: true },
          writePaths: [],
        },
        // Same verificationKey and identical commit SHA in clone project must NOT reuse Repo A's cache.
        {
          taskId: "t-clone-check",
          taskName: "verify clone",
          prompt: "verify clone",
          acceptance: "done",
          dependsOn: ["t-ro-a"],
          workspace: { mode: "existing", projectId: "proj-clone" },
          writePaths: [],
          verificationKey: "shared-check",
        },
      ],
    });
    assert.equal(started.length, 1);
    assert.equal(started[0]!.spec.binding.taskId, "t-ro-a");
    started[0]!.run.finalText = "结论 A 已检查 | 验证 通过 | 证据 README.md";
    dispatcher.finish(
      started[0]!.worker,
      started[0]!.run,
      "completed",
      started[0]!.run.finalText,
      true,
    );
    ledger.update(scope, {
      taskId: "t-ro-a",
      version: 1,
      runId: started[0]!.run.id,
      action: "accept",
    });

    await dispatcher.pump(scope);
    const launchedIds = started.map((entry) => entry.spec.binding.taskId);
    assert.ok(launchedIds.includes("t-use-b"));
    assert.ok(launchedIds.includes("t-clone-check"));
    const useB = started.find((entry) => entry.spec.binding.taskId === "t-use-b")!;
    assert.equal(useB.spec.binding.baseCommit, headB);
    assert.equal(useB.spec.launch.workspace.setup, true);

    // 3. Upstream write commit in Repo A is never adopted as Repo B's worktree baseline, and
    // cross-repo write handoff remains strictly rejected.
    fs.writeFileSync(path.join(repoA.repo, "feature.txt"), "from A\n");
    git(repoA.repo, ["add", "feature.txt"]);
    git(repoA.repo, ["commit", "-qm", "feature in A"]);
    const commitA = git(repoA.repo, ["rev-parse", "HEAD"]);

    await dispatcher.submit(scope, {
      planId: "p-cross",
      tasks: [
        {
          taskId: "t-write-a",
          taskName: "write A",
          prompt: "write feature",
          acceptance: "committed",
          workspace: { mode: "existing" },
          writePaths: ["feature.txt"],
        },
        {
          taskId: "t-cross-write-dep",
          taskName: "consume A write in B",
          prompt: "should fail handoff",
          acceptance: "verified",
          dependsOn: ["t-write-a"],
          workspace: { mode: "worktree", projectId: "proj-b" },
          writePaths: [],
        },
      ],
    });
    const writeA = started.find((entry) => entry.spec.binding.taskId === "t-write-a")!;
    writeA.run.finalText = "结论 写入完成 | 验证 通过 | 证据 feature.txt";
    dispatcher.finish(
      writeA.worker,
      writeA.run,
      "completed",
      writeA.run.finalText,
      true,
    );
    ledger.update(scope, {
      taskId: "t-write-a",
      version: 1,
      runId: writeA.run.id,
      action: "accept",
      artifacts: [{ path: "feature.txt", commit: commitA }],
    });

    await dispatcher.pump(scope);
    const crossWriteSummary = ledger.taskSummary(scope, "t-cross-write-dep")!;
    assert.equal(crossWriteSummary.status, "ready");
    assert.match(crossWriteSummary.runtimeReason ?? "", /^TASK_HANDOFF_UNVERIFIED:/);
    // Future probe inside Repo B must verify against Repo B, never Repo A.
    assert.equal(
      verifyTaskHandoff(
        repoA.repo,
        path.join(repoB.repo, ".worker-task-probe", "t-cross-write-dep-v1"),
        [{ path: "feature.txt", commit: commitA }],
        headB,
      ),
      false,
    );

    // 4. Actual-path conflict across different owner projectIds untrusts verification inputVersion.
    active = [
      {
        runId: "foreign-writer",
        projectId: "some-other-owner-project",
        cwd: repoB.repo,
        paths: [path.join(fs.realpathSync(repoB.repo), "pkg", "index.ts")],
      },
    ];
    await dispatcher.submit(scope, {
      planId: "p-cross",
      tasks: [
        {
          taskId: "t-verify-b-conflict",
          taskName: "verify B under conflict",
          prompt: "verify B",
          acceptance: "ok",
          workspace: { mode: "existing", projectId: "proj-b", cwd: "pkg" },
          writePaths: [],
          verificationKey: "verify-b",
        },
      ],
    });
    const conflictRun = started.find(
      (entry) => entry.spec.binding.taskId === "t-verify-b-conflict",
    )!;
    assert.equal(conflictRun.spec.binding.inputVersion, null);

    // 5. Restart workspaceRequest resolves existing relative cwd against target project root.
    assert.equal(
      dispatcher.workspaceRequest(conflictRun.worker, conflictRun.run.id),
      null,
    );
    const placeholderWorker = {
      ...conflictRun.worker,
      cwd: repoB.repo,
      workspace: {
        mode: "existing" as const,
        path: repoB.repo,
        projectPath: repoB.repo,
        projectId: "proj-b",
      },
    };
    const rebuiltReq = dispatcher.workspaceRequest(
      placeholderWorker,
      conflictRun.run.id,
    );
    assert.deepEqual(rebuiltReq, {
      mode: "existing",
      projectId: "proj-b",
      cwd: "pkg",
    });
  });

  test("preflight validates target project against latest blacklist and catalog path", async (t) => {
    const repoA = initRepo(t, "preflight-a");
    const repoB = initRepo(t, "preflight-b");
    const repoB2 = initRepo(t, "preflight-b2");
    const projectsFile = withProjectsFile(t, [
      { id: "proj-a", name: "A", path: repoA.repo },
      { id: "proj-b", name: "B", path: repoB.repo },
    ]);

    let blockedList: string[] = [];
    const owner = makeOwner("proj-a", repoA.repo);
    const { scope, dispatcher, started } = createHarness(t, owner, {
      blockedProjectIds: () => blockedList,
    });

    await dispatcher.submit(scope, {
      planId: "p-pre",
      tasks: [
        {
          taskId: "t-pre",
          taskName: "run in B",
          prompt: "work",
          acceptance: "ok",
          workspace: { mode: "existing", projectId: "proj-b" },
          writePaths: [],
        },
      ],
    });
    assert.equal(started.length, 1);
    const { worker, run } = started[0]!;
    assert.deepEqual(dispatcher.preflight(worker, run), { ok: true });

    // Source project gets blacklisted while the cross-project run is queued.
    blockedList = ["proj-a"];
    const sourceBlockedResult = dispatcher.preflight(worker, run);
    assert.equal(sourceBlockedResult.ok, false);
    if (!sourceBlockedResult.ok) {
      assert.equal(sourceBlockedResult.wait, false);
      assert.equal(sourceBlockedResult.code, "PROJECT_WORKERS_BLOCKED");
    }

    // Target project gets blacklisted while the run is queued.
    blockedList = ["proj-b"];
    const blockedResult = dispatcher.preflight(worker, run);
    assert.equal(blockedResult.ok, false);
    if (!blockedResult.ok) {
      assert.equal(blockedResult.wait, false);
      assert.equal(blockedResult.code, "PROJECT_WORKERS_BLOCKED");
    }

    // Unblock, then re-point proj-b in CLOUDCLI_PROJECTS_FILE to a different directory.
    blockedList = [];
    fs.writeFileSync(
      projectsFile,
      JSON.stringify({
        generatedAt: Date.now(),
        projects: [
          { id: "proj-a", name: "A", path: repoA.repo },
          { id: "proj-b", name: "B", path: repoB2.repo },
        ],
      }),
    );
    const movedResult = dispatcher.preflight(worker, run);
    assert.equal(movedResult.ok, false);
    if (!movedResult.ok) {
      assert.equal(movedResult.wait, false);
      assert.equal(movedResult.code, "TASK_PROJECT_CHANGED");
    }
  });
});
