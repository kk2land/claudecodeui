import assert from "node:assert/strict";
import test, { after } from "node:test";
import { createRequire } from "node:module";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import type {
  WorkerTaskAttempt,
  WorkerTaskDetail,
  WorkerTaskGraphItem,
  WorkerTaskSummary,
} from "../shared/contracts.js";

// jsdom ships no types in this repository; createRequire keeps this import type-free.
const require = createRequire(import.meta.url);
const { JSDOM } = require("jsdom") as {
  JSDOM: new (
    html?: string,
    options?: { url?: string },
  ) => { window: Window & typeof globalThis };
};

type WorkerHostModule = {
  mount(container: HTMLElement, host: unknown): void;
  unmount(container: HTMLElement): void;
};
type Mounted = {
  container: HTMLElement;
  calls: Array<{ method: string; path: string; body: unknown }>;
  listeners: Set<(context: unknown) => void>;
  views: ConversationViewRecord[];
  emit(context: unknown): void;
  unmount(): void;
  dom: { window: Window & typeof globalThis };
};

const pluginRoot = fileURLToPath(new URL("..", import.meta.url));
let bundlePromise: Promise<string> | null = null;
let tempDirectory: string | null = null;

/** Builds the real browser bundle once; tests never import the TSX source or CSS directly. */
function bundle(): Promise<string> {
  if (!bundlePromise) {
    bundlePromise = (async () => {
      tempDirectory = await mkdtemp(path.join(tmpdir(), "cloudcli-worker-ui-"));
      const outfile = path.join(tempDirectory, "client.js");
      await build({
        entryPoints: [path.join(pluginRoot, "client/index.tsx")],
        outfile,
        bundle: true,
        platform: "browser",
        target: "es2020",
        format: "esm",
        loader: { ".css": "text" },
        jsx: "automatic",
        define: { "process.env.NODE_ENV": '"production"' },
        logLevel: "silent",
      });
      return pathToFileURL(outfile).href;
    })();
  }
  return bundlePromise;
}

after(async () => {
  if (tempDirectory) await rm(tempDirectory, { recursive: true, force: true });
});

/**
 * jsdom has no layout and no `ResizeObserver`; the plugin's content-resize hook is provided by a
 * fake that a test flushes after it changes the simulated scroll metrics.
 */
class FakeResizeObserver {
  private static all = new Set<FakeResizeObserver>();
  constructor(private callback: () => void) {
    FakeResizeObserver.all.add(this);
  }
  observe() {}
  disconnect() {
    FakeResizeObserver.all.delete(this);
  }
  static flush() {
    for (const observer of [...FakeResizeObserver.all]) observer.callback();
  }
  static get count() {
    return FakeResizeObserver.all.size;
  }
}

/** Replaces scroll metrics so a test can act out layout changes jsdom cannot compute. */
function stubScrollMetrics(box: HTMLElement) {
  const metrics = { scrollTop: 0, scrollHeight: 0, clientHeight: 0 };
  for (const name of ["scrollHeight", "clientHeight"] as const)
    Object.defineProperty(box, name, {
      configurable: true,
      get: () => metrics[name],
    });
  Object.defineProperty(box, "scrollTop", {
    configurable: true,
    get: () => metrics.scrollTop,
    set: (next: number) => {
      metrics.scrollTop = Math.max(0, Math.min(next, Math.max(0, metrics.scrollHeight - metrics.clientHeight)));
    },
  });
  return metrics;
}

/** Installs browser globals React expects before the bundle is imported. */
function installDom() {
  const dom = new JSDOM(
    "<!doctype html><html><body><div id='host'></div></body></html>",
    { url: "http://localhost/" },
  );
  const globals = globalThis as Record<string, unknown>;
  globals.window = dom.window;
  globals.document = dom.window.document;
  Object.defineProperty(globalThis, "navigator", {
    value: dom.window.navigator,
    configurable: true,
  });
  for (const name of [
    "HTMLElement",
    "HTMLInputElement",
    "HTMLTextAreaElement",
    "HTMLSelectElement",
    "Node",
    "Event",
    "MouseEvent",
    "KeyboardEvent",
    "SubmitEvent",
    "getComputedStyle",
    "MutationObserver",
    "ResizeObserver",
    "requestAnimationFrame",
    "cancelAnimationFrame",
  ])
    globals[name] = (dom.window as unknown as Record<string, unknown>)[name];
  // jsdom provides no ResizeObserver; the fake lets a test flush the plugin's layout hook.
  globals.ResizeObserver = FakeResizeObserver;
  // The task pages place their restored scroll on the next animation frame. jsdom has no
  // requestAnimationFrame unless it is created with pretendToBeVisual, so give it the browser
  // timing the production code relies on instead of changing that code for the test.
  if (typeof globals.requestAnimationFrame !== "function") {
    globals.requestAnimationFrame = (callback: (time: number) => void) => {
      const handle = setTimeout(() => callback(Date.now()), 0);
      return handle as unknown as number;
    };
    globals.cancelAnimationFrame = (handle: number) =>
      clearTimeout(handle as unknown as ReturnType<typeof setTimeout>);
  }
  // jsdom implements scrollTop but not Element.scrollTo; the list/detail pages use scrollTo.
  const elementPrototype = dom.window.HTMLElement.prototype as unknown as {
    scrollTo?: (options?: ScrollToOptions) => void;
    scrollTop: number;
    scrollLeft: number;
  };
  if (typeof elementPrototype.scrollTo !== "function") {
    elementPrototype.scrollTo = function (options?: ScrollToOptions) {
      if (options && typeof options.top === "number") this.scrollTop = options.top;
      if (options && typeof options.left === "number") this.scrollLeft = options.left;
    };
  }
  globals.IS_REACT_ACT_ENVIRONMENT = true;
  return dom;
}

async function waitFor(
  check: () => boolean,
  label: string,
  timeout = 4000,
): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("等待超时：" + label);
}
const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
function textOf(node: Element | null | undefined): string {
  return (node?.textContent ?? "").replace(/\s+/g, " ");
}
function findButton(
  root: ParentNode,
  label: string,
): HTMLButtonElement | undefined {
  return [...root.querySelectorAll("button")].find((item) =>
    textOf(item).includes(label),
  );
}
function button(root: ParentNode, label: string): HTMLButtonElement {
  const found = findButton(root, label);
  assert.ok(found, "找不到按钮：" + label);
  return found;
}
function byLabel(root: ParentNode, label: string): HTMLElement | null {
  return root.querySelector<HTMLElement>('[aria-label="' + label + '"]');
}
async function typeInto(
  input: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement,
  value: string,
) {
  const setter = Object.getOwnPropertyDescriptor(
    Object.getPrototypeOf(input),
    "value",
  )!.set!;
  setter.call(input, value);
  const view = input.ownerDocument.defaultView as unknown as {
    Event: new (type: string, init?: { bubbles?: boolean }) => Event;
  };
  input.dispatchEvent(new view.Event("input", { bubbles: true }));
  input.dispatchEvent(new view.Event("change", { bubbles: true }));
  await delay(0);
}

type TestContext = {
  theme: "light" | "dark";
  project: { name: string; path: string } | null;
  session: { id: string; title: string } | null;
};
const DEFAULT_CONTEXT: TestContext = {
  theme: "light",
  project: { name: "project-a", path: "/tmp/project-a" },
  session: { id: "session-1", title: "主会话" },
};

type RunOverrides = Partial<Record<string, unknown>>;
function run(overrides: RunOverrides = {}) {
  return {
    id: "run-1",
    workerId: "worker-1",
    requestId: "request-1",
    status: "running",
    startedAt: new Date(Date.now() - 120_000).toISOString(),
    finishedAt: null,
    model: "deepseek-v4",
    provider: "deepseek",
    effort: "high",
    timeoutSeconds: null,
    home: "/tmp/home",
    sessionsRoot: "/tmp/home/sessions/dsh",
    nativeSessionId: "native-session-1",
    nativeSessionFile: "/tmp/home/sessions/dsh/native-session-1.jsonl",
    exitCode: null,
    finalText: null,
    error: null,
    usage: { inputTokens: 10, outputTokens: 20, totalTokens: null },
    progress: {
      steps: 3,
      phase: "working",
      currentTool: "bash",
      lastEventAt: new Date().toISOString(),
      softReminderSentAt: null,
      hardTimeoutAt: null,
    },
    ...overrides,
  };
}
const CONFIG_DEFAULTS = {
  AGY: {
    id: "agy-default",
    name: "Agy default",
    type: "agy",
    enabled: true,
    roles: [],
    concurrency: 3,
    hardTimeoutSeconds: 300,
    model: null,
    effort: null,
  },
  PI: {
    id: "pi-default",
    name: "Pi default",
    type: "pi",
    enabled: true,
    roles: [],
    concurrency: 3,
    hardTimeoutSeconds: 300,
    model: null,
    effort: null,
  },
  CODEX: {
    id: "codex-default",
    name: "Codex default",
    type: "codex",
    enabled: true,
    roles: [],
    concurrency: 3,
    hardTimeoutSeconds: 300,
    model: null,
    effort: null,
    codex: {
      modelProvider: null,
      env: { CODEX_PROXY_BYPASS: "1" },
      legacyExtraArgs: ["-c", "model_provider=magpie"],
    },
  },
};

function configDefaults() {
  return structuredClone([
    CONFIG_DEFAULTS.AGY,
    CONFIG_DEFAULTS.PI,
    CONFIG_DEFAULTS.CODEX,
  ]);
}

function geminidockConfig(overrides: Record<string, unknown> = {}) {
  return {
    id: "geminidock-default",
    name: "geminidock#1",
    type: "geminidock",
    enabled: true,
    roles: [],
    concurrency: 1,
    hardTimeoutSeconds: 300,
    model: null,
    effort: null,
    ...overrides,
  };
}

function worker(overrides: Record<string, unknown> = {}) {
  return {
    id: "worker-1",
    type: "dsh",
    configId: "dsh-default",
    configName: "DSH default",
    taskName: "任务一",
    ownerId: "owner-1",
    parentSessionId: "session-1",
    projectId: "project-a",
    projectPath: "/tmp/project-a",
    writePaths: ["plugins/worker/client/"],
    workspace: {
      mode: "existing",
      path: "/tmp/project-a",
      createdByPlugin: false,
    },
    cwd: "/tmp/project-a",
    createdAt: new Date().toISOString(),
    latestRun: run(),
    ...overrides,
  };
}
function snapshot(overrides: Record<string, unknown> = {}) {
  return {
    workers: [worker()],
    finished: { items: [], nextCursor: null },
    settings: {
      schemaVersion: 2,
      configs: configDefaults(),
      defaultConfigId: "agy-default",
      geminidockEnabled: false,
      concurrency: {
        dsh: 1,
        pi: 3,
        codex: 3,
        "codex-magpie": 1,
        agy: 3,
        geminidock: 1,
      },
      defaultWorkerType: "agy",
      enabled: {
        dsh: false,
        pi: true,
        codex: true,
        "codex-magpie": false,
        agy: true,
        geminidock: false,
      },
      roles: {
        dsh: [],
        pi: [],
        codex: [],
        "codex-magpie": [],
        agy: [],
        geminidock: [],
      },
      defaults: {
        dsh: { model: null, effort: null },
        pi: { model: null, effort: null },
        agy: { model: null, effort: null },
        codex: { model: null, effort: null },
        "codex-magpie": { model: null, effort: null },
        geminidock: { model: null, effort: null },
      },
      codex: {
        env: { CODEX_PROXY_BYPASS: "1" },
        extraArgs: ["-c", "model_provider=magpie"],
      },
      softReminderSeconds: 600,
      softReminderSteps: 20,
      hardTimeoutSeconds: null,
      retentionDays: 1,
      blockedProjectIds: [],
      acpIdleTimeoutSeconds: 300,
    },
    configUsage: {},
    agyCooldownUntil: null,
    agyCooldowns: [],
    agyQuota: AGY_QUOTA,
    notifications: { items: [], nextCursor: null },
    ...overrides,
  };
}
function counts(overrides: Record<string, number> = {}) {
  return {
    queued: 0,
    starting: 0,
    running: 0,
    stopping: 0,
    completed: 0,
    failed: 0,
    cancelled: 0,
    interrupted: 0,
    unknown: 0,
    ...overrides,
  };
}

type Mode = {
  context?: TestContext;
  state?: (path: string) => Promise<unknown> | unknown;
  /** `GET /history`; the default is an empty final page. */
  history?: (kind: string, path: string) => Promise<unknown> | unknown;
  task?: (taskId: string, path: string) => Promise<unknown> | unknown;
  /** `POST /notifications/retry`; the default queues nothing. */
  retry?: (body: unknown) => Promise<unknown> | unknown;
  detail?: (workerId: string) => unknown;
  logs?: (workerId: string, path: string) => unknown;
  input?: (workerId: string, path: string) => unknown;
  /** Installs the optional host conversation view capability. */
  conversation?: boolean;
  settings?: (body: unknown) => unknown;
  models?: (provider: "codex") => Promise<unknown>;
  codexProviders?: () => Promise<unknown>;
  codexProviderModels?: (modelProvider: string, source?: "gateway") => Promise<unknown>;
  piCatalog?: () => Promise<unknown>;
  agyCatalog?: () => Promise<unknown>;
  refreshAgyQuota?: () => Promise<unknown> | unknown;
  /** `GET /processes`; the default is both shared engines stopped. */
  processes?: () => Promise<unknown> | unknown;
  /** `POST /processes/stop`; only tests that click a stop button provide this. */
  stopProcess?: (body: unknown) => Promise<unknown> | unknown;
};

type ConversationViewRecord = {
  provider: string;
  messages: Array<Record<string, unknown>>;
  updates: Array<Array<Record<string, unknown>>>;
  disposed: boolean;
};

const CODEX_MODELS = {
  DEFAULT: "gpt-6-sol",
  OPTIONS: [
    {
      value: "gpt-6-sol",
      label: "GPT-6 Sol",
      effort: { default: "medium", values: [{ value: "low" }, { value: "high" }] },
    },
    { value: "gpt-6-mini", label: "GPT-6 Mini" },
  ],
};
const CODEX_DIRECTORY = {
  defaultProvider: "magpie",
  providers: [
    { id: "openai", name: "OpenAI" },
    { id: "magpie", name: "Magpie" },
  ],
  hasCustomProviders: true,
};
// Service catalogs deliberately differ from the host model metadata: metadata only labels ids.
const CODEX_SERVICE_MODELS: Record<string, string[]> = {
  magpie: ["magpie-1", "magpie-fast"],
  openai: ["gpt-6-sol", "gpt-6-mini"],
};
const PI_CATALOG = {
  models: [
    { provider: "anthropic", id: "claude-sonnet", reasoning: true },
    { provider: "openrouter", id: "claude-sonnet", reasoning: false },
  ],
  thinkingLevels: ["off", "low", "high"],
};
// The plugin's own `GET /catalog/agy` runs the local CLI; ids and labels are its real rows.
const AGY_CATALOG = {
  models: [
    { id: "gemini-3.8-flash-low", label: "Gemini 3.8 Flash (Low)" },
    { id: "gemini-3.8-flash-high", label: "Gemini 3.8 Flash (High)" },
    { id: "gemini-pro-orchestrator-neon", label: "Orchestrator (Neon)" },
  ],
};
const AGY_QUOTA = {
  status: "ready",
  groups: [
    {
      name: "Gemini Models",
      buckets: [
        {
          id: "gemini-weekly",
          window: "weekly",
          label: "Weekly Limit Remaining",
          remainingPercent: 92,
          resetAt: "2026-12-04T09:39:22Z",
        },
        {
          id: "gemini-5h",
          window: "5h",
          label: "Five Hour Limit Remaining",
          remainingPercent: 72,
          resetAt: "2026-11-27T14:39:22Z",
        },
      ],
    },
    {
      name: "Claude and GPT models",
      buckets: [
        {
          id: "3p-weekly",
          window: "weekly",
          label: "Weekly Limit Remaining",
          remainingPercent: 100,
          resetAt: null,
        },
      ],
    },
  ],
  updatedAt: "2026-11-27T10:00:00Z",
  error: null,
};
const STOPPED_PROCESSES = {
  processes: [
    {
      engine: "agy-acp",
      label: "AGY ACP",
      state: "stopped",
      pid: null,
      error: null,
    },
    {
      engine: "codex-magpie",
      label: "Codex Magpie app-server",
      state: "stopped",
      pid: null,
      error: null,
    },
  ],
};

async function mountPlugin(mode: Mode = {}): Promise<Mounted> {
  const dom = installDom();
  const module = (await import(await bundle())) as WorkerHostModule;
  const container = dom.window.document.getElementById("host")!;
  const calls: Array<{ method: string; path: string; body: unknown }> = [];
  const listeners = new Set<(context: unknown) => void>();
  const views: ConversationViewRecord[] = [];
  let context = mode.context ?? DEFAULT_CONTEXT;
  const host: Record<string, unknown> = {
    // The host serves only the Codex metadata catalog; any other provider is a regression.
    models: mode.models ?? (async (provider: "codex") => {
      if (provider !== "codex") throw new Error("宿主未提供该模型目录");
      return CODEX_MODELS;
    }),
    codexModelProviders: mode.codexProviders ?? (async () => CODEX_DIRECTORY),
    codexModelProviderModels:
      mode.codexProviderModels ??
      (async (modelProvider: string) => ({
        modelProvider,
        models: CODEX_SERVICE_MODELS[modelProvider] ?? ["svc-" + modelProvider],
      })),
    get context() {
      return context;
    },
    onContextChange(callback: (value: unknown) => void) {
      listeners.add(callback);
      return () => listeners.delete(callback);
    },
    async rpc(method: string, pathAndQuery: string, body?: unknown) {
      calls.push({ method, path: pathAndQuery, body });
      if (pathAndQuery.startsWith("/state")) {
        if (mode.state) return mode.state(pathAndQuery);
        return snapshot();
      }
      if (pathAndQuery.startsWith("/history")) {
        const kind = new URLSearchParams(pathAndQuery.split("?")[1] ?? "").get(
          "kind",
        ) ?? "";
        if (mode.history) return mode.history(kind, pathAndQuery);
        return { items: [], nextCursor: null };
      }
      const taskMatch = /^\/tasks\/([^/?]+)\?/.exec(pathAndQuery);
      if (taskMatch) {
        if (mode.task) return mode.task(decodeURIComponent(taskMatch[1]!), pathAndQuery);
        throw new Error("RPC error 404");
      }
      const workerMatch = /^\/workers\/([^/?]+)$/.exec(pathAndQuery);
      if (workerMatch) {
        if (mode.detail) return mode.detail(workerMatch[1]!);
        return { worker: worker(), runs: [run()] };
      }
      const logsMatch = /^\/workers\/([^/]+)\/logs/.exec(pathAndQuery);
      if (logsMatch) {
        if (mode.logs) return mode.logs(decodeURIComponent(logsMatch[1]!), pathAndQuery);
        return { text: "", nextCursor: null, done: true };
      }
      const inputMatch = /^\/workers\/([^/]+)\/input/.exec(pathAndQuery);
      if (inputMatch) {
        if (mode.input) return mode.input(decodeURIComponent(inputMatch[1]!), pathAndQuery);
        return { prompt: null };
      }
      if (pathAndQuery === "/cancel") return { workerIds: ["worker-1"] };
      if (pathAndQuery === "/catalog/pi") {
        if (mode.piCatalog) return mode.piCatalog();
        return PI_CATALOG;
      }
      if (pathAndQuery === "/catalog/agy") {
        if (mode.agyCatalog) return mode.agyCatalog();
        return AGY_CATALOG;
      }
      if (pathAndQuery === "/quota/agy/refresh") {
        if (mode.refreshAgyQuota) return mode.refreshAgyQuota();
        return AGY_QUOTA;
      }
      if (pathAndQuery === "/processes") {
        if (mode.processes) return mode.processes();
        return STOPPED_PROCESSES;
      }
      if (pathAndQuery === "/processes/stop") {
        if (mode.stopProcess) return mode.stopProcess(body);
        throw new Error("unexpected process stop");
      }
      if (pathAndQuery === "/projects") {
        return {
          projects: [
            { id: "project-a", name: "Project A", path: "/tmp/project-a" },
            { id: "project-b", name: "Project B", path: "/tmp/project-b" },
          ],
        };
      }
      if (pathAndQuery === "/settings") {
        if (mode.settings) return mode.settings(body);
        const input = body as Record<string, unknown>;
        return {
          acpIdleTimeoutSeconds: 300,
          ...input,
          schemaVersion: 2,
          softReminderSeconds: 600,
          softReminderSteps: 20,
          hardTimeoutSeconds: null,
        };
      }
      if (pathAndQuery === "/recover" || pathAndQuery === "/cleanup")
        return { ok: true };
      if (pathAndQuery === "/notifications/retry") {
        if (mode.retry) return mode.retry(body);
        return { retried: 0 };
      }
      throw new Error("unexpected RPC " + method + " " + pathAndQuery);
    },
  };
  if (mode.conversation) {
    host.mountConversationOutput = (
      element: HTMLElement,
      options: {
        provider: string;
        messages: Array<Record<string, unknown>>;
      },
    ) => {
      const record: ConversationViewRecord = {
        provider: options.provider,
        messages: options.messages,
        updates: [],
        disposed: false,
      };
      views.push(record);
      const render = (messages: Array<Record<string, unknown>>) => {
        record.messages = messages;
        element.textContent = messages
          .map((row) => String(row.text ?? row.toolName ?? ""))
          .join("\n");
      };
      render(options.messages);
      return {
        update(messages: Array<Record<string, unknown>>) {
          record.updates.push(messages);
          render(messages);
        },
        dispose() {
          record.disposed = true;
        },
      };
    };
  }
  module.mount(container, host);
  return {
    container,
    calls,
    listeners,
    views,
    dom,
    emit(next) {
      context = next as TestContext;
      for (const listener of [...listeners]) listener(context);
    },
    unmount() {
      module.unmount(container);
    },
  };
}

function callsTo(mounted: Mounted, path: string) {
  return mounted.calls.filter((call) => call.path === path);
}
function stateCalls(mounted: Mounted) {
  return mounted.calls.filter((call) => call.path.startsWith("/state"));
}

function ledgerTask(overrides: Partial<WorkerTaskSummary> = {}): WorkerTaskSummary {
  return {
    planId: "plan-1", taskId: "T1", taskName: "任务甲", version: 2,
    status: "accepted", dependsOn: [], workerId: "worker-1", runId: "run-new",
    reason: null, projectId: "project-a", parentSessionId: "session-1",
    ...overrides,
  };
}

function graphTask(overrides: Partial<WorkerTaskGraphItem> = {}): WorkerTaskGraphItem {
  return {
    ...ledgerTask(),
    engine: "codex",
    runStatus: null,
    startedAt: null,
    finishedAt: null,
    ...overrides,
  };
}

function ledgerAttempt(overrides: Partial<WorkerTaskAttempt> = {}): WorkerTaskAttempt {
  return {
    taskId: "T1", version: 2, runId: null, workerId: null, status: "pending",
    kind: "run", dependsOn: [], inputVersion: null, verificationKey: null,
    conclusion: null, verification: null, evidence: [], artifacts: [], reason: null,
    createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
    ...overrides,
  };
}

function ledgerDetail(task: WorkerTaskSummary, overrides: Partial<WorkerTaskDetail> = {}): WorkerTaskDetail {
  return {
    task: {
      ...task, prompt: "原始任务要求", acceptance: "测试通过",
      workspace: { mode: "existing", cwd: "/tmp/project-a" }, writePaths: ["src/"],
      taskRole: null, configId: "codex-default", verificationKey: null,
      conclusion: null, verification: null, evidence: [], inputVersion: null,
      reusedFromTaskId: null, createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
    },
    plan: null, summary: task, attempts: [], upstream: [], downstream: [], report: "任务摘要",
    ...overrides,
  };
}

test("task graph: retained attempt text and notes expand without requesting expired logs", async () => {
  const task = graphTask({ taskName: "长期任务", version: 3, status: "ready", workerId: null, runId: null });
  const oldText = "旧运行完整原文\n<未解析内容> & 保留标点";
  const oldNotes = "旧运行备注\n需保留第二行";
  const detail = ledgerDetail(task, { attempts: [
    ledgerAttempt({ version: 1, workerId: "old-worker", runId: "expired-run", status: "succeeded", parsed: false, finalText: oldText, notes: oldNotes }),
    ledgerAttempt({ version: 2, workerId: "new-worker", runId: "new-run", status: "succeeded", parsed: true, finalText: "新运行原文", notes: "新运行备注" }),
    ledgerAttempt({ version: 3, finalText: null, notes: null }),
  ] });
  const mounted = await mountPlugin({
    state: () => snapshot({ workers: [], liveTasks: [task] }),
    task: () => detail,
    detail: () => { throw new Error("该运行记录已经过期"); },
    logs: () => { throw new Error("该日志已经过期"); },
  });
  try {
    await waitFor(() => Boolean(byLabel(mounted.container, "运行中的任务")), "任务图");
    assert.ok(graphNode(mounted.container, "长期任务"));
    assert.equal(mounted.calls.some((call) => /^\/tasks\//.test(call.path)), false);
    graphNode(mounted.container, "长期任务").click();
    await waitFor(() => Boolean(byLabel(mounted.container, "运行原文 expired-run")), "旧运行原文入口");
    const old = byLabel(mounted.container, "运行原文 expired-run") as HTMLDetailsElement;
    const latest = byLabel(mounted.container, "运行原文 new-run") as HTMLDetailsElement;
    const oldAttempt = old.closest("li")!;
    const newAttempt = latest.closest("li")!;
    assert.equal(old.open, false);
    assert.equal(old.querySelector("summary")!.textContent, "未解析，可查看原文");
    assert.equal(latest.querySelector("summary")!.textContent, "查看原文");
    assert.ok(oldAttempt.textContent!.includes(oldNotes));
    assert.equal(oldAttempt.textContent!.includes("新运行备注"), false);
    assert.ok(newAttempt.textContent!.includes("新运行备注"));
    assert.equal(byLabel(mounted.container, "运行原文 版本 3"), null);

    (old.querySelector("summary") as HTMLElement).click();
    await waitFor(() => old.open, "展开旧运行原文");
    assert.equal(old.querySelector("pre")!.textContent, oldText);
    assert.equal(old.querySelector("pre")!.querySelector("*"), null);
    assert.equal(latest.querySelector("pre")!.textContent, "新运行原文");
    assert.equal(
      mounted.calls.some((call) => call.path.startsWith("/workers/")),
      false,
      mounted.calls.map((call) => call.path).join("\n"),
    );
    assert.equal(mounted.calls.filter((call) => /^\/tasks\//.test(call.path)).length, 1);
    assert.equal(mounted.calls.some((call) => call.path.startsWith("/tasks?")), false);
  } finally { mounted.unmount(); }
});

test("task graph: invalidated review and waiting use the effective summary reason", async () => {
  const parent = graphTask({ workerId: null, runId: null });
  const review = graphTask({ taskId: "T2", taskName: "已验收下游", status: "review", reason: "DEPENDENCY_REWORKED", workerId: null, runId: null });
  const waiting = graphTask({ taskId: "T3", taskName: "未开始下游", status: "waiting", reason: "DEPENDENCY_REWORKED", workerId: null, runId: null });
  const runtime = graphTask({ taskId: "T4", taskName: "运行原因优先", status: "review", reason: "OWNER_PENDING", runtimeReason: "OWNER_PENDING", workerId: null, runId: null });
  const abandoned = graphTask({ taskId: "T5", taskName: "上游放弃", status: "review", reason: "DEPENDENCY_ABANDONED", workerId: null, runId: null });
  const runtimeDetail = ledgerDetail(runtime);
  runtimeDetail.task.reason = "DEPENDENCY_REWORKED";
  runtimeDetail.task.runtimeReason = "OWNER_PENDING";
  const mounted = await mountPlugin({
    state: () => snapshot({ workers: [], liveTasks: [parent, review, waiting, runtime, abandoned] }),
    task: (id) => id === "T4" ? runtimeDetail : ledgerDetail(parent, { downstream: [review, waiting, runtime, abandoned] }),
  });
  try {
    await waitFor(() => Boolean(byLabel(mounted.container, "运行中的任务")), "任务图");
    assert.ok(textOf(graphNode(mounted.container, "已验收下游")).includes("上游已变更，待复核"));
    assert.ok(textOf(graphNode(mounted.container, "未开始下游")).includes("等待依赖"));
    assert.ok(textOf(graphNode(mounted.container, "运行原因优先")).includes("待验收"));
    assert.ok(textOf(graphNode(mounted.container, "上游放弃")).includes("上游已变更，待复核"));

    graphNode(mounted.container, "任务甲").click();
    await waitFor(() => textOf(mounted.container).includes("下游任务"), "关联任务详情");
    const details = [...mounted.container.querySelectorAll(".worker-task-detail")].at(-1)!;
    const related = (name: string) => [...details.querySelectorAll("small")].find((item) => textOf(item).includes(name))!;
    assert.ok(textOf(related("已验收下游")).includes("上游已变更，待复核"));
    assert.ok(textOf(related("未开始下游")).includes("等待依赖重新验收"));
    assert.ok(textOf(related("运行原因优先")).includes("待验收"));
    assert.ok(textOf(related("运行原因优先")).includes("OWNER_PENDING"));

    button(mounted.container, "返回列表").click();
    await waitFor(() => Boolean(byLabel(mounted.container, "运行中的任务")), "返回任务图");
    graphNode(mounted.container, "运行原因优先").click();
    await waitFor(() => mounted.calls.some((call) => call.path.startsWith("/tasks/T4?")), "覆盖原因的任务详情");
    assert.ok(textOf(taskDetail(mounted.container)).includes("待验收"));
    assert.ok(textOf(taskDetail(mounted.container)).includes("OWNER_PENDING"));
    assert.equal(
      mounted.calls.some((call) => call.path.startsWith("/workers/")),
      false,
      mounted.calls.map((call) => call.path).join("\n"),
    );
    assert.equal(mounted.calls.some((call) => call.path.startsWith("/tasks?")), false);
  } finally { mounted.unmount(); }
});

test("task graph: actual task and run states, downstream review and lazy details", async () => {
  const accepted = graphTask({ workerId: null, runId: null });
  const waiting = graphTask({ taskId: "T2", taskName: "任务乙", status: "waiting", workerId: null, runId: null, dependsOn: ["T1"], reason: "等待 T1 验收" });
  const queued = graphTask({ taskId: "T4", taskName: "排队任务", status: "running", workerId: "worker-queue", runId: "run-queue", engine: "codex", runStatus: "queued" });
  const otherRun = graphTask({ taskId: "T5", taskName: "不同运行", status: "running", workerId: "worker-queue", runId: "run-other", engine: "codex" });
  const downstream = graphTask({ taskId: "T3", taskName: "下游复核", status: "waiting", workerId: null, runId: null, dependsOn: ["T1"], reason: "DEPENDENCY_REWORKED" });
  const queueRun = run({ id: "run-queue", workerId: "worker-queue", status: "queued" });
  const queueWorker = worker({ id: "worker-queue", type: "codex", latestRun: queueRun });
  const oldRun = run({ id: "run-old", taskName: "历史尝试", status: "completed" });
  const latestRun = run({ id: "run-new", taskName: "最新尝试", status: "completed" });
  const downstreamDetail = ledgerDetail(downstream, {
    upstream: [accepted],
    attempts: [
      ledgerAttempt({ taskId: "T3", workerId: "worker-1", runId: "run-old", version: 1, status: "succeeded", conclusion: "旧结论", verification: "旧验证", evidence: ["测试记录"], artifacts: [{ path: "src/old.ts", commit: "abc" }] }),
      ledgerAttempt({ taskId: "T3", dependsOn: ["T1"] }),
    ],
  });
  const acceptedDetail = ledgerDetail(accepted, { downstream: [downstream] });
  acceptedDetail.task = {
    ...acceptedDetail.task, conclusion: "最终结论", verification: "本轮验证", evidence: ["最终证据"],
    reusedFromTaskId: "T0", inputVersion: "base-123", verificationKey: "check-1",
  };
  acceptedDetail.plan = {
    projectId: "project-a", parentSessionId: "session-1", planId: "plan-1",
    baseline: "共享基线", constraints: "共享约束", checks: "共享检查",
    createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
  };
  const mounted = await mountPlugin({
    state: () => snapshot({ workers: [queueWorker], liveTasks: [accepted, waiting, queued, otherRun, downstream] }),
    task: (id) => id === "T3" ? downstreamDetail : id === "T4"
      ? ledgerDetail(queued, { attempts: [ledgerAttempt({ taskId: "T4", workerId: "worker-queue", runId: "run-queue", status: "running" })] })
      : acceptedDetail,
    detail: (id) => id === "worker-queue"
      ? { worker: queueWorker, runs: [queueRun] }
      : { worker: worker({ type: "codex", latestRun }), runs: [oldRun, latestRun] },
  });
  try {
    await waitFor(() => Boolean(byLabel(mounted.container, "运行中的任务")), "任务图");
    assert.ok(textOf(graphNode(mounted.container, "任务甲")).includes("已验收"));
    assert.ok(textOf(graphNode(mounted.container, "任务乙")).includes("等待依赖"));
    assert.ok(textOf(graphNode(mounted.container, "排队任务")).includes("排队中"));
    assert.equal(textOf(graphNode(mounted.container, "不同运行")).includes("排队中"), false);
    assert.equal(mounted.calls.filter((call) => /^\/tasks\//.test(call.path)).length, 0);
    assert.equal(mounted.calls.filter((call) => /\/workers\//.test(call.path)).length, 0);
    assert.equal(mounted.calls.some((call) => call.path.startsWith("/tasks?")), false);

    graphNode(mounted.container, "排队任务").click();
    await waitFor(() => textOf(mounted.container).includes("运行状态：排队中"), "排队尝试详情");
    assert.ok(mounted.calls.some((call) => call.path === "/workers/worker-queue"));
    button(mounted.container, "返回列表").click();
    await waitFor(() => Boolean(byLabel(mounted.container, "运行中的任务")), "返回任务图");

    graphNode(mounted.container, "任务甲").click();
    await waitFor(() => textOf(mounted.container).includes("上游任务返工，等待依赖重新验收"), "真实下游状态");
    for (const value of ["下游任务", "最终结论", "本轮验证", "最终证据", "复用任务：T0", "base-123", "check-1", "共享基线", "共享约束", "共享检查"])
      assert.ok(textOf(mounted.container).includes(value), value);
    assert.equal(taskDetail(mounted.container)!.querySelector(".worker-console"), null);
    button(mounted.container, "返回列表").click();
    await waitFor(() => Boolean(byLabel(mounted.container, "运行中的任务")), "返回任务图");

    graphNode(mounted.container, "下游复核").click();
    await waitFor(() => Boolean(byLabel(mounted.container, "查看运行 run-old")), "历史尝试");
    assert.ok(mounted.calls.some((call) => call.path === "/tasks/T3?projectId=project-a&parentSessionId=session-1"));
    for (const text of ["验收要求：测试通过", "历史结果，当前版本需重新复核", "验证：旧验证", "证据：测试记录", "src/old.ts @ abc", "原始任务要求", "依赖任务"])
      assert.ok(textOf(mounted.container).includes(text), text);

    (byLabel(mounted.container, "查看运行 run-old") as HTMLButtonElement).click();
    await waitFor(() => textOf(mounted.container).includes("历史尝试"), "指定历史运行");
    await waitFor(() => mounted.calls.some((call) => call.path.includes("/logs?") && call.path.includes("runId=run-old")), "按需读取该次日志");
    assert.ok(mounted.calls.some((call) => call.path === "/workers/worker-1/input?runId=run-old"));
    assert.equal(mounted.calls.some((call) => call.path.includes("/logs?") && call.path.includes("runId=run-new")), false);
    assert.equal(mounted.calls.some((call) => call.path.startsWith("/tasks?")), false);
  } finally { mounted.unmount(); }
});

test("task graph: changing a task version hides the old attempt before the new detail arrives", async () => {
  let version = 1;
  let resolveNew: ((value: unknown) => void) | undefined;
  const current = () => graphTask({ version });
  const mounted = await mountPlugin({
    state: () => snapshot({ workers: [], liveTasks: [current()] }),
    task: () => version === 1
      ? ledgerDetail(current(), { attempts: [ledgerAttempt({ workerId: "worker-1", runId: "old-run", version: 1, status: "stale" })] })
      : new Promise((resolve) => { resolveNew = resolve; }),
  });
  try {
    await waitFor(() => Boolean(byLabel(mounted.container, "运行中的任务")), "初始任务");
    graphNode(mounted.container, "任务甲").click();
    await waitFor(() => Boolean(byLabel(mounted.container, "查看运行 old-run")), "旧尝试");
    version = 2;
    await waitFor(() => Boolean(resolveNew), "新版本详情在途");
    assert.equal(byLabel(mounted.container, "查看运行 old-run"), null);
    resolveNew!(ledgerDetail(current(), { attempts: [ledgerAttempt({ workerId: "worker-1", runId: "new-run", version: 2, status: "succeeded" })] }));
    await waitFor(() => Boolean(byLabel(mounted.container, "查看运行 new-run")), "新版本尝试");
  } finally { mounted.unmount(); }
});

test("task graph: identical IDs use each node scope and late details cannot cross sessions", async () => {
  const a = graphTask();
  const b = graphTask({ projectId: "project-b", parentSessionId: "session-2", taskName: "任务乙" });
  let resolveA: ((value: unknown) => void) | undefined;
  const mounted = await mountPlugin({
    state: (path) => {
      const params = new URLSearchParams(path.split("?")[1]);
      return snapshot({
        workers: [],
        liveTasks: params.get("projectId") === "project-b" ? [b] : params.has("projectId") ? [a] : [a, b],
      });
    },
    task: (_id, path) => path.includes("projectId=project-a")
      ? new Promise((resolve) => { resolveA = resolve; })
      : ledgerDetail(b, { attempts: [ledgerAttempt({ workerId: "worker-b", runId: "run-b", status: "running" })] }),
  });
  try {
    await waitFor(() => Boolean(byLabel(mounted.container, "范围：全部")), "范围按钮");
    const stateReads = stateCalls(mounted).length;
    (byLabel(mounted.container, "范围：当前项目") as HTMLButtonElement).click();
    await waitFor(() => stateCalls(mounted).length > stateReads, "项目范围任务图");
    assert.ok(graphNode(mounted.container, "任务甲"));
    (byLabel(mounted.container, "范围：全部") as HTMLButtonElement).click();
    await waitFor(() => {
      const graph = byLabel(mounted.container, "运行中的任务");
      return Boolean(graph) && textOf(graph).includes("任务甲") && textOf(graph).includes("任务乙");
    }, "全部范围任务图");
    graphNode(mounted.container, "任务甲").click();
    await waitFor(() => Boolean(resolveA), "旧详情在途");
    graphNode(mounted.container, "任务乙").click();
    await waitFor(() => Boolean(byLabel(mounted.container, "查看运行 run-b")), "新会话详情");
    assert.ok(mounted.calls.some((call) => call.path === "/tasks/T1?projectId=project-b&parentSessionId=session-2"));
    resolveA!(ledgerDetail(a, { attempts: [ledgerAttempt({ workerId: "worker-a", runId: "run-a", status: "failed" })] }));
    await delay(40);
    assert.equal(byLabel(mounted.container, "查看运行 run-a"), null);
    assert.ok(byLabel(mounted.container, "查看运行 run-b"));

    mounted.emit({ theme: "light", project: { name: "project-b", path: "/tmp/project-b" }, session: { id: "session-2", title: "新会话" } });
    await waitFor(() => !byLabel(mounted.container, "查看运行 run-b"), "切换上下文清除详情");
    assert.equal(mounted.calls.some((call) => call.path.startsWith("/tasks?")), false);
  } finally { mounted.unmount(); }
});

test("task graph: a finished task opens its exact run inline and switches historical attempts in place", async () => {
  const task = graphTask({ taskName: "已结束任务", workerId: "finished-worker", runId: "run-linked", engine: "codex" });
  const linkedRun = run({ id: "run-linked", workerId: "finished-worker", status: "completed" });
  const newerRun = { ...linkedRun, id: "run-newer" };
  const pastRun = { ...linkedRun, id: "run-past", workerId: "past-worker" };
  const mounted = await mountPlugin({
    state: () => snapshot({ workers: [], liveTasks: [task] }),
    task: () => ledgerDetail(task, { attempts: [
      ledgerAttempt({ workerId: "past-worker", runId: "run-past", version: 1, status: "succeeded", evidence: ["旧版证据"], finalText: "旧运行原文" }),
      ledgerAttempt({ workerId: "finished-worker", runId: "run-linked", status: "succeeded" }),
    ] }),
    detail: (id) => id === "finished-worker"
      ? { worker: worker({ id, type: "codex", latestRun: newerRun }), runs: [linkedRun, newerRun] }
      : { worker: worker({ id, type: "codex", latestRun: pastRun }), runs: [pastRun] },
    input: (id) => ({ prompt: "执行输入 " + id }),
    logs: (id, path) => {
      const params = new URLSearchParams(path.split("?")[1]);
      const text = id + "/" + params.get("runId");
      return {
        text: params.get("stream") === "stderr" ? "stderr " + text : jsonl([
          { type: "item.completed", item: { id: "answer", type: "agent_message", text } },
        ]),
        nextCursor: null,
        done: true,
      };
    },
  });
  try {
    await waitFor(() => Boolean(byLabel(mounted.container, "运行中的任务")), "任务图");
    assert.equal(mounted.calls.some((call) => call.path.startsWith("/tasks?")), false);
    const entry = graphNode(mounted.container, "已结束任务");
    entry.focus();
    entry.click();
    await waitFor(() => textOf(taskDetail(mounted.container)?.querySelector(".worker-conv"))
      .includes("finished-worker/run-linked"), "直接显示图任务指定的已结束运行对话");
    const page = taskDetail(mounted.container)!;
    assert.equal(page.querySelectorAll("header").length, 1);
    assert.equal(page.querySelectorAll(".worker-back").length, 1);
    assert.equal(taskTitle(page), "已结束任务");
    for (const label of ["任务 T1", "版本 2", "计划 plan-1", "负责人 finished-worker", "运行 run-linked", "已验收", "验收要求：测试通过", "进度与预算", "运行记录"])
      assert.ok(textOf(page).includes(label), label);
    assert.ok(callsTo(mounted, "/workers/finished-worker/input?runId=run-linked").length);
    assert.equal(mounted.calls.some((call) => call.path.includes("runId=run-newer")), false);
    assert.equal(button(page, "对话").getAttribute("aria-pressed"), "true");

    button(page, "原始事件").click();
    await waitFor(() => textOf(byLabel(page, "原始事件日志")).includes("finished-worker/run-linked"), "原始事件");
    button(page, "stderr").click();
    await waitFor(() => textOf(byLabel(page, "stderr 日志")).includes("stderr finished-worker/run-linked"), "stderr");

    const history = page.querySelector<HTMLDetailsElement>(".worker-task-report")!;
    assert.equal(history.open, false);
    history.querySelector("summary")!.click();
    assert.ok(history.open);
    assert.ok(textOf(history).includes("旧版证据"));
    assert.ok(byLabel(history, "运行原文 run-past"));
    byLabel(history, "查看运行 run-past")!.click();
    await waitFor(() => textOf(page.querySelector(".worker-conv")).includes("past-worker/run-past"), "跨 Worker 原地显示历史对话");
    assert.equal(taskDetail(mounted.container), page);
    assert.ok(textOf(page).includes("验收要求：测试通过"));
    assert.ok(textOf(page.querySelector(".worker-task-meta")).includes("运行 run-linked"));
    assert.ok(callsTo(mounted, "/workers/past-worker/input?runId=run-past").length);
    assert.equal(button(page, "对话").getAttribute("aria-pressed"), "true");
    assert.equal(findButton(page, "返回任务"), undefined);
    assert.ok(findButton(page, "查看当前运行"));

    button(page, "返回列表").click();
    await waitFor(() => !taskDetail(mounted.container) && mounted.dom.window.document.activeElement === entry, "直接返回任务图并恢复焦点");
  } finally { mounted.unmount(); }
});

test("task graph: an expired linked run preserves task information without opening a different run", async () => {
  const task = graphTask({ runId: "run-expired", engine: "codex" });
  const newer = run({ id: "run-newer", status: "completed" });
  const mounted = await mountPlugin({
    state: () => snapshot({ workers: [], liveTasks: [task] }),
    task: () => ledgerDetail(task),
    detail: () => ({ worker: worker({ type: "codex", latestRun: newer }), runs: [newer] }),
  });
  try {
    await waitFor(() => Boolean(byLabel(mounted.container, "运行中的任务")), "任务图");
    graphNode(mounted.container, "任务甲").click();
    await waitFor(() => textOf(taskDetail(mounted.container)).includes("该次运行已不可用"), "过期运行提示");
    const page = taskDetail(mounted.container)!;
    assert.ok(textOf(page).includes("运行 run-expired"));
    assert.ok(textOf(page).includes("验收要求：测试通过"));
    assert.ok(findButton(page, "返回列表"));
    assert.equal(page.querySelector(".worker-console"), null);
    assert.equal(mounted.calls.some((call) => /\/(logs|input)\?/.test(call.path)), false);
    assert.equal(mounted.calls.some((call) => call.path.startsWith("/tasks?")), false);
  } finally { mounted.unmount(); }
});

test("task graph: a detail returned for another scope is not rendered", async () => {
  const a = graphTask();
  const other = graphTask({ projectId: "project-b", parentSessionId: "session-2" });
  const mounted = await mountPlugin({
    state: () => snapshot({ workers: [], liveTasks: [a] }),
    task: () => ledgerDetail(other, { attempts: [ledgerAttempt({ workerId: "other", runId: "other-run", status: "succeeded" })] }),
  });
  try {
    await waitFor(() => Boolean(byLabel(mounted.container, "运行中的任务")), "任务图");
    graphNode(mounted.container, "任务甲").click();
    await waitFor(() => textOf(mounted.container).includes("返回的任务不属于此项目或会话"), "拒绝其他范围详情");
    assert.equal(byLabel(mounted.container, "查看运行 other-run"), null);
    assert.equal(mounted.calls.some((call) => call.path.startsWith("/tasks?")), false);
  } finally { mounted.unmount(); }
});

test("task ledger: notification metadata uses the shared reason wording and keeps its scope", async () => {
  const mounted = await mountPlugin({
    state: () => snapshot({ workers: [], notifications: { items: [
      {
        ...notification(0), taskId: "T1", version: 2, reason: "DEPENDENCY_REWORKED",
        evidence: ["测试记录"], projectId: "project-a", parentSessionId: "session-1",
      },
      {
        ...notification(1), taskId: "T1", version: 3, reason: "DEPENDENCY_REWORKED",
        projectId: "project-b", parentSessionId: "session-2",
      },
    ], nextCursor: null } }),
  });
  try {
    await waitFor(() => textOf(mounted.container).includes("证据：测试记录"), "通知证据");
    const [first] = [...mounted.container.querySelectorAll(".worker-notification")];
    const text = textOf(first);
    for (const value of ["任务 T1", "版本 2", "上游任务返工", "项目 project-a", "父会话 session-1", "测试记录"])
      assert.ok(text.includes(value), value);
    assert.equal(text.includes("DEPENDENCY_REWORKED"), false, "通知使用已有原因文案");
    assert.ok(byLabel(mounted.container, "查看 已结束 0 · 项目 project-a · 父会话 session-1"), "通知入口带范围");
    assert.ok(byLabel(mounted.container, "查看 已结束 1 · 项目 project-b · 父会话 session-2"), "同号任务按范围区分");
    assert.equal(mounted.calls.some((call) => /^\/tasks\//.test(call.path)), false);
    assert.equal(mounted.calls.some((call) => call.path.startsWith("/tasks?")), false);
  } finally { mounted.unmount(); }
});

test("task ledger: a legacy notification without a task id shows its known scope in a multi-scope view", async () => {
  const owner = worker({
    id: "finished-0", projectId: "project-a", parentSessionId: "session-1",
  });
  const mounted = await mountPlugin({
    context: { theme: "light", project: null, session: null },
    state: () => snapshot({
      workers: [owner],
      notifications: { items: [{
        ...notification(0), reason: "RUN_FAILED",
      }], nextCursor: null },
    }),
  });
  try {
    await waitFor(() => textOf(mounted.container).includes("原因：执行失败"), "旧通知原因");
    const row = mounted.container.querySelector(".worker-notification")!;
    const text = textOf(row);
    assert.ok(text.includes("项目 project-a"), "可见项目");
    assert.ok(text.includes("父会话 session-1"), "可见父会话");
    assert.equal(text.includes("任务 undefined"), false);
    assert.ok(byLabel(mounted.container, "查看 已结束 0 · 项目 project-a · 父会话 session-1"), "入口仍带范围");
  } finally { mounted.unmount(); }
});

function liveGraph(root: ParentNode): HTMLElement {
  const section = byLabel(root, "运行中的任务");
  assert.ok(section, "找不到运行中的任务区域");
  return section!;
}

function graphNode(root: ParentNode, name: string): HTMLButtonElement {
  const buttons = [...liveGraph(root).querySelectorAll("button")];
  const node = buttons.find(
    (item) => (item.getAttribute("aria-label") ?? "").startsWith("查看任务 " + name),
  );
  assert.ok(node, "找不到图节点：" + name + "；现有：" +
    buttons.map((item) => item.getAttribute("aria-label")).join(" | "));
  return node!;
}

function graphCard(root: ParentNode, id: string): HTMLButtonElement {
  const card = [...liveGraph(root).querySelectorAll<HTMLButtonElement>("button")].find(
    (item) => (item.getAttribute("aria-description") ?? "").startsWith("任务编号 " + id + " "),
  );
  assert.ok(card, "找不到任务卡片：" + id);
  return card!;
}

function setGraphWidth(root: ParentNode, width: number): void {
  const container = liveGraph(root)
    .querySelector(".worker-task-graph-canvas")!
    .parentElement as HTMLElement;
  Object.defineProperty(container, "clientWidth", {
    configurable: true,
    get: () => width,
  });
  FakeResizeObserver.flush();
}

function taskDetail(root: ParentNode): HTMLElement | null {
  return root.querySelector<HTMLElement>('[aria-label^="任务详情 "]');
}

function taskTitle(detail: HTMLElement): string {
  return textOf(detail.querySelector("h2"));
}

test("worker task graph: the live ledger renders its dependency graph and a waiting node opens its task page", async () => {
  const now = Date.now();
  const t1 = graphTask({ taskId: "T-01", taskName: "检查构建环境", status: "accepted", workerId: null, runId: null });
  const t2 = graphTask({
    taskId: "T-02", taskName: "构建 macOS 包", status: "running",
    workerId: "worker-2", runId: "run-2", engine: "codex", runStatus: "running",
    startedAt: new Date(now - 138_000).toISOString(), dependsOn: ["T-01"],
  });
  const t3 = graphTask({
    taskId: "T-03", taskName: "运行单元测试", status: "running",
    workerId: "worker-3", runId: "run-3", engine: "pi", runStatus: "running",
    startedAt: new Date(now - 96_000).toISOString(), dependsOn: ["T-01"],
  });
  const t4 = graphTask({
    taskId: "T-04", taskName: "验收发布包", status: "waiting",
    workerId: null, runId: null, engine: null, runStatus: null,
    dependsOn: ["T-02", "T-03"], reason: "等待依赖",
  });
  const tasks = [t1, t2, t3, t4];
  const workers = [
    worker({
      id: "worker-2", type: "codex", configId: "codex-default", configName: "Codex default",
      taskName: t2.taskName, latestRun: run({
        id: "run-2", workerId: "worker-2", taskName: t2.taskName, status: "running",
        startedAt: t2.startedAt,
      }),
    }),
    worker({
      id: "worker-3", type: "pi", configId: "pi-default", configName: "Pi default",
      taskName: t3.taskName, latestRun: run({
        id: "run-3", workerId: "worker-3", taskName: t3.taskName, status: "running",
        startedAt: t3.startedAt,
      }),
    }),
  ];
  const mounted = await mountPlugin({
    state: () => snapshot({ workers, liveTasks: tasks }),
    task: (id) => {
      const item = tasks.find((candidate) => candidate.taskId === id)!;
      const result = ledgerDetail(item, { attempts: [] });
      if (id === "T-04") result.task.acceptance = "测试通过\n实际 diff 与测试结果一致";
      return result;
    },
    detail: (id) => {
      const record = workers.find((item) => item.id === id)!;
      return { worker: record, runs: [record.latestRun] };
    },
    input: () => ({ prompt: "构建 macOS 包的运行输入" }),
  });
  try {
    await waitFor(() => Boolean(byLabel(mounted.container, "运行中的任务")), "任务图");
    const graph = liveGraph(mounted.container);
    for (const name of ["检查构建环境", "构建 macOS 包", "运行单元测试", "验收发布包"])
      assert.ok(graphNode(mounted.container, name), name);
    assert.ok(textOf(graph).includes("2 项运行中"));
    assert.ok(textOf(graph).includes("已验收"));
    assert.ok(textOf(graph).includes("等待依赖"));

    assert.equal(graph.querySelectorAll("path[marker-end]").length, 4);
    assert.ok(textOf(graphNode(mounted.container, "构建 macOS 包")).includes("Codex"));
    assert.ok(textOf(graphNode(mounted.container, "运行单元测试")).includes("Pi"));
    assert.equal(byLabel(mounted.container, "任务列表"), null);
    assert.ok(!textOf(mounted.container).includes("实时日志与运行卡片"));
    assert.ok(!textOf(mounted.container).includes("此页面只读状态"));
    assert.equal(byLabel(mounted.container, "持久化任务"), null);
    assert.equal(textOf(mounted.container).includes("查看持久化任务"), false);
    assert.equal(mounted.calls.some((call) => call.path.startsWith("/tasks?")), false);

    graphNode(mounted.container, "验收发布包").click();
    await waitFor(() => Boolean(byLabel(mounted.container, "任务详情 T-04")), "等待任务详情");
    const detail = taskDetail(mounted.container)!;
    assert.equal(taskTitle(detail), "验收发布包");
    const identifiers = detail.querySelector(".worker-task-identifiers");
    assert.ok(identifiers);
    const identity = [...identifiers.querySelectorAll(".worker-task-meta > span")].map(textOf);
    assert.ok(identity.includes("项目 project-a"));
    assert.ok(identity.includes("父会话 session-1"));
    assert.ok(!identity.includes("项目 project-b") && !identity.includes("父会话 session-2"));
    assert.ok(textOf(detail).includes("任务 T-04"));
    const acceptance = detail.querySelector<HTMLDetailsElement>(".worker-task-acceptance");
    assert.ok(acceptance, "任务页展示真实验收要求");
    assert.equal(acceptance.open, false);
    assert.ok(textOf(acceptance.querySelector("summary")).includes("验收要求：测试通过"));
    const preview = acceptance.querySelector(".worker-task-acceptance-preview");
    assert.equal(preview?.getAttribute("aria-hidden"), "true");
    assert.equal(preview?.textContent, "测试通过\n实际 diff 与测试结果一致");
    assert.equal(detail.querySelector<HTMLDetailsElement>(".worker-task-identifiers")!.open, true,
      "无运行任务默认展开标识与记录");
    acceptance.querySelector("summary")!.click();
    await waitFor(() => acceptance.open, "展开完整验收要求");
    assert.equal(
      acceptance.querySelector(".worker-task-acceptance-full")!.textContent,
      "测试通过\n实际 diff 与测试结果一致",
    );
    assert.ok(mounted.calls.some((call) =>
      call.path === "/tasks/T-04?projectId=project-a&parentSessionId=session-1"), "任务页使用节点自己的范围");
    assert.equal(mounted.calls.some((call) => /^\/workers\//.test(call.path)), false,
      "无运行的等待节点只打开账本，不伪造 Worker 详情");

    button(mounted.container, "返回列表").click();
    await waitFor(() => !byLabel(mounted.container, "任务详情 T-04"), "返回任务图");
    assert.ok(byLabel(mounted.container, "运行中的任务"));

    graphNode(mounted.container, "构建 macOS 包").click();
    await waitFor(() => textOf(taskDetail(mounted.container)?.querySelector(".worker-conv"))
      .includes("构建 macOS 包的运行输入"), "图入口直接显示已分配运行");
    assert.ok(textOf(taskDetail(mounted.container)).includes("验收要求：测试通过"));
    assert.ok(callsTo(mounted, "/workers/worker-2/input?runId=run-2").length);
  } finally {
    mounted.unmount();
  }
});

test("worker task graph: running cards show roles and update elapsed time every tick", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const realNow = Date.now;
  const base = realNow();
  const linked = graphTask({
    taskId: "T-20", taskName: "关联运行", status: "running",
    workerId: "worker-20", runId: "run-20", engine: "pi", runStatus: "running",
    startedAt: new Date(base - 10_000).toISOString(),
  });
  const fallback = graphTask({
    taskId: "T-21", taskName: "账本回落", status: "running",
    workerId: null, runId: null, engine: null, runStatus: "running",
    startedAt: new Date(base - 65_000).toISOString(),
  });
  const queued = graphTask({
    taskId: "T-22", taskName: "排队任务", status: "running",
    workerId: null, runId: null, engine: null, runStatus: "queued",
    startedAt: new Date(base - 20_000).toISOString(),
  });
  const missingStart = graphTask({
    taskId: "T-23", taskName: "缺少开始时间", status: "running",
    workerId: null, runId: null, engine: null, runStatus: "running",
    startedAt: null,
  });
  const linkedWorker = worker({
    id: "worker-20", type: "pi", configId: "pi-default", configName: "Pi default",
    taskRole: "development",
    taskName: linked.taskName, latestRun: run({
      id: "run-20", workerId: "worker-20", taskName: linked.taskName, status: "running",
      startedAt: new Date(base - 130_000).toISOString(),
    }),
  });
  const standaloneWorker = worker({
    id: "worker-21", type: "pi", configId: "pi-default", configName: "Pi default",
    taskRole: "testing",
    taskName: "独立运行", latestRun: run({
      id: "run-21", workerId: "worker-21", taskName: "独立运行", status: "running",
      startedAt: new Date(base - 30_000).toISOString(),
    }),
  });
  const mounted = await mountPlugin({
    state: () => snapshot({
      workers: [linkedWorker, standaloneWorker],
      liveTasks: [linked, fallback, queued, missingStart],
    }),
  });
  try {
    await waitFor(() => Boolean(byLabel(mounted.container, "运行中的任务")), "任务图");
    const duration = (id: string) =>
      textOf(graphCard(mounted.container, id).querySelector(".worker-task-graph-node-duration"));

    assert.match(duration(linked.taskId), /^2分1\d秒$/, "优先使用匹配运行的实际开始时间");
    assert.match(duration(fallback.taskId), /^1分\d+秒$/, "没有 Worker 时回落账本时间");
    assert.match(duration(standaloneWorker.id), /^\d+秒$/, "独立运行也显示时长");
    assert.equal(duration(queued.taskId), "", "排队任务不显示时长");
    assert.equal(duration(missingStart.taskId), "", "缺少开始时间不显示时长");
    assert.equal(textOf(graphCard(mounted.container, linked.taskId).querySelector(".worker-role")), "开发");
    assert.equal(textOf(graphCard(mounted.container, standaloneWorker.id).querySelector(".worker-role")), "测试");
    assert.equal(graphCard(mounted.container, fallback.taskId).querySelector(".worker-role"), null);

    Date.now = () => base + 60_000;
    t.mock.timers.tick(1000);
    Date.now = realNow;
    await waitFor(() => duration(linked.taskId) === "3分10秒", "时长随每秒 tick 更新");
  } finally {
    Date.now = realNow;
    mounted.unmount();
  }
});

test("worker task graph: returning from a task restores focus and scroll", async () => {
  const task = graphTask({
    taskId: "T-10", taskName: "同一任务", status: "running",
    workerId: "worker-10", runId: "run-10", engine: "pi", runStatus: "running",
    startedAt: new Date(Date.now() - 60_000).toISOString(),
  });
  const liveWorker = worker({
    id: "worker-10", type: "pi", configId: "pi-default", configName: "Pi default",
    taskName: task.taskName, latestRun: run({
      id: "run-10", workerId: "worker-10", taskName: task.taskName, status: "running",
      startedAt: task.startedAt,
    }),
  });
  const mounted = await mountPlugin({
    state: () => snapshot({ workers: [liveWorker], liveTasks: [task] }),
    task: () => ledgerDetail(task, { attempts: [] }),
  });
  try {
    await waitFor(() => Boolean(byLabel(mounted.container, "运行中的任务")), "任务图");
    const root = mounted.container.querySelector<HTMLElement>(".worker-plugin")!;
    root.scrollTop = 240;

    const graphEntry = graphNode(mounted.container, "同一任务");
    graphEntry.focus();
    assert.equal(mounted.container.ownerDocument.activeElement, graphEntry, "图节点可聚焦");
    graphEntry.click();
    await waitFor(() => Boolean(taskDetail(mounted.container)), "图节点打开任务页");
    assert.equal(taskTitle(taskDetail(mounted.container)!), "同一任务");
    button(mounted.container, "返回列表").click();
    await waitFor(() => !taskDetail(mounted.container), "从任务页返回");
    await waitFor(
      () => mounted.container.ownerDocument.activeElement === graphEntry,
      "返回后焦点回到图节点",
    );

    await waitFor(() => root.scrollTop === 240, "返回列表保留原来的滚动位置");
  } finally {
    mounted.unmount();
  }
});

test("worker task graph: a task page header follows the live version and run while its detail reloads", async () => {
  let current = graphTask({
    taskId: "T-30", taskName: "重载任务", version: 2, status: "running",
    workerId: "worker-30", runId: "run-old", engine: "pi", runStatus: "running",
    startedAt: new Date(Date.now() - 60_000).toISOString(),
  });
  let calls = 0;
  let resolveNext: ((value: unknown) => void) | undefined;
  const mounted = await mountPlugin({
    state: () => snapshot({ workers: [], liveTasks: [current] }),
    task: () => {
      calls += 1;
      if (calls === 1) return ledgerDetail(current, { attempts: [] });
      return new Promise((resolve) => { resolveNext = resolve; });
    },
  });
  try {
    await waitFor(() => Boolean(byLabel(mounted.container, "运行中的任务")), "任务图");
    graphNode(mounted.container, "重载任务").click();
    await waitFor(() => Boolean(byLabel(mounted.container, "任务详情 T-30")), "任务页");
    const meta = () => textOf(mounted.container.querySelector(".worker-task-meta"));
    await waitFor(() => meta().includes("版本 2") && meta().includes("运行 run-old"), "旧版本页首");

    current = {
      ...current,
      version: 3,
      runId: "run-new",
      runStatus: "running",
    };
    await waitFor(() => Boolean(resolveNext), "新版本详情在途");
    await waitFor(
      () => meta().includes("版本 3") && meta().includes("运行 run-new"),
      "页首改用新版本与运行",
    );
    assert.equal(meta().includes("版本 2"), false, "页首不沿用旧版本");
    assert.equal(meta().includes("run-old"), false, "页首不沿用旧运行");
    const identifiers = taskDetail(mounted.container)!.querySelector<HTMLDetailsElement>(".worker-task-identifiers")!;
    assert.equal(identifiers.open, false, "已知关联运行在详情验证前不展开完整标识");
    identifiers.querySelector("summary")!.click();
    assert.equal(identifiers.open, true, "详情验证前仍可手动查看标识");
    identifiers.querySelector("summary")!.click();
    assert.ok(byLabel(mounted.container, "任务详情 T-30"), "任务页仍在");
    assert.ok(findButton(mounted.container, "返回列表"), "返回入口仍在");

    resolveNext!(ledgerDetail(current, { attempts: [] }));
    await waitFor(() => textOf(mounted.container).includes("验收要求：测试通过"), "新详情恢复");
    assert.equal(meta().includes("版本 3"), true);
    assert.equal(meta().includes("run-new"), true);
  } finally {
    mounted.unmount();
  }
});

test("worker task graph: final acceptance keeps the last loaded header while its detail is in flight", async () => {
  const waiting = graphTask({
    taskId: "T-90", taskName: "终验任务", status: "waiting", version: 4,
    workerId: null, runId: null, engine: null, runStatus: null,
    updatedAt: "2026-12-02T10:00:00.000Z",
  });
  const running: WorkerTaskGraphItem = {
    ...waiting, status: "running", workerId: "worker-90", runId: "run-90",
    engine: "pi", runStatus: "running", startedAt: "2026-12-02T10:00:30.000Z",
    updatedAt: "2026-12-02T10:00:31.000Z",
  };
  let phase: "waiting" | "running" | "accepted" = "waiting";
  let detailReads = 0;
  let resolveFinal: ((value: unknown) => void) | undefined;
  const mounted = await mountPlugin({
    state: () => snapshot({
      workers: [],
      liveTasks: phase === "accepted"
        ? []
        : [phase === "running" ? running : waiting],
    }),
    task: () => {
      detailReads += 1;
      if (phase === "accepted")
        return new Promise((resolve) => { resolveFinal = resolve; });
      return ledgerDetail(phase === "running" ? running : waiting, { attempts: [] });
    },
  });
  try {
    await waitFor(() => Boolean(byLabel(mounted.container, "运行中的任务")), "任务图");
    graphNode(mounted.container, "终验任务").click();
    await waitFor(() => Boolean(byLabel(mounted.container, "任务详情 T-90")), "任务页");
    phase = "running";
    await waitFor(
      () => {
        const page = taskDetail(mounted.container);
        return textOf(page?.querySelector(".worker-status")) === "已派发" &&
          Boolean(page?.querySelector(".worker-task-detail"));
      },
      "运行详情已加载",
      6000,
    );
    phase = "accepted";
    await waitFor(
      () => detailReads >= 3 && Boolean(resolveFinal),
      "最终详情在途",
      6000,
    );
    assert.equal(
      textOf(taskDetail(mounted.container)?.querySelector(".worker-status")),
      "已派发",
      "live 消失后不退回打开时的等待中",
    );
    resolveFinal!(ledgerDetail({ ...waiting, status: "accepted" }, { attempts: [] }));
    await waitFor(
      () => textOf(taskDetail(mounted.container)?.querySelector(".worker-status")) === "已验收",
      "最终验收页首",
    );
  } finally {
    mounted.unmount();
  }
});

test("worker task graph: a phone-width single column keeps same-name deploy targets after rotation", async () => {
  const now = Date.now();
  const upstream = graphTask({
    taskId: "T-02", taskName: "准备生产环境",
    status: "accepted", workerId: null, runId: null,
    engine: "codex-magpie", runStatus: null,
  });
  const ios = graphTask({
    taskId: "deploy-ios-prod", taskName: "部署生产环境",
    status: "running", workerId: "worker-ios", runId: "run-ios",
    engine: "codex-magpie", runStatus: "running",
    startedAt: new Date(now - 60_000).toISOString(),
    dependsOn: ["T-02"],
  });
  const web = graphTask({
    taskId: "deploy-web-prod", taskName: "部署生产环境",
    status: "running", workerId: "worker-web", runId: "run-web",
    engine: "pi", runStatus: "running",
    startedAt: new Date(now - 30_000).toISOString(),
    dependsOn: ["T-02"],
  });
  const tasks = [upstream, ios, web];
  const mounted = await mountPlugin({
    state: () => snapshot({ workers: [], liveTasks: tasks }),
    task: (id) => ledgerDetail(tasks.find((item) => item.taskId === id)!, { attempts: [] }),
  });
  try {
    await waitFor(() => Boolean(byLabel(mounted.container, "运行中的任务")), "任务图");

    // jsdom reports no layout; reacquire the live container after detail remounts the list.
    const cardId = (node: HTMLElement) => textOf(node.querySelector(".worker-task-graph-node-id")!);
    const placement = () => {
      const stage = liveGraph(mounted.container).querySelector(".worker-task-graph-stage")!;
      const a = graphCard(mounted.container, ios.taskId);
      const b = graphCard(mounted.container, web.taskId);
      return {
        vertical: stage.classList.contains("worker-task-graph-stage-vertical"),
        sameTop: a.style.top === b.style.top,
        sameLeft: a.style.left === b.style.left,
        topOrder: Number.parseFloat(a.style.top) < Number.parseFloat(b.style.top),
      };
    };
    const doc = mounted.container.ownerDocument;

    setGraphWidth(mounted.container, 338);
    await waitFor(() => {
      const p = placement();
      return p.vertical && p.sameTop && !p.sameLeft;
    }, "338px 两列竖图");
    const focused = graphCard(mounted.container, ios.taskId);
    focused.focus();
    assert.equal(doc.activeElement, focused, "图节点可聚焦");

    setGraphWidth(mounted.container, 1100);
    await waitFor(() => {
      const p = placement();
      return !p.vertical && p.sameLeft && !p.sameTop;
    }, "1100px 横图");
    assert.equal(doc.activeElement, focused, "切换布局后焦点不变");
    assert.equal(cardId(graphCard(mounted.container, ios.taskId)), ios.taskId, "横图显示完整任务编号");
    assert.equal(cardId(graphCard(mounted.container, web.taskId)), web.taskId, "横图显示另一个完整编号");
    assert.ok(textOf(graphCard(mounted.container, upstream.taskId)).includes("Codex Magpie"));

    setGraphWidth(mounted.container, 145);
    await waitFor(() => {
      const p = placement();
      return p.vertical && p.sameLeft && !p.sameTop && p.topOrder;
    }, "145px 单列竖图");
    assert.equal(doc.activeElement, focused, "单列布局后焦点不变");
    const iosText = cardId(graphCard(mounted.container, ios.taskId));
    const webText = cardId(graphCard(mounted.container, web.taskId));
    assert.ok(iosText.includes("ios") && !iosText.includes("…"), "窄幅实际编号含 ios");
    assert.ok(webText.includes("web") && !webText.includes("…"), "窄幅实际编号含 web");
    const iosTop = parseFloat(graphCard(mounted.container, ios.taskId).style.top);
    const webTop = parseFloat(graphCard(mounted.container, web.taskId).style.top);
    assert.ok(iosTop < webTop, "单列按拓扑顺序排列同名任务");
    assert.equal(
      [...liveGraph(mounted.container).querySelectorAll("path[marker-end]")].length,
      2,
      "单列仍绘制两条真实依赖走线",
    );

    const iosPath = "/tasks/" + ios.taskId + "?projectId=project-a&parentSessionId=session-1";
    const webPath = "/tasks/" + web.taskId + "?projectId=project-a&parentSessionId=session-1";
    graphCard(mounted.container, ios.taskId).click();
    await waitFor(() => Boolean(byLabel(mounted.container, "任务详情 " + ios.taskId)), "单列点图打开任务");
    assert.equal(callsTo(mounted, iosPath).length, 1, "旋转后点图使用完整任务与范围");
    button(mounted.container, "返回列表").click();
    await waitFor(() => !taskDetail(mounted.container), "从任务页返回列表");

    setGraphWidth(mounted.container, 338);
    await waitFor(() => {
      const p = placement();
      return p.vertical && p.sameTop && !p.sameLeft;
    }, "恢复两列竖图");
    graphCard(mounted.container, web.taskId).click();
    await waitFor(() => Boolean(byLabel(mounted.container, "任务详情 " + web.taskId)), "点另一个同名任务");
    assert.equal(callsTo(mounted, webPath).length, 1, "另一个同名任务也打开自己的范围");
  } finally {
    mounted.unmount();
  }
});

test("worker task graph: repeated long and emoji task ids stay whole and open their exact task", async () => {
  const smokeIds = [
    "ios-production-release-smoke-1",
    "ios-production-release-smoke-2",
    "web-production-release-smoke-1",
    "web-production-release-smoke-2",
  ];
  const buildIds = ["构建-🚀", "构建-🚧"];
  const desktopIds = [
    "deploy-prod-ios-release-candidate-1",
    "deploy-prod-web-release-candidate-1",
  ];
  const specs = [
    ...smokeIds.map((taskId) => ({ taskId, taskName: "运行冒烟测试" })),
    ...buildIds.map((taskId) => ({ taskId, taskName: "构建" })),
    ...desktopIds.map((taskId) => ({ taskId, taskName: "发布候选部署" })),
  ];
  const tasks = specs.map((spec, index) => graphTask({
    ...spec,
    status: "running",
    workerId: "worker-" + index,
    runId: "run-" + index,
    engine: "pi",
    runStatus: "running",
  }));
  const phoneTasks = tasks.slice(0, smokeIds.length + buildIds.length);
  const desktopTasks = tasks.slice(phoneTasks.length);
  const mounted = await mountPlugin({
    state: () => snapshot({ workers: [], liveTasks: tasks }),
    task: (id) => ledgerDetail(tasks.find((item) => item.taskId === id)!, { attempts: [] }),
  });
  try {
    await waitFor(() => Boolean(byLabel(mounted.container, "运行中的任务")), "任务图");
    setGraphWidth(mounted.container, 338);
    await waitFor(() => {
      const stage = liveGraph(mounted.container).querySelector(".worker-task-graph-stage");
      return Boolean(stage?.classList.contains("worker-task-graph-stage-vertical")) &&
        tasks.every((task) => textOf(liveGraph(mounted.container)).includes(task.taskId));
    }, "338px 重复编号竖图");

    const view = mounted.dom.window;
    const visibleTextNodes = (element: HTMLElement) => {
      const walker = view.document.createTreeWalker(element, 4);
      const parts: string[] = [];
      while (walker.nextNode()) {
        const node = walker.currentNode as Text;
        const parent = node.parentElement;
        if (!parent) continue;
        const style = view.getComputedStyle(parent);
        if (parent.hidden || style.display === "none" || style.visibility === "hidden") continue;
        parts.push(node.data);
      }
      return parts;
    };
    const assertWholeId = (element: HTMLElement, expected: string, label: string) => {
      const parts = visibleTextNodes(element);
      assert.equal(parts.join(""), expected, label + " 的完整编号");
      for (const part of parts) {
        assert.ok(!/[\uD800-\uDBFF]$/.test(part),
          label + " 把高代理项留在了前一个文本节点：" + JSON.stringify(part));
        assert.ok(!/^[\uDC00-\uDFFF]/.test(part),
          label + " 把低代理项留在了后一个文本节点：" + JSON.stringify(part));
      }
    };
    const assertWrappable = (element: HTMLElement, label: string) => {
      assert.notEqual(view.getComputedStyle(element).whiteSpace, "nowrap",
        label + " 的编号不应强制单行");
    };

    for (const task of phoneTasks) {
      const cardId = graphCard(mounted.container, task.taskId)
        .querySelector<HTMLElement>(".worker-task-graph-node-id")!;
      assertWholeId(cardId, task.taskId, "图卡 " + task.taskId);
      assertWrappable(cardId, "图卡 " + task.taskId);
    }

    setGraphWidth(mounted.container, 1100);
    await waitFor(() => {
      const stage = liveGraph(mounted.container).querySelector(".worker-task-graph-stage");
      return Boolean(stage) && !stage!.classList.contains("worker-task-graph-stage-vertical");
    }, "1100px 横图");
    for (const task of desktopTasks) {
      const cardId = graphCard(mounted.container, task.taskId)
        .querySelector<HTMLElement>(".worker-task-graph-node-id")!;
      assertWholeId(cardId, task.taskId, "桌面图卡 " + task.taskId);
    }
    const iosCandidate = desktopTasks[0]!;
    const webCandidate = desktopTasks[1]!;
    assert.notEqual(
      textOf(graphCard(mounted.container, iosCandidate.taskId)
        .querySelector(".worker-task-graph-node-id")!),
      textOf(graphCard(mounted.container, webCandidate.taskId)
        .querySelector(".worker-task-graph-node-id")!),
      "同头同尾的桌面图卡仍可区分",
    );

    const unicodeId = buildIds[0]!;
    const unicodePath = "/tasks/" + encodeURIComponent(unicodeId) +
      "?projectId=project-a&parentSessionId=session-1";
    graphCard(mounted.container, unicodeId).click();
    await waitFor(() => Boolean(byLabel(mounted.container, "任务详情 " + unicodeId)), "Unicode 编号任务页");
    assert.equal(callsTo(mounted, unicodePath).length, 1, "Unicode 编号按完整任务与范围编码");
  } finally {
    mounted.unmount();
  }
});

test("worker task graph: identical task ids stay scoped by parent session", async () => {
  const a = graphTask({
    projectId: "project-a", parentSessionId: "session-1", taskId: "T-1",
    taskName: "会话甲任务", status: "review", workerId: null, runId: null,
  });
  const b = graphTask({
    projectId: "project-b", parentSessionId: "session-2", taskId: "T-1",
    taskName: "会话乙任务", status: "waiting", workerId: null, runId: null,
  });
  const mounted = await mountPlugin({
    state: (path) => {
      const params = new URLSearchParams(path.split("?")[1]);
      if (params.get("parentSessionId") === "session-1")
        return snapshot({ workers: [], liveTasks: [a] });
      if (params.get("projectId") === "project-b")
        return snapshot({ workers: [], liveTasks: [b] });
      return snapshot({ workers: [], liveTasks: [a, b] });
    },
    task: (_id, path) => path.includes("session-2") ? ledgerDetail(b) : ledgerDetail(a),
  });
  try {
    await waitFor(() => Boolean(byLabel(mounted.container, "运行中的任务")), "初始会话任务");
    (byLabel(mounted.container, "范围：全部") as HTMLButtonElement).click();
    await waitFor(() => {
      const graph = byLabel(mounted.container, "运行中的任务");
      return Boolean(graph) && textOf(graph).includes("会话甲任务") &&
        textOf(graph).includes("会话乙任务");
    }, "全部范围的两条同名任务");

    graphNode(mounted.container, "会话甲任务").click();
    await waitFor(() => Boolean(taskDetail(mounted.container)), "会话甲任务页");
    assert.equal(taskTitle(taskDetail(mounted.container)!), "会话甲任务");
    const aIdentifiers = taskDetail(mounted.container)!.querySelector(".worker-task-identifiers");
    assert.ok(aIdentifiers);
    const aIdentity = [...aIdentifiers.querySelectorAll(".worker-task-meta > span")].map(textOf);
    assert.ok(aIdentity.includes("项目 project-a") && aIdentity.includes("父会话 session-1"));
    assert.ok(!aIdentity.includes("项目 project-b") && !aIdentity.includes("父会话 session-2"));
    assert.ok(mounted.calls.some((call) =>
      call.path === "/tasks/T-1?projectId=project-a&parentSessionId=session-1"));
    button(mounted.container, "返回列表").click();
    await waitFor(() => !taskDetail(mounted.container), "返回全部列表");

    graphNode(mounted.container, "会话乙任务").click();
    await waitFor(() => Boolean(taskDetail(mounted.container)), "会话乙任务页");
    assert.equal(taskTitle(taskDetail(mounted.container)!), "会话乙任务");
    const bIdentifiers = taskDetail(mounted.container)!.querySelector(".worker-task-identifiers");
    assert.ok(bIdentifiers);
    const bIdentity = [...bIdentifiers.querySelectorAll(".worker-task-meta > span")].map(textOf);
    assert.ok(bIdentity.includes("项目 project-b") && bIdentity.includes("父会话 session-2"));
    assert.ok(!bIdentity.includes("项目 project-a") && !bIdentity.includes("父会话 session-1"));
    assert.ok(mounted.calls.some((call) =>
      call.path === "/tasks/T-1?projectId=project-b&parentSessionId=session-2"));
    button(mounted.container, "返回列表").click();
    await waitFor(() => !taskDetail(mounted.container), "返回全部列表");
    assert.equal((byLabel(mounted.container, "范围：全部") as HTMLButtonElement).getAttribute("aria-pressed"), "true",
      "返回后范围选择仍可复查");
  } finally {
    mounted.unmount();
  }
});

test("worker task graph: a scope switch drops an older graph response", async () => {
  const current = graphTask({
    projectId: "project-a", parentSessionId: "session-1", taskId: "T-1",
    taskName: "当前项目任务", status: "review", workerId: null, runId: null,
  });
  const stale = graphTask({
    projectId: "project-b", parentSessionId: "session-2", taskId: "T-9",
    taskName: "旧范围任务", status: "waiting", workerId: null, runId: null,
  });
  let resolveAll: ((value: unknown) => void) | undefined;
  const mounted = await mountPlugin({
    state: (path) => {
      const params = new URLSearchParams(path.split("?")[1]);
      if (!params.has("projectId"))
        return new Promise((resolve) => { resolveAll = resolve; });
      return snapshot({ workers: [], liveTasks: [current] });
    },
  });
  try {
    await waitFor(() => Boolean(byLabel(mounted.container, "运行中的任务")), "当前会话任务图");
    assert.ok(graphNode(mounted.container, "当前项目任务"));
    (byLabel(mounted.container, "范围：全部") as HTMLButtonElement).click();
    await waitFor(() => Boolean(resolveAll), "全部范围响应在途");
    (byLabel(mounted.container, "范围：当前项目") as HTMLButtonElement).click();
    await waitFor(() => Boolean(byLabel(mounted.container, "运行中的任务")), "当前项目任务图");
    assert.ok(graphNode(mounted.container, "当前项目任务"));
    resolveAll!(snapshot({ workers: [], liveTasks: [stale] }));
    await delay(60);
    assert.equal(textOf(mounted.container).includes("旧范围任务"), false,
      "旧范围的图响应不能覆盖当前范围");
    assert.ok(textOf(mounted.container).includes("当前项目任务"));
  } finally {
    mounted.unmount();
  }
});

test("worker task graph: an open task keeps one read for an unchanged overview, then follows same-version handoff and final acceptance", async () => {
  const waiting = graphTask({
    taskId: "T-20", taskName: "动态任务", status: "waiting", version: 4,
    workerId: null, runId: null, engine: null, runStatus: null,
    updatedAt: "2026-12-02T10:00:00.000Z",
  });
  const running: WorkerTaskGraphItem = {
    ...waiting, status: "running", workerId: "worker-20", runId: "run-20",
    engine: "pi", runStatus: "running", startedAt: "2026-12-02T10:00:30.000Z",
    updatedAt: "2026-12-02T10:00:31.000Z",
  };
  const accepted: WorkerTaskGraphItem = {
    ...waiting, status: "accepted", updatedAt: "2026-12-02T10:00:59.000Z",
  };
  const assignedRun = run({ id: "run-20", workerId: "worker-20" });
  const withReport = (task: WorkerTaskGraphItem, report: string, evidence: string[]) => {
    const detail = ledgerDetail(task, { report, attempts: [] });
    detail.task = {
      ...detail.task,
      conclusion: report,
      verification: "动态验证",
      evidence,
    };
    return detail;
  };
  const details = {
    waiting: withReport(waiting, "初始报告", ["初始证据"]),
    running: withReport(running, "补交报告", ["补交证据"]),
    accepted: withReport(accepted, "最终报告", ["最终证据"]),
  };
  let phase: keyof typeof details = "waiting";
  let detailReads = 0;
  const detailPath = "/tasks/T-20?projectId=project-a&parentSessionId=session-1";
  const mounted = await mountPlugin({
    state: () => snapshot({
      workers: [],
      liveTasks: phase === "accepted" ? [] : [phase === "waiting" ? waiting : running],
    }),
    task: (id, path) => {
      detailReads += 1;
      assert.equal(id, "T-20");
      assert.equal(path, detailPath);
      return details[phase];
    },
    detail: (id) => ({ worker: worker({ id, type: "pi", latestRun: assignedRun }), runs: [assignedRun] }),
    input: () => ({ prompt: "分配后的真实运行输入" }),
  });
  try {
    await waitFor(() => Boolean(byLabel(mounted.container, "运行中的任务")), "动态任务图");
    graphNode(mounted.container, "动态任务").click();
    await waitFor(() => Boolean(byLabel(mounted.container, "任务详情 T-20")) &&
      textOf(taskDetail(mounted.container)).includes("初始报告"), "首次完整详情");
    assert.equal(detailReads, 1);
    assert.equal(callsTo(mounted, detailPath).length, 1);
    assert.equal(taskDetail(mounted.container)!.querySelector(".worker-console"), null);
    assert.equal(mounted.calls.some((call) => call.path.startsWith("/workers/")), false);

    // The same visible overview row (same scope, task, version, status, run and updatedAt)
    // is a new poll response, not a new detail revision: the already-read report stays.
    await waitFor(() => stateCalls(mounted).length >= 2, "同一概览再次轮询", 6000);
    await delay(120);
    assert.equal(detailReads, 1, "相同 updatedAt 不应重复读取详情");
    assert.ok(textOf(taskDetail(mounted.container)).includes("初始报告"));

    // A same-version resubmission changes only updatedAt; the page follows the new report.
    phase = "running";
    await waitFor(() => detailReads === 2, "同版本补交后读取新详情", 6000);
    await waitFor(() => textOf(taskDetail(mounted.container)).includes("补交报告"), "补交报告");
    assert.equal(textOf(taskDetail(mounted.container)!.querySelector(".worker-status")), "已派发");
    assert.ok(textOf(taskDetail(mounted.container)).includes("补交证据"));
    assert.equal(textOf(taskDetail(mounted.container)).includes("初始报告"), false);
    await waitFor(() => textOf(taskDetail(mounted.container)?.querySelector(".worker-conv"))
      .includes("分配后的真实运行输入"), "等待任务派发后直接显示运行");
    assert.ok(callsTo(mounted, "/workers/worker-20/input?runId=run-20").length);

    // Acceptance closes the last live task. The open page must still read and show the
    // accepted final result rather than staying on the last live running summary.
    phase = "accepted";
    await waitFor(() => detailReads === 3, "验收关闭后读取最终详情", 6000);
    await waitFor(() => textOf(taskDetail(mounted.container)).includes("最终报告"), "最终报告");
    assert.equal(textOf(taskDetail(mounted.container)!.querySelector(".worker-status")), "已验收");
    assert.ok(textOf(taskDetail(mounted.container)).includes("最终证据"));
    assert.equal(mounted.calls.filter((call) => call.path === detailPath).length, 3);
  } finally {
    mounted.unmount();
  }
});

test("worker task graph: a real worker without a ledger row stays a graph node and opens its run", async () => {
  const live = worker({
    id: "worker-legacy", type: "codex", configId: "codex-default", configName: "Codex default",
    taskName: "旧 Worker 运行", latestRun: run({
      id: "run-legacy", workerId: "worker-legacy", taskName: "旧 Worker 运行", status: "running",
    }),
  });
  const mounted = await mountPlugin({
    state: () => snapshot({ workers: [live], liveTasks: [] }),
    detail: () => ({ worker: live, runs: [live.latestRun] }),
    logs: () => ({ text: "", nextCursor: null, done: true }),
  });
  try {
    await waitFor(() => Boolean(byLabel(mounted.container, "运行中的任务")), "空账本的任务视图");
    const node = graphNode(mounted.container, "旧 Worker 运行");
    assert.ok(textOf(node).includes("Codex"));
    node.click();
    await waitFor(() => mounted.calls.some((call) => call.path === "/workers/worker-legacy"), "Worker 详情");
    await waitFor(() => mounted.calls.some((call) =>
      call.path.includes("/logs?") && call.path.includes("runId=run-legacy")), "打开该 Worker 的真实运行");
    assert.ok(textOf(mounted.container).includes("旧 Worker 运行"));
    button(mounted.container, "返回列表").click();
    await waitFor(() => Boolean(byLabel(mounted.container, "运行中的任务")), "返回任务图");
  } finally {
    mounted.unmount();
  }
});

test("DOM: switching context drops the old in-flight state response", async () => {
  const waiting = new Map<string, (value: unknown) => void>();
  const mounted = await mountPlugin({
    state: (path) =>
      new Promise((resolve) => {
        waiting.set(path, resolve);
      }),
  });
  try {
    await waitFor(() => waiting.size === 1, "首个 state 请求");
    const firstPath = [...waiting.keys()][0]!;
    assert.equal(
      firstPath,
      "/state?view=overview&projectId=project-a&parentSessionId=session-1",
    );
    mounted.emit({
      theme: "light",
      project: { name: "project-b", path: "/tmp/project-b" },
      session: { id: "session-2", title: "另一个会话" },
    });
    await waitFor(() => waiting.size === 2, "新上下文的 state 请求");
    const secondPath = [...waiting.keys()][1]!;
    assert.equal(
      secondPath,
      "/state?view=overview&projectId=project-b&parentSessionId=session-2",
    );
    // The new context resolves first; the superseded response must never overwrite it.
    waiting.get(secondPath)!(
      snapshot({
        workers: [
          worker({
            id: "worker-b",
            taskName: "任务 B",
            projectId: "project-b",
            parentSessionId: "session-2",
            latestRun: run({
              id: "run-b",
              workerId: "worker-b",
              nativeSessionId: "native-b",
            }),
          }),
        ],
      }),
    );
    await waitFor(() => textOf(mounted.container).includes("任务 B"), "新任务");
    waiting.get(firstPath)!(
      snapshot({
        workers: [
          worker({ id: "worker-a", taskName: "任务 A" }),
        ],
      }),
    );
    await delay(80);
    assert.equal(textOf(mounted.container).includes("任务 A"), false);
    assert.equal(textOf(mounted.container).includes("任务 B"), true);
  } finally {
    mounted.unmount();
  }
});

test("DOM: unavailable scopes are disabled and scope switches change the query", async () => {
  const mounted = await mountPlugin({
    context: { theme: "light", project: null, session: null },
  });
  try {
    await waitFor(() => stateCalls(mounted).length === 1, "全部视图请求");
    assert.equal(stateCalls(mounted)[0]!.path, "/state?view=overview");
    assert.equal((byLabel(mounted.container, "范围：当前会话") as HTMLButtonElement).disabled, true);
    assert.equal((byLabel(mounted.container, "范围：当前项目") as HTMLButtonElement).disabled, true);
    assert.equal(
      byLabel(mounted.container, "范围：全部")!.getAttribute("aria-pressed"),
      "true",
    );
    mounted.emit({
      theme: "light",
      project: { name: "project-a", path: "/tmp/project-a" },
      session: null,
    });
    await waitFor(
      () =>
        !(byLabel(mounted.container, "范围：当前项目") as HTMLButtonElement)
          .disabled,
      "项目可用",
    );
    assert.equal(
      (byLabel(mounted.container, "范围：当前会话") as HTMLButtonElement).disabled,
      true,
    );
    assert.ok(!textOf(mounted.container).includes("会话视图已禁用"));
    (byLabel(mounted.container, "范围：当前项目") as HTMLButtonElement).click();
    await waitFor(
      () => stateCalls(mounted).at(-1)?.path === "/state?view=overview&projectId=project-a",
      "项目查询",
    );
    (byLabel(mounted.container, "范围：全部") as HTMLButtonElement).click();
    await waitFor(
      () => stateCalls(mounted).at(-1)?.path === "/state?view=overview",
      "全部查询",
    );
  } finally {
    mounted.unmount();
  }
});

test("DOM: unmount clears polling and the host context callback", async () => {
  const mounted = await mountPlugin();
  try {
    await waitFor(() => stateCalls(mounted).length === 1, "初始 state 请求");
    await waitFor(
      () => textOf(mounted.container).includes("任务一"),
      "初始状态",
    );
    assert.equal(mounted.listeners.size, 1);
    mounted.unmount();
    assert.equal(mounted.listeners.size, 0);
    await delay(2200);
    assert.equal(stateCalls(mounted).length, 1);
  } finally {
    mounted.unmount();
  }
});

test("DOM: current-session stop pauses auto wake for exactly that owner key", async () => {
  const mounted = await mountPlugin();
  try {
    await waitFor(
      () => Boolean(findButton(mounted.container, "停止本会话全部")),
      "列表",
    );
    button(mounted.container, "停止本会话全部").click();
    await waitFor(() => callsTo(mounted, "/cancel").length === 1, "取消请求");
    assert.deepEqual(callsTo(mounted, "/cancel")[0]!.body, {
      all: true,
      parentSessionId: "session-1",
      projectId: "project-a",
      pause: true,
    });
  } finally {
    mounted.unmount();
  }
});

test("DOM: per-worker cancel sends only that worker id", async () => {
  const mounted = await mountPlugin();
  try {
    await waitFor(
      () => Boolean(byLabel(mounted.container, "取消 任务一")),
      "取消按钮",
    );
    const cancel = byLabel(
      mounted.container,
      "取消 任务一",
    ) as HTMLButtonElement;
    assert.equal(textOf(cancel), "取消");
    assert.equal(cancel.querySelector("svg"), null, "取消是文字按钮");
    cancel.click();
    await waitFor(() => callsTo(mounted, "/cancel").length === 1, "取消请求");
    assert.deepEqual(callsTo(mounted, "/cancel")[0]!.body, {
      workerIds: ["worker-1"],
    });
    await waitFor(
      () => textOf(mounted.container).includes("已请求取消 任务一"),
      "取消提示",
    );
    const firstScreen = mounted.container.querySelector(".worker-first-screen")!;
    assert.ok(
      firstScreen.querySelector(".worker-notice")!.textContent!.includes(
        "已请求取消 任务一",
      ),
      "the notice joins the filled first screen instead of pushing it down",
    );
    assert.ok(
      firstScreen.contains(mounted.container.querySelector(".worker-card")),
      "the live card body stays in the first screen",
    );
    assert.deepEqual(callsTo(mounted, "/cancel")[0]!.body, {
      workerIds: ["worker-1"],
    });
  } finally {
    mounted.unmount();
  }
});

/** Clicks every visible "重试" button, used by the catalog failure tests. */
function retryButtons(root: ParentNode): HTMLButtonElement[] {
  return [...root.querySelectorAll("button")].filter(
    (item) => textOf(item).includes("重试"),
  );
}

function optionValues(select: HTMLSelectElement): string[] {
  return [...select.options].map((option) => option.value);
}

function optionLabels(select: HTMLSelectElement): string[] {
  return [...select.options].map((option) => textOf(option));
}

async function openSettings(mounted: Mounted) {
  await waitFor(() => {
    const entry = findButton(mounted.container, "Worker 设置");
    return entry !== undefined && !entry.disabled;
  }, "设置入口");
  button(mounted.container, "Worker 设置").click();
  await waitFor(
    () => Boolean(byLabel(mounted.container, "新增 Pi 配置")),
    "配置编辑器",
  );
}

test("DOM: wheel blurs focused concurrency without changing its value or blocking scroll", async () => {
  const mounted = await mountPlugin();
  try {
    await openSettings(mounted);
    configCards(mounted.container)[0]!.querySelector("summary")!.click();
    const input = byLabel(mounted.container, "配置 1 并发") as HTMLInputElement;
    input.focus();
    await typeInto(input, "5");
    assert.ok(input.ownerDocument.activeElement === input);

    const wheel = new mounted.dom.window.WheelEvent("wheel", {
      bubbles: true,
      cancelable: true,
      deltaY: 100,
    });
    input.dispatchEvent(wheel);
    assert.ok(input.ownerDocument.activeElement !== input);
    assert.equal(input.value, "5");
    assert.equal(wheel.defaultPrevented, false);
  } finally {
    mounted.unmount();
  }
});

test("DOM: configs can be added, cloned with hidden Codex values, deleted before save and saved whole", async () => {
  const mounted = await mountPlugin();
  try {
    await openSettings(mounted);

    // A not-yet-saved config can always be deleted again without touching the server.
    (byLabel(mounted.container, "新增 Antigravity 配置") as HTMLButtonElement).click();
    await waitFor(() => Boolean(byLabel(mounted.container, "配置 4 名称")), "新增配置");
    assert.equal(configCards(mounted.container)[3]!.open, false);
    assert.equal(
      (byLabel(mounted.container, "配置 4 名称") as HTMLInputElement).value,
      "agy#1",
    );
    await typeInto(
      byLabel(mounted.container, "配置 4 名称") as HTMLInputElement,
      "临时配置",
    );
    (byLabel(mounted.container, "配置 4 删除") as HTMLButtonElement).click();
    await waitFor(() => !byLabel(mounted.container, "配置 4 名称"), "删除未保存配置");
    assert.equal(callsTo(mounted, "/settings").length, 0);

    // Duplicating copies env and legacy extra args but assigns a fresh id and name.
    (byLabel(mounted.container, "新增 Pi 配置") as HTMLButtonElement).click();
    await waitFor(() => Boolean(byLabel(mounted.container, "配置 4 名称")), "新增 Pi 配置");
    await typeInto(
      byLabel(mounted.container, "配置 4 名称") as HTMLInputElement,
      "后备 Pi",
    );
    (byLabel(mounted.container, "配置 3 复制") as HTMLButtonElement).click();
    await waitFor(() => Boolean(byLabel(mounted.container, "配置 5 名称")), "复制 Codex 配置");
    assert.equal(configCards(mounted.container)[4]!.open, false);
    assert.equal(
      (byLabel(mounted.container, "配置 5 名称") as HTMLInputElement).value,
      "codex#1",
    );
    assert.equal(byLabel(mounted.container, "配置 5 Codex 环境变量"), null);
    assert.equal(
      (byLabel(mounted.container, "配置 5 模型") as HTMLSelectElement).value,
      "",
    );

    // ACP idle time uses the same form; its validated numeric edit rides the whole save.
    const acpIdleInput = byLabel(
      mounted.container,
      "空闲关闭时间（秒）",
    ) as HTMLInputElement;
    assert.equal(acpIdleInput.value, "300");
    assert.ok(
      textOf(mounted.container).includes(
        "AGY ACP 与 Codex Magpie 各自在最后一个任务释放后独立计时",
      ),
      "空闲关闭时间提示应说明两个引擎独立计时",
    );
    await typeInto(acpIdleInput, "42");

    // The copy becomes the explicit default and the whole document is saved atomically.
    (byLabel(mounted.container, "配置 5 设为默认") as HTMLButtonElement).click();
    const defaultSelect = byLabel(
      mounted.container,
      "默认 Worker 配置",
    ) as HTMLSelectElement;
    await waitFor(
      () =>
        [...defaultSelect.options]
          .find((option) => option.value === defaultSelect.value)
          ?.textContent?.includes("codex#1") === true,
      "复制配置设为默认",
    );
    button(mounted.container, "保存设置").click();
    await waitFor(() => callsTo(mounted, "/settings").length === 1, "保存请求");
    const body = callsTo(mounted, "/settings")[0]!.body as {
      configs: Array<Record<string, any>>;
      defaultConfigId: string;
      retentionDays: number;
      acpIdleTimeoutSeconds?: number;
    };
    assert.equal(body.retentionDays, 1);
    assert.equal(body.acpIdleTimeoutSeconds, 42);
    await waitFor(() => acpIdleInput.value === "42", "空闲关闭时间回填");
    assert.deepEqual(
      body.configs.map((config) => config.name),
      ["Agy default", "Pi default", "Codex default", "后备 Pi", "codex#1"],
    );
    assert.equal(new Set(body.configs.map((config) => config.id)).size, 5);
    const copied = body.configs[4]!;
    assert.notEqual(copied.id, "codex-default");
    assert.equal(body.defaultConfigId, copied.id);
    assert.deepEqual(copied.codex, {
      modelProvider: null,
      env: { CODEX_PROXY_BYPASS: "1" },
      legacyExtraArgs: ["-c", "model_provider=magpie"],
    });
    const added = body.configs[3]!;
    assert.deepEqual(
      { ...added, id: undefined },
      {
        id: undefined,
        name: "后备 Pi",
        type: "pi",
        enabled: true,
        roles: [],
        concurrency: 3,
        hardTimeoutSeconds: 600,
        model: null,
        effort: null,
      },
    );

    // Saving twice keeps every config id and the hidden Codex values stable.
    await waitFor(() => {
      const saveButton = findButton(mounted.container, "保存设置");
      return saveButton !== undefined && !saveButton.disabled;
    }, "首次保存完成");
    button(mounted.container, "保存设置").click();
    await waitFor(() => callsTo(mounted, "/settings").length === 2, "第二次保存");
    const second = callsTo(mounted, "/settings")[1]!.body as typeof body;
    assert.deepEqual(
      second.configs.map((config) => config.id),
      body.configs.map((config) => config.id),
    );
    assert.equal(second.defaultConfigId, body.defaultConfigId);
    assert.equal(second.acpIdleTimeoutSeconds, undefined);
    assert.deepEqual(second.configs[4]!.codex, copied.codex);
    assert.equal(second.configs[4]!.model, null);
  } finally {
    mounted.unmount();
  }
});

test("DOM: usage locks the engine, active runs block deletion, and disabling the default moves it", async () => {
  const usage = {
    "codex-default": { referenced: true, activeRuns: 1 },
    "pi-default": { referenced: true, activeRuns: 0 },
  };
  const mounted = await mountPlugin({
    state: () => snapshot({ configUsage: usage }),
  });
  try {
    await openSettings(mounted);

    assert.equal(
      (byLabel(mounted.container, "配置 3 执行引擎") as HTMLSelectElement).disabled,
      true,
    );
    assert.equal(
      (byLabel(mounted.container, "配置 3 删除") as HTMLButtonElement).disabled,
      true,
    );
    assert.equal(
      (byLabel(mounted.container, "配置 1 执行引擎") as HTMLSelectElement).disabled,
      false,
    );
    // A referenced config without active runs can still be deleted; history is kept.
    assert.equal(
      (byLabel(mounted.container, "配置 2 删除") as HTMLButtonElement).disabled,
      false,
    );
    assert.ok(textOf(mounted.container).includes("删除只移除配置"));
    (byLabel(mounted.container, "配置 2 删除") as HTMLButtonElement).click();
    await waitFor(() => !byLabel(mounted.container, "配置 3 名称"), "删除 Pi 配置");

    // Disabling the default selects the next enabled config as the new default.
    (byLabel(mounted.container, "配置 1 启用") as HTMLInputElement).click();
    await waitFor(
      () =>
        (byLabel(mounted.container, "默认 Worker 配置") as HTMLSelectElement).value ===
        "codex-default",
      "默认自动切换",
    );
    // Active runs do not prevent disabling; they only prevent deletion.
    (byLabel(mounted.container, "配置 2 启用") as HTMLInputElement).click();
    await waitFor(
      () => textOf(mounted.container).includes("至少需要启用一个 Worker 配置"),
      "全部停用错误",
    );
    assert.equal(button(mounted.container, "保存设置").disabled, true);
    (byLabel(mounted.container, "配置 1 启用") as HTMLInputElement).click();
    await waitFor(
      () => (byLabel(mounted.container, "配置 1 启用") as HTMLInputElement).checked,
      "恢复启用",
    );
    (byLabel(mounted.container, "配置 1 设为默认") as HTMLButtonElement).click();
    await waitFor(
      () => (byLabel(mounted.container, "默认 Worker 配置") as HTMLSelectElement).value === "agy-default",
      "默认切回 Agy",
    );
    button(mounted.container, "保存设置").click();
    await waitFor(() => callsTo(mounted, "/settings").length === 1, "停用后保存");
    const body = callsTo(mounted, "/settings")[0]!.body as {
      configs: Array<{ id: string; enabled: boolean }>;
      defaultConfigId: string;
    };
    assert.deepEqual(
      body.configs.map((config) => config.id),
      ["agy-default", "codex-default"],
    );
    assert.deepEqual(
      body.configs.map((config) => [config.id, config.enabled]),
      [
        ["agy-default", true],
        ["codex-default", false],
      ],
    );
    assert.equal(body.defaultConfigId, "agy-default");
  } finally {
    mounted.unmount();
  }
});

test("DOM: GeminiDock config is enabled by capability and saves only supported fields", async () => {
  const mounted = await mountPlugin({
    state: () =>
      snapshot({
        settings: {
          ...snapshot().settings,
          geminidockEnabled: true,
        },
      }),
    settings: (body) => ({
      ...(body as Record<string, unknown>),
      schemaVersion: 2,
      geminidockEnabled: true,
      acpIdleTimeoutSeconds: 300,
      softReminderSeconds: 600,
      softReminderSteps: 20,
      hardTimeoutSeconds: null,
    }),
  });
  try {
    await openSettings(mounted);
    const add = byLabel(
      mounted.container,
      "新增 GeminiDock 配置",
    ) as HTMLButtonElement;
    assert.ok(add, "capability on shows the GeminiDock add button");
    add.click();
    await waitFor(
      () => Boolean(byLabel(mounted.container, "配置 4 名称")),
      "新增 GeminiDock 配置",
    );

    const name = byLabel(mounted.container, "配置 4 名称") as HTMLInputElement;
    const concurrency = byLabel(mounted.container, "配置 4 并发");
    const model = byLabel(
      mounted.container,
      "配置 4 模型",
    ) as HTMLInputElement;
    assert.equal(name.value, "geminidock#1");
    assert.equal(concurrency?.tagName, "INPUT");
    assert.equal((concurrency as HTMLInputElement).value, "1");
    assert.ok(textOf(mounted.container).includes("建议各实例设置一致"));
    assert.equal(model.tagName, "INPUT");
    assert.equal(model.type, "text");
    assert.equal(byLabel(mounted.container, "配置 4 reasoning"), null);
    assert.equal(byLabel(mounted.container, "配置 4 Codex 模型服务"), null);
    assert.equal(byLabel(mounted.container, "配置 4 Codex 环境变量"), null);
    assert.equal(
      mounted.container.querySelector('input[aria-label*="API"]'),
      null,
      "GeminiDock exposes no API-key control",
    );

    await typeInto(name, "GeminiDock 开发");
    await typeInto(model, "Neon");
    (byLabel(mounted.container, "配置 4 任务角色 开发") as HTMLInputElement).click();
    (byLabel(mounted.container, "配置 4 设为默认") as HTMLButtonElement).click();
    await waitFor(
      () =>
        (byLabel(mounted.container, "默认 Worker 配置") as HTMLSelectElement)
          .value !== "agy-default",
      "GeminiDock 设为默认",
    );
    button(mounted.container, "保存设置").click();
    await waitFor(
      () => callsTo(mounted, "/settings").length === 1,
      "保存 GeminiDock 配置",
    );

    const body = callsTo(mounted, "/settings")[0]!.body as {
      configs: Array<Record<string, unknown>>;
      defaultConfigId: string;
    };
    const saved = body.configs.at(-1)!;
    assert.equal(saved.name, "GeminiDock 开发");
    assert.equal(saved.type, "geminidock");
    assert.equal(saved.model, "Neon");
    assert.equal(saved.effort, null);
    assert.equal(saved.concurrency, 1);
    assert.deepEqual(saved.roles, ["development"]);
    assert.equal("codex" in saved, false);
    assert.equal("agy" in saved, false);
    assert.equal(body.defaultConfigId, saved.id);
  } finally {
    mounted.unmount();
  }
});

test("DOM: GeminiDock saves concurrency 2 and echoes it in settings and overview footer", async () => {
  const existing = geminidockConfig({
    id: "geminidock-default",
    name: "GeminiDock default",
    concurrency: 2,
  });
  const mounted = await mountPlugin({
    state: () =>
      snapshot({
        settings: {
          ...snapshot().settings,
          geminidockEnabled: true,
          configs: [...configDefaults(), existing],
          defaultConfigId: "agy-default",
        },
      }),
  });
  try {
    await openSettings(mounted);
    assert.ok(textOf(mounted.container).includes("GeminiDock 全局并发上限为 2"));
    const concurrency = byLabel(mounted.container, "配置 4 并发");
    assert.equal(concurrency?.tagName, "INPUT");
    assert.equal((concurrency as HTMLInputElement).value, "2");
    assert.ok(textOf(mounted.container).includes("全局并发 2"));
    assert.equal(button(mounted.container, "保存设置").disabled, false);
    button(mounted.container, "保存设置").click();
    await waitFor(
      () => callsTo(mounted, "/settings").length === 1,
      "保存 GeminiDock 并发 2",
    );
    const body = callsTo(mounted, "/settings")[0]!.body as {
      configs: Array<Record<string, unknown>>;
    };
    const saved = body.configs.find((item) => item.type === "geminidock")!;
    assert.equal(saved.concurrency, 2);
    button(mounted.container, "返回列表").click();
    await waitFor(
      () =>
        textOf(
          mounted.container.querySelector<HTMLElement>(
            ".worker-list-view .worker-footer",
          )!,
        ).includes("GeminiDock default 全局 2"),
      "概览页脚显示 GeminiDock 真实全局并发",
    );
  } finally {
    mounted.unmount();
  }
});

test("DOM: GeminiDock rejects non-positive or non-integer concurrency", async () => {
  const existing = geminidockConfig({
    id: "geminidock-default",
    name: "GeminiDock default",
    concurrency: 1,
  });
  const mounted = await mountPlugin({
    state: () =>
      snapshot({
        settings: {
          ...snapshot().settings,
          geminidockEnabled: true,
          configs: [...configDefaults(), existing],
          defaultConfigId: "agy-default",
        },
      }),
  });
  try {
    await openSettings(mounted);
    const concurrency = byLabel(
      mounted.container,
      "配置 4 并发",
    ) as HTMLInputElement;
    assert.equal(concurrency.tagName, "INPUT");
    assert.equal(concurrency.value, "1");
    for (const invalid of ["0", "-1", "1.5"]) {
      await typeInto(concurrency, invalid);
      await waitFor(
        () => textOf(mounted.container).includes("并发必须是大于 0 的整数。"),
        "GeminiDock 非法并发提示 " + invalid,
      );
      assert.equal(button(mounted.container, "保存设置").disabled, true);
    }
    assert.equal(callsTo(mounted, "/settings").length, 0);
  } finally {
    mounted.unmount();
  }
});

test("DOM: GeminiDock allows one config across add, copy and switch even when disabled", async () => {
  const existing = geminidockConfig({
    id: "gemini-existing",
    name: "停用的 GeminiDock",
    enabled: false,
  });
  const mounted = await mountPlugin({
    state: () =>
      snapshot({
        settings: {
          ...snapshot().settings,
          geminidockEnabled: true,
          configs: [...configDefaults(), existing],
          defaultConfigId: "agy-default",
        },
      }),
  });
  try {
    await openSettings(mounted);
    const addGemini = byLabel(
      mounted.container,
      "新增 GeminiDock 配置",
    ) as HTMLButtonElement;
    assert.equal(
      addGemini.disabled,
      true,
      "a disabled GeminiDock config still blocks adding another",
    );
    assert.ok(addGemini.title.includes("GeminiDock"));
    assert.equal(
      (byLabel(mounted.container, "配置 4 复制") as HTMLButtonElement).disabled,
      true,
      "GeminiDock config cannot be copied",
    );

    // Other engines keep their normal add and copy actions.
    assert.equal(
      (byLabel(mounted.container, "新增 Pi 配置") as HTMLButtonElement).disabled,
      false,
    );
    assert.equal(
      (byLabel(mounted.container, "配置 1 复制") as HTMLButtonElement).disabled,
      false,
    );

    // Switching another config's engine to GeminiDock is blocked while one exists.
    const engine = byLabel(
      mounted.container,
      "配置 1 执行引擎",
    ) as HTMLSelectElement;
    const geminiOption = [...engine.options].find(
      (option) => option.value === "geminidock",
    )!;
    assert.equal(geminiOption.disabled, true);

    // Deleting the existing GeminiDock allows adding one again.
    (byLabel(mounted.container, "配置 4 删除") as HTMLButtonElement).click();
    await waitFor(
      () => !byLabel(mounted.container, "配置 4 名称"),
      "删除 GeminiDock",
    );
    const addAgain = byLabel(
      mounted.container,
      "新增 GeminiDock 配置",
    ) as HTMLButtonElement;
    assert.equal(addAgain.disabled, false);
    const engineAfter = byLabel(
      mounted.container,
      "配置 1 执行引擎",
    ) as HTMLSelectElement;
    assert.equal(
      [...engineAfter.options].find((option) => option.value === "geminidock")!
        .disabled,
      false,
    );
    addAgain.click();
    await waitFor(
      () => Boolean(byLabel(mounted.container, "配置 4 名称")),
      "删除后新增 GeminiDock",
    );
    assert.equal(
      (byLabel(mounted.container, "配置 4 名称") as HTMLInputElement).value,
      "geminidock#1",
    );
    assert.equal(
      (byLabel(mounted.container, "新增 GeminiDock 配置") as HTMLButtonElement)
        .disabled,
      true,
    );
  } finally {
    mounted.unmount();
  }
});

test("DOM: switching another config to GeminiDock is allowed only while none exists", async () => {
  const mounted = await mountPlugin({
    state: () =>
      snapshot({
        settings: {
          ...snapshot().settings,
          geminidockEnabled: true,
        },
      }),
  });
  try {
    await openSettings(mounted);
    const engine = byLabel(
      mounted.container,
      "配置 1 执行引擎",
    ) as HTMLSelectElement;
    await typeInto(engine, "geminidock");
    await waitFor(
      () =>
        textOf(configCards(mounted.container)[0]!.querySelector("summary")).includes(
          "GeminiDock",
        ),
      "切换到 GeminiDock 引擎",
    );
    const concurrency = byLabel(mounted.container, "配置 1 并发");
    assert.equal(concurrency?.tagName, "INPUT");
    assert.equal((concurrency as HTMLInputElement).value, "1");
    assert.equal(
      (byLabel(mounted.container, "新增 GeminiDock 配置") as HTMLButtonElement)
        .disabled,
      true,
    );
    const otherEngine = byLabel(
      mounted.container,
      "配置 2 执行引擎",
    ) as HTMLSelectElement;
    assert.equal(
      [...otherEngine.options].find((option) => option.value === "geminidock")!
        .disabled,
      true,
    );
  } finally {
    mounted.unmount();
  }
});

test("DOM: GeminiDock off hides config entrypoints while preserving history, result and logs", async () => {
  const completed = run({
    id: "run-gemini",
    workerId: "worker-gemini",
    status: "completed",
    finishedAt: new Date().toISOString(),
    exitCode: 0,
    model: "Neon",
    provider: "google",
    effort: "high",
    nativeSessionId: "conv-123",
    nativeSessionFile: null,
    home: "/tmp/home",
    sessionsRoot: "/tmp/home/sessions/geminidock",
    finalText: "GeminiDock 结果正文",
    usage: null,
  });
  const record = worker({
    id: "worker-gemini",
    type: "geminidock",
    configId: "geminidock-default",
    configName: "GeminiDock 开发",
    taskName: "GeminiDock 任务",
    latestRun: completed,
  });
  const mounted = await mountPlugin({
    state: () =>
      snapshot({
        settings: {
          ...snapshot().settings,
          geminidockEnabled: false,
        },
        workers: [],
        finished: { items: [record], nextCursor: null },
      }),
    detail: () => ({ worker: record, runs: [completed] }),
    logs: (_id, pathAndQuery) =>
      pathAndQuery.includes("stream=stderr")
        ? { text: "gemini stderr", nextCursor: null, done: true }
        : {
            text: "/tmp/project-a/.gemini-task/t1/result.md\n",
            nextCursor: null,
            done: true,
          },
    input: () => ({ prompt: "请用 GeminiDock 执行" }),
  });
  try {
    await waitFor(
      () => textOf(mounted.container).includes("GeminiDock 任务"),
      "GeminiDock 历史记录",
    );
    assert.ok(textOf(mounted.container).includes("GeminiDock"));

    await openSettings(mounted);
    assert.equal(byLabel(mounted.container, "新增 GeminiDock 配置"), null);
    const engine = byLabel(
      mounted.container,
      "配置 1 执行引擎",
    ) as HTMLSelectElement;
    assert.equal(optionValues(engine).includes("geminidock"), false);
    const defaultSelect = byLabel(
      mounted.container,
      "默认 Worker 配置",
    ) as HTMLSelectElement;
    assert.equal(
      optionValues(defaultSelect).some((value) => value.includes("geminidock")),
      false,
    );

    button(mounted.container, "返回列表").click();
    await waitFor(
      () => Boolean(byLabel(mounted.container, "查看 GeminiDock 任务")),
      "返回历史列表",
    );
    (byLabel(mounted.container, "查看 GeminiDock 任务") as HTMLButtonElement).click();
    await waitFor(
      () => Boolean(mounted.container.querySelector(".worker-detail-grid")),
      "GeminiDock 详情",
    );
    const detailText = textOf(mounted.container.querySelector(".worker-detail-grid"));
    assert.ok(detailText.includes("GeminiDock"));
    assert.ok(detailText.includes("Neon"));
    assert.equal(detailText.includes("模型 / 推理强度"), false);
    assert.equal(detailText.includes("google"), false);
    assert.equal(detailText.includes("high"), false);
    assert.ok(detailText.includes("conv_id"));
    assert.ok(detailText.includes("conv-123"));
    assert.ok(detailText.includes("不适用（使用 conv_id）"));

    await waitFor(
      () => textOf(mounted.container).includes("GeminiDock 结果正文"),
      "GeminiDock result.md",
    );
    assert.ok(textOf(mounted.container).includes("对话来自 GeminiDock result.md"));
    findButton(mounted.container, "stdout")!.click();
    await waitFor(
      () => textOf(byLabel(mounted.container, "stdout 日志")).includes("result.md"),
      "GeminiDock stdout",
    );
    findButton(mounted.container, "stderr")!.click();
    await waitFor(
      () => textOf(byLabel(mounted.container, "stderr 日志")).includes("gemini stderr"),
      "GeminiDock stderr",
    );
  } finally {
    mounted.unmount();
  }
});

test("DOM: default Codex service resolves defaultProvider while explicit services use their own ids", async () => {
  const requested: string[] = [];
  const mounted = await mountPlugin({
    codexProviderModels: async (id) => {
      requested.push(id);
      return { modelProvider: id, models: CODEX_SERVICE_MODELS[id] ?? ["svc-" + id] };
    },
  });
  try {
    await openSettings(mounted);
    const codexProvider = byLabel(
      mounted.container,
      "配置 3 Codex 模型服务",
    ) as HTMLSelectElement;
    const codexModel = byLabel(mounted.container, "配置 3 模型") as HTMLSelectElement;
    const codexReasoning = byLabel(
      mounted.container,
      "配置 3 reasoning",
    ) as HTMLSelectElement;
    assert.equal(codexProvider.value, "");
    assert.equal(codexProvider.options[0]!.textContent, "使用默认模型服务");
    // Explicit Magpie is gone from normal Codex; it has its own engine now.
    assert.equal(
      optionValues(codexProvider).filter((value) => value === "magpie").length,
      0,
    );
    // "Use the default service" means the directory's magpie id, not the host metadata list.
    await waitFor(
      () => optionValues(codexModel).includes("magpie-fast"),
      "默认模型服务解析为 magpie",
    );
    assert.deepEqual(requested, ["magpie"]);
    assert.deepEqual(optionValues(codexModel), ["", "magpie-1", "magpie-fast"]);
    assert.deepEqual(optionValues(codexReasoning), [""]);
    await typeInto(codexModel, "magpie-fast");
    assert.equal(codexReasoning.value, "");

    // An explicit service switches id, clears model/effort and loads its own model list.
    await typeInto(codexProvider, "openai");
    await waitFor(
      () => optionValues(codexModel).includes("gpt-6-sol"),
      "显式服务模型",
    );
    assert.equal(codexProvider.value, "openai");
    assert.equal(codexModel.value, "");
    assert.equal(codexReasoning.value, "");
    assert.deepEqual(optionValues(codexModel), ["", "gpt-6-sol", "gpt-6-mini"]);
    assert.equal(
      optionLabels(codexModel)[optionValues(codexModel).indexOf("gpt-6-sol")],
      "GPT-6 Sol",
    );
    await typeInto(codexModel, "gpt-6-sol");
    await waitFor(
      () => optionValues(codexReasoning).includes("high"),
      "metadata reasoning",
    );
    await typeInto(codexReasoning, "high");

    // Returning to the default service clears model/effort again and reuses the cached magpie id.
    await typeInto(codexProvider, "");
    await waitFor(
      () => optionValues(codexModel).includes("magpie-1"),
      "切回默认服务",
    );
    assert.equal(codexModel.value, "");
    assert.equal(codexReasoning.value, "");
    assert.deepEqual(optionValues(codexModel), ["", "magpie-1", "magpie-fast"]);
    await typeInto(codexModel, "magpie-1");
    assert.deepEqual(optionValues(codexReasoning), [""]);
    assert.deepEqual(requested, ["magpie", "openai"]);

    // The first card is a real agy config: its model is a select, never a DSH text route.
    assert.equal(
      (byLabel(mounted.container, "配置 1 模型") as HTMLSelectElement).tagName,
      "SELECT",
    );
    assert.equal(callsTo(mounted, "/catalog/dsh").length, 0);

    // Pi keeps provider/model identity; a non-reasoning model does not claim thinking levels.
    const piModel = byLabel(mounted.container, "配置 2 模型") as HTMLSelectElement;
    const piReasoning = byLabel(
      mounted.container,
      "配置 2 reasoning",
    ) as HTMLSelectElement;
    assert.deepEqual(optionValues(piModel), [
      "",
      "anthropic/claude-sonnet",
      "openrouter/claude-sonnet",
    ]);
    await typeInto(piModel, "anthropic/claude-sonnet");
    await waitFor(
      () => optionValues(piReasoning).includes("high"),
      "Pi reasoning",
    );
    await typeInto(piReasoning, "high");
    await typeInto(piModel, "openrouter/claude-sonnet");
    await waitFor(
      () => !optionValues(piReasoning).includes("high"),
      "非 reasoning 模型",
    );
    assert.deepEqual(optionValues(piReasoning), ["", "off"]);
    assert.equal(piReasoning.value, "");
    assert.equal(callsTo(mounted, "/catalog/pi").length, 1);

    await waitFor(() => !button(mounted.container, "保存设置").disabled, "可保存");
    button(mounted.container, "保存设置").click();
    await waitFor(() => callsTo(mounted, "/settings").length === 1, "保存联动结果");
    const body = callsTo(mounted, "/settings")[0]!.body as {
      configs: Array<Record<string, any>>;
    };
    const byName = Object.fromEntries(
      body.configs.map((config) => [config.name, config]),
    );
    assert.equal(byName["Codex default"].model, "magpie-1");
    assert.equal(byName["Codex default"].effort, null);
    assert.equal(byName["Codex default"].codex.modelProvider, null);
    assert.equal(byName["Agy default"].model, null);
    assert.equal(byName["Agy default"].effort, null);
    assert.equal(byName["Pi default"].model, "openrouter/claude-sonnet");
    assert.equal(byName["Pi default"].effort, null);
  } finally {
    mounted.unmount();
  }
});

test("DOM: a stored legacy Magpie service stays hidden but is preserved on save", async () => {
  const settings = snapshot().settings as Record<string, unknown> & {
    configs: Array<Record<string, any>>;
  };
  settings.configs = configDefaults();
  settings.configs[2] = {
    ...settings.configs[2],
    model: "magpie-1",
    effort: "high",
    codex: { ...settings.configs[2].codex, modelProvider: "magpie" },
  };
  const mounted = await mountPlugin({ state: () => snapshot({ settings }) });
  try {
    await openSettings(mounted);
    const provider = byLabel(
      mounted.container,
      "配置 3 Codex 模型服务",
    ) as HTMLSelectElement;
    // The retired explicit service is not offered, but the draft keeps the stored value so the
    // backend can still recognize and migrate it instead of receiving a null selection.
    assert.equal(provider.value, "");
    assert.equal(
      optionValues(provider).filter((value) => value === "magpie").length,
      0,
    );
    const model = byLabel(mounted.container, "配置 3 模型") as HTMLSelectElement;
    await waitFor(() => optionValues(model).includes("magpie-1"), "默认服务模型");
    assert.equal(model.value, "magpie-1");
    assert.equal(
      (byLabel(mounted.container, "配置 3 reasoning") as HTMLSelectElement).value,
      "high",
    );
    await waitFor(() => !button(mounted.container, "保存设置").disabled, "可保存");
    button(mounted.container, "保存设置").click();
    await waitFor(() => callsTo(mounted, "/settings").length === 1, "保存旧 Magpie");
    const body = callsTo(mounted, "/settings")[0]!.body as {
      configs: Array<Record<string, any>>;
    };
    assert.equal(body.configs[2]!.codex.modelProvider, "magpie");
    assert.equal(body.configs[2]!.model, "magpie-1");
    assert.equal(body.configs[2]!.effort, "high");
  } finally {
    mounted.unmount();
  }
});

test("DOM: Codex Magpie is manually selectable, uses the fixed gateway catalog and saves model/effort", async () => {
  let failing = true;
  let calls = 0;
  const magpie = {
    id: "magpie-default",
    name: "Magpie default",
    type: "codex-magpie",
    enabled: true,
    roles: [],
    concurrency: 3,
    hardTimeoutSeconds: 600,
    model: null,
    effort: null,
  };
  const mounted = await mountPlugin({
    state: () =>
      snapshot({
        settings: {
          ...snapshot().settings,
          configs: [magpie],
          defaultConfigId: magpie.id,
        },
      }),
    codexProviderModels: async (id, source) => {
      calls += 1;
      assert.equal(id, "magpie");
      assert.equal(source, "gateway");
      if (failing) throw new Error("magpie gateway down");
      return {
        modelProvider: id,
        models: ["magpie-1", "magpie-keep", "magpie-2", "magpie-bare"],
        items: [
          {
            value: "magpie-1",
            label: "Magpie 1",
            effort: {
              values: [
                { value: "low", label: "Low" },
                { value: "high", label: "High" },
              ],
            },
          },
          {
            value: "magpie-2",
            label: "Magpie 2",
            effort: {
              values: [{ value: "medium", label: "Medium" }],
            },
          },
          {
            value: "magpie-keep",
            label: "Magpie keep",
            effort: {
              values: [
                { value: "medium", label: "Medium" },
                { value: "high", label: "High" },
              ],
            },
          },
          { value: "magpie-bare", label: "Magpie bare" },
        ],
      };
    },
  });
  try {
    await openSettings(mounted);
    assert.equal(
      (byLabel(mounted.container, "配置 1 执行引擎") as HTMLSelectElement).value,
      "codex-magpie",
    );
    assert.ok(textOf(mounted.container).includes("Codex Magpie"));
    assert.equal(byLabel(mounted.container, "配置 1 Codex 模型服务"), null);
    assert.equal(byLabel(mounted.container, "配置 1 Codex 环境变量"), null);

    (byLabel(mounted.container, "新增 Codex Magpie 配置") as HTMLButtonElement).click();
    await waitFor(
      () => Boolean(byLabel(mounted.container, "配置 2 执行引擎")),
      "手动新增 Magpie 配置",
    );
    assert.equal(
      (byLabel(mounted.container, "配置 2 执行引擎") as HTMLSelectElement).value,
      "codex-magpie",
    );
    assert.equal(byLabel(mounted.container, "配置 2 Codex 模型服务"), null);
    assert.equal(byLabel(mounted.container, "配置 2 Codex 环境变量"), null);
    (byLabel(mounted.container, "配置 2 删除") as HTMLButtonElement).click();
    await waitFor(
      () => !byLabel(mounted.container, "配置 2 执行引擎"),
      "删除临时 Magpie 配置",
    );

    await waitFor(
      () => textOf(mounted.container).includes("magpie gateway down"),
      "网关失败",
    );
    assert.equal(calls, 1);
    const failedModel = byLabel(
      mounted.container,
      "配置 1 模型",
    ) as HTMLSelectElement;
    failedModel.focus();
    failedModel.click();
    await delay(20);
    assert.equal(calls, 1, "失败后聚焦 Magpie 模型不应自动重试");
    failing = false;
    const alert = [...mounted.container.querySelectorAll('[role="alert"]')].find(
      (node) => textOf(node).includes("magpie gateway down"),
    )!;
    (alert.querySelector("button") as HTMLButtonElement).click();
    await waitFor(() => calls === 2, "失败可立即重试");

    const model = byLabel(mounted.container, "配置 1 模型") as HTMLSelectElement;
    await waitFor(() => optionValues(model).includes("magpie-1"), "magpie 模型");
    assert.deepEqual(optionValues(model), [
      "magpie-1",
      "magpie-keep",
      "magpie-2",
      "magpie-bare",
    ]);
    const reasoning = byLabel(
      mounted.container,
      "配置 1 reasoning",
    ) as HTMLSelectElement;
    await waitFor(
      () => optionValues(reasoning).includes("high"),
      "magpie effort",
    );
    assert.deepEqual(optionValues(reasoning), ["low", "high"]);
    // The select and a plain save both resolve the first gateway model and effort.
    assert.equal(model.value, "magpie-1");
    assert.equal(reasoning.value, "low");

    await waitFor(() => !button(mounted.container, "保存设置").disabled, "可保存");
    button(mounted.container, "保存设置").click();
    await waitFor(
      () => callsTo(mounted, "/settings").length === 1,
      "直接保存 Magpie 首选",
    );
    const firstBody = callsTo(mounted, "/settings")[0]!.body as {
      configs: Array<Record<string, any>>;
    };
    assert.equal(firstBody.configs[0]!.type, "codex-magpie");
    assert.equal(firstBody.configs[0]!.model, "magpie-1");
    assert.equal(firstBody.configs[0]!.effort, "low");
    assert.equal("codex" in firstBody.configs[0]!, false);

    // An explicit effort remains selectable and is saved as-is.
    await typeInto(reasoning, "high");
    button(mounted.container, "保存设置").click();
    await waitFor(
      () => callsTo(mounted, "/settings").length === 2,
      "保存 Magpie 显式 effort",
    );
    const body = callsTo(mounted, "/settings")[1]!.body as {
      configs: Array<Record<string, any>>;
    };
    assert.equal(body.configs[0]!.model, "magpie-1");
    assert.equal(body.configs[0]!.effort, "high");

    // Switching models keeps an effort the new model supports.
    await typeInto(model, "magpie-keep");
    await waitFor(() => reasoning.value === "high", "切换模型保留支持的档位");
    assert.deepEqual(optionValues(reasoning), ["medium", "high"]);
    button(mounted.container, "保存设置").click();
    await waitFor(
      () => callsTo(mounted, "/settings").length === 3,
      "保存切换后保留的 effort",
    );
    const kept = callsTo(mounted, "/settings")[2]!.body as {
      configs: Array<Record<string, any>>;
    };
    assert.equal(kept.configs[0]!.model, "magpie-keep");
    assert.equal(kept.configs[0]!.effort, "high");

    // An unsupported effort clears from the draft, so the new model's first level is shown and
    // saved.
    await typeInto(model, "magpie-2");
    await waitFor(() => reasoning.value === "medium", "切换模型后使用首档");
    assert.deepEqual(optionValues(reasoning), ["medium"]);
    button(mounted.container, "保存设置").click();
    await waitFor(
      () => callsTo(mounted, "/settings").length === 4,
      "保存切换模型后的首选 effort",
    );
    const switched = callsTo(mounted, "/settings")[3]!.body as {
      configs: Array<Record<string, any>>;
    };
    assert.equal(switched.configs[0]!.model, "magpie-2");
    assert.equal(switched.configs[0]!.effort, "medium");

    // A model with no effort levels leaves the draft null instead of reusing the old level.
    await typeInto(model, "magpie-bare");
    await waitFor(() => optionValues(reasoning).length === 0, "无档位模型");
    assert.equal(reasoning.value, "");
    button(mounted.container, "保存设置").click();
    await waitFor(
      () => callsTo(mounted, "/settings").length === 5,
      "保存无档位模型",
    );
    const bare = callsTo(mounted, "/settings")[4]!.body as {
      configs: Array<Record<string, any>>;
    };
    assert.equal(bare.configs[0]!.model, "magpie-bare");
    assert.equal(bare.configs[0]!.effort, null);
    assert.equal(calls, 2);
  } finally {
    mounted.unmount();
  }
});

test("DOM: Magpie catalogs are reused across settings reopen and reread only by the Magpie control", async () => {
  const magpieRequests: number[] = [];
  const configs = [
    {
      id: "magpie-default",
      name: "Magpie default",
      type: "codex-magpie",
      enabled: true,
      roles: [],
      concurrency: 3,
      hardTimeoutSeconds: 600,
      model: null,
      effort: null,
    },
    {
      id: "codex-openai",
      name: "OpenAI Codex",
      type: "codex",
      enabled: true,
      roles: [],
      concurrency: 3,
      hardTimeoutSeconds: 600,
      model: null,
      effort: null,
      codex: { modelProvider: "openai", env: {}, legacyExtraArgs: [] },
    },
  ];
  const mounted = await mountPlugin({
    state: () =>
      snapshot({
        settings: {
          ...snapshot().settings,
          configs,
          defaultConfigId: "magpie-default",
        },
      }),
    codexProviderModels: async (id) => {
      if (id === "magpie") magpieRequests.push(Date.now());
      return {
        modelProvider: id,
        models: id === "magpie" ? ["magpie-1"] : ["gpt-6-sol", "gpt-6-mini"],
      };
    },
  });
  const realNow = Date.now;
  let offset = 0;
  try {
    Date.now = () => realNow() + offset;
    await openSettings(mounted);
    await waitFor(() => magpieRequests.length === 1, "首次目录");

    // Closing and reopening settings within the TTL reuses the completed value.
    button(mounted.container, "返回列表").click();
    await openSettings(mounted);
    await waitFor(
      () =>
        optionValues(
          byLabel(mounted.container, "配置 1 模型") as HTMLSelectElement,
        ).includes("magpie-1"),
      "重开后复用模型",
    );
    await delay(20);
    assert.equal(magpieRequests.length, 1, "重开设置应复用仍新鲜的目录");

    const reused = byLabel(
      mounted.container,
      "配置 1 模型",
    ) as HTMLSelectElement;
    offset = 55_000;
    reused.focus();
    reused.click();
    await delay(20);
    assert.equal(magpieRequests.length, 1, "TTL 内聚焦或点击不应重读");

    // Another service's model control at the same time must not refresh Magpie.
    offset = 65_000;
    const openaiModel = byLabel(
      mounted.container,
      "配置 2 模型",
    ) as HTMLSelectElement;
    openaiModel.focus();
    openaiModel.click();
    await delay(20);
    assert.equal(magpieRequests.length, 1, "其他服务模型交互不应触发 Magpie 重读");

    // An already-focused Magpie select rereads on a repeated click after expiry.
    reused.click();
    await waitFor(() => magpieRequests.length === 2, "Magpie 过期后按需重读");
    assert.deepEqual(
      optionValues(reused),
      ["magpie-1"],
      "重读期间保留旧模型行",
    );

    // The refreshed value is cached again, so an immediate reopen does not refetch.
    button(mounted.container, "返回列表").click();
    offset = 70_000;
    await openSettings(mounted);
    await delay(20);
    assert.equal(magpieRequests.length, 2, "重读后的新结果应被重开复用");
  } finally {
    Date.now = realNow;
    mounted.unmount();
  }
});

test("DOM: Magpie catalog freshness starts at the host fetch instant", async () => {
  const realNow = Date.now;
  const requests: number[] = [];
  let offset = 0;
  // The host reused a cached listing fetched just over a minute ago: it is already stale even
  // though this client is about to receive it, so reopening must read the gateway again.
  let hostFetchedAt: number | undefined = realNow() - 65_000;
  const magpie = {
    id: "magpie-default",
    name: "Magpie default",
    type: "codex-magpie",
    enabled: true,
    roles: [],
    concurrency: 3,
    hardTimeoutSeconds: 600,
    model: null,
    effort: null,
  };
  const mounted = await mountPlugin({
    state: () =>
      snapshot({
        settings: {
          ...snapshot().settings,
          configs: [magpie],
          defaultConfigId: magpie.id,
        },
      }),
    codexProviderModels: async (id, source) => {
      assert.equal(id, "magpie");
      assert.equal(source, "gateway");
      requests.push(Date.now());
      return {
        modelProvider: id,
        models: ["magpie-1"],
        ...(hostFetchedAt === undefined ? {} : { fetchedAt: hostFetchedAt }),
      };
    },
  });
  try {
    Date.now = () => realNow() + offset;
    await openSettings(mounted);
    await waitFor(() => requests.length === 1, "首次目录");
    await waitFor(
      () =>
        optionValues(
          byLabel(mounted.container, "配置 1 模型") as HTMLSelectElement,
        ).includes("magpie-1"),
      "首次模型",
    );

    hostFetchedAt = realNow();
    button(mounted.container, "返回列表").click();
    await openSettings(mounted);
    await waitFor(
      () => requests.length === 2,
      "宿主已过期的 fetchedAt 不应被接收时间顺延",
    );

    // The new response carries a fresh host instant; its full 60s window starts there.
    const select = byLabel(mounted.container, "配置 1 模型") as HTMLSelectElement;
    await waitFor(() => optionValues(select).includes("magpie-1"), "重读模型");
    offset = 55_000;
    select.focus();
    select.click();
    await delay(20);
    assert.equal(requests.length, 2, "宿主 fetchedAt 后 55 秒仍应复用");
    offset = 65_000;
    select.click();
    await waitFor(() => requests.length === 3, "宿主 fetchedAt 过期后重读");
  } finally {
    Date.now = realNow;
    mounted.unmount();
  }
});

test("DOM: shared Magpie launch args backfill, save atomically and clear", async () => {
  const magpie = {
    id: "magpie-default",
    name: "Magpie default",
    type: "codex-magpie",
    enabled: true,
    roles: [],
    concurrency: 3,
    hardTimeoutSeconds: 600,
    model: "magpie-1",
    effort: "high",
  };
  const normal = {
    id: "codex-openai",
    name: "OpenAI Codex",
    type: "codex",
    enabled: true,
    roles: [],
    concurrency: 3,
    hardTimeoutSeconds: 600,
    model: "gpt-6-sol",
    effort: "high",
    codex: {
      modelProvider: "openai",
      env: { KEEP: "1" },
      legacyExtraArgs: ["--search"],
    },
  };
  const stored = "model_context_window=200000\nmodel_auto_compact_token_limit=160000";
  let failSave = false;
  const mounted = await mountPlugin({
    state: () =>
      snapshot({
        settings: {
          ...snapshot().settings,
          configs: [magpie, normal],
          defaultConfigId: magpie.id,
          codexMagpieExtraArgs: stored,
        },
      }),
    settings: (body) => {
      if (failSave) throw new Error("settings save failed");
      const input = body as Record<string, unknown>;
      return {
        acpIdleTimeoutSeconds: 300,
        ...input,
        schemaVersion: 2,
        softReminderSeconds: 600,
        softReminderSteps: 20,
        hardTimeoutSeconds: null,
      };
    },
    codexProviderModels: async (id, source) => {
      assert.equal(id, "magpie");
      assert.equal(source, "gateway");
      return { modelProvider: id, models: ["magpie-1"] };
    },
  });
  try {
    await openSettings(mounted);
    const label = "Codex Magpie 共用启动参数（每行一项）";
    const field = byLabel(mounted.container, label) as HTMLTextAreaElement;
    assert.ok(field, "共用启动参数输入框");
    assert.equal(field.value, stored, "现有读取值回填");
    assert.match(field.placeholder, /model_context_window=200000/);
    assert.match(field.placeholder, /model_auto_compact_token_limit=160000/);

    const edited =
      "model_context_window=300000\nmodel_auto_compact_token_limit=250000";
    await typeInto(field, edited);
    await waitFor(
      () => !button(mounted.container, "保存设置").disabled,
      "可保存共享参数",
    );
    button(mounted.container, "保存设置").click();
    await waitFor(
      () => callsTo(mounted, "/settings").length === 1,
      "保存共享参数",
    );
    const first = callsTo(mounted, "/settings")[0]!.body as {
      codexMagpieExtraArgs?: string;
      retentionDays?: number;
      configs: Array<Record<string, any>>;
    };
    assert.equal(first.codexMagpieExtraArgs, edited);
    assert.equal(first.retentionDays, 1, "常规设置仍在同一次请求中保存");
    assert.equal(first.configs.length, 2);
    assert.equal(first.configs[0]!.model, "magpie-1");
    assert.equal(first.configs[0]!.effort, "high", "保留已存 effort");
    assert.deepEqual(first.configs[1]!.codex, {
      modelProvider: "openai",
      env: { KEEP: "1" },
      legacyExtraArgs: ["--search"],
    });
    assert.equal(first.configs[1]!.model, "gpt-6-sol");

    const clearedField = byLabel(mounted.container, label) as HTMLTextAreaElement;
    await typeInto(clearedField, "   ");
    button(mounted.container, "保存设置").click();
    await waitFor(
      () => callsTo(mounted, "/settings").length === 2,
      "清除共享参数",
    );
    const second = callsTo(mounted, "/settings")[1]!.body as {
      codexMagpieExtraArgs?: string;
      configs: Array<Record<string, any>>;
    };
    assert.equal(second.codexMagpieExtraArgs, "", "空值清除");
    assert.equal(second.configs[0]!.effort, "high");
    assert.equal(second.configs[1]!.model, "gpt-6-sol");
    await waitFor(
      () =>
        (byLabel(mounted.container, label) as HTMLTextAreaElement).value === "",
      "清除后回填服务端值",
    );

    // A rejected save keeps the whole draft, including the launch overrides.
    failSave = true;
    const retryField = byLabel(mounted.container, label) as HTMLTextAreaElement;
    await typeInto(retryField, "model_context_window=350000");
    button(mounted.container, "保存设置").click();
    await waitFor(
      () => callsTo(mounted, "/settings").length === 3,
      "失败保存请求",
    );
    await waitFor(() => {
      const saveButton = findButton(mounted.container, "保存设置");
      return Boolean(saveButton) && !saveButton!.disabled;
    }, "失败后可重试");
    assert.equal(
      (byLabel(mounted.container, label) as HTMLTextAreaElement).value,
      "model_context_window=350000",
      "保存失败保留草稿",
    );
  } finally {
    mounted.unmount();
  }
});

test("DOM: fixed Codex Magpie effort ignores host metadata and hides unrelated catalog errors", async () => {
  const magpie = {
    id: "magpie-default",
    name: "Magpie default",
    type: "codex-magpie",
    enabled: true,
    roles: [],
    concurrency: 3,
    hardTimeoutSeconds: 600,
    model: "magpie-1",
    effort: "max",
  };
  const bare = {
    ...magpie,
    id: "magpie-bare",
    name: "Magpie bare",
    model: "magpie-no-effort",
    effort: null,
  };
  const mounted = await mountPlugin({
    state: () =>
      snapshot({
        settings: {
          ...snapshot().settings,
          configs: [magpie, bare],
          defaultConfigId: magpie.id,
        },
      }),
    models: async () => {
      throw new Error("host codex metadata down");
    },
    codexProviders: async () => {
      throw new Error("host codex directory down");
    },
    codexProviderModels: async (id) => ({
      modelProvider: id,
      // Same id as a host codex model; only the gateway's own effort rows are trusted.
      models: ["magpie-1", "magpie-no-effort"],
      items: [
        {
          value: "magpie-1",
          label: "Gateway Magpie",
          effort: { values: [{ value: "low" }] },
        },
        { value: "magpie-no-effort", label: "No effort" },
      ],
    }),
  });
  try {
    await openSettings(mounted);
    const model = byLabel(mounted.container, "配置 1 模型") as HTMLSelectElement;
    await waitFor(() => optionValues(model).includes("magpie-1"), "网关模型");
    assert.equal(optionLabels(model)[0], "Gateway Magpie");

    const reasoning = byLabel(
      mounted.container,
      "配置 1 reasoning",
    ) as HTMLSelectElement;
    assert.deepEqual(
      optionValues(reasoning),
      ["low", "max"],
      "目录仍有其它档位时，已保存的目录外 effort 仍显示并可原样保存",
    );
    assert.equal(reasoning.value, "max");
    const bareReasoning = byLabel(
      mounted.container,
      "配置 2 reasoning",
    ) as HTMLSelectElement;
    assert.deepEqual(
      optionValues(bareReasoning),
      [],
      "缺少网关 effort 时不从宿主元数据新增选项",
    );
    const text = textOf(mounted.container);
    assert.equal(text.includes("host codex metadata down"), false);
    assert.equal(text.includes("host codex directory down"), false);

    await waitFor(() => !button(mounted.container, "保存设置").disabled, "可保存");
    button(mounted.container, "保存设置").click();
    await waitFor(() => callsTo(mounted, "/settings").length === 1, "保存 Magpie");
    const body = callsTo(mounted, "/settings")[0]!.body as {
      configs: Array<Record<string, any>>;
    };
    assert.equal(body.configs[0]!.effort, "max");
    assert.equal(body.configs[0]!.model, "magpie-1");
    assert.equal(body.configs[1]!.model, "magpie-no-effort");
    assert.equal(body.configs[1]!.effort, null);
    assert.equal("codex" in body.configs[0]!, false);
  } finally {
    mounted.unmount();
  }
});

test("DOM: saving a Codex Magpie card preserves stored model and effort while its catalog is unavailable", async () => {
  for (const mode of ["pending", "error"] as const) {
    const config = {
      id: "magpie-default",
      name: "Magpie default",
      type: "codex-magpie" as const,
      enabled: true,
      roles: [],
      concurrency: 3,
      hardTimeoutSeconds: 600,
      model: "magpie-1",
      effort: "high",
    };
    const mounted = await mountPlugin({
      state: () =>
        snapshot({
          settings: {
            ...snapshot().settings,
            configs: [config],
            defaultConfigId: config.id,
          },
        }),
      codexProviderModels:
        mode === "pending"
          ? () => new Promise<never>(() => {})
          : async () => {
              throw new Error("magpie catalog down");
            },
    });
    try {
      await openSettings(mounted);
      const model = byLabel(mounted.container, "配置 1 模型") as HTMLSelectElement;
      await waitFor(
        () => optionValues(model).includes("magpie-1"),
        `${mode} 已保存模型`,
      );
      assert.equal(model.value, "magpie-1");
      const reasoning = byLabel(
        mounted.container,
        "配置 1 reasoning",
      ) as HTMLSelectElement;
      assert.equal(reasoning.value, "high");
      assert.deepEqual(optionValues(reasoning), ["high"]);

      await waitFor(
        () => !button(mounted.container, "保存设置").disabled,
        `${mode} 可保存`,
      );
      button(mounted.container, "保存设置").click();
      await waitFor(
        () => callsTo(mounted, "/settings").length === 1,
        `${mode} 保存`,
      );
      const body = callsTo(mounted, "/settings")[0]!.body as {
        configs: Array<Record<string, any>>;
      };
      assert.equal(body.configs[0]!.model, "magpie-1");
      assert.equal(body.configs[0]!.effort, "high");
    } finally {
      mounted.unmount();
    }
  }
});

test("DOM: Codex gateway models stay exact and native hidden rows stay hidden", async () => {
  const requested: Array<{ id: string; source?: string }> = [];
  const mounted = await mountPlugin({
    codexProviderModels: async (id, source) => {
      requested.push({ id, source });
      if (id !== "magpie")
        return { modelProvider: id, models: CODEX_SERVICE_MODELS[id] ?? [] };
      return {
        modelProvider: id,
        models: [
          "openai/gpt-6.2-sol",
          "auto/deepseek-v4.1-flash",
          "opencode-go/glm-5.3",
        ],
        items: [
          {
            value: "openai/gpt-6.2-sol",
            label: "GPT-6.2 Sol",
            effort: {
              values: [{ value: "low" }, { value: "high" }, { value: "max" }],
            },
          },
          {
            value: "auto/deepseek-v4.1-flash",
            label: "DeepSeek V4.1 Flash",
            effort: { values: [{ value: "high" }] },
          },
          { value: "opencode-go/glm-5.3", label: "GLM 5.3" },
          // Native hidden rows arrive in `items` but never in `models`; they stay out.
          {
            value: "gpt-daybreak-blue-latest",
            label: "Daybreak Blue",
            hidden: true,
            effort: { values: [{ value: "low" }, { value: "high" }] },
          },
        ],
      };
    },
  });
  try {
    await openSettings(mounted);
    const codexProvider = byLabel(
      mounted.container,
      "配置 3 Codex 模型服务",
    ) as HTMLSelectElement;
    const codexModel = byLabel(mounted.container, "配置 3 模型") as HTMLSelectElement;
    const codexReasoning = byLabel(
      mounted.container,
      "配置 3 reasoning",
    ) as HTMLSelectElement;
    await waitFor(
      () => optionValues(codexModel).includes("opencode-go/glm-5.3"),
      "网关模型目录",
    );
    assert.deepEqual(optionValues(codexModel), [
      "",
      "openai/gpt-6.2-sol",
      "auto/deepseek-v4.1-flash",
      "opencode-go/glm-5.3",
    ]);
    const labels = optionLabels(codexModel);
    assert.equal(labels[1], "GPT-6.2 Sol");
    assert.equal(labels[2], "DeepSeek V4.1 Flash");
    assert.equal(labels[3], "GLM 5.3");
    assert.ok(!optionValues(codexModel).includes("gpt-daybreak-blue-latest"));

    // The gateway's own reasoning levels and exact id flow into the saved config.
    await typeInto(codexModel, "auto/deepseek-v4.1-flash");
    await waitFor(
      () => optionValues(codexReasoning).includes("high"),
      "网关 reasoning",
    );
    assert.deepEqual(optionValues(codexReasoning), ["", "high"]);
    await typeInto(codexReasoning, "high");
    await waitFor(() => !button(mounted.container, "保存设置").disabled, "可保存");
    button(mounted.container, "保存设置").click();
    await waitFor(() => callsTo(mounted, "/settings").length === 1, "保存网关模型");
    const body = callsTo(mounted, "/settings")[0]!.body as {
      configs: Array<Record<string, any>>;
    };
    const codex = body.configs.find((config) => config.name === "Codex default")!;
    assert.equal(codex.model, "auto/deepseek-v4.1-flash");
    assert.equal(codex.effort, "high");

    // Switching to OpenAI drops every magpie row; its own service list replaces them.
    await typeInto(codexProvider, "openai");
    await waitFor(
      () => optionValues(codexModel).includes("gpt-6-mini"),
      "切换服务",
    );
    assert.deepEqual(optionValues(codexModel), ["", "gpt-6-sol", "gpt-6-mini"]);
    assert.ok(!optionValues(codexModel).includes("auto/deepseek-v4.1-flash"));
    assert.deepEqual(requested, [
      { id: "magpie", source: "gateway" },
      { id: "openai", source: "gateway" },
    ]);
  } finally {
    mounted.unmount();
  }
});

test("DOM: Codex service errors stay on their own card and late responses never refill another menu", async () => {
  const pending = new Map<
    string,
    { resolve(value: unknown): void; reject(error: Error): void }
  >();
  const requested: string[] = [];
  let openaiCalls = 0;
  const settings = snapshot().settings as Record<string, unknown> & {
    configs: Array<Record<string, any>>;
  };
  settings.configs = [
    ...configDefaults(),
    {
      id: "codex-alt",
      name: "Codex alt",
      type: "codex",
      enabled: true,
      roles: [],
      concurrency: 2,
      hardTimeoutSeconds: 300,
      model: null,
      effort: null,
      codex: { modelProvider: "openai", env: {}, legacyExtraArgs: [] },
    },
  ];
  const mounted = await mountPlugin({
    state: () => snapshot({ settings }),
    codexProviderModels: (id) => {
      requested.push(id);
      if (id === "magpie") {
        return new Promise((resolve, reject) => {
          pending.set("magpie", { resolve, reject });
        });
      }
      openaiCalls += 1;
      if (openaiCalls === 1) {
        return new Promise((resolve, reject) => {
          pending.set("openai", { resolve, reject });
        });
      }
      return Promise.resolve({ modelProvider: "openai", models: ["openai-ok"] });
    },
  });
  try {
    await openSettings(mounted);
    const card3 = byLabel(
      mounted.container,
      "配置 3 Codex 模型服务",
    )!.closest("details")!;
    const card4 = byLabel(
      mounted.container,
      "配置 4 Codex 模型服务",
    )!.closest("details")!;
    const model3 = byLabel(mounted.container, "配置 3 模型") as HTMLSelectElement;
    const model4 = byLabel(mounted.container, "配置 4 模型") as HTMLSelectElement;

    // The default-service card resolves magpie; the explicit openai card is still pending.
    pending.get("magpie")!.resolve({ modelProvider: "magpie", models: ["magpie-1"] });
    await waitFor(() => optionValues(model3).includes("magpie-1"), "默认服务就绪");
    assert.equal(textOf(card3).includes("读取失败"), false);
    assert.equal(textOf(card4).includes("读取失败"), false);
    assert.deepEqual(optionValues(model4), [""]);

    // Leaving the pending openai service shows the cached magpie menu with no error.
    await typeInto(
      byLabel(mounted.container, "配置 4 Codex 模型服务") as HTMLSelectElement,
      "",
    );
    await waitFor(() => optionValues(model4).includes("magpie-1"), "切回默认服务");
    assert.equal(textOf(card4).includes("读取失败"), false);

    // The late openai rejection stays cached under openai and cannot leak into this menu.
    pending.get("openai")!.reject(new Error("openai down"));
    await delay(30);
    assert.equal(textOf(mounted.container).includes("openai down"), false);
    assert.deepEqual(optionValues(model4), ["", "magpie-1"]);

    // Re-entering openai shows only that card's cached failure; retry recovers it.
    await typeInto(
      byLabel(mounted.container, "配置 4 Codex 模型服务") as HTMLSelectElement,
      "openai",
    );
    await waitFor(() => textOf(card4).includes("openai down"), "当前服务错误");
    assert.equal(textOf(card3).includes("openai down"), false);
    findButton(card4, "重试")!.click();
    await waitFor(
      () => optionValues(model4).includes("openai-ok"),
      "重试恢复当前服务",
    );
    assert.equal(textOf(card4).includes("读取失败"), false);
    assert.equal(openaiCalls, 2);

    // Repeatedly switching to an already-loaded id does not request it again.
    await typeInto(
      byLabel(mounted.container, "配置 4 Codex 模型服务") as HTMLSelectElement,
      "",
    );
    await typeInto(
      byLabel(mounted.container, "配置 4 Codex 模型服务") as HTMLSelectElement,
      "openai",
    );
    await waitFor(() => optionValues(model4).includes("openai-ok"), "缓存复用");
    assert.equal(openaiCalls, 2);
    assert.equal(requested.filter((id) => id === "magpie").length, 1);

    await waitFor(() => !button(mounted.container, "保存设置").disabled, "可保存");
    button(mounted.container, "保存设置").click();
    await waitFor(() => callsTo(mounted, "/settings").length === 1, "保存服务选择");
    const body = callsTo(mounted, "/settings")[0]!.body as {
      configs: Array<Record<string, any>>;
    };
    assert.equal(body.configs[2]!.codex.modelProvider, null);
    assert.equal(body.configs[3]!.codex.modelProvider, "openai");
  } finally {
    mounted.unmount();
  }
});

test("DOM: settings never offer DSH and the list only renders server records", async () => {
  const mounted = await mountPlugin({
    state: () =>
      snapshot({
        workers: [
          worker({
            type: "pi",
            configId: "pi-default",
            configName: "Pi default",
          }),
        ],
      }),
  });
  try {
    await openSettings(mounted);
    assert.equal(byLabel(mounted.container, "新增 DSH 配置"), null);
    assert.equal(findButton(mounted.container, "新增 DSH 配置"), undefined);
    for (const select of mounted.container.querySelectorAll(
      'select[aria-label$="执行引擎"]',
    )) {
      assert.equal(
        optionValues(select as HTMLSelectElement).includes("dsh"),
        false,
        "engine select excludes DSH",
      );
    }
    assert.equal(callsTo(mounted, "/catalog/dsh").length, 0);

    // The list renders exactly what the filtered server response contains: no DSH row and no
    // client-side reconstruction of legacy records.
    button(mounted.container, "返回列表").click();
    await waitFor(() => Boolean(byLabel(mounted.container, "查看 任务一")), "返回列表");
    const text = textOf(mounted.container);
    assert.ok(text.includes("任务一"));
    assert.equal(text.includes("DSH"), false);
    assert.equal(mounted.container.querySelectorAll(".worker-type-dsh").length, 0);
  } finally {
    mounted.unmount();
  }
});

test("DOM: catalog failures stay local, keep stored values and retry in place", async () => {
  let modelsFail = true;
  let agyFail = true;
  let piFail = true;
  let providerFail = true;
  const settings = snapshot().settings as Record<string, any>;
  settings.configs = configDefaults();
  settings.configs[0] = {
    ...settings.configs[0],
    model: "gemini-legacy",
    effort: null,
  };
  settings.configs[2] = {
    ...settings.configs[2],
    model: "legacy-codex",
    effort: "ultra",
    codex: {
      modelProvider: "custom-svc",
      env: { CODEX_PROXY_BYPASS: "1" },
      legacyExtraArgs: ["-c", "model_provider=magpie"],
    },
  };
  settings.configs[1] = {
    ...settings.configs[1],
    model: "anthropic/legacy-model",
    effort: "low",
  };
  const mounted = await mountPlugin({
    state: () => snapshot({ settings }),
    models: async (provider) => {
      if (modelsFail) throw new Error("catalog down " + provider);
      return CODEX_MODELS;
    },
    agyCatalog: async () => {
      if (agyFail) throw new Error("agy catalog down");
      return AGY_CATALOG;
    },
    piCatalog: async () => {
      if (piFail) throw new Error("pi catalog down");
      return PI_CATALOG;
    },
    codexProviders: async () => {
      throw new Error("directory down");
    },
    codexProviderModels: async () => {
      if (providerFail) throw new Error("gateway down");
      return { modelProvider: "magpie", models: ["magpie-1"] };
    },
  });
  try {
    await openSettings(mounted);
    await waitFor(
      () =>
        [...mounted.container.querySelectorAll('[role="alert"]')].some((node) =>
          textOf(node).includes("模型目录读取失败，已保留当前配置值"),
        ),
      "目录错误",
    );
    // A failed configured gateway reports its own error and offers no native
    // template; only the saved model stays selectable on that card.
    await waitFor(() => textOf(mounted.container).includes("gateway down"), "服务错误");
    const codexModel = byLabel(mounted.container, "配置 3 模型") as HTMLSelectElement;
    assert.deepEqual(optionValues(codexModel), ["", "legacy-codex"]);
    assert.ok(!optionValues(codexModel).includes("gpt-6-sol"));
    assert.ok(optionLabels(codexModel).includes("legacy-codex（当前已保存）"));

    // Stored values are still selected and only saving edits must not drop them.
    assert.equal(
      (byLabel(mounted.container, "配置 3 模型") as HTMLSelectElement).value,
      "legacy-codex",
    );
    assert.equal(
      (byLabel(mounted.container, "配置 3 reasoning") as HTMLSelectElement).value,
      "ultra",
    );
    // An unlisted agy id stays selectable, so a failed directory never drops it.
    const agyModel = byLabel(mounted.container, "配置 1 模型") as HTMLSelectElement;
    assert.equal(agyModel.value, "gemini-legacy");
    assert.deepEqual(optionValues(agyModel), ["", "gemini-legacy"]);
    assert.equal(
      (byLabel(mounted.container, "配置 1 reasoning") as HTMLSelectElement).value,
      "",
    );
    assert.equal(
      (byLabel(mounted.container, "配置 2 模型") as HTMLSelectElement).value,
      "anthropic/legacy-model",
    );
    await typeInto(
      byLabel(mounted.container, "配置 1 名称") as HTMLInputElement,
      "Agy 改名",
    );
    await waitFor(() => !button(mounted.container, "保存设置").disabled, "目录失败仍可保存");
    button(mounted.container, "保存设置").click();
    await waitFor(() => callsTo(mounted, "/settings").length === 1, "目录失败保存");
    const body = callsTo(mounted, "/settings")[0]!.body as {
      configs: Array<Record<string, any>>;
    };
    assert.equal(body.configs[0]!.model, "gemini-legacy");
    assert.equal(body.configs[0]!.effort, null);
    assert.equal(body.configs[2]!.model, "legacy-codex");
    assert.equal(body.configs[2]!.effort, "ultra");
    assert.equal(body.configs[2]!.codex.modelProvider, "custom-svc");
    assert.equal(body.configs[1]!.model, "anthropic/legacy-model");

    // Retrying recovers the catalogs without clearing any stored selection.
    modelsFail = false;
    agyFail = false;
    piFail = false;
    providerFail = false;
    const retries = retryButtons(mounted.container);
    assert.ok(retries.length >= 4);
    for (const retry of retries) retry.click();
    await waitFor(
      () =>
        optionValues(byLabel(mounted.container, "配置 1 模型") as HTMLSelectElement).includes(
          "gemini-3.8-flash-low",
        ),
      "agy 目录恢复",
    );
    await waitFor(
      () => optionValues(codexModel).includes("magpie-1"),
      "网关目录恢复",
    );
    // Retrying the gateway keeps the stored model selected.
    assert.equal(codexModel.value, "legacy-codex");
    // Recovering the directory never rewrites the stored id into a listed one.
    assert.equal(
      (byLabel(mounted.container, "配置 1 模型") as HTMLSelectElement).value,
      "gemini-legacy",
    );
    assert.ok(
      optionLabels(byLabel(mounted.container, "配置 2 模型") as HTMLSelectElement).includes(
        "anthropic/legacy-model（当前已保存）",
      ),
    );
    await waitFor(
      () =>
        retryButtons(mounted.container).length === 0 ||
        optionLabels(byLabel(mounted.container, "配置 2 模型") as HTMLSelectElement).includes(
          "anthropic/claude-sonnet",
        ),
      "Pi 目录恢复",
    );
    assert.equal(
      (byLabel(mounted.container, "配置 1 模型") as HTMLSelectElement).value,
      "gemini-legacy",
    );
  } finally {
    mounted.unmount();
  }
});

test("DOM: equal history timestamps order by id descending like the server", async () => {
  const at = "2026-01-01T00:00:00.000Z";
  const a = worker({
    id: "worker-a",
    taskName: "任务 A",
    latestRun: run({ status: "completed", finishedAt: at, exitCode: 0 }),
  });
  const b = worker({
    id: "worker-b",
    taskName: "任务 B",
    taskRole: "testing",
    latestRun: run({ status: "completed", finishedAt: at, exitCode: 0 }),
  });
  const mounted = await mountPlugin({
    state: () =>
      snapshot({
        workers: [],
        finished: { items: [a, b], nextCursor: null },
      }),
  });
  try {
    await waitFor(
      () =>
        mounted.container.querySelectorAll(
          ".worker-history-table tbody tr",
        ).length === 2,
      "历史表",
    );
    const headers = [
      ...mounted.container.querySelectorAll(".worker-history-table thead th"),
    ].map((cell) => textOf(cell));
    assert.deepEqual(headers, [
      "任务 / 会话",
      "任务角色",
      "引擎 / 配置",
      "状态 / 耗时",
      "工作区",
      "操作",
    ]);
    const rows = [
      ...mounted.container.querySelectorAll(".worker-history-table tbody tr"),
    ];
    const screen = mounted.container.querySelector(".worker-first-screen")!;
    assert.equal(
      screen.classList.contains("worker-first-screen-fill"),
      false,
      "without live cards the first screen does not reserve a page",
    );
    assert.ok(
      screen.nextElementSibling!.classList.contains("worker-history"),
      "paged history follows the first screen instead of living inside it",
    );
    assert.equal(screen.querySelector(".worker-history"), null);
    const names = rows.map((row) => textOf(row));
    assert.ok(names[0]!.includes("任务 B"), "id descending breaks the timestamp tie");
    assert.ok(names[1]!.includes("任务 A"));
    const finished = rows[0]!;
    const body = textOf(finished);
    for (const text of [
      "project-a",
      "会话 session-1",
      "原生 native-session-1",
      "测试",
      "DSH",
      "配置 DSH default",
      "deepseek-v4 / deepseek / high",
      "已完成",
      "退出码 0",
      "结束 ",
      "/tmp/project-a",
      "existing",
      "写入范围 plugins/worker/client/",
    ])
      assert.ok(body.includes(text), "finish row shows " + text);
    assert.equal(
      finished.querySelector(".worker-role")!.textContent,
      "测试",
    );
    assert.equal(
      finished.querySelector(".worker-type-dsh")!.textContent,
      "DSH",
    );
    assert.equal(
      finished.querySelectorAll("button").length,
      2,
      "a finished row offers view only, not cancel",
    );
  } finally {
    mounted.unmount();
  }
});

test("DOM: an older service without configs shows an upgrade notice and recovers on refresh", async () => {
  const oldSnapshot = snapshot();
  const oldSettings = oldSnapshot.settings as Record<string, unknown>;
  delete oldSettings.configs;
  delete oldSettings.schemaVersion;
  const newSnapshot = snapshot();
  let upgraded = false;
  const mounted = await mountPlugin({
    state: () => (upgraded ? newSnapshot : oldSnapshot),
  });
  try {
    await waitFor(() => textOf(mounted.container).includes("任务一"), "旧版列表");
    button(mounted.container, "Worker 设置").click();
    await waitFor(
      () =>
        textOf(mounted.container).includes(
          "Worker 插件服务版本较旧，暂不支持 Worker 配置管理",
        ),
      "旧版设置提示",
    );
    assert.equal(byLabel(mounted.container, "新增 Pi 配置"), null);
    assert.equal(findButton(mounted.container, "保存设置"), undefined);
    assert.equal(callsTo(mounted, "/settings").length, 0);

    // The old service still supports the existing list and detail flows.
    button(mounted.container, "返回列表").click();
    await waitFor(() => textOf(mounted.container).includes("任务一"), "返回旧版列表");
    (byLabel(mounted.container, "查看 任务一") as HTMLButtonElement).click();
    await waitFor(() => textOf(mounted.container).includes("本次运行"), "旧版任务详情");
    button(mounted.container, "返回列表").click();
    await waitFor(() => Boolean(byLabel(mounted.container, "查看 任务一")), "退出旧版详情");

    // A later state response with configs enables the new editor.
    button(mounted.container, "Worker 设置").click();
    await waitFor(() => Boolean(findButton(mounted.container, "返回列表")), "再次打开旧版设置");
    upgraded = true;
    await waitFor(
      () => Boolean(byLabel(mounted.container, "新增 Pi 配置")),
      "新版设置恢复",
      5000,
    );
    assert.ok(findButton(mounted.container, "保存设置"));
    await waitFor(() => !button(mounted.container, "保存设置").disabled, "新版设置可保存");
    button(mounted.container, "保存设置").click();
    await waitFor(() => callsTo(mounted, "/settings").length === 1, "新版设置保存");
    const saved = callsTo(mounted, "/settings")[0]!.body as {
      configs: Array<{ id: string }>;
      defaultConfigId: string;
    };
    assert.deepEqual(
      saved.configs.map((config) => config.id),
      ["agy-default", "pi-default", "codex-default"],
    );
    assert.equal(saved.defaultConfigId, "agy-default");
  } finally {
    mounted.unmount();
  }
});

test("DOM: list and detail show recorded task roles and handle legacy records without a role", async () => {
  const ui = worker({
    type: "pi",
    configId: "pi-default",
    configName: "Pi default",
    taskRole: "ui_design",
    taskName: "界面任务",
  });
  const legacy = worker({
    id: "worker-legacy",
    type: "pi",
    configId: "pi-default",
    configName: "Pi default",
    taskName: "历史任务",
  });
  const mounted = await mountPlugin({
    state: () =>
      snapshot({
        workers: [ui, legacy],
        counts: {
          dsh: counts({ running: 2 }),
          pi: counts(),
          codex: counts(),
          agy: counts(),
          total: counts({ running: 2 }),
        },
      }),
    detail: (workerId) =>
      workerId === "worker-legacy"
        ? {
            worker: legacy,
            runs: [run({ workerId: "worker-legacy" })],
          }
        : { worker: ui, runs: [run()] },
  });
  try {
    await waitFor(
      () => textOf(mounted.container).includes("界面任务"),
      "列表角色",
    );
    assert.ok(textOf(mounted.container).includes("UI设计"));
    assert.ok(textOf(mounted.container).includes("未指定"));
    (byLabel(mounted.container, "查看 界面任务") as HTMLButtonElement).click();
    await waitFor(
      () => Boolean(mounted.container.querySelector(".worker-detail-grid")),
      "角色详情",
    );
    assert.ok(
      textOf(mounted.container.querySelector(".worker-detail-grid")).includes(
        "UI设计",
      ),
    );
    const detailText = textOf(mounted.container.querySelector(".worker-detail-grid"));
    assert.ok(detailText.includes("Worker 配置"));
    assert.ok(detailText.includes("Pi default"));
    button(mounted.container, "返回列表").click();
    await waitFor(
      () => Boolean(byLabel(mounted.container, "查看 历史任务")),
      "返回列表",
    );
    (byLabel(mounted.container, "查看 历史任务") as HTMLButtonElement).click();
    await waitFor(
      () => Boolean(mounted.container.querySelector(".worker-detail-grid")),
      "历史任务详情",
    );
    assert.ok(textOf(mounted.container.querySelector(".worker-detail-grid")).includes("未指定"));
  } finally {
    mounted.unmount();
  }
});

test("DOM: overview cards, queued rows and finished history use the engine labels", async () => {
  const records = [
    worker({
      id: "worker-pi",
      type: "pi",
      taskName: "Pi 任务",
      latestRun: run({ id: "run-pi", workerId: "worker-pi", status: "queued" }),
    }),
    worker({
      id: "worker-agy",
      type: "agy",
      configId: "agy-default",
      configName: "agy#1",
      taskName: "Antigravity 任务",
      latestRun: run({
        id: "run-agy",
        workerId: "worker-agy",
        status: "running",
        finishedAt: null,
      }),
    }),
  ];
  const finished = worker({
    id: "worker-codex",
    type: "codex",
    taskName: "Codex 任务",
    latestRun: run({
      id: "run-codex",
      workerId: "worker-codex",
      status: "completed",
      finishedAt: new Date().toISOString(),
      exitCode: 0,
    }),
  });
  const mounted = await mountPlugin({
    state: () =>
      snapshot({
        workers: records,
        finished: { items: [finished], nextCursor: null },
      }),
  });
  try {
    await waitFor(
      () => textOf(mounted.container).includes("Antigravity 任务"),
      "活跃卡片",
    );
    await waitFor(
      () => textOf(mounted.container).includes("Codex 任务"),
      "已结束历史",
    );
    const text = textOf(mounted.container);
    assert.equal(text.includes("DSH 任务"), false, "no legacy DSH row is rendered");
    assert.ok(text.includes("Antigravity"));
    assert.ok(text.includes("Pi"));
    assert.ok(text.includes("排队中"), "queued work is a compact row");
    assert.ok(text.includes("Codex 任务"), "finished history is listed below");
    assert.ok(text.includes("已结束任务"));
    assert.ok(text.includes("通知"));
    assert.equal(
      mounted.container.querySelector('[aria-label="按类型统计"]'),
      null,
      "engine statistic cards are replaced by conversation cards",
    );
    assert.ok(
      text.includes("Agy default 3 / Pi default 3 / Codex default 3"),
      "concurrency footer stays",
    );
  } finally {
    mounted.unmount();
  }
});

test("DOM: recovery needs verified-stop evidence and sends the explicit confirmation", async () => {
  const unknownRun = run({ status: "unknown", finishedAt: null });
  const record = worker({
    latestRun: unknownRun,
    workspace: {
      mode: "worktree",
      path: "/tmp/worktree-1",
      sourcePath: "/tmp/project-a",
      createdByPlugin: true,
      baseCommit: "abc123",
      branch: "worker/task",
    },
  });
  const mounted = await mountPlugin({
    detail: () => ({ worker: record, runs: [unknownRun] }),
  });
  try {
    await openDetail(mounted);
    await waitFor(
      () => Boolean(byLabel(mounted.container, "已核实停止的说明")),
      "恢复表单",
    );
    const submit = button(mounted.container, "确认停止并恢复");
    assert.equal(submit.disabled, true);
    await typeInto(
      byLabel(mounted.container, "已核实停止的说明") as HTMLTextAreaElement,
      "ps 未发现 dsh 进程；原生会话最后事件为 turn_end/cancelled",
    );
    (byLabel(mounted.container, "已核实原生会话已停止") as HTMLInputElement).click();
    await waitFor(() => !button(mounted.container, "确认停止并恢复").disabled, "可提交");
    button(mounted.container, "确认停止并恢复").click();
    await waitFor(() => callsTo(mounted, "/recover").length === 1, "恢复请求");
    assert.deepEqual(callsTo(mounted, "/recover")[0]!.body, {
      workerId: "worker-1",
      notes: "ps 未发现 dsh 进程；原生会话最后事件为 turn_end/cancelled",
      confirmedStopped: true,
    });
    // A still-unknown run holds a slot, so its worktree is not offered for cleanup.
    assert.equal(findButton(mounted.container, "清理 worktree"), undefined);
  } finally {
    mounted.unmount();
  }
});

test("DOM: cleanup is offered only for a stopped plugin-created worktree", async () => {
  const completed = run({ status: "completed", finishedAt: new Date().toISOString(), exitCode: 0 });
  const record = worker({
    latestRun: completed,
    workspace: {
      mode: "worktree",
      path: "/tmp/worktree-2",
      sourcePath: "/tmp/project-a",
      createdByPlugin: true,
      baseCommit: "def456",
      branch: "worker/clean-me",
    },
  });
  const mounted = await mountPlugin({
    detail: () => ({ worker: record, runs: [completed] }),
  });
  try {
    await openDetail(mounted);
    await waitFor(
      () => Boolean(findButton(mounted.container, "清理 worktree")),
      "清理按钮",
    );
    button(mounted.container, "清理 worktree").click();
    await waitFor(() => callsTo(mounted, "/cleanup").length === 1, "清理请求");
    assert.deepEqual(callsTo(mounted, "/cleanup")[0]!.body, {
      workerId: "worker-1",
    });
  } finally {
    mounted.unmount();
  }
});

test("DOM: queued runs show the configured timeout before its deadline starts", async () => {
  const queued = run({ status: "queued", startedAt: null, timeoutSeconds: 120 });
  const record = worker({ latestRun: queued });
  const mounted = await mountPlugin({
    state: () => snapshot({ workers: [record] }),
    detail: () => ({ worker: record, runs: [queued] }),
  });
  try {
    await openDetail(mounted);
    await waitFor(() => textOf(mounted.container).includes("进度与预算"), "运行预算");
    assert.ok(textOf(mounted.container).includes("硬超时 120 秒"));
    assert.equal(textOf(mounted.container).includes("未设置硬超时"), false);
  } finally {
    mounted.unmount();
  }
});

test("DOM: log pagination requests the next cursor and appends the page", async () => {
  const mounted = await mountPlugin({
    logs: (_id, pathAndQuery) => {
      if (pathAndQuery.includes("cursor=next-1"))
        return { text: "第二页", nextCursor: null, done: true };
      return { text: "第一页", nextCursor: "next-1", done: false };
    },
  });
  try {
    await openDetail(mounted);
    await waitFor(
      () => Boolean(findButton(mounted.container, "原始事件")),
      "日志标签",
    );
    // The conversation tab owns the run's first drain: its first page plus the page that
    // reaches terminal EOF here. Wait for that drain to finish so its reads cannot be
    // counted as raw-tab requests; the snapshot itself races the mounted effects.
    await delay(100);
    findButton(mounted.container, "原始事件")!.click();
    const before = mounted.calls.length;
    await waitFor(
      () => textOf(byLabel(mounted.container, "原始事件日志")).includes("第一页"),
      "首屏日志",
    );
    assert.ok(textOf(mounted.container).includes("每页 64 KiB"));
    const more = button(mounted.container, "加载更多");
    assert.equal(more.disabled, false);
    more.click();
    await waitFor(
      () => textOf(byLabel(mounted.container, "原始事件日志")).includes("第二页"),
      "下一页日志",
    );
    const logCalls = mounted.calls
      .slice(before)
      .filter((call) => call.path.includes("/logs?"));
    assert.equal(logCalls.length, 2);
    assert.equal(
      logCalls[1]!.path,
      "/workers/worker-1/logs?stream=events&limit=65536&runId=run-1&cursor=next-1",
    );
    // The initial page never carries a cursor, and the second request forwards the server's.
    assert.equal(logCalls[0]!.path.includes("cursor="), false);
  } finally {
    mounted.unmount();
  }
});

test("DOM: retry notification sends only the selected event id", async () => {
  const mounted = await mountPlugin({
    state: () =>
      snapshot({
        notifications: { items: [
          {
            id: "event-1",
            taskName: "任务一",
            ownerId: "owner-1",
            workerId: "worker-1",
            runId: "run-1",
            summary: "任务一已完成",
            status: "completed",
            createdAt: new Date().toISOString(),
            delivery: "held",
            batchId: null,
          },
          {
            id: "event-2",
            taskName: "任务一",
            ownerId: "owner-1",
            workerId: "worker-1",
            runId: "run-1",
            summary: "已送达的通知",
            status: "completed",
            createdAt: new Date().toISOString(),
            delivery: "delivered",
            batchId: "batch-1",
          },
        ], nextCursor: null },
      }),
  });
  try {
    await waitFor(
      () => Boolean(byLabel(mounted.container, "重试通知 event-1")),
      "通知列表",
    );
    // Delivered notifications expose no retry entry.
    assert.equal(byLabel(mounted.container, "重试通知 event-2"), null);
    (byLabel(mounted.container, "重试通知 event-1") as HTMLButtonElement).click();
    await waitFor(
      () => callsTo(mounted, "/notifications/retry").length === 1,
      "重试请求",
    );
    assert.deepEqual(callsTo(mounted, "/notifications/retry")[0]!.body, {
      eventIds: ["event-1"],
    });
  } finally {
    mounted.unmount();
  }
});

/** Reads the detail usage row next to the "Token 用量" term. */
function detailUsage(root: ParentNode): string {
  const term = [...root.querySelectorAll(".worker-detail-grid dt")].find(
    (item) => textOf(item) === "Token 用量",
  );
  return textOf(term?.nextElementSibling ?? null);
}

async function openDetail(mounted: Mounted, label = "查看 任务一") {
  await waitFor(() => Boolean(byLabel(mounted.container, label)), "列表");
  (byLabel(mounted.container, label) as HTMLButtonElement).click();
  await waitFor(
    () => Boolean(mounted.container.querySelector(".worker-detail-grid")),
    "任务详情",
  );
}

test("DOM: task and run info cards start collapsed and stay independent of progress and logs", async () => {
  const mounted = await mountPlugin();
  try {
    await openDetail(mounted);
    const info = mounted.container.querySelector(
      ".worker-detail-info",
    ) as HTMLDetailsElement | null;
    assert.ok(info);
    const summary = info.querySelector("summary")!;
    assert.equal(info.open, false);
    assert.ok(textOf(summary).includes("任务与本次运行"));
    assert.ok(textOf(mounted.container).includes("进度与预算"));
    assert.ok(textOf(mounted.container).includes("运行记录"));
    summary.click();
    await waitFor(() => info.open, "展开任务信息");
    assert.ok(textOf(info).includes("Worker 配置"));
    summary.click();
    await waitFor(() => !info.open, "收起任务信息");
  } finally {
    mounted.unmount();
  }
});

test("DOM: an active run summary reports a step-triggered soft reminder before the elapsed threshold", async () => {
  const sentAt = new Date("2026-12-02T10:00:00.000Z");
  const active = run({
    progress: {
      ...run().progress,
      softReminderSentAt: sentAt.toISOString(),
    },
  });
  const record = worker({ latestRun: active });
  const mounted = await mountPlugin({
    detail: () => ({ worker: record, runs: [active] }),
  });
  try {
    await openDetail(mounted);
    const info = mounted.container.querySelector(".worker-running-info");
    assert.ok(info, "运行中摘要");
    assert.ok(textOf(info).includes("阶段 working"));
    assert.ok(textOf(info).includes("bash"));
    assert.ok(textOf(info).includes("已记录软提醒"));
    assert.equal(textOf(info).includes("已发送"), false, "提醒文案不暗示已送达");
    assert.equal(textOf(info).includes("软提醒阈值"), false, "步骤触发的提醒不伪装成时间阈值");
    assert.equal(
      textOf(info).includes(sentAt.toLocaleString("zh-CN", { hour12: false })),
      false,
      "窄页首不展开完整提醒时间戳",
    );
    const budgetText = textOf(mounted.container.querySelector(".worker-detail-budget"));
    assert.ok(budgetText.includes("已记录软提醒"), "预算折叠区使用同一提醒文案");
    assert.ok(
      budgetText.includes(sentAt.toLocaleString("zh-CN", { hour12: false })),
      "预算折叠区保留完整提醒时间",
    );
  } finally {
    mounted.unmount();
  }
});

test("DOM: Codex usage shows cache fields, a real zero and this-run scope", async () => {
  const codexUsage = run({
    usage: {
      inputTokens: 1200,
      outputTokens: 300,
      totalTokens: 1500,
      cacheReadTokens: 0,
      cacheWriteTokens: 250,
      scope: "run",
      partial: false,
    },
  });
  const record = worker({
    type: "codex",
    configName: "Codex default",
    latestRun: codexUsage,
  });
  const mounted = await mountPlugin({
    state: () => snapshot({ workers: [record] }),
    detail: () => ({ worker: record, runs: [codexUsage] }),
  });
  try {
    await openDetail(mounted);
    await waitFor(() => detailUsage(mounted.container).includes("本次运行"), "本次用量");
    assert.equal(
      detailUsage(mounted.container),
      "输入（含缓存） 1,200 · 输出 300 · 缓存读取 0 · 缓存写入 250 · 合计 1,500 · 本次运行",
    );
    assert.equal(detailUsage(mounted.container).includes("部分统计"), false);
  } finally {
    mounted.unmount();
  }
});

test("DOM: legacy usage without cache fields keeps dashes and says the scope was not recorded", async () => {
  const legacyUsage = run({
    usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 },
  });
  const record = worker({ type: "dsh", latestRun: legacyUsage });
  const mounted = await mountPlugin({
    state: () => snapshot({ workers: [record] }),
    detail: () => ({ worker: record, runs: [legacyUsage] }),
  });
  try {
    await openDetail(mounted);
    await waitFor(
      () => detailUsage(mounted.container).includes("历史记录"),
      "历史用量范围",
    );
    // DSH input excludes cache, so the label differs from Codex; missing cache is not zero.
    assert.equal(
      detailUsage(mounted.container),
      "未缓存输入 10 · 输出 20 · 缓存读取 — · 缓存写入 — · 合计 30 · 历史记录，统计范围未标注",
    );
  } finally {
    mounted.unmount();
  }
});

test("DOM: session-scoped partial usage stays marked while every reported number is shown", async () => {
  const sessionUsage = run({
    usage: {
      inputTokens: 5,
      outputTokens: 7,
      totalTokens: 12,
      cacheReadTokens: null,
      cacheWriteTokens: 0,
      scope: "session",
      partial: true,
    },
  });
  const record = worker({ type: "pi", latestRun: sessionUsage });
  const mounted = await mountPlugin({
    state: () => snapshot({ workers: [record] }),
    detail: () => ({ worker: record, runs: [sessionUsage] }),
  });
  try {
    await openDetail(mounted);
    await waitFor(
      () => detailUsage(mounted.container).includes("会话累计"),
      "会话累计用量",
    );
    const usage = detailUsage(mounted.container);
    assert.ok(usage.startsWith("部分统计 · "));
    assert.ok(usage.includes("会话累计（无法确认本次用量）"));
    assert.ok(usage.includes("未缓存输入 5"));
    assert.ok(usage.includes("输出 7"));
    assert.ok(usage.includes("缓存读取 —"));
    assert.ok(usage.includes("缓存写入 0"));
    assert.ok(usage.includes("合计 12"));
  } finally {
    mounted.unmount();
  }
});

test("DOM: selecting a historical run shows that run's usage instead of the latest one", async () => {
  const latest = run({
    id: "run-latest",
    usage: {
      inputTokens: 200,
      outputTokens: 20,
      totalTokens: 220,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      scope: "unknown",
    },
  });
  const historical = run({
    id: "run-history",
    startedAt: new Date(Date.now() - 900_000).toISOString(),
    usage: {
      inputTokens: 100,
      outputTokens: 10,
      totalTokens: 110,
      cacheReadTokens: 40,
      cacheWriteTokens: 5,
      scope: "run",
    },
  });
  const record = worker({ type: "dsh", latestRun: latest });
  const mounted = await mountPlugin({
    state: () => snapshot({ workers: [record] }),
    detail: () => ({ worker: record, runs: [historical, latest] }),
  });
  try {
    await openDetail(mounted);
    await waitFor(
      () => detailUsage(mounted.container).includes("统计范围未知"),
      "最新运行用量",
    );
    assert.ok(detailUsage(mounted.container).includes("未缓存输入 200"));

    // The run list is newest-first; the last button is the older run.
    const runButtons = [...mounted.container.querySelectorAll(".worker-runs-list button")];
    assert.equal(runButtons.length, 2);
    (runButtons[1] as HTMLButtonElement).click();
    await waitFor(
      () => detailUsage(mounted.container).includes("本次运行"),
      "历史运行用量",
    );
    const usage = detailUsage(mounted.container);
    assert.ok(usage.includes("未缓存输入 100"));
    assert.ok(usage.includes("缓存读取 40"));
    assert.ok(usage.includes("缓存写入 5"));
    assert.ok(usage.includes("合计 110"));
    assert.equal(usage.includes("200"), false);
  } finally {
    mounted.unmount();
  }
});

test("DOM: each config edits its timeout, validates it, and copies it on duplication", async () => {
  const mounted = await mountPlugin();
  try {
    await openSettings(mounted);
    const first = byLabel(mounted.container, "配置 1 硬超时（秒）") as HTMLInputElement;
    const second = byLabel(mounted.container, "配置 2 硬超时（秒）") as HTMLInputElement;
    assert.equal(first.value, "300");
    assert.equal(second.value, "300");
    await typeInto(first, "0");
    await waitFor(() => button(mounted.container, "保存设置").disabled, "拒绝零秒超时");
    assert.ok(textOf(mounted.container).includes("硬超时必须是大于 0 的整数"));
    await typeInto(first, "1.5");
    assert.equal(button(mounted.container, "保存设置").disabled, true);
    await typeInto(first, "600");
    await typeInto(second, "");
    (byLabel(mounted.container, "新增 Codex 配置") as HTMLButtonElement).click();
    await waitFor(() => Boolean(byLabel(mounted.container, "配置 4 硬超时（秒）")), "新增默认超时");
    assert.equal((byLabel(mounted.container, "配置 4 硬超时（秒）") as HTMLInputElement).value, "600");
    (byLabel(mounted.container, "配置 1 复制") as HTMLButtonElement).click();
    await waitFor(() => Boolean(byLabel(mounted.container, "配置 5 硬超时（秒）")), "复制超时配置");
    assert.equal((byLabel(mounted.container, "配置 5 硬超时（秒）") as HTMLInputElement).value, "600");
    await waitFor(() => !button(mounted.container, "保存设置").disabled, "可保存超时配置");
    button(mounted.container, "保存设置").click();
    await waitFor(() => callsTo(mounted, "/settings").length === 1, "保存各配置超时");
    const body = callsTo(mounted, "/settings")[0]!.body as { configs: Array<{ hardTimeoutSeconds: number | null }> };
    assert.deepEqual(body.configs.map((config) => config.hardTimeoutSeconds), [600, null, 300, 600, 600]);
  } finally {
    mounted.unmount();
  }
});

test("DOM: config ids fall back to UUID v4 without randomUUID and stay stable on rerender", async () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, "crypto");
  let counter = 0;
  Object.defineProperty(globalThis, "crypto", {
    configurable: true,
    value: {
      getRandomValues<T extends Uint8Array>(bytes: T): T {
        for (let index = 0; index < bytes.length; index += 1)
          bytes[index] = (counter++ + index * 17) % 256;
        return bytes;
      },
    },
  });
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
  const mounted = await mountPlugin();
  try {
    await openSettings(mounted);
    (byLabel(mounted.container, "新增 Antigravity 配置") as HTMLButtonElement).click();
    await waitFor(() => Boolean(byLabel(mounted.container, "配置 4 名称")), "新增配置");
    (byLabel(mounted.container, "配置 3 复制") as HTMLButtonElement).click();
    await waitFor(() => Boolean(byLabel(mounted.container, "配置 5 名称")), "复制配置");
    await waitFor(() => {
      const saveButton = findButton(mounted.container, "保存设置");
      return saveButton !== undefined && !saveButton.disabled;
    }, "可保存");

    button(mounted.container, "保存设置").click();
    await waitFor(() => callsTo(mounted, "/settings").length === 1, "保存请求");
    const first = callsTo(mounted, "/settings")[0]!.body as {
      configs: Array<{ id: string }>;
    };
    assert.equal(first.configs.length, 5);
    assert.deepEqual(first.configs.slice(0, 3).map((config) => config.id), [
      "agy-default",
      "pi-default",
      "codex-default",
    ]);
    assert.match(first.configs[3]!.id, uuid);
    assert.match(first.configs[4]!.id, uuid);
    assert.equal(new Set(first.configs.map((config) => config.id)).size, 5);

    // A rerender and another save must not mint new ids for the same configs.
    await typeInto(
      byLabel(mounted.container, "配置 4 名称") as HTMLInputElement,
      "重命名配置",
    );
    await waitFor(() => {
      const saveButton = findButton(mounted.container, "保存设置");
      return saveButton !== undefined && !saveButton.disabled;
    }, "再次保存");
    button(mounted.container, "保存设置").click();
    await waitFor(() => callsTo(mounted, "/settings").length === 2, "第二次保存");
    const second = callsTo(mounted, "/settings")[1]!.body as typeof first;
    assert.deepEqual(
      second.configs.map((config) => config.id),
      first.configs.map((config) => config.id),
    );
  } finally {
    mounted.unmount();
    if (original) Object.defineProperty(globalThis, "crypto", original);
  }
});

test("DOM: Codex keeps stored env on save without exposing an env editor", async () => {
  const mounted = await mountPlugin();
  try {
    await openSettings(mounted);
    assert.equal(byLabel(mounted.container, "配置 3 Codex 环境变量"), null);

    (byLabel(mounted.container, "配置 3 复制") as HTMLButtonElement).click();
    await waitFor(
      () => Boolean(byLabel(mounted.container, "配置 4 名称")),
      "复制 Codex 配置",
    );
    assert.equal(byLabel(mounted.container, "配置 4 Codex 环境变量"), null);
    await typeInto(
      byLabel(mounted.container, "配置 3 名称") as HTMLInputElement,
      "Codex 原名",
    );
    await typeInto(
      byLabel(mounted.container, "配置 4 名称") as HTMLInputElement,
      "Codex 副本",
    );
    await waitFor(() => !button(mounted.container, "保存设置").disabled, "可保存");
    button(mounted.container, "保存设置").click();
    await waitFor(() => callsTo(mounted, "/settings").length === 1, "保存环境变量");
    const body = callsTo(mounted, "/settings")[0]!.body as {
      configs: Array<Record<string, any>>;
    };
    const byName = Object.fromEntries(
      body.configs.map((config) => [config.name, config]),
    );
    assert.deepEqual(byName["Codex 原名"].codex.env, { CODEX_PROXY_BYPASS: "1" });
    assert.deepEqual(byName["Codex 副本"].codex.env, { CODEX_PROXY_BYPASS: "1" });
    assert.deepEqual(byName["Codex 副本"].codex.legacyExtraArgs, [
      "-c",
      "model_provider=magpie",
    ]);
  } finally {
    mounted.unmount();
  }
});

test("DOM: Pi's default model accepts thinking effort and only normal Codex exposes a service selector", async () => {
  const mounted = await mountPlugin();
  try {
    await openSettings(mounted);
    // Only normal Codex exposes a service selector; no engine exposes an env editor.
    assert.equal(byLabel(mounted.container, "配置 1 Codex 模型服务"), null);
    assert.equal(byLabel(mounted.container, "配置 2 Codex 模型服务"), null);
    assert.equal(byLabel(mounted.container, "配置 1 Codex 环境变量"), null);
    assert.equal(byLabel(mounted.container, "配置 2 Codex 环境变量"), null);
    assert.ok(byLabel(mounted.container, "配置 3 Codex 模型服务"));
    assert.equal(byLabel(mounted.container, "配置 3 Codex 环境变量"), null);

    const piModel = byLabel(mounted.container, "配置 2 模型") as HTMLSelectElement;
    const piReasoning = byLabel(
      mounted.container,
      "配置 2 reasoning",
    ) as HTMLSelectElement;
    assert.deepEqual(optionValues(piReasoning), ["", "off", "low", "high"]);
    await typeInto(piReasoning, "high");
    await typeInto(piModel, "anthropic/claude-sonnet");
    await waitFor(() => piReasoning.value === "high", "切换模型保留 reasoning");
    await typeInto(piModel, "");
    await waitFor(() => piReasoning.value === "high", "切回默认保留 reasoning");

    await waitFor(() => {
      const saveButton = findButton(mounted.container, "保存设置");
      return saveButton !== undefined && !saveButton.disabled;
    }, "Pi 默认可保存");
    button(mounted.container, "保存设置").click();
    await waitFor(() => callsTo(mounted, "/settings").length === 1, "保存 Pi 默认 effort");
    const body = callsTo(mounted, "/settings")[0]!.body as {
      configs: Array<Record<string, any>>;
    };
    assert.equal(body.configs[1]!.model, null);
    assert.equal(body.configs[1]!.effort, "high");
  } finally {
    mounted.unmount();
  }
});

function agySettings(): Record<string, any> & {
  configs: Array<Record<string, any>>;
} {
  const settings = snapshot().settings as Record<string, any> & {
    configs: Array<Record<string, any>>;
  };
  settings.configs = [
    ...configDefaults(),
    {
      id: "agy-extra",
      name: "agy#2",
      type: "agy",
      enabled: true,
      roles: [],
      concurrency: 3,
      hardTimeoutSeconds: 600,
      model: "gemini-3.8-flash-low",
      effort: "low",
    },
  ];
  return settings;
}

test("DOM: agy models are a real select and reasoning is fixed to the model default", async () => {
  const settings = agySettings();
  const mounted = await mountPlugin({ state: () => snapshot({ settings }) });
  try {
    await openSettings(mounted);
    const model = byLabel(mounted.container, "配置 4 模型") as HTMLSelectElement;
    const reasoning = byLabel(
      mounted.container,
      "配置 4 reasoning",
    ) as HTMLSelectElement;
    assert.equal(model.tagName, "SELECT");
    assert.deepEqual(optionValues(model), [
      "",
      "gemini-3.8-flash-low",
      "gemini-3.8-flash-high",
      "gemini-pro-orchestrator-neon",
    ]);
    assert.equal(optionLabels(model)[0], "默认（沿用执行器）");
    assert.equal(optionLabels(model)[1], "Gemini 3.8 Flash (Low)");
    assert.equal(model.value, "gemini-3.8-flash-low");
    // The previously stored level is neither shown nor editable: agy models own their effort.
    assert.deepEqual(optionValues(reasoning), [""]);
    assert.deepEqual(optionLabels(reasoning), ["默认（随模型）"]);
    assert.equal(reasoning.disabled, true);
    assert.equal(callsTo(mounted, "/catalog/agy").length, 1);

    await typeInto(model, "gemini-pro-orchestrator-neon");
    await waitFor(
      () => model.value === "gemini-pro-orchestrator-neon",
      "选择真实模型",
    );
    assert.deepEqual(optionValues(reasoning), [""]);
    assert.equal(reasoning.value, "");

    await waitFor(() => !button(mounted.container, "保存设置").disabled, "agy 可保存");
    button(mounted.container, "保存设置").click();
    await waitFor(() => callsTo(mounted, "/settings").length === 1, "保存 agy 配置");
    const body = callsTo(mounted, "/settings")[0]!.body as {
      configs: Array<Record<string, any>>;
    };
    assert.equal(body.configs[3]!.model, "gemini-pro-orchestrator-neon");
    assert.equal(body.configs[3]!.effort, null);
  } finally {
    mounted.unmount();
  }
});

test("DOM: agy runs the directory only for an agy config and fills the select from it", async () => {
  const settings = snapshot().settings as Record<string, unknown> & {
    configs: Array<Record<string, any>>;
  };
  // Start without an agy config so adding the first one is what triggers the directory.
  settings.configs = configDefaults().filter((config) => config.type !== "agy");
  let calls = 0;
  const mounted = await mountPlugin({
    state: () => snapshot({ settings }),
    agyCatalog: async () => {
      calls += 1;
      return AGY_CATALOG;
    },
  });
  try {
    await openSettings(mounted);
    // `agy models` is a network-backed CLI command: no agy card, no request.
    assert.equal(calls, 0);
    (byLabel(mounted.container, "新增 Antigravity 配置") as HTMLButtonElement).click();
    await waitFor(() => Boolean(byLabel(mounted.container, "配置 3 模型")), "新增 agy 配置");
    await waitFor(() => calls === 1, "首个 agy 配置触发目录");
    const model = byLabel(mounted.container, "配置 3 模型") as HTMLSelectElement;
    await waitFor(
      () => optionValues(model).includes("gemini-3.8-flash-low"),
      "agy 目录加载",
    );
    assert.deepEqual(optionValues(model), [
      "",
      "gemini-3.8-flash-low",
      "gemini-3.8-flash-high",
      "gemini-pro-orchestrator-neon",
    ]);
    await typeInto(model, "gemini-3.8-flash-low");
    // Deleting the only agy config removes the need and never re-runs the CLI.
    (byLabel(mounted.container, "配置 3 删除") as HTMLButtonElement).click();
    await waitFor(() => !byLabel(mounted.container, "配置 3 模型"), "删除 agy 配置");
    assert.equal(calls, 1);
  } finally {
    mounted.unmount();
  }
});

test("DOM: a failing agy directory keeps the saved id and retries in place", async () => {
  const settings = agySettings();
  let calls = 0;
  const mounted = await mountPlugin({
    state: () => snapshot({ settings }),
    agyCatalog: async () => {
      calls += 1;
      if (calls === 1) throw new Error("agy catalog down");
      return AGY_CATALOG;
    },
  });
  try {
    await openSettings(mounted);
    const card = byLabel(mounted.container, "配置 4 模型")!.closest("details")!;
    const model = byLabel(mounted.container, "配置 4 模型") as HTMLSelectElement;
    const reasoning = byLabel(
      mounted.container,
      "配置 4 reasoning",
    ) as HTMLSelectElement;
    await waitFor(() => textOf(card).includes("agy catalog down"), "agy 目录失败");
    assert.equal(model.value, "gemini-3.8-flash-low");
    assert.deepEqual(optionValues(model), ["", "gemini-3.8-flash-low"]);
    assert.match(
      optionLabels(model)[1]!,
      /gemini-3\.8-flash-low（当前已保存）/,
    );
    assert.deepEqual(optionLabels(reasoning), ["默认（随模型）"]);
    assert.equal(reasoning.disabled, true);

    findButton(card, "重试")!.click();
    await waitFor(() => !textOf(card).includes("agy catalog down"), "agy 目录重试");
    await waitFor(
      () => optionValues(model).includes("gemini-3.8-flash-high"),
      "agy 目录恢复",
    );
    assert.equal(calls, 2);
    assert.equal(model.value, "gemini-3.8-flash-low");
    assert.equal(reasoning.value, "");
  } finally {
    mounted.unmount();
  }
});

test("DOM: a stale stored agy effort is not shown, cleared on save and never blocks", async () => {
  const settings = agySettings();
  settings.configs[3] = {
    ...settings.configs[3],
    model: "gemini-3.8-flash-low",
    effort: "high",
  };
  const mounted = await mountPlugin({ state: () => snapshot({ settings }) });
  try {
    await openSettings(mounted);
    await waitFor(
      () => Boolean(byLabel(mounted.container, "配置 4 reasoning")),
      "agy reasoning",
    );
    // The obsolete UI conflict warning is gone; the old level never blocks the save.
    assert.equal(textOf(mounted.container).includes("固定使用 low reasoning"), false);
    const reasoning = byLabel(
      mounted.container,
      "配置 4 reasoning",
    ) as HTMLSelectElement;
    assert.deepEqual(optionValues(reasoning), [""]);
    assert.deepEqual(optionLabels(reasoning), ["默认（随模型）"]);
    assert.equal(reasoning.disabled, true);
    assert.equal(reasoning.value, "");

    await waitFor(() => !button(mounted.container, "保存设置").disabled, "旧 effort 不阻止保存");
    button(mounted.container, "保存设置").click();
    await waitFor(() => callsTo(mounted, "/settings").length === 1, "保存 agy 默认 effort");
    const body = callsTo(mounted, "/settings")[0]!.body as {
      configs: Array<Record<string, any>>;
    };
    assert.equal(body.configs[3]!.model, "gemini-3.8-flash-low");
    assert.equal(body.configs[3]!.effort, null);
  } finally {
    mounted.unmount();
  }
});

test("DOM: Codex directory loading/failure is shown on an explicit-service card and keeps selections", async () => {
  const settings = snapshot().settings as Record<string, unknown> & {
    configs: Array<Record<string, any>>;
  };
  settings.configs = configDefaults();
  settings.configs[2] = {
    ...settings.configs[2],
    model: "magpie-1",
    effort: "high",
    codex: { ...settings.configs[2].codex, modelProvider: "custom-svc" },
  };
  let directoryCalls = 0;
  let resolveDirectory: (value: unknown) => void = () => {};
  let rejectDirectory: (error: Error) => void = () => {};
  const pendingDirectory = new Promise((resolve, reject) => {
    resolveDirectory = resolve;
    rejectDirectory = reject;
  });
  const mounted = await mountPlugin({
    state: () => snapshot({ settings }),
    codexProviders: () => {
      directoryCalls += 1;
      return directoryCalls === 1
        ? pendingDirectory
        : Promise.resolve(CODEX_DIRECTORY);
    },
    codexProviderModels: async (modelProvider) => ({
      modelProvider,
      models: ["magpie-1"],
    }),
  });
  try {
    await openSettings(mounted);
    const card = byLabel(
      mounted.container,
      "配置 3 Codex 模型服务",
    )!.closest("details")!;
    await waitFor(() => textOf(card).includes("正在读取模型目录"), "目录加载中");
    const provider = byLabel(
      mounted.container,
      "配置 3 Codex 模型服务",
    ) as HTMLSelectElement;
    const model = byLabel(mounted.container, "配置 3 模型") as HTMLSelectElement;
    const reasoning = byLabel(
      mounted.container,
      "配置 3 reasoning",
    ) as HTMLSelectElement;
    assert.equal(provider.value, "custom-svc");
    assert.equal(model.value, "magpie-1");
    assert.equal(reasoning.value, "high");

    rejectDirectory(new Error("directory down"));
    await waitFor(() => textOf(card).includes("directory down"), "显式服务卡片显示目录错误");
    assert.equal(provider.value, "custom-svc");
    assert.equal(model.value, "magpie-1");
    assert.equal(reasoning.value, "high");

    findButton(card, "重试")!.click();
    await waitFor(() => !textOf(card).includes("directory down"), "目录重试恢复");
    assert.equal(directoryCalls, 2);
    assert.equal(provider.value, "custom-svc");
    assert.equal(model.value, "magpie-1");
    assert.equal(reasoning.value, "high");
    resolveDirectory(CODEX_DIRECTORY);
  } finally {
    mounted.unmount();
  }
});

function configCards(root: ParentNode): HTMLDetailsElement[] {
  return [...root.querySelectorAll(".worker-type-settings")] as HTMLDetailsElement[];
}
function configCardNames(root: ParentNode): string[] {
  return configCards(root).map((card) =>
    textOf(card.querySelector(".worker-type-identity strong")),
  );
}

test("DOM: config summaries follow draft roles and settings reopen closed", async () => {
  const mounted = await mountPlugin();
  try {
    await openSettings(mounted);
    const cards = configCards(mounted.container);
    assert.deepEqual(cards.map((card) => card.open), [false, false, false]);
    const card = cards[0]!;
    const summary = card.querySelector("summary")!;
    assert.equal(textOf(summary.querySelector(".worker-type-roles")), "未设置角色");
    summary.click();
    assert.equal(card.open, true);
    (byLabel(card, "配置 1 任务角色 开发") as HTMLInputElement).click();
    (byLabel(card, "配置 1 任务角色 测试") as HTMLInputElement).click();
    await waitFor(
      () => textOf(summary.querySelector(".worker-type-roles")) === "测试、开发",
      "角色摘要实时更新并按目录排序",
    );
    assert.equal(card.open, true);
    (byLabel(card, "配置 1 下移 Agy default") as HTMLButtonElement).click();
    await waitFor(() => configCards(mounted.container)[1] === card, "移动已展开配置");
    assert.equal(card.open, true);
    summary.click();
    assert.equal(card.open, false);
    assert.equal(textOf(summary.querySelector(".worker-type-roles")), "测试、开发");
    summary.click();
    (byLabel(card, "配置 2 任务角色 测试") as HTMLInputElement).click();
    (byLabel(card, "配置 2 任务角色 开发") as HTMLInputElement).click();
    await waitFor(
      () => textOf(summary.querySelector(".worker-type-roles")) === "未设置角色",
      "清空角色显示占位",
    );
    button(mounted.container, "返回列表").click();
    await openSettings(mounted);
    assert.deepEqual(configCards(mounted.container).map((item) => item.open), [false, false, false]);
    assert.equal(callsTo(mounted, "/settings").length, 0);
  } finally {
    mounted.unmount();
  }
});

function dragHandles(root: ParentNode): HTMLElement[] {
  return [...root.querySelectorAll(".worker-drag-handle")] as HTMLElement[];
}
async function fireDrag(
  target: Element,
  type: string,
  relatedTarget?: Element | null,
) {
  const view = target.ownerDocument.defaultView as unknown as {
    Event: new (type: string, init?: { bubbles?: boolean }) => Event;
    MouseEvent: new (
      type: string,
      init?: { bubbles?: boolean; relatedTarget?: EventTarget | null },
    ) => Event;
  };
  // MouseEvent carries relatedTarget, which dragleave needs to distinguish crossing children
  // from actually leaving the config list.
  target.dispatchEvent(
    relatedTarget === undefined
      ? new view.Event(type, { bubbles: true })
      : new view.MouseEvent(type, { bubbles: true, relatedTarget }),
  );
  await delay(0);
}

test("DOM: reorder buttons keep id-keyed drafts and save the new config order", async () => {
  const mounted = await mountPlugin();
  try {
    await openSettings(mounted);
    assert.deepEqual(configCardNames(mounted.container), [
      "Agy default",
      "Pi default",
      "Codex default",
    ]);
    configCards(mounted.container)[0]!.querySelector("summary")!.click();

    // Draft edits stay attached to their config id, not to a list position.
    await typeInto(
      byLabel(mounted.container, "配置 1 名称") as HTMLInputElement,
      "Agy 首选",
    );
    await typeInto(
      byLabel(mounted.container, "配置 3 名称") as HTMLInputElement,
      "Codex 改名",
    );

    assert.equal(
      (byLabel(mounted.container, "配置 1 上移 Agy 首选") as HTMLButtonElement).disabled,
      true,
    );
    (byLabel(mounted.container, "配置 3 上移 Codex 改名") as HTMLButtonElement).click();
    await waitFor(
      () =>
        configCardNames(mounted.container).join("|") ===
        "Agy 首选|Codex 改名|Pi default",
      "按钮上移",
    );
    assert.equal(
      (byLabel(mounted.container, "配置 3 下移 Pi default") as HTMLButtonElement).disabled,
      true,
    );

    // The moved card keeps its name input, default id and open state.
    assert.equal(
      (byLabel(mounted.container, "配置 2 名称") as HTMLInputElement).value,
      "Codex 改名",
    );
    assert.equal(
      (byLabel(mounted.container, "默认 Worker 配置") as HTMLSelectElement).value,
      "agy-default",
    );
    assert.equal(
      (byLabel(mounted.container, "配置 1 Agy 首选")!.closest("details") as HTMLDetailsElement)
        .open,
      true,
    );

    button(mounted.container, "保存设置").click();
    await waitFor(() => callsTo(mounted, "/settings").length === 1, "保存排序");
    const body = callsTo(mounted, "/settings")[0]!.body as {
      configs: Array<{ id: string; name: string; codex?: { env: Record<string, string> } }>;
      defaultConfigId: string;
    };
    assert.deepEqual(
      body.configs.map((config) => config.id),
      ["agy-default", "codex-default", "pi-default"],
    );
    assert.deepEqual(
      body.configs.map((config) => config.name),
      ["Agy 首选", "Codex 改名", "Pi default"],
    );
    assert.equal(body.configs[1]!.codex!.env.CODEX_PROXY_BYPASS, "1");
    assert.equal(body.defaultConfigId, "agy-default");

    // The saved order is what the reloaded editor shows.
    await waitFor(
      () =>
        configCardNames(mounted.container).join("|") ===
        "Agy 首选|Codex 改名|Pi default",
      "保存后顺序一致",
    );
  } finally {
    mounted.unmount();
  }
});

test("DOM: drag handle reorders with target feedback and a cancelled drag changes nothing", async () => {
  const mounted = await mountPlugin();
  try {
    await openSettings(mounted);
    const initialOrder = configCardNames(mounted.container);
    assert.deepEqual(initialOrder, ["Agy default", "Pi default", "Codex default"]);
    configCards(mounted.container)[0]!.querySelector("summary")!.click();

    await fireDrag(dragHandles(mounted.container)[0]!, "dragstart");
    await waitFor(
      () => configCards(mounted.container)[0]!.getAttribute("data-dragging") === "true",
      "拖动反馈",
    );
    await fireDrag(configCards(mounted.container)[2]!, "dragover");
    await waitFor(
      () => configCards(mounted.container)[2]!.getAttribute("data-drop-target") === "true",
      "目标反馈",
    );
    await fireDrag(configCards(mounted.container)[2]!, "drop");
    await waitFor(
      () =>
        configCardNames(mounted.container).join("|") ===
        "Pi default|Codex default|Agy default",
      "拖放排序",
    );
    assert.equal(configCards(mounted.container).length, 3);
    assert.equal(
      configCards(mounted.container).some((card) => card.getAttribute("data-dragging")),
      false,
    );

    // Dragging the default config away keeps its id as default and keeps its card open.
    assert.equal(
      (byLabel(mounted.container, "默认 Worker 配置") as HTMLSelectElement).value,
      "agy-default",
    );
    const defaultCard = byLabel(mounted.container, "配置 3 Agy default")!.closest(
      "details",
    ) as HTMLDetailsElement;
    assert.equal(defaultCard.open, true);

    // A cancelled drag (dragend without drop) must not move or drop any config.
    await fireDrag(dragHandles(mounted.container)[0]!, "dragstart");
    await fireDrag(dragHandles(mounted.container)[0]!, "dragend");
    assert.deepEqual(configCardNames(mounted.container), [
      "Pi default",
      "Codex default",
      "Agy default",
    ]);
    assert.equal(configCards(mounted.container).length, 3);
    assert.equal(
      configCards(mounted.container).some(
        (card) => card.getAttribute("data-dragging") === "true",
      ),
      false,
    );

    // The handle never toggles the card, and the move buttons cover keyboard/mobile use.
    (dragHandles(mounted.container)[2]!).click();
    await delay(0);
    assert.equal(defaultCard.open, true);
    assert.equal(
      (byLabel(mounted.container, "默认 Worker 配置") as HTMLSelectElement).value,
      "agy-default",
    );
    assert.equal(configCards(mounted.container).length, 3);

    (byLabel(mounted.container, "配置 1 下移 Pi default") as HTMLButtonElement).click();
    await waitFor(
      () =>
        configCardNames(mounted.container).join("|") ===
        "Codex default|Pi default|Agy default",
      "按钮下移",
    );
    assert.equal(defaultCard.open, true);
    assert.equal(configCards(mounted.container).length, 3);
  } finally {
    mounted.unmount();
  }
});

test("DOM: crossing cards keeps the drop outline and only leaving the list clears it", async () => {
  const mounted = await mountPlugin();
  try {
    await openSettings(mounted);
    const list = mounted.container.querySelector(
      ".worker-settings-configs",
    ) as HTMLElement;
    const hasTarget = () =>
      configCards(mounted.container).some(
        (card) => card.getAttribute("data-drop-target") === "true",
      );

    await fireDrag(dragHandles(mounted.container)[0]!, "dragstart");
    await fireDrag(configCards(mounted.container)[1]!, "dragover");
    await waitFor(
      () => configCards(mounted.container)[1]!.getAttribute("data-drop-target") === "true",
      "目标高亮",
    );

    // Leaving the previous card for the next one, or leaving a card into its own child,
    // must keep the outline on the new target.
    await fireDrag(configCards(mounted.container)[0]!, "dragleave", configCards(mounted.container)[1]);
    await fireDrag(
      configCards(mounted.container)[1]!,
      "dragleave",
      configCards(mounted.container)[1]!.querySelector("summary"),
    );
    assert.equal(
      configCards(mounted.container)[1]!.getAttribute("data-drop-target"),
      "true",
    );

    // Actually leaving the config list clears the target.
    await fireDrag(
      list,
      "dragleave",
      mounted.container.querySelector(".worker-heading"),
    );
    await waitFor(() => !hasTarget(), "离开列表清空目标");

    // Re-entering a card restores the outline, and the drop still applies the order.
    await fireDrag(configCards(mounted.container)[2]!, "dragover");
    await waitFor(
      () => configCards(mounted.container)[2]!.getAttribute("data-drop-target") === "true",
      "重新进入目标",
    );
    await fireDrag(configCards(mounted.container)[2]!, "drop");
    await waitFor(
      () =>
        configCardNames(mounted.container).join("|") ===
        "Pi default|Codex default|Agy default",
      "拖放排序",
    );
    assert.equal(hasTarget(), false);
    assert.equal(configCards(mounted.container).length, 3);
  } finally {
    mounted.unmount();
  }
});

test("DOM: dragenter moves the target outline before any dragover", async () => {
  const mounted = await mountPlugin();
  try {
    await openSettings(mounted);
    const list = mounted.container.querySelector(
      ".worker-settings-configs",
    ) as HTMLElement;

    await fireDrag(dragHandles(mounted.container)[0]!, "dragstart");
    await fireDrag(configCards(mounted.container)[1]!, "dragover");
    await waitFor(
      () => configCards(mounted.container)[1]!.getAttribute("data-drop-target") === "true",
      "旧目标高亮",
    );

    // Only a dragenter on the new card: the outline must move before the next dragover.
    await fireDrag(configCards(mounted.container)[2]!, "dragenter");
    assert.equal(
      configCards(mounted.container)[2]!.getAttribute("data-drop-target"),
      "true",
    );
    assert.equal(
      configCards(mounted.container)[1]!.getAttribute("data-drop-target"),
      null,
    );

    // The old target's leave (relatedTarget = new card) must not clear the new outline.
    await fireDrag(
      configCards(mounted.container)[1]!,
      "dragleave",
      configCards(mounted.container)[2],
    );
    assert.equal(
      configCards(mounted.container)[2]!.getAttribute("data-drop-target"),
      "true",
    );

    // Leaving the whole list still clears, and re-entering restores the target.
    await fireDrag(
      list,
      "dragleave",
      mounted.container.querySelector(".worker-heading"),
    );
    await waitFor(
      () =>
        !configCards(mounted.container).some(
          (card) => card.getAttribute("data-drop-target") === "true",
        ),
      "离开列表清空目标",
    );
    await fireDrag(configCards(mounted.container)[2]!, "dragenter");
    await waitFor(
      () => configCards(mounted.container)[2]!.getAttribute("data-drop-target") === "true",
      "重新进入目标",
    );

    await fireDrag(configCards(mounted.container)[2]!, "drop");
    await waitFor(
      () =>
        configCardNames(mounted.container).join("|") ===
        "Pi default|Codex default|Agy default",
      "拖放排序",
    );
    assert.equal(configCards(mounted.container).length, 3);
  } finally {
    mounted.unmount();
  }
});

function jsonl(events: Array<Record<string, unknown>>): string {
  return events.map((event) => JSON.stringify(event)).join("\n") + "\n";
}

test("DOM: the conversation tab is default and the host view reads /input plus parsed events", async () => {
  const piRun = run();
  const record = worker({
    type: "pi",
    configId: "pi-default",
    configName: "Pi default",
    latestRun: piRun,
  });
  const answer = {
    role: "assistant",
    content: [{ type: "text", text: "pi 答复" }],
  };
  const events = jsonl([
    // Pi echoes the prompt; `/input` stays the single source of the user row.
    {
      type: "message_start",
      message: { role: "user", content: [{ type: "text", text: "请执行任务" }] },
    },
    {
      type: "message_end",
      message: { role: "user", content: [{ type: "text", text: "请执行任务" }] },
    },
    { type: "message_start", message: { role: "assistant", content: [] } },
    {
      type: "message_update",
      assistantMessageEvent: { type: "text_start", contentIndex: 0 },
    },
    {
      type: "message_update",
      assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "pi " },
    },
    {
      type: "message_update",
      assistantMessageEvent: {
        type: "text_delta",
        contentIndex: 0,
        delta: "答复",
      },
    },
    {
      type: "message_update",
      assistantMessageEvent: {
        type: "text_end",
        contentIndex: 0,
        content: "pi 答复",
      },
    },
    { type: "message_end", message: answer },
    { type: "turn_end", message: answer },
  ]);
  const mounted = await mountPlugin({
    conversation: true,
    logs: () => ({ text: events, nextCursor: null, done: true }),
    input: () => ({ prompt: "请执行任务" }),
    detail: () => ({ worker: record, runs: [piRun] }),
  });
  try {
    await openDetail(mounted);
    await waitFor(() => mounted.views.length >= 1, "宿主对话视图");
    await waitFor(
      () => textOf(mounted.container).includes("pi 答复"),
      "对话内容",
    );
    assert.equal(
      findButton(mounted.container, "对话")!.getAttribute("aria-pressed"),
      "true",
    );
    // The overview card reads the same run before the detail surface opens, so the same input
    // request appears twice; only the detail request carries every parsed event.
    const inputCalls = mounted.calls
      .filter((call) => call.path.includes("/input"))
      .map((call) => call.path);
    assert.deepEqual([...new Set(inputCalls)], [
      "/workers/worker-1/input?runId=run-1",
    ]);
    const view = mounted.views.at(-1)!;
    assert.equal(view.provider, "pi");
    const rows = view.messages;
    // The prompt arrives once from `/input`; Pi's echo of the same prompt is not repeated.
    assert.equal(
      rows.filter((row) => row.text === "请执行任务").length,
      1,
    );
    assert.deepEqual(rows[0], { id: "__input", role: "user", text: "请执行任务" });
    assert.equal(rows.filter((row) => row.text === "pi 答复").length, 1);
    // pi is reported as pi; the plugin never pretends to be Codex.
    assert.equal(view.provider, "pi");
  } finally {
    mounted.unmount();
  }
});

test("DOM: an older host keeps a readable fallback and the raw/stderr pages", async () => {
  const completed = run({
    status: "completed",
    finishedAt: new Date().toISOString(),
    exitCode: 0,
    finalText: "存储的最终答复",
  });
  const record = worker({ latestRun: completed });
  const mounted = await mountPlugin({
    logs: (_id, pathAndQuery) =>
      pathAndQuery.includes("stream=stderr")
        ? { text: "stderr 一行", nextCursor: null, done: true }
        : {
            text: jsonl([{ type: "final", text: "dsh 答复" }]),
            nextCursor: null,
            done: true,
          },
    input: () => {
      throw new Error("服务器版本较旧");
    },
    detail: () => ({ worker: record, runs: [completed] }),
  });
  try {
    await openDetail(mounted);
    await waitFor(
      () => textOf(mounted.container).includes("dsh 答复"),
      "回退对话",
    );
    assert.ok(textOf(mounted.container).includes("当前宿主不支持对话视图"));
    // The stored final text is not duplicated under the conversation that already has it.
    assert.equal(textOf(mounted.container).includes("存储的最终答复"), false);

    findButton(mounted.container, "原始事件")!.click();
    await waitFor(
      () => textOf(byLabel(mounted.container, "原始事件日志")).includes("dsh 答复"),
      "原始事件",
    );
    findButton(mounted.container, "stderr")!.click();
    await waitFor(
      () => textOf(byLabel(mounted.container, "stderr 日志")).includes("stderr 一行"),
      "stderr",
    );
  } finally {
    mounted.unmount();
  }
});

test("DOM: the stored result appears once, only after the log really ends", async () => {
  const completed = run({
    status: "completed",
    finishedAt: new Date().toISOString(),
    finalText: "过期运行的结果",
  });
  const record = worker({ latestRun: completed });
  let polls = 0;
  const mounted = await mountPlugin({
    logs: () => {
      polls += 1;
      // Still no record and still not terminal: an empty running page, then the end.
      // The overview card consumes the first empty page before the detail surface opens.
      return polls <= 2
        ? { text: "", nextCursor: "1", done: false }
        : { text: "", nextCursor: null, done: true };
    },
    detail: () => ({ worker: record, runs: [completed] }),
  });
  try {
    await openDetail(mounted);
    await waitFor(() => polls >= 1, "首次读取");
    assert.equal(
      textOf(mounted.container).includes("过期运行的结果"),
      false,
      "the stored result must not flash before terminal EOF",
    );
    await waitFor(
      () => textOf(mounted.container).includes("仅显示存储的运行结果"),
      "仅结果提示",
    );
    const body = textOf(mounted.container);
    assert.equal(body.split("过期运行的结果").length - 1, 1);
  } finally {
    mounted.unmount();
  }
});

test("DOM: the conversation drains every page and retries an empty running page", async () => {
  let cursorCalls = 0;
  const mounted = await mountPlugin({
    logs: (_id, pathAndQuery) => {
      if (!pathAndQuery.includes("cursor="))
        return {
          text: jsonl([{ type: "text", text: "第一页" }]),
          nextCursor: "1",
          done: false,
        };
      cursorCalls++;
      if (cursorCalls <= 1)
        return { text: "", nextCursor: "1", done: false };
      return {
        text: jsonl([{ type: "text", text: "最新答复" }]),
        nextCursor: null,
        done: true,
      };
    },
  });
  try {
    await openDetail(mounted);
    await waitFor(
      () => textOf(mounted.container).includes("第一页最新答复"),
      "拉取到最新",
    );
    const logCalls = mounted.calls.filter((call) => call.path.includes("/logs?"));
    assert.ok(logCalls.length >= 3, JSON.stringify(logCalls.map((call) => call.path)));
    assert.ok(
      logCalls.filter((call) => call.path.includes("cursor=1")).length >= 2,
      "an empty running page keeps the cursor and retries",
    );
    assert.ok(!logCalls.some((call) => call.path.includes("stream=stderr")));
  } finally {
    mounted.unmount();
  }
});

test("DOM: the conversation reads its last page first and prepends earlier pages in log order", async () => {
  const completed = run({
    status: "completed",
    finishedAt: new Date().toISOString(),
    exitCode: 0,
  });
  const record = worker({ latestRun: completed });
  const requests: string[] = [];
  const mounted = await mountPlugin({
    conversation: true,
    logs: (_id, pathAndQuery) => {
      requests.push(pathAndQuery);
      if (pathAndQuery.includes("before=900"))
        return {
          // The earlier page ends its own turn, so it stays a row of its own after the rebuild.
          text: jsonl([
            { type: "text", text: "更早一段" },
            { type: "status", phase: "turn_end" },
          ]),
          prevCursor: null,
          nextCursor: "900",
          done: true,
        };
      return {
        text: jsonl([{ type: "text", text: "尾页答复" }]),
        prevCursor: "900",
        nextCursor: null,
        done: true,
      };
    },
    input: () => ({ prompt: "请执行任务" }),
    detail: () => ({ worker: record, runs: [completed] }),
  });
  try {
    await openDetail(mounted);
    await waitFor(
      () => textOf(mounted.container).includes("尾页答复"),
      "尾页对话",
    );
    // Opening a run reads only the end of its log: one tail page, no history request. The
    // overview card already read the same tail before the detail surface opened.
    const baseline = requests.length;
    await delay(30);
    assert.deepEqual(requests.length, baseline, JSON.stringify(requests));
    const tailRequest = requests.at(-1)!;
    assert.ok(tailRequest.includes("tail=true"), tailRequest);
    assert.equal(tailRequest.includes("cursor="), false);
    assert.equal(tailRequest.includes("before="), false);
    // The run's first prompt belongs to the log start, which is not loaded yet.
    assert.equal(textOf(mounted.container).includes("请执行任务"), false);
    const box = byLabel(mounted.container, "对话内容")!;
    const view = mounted.dom.window as unknown as {
      Event: new (type: string) => Event;
    };
    // The first placement and a downward or motionless scroll never read history.
    box.dispatchEvent(new view.Event("scroll"));
    box.dispatchEvent(new view.Event("scroll"));
    await delay(60);
    assert.deepEqual(requests.length, baseline, JSON.stringify(requests));
    // A real upward move to the top does. jsdom has no layout, so the offset is simulated.
    const metrics = stubScrollMetrics(box);
    metrics.clientHeight = 300;
    metrics.scrollHeight = 2000;
    metrics.scrollTop = 400;
    box.dispatchEvent(new view.Event("scroll"));
    metrics.scrollTop = 0;
    box.dispatchEvent(new view.Event("scroll"));
    await waitFor(
      () => textOf(mounted.container).includes("更早一段"),
      "更早内容",
    );
    assert.equal(requests.filter((path) => path.includes("before=900")).length, 1);
    await waitFor(
      () => textOf(mounted.container).includes("请执行任务"),
      "日志开头的提示词",
    );
    const rows = mounted.views.at(-1)!.messages.map((row) => String(row.text));
    assert.deepEqual(rows, ["请执行任务", "更早一段", "尾页答复"]);
  } finally {
    mounted.unmount();
  }
});

test("DOM: a short tail page pages back only on an upward wheel at the top", async () => {
  const completed = run({
    status: "completed",
    finishedAt: new Date().toISOString(),
    exitCode: 0,
  });
  const record = worker({ latestRun: completed });
  const requests: string[] = [];
  const mounted = await mountPlugin({
    conversation: true,
    detail: () => ({ worker: record, runs: [completed] }),
    logs: (_id, pathAndQuery) => {
      requests.push(pathAndQuery);
      if (!pathAndQuery.includes("before="))
        return {
          text: jsonl([{ type: "text", text: "唯一尾页" }]),
          prevCursor: "40",
          nextCursor: null,
          done: true,
        };
      return {
        text: jsonl([
          { type: "text", text: "开头一段" },
          { type: "status", phase: "turn_end" },
        ]),
        // Another page stays available, so a spurious scroll would request a second one.
        prevCursor: "10",
        nextCursor: "40",
        done: true,
      };
    },
  });
  try {
    await openDetail(mounted);
    await waitFor(
      () => textOf(mounted.container).includes("唯一尾页"),
      "短尾页",
    );
    // A tail page that fits the panel is not extended by itself. The overview card read the
    // same tail once before the detail surface opened.
    await delay(80);
    const baseline = requests.length;
    assert.deepEqual(requests.length, baseline, JSON.stringify(requests));
    const box = byLabel(mounted.container, "对话内容")!;
    const view = mounted.dom.window as unknown as {
      WheelEvent: new (type: string, init: { deltaY: number }) => Event;
    };
    // A downward wheel at the top requests nothing; an upward one asks for the page above.
    box.dispatchEvent(new view.WheelEvent("wheel", { deltaY: 120 }));
    await delay(60);
    assert.deepEqual(requests.length, baseline, JSON.stringify(requests));
    box.dispatchEvent(new view.WheelEvent("wheel", { deltaY: -120 }));
    await waitFor(
      () => textOf(mounted.container).includes("开头一段"),
      "主动翻页",
    );
    assert.ok(requests.at(-1)!.includes("before=40"), requests.at(-1));
  } finally {
    mounted.unmount();
  }
});

test("DOM: an earlier page from a short tail replaces the followed bottom with its own start", async () => {
  const completed = run({
    status: "completed",
    finishedAt: new Date().toISOString(),
    exitCode: 0,
  });
  const record = worker({ latestRun: completed });
  const requests: string[] = [];
  const mounted = await mountPlugin({
    detail: () => ({ worker: record, runs: [completed] }),
    logs: (_id, pathAndQuery) => {
      requests.push(pathAndQuery);
      if (!pathAndQuery.includes("before="))
        return {
          text: jsonl([{ type: "text", text: "唯一尾页" }]),
          prevCursor: "40",
          nextCursor: null,
          done: true,
        };
      return {
        text: jsonl([
          { type: "text", text: "开头一段" },
          { type: "status", phase: "turn_end" },
        ]),
        // Another page stays available, so a spurious scroll would request a second one.
        prevCursor: "10",
        nextCursor: "40",
        done: true,
      };
    },
  });
  try {
    await openDetail(mounted);
    await waitFor(
      () => textOf(mounted.container).includes("唯一尾页"),
      "短尾页",
    );
    const box = byLabel(mounted.container, "对话内容")!;
    // The tail page fits the panel: there is no scroll range to keep.
    const metrics = stubScrollMetrics(box);
    metrics.clientHeight = 300;
    metrics.scrollHeight = 200;
    const view = mounted.dom.window as unknown as {
      WheelEvent: new (type: string, init: { deltaY: number }) => Event;
    };
    box.dispatchEvent(new view.WheelEvent("wheel", { deltaY: -120 }));
    await waitFor(
      () => textOf(mounted.container).includes("开头一段"),
      "上滚加载到更早内容",
    );
    assert.ok(requests.at(-1)!.includes("before=40"), requests.at(-1));
    // The host keeps following the newest row while the rows are drawn; the earlier page must
    // still open at its own first row.
    metrics.scrollHeight = 900;
    metrics.scrollTop = 600;
    const scrollEvents = mounted.dom.window as unknown as { Event: new (type: string) => Event };
    box.dispatchEvent(new scrollEvents.Event("scroll"));
    FakeResizeObserver.flush();
    assert.equal(metrics.scrollTop, 0, "短尾页翻页后应停在新增内容的开头");
    // The browser then delivers the scroll of that compensation; it is not a reader move.
    box.dispatchEvent(new scrollEvents.Event("scroll"));
    await delay(120);
    assert.equal(
      requests.filter((path) => path.includes("before=")).length,
      1,
      JSON.stringify(requests),
    );
    // That hold ended with the first overflowing page.
    metrics.scrollTop = 500;
    FakeResizeObserver.flush();
    assert.equal(metrics.scrollTop, 500);
  } finally {
    mounted.unmount();
  }
});

test("DOM: a tail with no readable row loads the last output without a scroll", async () => {
  const running = run();
  const record = worker({
    type: "pi",
    configId: "pi-default",
    configName: "Pi default",
    latestRun: running,
  });
  const requests: string[] = [];
  let liveSent = false;
  const mounted = await mountPlugin({
    state: () => snapshot({ workers: [record] }),
    detail: () => ({ worker: record, runs: [running] }),
    logs: (_id, pathAndQuery) => {
      requests.push(pathAndQuery);
      if (pathAndQuery.includes("tail=true"))
        return {
          // The window can start inside one large ignored event; the only complete line after
          // it is a lifecycle notice, so this page renders nothing at all.
          text:
            '{"type":"agent_end","messages":[{"role":"assistant","content":[{"type":"text","text":"很长' +
            "\n" +
            jsonl([{ type: "agent_settled", aborted: false }]),
          prevCursor: "9000",
          nextCursor: "12000",
          done: false,
        };
      if (pathAndQuery.includes("before=9000"))
        return {
          text: jsonl([
            {
              type: "message_end",
              message: {
                role: "assistant",
                content: [{ type: "text", text: "已有的最近输出" }],
              },
            },
          ]),
          prevCursor: "4000",
          nextCursor: "9000",
          done: false,
        };
      if (pathAndQuery.includes("before=4000"))
        return {
          text: jsonl([
            {
              type: "message_end",
              message: {
                role: "assistant",
                content: [{ type: "text", text: "开头一段" }],
              },
            },
          ]),
          prevCursor: null,
          nextCursor: "4000",
          done: false,
        };
      if (!liveSent) {
        liveSent = true;
        return {
          text: jsonl([
            {
              type: "message_update",
              assistantMessageEvent: {
                type: "text_delta",
                delta: "实时追加",
                contentIndex: 0,
              },
            },
          ]),
          nextCursor: "12500",
          done: false,
        };
      }
      return { text: "", nextCursor: "12500", done: false };
    },
  });
  try {
    // No wheel, touch, or scroll: the opening window itself pulls the earlier output.
    await waitFor(
      () => textOf(mounted.container).includes("已有的最近输出"),
      "首屏预载最近输出",
    );
    // One automatic page is enough once the pane has a row; the older page waits for a gesture.
    assert.equal(
      requests.filter((path) => path.includes("before=")).length,
      1,
      JSON.stringify(requests),
    );
    // The forward cursor still runs from the tail's end, so live output lands below.
    await waitFor(
      () => textOf(mounted.container).includes("实时追加"),
      "实时追加",
    );
    const text = textOf(mounted.container);
    assert.ok(
      text.indexOf("已有的最近输出") < text.lastIndexOf("实时追加"),
      text,
    );
    // Upward paging keeps working from the newly preloaded window.
    const box = byLabel(mounted.container, "对话内容")!;
    const metrics = stubScrollMetrics(box);
    const view = mounted.dom.window as unknown as {
      Event: new (type: string) => Event;
    };
    metrics.clientHeight = 300;
    metrics.scrollHeight = 900;
    metrics.scrollTop = 600;
    box.dispatchEvent(new view.Event("scroll"));
    metrics.scrollTop = 0;
    box.dispatchEvent(new view.Event("scroll"));
    await waitFor(
      () => textOf(mounted.container).includes("开头一段"),
      "上滚读取更早内容",
    );
  } finally {
    mounted.unmount();
  }
});

test("DOM: a tail of folded tool rows preloads older history until the card scrolls", async () => {
  const running = run();
  const record = worker({
    type: "pi",
    configId: "pi-default",
    configName: "Pi default",
    latestRun: running,
  });
  const requests: string[] = [];
  let releaseTail: () => void = () => {};
  const tailGate = new Promise<void>((resolve) => {
    releaseTail = resolve;
  });
  let releaseEarlier: () => void = () => {};
  const earlierGate = new Promise<void>((resolve) => {
    releaseEarlier = resolve;
  });
  const tail = jsonl([
    { type: "tool_execution_start", toolCallId: "t1", toolName: "bash", args: { command: "ls" } },
    { type: "tool_execution_end", toolCallId: "t1", toolName: "bash", result: { content: [{ type: "text", text: "a\nb" }] } },
    { type: "tool_execution_start", toolCallId: "t2", toolName: "read", args: { path: "x" } },
    { type: "tool_execution_end", toolCallId: "t2", toolName: "read", result: { content: [{ type: "text", text: "y" }] } },
  ]);
  const message = (text: string) =>
    jsonl([
      {
        type: "message_end",
        message: { role: "assistant", content: [{ type: "text", text }] },
      },
    ]);
  const mounted = await mountPlugin({
    conversation: true,
    state: () => snapshot({ workers: [record] }),
    detail: () => ({ worker: record, runs: [running] }),
    logs: async (_id, pathAndQuery) => {
      requests.push(pathAndQuery);
      if (pathAndQuery.includes("tail=true")) {
        await tailGate;
        return { text: tail, prevCursor: "7000", nextCursor: "8000", done: false };
      }
      if (pathAndQuery.includes("before=7000")) {
        // The older page is what gives the card a scroll range.
        metrics.scrollHeight = 900;
        // Held so a reader gesture can land while the opening fill is still in flight.
        await earlierGate;
        return { text: message("更早的回答"), prevCursor: "2000", nextCursor: "7000", done: false };
      }
      if (pathAndQuery.includes("before=2000"))
        return { text: message("最开头"), prevCursor: null, nextCursor: "2000", done: false };
      return { text: "", nextCursor: "8000", done: false };
    },
  });
  // jsdom has no layout: the card is a 300px viewport whose two folded tool rows fit easily.
  const box = await (async () => {
    await waitFor(() => Boolean(byLabel(mounted.container, "对话内容")), "卡片对话");
    return byLabel(mounted.container, "对话内容")!;
  })();
  const metrics = stubScrollMetrics(box);
  metrics.clientHeight = 300;
  // The folded rows overflow by a sliver: technically scrollable, but with nothing to browse.
  metrics.scrollHeight = 340;
  let releaseDone = false;
  try {
    releaseTail();
    releaseDone = true;
    // Without any reader gesture the card asks for the page above the folded rows.
    await waitFor(
      () => requests.some((path) => path.includes("before=7000")),
      "预载请求",
    );
    // A reader who pushes the short list before that page arrives must not start a second read of
    // the same cursor: the opening fill already owns it, so nothing is inserted twice.
    const window = mounted.dom.window as unknown as {
      Event: new (type: string) => Event;
      WheelEvent: new (type: string, init: { deltaY: number }) => Event;
    };
    metrics.scrollTop = 0;
    box.dispatchEvent(new window.Event("scroll"));
    box.dispatchEvent(new window.WheelEvent("wheel", { deltaY: -120 }));
    await delay(60);
    assert.equal(
      requests.filter((path) => path.includes("before=7000")).length,
      1,
      JSON.stringify(requests),
    );
    releaseEarlier();
    await waitFor(
      () => JSON.stringify(mounted.views.at(-1)?.messages ?? []).includes("更早的回答"),
      "预载更早历史",
    );
    const before = requests.filter((path) => path.includes("before="));
    assert.deepEqual(before.length, 1, JSON.stringify(requests));
    assert.ok(before[0]!.includes("before=7000"), before[0]);
    // The tool rows are kept, and the older answer stays above them in log order.
    await waitFor(
      () => (mounted.views.at(-1)?.messages.length ?? 0) === 3,
      "折叠工具行仍在",
    );
    const messages = mounted.views.at(-1)!.messages;
    assert.equal(String(messages[0]!.text), "更早的回答");
    assert.equal(
      messages.filter((row) => String(row.text) === "更早的回答").length,
      1,
      "较早的通知只应拼接一次",
    );
    assert.deepEqual(
      messages.slice(1).map((row) => [row.role, row.toolName, row.streaming]),
      [
        ["tool", "Bash", false],
        ["tool", "read", false],
      ],
    );
    // The pane now has a scroll range, so the opening fill stops for good.
    assert.deepEqual(metrics.scrollHeight, 900);
    await delay(60);
    assert.equal(
      requests.filter((path) => path.includes("before=")).length,
      1,
      JSON.stringify(requests),
    );
    const view = mounted.dom.window as unknown as {
      Event: new (type: string) => Event;
    };
    // The reader lands back at the newest row: following resumes on the filled window.
    metrics.scrollTop = 600;
    box.dispatchEvent(new view.Event("scroll"));
    await waitFor(
      () => textOf(mounted.container).includes("跟随最新"),
      "回到最新",
    );
    await delay(60);
    assert.equal(
      requests.filter((path) => path.includes("before=")).length,
      1,
      JSON.stringify(requests),
    );
    // A real upward move from the newest position still pages in what came before.
    box.dispatchEvent(new view.Event("scroll"));
    metrics.scrollTop = 0;
    box.dispatchEvent(new view.Event("scroll"));
    await waitFor(
      () => JSON.stringify(mounted.views.at(-1)?.messages ?? []).includes("最开头"),
      "上滚翻页",
    );
    assert.equal(String(mounted.views.at(-1)!.messages[0]!.text), "最开头");
    assert.equal(
      mounted.views.at(-1)!.messages.filter((row) => String(row.text) === "最开头").length,
      1,
      "较早的页只应拼接一次",
    );
    assert.ok(
      requests.filter((path) => path.includes("before=2000")).length === 1,
      JSON.stringify(requests),
    );
  } finally {
    releaseEarlier();
    if (!releaseDone) releaseTail();
    mounted.unmount();
  }
});

test("DOM: a bottom position clamped by a growing viewport is not an upward scroll", async () => {
  const mounted = await mountPlugin({
    logs: (_id, pathAndQuery) => {
      requests.push(pathAndQuery);
      return {
        text: jsonl([{ type: "text", text: "尾页" }]),
        prevCursor: "40",
        nextCursor: null,
        done: true,
      };
    },
  });
  const requests: string[] = [];
  try {
    await openDetail(mounted);
    await waitFor(() => requests.length >= 2 && textOf(byLabel(mounted.container, "对话内容")).includes("尾页"), "尾页");
    const box = byLabel(mounted.container, "对话内容")!;
    const metrics = stubScrollMetrics(box);
    const view = mounted.dom.window as unknown as { Event: new (type: string) => Event };
    // The overview card and the detail surface each read the tail once.
    const baseline = requests.length;
    // Keep a full viewport above the bottom at both sizes so opening prefill cannot
    // mask the scroll gesture. Both offsets remain within the 80px paging threshold.
    metrics.scrollHeight = 120;
    metrics.clientHeight = 40;
    metrics.scrollTop = 80;
    box.dispatchEvent(new view.Event("scroll"));
    await delay(60);
    assert.deepEqual(requests.length, baseline, JSON.stringify(requests));
    // A viewport grown to 60px leaves a 60px maximum, so the browser clamps the offset.
    metrics.clientHeight = 60;
    metrics.scrollTop = 60;
    box.dispatchEvent(new view.Event("scroll"));
    await delay(80);
    assert.deepEqual(
      requests.length,
      baseline,
      "夹紧到新的底部不算上滚，不应请求历史",
    );
    // A real upward scroll still pages.
    metrics.scrollTop = 0;
    box.dispatchEvent(new view.Event("scroll"));
    await waitFor(
      () => requests.length === baseline + 1,
      "真实上滚请求历史",
    );
    assert.ok(requests.at(-1)!.includes("before=40"), requests.at(-1));
  } finally {
    mounted.unmount();
  }
});

test("DOM: a short card pages back on an upward finger drag and ignores a sideways one", async () => {
  const requests: string[] = [];
  const mounted = await mountPlugin({
    logs: (_id, pathAndQuery) => {
      requests.push(pathAndQuery);
      if (!pathAndQuery.includes("before="))
        return {
          text: jsonl([{ type: "text", text: "唯一尾页" }]),
          prevCursor: "40",
          nextCursor: null,
          done: true,
        };
      return {
        text: jsonl([
          { type: "text", text: "开头一段" },
          { type: "status", phase: "turn_end" },
        ]),
        prevCursor: null,
        nextCursor: "40",
        done: true,
      };
    },
  });
  try {
    await waitFor(
      () => textOf(mounted.container).includes("唯一尾页"),
      "短卡尾页",
    );
    const card = mounted.container.querySelector<HTMLElement>(".worker-card")!;
    const box = byLabel(card, "对话内容")!;
    // Let the opening fill settle with no viewport, so only the gestures below page.
    await delay(80);
    const baseline = requests.length;
    // 200px of rows in a 320px card: the newest row is in view and there is no scroll range.
    const metrics = stubScrollMetrics(box);
    metrics.clientHeight = 320;
    metrics.scrollHeight = 200;
    // A sideways swipe belongs to the card carousel and must not read history.
    touch(box, "touchstart", 180, 160);
    touch(box, "touchmove", 120, 158);
    touch(box, "touchend", 120, 158);
    await delay(80);
    assert.equal(requests.length, baseline, JSON.stringify(requests));
    // The same short card accepts the natural upward drag because it has nothing to scroll.
    touch(box, "touchstart", 100, 240);
    touch(box, "touchmove", 100, 210);
    await waitFor(() => textOf(card).includes("开头一段"), "短卡上滑加载");
    touch(box, "touchend", 100, 210);
    // Only one page was read, and it asked for the full earlier window.
    const earlier = requests.filter((path) => path.includes("limit=262144"));
    assert.equal(earlier.length, 1, JSON.stringify(requests));
    assert.ok(earlier[0]!.includes("before=40"), earlier[0]);
  } finally {
    mounted.unmount();
  }
});

test("DOM: a short card offers an explicit earlier-page button only while history remains", async () => {
  const requests: string[] = [];
  const mounted = await mountPlugin({
    logs: (_id, pathAndQuery) => {
      requests.push(pathAndQuery);
      if (!pathAndQuery.includes("before="))
        return {
          text: jsonl([{ type: "text", text: "唯一尾页" }]),
          prevCursor: "40",
          nextCursor: null,
          done: true,
        };
      return {
        text: jsonl([
          { type: "text", text: "开头一段" },
          { type: "status", phase: "turn_end" },
        ]),
        prevCursor: null,
        nextCursor: "40",
        done: true,
      };
    },
  });
  try {
    await waitFor(
      () => textOf(mounted.container).includes("唯一尾页"),
      "短卡尾页",
    );
    const card = mounted.container.querySelector<HTMLElement>(".worker-card")!;
    await delay(80);
    // History is available but is never read without a gesture.
    assert.equal(
      requests.filter((path) => path.includes("before=")).length,
      0,
      JSON.stringify(requests),
    );
    const more = button(card, "加载更早内容");
    assert.equal(more.disabled, false);
    more.click();
    await waitFor(() => textOf(card).includes("开头一段"), "按钮加载历史");
    assert.ok(requests.at(-1)!.includes("before=40"), requests.at(-1));
    assert.ok(requests.at(-1)!.includes("limit=262144"), requests.at(-1));
    // The page reported no cursor above it, so there is nothing left to ask for.
    assert.ok(findButton(card, "加载更早内容") === undefined);
    assert.ok(textOf(card).includes("已到日志开头"), textOf(card));
  } finally {
    mounted.unmount();
  }
});

test("DOM: asking for older rows from the newest position stops following", async () => {
  const mounted = await mountPlugin({
    logs: (_id, pathAndQuery) => {
      if (!pathAndQuery.includes("before="))
        return {
          text: jsonl([{ type: "text", text: "唯一尾页" }]),
          prevCursor: "40",
          nextCursor: null,
          done: true,
        };
      return {
        text: jsonl([
          { type: "text", text: "开头一段" },
          { type: "status", phase: "turn_end" },
        ]),
        prevCursor: null,
        nextCursor: "40",
        done: true,
      };
    },
  });
  try {
    await waitFor(
      () => textOf(mounted.container).includes("唯一尾页"),
      "短卡尾页",
    );
    const card = mounted.container.querySelector<HTMLElement>(".worker-card")!;
    const box = byLabel(card, "对话内容")!;
    await delay(80);
    // The reader sits at the newest row, so live output still follows them.
    const metrics = stubScrollMetrics(box);
    metrics.clientHeight = 300;
    metrics.scrollHeight = 900;
    metrics.scrollTop = 600;
    await delay(40);
    button(card, "加载更早内容").click();
    await waitFor(() => textOf(card).includes("开头一段"), "按钮加载历史");
    // Reading older rows stops following, so the prepended page cannot pull the reader to
    // the newest row and the way back is offered explicitly.
    assert.ok(
      textOf(card).includes("回到最新"),
      String(metrics.scrollTop) + "/" + String(metrics.scrollHeight),
    );
  } finally {
    mounted.unmount();
  }
});

test("DOM: an unchanged empty poll page does not redraw the host conversation", async () => {
  const requests: string[] = [];
  let feed: string | null = null;
  const mounted = await mountPlugin({
    conversation: true,
    logs: (_id, pathAndQuery) => {
      requests.push(pathAndQuery);
      if (!pathAndQuery.includes("cursor="))
        return {
          text: jsonl([{ type: "text", text: "开始输出" }]),
          nextCursor: "100",
          done: false,
        };
      return {
        text: feed ? jsonl([{ type: "text", text: feed }]) : "",
        nextCursor: "100",
        done: false,
      };
    },
  });
  try {
    await waitFor(
      () =>
        requests.filter((path) => path.includes("cursor=100")).length >= 2,
      "轮询空页",
    );
    const view = mounted.views.at(-1)!;
    const baseline = view.updates.length;
    assert.ok(baseline >= 1, "首屏内容到达应写入一次宿主视图");
    const settled = requests.length;
    await delay(1300);
    assert.ok(requests.length > settled, "空轮询仍应继续读取日志");
    assert.equal(view.updates.length, baseline, "空页不应重绘宿主对话");
    // A page with a new row still goes through, so skipping empty pages hides nothing.
    feed = "后来一段";
    await waitFor(() => textOf(mounted.container).includes("后来一段"), "新内容到达");
    assert.ok(view.updates.length > baseline, "有新内容的页应更新宿主视图");
  } finally {
    mounted.unmount();
  }
});

/** Dispatches a one-finger touch event; jsdom ships no `TouchEvent` constructor. */
function touch(
  box: HTMLElement,
  type: "touchstart" | "touchmove" | "touchend",
  x = 0,
  y = 0,
) {
  const view = box.ownerDocument.defaultView as unknown as {
    Event: new (type: string, init?: { bubbles?: boolean }) => Event;
  };
  const event = new view.Event(type, { bubbles: true });
  Object.defineProperty(event, "touches", {
    value: type === "touchend" ? [] : [{ clientX: x, clientY: y }],
  });
  box.dispatchEvent(event);
}

test("DOM: selecting another record opens its conversation tail instead of the last log tab", async () => {
  const older = run({
    id: "run-1",
    status: "completed",
    finishedAt: new Date().toISOString(),
    exitCode: 0,
    model: "old-model",
  });
  const latest = run({
    id: "run-2",
    status: "completed",
    finishedAt: new Date().toISOString(),
    exitCode: 0,
    model: "new-model",
  });
  const record = worker({ latestRun: older });
  const requests: string[] = [];
  const mounted = await mountPlugin({
    conversation: true,
    detail: () => ({ worker: record, runs: [older, latest] }),
    logs: (_id, pathAndQuery) => {
      requests.push(pathAndQuery);
      return {
        text: jsonl([
          {
            type: "final",
            text: pathAndQuery.includes("runId=run-2") ? "run2 尾页" : "run1 尾页",
          },
        ]),
        prevCursor: null,
        nextCursor: null,
        done: true,
      };
    },
  });
  try {
    await openDetail(mounted);
    await waitFor(() => textOf(mounted.container).includes("run1 尾页"), "首个运行");
    findButton(mounted.container, "原始事件")!.click();
    await waitFor(
      () => Boolean(byLabel(mounted.container, "原始事件日志")),
      "原始事件",
    );
    findButton(mounted.container, "new-model")!.click();
    await waitFor(
      () =>
        findButton(mounted.container, "对话")!.getAttribute("aria-pressed") ===
        "true",
      "默认回到对话标签",
    );
    await waitFor(() => textOf(mounted.container).includes("run2 尾页"), "新运行对话");
    const reopened = requests
      .slice(requests.findIndex((path) => path.includes("runId=run-2")))
      .find((path) => path.includes("runId=run-2"))!;
    assert.ok(reopened.includes("tail=true"), reopened);
    assert.equal(reopened.includes("stream=stderr"), false);
  } finally {
    mounted.unmount();
  }
});

test("DOM: clicking the selected record again returns to its conversation end", async () => {
  const completed = run({
    status: "completed",
    finishedAt: new Date().toISOString(),
    exitCode: 0,
  });
  const record = worker({ latestRun: completed });
  const requests: string[] = [];
  let tails = 0;
  const mounted = await mountPlugin({
    conversation: true,
    detail: () => ({ worker: record, runs: [completed] }),
    logs: (_id, pathAndQuery) => {
      requests.push(pathAndQuery);
      if (pathAndQuery.includes("tail=true")) tails += 1;
      return {
        text: jsonl([{ type: "text", text: "尾页第 " + tails + " 次读取" }]),
        prevCursor: null,
        nextCursor: null,
        done: true,
      };
    },
  });
  try {
    await openDetail(mounted);
    await waitFor(
      () => /尾页第 \d+ 次读取/.test(textOf(mounted.container)),
      "首次对话",
    );
    const firstTail = tails;
    findButton(mounted.container, "原始事件")!.click();
    await waitFor(
      () => Boolean(byLabel(mounted.container, "原始事件日志")),
      "原始事件",
    );
    // The already selected record is reopened: the console returns to its conversation tail.
    findButton(mounted.container, "deepseek-v4")!.click();
    await waitFor(
      () =>
        findButton(mounted.container, "对话")!.getAttribute("aria-pressed") ===
        "true",
      "回到对话标签",
    );
    await waitFor(
      () =>
        tails > firstTail &&
        textOf(mounted.container).includes("尾页第 " + tails + " 次读取"),
      "重新读取尾页",
    );
    const last = requests.at(-1)!;
    assert.ok(last.includes("tail=true"), last);
  } finally {
    mounted.unmount();
  }
});

test("DOM: switching runs never shows the previous run's conversation", async () => {
  const older = run({
    id: "run-1",
    status: "completed",
    finishedAt: new Date().toISOString(),
    model: "old-model",
  });
  const latest = run({ id: "run-2", model: "new-model" });
  const record = worker({ latestRun: older });
  const pending: { release: ((value: unknown) => void) | null } = {
    release: null,
  };
  const mounted = await mountPlugin({
    detail: () => ({ worker: record, runs: [older, latest] }),
    logs: (_id, pathAndQuery) => {
      if (pathAndQuery.includes("runId=run-1"))
        return new Promise((resolve) => {
          pending.release = resolve;
        });
      return {
        text: jsonl([{ type: "final", text: "run2 答复" }]),
        nextCursor: null,
        done: true,
      };
    },
    input: (_id, pathAndQuery) => ({
      prompt: pathAndQuery.includes("runId=run-1") ? "run1 输入" : "run2 输入",
    }),
  });
  try {
    await openDetail(mounted);
    await waitFor(() => Boolean(findButton(mounted.container, "new-model")), "运行列表");
    findButton(mounted.container, "new-model")!.click();
    await waitFor(
      () => textOf(mounted.container).includes("run2 答复"),
      "第二个运行的对话",
    );
    assert.ok(pending.release, "old run request is still pending");
    pending.release!({
      text: jsonl([{ type: "final", text: "run1 旧答复" }]),
      nextCursor: null,
      done: true,
    });
    await delay(50);
    assert.equal(textOf(mounted.container).includes("run1 旧答复"), false);
    assert.equal(textOf(mounted.container).includes("run2 答复"), true);
  } finally {
    mounted.unmount();
  }
});

test("DOM: leaving the conversation tab stops the pump and reopening reads to the latest", async () => {
  let opens = 0;
  let cursorCalls = 0;
  const mounted = await mountPlugin({
    conversation: true,
    logs: (_id, pathAndQuery) => {
      if (!pathAndQuery.includes("cursor=")) {
        opens += 1;
        // The overview card and the detail surface each open the run once.
        if (opens <= 2)
          return {
            text: jsonl([{ type: "text", text: "第一段" }]),
            nextCursor: "1",
            done: false,
          };
        return {
          text: jsonl([{ type: "text", text: "重新打开后的最新内容" }]),
          nextCursor: null,
          done: true,
        };
      }
      cursorCalls += 1;
      return { text: "", nextCursor: "1", done: false };
    },
  });
  try {
    await openDetail(mounted);
    await waitFor(() => textOf(mounted.container).includes("第一段"), "首屏对话");
    await waitFor(() => cursorCalls >= 1, "游标轮询");
    findButton(mounted.container, "原始事件")!.click();
    await waitFor(() => Boolean(byLabel(mounted.container, "原始事件日志")), "原始事件");
    const settled = cursorCalls;
    await delay(150);
    assert.equal(cursorCalls, settled, "leaving the tab clears the pump and timer");
    assert.equal(mounted.views.at(-1)!.disposed, true, "the host view is disposed");
    findButton(mounted.container, "对话")!.click();
    await waitFor(
      () => textOf(mounted.container).includes("重新打开后的最新内容"),
      "重开加载到最新",
    );
  } finally {
    mounted.unmount();
  }
});

test("DOM: a transient log failure keeps retrying and resumes live updates", async () => {
  let attempts = 0;
  const mounted = await mountPlugin({
    logs: () => {
      attempts += 1;
      // The overview card consumes one read before the detail surface starts polling.
      if (attempts <= 2) throw new Error("网络抖动");
      return {
        text: jsonl([{ type: "text", text: "恢复后的内容" }]),
        nextCursor: null,
        done: true,
      };
    },
  });
  try {
    await openDetail(mounted);
    await waitFor(
      () => textOf(mounted.container).includes("读取失败，正在重试"),
      "简短错误",
    );
    await waitFor(
      () => textOf(mounted.container).includes("恢复后的内容"),
      "重试恢复",
    );
    // The detail surface is the one that retried; an overview card kept behind the detail
    // view has its own first read and must not decide whether this retry cleared its error.
    const detailSurface = mounted.container.querySelector(".worker-run-layout") ?? mounted.container;
    await waitFor(
      () => !textOf(detailSurface).includes("读取失败"),
      "错误清理",
    );
  } finally {
    mounted.unmount();
  }
});

test("DOM: a thinking-only log is not an answer, so the stored result still shows", async () => {
  const completed = run({
    status: "completed",
    finishedAt: new Date().toISOString(),
    finalText: "唯一结果",
  });
  const record = worker({ type: "pi", latestRun: completed });
  const mounted = await mountPlugin({
    logs: () => ({
      text: jsonl([
        {
          type: "message_update",
          assistantMessageEvent: { type: "thinking_start", contentIndex: 0 },
        },
        {
          type: "message_update",
          assistantMessageEvent: {
            type: "thinking_delta",
            contentIndex: 0,
            delta: "只想不做",
          },
        },
      ]),
      nextCursor: null,
      done: true,
    }),
    detail: () => ({ worker: record, runs: [completed] }),
  });
  try {
    await openDetail(mounted);
    await waitFor(() => textOf(mounted.container).includes("只想不做"), "思考行");
    await waitFor(
      () => textOf(mounted.container).includes("仅显示存储的运行结果"),
      "仅结果提示",
    );
    assert.equal(textOf(mounted.container).split("唯一结果").length - 1, 1);
  } finally {
    mounted.unmount();
  }
});

test("DOM: a run without an input record says so instead of inventing one", async () => {
  const completed = run({
    status: "completed",
    finishedAt: new Date().toISOString(),
  });
  const record = worker({ latestRun: completed });
  const mounted = await mountPlugin({
    logs: () => ({ text: "", nextCursor: null, done: true }),
    detail: () => ({ worker: record, runs: [completed] }),
  });
  try {
    await openDetail(mounted);
    await waitFor(
      () => textOf(mounted.container).includes("本次输入记录不可用"),
      "输入记录提示",
    );
  } finally {
    mounted.unmount();
  }
});

test("DOM: switching runs re-mounts the host conversation view instead of reusing it", async () => {
  const older = run({
    id: "run-1",
    status: "completed",
    finishedAt: new Date().toISOString(),
    model: "old-model",
  });
  const latest = run({ id: "run-2", model: "new-model" });
  const record = worker({ latestRun: older });
  const pending: { release: ((value: unknown) => void) | null } = {
    release: null,
  };
  const mounted = await mountPlugin({
    conversation: true,
    detail: () => ({ worker: record, runs: [older, latest] }),
    logs: (_id, pathAndQuery) => {
      if (pathAndQuery.includes("runId=run-1"))
        return new Promise((resolve) => {
          pending.release = resolve;
        });
      return {
        text: jsonl([{ type: "text", text: "run2 答复" }]),
        nextCursor: null,
        done: true,
      };
    },
  });
  try {
    await openDetail(mounted);
    await waitFor(() => mounted.views.length >= 1, "第一个 run 的视图");
    assert.equal(mounted.views.at(-1)!.provider, "dsh");
    findButton(mounted.container, "new-model")!.click();
    // Same provider, different run: the old view is disposed and a fresh one mounts, so a
    // scroll/follow state from the previous run cannot survive.
    await waitFor(
      () => mounted.views.at(-1)?.provider === "dsh" && mounted.views.length >= 2,
      "第二个 run 的视图",
    );
    assert.equal(mounted.views.at(-2)!.disposed, true);
    assert.equal(mounted.views.at(-1)!.disposed, false);
    assert.equal(mounted.views.at(-1)!.provider, "dsh");
    await waitFor(
      () => textOf(mounted.container).includes("run2 答复"),
      "新 run 的对话",
    );
    assert.ok(pending.release, "the old run request is still pending");
    pending.release!({
      text: jsonl([{ type: "text", text: "run1 旧答复" }]),
      nextCursor: null,
      done: true,
    });
    await delay(50);
    assert.equal(textOf(mounted.container).includes("run1 旧答复"), false);
    assert.equal(mounted.views.at(-1)!.disposed, false);
  } finally {
    mounted.unmount();
  }
});

test("DOM: switching runs re-mounts the fallback conversation so its follow state resets", async () => {
  const older = run({
    id: "run-1",
    status: "completed",
    finishedAt: new Date().toISOString(),
    model: "old-model",
  });
  const latest = run({ id: "run-2", model: "new-model" });
  const record = worker({ latestRun: older });
  const mounted = await mountPlugin({
    detail: () => ({ worker: record, runs: [older, latest] }),
    logs: (_id, pathAndQuery) =>
      pathAndQuery.includes("runId=run-1")
        ? { text: jsonl([{ type: "text", text: "run1 答复" }]), nextCursor: null, done: true }
        : {
            text: jsonl([{ type: "text", text: "run2 答复" }]),
            nextCursor: null,
            done: true,
          },
  });
  try {
    await openDetail(mounted);
    await waitFor(
      () => Boolean(mounted.container.querySelector(".worker-conv-fallback")),
      "回退视图",
    );
    const first = mounted.container.querySelector(".worker-conv-fallback");
    findButton(mounted.container, "new-model")!.click();
    await waitFor(() => {
      const node = mounted.container.querySelector(".worker-conv-fallback");
      return Boolean(node) && node !== first;
    }, "回退视图重挂");
    await waitFor(
      () => textOf(mounted.container).includes("run2 答复"),
      "新 run 的对话",
    );
  } finally {
    mounted.unmount();
  }
});

//----------------- OVERVIEW LIST: CARDS, PAGING, AND POLLING ---------------

function finishedWorker(index: number) {
  return worker({
    id: "finished-" + index,
    taskName: "已结束 " + index,
    latestRun: run({
      id: "run-finished-" + index,
      workerId: "finished-" + index,
      status: "completed",
      finishedAt: new Date(Date.now() - index * 60_000).toISOString(),
      exitCode: 0,
    }),
  });
}

function notification(index: number) {
  return {
    id: "event-" + index,
    taskName: "已结束 " + index,
    ownerId: "owner-1",
    workerId: "finished-" + index,
    runId: "run-finished-" + index,
    summary: "通知 " + index,
    status: "completed" as const,
    createdAt: new Date(Date.now() - index * 60_000).toISOString(),
    delivery: "delivered" as const,
    batchId: "batch-1",
  };
}

/** Scrolls one of the two history tables to its bottom, which requests that table's next page. */
async function scrollHistoryToBottom(mounted: Mounted, index: 0 | 1) {
  const box = mounted.container.querySelectorAll<HTMLElement>(
    ".worker-history-scroll",
  )[index]!;
  const metrics = stubScrollMetrics(box);
  metrics.clientHeight = 100;
  metrics.scrollHeight = 1000;
  metrics.scrollTop = 900;
  const view = mounted.dom.window as unknown as {
    Event: new (type: string) => Event;
  };
  box.dispatchEvent(new view.Event("scroll"));
}

test("DOM: each history table pages only itself, keeps loaded pages and resets on scope", async () => {
  const first = Array.from({ length: 20 }, (_, index) => finishedWorker(index));
  const older = finishedWorker(20);
  const notifications = Array.from({ length: 20 }, (_, index) => notification(index));
  const history: string[] = [];
  const mounted = await mountPlugin({
    state: () =>
      snapshot({
        workers: [],
        finished: { items: first, nextCursor: "finished-1" },
        notifications: { items: notifications, nextCursor: "notifications-1" },
      }),
    history: (kind, pathAndQuery) => {
      history.push(pathAndQuery);
      if (kind === "finished")
        return { items: [older], nextCursor: null };
      return { items: [notification(20)], nextCursor: null };
    },
  });
  try {
    await waitFor(
      () =>
        mounted.container.querySelectorAll(".worker-history-table tbody tr")
          .length === 20 &&
        mounted.container.querySelectorAll(".worker-notification").length === 20,
      "两张历史表首屏各 20 行",
    );
    assert.equal(history.length, 0, "loading never walks history on its own");
    const details = mounted.container.querySelector(
      ".worker-notifications",
    ) as HTMLDetailsElement;
    assert.equal(details.open, true, "notifications stay an open details list");
    assert.equal(
      details.querySelector(".worker-history-table"),
      null,
      "notifications no longer render a table",
    );

    await scrollHistoryToBottom(mounted, 0);
    // The notification rows use the same "已结束 N" names, and their clock immediately follows
    // the name ("已结束 2" + "00:26" flattens to "已结束 200:26"), so a whole-container text
    // match is satisfied before this table's page arrives. Wait on the finished table itself.
    await waitFor(
      () =>
        [...mounted.container.querySelectorAll(".worker-history-table tbody tr")].some(
          (row) => textOf(row).includes("已结束 20"),
        ),
      "已结束任务下一页",
    );
    assert.deepEqual(
      history.map((path) => new URLSearchParams(path.split("?")[1]).get("kind")),
      ["finished"],
      "the notifications table is not paged by the finished table",
    );
    assert.ok(history[0]!.includes("cursor=finished-1"), history[0]);
    assert.equal(
      mounted.container.querySelectorAll(".worker-history-table tbody tr")
        .length,
      21,
      "the loaded first page survives the next page",
    );

    await scrollHistoryToBottom(mounted, 1);
    await waitFor(
      () => textOf(mounted.container).includes("通知 20"),
      "通知下一页",
    );
    assert.equal(history.length, 2);
    assert.ok(history[1]!.includes("cursor=notifications-1"), history[1]);

    // A scope switch clears both feeds and starts again from the overview's first page.
    (byLabel(mounted.container, "范围：全部") as HTMLButtonElement).click();
    await waitFor(
      () =>
        mounted.container.querySelectorAll(".worker-history-table tbody tr")
          .length === 20 &&
        mounted.container.querySelectorAll(".worker-notification").length === 20,
      "切换范围后重建",
    );
  } finally {
    mounted.unmount();
  }
});

test("DOM: a first page that drifts past a paged window rebuilds it and keeps results reachable", async () => {
  const oldRows = Array.from({ length: 43 }, (_, index) => finishedWorker(index));
  const newRows = Array.from({ length: 20 }, (_, index) =>
    worker({
      // Reuses a known id with a new finishedAt: id-only overlap would miss the hole below.
      id: index === 0 ? "finished-0" : "new-" + index,
      taskName: "新任务 " + (index + 1),
      latestRun: run({
        id: "run-new-" + index,
        workerId: "new-" + index,
        status: "completed",
        finishedAt: new Date(Date.now() + (20 - index) * 60_000).toISOString(),
        exitCode: 0,
      }),
    }),
  );
  const missing = worker({
    id: "new-missing",
    taskName: "新任务 21",
    latestRun: run({
      id: "run-new-missing",
      workerId: "new-missing",
      status: "completed",
      finishedAt: new Date(Date.now() + 1000).toISOString(),
      exitCode: 0,
    }),
  });
  const history: string[] = [];
  let refreshed = false;
  const mounted = await mountPlugin({
    state: () =>
      refreshed
        ? snapshot({
            workers: [],
            finished: { items: newRows, nextCursor: "finished-new-1" },
          })
        : snapshot({
            workers: [],
            finished: { items: oldRows.slice(0, 20), nextCursor: "finished-1" },
          }),
    history: (kind, pathAndQuery) => {
      history.push(pathAndQuery);
      const cursor = new URLSearchParams(pathAndQuery.split("?")[1]).get("cursor");
      if (cursor === "finished-1")
        return { items: oldRows.slice(20, 40), nextCursor: "finished-2" };
      if (cursor === "finished-2")
        return { items: oldRows.slice(40), nextCursor: null };
      if (cursor === "finished-new-1")
        return {
          items: [missing, ...oldRows.slice(1, 20)],
          nextCursor: "finished-new-2",
        };
      if (cursor === "finished-new-2")
        return { items: oldRows.slice(20), nextCursor: null };
      throw new Error("unexpected history cursor " + cursor);
    },
  });
  try {
    await waitFor(
      () =>
        mounted.container.querySelectorAll(".worker-history-table tbody tr")
          .length === 20,
      "首屏 20 行",
    );
    await scrollHistoryToBottom(mounted, 0);
    await waitFor(
      () =>
        mounted.container.querySelectorAll(".worker-history-table tbody tr")
          .length === 40,
      "第二页",
    );
    await scrollHistoryToBottom(mounted, 0);
    await waitFor(
      () =>
        mounted.container.querySelectorAll(".worker-history-table tbody tr")
          .length === 43,
      "第三页",
    );
    // A normal overlapping poll keeps every loaded page and the deep cursor.
    await new Promise((resolve) => setTimeout(resolve, 2300));
    assert.equal(
      mounted.container.querySelectorAll(".worker-history-table tbody tr").length,
      43,
    );

    // Two new pages arrived while the window sat at 43 rows: the polled first page no longer
    // intersects it, so the table realigns instead of leaving a hole between them.
    refreshed = true;
    await waitFor(
      () =>
        textOf(mounted.container).includes("新任务 1") &&
        mounted.container.querySelectorAll(".worker-history-table tbody tr")
          .length === 20,
      "脱节后按新首页重建",
    );
    assert.equal(textOf(mounted.container).includes("已结束 0"), false);

    const before = history.length;
    await scrollHistoryToBottom(mounted, 0);
    await waitFor(
      () => textOf(mounted.container).includes("新任务 21"),
      "补齐中间缺失行",
    );
    assert.ok(history[before]!.includes("cursor=finished-new-1"), history[before]);
    assert.equal(
      mounted.container.querySelectorAll(".worker-history-table tbody tr").length,
      40,
      "重建后从新首页的下一页继续",
    );

    await scrollHistoryToBottom(mounted, 0);
    await waitFor(
      () => textOf(mounted.container).includes("已结束 42"),
      "翻到最后一页",
    );
    assert.equal(
      mounted.container.querySelectorAll(".worker-history-table tbody tr").length,
      63,
    );
    // The final page's null cursor leaves no retry for old cursors.
    await scrollHistoryToBottom(mounted, 0);
    assert.equal(history.length, before + 2);
  } finally {
    mounted.unmount();
  }
});

test("DOM: retrying a loaded older notification updates that row and keeps the pages", async () => {
  const held = {
    ...notification(20),
    id: "event-held",
    summary: "第二页的暂缓通知",
    delivery: "held" as const,
  };
  const attempts: Array<"fail" | "none" | "queued"> = ["fail", "none", "queued"];
  const mounted = await mountPlugin({
    state: () =>
      snapshot({
        workers: [],
        notifications: {
          items: Array.from({ length: 20 }, (_, index) => notification(index)),
          nextCursor: "notifications-1",
        },
      }),
    history: () => ({ items: [held], nextCursor: null }),
    retry: () => {
      const attempt = attempts.shift();
      if (attempt === "fail") throw new Error("投递服务不可用");
      return { retried: attempt === "queued" ? 1 : 0 };
    },
  });
  try {
    await waitFor(
      () =>
        mounted.container.querySelectorAll(".worker-notification").length === 20,
      "通知首屏",
    );
    await scrollHistoryToBottom(mounted, 1);
    await waitFor(
      () => Boolean(byLabel(mounted.container, "重试通知 event-held")),
      "第二页通知",
    );
    assert.equal(
      mounted.container.querySelectorAll(".worker-notification").length,
      21,
    );
    assert.ok(textOf(mounted.container).includes("暂缓"));

    // A failed request is not a queued retry: the row stays held and retryable.
    (byLabel(mounted.container, "重试通知 event-held") as HTMLButtonElement).click();
    await waitFor(
      () => textOf(mounted.container).includes("投递服务不可用"),
      "重试失败提示",
    );
    assert.ok(byLabel(mounted.container, "重试通知 event-held"));
    assert.ok(textOf(mounted.container).includes("暂缓"));
    await waitFor(
      () => callsTo(mounted, "/notifications/retry").length === 1,
      "失败请求完成",
    );

    // `retried: 0` also leaves the row untouched.
    await waitFor(
      () =>
        !(byLabel(mounted.container, "重试通知 event-held") as HTMLButtonElement)
          .disabled,
      "失败后可再次重试",
    );
    (byLabel(mounted.container, "重试通知 event-held") as HTMLButtonElement).click();
    await waitFor(
      () => textOf(mounted.container).includes("没有可重试的通知"),
      "零重试提示",
    );
    assert.ok(byLabel(mounted.container, "重试通知 event-held"));
    assert.ok(textOf(mounted.container).includes("暂缓"));
    await waitFor(
      () => callsTo(mounted, "/notifications/retry").length === 2,
      "零重试请求完成",
    );

    // A queued retry updates this loaded row immediately and removes the duplicate entry.
    await waitFor(
      () =>
        !(byLabel(mounted.container, "重试通知 event-held") as HTMLButtonElement)
          .disabled,
      "零重试后可再次重试",
    );
    (byLabel(mounted.container, "重试通知 event-held") as HTMLButtonElement).click();
    await waitFor(
      () => !byLabel(mounted.container, "重试通知 event-held"),
      "成功后移除重试入口",
    );
    assert.ok(textOf(mounted.container).includes("待领取"));
    assert.equal(
      mounted.container.querySelectorAll(".worker-notification").length,
      21,
      "the loaded notification page survives the retry",
    );
    assert.equal(callsTo(mounted, "/notifications/retry").length, 3);
    assert.deepEqual(callsTo(mounted, "/notifications/retry")[2]!.body, {
      eventIds: ["event-held"],
    });
  } finally {
    mounted.unmount();
  }
});

test("DOM: an authoritative empty first page clears only its own loaded table", async () => {
  let phase = 0;
  const first = Array.from({ length: 20 }, (_, index) => finishedWorker(index));
  const older = Array.from({ length: 20 }, (_, index) => finishedWorker(index + 20));
  const notices = Array.from({ length: 20 }, (_, index) => notification(index));
  const later = worker({
    id: "after-clear",
    taskName: "清空后的任务",
    latestRun: run({
      id: "run-after-clear",
      workerId: "after-clear",
      status: "completed",
      finishedAt: new Date(Date.now() + 60_000).toISOString(),
      exitCode: 0,
    }),
  });
  const mounted = await mountPlugin({
    state: () => {
      if (phase === 0)
        return snapshot({
          workers: [],
          finished: { items: first, nextCursor: "finished-1" },
          notifications: { items: notices, nextCursor: null },
        });
      if (phase === 1)
        return snapshot({
          workers: [],
          finished: { items: [], nextCursor: null },
          notifications: { items: notices, nextCursor: null },
        });
      if (phase === 2)
        return snapshot({
          workers: [],
          finished: { items: [], nextCursor: null },
          notifications: { items: [], nextCursor: null },
        });
      return snapshot({
        workers: [],
        finished: { items: [later], nextCursor: null },
        notifications: { items: [], nextCursor: null },
      });
    },
    history: (_kind, path) =>
      path.includes("cursor=finished-1")
        ? { items: older, nextCursor: null }
        : { items: [], nextCursor: null },
  });
  const section = (table: number) =>
    mounted.container.querySelectorAll(
      table === 0 ? ".worker-history" : ".worker-notifications",
    )[0];
  const rows = (table: number) =>
    table === 0
      ? section(0)?.querySelectorAll("tbody tr").length ?? 0
      : mounted.container.querySelectorAll(".worker-notification").length;
  try {
    await waitFor(() => rows(0) === 20, "已结束首屏");
    await scrollHistoryToBottom(mounted, 0);
    await waitFor(() => rows(0) === 40, "已结束已翻页缓存");
    assert.equal(rows(1), 20);

    // Retention clears finished first: only that table drops its rows and its paged cursor.
    phase = 1;
    await waitFor(() => rows(0) === 0, "已结束表清空");
    assert.ok(section(0)!.textContent!.includes("暂无已结束任务"));
    assert.equal(rows(1), 20, "the notifications table keeps its rows");

    phase = 2;
    await waitFor(() => rows(1) === 0, "通知表清空");
    assert.ok(section(1)!.textContent!.includes("暂无通知"));

    // A record that arrives after the clear is still merged in normally.
    phase = 3;
    await waitFor(
      () => textOf(mounted.container).includes("清空后的任务"),
      "清空后的新记录",
    );
    assert.equal(rows(0), 1);
  } finally {
    mounted.unmount();
  }
});

test("DOM: a late older page is discarded after the first page rebuilds the window", async () => {
  let resolvePage: ((page: unknown) => void) | null = null;
  let refreshed = false;
  const oldRows = Array.from({ length: 25 }, (_, index) => finishedWorker(index));
  const newRows = Array.from({ length: 20 }, (_, index) =>
    worker({
      id: "fresh-" + index,
      taskName: "刷新 " + index,
      latestRun: run({
        id: "run-fresh-" + index,
        workerId: "fresh-" + index,
        status: "completed",
        finishedAt: new Date(Date.now() + (20 - index) * 60_000).toISOString(),
        exitCode: 0,
      }),
    }),
  );
  const mounted = await mountPlugin({
    state: () =>
      refreshed
        ? snapshot({
            workers: [],
            finished: { items: newRows, nextCursor: "finished-fresh-1" },
          })
        : snapshot({
            workers: [],
            finished: { items: oldRows.slice(0, 20), nextCursor: "finished-1" },
          }),
    history: () =>
      new Promise((resolve) => {
        resolvePage = resolve;
      }),
  });
  try {
    await waitFor(
      () =>
        mounted.container.querySelectorAll(".worker-history-table tbody tr")
          .length === 20,
      "旧首页",
    );
    // The first page was already read and its next page is still on the wire.
    await scrollHistoryToBottom(mounted, 0);
    refreshed = true;
    await waitFor(
      () =>
        textOf(mounted.container).includes("刷新 0") &&
        mounted.container.querySelectorAll(".worker-history-table tbody tr")
          .length === 20,
      "在途分页时仍按新首页重建",
    );
    resolvePage!({ items: oldRows.slice(20), nextCursor: "finished-2" });
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(
      mounted.container.querySelectorAll(".worker-history-table tbody tr").length,
      20,
      "the retired page never overwrites the rebuilt window",
    );
    assert.equal(textOf(mounted.container).includes("已结束 24"), false);
  } finally {
    mounted.unmount();
  }
});

test("DOM: a retry response keeps a delivery that polling already refreshed", async () => {
  let delivery: "held" | "delivered" = "held";
  let resolveRetry: ((value: unknown) => void) | null = null;
  const live = () => ({
    ...notification(0),
    id: "event-live",
    summary: "刚送达的通知",
    delivery,
  });
  const mounted = await mountPlugin({
    state: () => snapshot({ workers: [], notifications: { items: [live()], nextCursor: null } }),
    retry: () =>
      new Promise((resolve) => {
        resolveRetry = resolve;
      }),
  });
  try {
    await waitFor(
      () => Boolean(byLabel(mounted.container, "重试通知 event-live")),
      "暂缓通知",
    );
    (byLabel(mounted.container, "重试通知 event-live") as HTMLButtonElement).click();
    await waitFor(
      () => callsTo(mounted, "/notifications/retry").length === 1,
      "重试在途",
    );
    // Polling observes the delivered state before the retry response arrives.
    delivery = "delivered";
    await waitFor(
      () => textOf(mounted.container).includes("已送达"),
      "轮询刷新投递状态",
    );
    resolveRetry!({ retried: 1 });
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.ok(textOf(mounted.container).includes("已送达"));
    assert.equal(byLabel(mounted.container, "重试通知 event-live"), null);
  } finally {
    mounted.unmount();
  }
});

test("DOM: a worker that resumes leaves the finished table for a live card", async () => {
  const resumed = finishedWorker(0);
  resumed.taskName = "恢复任务";
  resumed.latestRun!.status = "running";
  resumed.latestRun!.finishedAt = null;
  let calls = 0;
  const mounted = await mountPlugin({
    state: () => {
      calls += 1;
      return calls === 1
        ? snapshot({
            workers: [],
            finished: { items: [resumed], nextCursor: null },
          })
        : snapshot({
            workers: [resumed],
            finished: { items: [], nextCursor: null },
          });
    },
  });
  try {
    await waitFor(
      () => Boolean(byLabel(mounted.container, "任务卡片 恢复任务")),
      "轮询把恢复的任务重新放进活动区",
    );
    assert.equal(
      textOf(mounted.container).includes("已结束任务 1"),
      false,
      "the stale finished row is dropped once the worker is active again",
    );
    assert.equal(
      textOf(mounted.container).includes("恢复任务"),
      true,
    );
  } finally {
    mounted.unmount();
  }
});

test("DOM: each conversation card follows its own latest rows", async () => {
  const one = worker({
    id: "worker-one",
    taskName: "对话一",
    latestRun: run({ id: "run-one", workerId: "worker-one", status: "running" }),
  });
  const two = worker({
    id: "worker-two",
    taskName: "对话二",
    latestRun: run({ id: "run-two", workerId: "worker-two", status: "running" }),
  });
  const mounted = await mountPlugin({
    state: () => snapshot({ workers: [one, two] }),
    logs: (_id, pathAndQuery) => ({
      text: jsonl([
        {
          type: "text",
          text: pathAndQuery.includes("runId=run-two") ? "第二条对话" : "第一条对话",
        },
      ]),
      nextCursor: null,
      done: true,
    }),
  });
  try {
    await waitFor(
      () =>
        textOf(mounted.container).includes("第一条对话") &&
        textOf(mounted.container).includes("第二条对话"),
      "两张独立对话",
    );
    assert.equal(
      mounted.container.querySelectorAll('[aria-label="对话内容"]').length,
      2,
    );
    const first = mounted.container.querySelectorAll<HTMLElement>(
      '[aria-label="对话内容"]',
    )[0]!;
    const metrics = stubScrollMetrics(first);
    metrics.clientHeight = 100;
    metrics.scrollHeight = 600;
    metrics.scrollTop = 100;
    const view = mounted.dom.window as unknown as {
      Event: new (type: string) => Event;
    };
    first.dispatchEvent(new view.Event("scroll"));
    await waitFor(
      () =>
        mounted.container.querySelectorAll(".worker-conv-latest").length === 1,
      "只有上翻的对话暂停跟随",
    );
    (mounted.container.querySelector(".worker-conv-latest") as HTMLButtonElement).click();
    await waitFor(
      () => mounted.container.querySelectorAll(".worker-conv-latest").length === 0,
      "恢复跟随后隐藏回到最新",
    );
  } finally {
    mounted.unmount();
  }
});

test("DOM: four cards stay one flat two-row grid and keep their panes on redraw", async () => {
  let count = 4;
  const workers = Array.from({ length: 6 }, (_, index) =>
    worker({
      id: "grid-" + index,
      taskName: "网格 " + index,
      latestRun: run({
        id: "run-grid-" + index,
        workerId: "grid-" + index,
        status: "running",
      }),
    }),
  );
  const mounted = await mountPlugin({
    state: () => snapshot({ workers: workers.slice(0, count) }),
    logs: () => ({ text: "", nextCursor: null, done: false }),
  });
  try {
    await waitFor(
      () =>
        mounted.container.querySelectorAll(".worker-card").length === 4,
      "四张卡片",
    );
    const grid = mounted.container.querySelector(".worker-cards")!;
    assert.equal(grid.getAttribute("data-count"), "4");
    assert.equal(grid.getAttribute("data-many"), null);
    assert.ok(
      grid.closest(".worker-first-screen-fill"),
      "live cards fill the measured first screen",
    );
    assert.equal(
      grid.closest(".worker-first-screen")!.querySelector(".worker-history"),
      null,
      "history tables stay outside the first screen",
    );
    const firstCard = grid.querySelector(".worker-card")!;
    const firstPane = firstCard.querySelector(".worker-conv")!;
    count = 5;
    await waitFor(
      () => mounted.container.querySelectorAll(".worker-card").length === 5,
      "轮询新增第五张",
    );
    assert.equal(
      mounted.container.querySelector(".worker-cards"),
      grid,
      "the scroll container is reused",
    );
    assert.equal(grid.querySelector(".worker-card"), firstCard);
    assert.equal(firstCard.querySelector(".worker-conv"), firstPane);
  } finally {
    mounted.unmount();
  }
});

test("DOM: the agy cooldown is one global deadline countdown", async () => {
  const deadline = new Date(Date.now() + 65_000).toISOString();
  const mounted = await mountPlugin({
    state: () => snapshot({ agyCooldownUntil: deadline }),
  });
  try {
    await waitFor(
      () => textOf(mounted.container).includes("Antigravity 冷却中"),
      "冷却提示",
    );
    assert.ok(textOf(mounted.container).includes("1:0"), textOf(mounted.container));
    assert.ok(mounted.container.querySelector(".worker-cooldown")?.nextElementSibling?.matches(".worker-live"));
  } finally {
    mounted.unmount();
  }
});

test("DOM: quota countdowns appear above an empty running task graph", async () => {
  const gemini = new Date(Date.now() + 65_000).toISOString();
  const claude = new Date(Date.now() + 125_000).toISOString();
  const mounted = await mountPlugin({
    state: () =>
      snapshot({
        liveTasks: [],
        agyCooldownUntil: gemini,
        agyCooldowns: [
          { group: "gemini", until: gemini },
          { group: "claude-gpt", until: claude },
        ],
      }),
  });
  try {
    await waitFor(
      () => textOf(mounted.container).includes("Gemini Models 冷却中"),
      "Gemini 冷却提示",
    );
    const text = textOf(mounted.container);
    assert.ok(text.includes("Claude and GPT models 冷却中"), text);
    // Group lines replace the legacy generic line instead of doubling the banner.
    assert.equal(text.includes("Antigravity 冷却中"), false, text);
    const cooldowns = mounted.container.querySelectorAll(".worker-cooldown");
    assert.equal(cooldowns.length, 2);
    assert.equal(cooldowns[1]?.nextElementSibling, liveGraph(mounted.container).parentElement);
  } finally {
    mounted.unmount();
  }
});

test("DOM: settings and list show the same AGY quota hold when Gemini is at 100%", async () => {
  const claude = new Date(Date.now() + 125_000).toISOString();
  const mounted = await mountPlugin({
    state: () =>
      snapshot({
        liveTasks: [],
        agyCooldownUntil: claude,
        agyCooldowns: [{ group: "claude-gpt", until: claude }],
        agyQuota: {
          status: "ready",
          groups: [
            {
              name: "Gemini Models",
              buckets: [
                {
                  id: "gemini-weekly",
                  window: "weekly",
                  label: "Weekly Limit Remaining",
                  remainingPercent: 100,
                  resetAt: null,
                },
                {
                  id: "gemini-5h",
                  window: "5h",
                  label: "Five Hour Limit Remaining",
                  remainingPercent: 100,
                  resetAt: null,
                },
              ],
            },
            {
              name: "Claude and GPT models",
              buckets: [
                {
                  id: "claude-weekly",
                  window: "weekly",
                  label: "Weekly Limit Remaining",
                  remainingPercent: 0,
                  resetAt: claude,
                },
                {
                  id: "claude-5h",
                  window: "5h",
                  label: "Five Hour Limit Remaining",
                  remainingPercent: 100,
                  resetAt: null,
                },
              ],
            },
          ],
          updatedAt: new Date().toISOString(),
          error: null,
        },
      }),
  });
  try {
    await waitFor(
      () => textOf(mounted.container).includes("Claude and GPT models 冷却中"),
      "列表冷却提示",
    );
    const listCooldowns = [
      ...mounted.container.querySelectorAll(".worker-list-view .worker-cooldown"),
    ];
    // Gemini has 100% quota, so its stale runtime hold is gone from both views.
    assert.equal(listCooldowns.length, 1);
    assert.ok(textOf(listCooldowns[0]).includes("Claude and GPT models 冷却中"));

    await openSettings(mounted);
    const quotaBox = mounted.container.querySelector(".worker-agy-quota")!;
    await waitFor(
      () =>
        textOf(quotaBox).includes("Gemini Models") &&
        textOf(quotaBox).includes("100%") &&
        textOf(quotaBox).includes("Claude and GPT models"),
      "设置额度加载",
    );
    const settingsCooldowns = [
      ...quotaBox.querySelectorAll(".worker-cooldown"),
    ];
    assert.equal(settingsCooldowns.length, 1);
    assert.ok(textOf(settingsCooldowns[0]).includes("Claude and GPT models 冷却中"));
    // A full Gemini window carries no reset deadline text.
    const geminiGroup = [...quotaBox.querySelectorAll(".worker-agy-quota-group")].find(
      (group) => textOf(group).includes("Gemini Models"),
    )!;
    assert.equal(textOf(geminiGroup).includes("重置"), false);
    assert.equal(textOf(quotaBox).includes("Antigravity 冷却中"), false);
  } finally {
    mounted.unmount();
  }
});

test("DOM: multiple live cards load initial and subsequent pages independently without blocking or cross-talk", async () => {
  let runBId = "run-b-1";
  let releaseWorkerAFirst: ((value: unknown) => void) | null = null;
  let deliverSecondPages = false;
  const activeWorkers = () => [
    worker({
      id: "worker-a",
      type: "codex",
      taskName: "并行 Codex",
      latestRun: run({ id: "run-a-1", workerId: "worker-a", status: "running" }),
    }),
    worker({
      id: "worker-b",
      type: "pi",
      taskName: "并行 Pi",
      latestRun: run({ id: runBId, workerId: "worker-b", status: "running" }),
    }),
    worker({
      id: "worker-c",
      type: "agy",
      taskName: "并行 Agy",
      latestRun: run({ id: "run-c-1", workerId: "worker-c", status: "running" }),
    }),
  ];
  const mounted = await mountPlugin({
    conversation: true,
    state: () => snapshot({ workers: activeWorkers() }),
    input: (workerId) => ({ prompt: "输入 " + workerId }),
    logs: (workerId, pathAndQuery) => {
      const params = new URLSearchParams(pathAndQuery.split("?")[1] ?? "");
      const runId = params.get("runId");
      const cursor = params.get("cursor");
      if (workerId === "worker-a" && runId === "run-a-1") {
        if (!cursor) {
          return new Promise((resolve) => {
            releaseWorkerAFirst = resolve;
          });
        }
        if (cursor === "a-1" && deliverSecondPages) {
          return {
            text: jsonl([
              {
                type: "item.completed",
                item: { id: "a-m2", type: "agent_message", text: "A 第二页更新" },
              },
            ]),
            prevCursor: null,
            nextCursor: "a-2",
            done: false,
          };
        }
        return { text: "", prevCursor: null, nextCursor: cursor, done: false };
      }
      if (workerId === "worker-b" && runId === "run-b-1") {
        if (!cursor) {
          return {
            text: jsonl([
              {
                type: "message_end",
                message: {
                  id: "b-m1",
                  role: "assistant",
                  content: [{ type: "text", text: "B 首页内容" }],
                },
              },
            ]),
            prevCursor: null,
            nextCursor: "b-1",
            done: false,
          };
        }
        if (cursor === "b-1" && deliverSecondPages) {
          return {
            text: jsonl([
              {
                type: "message_end",
                message: {
                  id: "b-m2",
                  role: "assistant",
                  content: [{ type: "text", text: "B 第二页更新" }],
                },
              },
            ]),
            prevCursor: null,
            nextCursor: "b-2",
            done: false,
          };
        }
        return { text: "", prevCursor: null, nextCursor: cursor, done: false };
      }
      if (workerId === "worker-b" && runId === "run-b-2") {
        return {
          text: jsonl([
            {
              type: "message_end",
              message: {
                id: "b2-m1",
                role: "assistant",
                content: [{ type: "text", text: "B 续跑新内容" }],
              },
            },
          ]),
          prevCursor: null,
          nextCursor: null,
          done: true,
        };
      }
      if (workerId === "worker-c" && runId === "run-c-1") {
        if (!cursor) {
          return {
            text: jsonl([
              {
                event: "step_update",
                step_update: {
                  step_index: 1,
                  step_type: "agent_response",
                  state: "ACTIVE",
                  text_delta: "C 首页内容",
                },
              },
            ]),
            prevCursor: null,
            nextCursor: "c-1",
            done: false,
          };
        }
        if (cursor === "c-1" && deliverSecondPages) {
          return {
            text: jsonl([
              {
                event: "step_update",
                step_update: {
                  step_index: 1,
                  step_type: "agent_response",
                  state: "DONE",
                  text_delta: " + C 第二页更新",
                },
              },
            ]),
            prevCursor: null,
            nextCursor: "c-2",
            done: false,
          };
        }
        return { text: "", prevCursor: null, nextCursor: cursor, done: false };
      }
      throw new Error("unexpected logs " + workerId + " " + pathAndQuery);
    },
  });
  try {
    // While worker-a's first log request is still pending, worker-b and worker-c load independently.
    await waitFor(
      () => {
        const cardB = byLabel(mounted.container, "任务卡片 并行 Pi");
        const cardC = byLabel(mounted.container, "任务卡片 并行 Agy");
        return (
          Boolean(releaseWorkerAFirst) &&
          textOf(cardB).includes("B 首页内容") &&
          textOf(cardC).includes("C 首页内容")
        );
      },
      "B 和 C 不受阻塞的 A 影响",
    );
    const cardA = byLabel(mounted.container, "任务卡片 并行 Codex")!;
    const cardB = byLabel(mounted.container, "任务卡片 并行 Pi")!;
    const cardC = byLabel(mounted.container, "任务卡片 并行 Agy")!;
    assert.equal(mounted.views.length, 3, "each card mounts its own host conversation view");
    assert.equal(textOf(cardB).includes("C 首页内容"), false);
    assert.equal(textOf(cardC).includes("B 首页内容"), false);

    // Release worker-a's first page, then deliver subsequent pages for all three cards.
    releaseWorkerAFirst!({
      text: jsonl([
        {
          type: "item.completed",
          item: { id: "a-m1", type: "agent_message", text: "A 首页内容" },
        },
      ]),
      prevCursor: null,
      nextCursor: "a-1",
      done: false,
    });
    await waitFor(() => textOf(cardA).includes("A 首页内容"), "A 首页到达");
    assert.ok(textOf(cardA).includes("输入 worker-a"));
    assert.ok(textOf(cardB).includes("输入 worker-b"));
    assert.ok(textOf(cardC).includes("输入 worker-c"));

    deliverSecondPages = true;
    await waitFor(
      () =>
        textOf(cardA).includes("A 第二页更新") &&
        textOf(cardB).includes("B 第二页更新") &&
        textOf(cardC).includes("C 第二页更新"),
      "三张卡片持续读取各自后续日志页",
    );
    assert.equal(textOf(cardA).includes("B 第二页更新"), false);
    assert.equal(textOf(cardB).includes("C 第二页更新"), false);
    assert.equal(textOf(cardC).includes("A 第二页更新"), false);

    // Carousel switching scrolls horizontally without losing or crossing any card's content.
    const cardsEl = mounted.container.querySelector<HTMLElement>(".worker-cards")!;
    Object.defineProperty(cardsEl, "scrollWidth", { configurable: true, value: 1116 });
    Object.defineProperty(cardsEl, "clientWidth", { configurable: true, value: 358 });
    Object.defineProperty(cardA, "offsetWidth", { configurable: true, value: 358 });
    let scrollLeft = 0;
    Object.defineProperty(cardsEl, "scrollLeft", {
      configurable: true,
      get: () => scrollLeft,
      set: (value: number) => {
        scrollLeft = value;
      },
    });
    cardsEl.scrollTo = ((options?: ScrollToOptions) => {
      if (typeof options?.left === "number") scrollLeft = options.left;
    }) as typeof cardsEl.scrollTo;
    (byLabel(mounted.container, "下一组卡片") as HTMLButtonElement).click();
    assert.ok(scrollLeft > 0, "carousel shifts right to reveal the next card");
    (byLabel(mounted.container, "上一组卡片") as HTMLButtonElement).click();
    assert.equal(scrollLeft, 0, "carousel shifts back to the first card");
    assert.ok(textOf(cardA).includes("A 第二页更新"));
    assert.ok(textOf(cardB).includes("B 第二页更新"));
    assert.ok(textOf(cardC).includes("C 第二页更新"));

    // Switching one card to a new run remounts only that card's conversation host view.
    const viewA = mounted.views[0]!;
    const viewB = mounted.views[1]!;
    const viewC = mounted.views[2]!;
    runBId = "run-b-2";
    await waitFor(() => textOf(cardB).includes("B 续跑新内容"), "B 切换新 run 后加载新内容");
    assert.equal(viewB.disposed, true, "old run host view is disposed on run switch");
    assert.equal(viewA.disposed, false, "sibling card A view stays mounted");
    assert.equal(viewC.disposed, false, "sibling card C view stays mounted");
    assert.equal(textOf(cardB).includes("B 首页内容"), false);
  } finally {
    mounted.unmount();
  }
});

test("DOM: overview list root scrolls vertically so its background covers history past the first screen", async () => {
  const mounted = await mountPlugin({
    state: () =>
      snapshot({
        workers: [worker()],
        finished: { items: [finishedWorker(0)], nextCursor: null },
      }),
  });
  try {
    await waitFor(
      () => textOf(mounted.container).includes("已结束任务"),
      "总览列表已渲染",
    );
    const root = mounted.container.querySelector<HTMLElement>('.worker-plugin[data-view="list"]')!;
    const sheet = mounted.container.querySelector("style")!.textContent ?? "";
    assert.match(
      sheet,
      /\.worker-plugin\[data-view="list"\]\s*\{[^}]*height:\s*100%;[^}]*overflow-y:\s*auto;/,
      "list root owns vertical scrolling so background does not cut off across the history heading",
    );
    assert.ok(root.querySelector(".worker-first-screen-fill"));
    assert.ok(root.querySelector(".worker-history h3"));
  } finally {
    mounted.unmount();
  }
});

test("DOM: older schema-2 backend without acpIdleTimeoutSeconds keeps other settings saveable and never fakes idle support", async () => {
  const legacySettings = () => {
    const base = snapshot().settings as Record<string, unknown>;
    const { acpIdleTimeoutSeconds: _omitted, ...withoutIdle } = base;
    return withoutIdle;
  };
  const mounted = await mountPlugin({
    state: () => snapshot({ settings: legacySettings() }),
    settings: (body) => ({
      ...(body as Record<string, unknown>),
      schemaVersion: 2,
      softReminderSeconds: 600,
      softReminderSteps: 20,
      hardTimeoutSeconds: null,
    }),
  });
  try {
    await openSettings(mounted);
    const acpIdleInput = byLabel(
      mounted.container,
      "空闲关闭时间（秒）",
    ) as HTMLInputElement;
    assert.equal(acpIdleInput.disabled, true);
    assert.equal(acpIdleInput.value, "");
    assert.ok(
      textOf(mounted.container).includes("暂不支持配置空闲关闭时间"),
    );

    const retentionInput = byLabel(
      mounted.container,
      "日志和运行记录保留天数",
    ) as HTMLInputElement;
    await typeInto(retentionInput, "5");
    const saveButton = button(mounted.container, "保存设置");
    assert.equal(saveButton.disabled, false);
    saveButton.click();
    await waitFor(() => callsTo(mounted, "/settings").length === 1, "旧后端保存其它设置");
    const submitted = callsTo(mounted, "/settings")[0]!.body as Record<string, unknown>;
    assert.equal(submitted.retentionDays, 5);
    assert.equal("acpIdleTimeoutSeconds" in submitted, false);
    await waitFor(() => textOf(mounted.container).includes("Worker 设置已保存"), "保存成功提示");
    assert.equal(acpIdleInput.disabled, true);
    assert.equal(acpIdleInput.value, "");
  } finally {
    mounted.unmount();
  }
});

test("DOM: project blacklist saves the selected ids and echoes them after reopening", async () => {
  const mounted = await mountPlugin({
    state: () =>
      snapshot({
        settings: { ...snapshot().settings, blockedProjectIds: ["project-b"] },
      }),
  });
  try {
    await openSettings(mounted);
    const projectB = byLabel(
      mounted.container,
      "关闭项目 Project B 的 Worker",
    ) as HTMLInputElement;
    const projectA = byLabel(
      mounted.container,
      "关闭项目 Project A 的 Worker",
    ) as HTMLInputElement;
    assert.equal(projectB.checked, true);
    assert.equal(projectA.checked, false);
    projectB.click();
    projectA.click();
    button(mounted.container, "保存设置").click();
    await waitFor(() => callsTo(mounted, "/settings").length === 1, "项目黑名单保存");
    const body = callsTo(mounted, "/settings")[0]!.body as {
      blockedProjectIds: string[];
    };
    assert.deepEqual(body.blockedProjectIds, ["project-a"]);
    // The response is what the reopened editor seeds from; return only after it has been applied.
    await waitFor(() => textOf(mounted.container).includes("Worker 设置已保存"), "黑名单保存成功");

    button(mounted.container, "返回列表").click();
    await openSettings(mounted);
    assert.equal(
      (byLabel(mounted.container, "关闭项目 Project A 的 Worker") as HTMLInputElement)
        .checked,
      true,
    );
    assert.equal(
      (byLabel(mounted.container, "关闭项目 Project B 的 Worker") as HTMLInputElement)
        .checked,
      false,
    );
  } finally {
    mounted.unmount();
  }
});

test("DOM: shared process rows show PIDs in every state and stop a starting engine", async () => {
  let processRead = 0;
  let resolveStop: ((value: unknown) => void) | null = null;
  const mounted = await mountPlugin({
    processes: () => {
      processRead += 1;
      return {
        processes: [
          {
            engine: "agy-acp",
            label: "AGY ACP",
            state: processRead === 1 ? "starting" : "unconfirmed",
            pid: 111,
            error: processRead === 1 ? null : "未能确认进程组退出",
          },
          {
            engine: "codex-magpie",
            label: "Codex Magpie app-server",
            state: "stopped",
            pid: 222,
            error: null,
          },
        ],
      };
    },
    stopProcess: (body) => {
      assert.deepEqual(body, { engine: "agy-acp", pid: 111 });
      return new Promise((resolve) => {
        resolveStop = resolve;
      });
    },
  });
  try {
    await openSettings(mounted);
    const controls = mounted.container.querySelector(
      ".worker-process-controls",
    )!;
    await waitFor(
      () =>
        textOf(controls).includes("PID 111 · 启动中…") &&
        textOf(controls).includes("PID 222 · 未运行"),
      "启动中与已停止进程保留 PID",
    );
    const idle = byLabel(
      mounted.container,
      "空闲关闭时间（秒）",
    )!.closest(".worker-idle-timeout")!;
    assert.ok(idle.querySelector(".worker-process-controls"));
    assert.ok(
      idle.closest(".worker-settings-split")?.querySelector(".worker-agy-quota"),
      "进程控制位于空闲关闭时间列，AGY 额度仍在右侧",
    );

    const agyStop = byLabel(
      mounted.container,
      "停止 AGY ACP",
    ) as HTMLButtonElement;
    assert.equal(agyStop.disabled, false, "启动中且已有 PID 时可停止");
    assert.equal(
      (byLabel(
        mounted.container,
        "停止 Codex Magpie app-server",
      ) as HTMLButtonElement).disabled,
      true,
      "已停止进程即使保留 PID 也不能停止",
    );

    let confirmation = "";
    mounted.dom.window.confirm = (message?: string) => {
      confirmation = message ?? "";
      return true;
    };
    agyStop.click();
    await waitFor(
      () => callsTo(mounted, "/processes/stop").length === 1,
      "停止共享进程请求",
    );
    assert.match(confirmation, /AGY ACP（PID 111）/);
    assert.match(confirmation, /中断/);
    assert.doesNotMatch(confirmation, /当前显示空闲|排队任务/);
    await waitFor(() => agyStop.disabled, "停止请求进行中");
    assert.ok(textOf(agyStop).includes("停止中…"));

    resolveStop!({
      engine: "agy-acp",
      pid: 111,
      stopped: true,
      process: {
        engine: "agy-acp",
        label: "AGY ACP",
        state: "stopping",
        pid: 111,
        error: null,
      },
    });

    const live = controls.querySelector('[role="status"]')!;
    assert.equal(live.getAttribute("aria-live"), "polite");
    await waitFor(
      () =>
        textOf(live).includes("AGY ACP 已停止（PID 111）") &&
        textOf(controls).includes("PID 111 · 退出未确认"),
      "停止成功反馈与后续状态",
    );
    assert.equal(textOf(controls).includes("排队任务"), false);
    assert.ok(textOf(controls).includes("Codex Magpie app-server"));
    assert.ok(textOf(controls).includes("PID 222 · 未运行"));
    assert.equal(agyStop.disabled, true, "退出未确认时不能再次停止");
  } finally {
    mounted.unmount();
  }
});

test("DOM: older Worker backend without process routes shows unsupported and stops polling", async () => {
  let processReads = 0;
  const mounted = await mountPlugin({
    processes: () => {
      processReads += 1;
      throw new Error("RPC error 404");
    },
  });
  const originalSetInterval = mounted.dom.window.setInterval;
  const originalClearInterval = mounted.dom.window.clearInterval;
  const processTimer = 987654;
  let processPolls = 0;
  let processTimerCleared = false;
  mounted.dom.window.setInterval = ((
    handler: TimerHandler,
    timeout?: number,
    ...args: unknown[]
  ) => {
    if (timeout === 10_000 && typeof handler === "function") {
      processPolls += 1;
      return processTimer;
    }
    return (originalSetInterval as (...params: unknown[]) => unknown).apply(
      mounted.dom.window,
      [handler, timeout, ...args],
    );
  }) as unknown as typeof mounted.dom.window.setInterval;
  mounted.dom.window.clearInterval = ((id?: number) => {
    if (id === processTimer) {
      processTimerCleared = true;
      return;
    }
    (originalClearInterval as (timer?: number) => void).call(
      mounted.dom.window,
      id,
    );
  }) as typeof mounted.dom.window.clearInterval;

  try {
    await openSettings(mounted);
    const controls = mounted.container.querySelector(
      ".worker-process-controls",
    )!;
    await waitFor(
      () => textOf(controls).includes("不支持查看或停止共享进程"),
      "旧后端进程能力提示",
    );
    assert.equal(processReads, 1);
    assert.equal(processPolls, 1);
    assert.equal(processTimerCleared, true, "404 后清除共享进程轮询");
    assert.equal(textOf(controls).includes("进程状态读取失败"), false);
    assert.equal(
      controls.querySelector(".worker-process-row"),
      null,
      "旧后端不伪造进程行",
    );
    assert.equal(
      (byLabel(
        mounted.container,
        "空闲关闭时间（秒）",
      ) as HTMLInputElement).disabled,
      false,
      "其他设置保持可用",
    );
  } finally {
    mounted.dom.window.setInterval = originalSetInterval;
    mounted.dom.window.clearInterval = originalClearInterval;
    mounted.unmount();
  }
});

test("DOM: shared process read errors stay retryable", async () => {
  let processReads = 0;
  const mounted = await mountPlugin({
    processes: () => {
      processReads += 1;
      if (processReads === 1) throw new Error("network down");
      return {
        processes: [
          {
            engine: "agy-acp",
            label: "AGY ACP",
            state: "running",
            pid: 333,
            error: null,
          },
          {
            engine: "codex-magpie",
            label: "Codex Magpie app-server",
            state: "stopped",
            pid: null,
            error: null,
          },
        ],
      };
    },
  });
  try {
    await openSettings(mounted);
    const controls = mounted.container.querySelector(
      ".worker-process-controls",
    )!;
    await waitFor(
      () => textOf(controls).includes("进程状态读取失败：network down"),
      "普通读取错误",
    );
    button(controls, "重试").click();
    await waitFor(
      () =>
        textOf(controls).includes("PID 333") &&
        !textOf(controls).includes("进程状态读取失败"),
      "重试恢复进程状态",
    );
    assert.equal(processReads, 2);
  } finally {
    mounted.unmount();
  }
});

test("DOM: shared process stop failure keeps the service error visible", async () => {
  const mounted = await mountPlugin({
    processes: () => ({
      processes: [
        {
          engine: "agy-acp",
          label: "AGY ACP",
          state: "running",
          pid: 111,
          error: null,
        },
        {
          engine: "codex-magpie",
          label: "Codex Magpie app-server",
          state: "stopped",
          pid: null,
          error: null,
        },
      ],
    }),
    stopProcess: () => {
      throw new Error("AGY ACP（PID 111）正在停止，尚未确认退出");
    },
  });
  try {
    await openSettings(mounted);
    mounted.dom.window.confirm = () => true;
    (byLabel(mounted.container, "停止 AGY ACP") as HTMLButtonElement).click();
    await waitFor(
      () =>
        textOf(mounted.container).includes(
          "停止 AGY ACP 失败：AGY ACP（PID 111）正在停止，尚未确认退出",
        ),
      "停止失败反馈",
    );
    assert.equal(textOf(mounted.container).includes("已停止（PID 111）"), false);
  } finally {
    mounted.unmount();
  }
});

test("DOM: AGY quota sits next to ACP idle timeout, refreshes independently of saving, and recovers from errors", async () => {
  let refreshCount = 0;
  type QuotaReply = {
    status: "ready" | "error";
    groups: Array<{
      name: string;
      buckets: Array<{
        id: string;
        window: string;
        label: string;
        remainingPercent: number;
        resetAt: string | null;
      }>;
    }>;
    updatedAt: string | null;
    error: string | null;
  };
  let quota: QuotaReply = {
    status: "error",
    groups: [],
    updatedAt: null,
    error: "agy 额度查询失败",
  };
  const mounted = await mountPlugin({
    state: () => snapshot({ agyQuota: quota }),
    refreshAgyQuota: async () => {
      refreshCount += 1;
      quota = {
        status: "ready",
        groups: [
          {
            name: "Gemini Models",
            buckets: [
              {
                id: "gemini-weekly",
                window: "weekly",
                label: "Weekly Limit Remaining",
                remainingPercent: 85,
                resetAt: "2026-12-04T09:39:22Z",
              },
              {
                id: "gemini-5h",
                window: "5h",
                label: "Five Hour Limit Remaining",
                remainingPercent: 64,
                resetAt: "2026-11-27T14:39:22Z",
              },
            ],
          },
        ],
        updatedAt: "2026-11-27T10:05:00Z",
        error: null,
      };
      return quota;
    },
  });
  try {
    await openSettings(mounted);
    const acpIdleInput = byLabel(
      mounted.container,
      "空闲关闭时间（秒）",
    ) as HTMLInputElement;
    const splitRow = acpIdleInput.closest(".worker-settings-split");
    assert.ok(splitRow, "空闲关闭时间与 AGY 额度应位于同一行分栏容器内");
    const quotaBox = splitRow.querySelector(".worker-agy-quota");
    assert.ok(quotaBox, "AGY 额度卡片应渲染在空闲关闭时间右侧");

    await waitFor(
      () => textOf(quotaBox).includes("获取失败：agy 额度查询失败"),
      "失败状态显示",
    );
    assert.equal(callsTo(mounted, "/quota/agy").length, 0);

    // Even when settings form has an invalid draft value, refreshing quota works independently.
    await typeInto(acpIdleInput, "0");
    assert.equal(button(mounted.container, "保存设置").disabled, true);
    const refreshButton = byLabel(
      mounted.container,
      "刷新 AGY 账号剩余额度",
    ) as HTMLButtonElement;
    assert.equal(refreshButton.disabled, false);
    refreshButton.click();

    await waitFor(
      () =>
        textOf(quotaBox).includes("Gemini Models") &&
        textOf(quotaBox).includes("85%") &&
        textOf(quotaBox).includes("64%"),
      "手动刷新恢复显示额度",
    );
    assert.equal(refreshCount, 1);
    assert.equal(callsTo(mounted, "/quota/agy/refresh").length, 1);
    assert.equal(callsTo(mounted, "/quota/agy").length, 0);
    assert.equal(callsTo(mounted, "/settings").length, 0);
  } finally {
    mounted.unmount();
  }
});

test("DOM: settings shares the overview quota, follows automatic reads, and discards pre-refresh responses", async () => {
  type QuotaReply = {
    status: "ready" | "error";
    groups: Array<{
      name: string;
      buckets: Array<{
        id: string;
        window: string;
        label: string;
        remainingPercent: number;
        resetAt: string | null;
      }>;
    }>;
    updatedAt: string | null;
    error: string | null;
  };
  const makeQuota = (percent: number): QuotaReply => ({
    status: "ready",
    groups: [
      {
        name: "Gemini Models",
        buckets: [
          {
            id: "gemini-5h",
            window: "5h",
            label: "Five Hour Limit Remaining",
            remainingPercent: percent,
            resetAt: "2026-11-27T14:39:22Z",
          },
        ],
      },
    ],
    updatedAt: "2026-11-27T10:05:00Z",
    error: null,
  });

  let quota = makeQuota(92);
  let slowPreRefresh: ((value: QuotaReply) => void) | null = null;
  let slowNextRead = false;
  let resolveManualPost: ((value: QuotaReply) => void) | null = null;
  let rejectManualPost: ((error: Error) => void) | null = null;
  let postMode: "resolve" | "reject" = "resolve";

  const mounted = await mountPlugin({
    state: () => {
      if (slowNextRead) {
        slowNextRead = false;
        return new Promise<QuotaReply>((resolve) => {
          slowPreRefresh = resolve;
        }).then((value) => snapshot({ agyQuota: value }));
      }
      return snapshot({ agyQuota: quota });
    },
    refreshAgyQuota: () =>
      new Promise<QuotaReply>((resolve, reject) => {
        if (postMode === "reject") rejectManualPost = reject;
        else
          resolveManualPost = (value) => {
            quota = value;
            resolve(value);
          };
      }),
  });

  try {
    Object.defineProperty(mounted.dom.window.document, "visibilityState", {
      configurable: true,
      value: "visible",
    });
    await openSettings(mounted);
    const quotaBox = mounted.container.querySelector(".worker-agy-quota")!;
    await waitFor(() => textOf(quotaBox).includes("92%"), "初始额度加载");
    assert.equal(callsTo(mounted, "/quota/agy").length, 0);
    const refreshButton = byLabel(
      mounted.container,
      "刷新 AGY 账号剩余额度",
    ) as HTMLButtonElement;

    // An automatic overview read updates the same settings balances.
    quota = makeQuota(88);
    mounted.dom.window.document.dispatchEvent(
      new mounted.dom.window.Event("visibilitychange"),
    );
    await waitFor(() => textOf(quotaBox).includes("88%"), "自动读取更新额度");

    // Start a slow pre-refresh overview read, then refresh manually. The old response must be
    // discarded after the revision restarts the shared overview effect.
    slowNextRead = true;
    mounted.dom.window.document.dispatchEvent(
      new mounted.dom.window.Event("visibilitychange"),
    );
    await waitFor(() => Boolean(slowPreRefresh), "刷新前读取已发出");
    refreshButton.click();
    await waitFor(() => refreshButton.disabled, "手动刷新进入进行中状态");
    resolveManualPost!(makeQuota(84));
    await waitFor(
      () => textOf(quotaBox).includes("84%") && !refreshButton.disabled,
      "手动刷新更新共享额度并恢复按钮",
    );
    slowPreRefresh!(makeQuota(61));
    await delay(30);
    assert.equal(textOf(quotaBox).includes("84%"), true);
    assert.equal(textOf(quotaBox).includes("61%"), false);

    // A failed manual refresh keeps the last good shared balances and reports the error.
    postMode = "reject";
    refreshButton.click();
    await waitFor(() => Boolean(rejectManualPost), "失败场景手动刷新已发出");
    rejectManualPost!(new Error("network down"));
    await waitFor(
      () =>
        textOf(quotaBox).includes("刷新失败：network down") &&
        textOf(quotaBox).includes("84%") &&
        !refreshButton.disabled,
      "刷新失败保留上次额度并复位按钮",
    );
    assert.equal(callsTo(mounted, "/quota/agy").length, 0);
    assert.equal(callsTo(mounted, "/settings").length, 0);
  } finally {
    mounted.unmount();
  }
});

test("DOM: an agy config keeps one model per pool and copies both", async () => {
  const catalog = {
    models: [
      { id: "gemini-4-neon-high", label: "Gemini 4 Neon (High)" },
      { id: "claude-opus-4-1-high", label: "Claude Opus 4.1 (High)" },
      { id: "gpt-oss-120b-medium", label: "GPT OSS 120B (Medium)" },
      { id: "google/qwen3-coder-480b", label: "Qwen3 Coder 480B" },
    ],
  };
  const settings = agySettings();
  const mounted = await mountPlugin({
    state: () => snapshot({ settings }),
    agyCatalog: async () => catalog,
  });
  try {
    await openSettings(mounted);
    const model = byLabel(mounted.container, "配置 4 模型") as HTMLSelectElement;
    const fallback = byLabel(
      mounted.container,
      "配置 4 Claude 备用",
    ) as HTMLSelectElement;
    // The preferred row offers real Gemini models plus the stored id; GPT and Qwen stay out
    // even though Qwen draws from the same quota pool.
    assert.deepEqual(optionValues(model), [
      "",
      "gemini-4-neon-high",
      "gemini-3.8-flash-low",
    ]);
    // The fallback offers Claude only and starts unset for an existing single-model config.
    assert.deepEqual(optionValues(fallback), ["", "claude-opus-4-1-high"]);
    assert.equal(optionValues(fallback).includes("google/qwen3-coder-480b"), false);
    assert.equal(optionLabels(fallback)[0], "不设置（只用 Gemini 额度）");
    assert.equal(fallback.value, "");
    // Other engines have no second model.
    // Config 1 is the AGY default; the other engines have no second model.
    assert.equal(Boolean(byLabel(mounted.container, "配置 2 Claude 备用")), false);
    assert.equal(Boolean(byLabel(mounted.container, "配置 3 Claude 备用")), false);

    await typeInto(fallback, "claude-opus-4-1-high");
    await waitFor(() => fallback.value === "claude-opus-4-1-high", "选择 Claude 备用");
    await waitFor(() => !button(mounted.container, "保存设置").disabled, "agy 可保存");
    button(mounted.container, "保存设置").click();
    await waitFor(() => callsTo(mounted, "/settings").length === 1, "保存 Claude 备用");
    const body = callsTo(mounted, "/settings")[0]!.body as {
      configs: Array<Record<string, any>>;
    };
    assert.deepEqual(body.configs[3]!.agy, { fallbackModel: "claude-opus-4-1-high" });
    assert.equal(body.configs[3]!.model, "gemini-3.8-flash-low");
    // The saved snapshot now carries the pair, so the copy keeps both.
    (byLabel(mounted.container, "配置 4 复制") as HTMLButtonElement).click();
    await waitFor(() => Boolean(byLabel(mounted.container, "配置 5 Claude 备用")), "复制 agy 配置");
    assert.equal(
      (byLabel(mounted.container, "配置 5 Claude 备用") as HTMLSelectElement).value,
      "claude-opus-4-1-high",
    );
    assert.equal(
      (byLabel(mounted.container, "配置 5 模型") as HTMLSelectElement).value,
      "gemini-3.8-flash-low",
    );
    // Switching the copy to Pi drops the AGY-only row instead of carrying it over.
    await typeInto(
      byLabel(mounted.container, "配置 5 执行引擎") as HTMLSelectElement,
      "pi",
    );
    await waitFor(
      () => !mounted.container.querySelector('[aria-label="配置 5 Claude 备用"]'),
      "切换引擎后移除 Claude 备用",
    );
  } finally {
    mounted.unmount();
  }
});

test("task graph distinguishes a blocked task and a question and shows progress and mail", async () => {
  const blocked = graphTask({ taskName: "联测", status: "ready", attention: "blocked", workerId: null, runId: null });
  const asking = graphTask({ taskId: "B", taskName: "接口", status: "review", attention: "waiting_input",
    reason: "WAITING_INPUT: 保留旧字段吗？", progressNote: "已查接口", workerId: null, runId: null });
  const mounted = await mountPlugin({
    state: () => snapshot({ workers: [], liveTasks: [blocked, asking] }),
    task: () => ledgerDetail(asking, { attempts: [
      ledgerAttempt({ status: "waiting_input", messages: [{ fromTaskId: "A", text: "请检查接口", read: true }] }),
    ] }),
  });
  try {
    await waitFor(() => Boolean(byLabel(mounted.container, "运行中的任务")), "任务图");
    assert.match(textOf(graphNode(mounted.container, "联测")), /已阻塞/);
    assert.match(textOf(graphNode(mounted.container, "接口")), /等待答复/);
    graphNode(mounted.container, "接口").click();
    await waitFor(() => textOf(mounted.container).includes("保留旧字段吗"), "待答复问题");
    assert.match(textOf(mounted.container), /已查接口/);
    assert.match(textOf(mounted.container), /已取走.*请检查接口/);
  } finally { mounted.unmount(); }
});
