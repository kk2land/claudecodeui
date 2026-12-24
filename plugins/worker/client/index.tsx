import React, { useEffect, useId, useMemo, useRef, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import {
  AlertTriangle,
  ArrowLeft,
  ChevronRight,
  CircleCheck,
  Clock3,
  FileText,
  PlugZap,
  Settings2,
  Square,
  Trash2,
  Wrench,
} from "lucide-react";
import {
  workerApi,
  type WorkerApi,
  type WorkerDetail,
  type WorkerHost,
  type WorkerPluginContext,
} from "./api.js";
import { ConversationPane } from "./conversationPane.js";
import { LiveTaskGraph, type LiveTaskTarget } from "./liveTaskGraph.js";
import { AgyCooldown, WorkerHistory, WorkerLive } from "./overviewList.js";
import {
  displayTaskName,
  isActiveWorker,
  type WorkerOverviewSnapshot,
} from "./overview.js";
import { SettingsView } from "./settings.js";
import {
  TaskAcceptance,
  TaskDetailBody,
  TaskDetailLoader,
  taskStatus,
} from "./taskPanel.js";
import {
  STATUS_LABELS,
  TYPE_LABELS,
  TASK_ROLE_LABELS,
  budgetState,
  canCancel,
  canCleanup,
  canRecover,
  contextSignature,
  effectiveScope,
  formatDuration,
  formatTokens,
  matchesScope,
  scopeQuery,
  type WorkerScope,
} from "./format.js";
import type {
  WorkerLogStream,
  WorkerRecord,
  WorkerRun,
  WorkerSettings,
  WorkerStatus,
  WorkerTaskGraphItem,
  WorkerTaskSummary,
  WorkerType,
} from "../shared/contracts.js";
import styles from "./worker.css";

const roots = new WeakMap<HTMLElement, Root>();

const STATUS_TONE: Record<WorkerStatus, string> = {
  queued: "queued",
  starting: "active",
  running: "active",
  stopping: "warn",
  completed: "ok",
  failed: "bad",
  cancelled: "muted",
  interrupted: "bad",
  unknown: "warn",
};

function time(value: string | null | undefined): string {
  return value
    ? new Date(value).toLocaleString("zh-CN", { hour12: false })
    : "—";
}

function StatusBadge({ status }: { status: WorkerStatus }) {
  return (
    <span className={"worker-badge worker-" + STATUS_TONE[status]}>
      {status === "completed" ? (
        <CircleCheck size={12} />
      ) : status === "running" || status === "starting" ? (
        <Clock3 size={12} />
      ) : status === "unknown" || status === "stopping" ? (
        <AlertTriangle size={12} />
      ) : null}
      {STATUS_LABELS[status]}
    </span>
  );
}

function BudgetLine({
  worker,
  run,
  settings,
  budget,
}: {
  worker: WorkerRecord;
  run: WorkerRun;
  settings: WorkerSettings;
  budget: ReturnType<typeof budgetState>;
}) {
  return (
    <div className="worker-budget">
      <span>
        耗时 {budget.elapsed === null ? "—" : formatDuration(budget.elapsed)}
      </span>
      <span>步骤 {run.progress.steps === null ? "—" : run.progress.steps}</span>
      <span>
        阶段 {run.progress.phase ?? "—"}
        {run.progress.currentTool ? " · " + run.progress.currentTool : ""}
      </span>
      {budget.softSent ? (
        <span className="worker-soft">
          已记录软提醒
          {run.progress.softReminderSentAt ? " · " + time(run.progress.softReminderSentAt) : ""}
        </span>
      ) : budget.softDue ? (
        <span className="worker-soft">
          超过 {settings.softReminderSeconds} 秒软提醒阈值（仅提醒，不终止）
        </span>
      ) : null}
      {run.timeoutSeconds !== null ? (
        <span className={budget.hardOverdue ? "worker-danger" : undefined}>
          硬超时{" "}
          {run.progress.hardTimeoutAt
            ? time(run.progress.hardTimeoutAt)
            : `${run.timeoutSeconds} 秒`}
        </span>
      ) : (
        <span>未设置硬超时</span>
      )}
      {worker.type === "pi" && run.progress.steps === null ? (
        <span>Pi 未上报步骤</span>
      ) : null}
    </div>
  );
}

function RunsPanel({
  detail,
  selectedRunId,
  onSelect,
}: {
  detail: WorkerDetail;
  selectedRunId: string | null;
  onSelect(runId: string): void;
}) {
  const runs = [...detail.runs].reverse();
  const [expanded, setExpanded] = useState(false);
  const listId = useId();
  const toggleRef = useRef<HTMLButtonElement>(null);
  const selected = runs.find((run) => run.id === selectedRunId);
  return (
    <aside className="worker-runs">
      <h3>运行记录</h3>
      <button
        className="worker-runs-toggle"
        ref={toggleRef}
        aria-expanded={expanded}
        aria-controls={listId}
        onClick={() => setExpanded(!expanded)}
      >
        <span>
          运行记录 · {runs.length} 条{selected ? " · 当前 " + time(selected.startedAt) : ""}
        </span>
        <ChevronRight size={16} aria-hidden="true" />
      </button>
      <div id={listId} role="region" aria-label="运行记录" className={"worker-runs-list" + (expanded ? " worker-runs-list-open" : "")}>
        {runs.length ? (
          runs.map((run) => (
            <button
              key={run.id}
              aria-pressed={selectedRunId === run.id}
              onClick={() => {
                onSelect(run.id);
                setExpanded(false);
                if (toggleRef.current && toggleRef.current.ownerDocument.defaultView?.getComputedStyle(toggleRef.current).display !== "none") {
                  toggleRef.current.focus();
                }
              }}
            >
              <StatusBadge status={run.status} />
              <span
                className="worker-run-title"
                title={displayTaskName(detail.worker, run)}
              >
                {displayTaskName(detail.worker, run)}
              </span>
              <small>{time(run.startedAt)}</small>
              <small>
                {run.model ?? "默认模型"}
                {detail.worker.type !== "geminidock" && run.effort
                  ? " / " + run.effort
                  : ""}
              </small>
            </button>
          ))
        ) : (
          <p className="worker-muted">尚无运行记录</p>
        )}
      </div>
    </aside>
  );
}

type ConsoleTab = "conversation" | "events" | "stderr";

const TAB_LABELS: Record<ConsoleTab, string> = {
  conversation: "对话",
  events: "原始事件",
  stderr: "stderr",
};

function LogPanel({
  api,
  host,
  workerType,
  finalText,
  workerId,
  runId,
  onError,
}: {
  api: ReturnType<typeof workerApi>;
  host: WorkerHost;
  workerType: WorkerType;
  finalText: string | null;
  workerId: string;
  runId: string;
  onError(message: string): void;
}) {
  const [tab, setTab] = useState<ConsoleTab>("conversation");
  const key = workerId + ":" + runId;
  const tabLabels =
    workerType === "geminidock"
      ? { ...TAB_LABELS, events: "stdout" }
      : TAB_LABELS;
  const stream: WorkerLogStream = tab === "stderr" ? "stderr" : "events";
  const rawKey = key + ":" + stream;
  const [logs, setLogs] = useState({
    key: "",
    text: "",
    cursor: null as string | null,
    done: false,
    loading: false,
    error: "",
  });
  // Only a bounded tail remains in browser memory; older pages stay on the server.
  const collected = useRef("");
  useEffect(() => {
    if (tab === "conversation") return;
    let live = true;
    collected.current = "";
    void api
      .logs(workerId, runId, stream, null)
      .then((page) => {
        if (!live) return;
        collected.current = page.text;
        setLogs({
          key: rawKey,
          text: page.text,
          cursor: page.nextCursor,
          done: page.done || page.nextCursor === null,
          loading: false,
          error: "",
        });
      })
      .catch((error) => {
        if (!live) return;
        setLogs({
          key: rawKey,
          text: "",
          cursor: null,
          done: false,
          loading: false,
          error: String(error),
        });
      });
    return () => {
      live = false;
    };
  }, [api, rawKey, workerId, runId, stream, tab]);
  const current =
    logs.key === rawKey
      ? logs
      : {
          key: rawKey,
          text: "",
          cursor: null,
          done: false,
          loading: true,
          error: "",
        };
  const loadMore = async () => {
    if (!current?.cursor || current.loading) return;
    setLogs((value) => ({ ...value, loading: true, error: "" }));
    try {
      const page = await api.logs(workerId, runId, stream, current.cursor);
      collected.current += page.text;
      // Keep the most recent million characters; the stream remains paged server-side.
      if (collected.current.length > 1_000_000)
        collected.current = collected.current.slice(-1_000_000);
      setLogs((value) =>
        value.key !== rawKey
          ? value
          : {
              key: rawKey,
              text: collected.current,
              cursor: page.nextCursor,
              done: page.done || page.nextCursor === null,
              loading: false,
              error: "",
            },
      );
    } catch (error) {
      setLogs((value) =>
        value.key === rawKey
          ? { ...value, loading: false, error: String(error) }
          : value,
      );
      onError(String(error));
    }
  };
  return (
    <section className="worker-console">
      <div className="worker-console-head">
        <div className="worker-segment">
          {(["conversation", "events", "stderr"] as ConsoleTab[]).map(
            (value) => (
              <button
                key={value}
                aria-pressed={tab === value}
                onClick={() => setTab(value)}
              >
                {tabLabels[value]}
              </button>
            ),
          )}
        </div>
        <span className="worker-muted worker-console-hint">
          {tab === "conversation"
            ? workerType === "geminidock"
              ? "对话来自 GeminiDock result.md"
              : "对话来自本地事件日志"
            : "每页 64 KiB" + (current.done ? " · 已到末尾" : "")}
        </span>
      </div>
      {tab === "conversation" ? (
        <ConversationPane
          api={api}
          host={host}
          workerType={workerType}
          workerId={workerId}
          runId={runId}
          finalText={finalText}
        />
      ) : (
        <pre
          className="worker-log"
          aria-label={
            tab === "events"
              ? workerType === "geminidock"
                ? "stdout 日志"
                : "原始事件日志"
              : "stderr 日志"
          }
        >
          {current.text || (current.loading ? "正在读取日志…" : "暂无输出")}
        </pre>
      )}
      {tab !== "conversation" && current.error ? (
        <p className="worker-error" role="alert">
          {current.error}
        </p>
      ) : null}
      <div className="worker-console-foot">
        {tab !== "conversation" ? (
          <button
            disabled={!current.cursor || current.loading}
            onClick={() => void loadMore()}
          >
            <FileText size={13} />
            {current.loading ? "读取中…" : "加载更多"}
          </button>
        ) : null}
        <span className="worker-muted worker-console-hint">
          {workerType === "geminidock"
            ? "日志原文来自 GeminiDock stdout 与 stderr，可能包含敏感内容"
            : "日志原文来自原生事件与 stderr，可能包含敏感内容"}
        </span>
      </div>
    </section>
  );
}

function RecoverForm({
  api,
  worker,
  onRecovered,
  onError,
}: {
  api: ReturnType<typeof workerApi>;
  worker: WorkerRecord;
  onRecovered(message: string): void;
  onError(message: string): void;
}) {
  const [notes, setNotes] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  return (
    <section className="worker-recover">
      <h3>
        <Wrench size={14} /> 异常恢复
      </h3>
      <p>
        只有在已核实原生 CLI
        与其进程组完全停止后才能恢复。恢复会写入一条人工核实记录，不会自动重跑任务。
      </p>
      <label>
        已核实停止的证据与说明
        <textarea
          aria-label="已核实停止的说明"
          rows={3}
          value={notes}
          onChange={(event) => setNotes(event.target.value)}
          placeholder="例如：ps 未发现对应原生 CLI 进程；原生会话文件最后一条事件为 turn_end/cancelled"
        />
      </label>
      <label className="worker-checkbox">
        <input
          type="checkbox"
          aria-label="已核实原生会话已停止"
          checked={confirmed}
          onChange={(event) => setConfirmed(event.target.checked)}
        />
        我已核实 {TYPE_LABELS[worker.type]} 会话及子进程已停止
      </label>
      <button
        className="worker-danger"
        disabled={busy || !confirmed || !notes.trim()}
        onClick={() => {
          setBusy(true);
          void api
            .recover({
              workerId: worker.id,
              notes: notes.trim(),
              confirmedStopped: true,
            })
            .then(() => {
              onRecovered("已记录人工核实停止");
              setNotes("");
              setConfirmed(false);
            })
            .catch((error) => onError(String(error)))
            .finally(() => setBusy(false));
        }}
      >
        {busy ? "提交中…" : "确认停止并恢复"}
      </button>
    </section>
  );
}

function RunDetailView({
  api,
  host,
  detail,
  settings,
  now,
  onBack,
  onCancel,
  onCleanup,
  onError,
  onNotice,
  busy,
  initialRunId,
}: {
  api: ReturnType<typeof workerApi>;
  host: WorkerHost;
  detail: WorkerDetail;
  settings: WorkerSettings;
  now: number;
  onBack?: () => void;
  onCancel(): void;
  onCleanup(): void;
  onError(message: string): void;
  onNotice(message: string): void;
  busy: boolean;
  initialRunId: string | null;
}) {
  const worker = detail.worker;
  const [runId, setRunId] = useState<string | null>(initialRunId);
  const recoverRef = useRef<HTMLDivElement>(null);
  // Selecting a record again re-opens it, so the console restarts on that run's conversation end.
  const [opened, setOpened] = useState(0);
  const runs = detail.runs;
  const run = runId
    ? (runs.find((item) => item.id === runId) ?? null)
    : (runs.find((item) => item.id === worker.latestRun?.id) ??
      runs[runs.length - 1] ??
      null);
  if (!onBack && !run)
    return <p className="worker-muted">该次运行已不可用。</p>;
  const status = run?.status ?? "queued";
  const budget = run
    ? budgetState(run.startedAt, run.finishedAt, settings, run.progress, now)
    : null;
  const runningInfo = run && budget
    ? [
        run.progress.phase ? "阶段 " + run.progress.phase : "",
        run.progress.currentTool ?? "",
        budget.softSent ? "已记录软提醒" : budget.softDue ? "已到软提醒时间阈值（仅提醒）" : "",
        budget.hardOverdue ? "已超过硬超时" : "",
      ].filter(Boolean).join(" · ")
    : "";
  const showRunningInfo = Boolean(
    run &&
      budget &&
      (budget.hardOverdue ||
        (canCancel(status) && (run.progress.phase || run.progress.currentTool || budget.softSent || budget.softDue))),
  );
  const Heading = onBack ? "header" : "div";
  return (
    <>
      {onBack ? (
        <button className="worker-back" onClick={onBack}>
          <ArrowLeft size={14} /> 返回列表
        </button>
      ) : null}
      <Heading className={onBack ? "worker-heading" : undefined}>
        {onBack ? (
          <div>
            <h2>{displayTaskName(worker, run)}</h2>
            <p className="worker-heading-identity">
              {worker.projectId} · 父会话 {worker.parentSessionId}
            </p>
          </div>
        ) : null}
        <div className="worker-actions">
          <div className="worker-run-summary">
            <StatusBadge status={status} />
            {budget && budget.elapsed !== null ? <span>耗时 {formatDuration(budget.elapsed)}</span> : null}
            {run && run.progress.steps !== null ? <span>步骤 {run.progress.steps}</span> : null}
          </div>
          {canCancel(status) ? (
            <button className="worker-danger" disabled={busy} onClick={onCancel}>
              <Square size={14} /> 取消任务
            </button>
          ) : null}
          {canCleanup(worker) ? (
            <button
              disabled={busy}
              title="仅插件创建、已停止且工作区干净的 worktree 会被清理；分支、会话与日志保留"
              onClick={onCleanup}
            >
              <Trash2 size={14} /> 清理 worktree
            </button>
          ) : null}
          {canRecover(worker) ? (
            <button
              onClick={() => {
                const target = recoverRef.current;
                if (!target) return;
                target.scrollIntoView({ block: "start" });
                target.focus({ preventScroll: true });
              }}
            >
              异常恢复
            </button>
          ) : null}
        </div>
      </Heading>
      {showRunningInfo ? (
        <p className={"worker-running-info" + (budget?.hardOverdue || budget?.softDue ? " worker-running-warning" : "")}>
          {runningInfo}
        </p>
      ) : null}
      {run?.error ? (
        <p className="worker-error worker-run-error" role="alert">
          {run.error.code}: {run.error.message}
        </p>
      ) : null}
      <details className="worker-detail-info">
        <summary>
          <span className="worker-detail-info-title">任务与本次运行</span>
          <span className="worker-detail-info-overview">
            <span>{TYPE_LABELS[worker.type]}</span>
            <span>{worker.configName || "未指定配置"}</span>
            <span>
              {worker.taskRole
                ? TASK_ROLE_LABELS[worker.taskRole]
                : "未指定角色"}
            </span>
          </span>
          <ChevronRight
            size={16}
            className="worker-type-chevron"
            aria-hidden="true"
          />
        </summary>
        <div className="worker-detail-grid">
          <section>
            <h3>任务</h3>
            <dl>
              <dt>执行引擎</dt>
              <dd>{TYPE_LABELS[worker.type]}</dd>
              <dt>项目 ID</dt>
              <dd><code>{worker.projectId}</code></dd>
              <dt>父会话 ID</dt>
              <dd><code>{worker.parentSessionId}</code></dd>
              <dt>Worker ID</dt>
              <dd><code>{worker.id}</code></dd>
              <dt>Worker 配置</dt>
              <dd>{worker.configName || "—"}</dd>
              <dt>任务角色</dt>
              <dd>
                {worker.taskRole ? TASK_ROLE_LABELS[worker.taskRole] : "未指定"}
              </dd>
              <dt>{worker.type === "geminidock" ? "模型" : "模型 / 推理强度"}</dt>
              <dd>
                {run?.model ?? "默认模型"}
                {worker.type !== "geminidock" && run?.provider
                  ? " / " + run.provider
                  : ""}
                {worker.type !== "geminidock" && run?.effort
                  ? " / " + run.effort
                  : ""}
              </dd>
              <dt>工作目录</dt>
              <dd>
                <code>{worker.cwd}</code>
              </dd>
              <dt>工作区</dt>
              <dd>
                {worker.workspace.mode} · {worker.workspace.path}
                {worker.workspace.sourcePath
                  ? "（源 " + worker.workspace.sourcePath + "）"
                  : ""}
              </dd>
              <dt>基线 / 分支</dt>
              <dd>
                {worker.workspace.baseCommit ?? "—"} /{" "}
                {worker.workspace.branch ?? "—"}
              </dd>
              <dt>写入范围</dt>
              <dd>
                {worker.writePaths.length
                  ? worker.writePaths.join(", ")
                  : "只读任务"}
              </dd>
              <dt>创建时间</dt>
              <dd>{time(worker.createdAt)}</dd>
            </dl>
          </section>
          <section>
            <h3>本次运行</h3>
            <dl>
              <dt>运行 ID</dt>
              <dd>
                <code>{run?.id ?? "—"}</code>
              </dd>
              <dt>{worker.type === "geminidock" ? "conv_id" : "原生会话 ID"}</dt>
              <dd>
                <code>{run?.nativeSessionId ?? "尚未确认"}</code>
              </dd>
              <dt>原生会话文件</dt>
              <dd>
                {worker.type === "geminidock" ? (
                  "不适用（使用 conv_id）"
                ) : (
                  <code>{run?.nativeSessionFile ?? "尚未确认"}</code>
                )}
              </dd>
              <dt>HOME / 会话目录</dt>
              <dd>
                <code>{run ? run.home : "—"}</code> /{" "}
                <code>{run ? run.sessionsRoot : "—"}</code>
              </dd>
              <dt>Token 用量</dt>
              <dd>{formatTokens(run?.usage ?? null, worker.type)}</dd>
              <dt>退出码</dt>
              <dd>{run?.exitCode ?? "—"}</dd>
              <dt>执行与验收</dt>
              <dd>执行成功不等于验收；请检查实际 diff 与测试结果。</dd>
            </dl>
          </section>
        </div>
        {run && budget ? (
          <div className="worker-detail-budget">
            <h3>进度与预算</h3>
            <BudgetLine worker={worker} run={run} settings={settings} budget={budget} />
          </div>
        ) : null}
      </details>
      {run && budget ? (
        <section className="worker-progress worker-progress-desktop">
          <h3>进度与预算</h3>
          <BudgetLine worker={worker} run={run} settings={settings} budget={budget} />
        </section>
      ) : null}
      <div className="worker-run-layout">
        <RunsPanel
          detail={detail}
          selectedRunId={run?.id ?? null}
          onSelect={(id) => {
            setRunId(id);
            setOpened((value) => value + 1);
          }}
        />
        {run ? (
          <LogPanel
            // The console belongs to one opening of a run: selecting any record remounts it on
            // the conversation tab and starts that run's tail instead of keeping the last tab.
            key={run.id + ":" + opened}
            api={api}
            host={host}
            workerType={worker.type}
            finalText={run.finalText}
            workerId={worker.id}
            runId={run.id}
            onError={onError}
          />
        ) : (
          <section className="worker-console">
            <p className="worker-muted">
              {runId ? "该次运行已不可用。" : "尚无运行，暂无日志。"}
            </p>
          </section>
        )}
      </div>
      {canRecover(worker) ? (
        <div
          ref={recoverRef}
          tabIndex={-1}
          role="region"
          aria-label="异常恢复"
        >
          <RecoverForm
            api={api}
            worker={worker}
            onRecovered={onNotice}
            onError={onError}
          />
        </div>
      ) : null}
    </>
  );
}

type RunDetailControls = {
  api: WorkerApi;
  host: WorkerHost;
  settings: WorkerSettings | null;
  now: number;
  busy: boolean;
  onCancel(worker: WorkerRecord, refresh: () => Promise<void>): void;
  onCleanup(workerId: string, refresh: () => Promise<void>): void;
  onError(message: string): void;
  onNotice(message: string): void;
};

function RunDetail({
  workerId,
  runId,
  opening,
  taskScope,
  onBack,
  ...controls
}: RunDetailControls & {
  workerId: string;
  runId: string | null;
  opening?: number;
  taskScope?: Pick<WorkerTaskSummary, "projectId" | "parentSessionId">;
  onBack?: () => void;
}) {
  const { api, settings, onCancel, onCleanup } = controls;
  const { projectId, parentSessionId } = taskScope ?? {};
  const [detail, setDetail] = useState<WorkerDetail | null>(null);
  const [error, setError] = useState("");
  const refresh = useRef(() => Promise.resolve());

  useEffect(() => {
    let live = true;
    let inFlight = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const load = async () => {
      if (!live || inFlight) return;
      inFlight = true;
      try {
        const data = await api.worker(workerId);
        if (!live) return;
        if (data.worker.id !== workerId || !matchesScope(data.worker, { projectId, parentSessionId }))
          throw new Error("返回的 Worker 与所选任务不匹配。");
        setDetail(data);
        setError("");
      } catch (caught) {
        if (live) {
          if (projectId !== undefined) setDetail(null);
          setError(String(caught));
        }
      } finally {
        inFlight = false;
        if (live && document.visibilityState !== "hidden")
          timer = setTimeout(() => void load(), 2000);
      }
    };
    const reload = () => {
      if (timer) clearTimeout(timer);
      timer = null;
      return load();
    };
    refresh.current = reload;
    const onVisibility = () => {
      if (document.visibilityState === "visible") void reload();
    };
    document.addEventListener("visibilitychange", onVisibility);
    void load();
    return () => {
      live = false;
      if (timer) clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [api, workerId, projectId, parentSessionId]);

  if (!detail || !settings)
    return (
      <p className="worker-muted">
        {error && taskScope ? "无法读取该次运行：" + error : error || "正在读取运行详情…"}
      </p>
    );

  return (
    <RunDetailView
      {...controls}
      key={JSON.stringify([runId, opening])}
      detail={detail}
      settings={settings}
      initialRunId={runId}
      onBack={onBack}
      onCancel={() => onCancel(detail.worker, refresh.current)}
      onCleanup={() => onCleanup(detail.worker.id, refresh.current)}
    />
  );
}

/**
 * Shows a task graph entry and its linked run on the same page.
 * The task identity comes from the opened row; the live graph row supplies the scalars that can
 * change without a version bump, and the loader's verified response feeds the header and body.
 */
function TaskDetailView({
  task,
  live,
  workers,
  onBack,
  runControls,
}: {
  task: WorkerTaskSummary;
  live: WorkerTaskGraphItem | null;
  workers: WorkerRecord[];
  onBack(): void;
  runControls: RunDetailControls;
}) {
  const [attempt, setAttempt] = useState<{
    workerId: string;
    runId: string;
    opening: number;
  } | null>(null);
  const revision = JSON.stringify([
    live ? "open" : "closed",
    live?.status ?? "",
    live?.version ?? task.version,
    live?.updatedAt ?? "",
    live?.workerId ?? "",
    live?.runId ?? "",
    live?.reason ?? "",
    live?.dependsOn.join(",") ?? "",
    live?.runStatus ?? "",
  ]);

  return (
    <TaskDetailLoader api={runControls.api} task={live ?? task} revision={revision}>
      {({ detail, lastDetail, feedback }) => {
        const verified = lastDetail?.summary;
        const summary = detail?.summary ?? live ?? verified ?? task;
        const status = taskStatus(summary);
        const current = verified && verified.workerId === summary.workerId && verified.runId === summary.runId
          ? verified : null;
        const selected = attempt && lastDetail?.attempts.some(
          (item) => item.workerId === attempt.workerId && item.runId === attempt.runId,
        ) ? attempt : null;
        const target = selected ?? current;
        const runStatus = live && live.workerId === summary.workerId && live.runId === summary.runId
          ? live.runStatus : null;
        const worker = workers.find((item) => item.id === summary.workerId && matchesScope(item, summary));
        return (
          <section className="worker-task-page" aria-label={"任务详情 " + summary.taskId}>
            <button className="worker-back" onClick={onBack}>
              <ArrowLeft size={14} /> 返回列表
            </button>
            <header className="worker-heading">
              <div>
                <h2>{summary.taskName}</h2>
              </div>
              <span className={"worker-status worker-tone-" + status.tone}>
                {status.label}
              </span>
            </header>
            {detail ? <TaskAcceptance detail={detail} /> : feedback}
            <details
              className="worker-task-identifiers worker-task-report"
              open={!summary.workerId || !summary.runId}
            >
              <summary>任务标识与记录</summary>
              <p className="worker-task-meta">
                <span>项目 {summary.projectId}</span>
                <span>父会话 {summary.parentSessionId}</span>
                <span>任务 {summary.taskId}</span>
                <span>版本 {summary.version}</span>
                <span>计划 {summary.planId}</span>
                {summary.workerId ? <span>负责人 {summary.workerId}</span> : null}
                {summary.runId ? <span>运行 {summary.runId}</span> : null}
                {runStatus ? <span>运行状态 {STATUS_LABELS[runStatus]}</span> : null}
              </p>
              {lastDetail && detail ? (
                <TaskDetailBody
                  detail={detail}
                  worker={worker}
                  onOpenRun={(workerId, runId) => setAttempt((previous) => ({
                    workerId,
                    runId,
                    opening: (previous?.opening ?? 0) + 1,
                  }))}
                />
              ) : null}
            </details>
            {selected ? (
              <div className="worker-actions">
                <button className="worker-link" onClick={() => setAttempt(null)}>
                  {current?.workerId && current.runId ? "查看当前运行" : "仅查看任务信息"}
                </button>
              </div>
            ) : null}
            {target?.workerId && target.runId ? (
              <RunDetail
                {...runControls}
                key={target.workerId}
                workerId={target.workerId}
                runId={target.runId}
                opening={selected?.opening}
                taskScope={summary}
              />
            ) : null}
          </section>
        );
      }}
    </TaskDetailLoader>
  );
}

function WorkerPanel({ host }: { host: WorkerHost }) {
  const api = useMemo(() => workerApi(host), [host]);
  const [context, setContext] = useState<WorkerPluginContext>(host.context);
  const [scope, setScope] = useState<WorkerScope>(() =>
    host.context.session && host.context.project
      ? "session"
      : host.context.project
        ? "project"
        : "all",
  );
  const [overview, setOverview] = useState<WorkerOverviewSnapshot | null>(null);
  const [overviewRevision, setOverviewRevision] = useState(0);
  // Snapshots are tagged with the query they answered; a response for a superseded query can
  // never show its rows, even for the one render before the polling effect is cleaned up.
  const [snapshotKey, setSnapshotKey] = useState("");
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [view, setView] = useState<"list" | "detail" | "task" | "settings">(
    "list",
  );
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  const [selectionContext, setSelectionContext] = useState("");
  const [task, setTask] = useState<WorkerTaskSummary | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const scrollMemory = useRef<Record<string, number>>({});
  const pendingScroll = useRef<number | null>(null);
  // Restore focus to the graph entry that opened the task page.
  const listFocus = useRef<HTMLElement | null>(null);
  const [busy, setBusy] = useState(false);
  const [now, setNow] = useState(Date.now());
  const signature = contextSignature(context);

  const activeScope = effectiveScope(scope, context);
  const query = useMemo(
    () => scopeQuery(activeScope, context),
    [activeScope, context],
  );
  const queryKey =
    (query.projectId ?? "") + "|" + (query.parentSessionId ?? "");

  // A context switch abandons the old selection and any in-flight detail/log request.
  const previousSignature = useRef(signature);
  useEffect(() => {
    if (previousSignature.current === signature) return;
    previousSignature.current = signature;
    setSelectedId(null);
    setSelectedRunId(null);
    setTask(null);
    setView("list");
    scrollMemory.current = {};
    pendingScroll.current = null;
    setOverview(null);
    setSnapshotKey("");
    setError("");
    setMessage("");
  }, [signature]);

  /** Switches page and restores that page's last scroll position (list page included). */
  const go = (next: "list" | "detail" | "task" | "settings") => {
    if (view !== next)
      scrollMemory.current[view] = rootRef.current?.scrollTop ?? 0;
    pendingScroll.current = scrollMemory.current[next] ?? 0;
    setView(next);
  };
  useEffect(() => {
    const top = pendingScroll.current;
    if (top === null) return;
    pendingScroll.current = null;
    const frame = requestAnimationFrame(() => {
      // The restored page may have been display:none; wait one frame for layout, then place it.
      requestAnimationFrame(() => rootRef.current?.scrollTo({ top }));
    });
    return () => cancelAnimationFrame(frame);
  }, [view]);
  useEffect(() => {
    if (view !== "list" || !listFocus.current) return;
    const target = listFocus.current;
    listFocus.current = null;
    const frame = requestAnimationFrame(() => {
      if (target.isConnected) target.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [view]);

  useEffect(
    () =>
      host.onContextChange((next) => {
        setContext(next);
      }),
    [host],
  );

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);

  // Overview polling is owned by the mounted panel and tied to the exact scope query. Hiding the
  // page pauses it; unmounting or switching context clears the pending timer and rejects stale
  // responses using the effect-local `live` flag.
  useEffect(() => {
    let live = true;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let inFlight = false;
    const schedule = () => {
      if (!live || document.visibilityState === "hidden") return;
      timer = setTimeout(() => void poll(), 2000);
    };
    const poll = async () => {
      if (!live || inFlight) return;
      inFlight = true;
      try {
        const data = await api.overview(query);
        if (live) {
          setOverview(data);
          setSnapshotKey(queryKey);
          setError("");
        }
      } catch (caught) {
        if (live) setError(String(caught));
      } finally {
        inFlight = false;
        schedule();
      }
    };
    const onVisibility = () => {
      if (document.visibilityState === "visible") {
        if (timer) clearTimeout(timer);
        timer = null;
        void poll();
      } else if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    void poll();
    return () => {
      live = false;
      if (timer) clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
    // A manual AGY refresh bumps `overviewRevision`; cleaning up this effect marks the previous
    // poll stale, so a pre-refresh response can never replace the reloaded shared snapshot.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, queryKey, overviewRevision]);

  const liveOverview = snapshotKey === queryKey ? overview : null;
  const settings = liveOverview?.settings ?? null;
  const loading = !liveOverview && !error;

  const operate = async <T,>(
    operation: () => Promise<T>,
    notice: string,
  ): Promise<T | undefined> => {
    setBusy(true);
    setError("");
    try {
      const result = await operation();
      setMessage(notice);
      return result;
    } catch (caught) {
      setError(String(caught));
      return undefined;
    } finally {
      setBusy(false);
    }
  };

  const openWorker = (workerId: string, runId: string | null) => {
    setSelectedId(workerId);
    setSelectedRunId(runId);
    setSelectionContext(signature);
    go("detail");
  };

  const openTask = (task: WorkerTaskSummary) => {
    const active = document.activeElement as HTMLElement | null;
    listFocus.current =
      active && rootRef.current?.contains(active) ? active : null;
    setTask(task);
    setSelectionContext(signature);
    go("task");
  };

  const openTarget = (target: LiveTaskTarget) => {
    if (target.kind === "worker") openWorker(target.workerId, target.runId);
    else openTask(target.task);
  };

  const cancelWorker = (worker: WorkerRecord, refresh?: () => Promise<void>) =>
    void operate(
      async () => {
        await api.cancel({ workerIds: [worker.id] });
        await refresh?.();
      },
      "已请求取消 " + displayTaskName(worker, worker.latestRun),
    );

  const runControls: RunDetailControls = {
    api,
    host,
    settings,
    now,
    busy,
    onCancel: cancelWorker,
    onCleanup: (workerId, refresh) => void operate(async () => {
      await api.cleanup(workerId);
      await refresh();
    }, "worktree 已清理；分支、会话与日志保留"),
    onError: setError,
    onNotice: setMessage,
  };

  const stopSession = () => {
    if (!context.session || !context.project) return;
    void operate(
      () =>
        api.cancel({
          all: true,
          parentSessionId: context.session!.id,
          projectId: context.project!.name,
          pause: true,
        }),
      "已停止本会话的排队与运行任务，并暂停自动唤醒",
    );
  };

  // The breadcrumb names the host's real project, preferring the basename of its path.
  const projectLabel = (() => {
    const path = context.project?.path ?? "";
    const base = path
      .split(/[\\/]+/)
      .filter(Boolean)
      .pop();
    return base || context.project?.name || "全部";
  })();

  const graphTasks =
    liveOverview && Array.isArray(liveOverview.liveTasks)
      ? liveOverview.liveTasks
      : null;
  // The graph shell is used only when the host actually reports the task graph collection; an
  // older host keeps the existing live-card first screen unchanged.
  const taskLayout = graphTasks !== null;

  const hasLiveCards = Boolean(
    liveOverview?.workers.some((worker) => {
      const status = worker.latestRun?.status;
      return (
        isActiveWorker(worker) && status !== "queued" && status !== "unknown"
      );
    }),
  );
  const notices = (
    <>
      {error ? (
        <div className="worker-notice worker-notice-error" role="alert">
          <span>{error}</span>
          <button aria-label="关闭错误" onClick={() => setError("")}>
            ×
          </button>
        </div>
      ) : null}
      {message ? (
        <div className="worker-notice" role="status">
          <span>{message}</span>
          <button aria-label="关闭提示" onClick={() => setMessage("")}>
            ×
          </button>
        </div>
      ) : null}
    </>
  );

  return (
    <div
      className="worker-plugin"
      data-theme={context.theme}
      data-view={view}
      ref={rootRef}
    >
      <style>{styles}</style>
      {view === "list" ? null : notices}
      {view === "settings" ? (
        settings ? (
          settings.schemaVersion === 2 && Array.isArray(settings.configs) ? (
            <SettingsView
              settings={settings}
              usage={liveOverview?.configUsage ?? {}}
              host={host}
              api={api}
              overview={liveOverview}
              now={now}
              onRefreshAgyQuota={async () => {
                await api.refreshAgyQuota();
                setOverviewRevision((value) => value + 1);
              }}
              onBack={() => go("list")}
              onSaved={(value, notice = "Worker 设置已保存") => {
                setOverview((current) =>
                  current ? { ...current, settings: value } : current,
                );
                setMessage(notice);
              }}
              onError={setError}
            />
          ) : (
            <>
              <button className="worker-back" onClick={() => go("list")}>
                <ArrowLeft size={14} /> 返回列表
              </button>
              <header className="worker-heading">
                <div>
                  <h2>Worker 设置</h2>
                </div>
              </header>
              <p className="worker-hint" role="alert">
                Worker 插件服务版本较旧，暂不支持 Worker 配置管理，请重启当前
                CloudCLI 服务后重试。
              </p>
            </>
          )
        ) : (
          <p className="worker-muted">正在读取 Worker 设置…</p>
        )
      ) : null}
      {view === "detail" && selectedId && selectionContext === signature ? (
        <RunDetail
          {...runControls}
          key={selectedId}
          workerId={selectedId}
          runId={selectedRunId}
          onBack={() => {
            setSelectedId(null);
            setSelectedRunId(null);
            go("list");
          }}
        />
      ) : null}
      {view === "task" && task && selectionContext === signature ? (
        <TaskDetailView
          key={JSON.stringify([
            task.projectId,
            task.parentSessionId,
            task.planId,
            task.taskId,
          ])}
          task={task}
          live={
            liveOverview?.liveTasks?.find(
              (item) =>
                item.projectId === task.projectId &&
                item.parentSessionId === task.parentSessionId &&
                item.planId === task.planId &&
                item.taskId === task.taskId,
            ) ?? null
          }
          workers={
            liveOverview
              ? [
                  ...liveOverview.workers,
                  ...(liveOverview.finished?.items ?? []),
                ]
              : []
          }
          onBack={() => go("list")}
          runControls={runControls}
        />
      ) : null}
      <div className="worker-list-view" hidden={view !== "list"}>
        <>
          <div
            className={
              "worker-first-screen" +
              (taskLayout
                ? " worker-task-screen"
                : hasLiveCards
                  ? " worker-first-screen-fill"
                  : "")
            }
          >
            {view === "list" ? notices : null}
            <header className="worker-heading">
              <div>
                {taskLayout ? (
                  <nav className="worker-breadcrumb" aria-label="位置">
                    <span title={context.project?.path ?? undefined}>
                      {projectLabel}
                    </span>
                    <ChevronRight size={13} aria-hidden="true" />
                    <span>Worker</span>
                  </nav>
                ) : null}
                <h2>{taskLayout ? "Worker 任务" : "子任务 Worker"}</h2>
                {taskLayout ? null : (
                  <p>
                    {settings?.geminidockEnabled
                      ? "Pi、Codex、Antigravity 与 GeminiDock"
                      : "Pi、Codex 与 Antigravity"}
                    子任务由插件执行并记录；执行成功不等于验收。
                  </p>
                )}
              </div>
              <div className="worker-actions">
                <button disabled={!settings} onClick={() => go("settings")}>
                  <Settings2 size={15} /> Worker 设置
                </button>
                <button
                  className="worker-danger"
                  disabled={busy || !context.session || !context.project}
                  title={
                    context.session
                      ? "取消本会话排队与运行中的任务，并暂停自动唤醒"
                      : "当前没有打开会话"
                  }
                  onClick={stopSession}
                >
                  <Square size={15} /> 停止本会话全部
                </button>
              </div>
            </header>
            <div className="worker-toolbar">
              <div className="worker-segment" aria-label="任务范围">
                <button
                  aria-label="范围：当前会话"
                  aria-pressed={activeScope === "session"}
                  disabled={!context.session || !context.project}
                  title={context.session ? undefined : "当前没有打开的会话"}
                  onClick={() => setScope("session")}
                >
                  当前会话
                </button>
                <button
                  aria-label="范围：当前项目"
                  aria-pressed={activeScope === "project"}
                  disabled={!context.project}
                  title={context.project ? undefined : "当前没有打开的项目"}
                  onClick={() => setScope("project")}
                >
                  当前项目
                </button>
                <button
                  aria-label="范围：全部"
                  aria-pressed={activeScope === "all"}
                  onClick={() => setScope("all")}
                >
                  全部
                </button>
              </div>
              <span className="worker-muted">
                {loading ? "正在读取…" : "每 2 秒刷新"}
              </span>
            </div>
            {!context.project ? (
              <p className="worker-hint">
                当前没有打开的项目，仅显示全部视图。打开项目后可查看本项目或会话的任务。
              </p>
            ) : null}
            {liveOverview ? <AgyCooldown snapshot={liveOverview} now={now} /> : null}
            {taskLayout ? (
              <LiveTaskGraph
                tasks={graphTasks!}
                workers={liveOverview ? liveOverview.workers : []}
                onOpen={openTarget}
                currentProject={context.project}
                now={now}
              />
            ) : liveOverview ? (
              <WorkerLive
                api={api}
                host={host}
                snapshot={liveOverview}
                now={now}
                busy={busy}
                onOpen={(workerId) => openWorker(workerId, null)}
                onCancel={cancelWorker}
              />
            ) : (
              <p className="worker-empty">
                {loading
                  ? "正在读取 Worker 状态…"
                  : "当前范围没有 Worker 任务。Worker 由主会话通过 CloudCLI Worker MCP 启动。"}
              </p>
            )}
          </div>
          {liveOverview ? (
            <WorkerHistory
              api={api}
              snapshot={liveOverview}
              now={now}
              busy={busy}
              query={query}
              identity={queryKey}
              settings={settings!}
              onOpen={(workerId) => openWorker(workerId, null)}
              onRetry={async (eventIds) => {
                const result = await operate(
                  () => api.retryNotifications({ eventIds }),
                  "已请求重试通知",
                );
                const retried = result?.retried ?? 0;
                if (result && retried === 0)
                  setMessage("没有可重试的通知，仍可稍后重试");
                return retried;
              }}
            />
          ) : null}
          <footer className="worker-footer">
            <span>
              <PlugZap size={13} /> 并发限制：
              {settings && Array.isArray(settings.configs)
                ? settings.configs
                    .filter((config) => config.enabled)
                    .map((config) =>
                      config.type === "geminidock"
                        ? config.name + " 全局 " + config.concurrency
                        : config.name + " " + config.concurrency,
                    )
                    .join(" / ") || "无启用配置"
                : "—"}
            </span>
            <span>
              排队按
              FIFO；同一原生会话只允许一个调用；清理仅限插件创建且干净、已停止的
              worktree。
            </span>
          </footer>
        </>
      </div>
    </div>
  );
}

/** CloudCLI loads this module through the standard plugin mount contract. */
export function mount(container: HTMLElement, host: WorkerHost): void {
  const root = createRoot(container);
  roots.set(container, root);
  root.render(<WorkerPanel host={host} />);
}

/** Plugin host invokes this when changing tabs, disabling, or unloading the plugin. */
export function unmount(container: HTMLElement): void {
  roots.get(container)?.unmount();
  roots.delete(container);
}
