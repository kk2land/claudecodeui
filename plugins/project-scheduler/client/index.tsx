import React, { useEffect, useMemo, useRef, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import {
  ArrowLeft,
  CircleAlert,
  CircleCheck,
  Clock3,
  Download,
  PencilLine,
  Play,
  Settings2,
  Square,
  X,
} from "lucide-react";
import { schedulerApi, type SchedulerHost } from "./api.js";
import { ConfigurationEditor } from "./ConfigurationEditor.js";
import { ResidentTasks } from "./ResidentTasks.js";
import { COMMON_TIMEZONES } from "./configurationDraft.js";
import {
  DEFAULT_RESIDENT_ROTATION,
  environmentRowsToMap,
  type PublicSchedulerSettings,
  type ResidentRotationSettings,
  type SchedulerImport,
  type SchedulerProject,
  type SchedulerRun,
  type SchedulerTask,
  type SchedulerTaskRow,
} from "../shared/contracts.js";
import styles from "./scheduler.css";

const roots = new WeakMap<HTMLElement, Root>();
const labels: Record<SchedulerRun["status"], string> = {
  running: "正在运行",
  success: "成功",
  failed: "失败",
  timed_out: "超时",
  stopped: "已停止",
  interrupted: "意外中断",
  skipped_overlap: "并发跳过",
  skipped_capacity: "容量跳过",
};
const time = (value: string | null | undefined, zone?: string) =>
  value
    ? new Date(value).toLocaleString("zh-CN", {
        hour12: false,
        ...(zone ? { timeZone: zone } : {}),
      })
    : "—";
const key = (task: SchedulerTaskRow) => task.projectId + ":" + task.taskId;
/** The host only gives Codex prompt tasks a native session; legacy DSH prompts stay readable. */
const retiredPrompt = (task: SchedulerTaskRow) =>
  task.definition.type === "prompt" && task.definition.agent.provider === "dsh";
const RETIRED_HINT =
  "DSH 提示词已停用：请在“编辑任务”中把 agent.provider 改为 codex 并保存装载；脚本任务的 AGENT_EXEC 仍可使用 DSH。";
const token = (value: number | null | undefined) =>
  typeof value === "number" && Number.isFinite(value)
    ? value.toLocaleString("zh-CN")
    : "—";
/**
 * Per-run token totals beside the run status. Metrics the provider never reported stay "—" so
 * an unknown value is never shown as a real zero. Codex cache tokens overlap its input; DSH
 * cache read/write are separate from input, which the tooltip explains.
 */
function TokenUsage({ run }: { run: SchedulerRun }) {
  const usage = run.usage ?? null;
  const read = usage?.cacheReadTokens,
    write = usage?.cacheWriteTokens;
  const known = (value: number | null | undefined): value is number =>
    typeof value === "number";
  const cache = known(read) || known(write) ? (read ?? 0) + (write ?? 0) : null;
  const cachePartial = known(read) !== known(write);
  return (
    <span
      className="cron-tokens"
      aria-label="本次运行 Token"
      title={
        "本次运行（含脚本内 AGENT_EXEC 调用）累计的模型 token。" +
        "Codex 的缓存 token 已包含在输入中；DSH 的输入不含缓存读写，缓存单独统计。" +
        "— 表示该指标未上报，不代表 0。" +
        (cachePartial ? " 仅一侧缓存指标已上报，缓存合计可能不完整。" : "")
      }
    >
      <span>输入 {token(usage?.inputTokens)}</span>
      <span>输出 {token(usage?.outputTokens)}</span>
      <span>
        缓存 {token(cache)}
        {cachePartial ? "*" : ""}
      </span>
    </span>
  );
}
// Stable row identity keeps the focused input mounted while its name changes.
let envRowSequence = 0;
type EnvRow = { id: number; name: string; value: string };
// Settings panes: alert delivery, resident rotation, shared execution environment, and runtime/log policy.
type SettingsTab = "alerts" | "resident" | "environment" | "runtime";
const envRow = (name = "", value = ""): EnvRow => ({
  id: ++envRowSequence,
  name,
  value,
});
const envRowsFrom = (env: Record<string, string>): EnvRow[] =>
  Object.entries(env).map(([name, value]) => envRow(name, value));
function Badge({ run }: { run: SchedulerRun }) {
  return (
    <span className={"cron-badge cron-" + run.status}>
      {run.status === "success" ? (
        <CircleCheck size={12} />
      ) : run.status === "running" ? (
        <Clock3 size={12} />
      ) : (
        <CircleAlert size={12} />
      )}
      {labels[run.status]}
    </span>
  );
}

function Scheduler({ host }: { host: SchedulerHost }) {
  const api = useMemo(() => schedulerApi(host), [host]);
  // Host context is independent of task state and changes when the active project/theme changes.
  const [context, setContext] = useState(host.context);
  const previousProject = useRef(host.context.project?.name);
  // Inventory is polled while the plugin is mounted; scheduling continues without this component.
  const [tasks, setTasks] = useState<SchedulerTaskRow[]>([]);
  // Each task is locked while its saved automatic-scheduling state is changing.
  const [pendingToggles, setPendingToggles] = useState<Set<string>>(new Set());
  // Ignore poll responses captured before a switch update so they cannot undo its display.
  const taskRevision = useRef(0);
  // The chosen scope only affects presentation and import defaults; no project means "all".
  const [scope, setScope] = useState<"current" | "all">(
    host.context.project ? "current" : "all",
  );
  // "current" is only meaningful while a host project is open; without one every row shows.
  const effectiveScope: "current" | "all" =
    scope === "current" && context.project ? "current" : "all";
  // Stable identity keeps an open detail view attached to its project across polling updates.
  const [selected, setSelected] = useState<string | null>(null);
  // Settings come from the authenticated API; editing stays local to the settings panel.
  const [settings, setSettings] = useState<PublicSchedulerSettings | null>(
    null,
  );
  // A view switch preserves task identity while the user inspects plugin settings.
  const [view, setView] = useState<"tasks" | "detail" | "settings">("tasks");
  // Log retention links open the runtime pane directly; the regular settings entry opens alerts.
  const [settingsTab, setSettingsTab] = useState<SettingsTab>("alerts");
  // Import previews are shown in a separate, dismissible dialog.
  const [loadingConfig, setLoadingConfig] = useState(false);
  // The configuration editor is pinned to the project chosen at entry, not to host context.
  const [editor, setEditor] = useState<SchedulerProject | null>(null);
  // Projects are fetched only when the editor entry needs a single project choice.
  const [projectChoices, setProjectChoices] = useState<SchedulerProject[] | null>(
    null,
  );
  // Prevents double-opening while the project inventory is read.
  const [openingEditor, setOpeningEditor] = useState(false);
  // The context listener needs the current editor state without resubscribing to the host.
  const editorOpen = useRef(false);
  // Operations report errors/results in one accessible status area.
  const [message, setMessage] = useState("");
  useEffect(() => {
    editorOpen.current = editor !== null;
  }, [editor]);
  useEffect(
    () =>
      host.onContextChange((next) => {
        setContext(next);
        if (previousProject.current !== next.project?.name) {
          previousProject.current = next.project?.name;
          // An open editor keeps its own project and shows a leave reminder instead.
          if (!editorOpen.current) {
            setSelected(null);
            setView("tasks");
          }
        }
      }),
    [host],
  );
  useEffect(() => {
    let live = true,
      timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      let delay = 5000;
      try {
        const revision = taskRevision.current;
        const data = await api.tasks();
        if (live && revision === taskRevision.current) setTasks(data.tasks);
        if (data.tasks.some((task) => task.activeRuns.length)) delay = 1000;
      } catch (error) {
        if (live) setMessage(String(error));
      }
      if (live) timer = setTimeout(poll, delay);
    };
    void poll();
    void api
      .settings()
      .then((value) => {
        if (live) setSettings(value);
      })
      .catch((error) => {
        if (live) setMessage(String(error));
      });
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [api]);
  const currentTask = tasks.find((task) => key(task) === selected);
  const visible = tasks.filter(
    (task) =>
      effectiveScope === "all" || task.projectId === context.project?.name,
  );
  const operate = async (
    operation: () => Promise<unknown>,
    success?: string,
  ) => {
    try {
      await operation();
      if (success) setMessage(success);
      const data = await api.tasks();
      setTasks(data.tasks);
    } catch (error) {
      setMessage(String(error));
    }
  };
  const editProjectAlerts = (task: SchedulerTaskRow) => {
    setEditor({
      id: task.projectId,
      name: task.projectName,
      path: task.projectPath,
    });
  };
  const copyTaskId = async (taskId: string) => {
    let copied = false;
    try {
      await navigator.clipboard.writeText(taskId);
      copied = true;
    } catch {
      const textarea = document.createElement("textarea");
      textarea.value = taskId;
      textarea.style.position = "fixed";
      textarea.style.opacity = "0";
      document.body.appendChild(textarea);
      textarea.select();
      try {
        copied = document.execCommand("copy");
      } catch {
        copied = false;
      } finally {
        textarea.remove();
      }
    }
    setMessage(copied ? "任务 ID 已复制" : "复制失败，请手动复制");
  };
  const toggleTask = async (task: SchedulerTaskRow) => {
    const id = key(task);
    setPendingToggles((previous) => new Set(previous).add(id));
    taskRevision.current++;
    try {
      await api.setEnabled(task, !task.definition.enabled);
      const revision = ++taskRevision.current;
      const data = await api.tasks();
      if (revision === taskRevision.current) setTasks(data.tasks);
    } catch (error) {
      setMessage(String(error));
    } finally {
      setPendingToggles((previous) => {
        const next = new Set(previous);
        next.delete(id);
        return next;
      });
    }
  };
  // Only the "current project" scope with an open host project opens the editor directly.
  // "All projects" always asks for one explicit project, even when a host project exists.
  const openEditor = async () => {
    if (openingEditor) return;
    const current =
      effectiveScope === "current" ? context.project?.name : undefined;
    if (current) {
      // The host only exposes the opaque project id; reuse a loaded row's display name when known.
      const known = tasks.find((task) => task.projectId === current);
      setEditor({
        id: current,
        name: known?.projectName ?? "",
        path: known?.projectPath ?? context.project?.path ?? "",
      });
      setProjectChoices(null);
      return;
    }
    setOpeningEditor(true);
    try {
      const data = await api.projects();
      if (!data.projects.length) {
        setMessage("没有可编辑的项目");
        return;
      }
      // A single project needs no further choice; multiple projects require an explicit pick.
      if (data.projects.length === 1) {
        setEditor(data.projects[0]!);
        setProjectChoices(null);
        return;
      }
      setProjectChoices(data.projects);
    } catch (error) {
      setMessage(String(error));
    } finally {
      setOpeningEditor(false);
    }
  };
  if (editor)
    return (
      <div className="cron-plugin" data-theme={context.theme}>
        <style>{styles}</style>
        {message && (
          <div className="cron-notice" role="status">
            <span>{message}</span>
            <button aria-label="关闭提示" onClick={() => setMessage("")}>
              <X size={14} />
            </button>
          </div>
        )}
        <ConfigurationEditor
          host={host}
          project={editor}
          hostProjectId={context.project?.name ?? null}
          pluginTimezone={settings?.timezone ?? null}
          onExit={() => setEditor(null)}
          onSaved={() => {
            setEditor(null);
            // Keep showing the project that was actually edited instead of hiding it.
            if (context.project?.name !== editor.id) setScope("all");
            setSelected(null);
            setView("tasks");
            void operate(async () => {}, "配置已保存并装载");
          }}
          onError={setMessage}
        />
      </div>
    );
  return (
    <div className="cron-plugin" data-theme={context.theme}>
      <style>{styles}</style>
      {message && (
        <div className="cron-notice" role="status">
          <span>{message}</span>
          <button aria-label="关闭提示" onClick={() => setMessage("")}>
            <X size={14} />
          </button>
        </div>
      )}
      {view === "settings" && settings ? (
        <SettingsPanel
          settings={settings}
          initialTab={settingsTab}
          api={api}
          tasks={tasks}
          onEditProjectAlerts={editProjectAlerts}
          onBack={() => setView("tasks")}
          onSave={(value) => {
            setSettings(value);
            setMessage("设置已保存");
          }}
          onError={setMessage}
        />
      ) : view === "detail" && currentTask ? (
        <>
          <ProjectAlertWarning tasks={[currentTask]} onEdit={editProjectAlerts} />
          <RunDetail
            task={currentTask}
            api={api}
            host={host}
            retention={settings?.retentionDays ?? 30}
            onBack={() => setView("tasks")}
            onSettings={(tab) => {
              setSettingsTab(tab);
              setView("settings");
            }}
            onError={setMessage}
            onRun={() =>
              void operate(async () => {
                const { run } = await api.run(currentTask);
                setMessage(
                  labels[run.status] + (run.reason ? "：" + run.reason : ""),
                );
              })
            }
          />
        </>
      ) : (
        <>
          <header className="cron-heading">
            <div>
              <h2>定时任务</h2>
              <p>由项目配置管理，任务在后台独立执行</p>
            </div>
            <div className="cron-actions">
              <button
                disabled={!settings}
                onClick={() => {
                  setSettingsTab("alerts");
                  setView("settings");
                }}
              >
                <Settings2 size={15} />
                插件设置
              </button>
              <button
                className="cron-primary"
                disabled={openingEditor}
                onClick={() => void openEditor()}
              >
                <PencilLine size={15} />
                编辑任务
              </button>
              <button
                onClick={() =>
                  setLoadingConfig(true)
                }
              >
                <Download size={15} />
                从文件重新装载
              </button>
            </div>
          </header>
          <div className="cron-toolbar">
            <div className="cron-segment">
              <button
                aria-pressed={effectiveScope === "current"}
                disabled={!context.project}
                title={context.project ? undefined : "当前没有打开的项目"}
                onClick={() => setScope("current")}
              >
                当前项目
              </button>
              <button
                aria-pressed={effectiveScope === "all"}
                onClick={() => setScope("all")}
              >
                全部项目
              </button>
            </div>
            <span>
              {visible.length} 项任务 ·{" "}
              {visible.reduce((sum, task) => sum + task.activeRuns.length, 0)}{" "}
              项运行中
            </span>
          </div>
          {/* Resident bindings run in their own sessions, so they sit beside the cron tasks
              rather than inside the scheduled-task table. */}
          <ResidentTasks
            api={api}
            host={host}
            projectId={effectiveScope === "current" ? context.project?.name : undefined}
            rotationGloballyEnabled={
              (settings?.residentRotation ?? DEFAULT_RESIDENT_ROTATION).enabled
            }
            onMessage={setMessage}
          />
          <ProjectAlertWarning tasks={visible} onEdit={editProjectAlerts} />
          <table className="cron-table">
            <thead>
              <tr>
                <th>任务</th>
                <th>执行计划 / 下次运行</th>
                <th>执行方式</th>
                <th>临时自动调度</th>
                <th>运行状态</th>
              </tr>
            </thead>
            <tbody>
              {visible.map((task) => (
                <tr key={key(task)}>
                  <td>
                    <button
                      className="cron-link"
                      onClick={() => {
                        setSelected(key(task));
                        setView("detail");
                      }}
                    >
                      {task.definition.name}
                    </button>
                    <small>
                      {effectiveScope === "all" ? task.projectName + " · " : ""}
                      <button
                        type="button"
                        className="cron-task-id"
                        title={`复制任务 ID：${task.taskId}`}
                        aria-label={`复制任务 ID ${task.taskId}`}
                        onClick={() => void copyTaskId(task.taskId)}
                      >
                        {task.taskId}
                      </button>
                    </small>
                  </td>
                  <td>
                    <code>{task.definition.cron}</code>
                    <small>
                      {retiredPrompt(task)
                        ? "不自动排期"
                        : time(task.nextRun, task.definition.timezone)}
                      <br />
                      {task.definition.timezone}
                    </small>
                  </td>
                  <td>
                    {task.definition.type === "script"
                      ? task.definition.command?.split(/[\\/]/).pop() +
                        " / 脚本"
                      : task.definition.agent.provider + " / 提示词"}
                    {retiredPrompt(task) && (
                      <span className="cron-badge">已停用</span>
                    )}
                    <small className="cron-command-preview">
                      <code>
                        {task.definition.type === "script"
                          ? task.definition.args.join(" ")
                          : task.definition.agent.model}
                      </code>
                      {retiredPrompt(task) && " · 请在“编辑任务”中改选 Codex"}
                    </small>
                  </td>
                  <td className="cron-toggle-cell">
                    {retiredPrompt(task) ? (
                      <small className="cron-muted">提示词已停用</small>
                    ) : (
                      <button
                        type="button"
                        role="switch"
                        className="cron-task-switch"
                        aria-label={`${task.projectName} / ${task.definition.name} 临时自动调度`}
                        aria-checked={task.definition.enabled}
                        disabled={pendingToggles.has(key(task))}
                        onClick={() => void toggleTask(task)}
                      >
                        <span className="cron-switch-track" aria-hidden="true"><span /></span>
                        {task.definition.enabled ? "已开启" : "已关闭"}
                      </button>
                    )}
                  </td>
                  <td>
                    {task.activeRuns.length ? (
                      <>
                        <Badge run={task.activeRuns[0]!} />
                        <small>
                          {task.activeRuns.length} 个运行 ·{" "}
                          {task.lastRun
                            ? "上次" + labels[task.lastRun.status]
                            : "尚无完成记录"}
                        </small>
                      </>
                    ) : task.lastRun ? (
                      <>
                        <Badge run={task.lastRun} />
                        <small>
                          {time(task.lastRun.endedAt, task.definition.timezone)}
                        </small>
                      </>
                    ) : (
                      <span className="cron-muted">尚未运行</span>
                    )}
                    {!task.definition.enabled && <small>计划已禁用</small>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {!visible.length && (
            <div className="cron-empty">
              尚未装载定时任务。点击“编辑任务”创建或修改项目配置，或点击“从文件重新装载”读取已有
              .cloudcli/project-schedules.json。
            </div>
          )}
          <footer className="cron-footer">
            <code>.cloudcli/project-schedules.json</code>
            <span>默认禁止同一任务并发</span>
            <span>
              “临时自动调度”开关只改插件数据库，不中断运行，也不修改 JSON；“编辑任务”保存后写入文件并装载。
            </span>
          </footer>
        </>
      )}
      {loadingConfig && (
        <ImportDialog
          api={api}
          projectId={
            effectiveScope === "current" && context.project
              ? context.project.name
              : undefined
          }
          onClose={() => setLoadingConfig(false)}
          onLoaded={(results) => {
            setLoadingConfig(false);
            const errors = results
              .filter((result) => result.status === "invalid")
              .map((result) => result.project.name + ": " + result.error);
            void operate(
              async () => {},
              "装载完成" +
                (errors.length
                  ? "；以下项目保持原配置：\n" + errors.join("\n")
                  : ""),
            );
          }}
          onError={setMessage}
        />
      )}
      {projectChoices && (
        <ProjectPicker
          projects={projectChoices}
          onClose={() => setProjectChoices(null)}
          onPick={(project) => {
            setProjectChoices(null);
            setEditor(project);
          }}
        />
      )}
    </div>
  );
}

/** Used by task lists, details and global settings to expose loaded project alert overrides. */
function ProjectAlertWarning({
  tasks,
  onEdit,
}: {
  tasks: SchedulerTaskRow[];
  onEdit(task: SchedulerTaskRow): void;
}) {
  const projects = new Map(
    tasks
      .filter((task) => task.definition.notify === false)
      .map((task) => [task.projectId, task]),
  );
  if (!projects.size) return null;
  return (
    <div
      className="cron-editor-banner cron-editor-warning cron-project-alert-warning"
      role="alert"
    >
      <CircleAlert size={18} aria-hidden="true" />
      <div>
        <strong>项目 Telegram 告警已关闭</strong>
        <p>
          以下项目的全部定时任务失败时均不会发送 Telegram 告警，即使全局告警已开启。
        </p>
        <ul>
          {[...projects.values()].map((task) => (
            <li key={task.projectId}>
              <span>{task.projectName}</span>
              <button
                aria-label={`修改 ${task.projectName} 的告警设置`}
                onClick={() => onEdit(task)}
              >
                修改项目告警设置
              </button>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}

function ProjectPicker({
  projects,
  onClose,
  onPick,
}: {
  projects: SchedulerProject[];
  onClose(): void;
  onPick(project: SchedulerProject): void;
}) {
  return (
    <div className="cron-modal-backdrop">
      <section
        className="cron-modal"
        role="dialog"
        aria-modal="true"
        aria-label="选择要编辑的项目"
      >
        <header>
          <div>
            <h2>选择要编辑的项目</h2>
            <p>没有当前打开的项目，请先选择唯一项目；编辑期间不会跟随宿主切换。</p>
          </div>
          <button aria-label="关闭项目选择" onClick={onClose}>
            <X size={16} />
          </button>
        </header>
        <div className="cron-modal-content cron-project-picker">
          {projects.map((project) => (
            <button key={project.id} onClick={() => onPick(project)}>
              <strong>{project.name}</strong>
              <small>{project.path}</small>
            </button>
          ))}
        </div>
      </section>
    </div>
  );
}

/** Run detail tabs: the conversation first, then the raw streams as diagnostics. */
type RunTab = "conversation" | "stdout" | "stderr" | "events";
const RUN_TABS: ReadonlyArray<{ value: RunTab; label: string }> = [
  { value: "conversation", label: "对话" },
  { value: "stdout", label: "stdout" },
  { value: "stderr", label: "stderr" },
  { value: "events", label: "原始事件" },
];

/**
 * Mounts the app's read-only transcript for one bound session into a container this plugin owns.
 * Used by the run detail's conversation tab; the host owns the viewer, so the returned disposer
 * runs when the tab closes, another run is selected, or the plugin unmounts. Polling stays on for
 * as long as the tab is open because a run's final message can land just after its status flips,
 * and stopping then would leave the transcript one message short.
 */
function SessionConversation({ host, sessionId }: { host: SchedulerHost; sessionId: string }) {
  const container = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const mount = host.mountSessionOutput;
    if (!mount || !container.current) return;
    return mount(container.current, { sessionId, pollIntervalMs: 1000 });
  }, [host, sessionId]);
  return <div ref={container} className="cron-conversation" data-session-id={sessionId} />;
}

function RunDetail({
  task,
  api,
  host,
  retention,
  onBack,
  onSettings,
  onError,
  onRun,
}: {
  task: SchedulerTaskRow;
  api: ReturnType<typeof schedulerApi>;
  host: SchedulerHost;
  retention: number;
  onBack(): void;
  onSettings(tab: SettingsTab): void;
  onError(message: string): void;
  onRun(): void;
}) {
  // History is fetched independently from the inventory, including skipped trigger records.
  const [runs, setRuns] = useState<SchedulerRun[]>([]);
  // A null selection follows the newest active/latest run; clicking history pins a specific run.
  const [selected, setSelected] = useState<string | null>(null);
  // The conversation is the default view; stdout/stderr/raw events stay as diagnostics. A legacy
  // run has no bound session, so the conversation tab reads its own stdout for the fallback.
  const [tab, setTab] = useState<RunTab>("conversation");
  const stream = tab === "conversation" ? "stdout" : tab;
  // Only a bounded text tail stays in browser memory.
  const [logState, setLogState] = useState({
    key: "",
    text: "",
    expired: false,
    truncated: false,
    clipped: false,
  });
  // The selected run's immutable configuration is distinct from a subsequently reloaded task.
  const [snapshot, setSnapshot] = useState<{
    id: string;
    task: SchedulerTask | null;
  } | null>(null);
  // Follow mode lets the user inspect earlier output while new chunks arrive.
  const [follow, setFollow] = useState(true);
  const output = useRef<HTMLPreElement>(null);
  // The legacy conversation fallback scrolls inside its own bounded box; the diagnostic log has
  // its own node. A single follow effect drives whichever one is on screen.
  const transcript = useRef<HTMLDivElement>(null);
  const active = task.activeRuns[0];
  const liveRun = active
    ? (runs.find((item) => item.id === active.id) ?? active)
    : null;
  const run =
    (selected
      ? (runs.find((run) => run.id === selected) ??
        task.activeRuns.find((run) => run.id === selected))
      : (liveRun ??
        task.lastRun ??
        runs.find((item) => !item.status.startsWith("skipped_")) ??
        runs[0])) ?? task.lastRun;
  const projectId = task.projectId,
    taskId = task.taskId,
    runId = run?.id,
    runStatus = run?.status;
  const logKey = runId + ":" + stream;
  const logInfo =
    logState.key === logKey
      ? logState
      : { expired: false, truncated: false, clipped: false };
  const text = logState.key === logKey ? logState.text : "";
  const runTask = snapshot && snapshot.id === runId ? snapshot.task : null;
  const definition = runTask ?? task.definition;
  // Blocking follows the current task, not an old run snapshot: converting to Codex re-enables it.
  const retired = retiredPrompt(task);
  // What the run itself printed. The legacy conversation fallback shows this text instead of
  // inventing a native session, and the diagnostic tabs show it verbatim.
  const outputText = logInfo.expired
    ? "日志已超过保留期限并被清理，最近一次结果摘要仍保留。"
    : run?.status.startsWith("skipped_")
      ? (run.reason ?? "")
      : text || "暂无输出";
  const canMountSession = typeof host.mountSessionOutput === "function";
  // The native viewer brings its own scroll ownership, so the plugin's follow control does not
  // apply to it and its checkbox must not be offered as if it did.
  const showingNativeConversation =
    tab === "conversation" && Boolean(run?.sessionId) && canMountSession;
  const duration = run
    ? Math.max(
        0,
        Math.floor(
          ((run.endedAt ? Date.parse(run.endedAt) : Date.now()) -
            Date.parse(run.startedAt)) /
            1000,
        ),
      )
    : 0;
  useEffect(() => {
    let live = true;
    if (runId)
      void api
        .snapshot(runId)
        .then((value) => {
          if (live) setSnapshot({ id: runId, task: value.task });
        })
        .catch((error) => {
          if (live) onError(String(error));
        });
    return () => {
      live = false;
    };
  }, [api, runId, onError]);
  useEffect(() => {
    let live = true,
      timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const data = await api.runs({ projectId, taskId });
        if (live) setRuns(data.runs);
      } catch (error) {
        if (live) onError(String(error));
      }
      if (live) timer = setTimeout(poll, 1000);
    };
    void poll();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [api, projectId, taskId, onError]);
  useEffect(() => {
    let live = true,
      offset = 0,
      collected = "",
      clipped = false,
      timer: ReturnType<typeof setTimeout>;
    if (!runId || runStatus?.startsWith("skipped_")) return;
    const poll = async () => {
      try {
        const data = await api.log(runId, stream, offset);
        if (!live) return;
        offset = data.offset;
        collected += data.text;
        clipped ||= collected.length > 1000000;
        collected = collected.slice(-1000000);
        setLogState({
          key: logKey,
          text: collected,
          expired: data.expired,
          truncated: data.truncated,
          clipped,
        });
        if (!data.expired)
          timer = setTimeout(
            poll,
            data.hasMore && data.text
              ? 10
              : runStatus === "running"
                ? 1000
                : 5000,
          );
      } catch (error) {
        if (live) onError(String(error));
      }
    };
    void poll();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [api, runId, runStatus, stream, logKey, onError]);
  useEffect(() => {
    // Only the visible pane scrolls itself, and reusing `follow` keeps one follow control: entering
    // a run or new output lands on the newest content, and switching follow off leaves the reader
    // where they scrolled.
    if (!follow) return;
    const node = output.current ?? transcript.current;
    if (node) node.scrollTop = node.scrollHeight;
  }, [text, follow, tab]);
  return (
    <>
      <button className="cron-back" onClick={onBack}>
        <ArrowLeft size={14} />
        返回任务列表
      </button>
      <header className="cron-heading">
        <div>
          <h2>{run?.taskName ?? task.definition.name}</h2>
          <p>
            {task.projectName} / {task.taskId}
          </p>
        </div>
        <div className="cron-actions">
          <button onClick={() => onSettings("alerts")}>
            <Settings2 size={14} />
            插件设置
          </button>
          {run?.status === "running" ? (
            <button
              className="cron-danger"
              onClick={() =>
                void api.stop(run.id).catch((error) => onError(String(error)))
              }
            >
              <Square size={14} />
              停止本次
            </button>
          ) : (
            <button
              disabled={retired}
              title={retired ? RETIRED_HINT : undefined}
              onClick={onRun}
            >
              <Play size={14} />
              立即运行
            </button>
          )}
        </div>
      </header>
      {retired && (
        <p className="cron-muted" role="status">
          {RETIRED_HINT}
        </p>
      )}
      <div className="cron-definition">
        <span>
          {definition.type === "prompt"
            ? definition.agent.provider + " · " + definition.agent.model
            : definition.command}
          {retired ? " · 已停用" : ""}
        </span>
        <code>{definition.cron}</code>
        <span>{definition.allowConcurrent ? "允许并发" : "禁止并发"}</span>
      </div>
      <div className="cron-run-layout">
        <aside>
          <h3>运行记录</h3>
          <div className="cron-history">
            {runs.map((item) => (
              <button
                key={item.id}
                aria-pressed={run?.id === item.id}
                onClick={() => setSelected(item.id)}
              >
                <Badge run={item} />
                <small>{time(item.startedAt, definition.timezone)}</small>
              </button>
            ))}
          </div>
        </aside>
        <section className="cron-console">
          <div className="cron-console-header">
            <div className="cron-log-tabs">
              {RUN_TABS.map((item) => (
                <button
                  key={item.value}
                  aria-pressed={tab === item.value}
                  onClick={() => setTab(item.value)}
                >
                  {item.label}
                </button>
              ))}
            </div>
            {!showingNativeConversation && (
              <label>
                <input
                  type="checkbox"
                  checked={follow}
                  onChange={(event) => setFollow(event.target.checked)}
                />
                自动滚动
              </label>
            )}
          </div>
          <div className="cron-meta">
            {run ? (
              <>
                <Badge run={run} />
                <span>开始 {time(run.startedAt, definition.timezone)}</span>
                <span>
                  耗时 {Math.floor(duration / 60)}分{duration % 60}秒
                </span>
                <span>退出码 {run.exitCode ?? "—"}</span>
                <TokenUsage run={run} />
              </>
            ) : (
              "尚无运行记录"
            )}
          </div>
          {run?.taskResult && (
            <div className="cron-log-note" aria-label="任务结果">
              <strong>Agent 任务报告：</strong>
              {run.taskResult.summary}
            </div>
          )}
          {tab === "conversation" ? (
            <div className="cron-conversation-panel">
              {run?.sessionId && canMountSession ? (
                <SessionConversation host={host} sessionId={run.sessionId} />
              ) : (
                <>
                  {run?.sessionId && (
                    <div className="cron-conversation-head">
                      <span>任务会话</span>
                      {host.openSession && (
                        <button
                          className="cron-link"
                          onClick={() => host.openSession?.(run.sessionId!)}
                        >
                          打开会话
                        </button>
                      )}
                    </div>
                  )}
                  <div ref={transcript} className="cron-transcript">
                    <p className="cron-muted">
                      {!run
                        ? "尚无运行记录。"
                        : run.sessionId
                          ? "当前宿主不提供只读会话视图，以下按本次运行记录回退展示。"
                          : "这次运行没有绑定会话，以下按任务的提示词与实际输出回退展示，不是原生会话回放。"}
                    </p>
                    <div className="cron-transcript-row cron-transcript-user">
                      <span>{definition.type === "prompt" ? "用户输入" : "命令"}</span>
                      <pre>
                        {definition.type === "prompt"
                          ? (definition.prompt ?? "（本次运行的配置没有保存提示词）")
                          : [definition.command, ...definition.args].join(" ")}
                      </pre>
                    </div>
                    <div className="cron-transcript-row cron-transcript-agent">
                      <span>{definition.type === "prompt" ? "Agent 输出" : "stdout"}</span>
                      <pre>{outputText}</pre>
                    </div>
                  </div>
                </>
              )}
            </div>
          ) : (
            <pre ref={output} className="cron-output">
              {outputText}
            </pre>
          )}
          {run?.reason && <div className="cron-log-note">{run.reason}</div>}
          {(logInfo.truncated || logInfo.clipped) && (
            <div className="cron-log-note">
              输出已截断：
              {logInfo.truncated
                ? "日志文件达到 16 MiB 上限。"
                : "界面仅显示最近 100 万字符。"}
            </div>
          )}
          <footer className="cron-log-footer">
            <span>
              {retention
                ? "日志保留 " + retention + " 天，从运行结束起计算"
                : "日志永久保留"}
            </span>
            <button className="cron-link" onClick={() => onSettings("runtime")}>
              保留设置
            </button>
          </footer>
          {run && (
            <div className="cron-log-note">
              告警：
              {
                (
                  {
                    none: "未发送",
                    pending: "待发送",
                    sent: "已发送",
                    failed: "发送失败",
                  } as const
                )[run.alertStatus]
              }
              {run.alertError ? " · " + run.alertError : ""}
            </div>
          )}
        </section>
      </div>
      <details className="cron-prompt">
        <summary>
          {runTask
            ? definition.type === "prompt"
              ? "本次运行提示词"
              : "本次运行命令"
            : "当前任务配置"}
        </summary>
        <pre>
          {definition.prompt ??
            [definition.command, ...definition.args].join(" ")}
        </pre>
      </details>
    </>
  );
}

function ImportDialog({
  api,
  projectId,
  onClose,
  onLoaded,
  onError,
}: {
  api: ReturnType<typeof schedulerApi>;
  projectId?: string;
  onClose(): void;
  onLoaded(results: SchedulerImport[]): void;
  onError(message: string): void;
}) {
  // The dialog scope and deletion policy determine both preview and the final fresh read.
  const [all, setAll] = useState(!projectId);
  // Missing task IDs are kept unless the user explicitly chooses synchronization.
  const [removeMissing, setRemoveMissing] = useState(false);
  // Per-project validation results are preserved if other projects cannot be read.
  const [preview, setPreview] = useState<{
    key: string;
    results: SchedulerImport[];
    error?: string;
  }>({ key: "", results: [] });
  // Import controls stay disabled while preview/application is in progress.
  const [applying, setApplying] = useState(false);
  const importKey =
    String(all) + ":" + String(projectId) + ":" + String(removeMissing);
  const results = preview.key === importKey ? preview.results : [];
  const busy = applying || preview.key !== importKey;
  useEffect(() => {
    let live = true;
    void api
      .load(all ? undefined : [projectId!], removeMissing, false)
      .then((data) => {
        if (live) setPreview({ key: importKey, results: data.results });
      })
      .catch((error) => {
        if (live) {
          setPreview({ key: importKey, results: [], error: String(error) });
          onError(String(error));
        }
      });
    return () => {
      live = false;
    };
  }, [api, all, projectId, removeMissing, importKey, onError]);
  const changes = results
    .filter((result) => result.status === "valid")
    .reduce(
      (sum, result) => sum + result.added + result.updated + result.removed,
      0,
    );
  return (
    <div className="cron-modal-backdrop">
      <section
        className="cron-modal"
        role="dialog"
        aria-modal="true"
        aria-label="装载项目任务"
      >
        <header>
          <div>
            <h2>装载项目任务</h2>
            <p>读取项目下的 .cloudcli/project-schedules.json</p>
          </div>
          <button aria-label="关闭装载面板" onClick={onClose}>
            <X size={16} />
          </button>
        </header>
        <div className="cron-modal-content">
          <div className="cron-toolbar">
            <div className="cron-segment">
              <button
                disabled={!projectId}
                aria-pressed={!all}
                onClick={() => setAll(false)}
              >
                当前项目
              </button>
              <button aria-pressed={all} onClick={() => setAll(true)}>
                全部项目
              </button>
            </div>
            <label>
              <input
                type="checkbox"
                checked={removeMissing}
                onChange={(event) => setRemoveMissing(event.target.checked)}
              />
              同步删除已移除任务
            </label>
          </div>
          {preview.key === importKey && preview.error && (
            <p role="alert">{preview.error}</p>
          )}
          {busy ? (
            <p>正在读取配置…</p>
          ) : (
            results.map((result) => (
              <div className="cron-import-row" key={result.project.id}>
                <strong>{result.project.name}</strong>
                <span>
                  {result.status === "valid"
                    ? "新增 " +
                      result.added +
                      " · 更新 " +
                      result.updated +
                      " · 删除 " +
                      result.removed
                    : result.status === "missing"
                      ? "没有配置文件，已跳过"
                      : "校验失败，保留原配置"}
                </span>
                {result.error && <p role="alert">{result.error}</p>}
              </div>
            ))
          )}
          <p className="cron-muted">
            正在执行的任务继续运行，新配置从下一次执行开始生效。
          </p>
        </div>
        <footer>
          <button disabled={applying} onClick={onClose}>
            取消
          </button>
          <button
            className="cron-primary"
            disabled={
              busy || !results.some((result) => result.status === "valid")
            }
            onClick={() => {
              setApplying(true);
              void api
                .load(all ? undefined : [projectId!], removeMissing, true)
                .then((data) => {
                  setPreview({ key: importKey, results: data.results });
                  if (data.results.some((result) => result.status === "valid"))
                    onLoaded(data.results);
                  else onError("没有项目通过校验，原有配置保持不变");
                })
                .catch((error) => onError(String(error)))
                .finally(() => setApplying(false));
            }}
          >
            装载 {changes} 项变更
          </button>
        </footer>
      </section>
    </div>
  );
}

function SettingsPanel({
  settings,
  initialTab,
  api,
  tasks,
  onEditProjectAlerts,
  onBack,
  onSave,
  onError,
}: {
  settings: PublicSchedulerSettings;
  initialTab: SettingsTab;
  api: ReturnType<typeof schedulerApi>;
  tasks: SchedulerTaskRow[];
  onEditProjectAlerts(task: SchedulerTaskRow): void;
  onBack(): void;
  onSave(settings: PublicSchedulerSettings): void;
  onError(message: string): void;
}) {
  // Settings editing is kept local until save; no stored token is fetched back into an input.
  const [draft, setDraft] = useState<PublicSchedulerSettings>(() => ({
    ...settings,
    residentRotation: settings.residentRotation ?? DEFAULT_RESIDENT_ROTATION,
  }));
  // The execution-environment tab edits the global env map; alerts and runtime keep their forms.
  const [tab, setTab] = useState<SettingsTab>(initialTab);
  // Env rows carry stable ids so renaming a variable does not remount or blur its input.
  const [envRows, setEnvRows] = useState<EnvRow[]>(() =>
    envRowsFrom(settings.env),
  );
  // Empty token input means retain the existing secret.
  const [token, setToken] = useState("");
  // Prevent duplicate settings writes and test messages.
  const [busy, setBusy] = useState(false);
  const updateEnvRow = (id: number, change: Partial<Omit<EnvRow, "id">>) =>
    setEnvRows((rows) =>
      rows.map((row) => (row.id === id ? { ...row, ...change } : row)),
    );
  const rotation = draft.residentRotation ?? DEFAULT_RESIDENT_ROTATION;
  const updateRotation = (patch: Partial<ResidentRotationSettings>) =>
    setDraft({
      ...draft,
      residentRotation: { ...rotation, ...patch },
    });
  const save = async (test: boolean) => {
    // Duplicate or invalid names fail here; never let the map silently collapse rows.
    const environment = environmentRowsToMap(envRows);
    if (environment.error) {
      onError(environment.error);
      setTab("environment");
      return;
    }
    const rotationError = rotationSettingsError(rotation);
    if (rotationError) {
      onError(rotationError);
      setTab("resident");
      return;
    }
    setBusy(true);
    try {
      const value = await api.saveSettings({
        ...draft,
        env: environment.env,
        telegram: { ...draft.telegram, botToken: token },
        residentRotation: rotation,
      });
      setDraft({
        ...value,
        residentRotation: value.residentRotation ?? rotation,
      });
      setEnvRows(envRowsFrom(value.env));
      setToken("");
      onSave(value);
      if (test) {
        await api.testAlert();
        onError("测试告警已发送");
      }
    } catch (error) {
      onError(String(error));
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <button className="cron-back" onClick={onBack}>
        <ArrowLeft size={14} />
        返回任务列表
      </button>
      <header className="cron-heading">
        <div>
          <h2>插件设置</h2>
          <p>所有项目共用</p>
        </div>
      </header>
      <div className="cron-settings-tabs">
        <button
          aria-pressed={tab === "alerts"}
          onClick={() => setTab("alerts")}
        >
          告警渠道
        </button>
        <button
          aria-pressed={tab === "resident"}
          onClick={() => setTab("resident")}
        >
          常驻会话
        </button>
        <button
          aria-pressed={tab === "environment"}
          onClick={() => setTab("environment")}
        >
          执行环境
        </button>
        <button
          aria-pressed={tab === "runtime"}
          onClick={() => setTab("runtime")}
        >
          运行与日志
        </button>
      </div>
      {tab === "alerts" ? (
        <div className="cron-form">
          <h3>Telegram 全局告警</h3>
          <ProjectAlertWarning tasks={tasks} onEdit={onEditProjectAlerts} />
          <label className="cron-checkbox">
            <input
              type="checkbox"
              checked={draft.telegram.enabled}
              onChange={(event) =>
                setDraft({
                  ...draft,
                  telegram: {
                    ...draft.telegram,
                    enabled: event.target.checked,
                  },
                })
              }
            />
            启用全局 Telegram 失败告警
          </label>
          <label>
            机器人令牌（Bot Token）
            <input
              type="password"
              autoComplete="new-password"
              value={token}
              placeholder={
                draft.telegram.botTokenConfigured
                  ? "已配置，留空保留原令牌"
                  : "输入 Telegram 机器人令牌"
              }
              onChange={(event) => setToken(event.target.value)}
            />
          </label>
          <label>
            接收会话 ID（Chat ID）
            <input
              value={draft.telegram.chatId}
              onChange={(event) =>
                setDraft({
                  ...draft,
                  telegram: { ...draft.telegram, chatId: event.target.value },
                })
              }
            />
          </label>
          <label>
            HTTP/HTTPS 代理（可选）
            <input
              value={draft.telegram.proxy}
              placeholder="http://127.0.0.1:7890"
              onChange={(event) =>
                setDraft({
                  ...draft,
                  telegram: { ...draft.telegram, proxy: event.target.value },
                })
              }
            />
          </label>
          <p>
            此处控制所有项目共用的告警渠道；项目中选择“关闭本项目告警”会单独停用该项目的通知。
            失败、启动失败、超时及意外中断发送告警。告警发送失败不会重新执行任务。
          </p>
        </div>
      ) : null}
      {tab === "resident" && (
        <div className="cron-form cron-form-grid">
          <h3 className="cron-wide">常驻会话轮换</h3>
          <label className="cron-checkbox cron-wide">
            <input
              type="checkbox"
              checked={rotation.enabled}
              onChange={(event) =>
                updateRotation({ enabled: event.target.checked })
              }
            />
            启用常驻会话自动轮换
          </label>
          <p className="cron-wide">
            只有全局开关和任务开关同时开启时才会自动轮换。关闭全局开关后所有任务暂停轮换，每个任务自己的开关仍会保留，恢复全局后继续生效。
          </p>
          <p className="cron-wide">
            宿主约每 600 秒检查一次，默认会话文件达到 200 MB 后，会等待当前任务安全交接再轮换；也可设置时长阈值，达到任一阈值即可触发。
          </p>
          <label>
            单会话轮换阈值（MB）
            <input
              type="number"
              min="1"
              max="102400"
              step="1"
              value={rotation.maxSizeMB}
              onChange={(event) =>
                updateRotation({ maxSizeMB: Number(event.target.value) })
              }
            />
            <small>达到此大小后等待安全交接再轮换，范围 1–102400 MB。</small>
          </label>
          <label>
            轮换时长阈值（小时）
            <input
              type="number"
              min="0"
              max="8760"
              step="1"
              value={rotation.maxAgeHours}
              onChange={(event) =>
                updateRotation({ maxAgeHours: Number(event.target.value) })
              }
            />
            <small><strong>0 = 不限时长</strong>；设置 1–8760 小时可启用时长阈值。</small>
          </label>
          <label>
            轮换历史保留（天）
            <input
              type="number"
              min="1"
              max="3650"
              step="1"
              value={rotation.historyDays}
              onChange={(event) =>
                updateRotation({ historyDays: Number(event.target.value) })
              }
            />
            <small>范围 1–3650 天。</small>
          </label>
          <label>
            轮换历史容量上限（MB）
            <input
              type="number"
              min="1"
              max="1048576"
              step="1"
              value={rotation.historyMaxMB}
              onChange={(event) =>
                updateRotation({ historyMaxMB: Number(event.target.value) })
              }
            />
            <small>范围 1–1048576 MB。</small>
          </label>
          <label>
            独立记忆上限（KB）
            <input
              type="number"
              min="1"
              max="128"
              step="1"
              value={rotation.memoryKB}
              onChange={(event) =>
                updateRotation({ memoryKB: Number(event.target.value) })
              }
            />
            <small>轮换时写入的独立记忆上限，范围 1–128 KB。</small>
          </label>
          <p className="cron-wide cron-rotation-warning">
            当前会话受保护。轮换后，旧会话（包括第一代原会话和已有退役记录）会按每个任务的保留天数和容量上限自动清理，删除后永久不可恢复。已复用、仍有活动或队列、被其他任务绑定等受保护的会话会跳过。缩短保留天数或降低容量上限也会影响已有历史。
          </p>
        </div>
      )}
      {tab === "runtime" && (
        <div className="cron-form cron-form-grid">
          <label>
            默认时区
            <select
              value={draft.timezone}
              onChange={(event) =>
                setDraft({ ...draft, timezone: event.target.value })
              }
            >
              {draft.timezone &&
                !COMMON_TIMEZONES.some((zone) => zone.value === draft.timezone) && (
                  <option value={draft.timezone}>
                    {draft.timezone}（当前已保存）
                  </option>
                )}
              {COMMON_TIMEZONES.map((zone) => (
                <option key={zone.value} value={zone.value}>
                  {zone.label}
                </option>
              ))}
            </select>
          </label>
          <label>
            默认执行超时（秒，0 为不限）
            <input
              type="number"
              min="0"
              value={draft.timeoutSeconds}
              onChange={(event) =>
                setDraft({
                  ...draft,
                  timeoutSeconds: Number(event.target.value),
                })
              }
            />
          </label>
          <label>
            全局最大并发数
            <input
              type="number"
              min="1"
              max="100"
              value={draft.maxConcurrentRuns}
              onChange={(event) =>
                setDraft({
                  ...draft,
                  maxConcurrentRuns: Number(event.target.value),
                })
              }
            />
          </label>
          <label>
            日志保留天数
            <input
              type="number"
              min="0"
              value={draft.retentionDays}
              onChange={(event) =>
                setDraft({
                  ...draft,
                  retentionDays: Number(event.target.value),
                })
              }
            />
            <small>默认 30 天，0 表示永久保留。</small>
          </label>
          <p className="cron-wide">
            运行历史、stdout、stderr
            和原始事件从运行结束起计算。正在运行的日志不清理，最近一次结果摘要仍保留。缩短天数会影响已有数据，已清理日志不可恢复。
          </p>
          <p className="cron-wide">
            重启恢复已装载任务；停机期间的时间点直接跳过。
          </p>
          <p className="cron-wide">
            默认时区和超时用于下次装载；并发上限、日志保留及告警设置保存后生效。
          </p>
        </div>
      )}
      {tab === "environment" && (
        <div className="cron-form cron-env-form">
          <h3>所有项目共用</h3>
          <p className="cron-env-intro">
            这些变量会附加到所有项目的脚本任务和提示词任务（包括脚本调用的
            AGENT_EXEC）。任务 <code>env</code> 中的同名变量优先；宿主已有变量被这里的值覆盖。
          </p>
          <div className="cron-env-rows">
            {envRows.map((row, index) => (
              <div className="cron-env-row" key={row.id}>
                <label>
                  变量名
                  <input
                    className="cron-env-name"
                    value={row.name}
                    disabled={busy}
                    spellCheck={false}
                    autoComplete="off"
                    placeholder="例如 DATABASE_URL"
                    onChange={(event) =>
                      updateEnvRow(row.id, { name: event.target.value })
                    }
                  />
                </label>
                <label>
                  变量值
                  <textarea
                    className="cron-env-value"
                    value={row.value}
                    disabled={busy}
                    rows={2}
                    spellCheck={false}
                    placeholder="支持多行"
                    onChange={(event) =>
                      updateEnvRow(row.id, { value: event.target.value })
                    }
                  />
                </label>
                <button
                  type="button"
                  className="cron-danger cron-env-remove"
                  aria-label={"删除变量 " + (row.name || index + 1)}
                  disabled={busy}
                  onClick={() =>
                    setEnvRows((rows) =>
                      rows.filter((item) => item.id !== row.id),
                    )
                  }
                >
                  删除
                </button>
              </div>
            ))}
            {!envRows.length && (
              <p className="cron-muted">尚未配置额外环境变量。</p>
            )}
          </div>
          <button
            type="button"
            disabled={busy}
            onClick={() => setEnvRows((rows) => [...rows, envRow()])}
          >
            添加变量
          </button>
          <p>
            保存后下一次执行直接生效，正在运行的任务保持启动时的环境。变量名只能包含字母、数字与下划线且不能以数字开头；
            AGENT_EXEC、CLOUDCLI_HOST_ROOT、CLOUDCLI_PROJECTS_FILE 及
            CLOUDCLI_PLUGIN_、CLOUDCLI_SCHEDULER_ 前缀为调度器保留。所有项目脚本与提示词共用此配置，任务
            <code>env</code> 可覆盖同名变量。
          </p>
        </div>
      )}
      <footer className="cron-settings-footer">
        {tab === "alerts" && (
          <button disabled={busy} onClick={() => void save(true)}>
            保存并发送测试告警
          </button>
        )}
        <button
          className="cron-primary"
          disabled={busy}
          onClick={() => void save(false)}
        >
          {busy ? "处理中…" : "保存设置"}
        </button>
      </footer>
    </>
  );
}

/** Returns the first invalid resident-rotation value in user-facing language. */
function rotationSettingsError(
  value: ResidentRotationSettings,
): string | null {
  const limits: Array<[number, string, number, number]> = [
    [value.maxSizeMB, "单会话轮换阈值（MB）", 1, 102400],
    [value.maxAgeHours, "轮换时长阈值（小时）", 0, 8760],
    [value.historyDays, "轮换历史保留（天）", 1, 3650],
    [value.historyMaxMB, "轮换历史容量上限（MB）", 1, 1048576],
    [value.memoryKB, "独立记忆上限（KB）", 1, 128],
  ];
  for (const [current, label, min, max] of limits) {
    if (!Number.isInteger(current) || current < min || current > max)
      return label + "必须是 " + min + " 到 " + max + " 之间的整数";
  }
  return null;
}

/** CloudCLI loads this module through the standard plugin mount contract. */
export function mount(container: HTMLElement, host: SchedulerHost): void {
  const root = createRoot(container);
  roots.set(container, root);
  root.render(<Scheduler host={host} />);
}
/** Plugin host invokes this when changing tabs, disabling, or unloading the plugin. */
export function unmount(container: HTMLElement): void {
  roots.get(container)?.unmount();
  roots.delete(container);
}
