import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { TaskLedger, TaskLedgerError } from "../server/task-ledger.js";
import { WorkerStore } from "../server/store.js";
import type {
  WorkerTaskScope,
  WorkerTaskStatus,
  WorkerTaskSubmitItem,
} from "../shared/tasks.js";
import { temporaryRoot } from "./helpers.js";

const scope: WorkerTaskScope = {
  parentSessionId: "parent-ledger",
  projectId: "project-ledger",
};

function task(
  overrides: Partial<WorkerTaskSubmitItem> & { taskId: string },
): WorkerTaskSubmitItem {
  return {
    taskName: `task ${overrides.taskId}`,
    prompt: `do ${overrides.taskId}`,
    acceptance: `accept ${overrides.taskId}`,
    workspace: { mode: "existing" },
    writePaths: [`src/${overrides.taskId}.ts`],
    ...overrides,
  };
}

function openLedger(now?: () => number): {
  ledger: TaskLedger;
  store: WorkerStore;
  dispose: () => void;
} {
  const directory = path.join(temporaryRoot("worker-task-ledger-"), "home");
  const store = new WorkerStore(directory);
  return {
    ledger: new TaskLedger(store, now ? { now } : undefined),
    store,
    dispose: () => {
      store.close();
    },
  };
}

function codeOf(work: () => unknown): string {
  try {
    work();
  } catch (error) {
    assert.ok(error instanceof TaskLedgerError, String(error));
    return error.code;
  }
  assert.fail("expected a TaskLedgerError");
}

function statuses(
  ledger: TaskLedger,
): Record<string, { status: WorkerTaskStatus; version: number }> {
  const page = ledger.snapshot(scope, { limit: 200 });
  const panel = ledger.panel({
    projectId: scope.projectId,
    parentSessionId: scope.parentSessionId,
    limit: 200,
  });
  const result: Record<string, { status: WorkerTaskStatus; version: number }> =
    {};
  for (const item of [...panel.items, ...page.items]) {
    result[item.taskId] = { status: item.status, version: item.version };
  }
  return result;
}

/** Drives one task from ready through a successful run without accepting it. */
function runSuccess(
  ledger: TaskLedger,
  taskId: string,
  runId: string,
  inputVersion = "iv-1",
): void {
  const decision = ledger.launchDecision(scope, { taskId, inputVersion });
  assert.ok(decision.approved);
  assert.equal(decision.action, "launch");
  const input = ledger.launchInput(scope, { taskId });
  assert.ok(input);
  ledger.associateRun(scope, {
    taskId,
    version: input.version,
    runId,
    workerId: `worker-${taskId}`,
    inputVersion,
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
}

test("submit validates the whole batch, creates each task once, and is idempotent", () => {
  const { ledger, dispose } = openLedger();
  try {
    const first = ledger.submit(scope, {
      planId: "plan-1",
      baseline: "base",
      constraints: "no new deps",
      checks: "npm test",
      tasks: [
        task({ taskId: "A" }),
        task({ taskId: "B", dependsOn: ["A"], verificationKey: "vk" }),
      ],
    });
    assert.equal(first.reused, false);
    assert.deepEqual(
      first.tasks.map((item) => [item.taskId, item.status, item.version]),
      [
        ["A", "ready", 1],
        ["B", "waiting", 1],
      ],
    );

    const retry = ledger.submit(scope, {
      planId: "plan-1",
      baseline: "base",
      constraints: "no new deps",
      checks: "npm test",
      tasks: [
        task({ taskId: "A" }),
        task({ taskId: "B", dependsOn: ["A"], verificationKey: "vk" }),
      ],
    });
    assert.equal(retry.reused, true);
    assert.equal(retry.submissionId, first.submissionId);
    assert.ok(retry.tasks.every((item) => !item.created && item.reused));
    assert.equal(
      ledger.panel({
        projectId: scope.projectId,
        parentSessionId: scope.parentSessionId,
        limit: 200,
      }).items.length,
      2,
    );

    // Conflicting content for a stable id is rejected rather than rewritten.
    assert.equal(
      codeOf(() =>
        ledger.submit(scope, {
          planId: "plan-1",
          tasks: [task({ taskId: "A", prompt: "changed" })],
        }),
      ),
      "TASK_CONTENT_CONFLICT",
    );
    // A task id cannot silently change plans.
    assert.equal(
      codeOf(() =>
        ledger.submit(scope, {
          planId: "plan-2",
          tasks: [task({ taskId: "A" })],
        }),
      ),
      "TASK_CONTENT_CONFLICT",
    );
    // Missing dependency and cycles fail before writing anything.
    assert.equal(
      codeOf(() =>
        ledger.submit(scope, {
          planId: "plan-1",
          tasks: [task({ taskId: "C", dependsOn: ["missing"] })],
        }),
      ),
      "TASK_DEPENDENCY_MISSING",
    );
    assert.equal(
      codeOf(() =>
        ledger.submit(scope, {
          planId: "plan-1",
          tasks: [task({ taskId: "C", dependsOn: ["C"] })],
        }),
      ),
      "TASK_DEPENDENCY_CYCLE",
    );
    assert.equal(
      codeOf(() =>
        ledger.submit(scope, {
          planId: "plan-1",
          tasks: [
            task({ taskId: "C", dependsOn: ["D"] }),
            task({ taskId: "D", dependsOn: ["C"] }),
          ],
        }),
      ),
      "TASK_DEPENDENCY_CYCLE",
    );
    assert.equal(
      codeOf(() =>
        ledger.submit(scope, {
          planId: "plan-1",
          tasks: [task({ taskId: "C" }), task({ taskId: "C" })],
        }),
      ),
      "TASK_INVALID_INPUT",
    );
    assert.equal(
      ledger.panel({
        projectId: scope.projectId,
        parentSessionId: scope.parentSessionId,
        limit: 200,
      }).items.length,
      2,
    );
  } finally {
    dispose();
  }
});

test("running, review, accept, and stale receipts follow the CAS state machine", () => {
  const { ledger, dispose } = openLedger();
  try {
    ledger.submit(scope, { planId: "plan", tasks: [task({ taskId: "A" })] });
    const decision = ledger.launchDecision(scope, { taskId: "A" });
    assert.ok(decision.approved);
    assert.equal(decision.action, "launch");

    ledger.associateRun(scope, {
      taskId: "A",
      version: 1,
      runId: "run-1",
      workerId: "worker-1",
      inputVersion: "iv",
    });
    // Exactly the same association packet is a no-op.
    ledger.associateRun(scope, {
      taskId: "A",
      version: 1,
      runId: "run-1",
      workerId: "worker-1",
      inputVersion: "iv",
    });
    const alreadyRunning = ledger.launchDecision(scope, { taskId: "A" });
    assert.equal(
      alreadyRunning.approved ? null : alreadyRunning.reason,
      "RUN_ALREADY_ASSOCIATED",
    );

    ledger.finishRun(scope, {
      taskId: "A",
      version: 1,
      runId: "run-1",
      outcome: "succeeded",
      conclusion: "done",
      verification: "checked",
      evidence: ["a.log"],
    });
    // Repeated terminal packet does not overwrite the settled result.
    ledger.finishRun(scope, {
      taskId: "A",
      version: 1,
      runId: "run-1",
      outcome: "failed",
      conclusion: "other",
    });
    assert.equal(statuses(ledger).A.status, "review");
    const review = ledger.result(scope, { taskId: "A" });
    assert.equal(review?.conclusion, "done");

    const accepted = ledger.update(scope, {
      taskId: "A",
      version: 1,
      runId: "run-1",
      action: "accept",
      notes: "reviewed by main session",
      artifacts: [{ path: "out/report.md", commit: "abc123" }],
    });
    assert.equal(statuses(ledger).A.status, "accepted");
    assert.equal(accepted.attempt?.notes, "reviewed by main session");
    assert.deepEqual(accepted.attempt?.artifacts, [
      { path: "out/report.md", commit: "abc123" },
    ]);
    // Duplicate accept is idempotent.
    ledger.update(scope, {
      taskId: "A",
      version: 1,
      runId: "run-1",
      action: "accept",
    });
    assert.equal(
      codeOf(() =>
        ledger.update(scope, {
          taskId: "A",
          version: 1,
          runId: "run-other",
          action: "accept",
        }),
      ),
      "TASK_STALE",
    );
  } finally {
    dispose();
  }
});

test("failed results cannot be accepted; rework creates a new attempt and the old receipt is stale", () => {
  const { ledger, dispose } = openLedger();
  try {
    ledger.submit(scope, { planId: "plan", tasks: [task({ taskId: "A" })] });
    ledger.associateRun(scope, {
      taskId: "A",
      version: 1,
      runId: "run-1",
      workerId: "worker-1",
    });
    ledger.finishRun(scope, {
      taskId: "A",
      version: 1,
      runId: "run-1",
      outcome: "failed",
      reason: "tests failed",
    });
    assert.equal(statuses(ledger).A.status, "review");
    assert.equal(
      codeOf(() =>
        ledger.update(scope, {
          taskId: "A",
          version: 1,
          runId: "run-1",
          action: "accept",
        }),
      ),
      "TASK_RUN_NOT_SUCCEEDED",
    );

    const rework = ledger.update(scope, {
      taskId: "A",
      version: 1,
      runId: "run-1",
      action: "rework",
      notes: "fix the failing check",
    });
    assert.equal(rework.task.version, 2);
    assert.equal(rework.task.status, "ready");
    assert.equal(rework.task.runId, null);
    assert.equal(rework.attempt?.version, 2);
    assert.equal(rework.attempt?.status, "pending");
    assert.equal(rework.attempt?.notes, "fix the failing check");
    assert.deepEqual(rework.attempt?.dependsOn, []);
    assert.equal(
      ledger.launchInput(scope, { taskId: "A" })?.notes,
      "fix the failing check",
    );
    // The old run can no longer advance the task.
    assert.equal(
      codeOf(() =>
        ledger.finishRun(scope, {
          taskId: "A",
          version: 1,
          runId: "run-1",
          outcome: "succeeded",
        }),
      ),
      "TASK_STALE",
    );
    // And the old packet cannot be replayed against the new version.
    assert.equal(
      codeOf(() =>
        ledger.update(scope, {
          taskId: "A",
          version: 2,
          runId: "run-1",
          action: "accept",
        }),
      ),
      "TASK_STALE",
    );
    const detail = ledger.panelResult(
      { projectId: scope.projectId, parentSessionId: scope.parentSessionId },
      "A",
    );
    assert.ok(detail);
    assert.deepEqual(
      detail.attempts.map((attempt) => [attempt.version, attempt.status]),
      [
        [1, "failed"],
        [2, "pending"],
      ],
    );
  } finally {
    dispose();
  }
});

test("accepting a dependency promotes waiting tasks without bumping their version", () => {
  const { ledger, dispose } = openLedger();
  try {
    ledger.submit(scope, {
      planId: "plan",
      tasks: [task({ taskId: "A" }), task({ taskId: "B", dependsOn: ["A"] })],
    });
    assert.equal(statuses(ledger).B.status, "waiting");
    runSuccess(ledger, "A", "run-a");
    ledger.update(scope, {
      taskId: "A",
      version: 1,
      runId: "run-a",
      action: "accept",
    });
    assert.deepEqual(statuses(ledger).B, { status: "ready", version: 1 });
    const decision = ledger.launchDecision(scope, { taskId: "B" });
    assert.ok(decision.approved);
    assert.equal(decision.action, "launch");
  } finally {
    dispose();
  }
});

test("rework after accept invalidates downstream results; reuse restores explicitly", () => {
  const { ledger, dispose } = openLedger();
  try {
    ledger.submit(scope, {
      planId: "plan",
      tasks: [
        task({ taskId: "A", verificationKey: "vk" }),
        task({
          taskId: "B",
          dependsOn: ["A"],
          verificationKey: "vk",
        }),
      ],
    });
    runSuccess(ledger, "A", "run-a", "iv-a");
    ledger.update(scope, {
      taskId: "A",
      version: 1,
      runId: "run-a",
      action: "accept",
    });
    runSuccess(ledger, "B", "run-b", "iv-b");
    ledger.update(scope, {
      taskId: "B",
      version: 1,
      runId: "run-b",
      action: "accept",
    });
    assert.deepEqual(statuses(ledger), {
      A: { status: "accepted", version: 1 },
      B: { status: "accepted", version: 1 },
    });

    // A later rework of an accepted task propagates to accepted dependents.
    ledger.update(scope, {
      taskId: "A",
      version: 1,
      runId: "run-a",
      action: "rework",
    });
    assert.deepEqual(statuses(ledger).A, { status: "ready", version: 2 });
    assert.deepEqual(statuses(ledger).B, { status: "review", version: 2 });
    assert.equal(
      ledger.result(scope, { taskId: "B" })?.summary.reason,
      "DEPENDENCY_REWORKED",
    );

    // B's previous successful attempt is retained for an explicit reuse.
    runSuccess(ledger, "A", "run-a2", "iv-a2");
    ledger.update(scope, {
      taskId: "A",
      version: 2,
      runId: "run-a2",
      action: "accept",
    });
    assert.deepEqual(statuses(ledger).B, { status: "review", version: 2 });
    const reuse = ledger.update(scope, {
      taskId: "B",
      version: 2,
      runId: null,
      action: "reuse",
      notes: "rechecked against new A",
    });
    assert.equal(reuse.task.status, "accepted");
    assert.equal(reuse.task.runId, "run-b");
    assert.equal(reuse.attempt?.kind, "reuse");
    assert.equal(reuse.attempt?.status, "reused");
  } finally {
    dispose();
  }
});

test("same plan, key, and trusted input version reuse the owner; dirty or different targets launch", () => {
  const { ledger, dispose } = openLedger();
  try {
    ledger.submit(scope, {
      planId: "plan",
      tasks: [
        task({ taskId: "A", verificationKey: "verify-login" }),
        task({ taskId: "B", verificationKey: "verify-login" }),
        task({ taskId: "C", verificationKey: "verify-logout" }),
      ],
    });
    runSuccess(ledger, "A", "run-a", "iv-clean");
    ledger.update(scope, {
      taskId: "A",
      version: 1,
      runId: "run-a",
      action: "accept",
    });

    const reuse = ledger.launchDecision(scope, {
      taskId: "B",
      inputVersion: "iv-clean",
    });
    assert.ok(reuse.approved);
    assert.equal(reuse.action, "reuse");
    assert.equal(reuse.action === "reuse" ? reuse.reuse.taskId : null, "A");

    const inherited = ledger.markReused(scope, {
      taskId: "B",
      version: 1,
      reuseTaskId: "A",
      inputVersion: "iv-clean",
    });
    assert.equal(inherited.task.status, "accepted");
    assert.equal(inherited.task.runId, "run-a");
    assert.equal(inherited.attempt?.status, "reused");

    // A dirty source resolves to no trusted version, so it must launch.
    const dirty = ledger.launchDecision(scope, {
      taskId: "C",
      inputVersion: null,
    });
    assert.equal(dirty.approved ? dirty.action : null, "launch");
    // Different verification target is an independent review, never a reuse.
    const differentTarget = ledger.launchDecision(scope, {
      taskId: "C",
      inputVersion: "iv-clean",
    });
    assert.equal(
      differentTarget.approved ? differentTarget.action : null,
      "launch",
    );
    // The reuse target is revalidated at commit time.
    assert.equal(
      codeOf(() =>
        ledger.markReused(scope, {
          taskId: "C",
          version: 1,
          reuseTaskId: "A",
          inputVersion: "iv-clean",
        }),
      ),
      "TASK_REUSE_UNAVAILABLE",
    );
  } finally {
    dispose();
  }
});

test("handoff appends confirmed artifacts without bumping, and accept persists them", () => {
  const { ledger, dispose } = openLedger();
  try {
    ledger.submit(scope, { planId: "plan", tasks: [task({ taskId: "A" })] });
    ledger.associateRun(scope, {
      taskId: "A",
      version: 1,
      runId: "run-1",
      workerId: "worker-1",
    });
    const handoff = ledger.update(scope, {
      taskId: "A",
      version: 1,
      runId: "run-1",
      action: "handoff",
      notes: "confirmed artifact from reviewer",
      artifacts: [{ path: "out/screenshot.png", commit: "def456" }],
    });
    assert.equal(handoff.task.version, 1);
    assert.equal(handoff.task.status, "running");
    assert.equal(handoff.attempt?.notes, "confirmed artifact from reviewer");
    assert.deepEqual(handoff.attempt?.artifacts, [
      { path: "out/screenshot.png", commit: "def456" },
    ]);

    ledger.finishRun(scope, {
      taskId: "A",
      version: 1,
      runId: "run-1",
      outcome: "succeeded",
      finalText: "raw final text\n<!-- worker-task ... -->",
      conclusion: "done",
      verification: "checked",
      evidence: ["a.log"],
    });
    // The handoff artifact survives the terminal result.
    const detail = ledger.panelResult(
      { projectId: scope.projectId, parentSessionId: scope.parentSessionId },
      "A",
    );
    assert.ok(detail);
    assert.deepEqual(detail.attempts[0].artifacts, [
      { path: "out/screenshot.png", commit: "def456" },
    ]);
    assert.equal(
      detail.attempts[0].finalText,
      "raw final text\n<!-- worker-task ... -->",
    );

    const accepted = ledger.update(scope, {
      taskId: "A",
      version: 1,
      runId: "run-1",
      action: "accept",
      notes: "accepted after artifact check",
      artifacts: [{ path: "out/report.md" }],
    });
    assert.equal(accepted.task.status, "accepted");
    assert.deepEqual(accepted.attempt?.artifacts, [
      { path: "out/screenshot.png", commit: "def456" },
      { path: "out/report.md" },
    ]);
    assert.match(accepted.attempt?.notes ?? "", /artifact check/);
  } finally {
    dispose();
  }
});

test("abandon is terminal, idempotent, and blocks stale receipts", () => {
  const { ledger, dispose } = openLedger();
  try {
    ledger.submit(scope, {
      planId: "plan",
      tasks: [task({ taskId: "A" }), task({ taskId: "B", dependsOn: ["A"] })],
    });
    ledger.associateRun(scope, {
      taskId: "A",
      version: 1,
      runId: "run-1",
      workerId: "worker-1",
    });
    ledger.update(scope, {
      taskId: "A",
      version: 1,
      runId: "run-1",
      action: "abandon",
    });
    assert.equal(statuses(ledger).A.status, "abandoned");
    ledger.update(scope, {
      taskId: "A",
      version: 1,
      runId: "run-1",
      action: "abandon",
    });
    const late = ledger.finishRun(scope, {
      taskId: "A",
      version: 1,
      runId: "run-1",
      outcome: "succeeded",
      finalText: "late output",
    });
    assert.equal(late.task.status, "abandoned");
    assert.equal(statuses(ledger).A.status, "abandoned");
    const closed = ledger.launchDecision(scope, { taskId: "A" });
    assert.equal(closed.approved ? null : closed.reason, "TASK_CLOSED");
    assert.equal(statuses(ledger).B.status, "waiting");
    assert.equal(
      ledger.result(scope, { taskId: "B" })?.summary.reason,
      "DEPENDENCY_ABANDONED",
    );
  } finally {
    dispose();
  }
});

test("one shared verification target runs once, waits during review, then reuses", () => {
  const { ledger, dispose } = openLedger();
  try {
    ledger.submit(scope, {
      planId: "plan",
      tasks: [
        task({ taskId: "A", verificationKey: "verify-login" }),
        task({ taskId: "B", verificationKey: "verify-login" }),
        task({ taskId: "C", verificationKey: "verify-logout" }),
      ],
    });
    const first = ledger.launchDecision(scope, {
      taskId: "A",
      inputVersion: "iv-shared",
    });
    assert.ok(first.approved);
    assert.equal(first.action, "launch");
    ledger.associateRun(scope, {
      taskId: "A",
      version: 1,
      runId: "run-a",
      workerId: "worker-a",
      inputVersion: "iv-shared",
    });

    // Same batch, same target: the later task must not start a second run.
    const whileRunning = ledger.launchDecision(scope, {
      taskId: "B",
      inputVersion: "iv-shared",
    });
    assert.equal(
      whileRunning.approved ? null : whileRunning.reason,
      "OWNER_PENDING",
    );
    const independent = ledger.launchDecision(scope, {
      taskId: "C",
      inputVersion: "iv-shared",
    });
    assert.ok(independent.approved);

    ledger.finishRun(scope, {
      taskId: "A",
      version: 1,
      runId: "run-a",
      outcome: "succeeded",
      conclusion: "login verified",
    });
    const whileReview = ledger.launchDecision(scope, {
      taskId: "B",
      inputVersion: "iv-shared",
    });
    assert.equal(
      whileReview.approved ? null : whileReview.reason,
      "OWNER_PENDING",
    );

    ledger.update(scope, {
      taskId: "A",
      version: 1,
      runId: "run-a",
      action: "accept",
    });
    const afterAccept = ledger.launchDecision(scope, {
      taskId: "B",
      inputVersion: "iv-shared",
    });
    assert.ok(afterAccept.approved);
    assert.equal(afterAccept.action, "reuse");
    assert.equal(
      afterAccept.action === "reuse" ? afterAccept.reuse.taskId : null,
      "A",
    );
    const reused = ledger.markReused(scope, {
      taskId: "B",
      version: 1,
      reuseTaskId: "A",
      inputVersion: "iv-shared",
    });
    assert.equal(reused.task.status, "accepted");
    assert.equal(reused.task.runId, "run-a");
    assert.equal(reused.task.inputVersion, "iv-shared");
    assert.equal(reused.attempt?.sourceTaskId, "A");
    assert.equal(reused.attempt?.sourceVersion, 1);
    const bSummary = ledger.panelResult(
      {
        projectId: scope.projectId,
        parentSessionId: scope.parentSessionId,
      },
      "B",
    )?.summary;
    assert.equal(bSummary?.inputVersion, "iv-shared");
    assert.equal(bSummary?.sourceTaskId, "A");
    assert.equal(bSummary?.sourceVersion, 1);
    assert.equal(
      ledger
        .panelResult(
          {
            projectId: scope.projectId,
            parentSessionId: scope.parentSessionId,
          },
          "B",
        )
        ?.attempts.filter((attempt) => attempt.kind === "run").length,
      0,
    );
  } finally {
    dispose();
  }
});

test("a late result from an invalidated running dependent is preserved, not promoted", () => {
  const { ledger, dispose } = openLedger();
  try {
    ledger.submit(scope, {
      planId: "plan",
      tasks: [
        task({ taskId: "A" }),
        task({ taskId: "B", dependsOn: ["A"] }),
        task({ taskId: "C", dependsOn: ["B"] }),
      ],
    });
    runSuccess(ledger, "A", "run-a", "iv-a1");
    ledger.update(scope, {
      taskId: "A",
      version: 1,
      runId: "run-a",
      action: "accept",
    });
    assert.deepEqual(statuses(ledger).B, { status: "ready", version: 1 });
    ledger.associateRun(scope, {
      taskId: "B",
      version: 1,
      runId: "run-b",
      workerId: "worker-b",
      inputVersion: "iv-b",
    });

    // A rework invalidates the running dependent but must not erase its work.
    ledger.update(scope, {
      taskId: "A",
      version: 1,
      runId: "run-a",
      action: "rework",
      notes: "redo A",
    });
    assert.deepEqual(statuses(ledger).A, { status: "ready", version: 2 });
    assert.deepEqual(statuses(ledger).B, { status: "review", version: 2 });
    assert.equal(statuses(ledger).C.status, "waiting");

    // The already-started B may still finish and keep its verbatim result.
    const late = ledger.finishRun(scope, {
      taskId: "B",
      version: 1,
      runId: "run-b",
      outcome: "succeeded",
      finalText: "B raw output with markers <!-- worker-task -->",
      conclusion: "B old result",
      verification: "B verified",
      evidence: ["evidence/B-old.log"],
    });
    assert.deepEqual(late.task.version, 2);
    assert.equal(late.task.status, "review");
    assert.equal(late.attempt?.version, 1);
    assert.equal(late.attempt?.status, "succeeded");
    assert.equal(late.attempt?.finalText, undefined);
    const lateFull = ledger.result(scope, { taskId: "B", full: true });
    assert.equal(
      lateFull?.detail?.attempts.find((item) => item.version === 1)?.finalText,
      "B raw output with markers <!-- worker-task -->",
    );

    const byRun = ledger.attemptForRun(scope, "run-b");
    assert.equal(byRun?.attempt.version, 1);
    assert.equal(
      byRun?.attempt.finalText,
      "B raw output with markers <!-- worker-task -->",
    );
    assert.equal(
      ledger.result(scope, { runId: "run-b" })?.conclusion,
      "B old result",
    );

    // A stale accept of the old version cannot unlock C.
    assert.equal(
      codeOf(() =>
        ledger.update(scope, {
          taskId: "B",
          version: 1,
          runId: "run-b",
          action: "accept",
        }),
      ),
      "TASK_STALE",
    );
    assert.equal(statuses(ledger).C.status, "waiting");

    runSuccess(ledger, "A", "run-a2", "iv-a2");
    ledger.update(scope, {
      taskId: "A",
      version: 2,
      runId: "run-a2",
      action: "accept",
    });
    // The invalidated B stays in review until the session decides explicitly.
    assert.deepEqual(statuses(ledger).B, { status: "review", version: 2 });
    const reuse = ledger.update(scope, {
      taskId: "B",
      version: 2,
      runId: null,
      action: "reuse",
      notes: "old B result revalidated against new A",
    });
    assert.equal(reuse.task.status, "accepted");
    assert.equal(reuse.attempt?.kind, "reuse");
    assert.equal(reuse.attempt?.finalText, undefined);
    assert.equal(
      ledger
        .result(scope, { taskId: "B", full: true })
        ?.detail?.attempts.find((item) => item.version === 2)?.finalText,
      "B raw output with markers <!-- worker-task -->",
    );
    const compactReuse = ledger.result(scope, {
      taskId: "B",
      view: "compact",
    });
    assert.equal(compactReuse?.summary.version, 2);
    assert.equal(compactReuse?.attempt?.version, 2);
    assert.equal(compactReuse?.attempt?.kind, "reuse");
    assert.equal(compactReuse?.attempt?.runId, "run-b");
    assert.equal(compactReuse?.attempt?.cwd, null);
    assert.equal(compactReuse?.finalText, undefined);
    assert.deepEqual(statuses(ledger).C, { status: "ready", version: 1 });
  } finally {
    dispose();
  }
});

test("unstarted waiting dependents become ready automatically after an upstream rework", () => {
  const { ledger, dispose } = openLedger();
  try {
    ledger.submit(scope, {
      planId: "plan",
      tasks: [task({ taskId: "A" }), task({ taskId: "B", dependsOn: ["A"] })],
    });
    runSuccess(ledger, "A", "run-a1", "iv-a1");
    ledger.update(scope, {
      taskId: "A",
      version: 1,
      runId: "run-a1",
      action: "accept",
    });
    assert.deepEqual(statuses(ledger).B, { status: "ready", version: 1 });

    // B has not started, so the rework simply sends it back to waiting.
    ledger.update(scope, {
      taskId: "A",
      version: 1,
      runId: "run-a1",
      action: "rework",
      notes: "A again",
    });
    assert.deepEqual(statuses(ledger).B, { status: "waiting", version: 1 });

    runSuccess(ledger, "A", "run-a2", "iv-a2");
    ledger.update(scope, {
      taskId: "A",
      version: 2,
      runId: "run-a2",
      action: "accept",
    });
    assert.deepEqual(statuses(ledger).B, { status: "ready", version: 1 });
    assert.equal(ledger.result(scope, { taskId: "B" })?.summary.reason, null);
  } finally {
    dispose();
  }
});

test("reworking an invalidated version retires the old result from reuse", () => {
  const { ledger, dispose } = openLedger();
  try {
    ledger.submit(scope, {
      planId: "plan",
      tasks: [task({ taskId: "A" }), task({ taskId: "B", dependsOn: ["A"] })],
    });
    runSuccess(ledger, "A", "run-a1", "iv-a1");
    ledger.update(scope, {
      taskId: "A",
      version: 1,
      runId: "run-a1",
      action: "accept",
    });
    runSuccess(ledger, "B", "run-b1", "iv-b1");
    ledger.update(scope, {
      taskId: "A",
      version: 1,
      runId: "run-a1",
      action: "rework",
    });
    assert.deepEqual(statuses(ledger).B, { status: "review", version: 2 });

    const reworked = ledger.update(scope, {
      taskId: "B",
      version: 2,
      runId: null,
      action: "rework",
      notes: "redo B from scratch",
    });
    assert.equal(reworked.task.version, 3);
    assert.equal(reworked.attempt?.status, "pending");
    const detail = ledger.panelResult(
      { projectId: scope.projectId, parentSessionId: scope.parentSessionId },
      "B",
    );
    assert.deepEqual(
      detail?.attempts.map((attempt) => [attempt.version, attempt.status]),
      [
        [1, "stale"],
        [3, "pending"],
      ],
    );
    // The explicitly reworked old result is no longer reusable.
    runSuccess(ledger, "A", "run-a2", "iv-a2");
    ledger.update(scope, {
      taskId: "A",
      version: 2,
      runId: "run-a2",
      action: "accept",
    });
    assert.equal(
      codeOf(() =>
        ledger.update(scope, {
          taskId: "B",
          version: 3,
          runId: null,
          action: "reuse",
        }),
      ),
      "TASK_NOTHING_TO_REUSE",
    );
  } finally {
    dispose();
  }
});

test("snapshot paginates open tasks, panel includes settled tasks, and scopes stay isolated", () => {
  const { ledger, dispose } = openLedger();
  try {
    ledger.submit(scope, {
      planId: "plan",
      tasks: ["A", "B", "C"].map((taskId) => task({ taskId })),
    });
    const first = ledger.snapshot(scope, { limit: 2 });
    assert.equal(first.items.length, 2);
    assert.ok(first.nextCursor);
    const second = ledger.snapshot(scope, {
      limit: 2,
      cursor: first.nextCursor ?? undefined,
    });
    assert.equal(second.items.length, 1);
    assert.equal(second.nextCursor, null);
    assert.deepEqual(
      [...first.items, ...second.items].map((item) => item.taskId).sort(),
      ["A", "B", "C"],
    );

    runSuccess(ledger, "A", "run-a");
    ledger.update(scope, {
      taskId: "A",
      version: 1,
      runId: "run-a",
      action: "accept",
    });
    assert.equal(ledger.snapshot(scope).items.length, 2);
    assert.equal(
      ledger.panel({
        projectId: scope.projectId,
        parentSessionId: scope.parentSessionId,
        limit: 200,
      }).items.length,
      3,
    );
    const otherScope: WorkerTaskScope = {
      parentSessionId: scope.parentSessionId,
      projectId: "project-other",
    };
    ledger.submit(otherScope, {
      planId: "plan",
      tasks: [task({ taskId: "A", prompt: "other project A" })],
    });
    assert.equal(
      ledger.panel({
        projectId: "project-other",
        parentSessionId: scope.parentSessionId,
        limit: 200,
      }).items.length,
      1,
    );
    assert.equal(
      ledger.result(otherScope, { taskId: "A" })?.summary.projectId,
      otherScope.projectId,
    );
    assert.equal(
      ledger.result(scope, { taskId: "A" })?.summary.projectId,
      scope.projectId,
    );
    assert.equal(
      ledger.panelResult(
        {
          projectId: otherScope.projectId,
          parentSessionId: otherScope.parentSessionId,
        },
        "A",
      )?.task.prompt,
      "other project A",
    );
    assert.equal(ledger.attemptForRun(scope, "run-a")?.task.taskId, "A");
    assert.equal(ledger.attemptForRun(otherScope, "run-a"), null);
  } finally {
    dispose();
  }
});

test("panel pages on immutable creation time so a touched unviewed row is not skipped", () => {
  let clock = Date.parse("2026-01-03T00:00:00.000Z");
  const { ledger, dispose } = openLedger(() => (clock += 1000));
  try {
    ledger.submit(scope, {
      planId: "plan",
      tasks: ["A", "B", "C", "D", "E"].map((taskId) => task({ taskId })),
    });
    const first = ledger.panel({ limit: 2 });
    const firstIds = first.items.map((item) => item.taskId);
    assert.ok(first.nextCursor);
    // A row still behind the cursor is touched by a later status/reason update.
    const touched = ["A", "B", "C", "D", "E"].find(
      (taskId) => !firstIds.includes(taskId),
    );
    assert.ok(touched);
    ledger.setRuntimeReason(
      scope,
      touched,
      1,
      "TASK_DEPENDENCIES_UNMET: later",
    );
    const second = ledger.panel({ limit: 2, cursor: first.nextCursor });
    assert.ok(second.nextCursor);
    const third = ledger.panel({ limit: 2, cursor: second.nextCursor });
    const seen = [
      ...firstIds,
      ...second.items.map((item) => item.taskId),
      ...third.items.map((item) => item.taskId),
    ];
    assert.deepEqual([...seen].sort(), ["A", "B", "C", "D", "E"]);
    assert.equal(first.items[0].taskId, "E");
  } finally {
    dispose();
  }
});

test("a pre-created_at panel cursor restarts once at the first page and drops no row", () => {
  let clock = Date.parse("2026-01-05T00:00:00.000Z");
  const { ledger, dispose } = openLedger(() => (clock += 1000));
  try {
    ledger.submit(scope, {
      planId: "plan",
      tasks: ["A", "B", "C"].map((taskId) => task({ taskId })),
    });
    // The previous panel ordered by updated_at: touching B then A made the first old page A, B,
    // so an old B cursor was issued while C was still unread. Mapping that cursor's anchor onto
    // the creation order would return only A and hide C.
    ledger.setRuntimeReason(scope, "B", 1, "TOUCH_B");
    clock += 60_000;
    ledger.setRuntimeReason(scope, "A", 1, "TOUCH_A");
    const anchor = ledger.panelResult(scope, "B")!.task;
    const legacy = Buffer.from(
      JSON.stringify({
        primary: anchor.updatedAt,
        id: anchor.taskId,
        parentSessionId: anchor.parentSessionId,
        projectId: anchor.projectId,
      }),
    ).toString("base64url");

    const upgrade = ledger.panel({ limit: 2, cursor: legacy });
    assert.deepEqual(
      upgrade.items.map((item) => item.taskId),
      ["C", "B"],
    );
    assert.ok(upgrade.nextCursor);
    const decoded = JSON.parse(
      Buffer.from(upgrade.nextCursor, "base64url").toString("utf8"),
    );
    assert.equal(decoded.order, "createdAt");
    assert.equal(decoded.primary, anchor.createdAt);
    const last = ledger.panel({ limit: 2, cursor: upgrade.nextCursor });
    assert.deepEqual(
      last.items.map((item) => item.taskId),
      ["A"],
    );
    assert.equal(last.nextCursor, null);
    // The upgrade page repeats B, which the old page already showed, but no row is lost.
    assert.deepEqual(
      new Set([
        "A",
        "B",
        ...upgrade.items.map((item) => item.taskId),
        ...last.items.map((item) => item.taskId),
      ]),
      new Set(["A", "B", "C"]),
    );
  } finally {
    dispose();
  }
});

test("full result returns the original text, plan, attempts, and report", () => {
  const { ledger, dispose } = openLedger();
  try {
    ledger.submit(scope, {
      planId: "plan",
      baseline: "main@abc",
      constraints: "no new dependencies",
      checks: "npm test -- tasks",
      tasks: [
        task({
          taskId: "A",
          prompt: "original prompt",
          acceptance: "explicit acceptance",
          verificationKey: "vk",
        }),
      ],
    });
    runSuccess(ledger, "A", "run-a");
    ledger.update(scope, {
      taskId: "A",
      version: 1,
      runId: "run-a",
      action: "accept",
    });

    const summary = ledger.result(scope, { taskId: "A" });
    assert.equal(summary?.summary.status, "accepted");
    assert.equal(summary?.detail, undefined);

    const full = ledger.result(scope, { taskId: "A", full: true });
    assert.ok(full?.detail);
    assert.equal(full.detail.task.prompt, "original prompt");
    assert.equal(full.detail.plan?.checks, "npm test -- tasks");
    assert.equal(full.detail.attempts.length, 1);
    assert.doesNotMatch(full.detail.report, /original prompt/);
    assert.match(full.detail.report, /A done/);
    assert.match(full.detail.report, /evidence\/A\.log/);
  } finally {
    dispose();
  }
});

test("panel supports global, project, and parent scopes with a scope-unique keyset", () => {
  const fixed = Date.parse("2026-01-02T03:04:05.000Z");
  const { ledger, dispose } = openLedger(() => fixed);
  const scopes: WorkerTaskScope[] = [
    { parentSessionId: "parent-a", projectId: "project-x" },
    { parentSessionId: "parent-a", projectId: "project-y" },
    { parentSessionId: "parent-b", projectId: "project-x" },
    { parentSessionId: "parent-b", projectId: "project-y" },
  ];
  try {
    for (const item of scopes)
      ledger.submit(item, {
        planId: "plan",
        tasks: [
          task({
            taskId: "same-id",
            prompt: item.projectId + "/" + item.parentSessionId,
          }),
        ],
      });

    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = ledger.panel({ cursor, limit: 1 });
      assert.equal(page.items.length, 1);
      const row = page.items[0];
      assert.equal(row.taskId, "same-id");
      seen.push(row.projectId + "/" + row.parentSessionId);
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    assert.equal(seen.length, 4);
    assert.equal(new Set(seen).size, 4);

    const project = ledger.panel({ projectId: "project-x", limit: 10 });
    assert.equal(project.items.length, 2);
    assert.ok(project.items.every((item) => item.projectId === "project-x"));
    const parent = ledger.panel({ parentSessionId: "parent-a", limit: 10 });
    assert.equal(parent.items.length, 2);
    assert.ok(
      parent.items.every((item) => item.parentSessionId === "parent-a"),
    );
    const both = ledger.panel({
      projectId: "project-x",
      parentSessionId: "parent-a",
      limit: 10,
    });
    assert.deepEqual(
      both.items.map((item) => item.taskId),
      ["same-id"],
    );
  } finally {
    dispose();
  }
});

test("runtime reasons shadow business reasons, persist in every view, and clear on version/close", () => {
  const { ledger, dispose } = openLedger();
  try {
    ledger.submit(scope, {
      planId: "plan",
      tasks: [task({ taskId: "A" })],
    });
    ledger.setRuntimeReason(scope, "A", 1, "WAITING_INPUT: provide token");
    assert.equal(
      ledger.snapshot(scope).items[0].reason,
      "WAITING_INPUT: provide token",
    );
    assert.equal(
      ledger.panel({
        projectId: scope.projectId,
        parentSessionId: scope.parentSessionId,
      }).items[0].reason,
      "WAITING_INPUT: provide token",
    );
    const detail = ledger.panelResult(
      { projectId: scope.projectId, parentSessionId: scope.parentSessionId },
      "A",
    );
    assert.equal(detail?.task.runtimeReason, "WAITING_INPUT: provide token");
    assert.equal(detail?.task.reason, null);

    ledger.setRuntimeReason(scope, "A", 1, null);
    assert.equal(ledger.snapshot(scope).items[0].reason, null);

    // A rework keeps its business notes as the reason; a stale runtime packet cannot reappear.
    runSuccess(ledger, "A", "run-a");
    ledger.setRuntimeReason(scope, "A", 1, "REVIEW_BLOCKED");
    ledger.update(scope, {
      taskId: "A",
      version: 1,
      runId: "run-a",
      action: "rework",
      notes: "redo with tests",
    });
    const reworked = ledger.snapshot(scope).items[0];
    assert.equal(reworked.reason, "redo with tests");
    ledger.setRuntimeReason(scope, "A", 1, "OLD_VERSION_REASON");
    assert.equal(ledger.snapshot(scope).items[0].reason, "redo with tests");

    // Closing clears the runtime reason but preserves the business reason.
    ledger.associateRun(scope, {
      taskId: "A",
      version: 2,
      runId: "run-a2",
      workerId: "worker-1",
    });
    ledger.setRuntimeReason(scope, "A", 2, "RUNNING_SLOW");
    ledger.finishRun(scope, {
      taskId: "A",
      version: 2,
      runId: "run-a2",
      outcome: "succeeded",
      conclusion: "done",
    });
    assert.equal(ledger.snapshot(scope).items[0].reason, null);
    ledger.setRuntimeReason(scope, "A", 2, "REVIEW_REQUIRED");
    assert.equal(ledger.snapshot(scope).items[0].reason, "REVIEW_REQUIRED");
    ledger.update(scope, {
      taskId: "A",
      version: 2,
      runId: "run-a2",
      action: "accept",
    });
    ledger.setRuntimeReason(scope, "A", 2, "MUST_NOT_STICK");
    assert.equal(ledger.result(scope, { taskId: "A" })?.summary.reason, null);
    assert.equal(
      ledger.panelResult(
        { projectId: scope.projectId, parentSessionId: scope.parentSessionId },
        "A",
      )?.task.runtimeReason,
      null,
    );
  } finally {
    dispose();
  }
});

test("default results and receipts omit 10k verbatim text; full keeps one copy per attempt", () => {
  const { ledger, dispose } = openLedger();
  const raw = "x".repeat(9_980) + "\nUNIQUE_TAIL_MARKER_10K";
  try {
    ledger.submit(scope, {
      planId: "plan",
      tasks: [task({ taskId: "A" })],
    });
    ledger.launchDecision(scope, { taskId: "A", inputVersion: "iv-long" });
    ledger.associateRun(scope, {
      taskId: "A",
      version: 1,
      runId: "run-a",
      workerId: "worker-A",
      inputVersion: "iv-long",
    });
    ledger.finishRun(scope, {
      taskId: "A",
      version: 1,
      runId: "run-a",
      outcome: "succeeded",
      finalText: raw,
      parsed: false,
    });

    const short = ledger.result(scope, { taskId: "A" });
    assert.ok(short);
    assert.equal(short.parsed, false);
    assert.ok(short.excerpt);
    assert.equal(short.attempt?.finalText, undefined);
    assert.equal(short.detail, undefined);
    assert.ok(!JSON.stringify(short).includes(raw));
    assert.ok(!short.report?.includes(raw));

    const receipt = ledger.update(scope, {
      taskId: "A",
      version: 1,
      runId: "run-a",
      action: "accept",
    });
    assert.equal(receipt.attempt?.finalText, undefined);
    assert.ok(!JSON.stringify(receipt).includes(raw));

    const full = ledger.result(scope, { taskId: "A", full: true });
    assert.ok(full?.detail);
    assert.equal(full.attempt?.finalText, undefined);
    assert.equal(full.detail.attempts.length, 1);
    assert.equal(full.detail.attempts[0].finalText, raw);
    assert.ok(!full.report?.includes(raw));
    assert.equal(
      JSON.stringify(full).split("UNIQUE_TAIL_MARKER_10K").length - 1,
      1,
    );

    const byRun = ledger.result(scope, { runId: "run-a", full: true });
    assert.equal(byRun?.detail?.attempts[0].finalText, raw);
    assert.equal(
      JSON.stringify(byRun).split("UNIQUE_TAIL_MARKER_10K").length - 1,
      1,
    );
  } finally {
    dispose();
  }
});

test("compact review and report keep exact attempt loci without plan or history", () => {
  const { ledger, dispose } = openLedger();
  const raw1 = "v1-" + "x".repeat(3_000) + "-TAIL1";
  const raw2 = "v2-" + "y".repeat(3_000) + "-TAIL2";
  try {
    ledger.submit(scope, {
      planId: "plan-compact",
      baseline: "base-compact",
      tasks: [task({ taskId: "A" })],
    });
    ledger.launchDecision(scope, { taskId: "A", inputVersion: "iv-1" });
    ledger.associateRun(scope, {
      taskId: "A",
      version: 1,
      runId: "run-1",
      workerId: "worker-A",
      inputVersion: "iv-1",
    });
    ledger.finishRun(scope, {
      taskId: "A",
      version: 1,
      runId: "run-1",
      outcome: "succeeded",
      finalText: raw1,
      conclusion: "A one",
      verification: "v1 ok",
      evidence: ["evidence/a1.log"],
      artifacts: [{ path: "out/a1.md", commit: "c1" }],
      workspace: { mode: "existing", path: "/work/a-one" },
      parsed: true,
    });
    ledger.update(scope, {
      taskId: "A",
      version: 1,
      runId: "run-1",
      action: "rework",
      notes: "redo",
    });
    ledger.launchDecision(scope, { taskId: "A", inputVersion: "iv-2" });
    ledger.associateRun(scope, {
      taskId: "A",
      version: 2,
      runId: "run-2",
      workerId: "worker-A",
      inputVersion: "iv-2",
    });
    ledger.finishRun(scope, {
      taskId: "A",
      version: 2,
      runId: "run-2",
      outcome: "succeeded",
      finalText: raw2,
      conclusion: "A two",
      verification: "v2 ok",
      evidence: ["evidence/a2.log"],
      artifacts: [{ path: "out/a2.md", commit: "c2" }],
      workspace: { mode: "existing", path: "/work/a-two" },
      parsed: true,
    });

    const current = ledger.result(scope, { taskId: "A", view: "compact" });
    assert.equal(current?.summary.version, 2);
    assert.equal(current?.summary.status, "review");
    assert.equal(current?.attempt?.version, 2);
    assert.equal(current?.attempt?.runId, "run-2");
    assert.equal(current?.attempt?.workerId, "worker-A");
    assert.equal(current?.attempt?.cwd, "/work/a-two");
    assert.deepEqual(current?.attempt?.artifacts, [
      { path: "out/a2.md", commit: "c2" },
    ]);
    assert.equal(current?.conclusion, "A two");
    assert.equal(current?.verification, "v2 ok");
    assert.deepEqual(current?.evidence, ["evidence/a2.log"]);
    assert.equal(current?.parsed, true);
    assert.ok(current?.excerpt?.startsWith("v2-"));
    assert.equal(current?.finalText, undefined);
    assert.ok(!("report" in (current as object)));
    assert.ok(!("detail" in (current as object)));
    assert.ok(!JSON.stringify(current).includes(raw2));

    // A historical run keeps its own locator/cwd/artifacts while the summary stays current.
    const historical = ledger.result(scope, { runId: "run-1", view: "compact" });
    assert.equal(historical?.summary.version, 2);
    assert.equal(historical?.attempt?.version, 1);
    assert.equal(historical?.attempt?.runId, "run-1");
    assert.equal(historical?.attempt?.cwd, "/work/a-one");
    assert.deepEqual(historical?.attempt?.artifacts, [
      { path: "out/a1.md", commit: "c1" },
    ]);
    assert.equal(historical?.conclusion, "A one");
    assert.ok(!JSON.stringify(historical).includes(raw1));

    const report = ledger.result(scope, { runId: "run-1", view: "report" });
    assert.equal(report?.attempt?.version, 1);
    assert.equal(report?.finalText, raw1);
    assert.ok(!("detail" in (report as object)));
    assert.ok(!JSON.stringify(report).includes(raw2));
    assert.equal(
      ledger.result(scope, { taskId: "A", view: "report" })?.finalText,
      raw2,
    );

    // Omitted view and full:true keep the existing projections.
    const plain = ledger.result(scope, { taskId: "A" });
    assert.ok(plain?.report?.includes("A two"));
    assert.equal(plain?.attempt?.finalText, undefined);
    assert.equal(plain?.detail, undefined);
    assert.equal(
      ledger.result(scope, { taskId: "A", full: true })?.detail?.attempts.length,
      2,
    );

    // full:true wins over a compact/report view, while a mismatched pair stays not-found.
    const fullCompact = ledger.result(scope, {
      taskId: "A",
      full: true,
      view: "compact",
    });
    assert.ok(fullCompact?.report?.includes("A two"));
    assert.equal(fullCompact?.detail?.attempts.length, 2);
    assert.equal(fullCompact?.attempt?.finalText, undefined);
    const fullReport = ledger.result(scope, {
      taskId: "A",
      full: true,
      view: "report",
    });
    assert.equal(fullReport?.detail?.attempts.length, 2);
    assert.ok(
      fullReport?.detail?.attempts.some((item) => item.finalText === raw1),
    );
    // A boolean `full` cannot pick the compact overload even with a compact view: runtime full
    // wins, so the type must stay the summary/compact union and expose `report`.
    const dynamicFull: boolean = Date.now() > 0;
    const dynamicResult = ledger.result(scope, {
      taskId: "A",
      view: "compact",
      full: dynamicFull,
    });
    if (!dynamicResult || !("report" in dynamicResult))
      assert.fail("a boolean full must keep the summary/compact union");
    assert.ok(dynamicResult?.report?.includes("A two"));
    assert.equal(
      ledger.result(scope, {
        taskId: "A",
        runId: "run-missing",
        view: "compact",
      }),
      null,
    );
  } finally {
    dispose();
  }
});

test("task and run locators resolve the same attempt and reject a mismatched pair", () => {
  const { ledger, dispose } = openLedger();
  try {
    ledger.submit(scope, {
      planId: "plan-locator",
      tasks: [task({ taskId: "A" }), task({ taskId: "B" })],
    });
    runSuccess(ledger, "A", "run-a");
    runSuccess(ledger, "B", "run-b");

    const byRun = ledger.result(scope, { runId: "run-b" });
    const both = ledger.result(scope, { taskId: "B", runId: "run-b" });
    assert.equal(byRun?.attempt?.runId, "run-b");
    assert.equal(both?.attempt?.runId, "run-b");
    assert.deepEqual(both?.attempt, byRun?.attempt);
    assert.equal(both?.conclusion, "B done");

    // A run bound to another task never borrows the requested task's current attempt.
    assert.equal(ledger.result(scope, { taskId: "A", runId: "run-b" }), null);
    assert.equal(
      ledger.result(scope, { taskId: "B", runId: "run-missing" }),
      null,
    );
  } finally {
    dispose();
  }
});

test("a historical run locator returns that version and its report", () => {
  const { ledger, dispose } = openLedger();
  try {
    ledger.submit(scope, {
      planId: "plan-history",
      tasks: [
        task({ taskId: "A" }),
        task({ taskId: "B", dependsOn: ["A"] }),
      ],
    });
    runSuccess(ledger, "A", "run-a");
    ledger.update(scope, {
      taskId: "A",
      version: 1,
      runId: "run-a",
      action: "accept",
    });
    ledger.associateRun(scope, {
      taskId: "B",
      version: 1,
      runId: "run-b",
      workerId: "worker-b",
      inputVersion: "iv-b",
    });
    // Reworking A invalidates B and advances it to version 2; its v1 run stays readable.
    ledger.update(scope, {
      taskId: "A",
      version: 1,
      runId: "run-a",
      action: "rework",
      notes: "redo A",
    });
    ledger.finishRun(scope, {
      taskId: "B",
      version: 1,
      runId: "run-b",
      outcome: "succeeded",
      finalText: "B raw output",
      conclusion: "B old result",
      verification: "B old verified",
      evidence: ["evidence/B-old.log"],
    });
    assert.deepEqual(statuses(ledger).B, { status: "review", version: 2 });

    const both = ledger.result(scope, { taskId: "B", runId: "run-b" });
    assert.ok(both);
    assert.equal(both.attempt?.version, 1);
    assert.equal(both.attempt?.finalText, undefined);
    assert.equal(both.conclusion, "B old result");
    assert.match(both.report ?? "", /- version: 1\n/);
    assert.match(both.report ?? "", /B old result/);
    // The task summary still describes the current version, but the report follows the run.
    assert.equal(both.summary.version, 2);

    const full = ledger.result(scope, {
      taskId: "B",
      runId: "run-b",
      full: true,
    });
    assert.equal(
      full?.detail?.attempts.find((item) => item.version === 1)?.finalText,
      "B raw output",
    );
    assert.match(full?.detail?.report ?? "", /- version: 1\n/);
  } finally {
    dispose();
  }
});

test("a shared reuse run resolves to the producer by run and to each task by both ids", () => {
  const { ledger, dispose } = openLedger();
  try {
    ledger.submit(scope, {
      planId: "plan-shared-locator",
      tasks: [
        task({ taskId: "A", verificationKey: "shared" }),
        task({ taskId: "B", verificationKey: "shared" }),
      ],
    });
    runSuccess(ledger, "A", "run-a");
    ledger.update(scope, {
      taskId: "A",
      version: 1,
      runId: "run-a",
      action: "accept",
    });
    const decision = ledger.launchDecision(scope, {
      taskId: "B",
      inputVersion: "iv-1",
    });
    assert.ok(decision.approved);
    assert.equal(decision.action, "reuse");
    ledger.markReused(scope, {
      taskId: "B",
      version: 1,
      reuseTaskId: "A",
      inputVersion: "iv-1",
    });

    const byRun = ledger.result(scope, { runId: "run-a" });
    assert.equal(byRun?.attempt?.taskId, "A");
    assert.equal(byRun?.attempt?.kind, "run");
    const reused = ledger.result(scope, { taskId: "B", runId: "run-a" });
    assert.equal(reused?.attempt?.taskId, "B");
    assert.equal(reused?.attempt?.kind, "reuse");
    const producer = ledger.result(scope, { taskId: "A", runId: "run-a" });
    assert.equal(producer?.attempt?.taskId, "A");
    assert.equal(producer?.attempt?.kind, "run");
  } finally {
    dispose();
  }
});

test("rework invalidates an accepted reuse source edge and its downstream", () => {
  const { ledger, dispose } = openLedger();
  try {
    ledger.submit(scope, {
      planId: "plan-shared",
      tasks: [
        task({ taskId: "A", verificationKey: "shared" }),
        task({ taskId: "B", verificationKey: "shared" }),
        task({ taskId: "C", dependsOn: ["B"] }),
      ],
    });
    runSuccess(ledger, "A", "run-a");
    ledger.update(scope, {
      taskId: "A",
      version: 1,
      runId: "run-a",
      action: "accept",
    });
    const decision = ledger.launchDecision(scope, {
      taskId: "B",
      inputVersion: "iv-1",
    });
    assert.ok(decision.approved);
    assert.equal(decision.action, "reuse");
    ledger.markReused(scope, {
      taskId: "B",
      version: 1,
      reuseTaskId: "A",
      inputVersion: "iv-1",
    });
    assert.deepEqual(statuses(ledger), {
      A: { status: "accepted", version: 1 },
      B: { status: "accepted", version: 1 },
      C: { status: "ready", version: 1 },
    });
    const reused = ledger.result(scope, { taskId: "B", full: true });
    assert.equal(reused?.detail?.task.reusedFromTaskId, "A");
    assert.equal(reused?.detail?.task.reusedFromVersion, 1);

    ledger.update(scope, {
      taskId: "A",
      version: 1,
      runId: "run-a",
      action: "rework",
      notes: "redo A",
    });
    assert.deepEqual(statuses(ledger), {
      A: { status: "ready", version: 2 },
      B: { status: "review", version: 2 },
      C: { status: "waiting", version: 1 },
    });
    assert.notEqual(
      ledger.launchDecision(scope, { taskId: "C" }).approved,
      true,
    );
    assert.equal(
      codeOf(() =>
        ledger.update(scope, {
          taskId: "B",
          version: 1,
          runId: "run-a",
          action: "accept",
        }),
      ),
      "TASK_STALE",
    );
    assert.deepEqual(statuses(ledger), {
      A: { status: "ready", version: 2 },
      B: { status: "review", version: 2 },
      C: { status: "waiting", version: 1 },
    });

    ledger.update(scope, {
      taskId: "B",
      version: 2,
      runId: null,
      action: "reuse",
    });
    assert.deepEqual(statuses(ledger), {
      A: { status: "ready", version: 2 },
      B: { status: "accepted", version: 2 },
      C: { status: "ready", version: 1 },
    });
    const reusedAgain = ledger.result(scope, { taskId: "B", full: true });
    assert.equal(reusedAgain?.detail?.task.reusedFromTaskId, "A");
    assert.equal(reusedAgain?.detail?.task.reusedFromVersion, 1);
  } finally {
    dispose();
  }
});

test("shared plan input is fixed by the first batch and duplicate submits report current state", () => {
  const { ledger, dispose } = openLedger();
  try {
    ledger.submit(scope, {
      planId: "plan-fixed",
      baseline: "base-1",
      tasks: [task({ taskId: "A" })],
    });
    const later = ledger.submit(scope, {
      planId: "plan-fixed",
      tasks: [task({ taskId: "B" })],
    });
    assert.equal(later.reused, false);
    assert.equal(
      ledger.result(scope, { taskId: "B", full: true })?.detail?.plan?.baseline,
      "base-1",
    );
    assert.equal(
      codeOf(() =>
        ledger.submit(scope, {
          planId: "plan-fixed",
          baseline: "base-2",
          tasks: [task({ taskId: "C" })],
        }),
      ),
      "TASK_CONTENT_CONFLICT",
    );
    assert.equal(
      ledger.result(scope, { taskId: "B", full: true })?.detail?.plan?.baseline,
      "base-1",
    );

    runSuccess(ledger, "A", "run-a");
    ledger.update(scope, {
      taskId: "A",
      version: 1,
      runId: "run-a",
      action: "rework",
    });
    const duplicate = ledger.submit(scope, {
      planId: "plan-fixed",
      baseline: "base-1",
      tasks: [task({ taskId: "A" })],
    });
    assert.equal(duplicate.reused, true);
    assert.deepEqual(
      duplicate.tasks.map((item) => [item.taskId, item.version, item.status]),
      [["A", 2, "ready"]],
    );
  } finally {
    dispose();
  }
});

test("a late terminal packet after abandon annotates the old attempt only", () => {
  const { ledger, dispose } = openLedger();
  try {
    ledger.submit(scope, {
      planId: "plan-abandon",
      tasks: [task({ taskId: "A" })],
    });
    const input = ledger.launchInput(scope, { taskId: "A" });
    assert.ok(input);
    ledger.associateRun(scope, {
      taskId: "A",
      version: input.version,
      runId: "run-late",
      workerId: "worker-A",
      inputVersion: "iv-1",
    });
    ledger.update(scope, {
      taskId: "A",
      version: 1,
      runId: "run-late",
      action: "abandon",
    });
    ledger.finishRun(scope, {
      taskId: "A",
      version: 1,
      runId: "run-late",
      outcome: "succeeded",
      finalText: "late raw output",
      conclusion: "late conclusion",
    });
    const closed = ledger.result(scope, { taskId: "A", full: true });
    assert.equal(closed?.summary.status, "abandoned");
    assert.equal(closed?.summary.version, 1);
    assert.equal(closed?.detail?.attempts.length, 1);
    assert.equal(closed?.detail?.attempts[0].status, "abandoned");
    assert.equal(closed?.detail?.attempts[0].finalText, "late raw output");
    assert.equal(closed?.detail?.attempts[0].conclusion, "late conclusion");
  } finally {
    dispose();
  }
});

test("attempt workspace survives finish and is inherited by explicit reuse", () => {
  const { ledger, dispose } = openLedger();
  try {
    const workspace = {
      mode: "worktree" as const,
      path: "/tmp/worktrees/worker-a",
      sourcePath: "/repo",
      baseCommit: "commit-a",
      createdByPlugin: true,
    };
    ledger.submit(scope, {
      planId: "plan-workspace",
      tasks: [
        task({ taskId: "A", verificationKey: "workspace-key" }),
        task({ taskId: "B", verificationKey: "workspace-key" }),
      ],
    });
    const input = ledger.launchInput(scope, { taskId: "A" });
    assert.ok(input);
    ledger.associateRun(scope, {
      taskId: "A",
      version: 1,
      runId: "run-a",
      workerId: "worker-A",
      inputVersion: "iv-1",
    });
    ledger.finishRun(scope, {
      taskId: "A",
      version: 1,
      runId: "run-a",
      outcome: "succeeded",
      workspace,
    });
    ledger.update(scope, {
      taskId: "A",
      version: 1,
      runId: "run-a",
      action: "accept",
    });
    const detailA = ledger.result(scope, { taskId: "A", full: true });
    assert.deepEqual(detailA?.detail?.attempts[0].workspace, workspace);

    ledger.markReused(scope, {
      taskId: "B",
      version: 1,
      reuseTaskId: "A",
      inputVersion: "iv-1",
    });
    const detailB = ledger.result(scope, { taskId: "B", full: true });
    assert.deepEqual(detailB?.detail?.attempts[0].workspace, workspace);
    assert.equal(detailB?.detail?.task.reusedFromTaskId, "A");
    assert.equal(detailB?.detail?.task.reusedFromVersion, 1);
  } finally {
    dispose();
  }
});

test("an upstream rework never reopens an abandoned reuse dependent", () => {
  const { ledger, dispose } = openLedger();
  try {
    ledger.submit(scope, {
      planId: "plan-closed",
      tasks: [
        task({ taskId: "A", verificationKey: "closed-key" }),
        task({ taskId: "B", verificationKey: "closed-key" }),
        task({ taskId: "C", dependsOn: ["B"] }),
      ],
    });
    runSuccess(ledger, "A", "run-a");
    ledger.update(scope, {
      taskId: "A",
      version: 1,
      runId: "run-a",
      action: "accept",
    });
    ledger.markReused(scope, {
      taskId: "B",
      version: 1,
      reuseTaskId: "A",
      inputVersion: "iv-1",
    });
    ledger.update(scope, {
      taskId: "B",
      version: 1,
      runId: "run-a",
      action: "abandon",
    });
    ledger.update(scope, {
      taskId: "A",
      version: 1,
      runId: "run-a",
      action: "rework",
    });
    assert.deepEqual(statuses(ledger), {
      A: { status: "ready", version: 2 },
      B: { status: "abandoned", version: 1 },
      C: { status: "waiting", version: 1 },
    });
  } finally {
    dispose();
  }
});

test("duplicate submit stays task-id idempotent and keeps the verified input stamp", () => {
  const { ledger, dispose } = openLedger();
  try {
    const input = {
      planId: "plan-stamp",
      tasks: [task({ taskId: "c1", verificationKey: "stamp-key" })],
    };
    const first = ledger.submit(scope, input);
    assert.equal(first.tasks[0]?.inputVersion, null);
    runSuccess(ledger, "c1", "run-c1", "c1");
    ledger.update(scope, {
      taskId: "c1",
      version: 1,
      runId: "run-c1",
      action: "accept",
    });

    // A later repository move changes HEAD, not the submission content. Retrying must return the
    // same task, not create/launch a second one, and must expose the stamp actually verified.
    const retry = ledger.submit(scope, input);
    assert.equal(retry.reused, true);
    assert.deepEqual(
      retry.tasks.map((item) => ({
        taskId: item.taskId,
        version: item.version,
        status: item.status,
        created: item.created,
        inputVersion: item.inputVersion,
      })),
      [
        {
          taskId: "c1",
          version: 1,
          status: "accepted",
          created: false,
          inputVersion: "c1",
        },
      ],
    );
    const summary = ledger
      .panel({ limit: 10 })
      .items.find((item) => item.taskId === "c1");
    assert.equal(summary?.inputVersion, "c1");
    assert.equal(summary?.version, 1);
    const full = ledger.result(scope, { taskId: "c1", full: true });
    assert.ok(full);
    assert.equal(full.detail?.attempts.length, 1);
  } finally {
    dispose();
  }
});

test("a changed input during c1/V2 clears reuse credentials atomically but keeps manual acceptance", () => {
  const { ledger, dispose } = openLedger();
  try {
    ledger.submit(scope, {
      planId: "plan-changed",
      tasks: [
        task({ taskId: "A", verificationKey: "changed-key" }),
        task({ taskId: "B", verificationKey: "changed-key" }),
      ],
    });
    runSuccess(ledger, "A", "run-a", "c1");
    ledger.update(scope, {
      taskId: "A",
      version: 1,
      runId: "run-a",
      action: "accept",
    });
    ledger.update(scope, {
      taskId: "A",
      version: 1,
      runId: "run-a",
      action: "rework",
      notes: "redo at c1",
    });

    const decision = ledger.launchDecision(scope, { taskId: "A" });
    assert.ok(decision.approved);
    assert.equal(decision.action, "launch");
    ledger.associateRun(scope, {
      taskId: "A",
      version: 2,
      runId: "run-a2",
      workerId: "worker-a",
      inputVersion: "c1",
    });
    const finished = ledger.finishRun(scope, {
      taskId: "A",
      version: 2,
      runId: "run-a2",
      outcome: "succeeded",
      conclusion: "finished but the tree moved",
      finalText: "full report that must stay available",
      verifiedInputUnchanged: false,
    });
    assert.equal(finished.task.inputVersion, null);
    assert.match(finished.task.reason ?? "", /INPUT_CHANGED_DURING_RUN/);
    assert.equal(finished.attempt?.inputVersion, null);
    assert.equal(finished.attempt?.status, "succeeded");
    assert.equal(finished.task.status, "review");
    const finishedFull = ledger.result(scope, { taskId: "A", full: true });
    assert.ok(finishedFull);
    assert.equal(
      finishedFull.detail?.attempts.find((item) => item.version === 2)
        ?.finalText,
      "full report that must stay available",
    );

    const summary = ledger
      .panel({ limit: 10 })
      .items.find((item) => item.taskId === "A");
    assert.equal(summary?.version, 2);
    assert.equal(summary?.inputVersion, null);

    // B cannot inherit this result under the old c1 stamp.
    const bDecision = ledger.launchDecision(scope, {
      taskId: "B",
      inputVersion: "c1",
    });
    assert.ok(bDecision.approved);
    assert.equal(bDecision.action, "launch");

    // The report and manual acceptance remain available.
    ledger.update(scope, {
      taskId: "A",
      version: 2,
      runId: "run-a2",
      action: "accept",
    });
    const accepted = ledger.result(scope, { taskId: "A", full: true });
    assert.ok(accepted);
    assert.equal(accepted.summary.status, "accepted");
    assert.equal(accepted.summary.inputVersion, null);
    assert.equal(
      accepted.detail?.attempts.find((item) => item.version === 2)?.finalText,
      "full report that must stay available",
    );
  } finally {
    dispose();
  }
});

test("a first attempt that read guidance cannot supply shared verification", t => {
  const { ledger, dispose } = openLedger();
  t.after(dispose);
  ledger.submit(scope, {
    planId: "plan",
    tasks: ["A", "B"].map(taskId => task({ taskId, verificationKey: "suite" })),
  });
  const a = { taskId: "A", version: 1, runId: "run-a" };
  ledger.associateRun(scope, { ...a, workerId: "worker-a", inputVersion: "iv" });
  const current = ledger.taskSummary(scope, "A")!;
  ledger.queueMessage(scope, current, { fromTaskId: null, text: "UI only", read: false });
  ledger.takeMessages(scope, current);
  ledger.finishRun(scope, { ...a, outcome: "succeeded", conclusion: "UI passed" });
  ledger.update(scope, { ...a, action: "accept" });
  const b = { taskId: "B", version: 1, inputVersion: "iv" };
  const decision = ledger.launchDecision(scope, b);
  assert.ok(decision.approved);
  assert.equal(decision.action, "launch");
  assert.equal(codeOf(() => ledger.markReused(scope, { ...b, reuseTaskId: "A" })), "TASK_REUSE_UNAVAILABLE");
});

test("checkpoint waits for a steer receipt and reads rejected guidance in send order", t => {
  const { ledger, dispose } = openLedger();
  t.after(dispose);
  ledger.submit(scope, { planId: "p", tasks: [task({ taskId: "A" })] });
  ledger.associateRun(scope, { taskId: "A", version: 1, runId: "r", workerId: "w", inputVersion: null });
  const current = ledger.taskSummary(scope, "A")!;
  const first = ledger.queueMessage(scope, current, {
    fromTaskId: null, text: "v1", read: false, delivery: "steering",
  });
  ledger.queueMessage(scope, current, { fromTaskId: null, text: "v2", read: false });
  assert.deepEqual(ledger.takeMessages(scope, current), []);
  ledger.setDelivery(scope, current, first, "queued");
  assert.deepEqual(ledger.takeMessages(scope, current).map(m => m.text), ["v1", "v2"]);
  assert.deepEqual(ledger.takeMessages(scope, current), []);
});
