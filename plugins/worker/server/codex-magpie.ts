import type { ChildProcess } from "node:child_process";
import { StringDecoder } from "node:string_decoder";

/**
 * Dedicated Codex app-server protocol connection used by worker runs.
 *
 * The worker run service spawns `codex app-server` under the guardian and hands the child
 * process to {@link CodexMagpieProcess.connect}; this module owns only the stdio JSON-RPC
 * conversation, per-turn execution, normalized event output, and thread release. Process
 * lifetime, argv/env, leasing, idle detection, hard timeouts, and run storage stay outside.
 *
 * Normalized events mirror `codex exec --json` lines so the existing worker parser keeps
 * working: `thread.started`, `turn.started`, `item.started`/`item.completed` (key tools and
 * the final agent message), and a terminal `turn.completed` (with the turn's cumulative
 * `tokenUsage.total` snapshot, letting the caller diff it against the rollout baseline) or
 * `turn.failed`.
 */

/** Thread source claimed by worker-created threads; any other source is rejected. */
const THREAD_SOURCE = "cloudcli_worker_codex_magpie";

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_TURN_START_TIMEOUT_MS = 120_000;
/**
 * Interrupt confirmation window. Together with {@link DEFAULT_RELEASE_TIMEOUT_MS} it must stay
 * below the worker service's 12.5s stop-confirmation budget so cleanup cannot turn a confirmed
 * stop into an unconfirmed one.
 */
const DEFAULT_INTERRUPT_GRACE_MS = 7_000;
/** Bounded wait for `thread/closed`; the remaining stop budget after the interrupt grace. */
const DEFAULT_RELEASE_TIMEOUT_MS = 4_000;
/** Bounded buffer for notifications that arrive before the turn id is known. */
const MAX_BUFFERED_NOTIFICATIONS = 500;

type JsonRecord = Record<string, unknown>;

class MagpieRpcError extends Error {}

/** Per-turn execution input handed over by the worker service. */
export type CodexMagpieRunInput = {
  cwd: string;
  /** Existing thread to resume, or null to create a worker-owned thread. */
  sessionId: string | null;
  prompt: string;
  model: string | null;
  effort: string | null;
  signal: AbortSignal;
  onEvent: (event: Record<string, unknown>) => void;
  /**
   * Called synchronously once when this run's turn has a confirmed outcome: a matching terminal
   * notification, or an evidenced `turn/start` rejection that proves no turn is running. It is
   * invoked before any `thread/unsubscribe` wait, so callers can clear their hard timeout and
   * ignore stop requests for the already-ended turn. The run result still arrives after cleanup.
   */
  onTurnSettled?: () => void;
  onSteerReady?: (steer: (text: string) => Promise<"delivered" | "queued" | "unknown">) => void;
};

/**
 * Per-turn outcome. `finished` reports whether the turn was confirmed over (or never needed
 * waiting); it is not a success flag: success still arrives as a `turn.completed` event and
 * failure as `turn.failed`. An unconfirmed stop returns `finished: false`.
 */
export type CodexMagpieRunResult = { finished: boolean; error: string | null };

/** Optional timing knobs; the worker run service normally uses the defaults. */
export type CodexMagpieOptions = {
  clientName?: string;
  requestTimeoutMs?: number;
  turnStartTimeoutMs?: number;
  interruptGraceMs?: number;
  releaseTimeoutMs?: number;
  /** Native app-server PID reported by the guardian's `started` IPC message. */
  nativePid?: () => number | null;
};

type PendingRequest = {
  resolve: (result: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
};

type BufferedNotification = { method: string; params: JsonRecord };

type ThreadIdentity = { threadId: string; path: string | null; source: string | null };

type TerminalOutcome = {
  result: CodexMagpieRunResult;
  event: Record<string, unknown>;
};

type ActiveRun = {
  threadId: string;
  turnId: string | null;
  input: CodexMagpieRunInput;
  buffer: BufferedNotification[];
  steers: Promise<unknown>[];
  abortRequested: boolean;
  interruptSent: boolean;
  settled: boolean;
  /** Confirmed outcome kept while trailing usage is collected, until the thread closes. */
  terminal: TerminalOutcome | null;
  /** `onTurnSettled` fires exactly once, even when several confirmation paths race. */
  settledNotified: boolean;
  /** Cumulative thread usage reported for this turn (exec-style snake_case keys). */
  usage: JsonRecord | null;
  resolve: (result: CodexMagpieRunResult) => void;
  removeAbort: () => void;
  graceTimer: NodeJS.Timeout | null;
};

function asRecord(value: unknown): JsonRecord | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as JsonRecord;
}

function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  return typeof error === "string" ? error : "未知错误";
}

function numberField(record: JsonRecord, key: string): number | null {
  const value = record[key];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/**
 * Converts app-server `tokenUsage.total` into the exec-style usage object the worker parses.
 * Only fields the server actually reported are copied: a missing counter stays missing so the
 * caller can diff against its rollout baseline instead of seeing a fabricated zero.
 */
function execUsage(value: unknown): JsonRecord | null {
  const total = asRecord(value);
  if (!total) return null;
  const usage: JsonRecord = {};
  const fields: Array<[string, string]> = [
    ["input_tokens", "inputTokens"],
    ["cached_input_tokens", "cachedInputTokens"],
    ["cache_write_input_tokens", "cacheWriteInputTokens"],
    ["output_tokens", "outputTokens"],
    ["reasoning_output_tokens", "reasoningOutputTokens"],
    ["total_tokens", "totalTokens"],
  ];
  for (const [target, source] of fields) {
    const amount = numberField(total, source);
    if (amount !== null) usage[target] = amount;
  }
  return Object.keys(usage).length > 0 ? usage : null;
}

/** Keeps only the key tool/final items instead of mirroring every app-server item type. */
function normalizeItem(item: JsonRecord, phase: "started" | "completed"): JsonRecord | null {
  const id = typeof item.id === "string" ? item.id : null;
  const type = typeof item.type === "string" ? item.type : null;
  if (!id || !type) return null;
  switch (type) {
    case "agentMessage":
      if (phase !== "completed") return null;
      return { type: "agent_message", id, text: typeof item.text === "string" ? item.text : "" };
    case "commandExecution": {
      const normalized: JsonRecord = {
        type: "command_execution",
        id,
        command: typeof item.command === "string" ? item.command : "",
        status: typeof item.status === "string" ? item.status : null,
      };
      if (typeof item.aggregatedOutput === "string") {
        normalized.aggregated_output = item.aggregatedOutput;
      }
      if (typeof item.exitCode === "number") normalized.exit_code = item.exitCode;
      return normalized;
    }
    case "fileChange": {
      const normalized: JsonRecord = {
        type: "file_change",
        id,
        status: typeof item.status === "string" ? item.status : null,
      };
      if (Array.isArray(item.changes)) normalized.changes = item.changes;
      return normalized;
    }
    case "mcpToolCall": {
      const normalized: JsonRecord = {
        type: "mcp_tool_call",
        id,
        server: typeof item.server === "string" ? item.server : null,
        tool: typeof item.tool === "string" ? item.tool : null,
      };
      if (item.arguments !== undefined && item.arguments !== null) {
        normalized.arguments = item.arguments;
      }
      if (item.result !== undefined && item.result !== null) normalized.result = item.result;
      if (item.error !== undefined && item.error !== null) normalized.error = item.error;
      return normalized;
    }
    case "webSearch":
      return { type: "web_search", id };
    case "plan":
      if (phase !== "completed") return null;
      return { type: "plan", id, text: typeof item.text === "string" ? item.text : "" };
    case "reasoning":
      if (phase !== "completed") return null;
      return { type: "reasoning", id };
    default:
      return null;
  }
}

function turnIdOf(params: JsonRecord): string | null {
  const turn = asRecord(params.turn);
  if (turn && typeof turn.id === "string") return turn.id;
  return typeof params.turnId === "string" ? params.turnId : null;
}

function turnError(turn: JsonRecord | null): string | null {
  const error = asRecord(turn?.error);
  return error && typeof error.message === "string" && error.message ? error.message : null;
}

export class CodexMagpieProcess {
  private readonly child: ChildProcess;
  private readonly reaper: () => Promise<boolean>;
  private readonly nativePidSource: (() => number | null) | null;
  private readonly requestTimeoutMs: number;
  private readonly turnStartTimeoutMs: number;
  private readonly interruptGraceMs: number;
  private readonly releaseTimeoutMs: number;
  private readonly decoder = new StringDecoder("utf8");
  private readonly pending = new Map<number, PendingRequest>();
  private readonly runs = new Map<string, ActiveRun>();
  /** Cancelled resume setups that may still unsubscribe their target thread. */
  private readonly pendingSetups = new Map<string, Promise<void>>();
  private readonly closedWaiters = new Map<string, () => void>();
  private readonly failureListeners = new Set<() => void>();
  private nextId = 1;
  private remainder = "";
  private isAlive = true;
  private reaping: Promise<boolean> | null = null;

  private constructor(
    child: ChildProcess,
    reap: () => Promise<boolean>,
    options: CodexMagpieOptions,
  ) {
    this.child = child;
    this.reaper = reap;
    this.nativePidSource = options.nativePid ?? null;
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.turnStartTimeoutMs = options.turnStartTimeoutMs ?? DEFAULT_TURN_START_TIMEOUT_MS;
    this.interruptGraceMs = options.interruptGraceMs ?? DEFAULT_INTERRUPT_GRACE_MS;
    this.releaseTimeoutMs = options.releaseTimeoutMs ?? DEFAULT_RELEASE_TIMEOUT_MS;
  }

  /**
   * Wraps an already-spawned app-server child: attaches stdio, performs `initialize` with
   * `experimentalApi`, and sends `initialized`. Throws when the handshake fails; the caller
   * then owns killing the guardian.
   */
  static async connect(
    child: ChildProcess,
    reap: () => Promise<boolean>,
    options: CodexMagpieOptions = {},
  ): Promise<CodexMagpieProcess> {
    const connection = new CodexMagpieProcess(child, reap, options);
    connection.attach();
    try {
      await connection.request(
        "initialize",
        {
          clientInfo: {
            name: options.clientName ?? "cloudcli-codex",
            title: "CloudCLI Worker",
            version: "1.0.0",
          },
          capabilities: { experimentalApi: true, requestAttestation: false },
        },
        options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
      );
      connection.send({ method: "initialized", params: {} });
      return connection;
    } catch (error) {
      connection.markDead(`Codex app-server 初始化失败: ${messageOf(error)}`);
      void connection.reap().catch(() => false);
      throw error;
    }
  }

  /** True while the stdio connection is usable; false after exit, protocol death, or reap. */
  get alive(): boolean {
    return this.isAlive;
  }

  /** Native app-server PID reported by the guardian, or null until its `started` message arrives. */
  get nativePid(): number | null {
    return this.nativePidSource?.() ?? null;
  }

  /** Registers a connection failure listener; returns an unsubscribe function. */
  onFailure(listener: () => void): () => void {
    this.failureListeners.add(listener);
    return () => {
      this.failureListeners.delete(listener);
    };
  }

  /** Closes the guardian through the injected reaper; repeated calls share one attempt. */
  async reap(): Promise<boolean> {
    this.markDead("Codex app-server 已回收");
    if (!this.reaping) {
      this.reaping = (async () => {
        try {
          return await this.reaper();
        } catch {
          return false;
        }
      })();
    }
    return this.reaping;
  }

  /** Same as {@link reap}: thread release happens per turn, so shutdown only closes the process. */
  async shutdown(): Promise<boolean> {
    return this.reap();
  }

  /**
   * Runs one turn on a new (worker-owned) or resumed thread. Only confirmed worker-created
   * threads may start a turn; resumed threads keep their original id. On return, the thread
   * has been unsubscribed and no sibling thread/turn was touched.
   */
  async run(input: CodexMagpieRunInput): Promise<CodexMagpieRunResult> {
    if (!this.isAlive) return { finished: false, error: "Codex app-server 连接已关闭" };
    if (input.signal.aborted) return { finished: true, error: "已取消" };

    // A cancelled resume may still be waiting on its late response and own unsubscribe. Do not
    // let that stale release race a new turn on the same thread; the wait stays cancellable.
    if (input.sessionId !== null) {
      const pending = this.pendingSetups.get(input.sessionId);
      if (pending) {
        try {
          await this.untilAborted(pending, input.signal);
        } catch {
          if (input.signal.aborted) return { finished: true, error: "已取消" };
        }
        if (input.signal.aborted) return { finished: true, error: "已取消" };
      }
    }

    const opening = input.sessionId
      ? this.resumeThread(input.sessionId, input, input.signal)
      : this.startThread(input);
    let thread: ThreadIdentity;
    try {
      // Abort must return promptly even while thread/start or thread/resume is still pending.
      thread = await this.untilAborted(opening, input.signal);
    } catch (error) {
      if (input.signal.aborted) {
        // The request may still answer after we stop waiting. Release only the thread this run
        // itself opened; never start a turn on a late response.
        if (input.sessionId !== null) this.trackPendingSetup(input.sessionId, opening);
        else {
          void opening.then(
            (late) => this.releaseLateThread(input, late),
            () => undefined,
          );
        }
        return { finished: true, error: "已取消" };
      }
      // No turn exists at this point, so the caller never has to interrupt anything.
      return {
        finished: true,
        error: `线程准备失败，没有运行中的 turn: ${messageOf(error)}`,
      };
    }

    if (input.sessionId === null && thread.source !== THREAD_SOURCE) {
      // Never start a turn on a thread we cannot prove we created for workers.
      await this.releaseThread(thread.threadId);
      return {
        finished: true,
        error: `新线程 threadSource 不受支持: ${thread.source ?? "null"}`,
      };
    }
    if (input.sessionId !== null && thread.threadId !== input.sessionId) {
      // Not our thread: it may belong to another concurrent task, so never unsubscribe it.
      return { finished: true, error: "Codex resume 返回了不同 thread_id，没有运行中的 turn" };
    }
    if (input.signal.aborted) {
      // Cancelled while the thread was being opened: release it instead of starting a turn.
      await this.releaseThread(thread.threadId);
      return { finished: true, error: "已取消" };
    }

    let announce: (result: CodexMagpieRunResult) => void = () => {};
    const ready = new Promise<CodexMagpieRunResult>((resolve) => {
      announce = resolve;
    });
    const run: ActiveRun = {
      threadId: thread.threadId,
      turnId: null,
      input,
      buffer: [],
      steers: [],
      abortRequested: false,
      interruptSent: false,
      settled: false,
      terminal: null,
      settledNotified: false,
      usage: null,
      resolve: announce,
      removeAbort: () => {},
      graceTimer: null,
    };
    this.runs.set(run.threadId, run);
    const onAbort = () => {
      run.abortRequested = true;
      this.requestInterrupt(run);
    };
    input.signal.addEventListener("abort", onAbort, { once: true });
    run.removeAbort = () => input.signal.removeEventListener("abort", onAbort);

    this.emit(run, {
      type: "thread.started",
      thread_id: thread.threadId,
      ...(thread.path ? { thread_path: thread.path } : {}),
    });

    if (input.signal.aborted) {
      // Aborted before the first turn/start (including inside the thread.started callback):
      // release the thread instead of starting a turn.
      await this.settle(run, { finished: true, error: "已取消" });
      return ready;
    }

    // Never block the turn's completion on the turn/start acknowledgement: a slow or lost
    // ACK must not delay a confirmed terminal outcome or its thread release.
    void this.dispatchTurnStart(run, thread.threadId, input);
    return ready;
  }

  /** Waits for setup without delaying an abort; the underlying setup request keeps running. */
  private untilAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
    if (signal.aborted) return Promise.reject(new Error("已取消"));
    return new Promise<T>((resolve, reject) => {
      const cleanup = () => signal.removeEventListener("abort", onAbort);
      const onAbort = () => {
        cleanup();
        reject(new Error("已取消"));
      };
      signal.addEventListener("abort", onAbort, { once: true });
      promise.then(
        (value) => {
          cleanup();
          resolve(value);
        },
        (error) => {
          cleanup();
          reject(error);
        },
      );
    });
  }

  /**
   * Releases a thread that answered after the setup phase was already cancelled. A resumed thread
   * is only touched when it is the requested thread; a different id may belong to a sibling task.
   */
  private releaseLateThread(input: CodexMagpieRunInput, thread: ThreadIdentity): void {
    if (input.sessionId !== null && thread.threadId !== input.sessionId) return;
    // A live run owns the subscription now; its own cleanup will release it.
    if (this.runs.has(thread.threadId)) return;
    void this.releaseThread(thread.threadId);
  }

  /**
   * Remembers a cancelled resume's pending late release so a new run for the same thread waits
   * for it. Setups are chained so several cancelled opens cannot release a newer active turn.
   */
  private trackPendingSetup(threadId: string, opening: Promise<ThreadIdentity>): void {
    const previous = (this.pendingSetups.get(threadId) ?? Promise.resolve()).catch(
      () => undefined,
    );
    const own = opening
      .then(
        async (late) => {
          if (late.threadId !== threadId || this.runs.has(threadId)) return;
          await this.releaseThread(threadId);
        },
        () => undefined,
      )
      .catch(() => undefined);
    const cleanup = Promise.all([previous, own]).then(() => undefined);
    this.pendingSetups.set(threadId, cleanup);
    void cleanup.then(() => {
      if (this.pendingSetups.get(threadId) === cleanup) this.pendingSetups.delete(threadId);
    });
  }

  /**
   * Sends `turn/start` and adopts whichever turn identity arrives first (this ACK or a
   * `turn/started` notification). The turn's turn id is required to interrupt it, so an ACK
   * timeout is only fatal when no notification identified the turn.
   */
  private async dispatchTurnStart(
    run: ActiveRun,
    threadId: string,
    input: CodexMagpieRunInput,
  ): Promise<void> {
    let response: JsonRecord | null;
    try {
      response = asRecord(
        await this.request(
          "turn/start",
          {
            threadId,
            input: [{ type: "text", text: input.prompt, text_elements: [] }],
            cwd: input.cwd,
            ...(input.model ? { model: input.model } : {}),
            ...(input.effort ? { effort: input.effort } : {}),
          },
          this.turnStartTimeoutMs,
        ),
      );
    } catch (error) {
      if (run.settled || run.terminal) return;
      const message = messageOf(error);
      const timedOut = message.endsWith("请求超时");
      if (run.turnId !== null) {
        // The turn is already identified; a slow ACK simply means we stop waiting for it.
        if (timedOut) return;
        this.notifyTurnSettled(run);
        this.emit(run, { type: "turn.failed", error: { message } });
        await this.settle(run, { finished: true, error: message });
        return;
      }
      if (timedOut) {
        // It may have started without an id we can interrupt: never claim it stopped.
        await this.settle(run, { finished: false, error: `turn/start 未确认: ${message}` });
        return;
      }
      this.notifyTurnSettled(run);
      this.emit(run, { type: "turn.failed", error: { message } });
      await this.settle(run, {
        finished: true,
        error: `app-server 拒绝 turn/start，没有运行中的 turn: ${message}`,
      });
      return;
    }

    const turn = asRecord(response?.turn);
    const turnId = turn && typeof turn.id === "string" ? turn.id : null;
    if (!turnId) {
      if (!run.settled && run.turnId === null) {
        await this.settle(run, { finished: false, error: "turn/start 响应缺少 turn ID" });
      }
      return;
    }
    this.adoptTurn(run, turnId);
  }

  /** Accepts the first turn identity for this run; later turn ids are other turns. */
  private adoptTurn(run: ActiveRun, turnId: string): void {
    if (run.settled || run.turnId !== null) return;
    run.turnId = turnId;
    run.input.onSteerReady?.(async text => {
      if (run.terminal || run.settled || run.abortRequested) return "queued";
      try {
        const request = this.request("turn/steer", {
          threadId: run.threadId, expectedTurnId: turnId,
          input: [{ type: "text", text, text_elements: [] }],
        }, this.releaseTimeoutMs);
        run.steers.push(request);
        const response = asRecord(await request);
        return response?.turnId === turnId ? "delivered" : "unknown";
      } catch (error) {
        return error instanceof MagpieRpcError ? "queued" : "unknown";
      }
    });
    this.emit(run, { type: "turn.started" });
    this.flushBuffer(run);
    this.requestInterrupt(run);
  }

  private attach(): void {
    this.child.stdout?.on("data", (chunk: Buffer) => this.onData(chunk));
    // Raw stderr is owned by the guardian log; keep the stream drained without buffering it.
    this.child.stderr?.on("data", () => {});
    this.child.stdin?.on("error", () => {});
    this.child.on("exit", () => this.markDead("Codex app-server 已退出"));
    this.child.on("close", () => this.markDead("Codex app-server 已关闭"));
    this.child.on("error", (error) =>
      this.markDead(`Codex app-server 进程错误: ${messageOf(error)}`),
    );
  }

  private onData(chunk: Buffer): void {
    this.remainder += this.decoder.write(chunk);
    let index = this.remainder.indexOf("\n");
    while (index >= 0) {
      const line = this.remainder.slice(0, index).trim();
      this.remainder = this.remainder.slice(index + 1);
      if (line) this.onLine(line);
      index = this.remainder.indexOf("\n");
    }
    // A single runaway line is protocol garbage; drop it instead of growing without bound.
    if (this.remainder.length > 8 * 1024 * 1024) this.remainder = "";
  }

  private onLine(line: string): void {
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    const envelope = asRecord(message);
    if (!envelope) return;
    const method = envelope.method;
    if (typeof method === "string") {
      const params = asRecord(envelope.params) ?? {};
      if (envelope.id !== undefined && envelope.id !== null) {
        // The worker never grants approvals; fail explicitly so the turn cannot hang forever.
        this.send({
          id: envelope.id,
          error: { code: -32601, message: `不支持的服务端请求: ${method}` },
        });
        return;
      }
      this.handleNotification(method, params);
      return;
    }
    if (typeof envelope.id !== "number") return;
    const pending = this.pending.get(envelope.id);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pending.delete(envelope.id);
    const error = asRecord(envelope.error);
    if (error) {
      const detail =
        typeof error.message === "string" && error.message ? error.message : "app-server 请求失败";
      pending.reject(new MagpieRpcError(detail));
      return;
    }
    pending.resolve(envelope.result);
  }

  private handleNotification(method: string, params: JsonRecord): void {
    if (method === "thread/closed") {
      const threadId = typeof params.threadId === "string" ? params.threadId : null;
      if (threadId) this.closedWaiters.get(threadId)?.();
      return;
    }
    // Thread identity always comes from the start/resume response, never a notification.
    if (method === "thread/started") return;
    const threadId = typeof params.threadId === "string" ? params.threadId : null;
    if (!threadId) return;
    const run = this.runs.get(threadId);
    if (!run || run.settled) return;
    // Only turn-scoped notifications need a turn id; `turn/started` itself is our identity.
    if (run.turnId === null && method !== "turn/started") {
      if (run.buffer.length < MAX_BUFFERED_NOTIFICATIONS) run.buffer.push({ method, params });
      return;
    }
    this.deliver(run, method, params);
  }

  private flushBuffer(run: ActiveRun): void {
    const buffered = run.buffer.splice(0, run.buffer.length);
    for (const entry of buffered) {
      if (run.settled) return;
      this.deliver(run, entry.method, entry.params);
    }
  }

  private deliver(run: ActiveRun, method: string, params: JsonRecord): void {
    if (run.settled) return;
    // Once the turn outcome is confirmed, only trailing usage for that same turn is still
    // meaningful. Everything else belongs to a finished run and must not leak into its events.
    if (run.terminal) {
      if (method === "thread/tokenUsage/updated") this.recordUsage(run, params);
      return;
    }
    switch (method) {
      case "turn/started": {
        const turnId = turnIdOf(params);
        if (!turnId) return;
        this.adoptTurn(run, turnId);
        return;
      }
      case "turn/completed": {
        if (turnIdOf(params) !== run.turnId) return;
        const turn = asRecord(params.turn);
        const status = typeof turn?.status === "string" ? turn.status : "";
        const message = turnError(turn);
        if (status === "completed") {
          // Delay the normalized terminal event until the thread closes so a trailing usage
          // notification still lands in the event the caller persists.
          this.confirmTerminal(
            run,
            { finished: true, error: null },
            { type: "turn.completed" },
          );
          return;
        }
        const failure = message ?? (status === "interrupted" ? "本轮已中断" : "Codex 报告 turn.failed");
        this.confirmTerminal(
          run,
          { finished: true, error: failure },
          { type: "turn.failed", error: { message: failure } },
        );
        return;
      }
      case "item/started":
      case "item/completed": {
        if (turnIdOf(params) !== run.turnId) return;
        const item = asRecord(params.item);
        if (!item) return;
        const phase = method === "item/started" ? "started" : "completed";
        const normalized = normalizeItem(item, phase);
        if (!normalized) return;
        this.emit(run, {
          type: phase === "started" ? "item.started" : "item.completed",
          item: normalized,
        });
        return;
      }
      case "thread/tokenUsage/updated": {
        this.recordUsage(run, params);
        return;
      }
      default:
        return;
    }
  }

  /** Records cumulative thread usage only when it belongs to this run's own turn. */
  private recordUsage(run: ActiveRun, params: JsonRecord): void {
    if (turnIdOf(params) !== run.turnId) return;
    const usage = execUsage(asRecord(params.tokenUsage)?.total);
    // Cumulative thread total: the caller diffs it against the rollout baseline.
    if (usage) run.usage = usage;
  }

  /**
   * Freezes the confirmed outcome and notifies the caller before any unsubscribe wait. The run
   * stays registered so trailing usage for the same turn can still be collected.
   */
  private confirmTerminal(
    run: ActiveRun,
    result: CodexMagpieRunResult,
    event: Record<string, unknown>,
  ): void {
    if (run.settled || run.terminal) return;
    run.terminal = { result, event };
    if (run.graceTimer) {
      clearTimeout(run.graceTimer);
      run.graceTimer = null;
    }
    // The turn is over: a later stop must not interrupt it or claim it was never confirmed.
    run.removeAbort();
    this.notifyTurnSettled(run);
    void this.finishTerminal(run);
  }

  /** Emits the confirmed terminal event after trailing usage collection, then resolves the run. */
  private async finishTerminal(run: ActiveRun): Promise<void> {
    const terminal = run.terminal;
    if (!terminal) return;
    // A steer rejection can arrive after turn/completed. Finish mailbox delivery before review.
    await Promise.all([this.releaseThread(run.threadId), Promise.allSettled(run.steers)]);
    if (run.settled) return;
    this.emitTerminal(run, terminal);
    run.settled = true;
    run.removeAbort();
    if (run.graceTimer) {
      clearTimeout(run.graceTimer);
      run.graceTimer = null;
    }
    if (this.runs.get(run.threadId) === run) this.runs.delete(run.threadId);
    run.resolve(terminal.result);
  }

  private emitTerminal(run: ActiveRun, terminal: TerminalOutcome): void {
    if (terminal.event.type === "turn.completed" && run.usage) {
      this.emit(run, { ...terminal.event, usage: run.usage });
      return;
    }
    this.emit(run, terminal.event);
  }

  /** Notifies the run owner once that a confirmed outcome exists. */
  private notifyTurnSettled(run: ActiveRun): void {
    if (run.settledNotified) return;
    run.settledNotified = true;
    try {
      run.input.onTurnSettled?.();
    } catch {
      // The caller's bookkeeping must never break protocol state.
    }
  }

  private requestInterrupt(run: ActiveRun): void {
    if (!run.abortRequested || run.settled || run.terminal) return;
    if (run.turnId !== null && !run.interruptSent) {
      run.interruptSent = true;
      // Only our own turn id is interrupted; siblings on this connection are untouched.
      void this.request("turn/interrupt", { threadId: run.threadId, turnId: run.turnId }).catch(
        () => undefined,
      );
    }
    if (run.graceTimer) return;
    // The grace countdown also covers a cancel raised while turn/start is still unacknowledged:
    // waiting for the turn id must not defer confirmation to the generic turn/start timeout.
    run.graceTimer = setTimeout(() => {
      if (run.settled) return;
      void this.settle(run, {
        finished: false,
        error: "取消未确认: 没有收到本轮终态通知",
      });
    }, this.interruptGraceMs);
    run.graceTimer.unref?.();
  }

  private async settle(run: ActiveRun, result: CodexMagpieRunResult): Promise<void> {
    if (run.settled) return;
    run.settled = true;
    run.removeAbort();
    if (run.graceTimer) {
      clearTimeout(run.graceTimer);
      run.graceTimer = null;
    }
    if (this.runs.get(run.threadId) === run) this.runs.delete(run.threadId);
    await this.releaseThread(run.threadId);
    run.resolve(result);
  }

  /** Unsubscribes the run's thread and waits (bounded) for `thread/closed`. */
  private async releaseThread(threadId: string): Promise<void> {
    if (!this.isAlive) return;
    let resolveClosed: () => void = () => {};
    let timer: NodeJS.Timeout | null = null;
    const closed = new Promise<void>((resolve) => {
      resolveClosed = resolve;
      this.closedWaiters.set(threadId, resolve);
      timer = setTimeout(resolve, this.releaseTimeoutMs);
      timer.unref?.();
    });
    try {
      const response = asRecord(
        await this.request("thread/unsubscribe", { threadId }, this.releaseTimeoutMs),
      );
      // `notSubscribed`/`notLoaded` mean the server already dropped the subscription: there is
      // nothing left to close, so do not burn the rest of the caller's stop budget waiting.
      if (response?.status === "notLoaded" || response?.status === "notSubscribed") {
        resolveClosed();
      }
      await closed;
    } catch {
      // Connection already failing; nothing left to release.
    } finally {
      if (timer) clearTimeout(timer);
      this.closedWaiters.delete(threadId);
    }
  }

  /** Resolves after `ms`, or rejects as soon as the signal aborts (including between retries). */
  private abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
    if (signal.aborted) return Promise.reject(new Error("已取消"));
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      }, ms);
      timer.unref?.();
      const onAbort = () => {
        clearTimeout(timer);
        reject(new Error("已取消"));
      };
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  private async startThread(input: CodexMagpieRunInput): Promise<{
    threadId: string;
    path: string | null;
    source: string | null;
  }> {
    const response = asRecord(
      await this.request("thread/start", {
        cwd: input.cwd,
        threadSource: THREAD_SOURCE,
        ephemeral: false,
        ...(input.model ? { model: input.model } : {}),
      }),
    );
    return this.readThread(response, "thread/start");
  }

  private async resumeThread(
    sessionId: string,
    input: CodexMagpieRunInput,
    signal: AbortSignal,
  ): Promise<ThreadIdentity> {
    const params = {
      threadId: sessionId,
      cwd: input.cwd,
      ...(input.model ? { model: input.model } : {}),
    };
    // A just-unsubscribed thread answers "still closing"; retry briefly instead of failing.
    let lastError: unknown = null;
    for (let attempt = 0; attempt < 5; attempt++) {
      if (signal.aborted) throw new Error("已取消");
      try {
        const response = asRecord(await this.request("thread/resume", params));
        return this.readThread(response, "thread/resume");
      } catch (error) {
        lastError = error;
        if (!/closing|not loaded/i.test(messageOf(error)) || !this.isAlive) break;
        await this.abortableSleep(200, signal);
      }
    }
    throw lastError instanceof Error ? lastError : new Error("thread/resume 失败");
  }

  private readThread(
    response: JsonRecord | null,
    method: string,
  ): { threadId: string; path: string | null; source: string | null } {
    const thread = asRecord(response?.thread);
    const threadId = thread && typeof thread.id === "string" ? thread.id : null;
    if (!threadId) throw new Error(`${method} 响应缺少线程 ID`);
    return {
      threadId,
      path: thread && typeof thread.path === "string" ? thread.path : null,
      source: thread && typeof thread.threadSource === "string" ? thread.threadSource : null,
    };
  }

  private request(method: string, params: JsonRecord, timeoutMs = this.requestTimeoutMs): Promise<unknown> {
    if (!this.isAlive) return Promise.reject(new Error("Codex app-server 连接已关闭"));
    const id = this.nextId++;
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} 请求超时`));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
      if (!this.send({ id, method, params })) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new Error("Codex app-server 无法写入请求"));
      }
    });
  }

  private send(message: JsonRecord): boolean {
    const stdin = this.child.stdin;
    if (!this.isAlive || !stdin || stdin.destroyed || !stdin.writable) return false;
    try {
      stdin.write(JSON.stringify(message) + "\n");
      return true;
    } catch {
      return false;
    }
  }

  private emit(run: ActiveRun | null, event: Record<string, unknown>): void {
    if (!run) return;
    try {
      run.input.onEvent(event);
    } catch {
      // Event consumers must never break protocol bookkeeping.
    }
  }

  private markDead(reason: string): void {
    if (!this.isAlive) return;
    this.isAlive = false;
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error(reason));
    }
    this.pending.clear();
    for (const run of [...this.runs.values()]) {
      if (run.settled) continue;
      run.settled = true;
      run.removeAbort();
      if (run.graceTimer) clearTimeout(run.graceTimer);
      this.runs.delete(run.threadId);
      if (run.terminal) {
        // The turn already reached a confirmed outcome: keep it even though the connection died.
        this.emitTerminal(run, run.terminal);
        run.resolve(run.terminal.result);
        continue;
      }
      run.resolve({ finished: false, error: reason });
    }
    for (const resolve of [...this.closedWaiters.values()]) resolve();
    this.closedWaiters.clear();
    for (const listener of [...this.failureListeners]) {
      try {
        listener();
      } catch {
        // Listener failures are the listener's problem, not the connection's.
      }
    }
  }
}
