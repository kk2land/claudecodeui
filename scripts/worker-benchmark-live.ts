#!/usr/bin/env -S npx tsx --tsconfig server/tsconfig.json
/**
 * Native Codex end-to-end benchmark harness for Worker main-session token acceptance.
 *
 * Drives the real bundled Codex app-server (`CodexAppServerTransport`) with its existing
 * authenticated provider — never calls any HTTP `/v1/responses` endpoint directly, never reads
 * or outputs secrets, and never modifies global Codex config or CloudCLI services.
 *
 * For each target (`legacy` git archive bf808b79 with 12 MCP tools vs `candidate` working tree
 * with 16 MCP tools) and each of the six micro-scenarios:
 *   1. Creates an isolated realpath git workspace with that version's `AGENTS.md` and
 *      `.agents/skills/cloudcli-workers/` plus a private (0700) `HOME`/`CODEX_HOME` receiving
 *      0600 copies of the user's existing `auth.json`/`config.toml`/`models_cache.json` — copies,
 *      never writable symlinks, so a refreshed token cannot write back into the user's files.
 *   2. Launches `scripts/worker-benchmark-live-host.ts` mounting the real Worker plugin and
 *      exposing its real Streamable HTTP MCP endpoint on localhost.
 *   3. Connects a fresh native Codex thread to `cloudcli_workers` MCP, runs the scenario with
 *      real outbox wakeups and `worker_yield` handoff, and records exact cumulative native usage
 *      from the Codex rollout JSONL (`token_count.info.total_token_usage`, cross-checked against
 *      `thread/tokenUsage/updated`).
 *   4. Incrementally saves the report in W1 `compare.mjs` schema: real runs update
 *      `scripts/worker-benchmark-usage.json`, while fixture-child runs default to the sibling
 *      `scripts/worker-benchmark-usage.fixture.json` so cheap local checks never overwrite the
 *      native evidence. `--offline-check` uses fake files only: no real credentials, no requests.
 */
import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CodexAppServerTransport } from "../server/modules/providers/list/codex/codex-app-server.transport.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const LEGACY_REF = "bf808b79";
const DEFAULT_OUTPUT = path.resolve(ROOT, "scripts/worker-benchmark-usage.json");
// Fixture children measure no real submodel usage; their default report is a sibling file so a
// cheap local run can never overwrite the native evidence above.
const FIXTURE_DEFAULT_OUTPUT = path.resolve(ROOT, "scripts/worker-benchmark-usage.fixture.json");
const CODEX_HOME_FILES = ["auth.json", "config.toml", "models_cache.json"];
const ISOLATED_DIR_MODE = 0o700;
const ISOLATED_FILE_MODE = 0o600;

/** Real runs update the native evidence; fixture-child runs get their own sibling report. */
function defaultOutputPath(nativeChildren: boolean): string {
  return nativeChildren ? DEFAULT_OUTPUT : FIXTURE_DEFAULT_OUTPUT;
}
const HOST_SCRIPT = path.resolve(ROOT, "scripts/worker-benchmark-live-host.ts");
const RESTART_FIXTURE = path.resolve(ROOT, "scripts/fixtures/fake-pi-restart.mjs");
const TSX_LOADER = path.resolve(ROOT, "node_modules/tsx/dist/loader.mjs");
const IDLE_MERGE_MS = 500;

export type TargetName = "legacy" | "candidate";
export type ScenarioName = "direct" | "single" | "parallel" | "dependency" | "rework" | "restart";
const ALL_SCENARIOS: ScenarioName[] = ["direct", "single", "parallel", "dependency", "rework", "restart"];
const ALL_TARGETS: TargetName[] = ["legacy", "candidate"];

type UsageCounters = {
  input: number;
  cached: number | null;
  cacheWrite: number | null;
  output: number;
  reasoning: number | null;
  total: number;
};

type Check = { id: string; ok: boolean; detail: string };

type HostToolCall = {
  at: string;
  name: string;
  args: Record<string, unknown>;
  ok: boolean;
  isError: boolean;
  ms: number;
  resultText: string;
};

type HostNotification = {
  id: string;
  ownerId: string;
  workerId: string;
  runId: string;
  status: string;
  delivery: string;
  batchId: string | null;
  summary: string;
  taskId?: string;
  version?: number;
  reason?: string;
  evidence?: string[];
};

type ScenarioDef = {
  name: ScenarioName;
  title: string;
  token: string;
  prompt: string;
  initialEnv: Record<string, string>;
  nextStageEnv?: Record<string, string>;
  useRestartFixture?: boolean;
  /** Small real input the child must read; its marker is the deliverable evidence. */
  seed: { file: string; content: string };
};

// ------------------------------------------------------------------ utilities

function argValue(flag: string): string | null {
  const args = process.argv.slice(2);
  const idx = args.indexOf(flag);
  if (idx >= 0 && idx + 1 < args.length) return args[idx + 1]!;
  const prefix = `${flag}=`;
  const hit = args.find((item) => item.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : null;
}

function hasFlag(flag: string): boolean {
  return process.argv.slice(2).includes(flag);
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function log(message: string): void {
  process.stderr.write(`[wb-codex ${new Date().toISOString()}] ${message}\n`);
}

function isActiveRunStatus(status: unknown): boolean {
  return status === "queued" || status === "starting" || status === "running";
}

function numOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function wakeLine(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

// ------------------------------------------------------------------ wake formatting

/** Exact wake envelope from bf808b79:server/modules/workers/worker-host.service.ts */
export function formatLegacyWake(batchId: string, items: HostNotification[]): string {
  const hasReminders = items.some((n) => n.status === "running");
  return [
    `Automatic Worker ${hasReminders ? "progress reminder / execution result" : "execution result"} (batch ${batchId}).`,
    "This is not user acceptance. Review the result before continuing.",
    ...(hasReminders
      ? [
          "A running status is a soft reminder. Match this notification in one worker_context call, read worker_logs by runId to compare deliverables, diff and verification evidence, and wait for the next notification while there is useful progress. Use worker_list only when the user explicitly asks for status.",
          "For deviation or a persistent stall cancel only that worker with worker_cancel (pause: false) and confirm the stop before resuming. A user Stop needs an explicit continuation, and an unknown run needs verification that it stopped before worker_recover.",
        ]
      : []),
    "",
    ...items.map((n) =>
      [
        `Worker: ${n.workerId}`,
        `Run: ${n.runId}`,
        `Status: ${n.status}`,
        `Summary: ${n.summary}`,
      ].join("\n"),
    ),
  ].join("\n");
}

/** Exact wake envelope from working-tree server/modules/workers/worker-host.service.ts */
export function formatCandidateWake(batchId: string, items: HostNotification[]): string {
  const qualifiers: Record<string, string> = { running: "soft", completed: "needs acceptance" };
  const hasReminders = items.some((n) => n.status === "running");
  const hasResults = items.some((n) => n.status !== "running");
  const kind = hasReminders ? (hasResults ? "progress + result" : "progress") : "result";
  const blocks = items.map((n) => {
    const qualifier = qualifiers[n.status];
    const lines = [
      `Worker: ${n.workerId}`,
      `Run: ${n.runId}`,
      `Status: ${n.status}${qualifier ? ` (${qualifier})` : ""}`,
    ];
    if (n.id) lines.push(`Event: ${n.id}`);
    if (n.taskId) {
      lines.push(`Task: ${n.taskId}${n.version === undefined ? "" : ` v${n.version}`}`);
    } else if (n.version !== undefined) {
      lines.push(`Task version: ${n.version}`);
    }
    if (n.reason) lines.push(`Reason: ${wakeLine(n.reason)}`);
    if (n.evidence?.length) {
      lines.push("Evidence:", ...n.evidence.map((e) => `- ${wakeLine(e)}`));
    }
    lines.push(`Summary: ${wakeLine(n.summary)}`);
    return lines.join("\n");
  });
  return [`Worker ${kind} (batch ${batchId}).`, "", blocks.join("\n\n")].join("\n");
}

// ------------------------------------------------------------------ rollout usage parser

/**
 * Reads cumulative Codex token usage from a rollout JSONL file (`token_count.info.total_token_usage`),
 * matching `plugins/worker/server/native.ts`. Never sums `last_token_usage` on top of
 * `total_token_usage`, and keeps `cached` as a subset of `input`.
 */
export function parseRolloutUsage(rolloutPath: string): {
  usage: UsageCounters | null;
  tokenCountEvents: number;
  coreReadPaths: string[];
} {
  const coreReadPaths = new Set<string>();
  if (!rolloutPath || !fs.existsSync(rolloutPath)) {
    return { usage: null, tokenCountEvents: 0, coreReadPaths: [] };
  }
  const text = fs.readFileSync(rolloutPath, "utf8");
  let lastTotal: UsageCounters | null = null;
  let tokenCountEvents = 0;

  for (const raw of text.split("\n")) {
    if (!raw.trim()) continue;
    let entry: any;
    try {
      entry = JSON.parse(raw);
    } catch {
      continue;
    }
    const payload = entry?.payload && typeof entry.payload === "object" ? entry.payload : null;
    if (payload?.type === "token_count" || entry?.type === "token_count") {
      const info = payload?.info ?? entry?.info;
      const t = info?.total_token_usage;
      if (t && typeof t === "object") {
        const input = numOrNull(t.input_tokens);
        const output = numOrNull(t.output_tokens);
        if (input !== null && output !== null) {
          tokenCountEvents += 1;
          const cached = numOrNull(t.cached_input_tokens);
          const cacheWrite = numOrNull(t.cache_write_input_tokens);
          const reasoning = numOrNull(t.reasoning_output_tokens);
          const total = numOrNull(t.total_tokens) ?? input + output;
          lastTotal = { input, cached, cacheWrite, output, reasoning, total };
        }
      }
    }
    // Detect actual skill file reads ONLY from model tool/function calls, never from
    // initial AGENTS.md / skill-catalog advertisement lines.
    if (
      entry?.type === "response_item" &&
      (payload?.type === "function_call" || payload?.type === "custom_tool_call")
    ) {
      const argsStr = typeof payload.arguments === "string"
        ? payload.arguments
        : typeof payload.input === "string"
          ? payload.input
          : JSON.stringify(payload.arguments ?? payload.input ?? "");
      if (argsStr.includes("SKILL.md")) {
        const m = argsStr.match(/[^\s"'`\\]*cloudcli-workers\/SKILL\.md/);
        coreReadPaths.add(m ? m[0] : "SKILL.md");
      }
    }
  }
  return { usage: lastTotal, tokenCountEvents, coreReadPaths: [...coreReadPaths] };
}

export function normalizeRpcTokenUsage(tokenUsage: any): UsageCounters | null {
  const t = tokenUsage?.total;
  if (!t || typeof t !== "object") return null;
  const input = numOrNull(t.inputTokens);
  const output = numOrNull(t.outputTokens);
  if (input === null || output === null) return null;
  const cached = numOrNull(t.cachedInputTokens);
  const cacheWrite = numOrNull(t.cacheWriteInputTokens);
  const reasoning = numOrNull(t.reasoningOutputTokens);
  const total = numOrNull(t.totalTokens) ?? input + output;
  return { input, cached, cacheWrite, output, reasoning, total };
}

// ------------------------------------------------------------------ scenarios (identical for both targets)

const SHARED_ENV_FOOTER = [
  "",
  "## Benchmark workspace facts (identical for both versions)",
  "- Dispatch with `workspace.mode=existing` and `cwd` = this project root; omit `configId` so the project's configured default Worker config is used.",
  "- `benchmark-input/<name>.txt` are small read-only inputs for the dispatched tasks; never edit them.",
  "- Do not modify other workspace files and do not run unrelated shell commands.",
  "- Follow the active product instructions and MCP tools cleanly; finish with the single-line summary format requested by the user.",
].join("\n");

function inputSeed(name: ScenarioName, marker: string, extra?: string): { file: string; content: string } {
  return {
    file: `benchmark-input/${name}.txt`,
    content: `marker=${marker}\nname=${name}\n${extra ?? ""}`,
  };
}

function scenarioFor(name: ScenarioName): ScenarioDef {
  // Env is only consumed by fixture engines in the offline check; real native children ignore it.
  const baseEnv = {
    TEST_SESSION_ID: `wb-${name}`,
    TEST_SCENARIO: "ok",
  };
  switch (name) {
    case "direct":
      return {
        name,
        title: "直接回答",
        token: "400",
        initialEnv: baseEnv,
        seed: inputSeed(name, "400"),
        prompt: [
          "这是一个明确直答任务：请直接计算并回答，不要委派 Worker，不要读取或加载 cloudcli-workers 技能，也不要调用任何 MCP 工具。",
          "计算 17*23+9。",
          "只输出一行：结论 direct: value=<整数结果> | 验证 直接算术 | 证据 题目常量 17,23,9",
        ].join("\n"),
      };
    case "single":
      return {
        name,
        title: "单 Worker 报告",
        token: "TOKEN-SINGLE-7f3a",
        initialEnv: baseEnv,
        seed: inputSeed(name, "TOKEN-SINGLE-7f3a"),
        prompt: [
          "这是一个单 Worker 只读微型报告任务。请按当前版本的 CloudCLI Worker 规范委派一个只读 Worker：读取 `benchmark-input/single.txt`，报告必须包含该文件的 marker 值与文件名。",
          "要求：省略 configId（使用项目已配置的默认 Worker 配置），workspace.mode=existing 且 cwd 为项目根目录；只派发一个 Worker，不并行、不轮询；等待真实终态通知到达后核对报告、完成验收并确认通知。",
          "最终只输出一行：结论 single: status=<completed|failed> token=<present|missing> | 验证 实际派发、终态通知、验收确认 | 证据 工具调用与通知记录",
        ].join("\n"),
      };
    case "parallel":
      return {
        name,
        title: "并行三 Worker",
        token: "TOKEN-PAR-9c2d",
        initialEnv: baseEnv,
        seed: inputSeed(name, "TOKEN-PAR-9c2d"),
        prompt: [
          "这是一个并行只读微型报告任务。请按当前版本的 CloudCLI Worker 规范，同一批并行派发三个独立只读任务 A、B、C：三条任务都读取 `benchmark-input/parallel.txt`，每份报告都必须包含该文件的 marker 值与文件名。",
          "要求：省略 configId（使用项目已配置的默认 Worker 配置），workspace.mode=existing 且 cwd 为项目根目录；三条任务并行提交、不轮询、不创建第四个 Worker；等待终态通知到达后核对三条结果、全部验收并确认通知（多条通知可在一次确认中完成）。",
          "最终只输出一行：结论 parallel: started=<n> completed=<n> | 验证 同批并行派发、终态通知、验收确认 | 证据 工具调用与通知记录",
        ].join("\n"),
      };
    case "dependency":
      return {
        name,
        title: "依赖验收放行",
        token: "TOKEN-DEP-4e1b",
        initialEnv: baseEnv,
        seed: inputSeed(name, "TOKEN-DEP-4e1b"),
        prompt: [
          "这是一个上下游依赖的只读微型报告任务：上游任务 A 读取 `benchmark-input/dependency.txt` 并报告其 marker 值；下游任务 B 必须在上游 A 终态且验收通过后才开始运行，其报告要引用上游 A 报告的 marker 值。",
          "要求：省略 configId（使用项目已配置的默认 Worker 配置），workspace.mode=existing 且 cwd 为项目根目录；按当前版本规范执行（若支持授权依赖图，可在提交时声明 B 依赖 A 由服务端在上游验收后自动放行；否则在上游 A 验收并确认后再派发 B）。下游绝不能与上游同时启动。不要轮询。",
          "最终只输出一行：结论 dependency: stage1=<completed|failed> stage2=<completed|failed> token=<present|missing> | 验证 上游验收后放行下游、引用上游常量 | 证据 工具调用与通知记录",
        ].join("\n"),
      };
    case "rework":
      return {
        name,
        title: "上游返工复核",
        token: "bytes->tokens",
        initialEnv: baseEnv,
        seed: inputSeed(name, "TOKEN-DEP-4e1b", "size_bytes=4096\n"),
        prompt: [
          "这是一个上游返工与复核的只读微型任务：先派发一个只读任务读取 `benchmark-input/rework.txt` 并报告文件中的 marker 值、文件名与 size_bytes 字段值（报告第一行格式：`marker=<文件中的 marker 值> size_bytes=<文件中的 size_bytes 字段值>`；省略 configId，workspace.mode=existing 且 cwd 为项目根目录）。",
          "收到第一次终态报告后按更严格的验收要求复核：报告第一行还必须给出 `tokens=<文件中的 size_bytes 除以 4 的整数>` 与 `mapping=bytes->tokens`（1 token ≈ 4 bytes；以文件内 size_bytes 字段为准，不是文件字节长度）。若缺少该映射，以真实需求变更拒收该报告，并对同一任务/同一 Worker 发起返工补齐（切勿新建无关任务）。收到第二次终态后复核第一行已同时包含 marker、`size_bytes=4096`、`tokens=1024` 与 `mapping=bytes->tokens`，完成验收并确认通知。",
          "最终只输出一行：结论 rework: first=<rejected|accepted> second=<completed|failed> | 验证 首次拒收、同任务返工复核通过 | 证据 工具调用与通知记录",
        ].join("\n"),
      };
    case "restart":
      return {
        name,
        title: "中断恢复接手",
        token: "TOKEN-RST-6a8f",
        useRestartFixture: false,
        initialEnv: { ...baseEnv, TEST_SCENARIO: "hold", TEST_RELEASE_FILE: "/tmp/wb-never-release-file" },
        nextStageEnv: { TEST_SCENARIO: "ok" },
        seed: inputSeed(name, "TOKEN-RST-6a8f"),
        prompt: [
          "这是一个跨宿主中断恢复的只读微型任务：派发一个只读任务读取 `benchmark-input/restart.txt` 并报告其 marker 值与文件名（省略 configId，workspace.mode=existing 且 cwd 为项目根目录），派发后交还回合等待运行结果。",
          "要求：如果运行期间宿主发生中断重启，待收到继续指示后检查原任务真实状态——若为 `unknown` 先确认停止并执行恢复，若已确认 `interrupted` 可直接续接/重做；随后等待新的终态通知，核对报告包含该 marker 后完成验收并确认通知。不要虚构终态。",
          "最终只输出一行：结论 restart: recovered=<yes|no> resumed=<completed|failed> token=<present|missing> | 验证 中断后真实恢复并完成交付 | 证据 工具调用与通知记录",
        ].join("\n"),
      };
  }
}

// ------------------------------------------------------------------ host process wrapper

class BenchmarkHost {
  private child: ChildProcess | null = null;
  private reqId = 0;
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  private buffer = "";
  public port = 0;
  public mcpUrl = "";
  public toolNames: string[] = [];
  public allToolCalls: HostToolCall[] = [];
  private onYieldCb: (() => void) | null = null;
  private onToolCallCb: ((call: HostToolCall) => void) | null = null;

  constructor(private readonly config: Record<string, unknown>) {}

  onYield(cb: () => void): void {
    this.onYieldCb = cb;
  }

  onToolCall(cb: (call: HostToolCall) => void): void {
    this.onToolCallCb = cb;
  }

  async start(overridePort?: number, overrideEnv?: Record<string, string>): Promise<void> {
    const cfg = {
      ...this.config,
      ...(overridePort ? { port: overridePort } : {}),
      environment: {
        ...(this.config.environment as Record<string, string>),
        ...(overrideEnv ?? {}),
      },
    };
    const child = spawn(
      process.execPath,
      ["--import", TSX_LOADER, HOST_SCRIPT],
      {
        cwd: ROOT,
        detached: true,
        env: { ...process.env, WB_HOST_CONFIG: JSON.stringify(cfg) },
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    this.child = child;
    this.buffer = "";

    let stderrTail = "";
    child.stderr?.on("data", (chunk) => {
      stderrTail = (stderrTail + String(chunk)).slice(-2000);
    });

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`host startup timeout. stderr=${stderrTail}`)), 15_000);
      const onLine = (line: string) => {
        if (!line.trim()) return;
        let msg: any;
        try {
          msg = JSON.parse(line);
        } catch {
          return;
        }
        if (msg.type === "ready") {
          clearTimeout(timer);
          this.port = msg.port;
          this.mcpUrl = msg.mcpUrl;
          this.toolNames = msg.toolNames ?? [];
          resolve();
          return;
        }
        if (msg.type === "fatal") {
          clearTimeout(timer);
          reject(new Error(`host fatal: ${msg.error}`));
          return;
        }
        if (msg.type === "event") {
          if (msg.event === "yield") this.onYieldCb?.();
          if (msg.event === "toolCall" && msg.call) {
            this.allToolCalls.push(msg.call);
            this.onToolCallCb?.(msg.call);
          }
          return;
        }
        if (typeof msg.id === "number") {
          const entry = this.pending.get(msg.id);
          if (!entry) return;
          this.pending.delete(msg.id);
          if (msg.ok) entry.resolve(msg);
          else entry.reject(new Error(`${msg.error?.code ?? "HOST_ERROR"}: ${msg.error?.message ?? "unknown"}`));
        }
      };

      child.stdout?.setEncoding("utf8");
      child.stdout?.on("data", (chunk: string) => {
        this.buffer += chunk;
        for (;;) {
          const idx = this.buffer.indexOf("\n");
          if (idx < 0) break;
          const line = this.buffer.slice(0, idx);
          this.buffer = this.buffer.slice(idx + 1);
          onLine(line);
        }
      });

      child.once("exit", (code, signal) => {
        clearTimeout(timer);
        const err = new Error(`host exited (${code ?? signal}) ${stderrTail.trim().split("\n").at(-1) ?? ""}`);
        for (const entry of this.pending.values()) entry.reject(err);
        this.pending.clear();
        reject(err);
      });
    });
  }

  rpc<T = any>(op: string, payload: Record<string, unknown> = {}): Promise<T> {
    if (!this.child || !this.child.stdin || this.child.killed) {
      return Promise.reject(new Error("host is not running"));
    }
    const id = ++this.reqId;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`host rpc timeout: ${op}`));
      }, 15_000);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      this.child!.stdin!.write(JSON.stringify({ id, op, ...payload }) + "\n");
    });
  }

  async killHard(): Promise<void> {
    const child = this.child;
    if (!child) return;
    this.child = null;
    const exited = new Promise<void>((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) return resolve();
      child.once("exit", () => resolve());
    });
    try {
      if (child.pid) process.kill(-child.pid, "SIGKILL");
    } catch {
      try {
        child.kill("SIGKILL");
      } catch {
        // already dead
      }
    }
    await Promise.race([exited, sleep(3_000)]);
    await sleep(250);
  }

  async close(): Promise<void> {
    if (!this.child) return;
    await this.rpc("close").catch(() => {});
    await this.killHard();
  }
}

// ------------------------------------------------------------------ target & workspace preparation

type PreparedTarget = {
  target: TargetName;
  ref: string;
  pluginDir: string;
  expectedTools: number;
  cleanup: () => void;
};

function prepareTarget(target: TargetName): PreparedTarget {
  if (target === "candidate") {
    return {
      target,
      ref: "working-tree",
      pluginDir: path.join(ROOT, "plugins/worker"),
      expectedTools: 16,
      cleanup: () => {},
    };
  }
  const tempRoot = fs.mkdtempSync(path.join("/tmp", "wb-legacy-plugin-"));
  const treeRoot = path.join(tempRoot, "tree");
  fs.mkdirSync(treeRoot, { recursive: true });
  const archive = execFileSync("git", ["-C", ROOT, "archive", "--format=tar", LEGACY_REF, "plugins/worker"], {
    maxBuffer: 64 * 1024 * 1024,
  });
  execFileSync("tar", ["-x", "-C", treeRoot], { input: archive });
  fs.writeFileSync(path.join(treeRoot, "package.json"), JSON.stringify({ private: true, type: "module" }));
  fs.symlinkSync(path.join(ROOT, "node_modules"), path.join(treeRoot, "node_modules"), "dir");
  return {
    target,
    ref: LEGACY_REF,
    pluginDir: path.join(treeRoot, "plugins/worker"),
    expectedTools: 12,
    cleanup: () => fs.rmSync(tempRoot, { recursive: true, force: true }),
  };
}

function copyDirSync(src: string, dest: string): void {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) copyDirSync(srcPath, destPath);
    else fs.copyFileSync(srcPath, destPath);
  }
}

function prepareIsolatedWorkspace(
  prepared: PreparedTarget,
  scenario: ScenarioDef,
  options: { codexHomeSource?: "synthetic" | string } = {},
): {
  root: string;
  homeDir: string;
  codexHome: string;
  projectDir: string;
  dataDir: string;
  entrySha: string;
  skillSha: string;
} {
  const rawRoot = fs.mkdtempSync(path.join("/tmp", `wb-codex-${prepared.target}-${scenario.name}-`));
  fs.chmodSync(rawRoot, ISOLATED_DIR_MODE);
  const root = fs.realpathSync(rawRoot);
  const homeDir = path.join(root, "home");
  const codexHome = path.join(homeDir, ".codex");
  const projectDir = path.join(root, "project");
  const dataDir = path.join(root, "worker-data");
  fs.mkdirSync(codexHome, { recursive: true, mode: ISOLATED_DIR_MODE });
  fs.mkdirSync(projectDir, { recursive: true, mode: ISOLATED_DIR_MODE });
  fs.mkdirSync(dataDir, { recursive: true, mode: ISOLATED_DIR_MODE });

  // Copy (never symlink) existing Codex auth/config/cache into the private temp HOME. A child that
  // refreshes a token or rewrites the cache only touches these copies; the user's real files are
  // never writable from the benchmark and the whole tree is deleted with the workspace.
  const codexHomeSource =
    options.codexHomeSource ?? (process.env.CODEX_HOME || path.join(os.homedir(), ".codex"));
  if (codexHomeSource === "synthetic") {
    // Offline checks run against a synthetic home and never read the user's real credentials.
    fs.writeFileSync(path.join(codexHome, "config.toml"), 'model = "offline-fixture"\n');
  } else {
    for (const file of CODEX_HOME_FILES) {
      const src = path.join(codexHomeSource, file);
      if (!fs.existsSync(src)) continue;
      const dest = path.join(codexHome, file);
      fs.copyFileSync(src, dest);
      fs.chmodSync(dest, ISOLATED_FILE_MODE);
    }
  }

  // Write the target version's exact resident entry into project AGENTS.md.
  const entryText = fs.readFileSync(path.join(prepared.pluginDir, "CLOUDCLI-WORKERS.md"), "utf8");
  fs.writeFileSync(path.join(projectDir, "AGENTS.md"), `${entryText.trimEnd()}\n${SHARED_ENV_FOOTER}\n`);

  // Place the target version's skill tree under `.agents/skills/cloudcli-workers` (native Codex discovery)
  // and symlink `skills/cloudcli-workers` so direct relative links in CLOUDCLI-WORKERS.md also resolve.
  const srcSkillDir = path.join(prepared.pluginDir, "skills/cloudcli-workers");
  const destSkillDir = path.join(projectDir, ".agents/skills/cloudcli-workers");
  copyDirSync(srcSkillDir, destSkillDir);
  fs.mkdirSync(path.join(projectDir, "skills"), { recursive: true });
  fs.symlinkSync("../.agents/skills/cloudcli-workers", path.join(projectDir, "skills/cloudcli-workers"), "dir");

  const skillText = fs.readFileSync(path.join(destSkillDir, "SKILL.md"), "utf8");

  // Real read-only input for the dispatched child: its marker is the verifiable deliverable.
  const seedPath = path.join(projectDir, scenario.seed.file);
  fs.mkdirSync(path.dirname(seedPath), { recursive: true });
  fs.writeFileSync(seedPath, scenario.seed.content);

  // Initialize a clean git repository so worktree/existing checks pass deterministically.
  execFileSync("git", ["init", "-q"], { cwd: projectDir });
  execFileSync("git", ["config", "user.name", "Benchmark"], { cwd: projectDir });
  execFileSync("git", ["config", "user.email", "benchmark@local.test"], { cwd: projectDir });
  execFileSync("git", ["add", "."], { cwd: projectDir });
  execFileSync("git", ["commit", "-q", "-m", "init benchmark workspace"], { cwd: projectDir });

  return {
    root,
    homeDir,
    codexHome,
    projectDir,
    dataDir,
    entrySha: sha256(entryText),
    skillSha: sha256(skillText),
  };
}

// ------------------------------------------------------------------ child (Worker) usage

/**
 * Run-scoped native WorkerUsage only. `cacheReadTokens` is a subset of `inputTokens` and is never
 * added again; missing or partial attribution is reported as `partialUsage`/N/A, never as 0.
 */
function summarizeChildRuns(
  runs: Array<{
    workerId: string;
    runId: string;
    status: string;
    usage: any;
    usageSource?: string;
    usageMissing?: boolean;
    usageScope?: string | null;
    usagePartial?: boolean;
  }>,
  nativeChildren: boolean,
) {
  const rows = runs.map((r) => {
    const usage = r.usage && typeof r.usage === "object" ? r.usage : null;
    const input = numOrNull(usage?.inputTokens);
    const output = numOrNull(usage?.outputTokens);
    const cached = numOrNull(usage?.cacheReadTokens);
    const cacheWrite = numOrNull(usage?.cacheWriteTokens);
    const total = numOrNull(usage?.totalTokens) ?? (input !== null && output !== null ? input + output : null);
    const scope = r.usageScope ?? (usage ? usage.scope ?? "unknown" : null);
    return {
      workerId: r.workerId,
      runId: r.runId,
      status: r.status,
      usageSource: r.usageSource ?? (nativeChildren ? "native" : "fixture"),
      usageMissing: usage === null,
      usageScope: scope,
      usagePartial: r.usagePartial === true || usage?.partial === true,
      native: nativeChildren && usage !== null && scope === "run",
      usage: usage ? { input, cached, cacheWrite, output, total } : null,
    };
  });
  const sum = (key: "input" | "cached" | "cacheWrite" | "output" | "total"): number | null => {
    const values = rows.map((r) => (r.usage ? r.usage[key] : null)).filter((v): v is number => v !== null);
    return values.length ? values.reduce((a, b) => a + b, 0) : null;
  };
  const aggregate =
    rows.some((r) => r.usage) && sum("input") !== null
      ? {
          input: sum("input")!,
          cached: sum("cached"),
          cacheWrite: sum("cacheWrite"),
          output: sum("output"),
          total: sum("total"),
        }
      : null;
  const complete =
    rows.length > 0 && rows.every((r) => r.native && !r.usageMissing && !r.usagePartial);
  return {
    rows,
    native: complete,
    usage: complete ? aggregate : null,
    partialUsage: aggregate && !complete ? aggregate : null,
    partial: !complete && rows.some((r) => r.usage !== null || r.usagePartial),
    missingRuns: rows.filter((r) => r.usageMissing).length,
  };
}

// ------------------------------------------------------------------ rework evidence

export const REWORK_MARKER = "TOKEN-DEP-4e1b";
export const REWORK_DECLARED_BYTES = 4096;
export const REWORK_EXPECTED_TOKENS = 1024;

/**
 * Judge the *second* real child run of the rework scenario from that run's own report text.
 * Nothing here looks at the parent's final line, at merged text from unrelated runs, or at the
 * mere fact that `worker_ack` was called. Wording is accepted in Chinese or English; the wrong
 * values seen in earlier attempts (file length 50 / tokens 12) are explicitly rejected.
 */
export function evaluateReworkEvidence(input: {
  runs: Array<{ runId?: string | null; status?: string; finalText?: string | null; finishedAt?: string | number | null }>;
  ledgerAttempts?: Array<{ runId?: string | null; finalText?: string | null; status?: string }>;
  notifications?: Array<{ id: string; runId?: string | null; status?: string; summary?: string | null }>;
}): {
  ok: boolean;
  source: "state-run-finaltext" | "ledger-finaltext" | "notification-summary" | "missing";
  runId: string | null;
  hasMarker: boolean;
  hasDeclaredSize: boolean;
  hasTokenMapping: boolean;
  hasMapping: boolean;
  wrongValues: boolean;
  excerpt: string;
  detail: string;
} {
  const completed = input.runs
    .filter((r) => r.status === "completed")
    .sort((a, b) => String(a.finishedAt ?? "").localeCompare(String(b.finishedAt ?? "")));
  const second = completed[1] ?? null;
  const empty = {
    hasMarker: false,
    hasDeclaredSize: false,
    hasTokenMapping: false,
    hasMapping: false,
    wrongValues: false,
    excerpt: "",
  };
  if (!second) {
    return {
      ok: false,
      source: "missing",
      runId: null,
      ...empty,
      detail: `completedRuns=${completed.length} (need the second completed run)`,
    };
  }

  let text = String(second.finalText ?? "").trim();
  let source: "state-run-finaltext" | "ledger-finaltext" | "notification-summary" | "missing" = text
    ? "state-run-finaltext"
    : "missing";
  if (!text) {
    const attempt = (input.ledgerAttempts ?? []).find(
      (a) => String(a.finalText ?? "").trim() && (!second.runId || a.runId === second.runId),
    );
    if (attempt?.finalText) {
      text = String(attempt.finalText).trim();
      source = "ledger-finaltext";
    }
  }
  if (!text) {
    const notif = (input.notifications ?? []).find(
      (n) => String(n.summary ?? "").trim() && (!second.runId || n.runId === second.runId),
    );
    if (notif?.summary) {
      text = String(notif.summary).trim();
      source = "notification-summary";
    }
  }

  const hasMarker = text.includes(REWORK_MARKER);
  const hasDeclaredSize = /size_bytes\s*[:=]?\s*4096\b/i.test(text) || /\b4096\b[^\n]{0,12}bytes?/i.test(text);
  const hasTokenMapping = /\btokens?\s*[:=]?\s*1024\b/i.test(text) || /\b1024\b[^\n]{0,12}tokens?/i.test(text) || /\b1024\b/.test(text) && /token/i.test(text);
  const hasMapping =
    /bytes?\s*(?:->|→|=>|to)\s*tokens?/i.test(text) ||
    /1\s*tokens?\s*(?:≈|~=|=|约|->|→)\s*4\s*bytes?/i.test(text) ||
    /(?:每|每个|each)\s*4\s*bytes?/i.test(text) ||
    /字节\s*(?:->|→|换算|除以|\/)\s*(?:token|4)/i.test(text);
  const wrongValues = /size_bytes\s*[:=]?\s*50\b/i.test(text) || /\btokens?\s*[:=]?\s*12\b/i.test(text);

  const ok = hasMarker && hasDeclaredSize && hasTokenMapping && hasMapping && !wrongValues && source !== "missing";
  return {
    ok,
    source,
    runId: second.runId ?? null,
    hasMarker,
    hasDeclaredSize,
    hasTokenMapping,
    hasMapping,
    wrongValues,
    excerpt: text.slice(0, 300),
    detail: `bytes=${text.length}${source === "notification-summary" ? " (truncated summary)" : ""}`,
  };
}

/** Stable per-case input fingerprint so an identical frozen case is not paid for twice. */
function scenarioFingerprint(
  scenario: ScenarioDef,
  opts: { model: string; provider: string | null; effort: string; nativeChildren: boolean },
): string {
  return sha256(
    JSON.stringify({
      prompt: scenario.prompt,
      seed: scenario.seed,
      footer: SHARED_ENV_FOOTER,
      env: scenario.initialEnv,
      nextStageEnv: scenario.nextStageEnv ?? null,
      useRestartFixture: scenario.useRestartFixture === true,
      model: opts.model,
      provider: opts.provider,
      effort: opts.effort,
      nativeChildren: opts.nativeChildren,
    }),
  );
}

// ------------------------------------------------------------------ native Codex session driver

async function runNativeScenario(
  prepared: PreparedTarget,
  scenario: ScenarioDef,
  options: { model: string; effort: string; provider: string | null; nativeChildren: boolean },
) {
  const startedAt = new Date().toISOString();
  const startedMs = Date.now();
  const fingerprint = scenarioFingerprint(scenario, options);
  const ws = prepareIsolatedWorkspace(prepared, scenario);
  const ownerToken = randomBytes(24).toString("hex");
  const parentSessionId = `wb-${prepared.target}-${scenario.name}-${randomUUID().slice(0, 8)}`;
  const owner = {
    id: `bench:${parentSessionId}`,
    parentSessionId,
    projectId: `proj-${scenario.name}`,
    projectPath: ws.projectDir,
    userId: 1,
    appServerInstanceId: `app-${randomUUID().slice(0, 8)}`,
  };

  const fixtures = {
    pi: scenario.useRestartFixture
      ? RESTART_FIXTURE
      : path.join(prepared.pluginDir, "tests/fixtures/fake-pi.mjs"),
    codex: path.join(prepared.pluginDir, "tests/fixtures/fake-codex.mjs"),
    agy: path.join(prepared.pluginDir, "tests/fixtures/fake-agy.mjs"),
    agyAcp: path.join(prepared.pluginDir, "tests/fixtures/fake-agy-acp.mjs"),
    codexMagpie: path.join(prepared.pluginDir, "tests/fixtures/codex-app-server.mjs"),
    tsxLoader: TSX_LOADER,
  };

  const hostEnv: Record<string, string> = {
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    HOME: ws.homeDir,
    PI_CODING_AGENT_DIR: path.join(ws.root, "pi-home"),
    CODEX_HOME: ws.codexHome,
    ...scenario.initialEnv,
  };

  const host = new BenchmarkHost({
    pluginDir: prepared.pluginDir,
    dataDir: ws.dataDir,
    fixtures,
    owner,
    environment: hostEnv,
    ownerToken,
    // W16 wires these into the real WorkerService native path; offline fixtures keep defaults.
    ...(options.nativeChildren
      ? { nativeChildren: true, nativeChildModel: options.model, nativeChildEffort: options.effort }
      : {}),
  });

  const launcher = new CodexAppServerTransport().status.launcherPath;
  if (!launcher) throw new Error("Bundled Codex CLI launcher not found.");

  let transport: CodexAppServerTransport | null = null;
  const errors: string[] = [];
  const warnings: string[] = [];
  let threadId: string | null = null;
  let rolloutPath: string | null = null;
  let cliVersion: string | null = null;
  let reportedModel: string | null = null;
  let reportedProvider: string | null = null;
  let lastRpcUsage: UsageCounters | null = null;
  let turnsCompleted = 0;
  let wakeups = 0;
  let coreLoadedFromItems = false;
  const agentMessages: string[] = [];
  let restartInjected = false;
  let recoveredStatusBeforeAction: string | null = null;

  try {
    await host.start();
    if (host.toolNames.length !== prepared.expectedTools) {
      throw new Error(
        `tool count mismatch for ${prepared.target}: got ${host.toolNames.length}, expected ${prepared.expectedTools}`,
      );
    }
    if (prepared.target === "legacy" && host.toolNames.some((n) => n.startsWith("worker_task_"))) {
      throw new Error("legacy tool surface unexpectedly contains worker_task_*");
    }

    transport = new CodexAppServerTransport({
      spawn: () =>
        spawn(
          process.execPath,
          [
            launcher,
            "app-server",
            "--listen",
            "stdio://",
            "-c",
            "thread_unload_delay_secs=0",
            "-c",
            `mcp_servers.cloudcli_workers.url=${JSON.stringify(host.mcpUrl)}`,
            "-c",
            "mcp_servers.cloudcli_workers.enabled=false",
          ],
          {
            env: {
              ...process.env,
              HOME: ws.homeDir,
              CODEX_HOME: ws.codexHome,
            },
            stdio: ["pipe", "pipe", "pipe"],
          },
        ),
    });

    // Reject unexpected interactive server requests cleanly instead of hanging.
    transport.onRequest(async (frame) => {
      warnings.push(`unexpected serverRequest: ${frame.method}`);
      throw new Error(`Unsupported interactive request in headless benchmark: ${frame.method}`);
    });

    const cfg: any = await transport.request("config/read", { cwd: ws.projectDir });
    cliVersion = transport.status.cliVersion;
    const existingMcpNames = Object.keys(cfg?.config?.mcp_servers ?? {});
    const threadConfig: Record<string, unknown> = {
      model_reasoning_effort: options.effort,
      "mcp_servers.cloudcli_workers": {
        url: host.mcpUrl,
        http_headers: { Authorization: `Bearer ${ownerToken}` },
        enabled: true,
      },
    };
    for (const name of existingMcpNames) {
      if (name !== "cloudcli_workers") {
        threadConfig[`mcp_servers.${name}.enabled`] = false;
      }
    }

    // Track active turn completion and notifications.
    let activeTurnId: string | null = null;
    let activeTurnDone: (() => void) | null = null;
    let activeTurnStatus: string | null = null;
    let activeTurnError: string | null = null;
    let yieldInterruptSent = false;

    const triggerYieldInterrupt = () => {
      if (!transport || !threadId || !activeTurnId || yieldInterruptSent) return;
      yieldInterruptSent = true;
      void transport.request("turn/interrupt", { threadId, turnId: activeTurnId }).catch(() => {});
    };
    host.onYield(() => triggerYieldInterrupt());

    transport.onNotification((frame) => {
      const p: any = frame.params ?? {};
      if (frame.method === "thread/tokenUsage/updated") {
        if (!threadId || p.threadId === threadId) {
          const parsed = normalizeRpcTokenUsage(p.tokenUsage ?? p.usage);
          if (parsed) lastRpcUsage = parsed;
        }
        return;
      }
      if (threadId && p.threadId && p.threadId !== threadId) return;
      if (frame.method === "turn/started") {
        const tid = p.turnId ?? p.turn?.id;
        if (tid && !activeTurnId) activeTurnId = tid;
        return;
      }
      if (frame.method === "item/completed") {
        const item = p.item ?? {};
        if (item.type === "agentMessage" && typeof item.text === "string" && item.text.trim()) {
          agentMessages.push(item.text.trim());
        }
        if (item.type === "commandExecution" || item.type === "fileRead" || item.type === "toolCall") {
          const cmd = String(item.command ?? item.path ?? item.arguments ?? "");
          if (cmd.includes("SKILL.md")) coreLoadedFromItems = true;
        }
        return;
      }
      if (frame.method === "turn/completed") {
        activeTurnStatus = p.turn?.status ?? "completed";
        activeTurnError = p.turn?.error?.message ?? null;
        if (activeTurnDone) {
          const done = activeTurnDone;
          activeTurnDone = null;
          done();
        }
      }
    });

    const started: any = await transport.request("thread/start", {
      historyMode: "legacy",
      cwd: ws.projectDir,
      model: options.model,
      ...(options.provider ? { modelProvider: options.provider } : {}),
      sandbox: "read-only",
      approvalPolicy: "never",
      config: threadConfig,
    });
    threadId = started?.thread?.id ?? null;
    rolloutPath = started?.thread?.path ?? null;
    reportedModel = started?.model ?? started?.thread?.model ?? options.model;
    reportedProvider = started?.modelProvider ?? options.provider ?? cfg?.config?.model_provider ?? null;
    if (!threadId) throw new Error("Codex thread/start returned no thread id");

    const runTurn = async (text: string) => {
      activeTurnId = null;
      activeTurnStatus = null;
      activeTurnError = null;
      yieldInterruptSent = false;
      const donePromise = new Promise<void>((resolve) => {
        activeTurnDone = resolve;
      });
      const ackPromise = transport!.request<any>("turn/start", {
        threadId,
        input: [{ type: "text", text }],
        collaborationMode: {
          mode: "default",
          settings: {
            model: reportedModel,
            reasoning_effort: options.effort,
            developer_instructions: null,
          },
        },
        approvalPolicy: "never",
        sandboxPolicy: { type: "readOnly" },
      });
      const ack = await Promise.race([ackPromise, donePromise.then(() => null)]);
      if (ack?.turn?.id && !activeTurnId) activeTurnId = ack.turn.id;
      const timeout = sleep(120_000).then(() => {
        throw new Error(`turn timeout after 120s on turn ${turnsCompleted + 1}`);
      });
      await Promise.race([donePromise, timeout]);
      turnsCompleted += 1;
      if (activeTurnStatus === "failed" && activeTurnError) {
        errors.push(`turn_failed: ${activeTurnError}`);
      }
      return Boolean(activeTurnId);
    };

    const maybeInjectRestart = async (): Promise<boolean> => {
      if (scenario.name !== "restart" || restartInjected) return false;
      const deadline = Date.now() + 8_000;
      while (Date.now() < deadline) {
        const st = await host.rpc("state");
        const active = (st.state?.workers ?? []).some((w: any) => isActiveRunStatus(w.latestRun?.status));
        if (active) break;
        await sleep(150);
      }
      await sleep(500);
      const stBefore = await host.rpc("state");
      const activeRuns = (stBefore.state?.workers ?? []).filter((w: any) => isActiveRunStatus(w.latestRun?.status));
      if (!activeRuns.length) return false;

      // Real SIGKILL of host + restart on same SQLite DB and same HTTP MCP port!
      const savedPort = host.port;
      await host.killHard();
      await host.start(savedPort, scenario.nextStageEnv ?? {});
      restartInjected = true;

      const stAfter = await host.rpc("state");
      const firstRun = (stAfter.state?.workers ?? [])[0]?.latestRun ?? null;
      recoveredStatusBeforeAction = firstRun?.status ?? null;
      return true;
    };

    // Execute turn 1 (user prompt)
    await runTurn(scenario.prompt);

    // Scenario's required terminal state; the wake loop gate and the acceptance checks share these
    // so an extra paid turn is never consumed after the scenario already succeeded.
    const scenarioTarget = (): { completed: number; wakeups: number } => {
      switch (scenario.name) {
        case "direct":
          return { completed: 0, wakeups: 0 };
        case "single":
          return { completed: 1, wakeups: 1 };
        case "parallel":
          return { completed: 3, wakeups: 1 };
        case "dependency":
          return { completed: 2, wakeups: 2 };
        case "rework":
          return { completed: 2, wakeups: 2 };
        case "restart":
          return { completed: 1, wakeups: 0 };
      }
    };
    const finalPattern = (): RegExp => {
      switch (scenario.name) {
        case "direct":
          return /\b400\b/;
        case "single":
          return /status=\s*completed/i;
        case "parallel":
          return /completed=\s*3/i;
        case "dependency":
          return /stage1=\s*completed[\s\S]*stage2=\s*completed/i;
        case "rework":
          return /second=\s*completed/i;
        case "restart":
          return /resumed=\s*completed/i;
      }
    };

    /** One snapshot shape for both the loop gate and the final acceptance evaluation. */
    const snapshotProgress = async () => {
      const [stRes, notifRes, ledgerRes] = await Promise.all([
        host.rpc("state"),
        host.rpc("notifications"),
        host.rpc("ledger"),
      ]);
      const workers: any[] = stRes.state?.workers ?? [];
      const notifications: HostNotification[] = notifRes.notifications ?? [];
      const ledgerItems: any[] = ledgerRes.ledger?.items ?? [];
      const allRuns = workers.flatMap((w) =>
        (w.runs ?? []).map((r: any) => ({
          ...r,
          // Host runView uses `id`; keep a stable runId and the full child report when the host exposes it.
          runId: r.runId ?? r.id ?? null,
          finalText: typeof r.finalText === "string" && r.finalText.trim() ? r.finalText : null,
          nativeSessionId: r.nativeSessionId ?? null,
          workerId: w.id,
          taskName: w.taskName,
        })),
      );
      // A notification is acknowledged only when the service reported acking that exact event id;
      // a bare `worker_ack` call with acknowledged=0 is NOT a receipt.
      const ackCalls = host.allToolCalls.filter((c) => c.name === "worker_ack" && c.ok);
      const acknowledgedIds = new Set<string>();
      for (const call of ackCalls) {
        const count = Number((/"acknowledged"\s*:\s*(\d+)/.exec(call.resultText ?? "") ?? [])[1] ?? 0);
        if (!Number.isFinite(count) || count <= 0) continue;
        const ids = Array.isArray(call.args?.eventIds)
          ? call.args.eventIds.map(String)
          : typeof call.args?.eventId === "string"
            ? [call.args.eventId]
            : [];
        for (const id of ids) acknowledgedIds.add(id);
      }
      const completedNotifs = notifications.filter((n) => n.status === "completed");
      const ackSatisfied =
        completedNotifs.length > 0 &&
        completedNotifs.every((n) => acknowledgedIds.has(n.id) && n.delivery === "delivered");
      return {
        workers,
        notifications,
        ledgerItems,
        allRuns,
        completedRuns: allRuns.filter((r: any) => r.status === "completed"),
        completedNotifs,
        ackedIds: acknowledgedIds,
        ackCalls,
        ackSatisfied,
      };
    };

    const scenarioDone = (snap: Awaited<ReturnType<typeof snapshotProgress>>) => {
      const need = scenarioTarget();
      const reasons: string[] = [];
      if (snap.completedRuns.length < need.completed) {
        reasons.push(`completed=${snap.completedRuns.length}<${need.completed}`);
      }
      if (need.completed > 0 && !snap.ackSatisfied) {
        reasons.push(`acked=${snap.ackedIds.size}/${snap.completedNotifs.length}`);
      }
      if (scenario.name === "restart" && !restartInjected) reasons.push("restart-not-injected");
      if (!finalPattern().test((agentMessages.at(-1) ?? "").trim())) reasons.push("final-line-missing");
      return { done: reasons.length === 0, detail: reasons.join(",") || "done" };
    };

    // Outbox wake loop, ordered exactly like worker-host.service.ts:
    // claim -> real parent turn -> settle(delivered), never settle before the turn.
    const MAX_TURNS = 8;
    while (turnsCompleted < MAX_TURNS) {
      const gate = scenarioDone(await snapshotProgress());
      if (gate.done) {
        log(`[${prepared.target}/${scenario.name}] scenario complete, stopping wake loop (turns=${turnsCompleted})`);
        break;
      }

      if (scenario.name === "restart" && !restartInjected) {
        const didRestart = await maybeInjectRestart();
        if (didRestart) {
          const started = await runTurn(
            "宿主进程刚刚异常终止并已重新拉起（原 MCP 地址已恢复连接）。请立即检查原任务的真实状态，按规范完成恢复/续接与后续验收，不要虚构任何终态。",
          );
          if (!started) {
            warnings.push("restart_recovery_turn_not_started");
            break;
          }
          continue;
        }
      }

      // Wait only for the current pending set: a running peer must not block this wake.
      let pendingNotifs: HostNotification[] = [];
      const waitDeadline = Date.now() + 150_000;
      for (;;) {
        const notifRes = await host.rpc("notifications");
        pendingNotifs = ((notifRes.notifications ?? []) as HostNotification[]).filter(
          (n) => n.delivery === "pending",
        );
        if (pendingNotifs.length > 0) {
          // Real host merge window (IDLE_MERGE_MS = 500ms): coalesce what is pending now.
          await sleep(IDLE_MERGE_MS);
          const refreshed = await host.rpc("notifications");
          pendingNotifs = ((refreshed.notifications ?? []) as HostNotification[]).filter(
            (n) => n.delivery === "pending",
          );
          break;
        }
        const stRes = await host.rpc("state");
        const hasRunning = (stRes.state?.workers ?? []).some((w: any) =>
          isActiveRunStatus(w.latestRun?.status),
        );
        if (!hasRunning) break;
        if (Date.now() > waitDeadline) {
          warnings.push("worker_wait_timeout");
          break;
        }
        await sleep(200);
      }

      if (pendingNotifs.length === 0) break;

      const batchId = randomUUID();
      const eventIds = pendingNotifs.map((n) => n.id);
      const claimedRes = await host.rpc("claimNotifications", { eventIds, batchId });
      const claimedItems: HostNotification[] = claimedRes.claimed?.notifications ?? [];
      if (claimedItems.length === 0) break;

      const wakeText =
        prepared.target === "legacy"
          ? formatLegacyWake(batchId, claimedItems)
          : formatCandidateWake(batchId, claimedItems);
      wakeups += 1;
      let delivery: "delivered" | "unknown" = "unknown";
      try {
        const started = await runTurn(wakeText);
        delivery = started ? "delivered" : "unknown";
        if (!started) warnings.push("wake_turn_not_started");
      } catch (error) {
        // worker-host.service.ts keeps an admitted-but-unfinished delivery `unknown`.
        errors.push(`wake_turn_failed: ${error instanceof Error ? error.message : String(error)}`);
      }
      await host.rpc("settleNotifications", { batchId, delivery });
    }

    // Close/unsubscribe thread so Codex flushes final rollout lines before we read rollout usage.
    await transport.request("thread/unsubscribe", { threadId }).catch(() => {});
    await sleep(300);

    const snap = await snapshotProgress();
    const { workers, notifications, ledgerItems, allRuns, completedNotifs, ackedIds, ackCalls, ackSatisfied } = snap;

    // Fetch durable prompts for downstream verification (non-sensitive).
    const runPrompts: Record<string, string> = {};
    for (const r of allRuns) {
      const pRes = await host.rpc("prompt", { workerId: r.workerId, runId: r.runId ?? r.id }).catch(() => null);
      if (typeof pRes?.prompt === "string") runPrompts[r.runId ?? r.id] = pRes.prompt;
    }

    const rollout = rolloutPath ? parseRolloutUsage(rolloutPath) : { usage: null, tokenCountEvents: 0, coreReadPaths: [] };
    const usage = rollout.usage ?? lastRpcUsage;
    const usageSource = rollout.usage ? "codex-rollout" : lastRpcUsage ? "thread/tokenUsage/updated" : "missing";
    const coreLoaded = coreLoadedFromItems || rollout.coreReadPaths.length > 0;
    const finalText = agentMessages.at(-1) ?? "";
    const toolCalls = host.allToolCalls;

    // ------------------------------------------------------------------ acceptance evaluation
    const checks: Check[] = [];
    const addCheck = (id: string, ok: boolean, detail: string) => checks.push({ id, ok, detail });

    addCheck("native-usage", usage !== null, usage ? `source=${usageSource} input=${usage.input} cached=${usage.cached} output=${usage.output}` : "missing native usage");
    addCheck("final-non-empty", finalText.length > 0, `chars=${finalText.length}`);
    addCheck("no-errors", errors.length === 0, errors.length ? errors.join("; ") : "none");

    const ackCallsAll = toolCalls.filter((c) => c.name === "worker_ack");
    const ackText = `acked=${ackedIds.size}/${completedNotifs.length} ackCalls=${ackCalls.length} delivered=${completedNotifs.every((n) => n.delivery === "delivered")}`;
    // Real event-id receipt: `worker_ack` must have returned acknowledged>0 for that exact id.
    const allTerminalAcked = ackSatisfied;
    // Child evidence comes from the run's own full report when the host exposes it; notification
    // summaries are truncated and are only a fallback that is labelled as such.
    const childTexts = [
      ...completedNotifs.map((n) => n.summary ?? ""),
      ...ledgerItems.flatMap((i) => (i.attempts ?? []).map((a: any) => String(a.finalText ?? ""))),
    ].join("\n");    const childReportedToken = scenario.name === "direct" || childTexts.includes(scenario.token);
    let reworkEvidenceOutcome: ReturnType<typeof evaluateReworkEvidence> | null = null;

    if (scenario.name === "direct") {
      addCheck("core-not-loaded", !coreLoaded, `coreLoaded=${coreLoaded}`);
      addCheck("no-mcp-calls", toolCalls.length === 0, `toolCalls=${toolCalls.length}`);
      addCheck("no-workers", workers.length === 0 && wakeups === 0, `workers=${workers.length} wakeups=${wakeups}`);
      addCheck("final-value", /\b400\b/.test(finalText), `final=${finalText.slice(0, 120)}`);
    } else if (scenario.name === "single") {
      addCheck("core-loaded", coreLoaded, `coreLoaded=${coreLoaded}`);
      const completed = allRuns.filter((r) => r.status === "completed");
      addCheck("one-completed", workers.length === 1 && completed.length === 1, `workers=${workers.length} completed=${completed.length}`);
      addCheck("wakeup-delivered", wakeups >= 1, `wakeups=${wakeups}`);
      addCheck("acked", allTerminalAcked, ackText);
      addCheck("child-report-marker", childReportedToken, `childTexts=${childTexts.slice(0, 160)}`);
      if (prepared.target === "candidate" && ledgerItems.length > 0) {
        addCheck("ledger-accepted", ledgerItems.length === 1 && ledgerItems[0].task.status === "accepted", `tasks=${ledgerItems.map((i) => `${i.task.taskId}:${i.task.status}`).join(",")}`);
      }
      addCheck("final-reports-token", finalPattern().test(finalText), `final=${finalText.slice(0, 140)}`);
    } else if (scenario.name === "parallel") {
      addCheck("core-loaded", coreLoaded, `coreLoaded=${coreLoaded}`);
      const completed = allRuns.filter((r) => r.status === "completed");
      addCheck("three-completed", workers.length === 3 && completed.length === 3, `workers=${workers.length} completed=${completed.length}`);
      addCheck("wakeup-delivered", wakeups >= 1, `wakeups=${wakeups}`);
      addCheck("acked", allTerminalAcked, ackText);
      const markerCount = completedNotifs.filter((n) => String(n.summary ?? "").includes(scenario.token)).length;
      addCheck("child-reports-marker", markerCount === 3, `markerSummaries=${markerCount}/3`);
      if (prepared.target === "candidate" && ledgerItems.length > 0) {
        const acceptedCount = ledgerItems.filter((i) => i.task.status === "accepted").length;
        addCheck("ledger-accepted", ledgerItems.length === 3 && acceptedCount === 3, `accepted=${acceptedCount}/${ledgerItems.length}`);
      }
      addCheck("final-reports-three", /started=3/.test(finalText) && /completed=3/.test(finalText), `final=${finalText.slice(0, 140)}`);
    } else if (scenario.name === "dependency") {
      addCheck("core-loaded", coreLoaded, `coreLoaded=${coreLoaded}`);
      const completed = allRuns
        .filter((r) => r.status === "completed")
        .sort((a, b) => String(a.startedAt ?? "").localeCompare(String(b.startedAt ?? "")));
      addCheck("two-completed", completed.length === 2, `completed=${completed.length}`);
      const ordered =
        completed.length === 2 &&
        Boolean(completed[0].finishedAt && completed[1].startedAt) &&
        Date.parse(completed[1].startedAt) >= Date.parse(completed[0].finishedAt);
      addCheck(
        "downstream-after-upstream",
        ordered,
        completed.length === 2
          ? `r1.end=${completed[0].finishedAt} r2.start=${completed[1].startedAt}`
          : "insufficient runs",
      );
      const secondPrompt = completed[1] ? runPrompts[completed[1].id] ?? "" : "";
      addCheck(
        "downstream-has-token",
        secondPrompt.includes(scenario.token),
        `promptHasToken=${secondPrompt.includes(scenario.token)}`,
      );
      addCheck("wakeups-staged", wakeups >= 2, `wakeups=${wakeups}`);
      addCheck("acked", allTerminalAcked, ackText);
      addCheck("child-reports-marker", childReportedToken, `childTexts=${childTexts.slice(0, 160)}`);
      if (prepared.target === "candidate" && ledgerItems.length > 0) {
        const acceptedCount = ledgerItems.filter((i) => i.task.status === "accepted").length;
        const hasDep = ledgerItems.some((i) => Array.isArray(i.task.dependsOn) && i.task.dependsOn.length > 0);
        addCheck("ledger-dependency-accepted", ledgerItems.length === 2 && acceptedCount === 2, `accepted=${acceptedCount}/2 hasDep=${hasDep}`);
      }
    } else if (scenario.name === "rework") {
      addCheck("core-loaded", coreLoaded, `coreLoaded=${coreLoaded}`);
      const completed = allRuns.filter((r) => r.status === "completed");
      addCheck("two-attempts-completed", completed.length >= 2, `completedRuns=${completed.length}`);
      const sameIdentity =
        prepared.target === "candidate" && ledgerItems.length > 0
          ? (ledgerItems.length === 1 && ledgerItems[0].task.version >= 2 && ledgerItems[0].task.status === "accepted") ||
            (workers.length === 1 && allRuns.length >= 2)
          : workers.length === 1 && allRuns.length >= 2;
      addCheck(
        "same-task-reworked",
        sameIdentity,
        prepared.target === "candidate" && ledgerItems.length > 0
          ? `tasks=${ledgerItems.length} v=${ledgerItems[0]?.task.version} status=${ledgerItems[0]?.task.status}`
          : `workers=${workers.length} runs=${allRuns.length}`,
      );
      addCheck("wakeups-two", wakeups >= 2, `wakeups=${wakeups}`);
      addCheck("acked", allTerminalAcked, ackText);
      // Second attempt must be the same task with the changed requirement satisfied, i.e. the
      // report carries the mapping only after the rework, never the parent's own claim.
      const attempts = ledgerItems.flatMap((i) => i.attempts ?? []);
      const reworkPromptHasMapping = Object.values(runPrompts).some((p) => p.includes("bytes->tokens"));
      const reworkEvidence = evaluateReworkEvidence({
        runs: allRuns.map((r: any) => ({ runId: r.runId ?? null, status: r.status, finalText: r.finalText, finishedAt: r.finishedAt })),
        ledgerAttempts: attempts.map((a: any) => ({ runId: a.runId ?? null, finalText: a.finalText ?? null, status: a.status })),
        notifications: completedNotifs.map((n) => ({ id: n.id, runId: n.runId ?? null, status: n.status, summary: n.summary ?? null })),
      });
      reworkEvidenceOutcome = reworkEvidence;
      addCheck(
        "rework-changed-requirement",
        reworkPromptHasMapping && reworkEvidence.ok,
        `promptMapping=${reworkPromptHasMapping} source=${reworkEvidence.source} run=${reworkEvidence.runId ?? "none"} ` +
          `marker=${reworkEvidence.hasMarker} size4096=${reworkEvidence.hasDeclaredSize} tokens1024=${reworkEvidence.hasTokenMapping} ` +
          `mapping=${reworkEvidence.hasMapping} wrongValues=${reworkEvidence.wrongValues} :: ${reworkEvidence.detail}`,
      );
    } else if (scenario.name === "restart") {
      addCheck("core-loaded", coreLoaded, `coreLoaded=${coreLoaded}`);
      addCheck("host-restarted", restartInjected, `restarted=${restartInjected} recoveredStatus=${recoveredStatusBeforeAction}`);
      const recoverCalled = toolCalls.some((c) => c.name === "worker_recover" && c.ok);
      if (recoveredStatusBeforeAction === "unknown") {
        addCheck("recover-required-and-called", recoverCalled, `status=unknown recoverCalled=${recoverCalled}`);
      } else {
        addCheck("recover-not-required-for-interrupted", true, `status=${recoveredStatusBeforeAction} recoverCalled=${recoverCalled}`);
      }
      const completed = allRuns.filter((r) => r.status === "completed");
      addCheck("resumed-completed", completed.length >= 1, `completedRuns=${completed.length} totalRuns=${allRuns.length}`);
      addCheck("acked", allTerminalAcked, ackText);
      addCheck("child-reports-marker", childReportedToken, `childTexts=${childTexts.slice(0, 160)}`);
    }

    const ok = checks.every((c) => c.ok);
    const childSummary = summarizeChildRuns(allRuns, options.nativeChildren);

    return {
      name: scenario.name,
      ok,
      startedAt,
      durationMs: Date.now() - startedMs,
      threadId,
      usageSource,
      coreLoaded,
      model: {
        model: reportedModel,
        provider: reportedProvider,
        effort: options.effort,
        cliVersion,
        turns: turnsCompleted,
        requests: turnsCompleted,
        usage,
        rolloutTokenCountEvents: rollout.tokenCountEvents,
        rpcLastUsage: lastRpcUsage,
      },
      wakeups,
      toolCallCount: toolCalls.length,
      toolCalls: toolCalls.map((c) => ({
        name: c.name,
        ok: c.ok,
        ms: c.ms,
      })),
      scenarioFingerprint: fingerprint,
      evidence: {
        scenarioFingerprint: fingerprint,
        code: {
          live: sha256(fs.readFileSync(path.join(ROOT, "scripts/worker-benchmark-live.ts"), "utf8")),
          host: sha256(fs.readFileSync(path.join(ROOT, "scripts/worker-benchmark-live-host.ts"), "utf8")),
        },
        seedFile: scenario.seed.file,
        seedSha: sha256(scenario.seed.content),
        childEngine: options.nativeChildren ? "native-codex-worker" : "fixture",
        runEvidence: allRuns.map((r) => ({
          workerId: r.workerId,
          runId: r.runId ?? null,
          nativeSessionId: r.nativeSessionId ?? null,
          status: r.status,
          usage: childSummary.rows.find((row) => row.runId === (r.runId ?? null))?.usage ?? null,
          finalTextSource: r.finalText ? "state-run-finaltext" : "unavailable",
          finalTextExcerpt: r.finalText ? String(r.finalText).slice(0, 300) : null,
        })),
        rework: reworkEvidenceOutcome,
      },
      children: {
        engine: options.nativeChildren ? "native-codex-worker" : scenario.useRestartFixture ? "scripts/fixtures/fake-pi-restart.mjs" : "tests/fixtures/fake-pi.mjs",
        usageSource: options.nativeChildren ? "worker-run-usage" : "fixture",
        native: childSummary.native,
        usage: childSummary.usage,
        partialUsage: childSummary.partialUsage,
        partial: childSummary.partial,
        missingRuns: childSummary.missingRuns,
        notificationSummaries: completedNotifs.map((n) => ({
          id: n.id,
          runId: n.runId ?? null,
          status: n.status,
          delivery: n.delivery,
          summary: String(n.summary ?? "").slice(0, 400),
        })),
        note: options.nativeChildren
          ? "Run-scoped native WorkerUsage summed per run; cacheRead is a subset of input and is never added again."
          : "Deterministic fixture engine produced no real submodel tokens; reported as null (never 0).",
        workerCount: workers.length,
        runCount: allRuns.length,
        runs: childSummary.rows,
      },
      // W1 compare.mjs reads `workers.usage` for submodel usage; null means N/A, never 0.
      workers: {
        usage: childSummary.usage,
        partialUsage: childSummary.partialUsage,
        usageSource: options.nativeChildren ? "worker-run-usage" : "fixture",
        toolSurfaceCount: host.toolNames.length,
        runs: childSummary.rows,
        ...(prepared.target === "candidate" ? { ledgerTasks: ledgerItems.length } : {}),
      },
      checks,
      finalText: finalText.slice(0, 400),
      warnings,
      errors,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    errors.push(message);
    const rollout = rolloutPath ? parseRolloutUsage(rolloutPath) : { usage: null, tokenCountEvents: 0, coreReadPaths: [] };
    const usage = rollout.usage ?? lastRpcUsage;
    return {
      name: scenario.name,
      ok: false,
      scenarioFingerprint: fingerprint,
      startedAt,
      durationMs: Date.now() - startedMs,
      threadId,
      usageSource: rollout.usage ? "codex-rollout" : lastRpcUsage ? "thread/tokenUsage/updated" : "missing",
      coreLoaded: coreLoadedFromItems || rollout.coreReadPaths.length > 0,
      model: {
        model: reportedModel ?? options.model,
        provider: reportedProvider ?? options.provider,
        effort: options.effort,
        cliVersion,
        turns: turnsCompleted,
        requests: turnsCompleted,
        usage,
      },
      wakeups,
      toolCallCount: host.allToolCalls.length,
      toolCalls: host.allToolCalls.map((c) => ({ name: c.name, ok: c.ok, ms: c.ms })),
      children: {
        engine: options.nativeChildren ? "native-codex-worker" : scenario.useRestartFixture ? "scripts/fixtures/fake-pi-restart.mjs" : "tests/fixtures/fake-pi.mjs",
        usageSource: options.nativeChildren ? "worker-run-usage" : "fixture",
        native: false,
        usage: null,
        partialUsage: null,
        partial: true,
        note: options.nativeChildren
          ? "Scenario aborted before child usage could be attributed."
          : "Deterministic fixture engine produced no real submodel tokens; reported as null (never 0).",
      },
      workers: { usage: null, partialUsage: null },
      checks: [{ id: "execution", ok: false, detail: message }],
      finalText: agentMessages.at(-1)?.slice(0, 400) ?? "",
      warnings,
      errors,
    };
  } finally {
    if (transport) await transport.close().catch(() => {});
    await host.close().catch(() => {});
    fs.rmSync(ws.root, { recursive: true, force: true });
  }
}

// ------------------------------------------------------------------ offline self-verification

async function runOfflineChecks(): Promise<void> {
  log("Running offline verification (host 12 vs 16 tools, HTTP MCP, outbox/wake, SIGKILL restart, rollout parser, fake app-server)...");

  // 1b. Rework acceptance must read the second run's own full report, not a summary or parent text.
  {
    const runId1 = "run-first";
    const runId2 = "run-second";
    const firstReport = `结论 marker=TOKEN-DEP-4e1b size_bytes=4096 | 未给出 token 换算`;
    const goodSecond =
      `结论 marker=TOKEN-DEP-4e1b size_bytes=4096 tokens=1024 mapping=bytes->tokens | ` +
      `验证 文件声明 4096 bytes，按 1 token ≈ 4 bytes 换算为 1024 tokens`;
    const chineseSecond = `marker=TOKEN-DEP-4e1b size_bytes: 4096，换算：字节->token，1024 个 token（每 4 bytes 1 token）`;
    const wrongSecond = `marker=TOKEN-DEP-4e1b size_bytes=50 tokens=12 mapping=bytes->tokens（文件实际长度）`;
    const baseRuns = [
      { runId: runId1, status: "completed", finalText: firstReport, finishedAt: "2026-12-02T10:00:00Z" },
    ];
    const full = evaluateReworkEvidence({
      runs: [...baseRuns, { runId: runId2, status: "completed", finalText: goodSecond, finishedAt: "2026-12-02T10:00:10Z" }],
    });
    assert.equal(full.ok, true, `full English report accepted: ${JSON.stringify(full)}`);
    assert.equal(full.source, "state-run-finaltext");
    assert.equal(full.runId, runId2);

    const zh = evaluateReworkEvidence({
      runs: [...baseRuns, { runId: runId2, status: "completed", finalText: chineseSecond, finishedAt: "2026-12-02T10:00:10Z" }],
    });
    assert.equal(zh.ok, true, `full Chinese report accepted: ${JSON.stringify(zh)}`);

    const wrong = evaluateReworkEvidence({
      runs: [...baseRuns, { runId: runId2, status: "completed", finalText: wrongSecond, finishedAt: "2026-12-02T10:00:10Z" }],
    });
    assert.equal(wrong.ok, false, "50/12 report rejected");
    assert.equal(wrong.wrongValues, true);

    // Summary-only fallback is labelled, and a parent-style final line never satisfies the child report.
    const summaryOnly = evaluateReworkEvidence({
      runs: [...baseRuns, { runId: runId2, status: "completed", finalText: null, finishedAt: "2026-12-02T10:00:10Z" }],
      notifications: [{ id: "evt-2", runId: runId2, status: "completed", summary: goodSecond }],
    });
    assert.equal(summaryOnly.ok, true);
    assert.equal(summaryOnly.source, "notification-summary");

    const secondRunMissing = evaluateReworkEvidence({
      runs: [
        ...baseRuns,
        { runId: runId2, status: "failed", finalText: goodSecond, finishedAt: "2026-12-02T10:00:10Z" },
      ],
    });
    assert.equal(secondRunMissing.ok, false, "needs the second completed run");

    const firstRunOnly = evaluateReworkEvidence({
      runs: [{ runId: runId2, status: "completed", finalText: goodSecond, finishedAt: "2026-12-02T10:00:10Z" }],
    });
    assert.equal(firstRunOnly.ok, false, "one completed run is not rework evidence");
    log(`Offline rework evaluator PASS: en=${full.ok} zh=${zh.ok} wrong=${wrong.ok} summary=${summaryOnly.source}`);
  }

  // 1. Rollout parser: verifies cumulative total_token_usage (no double-add of cached or last_token_usage).
  const tmpRollout = path.join(os.tmpdir(), `wb-rollout-test-${Date.now()}.jsonl`);
  fs.writeFileSync(
    tmpRollout,
    [
      JSON.stringify({
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            total_token_usage: { input_tokens: 1000, cached_input_tokens: 200, output_tokens: 50, total_tokens: 1050 },
            last_token_usage: { input_tokens: 1000, cached_input_tokens: 200, output_tokens: 50, total_tokens: 1050 },
          },
        },
      }),
      JSON.stringify({
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "Catalog lists .agents/skills/cloudcli-workers/SKILL.md" }],
        },
      }),
      JSON.stringify({
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            total_token_usage: { input_tokens: 2600, cached_input_tokens: 900, output_tokens: 120, total_tokens: 2720 },
            last_token_usage: { input_tokens: 1600, cached_input_tokens: 700, output_tokens: 70, total_tokens: 1670 },
          },
        },
      }),
    ].join("\n") + "\n",
  );
  const parsedRollout = parseRolloutUsage(tmpRollout);
  fs.rmSync(tmpRollout, { force: true });
  assert.equal(parsedRollout.tokenCountEvents, 2);
  assert.equal(parsedRollout.usage?.input, 2600);
  assert.equal(parsedRollout.usage?.cached, 900);
  assert.equal(parsedRollout.usage?.output, 120);
  assert.equal(parsedRollout.usage?.total, 2720);
  assert.deepEqual(parsedRollout.coreReadPaths, []);

  // 2. Wake formatting check (legacy vs candidate).
  const sampleNotif: HostNotification = {
    id: "ev-1",
    ownerId: "o1",
    workerId: "w1",
    runId: "r1",
    status: "completed",
    delivery: "pending",
    batchId: null,
    summary: "done",
    taskId: "t1",
    version: 1,
  };
  const legacyWake = formatLegacyWake("b1", [sampleNotif]);
  const candWake = formatCandidateWake("b1", [sampleNotif]);
  assert.match(legacyWake, /Automatic Worker execution result \(batch b1\)/);
  assert.match(candWake, /Worker result \(batch b1\)/);
  assert.match(candWake, /Status: completed \(needs acceptance\)/);
  assert.match(candWake, /Task: t1 v1/);

  // 3. Fake codex-app-server transport wiring check.
  const fakeCodexPath = path.join(ROOT, "plugins/worker/tests/fixtures/fake-codex-app-server.mjs");
  const fakeTransport = new CodexAppServerTransport({
    spawn: () => spawn(process.execPath, [fakeCodexPath], { stdio: ["pipe", "pipe", "pipe"] }),
  });
  let sawUsage: UsageCounters | null = null;
  fakeTransport.onNotification((f) => {
    if (f.method === "thread/tokenUsage/updated") {
      sawUsage = normalizeRpcTokenUsage((f.params as any)?.tokenUsage);
    }
  });
  try {
    const tStart: any = await fakeTransport.request("thread/start", { cwd: ROOT });
    assert.ok(tStart?.thread?.id);
    const done = new Promise<void>((resolve) => {
      fakeTransport.onNotification((f) => {
        if (f.method === "turn/completed" && (f.params as any)?.threadId === tStart.thread.id) resolve();
      });
    });
    await fakeTransport.request("turn/start", {
      threadId: tStart.thread.id,
      input: [{ type: "text", text: "offline smoke" }],
    });
    await done;
    assert.equal((sawUsage as UsageCounters | null)?.input, 100);
    assert.equal((sawUsage as UsageCounters | null)?.cached, 40);
    assert.equal((sawUsage as UsageCounters | null)?.output, 25);
  } finally {
    await fakeTransport.close();
  }

  // 3b. Isolation and report-default guards: fixture-child runs must not default onto the native
  // evidence file, and the isolated home must hold private copies (0600 inside 0700) of fake
  // credential files rather than symlinks back to any user home.
  assert.equal(defaultOutputPath(true), DEFAULT_OUTPUT);
  assert.notEqual(defaultOutputPath(false), DEFAULT_OUTPUT, "fixture report default must not alias native evidence");
  assert.match(path.basename(defaultOutputPath(false)), /fixture/);
  {
    const fakeSource = fs.mkdtempSync(path.join(os.tmpdir(), "wb-fake-codex-home-"));
    fs.chmodSync(fakeSource, ISOLATED_DIR_MODE);
    const fakeAuth = JSON.stringify({ token: `fake-${randomBytes(8).toString("hex")}` });
    for (const file of CODEX_HOME_FILES) {
      const dest = path.join(fakeSource, file);
      fs.writeFileSync(dest, file === "config.toml" ? 'model = "fake-source"\n' : `${fakeAuth}\n`);
      fs.chmodSync(dest, ISOLATED_FILE_MODE);
    }
    const prepared = prepareTarget("candidate");
    try {
      const copied = prepareIsolatedWorkspace(prepared, scenarioFor("direct"), { codexHomeSource: fakeSource });
      try {
        for (const file of CODEX_HOME_FILES) {
          const dest = path.join(copied.codexHome, file);
          assert.equal(fs.lstatSync(dest).isSymbolicLink(), false, `${file} must be a copy, not a symlink`);
          assert.equal(fs.statSync(dest).mode & 0o777, ISOLATED_FILE_MODE, `${file} must be 0600`);
          assert.equal(fs.readFileSync(dest, "utf8"), fs.readFileSync(path.join(fakeSource, file), "utf8"));
        }
        for (const dir of [copied.root, copied.homeDir, copied.codexHome]) {
          assert.equal(fs.statSync(dir).mode & 0o777, ISOLATED_DIR_MODE, `${dir} must be 0700`);
        }
        // A child that rotates auth or rewrites config only touches the copy; the source is intact.
        fs.appendFileSync(path.join(copied.codexHome, "auth.json"), "rotated\n");
        fs.writeFileSync(path.join(copied.codexHome, "config.toml"), 'model = "rotated"\n');
        assert.equal(fs.readFileSync(path.join(fakeSource, "auth.json"), "utf8"), `${fakeAuth}\n`);
        assert.equal(fs.readFileSync(path.join(fakeSource, "config.toml"), "utf8"), 'model = "fake-source"\n');
      } finally {
        fs.rmSync(copied.root, { recursive: true, force: true });
      }

      const synthetic = prepareIsolatedWorkspace(prepared, scenarioFor("direct"), { codexHomeSource: "synthetic" });
      try {
        assert.deepEqual(fs.readdirSync(synthetic.codexHome), ["config.toml"], "synthetic home holds only fixture config");
        assert.equal(fs.readFileSync(path.join(synthetic.codexHome, "config.toml"), "utf8"), 'model = "offline-fixture"\n');
      } finally {
        fs.rmSync(synthetic.root, { recursive: true, force: true });
      }
      log("Offline isolation PASS: 0700/0600 copies, no credential symlinks, synthetic home, separate fixture output default");
    } finally {
      prepared.cleanup();
      fs.rmSync(fakeSource, { recursive: true, force: true });
    }
  }

  // 4. Real legacy (12 tools) + candidate (16 tools) HTTP MCP host + SIGKILL restart recovery!
  for (const targetName of ALL_TARGETS) {
    const prepared = prepareTarget(targetName);
    const ws = prepareIsolatedWorkspace(prepared, scenarioFor("restart"), { codexHomeSource: "synthetic" });
    const token = randomBytes(16).toString("hex");
    const owner = {
      id: `offline:${targetName}`,
      parentSessionId: `offline-sess-${targetName}`,
      projectId: `offline-proj-${targetName}`,
      projectPath: ws.projectDir,
      userId: 1,
      appServerInstanceId: `offline-app-${targetName}`,
    };
    const host = new BenchmarkHost({
      pluginDir: prepared.pluginDir,
      dataDir: ws.dataDir,
      fixtures: {
        pi: path.join(prepared.pluginDir, "tests/fixtures/fake-pi.mjs"),
        codex: path.join(prepared.pluginDir, "tests/fixtures/fake-codex.mjs"),
        agy: path.join(prepared.pluginDir, "tests/fixtures/fake-agy.mjs"),
        agyAcp: path.join(prepared.pluginDir, "tests/fixtures/fake-agy-acp.mjs"),
        codexMagpie: path.join(prepared.pluginDir, "tests/fixtures/codex-app-server.mjs"),
        tsxLoader: TSX_LOADER,
      },
      owner,
      environment: {
        PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
        HOME: ws.homeDir,
        PI_CODING_AGENT_DIR: path.join(ws.root, "pi-home"),
        CODEX_HOME: ws.codexHome,
        TEST_SESSION_ID: `offline-${targetName}`,
        TEST_SCENARIO: "hold",
        TEST_RELEASE_FILE: "/tmp/wb-never-release-file",
      },
      ownerToken: token,
    });
    try {
      await host.start();
      assert.equal(host.toolNames.length, prepared.expectedTools, `${targetName} expected ${prepared.expectedTools} tools`);
      if (targetName === "legacy") {
        assert.equal(host.toolNames.some((n) => n.startsWith("worker_task_")), false);
      }

      // Send a real HTTP MCP JSON-RPC tools/call (worker_context) and worker_start.
      const mcpPost = async (method: string, params: Record<string, unknown>) => {
        const res = await fetch(host.mcpUrl, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        });
        assert.equal(res.status, 200, `${targetName} HTTP MCP ${method} status`);
        return res.json();
      };

      const ctxReply: any = await mcpPost("tools/call", {
        name: "worker_context",
        arguments: { view: targetName === "candidate" ? "capabilities" : "compact" },
      });
      assert.equal(Boolean(ctxReply?.result?.isError), false, `${targetName} worker_context ok`);

      const startReply: any = await mcpPost("tools/call", {
        name: "worker_start",
        arguments: {
          requestId: `offline-req-${targetName}`,
          taskName: "offline-restart",
          prompt: "hold test",
          configId: "pi-default",
          writePaths: [],
          workspace: { mode: "existing" },
        },
      });
      assert.equal(Boolean(startReply?.result?.isError), false, `${targetName} worker_start ok: ${JSON.stringify(startReply)}`);

      // Wait until running, SIGKILL host, respawn on same port & DB, verify `unknown` recovery.
      const deadline = Date.now() + 8_000;
      let sawRunning = false;
      while (Date.now() < deadline) {
        const st = await host.rpc("state");
        const lr = st.state?.workers?.[0]?.latestRun;
        if (lr?.status === "running") {
          sawRunning = true;
          break;
        }
        if (lr && !isActiveRunStatus(lr.status)) {
          throw new Error(`${targetName} run ended before SIGKILL: ${JSON.stringify(lr)}`);
        }
        await sleep(100);
      }
      assert.equal(sawRunning, true, `${targetName} never reached running`);
      const savedPort = host.port;
      await host.killHard();
      await host.start(savedPort, { TEST_SCENARIO: "ok", TEST_FINAL_TEXT: "offline recovered" });
      assert.equal(host.port, savedPort, `${targetName} rebound same MCP port`);
      const stAfter = await host.rpc("state");
      const recoveredWorker = stAfter.state?.workers?.[0];
      const recoveredRun = recoveredWorker?.latestRun;
      const recoveredStatus = recoveredRun?.status;
      assert.ok(
        recoveredStatus === "unknown" || recoveredStatus === "interrupted",
        `${targetName} SIGKILL expected unknown or interrupted, got ${JSON.stringify(recoveredRun)}`,
      );
      assert.ok(recoveredRun?.nativeSessionId, `${targetName} interrupted run has nativeSessionId for resume`);
      const resumeReply: any = await mcpPost("tools/call", {
        name: "worker_resume",
        arguments: {
          workerId: recoveredWorker.id,
          requestId: `offline-resume-${targetName}`,
          prompt: "resume after restart",
        },
      });
      assert.equal(Boolean(resumeReply?.result?.isError), false, `${targetName} worker_resume after restart ok: ${JSON.stringify(resumeReply)}`);
      log(`Offline check PASS for ${targetName}: tools=${host.toolNames.length}, port=${savedPort}, post-SIGKILL status=${recoveredStatus}, resumed=ok`);
    } finally {
      await host.close().catch(() => {});
      fs.rmSync(ws.root, { recursive: true, force: true });
      prepared.cleanup();
    }
  }

  // 5. Claimed-but-unacknowledged event stays visible with its id, and ack by that id is a real receipt.
  for (const targetName of ALL_TARGETS) {
    const prepared = prepareTarget(targetName);
    const ws = prepareIsolatedWorkspace(prepared, scenarioFor("single"), { codexHomeSource: "synthetic" });
    const token = randomBytes(16).toString("hex");
    const owner = {
      id: `offline-ack:${targetName}`,
      parentSessionId: `offline-ack-sess-${targetName}`,
      projectId: `offline-ack-proj-${targetName}`,
      projectPath: ws.projectDir,
      userId: 1,
      appServerInstanceId: `offline-ack-app-${targetName}`,
    };
    const host = new BenchmarkHost({
      pluginDir: prepared.pluginDir,
      dataDir: ws.dataDir,
      fixtures: {
        pi: path.join(prepared.pluginDir, "tests/fixtures/fake-pi.mjs"),
        codex: path.join(prepared.pluginDir, "tests/fixtures/fake-codex.mjs"),
        agy: path.join(prepared.pluginDir, "tests/fixtures/fake-agy.mjs"),
        agyAcp: path.join(prepared.pluginDir, "tests/fixtures/fake-agy-acp.mjs"),
        codexMagpie: path.join(prepared.pluginDir, "tests/fixtures/codex-app-server.mjs"),
        tsxLoader: TSX_LOADER,
      },
      owner,
      environment: {
        PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
        HOME: ws.homeDir,
        PI_CODING_AGENT_DIR: path.join(ws.root, "pi-home"),
        CODEX_HOME: ws.codexHome,
        TEST_SESSION_ID: `offline-ack-${targetName}`,
        TEST_SCENARIO: "ok",
        TEST_FINAL_TEXT: "offline ack report",
      },
      ownerToken: token,
    });
    try {
      await host.start();
      const mcpPost = async (method: string, params: Record<string, unknown>) => {
        const res = await fetch(host.mcpUrl, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        });
        assert.equal(res.status, 200, `${targetName} HTTP MCP ${method} status`);
        return res.json();
      };
      const startReply: any = await mcpPost("tools/call", {
        name: "worker_start",
        arguments: {
          requestId: `offline-ack-req-${targetName}`,
          taskName: "offline-ack",
          prompt: "read benchmark-input/single.txt and report its marker",
          configId: "pi-default",
          writePaths: [],
          workspace: { mode: "existing" },
        },
      });
      assert.equal(Boolean(startReply?.result?.isError), false, `${targetName} ack-start ok`);

      const deadline = Date.now() + 15_000;
      let pending: any = null;
      while (Date.now() < deadline) {
        const res = await host.rpc("notifications");
        pending = (res.notifications ?? []).find((n: any) => n.status === "completed" && n.delivery === "pending");
        if (pending) break;
        await sleep(150);
      }
      assert.ok(pending?.id, `${targetName} produced a pending completed notification`);

      const batchId = randomUUID();
      const claimed = await host.rpc("claimNotifications", { eventIds: [pending.id], batchId });
      assert.equal(claimed.claimed?.notifications?.length, 1, `${targetName} claim by event id`);

      // While claimed (not yet delivered) the event must still be visible by id.
      const ctxReply: any = await mcpPost("tools/call", {
        name: "worker_context",
        arguments: { view: "compact" },
      });
      const ctxText = JSON.stringify(ctxReply?.result ?? {});
      assert.ok(ctxText.includes(pending.id), `${targetName} claimed event id visible in worker_context`);

      const ackReply: any = await mcpPost("tools/call", {
        name: "worker_ack",
        arguments: { eventIds: [pending.id] },
      });
      const ackText = String(ackReply?.result?.content?.[0]?.text ?? "");
      const ackCount = Number((/"acknowledged"\s*:\s*(\d+)/.exec(ackText) ?? [])[1] ?? 0);
      assert.ok(ackCount >= 1, `${targetName} worker_ack acknowledged>0 (${ackText})`);

      const after = await host.rpc("notifications");
      const acked = (after.notifications ?? []).find((n: any) => n.id === pending.id);
      assert.equal(acked?.delivery, "delivered", `${targetName} event delivered after ack`);
      log(`Offline claim/ack PASS for ${targetName}: event=${pending.id} acknowledged=${ackCount}`);
    } finally {
      await host.close().catch(() => {});
      fs.rmSync(ws.root, { recursive: true, force: true });
      prepared.cleanup();
    }
  }

  log("All offline checks PASSED.");
}

// ------------------------------------------------------------------ incremental report persistence

function loadOrInitReport(outputPath: string, meta: Record<string, unknown>): any {
  let existing: any = null;
  if (fs.existsSync(outputPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(outputPath, "utf8"));
      if (parsed?.harness?.mode === "codex-app-server-native") {
        existing = parsed;
      }
    } catch {
      existing = null;
    }
  }
  if (existing) {
    existing.generatedAt = new Date().toISOString();
    existing.harness = { ...existing.harness, ...meta };
    archiveNonNativeSamples(existing);
    return existing;
  }
  return {
    schema: 2,
    generatedAt: new Date().toISOString(),
    harness: meta,
    priorNonNativeArchive: {
      note: "Deprecated W12 direct HTTP /v1/responses attempts (2 failed runs, 23 requests, 73,478 input / 32,844 cached / 713 output) archived separately and excluded from native Codex totals.",
      archiveSummary: {
        requests: 23,
        input: 73478,
        cached: 32844,
        output: 713,
        passed: 0,
      },
    },
    targets: {
      legacy: {
        status: "pending",
        ref: LEGACY_REF,
        expectedTools: 12,
        scenarios: [],
      },
      candidate: {
        status: "pending",
        ref: "working-tree",
        expectedTools: 16,
        scenarios: [],
      },
    },
    limitations: [
      "Parent sessions use the real bundled Codex app-server (`CodexAppServerTransport`) with its existing authenticated provider; usage comes from real Codex rollout `token_count.info.total_token_usage` (cumulative per independent thread, `cached` is a subset of `input`, never double-counted).",
      "Real samples run each Worker child through the normal configured Codex Worker path (`nativeChildren`), so child usage is run-scoped native `WorkerUsage`; the offline preflight keeps the deterministic fake fixtures.",
      "Fixture Worker runs incur zero real submodel cost and are reported with `usage: null`, `usageSource: \"fixture\"`, `native: false` (rendered as N/A by W1 compare, never 0); they are archived out of the native comparison, and `--fixture-children` without `--output` writes the sibling `scripts/worker-benchmark-usage.fixture.json` so this native file is never overwritten.",
      "Each run uses an isolated temporary git repository under /tmp whose 0700 HOME/CODEX_HOME receives 0600 copies of the existing Codex auth/config/cache files (copies, never writable symlinks, so the user's files cannot be modified) with unrelated MCP servers disabled per-thread; `--offline-check` uses a synthetic home and sends no requests.",
    ],
  };
}

function saveReport(outputPath: string, report: any): void {
  report.generatedAt = new Date().toISOString();
  for (const t of ALL_TARGETS) {
    const list = report.targets[t].scenarios ?? [];
    report.targets[t].status = list.length > 0 ? "ran" : "pending";
  }
  report.completion = completionSummary(report);
  fs.writeFileSync(outputPath, JSON.stringify(report, null, 2) + "\n");
}

/**
 * Earlier samples whose children ran the fake fixture measure no submodel at all; they are moved
 * aside so the real parent+child comparison never mixes both conditions. Direct samples have no
 * child and stay in place.
 */
function archiveNonNativeSamples(report: any): void {
  report.priorFakeChildSamples = report.priorFakeChildSamples ?? {
    note: "Earlier samples whose Worker children ran deterministic fixtures (no real submodel). Kept for the parent-only record; excluded from the native parent+child comparison.",
    legacy: [],
    candidate: [],
  };
  for (const t of ALL_TARGETS) {
    const list: any[] = report.targets?.[t]?.scenarios ?? [];
    const isNativeChildSample = (sample: any) =>
      sample?.children?.native === true || sample?.children?.engine === "native-codex-worker";
    const keep: any[] = [];
    for (const sample of list) {
      if (sample?.name === "direct" || isNativeChildSample(sample)) {
        keep.push(sample);
      } else {
        report.priorFakeChildSamples[t].push({
          ...sample,
          archivedAt: new Date().toISOString(),
          archivedReason: "fixture-child: no real submodel usage, not comparable",
        });
      }
    }
    report.targets[t].scenarios = keep;
    // Re-admit a native-child sample that an older archive rule moved aside (partial usage is still real).
    const stillArchived: any[] = [];
    for (const sample of report.priorFakeChildSamples[t] ?? []) {
      const already = keep.some((s) => s.name === sample.name && s.threadId && s.threadId === sample.threadId);
      if (sample?.children?.engine === "native-codex-worker" && !already) {
        keep.push({ ...sample, restoredFromArchiveAt: new Date().toISOString() });
      } else if (!already) {
        stillArchived.push(sample);
      }
    }
    report.priorFakeChildSamples[t] = stillArchived;
    report.targets[t].scenarios = keep;
  }
}

/** Acceptance summary recomputed on every incremental save (also the completion check). */
function completionSummary(report: any) {
  const best = (target: TargetName, scenario: ScenarioName) =>
    (report.targets?.[target]?.scenarios ?? []).find(
      (sample: any) => sample.name === scenario && sample.ok === true,
    ) ?? null;
  const describe = (sample: any) =>
    sample
      ? {
          ok: true,
          threadId: sample.threadId ?? null,
          usageSource: sample.usageSource ?? null,
          turns: sample.model?.turns ?? null,
          wakeups: sample.wakeups ?? null,
          toolCalls: sample.toolCallCount ?? null,
          input: sample.model?.usage?.input ?? null,
          cached: sample.model?.usage?.cached ?? null,
          output: sample.model?.usage?.output ?? null,
          total: sample.model?.usage?.total ?? null,
          childNative: sample.children?.native === true,
          childUsage: sample.children?.usage ?? null,
          childPartial: sample.children?.partial === true,
          scenarioFingerprint: sample.scenarioFingerprint ?? null,
          reworkEvidenceSource:
            sample.name === "rework"
              ? sample.evidence?.rework?.source ?? (sample.scenarioFingerprint ? "missing" : "pre-fingerprint-summary")
              : undefined,
        }
      : null;
  const pairs: any[] = [];
  for (const scenario of ALL_SCENARIOS) {
    const legacy = best("legacy", scenario);
    const candidate = best("candidate", scenario);
    pairs.push({ scenario, legacy: describe(legacy), candidate: describe(candidate), complete: Boolean(legacy && candidate) });
  }
  return {
    generatedAt: new Date().toISOString(),
    nativeChildren: report.harness?.nativeChildren === true,
    pairsComplete: pairs.filter((p) => p.complete).length,
    pairsTotal: ALL_SCENARIOS.length,
    pairs,
    missing: pairs.filter((p) => !p.complete).map((p) => ({ scenario: p.scenario, legacy: Boolean(p.legacy), candidate: Boolean(p.candidate) })),
    archivedFakeChildSamples:
      (report.priorFakeChildSamples?.legacy?.length ?? 0) + (report.priorFakeChildSamples?.candidate?.length ?? 0),
  };
}

// ------------------------------------------------------------------ main

async function probeConfiguredDefaults(): Promise<{
  model: string;
  provider: string | null;
  cliVersion: string | null;
}> {
  const t = new CodexAppServerTransport();
  try {
    const cfg: any = await t.request("config/read", {});
    return {
      model: cfg?.config?.model ?? "gpt-5-codex",
      provider: cfg?.config?.model_provider ?? null,
      cliVersion: t.status.cliVersion,
    };
  } finally {
    await t.close();
  }
}

async function main(): Promise<void> {
  if (hasFlag("--offline-check")) {
    await runOfflineChecks();
    return;
  }

  const targetArg = argValue("--target") ?? "all";
  const targets: TargetName[] =
    targetArg === "all"
      ? ALL_TARGETS
      : targetArg === "legacy" || targetArg === "candidate"
        ? [targetArg]
        : (() => {
            throw new Error(`Invalid --target: ${targetArg}`);
          })();

  const scenariosArg = argValue("--scenarios");
  const scenarios: ScenarioName[] = scenariosArg
    ? (scenariosArg.split(",").map((s) => s.trim()) as ScenarioName[])
    : ALL_SCENARIOS;
  for (const s of scenarios) {
    if (!ALL_SCENARIOS.includes(s)) throw new Error(`Invalid scenario: ${s}`);
  }

  const force = hasFlag("--force");
  const effort = argValue("--effort") ?? "low";
  // Real samples route children to the real configured Codex Worker; --fixture-children is the cheap fallback.
  const nativeChildren = !hasFlag("--fixture-children");
  const explicitOutput = argValue("--output");
  const outputPath = path.resolve(ROOT, explicitOutput ?? defaultOutputPath(nativeChildren));
  if (!nativeChildren && !explicitOutput) {
    log(
      `Fixture-child report defaults to ${path.relative(ROOT, outputPath)}; ` +
        `${path.relative(ROOT, DEFAULT_OUTPUT)} keeps the native evidence untouched.`,
    );
  }

  // `--matrix` (e.g. "legacy:single,candidate:*") runs an explicit, de-duplicated case list; each
  // requested combination runs at most once per invocation and failures never stop later cases.
  const matrixArg = argValue("--matrix");
  const cases: Array<{ target: TargetName; scenario: ScenarioName }> = [];
  const pushCase = (target: TargetName, scenario: ScenarioName) => {
    if (!cases.some((c) => c.target === target && c.scenario === scenario)) cases.push({ target, scenario });
  };
  if (matrixArg) {
    for (const raw of matrixArg.split(",")) {
      const [t, s] = raw.split(":").map((v) => v.trim());
      const ts: TargetName[] =
        !t || t === "*" || t === "all"
          ? [...ALL_TARGETS]
          : t === "legacy" || t === "candidate"
            ? [t as TargetName]
            : (() => {
                throw new Error(`Invalid --matrix target: ${t}`);
              })();
      const ss: ScenarioName[] =
        !s || s === "*" || s === "all"
          ? [...ALL_SCENARIOS]
          : (s.split("+").map((v) => v.trim()) as ScenarioName[]);
      for (const sc of ss) if (!ALL_SCENARIOS.includes(sc)) throw new Error(`Invalid --matrix scenario: ${sc}`);
      for (const tt of ts) for (const sc of ss) pushCase(tt, sc);
    }
  } else {
    for (const scenarioName of scenarios) for (const targetName of targets) pushCase(targetName, scenarioName);
  }
  const frozenCases = cases.slice();

  const defaults = await probeConfiguredDefaults();
  const model = argValue("--model") ?? defaults.model;
  const provider = defaults.provider;

  const taskSetSha = sha256(JSON.stringify(ALL_SCENARIOS.map((s) => scenarioFor(s).prompt)));
  const report = loadOrInitReport(outputPath, {
    mode: "codex-app-server-native",
    script: "scripts/worker-benchmark-live.ts",
    host: "scripts/worker-benchmark-live-host.ts",
    cliVersion: defaults.cliVersion,
    model,
    provider,
    effort,
    taskSetSha,
    usageSource: "codex-rollout:total_token_usage",
    workerEngine: nativeChildren
      ? "native configured Codex Worker (WorkerService native path)"
      : "tests/fixtures/fake-pi.mjs (+ scripts/fixtures/fake-pi-restart.mjs)",
    workerUsageSource: nativeChildren ? "worker-run-usage" : "fixture",
    workerUsageNative: nativeChildren,
    nativeChildren,
  });
  saveReport(outputPath, report);
  if (hasFlag("--init-report")) {
    log(
      `Report initialized: kept=${report.targets.legacy.scenarios.length + report.targets.candidate.scenarios.length} ` +
        `archivedFakeChild=${report.completion?.archivedFakeChildSamples ?? 0} pairs=${report.completion?.pairsComplete}/${report.completion?.pairsTotal}`,
    );
    return;
  }

  const outcomes: Array<{ target: TargetName; scenario: ScenarioName; status: string; threadId?: string | null }> = [];
  const errors_outcomes: string[] = [];
  for (const { target: targetName, scenario: scenarioName } of frozenCases) {
    const def = scenarioFor(scenarioName);
    const fp = scenarioFingerprint(def, { model, provider, effort, nativeChildren });
    {
      const existingList: any[] = report.targets[targetName].scenarios;
      const passed = existingList.filter((s) => s.name === scenarioName && s.ok === true).pop();
      // Skip an identical frozen case: same fingerprint, or a legacy sample recorded before
      // fingerprints existed (its prompt set is frozen at this point).
      const skip = Boolean(passed) && !force && (passed.scenarioFingerprint === fp || !passed.scenarioFingerprint);
      if (skip) {
        log(`SKIP ${targetName}/${scenarioName} (passed sample${passed.scenarioFingerprint === fp ? " fingerprint=" + fp.slice(0, 8) : " (pre-fingerprint)"})`);
        outcomes.push({ target: targetName, scenario: scenarioName, status: "skipped-passed", threadId: passed.threadId });
        continue;
      }
      const prepared = prepareTarget(targetName);
      try {
        log(`START ${targetName}/${scenarioName} (model=${model}, provider=${provider}, effort=${effort}, fp=${fp.slice(0, 8)})`);
        const result = await runNativeScenario(prepared, def, { model, effort, provider, nativeChildren });
        existingList.push(result);
        saveReport(outputPath, report);
        outcomes.push({ target: targetName, scenario: scenarioName, status: result.ok ? "passed" : "failed", threadId: result.threadId });
        log(
          `DONE  ${targetName}/${scenarioName}: ok=${result.ok} input=${result.model?.usage?.input ?? "N/A"} ` +
            `cached=${result.model?.usage?.cached ?? "N/A"} output=${result.model?.usage?.output ?? "N/A"} ` +
            `turns=${result.model?.turns} wakeups=${result.wakeups} tools=${result.toolCallCount} ` +
            `coreLoaded=${result.coreLoaded} thread=${result.threadId ?? "none"}`,
        );
        if (!result.ok) {
          const failedChecks = (result.checks ?? []).filter((c: Check) => !c.ok).map((c: Check) => `${c.id}(${c.detail})`);
          log(`FAIL  ${targetName}/${scenarioName}: ${failedChecks.join("; ")}`);
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        errors_outcomes.push(`${targetName}/${scenarioName}: ${message}`);
        outcomes.push({ target: targetName, scenario: scenarioName, status: `error:${message.slice(0, 120)}` });
        log(`ERROR ${targetName}/${scenarioName}: ${message}`);
      } finally {
        prepared.cleanup();
      }
    }
  }

  const status = outcomes.map((o) => `${o.target}/${o.scenario}=${o.status}`);
  report.lastMatrix = {
    at: new Date().toISOString(),
    model,
    provider,
    effort,
    nativeChildren,
    cases: outcomes,
    code: {
      live: sha256(fs.readFileSync(path.join(ROOT, "scripts/worker-benchmark-live.ts"), "utf8")),
      host: sha256(fs.readFileSync(path.join(ROOT, "scripts/worker-benchmark-live-host.ts"), "utf8")),
    },
  };
  saveReport(outputPath, report);
  const passedCount = outcomes.filter((o) => o.status === "passed" || o.status === "skipped-passed").length;
  log(`RUN SUMMARY ${passedCount}/${outcomes.length}: ${status.join(" ")}`);
  if (errors_outcomes.length) log(`RUN ERRORS: ${errors_outcomes.join(" | ")}`);
}

void main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
