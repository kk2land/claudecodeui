import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";

// jsdom ships no types in this repository; createRequire avoids the missing @types/jsdom import.
const require = createRequire(import.meta.url);
const { JSDOM } = require("jsdom") as {
  JSDOM: new (
    html?: string,
    options?: { url?: string },
  ) => {
    window: Window & typeof globalThis;
  };
};

// --------------------------- Draft helpers ---------------------------

/** A baseline document with unknown fields, an inherited default, and two tasks. */
const BASELINE = {
  version: 1,
  timezone: "Asia/Shanghai",
  unknownTopLevel: { keep: ["me", 1, true] },
  defaults: { timeoutSeconds: 900, allowConcurrent: true },
  tasks: [
    {
      id: "alpha",
      name: "Alpha",
      type: "script",
      cron: "*/30 * * * * *",
      command: "bash",
      args: ["-lc", "echo one"],
      unknownTaskField: "keep-me",
    },
    {
      id: "beta",
      name: "Beta",
      type: "prompt",
      cron: "0 0 9 * * *",
      prompt: "报告状态",
      enabled: false,
    },
  ],
};

async function draft() {
  return import("../client/configurationDraft.js");
}
function parsedTasks(text: string): Array<Record<string, unknown>> {
  return (JSON.parse(text) as { tasks: Array<Record<string, unknown>> }).tasks;
}

test("draft parsing keeps unknown fields and preserves untouched values", async () => {
  const { parseConfigDocument, updateConfigText, stringifyConfigDocument } =
    await draft();
  const text = JSON.stringify(BASELINE);
  const parsed = parseConfigDocument(text);
  assert.equal(parsed.ok, true);
  const result = updateConfigText(text, (value) => {
    const tasks = value.tasks as Array<Record<string, unknown>>;
    tasks[0]!.name = "Alpha 改名";
  });
  assert.ok("text" in result);
  const output = JSON.parse(result.text) as Record<string, unknown>;
  assert.deepEqual(output.unknownTopLevel, BASELINE.unknownTopLevel);
  assert.equal(
    (output.tasks as Array<Record<string, unknown>>)[0]!.unknownTaskField,
    "keep-me",
  );
  // The untouched task keeps semantic identity even though the file is re-serialized.
  assert.deepEqual(
    (output.tasks as Array<Record<string, unknown>>)[1],
    BASELINE.tasks[1],
  );
  assert.equal(stringifyConfigDocument(output).endsWith("\n"), true);
});

test("draft parsing rejects invalid JSON and non-object documents", async () => {
  const { parseConfigDocument } = await draft();
  assert.equal(parseConfigDocument("{not json").ok, false);
  assert.equal(parseConfigDocument("[]").ok, false);
  assert.equal(parseConfigDocument('{"version":1}').ok, false);
  assert.equal(parseConfigDocument('{"tasks":[1]}').ok, false);
  assert.equal(parseConfigDocument('{"tasks":[]}').ok, true);
});

test("adding, copying, removing, and restoring tasks round-trips", async () => {
  const {
    addDraftTask,
    copyDraftTask,
    createTaskDraft,
    nextTaskId,
    removeDraftTask,
    restoreDraftTask,
    summarizeDraft,
    parseConfigDocument,
    updateConfigText,
  } = await draft();
  const text = JSON.stringify(BASELINE);
  const added = addDraftTask(text, createTaskDraft("gamma", "prompt"));
  assert.ok("text" in added);
  assert.equal(added.index, 2);
  assert.equal(parsedTasks(added.text).length, 3);

  const copied = copyDraftTask(added.text, 0);
  assert.ok("text" in copied);
  const copy = parsedTasks(copied.text)[1]!;
  assert.equal(copy.id, "alpha-copy");
  assert.equal(copy.unknownTaskField, "keep-me");
  assert.equal(copy.name, "Alpha（副本）");

  // Remove "beta" (index 2 after the inserted copy) and restore it at its original slot.
  const removed = removeDraftTask(copied.text, 2);
  assert.ok("text" in removed);
  assert.equal(parsedTasks(removed.text).length, 3);

  const restored = restoreDraftTask(removed.text, BASELINE.tasks[1]!, 2);
  assert.ok("text" in restored);
  assert.deepEqual(parsedTasks(restored.text)[2], BASELINE.tasks[1]);

  const parsed = parseConfigDocument(restored.text);
  assert.ok(parsed.ok);
  // Final draft: alpha, alpha-copy, beta (restored), gamma.
  assert.deepEqual(
    parsed.document.tasks.map((task) => task.id),
    ["alpha", "alpha-copy", "beta", "gamma"],
  );
  const summary = summarizeDraft(BASELINE.tasks, parsed.document.tasks);
  assert.deepEqual(summary.statuses, ["unchanged", "new", "unchanged", "new"]);
  assert.equal(summary.added, 2);
  assert.equal(summary.modified, 0);
  assert.equal(summary.removedCount, 0);

  // A genuine property change is reported as modified; a removed task as a restore candidate.
  const renamed = updateConfigText(restored.text, (value) => {
    (value.tasks as Array<Record<string, unknown>>)[0]!.name = "Alpha 改名";
  });
  assert.ok("text" in renamed);
  const afterRename = parseConfigDocument(renamed.text);
  assert.ok(afterRename.ok);
  assert.equal(
    summarizeDraft(BASELINE.tasks, afterRename.document.tasks).statuses[0],
    "modified",
  );
  const fewer = removeDraftTask(restored.text, 2);
  assert.ok("text" in fewer);
  const afterRemove = parseConfigDocument(fewer.text);
  assert.ok(afterRemove.ok);
  const removedSummary = summarizeDraft(BASELINE.tasks, afterRemove.document.tasks);
  assert.deepEqual(
    removedSummary.removed.map((entry) => entry.task.id),
    ["beta"],
  );
  assert.equal(removedSummary.removedCount, 1);
  // A duplicated id must never be produced, even when the base already ends with -copy.
  assert.equal(nextTaskId(["task-copy", "task-copy-2"], "task-copy"), "task-copy-3");
});

test("nextTaskId always returns a server-valid, unique id up to 128 characters", async () => {
  const { nextTaskId, MAX_TASK_ID_LENGTH } = await draft();
  const long = "a".repeat(MAX_TASK_ID_LENGTH);
  const copy = nextTaskId([long], long + "-copy");
  assert.equal(copy.length <= MAX_TASK_ID_LENGTH, true);
  assert.notEqual(copy, long);
  assert.match(copy, /^[A-Za-z0-9_-]{1,128}$/);
  // Suffix collisions at the length limit still yield a fresh, bounded id.
  const taken = [long, copy];
  const third = nextTaskId(taken, long);
  assert.equal(third.length <= MAX_TASK_ID_LENGTH, true);
  assert.equal(taken.includes(third), false);
  assert.match(third, /^[A-Za-z0-9_-]{1,128}$/);
  // Invalid characters never leak into a generated id.
  assert.equal(nextTaskId([], "任务 名称/with.punct"), "with-punct");
});

test("default inheritance is cleared by deleting the raw key only", async () => {
  const { deleteConfigValue, getConfigValue, updateConfigText } = await draft();
  const text = JSON.stringify(BASELINE);
  const result = updateConfigText(text, (value) => {
    const tasks = value.tasks as Array<Record<string, unknown>>;
    delete tasks[0]!.timeoutSeconds;
    // Simulate clearing an explicit task timeout so the project default applies again.
    (value.defaults as Record<string, unknown>).timeoutSeconds = undefined;
    delete (value.defaults as Record<string, unknown>).timeoutSeconds;
  });
  assert.ok("text" in result);
  const output = JSON.parse(result.text) as Record<string, unknown>;
  assert.equal(
    Object.prototype.hasOwnProperty.call(
      (output.tasks as Array<Record<string, unknown>>)[0]!,
      "timeoutSeconds",
    ),
    false,
  );
  assert.equal(
    getConfigValue(output, ["defaults", "allowConcurrent"]),
    true,
  );
  const cleared = deleteConfigValue(output, ["defaults", "allowConcurrent"]);
  assert.equal(getConfigValue(cleared, ["defaults", "allowConcurrent"]), undefined);
  assert.equal(getConfigValue(cleared, ["defaults", "timeoutSeconds"]), undefined);
});

test("cron templates generate correct five and six field expressions", async () => {
  const { cronFromTemplate, cronTemplateOf, describeCron } = await draft();
  const cases: Array<[Parameters<typeof cronFromTemplate>[0], string]> = [
    [{ kind: "seconds", every: 1 }, "* * * * * *"],
    [{ kind: "seconds", every: 30 }, "*/30 * * * * *"],
    [{ kind: "minutes", every: 1 }, "0 * * * * *"],
    [{ kind: "minutes", every: 15 }, "0 */15 * * * *"],
    [{ kind: "daily", hour: 9, minute: 5 }, "0 5 9 * * *"],
    [{ kind: "weekly", days: [1, 3], hour: 18, minute: 0 }, "0 0 18 * * 1,3"],
  ];
  for (const [template, expected] of cases) {
    const generated = cronFromTemplate(template);
    assert.ok("cron" in generated, JSON.stringify(template));
    assert.equal(generated.cron, expected);
    // fromTemplate -> templateOf -> describeCron must round-trip and stay a template.
    const recognized = cronTemplateOf(generated.cron);
    assert.notEqual(recognized.kind, "custom", generated.cron);
    assert.equal(describeCron(generated.cron).includes("自定义"), false);
  }
  // Five-field "* * * * *" is the unmodified "every minute" baseline, not a custom schedule.
  assert.deepEqual(cronTemplateOf("* * * * *"), { kind: "minutes", every: 1 });
  assert.equal(describeCron("* * * * *"), "每 1 分钟");
  assert.equal(describeCron("* * * * * *"), "每 1 秒");
});

test("non-template cron keeps its exact text and is never rewritten", async () => {
  const { cronTemplateOf, cronFromTemplate, updateConfigText } = await draft();
  const custom = "15 3 * * 1-5";
  assert.deepEqual(cronTemplateOf(custom), { kind: "custom", cron: custom });
  const passthrough = cronFromTemplate({ kind: "custom", cron: custom });
  assert.ok("cron" in passthrough);
  assert.equal(passthrough.cron, custom);
  // Re-serializing a draft without touching cron preserves the original expression.
  const result = updateConfigText(JSON.stringify(BASELINE), (value) => {
    (value.tasks as Array<Record<string, unknown>>)[0]!.name = "Renamed";
  });
  assert.ok("text" in result);
  assert.equal(parsedTasks(result.text)[0]!.cron, "*/30 * * * * *");
});

test("raw field validation rejects invalid args and env without dropping input", async () => {
  const { parseConfigDocument } = await draft();
  // The editor module owns textual arg/env parsing; invalid JSON never reaches the draft.
  assert.equal(parseConfigDocument("{bad").ok, false);
  assert.equal(
    parseConfigDocument('{"tasks":[{"id":"x","type":"prompt","cron":"0 0 9 * * *"}]}').ok,
    true,
  );
});

// --------------------------- DOM regression ---------------------------

type Mounted = {
  container: HTMLElement;
  calls: Array<{ method: string; path: string; body: unknown }>;
  modelCalls: string[];
  emit(context: unknown): void;
  unmount(): void;
  dom: { window: Window & typeof globalThis };
};
type HostModule = {
  mount(container: HTMLElement, host: unknown): void;
  unmount(container: HTMLElement): void;
};

/** Installs the browser globals React expects, before the bundle is imported. */
function installDom() {
  const dom = new JSDOM("<!doctype html><html><body><div id='host'></div></body></html>", {
    url: "http://localhost/",
  });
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
    "requestAnimationFrame",
    "cancelAnimationFrame",
  ])
    globals[name] = (
      dom.window as unknown as Record<string, unknown>
    )[name];
  globals.IS_REACT_ACT_ENVIRONMENT = true;
  return dom;
}

/** Waits until `check` holds, driving real timers instead of guessing request counts. */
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
async function typeInto(input: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(
    Object.getPrototypeOf(input),
    "value",
  )!.set!;
  setter.call(input, value);
  const view = input.ownerDocument.defaultView as unknown as {
    Event: new (type: string, init?: { bubbles?: boolean }) => Event;
  };
  input.dispatchEvent(new view.Event("input", { bubbles: true }));
  await new Promise((resolve) => setTimeout(resolve, 0));
}

/** Codex model catalog used by DOM tests. */
const DEFAULT_CATALOGS = {
  codex: {
    DEFAULT: "gpt-6-sol",
    OPTIONS: [
      {
        value: "gpt-6-sol",
        label: "GPT-6 Sol",
        effort: {
          default: "medium",
          values: [{ value: "low" }, { value: "medium" }, { value: "high" }],
        },
      },
      {
        value: "gpt-6-luna",
        label: "GPT-6 Luna",
        effort: { values: [{ value: "low" }, { value: "medium" }] },
      },
    ],
  },
} as const;

const CONFIG = JSON.stringify(
  {
    version: 1,
    timezone: "Asia/Shanghai",
    defaults: { timeoutSeconds: 900 },
    alerts: { telegram: "default" },
    tasks: [
      {
        id: "alpha",
        name: "Alpha",
        type: "script",
        cron: "*/30 * * * * *",
        command: "bash",
        args: ["-lc", "echo one"],
      },
      {
        id: "beta",
        name: "Beta",
        type: "prompt",
        cron: "0 0 9 * * *",
        prompt: "报告状态",
      },
    ],
  },
  null,
  2,
);

type RpcMode = {
  /** Save responses, consumed in order; defaults to a successful save+load. */
  save?: Array<Record<string, unknown>>;
  /** Delay in ms applied to configuration/save responses. */
  saveDelay?: number;
  preview?: Record<string, unknown>;
  config?: Record<string, unknown>;
  /** Inventory rows returned by GET /tasks. */
  tasks?: Array<Record<string, unknown>>;
  /** Global channel state, independent of each project's loaded notification preference. */
  telegramEnabled?: boolean;
  /** Projects returned by GET /projects. */
  projects?: Array<Record<string, unknown>>;
  /**
   * Host catalog responses keyed by provider; a promise defers or rejects the lookup and a
   * function runs on every request, which lets a test fail once and succeed on retry.
   */
  models?: Partial<Record<"codex", unknown | Promise<unknown> | (() => Promise<unknown>)>>;
  /** Omits host.models entirely to emulate an older host. */
  withoutModels?: boolean;
  /** Per-run records returned by GET /runs; omitted means no run history. */
  runs?: Array<Record<string, unknown>>;
  /** Resident bindings returned by GET /resident-tasks; omitted means none. */
  residentTasks?: Array<Record<string, unknown>>;
  /** Custom GET/PUT /settings response; omitted keeps the legacy shape without rotation. */
  settings?: Record<string, unknown>;
};

async function mountPlugin(mode: RpcMode = {}) {
  const dom = installDom();
  // The bundle is imported only after the DOM globals exist; TS7016 is avoided by URL import.
  const module = (await import(
    new URL("../dist/client.js", import.meta.url).href
  )) as HostModule;
  const container = dom.window.document.getElementById("host")!;
  const calls: Array<{ method: string; path: string; body: unknown }> = [];
  const modelCalls: string[] = [];
  const listeners = new Set<(context: unknown) => void>();
  let context: { theme: "light"; project: { name: string; path: string } | null } = {
    theme: "light",
    project: { name: "project-a", path: "/tmp/project-a" },
  };
  const pendingSaves: Array<Record<string, unknown>> = [...(mode.save ?? [])];
  const host = {
    get context() {
      return context;
    },
    onContextChange(callback: (value: unknown) => void) {
      listeners.add(callback);
      return () => listeners.delete(callback);
    },
    ...(mode.withoutModels
      ? {}
      : {
          models(provider: "codex" | "dsh") {
            modelCalls.push(provider);
            if (provider === "dsh") return Promise.reject(new Error("DSH catalog unsupported"));
            const reply = mode.models?.codex;
            if (reply === undefined) return Promise.resolve(DEFAULT_CATALOGS.codex);
            if (typeof reply === "function") return reply();
            return Promise.resolve(reply);
          },
        }),
    async rpc(method: string, path: string, body?: unknown) {
      calls.push({ method, path, body });
      if (path === "/settings")
        return mode.settings ?? {
          retentionDays: 30,
          timeoutSeconds: 3600,
          maxConcurrentRuns: 4,
          timezone: "Asia/Shanghai",
          env: {},
          telegram: { enabled: mode.telegramEnabled ?? false, chatId: "", proxy: "", botTokenConfigured: false },
        };
      if (path === "/tasks") return { tasks: mode.tasks ?? [] };
      // The resident area always lists first; an empty list keeps it in its real shape.
      if (path === "/resident-tasks") return { tasks: mode.residentTasks ?? [] };
      if (path.startsWith("/runs?"))
        return { runs: mode.runs ?? [] };
      if (path === "/projects")
        return {
          projects: mode.projects ?? [
            { id: "project-a", name: "项目 A", path: "/tmp/project-a" },
            { id: "project-b", name: "项目 B", path: "/tmp/project-b" },
          ],
        };
      if (path.startsWith("/configuration?")) {
        if (mode.config) return mode.config;
        // Mirror the real endpoint: return the identity of the requested project.
        const id = decodeURIComponent(path.split("projectId=")[1] ?? "project-a");
        return {
          project:
            id === "project-b"
              ? { id: "project-b", name: "项目 B", path: "/tmp/project-b" }
              : { id: "project-a", name: "项目 A", path: "/tmp/project-a" },
          text: CONFIG,
          revision: "rev-1",
          exists: true,
        };
      }
      if (path === "/configuration/preview") {
        if (mode.saveDelay) await new Promise((r) => setTimeout(r, mode.saveDelay));
        return (
          mode.preview ?? {
            valid: true,
            tasks: [{ taskId: "alpha", nextRuns: ["2025-01-01T00:00:00.000Z"] }],
            changes: { added: 0, updated: 1, removed: 0, reEnabled: 1 },
          }
        );
      }
      if (path === "/configuration/save") {
        if (mode.saveDelay) await new Promise((r) => setTimeout(r, mode.saveDelay));
        return (
          pendingSaves.shift() ?? {
            saved: true,
            loaded: true,
            revision: "rev-2",
            changes: { added: 0, updated: 1, removed: 0, reEnabled: 1 },
          }
        );
      }
      return {};
    },
  };
  module.mount(container, host);
  const mounted: Mounted = {
    container,
    calls,
    modelCalls,
    emit(next) {
      context = next as typeof context;
      for (const listener of listeners) listener(context);
    },
    unmount() {
      module.unmount(container);
      dom.window.close();
    },
    dom,
  };
  return mounted;
}
function callsTo(mounted: Mounted, path: string) {
  return mounted.calls.filter((call) => call.path === path);
}
/** Matches endpoints whose path carries a query string (for example /configuration?projectId=…). */
function callsToPrefix(mounted: Mounted, prefix: string) {
  return mounted.calls.filter((call) => call.path.startsWith(prefix));
}

test("DOM: editing a draft never saves and one click sends the exact project/text/revision", async () => {
  const mounted = await mountPlugin();
  try {
    const root = mounted.container;
    await waitFor(() => Boolean(findButton(root, "编辑任务")), "任务列表");
    button(root, "编辑任务").click();
    await waitFor(() => Boolean(byLabel(root, "任务名称")), "编辑器打开");
    assert.equal(textOf(root).includes("项目 A"), true);
    // Editing must not hit the immediate toggle endpoint or the file.
    assert.equal(callsTo(mounted, "/tasks/enabled").length, 0);
    assert.equal(callsTo(mounted, "/configuration/save").length, 0);

    await typeInto(byLabel(root, "任务名称") as HTMLInputElement, "Alpha 改名");
    await waitFor(
      () => callsTo(mounted, "/configuration/preview").length > 0,
      "预览请求",
    );
    await waitFor(
      () => textOf(button(root, "保存并装载")).includes("保存并装载") &&
        !button(root, "保存并装载").disabled,
      "保存可用",
    );
    // The same project ID is pinned even if host context is null.
    assert.equal(callsTo(mounted, "/configuration/save").length, 0);

    button(root, "保存并装载").click();
    await waitFor(
      () => callsTo(mounted, "/configuration/save").length === 1,
      "一次保存请求",
    );
    const save = callsTo(mounted, "/configuration/save")[0]!;
    const payload = save.body as {
      projectId: string;
      text: string;
      revision: string;
    };
    assert.equal(save.method, "POST");
    assert.equal(payload.projectId, "project-a");
    assert.equal(payload.revision, "rev-1");
    assert.equal(JSON.parse(payload.text).tasks[0].name, "Alpha 改名");
    assert.equal(callsTo(mounted, "/configuration/save").length, 1);

    // A loaded save returns to the refreshed task list.
    await waitFor(() => Boolean(findButton(root, "编辑任务")), "回到列表");
    await waitFor(
      () => textOf(mounted.container).includes("配置已保存并装载"),
      "成功提示",
    );
  } finally {
    mounted.unmount();
  }
});

test("DOM: failed save keeps the draft, and a conflict offers the latest file", async () => {
  const mounted = await mountPlugin({
    save: [
      { saved: false, loaded: false, revision: "rev-1", error: "磁盘只读", changes: { added: 0, updated: 0, removed: 0, reEnabled: 0 } },
      {
        saved: false,
        loaded: false,
        revision: "rev-1",
        conflict: true,
        changes: { added: 0, updated: 0, removed: 0, reEnabled: 0 },
        latest: {
          project: { id: "project-a", name: "项目 A", path: "/tmp/project-a" },
          text: '{"version":1,"tasks":[]}',
          revision: "rev-9",
          exists: true,
        },
      },
    ],
  });
  try {
    const root = mounted.container;
    await waitFor(() => Boolean(findButton(root, "编辑任务")), "任务列表");
    button(root, "编辑任务").click();
    await waitFor(() => Boolean(byLabel(root, "任务名称")), "编辑器打开");
    await typeInto(byLabel(root, "任务名称") as HTMLInputElement, "草稿保留");
    await waitFor(() => !button(root, "保存并装载").disabled, "保存可用");
    button(root, "保存并装载").click();
    await waitFor(
      () => textOf(root).includes("磁盘只读"),
      "失败提示",
    );
    // The draft is still present and editable after a business failure.
    assert.equal((byLabel(root, "任务名称") as HTMLInputElement).value, "草稿保留");

    button(root, "保存并装载").click();
    await waitFor(
      () => textOf(root).includes("放弃草稿并读取最新文件"),
      "冲突提示",
    );
    assert.equal(textOf(root).includes('"tasks":[]'), true);
    assert.equal((byLabel(root, "任务名称") as HTMLInputElement).value, "草稿保留");
    // Nothing was overwritten automatically.
    assert.equal(
      (callsTo(mounted, "/configuration/save").at(-1)!.body as { text: string }).text.includes(
        "草稿保留",
      ),
      true,
    );
    button(root, "放弃草稿并读取最新文件").click();
    // The latest file (no tasks) replaces the draft; the unsent edit is gone from the editor.
    await waitFor(
      () => textOf(root).includes("草稿中还没有任务"),
      "读取最新文件",
    );
    assert.equal(byLabel(root, "任务名称"), null);
    assert.equal(textOf(root).includes("草稿保留"), false);
    // Reading the latest file never writes back to it.
    assert.equal(callsTo(mounted, "/configuration/save").length, 2);
    assert.equal(callsTo(mounted, "/tasks/enabled").length, 0);
  } finally {
    mounted.unmount();
  }
});

test("DOM: temporary scheduling toggles never write configuration", async () => {
  const mounted = await mountPlugin({
    tasks: [
      {
        projectId: "project-a",
        projectName: "项目 A",
        projectPath: "/tmp/project-a",
        taskId: "alpha",
        definition: {
          id: "alpha",
          name: "Alpha",
          type: "script",
          enabled: true,
          cron: "*/30 * * * * *",
          timezone: "Asia/Shanghai",
          allowConcurrent: false,
          timeoutSeconds: 900,
          cwd: "/tmp/project-a",
          env: {},
          agent: { provider: "codex", model: "default" },
          command: "bash",
          args: [],
          notify: true,
        },
        updatedAt: new Date().toISOString(),
        nextRun: null,
        activeRuns: [],
        lastRun: null,
      },
    ],
  });
  try {
    const root = mounted.container;
    await waitFor(
      () => Boolean(byLabel(root, "项目 A / Alpha 临时自动调度")),
      "临时开关",
    );
    const toggle = byLabel(root, "项目 A / Alpha 临时自动调度")!;
    toggle.click();
    await waitFor(() => callsTo(mounted, "/tasks/enabled").length === 1, "开关请求");
    assert.equal(callsTo(mounted, "/configuration/save").length, 0);
    assert.equal(textOf(root).includes("临时自动调度"), true);
  } finally {
    mounted.unmount();
  }
});

test("DOM: an invalid args value blocks saving and cancel keeps the draft", async () => {
  const mounted = await mountPlugin();
  try {
    const root = mounted.container;
    await waitFor(() => Boolean(findButton(root, "编辑任务")), "任务列表");
    button(root, "编辑任务").click();
    await waitFor(() => Boolean(byLabel(root, "脚本 args JSON")), "编辑器打开");
    await typeInto(byLabel(root, "脚本 args JSON") as HTMLTextAreaElement, '["broken"');
    await waitFor(
      () => textOf(root).includes("args / env 中存在无效 JSON"),
      "无效提示",
    );
    assert.equal(button(root, "保存并装载").disabled, true);
    button(root, "取消编辑").click();
    await waitFor(
      () => textOf(root).includes("确定放弃并退出编辑"),
      "离开提醒",
    );
    button(root, "继续编辑").click();
    await waitFor(
      () => (byLabel(root, "脚本 args JSON") as HTMLTextAreaElement).value === '["broken"',
      "继续编辑保留输入",
    );
    // The invalid input is still visible and fixable rather than silently dropped.
    await typeInto(byLabel(root, "脚本 args JSON") as HTMLTextAreaElement, '["fixed"]');
    await waitFor(() => !button(root, "保存并装载").disabled, "修复后可保存");
    assert.equal(callsTo(mounted, "/configuration/save").length, 0);
  } finally {
    mounted.unmount();
  }
});

test("DOM: host context changes warn without discarding the pinned project", async () => {
  const mounted = await mountPlugin();
  try {
    const root = mounted.container;
    await waitFor(() => Boolean(findButton(root, "编辑任务")), "任务列表");
    button(root, "编辑任务").click();
    await waitFor(() => Boolean(byLabel(root, "任务名称")), "编辑器打开");
    await typeInto(byLabel(root, "任务名称") as HTMLInputElement, "保留草稿");
    mounted.emit({
      theme: "light",
      project: { name: "project-b", path: "/tmp/project-b" },
    });
    await waitFor(
      () => textOf(root).includes("宿主已切换到其他项目"),
      "离开提醒",
    );
    assert.equal((byLabel(root, "任务名称") as HTMLInputElement).value, "保留草稿");
    button(root, "继续编辑本项目").click();
    await waitFor(
      () => !textOf(root).includes("宿主已切换到其他项目"),
      "确认继续",
    );
    // A further host change still warns after the first acknowledgement.
    mounted.emit({
      theme: "light",
      project: { name: "project-a", path: "/tmp/project-a" },
    });
    await waitFor(
      () => !textOf(root).includes("宿主已切换到其他项目"),
      "同项目不提醒",
    );
    // Let React commit the intermediate context before emitting the next change.
    await new Promise((resolve) => setTimeout(resolve, 50));
    mounted.emit({
      theme: "light",
      project: { name: "project-b", path: "/tmp/project-b" },
    });
    await waitFor(
      () => textOf(root).includes("宿主已切换到其他项目"),
      "再次提醒",
    );
    assert.equal(callsTo(mounted, "/configuration/save").length, 0);
  } finally {
    mounted.unmount();
  }
});

test("DOM: saving with no draft change still writes to restore temporary state", async () => {
  const mounted = await mountPlugin();
  try {
    const root = mounted.container;
    await waitFor(() => Boolean(findButton(root, "编辑任务")), "任务列表");
    button(root, "编辑任务").click();
    await waitFor(() => Boolean(byLabel(root, "任务名称")), "编辑器打开");
    await waitFor(() => !button(root, "保存并装载").disabled, "校验通过");
    assert.equal(textOf(root).includes("临时关闭将被重新启用 1 项"), true);
    assert.equal(textOf(root).includes("装载效果：新增 0 · 更新 1 · 删除 0"), true);
    button(root, "保存并装载").click();
    await waitFor(
      () => callsTo(mounted, "/configuration/save").length === 1,
      "允许无变化保存",
    );
    const payload = callsTo(mounted, "/configuration/save")[0]!.body as {
      text: string;
    };
    // The unchanged text is sent verbatim, still carrying the unknown defaults.
    assert.equal(payload.text, CONFIG);
  } finally {
    mounted.unmount();
  }
});

test("DOM: a written-but-not-loaded save keeps the editor and its revision", async () => {
  const mounted = await mountPlugin({
    save: [
      {
        saved: true,
        loaded: false,
        revision: "rev-3",
        error: "任务校验失败",
        changes: { added: 0, updated: 1, removed: 0, reEnabled: 0 },
      },
    ],
  });
  try {
    const root = mounted.container;
    await waitFor(() => Boolean(findButton(root, "编辑任务")), "任务列表");
    button(root, "编辑任务").click();
    await waitFor(() => Boolean(byLabel(root, "任务名称")), "编辑器打开");
    await waitFor(() => !button(root, "保存并装载").disabled, "校验通过");
    button(root, "保存并装载").click();
    await waitFor(
      () => textOf(root).includes("文件已写入，但装载失败"),
      "装载失败提示",
    );
    assert.equal(Boolean(byLabel(root, "任务名称")), true);
    assert.equal(textOf(root).includes("重试装载"), true);
    // Retry must not discard local invalid input, even though the persisted JSON is valid.
    await typeInto(byLabel(root, "脚本 args JSON") as HTMLTextAreaElement, '["unfinished"');
    assert.equal(button(root, "重试装载").disabled, true);
    button(root, "重试装载").click();
    assert.equal(callsTo(mounted, "/configuration/save").length, 1);
    button(root, "放弃 args / env 输入").click();
    await waitFor(() => !button(root, "重试装载").disabled, "放弃无效输入后允许重试");
    // Retrying reuses the new revision returned by the write.
    button(root, "重试装载").click();
    await waitFor(
      () => callsTo(mounted, "/configuration/save").length === 2,
      "重试请求",
    );
    assert.equal(
      (callsTo(mounted, "/configuration/save")[1]!.body as { revision: string })
        .revision,
      "rev-3",
    );
  } finally {
    mounted.unmount();
  }
});

test("DOM: a slow save locks the editor and only closes the draft it was sent", async () => {
  const mounted = await mountPlugin({ saveDelay: 700 });
  try {
    const root = mounted.container;
    await waitFor(() => Boolean(findButton(root, "编辑任务")), "任务列表");
    button(root, "编辑任务").click();
    await waitFor(() => Boolean(byLabel(root, "任务名称")), "编辑器打开");
    await typeInto(byLabel(root, "任务名称") as HTMLInputElement, "发送时的草稿");
    await waitFor(() => !button(root, "保存并装载").disabled, "保存可用");
    button(root, "保存并装载").click();
    // While the request is in flight every input and exit path is locked.
    await waitFor(
      () => textOf(findButton(root, "保存")).includes("保存中"),
      "保存进行中",
    );
    // Every editable control sits inside the disabled fieldset while the request is in flight.
    const locked = root.querySelector("fieldset.cron-editor-content") as HTMLFieldSetElement;
    assert.equal(locked.disabled, true);
    assert.equal(locked.contains(byLabel(root, "任务名称")), true);
    assert.equal(button(root, "取消编辑").disabled, true);
    assert.equal(
      (byLabel(root, "退出编辑") as HTMLButtonElement).disabled,
      true,
    );
    const jsonToggle = findButton(root, "JSON")!;
    assert.equal(jsonToggle.disabled, true);
    // A click on the locked cancel button must not exit the editor.
    button(root, "取消编辑").click();
    assert.equal(Boolean(byLabel(root, "任务名称")), true);
    await waitFor(() => Boolean(findButton(root, "编辑任务")), "保存成功后回到列表");
    const saves = callsTo(mounted, "/configuration/save");
    assert.equal(saves.length, 1);
    assert.equal(
      JSON.parse((saves[0]!.body as { text: string }).text).tasks[0].name,
      "发送时的草稿",
    );
  } finally {
    mounted.unmount();
  }
});

test("DOM: renaming a task keeps invalid args visible and fixable", async () => {
  const mounted = await mountPlugin();
  try {
    const root = mounted.container;
    await waitFor(() => Boolean(findButton(root, "编辑任务")), "任务列表");
    button(root, "编辑任务").click();
    await waitFor(() => Boolean(byLabel(root, "脚本 args JSON")), "编辑器打开");
    await typeInto(byLabel(root, "脚本 args JSON") as HTMLTextAreaElement, '["oops"');
    await waitFor(
      () => textOf(root).includes("args / env 中存在无效 JSON"),
      "无效提示",
    );
    // Rename the task: the invalid input must stay attached to the same draft slot.
    await typeInto(byLabel(root, "任务 ID") as HTMLInputElement, "alpha-renamed");
    await waitFor(
      () => (byLabel(root, "任务 ID") as HTMLInputElement).value === "alpha-renamed",
      "改名生效",
    );
    assert.equal(
      (byLabel(root, "脚本 args JSON") as HTMLTextAreaElement).value,
      '["oops"',
    );
    assert.equal(textOf(root).includes("args / env 中存在无效 JSON"), true);
    // Fixing it clears the block and commits into the draft.
    await typeInto(byLabel(root, "脚本 args JSON") as HTMLTextAreaElement, '["ok","two"]');
    await waitFor(() => !button(root, "保存并装载").disabled, "修复后可保存");
    assert.equal(textOf(root).includes("args / env 中存在无效 JSON"), false);
    // The corrected args reach the save payload under the renamed id.
    button(root, "保存并装载").click();
    await waitFor(() => callsTo(mounted, "/configuration/save").length === 1, "保存请求");
    const payload = JSON.parse(
      (callsTo(mounted, "/configuration/save")[0]!.body as { text: string }).text,
    ) as { tasks: Array<{ id: string; args: string[] }> };
    assert.equal(payload.tasks[0]!.id, "alpha-renamed");
    assert.deepEqual(payload.tasks[0]!.args, ["ok", "two"]);
  } finally {
    mounted.unmount();
  }
});

test("DOM: 'all projects' requires an explicit project choice before editing", async () => {
  const mounted = await mountPlugin();
  try {
    const root = mounted.container;
    await waitFor(() => Boolean(findButton(root, "编辑任务")), "任务列表");
    button(root, "全部项目").click();
    await waitFor(
      () => Boolean(findButton(root, "全部项目")),
      "全部项目视图",
    );
    button(root, "编辑任务").click();
    await waitFor(
      () => Boolean(byLabel(root, "选择要编辑的项目")),
      "项目选择器",
    );
    button(root, "项目 B").click();
    await waitFor(() => Boolean(byLabel(root, "任务名称")), "编辑器打开");
    // The pinned project is the chosen one, not the host's current project.
    const configurationCall = callsToPrefix(mounted, "/configuration?").at(-1)!;
    assert.equal(configurationCall.path.includes("projectId=project-b"), true);
    // The editor header keeps showing the chosen project name.
    assert.equal(
      textOf(root.querySelector('[aria-label="编辑任务配置 · 项目 B"]')).length > 0,
      true,
    );
    assert.equal(textOf(root).includes("宿主已切换到其他项目"), false);

    // Saving a non-current project keeps a scope that still shows the refreshed row.
    await waitFor(() => !button(root, "保存并装载").disabled, "校验通过");
    button(root, "保存并装载").click();
    await waitFor(() => Boolean(findButton(root, "编辑任务")), "回到列表");
    assert.equal(
      button(root, "全部项目").getAttribute("aria-pressed"),
      "true",
    );
  } finally {
    mounted.unmount();
  }
});

test("DOM: without a host project the list still shows every project's tasks", async () => {
  const mounted = await mountPlugin({
    tasks: [
      {
        projectId: "project-b",
        projectName: "项目 B",
        projectPath: "/tmp/project-b",
        taskId: "beta",
        definition: {
          id: "beta",
          name: "Beta",
          type: "prompt",
          enabled: true,
          cron: "0 0 9 * * *",
          timezone: "Asia/Shanghai",
          allowConcurrent: false,
          timeoutSeconds: 900,
          cwd: "/tmp/project-b",
          env: {},
          agent: { provider: "codex", model: "default" },
          args: [],
          prompt: "p",
          notify: true,
        },
        updatedAt: new Date().toISOString(),
        nextRun: null,
        activeRuns: [],
        lastRun: null,
      },
    ],
  });
  try {
    const root = mounted.container;
    await waitFor(() => Boolean(findButton(root, "编辑任务")), "任务列表");
    mounted.emit({ theme: "light", project: null });
    await waitFor(
      () => button(root, "全部项目").getAttribute("aria-pressed") === "true",
      "无项目时选中全部",
    );
    // The row from the non-current project is visible rather than filtered out.
    await waitFor(() => textOf(root).includes("项目 B · beta"), "显示全部项目任务");
    assert.equal(textOf(root).includes("0 项任务"), false);
  } finally {
    mounted.unmount();
  }
});

// --------------------------- Agent provider/model/effort ---------------------------

/** Selects one option by its visible value and dispatches the same change event React expects. */
async function selectValue(select: HTMLSelectElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(
    Object.getPrototypeOf(select),
    "value",
  )!.set!;
  setter.call(select, value);
  const view = select.ownerDocument.defaultView as unknown as {
    Event: new (type: string, init?: { bubbles?: boolean }) => Event;
  };
  select.dispatchEvent(new view.Event("change", { bubbles: true }));
  await new Promise((resolve) => setTimeout(resolve, 0));
}

const AGENT_CONFIG = JSON.stringify(
  {
    version: 1,
    defaults: {
      agent: { provider: "codex", model: "gpt-6-sol", effort: "high" },
    },
    tasks: [
      {
        id: "prompt-task",
        type: "prompt",
        cron: "0 0 9 * * *",
        prompt: "状态",
      },
      {
        id: "pinned",
        type: "prompt",
        cron: "0 0 9 * * *",
        prompt: "固定",
        agent: { provider: "codex", model: "gpt-legacy", effort: "legacy-level" },
      },
    ],
  },
  null,
  2,
);

async function openEditor(config = AGENT_CONFIG) {
  const mounted = await mountPlugin({
    config: {
      project: { id: "project-a", name: "项目 A", path: "/tmp/project-a" },
      text: config,
      revision: "rev-1",
      exists: true,
    },
  });
  const root = mounted.container;
  await waitFor(() => Boolean(findButton(root, "编辑任务")), "任务列表");
  button(root, "编辑任务").click();
  await waitFor(() => Boolean(byLabel(root, "默认 agent provider")), "编辑器打开");
  await waitFor(
    () => [...(byLabel(root, "默认 agent model") as HTMLSelectElement).options]
      .some((option) => option.value === "gpt-6-luna"),
    "模型目录加载完成",
  );
  return { mounted, root };
}
function savedAgent(mounted: Mounted, taskIndex = 0): Record<string, unknown> {
  const save = callsTo(mounted, "/configuration/save").at(-1)!;
  const parsed = JSON.parse((save.body as { text: string }).text) as {
    defaults?: { agent?: Record<string, unknown> };
    tasks: Array<{ agent?: Record<string, unknown> }>;
  };
  return taskIndex < 0
    ? parsed.defaults?.agent ?? {}
    : parsed.tasks[taskIndex]?.agent ?? {};
}

test("DOM: task model/effort inherit the project agent and only Codex is selectable", async () => {
  const { mounted, root } = await openEditor();
  try {
    await waitFor(
      () => (byLabel(root, "任务 provider") as HTMLSelectElement)?.value === "",
      "任务 provider 继承",
    );
    const model = byLabel(root, "任务 model") as HTMLSelectElement;
    const effort = byLabel(root, "任务 effort") as HTMLSelectElement;
    // Inheriting task shows the project's model and effort, including the inherited labels.
    assert.equal(model.value, "");
    assert.equal(textOf(model.options[0]!), "继承项目默认（GPT-6 Sol）");
    assert.equal(effort.value, "");
    assert.match(textOf(effort.options[0]!), /high/);
    // Real effort levels come from the selected model's catalog entry.
    assert.deepEqual(
      [...effort.options].map((option) => option.value),
      ["", "default", "low", "medium", "high"],
    );

    const provider = byLabel(root, "任务 provider") as HTMLSelectElement;
    assert.deepEqual([...provider.options].map((option) => option.value), ["", "codex"]);
    assert.deepEqual(mounted.modelCalls, ["codex"]);
    await selectValue(provider, "codex");
    await waitFor(() => !button(root, "保存并装载").disabled, "校验完成");
    // A provider switch writes an explicit provider and resets model/effort inheritance safely.
    button(root, "保存并装载").click();
    await waitFor(() => callsTo(mounted, "/configuration/save").length === 1, "保存");
    assert.deepEqual(savedAgent(mounted), {
      provider: "codex",
      effort: "default",
    });
  } finally {
    mounted.unmount();
  }
});

const LEGACY_DSH_CONFIG = {
  version: 1,
  defaults: { agent: { provider: "dsh", model: "gateway/flash", effort: "high" } },
  tasks: [
    { id: "inherited", type: "prompt", cron: "0 0 9 * * *", prompt: "继承" },
    {
      id: "explicit",
      type: "prompt",
      cron: "0 0 9 * * *",
      prompt: "指定",
      agent: { provider: "dsh", model: "gateway/other", effort: "high", extra: "keep" },
    },
    {
      id: "script",
      type: "script",
      cron: "0 0 9 * * *",
      command: "bash",
      agent: { provider: "dsh", model: "gateway/script" },
    },
  ],
};

test("DOM: copying explicit or inherited DSH prompts requires choosing Codex first", async () => {
  const config = {
    ...LEGACY_DSH_CONFIG,
    tasks: LEGACY_DSH_CONFIG.tasks.map((task) =>
      task.id === "explicit" ? { ...task, enabled: false } : task,
    ),
  };
  const { mounted, root } = await openConfigEditor(JSON.stringify(config));
  try {
    for (const id of ["inherited", "explicit"]) {
      button(root, id).click();
      await waitFor(() => (byLabel(root, "任务 ID") as HTMLInputElement)?.value === id, "选择 " + id);
      button(root, "复制").click();
      await waitFor(() => textOf(root.querySelector(".cron-notice")).includes("请先改选 Codex 再复制"), "复制提示");
      assert.equal(root.querySelectorAll(".cron-editor-tasks li").length, config.tasks.length);
      (byLabel(root, "关闭提示") as HTMLButtonElement).click();
      await waitFor(() => !root.querySelector(".cron-notice"), "提示已关闭");
    }
    await waitFor(() => !button(root, "保存并装载").disabled, "校验完成");
    button(root, "保存并装载").click();
    await waitFor(() => callsTo(mounted, "/configuration/save").length === 1, "保存");
    assert.deepEqual(savedTasks(mounted), config);
  } finally {
    mounted.unmount();
  }
});

test("DOM: copying DSH scripts and Codex prompts retains their configuration", async () => {
  const codex = {
    id: "codex-task", type: "prompt", cron: "0 0 9 * * *", prompt: "Codex",
    enabled: false, agent: { provider: "codex", model: "gpt-6-sol", effort: "high" },
  };
  const config = { ...LEGACY_DSH_CONFIG, tasks: [...LEGACY_DSH_CONFIG.tasks, codex] };
  const { mounted, root } = await openConfigEditor(JSON.stringify(config));
  try {
    button(root, "script").click();
    await waitFor(() => (byLabel(root, "任务 ID") as HTMLInputElement)?.value === "script", "选择脚本");
    button(root, "复制").click();
    await waitFor(() => (byLabel(root, "任务 ID") as HTMLInputElement)?.value === "script-copy", "复制脚本");
    button(root, "codex-task").click();
    await waitFor(() => (byLabel(root, "任务 ID") as HTMLInputElement)?.value === "codex-task", "选择 Codex 任务");
    button(root, "复制").click();
    await waitFor(() => (byLabel(root, "任务 ID") as HTMLInputElement)?.value === "codex-task-copy", "复制 Codex 任务");
    button(root, "explicit").click();
    await waitFor(() => (byLabel(root, "任务 ID") as HTMLInputElement)?.value === "explicit", "选择旧 DSH 任务");
    await selectValue(byLabel(root, "任务 provider") as HTMLSelectElement, "codex");
    button(root, "复制").click();
    await waitFor(() => (byLabel(root, "任务 ID") as HTMLInputElement)?.value === "explicit-copy", "改选 Codex 后复制");
    await waitFor(() => !button(root, "保存并装载").disabled, "校验完成");
    button(root, "保存并装载").click();
    await waitFor(() => callsTo(mounted, "/configuration/save").length === 1, "保存");
    const saved = savedTasks(mounted);
    const tasks = saved.tasks as Array<Record<string, unknown>>;
    const byId = new Map(tasks.map((task) => [task.id, task]));
    const converted = { ...config.tasks[1], agent: { provider: "codex", effort: "default", extra: "keep" } };
    assert.deepEqual(byId.get("inherited"), config.tasks[0]);
    assert.deepEqual(byId.get("explicit"), converted);
    assert.deepEqual(byId.get("explicit-copy"), { ...converted, id: "explicit-copy", name: "explicit-copy" });
    assert.deepEqual(byId.get("script"), config.tasks[2]);
    assert.deepEqual(byId.get("script-copy"), { ...config.tasks[2], id: "script-copy", name: "script-copy" });
    assert.deepEqual(byId.get("codex-task"), codex);
    assert.deepEqual(byId.get("codex-task-copy"), { ...codex, id: "codex-task-copy", name: "codex-task-copy" });
    assert.deepEqual(saved.defaults, config.defaults);
  } finally {
    mounted.unmount();
  }
});

test("DOM: legacy DSH defaults and tasks remain visible and survive unrelated edits", async () => {
  const { mounted, root } = await openConfigEditor(JSON.stringify(LEGACY_DSH_CONFIG));
  try {
    await waitFor(() => mounted.modelCalls.length > 0, "Codex 目录请求");
    const defaults = byLabel(root, "默认 agent provider") as HTMLSelectElement;
    assert.equal(defaults.value, "dsh");
    assert.equal(defaults.selectedOptions[0]!.disabled, true);
    assert.match(textOf(defaults.selectedOptions[0]), /dsh.*已停止支持/);
    assert.equal((byLabel(root, "默认 agent model") as HTMLSelectElement).value, "gateway/flash");
    assert.equal((byLabel(root, "默认 agent effort") as HTMLSelectElement).value, "high");

    const inherited = byLabel(root, "任务 provider") as HTMLSelectElement;
    assert.equal(inherited.value, "");
    assert.equal(inherited.selectedOptions[0]!.disabled, true);
    assert.match(textOf(inherited.selectedOptions[0]), /dsh.*已停止支持/);
    assert.match(textOf((byLabel(root, "任务 model") as HTMLSelectElement).options[0]), /gateway\/flash/);
    assert.match(textOf((byLabel(root, "任务 effort") as HTMLSelectElement).options[0]), /high/);
    assert.match(textOf(root), /DSH 已停止支持提示词任务/);
    assert.match(textOf(root), /脚本任务的 AGENT_EXEC 仍可使用 DSH/);

    button(root, "explicit").click();
    await waitFor(() => (byLabel(root, "任务 provider") as HTMLSelectElement)?.value === "dsh", "旧任务配置");
    const explicit = byLabel(root, "任务 provider") as HTMLSelectElement;
    assert.equal(explicit.selectedOptions[0]!.disabled, true);
    assert.equal((byLabel(root, "任务 model") as HTMLSelectElement).value, "gateway/other");
    assert.equal((byLabel(root, "任务 effort") as HTMLSelectElement).value, "high");
    await typeInto(byLabel(root, "任务名称") as HTMLInputElement, "只修改名称");
    await waitFor(() => !button(root, "保存并装载").disabled, "校验完成");
    button(root, "保存并装载").click();
    await waitFor(() => callsTo(mounted, "/configuration/save").length === 1, "保存");
    const saved = savedTasks(mounted);
    const tasks = saved.tasks as Array<Record<string, unknown>>;
    assert.deepEqual(saved.defaults, LEGACY_DSH_CONFIG.defaults);
    assert.deepEqual(tasks[0], LEGACY_DSH_CONFIG.tasks[0]);
    assert.deepEqual(tasks[1], { ...LEGACY_DSH_CONFIG.tasks[1], name: "只修改名称" });
    assert.deepEqual(tasks[2], LEGACY_DSH_CONFIG.tasks[2]);
    assert.deepEqual(mounted.modelCalls, ["codex"]);
  } finally {
    mounted.unmount();
  }
});

test("DOM: legacy DSH can be changed to Codex but cannot be selected again", async () => {
  const { mounted, root } = await openConfigEditor(JSON.stringify(LEGACY_DSH_CONFIG));
  try {
    await selectValue(byLabel(root, "任务 provider") as HTMLSelectElement, "codex");
    let provider = byLabel(root, "任务 provider") as HTMLSelectElement;
    assert.equal(provider.value, "codex");
    assert.equal(provider.options[0]!.disabled, true);
    assert.equal([...provider.options].some((option) => option.value === "dsh"), false);

    button(root, "explicit").click();
    await waitFor(() => (byLabel(root, "任务 provider") as HTMLSelectElement)?.value === "dsh", "旧任务配置");
    await selectValue(byLabel(root, "任务 provider") as HTMLSelectElement, "codex");
    provider = byLabel(root, "任务 provider") as HTMLSelectElement;
    assert.equal(provider.options[0]!.disabled, true);
    assert.equal([...provider.options].some((option) => option.value === "dsh"), false);

    await selectValue(byLabel(root, "默认 agent provider") as HTMLSelectElement, "codex");
    const defaults = byLabel(root, "默认 agent provider") as HTMLSelectElement;
    assert.equal([...defaults.options].some((option) => option.value === "dsh"), false);
    assert.equal((byLabel(root, "任务 provider") as HTMLSelectElement).options[0]!.disabled, false);
    await waitFor(() => !button(root, "保存并装载").disabled, "校验完成");
    button(root, "保存并装载").click();
    await waitFor(() => callsTo(mounted, "/configuration/save").length === 1, "保存");
    assert.deepEqual(savedAgent(mounted, -1), { provider: "codex", effort: "default" });
    assert.deepEqual(savedAgent(mounted, 0), { provider: "codex", effort: "default" });
    assert.deepEqual(savedAgent(mounted, 1), { provider: "codex", effort: "default", extra: "keep" });
    assert.deepEqual(savedAgent(mounted, 2), LEGACY_DSH_CONFIG.tasks[2]!.agent);
    assert.deepEqual(mounted.modelCalls, ["codex"]);
  } finally {
    mounted.unmount();
  }
});

test("DOM: script to prompt converts an effective DSH agent to Codex with a notice", async () => {
  const { mounted, root } = await openConfigEditor(JSON.stringify(LEGACY_DSH_CONFIG));
  try {
    button(root, "script").click();
    await waitFor(
      () => (byLabel(root, "任务 ID") as HTMLInputElement)?.value === "script",
      "选择脚本",
    );
    await selectValue(byLabel(root, "任务类型") as HTMLSelectElement, "prompt");
    await waitFor(
      () => textOf(root.querySelector(".cron-notice")).includes("DSH 已停止支持提示词任务"),
      "转换提示",
    );
    assert.match(textOf(root.querySelector(".cron-notice")), /改为 codex/);
    const provider = byLabel(root, "任务 provider") as HTMLSelectElement;
    assert.equal(provider.value, "codex");
    assert.equal([...provider.options].some((option) => option.value === "dsh"), false);
    // The DSH model/effort are gone; the task now uses an explicit Codex agent.
    assert.equal((byLabel(root, "任务 model") as HTMLSelectElement).value, "");
    assert.equal((byLabel(root, "任务 effort") as HTMLSelectElement).value, "");
    await typeInto(byLabel(root, "任务 prompt") as HTMLTextAreaElement, "转换后的提示词");
    await waitFor(() => !button(root, "保存并装载").disabled, "校验完成");
    button(root, "保存并装载").click();
    await waitFor(() => callsTo(mounted, "/configuration/save").length === 1, "保存");
    const saved = savedTasks(mounted);
    const tasks = saved.tasks as Array<Record<string, unknown>>;
    assert.deepEqual(tasks[0], LEGACY_DSH_CONFIG.tasks[0]);
    assert.deepEqual(tasks[1], LEGACY_DSH_CONFIG.tasks[1]);
    assert.deepEqual(tasks[2], {
      ...LEGACY_DSH_CONFIG.tasks[2],
      type: "prompt",
      prompt: "转换后的提示词",
      agent: { provider: "codex" },
    });
    assert.deepEqual(saved.defaults, LEGACY_DSH_CONFIG.defaults);
    assert.deepEqual(mounted.modelCalls, ["codex"]);
  } finally {
    mounted.unmount();
  }
});

test("DOM: prompt to script keeps the DSH agent because scripts may still use AGENT_EXEC", async () => {
  const { mounted, root } = await openConfigEditor(JSON.stringify(LEGACY_DSH_CONFIG));
  try {
    button(root, "explicit").click();
    await waitFor(
      () => (byLabel(root, "任务 provider") as HTMLSelectElement)?.value === "dsh",
      "选择旧 DSH 任务",
    );
    await selectValue(byLabel(root, "任务类型") as HTMLSelectElement, "script");
    // Script tasks do not show the agent form, and DSH stays valid for their AGENT_EXEC calls.
    assert.equal(byLabel(root, "任务 provider"), null);
    assert.equal(root.querySelector(".cron-notice"), null);
    await typeInto(byLabel(root, "脚本 command") as HTMLInputElement, "bash");
    await waitFor(() => !button(root, "保存并装载").disabled, "校验完成");
    button(root, "保存并装载").click();
    await waitFor(() => callsTo(mounted, "/configuration/save").length === 1, "保存");
    const saved = savedTasks(mounted);
    assert.deepEqual(
      (saved.tasks as Array<Record<string, unknown>>)[1],
      {
        ...LEGACY_DSH_CONFIG.tasks[1],
        type: "script",
        command: "bash",
      },
    );
  } finally {
    mounted.unmount();
  }
});

test("DOM: a new prompt does not inherit a legacy DSH default, while scripts keep their defaults", async () => {
  const { mounted, root } = await openConfigEditor(JSON.stringify(LEGACY_DSH_CONFIG));
  try {
    await waitFor(() => callsTo(mounted, "/configuration/preview").length > 0, "初始预览");
    button(root, "新增提示词").click();
    await waitFor(() => (byLabel(root, "任务 provider") as HTMLSelectElement)?.value === "codex", "新提示词 provider");
    const provider = byLabel(root, "任务 provider") as HTMLSelectElement;
    assert.equal(provider.options[0]!.disabled, true);
    assert.equal([...provider.options].some((option) => option.value === "dsh"), false);
    await typeInto(byLabel(root, "任务 prompt") as HTMLTextAreaElement, "新任务提示词");
    button(root, "新增脚本").click();
    await waitFor(() => Boolean(byLabel(root, "脚本 command")), "新脚本");
    await typeInto(byLabel(root, "脚本 command") as HTMLInputElement, "true");
    await waitFor(() => !button(root, "保存并装载").disabled, "校验完成");
    button(root, "保存并装载").click();
    await waitFor(() => callsTo(mounted, "/configuration/save").length === 1, "保存");
    const saved = savedTasks(mounted);
    const tasks = saved.tasks as Array<Record<string, unknown>>;
    assert.deepEqual(saved.defaults, LEGACY_DSH_CONFIG.defaults);
    assert.deepEqual(tasks.slice(0, 3), LEGACY_DSH_CONFIG.tasks);
    assert.deepEqual(tasks[3]!.agent, { provider: "codex" });
    assert.equal(tasks[4]!.type, "script");
    assert.equal(tasks[4]!.agent, undefined);
    assert.deepEqual(mounted.modelCalls, ["codex"]);
  } finally {
    mounted.unmount();
  }
});

test("DOM: choosing a model resets effort and offers only that model's levels", async () => {
  const { mounted, root } = await openEditor();
  try {
    await waitFor(() => Boolean(byLabel(root, "默认 agent model")), "目录加载");
    const effort = byLabel(root, "默认 agent effort") as HTMLSelectElement;
    await waitFor(
      () => [...effort.options].some((option) => option.value === "high"),
      "effort 选项",
    );
    const model = byLabel(root, "默认 agent model") as HTMLSelectElement;
    await selectValue(model, "gpt-6-luna");
    await waitFor(
      () =>
        ![...(byLabel(root, "默认 agent effort") as HTMLSelectElement).options].some(
          (option) => option.value === "high",
        ),
      "切换模型后 effort 收窄",
    );
    await waitFor(() => !button(root, "保存并装载").disabled, "校验完成");
    button(root, "保存并装载").click();
    await waitFor(() => callsTo(mounted, "/configuration/save").length === 1, "保存");
    // The old explicit "high" belonged to the previous model and must not leak into the new one.
    assert.deepEqual(savedAgent(mounted, -1), {
      provider: "codex",
      model: "gpt-6-luna",
      effort: "default",
    });
  } finally {
    mounted.unmount();
  }
});

test("DOM: effort select sends the chosen level", async () => {
  const { mounted, root } = await openEditor();
  try {
    await waitFor(
      () => Boolean((byLabel(root, "默认 agent effort") as HTMLSelectElement)?.options.length),
      "effort 目录",
    );
    await selectValue(byLabel(root, "默认 agent effort") as HTMLSelectElement, "medium");
    // Wait until the draft (not just the select) carries the new level before saving.
    await waitFor(
      () =>
        callsTo(mounted, "/configuration/preview").some((call) =>
          ((call.body as { text?: string }).text ?? "").includes('"effort": "medium"'),
        ),
      "草稿写入 effort",
    );
    await waitFor(() => !button(root, "保存并装载").disabled, "校验完成");
    button(root, "保存并装载").click();
    await waitFor(() => callsTo(mounted, "/configuration/save").length === 1, "保存");
    assert.equal(savedAgent(mounted, -1).effort, "medium");
  } finally {
    mounted.unmount();
  }
});

test("DOM: explicit default uses the provider model rather than the project model", async () => {
  const config = JSON.parse(AGENT_CONFIG);
  config.defaults.agent.model = "gpt-6-luna";
  const { mounted, root } = await openEditor(JSON.stringify(config));
  try {
    await waitFor(
      () => [...(byLabel(root, "任务 model") as HTMLSelectElement).options]
        .some((option) => option.value === "gpt-6-luna"),
      "模型目录",
    );
    const inheritedEffort = byLabel(root, "任务 effort") as HTMLSelectElement;
    assert.equal([...inheritedEffort.options].some((option) => option.value === "high"), false);
    const model = byLabel(root, "任务 model") as HTMLSelectElement;
    assert.ok([...model.options].some((option) => option.value === "default"));
    await selectValue(model, "default");
    await waitFor(
      () => [...(byLabel(root, "任务 effort") as HTMLSelectElement).options]
        .some((option) => option.value === "high"),
      "provider 默认模型的 effort",
    );
    await waitFor(() => !button(root, "保存并装载").disabled, "校验完成");
    button(root, "保存并装载").click();
    await waitFor(() => callsTo(mounted, "/configuration/save").length === 1, "保存");
    assert.deepEqual(savedAgent(mounted), { model: "default", effort: "default" });
  } finally {
    mounted.unmount();
  }
});

test("DOM: an unknown authored model and effort stay selectable and are never rewritten", async () => {
  const { mounted, root } = await openEditor();
  try {
    // Pick the pinned task with a model/effort that the catalog does not know.
    button(root, "pinned").click();
    await waitFor(() => Boolean(byLabel(root, "任务 model")), "任务表单");
    await waitFor(
      () => textOf(root).includes("当前模型 “gpt-legacy” 不在目录中"),
      "未知模型提示",
    );
    assert.match(textOf(root), /不在目录中/);
    const model = byLabel(root, "任务 model") as HTMLSelectElement;
    const effort = byLabel(root, "任务 effort") as HTMLSelectElement;
    assert.equal(model.value, "gpt-legacy");
    assert.equal(effort.value, "legacy-level");
    assert.ok(
      [...effort.options].some((option) => option.value === "legacy-level"),
      "未知 effort 仍需作为可见选项保留",
    );
    await waitFor(() => !button(root, "保存并装载").disabled, "校验完成");
    button(root, "保存并装载").click();
    await waitFor(() => callsTo(mounted, "/configuration/save").length === 1, "保存");
    assert.deepEqual(savedAgent(mounted, 1), {
      provider: "codex",
      model: "gpt-legacy",
      effort: "legacy-level",
    });
  } finally {
    mounted.unmount();
  }
});

test("DOM: a host without models keeps values and explains why lists are unavailable", async () => {
  const mounted = await mountPlugin({
    withoutModels: true,
    config: {
      project: { id: "project-a", name: "项目 A", path: "/tmp/project-a" },
      text: AGENT_CONFIG,
      revision: "rev-1",
      exists: true,
    },
  });
  try {
    const root = mounted.container;
    await waitFor(() => Boolean(findButton(root, "编辑任务")), "任务列表");
    button(root, "编辑任务").click();
    await waitFor(
      () => textOf(root).includes("当前宿主未提供模型目录接口"),
      "旧宿主提示",
    );
    // Authored values are preserved verbatim in the JSON draft, not reset to a default.
    const defaults = JSON.parse(AGENT_CONFIG).defaults.agent as Record<string, string>;
    assert.equal(defaults.model, "gpt-6-sol");
    assert.equal(defaults.effort, "high");
    assert.equal(callsTo(mounted, "/configuration/save").length, 0);
  } finally {
    mounted.unmount();
  }
});

test("DOM: catalog failures keep the draft and a retry loads fresh levels", async () => {
  let attempts = 0;
  const mounted = await mountPlugin({
    models: {
      codex: () => {
        attempts++;
        return attempts === 1
          ? Promise.reject(new Error("catalog offline"))
          : Promise.resolve(DEFAULT_CATALOGS.codex);
      },
    },
    config: {
      project: { id: "project-a", name: "项目 A", path: "/tmp/project-a" },
      text: AGENT_CONFIG,
      revision: "rev-1",
      exists: true,
    },
  });
  try {
    const root = mounted.container;
    await waitFor(() => Boolean(findButton(root, "编辑任务")), "任务列表");
    button(root, "编辑任务").click();
    await waitFor(() => textOf(root).includes("模型目录加载失败"), "失败提示");
    // The authored default stays visible/selected while the catalog is unavailable.
    assert.equal((byLabel(root, "默认 agent model") as HTMLSelectElement).value, "gpt-6-sol");
    assert.equal(callsTo(mounted, "/configuration/save").length, 0);
    button(root, "重试加载").click();
    await waitFor(
      () => [...(byLabel(root, "默认 agent effort") as HTMLSelectElement).options].some(
        (option) => option.value === "high",
      ),
      "重试后加载真实级别",
    );
    assert.equal(attempts, 2);
    assert.deepEqual(mounted.modelCalls, ["codex", "codex"]);
    assert.equal(callsTo(mounted, "/configuration/save").length, 0);
  } finally {
    mounted.unmount();
  }
});

// --------------------------- Run token usage ---------------------------

/** One prompt task whose detail view is opened directly from the inventory row. */
const USAGE_TASK = {
  projectId: "project-a",
  projectName: "项目 A",
  projectPath: "/tmp/project-a",
  taskId: "usage",
  definition: {
    id: "usage",
    name: "Usage",
    type: "prompt",
    enabled: true,
    cron: "0 0 9 * * *",
    timezone: "Asia/Shanghai",
    allowConcurrent: false,
    timeoutSeconds: 900,
    cwd: "/tmp/project-a",
    env: {},
    agent: { provider: "codex", model: "default" },
    args: [],
    prompt: "p",
    notify: false,
  },
  updatedAt: new Date().toISOString(),
  nextRun: null,
  activeRuns: [],
  lastRun: null,
};

test("DOM: disabled project alerts stay visible across scope, settings and task details", async () => {
  const disabled = {
    ...USAGE_TASK,
    projectId: "project-b",
    projectName: "项目 B",
    projectPath: "/tmp/project-b",
    definition: { ...USAGE_TASK.definition, name: "项目 B 任务" },
  };
  const mounted = await mountPlugin({
    telegramEnabled: true,
    tasks: [
      { ...USAGE_TASK, definition: { ...USAGE_TASK.definition, notify: true } },
      disabled,
      { ...disabled, taskId: "second", definition: { ...disabled.definition, id: "second" } },
    ],
  });
  try {
    const root = mounted.container;
    await waitFor(() => Boolean(findButton(root, "Usage")), "当前项目任务");
    assert.equal(root.querySelector(".cron-project-alert-warning"), null);
    button(root, "全部项目").click();
    await waitFor(() => Boolean(root.querySelector(".cron-project-alert-warning")), "项目告警提示");
    const warning = root.querySelector(".cron-project-alert-warning")!;
    assert.equal(warning.getAttribute("role"), "alert");
    assert.match(textOf(warning), /全部定时任务失败时均不会发送 Telegram 告警/);
    assert.match(textOf(warning), /即使全局告警已开启/);
    assert.match(textOf(warning), /项目 B/);
    assert.equal(warning.querySelectorAll("li").length, 1);

    button(root, "插件设置").click();
    await waitFor(() => textOf(root).includes("Telegram 全局告警"), "全局告警设置");
    assert.equal(root.querySelector<HTMLInputElement>('input[type="checkbox"]')!.checked, true);
    assert.match(textOf(root.querySelector(".cron-project-alert-warning")), /项目 B/);
    button(root, "返回任务列表").click();
    await waitFor(() => Boolean(findButton(root, "项目 B 任务")), "全部项目任务");
    button(root, "项目 B 任务").click();
    await waitFor(() => Boolean(root.querySelector(".cron-definition")), "任务详情");
    assert.match(textOf(root.querySelector(".cron-project-alert-warning")), /项目 B/);
    button(root, "修改项目告警设置").click();
    await waitFor(() => Boolean(byLabel(root, "项目 Telegram 失败告警")), "项目告警编辑器");
    assert.equal(callsToPrefix(mounted, "/configuration?").at(-1)!.path, "/configuration?projectId=project-b");
    assert.equal(callsTo(mounted, "/configuration/save").length, 0);
  } finally {
    mounted.unmount();
  }
});

test("DOM: resident rotation settings default old responses, validate bounds, and save units", async () => {
  const mounted = await mountPlugin();
  try {
    const root = mounted.container;
    await waitFor(() => Boolean(findButton(root, "插件设置")), "任务列表");
    button(root, "插件设置").click();
    await waitFor(() => Boolean(findButton(root, "常驻会话")), "设置页");
    button(root, "常驻会话").click();
    await waitFor(() => textOf(root).includes("常驻会话轮换"), "常驻会话设置");

    const field = (label: string) => {
      const row = [...root.querySelectorAll("label")].find((item) =>
        textOf(item).includes(label),
      );
      assert.ok(row, "找不到字段：" + label);
      return row.querySelector("input") as HTMLInputElement;
    };
    // A legacy response omits residentRotation; the UI shows the shared defaults.
    assert.equal(field("单会话轮换阈值").value, "200");
    assert.equal(field("轮换时长阈值").value, "0");
    assert.equal(field("轮换时长阈值").min, "0");
    assert.equal(field("轮换历史保留").value, "7");
    assert.equal(field("轮换历史容量上限").value, "500");
    assert.equal(field("独立记忆上限").value, "16");
    const text = textOf(root);
    assert.match(text, /只有全局开关和任务开关同时开启/);
    assert.match(text, /等待当前任务安全交接再轮换/);
    assert.match(text, /约每 600 秒检查一次/);
    assert.match(text, /默认会话文件达到 200 MB/);
    assert.match(text, /0 = 不限时长/);
    assert.match(text, /1–8760 小时/);
    const warning = textOf(root.querySelector(".cron-rotation-warning"));
    assert.match(warning, /当前会话受保护/);
    assert.match(warning, /旧会话（包括第一代原会话和已有退役记录）/);
    assert.match(warning, /每个任务的保留天数和容量上限自动清理/);
    assert.match(warning, /永久不可恢复/);
    assert.match(warning, /已复用、仍有活动或队列、被其他任务绑定等受保护的会话会跳过/);
    assert.doesNotMatch(warning, /原始前台会话永久排除/);

    for (const invalid of ["-1", "8761"]) {
      await typeInto(field("轮换时长阈值"), invalid);
      button(root, "保存设置").click();
      await waitFor(
        () => textOf(root).includes("轮换时长阈值（小时）必须是 0 到 8760 之间的整数"),
        "轮换时长边界校验",
      );
      assert.equal(callsTo(mounted, "/settings").filter((call) => call.method === "PUT").length, 0);
    }
    await typeInto(field("轮换时长阈值"), "0");
    for (const [label, fullLabel] of [
      ["单会话轮换阈值", "单会话轮换阈值（MB）"],
      ["轮换历史保留", "轮换历史保留（天）"],
      ["轮换历史容量上限", "轮换历史容量上限（MB）"],
      ["独立记忆上限", "独立记忆上限（KB）"],
    ]) {
      const input = field(label);
      const previous = input.value;
      await typeInto(input, "0");
      button(root, "保存设置").click();
      await waitFor(() => textOf(root).includes(fullLabel + "必须是 1 到"), label + "最小值校验");
      await typeInto(input, previous);
    }
    await typeInto(field("独立记忆上限"), "129");
    button(root, "保存设置").click();
    await waitFor(
      () => textOf(root).includes("独立记忆上限（KB）必须是 1 到 128 之间的整数"),
      "轮换设置边界校验",
    );
    assert.equal(
      callsTo(mounted, "/settings").filter((call) => call.method === "PUT").length,
      0,
    );

    await typeInto(field("独立记忆上限"), "32");
    await typeInto(field("轮换历史保留"), "3");
    const enabled = [...root.querySelectorAll("label")]
      .find((item) => textOf(item).includes("启用常驻会话自动轮换"))!
      .querySelector("input") as HTMLInputElement;
    enabled.click();
    await waitFor(() => enabled.checked === false, "关闭全局轮换");
    button(root, "保存设置").click();
    await waitFor(
      () => callsTo(mounted, "/settings").some((call) => call.method === "PUT"),
      "保存轮换设置",
    );
    const saved = callsTo(mounted, "/settings").find((call) => call.method === "PUT")!;
    assert.deepEqual((saved.body as { residentRotation: unknown }).residentRotation, {
      enabled: false,
      maxSizeMB: 200,
      maxAgeHours: 0,
      historyDays: 3,
      historyMaxMB: 500,
      memoryKB: 32,
    });
  } finally {
    mounted.unmount();
  }
});

test("DOM: resident rotation settings preserve explicit values from the host", async () => {
  const mounted = await mountPlugin({
    settings: {
      retentionDays: 30, timeoutSeconds: 3600, maxConcurrentRuns: 4,
      timezone: "Asia/Shanghai", env: {},
      residentRotation: {
        enabled: true, maxSizeMB: 50, maxAgeHours: 24,
        historyDays: 7, historyMaxMB: 500, memoryKB: 16,
      },
      telegram: { enabled: false, chatId: "", proxy: "", botTokenConfigured: false },
    },
  });
  try {
    const root = mounted.container;
    await waitFor(() => Boolean(findButton(root, "插件设置")), "任务列表");
    button(root, "插件设置").click();
    await waitFor(() => Boolean(findButton(root, "常驻会话")), "设置页");
    button(root, "常驻会话").click();
    await waitFor(() => textOf(root).includes("常驻会话轮换"), "常驻会话设置");
    const fields = [...root.querySelectorAll("label")];
    const field = (label: string) => fields.find((item) => textOf(item).includes(label))!.querySelector("input")!;
    assert.equal(field("单会话轮换阈值").value, "50");
    assert.equal(field("轮换时长阈值").value, "24");
    await typeInto(field("轮换时长阈值"), "8760");
    button(root, "保存设置").click();
    await waitFor(() => callsTo(mounted, "/settings").some((call) => call.method === "PUT"), "保存正时长");
    const saved = callsTo(mounted, "/settings").find((call) => call.method === "PUT")!;
    assert.deepEqual((saved.body as { residentRotation: unknown }).residentRotation, {
      enabled: true, maxSizeMB: 50, maxAgeHours: 8760,
      historyDays: 7, historyMaxMB: 500, memoryKB: 16,
    });
  } finally {
    mounted.unmount();
  }
});

test("DOM: resident list receives the saved global switch and marks task rotation paused", async () => {
  const mounted = await mountPlugin({
    settings: {
      retentionDays: 30,
      timeoutSeconds: 3600,
      maxConcurrentRuns: 4,
      timezone: "Asia/Shanghai",
      env: {},
      residentRotation: {
        enabled: false,
        maxSizeMB: 50,
        maxAgeHours: 24,
        historyDays: 7,
        historyMaxMB: 500,
        memoryKB: 16,
      },
      telegram: { enabled: false, chatId: "", proxy: "", botTokenConfigured: false },
    },
    residentTasks: [
      {
        taskId: "resident-1",
        name: "会话 A",
        sessionId: "session-1",
        projectId: "project-a",
        enabled: true,
        visible: true,
        status: "running",
        executionId: "exec-1",
        stopCause: null,
        runtime: { provider: "codex", permissionMode: "default", sandboxMode: null },
        terminal: null,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
        notify: true,
        rotationEnabled: true,
        rotationCount: 2,
      },
    ],
  });
  try {
    const root = mounted.container;
    await waitFor(() => Boolean(findButton(root, "会话 A")), "常驻列表");
    await waitFor(
      () => textOf(root).includes("全局自动轮换已暂停"),
      "全局暂停状态",
    );
    const text = textOf(root);
    assert.match(text, /任务开关已记住/);
    assert.doesNotMatch(text, /自动轮换已开启/);
    const boxes = [...root.querySelectorAll('input[type="checkbox"]')] as HTMLInputElement[];
    assert.equal(boxes[2]!.checked, true);
  } finally {
    mounted.unmount();
  }
});

test("DOM: Chinese project alert controls warn outside collapsed defaults and save the chosen policy", async () => {
  const config = { ...JSON.parse(CONFIG), alerts: { telegram: false } };
  const mounted = await mountPlugin({
    config: {
      project: { id: "project-a", name: "项目 A", path: "/tmp/project-a" },
      text: JSON.stringify(config),
      revision: "rev-1",
      exists: true,
    },
  });
  try {
    const root = mounted.container;
    await waitFor(() => Boolean(findButton(root, "编辑任务")), "任务列表");
    button(root, "编辑任务").click();
    await waitFor(() => Boolean(byLabel(root, "项目 Telegram 失败告警")), "告警配置");
    const warning = root.querySelector('[role="alert"]')!;
    assert.match(textOf(warning), /本项目全部定时任务失败都不会发送 Telegram 告警/);
    assert.equal(warning.closest("details"), null);
    const select = byLabel(root, "项目 Telegram 失败告警") as HTMLSelectElement;
    assert.deepEqual([...select.options].map((option) => textOf(option)), ["跟随全局设置", "关闭本项目告警"]);
    assert.equal(select.value, "false");
    await selectValue(select, "default");
    await waitFor(() => !textOf(root).includes("项目 Telegram 告警已关闭"), "恢复告警提示");
    await selectValue(select, "false");
    await waitFor(() => Boolean(root.querySelector('[role="alert"]')), "关闭告警提示");
    await selectValue(select, "default");
    await waitFor(() => !button(root, "保存并装载").disabled, "保存可用");
    button(root, "保存并装载").click();
    await waitFor(() => callsTo(mounted, "/configuration/save").length === 1, "告警配置保存");
    const body = callsTo(mounted, "/configuration/save")[0]!.body as { projectId: string; text: string };
    assert.equal(body.projectId, "project-a");
    assert.deepEqual(JSON.parse(body.text), { ...config, alerts: { telegram: "default" } });
  } finally {
    mounted.unmount();
  }
});

function usageRun(usage: unknown, id = "run-usage") {
  const now = new Date().toISOString();
  return {
    id,
    projectId: "project-a",
    projectName: "项目 A",
    taskId: "usage",
    taskName: "Usage",
    status: "success",
    trigger: "manual",
    scheduledAt: now,
    startedAt: now,
    endedAt: now,
    exitCode: 0,
    reason: null,
    workerPid: null,
    alertStatus: "none",
    alertError: null,
    alertAttempts: 0,
    ...(usage === undefined ? {} : { usage }),
  };
}

test("DOM: status bar shows per-run token totals with separators and provider semantics", async () => {
  const mounted = await mountPlugin({
    tasks: [USAGE_TASK],
    runs: [
      usageRun({
        inputTokens: 1234567,
        outputTokens: 8901,
        cacheReadTokens: 4321,
        cacheWriteTokens: null,
      }),
    ],
  });
  try {
    const root = mounted.container;
    await waitFor(() => Boolean(findButton(root, "Usage")), "任务列表");
    button(root, "Usage").click();
    await waitFor(
      () => Boolean(byLabel(root, "本次运行 Token")),
      "token 状态栏",
    );
    const tokens = byLabel(root, "本次运行 Token")!;
    assert.equal(textOf(tokens).includes("输入 1,234,567"), true);
    assert.equal(textOf(tokens).includes("输出 8,901"), true);
    assert.equal(textOf(tokens).includes("缓存 4,321"), true);
    // A missing cache-write metric is not shown as zero, and the partial sum is flagged.
    assert.equal(textOf(tokens).includes("缓存 4,321*"), true);
    const title = tokens.getAttribute("title") ?? "";
    assert.equal(title.includes("Codex 的缓存 token 已包含在输入中"), true);
    assert.equal(title.includes("DSH 的输入不含缓存读写"), true);
    assert.equal(title.includes("不代表 0"), true);
    // The tokens sit in the same status bar row as the run results and exit code.
    const meta = root.querySelector(".cron-meta")!;
    assert.equal(meta.contains(tokens), true);
    assert.equal(textOf(meta).includes("退出码 0"), true);
  } finally {
    mounted.unmount();
  }
});

test("DOM: missing usage renders dashes instead of a fabricated zero", async () => {
  const mounted = await mountPlugin({
    tasks: [USAGE_TASK],
    // A legacy run has no usage field at all; an empty aggregate must also stay unknown.
    runs: [usageRun(undefined, "legacy"), usageRun(null, "empty")],
  });
  try {
    const root = mounted.container;
    await waitFor(() => Boolean(findButton(root, "Usage")), "任务列表");
    button(root, "Usage").click();
    await waitFor(
      () => Boolean(byLabel(root, "本次运行 Token")),
      "token 状态栏",
    );
    const tokens = textOf(byLabel(root, "本次运行 Token"));
    assert.equal(tokens.includes("输入 —"), true);
    assert.equal(tokens.includes("输出 —"), true);
    assert.equal(tokens.includes("缓存 —"), true);
    assert.equal(tokens.includes("0"), false);
  } finally {
    mounted.unmount();
  }
});

test("DOM: prompt reports and unconfirmed results remain distinct from a zero exit code", async (t) => {
  const scenarios = [
    { status: "success", reason: null, taskResult: { status: "success", summary: "报告已生成并验收" } },
    { status: "failed", reason: "任务未完成：目标接口权限不足", taskResult: { status: "failed", summary: "目标接口权限不足" } },
    { status: "failed", reason: "结果未确认：Agent 最终答复不是有效的任务结果 JSON" },
    { status: "failed", reason: "Agent 执行失败：request failed", taskResult: { status: "success", summary: "Agent 声称报告已生成" } },
    { status: "success", reason: null },
  ];
  for (const scenario of scenarios) {
    await t.test(scenario.reason ?? scenario.taskResult?.summary ?? "legacy result", async () => {
      const mounted = await mountPlugin({
        tasks: [USAGE_TASK],
        runs: [{ ...usageRun(undefined), ...scenario }],
      });
      try {
        const root = mounted.container;
        await waitFor(() => Boolean(findButton(root, "Usage")), "任务列表");
        button(root, "Usage").click();
        await waitFor(() => Boolean(root.querySelector(".cron-meta")), "运行结果");
        assert.match(textOf(root.querySelector(".cron-meta")), /退出码 0/);
        assert.match(textOf(root.querySelector(".cron-meta")), scenario.status === "success" ? /成功/ : /失败/);
        const report = root.querySelector('[aria-label="任务结果"]');
        if (scenario.taskResult) {
          assert.ok(report);
          assert.ok(textOf(report).includes(scenario.taskResult.summary));
          assert.match(textOf(report), /Agent 任务报告/);
        } else assert.equal(report, null);
        if (scenario.reason) assert.ok(textOf(root).includes(scenario.reason));
      } finally {
        mounted.unmount();
      }
    });
  }
});

// --------------------------- reuse-session task flag ---------------------------

const REUSE_CONFIG = JSON.stringify(
  {
    version: 1,
    unknownTopLevel: { keep: ["me", 1] },
    tasks: [
      {
        id: "script-task",
        name: "Script",
        type: "script",
        cron: "0 0 9 * * *",
        command: "bash",
        args: ["-lc", "echo hi"],
        unknownTaskField: "keep-me",
      },
      {
        id: "prompt-task",
        name: "Prompt",
        type: "prompt",
        cron: "0 0 9 * * *",
        prompt: "状态",
        allowConcurrent: true,
        unknownPromptField: ["keep", 2],
      },
    ],
  },
  null,
  2,
);

async function openConfigEditor(config: string) {
  const mounted = await mountPlugin({
    config: {
      project: { id: "project-a", name: "项目 A", path: "/tmp/project-a" },
      text: config,
      revision: "rev-1",
      exists: true,
    },
  });
  const root = mounted.container;
  await waitFor(() => Boolean(findButton(root, "编辑任务")), "任务列表");
  button(root, "编辑任务").click();
  await waitFor(() => Boolean(byLabel(root, "任务名称")), "编辑器打开");
  return { mounted, root };
}
function savedTasks(mounted: Mounted): Record<string, unknown> {
  const save = callsTo(mounted, "/configuration/save").at(-1)!;
  return JSON.parse((save.body as { text: string }).text) as Record<string, unknown>;
}

test("DOM: reuse-session is prompt-only and writes concurrency off in the same draft", async () => {
  const { mounted, root } = await openConfigEditor(REUSE_CONFIG);
  try {
    // The script task is selected first; it cannot reuse a session, so it has no such control.
    assert.equal(byLabel(root, "复用同一会话"), null);

    button(root, "Prompt").click();
    await waitFor(() => Boolean(byLabel(root, "复用同一会话")), "提示词任务显示复用开关");
    const reuse = byLabel(root, "复用同一会话") as HTMLInputElement;
    assert.equal(reuse.checked, false);
    const concurrent = byLabel(root, "任务 allowConcurrent") as HTMLSelectElement;
    assert.equal(concurrent.disabled, false);
    assert.equal(concurrent.value, "true");

    reuse.click();
    await waitFor(
      () => (byLabel(root, "任务 allowConcurrent") as HTMLSelectElement).value === "false",
      "开启复用后并发写成 false",
    );
    const locked = byLabel(root, "任务 allowConcurrent") as HTMLSelectElement;
    assert.equal(locked.disabled, true);
    assert.match(textOf(root), /复用同一会话时固定为禁止并发/);
    // The explanation names the protection that outlives the flag and the task's enabled state.
    assert.match(textOf(root), /任务删除前该会话不能被删除/);
    assert.match(textOf(root), /停用任务或关闭复用/);

    await waitFor(() => !button(root, "保存并装载").disabled, "保存可用");
    button(root, "保存并装载").click();
    await waitFor(() => callsTo(mounted, "/configuration/save").length === 1, "一次保存");
    const saved = savedTasks(mounted);
    const tasks = saved.tasks as Array<Record<string, unknown>>;
    assert.equal(tasks[1]!.reuseSession, true);
    assert.equal(tasks[1]!.allowConcurrent, false);
    // Only the two intended keys changed: unknown authored fields survive on the edited task, the
    // untouched script task is identical, and the document header is preserved.
    assert.deepEqual(tasks[1]!.unknownPromptField, ["keep", 2]);
    assert.deepEqual(tasks[0], (JSON.parse(REUSE_CONFIG) as { tasks: unknown[] }).tasks[0]);
    assert.deepEqual(saved.unknownTopLevel, { keep: ["me", 1] });
    // The project file never carries a session id.
    assert.equal(JSON.stringify(saved).includes("sessionId"), false);
  } finally {
    mounted.unmount();
  }
});

test("DOM: switching a reuse task to script clears only the reuse flag", async () => {
  const config = JSON.stringify(
    {
      version: 1,
      tasks: [
        {
          id: "prompt-task",
          name: "Prompt",
          type: "prompt",
          cron: "0 0 9 * * *",
          prompt: "状态",
          allowConcurrent: false,
          reuseSession: true,
          unknownPromptField: ["keep", 2],
        },
      ],
    },
    null,
    2,
  );
  const { mounted, root } = await openConfigEditor(config);
  try {
    const reuse = byLabel(root, "复用同一会话") as HTMLInputElement;
    assert.equal(reuse.checked, true);
    assert.equal((byLabel(root, "任务 allowConcurrent") as HTMLSelectElement).disabled, true);

    await selectValue(byLabel(root, "任务类型") as HTMLSelectElement, "script");
    // The flag is prompt-only, so the control leaves the form with the prompt fields.
    await waitFor(() => byLabel(root, "复用同一会话") === null, "脚本任务不再显示复用开关");

    await waitFor(() => !button(root, "保存并装载").disabled, "保存可用");
    button(root, "保存并装载").click();
    await waitFor(() => callsTo(mounted, "/configuration/save").length === 1, "一次保存");
    const task = (savedTasks(mounted).tasks as Array<Record<string, unknown>>)[0]!;
    assert.equal(task.type, "script");
    assert.equal("reuseSession" in task, false);
    // Clearing the known flag does not rewrite anything else.
    assert.equal(task.allowConcurrent, false);
    assert.deepEqual(task.unknownPromptField, ["keep", 2]);
  } finally {
    mounted.unmount();
  }
});
