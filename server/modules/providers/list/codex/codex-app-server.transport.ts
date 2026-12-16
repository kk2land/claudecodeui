import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';

import type { CodexRpcClient, CodexRpcFrame } from '@/shared/index.js';
import {
  AppError,
  findApplicationRoot,
  getModuleDirectory,
  isCodexGoalEnabled,
  readObjectRecord,
  readOptionalString,
} from '@/shared/index.js';

import {
  codexAuthCoordinator,
  registerCodexAuthRenewalRunner,
} from './codex-auth-coordinator.js';
import type {
  CodexAuthCoordinatorLike,
  CodexManagedChat,
  CodexManagedWriterLease,
} from './codex-auth-coordinator.js';

type PendingRequest = {
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
};

/**
 * The primary's current ChatGPT credentials, read from the same auth store
 * Codex itself manages. `refresh_token` is deliberately not part of this
 * snapshot: a follower never forwards it.
 */
type FollowerCredentials = {
  accessToken: string;
  accountId: string;
  lastRefresh: string | null;
};

/** Production cadence for noticing a primary-written refresh after a follower 401 exit. */
const FOLLOWER_AUTH_POLL_MS = 5_000;

// V8 strings top out near 512M UTF-16 code units on current Node releases.
// 64 MiB leaves an 8x margin for concatenation while staying above normal
// app-server frames, and stops an unterminated stdout line before overflow.
const MAX_STDOUT_LINE_CHARS = 64 * 1024 * 1024;

// A rollout can be observed empty for a few milliseconds while Codex flushes
// its session metadata. Only these history-reading RPCs may repeat: neither
// submits a user turn, so a retry cannot duplicate a message or a command.
const EMPTY_ROLLOUT_RETRY_METHODS = new Set(['thread/read', 'thread/resume']);
const EMPTY_ROLLOUT_RETRY_DELAYS_MS = [50, 100] as const;
const EMPTY_ROLLOUT_MAX_ATTEMPTS = EMPTY_ROLLOUT_RETRY_DELAYS_MS.length + 1;
// The app-server wraps this thread-store failure as
// `failed to read thread: thread-store internal error: ...`; that exact wrapper
// is an optional prefix here, never an arbitrary one. Full anchoring keeps
// unrelated metadata failures fatal, both paths may contain spaces, and the
// captured pair must name the same rollout file.
const EMPTY_ROLLOUT_ERROR = /^(?:failed to read thread: thread-store internal error: )?failed to read session metadata (.+\.jsonl): rollout at (.+\.jsonl) is empty$/;

/**
 * True only for the transient "rollout ... is empty" rejection that Codex
 * returns while a session file is still being flushed. Consumed by
 * `CodexAppServerTransport.request` to repeat thread/read and thread/resume.
 */
function isEmptyRolloutMetadataError(error: unknown): boolean {
  if (!(error instanceof AppError) || error.code !== 'CODEX_APP_SERVER_REJECTED') return false;
  const match = EMPTY_ROLLOUT_ERROR.exec(error.message);
  return Boolean(match) && match![1] === match![2];
}

/**
 * Reads the credentials the primary keeps in `$CODEX_HOME/auth.json`. A
 * missing file is the only absence signal and returns null; every other read,
 * parse or shape failure stays a hard follower-auth failure. No token value is
 * included in an error message.
 */
async function readFollowerCredentialsIfPresent(): Promise<FollowerCredentials | null> {
  const home = process.env.CODEX_HOME?.trim() || path.join(os.homedir(), '.codex');
  let record: Record<string, unknown> | null;
  try {
    record = readObjectRecord(JSON.parse(await readFile(path.join(home, 'auth.json'), 'utf8')));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new AppError('Codex follower auth is unavailable.', {
      code: 'CODEX_FOLLOWER_AUTH_UNAVAILABLE',
      statusCode: 503,
    });
  }
  const tokens = readObjectRecord(record?.tokens) ?? {};
  const accessToken = readOptionalString(tokens.access_token);
  const accountId = readOptionalString(tokens.account_id);
  if (!accessToken || !accountId) {
    throw new AppError('Codex follower auth has no ChatGPT tokens for the selected account.', {
      code: 'CODEX_FOLLOWER_AUTH_UNAVAILABLE',
      statusCode: 503,
    });
  }
  const rawLastRefresh = record?.last_refresh;
  const lastRefresh = typeof rawLastRefresh === 'string' && rawLastRefresh.length > 0 ? rawLastRefresh : null;
  return { accessToken, accountId, lastRefresh };
}

/**
 * Strict variant for refresh and 401 recovery callers: a missing file is a
 * hard follower-auth failure there, never a reason to continue without auth.
 */
async function readFollowerCredentials(): Promise<FollowerCredentials> {
  const credentials = await readFollowerCredentialsIfPresent();
  if (!credentials) {
    throw new AppError('Codex follower auth is unavailable.', {
      code: 'CODEX_FOLLOWER_AUTH_UNAVAILABLE',
      statusCode: 503,
    });
  }
  return credentials;
}

/**
 * True only when the primary wrote a nonempty `last_refresh` for the same
 * account that differs from the child's snapshot. An absent old timestamp is
 * allowed; an access-token change alone is not evidence of a refresh.
 */
function hasNewerFollowerCredentials(next: FollowerCredentials, previous: FollowerCredentials): boolean {
  return next.accountId === previous.accountId
    && next.lastRefresh !== null
    && next.lastRefresh !== previous.lastRefresh;
}

/**
 * Best-effort fallback when stderr survives. Only an app-server line that
 * names both a 401 and an auth/token/credential/login failure can schedule a
 * follower restart; tool and MCP lines are excluded so their own 401s cannot
 * look like Codex auth loss. The structured refresh request is the primary
 * signal and is tracked separately.
 */
function isFollowerAuthExit(stderr: string): boolean {
  return stderr.split('\n').some((line) =>
    /\b401\b/.test(line)
    && /\b(?:unauthorized|auth|token|credential|login)\b/i.test(line)
    && !/\b(?:tool|mcp)\b/i.test(line));
}

/** Providers' runtime and fork adapter share this lazy, bidirectional stdio connection. */
export class CodexAppServerTransport implements CodexRpcClient {
  private child: ChildProcessWithoutNullStreams | null = null;
  private startedAt: number | null = null;
  private ready: Promise<void> | null = null;
  private nextId = 0;
  private pending = new Map<string | number, PendingRequest>();
  private notifications = new Set<(frame: CodexRpcFrame) => void>();
  private requests = new Set<(frame: CodexRpcFrame) => Promise<unknown>>();
  private exits = new Set<(error: Error, appServerInstanceId?: string) => void>();
  private stderr = '';
  private closed = false;
  private stopping: Promise<void> | null = null;
  // Keep a timed-out stop target (or a detached child awaiting exit) blocked
  // until its exit is confirmed.
  private stopTarget: ChildProcessWithoutNullStreams | null = null;
  private launcherPath: string | null = null;
  private cliVersion: string | null = null;
  // Physical connection identity, reserved before lazy spawn and cleared when
  // that child exits. Logical Worker ownership is independent of this value.
  private connectionInstanceId: string | null = null;
  private workerMcpUrl: string | null = null;
  /**
   * Auth role frozen for the current child. Production chooses it when the
   * child starts: the shared auth coordinator grants the single managed writer
   * slot, otherwise the child is a standby follower. It never changes while a
   * child lives, so a mid-life election cannot turn an ephemeral child managed.
   */
  private readonly childModes = new WeakMap<ChildProcessWithoutNullStreams, 'managed' | 'follower'>();
  private readonly authCoordinator: CodexAuthCoordinatorLike | null;
  private managedChatRegistration: CodexManagedChat | null = null;
  /**
   * Real exit barriers for every live child this transport started. A stream
   * EPIPE clears `child` early, so shutdown still needs the process identity
   * and a barrier that resolves only when that process exits.
   */
  private readonly childExitBarriers = new Map<ChildProcessWithoutNullStreams, Promise<void>>();
  /** Credentials injected into the current child; never contains a refresh token. */
  private followerCredentials: FollowerCredentials | null = null;
  private followerAuthPoll: ReturnType<typeof setTimeout> | null = null;
  /** Child whose structured unauthorized refresh most recently failed. */
  private followerAuthFailureChild: ChildProcessWithoutNullStreams | null = null;
  /**
   * Incremented by demand, stop and close so a start awaiting the coordinator's
   * writer election cannot spawn after invalidation, and a detached child's
   * later exit cannot revive a superseded auth recovery.
   */
  private startGeneration = 0;

  constructor(private readonly options: {
    spawn?: () => ChildProcessWithoutNullStreams;
    timeoutMs?: number;
    stopTimeoutMs?: number;
    /** Explicit transport mode; production otherwise elects through the auth coordinator. */
    authMode?: 'managed' | 'follower';
    /** Test seam for the follower 401 restart poll; production uses 5 seconds. */
    authRefreshPollMs?: number;
    /** Explicit coordinator for tests; production uses the shared singleton. */
    authCoordinator?: CodexAuthCoordinatorLike;
    /** Short-lived renewal transports must not register as live chat connections. */
    forAuthRenewal?: boolean;
    /** Test seam for the stdout single-line guard; production uses 64 MiB characters. */
    maxStdoutLineChars?: number;
  } = {}) {
    // A custom spawn is an isolated test seam and stays managed unless the
    // caller supplies a coordinator explicitly. Production has no spawn seam.
    this.authCoordinator = options.authMode || options.forAuthRenewal || (options.spawn && !options.authCoordinator)
      ? null
      : options.authCoordinator ?? codexAuthCoordinator;
  }

  /** Providers' composition boundary supplies the disabled Worker declaration before lazy startup. */
  setWorkerMcpUrl(url: string | null): void {
    this.workerMcpUrl = url;
  }

  onNotification(listener: (frame: CodexRpcFrame) => void) {
    this.notifications.add(listener);
    return () => { this.notifications.delete(listener); };
  }

  onRequest(listener: (frame: CodexRpcFrame) => Promise<unknown>) {
    this.requests.add(listener);
    return () => { this.requests.delete(listener); };
  }

  onExit(listener: (error: Error, appServerInstanceId?: string) => void) {
    this.exits.add(listener);
    return () => { this.exits.delete(listener); };
  }

  async request<T = Record<string, any>>(method: string, params?: unknown): Promise<T> {
    if (this.closed) throw new Error('Codex app-server is shutting down.');
    if (this.isStopping) throw new AppError('Codex app-server is stopping.', { code: 'CODEX_APP_SERVER_STOPPING', statusCode: 409 });
    // Worker keepalive may refresh an idle proxy, but it must never create one.
    if (method === 'thread/loaded/list' && !this.child) return { data: [] } as T;
    await this.ensureReady();
    const canRetry = EMPTY_ROLLOUT_RETRY_METHODS.has(method);
    // Bind the request to the connection it started on. A retry may only repeat
    // on that same child, so a replacement process can never receive a replayed
    // read/resume (not even before its own initialize completes).
    const boundChild = this.child;
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.call(method, params) as T;
      } catch (error) {
        const retryable = canRetry && isEmptyRolloutMetadataError(error) && attempt < EMPTY_ROLLOUT_MAX_ATTEMPTS
          && this.isCurrentConnection(boundChild);
        if (!retryable || !await this.waitToRetry(boundChild!, EMPTY_ROLLOUT_RETRY_DELAYS_MS[attempt - 1])) throw error;
        // The timer fired on the live connection, but this continuation can run
        // after a later stop/exit and an explicit request already replaced the
        // process. Re-check here, immediately before the next send.
        if (!this.isCurrentConnection(boundChild)) throw error;
      }
    }
  }

  /** A retry target is usable only while it is still the current, live child. */
  private isCurrentConnection(child: ChildProcessWithoutNullStreams | null): boolean {
    return child !== null && this.child === child && !this.closed && !this.isStopping;
  }

  /**
   * Waits out one retry delay without spawning, resuming or re-initializing.
   * Resolves false when the bound child is no longer the live connection, so
   * the caller rethrows the original error instead of targeting a replacement.
   */
  private waitToRetry(child: ChildProcessWithoutNullStreams, delayMs: number): Promise<boolean> {
    return new Promise((resolve) => {
      if (!this.isCurrentConnection(child)) return resolve(false);
      const stopped = () => { child.off('exit', onStop); child.off('close', onStop); clearTimeout(timer); resolve(false); };
      const onStop = () => stopped();
      const timer = setTimeout(() => {
        child.off('exit', onStop); child.off('close', onStop);
        resolve(this.isCurrentConnection(child));
      }, delayMs);
      child.once('exit', onStop);
      child.once('close', onStop);
    });
  }

  get status() {
    // Before the first spawn, the bundled launcher identity is read lazily from
    // package metadata (never by spawning), so a mounted session can decide
    // whether predictions are supported without a handshake. A custom spawn has
    // no bundled identity and reports null until its real init echo arrives.
    if (!this.options.spawn && (!this.launcherPath || !this.cliVersion)) this.readBundledIdentity();
    return {
      running: this.child !== null,
      pid: this.child?.pid ?? null,
      startedAt: this.startedAt,
      pendingRequests: this.pending.size,
      launcherPath: this.launcherPath,
      cliVersion: this.cliVersion,
    };
  }

  /**
   * Resolves the packaged launcher path and its package version without
   * starting a process. Missing metadata leaves both null; `start()` still
   * throws the AppError that the runtime relies on.
   */
  private readBundledIdentity(): void {
    try {
      // The app-server runs the `@openai/codex-app-server-compat` SDK alias's pinned CLI
      // because 0.166 refuses a thread from another provider's process, which would break
      // per-session model-provider switching and same-thread resumes; the alias keeps that
      // CLI nested so the root `codex` bin stays on the main-branch release.
      const requireFromCompatSdk = createRequire(import.meta.resolve('@openai/codex-app-server-compat'));
      const launcher = requireFromCompatSdk.resolve('@openai/codex/bin/codex.js');
      const version = (requireFromCompatSdk('@openai/codex/package.json') as { version: string }).version;
      if (!this.launcherPath) this.launcherPath = launcher;
      if (!this.cliVersion) this.cliVersion = version;
    } catch {
      // Absent bundle stays unknown; only an actual send fails with the AppError.
    }
  }

  /** The router excludes native queues and sends until a SIGTERM target has actually exited. */
  get isStopping(): boolean {
    return Boolean(this.stopping || this.stopTarget);
  }

  /** The runtime reserves this before requesting thread config from the Worker bridge. */
  get instanceId(): string | null {
    return this.connectionInstanceId;
  }

  /** Reuses the reserved id so `prepareSession` and the spawned child name one generation. */
  ensureInstanceId(): string {
    return this.connectionInstanceId ??= randomUUID();
  }

  private ensureReady(): Promise<void> {
    if (this.closed) return Promise.reject(new Error('Codex app-server is shutting down.'));
    if (this.isStopping) return Promise.reject(new AppError('Codex app-server is stopping.', { code: 'CODEX_APP_SERVER_STOPPING', statusCode: 409 }));
    if (this.ready) return this.ready;
    this.startGeneration++;
    // A real caller demand starting a child supersedes a pending post-401 poll,
    // even while the auth file timestamp is unchanged.
    this.cancelFollowerAuthPoll();
    const ready = this.start();
    this.ready = ready;
    void ready.catch(() => { if (this.ready === ready) this.ready = null; });
    return ready;
  }

  private async start(): Promise<void> {
    this.ensureInstanceId();
    const require = createRequire(import.meta.url);
    const generation = this.startGeneration;
    let lease: CodexManagedWriterLease | null = null;
    let mode: 'managed' | 'follower' = 'managed';
    if (this.options.authMode) {
      mode = this.options.authMode;
    } else if (this.authCoordinator) {
      // Election is synchronous with respect to this spawn: either this child
      // takes the one managed writer slot and its SQLite transaction, or it is
      // born a standby follower. The role is frozen for the child's lifetime.
      lease = await this.authCoordinator.reserveManagedWriter();
      if (generation !== this.startGeneration || this.closed || this.isStopping) {
        lease?.release();
        throw this.closed
          ? new Error('Codex app-server is shutting down.')
          : new AppError('Codex app-server is stopping.', { code: 'CODEX_APP_SERVER_STOPPING', statusCode: 409 });
      }
      mode = lease ? 'managed' : 'follower';
    }
    const follower = mode === 'follower';
    let child: ChildProcessWithoutNullStreams;
    try {
      if (this.options.spawn) {
        child = this.options.spawn();
      } else {
        this.readBundledIdentity();
        if (!this.launcherPath || !this.cliVersion) {
          throw new AppError('The bundled Codex CLI is not installed.', { code: 'CODEX_APP_SERVER_UNAVAILABLE', statusCode: 503 });
        }
        const launcher = this.launcherPath;
        // This private connection owns every subscription. Release unsubscribed
        // threads promptly so SDK compatibility can resume their latest rollout.
        child = spawn(process.execPath, [launcher, 'app-server', '--listen', 'stdio://', '-c', 'thread_unload_delay_secs=0',
          '-c', `features.goals=${isCodexGoalEnabled()}`,
          // The follower never reads or writes managed credentials. This keeps
          // the injected tokens in the child's memory for its lifetime.
          ...(follower ? ['-c', 'cli_auth_credentials_store="ephemeral"'] : []),
          // A complete, disabled transport also makes prediction-only overrides
          // valid when config.toml has no Worker entry. Owner tokens stay per thread.
          ...(this.workerMcpUrl ? ['-c', `mcp_servers.cloudcli_workers.url=${JSON.stringify(this.workerMcpUrl)}`,
            '-c', 'mcp_servers.cloudcli_workers.enabled=false'] : [])], {
          env: process.env,
          stdio: ['pipe', 'pipe', 'pipe'],
        });
      }
    } catch (error) {
      lease?.release();
      throw error;
    }
    this.childModes.set(child, mode);
    this.child = child;
    this.startedAt = child.pid != null ? Date.now() : null;
    this.stderr = '';
    let childStderr = '';
    child.stderr.on('data', (chunk) => {
      childStderr = (childStderr + String(chunk)).slice(-2000);
      if (this.child === child) this.stderr = childStderr;
    });
    let managedRegistration: CodexManagedChat | null = null;
    let leaseReleased = false;
    const releaseLease = () => {
      if (leaseReleased) return;
      leaseReleased = true;
      lease?.release();
    };
    // The shared transaction is released only on the real exit barrier, never
    // on an EPIPE or other stream failure that precedes it.
    child.once('exit', () => {
      releaseLease();
      if (managedRegistration && this.managedChatRegistration === managedRegistration) {
        this.managedChatRegistration = null;
        this.authCoordinator?.registerManagedChat(null);
      }
    });
    // A child that failed to spawn has no pid: error/close evidence is its
    // real exit barrier, so the writer slot cannot leak forever.
    const releaseAfterSpawnFailure = () => { if (child.pid == null) releaseLease(); };
    child.once('error', releaseAfterSpawnFailure);
    let resolveExit!: () => void;
    const barrier = new Promise<void>((resolve) => { resolveExit = resolve; });
    this.childExitBarriers.set(child, barrier);
    const onExit = () => {
      this.childExitBarriers.delete(child);
      resolveExit();
    };
    child.once('exit', onExit);
    child.once('close', onExit);
    // A stream failure detaches the child from new RPC traffic, but the process
    // may still be alive. Keep its credentials and auth evidence for the real
    // exit without re-emitting onExit or replaying pending requests.
    let detachedFollower: {
      credentials: FollowerCredentials;
      authFailure: boolean;
      generation: number;
    } | null = null;
    const fail = (error: Error, exited = false) => {
      if (this.child !== child) return;
      // Pipe errors during SIGTERM are not proof that the process has exited.
      if (this.stopTarget === child && !exited) return;
      const followerChild = this.childModes.get(child) === 'follower';
      if (!exited && followerChild && this.followerCredentials) {
        detachedFollower = {
          credentials: this.followerCredentials,
          authFailure: this.followerAuthFailureChild === child,
          generation: this.startGeneration,
        };
      }
      // A broken pipe does not prove the child has exited; release the process too.
      if (!exited && !child.killed) child.kill('SIGTERM');
      this.child = null;
      if (this.stopTarget === child) this.stopTarget = null;
      this.startedAt = null;
      this.ready = null;
      // Capture the physical generation before clearing it. Worker ownership
      // survives this transport; listeners still receive the exited identity.
      const instanceId = this.connectionInstanceId;
      this.connectionInstanceId = null;
      this.followerCredentials = null;
      this.followerAuthFailureChild = null;
      if (this.managedChatRegistration) {
        this.managedChatRegistration = null;
        this.authCoordinator?.registerManagedChat(null);
      }
      for (const entry of this.pending.values()) {
        clearTimeout(entry.timer);
        entry.reject(error);
      }
      this.pending.clear();
      for (const listener of this.exits) listener(error, instanceId ?? undefined);
    };
    const maxLineChars = this.options.maxStdoutLineChars ?? MAX_STDOUT_LINE_CHARS;
    let lineBuffer = '';
    let lineFailed = false;
    const processLine = (line: string) => {
      const normalized = line.endsWith('\r') ? line.slice(0, -1) : line;
      if (this.child !== child || !normalized.trim()) return;
      try {
        const frame = JSON.parse(normalized) as CodexRpcFrame;
        if (!frame || typeof frame !== 'object') return;
        this.receive(frame, child);
      } catch {
        // Ignore banners without treating stderr or non-JSON stdout as RPC replies.
      }
    };
    const failLongLine = () => {
      lineFailed = true;
      lineBuffer = '';
      fail(new AppError(`Codex app-server stdout line exceeded ${maxLineChars} characters.`, {
        code: 'CODEX_APP_SERVER_LINE_TOO_LONG',
        statusCode: 502,
      }));
    };
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      if (lineFailed || this.child !== child) return;
      let start = 0;
      while (start < chunk.length) {
        const newline = chunk.indexOf('\n', start);
        const end = newline === -1 ? chunk.length : newline;
        const segment = chunk.slice(start, end);
        if (lineBuffer.length + segment.length > maxLineChars) {
          failLongLine();
          return;
        }
        lineBuffer += segment;
        if (newline === -1) break;
        processLine(lineBuffer);
        lineBuffer = '';
        start = newline + 1;
      }
    });
    child.stdout.on('end', () => {
      if (lineFailed || this.child !== child) return;
      const tail = lineBuffer;
      lineBuffer = '';
      if (tail) processLine(tail);
    });
    child.on('error', fail);
    child.on('exit', (code, signal) => {
      const stopped = this.stopTarget === child;
      const current = this.child === child;
      const credentials = detachedFollower?.credentials ?? (current ? this.followerCredentials : null);
      const authFailure = detachedFollower?.authFailure
        || (current && this.followerAuthFailureChild === child)
        || isFollowerAuthExit(childStderr);
      const recoveryGeneration = detachedFollower?.generation ?? this.startGeneration;
      fail(stopped
        ? new AppError('Codex app-server was stopped.', { code: 'CODEX_APP_SERVER_STOPPED', statusCode: 409 })
        : code === 0 ? new AppError('Codex app-server exited normally.', { code: 'CODEX_APP_SERVER_CLEAN_EXIT', statusCode: 503 })
        : new Error(`Codex app-server exited (${code ?? signal}). ${childStderr.trim().split('\n').at(-1) ?? ''}`),
        true);
      if (this.stopTarget === child) this.stopTarget = null;
      if (mode === 'follower' && code !== 0 && !stopped && !this.closed && !this.isStopping
        && credentials && !this.child && recoveryGeneration === this.startGeneration && authFailure) {
        this.scheduleFollowerAuthRestart(credentials);
      }
    });
    child.stdin.on('error', fail);
    child.stdout.on('error', fail);
    child.stderr.on('error', () => {});
    try {
      const version = (require(path.join(findApplicationRoot(getModuleDirectory(import.meta.url)), 'package.json')) as { version: string }).version;
      const initialized = await this.call('initialize', {
        clientInfo: { name: 'cloudcli', title: 'CloudCLI', version },
        capabilities: { experimentalApi: true },
      }) as { userAgent?: string };
      // Prefer the running executable's identity over its npm package metadata.
      // The initialize echo is `<clientName>/<cliVersion> ...`, so the CLI
      // version is the first segment after that name; the prerelease suffix is
      // preserved so the runtime's protocol gate can tell a public stable build
      // apart from an internal/alpha identity.
      this.cliVersion = initialized?.userAgent?.match(/^[^/\s]+\/([0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?)/)?.[1] ?? this.cliVersion;
      await this.write({ method: 'initialized', params: {} }, child);
      if (follower) await this.authorizeFollower(child);
      if (mode === 'managed' && this.authCoordinator && this.child === child) {
        // Idle renewal reuses this live managed connection instead of spawning
        // a second managed writer. `call` never starts or reopens a child, and
        // the connection guard keeps a stale registration from using a later one.
        const registration: CodexManagedChat = {
          request: <T,>(method: string, params?: unknown) => this.isCurrentConnection(child)
            ? this.call(method, params) as Promise<T>
            : Promise.reject<T>(new Error('Codex app-server connection changed during auth renewal.')),
        };
        managedRegistration = registration;
        this.managedChatRegistration = registration;
        this.authCoordinator.registerManagedChat(registration);
      }
    } catch (error) {
      // Keep this child owned until it actually exits. Reusing the stopTarget
      // fence blocks a later request from spawning and overwriting `this.child`
      // while the SIGTERM drain is in flight; fail() clears it on the real exit.
      if (this.child === child && this.stopTarget !== child) {
        this.stopTarget = child;
        if (!child.killed) child.kill('SIGTERM');
      }
      throw error;
    }
  }

  /**
   * Injects the primary's short-lived access token after `initialized` and
   * before any caller request can run. The response type is checked because a
   * failed login must fail the connection rather than silently continue with
   * managed auth.
   */
  private async authorizeFollower(child: ChildProcessWithoutNullStreams): Promise<void> {
    const credentials = await readFollowerCredentialsIfPresent();
    if (this.child !== child) throw new Error('Codex app-server connection changed during follower auth.');
    // A missing auth file means there is no primary token to inject. Keep the
    // follower child in ephemeral mode and serve RPCs instead of failing or
    // falling back to managed login; malformed files still fail above.
    if (!credentials) return;
    let response: { type?: unknown } | undefined;
    try {
      response = await this.call('account/login/start', {
        type: 'chatgptAuthTokens',
        accessToken: credentials.accessToken,
        chatgptAccountId: credentials.accountId,
      }) as { type?: unknown } | undefined;
    } catch (error) {
      // Only an actual server-side login rejection may be rewritten. Lifecycle
      // and transport failures (stop, timeout, clean exit, close) must surface
      // unchanged so callers can distinguish them from auth rejection.
      if (error instanceof AppError && error.code === 'CODEX_APP_SERVER_REJECTED') {
        // Never propagate an app-server message that could echo token material.
        throw new AppError('Codex did not accept the follower auth tokens.', {
          code: 'CODEX_FOLLOWER_AUTH_FAILED',
          statusCode: 502,
        });
      }
      throw error;
    }
    if (response?.type !== 'chatgptAuthTokens') {
      throw new AppError('Codex did not accept the follower auth tokens.', {
        code: 'CODEX_FOLLOWER_AUTH_FAILED',
        statusCode: 502,
      });
    }
    if (this.child !== child) throw new Error('Codex app-server connection changed during follower auth.');
    this.followerCredentials = credentials;
  }

  private call(method: string, params?: unknown): Promise<unknown> {
    if (this.isStopping) return Promise.reject(new AppError('Codex app-server is stopping.', { code: 'CODEX_APP_SERVER_STOPPING', statusCode: 409 }));
    const child = this.child;
    if (!child) return Promise.reject(new Error('Codex app-server is disconnected.'));
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      // A proxy may hold a turn or compaction start while it waits for a shared
      // concurrency slot and submit interval; acknowledge after that queue
      // instead of declaring the turn unknown at the ordinary RPC deadline.
      const startsTurn = method === 'turn/start' || method === 'thread/compact/start';
      const timeoutMs = this.options.timeoutMs ?? (startsTurn ? 15 * 60_000 : 30_000);
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new AppError(`Codex app-server did not confirm ${method}.`, {
          code: 'CODEX_APP_SERVER_TIMEOUT', statusCode: 504, details: { method, resultUnknown: true },
        }));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      void this.write({ id, method, params }, child).catch((error: Error) => {
        const entry = this.pending.get(id);
        if (!entry) return;
        clearTimeout(entry.timer);
        this.pending.delete(id);
        reject(error);
      });
    });
  }

  private write(frame: unknown, child: ChildProcessWithoutNullStreams): Promise<void> {
    return new Promise((resolve, reject) => {
      if (this.child !== child || child.stdin.destroyed) return reject(new Error('Codex app-server connection changed.'));
      // The stream callback observes backpressure and write failures without busy polling.
      child.stdin.write(`${JSON.stringify(frame)}\n`, (error) => error ? reject(error) : resolve());
    });
  }

  private receive(frame: CodexRpcFrame, child: ChildProcessWithoutNullStreams): void {
    if (frame.method) {
      if (frame.id !== undefined) {
        // The follower owns this one Codex-native auth signal. In managed mode
        // it keeps flowing to the runtime's existing unsupported-request path.
        const handler = this.child === child && this.childModes.get(child) === 'follower'
          && frame.method === 'account/chatgptAuthTokens/refresh'
          ? (request: CodexRpcFrame) => this.refreshFollowerAuth(request, child)
          : this.requests.values().next().value;
        void (handler ? handler(frame) : Promise.reject(new Error(`Unsupported request: ${frame.method}`)))
          .then((result) => this.write({ id: frame.id, result }, child))
          .catch((error: Error) => this.write({ id: frame.id, error: { code: -32603, message: error.message } }, child).catch(() => {}));
      } else {
        for (const listener of this.notifications) listener(frame);
      }
      return;
    }
    if (frame.id === undefined) return;
    const entry = this.pending.get(frame.id);
    if (!entry) return;
    this.pending.delete(frame.id);
    clearTimeout(entry.timer);
    if (frame.error) {
      // `data` carries app-server's structured rejection reason (config write
      // errors, model-provider errors); consumers map it to their own errors.
      entry.reject(new AppError(frame.error.message, {
        code: 'CODEX_APP_SERVER_REJECTED', statusCode: 502,
        details: { rpcCode: frame.error.code, rpcData: frame.error.data },
      }));
    } else {
      entry.resolve(frame.result);
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    this.startGeneration++;
    this.cancelFollowerAuthPoll();
    const children = [...this.childExitBarriers.entries()];
    await Promise.all(children.map(async ([child, exited]) => {
      const alive = () => this.childExitBarriers.has(child)
        && child.exitCode == null && child.signalCode == null;
      // Let a deployed proxy finish its own SIGTERM cleanup before escalating.
      const timer = setTimeout(() => {
        if (alive()) child.kill('SIGKILL');
      }, this.options.stopTimeoutMs ?? 5_000);
      try {
        if (alive() && !child.killed) child.kill('SIGTERM');
      } catch {
        // A concurrent exit is handled by the barrier above.
      }
      try {
        await exited;
      } finally {
        clearTimeout(timer);
      }
    }));
  }

  /** The runtime router stops the managed PID without eagerly launching a replacement. */
  async stop(): Promise<void> {
    this.cancelFollowerAuthPoll();
    this.startGeneration++;
    if (this.stopping) return this.stopping;
    const child = this.child;
    const barriers = [...this.childExitBarriers.values()];
    if (!barriers.length) return;
    // Only the current child gets SIGTERM here. A detached old child was
    // already signalled by fail() and close() owns any SIGKILL escalation.
    const target = child ?? [...this.childExitBarriers.keys()][0]!;
    this.stopTarget = target;
    const stopping = new Promise<void>((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout>;
      const cleanup = () => {
        clearTimeout(timer);
        child?.off('error', onError);
      };
      const failStop = (error: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (!child?.killed && this.stopTarget === target) this.stopTarget = null;
        reject(error);
      };
      const onError = (error: Error) => failStop(error);
      const onExited = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve();
      };
      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new AppError('Codex app-server has not exited after SIGTERM. Retry stopping it.', { code: 'CODEX_APP_SERVER_STOP_TIMEOUT', statusCode: 504 }));
      }, this.options.stopTimeoutMs ?? 5000);
      child?.once('error', onError);
      void Promise.all(barriers).then(onExited, onExited);
      if (child) {
        try {
          if (!child.kill('SIGTERM')) failStop(new Error('Could not send SIGTERM to Codex app-server.'));
        } catch (error) {
          failStop(error instanceof Error ? error : new Error(String(error)));
        }
      }
    });
    this.stopping = stopping;
    try { await stopping; }
    finally { if (this.stopping === stopping) this.stopping = null; }
  }

  /**
   * Handles Codex's structured external-auth 401. If the primary already wrote
   * a newer same-account token, return it so the live child can continue; else
   * reject the RPC and let Codex fail that turn. The child is never killed and
   * no exit polling starts while it is alive.
   */
  private async refreshFollowerAuth(frame: CodexRpcFrame, child: ChildProcessWithoutNullStreams): Promise<unknown> {
    const params = readObjectRecord(frame.params) ?? {};
    if (params.reason !== 'unauthorized') {
      throw new Error('Unsupported Codex auth refresh request.');
    }
    try {
      const previous = this.followerCredentials;
      if (!previous) throw new Error('Codex follower auth is not initialized.');
      const previousAccountId = readOptionalString(params.previousAccountId);
      if (previousAccountId && previousAccountId !== previous.accountId) {
        throw new Error('Codex follower auth account does not match the requested account.');
      }
      const next = await readFollowerCredentials();
      if (!this.isCurrentConnection(child)) {
        throw new Error('Codex app-server connection changed during follower auth.');
      }
      if (next.accountId !== previous.accountId) {
        throw new Error('Codex follower auth belongs to another account.');
      }
      if (!hasNewerFollowerCredentials(next, previous)) {
        throw new Error('Codex follower auth has no refreshed token yet.');
      }
      // Replacing the snapshot clears the old failure state, so a later callback
      // is judged against the token actually handed to this child.
      this.followerCredentials = next;
      this.followerAuthFailureChild = null;
      return { accessToken: next.accessToken, chatgptAccountId: next.accountId };
    } catch (error) {
      if (this.child === child) this.followerAuthFailureChild = child;
      throw error;
    }
  }

  /** Starts the single unref'd timer that watches for a primary-written refresh. */
  private scheduleFollowerAuthRestart(previous: FollowerCredentials): void {
    if (this.followerAuthPoll || this.closed || this.isStopping) return;
    const timer = setTimeout(() => {
      void this.checkFollowerAuthRefresh(previous, timer);
    }, this.options.authRefreshPollMs ?? FOLLOWER_AUTH_POLL_MS);
    timer.unref?.();
    this.followerAuthPoll = timer;
  }

  /**
   * Polls the same auth file once. A newer snapshot starts exactly one child
   * through the shared launch promise; otherwise the timer re-arms. The timer
   * identity remains set across the read so stop/close/demand can cancel it.
   */
  private async checkFollowerAuthRefresh(
    previous: FollowerCredentials,
    timer: ReturnType<typeof setTimeout>,
  ): Promise<void> {
    if (this.followerAuthPoll !== timer || this.closed || this.isStopping || this.child) return;
    let next: FollowerCredentials | null = null;
    try {
      next = await readFollowerCredentials();
    } catch {
      // A temporarily missing or partial file is not a launch signal.
    }
    if (this.followerAuthPoll !== timer || this.closed || this.isStopping || this.child) return;
    if (next && hasNewerFollowerCredentials(next, previous)) {
      // `ensureReady` owns the single launch promise and cancels this poll.
      this.cancelFollowerAuthPoll();
      void this.ensureReady().catch(() => {});
      return;
    }
    this.followerAuthPoll = null;
    this.scheduleFollowerAuthRestart(previous);
  }

  private cancelFollowerAuthPoll(): void {
    if (!this.followerAuthPoll) return;
    clearTimeout(this.followerAuthPoll);
    this.followerAuthPoll = null;
  }
}

/**
 * Runtime, forks and side questions share this one lazy host process. Native
 * per-thread `modelProvider` parameters choose each thread's route; the
 * process itself keeps config.toml's default and is never restarted per
 * service.
 */
export const codexAppServerTransport = new CodexAppServerTransport();

// Idle renewal runs a short-lived managed auth-only transport inside the
// coordinator's already-held transaction. Registration only stores a function;
// no filesystem access or timer starts on import.
registerCodexAuthRenewalRunner(async () => {
  const transport = new CodexAppServerTransport({ authMode: 'managed', forAuthRenewal: true });
  try {
    await transport.request('account/read', { refreshToken: true });
  } finally {
    await transport.close();
  }
});
