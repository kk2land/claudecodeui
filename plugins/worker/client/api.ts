import type {
  AgyModelCatalog,
  AgyQuotaSnapshot,
  PiModelCatalog,
  WorkerConversationMessage,
  WorkerHostCatalogCapabilities,
  WorkerLogPage,
  WorkerLogStream,
  WorkerNotificationRetryInput,
  WorkerProjectCatalog,
  WorkerRecoverInput,
  WorkerRecord,
  WorkerRun,
  WorkerRunInput,
  WorkerSettings,
  WorkerSettingsInput,
  WorkerCancelInput,
  WorkerStateQuery,
  WorkerSharedProcessSnapshot,
  WorkerSharedProcessStopInput,
  WorkerSharedProcessStopResult,
  WorkerTaskDetail,
  WorkerTaskSummary,
} from "../shared/contracts.js";
import type {
  WorkerHistoryKind,
  WorkerHistoryPage,
  WorkerOverviewSnapshot,
} from "./overview.js";

/** Host context handed to every plugin tab by `PluginTabContent`. */
export type WorkerPluginContext = {
  theme: "light" | "dark";
  project: { name: string; path: string } | null;
  session: { id: string; title: string } | null;
};

/**
 * Handle of a conversation view rendered by the host: `update` replaces the rendered rows and
 * `dispose` releases the host view when its tab, run, or worker goes away. Scrolling and
 * "follow latest" behavior belong to the host view, never to the plugin.
 */
export type WorkerConversationOutput = {
  update(messages: WorkerConversationMessage[]): void;
  dispose(): void;
};

/**
 * Optional authenticated host conversation capability. A host that does not implement it (an
 * older CloudCLI) leaves the plugin on its basic readable fallback; the plugin never simulates
 * the capability and never imports a markdown renderer of its own.
 */
export type WorkerHostConversationCapabilities = {
  mountConversationOutput?(
    container: HTMLElement,
    options: { provider: string; messages: WorkerConversationMessage[] },
  ): WorkerConversationOutput;
};

/**
 * Authenticated host surface. The plugin only calls its own protected REST routes through this
 * bridge; it never receives the host UI token, the MCP token, or any other credential.
 */
export type WorkerHost = WorkerHostCatalogCapabilities &
  WorkerHostConversationCapabilities & {
    context: WorkerPluginContext;
    onContextChange(
      callback: (context: WorkerPluginContext) => void,
    ): () => void;
    rpc(method: string, path: string, body?: unknown): Promise<unknown>;
  };

/** One worker plus its run history, as returned by `GET /workers/:workerId`. */
export type WorkerDetail = {
  worker: WorkerRecord;
  runs: WorkerRun[];
};

function statePath(query: WorkerStateQuery, view: "overview"): string {
  const params = new URLSearchParams({ view });
  if (query.projectId) params.set("projectId", query.projectId);
  if (query.parentSessionId)
    params.set("parentSessionId", query.parentSessionId);
  return "/state?" + params.toString();
}

function historyPath(
  kind: WorkerHistoryKind,
  cursor: string | null,
  query: WorkerStateQuery,
): string {
  const params = new URLSearchParams({ kind });
  if (cursor) params.set("cursor", cursor);
  if (query.projectId) params.set("projectId", query.projectId);
  if (query.parentSessionId)
    params.set("parentSessionId", query.parentSessionId);
  return "/history?" + params.toString();
}

/**
 * Fixed client endpoints. Paths and payloads mirror the plugin's REST contract exactly so the
 * UI cannot drift into a plugin-private shape.
 */
export type WorkerApi = ReturnType<typeof workerApi>;

export function workerApi(host: WorkerHost) {
  const request = <T>(method: string, path: string, body?: unknown) =>
    host.rpc(method, path, body) as Promise<T>;
  return {
    overview: (query: WorkerStateQuery) =>
      request<WorkerOverviewSnapshot>("GET", statePath(query, "overview")),
    history: <T>(
      kind: WorkerHistoryKind,
      cursor: string | null,
      query: WorkerStateQuery,
    ) =>
      request<WorkerHistoryPage<T>>(
        "GET",
        historyPath(kind, cursor, query),
      ),
    task: (task: Pick<WorkerTaskSummary, "projectId" | "parentSessionId" | "taskId">) => {
      // An all/project view may contain the same taskId in several parent sessions.
      const params = new URLSearchParams();
      if (task.projectId) params.set("projectId", task.projectId);
      if (task.parentSessionId) params.set("parentSessionId", task.parentSessionId);
      return request<WorkerTaskDetail>(
        "GET",
        "/tasks/" + encodeURIComponent(task.taskId) + "?" + params.toString(),
      );
    },
    worker: (workerId: string) =>
      request<WorkerDetail>(
        "GET",
        "/workers/" + encodeURIComponent(workerId),
      ),
    logs: (
      workerId: string,
      runId: string | null,
      stream: WorkerLogStream,
      cursor: string | null,
      options: { limit?: number; tail?: boolean; before?: string } = {},
    ) => {
      const params = new URLSearchParams({
        stream,
        limit: String(options.limit ?? 64 * 1024),
      });
      if (runId) params.set("runId", runId);
      if (cursor) params.set("cursor", cursor);
      if (options.before) params.set("before", options.before);
      if (options.tail) params.set("tail", "true");
      return request<WorkerLogPage>(
        "GET",
        "/workers/" +
          encodeURIComponent(workerId) +
          "/logs?" +
          params.toString(),
      );
    },
    /**
     * The prompt this run was launched with. Null means the server kept no record; callers must
     * not fall back to `taskName` or the current configuration.
     */
    input: (workerId: string, runId: string | null) => {
      const suffix = runId ? "?runId=" + encodeURIComponent(runId) : "";
      return request<WorkerRunInput>(
        "GET",
        "/workers/" + encodeURIComponent(workerId) + "/input" + suffix,
      );
    },
    cancel: (input: WorkerCancelInput) =>
      request<{ workerIds?: string[] }>("POST", "/cancel", input),
    /** Pi model directory served by this plugin; the host catalog has no Pi entry. */
    piCatalog: () => request<PiModelCatalog>("GET", "/catalog/pi"),
    /** Real `agy models` directory from the Worker environment, read on demand. */
    agyCatalog: () => request<AgyModelCatalog>("GET", "/catalog/agy"),
    /** Latest cached AGY account remaining quota from the Worker service. */
    agyQuota: () => request<AgyQuotaSnapshot>("GET", "/quota/agy"),
    /** Immediately triggers `agy -p /usage --output-format json` and returns updated quota. */
    refreshAgyQuota: () =>
      request<AgyQuotaSnapshot>("POST", "/quota/agy/refresh"),
    /** Current native PIDs of the two fixed shared engines; never starts one. */
    processes: () => request<WorkerSharedProcessSnapshot>("GET", "/processes"),
    /** Stops one shared engine by its expected native PID; requires confirmed group exit. */
    stopProcess: (input: WorkerSharedProcessStopInput) =>
      request<WorkerSharedProcessStopResult>("POST", "/processes/stop", input),
    /** Host-published project catalog for the Worker project blacklist. */
    projects: () => request<WorkerProjectCatalog>("GET", "/projects"),
    saveSettings: (input: WorkerSettingsInput) =>
      request<WorkerSettings>("PUT", "/settings", input),
    recover: (input: WorkerRecoverInput) =>
      request<unknown>("POST", "/recover", input),
    cleanup: (workerId: string) =>
      request<unknown>("POST", "/cleanup", { workerId }),
    retryNotifications: (input: WorkerNotificationRetryInput) =>
      request<{ retried: number }>("POST", "/notifications/retry", input),
  };
}
