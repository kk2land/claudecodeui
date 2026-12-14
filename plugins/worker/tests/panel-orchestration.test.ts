import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type {
  WorkerRecord,
  WorkerRun,
  WorkerTaskAttempt,
  WorkerTaskDetail,
  WorkerTaskSummary,
} from "../shared/contracts.js";
import { TaskAcceptance, TaskDetailBody } from "../client/taskPanel.js";

function summary(overrides: Partial<WorkerTaskSummary> = {}): WorkerTaskSummary {
  return {
    planId: "plan-1", taskId: "T1", taskName: "任务甲", version: 1,
    status: "waiting", dependsOn: [], workerId: null, runId: null,
    reason: null, projectId: "project-a", parentSessionId: "session-1",
    ...overrides,
  };
}

function attempt(overrides: Partial<WorkerTaskAttempt> = {}): WorkerTaskAttempt {
  return {
    taskId: "T1", version: 1, runId: null, workerId: null, status: "pending",
    kind: "run", dependsOn: [], inputVersion: null, verificationKey: null,
    conclusion: null, verification: null, evidence: [], artifacts: [], reason: null,
    createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
    ...overrides,
  };
}

function detail(
  task: WorkerTaskSummary,
  overrides: Partial<WorkerTaskDetail> = {},
): WorkerTaskDetail {
  return {
    task: {
      ...task, prompt: "原始任务要求", acceptance: "测试通过",
      workspace: { mode: "existing", cwd: "/tmp/project-a" }, writePaths: ["src/"],
      taskRole: null, configId: "codex-default", verificationKey: null,
      conclusion: null, verification: null, evidence: [], inputVersion: null,
      reusedFromTaskId: null, createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
    },
    plan: null, summary: task, attempts: [], upstream: [], downstream: [], report: "",
    ...overrides,
  };
}

function run(overrides: Partial<WorkerRun> = {}): WorkerRun {
  return {
    id: "run-1", workerId: "worker-1", requestId: "request-1", status: "running",
    startedAt: "2026-01-01T00:00:00Z", finishedAt: null,
    model: "model", provider: "provider", effort: "high", timeoutSeconds: null,
    home: "/tmp/home", sessionsRoot: "/tmp/home/sessions", nativeSessionId: null,
    nativeSessionFile: null, exitCode: null, finalText: null, error: null,
    usage: { inputTokens: 1, outputTokens: 2, totalTokens: 3 },
    progress: {
      steps: 1, phase: "working", currentTool: null, lastEventAt: "2026-01-01T00:00:00Z",
      softReminderSentAt: null, hardTimeoutAt: null,
    },
    ...overrides,
  };
}

function worker(overrides: Partial<WorkerRecord> = {}): WorkerRecord {
  return {
    id: "worker-1", type: "codex", configId: "codex-default", configName: "Codex",
    taskName: "任务甲", ownerId: "owner-1", parentSessionId: "session-1",
    projectId: "project-a", projectPath: "/tmp/project-a", writePaths: ["src/"],
    workspace: { mode: "worktree", path: "/tmp/live", setup: true, port: 5555 },
    cwd: "/tmp/live", createdAt: "2026-01-01T00:00:00Z", latestRun: run(),
    ...overrides,
  };
}

function render(value: WorkerTaskDetail, record?: WorkerRecord): string {
  return renderToStaticMarkup(
    React.createElement("div", null,
      React.createElement(TaskAcceptance, { detail: value }),
      React.createElement(TaskDetailBody, {
        detail: value,
        worker: record,
        onOpenRun: () => {},
      }),
    ),
  );
}

test("task panel shows new decision, follow-up, project and workspace fields when present", () => {
  const task = summary({
    status: "waiting",
    reason: "WAITING_INPUT: 是否继续？",
    gate: { question: "采用方案 A 还是 B？", options: ["A", "B"], resolution: "A" },
    question: { question: "是否继续？", options: ["继续", "停止"] },
    next: "确认方案后重新派发",
    startFailures: 3,
    targetProjectId: "project-target",
    followUp: { taskId: "T0", version: 2, runId: "run-0" },
  });
  const value = detail(task, {
    attempts: [
      attempt({
        question: { question: "是否继续？", options: ["继续", "停止"] },
        configId: "codex-attempt",
        reason: "WAITING_INPUT: 是否继续？",
        workspace: { mode: "worktree", path: "/tmp/w", setup: true, port: 4321 },
      }),
    ],
  });
  value.task.overrideConfigId = "codex-alt";

  const html = render(value);
  for (const text of [
    "决策关卡",
    "采用方案 A 还是 B？",
    "可选答案：A / B",
    "已决定：A",
    "待回答追问",
    "是否继续？",
    "下一步：确认方案后重新派发",
    "连续启动失败 3 次",
    "目标项目：project-target",
    "追问来源：T0 · 版本 2 · 运行 run-0",
    "初始化：已启用",
    "端口：4321",
    "配置：codex-default",
    "改派配置：codex-alt",
    "配置：codex-attempt",
  ]) {
    assert.ok(html.includes(text), `missing ${text}`);
  }
  assert.equal(html.split("是否继续？").length - 1, 1);
  assert.equal(html.includes("WAITING_INPUT"), false);
  assert.equal(html.includes("<input"), false);
  assert.equal(html.includes("<select"), false);
  assert.equal(html.includes("<textarea"), false);
});

test("task panel hides a gate's launch-block reason but keeps unrelated attempt reasons", () => {
  const task = summary({
    status: "waiting",
    reason: "TASK_GATE_PENDING: 选哪个方案？",
    gate: { question: "选哪个方案？", options: ["A", "B"] },
  });
  const value = detail(task, {
    attempts: [
      attempt({ reason: "TASK_GATE_PENDING: 选哪个方案？" }),
      attempt({ version: 1, status: "failed", reason: "REWORK" }),
    ],
  });

  const html = render(value);
  assert.ok(html.includes("选哪个方案？"));
  assert.ok(html.includes("尚未决定，任务不会启动"));
  assert.equal(html.includes("TASK_GATE_PENDING"), false);
  assert.ok(html.includes("需要返工"));
});

test("task panel uses the current worker workspace setup and port for the live attempt", () => {
  const task = summary({ status: "running", workerId: "worker-1", runId: "run-1" });
  const value = detail(task, {
    attempts: [
      attempt({
        workerId: "worker-1", runId: "run-1", status: "running",
        workspace: { mode: "worktree", path: "/tmp/attempt", setup: false, port: 4321 },
      }),
    ],
  });

  const html = render(value, worker());
  assert.ok(html.includes("初始化：已启用"));
  assert.ok(html.includes("端口：5555"));
  assert.equal(html.includes("端口：4321"), false);
});

test("task panel keeps historical question reasons and dedupes only the current question", () => {
  const task = summary({
    version: 2,
    status: "review",
    reason: "WAITING_INPUT: Q2",
    question: { question: "Q2", options: ["继续"] },
  });
  const value = detail(task, {
    attempts: [
      attempt({ version: 1, status: "waiting_input", reason: "WAITING_INPUT: Q1" }),
      attempt({ version: 2, status: "waiting_input", reason: "WAITING_INPUT: Q2", question: { question: "Q2" } }),
    ],
  });

  const html = render(value);
  const text = html.replace(/ title="[^"]*"/g, "");
  assert.equal(text.split("Q1").length - 1, 1);
  assert.equal(text.split("Q2").length - 1, 1);
});

test("task panel keeps legacy records and long text without empty new fields", () => {
  const longText = "很长的结论与下一步说明".repeat(80);
  const task = summary({ status: "review", reason: "RUN_FAILED" });
  const value = detail(task, {
    attempts: [
      attempt({ status: "succeeded", conclusion: longText, verification: "通过", evidence: ["记录"] }),
    ],
  });

  const html = render(value);
  assert.ok(html.includes(longText));
  assert.ok(html.includes("配置：codex-default"));
  assert.equal(html.includes("改派配置："), false);
  for (const absent of [
    "决策关卡",
    "待回答追问",
    "下一步：",
    "连续启动失败",
    "目标项目：",
    "追问来源：",
    "端口：",
  ]) {
    assert.equal(html.includes(absent), false, `unexpected ${absent}`);
  }
});
