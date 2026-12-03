/**
 * Disposable Worker plugin host for scripts/worker-benchmark-live.ts.
 *
 * Mounts the real Worker plugin from a target tree (legacy git archive bf808b79 or current
 * working tree) with a temporary SQLite database and exposes:
 *   1. Real Streamable HTTP MCP at http://127.0.0.1:<port>/api/worker-mcp (same transport and
 *      yield contract as plugins/worker/server/entry.ts) so native Codex app-server connects
 *      directly to the real plugin MCP server.
 *   2. NDJSON control/inspection RPC over stdin/stdout so the harness can claim/settle real
 *      outbox notifications, observe runs/ledger/tool calls, switch fixture env between stages,
 *      or SIGKILL and restart this process on the same SQLite DB and port.
 */
import http from "node:http";
import { pathToFileURL } from "node:url";
import express from "express";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";

type HostConfig = {
  pluginDir: string;
  dataDir: string;
  port?: number;
  fixtures: Record<string, string>;
  owner: {
    id: string;
    parentSessionId: string;
    projectId: string;
    projectPath: string;
    userId: number | null;
    appServerInstanceId: string;
  };
  environment: Record<string, string>;
  ownerToken: string;
  /**
   * Routes every benchmark child to one real, normally configured Codex Worker instead of the
   * injected fake-pi/fake-codex fixtures. Off by default so the offline preflight stays offline.
   */
  nativeChildren?: boolean;
  /** Parent-equivalent Codex model; defaults to gpt-6.2-sol. */
  nativeChildModel?: string | null;
  /** Parent-equivalent Codex reasoning effort; defaults to low. */
  nativeChildEffort?: string | null;
};

type ToolCallRecord = {
  at: string;
  name: string;
  args: unknown;
  ok: boolean;
  isError: boolean;
  ms: number;
  resultText: string;
};

function fail(error: unknown): never {
  const message = error instanceof Error ? error.message : String(error);
  process.stdout.write(
    JSON.stringify({ type: "fatal", error: message.slice(0, 1200) }) + "\n",
  );
  process.exit(1);
}

// Keep stdout dedicated to the NDJSON protocol; redirect plugin logs to stderr.
console.log = (...args: unknown[]) => console.error(...args);
console.info = (...args: unknown[]) => console.error(...args);

const config = JSON.parse(process.env.WB_HOST_CONFIG ?? "") as HostConfig;
if (!config.pluginDir || !config.dataDir || !config.ownerToken) {
  fail(new Error("missing required host config"));
}

const environment: NodeJS.ProcessEnv = { ...config.environment };
Object.assign(process.env, environment);

const nativeChildren = config.nativeChildren === true;
const nativeChildModel = nonEmpty(config.nativeChildModel) ?? "gpt-6.2-sol";
const nativeChildEffort = nonEmpty(config.nativeChildEffort) ?? "low";

function nonEmpty(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/** Metadata only: never include the auth file, token, or resolved home contents. */
function nativeInfo() {
  return nativeChildren
    ? {
        enabled: true,
        model: nativeChildModel,
        effort: nativeChildEffort,
        provider: "configured",
        executable: "PATH:codex",
        home: "environment:CODEX_HOME",
      }
    : {
        enabled: false,
        model: null,
        effort: null,
        provider: null,
        executable: null,
        home: null,
      };
}

const serviceModule = await import(
  pathToFileURL(`${config.pluginDir}/server/service.ts`).href
);
const settingsModule = await import(
  pathToFileURL(`${config.pluginDir}/server/settings.ts`).href
);
const mcpModule = await import(
  pathToFileURL(`${config.pluginDir}/server/mcp.ts`).href
);

// Native mode deliberately injects no executable override: `codex` must resolve from PATH so the
// benchmark exercises the same normal binary/config/login as a real Worker. Non-native keeps the
// deterministic fake fixtures for the cheap offline preflight.
const executablePaths = nativeChildren
  ? {}
  : {
      pi: config.fixtures.pi,
      codex: config.fixtures.codex,
      agy: config.fixtures.agy,
      "agy-acp": config.fixtures.agyAcp,
      "codex-magpie": config.fixtures.codexMagpie,
    };

const service = new serviceModule.WorkerService({
  dataDirectory: config.dataDir,
  environment,
  executablePaths,
  guardianCommand: [
    process.execPath,
    "--import",
    config.fixtures.tsxLoader,
    `${config.pluginDir}/server/guardian.ts`,
  ],
});

service.updateSettings(
  nativeChildren ? nativeChildSettings() : settingsModule.migrateLegacySettings({}),
);
// Reconcile runs left behind by a previously SIGKILLed host over the same SQLite DB.
service.recoverFromDisk();
service.registerOwner(config.owner, config.ownerToken);

// Inspect the exact tool surface via official MCP listTools once at boot.
const inspectServer = mcpModule.createWorkerMcpServer(service, config.owner as any, {
  hostYield: "ready",
}).server;
const [inspectClientTransport, inspectServerTransport] = InMemoryTransport.createLinkedPair();
const inspectClient = new Client({ name: "worker-benchmark-inspect", version: "0.0.0" });
await Promise.all([
  inspectServer.connect(inspectServerTransport),
  inspectClient.connect(inspectClientTransport),
]);
const { tools } = await inspectClient.listTools();
await inspectClient.close().catch(() => {});
await inspectServer.close().catch(() => {});

const toolCalls: ToolCallRecord[] = [];
let yieldRequestedCount = 0;

function emit(payload: Record<string, unknown>): void {
  process.stdout.write(JSON.stringify(payload) + "\n");
}

function serializable(value: unknown): unknown {
  return JSON.parse(
    JSON.stringify(value, (_key, item) =>
      typeof item === "bigint" ? item.toString() : item,
    ),
  );
}

function runView(run: any) {
  if (!run) return null;
  const usage = run.usage && typeof run.usage === "object" ? run.usage : null;
  return {
    id: run.id,
    status: run.status,
    type: run.type,
    nativeSessionId: run.nativeSessionId ?? null,
    nativeSessionFile: run.nativeSessionFile ?? null,
    model: run.model ?? null,
    provider: run.provider ?? null,
    effort: run.effort ?? null,
    usage,
    // Native vs fixture is the engine that actually ran; missing usage stays explicit instead of
    // being rendered as the old fake-pi zero.
    usageSource: nativeChildren ? "native" : "fixture",
    usageMissing: usage === null,
    usageScope: usage ? usage.scope ?? "unknown" : null,
    usagePartial: usage ? usage.partial === true : null,
    // Harness-only verbatim report. Notifications keep their short summary; evaluators use this
    // full text keyed by (nativeSessionId, runId) so legacy and candidate share one source.
    finalText: typeof run.finalText === "string" ? run.finalText : null,
    error: run.error ?? null,
    startedAt: run.startedAt ?? null,
    finishedAt: run.finishedAt ?? null,
  };
}

/**
 * Builds a Codex-only settings record from the normal canonical migration path, then drops every
 * other config. The store only ever knows this one real executor, so any Worker start resolves to
 * the same normal Codex config regardless of an omitted type or role filter.
 */
function nativeChildSettings(): any {
  const migrated = settingsModule.migrateLegacySettings({
    defaultWorkerType: "codex",
    concurrency: { codex: 3 },
    hardTimeoutSeconds: 600,
    defaults: { codex: { model: nativeChildModel, effort: nativeChildEffort } },
    codex: { extraArgs: [], env: {} },
    enabled: { codex: true },
  });
  const configs = (Array.isArray(migrated.configs) ? migrated.configs : []).filter(
    (candidate: any) => candidate.type === "codex",
  );
  if (configs.length === 0) {
    throw new Error("nativeChildren requires a Codex config from migrateLegacySettings");
  }
  return { ...migrated, configs, defaultConfigId: configs[0].id };
}

function extractMcpText(body: unknown): { isError: boolean; text: string } {
  if (!body || typeof body !== "object") return { isError: false, text: "" };
  const record = body as Record<string, unknown>;
  if (record.error) {
    return { isError: true, text: JSON.stringify(record.error).slice(0, 1200) };
  }
  const result = record.result as { isError?: boolean; content?: Array<{ type?: string; text?: string }> } | undefined;
  if (!result) return { isError: false, text: "" };
  const text = Array.isArray(result.content)
    ? result.content
        .filter((item) => item?.type === "text" && typeof item.text === "string")
        .map((item) => item.text)
        .join("")
    : "";
  return { isError: Boolean(result.isError), text: text.slice(0, 2000) };
}

function parseJsonRpcResponse(raw: string): unknown {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    // Handle SSE-framed JSON-RPC if any client requests text/event-stream.
    for (const line of trimmed.split("\n")) {
      if (line.startsWith("data:")) {
        try {
          return JSON.parse(line.slice(5).trim());
        } catch {
          // continue
        }
      }
    }
    return null;
  }
}

const app = express();
app.disable("x-powered-by");
app.use(express.json({ limit: "2mb" }));

app.post("/api/worker-mcp", async (req, res) => {
  const auth = req.headers.authorization;
  const token = auth?.startsWith("Bearer ") ? auth.slice("Bearer ".length) : undefined;
  const owner = token ? service.ownerForToken(token) : null;
  if (!owner) {
    res.status(401).json({ error: { code: "UNAUTHORIZED", message: "未授权" } });
    return;
  }

  const rpcMethod = typeof req.body?.method === "string" ? req.body.method : null;
  const isToolCall = rpcMethod === "tools/call";
  const toolName = isToolCall && typeof req.body?.params?.name === "string"
    ? req.body.params.name
    : null;
  const toolArgs = isToolCall ? req.body?.params?.arguments ?? {} : null;
  const startedAt = Date.now();
  const capturedChunks: Buffer[] = [];
  let yielded = false;

  if (isToolCall) {
    const origWrite = res.write.bind(res);
    const origEnd = res.end.bind(res);
    res.write = ((chunk: any, ...rest: any[]) => {
      if (chunk) capturedChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      return (origWrite as any)(chunk, ...rest);
    }) as typeof res.write;
    res.end = ((chunk?: any, ...rest: any[]) => {
      if (chunk && typeof chunk !== "function") {
        capturedChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      return (origEnd as any)(chunk, ...rest);
    }) as typeof res.end;
  }

  const { server } = mcpModule.createWorkerMcpServer(service, owner, {
    hostYield: "ready",
    onYield: () => {
      yielded = true;
      yieldRequestedCount += 1;
    },
  });
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });

  res.on("finish", () => {
    if (isToolCall && toolName) {
      const raw = Buffer.concat(capturedChunks).toString("utf8");
      const parsed = parseJsonRpcResponse(raw);
      const extracted = extractMcpText(parsed);
      const record: ToolCallRecord = {
        at: new Date().toISOString(),
        name: toolName,
        args: serializable(toolArgs),
        ok: res.statusCode >= 200 && res.statusCode < 300 && !extracted.isError,
        isError: extracted.isError,
        ms: Date.now() - startedAt,
        resultText: extracted.text,
      };
      toolCalls.push(record);
      emit({ type: "event", event: "toolCall", call: record });
    }
    if (yielded) {
      emit({ type: "event", event: "yield", count: yieldRequestedCount });
    }
  });

  res.on("close", () => {
    void transport.close();
    void server.close();
  });

  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (error) {
    if (!res.headersSent) {
      res.status(500).json({
        error: {
          code: "MCP_FAILED",
          message: error instanceof Error ? error.message : "MCP 调用失败",
        },
      });
    }
  }
});

app.all("/api/worker-mcp", (_req, res) => {
  res.status(405).json({ error: { code: "METHOD_NOT_ALLOWED", message: "MCP 仅支持 POST" } });
});

const httpServer = http.createServer(app);
await new Promise<void>((resolve, reject) => {
  httpServer.once("error", reject);
  httpServer.listen(config.port ?? 0, "127.0.0.1", () => resolve());
});
const address = httpServer.address();
if (!address || typeof address === "string") {
  fail(new Error("failed to bind local MCP HTTP server"));
}
const port = address.port;
const mcpUrl = `http://127.0.0.1:${port}/api/worker-mcp`;

function statusOf(workerId: string) {
  let result: any;
  try {
    result = service.get(workerId, config.owner.id);
  } catch {
    result = service.get(workerId);
  }
  return {
    worker: {
      id: result.worker.id,
      type: result.worker.type,
      status: result.worker.status,
    },
    latestRun: runView(result.worker.latestRun),
    runs: Array.isArray(result.runs) ? result.runs.map(runView) : [],
  };
}

async function handle(op: any): Promise<Record<string, unknown>> {
  const name = String(op?.op ?? "");
  if (name === "ping") return { value: "pong", port, mcpUrl };
  if (name === "tools") return { tools: serializable(tools) };
  if (name === "toolCalls") return { toolCalls: serializable(toolCalls) };
  if (name === "setEnv") {
    for (const [key, value] of Object.entries(op.env ?? {})) {
      environment[key] = String(value);
      process.env[key] = String(value);
    }
    return { value: "ok" };
  }
  if (name === "context") {
    const context = service.context(config.owner.id);
    return {
      context: serializable({
        projectWorkers: context.projectWorkers,
        counts: context.counts,
        activeWorkers: context.activeWorkers.map((worker: any) => ({
          id: worker.id,
          type: worker.type,
          latestRun: runView(worker.latestRun),
        })),
        notifications: context.notifications,
        defaultConfigId: context.settings?.defaultConfigId ?? null,
        settings: context.settings,
        native: nativeInfo(),
      }),
    };
  }
  if (name === "settings") {
    const context = service.context(config.owner.id);
    return { settings: serializable(context.settings), native: nativeInfo() };
  }
  if (name === "notifications") {
    const list = service.notifications(config.owner.id);
    return { notifications: serializable(list) };
  }
  if (name === "claimNotifications") {
    const eventIds = Array.isArray(op.eventIds) ? op.eventIds.map(String) : [];
    const batchId = String(op.batchId ?? "");
    const claimed = service.claimNotifications(config.owner.id, eventIds, batchId);
    return { claimed: serializable(claimed) };
  }
  if (name === "settleNotifications") {
    const batchId = String(op.batchId ?? "");
    const delivery = String(op.delivery ?? "delivered");
    const settled = service.settleNotifications(batchId, delivery as any);
    return { settled: serializable(settled) };
  }
  if (name === "status") {
    return { status: serializable(statusOf(String(op.workerId))) };
  }
  if (name === "prompt") {
    let result: any;
    try {
      result = service.input(String(op.workerId), { runId: String(op.runId) }, config.owner.id);
    } catch {
      result = service.input(String(op.workerId), { runId: String(op.runId) });
    }
    return { prompt: typeof result?.prompt === "string" ? result.prompt : null };
  }
  if (name === "state") {
    const state = service.state({
      projectId: config.owner.projectId,
      parentSessionId: config.owner.parentSessionId,
    });
    const workers = state.workers.map((worker: any) => {
      let detail: any = null;
      try {
        detail = service.get(worker.id, config.owner.id);
      } catch {
        detail = service.get(worker.id);
      }
      return {
        id: worker.id,
        type: worker.type,
        status: worker.status,
        taskName: worker.taskName ?? null,
        latestRun: runView(worker.latestRun),
        runs: Array.isArray(detail?.runs) ? detail.runs.map(runView) : [],
      };
    });
    return {
      state: serializable({
        counts: state.counts,
        workers,
        // Credential-free projection: never return the raw settings record with Codex env.
        settings: service.context(config.owner.id).settings,
        native: nativeInfo(),
      }),
    };
  }
  if (name === "ledger") {
    if (typeof service.taskPanel !== "function" || typeof service.taskPanelResult !== "function") {
      return { ledger: null, unsupported: true };
    }
    const scope = {
      projectId: config.owner.projectId,
      parentSessionId: config.owner.parentSessionId,
    };
    const page = service.taskPanel({ ...scope, limit: 100 });
    // taskPanelResult intentionally omits runs; resolve each attempt's run from its worker detail.
    const runById = new Map<string, any>();
    for (const worker of service.state(scope).workers) {
      let detail: any = null;
      try {
        detail = service.get(worker.id, config.owner.id);
      } catch {
        detail = service.get(worker.id);
      }
      for (const run of Array.isArray(detail?.runs) ? detail.runs : []) runById.set(run.id, run);
    }
    const items = page.items.map((summary: any) => {
      const detail = service.taskPanelResult(scope, summary.taskId);
      const task = detail.task;
      return serializable({
        task: {
          taskId: task.taskId,
          taskName: task.taskName,
          planId: task.planId,
          version: task.version,
          status: task.status,
          dependsOn: task.dependsOn,
          workerId: task.workerId,
          runId: task.runId,
          notes: task.notes ?? null,
          conclusion: task.conclusion ?? null,
          createdAt: task.createdAt,
          updatedAt: task.updatedAt,
        },
        attempts: detail.attempts.map((attempt: any) => {
          const view = runView(runById.get(attempt.runId) ?? null);
          return {
            version: attempt.version,
            runId: attempt.runId,
            workerId: attempt.workerId,
            status: attempt.status,
            kind: attempt.kind,
            dependsOn: attempt.dependsOn,
            finalText: typeof attempt.finalText === "string" ? attempt.finalText.slice(0, 1200) : null,
            conclusion: attempt.conclusion ?? null,
            notes: attempt.notes ?? null,
            createdAt: attempt.createdAt,
            updatedAt: attempt.updatedAt,
            usage: view?.usage ?? null,
            usageSource: view?.usageSource ?? (nativeChildren ? "native" : "fixture"),
            usageMissing: view?.usageMissing ?? true,
            usageScope: view?.usageScope ?? null,
            usagePartial: view?.usagePartial ?? null,
            nativeSessionId: view?.nativeSessionId ?? null,
            nativeSessionFile: view?.nativeSessionFile ?? null,
          };
        }),
      });
    });
    return { ledger: serializable({ items, nextCursor: page.nextCursor }) };
  }
  if (name === "close") {
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    await service.close().catch(() => {});
    return { value: "closed" };
  }
  throw new Error(`unknown host op: ${name}`);
}

emit({
  type: "ready",
  pid: process.pid,
  port,
  mcpUrl,
  toolNames: tools.map((tool: any) => tool.name),
  native: nativeInfo(),
});

let queue = Promise.resolve();
let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  for (;;) {
    const index = buffer.indexOf("\n");
    if (index < 0) break;
    const line = buffer.slice(0, index);
    buffer = buffer.slice(index + 1);
    if (!line.trim()) continue;
    let op: any;
    try {
      op = JSON.parse(line);
    } catch {
      continue;
    }
    queue = queue.then(async () => {
      try {
        const result = await handle(op);
        emit({ id: op.id, ok: true, ...result });
      } catch (error) {
        const failure = error as { code?: string; message?: string };
        emit({
          id: op.id,
          ok: false,
          error: {
            code: failure?.code ?? "HOST_ERROR",
            message: String(failure?.message ?? error).slice(0, 1500),
          },
        });
      }
    });
  }
});

process.stdin.on("end", () => {
  queue.finally(() => {
    httpServer.close(() => {
      void service.close().catch(() => {}).finally(() => process.exit(0));
    });
  });
});

process.on("SIGTERM", () => {
  httpServer.close(() => {
    void service.close().catch(() => {}).finally(() => process.exit(0));
  });
});
