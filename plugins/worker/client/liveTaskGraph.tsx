import React, { useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { ChevronRight, CircleCheck, CircleX, Clock3, LoaderCircle } from "lucide-react";
import type {
  WorkerRecord,
  WorkerStatus,
  WorkerTaskGraphItem,
  WorkerTaskSummary,
  WorkerType,
} from "../shared/contracts.js";
import { STATUS_LABELS, TYPE_LABELS, elapsedSeconds, shortId } from "./format.js";
import { layoutLiveTasks, type LiveTaskLayoutMode } from "./liveTaskGraphLayout.js";
import { displayTaskName, isActiveWorker } from "./overview.js";
import { taskStatus as ledgerTaskStatus } from "./taskPanel.js";
import styles from "./liveTaskGraph.css";

export type LiveTaskTarget =
  | { kind: "task"; task: WorkerTaskSummary }
  | { kind: "worker"; workerId: string; runId: string | null };

type Tone = "active" | "ok" | "warn" | "bad" | "muted";
type Status = { label: string; tone: Tone; icon: "clock" | "check" | "running" | "error" | null };
type Node = {
  key: string;
  id: string;
  name: string;
  engine: WorkerType | null;
  status: Status;
  dependsOn: string[];
  startedAt: string | null;
  finishedAt: string | null;
  target: LiveTaskTarget;
};
type Group = {
  projectId: string;
  parentSessionId: string;
  plans: Set<string>;
  nodes: Node[];
};

const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const scopeKey = (projectId: string, parentSessionId: string) =>
  JSON.stringify([projectId, parentSessionId]);
const taskKey = (projectId: string, parentSessionId: string, taskId: string) =>
  JSON.stringify(["task", projectId, parentSessionId, taskId]);
const runKey = (projectId: string, parentSessionId: string, workerId: string, runId: string) =>
  JSON.stringify([projectId, parentSessionId, workerId, runId]);

const RUN_TONE: Record<WorkerStatus, Tone> = {
  queued: "active",
  starting: "active",
  running: "active",
  stopping: "warn",
  completed: "ok",
  failed: "bad",
  cancelled: "muted",
  interrupted: "bad",
  unknown: "warn",
};

function runStatus(status: WorkerStatus): Status {
  return {
    label: STATUS_LABELS[status],
    tone: RUN_TONE[status],
    icon: status === "running" || status === "starting" ? "running"
      : status === "completed" ? "check"
        : status === "failed" || status === "interrupted" ? "error"
          : status === "queued" || status === "stopping" ? "clock" : null,
  };
}

function taskStatus(task: WorkerTaskGraphItem, actualStatus: WorkerStatus | null): Status {
  switch (task.status) {
    case "waiting": return { label: "等待依赖", tone: "warn", icon: "clock" };
    case "ready": return { label: "待执行", tone: "muted", icon: "clock" };
    case "running": return actualStatus ? runStatus(actualStatus)
      : { label: "已派发", tone: "active", icon: null };
    case "review": return { label: ledgerTaskStatus(task).label, tone: "warn", icon: "clock" };
    case "accepted": return { label: "已验收", tone: "ok", icon: "check" };
    case "abandoned": return { label: ledgerTaskStatus(task).label, tone: "muted", icon: null };
  }
}

function StatusPill({ status }: { status: Status }) {
  const Icon = status.icon === "check" ? CircleCheck
    : status.icon === "running" ? LoaderCircle
      : status.icon === "error" ? CircleX
        : status.icon === "clock" ? Clock3 : null;
  return (
    <span className={"worker-badge worker-" + status.tone + (status.label.length > 6 ? " worker-task-graph-status-long" : "")}>
      {Icon ? <Icon size={13} aria-hidden="true" className={status.icon === "running" ? "worker-task-graph-spin" : undefined} /> : null}
      {status.label}
    </span>
  );
}

/** Assemble the ledger and any real runs that have no matching ledger association. */
function graphData(
  tasks: WorkerTaskGraphItem[],
  workers: WorkerRecord[],
  mode: LiveTaskLayoutMode,
  measuredHeights: ReadonlyMap<string, number>,
) {
  const groups = new Map<string, Group>();
  const runs = new Map<string, WorkerRecord>();
  const runStatuses = new Map<string, WorkerStatus>();
  const attachedRuns = new Set<string>();
  const groupFor = (projectId: string, parentSessionId: string) => {
    const key = scopeKey(projectId, parentSessionId);
    let group = groups.get(key);
    if (!group) {
      group = { projectId, parentSessionId, plans: new Set(), nodes: [] };
      groups.set(key, group);
    }
    return group;
  };

  for (const worker of workers) {
    if (!worker.latestRun) continue;
    const key = runKey(worker.projectId, worker.parentSessionId, worker.id, worker.latestRun.id);
    runs.set(key, worker);
  }

  for (const task of tasks) {
    const key = task.workerId && task.runId
      ? runKey(task.projectId, task.parentSessionId, task.workerId, task.runId) : null;
    const worker = key ? runs.get(key) : undefined;
    if (key) {
      attachedRuns.add(key);
      if (task.runStatus) runStatuses.set(key, task.runStatus);
    }
    const confirmedRun = key && (task.runStatus !== null || worker);
    const group = groupFor(task.projectId, task.parentSessionId);
    group.plans.add(task.planId);
    group.nodes.push({
      key: taskKey(task.projectId, task.parentSessionId, task.taskId),
      id: task.taskId,
      name: task.taskName,
      engine: task.engine ?? worker?.type ?? null,
      status: taskStatus(task, worker?.latestRun?.status ?? task.runStatus),
      dependsOn: task.dependsOn,
      startedAt: confirmedRun ? task.startedAt ?? worker?.latestRun?.startedAt ?? null : null,
      finishedAt: confirmedRun ? task.finishedAt ?? worker?.latestRun?.finishedAt ?? null : null,
      target: { kind: "task", task },
    });
  }

  for (const [key, worker] of runs) {
    const run = worker.latestRun!;
    runStatuses.set(key, run.status);
    if (attachedRuns.has(key) || !isActiveWorker(worker)) continue;
    groupFor(worker.projectId, worker.parentSessionId).nodes.push({
      key: JSON.stringify(["worker", worker.projectId, worker.parentSessionId, worker.id, run.id]),
      id: worker.id,
      name: displayTaskName(worker, run),
      engine: worker.type,
      status: runStatus(run.status),
      dependsOn: [],
      startedAt: run.startedAt,
      finishedAt: run.finishedAt,
      target: { kind: "worker", workerId: worker.id, runId: run.id },
    });
  }

  const orderedGroups = [...groups.values()].sort((a, b) =>
    compare(a.projectId, b.projectId) || compare(a.parentSessionId, b.parentSessionId));
  const layouts = orderedGroups.map((group) => {
    const nodesByKey = new Map(group.nodes.map((node) => [node.key, node]));
    const names = new Set<string>();
    const repeatedNames = new Set<string>();
    for (const node of group.nodes) {
      if (names.has(node.name)) repeatedNames.add(node.name);
      names.add(node.name);
    }
    const layout = layoutLiveTasks(group.nodes.map((node) => ({
      key: node.key,
      dependsOn: node.dependsOn.map((id) => taskKey(group.projectId, group.parentSessionId, id)),
    })), mode, measuredHeights);
    return { group, layout, nodesByKey, repeatedNames };
  });
  const running = [...runStatuses.values()].filter((status) => status === "running").length;
  return { layouts, running };
}

export function LiveTaskGraph({ tasks, workers, now, onOpen, currentProject }: {
  tasks: WorkerTaskGraphItem[];
  workers: WorkerRecord[];
  now: number;
  onOpen: (target: LiveTaskTarget) => void;
  currentProject?: { name: string; path: string } | null;
}) {
  const graphContainer = useRef<HTMLDivElement>(null);
  const graphHeading = useRef<HTMLElement>(null);
  // The graph can be narrow even on a wide screen when its containing panel is resized.
  const [mode, setMode] = useState<LiveTaskLayoutMode>("horizontal");
  // Real card heights drive vertical routing and are retained while the graph is hidden.
  const [measuredHeights, setMeasuredHeights] = useState<ReadonlyMap<string, number>>(() => new Map());
  const { layouts, running } = useMemo(
    () => graphData(tasks, workers, mode, measuredHeights),
    [tasks, workers, mode, measuredHeights],
  );
  const vertical = mode !== "horizontal";
  useLayoutEffect(() => {
    const container = graphContainer.current!;
    const cards = [...container.querySelectorAll<HTMLElement>(".worker-task-graph-node")];
    let lastHeights: ReadonlyMap<string, number> | null = null;
    const sameHeights = (previous: ReadonlyMap<string, number> | null, next: ReadonlyMap<string, number>) =>
      previous?.size === next.size && [...next].every(([key, height]) => previous.get(key) === height);
    const syncLayout = (fromObserver: boolean) => {
      const width = container.clientWidth;
      if (!width) return;
      // A normal 320px phone leaves about 268px for the stage; much narrower stages
      // need one full-width card per row.
      const next: LiveTaskLayoutMode = width > 640 ? "horizontal"
        : width <= 260 ? "vertical-single" : "vertical";
      if (next !== mode) {
        if (fromObserver) flushSync(() => setMode(next));
        else setMode(next);
      } else if (next !== "horizontal") {
        const heights = new Map<string, number>();
        for (const card of cards) {
          const box = card.getBoundingClientRect();
          if (!box.width) return;
          heights.set(card.dataset.graphKey!, box.height);
        }
        if (sameHeights(lastHeights, heights)) return;
        lastHeights = heights;
        const update = () => setMeasuredHeights((previous) => sameHeights(previous, heights) ? previous : heights);
        if (fromObserver) flushSync(update);
        else update();
      }
    };
    syncLayout(false);
    const observer = new ResizeObserver(() => syncLayout(true));
    // Subscribe on the next frame so a mode change inside an observer delivery does not re-observe
    // the same elements during that delivery. The synchronous measurement above runs before paint.
    const frame = requestAnimationFrame(() => {
      // The heading shares the canvas width without changing height when the graph is rerouted.
      observer.observe(graphHeading.current!);
      for (const card of cards) observer.observe(card);
    });
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
    };
  }, [tasks, workers, mode]);
  const markerId = "worker-task-arrow-" + useId().replace(/:/g, "");
  const multipleScopes = layouts.length > 1;
  const projectName = (projectId: string) => currentProject?.name === projectId
    ? currentProject.path.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || projectId
    : projectId;

  return (
    <div className={"worker-task-graph-view" + (vertical ? " worker-task-graph-view-vertical" : "")}>
      <style>{styles}</style>
      <section className="worker-task-graph-section" aria-label="运行中的任务">
        <header className="worker-task-graph-heading" ref={graphHeading}>
          <h3>运行中的任务</h3>
          <span className="worker-task-graph-count"><i aria-hidden="true" />{running} 项运行中</span>
        </header>
        <div ref={graphContainer}>
          {layouts.length ? layouts.map(({ group, layout, nodesByKey, repeatedNames }, index) => {
            const heading = [projectName(group.projectId), ...[...group.plans].sort(compare)].join(" · ");
            const arrow = markerId + "-" + index;
            return (
              <div className="worker-task-graph-canvas" key={scopeKey(group.projectId, group.parentSessionId)}>
                <div className="worker-task-graph-project" title={heading + " · 项目 " + group.projectId + " · 会话 " + group.parentSessionId}>
                  <span className="worker-task-graph-project-name">{heading}</span>
                  {multipleScopes ? <span className="worker-task-graph-project-session" title={group.parentSessionId}>会话 {shortId(group.parentSessionId, 6)}</span> : null}
                </div>
                <div className="worker-task-graph-scroll">
                  <div
                    className={"worker-task-graph-stage" + (vertical ? " worker-task-graph-stage-vertical" : "")}
                    style={vertical
                      ? { height: layout.height }
                      : { minWidth: layout.width, maxWidth: layout.width * 1.7, height: layout.height }}
                  >
                    <svg className="worker-task-graph-edges" width="100%" height={layout.height} viewBox={`0 0 ${layout.width} ${layout.height}`} preserveAspectRatio="none" aria-hidden="true" focusable="false">
                      <defs>
                        <marker id={arrow} viewBox="0 0 8 8" refX="8" refY="4" markerWidth="7" markerHeight="7" orient="auto">
                          <path d="M 0 0 L 8 4 L 0 8 Z" />
                        </marker>
                      </defs>
                      {layout.edges.map((edge) => (
                        <path key={JSON.stringify([edge.from, edge.to])} d={edge.path} markerEnd={`url(#${arrow})`} />
                      ))}
                    </svg>
                    {layout.nodes.map(({ key, x, y, width, height }) => {
                      const node = nodesByKey.get(key)!;
                      const repeated = repeatedNames.has(node.name);
                      const engine = node.engine ? TYPE_LABELS[node.engine]
                        : node.target.kind === "task" && !node.target.task.workerId ? "待分配" : "—";
                      return (
                        <button
                          type="button"
                          className="worker-task-graph-node"
                          style={{ left: `${x / layout.width * 100}%`, top: y, width: `${width / layout.width * 100}%`, ...(vertical ? {} : { height }) }}
                          key={key}
                          data-graph-key={key}
                          aria-label={"查看任务 " + node.name + (multipleScopes ? " · 项目 " + group.projectId + " · 会话 " + group.parentSessionId : "")}
                          aria-description={"任务编号 " + node.id + " · 执行引擎 " + engine}
                          title={node.name + (multipleScopes ? " · 项目 " + group.projectId + " · 会话 " + group.parentSessionId : "")}
                          onClick={() => onOpen(node.target)}
                        >
                          <span className="worker-task-graph-node-title">{node.name}</span>
                          <StatusPill status={node.status} />
                          <span className={"worker-task-graph-node-meta" + (repeated ? " worker-task-graph-node-meta-repeated" : "")} title={node.id}>
                            <span className="worker-task-graph-node-id">
                              {vertical || repeated ? node.id : shortId(node.id)}
                            </span>
                            {vertical ? null : " · "}
                            <span className="worker-task-graph-node-engine" title={engine}>{engine}</span>
                          </span>
                          <ChevronRight className="worker-task-graph-node-chevron" size={17} aria-hidden="true" />
                        </button>
                      );
                    })}
                  </div>
                </div>
              </div>
            );
          }) : <div className="worker-task-graph-empty">暂无任务</div>}
        </div>
      </section>

      <section className="worker-task-graph-section" aria-label="任务列表">
        <header className="worker-task-graph-heading"><h3>任务列表</h3></header>
        <div className="worker-task-graph-table-scroll">
          <table className="worker-task-graph-table">
            <thead><tr><th scope="col">任务名称</th><th scope="col">状态</th><th scope="col">执行引擎</th><th scope="col">依赖</th><th scope="col">耗时</th></tr></thead>
            {layouts.map(({ group, layout, nodesByKey, repeatedNames }) => (
              <tbody key={scopeKey(group.projectId, group.parentSessionId)}>
                {multipleScopes ? (
                  <tr className="worker-task-graph-group-row">
                    <th colSpan={5} scope="rowgroup" title={"项目 " + group.projectId + " · 会话 " + group.parentSessionId}>
                      <span className="worker-task-graph-group-label">
                        <span title={projectName(group.projectId) + " · 项目 " + group.projectId}>{projectName(group.projectId)}</span>
                        <span title={group.parentSessionId}>会话 {shortId(group.parentSessionId, 6)}</span>
                      </span>
                    </th>
                  </tr>
                ) : null}
                {layout.nodes.map(({ key }) => {
                  const node = nodesByKey.get(key)!;
                  const seconds = elapsedSeconds(node.startedAt, node.finishedAt, now);
                  const duration = seconds === null ? "—" : [
                    ...(seconds >= 3600 ? [Math.floor(seconds / 3600)] : []),
                    String(Math.floor((seconds % 3600) / 60)).padStart(2, "0"),
                    String(seconds % 60).padStart(2, "0"),
                  ].join(":");
                  const dependencyText = node.dependsOn.join(", ") || "—";
                  const scope = multipleScopes ? " · 项目 " + group.projectId + " · 会话 " + group.parentSessionId : "";
                  return (
                    <tr key={key} onClick={() => onOpen(node.target)}>
                      <td>
                        <button type="button" className="worker-task-graph-row-name" aria-label={"查看任务 " + node.name + scope} aria-description={"任务编号 " + node.id} title={node.name + scope}>
                          <span className={"worker-task-graph-id" + (repeatedNames.has(node.name) ? " worker-task-graph-id-repeated" : "")} title={node.id}>
                            {repeatedNames.has(node.name) ? node.id : shortId(node.id)}
                          </span>
                          <span className="worker-task-graph-row-title">{node.name}</span>
                        </button>
                      </td>
                      <td><StatusPill status={node.status} /></td>
                      <td>{node.engine ? TYPE_LABELS[node.engine] : "—"}</td>
                      <td className="worker-task-graph-dependencies" title={dependencyText}>{dependencyText}</td>
                      <td><span className="worker-task-graph-duration">{duration}<ChevronRight size={16} aria-hidden="true" /></span></td>
                    </tr>
                  );
                })}
              </tbody>
            ))}
          </table>
          {!layouts.length ? <div className="worker-task-graph-empty">暂无任务</div> : null}
        </div>
      </section>
    </div>
  );
}
