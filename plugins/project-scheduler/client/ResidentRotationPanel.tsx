import React, { useEffect, useState } from "react";
import { RefreshCw, X } from "lucide-react";

import type { schedulerApi, SchedulerHost } from "./api.js";
import type { ResidentRotationDetail } from "../shared/contracts.js";

type RotationApi = Pick<ReturnType<typeof schedulerApi>, "residentRotation">;

type ResidentRotationPanelProps = {
  api: RotationApi;
  host: SchedulerHost;
  taskId: string;
  onClose: () => void;
};

function formatTime(value: string): string {
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime())
    ? value
    : parsed.toLocaleString("zh-CN", { hour12: false });
}

function formatBytes(value: number): string {
  if (!Number.isFinite(value) || value < 0) return "—";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let size = value;
  let unit = 0;
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024;
    unit += 1;
  }
  return (unit === 0 ? String(size) : size.toFixed(size >= 10 ? 1 : 2)) + " " + units[unit];
}

/**
 * On-demand independent memory and rotation history for one resident task. The panel is mounted
 * only when the user opens it, so no history request is made for collapsed rows.
 */
export function ResidentRotationPanel({
  api,
  host,
  taskId,
  onClose,
}: ResidentRotationPanelProps) {
  // The detail is fetched only while this panel is open; a null value means the first load has
  // not produced a response yet.
  const [detail, setDetail] = useState<ResidentRotationDetail | null>(null);
  // Starts true for the first load; refresh and retry set it before requesting again.
  const [loading, setLoading] = useState(true);
  // Last read failure, shown with a retry action instead of an empty history.
  const [error, setError] = useState<string | null>(null);
  // Incrementing this value re-runs the effect for refresh and retry.
  const [reload, setReload] = useState(0);
  const canOpenSession = typeof host.openSession === "function";

  useEffect(() => {
    let active = true;
    api
      .residentRotation(taskId)
      .then((value) => {
        if (!active) return;
        setDetail(value);
      })
      .catch((reason: unknown) => {
        if (active) setError(reason instanceof Error ? reason.message : String(reason));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [api, reload, taskId]);

  const refresh = () => {
    setLoading(true);
    setError(null);
    setReload((value) => value + 1);
  };

  return (
    <div className="cron-rotation-panel" aria-label={`记忆与历史 ${taskId}`}>
      <header className="cron-rotation-head">
        <div>
          <strong>独立记忆与轮换历史</strong>
          <small className="cron-resident-note">
            历史最新在前；这里只读展示，不会修改原会话。
          </small>
        </div>
        <div className="cron-rotation-actions">
          <button
            type="button"
            aria-label="刷新记忆与历史"
            title="刷新记忆与历史"
            disabled={loading}
            onClick={refresh}
          >
            <RefreshCw size={14} />
          </button>
          <button
            type="button"
            aria-label="关闭记忆与历史"
            title="关闭记忆与历史"
            onClick={onClose}
          >
            <X size={14} />
          </button>
        </div>
      </header>

      {error ? (
        <p className="cron-resident-error" role="alert">
          {error}
          <button type="button" onClick={refresh}>
            重试
          </button>
        </p>
      ) : loading && !detail ? (
        <p className="cron-resident-note">正在读取独立记忆与轮换历史…</p>
      ) : detail ? (
        <>
          <section aria-label="独立记忆">
            <h4>独立记忆</h4>
            <pre className="cron-resident-memory">
              {detail.memory.trim() ? detail.memory : "尚无独立记忆。"}
            </pre>
          </section>
          <section aria-label="轮换历史">
            <h4>轮换历史</h4>
            {!canOpenSession && (
              <p className="cron-resident-note" role="status">
                当前宿主不提供打开会话能力：历史仍可查看，但不能直接打开。
              </p>
            )}
            <div className="cron-rotation-scroll">
              <table className="cron-rotation-table">
                <thead>
                  <tr>
                    <th scope="col">轮换时间</th>
                    <th scope="col">会话 ID</th>
                    <th scope="col">大小</th>
                    <th scope="col">类型</th>
                    <th scope="col">操作</th>
                  </tr>
                </thead>
                <tbody>
                  {detail.history.length === 0 ? (
                    <tr>
                      <td colSpan={5}>尚无轮换历史。</td>
                    </tr>
                  ) : (
                    detail.history.map((entry) => (
                      <tr key={`${entry.sessionId}:${entry.rotatedAt}`} data-rotation-history-row>
                        <td>
                          <time dateTime={entry.rotatedAt}>{formatTime(entry.rotatedAt)}</time>
                        </td>
                        <td className="cron-rotation-session">
                          <code>{entry.sessionId}</code>
                        </td>
                        <td>{formatBytes(entry.sizeBytes)}</td>
                        <td>{entry.original ? "原会话" : "轮换会话"}</td>
                        <td>
                          <button
                            type="button"
                            disabled={!canOpenSession}
                            title={
                              canOpenSession
                                ? entry.original
                                  ? "打开原会话聊天"
                                  : "打开轮换会话聊天"
                                : "当前宿主不提供打开会话能力"
                            }
                            onClick={() => host.openSession?.(entry.sessionId)}
                          >
                            {entry.original ? "打开原会话" : "打开会话"}
                          </button>
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </section>
        </>
      ) : null}
    </div>
  );
}
