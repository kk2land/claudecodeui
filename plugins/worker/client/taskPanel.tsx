import React, { useEffect, useRef, useState } from "react";
import { ChevronRight } from "lucide-react";
import type {
  WorkerRecord,
  WorkerStateQuery,
  WorkerTaskAttemptStatus,
  WorkerTaskDetail,
  WorkerTaskPage,
  WorkerTaskStatus,
  WorkerTaskSummary,
} from "../shared/contracts.js";
import type { WorkerApi } from "./api.js";
import { STATUS_LABELS, TASK_ROLE_LABELS, TYPE_LABELS } from "./format.js";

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

const INVALIDATED_REASONS = new Set([
  "DEPENDENCY_REWORKED",
  "DEPENDENCY_HANDOFF",
  "DEPENDENCY_ABANDONED",
]);

export function taskStatus(task: WorkerTaskSummary) {
  if (task.status === "review" && task.reason && INVALIDATED_REASONS.has(task.reason))
    return { label: "上游已变更，待复核", tone: "warn" };
  return TASK_STATUS[task.status];
}

/** The shared reason wording for ledger rows, attempts and notifications. */
export function taskReasonLabel(reason: string): string {
  return REASONS[reason] ?? reason;
}

export function taskReason(task: WorkerTaskSummary): string {
  const reason = task.reason!;
  const label = taskReasonLabel(reason);
  return task.status === "waiting" && (reason === "DEPENDENCY_REWORKED" || reason === "DEPENDENCY_HANDOFF")
    ? label + "，等待依赖重新验收"
    : label;
}

function taskKey(task: WorkerTaskSummary): string {
  return JSON.stringify([task.projectId, task.parentSessionId, task.planId, task.taskId]);
}

/** One renderer for the standalone task page and the legacy inline expander. */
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
  const summary = detail.summary;
  return (
    <div className="worker-task-detail">
      {summary.status === "waiting" || summary.reason ? (
        <p className="worker-task-wait">
          状态：{taskStatus(summary).label}
          {summary.reason ? " · " + taskReason(summary) : ""}
          {summary.status === "waiting" && summary.dependsOn.length
            ? " · 依赖 " + summary.dependsOn.join("、")
            : ""}
        </p>
      ) : null}
      <p>验收要求：{detail.task.acceptance}</p>
      {detail.task.conclusion ? <p>结论：{detail.task.conclusion}</p> : null}
      {detail.task.verification ? <p>验证：{detail.task.verification}</p> : null}
      {detail.task.evidence.length ? <p>证据：{detail.task.evidence.join("、")}</p> : null}
      {detail.task.reusedFromTaskId ? <p>复用任务：{detail.task.reusedFromTaskId}</p> : null}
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
            const review = historical && task.status !== "accepted" && task.status !== "abandoned" &&
              (attempt.status === "succeeded" || attempt.status === "reused");
            return (
              <li key={JSON.stringify([attempt.workerId, attempt.runId, attempt.version])}>
                <div>
                  <span className={"worker-status worker-tone-" + (status?.tone ?? "muted")}>{status?.label ?? attempt.status}</span>{" "}
                  <span>版本 {attempt.version} · {attempt.kind === "reuse" ? "复用" : "运行"} · 负责人 {attempt.workerId ?? "未分配"}</span>
                  {historical ? <small>{review ? "历史结果，当前版本需重新复核" : "历史版本"}</small> : null}
                  <small>运行 {attempt.runId ?? "尚无运行"}</small>
                  {attempt.workerId === worker?.id && attempt.runId && worker.latestRun?.id === attempt.runId ? <small>运行状态：{STATUS_LABELS[worker.latestRun.status]}</small> : null}
                  {attempt.dependsOn.length ? <small>本次依赖：{attempt.dependsOn.join("、")}</small> : null}
                  {attempt.reason ? <small title={attempt.reason}>原因：{REASONS[attempt.reason] ?? attempt.reason}</small> : null}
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
  worker,
  revision,
  onDetail,
  onOpenRun,
}: {
  api: WorkerApi;
  task: WorkerTaskSummary;
  worker: WorkerRecord | undefined;
  /** Live scalars (status/version/updatedAt/runId/...) that invalidate a cached detail. */
  revision?: string;
  onDetail?: (detail: WorkerTaskDetail, revision: string) => void;
  onOpenRun(workerId: string, runId: string): void;
}) {
  const [detail, setDetail] = useState<WorkerTaskDetail | null>(null);
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  const onDetailRef = useRef(onDetail);
  useEffect(() => {
    onDetailRef.current = onDetail;
  }, [onDetail]);
  const { projectId, parentSessionId, planId, taskId } = task;
  const effectiveRevision =
    revision ??
    JSON.stringify([
      task.status,
      task.version,
      task.reason,
      task.runId,
      task.workerId,
      task.dependsOn.join(","),
    ]);

  useEffect(() => {
    let live = true;
    setDetail(null);
    setError("");
    void api
      .task({ projectId, parentSessionId, taskId })
      .then((value) => {
        if (!live) return;
        if (
          value.task.projectId !== projectId ||
          value.task.parentSessionId !== parentSessionId ||
          value.task.planId !== planId ||
          value.task.taskId !== taskId
        ) {
          setError("返回的任务不属于此项目或会话。");
        } else if (value.task.version < task.version) {
          setError("任务详情版本已变更，请重试或等待列表刷新。");
        } else {
          setDetail(value);
          onDetailRef.current?.(value, effectiveRevision);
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
    planId,
    taskId,
    task.version,
    effectiveRevision,
    retry,
  ]);

  if (error)
    return (
      <p className="worker-error" role="alert">
        {error}{" "}
        <button
          className="worker-link"
          onClick={() => setRetry((value) => value + 1)}
        >
          重试
        </button>
      </p>
    );
  if (!detail) return <p className="worker-muted">正在读取任务详情…</p>;
  return (
    <TaskDetailBody detail={detail} worker={worker} onOpenRun={onOpenRun} />
  );
}

/** Poll only the visible page. Scope changes remount this panel and reset its cursors. */
export function TaskPanel({
  api,
  query,
  workers,
  onOpenRun,
  onOpenTask,
  active = true,
}: {
  api: WorkerApi;
  query: WorkerStateQuery;
  workers: WorkerRecord[];
  onOpenRun(workerId: string, runId: string): void;
  /** Whole-row entry into the task's own detail page; absent hosts keep the inline expander. */
  onOpenTask?: (task: WorkerTaskSummary) => void;
  /** A hidden list page keeps its loaded page but stops polling. */
  active?: boolean;
}) {
  const [cursors, setCursors] = useState<Array<string | null>>([null]);
  const [pageIndex, setPageIndex] = useState(0);
  const [data, setData] = useState<{ cursor: string | null; page: WorkerTaskPage<WorkerTaskSummary> } | null>(null);
  const [openKey, setOpenKey] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  const cursor = cursors[pageIndex] ?? null;
  const page = data?.cursor === cursor ? data.page : null;
  const { projectId, parentSessionId } = query;
  // An unscoped or project-wide ledger can hold equal task names from different scopes; the
  // session-scoped ledger already names one scope, so its entries stay as they were.
  const multipleScopes = !(projectId && parentSessionId);

  useEffect(() => {
    if (!active) return;
    let live = true;
    let inFlight = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    setError("");
    const poll = async () => {
      if (inFlight) return;
      inFlight = true;
      try {
        const next = await api.tasks({ projectId, parentSessionId }, cursor);
        if (!live) return;
        // Rows can disappear between pages (retention/abandon): a paged reply that is now empty
        // steps back to the nearest earlier page instead of showing an empty tail page.
        if (next.items.length === 0 && pageIndex > 0) {
          setCursors((previous) => previous.slice(0, pageIndex));
          setPageIndex(pageIndex - 1);
          setOpenKey(null);
          setData(null);
          return;
        }
        setData({ cursor, page: next });
        setError("");
        if (document.visibilityState !== "hidden") timer = setTimeout(() => void poll(), 2000);
      } catch (caught) {
        if (live) setError(String(caught));
      } finally {
        inFlight = false;
      }
    };
    const onVisibility = () => {
      if (timer) clearTimeout(timer);
      if (document.visibilityState === "visible") void poll();
    };
    document.addEventListener("visibilitychange", onVisibility);
    void poll();
    return () => {
      live = false;
      if (timer) clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [api, projectId, parentSessionId, cursor, pageIndex, retry, active]);

  return (
    <section id="worker-task-ledger" className="worker-history worker-tasks" aria-label="持久化任务">
      <h3>持久化任务 <small>第 {pageIndex + 1} 页</small></h3>
      <div className="worker-history-scroll worker-tasks-scroll">
        {page?.items.length ? (
          <table className="worker-table worker-task-table">
            <thead><tr><th>任务 / 会话</th><th>任务状态</th><th>负责人 / 运行</th><th>依赖 / 原因</th><th>详情</th></tr></thead>
            <tbody>
              {page.items.map((task) => {
                const key = taskKey(task);
                const expanded = openKey === key;
                const status = taskStatus(task);
                const worker = workers.find((item) => item.id === task.workerId && item.projectId === task.projectId && item.parentSessionId === task.parentSessionId && item.latestRun?.id === task.runId);
                const scope = multipleScopes
                  ? " · 项目 " + task.projectId + " · 会话 " + task.parentSessionId
                  : "";
                const identity = "任务编号 " + task.taskId + " · 计划 " + task.planId;
                return (
                  <React.Fragment key={key}>
                    <tr
                      className="worker-task-row"
                      tabIndex={onOpenTask ? 0 : undefined}
                      aria-label={onOpenTask ? "打开任务 " + task.taskName + scope : undefined}
                      aria-description={onOpenTask ? identity : undefined}
                      onClick={onOpenTask ? (event) => {
                        const node = event.target as HTMLElement;
                        if (node.closest("button, a, input, select, textarea, summary")) return;
                        onOpenTask(task);
                      } : undefined}
                      onKeyDown={onOpenTask ? (event) => {
                        if (event.key !== "Enter" && event.key !== " ") return;
                        const node = event.target as HTMLElement;
                        if (node.closest("button, a, input, select, textarea, summary")) return;
                        event.preventDefault();
                        onOpenTask(task);
                      } : undefined}
                    >
                      <td><strong>{task.taskName}</strong><small>{task.taskId} · 版本 {task.version}</small><small>{task.projectId} · 会话 {task.parentSessionId}</small><small>计划 {task.planId}</small></td>
                      <td><span className={"worker-status worker-tone-" + (status?.tone ?? "muted")}>{status?.label ?? task.status}</span></td>
                      <td>
                        {task.workerId ?? "未分配"}
                        {worker ? <small>{TYPE_LABELS[worker.type] ?? worker.type} · {worker.configName || "未指定配置"}</small> : null}
                        {task.runId ? <small>运行 {task.runId} · {worker?.latestRun ? STATUS_LABELS[worker.latestRun.status] : "状态未提供"}</small> : null}
                      </td>
                      <td>{task.dependsOn.length ? task.dependsOn.join("、") : "无依赖"}{task.reason ? <small title={task.reason}>原因：{taskReason(task)}</small> : null}</td>
                      <td>
                        {onOpenTask ? (
                          <button className="worker-link worker-task-open" aria-label={"打开任务 " + task.taskName + scope} aria-description={identity} onClick={() => onOpenTask(task)}>
                            查看<ChevronRight size={14} aria-hidden="true" />
                          </button>
                        ) : (
                          <button className="worker-link" aria-expanded={expanded} aria-label={"查看任务 " + task.taskName + " " + task.parentSessionId + scope} aria-description={identity} onClick={() => setOpenKey(expanded ? null : key)}>{expanded ? "收起" : "展开"}</button>
                        )}
                      </td>
                    </tr>
                    {!onOpenTask && expanded ? (
                      <tr className="worker-task-detail-row"><td colSpan={5}>
                        <TaskDetailLoader
                          key={JSON.stringify([key, task.version, task.status, task.runId])}
                          api={api}
                          task={task}
                          worker={worker}
                          onOpenRun={onOpenRun}
                        />
                      </td></tr>
                    ) : null}
                  </React.Fragment>
                );
              })}
            </tbody>
          </table>
        ) : page ? <p className="worker-muted worker-history-state">当前页暂无持久化任务；已有 Worker 运行记录仍可在本页查看。</p> : !error ? <p className="worker-muted worker-history-state">正在读取任务…</p> : null}
        {error ? <p className="worker-error worker-history-state" role="alert">任务账本读取失败；较旧的 Worker 服务可能尚不支持。 {error} <button className="worker-link" onClick={() => setRetry((value) => value + 1)}>重试</button></p> : null}
        <div className="worker-task-more">
          <button disabled={pageIndex === 0} onClick={() => { setOpenKey(null); setPageIndex(pageIndex - 1); }}>上一页</button>
          <button disabled={!page?.nextCursor} onClick={() => {
            setCursors([...cursors.slice(0, pageIndex + 1), page!.nextCursor!]);
            setOpenKey(null);
            setPageIndex(pageIndex + 1);
          }}>下一页</button>
        </div>
      </div>
    </section>
  );
}
