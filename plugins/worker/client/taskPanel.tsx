import React, { useEffect, useState } from "react";
import type {
  WorkerRecord,
  WorkerTaskAttemptStatus,
  WorkerTaskDetail,
  WorkerTaskStatus,
  WorkerTaskSummary,
} from "../shared/contracts.js";
import type { WorkerApi } from "./api.js";
import { STATUS_LABELS, TASK_ROLE_LABELS } from "./format.js";

export const TASK_STATUS: Record<WorkerTaskStatus, { label: string; tone: string }> = {
  waiting: { label: "等待中", tone: "warn" },
  ready: { label: "待执行", tone: "queued" },
  running: { label: "已派发", tone: "active" },
  review: { label: "待验收", tone: "warn" },
  accepted: { label: "已验收", tone: "ok" },
  abandoned: { label: "已放弃", tone: "muted" },
};

const ATTEMPT_STATUS: Record<WorkerTaskAttemptStatus, { label: string; tone: string }> = {
  pending: { label: "待执行", tone: "queued" },
  running: { label: "已派发", tone: "active" },
  waiting_input: { label: "已提问", tone: "warn" },
  succeeded: { label: "执行成功", tone: "ok" },
  failed: { label: "执行失败", tone: "bad" },
  reused: { label: "复用结果", tone: "ok" },
  abandoned: { label: "已放弃", tone: "muted" },
  stale: { label: "结果已过期", tone: "warn" },
};

const REASONS: Record<string, string> = {
  DEPENDENCY_REWORKED: "上游任务返工",
  DEPENDENCY_HANDOFF: "上游任务交接",
  DEPENDENCY_ABANDONED: "上游任务已放弃",
  REWORK: "需要返工",
  HANDOFF: "已交接",
  RUN_FAILED: "执行失败",
  ABANDONED: "已放弃",
  REUSED: "已复用结果",
};

const MAIL_LABELS = {
  steering: "追加中",
  delivered: "引擎已确认",
  unknown: "投递未确认",
  pending_resume: "转入续接",
};

const INVALIDATED_REASONS = new Set([
  "DEPENDENCY_REWORKED",
  "DEPENDENCY_HANDOFF",
  "DEPENDENCY_ABANDONED",
]);

function coveredReason(reason: string | null | undefined, gate: boolean, question: boolean): boolean {
  if (!reason) return false;
  return (gate && reason.startsWith("TASK_GATE_PENDING")) || (question && reason.startsWith("WAITING_INPUT"));
}

export function taskStatus(task: WorkerTaskSummary) {
  if (task.attention) return { label: task.attention === "blocked" ? "已阻塞" : "等待答复", tone: "warn" };
  if (task.status === "review" && task.reason && INVALIDATED_REASONS.has(task.reason))
    return { label: "上游已变更，待复核", tone: "warn" };
  return TASK_STATUS[task.status];
}

/** The shared reason wording for ledger rows, attempts and notifications. */
export function taskReasonLabel(reason: string): string {
  return REASONS[reason] ?? reason.replace(/^WAITING_INPUT: /, "");
}

export function taskReason(task: WorkerTaskSummary): string {
  const reason = task.reason!;
  const label = taskReasonLabel(reason);
  return task.status === "waiting" && (reason === "DEPENDENCY_REWORKED" || reason === "DEPENDENCY_HANDOFF")
    ? label + "，等待依赖重新验收"
    : label;
}

function taskKey(task: Pick<WorkerTaskSummary, "projectId" | "parentSessionId" | "planId" | "taskId">): string {
  return JSON.stringify([task.projectId, task.parentSessionId, task.planId, task.taskId]);
}

export function TaskAcceptance({ detail }: { detail: WorkerTaskDetail }) {
  const { summary, task } = detail;
  const gate = summary.gate;
  const question = summary.question;
  const reason = coveredReason(summary.reason, Boolean(gate), Boolean(question)) ? null : summary.reason;
  return (
    <div className="worker-task-detail">
      {summary.status === "waiting" || summary.reason ? (
        <p className="worker-task-wait">
          状态：{taskStatus(summary).label}
          {reason ? " · " + taskReason(summary) : ""}
          {summary.status === "waiting" && summary.dependsOn.length
            ? " · 依赖 " + summary.dependsOn.join("、")
            : ""}
        </p>
      ) : null}
      {summary.progressNote && <p>最新进度 · {summary.progressNote}</p>}
      {gate ? (
        <div className="worker-task-note">
          <strong>决策关卡</strong>
          <p>{gate.question}</p>
          {gate.options?.length ? <p className="worker-task-options">可选答案：{gate.options.join(" / ")}</p> : null}
          <p>{gate.resolution ? "已决定：" + gate.resolution : "尚未决定，任务不会启动"}</p>
        </div>
      ) : null}
      {question ? (
        <div className="worker-task-note">
          <strong>待回答追问</strong>
          <p>{question.question}</p>
          {question.options?.length ? <p className="worker-task-options">可选答案：{question.options.join(" / ")}</p> : null}
        </div>
      ) : null}
      {summary.next ? <p>下一步：{summary.next}</p> : null}
      {summary.startFailures ? <p className="worker-task-failure">连续启动失败 {summary.startFailures} 次</p> : null}
      {summary.targetProjectId ? <p>目标项目：{summary.targetProjectId}</p> : null}
      <details className="worker-task-acceptance">
        <summary>
          <span className="worker-task-acceptance-label">验收要求：</span>
          <span className="worker-task-acceptance-preview" aria-hidden="true">{task.acceptance}</span>
          <span className="worker-task-acceptance-hint" aria-hidden="true" />
        </summary>
        <pre className="worker-task-acceptance-full">{task.acceptance}</pre>
      </details>
    </div>
  );
}

export function TaskDetailBody({
  detail,
  worker,
  onOpenRun,
}: {
  detail: WorkerTaskDetail;
  worker: WorkerRecord | undefined;
  onOpenRun(workerId: string, runId: string): void;
}) {
  const task = detail.task;
  const followUp = task.followUp;
  const gate = task.gate;
  const question = task.question;
  return (
    <div className="worker-task-detail">
      {detail.task.conclusion ? <p>结论：{detail.task.conclusion}</p> : null}
      {detail.task.verification ? <p>验证：{detail.task.verification}</p> : null}
      {detail.task.evidence.length ? <p>证据：{detail.task.evidence.join("、")}</p> : null}
      {detail.task.reusedFromTaskId ? <p>复用任务：{detail.task.reusedFromTaskId}</p> : null}
      {followUp ? <p>追问来源：{followUp.taskId} · 版本 {followUp.version} · 运行 {followUp.runId}</p> : null}
      {([ ["依赖任务", detail.upstream], ["下游任务", detail.downstream] ] as const).map(([label, items]) => items.length ? (
        <div key={label}>
          <strong>{label}</strong>
          {items.map((related) => (
            <small key={taskKey(related)}>
              {related.taskName}（{related.taskId} · 版本 {related.version} · {taskStatus(related)?.label ?? related.status}）
              {related.workerId ? " · 负责人 " + related.workerId : ""}
              {related.runId ? " · 运行 " + related.runId : ""}
              {related.reason ? " · " + taskReason(related) : ""}
            </small>
          ))}
        </div>
      ) : null)}
      <strong>历史尝试</strong>
      {detail.attempts.length ? (
        <ul className="worker-task-attempts">
          {detail.attempts.map((attempt) => {
            const status = ATTEMPT_STATUS[attempt.status];
            const historical = attempt.version < task.version;
            const reason = historical || !coveredReason(attempt.reason, Boolean(gate), Boolean(question))
              ? attempt.reason
              : null;
            const current = worker && attempt.workerId === worker.id && attempt.runId && worker.latestRun?.id === attempt.runId
              ? worker
              : null;
            const workspace = current?.workspace ?? attempt.workspace;
            const review = historical && task.status !== "accepted" && task.status !== "abandoned" &&
              (attempt.status === "succeeded" || attempt.status === "reused");
            return (
              <li key={JSON.stringify([attempt.workerId, attempt.runId, attempt.version])}>
                <div>
                  <span className={"worker-status worker-tone-" + (status?.tone ?? "muted")}>{status?.label ?? attempt.status}</span>{" "}
                  <span>版本 {attempt.version} · {attempt.kind === "reuse" ? "复用" : "运行"} · 负责人 {attempt.workerId ?? "未分配"}</span>
                  {historical ? <small>{review ? "历史结果，当前版本需重新复核" : "历史版本"}</small> : null}
                  <small>运行 {attempt.runId ?? "尚无运行"}</small>
                  {current?.latestRun ? <small>运行状态：{STATUS_LABELS[current.latestRun.status]}</small> : null}
                  {attempt.dependsOn.length ? <small>本次依赖：{attempt.dependsOn.join("、")}</small> : null}
                  {attempt.messages?.map((message, index) => (
                    <small key={index}>{message.fromTaskId ?? "父会话"} · {message.delivery ? MAIL_LABELS[message.delivery] : message.read ? "已取走" : "未取走"} · {message.text}</small>
                  ))}
                  {reason ? <small title={reason}>原因：{REASONS[reason] ?? reason}</small> : null}
                  {attempt.configId ? <small>配置：{attempt.configId}</small> : null}
                  {workspace?.setup ? <small>初始化：已启用</small> : null}
                  {workspace?.port ? <small>端口：{workspace.port}</small> : null}
                  {attempt.notes ? <p>备注：{attempt.notes}</p> : null}
                  {attempt.conclusion ? <small>结论：{attempt.conclusion}</small> : null}
                  {attempt.verification ? <small>验证：{attempt.verification}</small> : null}
                  {attempt.evidence.length ? <small>证据：{attempt.evidence.join("、")}</small> : null}
                  {attempt.artifacts.length ? <small>产物：{attempt.artifacts.map((item) => item.path + (item.commit ? " @ " + item.commit : "")).join("、")}</small> : null}
                  {attempt.inputVersion ? <small>输入版本：{attempt.inputVersion}</small> : null}
                  {attempt.verificationKey ? <small>验证标识：{attempt.verificationKey}</small> : null}
                  {attempt.finalText ? (
                    <details className="worker-task-report" aria-label={"运行原文 " + (attempt.runId ?? "版本 " + attempt.version)}>
                      <summary>{attempt.parsed === false ? "未解析，可查看原文" : "查看原文"}</summary>
                      <pre>{attempt.finalText}</pre>
                    </details>
                  ) : null}
                </div>
                {attempt.workerId && attempt.runId ? (
                  <button
                    className="worker-link"
                    aria-label={"查看运行 " + attempt.runId}
                    onClick={() => onOpenRun(attempt.workerId!, attempt.runId!)}
                  >查看结果与日志</button>
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : <p className="worker-muted">尚无运行尝试。</p>}
      <details className="worker-task-report">
        <summary>任务信息与原文</summary>
        <p>角色：{detail.task.taskRole ? TASK_ROLE_LABELS[detail.task.taskRole] : "未指定"}</p>
        <p>配置：{detail.task.configId ?? "未指定"}</p>
        {task.overrideConfigId ? <p>改派配置：{task.overrideConfigId}</p> : null}
        <p>工作区：{detail.task.workspace.mode}{detail.task.workspace.cwd ? " · " + detail.task.workspace.cwd : ""}</p>
        <p>写入范围：{detail.task.writePaths.length ? detail.task.writePaths.join("、") : "只读"}</p>
        {detail.task.inputVersion ? <p>输入版本：{detail.task.inputVersion}</p> : null}
        {detail.task.verificationKey ? <p>验证标识：{detail.task.verificationKey}</p> : null}
        {detail.plan?.baseline ? <><strong>基线</strong><pre>{detail.plan.baseline}</pre></> : null}
        {detail.plan?.constraints ? <><strong>约束</strong><pre>{detail.plan.constraints}</pre></> : null}
        {detail.plan?.checks ? <><strong>检查</strong><pre>{detail.plan.checks}</pre></> : null}
        <strong>任务原文</strong><pre>{detail.task.prompt}</pre>
        {detail.report ? <><strong>任务报告</strong><pre>{detail.report}</pre></> : null}
      </details>
    </div>
  );
}

/**
 * The single task-detail read: once per opened task and revision, plus explicit retries.
 * A ledger row can change without a version bump (handoff, rework, a same-version resubmission
 * recorded as `updatedAt`), so callers pass a revision string built from the live scalars; an
 * unchanged revision never refetches the large report. A changed revision accepts a same- or
 * newer-version response (handoff/rework can land without one); only an older response, i.e. a
 * stale reply to a superseded request, is rejected so it can never roll the page back.
 */
export function TaskDetailLoader({
  api,
  task,
  revision,
  children,
}: {
  api: WorkerApi;
  task: WorkerTaskSummary;
  /** Live scalars (status/version/updatedAt/runId/...) that invalidate a cached detail. */
  revision: string;
  children(state: {
    detail: WorkerTaskDetail | null;
    lastDetail: WorkerTaskDetail | null;
    feedback: React.ReactNode;
  }): React.ReactNode;
}) {
  const [loaded, setLoaded] = useState<{ detail: WorkerTaskDetail; revision: string } | null>(null);
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  const { projectId, parentSessionId, taskId } = task;
  const identity = taskKey(task);

  useEffect(() => {
    let live = true;
    setError("");
    void api
      .task({ projectId, parentSessionId, taskId })
      .then((value) => {
        if (!live) return;
        if (taskKey(value.task) !== identity || taskKey(value.summary) !== identity) {
          setError("返回的任务不属于此项目或会话。");
        } else if (value.task.version < task.version) {
          setError("任务详情版本已变更，请重试或等待列表刷新。");
        } else {
          setLoaded({ detail: value, revision });
        }
      })
      .catch((caught) => {
        if (live) setError(String(caught));
      });
    return () => {
      live = false;
    };
  }, [
    api,
    projectId,
    parentSessionId,
    taskId,
    identity,
    task.version,
    revision,
    retry,
  ]);

  const detail = loaded?.revision === revision ? loaded.detail : null;
  return children({
    detail,
    lastDetail: loaded?.detail ?? null,
    feedback: detail ? null : error ? (
      <p className="worker-error" role="alert">
        {error}{" "}
        <button
          className="worker-link"
          onClick={() => setRetry((value) => value + 1)}
        >
          重试
        </button>
      </p>
    ) : <p className="worker-muted">正在读取任务详情…</p>,
  });
}
