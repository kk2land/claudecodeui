import { createHash } from 'node:crypto';
import { chmod, lstat, mkdir, readFile, readlink, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import Database from 'better-sqlite3';

/** Coordinator hooks a transport needs without importing its concrete class. */
export type CodexAuthCoordinatorLike = {
  reserveManagedWriter(): Promise<CodexManagedWriterLease | null>;
  registerManagedChat(chat: CodexManagedChat | null): void;
};

/** A live managed app-server connection that can renew credentials in place. */
export type CodexManagedChat = {
  request<T = Record<string, unknown>>(method: string, params?: unknown): Promise<T>;
};

/** Holds the single managed-writer slot until the managed child exits. */
export type CodexManagedWriterLease = {
  release(): void;
};

type CoordinatorOptions = {
  /** Override the auth file for tests; production resolves CODEX_HOME or ~/.codex. */
  authPath?: string;
  /** Override the lock directory for tests; production uses the system user's home. */
  lockRoot?: string;
  /** Test seam for the effective OS user's home; null means coordination is unavailable. */
  resolveSystemHome?: () => string | null;
  /** Election and renewal cadence; production is one minute. */
  cadenceMs?: number;
  /** Proactive renewal window before the access JWT expires. */
  refreshLeadMs?: number;
  now?: () => number;
};

/** Becomes near/past expiry five minutes before the access token actually expires. */
const DEFAULT_REFRESH_LEAD_MS = 5 * 60_000;
/** One cadence for elections, takeover and idle renewal. */
const DEFAULT_CADENCE_MS = 60_000;
/** Suffix for the per-auth-path SQLite lock file. */
const LOCK_FILE_SUFFIX = '.sqlite';

/**
 * Returns the effective system user's home, which is where the cross-process
 * lock lives. It intentionally ignores HOME/CODEX_HOME: two processes that
 * share an auth file can run under different HOME values but one OS account.
 */
function systemUserHome(): string {
  return os.userInfo().homedir;
}

/** Production auth store path, matching Codex's own default when CODEX_HOME is absent. */
function defaultAuthPath(): string {
  const home = process.env.CODEX_HOME?.trim() || path.join(os.homedir(), '.codex');
  return path.join(home, 'auth.json');
}

/** The canonical pathname is hashed so a long symlink target cannot exceed filesystem limits. */
function lockFilePath(lockRoot: string, canonicalAuthPath: string): string {
  return path.join(lockRoot, `${createHash('sha256').update(canonicalAuthPath).digest('hex')}${LOCK_FILE_SUFFIX}`);
}

/**
 * Resolves every existing symlink component and appends missing components
 * literally. A dangling final symlink therefore canonicalizes to its target
 * path even before Codex creates that target, which keeps the lock key stable
 * through file creation and atomic replacement.
 */
async function canonicalizePath(target: string): Promise<string> {
  let resolved = path.resolve(target);
  let symlinks = 0;
  let root = path.parse(resolved).root;
  let parts = resolved.slice(root.length).split(path.sep).filter(Boolean);
  let canonical = root;
  while (parts.length > 0) {
    const part = parts.shift()!;
    const candidate = path.join(canonical, part);
    let entry;
    try {
      entry = await lstat(candidate);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      canonical = candidate;
      for (const rest of parts) canonical = path.join(canonical, rest);
      return canonical;
    }
    if (entry.isSymbolicLink()) {
      if (++symlinks > 40) throw new Error('Codex auth path has too many symbolic links.');
      const link = await readlink(candidate);
      const next = path.resolve(path.dirname(candidate), link);
      resolved = path.join(next, ...parts);
      root = path.parse(resolved).root;
      parts = resolved.slice(root.length).split(path.sep).filter(Boolean);
      canonical = root;
      continue;
    }
    canonical = candidate;
  }
  // Resolve any case/Unicode normalization the OS applies to the final path.
  try {
    return await realpath(canonical);
  } catch (error) {
    // A missing target is expected before Codex creates it. Surface every
    // other failure instead of silently using a path the OS cannot confirm.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return canonical;
    throw error;
  }
}

/** Reads only the JWT `exp` claim; no token value ever leaves this function. */
function accessTokenExpiryMs(accessToken: string): number | null {
  const parts = accessToken.split('.');
  if (parts.length !== 3) return null;
  try {
    const payload = JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8')) as { exp?: unknown };
    return typeof payload.exp === 'number' && Number.isFinite(payload.exp) ? payload.exp * 1000 : null;
  } catch {
    return null;
  }
}

type AuthState = {
  chatGpt: boolean;
  expiresAtMs: number | null;
};

/**
 * Reads the auth store statically. Absent, malformed, non-ChatGPT and opaque
 * tokens are all "nothing proactive to do"; they never justify a native process.
 */
async function readAuthState(authPath: string): Promise<AuthState> {
  let record: Record<string, unknown> | null = null;
  try {
    const parsed = JSON.parse(await readFile(authPath, 'utf8')) as unknown;
    record = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  } catch {
    record = null;
  }
  const tokens = record?.tokens && typeof record.tokens === 'object' && !Array.isArray(record.tokens)
    ? record.tokens as Record<string, unknown>
    : null;
  const accessToken = typeof tokens?.access_token === 'string' && tokens.access_token.length > 0 ? tokens.access_token : null;
  // Older ChatGPT auth files may predate auth_mode. An explicit non-ChatGPT
  // mode is a real signal to leave proactive renewal to that auth flow.
  const chatGptMode = record?.auth_mode === undefined || record.auth_mode === 'chatgpt';
  return {
    chatGpt: chatGptMode && accessToken !== null,
    expiresAtMs: accessToken ? accessTokenExpiryMs(accessToken) : null,
  };
}

/** SQLITE_BUSY is the ordinary standby signal; any other lock failure is diagnosed and retried. */
function isBusyLockError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return (error as { code?: unknown })?.code === 'SQLITE_BUSY' || /\bdatabase is locked\b/i.test(message);
}

/**
 * One manager per shared canonical auth file.
 *
 * The SQLite transaction is acquired with `BEGIN IMMEDIATE`, timeout zero, and
 * is held until the managed writer process has actually exited. A busy result
 * makes this process a normal follower; other lock failures fail managed work
 * closed so two writers can never be assumed safe.
 */
export class CodexAuthCoordinator implements CodexAuthCoordinatorLike {
  private readonly options: CoordinatorOptions;
  private readonly now: () => number;
  private startPromise: Promise<void> | null = null;
  private initialized: Promise<void> | null = null;
  private database: Database.Database | null = null;
  private canonicalPath: string | null = null;
  private lockFilePathValue: string | null = null;
  private transactionHeld = false;
  private managedWriter = false;
  private activeWriterLeases = 0;
  private writerDrain: Promise<void> | null = null;
  private resolveWriterDrain: (() => void) | null = null;
  private liveChat: CodexManagedChat | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private ticking: Promise<void> | null = null;
  private renewalRunner: (() => Promise<void>) | null = null;
  private quiescing = false;
  private closed = false;

  constructor(options: CoordinatorOptions = {}) {
    this.options = options;
    this.now = options.now ?? Date.now;
  }

  /** The auth transport calls this once; it is the only code that may write managed credentials. */
  setRenewalRunner(runner: (() => Promise<void>) | null): void {
    this.renewalRunner = runner;
  }

  /** Canonical auth pathname, available after the first initialization. */
  get canonicalAuthPath(): string | null {
    return this.canonicalPath;
  }

  /** Starts the single unref'd cadence; safe to call from listen and lazy request paths. */
  async start(): Promise<void> {
    if (this.closed) return;
    if (!this.startPromise) this.startPromise = this.begin();
    return this.startPromise;
  }

  private async begin(): Promise<void> {
    // Install the cadence before initialization: a transient path or
    // permission failure must retry from the timer even if no lazy request
    // ever arrives again.
    if (!this.closed && !this.quiescing && !this.timer) {
      this.timer = setInterval(() => { void this.tick(); }, this.options.cadenceMs ?? DEFAULT_CADENCE_MS);
      this.timer.unref?.();
    }
    // Resolve start after the first election/initialization attempt. A renewal
    // may outlive that attempt, so it continues through the cadence without
    // blocking server listen or a lazy request's start.
    await this.elect();
    void this.tick();
  }

  private ensureInitialized(): Promise<void> {
    if (!this.initialized) {
      this.initialized = this.initialize().catch((error) => {
        this.initialized = null;
        throw error;
      });
    }
    return this.initialized;
  }

  private async initialize(): Promise<void> {
    const authPath = this.options.authPath ?? defaultAuthPath();
    const canonical = await canonicalizePath(authPath);
    this.canonicalPath = canonical;
    let lockRoot = this.options.lockRoot;
    if (!lockRoot) {
      let systemHome: string | null;
      try {
        systemHome = this.options.resolveSystemHome ? this.options.resolveSystemHome() : systemUserHome();
      } catch (error) {
        systemHome = null;
        console.warn('[Codex auth] Could not resolve the system user home; staying non-managed.',
          error instanceof Error ? error.message : String(error));
      }
      if (!systemHome) {
        throw new Error('No effective system user home is available for Codex auth coordination.');
      }
      lockRoot = path.join(systemHome, '.cloudcli', 'locks', 'codex-auth');
    }
    await mkdir(lockRoot, { recursive: true, mode: 0o700 });
    await chmod(lockRoot, 0o700).catch(() => {});
    const file = lockFilePath(lockRoot, canonical);
    this.database = new Database(file, { timeout: 0 });
    this.database.pragma('busy_timeout = 0');
    await chmod(file, 0o600).catch(() => {});
    this.lockFilePathValue = file;
  }

  /**
   * Reserves the single managed-writer slot and the shared SQLite transaction.
   * A null result means this process must use standby follower auth instead.
   */
  async reserveManagedWriter(): Promise<CodexManagedWriterLease | null> {
    if (this.closed || this.quiescing) return null;
    // Do not await start here: the cadence tick itself may be the caller, and
    // begin() awaits that tick. Starting installs the cadence synchronously;
    // elect() below performs the initialization and lock attempt we need.
    void this.start().catch(() => {});
    if (this.closed || this.quiescing || this.managedWriter) return null;
    if (!await this.elect()) return null;
    // Recheck after the election await: concurrent callers may both have seen
    // the empty slot before one resumed. The assignment below must stay in the
    // same synchronous turn as these checks.
    if (this.closed || this.quiescing || this.managedWriter) return null;
    this.managedWriter = true;
    this.activeWriterLeases++;
    let released = false;
    return {
      release: () => {
        if (released) return;
        released = true;
        this.managedWriter = false;
        this.activeWriterLeases--;
        if (this.activeWriterLeases === 0 && this.resolveWriterDrain) {
          const resolve = this.resolveWriterDrain;
          this.resolveWriterDrain = null;
          this.writerDrain = null;
          resolve();
        }
      },
    };
  }

  /** Registers the live managed chat so idle renewal can use its existing connection. */
  registerManagedChat(chat: CodexManagedChat | null): void {
    this.liveChat = chat;
  }

  private tryAcquireLock(): boolean {
    if (this.closed) return false;
    if (this.transactionHeld) return true;
    const database = this.database;
    if (!database) return false;
    try {
      database.exec('BEGIN IMMEDIATE');
      this.transactionHeld = true;
      return true;
    } catch (error) {
      if (!isBusyLockError(error)) {
        console.warn('[Codex auth] Could not acquire the shared auth lock; staying follower.', error instanceof Error ? error.message : String(error));
      }
      return false;
    }
  }

  /**
   * Initializes once and attempts the persistent election transaction.
   * Initialization failures are diagnosed and retried by the cadence; they
   * never make this process a managed writer.
   */
  private async elect(): Promise<boolean> {
    if (this.closed || this.quiescing) return false;
    try {
      await this.ensureInitialized();
    } catch (error) {
      console.warn('[Codex auth] Coordination initialization failed; staying non-managed.',
        error instanceof Error ? error.message : String(error));
      return false;
    }
    if (this.closed || this.quiescing) return false;
    return this.tryAcquireLock();
  }

  private releaseLock(): void {
    if (!this.transactionHeld || !this.database) return;
    this.transactionHeld = false;
    try {
      this.database.exec('ROLLBACK');
    } catch (error) {
      console.warn('[Codex auth] Could not release the shared auth lock.', error instanceof Error ? error.message : String(error));
    }
  }

  /**
   * One cadence: elect for proactive renewal only when the access JWT is near
   * or past expiry. Fresh, absent, non-ChatGPT and opaque tokens spawn nothing.
   */
  private async tick(): Promise<void> {
    if (this.closed || this.quiescing || this.ticking) return;
    this.ticking = this.runTick().finally(() => { this.ticking = null; });
    await this.ticking;
  }

  private async runTick(): Promise<void> {
    // Every cadence elects, even with no child, no credentials and nothing to
    // renew. That is what lets an idle standby take over a closed owner.
    if (!await this.elect()) return;
    const canonical = this.canonicalPath;
    if (!canonical || !this.renewalRunner) return;
    const state = await readAuthState(canonical);
    if (!state.chatGpt || state.expiresAtMs === null
      || state.expiresAtMs > this.now() + (this.options.refreshLeadMs ?? DEFAULT_REFRESH_LEAD_MS)) return;
    if (this.closed || this.quiescing) return;

    if (this.liveChat) {
      await this.renewOnLiveChat(this.liveChat);
      return;
    }

    const lease = await this.reserveManagedWriter();
    if (!lease) return;
    try {
      // Re-read under the lock: another process may have refreshed between our
      // first read and winning the election.
      const current = await readAuthState(canonical);
      if (!current.chatGpt || current.expiresAtMs === null
        || current.expiresAtMs > this.now() + (this.options.refreshLeadMs ?? DEFAULT_REFRESH_LEAD_MS)) return;
      if (this.closed || this.quiescing) return;
      await this.renewalRunner();
      // Re-read after the native call: a successful response does not by itself
      // prove the file changed, so this is the authoritative next state.
      await readAuthState(canonical);
    } catch (error) {
      console.warn('[Codex auth] Idle renewal failed.', error instanceof Error ? error.message : String(error));
    } finally {
      lease.release();
    }
  }

  private async renewOnLiveChat(chat: CodexManagedChat): Promise<void> {
    if (this.closed || this.quiescing) return;
    try {
      // The live managed connection already holds the transaction; Codex owns
      // the credential write. A success response need not change the file.
      await chat.request('account/read', { refreshToken: true });
      await readAuthState(this.canonicalPath!);
    } catch (error) {
      console.warn('[Codex auth] Live-chat renewal failed.', error instanceof Error ? error.message : String(error));
    }
  }

  /**
   * Stops new elections and renewal starts, then waits for the one in-flight
   * tick. It deliberately keeps the lock and database open: active managed
   * writers must still exit and release their own transactions first.
   */
  async quiesce(): Promise<void> {
    this.quiescing = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.ticking) await this.ticking.catch(() => {});
  }

  /**
   * Quiesces the cadence, waits for an in-flight renewal, then closes the
   * SQLite handle. Callers must close chat/transports first so their exit
   * barriers have already released the transaction.
   */
  async close(): Promise<void> {
    this.quiescing = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    // An in-flight initialization may still be about to open the database.
    const initialization = this.initialized;
    if (initialization) await initialization.catch(() => {});
    if (this.ticking) await this.ticking.catch(() => {});
    // Managed children and temporary auth transports must release their
    // leases before the SQLite transaction can be unlocked.
    while (this.activeWriterLeases > 0) {
      if (!this.writerDrain) {
        this.writerDrain = new Promise<void>((resolve) => { this.resolveWriterDrain = resolve; });
      }
      await this.writerDrain;
    }
    this.closed = true;
    this.liveChat = null;
    this.managedWriter = false;
    this.releaseLock();
    const database = this.database;
    this.database = null;
    this.startPromise = null;
    this.initialized = null;
    try { database?.close(); } catch { /* already closed */ }
  }

  /** Diagnostics only; never includes credential material. */
  describe(): { canonicalAuthPath: string | null; lockFile: string | null; transactionHeld: boolean; managedWriter: boolean } {
    return {
      canonicalAuthPath: this.canonicalPath,
      lockFile: this.lockFilePathValue,
      transactionHeld: this.transactionHeld,
      managedWriter: this.managedWriter,
    };
  }
}

/**
 * One coordinator per CloudCLI process. The server listen hook starts it; the
 * first lazy chat request may start it earlier. Imports only define the object.
 */
export const codexAuthCoordinator = new CodexAuthCoordinator();

/** Short-lived managed transports use this bridge to run under the coordinator's lock. */
export function registerCodexAuthRenewalRunner(runner: (() => Promise<void>) | null): void {
  codexAuthCoordinator.setRenewalRunner(runner);
}
