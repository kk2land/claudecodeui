import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { TaskLedger, TaskLedgerError } from "../server/task-ledger.js";
import { WorkerStore } from "../server/store.js";
import type {
  WorkerTaskScope,
  WorkerTaskSubmitItem,
} from "../shared/tasks.js";

const scope: WorkerTaskScope = {
  parentSessionId: "parent-ocx-ledger",
  projectId: "project-ocx-ledger",
};

function temporaryRoot(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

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

function openLedger(): {
  ledger: TaskLedger;
  store: WorkerStore;
  dispose: () => void;
} {
  const root = temporaryRoot("worker-ocx-ledger-");
  const store = new WorkerStore(path.join(root, "home"));
  return {
    ledger: new TaskLedger(store),
    store,
    dispose: () => {
      store.close();
      fs.rmSync(root, { recursive: true, force: true });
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

function submitOne(
  ledger: TaskLedger,
  item: WorkerTaskSubmitItem,
  planId = "plan-1",
): void {
  ledger.submit(scope, { planId, tasks: [item] });
}

function run(
  ledger: TaskLedger,
  taskId: string,
  runId: string,
  inputVersion = "iv-1",
): void {
  const decision = ledger.launchDecision(scope, { taskId, inputVersion });
  assert.ok(decision.approved, JSON.stringify(decision));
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
}

function finish(
  ledger: TaskLedger,
  taskId: string,
  runId: string,
  outcome: "succeeded" | "failed" | "waiting_input" = "succeeded",
  extra: Record<string, unknown> = {},
): void {
  const summary = ledger.taskSummary(scope, taskId);
  assert.ok(summary);
  ledger.finishRun(scope, {
    taskId,
    version: summary.version,
    runId,
    outcome,
    conclusion: `${taskId} done`,
    verification: `${taskId} verified`,
    evidence: [`evidence/${taskId}.log`],
    ...extra,
  });
}

function status(ledger: TaskLedger, taskId: string) {
  const summary = ledger.taskSummary(scope, taskId);
  assert.ok(summary);
  return summary;
}

test("gate blocks launch, resolve is option-checked and idempotent, and survives restart", () => {
  const { ledger, store, dispose } = openLedger();
  try {
    submitOne(
      ledger,
      task({
        taskId: "A",
        gate: { question: "选哪个方案？", options: ["a", "b"] },
      }),
    );
    const blocked = ledger.launchDecision(scope, {
      taskId: "A",
      inputVersion: "iv-1",
    });
    assert.equal(blocked.approved, false);
    if (!blocked.approved) assert.equal(blocked.reason, "TASK_GATE_PENDING");
    assert.match(status(ledger, "A").next ?? "", /action=resolve/);
    ledger.setRuntimeReason(
      scope,
      "A",
      1,
      "TASK_GATE_PENDING: 需要决定",
    );
    assert.equal(status(ledger, "A").attention, "blocked");

    assert.equal(
      codeOf(() =>
        ledger.update(scope, {
          taskId: "A",
          version: 1,
          runId: null,
          action: "resolve",
          notes: "c",
        }),
      ),
      "TASK_INVALID_INPUT",
    );

    ledger.update(scope, {
      taskId: "A",
      version: 1,
      runId: null,
      action: "resolve",
      notes: "a",
    });
    const resolved = status(ledger, "A");
    assert.equal(resolved.attention, undefined);
    assert.equal(resolved.runtimeReason, null);
    assert.equal(resolved.next, undefined);
    const repeat = ledger.update(scope, {
      taskId: "A",
      version: 1,
      runId: null,
      action: "resolve",
      notes: "a",
    });
    assert.equal(repeat.task.gate?.resolution, "a");
    assert.equal(
      codeOf(() =>
        ledger.update(scope, {
          taskId: "A",
          version: 1,
          runId: null,
          action: "resolve",
          notes: "b",
        }),
      ),
      "TASK_CONTENT_CONFLICT",
    );
    assert.equal(
      codeOf(() =>
        ledger.update(scope, {
          taskId: "A",
          version: 2,
          runId: null,
          action: "resolve",
          notes: "a",
        }),
      ),
      "TASK_STALE",
    );

    const restarted = new TaskLedger(store);
    assert.equal(status(restarted, "A").gate?.resolution, "a");
    const approved = restarted.launchDecision(scope, {
      taskId: "A",
      inputVersion: "iv-1",
    });
    assert.ok(approved.approved);
    const input = restarted.launchInput(scope, { taskId: "A" });
    assert.ok(input);
    assert.equal(input.gate?.resolution, "a");
    assert.equal((input.notes ?? "").split("关卡决定").length - 1, 1);
    restarted.associateRun(scope, {
      taskId: "A",
      version: 1,
      runId: "gate-run",
      workerId: "worker-a",
    });
    assert.equal(
      codeOf(() =>
        restarted.update(scope, {
          taskId: "A",
          version: 1,
          runId: "other-run",
          action: "resolve",
          notes: "a",
        }),
      ),
      "TASK_STALE",
    );
    const replayed = restarted.update(scope, {
      taskId: "A",
      version: 1,
      runId: null,
      action: "resolve",
      notes: "a",
    });
    assert.equal(replayed.task.gate?.resolution, "a");
    assert.equal(
      codeOf(() =>
        restarted.update(scope, {
          taskId: "A",
          version: 1,
          runId: null,
          action: "resolve",
          notes: "b",
        }),
      ),
      "TASK_CONTENT_CONFLICT",
    );
    restarted.finishRun(scope, {
      taskId: "A",
      version: 1,
      runId: "gate-run",
      outcome: "failed",
    });
    restarted.update(scope, {
      taskId: "A",
      version: 1,
      runId: "gate-run",
      action: "rework",
    });
    const reworked = restarted.launchInput(scope, { taskId: "A" });
    assert.ok(reworked);
    assert.equal((reworked.notes ?? "").split("关卡决定").length - 1, 1);
  } finally {
    dispose();
  }
});

test("followUp freezes a completed report without polluting prompt identity or adding a dependency", () => {
  const { ledger, dispose } = openLedger();
  try {
    submitOne(ledger, task({ taskId: "A" }));
    run(ledger, "A", "run-a");
    finish(ledger, "A", "run-a");

    submitOne(
      ledger,
      task({
        taskId: "B",
        writePaths: [],
        followUp: { taskId: "A", version: 1, runId: "run-a" },
      }),
    );
    const followUp = status(ledger, "B");
    assert.deepEqual(followUp.dependsOn, []);
    assert.deepEqual(followUp.followUp, {
      taskId: "A",
      version: 1,
      runId: "run-a",
    });
    assert.equal(followUp.targetProjectId, undefined);
    const detail = ledger.panelResult(
      { projectId: scope.projectId, parentSessionId: scope.parentSessionId },
      "B",
    );
    assert.ok(detail);
    assert.equal(detail.task.prompt, "do B");
    assert.match(detail.task.notes ?? "", /追问来源（只读）/);
    assert.match(detail.task.notes ?? "", /A done/);
    assert.match(detail.task.notes ?? "", /evidence\/A\.log/);

    const retry = ledger.submit(scope, {
      planId: "plan-1",
      tasks: [
        task({
          taskId: "B",
          writePaths: [],
          followUp: { taskId: "A", version: 1, runId: "run-a" },
        }),
      ],
    });
    assert.equal(retry.reused, true);

    ledger.update(scope, {
      taskId: "A",
      version: 1,
      runId: "run-a",
      action: "rework",
    });
    const afterRework = ledger.submit(scope, {
      planId: "plan-1",
      tasks: [
        task({
          taskId: "B",
          writePaths: [],
          followUp: { taskId: "A", version: 1, runId: "run-a" },
        }),
      ],
    });
    assert.equal(afterRework.reused, true);

    assert.equal(
      codeOf(() =>
        ledger.submit(scope, {
          planId: "plan-1",
          tasks: [
            task({
              taskId: "G",
              workspace: { mode: "existing", projectId: "other-project" },
              writePaths: [],
              followUp: { taskId: "A", version: 1, runId: "run-a" },
            }),
          ],
        }),
      ),
      "TASK_INVALID_INPUT",
    );
    assert.equal(
      codeOf(() =>
        ledger.submit(scope, {
          planId: "plan-1",
          tasks: [
            task({
              taskId: "H",
              writePaths: [],
              dependsOn: ["A"],
              followUp: { taskId: "A", version: 1, runId: "run-a" },
            }),
          ],
        }),
      ),
      "TASK_INVALID_INPUT",
    );

    assert.equal(
      codeOf(() =>
        ledger.submit(scope, {
          planId: "plan-1",
          tasks: [
            task({
              taskId: "C",
              followUp: { taskId: "A", version: 1, runId: "run-a" },
            }),
          ],
        }),
      ),
      "TASK_INVALID_INPUT",
    );
    assert.equal(
      codeOf(() =>
        ledger.submit(scope, {
          planId: "plan-1",
          tasks: [
            task({
              taskId: "D",
              verificationKey: "vk",
              followUp: { taskId: "A", version: 1, runId: "run-a" },
            }),
          ],
        }),
      ),
      "TASK_INVALID_INPUT",
    );
    assert.equal(
      codeOf(() =>
        ledger.submit(scope, {
          planId: "plan-1",
          tasks: [
            task({
              taskId: "E",
              writePaths: [],
              followUp: { taskId: "A", version: 1, runId: "wrong" },
            }),
          ],
        }),
      ),
      "TASK_RUN_NOT_SUCCEEDED",
    );

    const otherScope = { ...scope, projectId: "project-other" };
    assert.equal(
      codeOf(() =>
        ledger.submit(otherScope, {
          planId: "plan-1",
          tasks: [
            task({
              taskId: "F",
              writePaths: [],
              followUp: { taskId: "A", version: 1, runId: "run-a" },
            }),
          ],
        }),
      ),
      "TASK_NOT_FOUND",
    );
  } finally {
    dispose();
  }
});

test("submission identity keeps the original configId; reassignment is separate history", () => {
  const { ledger, dispose } = openLedger();
  try {
    submitOne(ledger, task({ taskId: "A", configId: "cfg-1" }));
    assert.equal(
      codeOf(() =>
        submitOne(ledger, task({ taskId: "A", configId: "cfg-2" })),
      ),
      "TASK_CONTENT_CONFLICT",
    );

    run(ledger, "A", "run-a");
    finish(ledger, "A", "run-a", "failed");
    ledger.update(scope, {
      taskId: "A",
      version: 1,
      runId: "run-a",
      action: "rework",
      configId: "cfg-2",
    });
    const input = ledger.launchInput(scope, { taskId: "A" });
    assert.ok(input);
    assert.equal(input.configId, "cfg-2");
    ledger.associateRun(scope, {
      taskId: "A",
      version: input.version,
      runId: "run-a2",
      workerId: "worker-a",
      inputVersion: "iv-1",
      configId: "cfg-routed",
    });
    const attempt = ledger.taskAttempt(scope, "A", input.version);
    assert.equal(attempt?.configId, "cfg-routed");

    const resubmit = ledger.submit(scope, {
      planId: "plan-1",
      tasks: [task({ taskId: "A", configId: "cfg-1" })],
    });
    assert.equal(resubmit.reused, true);
    assert.equal(resubmit.tasks[0].version, 2);

    submitOne(ledger, task({ taskId: "Z", configId: "cfg-z" }));
    run(ledger, "Z", "run-z");
    finish(ledger, "Z", "run-z");
    assert.equal(
      codeOf(() =>
        ledger.update(scope, {
          taskId: "Z",
          version: 1,
          runId: "run-z",
          action: "rework",
          configId: "cfg-y",
        }),
      ),
      "TASK_INVALID_INPUT",
    );
  } finally {
    dispose();
  }
});

test("real startup failures stay in review, accumulate, and require rework+reopen at three", () => {
  const { ledger, dispose } = openLedger();
  try {
    ledger.submit(scope, {
      planId: "plan-1",
      tasks: [task({ taskId: "A" }), task({ taskId: "B", dependsOn: ["A"] })],
    });
    for (const [runId, version] of [
      ["r1", 1],
      ["r2", 2],
      ["r3", 3],
    ] as const) {
      run(ledger, "A", runId);
      finish(ledger, "A", runId, "failed", {
        startFailed: true,
        reason: "spawn ENOENT",
      });
      const failed = status(ledger, "A");
      assert.equal(failed.status, "review");
      assert.equal(failed.version, version);
      assert.equal(failed.runId, runId);
      assert.equal(failed.startFailures, version);
      if (version < 3) {
        ledger.update(scope, {
          taskId: "A",
          version,
          runId,
          action: "rework",
        });
        const next = ledger.launchInput(scope, { taskId: "A" });
        assert.ok(next);
        assert.equal(next.resumeRunId, undefined);
      }
    }

    const broken = status(ledger, "A");
    assert.equal(broken.status, "review");
    assert.equal(broken.startFailures, 3);
    assert.match(broken.next ?? "", /action=rework, reopen:true/);
    const blocked = ledger.launchDecision(scope, {
      taskId: "A",
      inputVersion: "iv-1",
    });
    assert.equal(blocked.approved, false);
    if (!blocked.approved) assert.equal(blocked.reason, "TASK_START_FAILURES");

    assert.equal(
      codeOf(() =>
        ledger.update(scope, {
          taskId: "A",
          version: 3,
          runId: "r3",
          action: "rework",
        }),
      ),
      "TASK_NOT_READY",
    );
    assert.equal(status(ledger, "A").version, 3);
    assert.equal(status(ledger, "B").version, 1);

    ledger.update(scope, {
      taskId: "A",
      version: 3,
      runId: "r3",
      action: "rework",
      reopen: true,
      configId: "cfg-new",
    });
    const reopened = status(ledger, "A");
    assert.equal(reopened.status, "ready");
    assert.equal(reopened.version, 4);
    assert.equal(reopened.startFailures, 0);
    assert.ok(
      ledger.launchDecision(scope, { taskId: "A", inputVersion: "iv-1" })
        .approved,
    );
  } finally {
    dispose();
  }
});

test("business failures do not count as startup failures and reset the streak", () => {
  const { ledger, dispose } = openLedger();
  try {
    submitOne(ledger, task({ taskId: "A" }));
    run(ledger, "A", "r1");
    finish(ledger, "A", "r1", "failed", { startFailed: true });
    ledger.update(scope, {
      taskId: "A",
      version: 1,
      runId: "r1",
      action: "rework",
    });
    run(ledger, "A", "r2");
    finish(ledger, "A", "r2", "failed", { startFailed: true });
    assert.equal(status(ledger, "A").startFailures, 2);
    ledger.update(scope, {
      taskId: "A",
      version: 2,
      runId: "r2",
      action: "rework",
    });
    run(ledger, "A", "r3");
    finish(ledger, "A", "r3", "failed");
    const after = status(ledger, "A");
    assert.equal(after.status, "review");
    assert.equal(after.startFailures, 0);
    assert.match(after.next ?? "", /action=rework/);
    assert.doesNotMatch(after.next ?? "", /accept/);
  } finally {
    dispose();
  }
});

test("cancelled attempts preserve the startup failure streak until a real run", () => {
  const { ledger, dispose } = openLedger();
  try {
    submitOne(ledger, task({ taskId: "A" }));
    run(ledger, "A", "r1");
    finish(ledger, "A", "r1", "failed", { startFailed: true });
    ledger.update(scope, {
      taskId: "A",
      version: 1,
      runId: "r1",
      action: "rework",
    });
    run(ledger, "A", "r2");
    finish(ledger, "A", "r2", "failed", { startFailed: true });
    ledger.update(scope, {
      taskId: "A",
      version: 2,
      runId: "r2",
      action: "rework",
    });
    run(ledger, "A", "r3");
    finish(ledger, "A", "r3", "failed", { promptStarted: false });
    assert.equal(status(ledger, "A").startFailures, 2);
    ledger.update(scope, {
      taskId: "A",
      version: 3,
      runId: "r3",
      action: "rework",
    });
    run(ledger, "A", "r4");
    finish(ledger, "A", "r4", "failed", { promptStarted: true });
    assert.equal(status(ledger, "A").startFailures, 0);
  } finally {
    dispose();
  }
});

test("verification reuse never crosses target projects", () => {
  const { ledger, dispose } = openLedger();
  try {
    submitOne(
      ledger,
      task({
        taskId: "A",
        workspace: { mode: "existing", projectId: "p1" },
        verificationKey: "vk",
      }),
    );
    run(ledger, "A", "run-a");
    finish(ledger, "A", "run-a");
    ledger.update(scope, {
      taskId: "A",
      version: 1,
      runId: "run-a",
      action: "accept",
    });

    submitOne(
      ledger,
      task({
        taskId: "B",
        workspace: { mode: "existing", projectId: "p1" },
        verificationKey: "vk",
      }),
    );
    ledger.setRuntimeReason(scope, "B", 1, "OWNER_PENDING: 等待 A");
    const waiting = status(ledger, "B");
    assert.equal(waiting.attention, undefined);
    assert.equal(waiting.next, undefined);
    const same = ledger.launchDecision(scope, {
      taskId: "B",
      inputVersion: "iv-1",
    });
    assert.ok(same.approved);
    assert.equal(same.action, "reuse");

    submitOne(
      ledger,
      task({
        taskId: "C",
        workspace: { mode: "existing", projectId: "p2" },
        verificationKey: "vk",
      }),
    );
    const other = ledger.launchDecision(scope, {
      taskId: "C",
      inputVersion: "iv-1",
    });
    assert.ok(other.approved);
    assert.equal(other.action, "launch");
    assert.equal(
      codeOf(() =>
        ledger.markReused(scope, {
          taskId: "C",
          version: 1,
          reuseTaskId: "A",
          inputVersion: "iv-1",
        }),
      ),
      "TASK_REUSE_UNAVAILABLE",
    );
  } finally {
    dispose();
  }
});

test("next is only emitted for actionable states", () => {
  const { ledger, dispose } = openLedger();
  try {
    submitOne(ledger, task({ taskId: "A" }));
    assert.equal(status(ledger, "A").next, undefined);
    run(ledger, "A", "run-a");
    assert.equal(status(ledger, "A").next, undefined);
    finish(ledger, "A", "run-a");
    assert.equal(status(ledger, "A").next, undefined);
    ledger.update(scope, {
      taskId: "A",
      version: 1,
      runId: "run-a",
      action: "accept",
    });
    assert.equal(status(ledger, "A").next, undefined);
  } finally {
    dispose();
  }
});

test("waiting input records the structured question and validates answer options", () => {
  const { ledger, dispose } = openLedger();
  try {
    submitOne(ledger, task({ taskId: "A" }));
    run(ledger, "A", "run-a");
    finish(ledger, "A", "run-a", "waiting_input", {
      reason: "WAITING_INPUT: 选一个",
      question: { question: "选一个", options: ["x", "y"] },
    });
    const waiting = status(ledger, "A");
    assert.equal(waiting.attention, "waiting_input");
    assert.deepEqual(waiting.question, { question: "选一个", options: ["x", "y"] });
    assert.equal(ledger.taskAttempt(scope, "A", 1)?.question?.options?.[1], "y");
    assert.match(waiting.next ?? "", /action=answer/);
    assert.equal(
      codeOf(() =>
        ledger.update(scope, {
          taskId: "A",
          version: 1,
          runId: "run-a",
          action: "answer",
          notes: "z",
        }),
      ),
      "TASK_INVALID_INPUT",
    );
    ledger.update(scope, {
      taskId: "A",
      version: 1,
      runId: "run-a",
      action: "answer",
      notes: "x",
    });
    assert.equal(status(ledger, "A").question, undefined);
  } finally {
    dispose();
  }
});

test("upstream rework clears a stale waiting-input question and keeps attempt history", () => {
  const { ledger, dispose } = openLedger();
  try {
    ledger.submit(scope, {
      planId: "plan-1",
      tasks: [task({ taskId: "A" }), task({ taskId: "B", dependsOn: ["A"] })],
    });
    run(ledger, "A", "run-a");
    finish(ledger, "A", "run-a");
    ledger.update(scope, {
      taskId: "A",
      version: 1,
      runId: "run-a",
      action: "accept",
    });

    run(ledger, "B", "run-b");
    finish(ledger, "B", "run-b", "waiting_input", {
      reason: "WAITING_INPUT: 选一个",
      question: { question: "选一个", options: ["x", "y"] },
    });
    assert.deepEqual(status(ledger, "B").question, {
      question: "选一个",
      options: ["x", "y"],
    });
    assert.match(status(ledger, "B").next ?? "", /action=answer/);

    ledger.update(scope, {
      taskId: "A",
      version: 1,
      runId: "run-a",
      action: "rework",
    });
    const after = status(ledger, "B");
    assert.equal(after.version, 2);
    assert.equal(after.status, "review");
    assert.equal(after.runId, null);
    assert.equal(after.question, undefined);
    assert.doesNotMatch(after.next ?? "", /answer/);
    assert.deepEqual(ledger.taskAttempt(scope, "B", 1)?.question, {
      question: "选一个",
      options: ["x", "y"],
    });
  } finally {
    dispose();
  }
});
