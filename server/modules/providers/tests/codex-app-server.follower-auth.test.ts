import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import fsPromises, { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import test from 'node:test';

import { CodexAuthCoordinator } from '@/modules/providers/list/codex/codex-auth-coordinator.js';
import { CodexAppServerTransport } from '@/modules/providers/list/codex/codex-app-server.transport.js';
import type { CodexRpcFrame } from '@/shared/index.js';

type FakeChild = {
  child: ChildProcessWithoutNullStreams;
  frames: CodexRpcFrame[];
  responses: Array<Record<string, unknown>>;
  exit(code: number, stderr?: string): void;
  serverRequest(frame: CodexRpcFrame): void;
};

type FakeChildOptions = {
  /** 'ignore' leaves login pending; an object replies with that RPC error. */
  login?: 'accept' | 'ignore' | { error: { code: number; message: string; data?: unknown } };
  /** Holds the SIGTERM exit until the gate resolves, simulating a slow drain. */
  killGate?: Promise<void>;
  /** Replaces the default immediate exit, for observing bounded shutdown. */
  kill?: (signal: NodeJS.Signals | number) => boolean;
};

/**
 * Minimal app-server stdio child. Frames without `method` are responses the
 * transport wrote back to a server request and are captured separately.
 */
function fakeChild(pid = 43210, options: FakeChildOptions = {}): FakeChild {
  const child = new EventEmitter() as ChildProcessWithoutNullStreams;
  Object.defineProperty(child, 'pid', { value: pid });
  const frames: CodexRpcFrame[] = [];
  const responses: Array<Record<string, unknown>> = [];
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  const reply = (frame: unknown) => {
    queueMicrotask(() => child.stdout.emit('data', `${JSON.stringify(frame)}\n`));
  };
  child.stdin = new Writable({ write(chunk, _encoding, done) {
    const frame = JSON.parse(String(chunk).trim()) as CodexRpcFrame;
    if (frame.method === undefined) {
      responses.push(frame as unknown as Record<string, unknown>);
    } else {
      frames.push(frame);
      if (frame.id !== undefined) {
        if (frame.method === 'account/login/start') {
          if (options.login === 'ignore') {
            // Leave the login call pending so stop/timeout paths can be observed.
          } else if (options.login && typeof options.login === 'object') {
            reply({ id: frame.id, error: options.login.error });
          } else {
            reply({ id: frame.id, result: { type: 'chatgptAuthTokens' } });
          }
        }
        else reply({ id: frame.id, result: {} });
      }
    }
    done();
  } });
  child.kill = (signal = 'SIGTERM') => {
    if (options.kill) return options.kill(signal);
    if (options.killGate) void options.killGate.then(() => child.emit('exit', 0, null));
    else queueMicrotask(() => child.emit('exit', 0, null));
    return true;
  };
  return {
    child,
    frames,
    responses,
    exit(code, stderr = '') {
      if (stderr) child.stderr.emit('data', stderr);
      child.emit('exit', code, null);
    },
    serverRequest(frame) {
      child.stdout.emit('data', `${JSON.stringify(frame)}\n`);
    },
  };
}

function spawnQueue(optionsFor?: (index: number) => FakeChildOptions) {
  const children: FakeChild[] = [];
  return {
    children,
    spawn: () => {
      const next = fakeChild(43210 + children.length, optionsFor?.(children.length));
      children.push(next);
      return next.child;
    },
  };
}

function auth(accessToken: string, accountId = 'acc-1', lastRefresh: string | null = '2026-01-01T00:00:00Z') {
  return {
    auth_mode: 'chatgpt',
    tokens: { access_token: accessToken, account_id: accountId, refresh_token: 'refresh-secret-value' },
    last_refresh: lastRefresh,
  };
}

async function makeAuthHome(record: unknown): Promise<string> {
  const home = await mkdtemp(path.join(os.tmpdir(), 'codex-follower-auth-'));
  await writeFile(path.join(home, 'auth.json'), JSON.stringify(record));
  return home;
}

async function writeAuth(home: string, record: unknown): Promise<void> {
  await writeFile(path.join(home, 'auth.json'), JSON.stringify(record));
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate: () => boolean, label: string, timeoutMs = 1_000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${label}`);
    await sleep(5);
  }
}

function withEnv(name: string, value: string | undefined): () => void {
  const previous = process.env[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
  return () => {
    if (previous === undefined) delete process.env[name];
    else process.env[name] = previous;
  };
}

const loginFrames = (child: FakeChild) => child.frames.filter((frame) => frame.method === 'account/login/start');

function fakeCoordinator(granted: boolean) {
  let releases = 0;
  const coordinator = {
    async reserveManagedWriter() {
      if (!granted) return null;
      let released = false;
      return {
        release() {
          if (released) return;
          released = true;
          releases++;
        },
      };
    },
    registerManagedChat() {},
  };
  return { coordinator, releases: () => releases };
}

test('quota flag never selects auth; the shared coordinator grants managed or follower per child', async (t) => {
  const home = await makeAuthHome(auth('access-managed'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const restoreHome = withEnv('CODEX_HOME', home);
  const restoreFlag = withEnv('CLOUDCLI_CODEX_RATE_LIMITS_ENABLED', undefined);
  try {
    for (const [flag, granted, follower] of [
      ['true', false, true],
      ['true', true, false],
      ['false', false, true],
      ['false', true, false],
      [undefined, false, true],
      [undefined, true, false],
    ] as const) {
      if (flag === undefined) delete process.env.CLOUDCLI_CODEX_RATE_LIMITS_ENABLED;
      else process.env.CLOUDCLI_CODEX_RATE_LIMITS_ENABLED = flag;
      const h = fakeChild();
      const spawn = t.mock.method(childProcess, 'spawn', () => h.child);
      syncBuiltinESMExports();
      const fake = fakeCoordinator(granted);
      const transport = new CodexAppServerTransport({ timeoutMs: 100, authCoordinator: fake.coordinator });
      try {
        await transport.request('ping');
        const args = spawn.mock.calls[0]!.arguments[1] as string[];
        assert.equal(args.includes('cli_auth_credentials_store="ephemeral"'), follower, `flag=${String(flag)} granted=${granted}`);
        const login = loginFrames(h);
        assert.equal(login.length, follower ? 1 : 0, `flag=${String(flag)} granted=${granted}`);
        if (follower) {
          assert.deepEqual(login[0]!.params, {
            type: 'chatgptAuthTokens',
            accessToken: 'access-managed',
            chatgptAccountId: 'acc-1',
          });
          const loginIndex = h.frames.findIndex((frame) => frame.method === 'account/login/start');
          const pingIndex = h.frames.findIndex((frame) => frame.method === 'ping');
          assert.ok(loginIndex >= 0 && pingIndex > loginIndex, 'login must precede the caller request');
        }
        assert.equal(fake.releases(), 0, 'the managed writer lease is held while the child lives');
        h.exit(0);
        await waitFor(() => !transport.status.running, 'managed child exit');
        assert.equal(fake.releases(), granted ? 1 : 0, 'only a managed child releases the shared lease on actual exit');
      } finally {
        await transport.close();
        spawn.mock.restore();
        syncBuiltinESMExports();
      }
    }
  } finally {
    restoreFlag();
    restoreHome();
  }
});

test('a managed writer keeps its lock through a stream EPIPE until the process really exits', async (t) => {
  const home = await makeAuthHome(auth('access-managed'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const restoreHome = withEnv('CODEX_HOME', home);
  const queue = spawnQueue();
  const fake = fakeCoordinator(true);
  const transport = new CodexAppServerTransport({
    spawn: queue.spawn,
    timeoutMs: 100,
    authCoordinator: fake.coordinator,
  });
  try {
    await transport.request('ping');
    assert.equal(fake.releases(), 0);
    queue.children[0]!.child.stdin.emit('error', new Error('EPIPE'));
    assert.equal(fake.releases(), 0, 'EPIPE is not proof that the writer exited');
    await waitFor(() => fake.releases() === 1, 'lease release on real exit');
  } finally {
    await transport.close();
    restoreHome();
  }
});

test('stop is bounded and close escalates a detached EPIPE child without releasing its lease early', async (t) => {
  const home = await makeAuthHome(auth('access-managed'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const restoreHome = withEnv('CODEX_HOME', home);
  const signals: Array<NodeJS.Signals | number> = [];
  const queue = spawnQueue(() => ({
    kill(signal) {
      signals.push(signal);
      if (signal === 'SIGKILL') {
        queueMicrotask(() => queue.children[0]!.child.emit('exit', null, signal));
      }
      return true;
    },
  }));
  const fake = fakeCoordinator(true);
  const transport = new CodexAppServerTransport({
    spawn: queue.spawn,
    timeoutMs: 100,
    stopTimeoutMs: 10,
    authCoordinator: fake.coordinator,
  });
  try {
    await transport.request('ping');
    queue.children[0]!.child.stdin.emit('error', new Error('EPIPE'));
    assert.equal(transport.status.running, false);
    assert.equal(fake.releases(), 0, 'the detached child still owns the writer lease');
    assert.equal(signals.includes('SIGKILL'), false);

    await assert.rejects(transport.stop(), { code: 'CODEX_APP_SERVER_STOP_TIMEOUT' });
    assert.equal(fake.releases(), 0, 'a bounded stop does not invent an exit');
    assert.equal(signals.includes('SIGKILL'), false, 'stop never escalates to SIGKILL');

    await transport.close();
    assert.ok(signals.includes('SIGKILL'), 'close escalates after the existing timeout');
    assert.equal(fake.releases(), 1, 'the lease is released only by the real exit');
  } finally {
    await transport.close();
    restoreHome();
  }
});

test('managed live renewal stays bound to its registered child and cannot reopen stopped chat', async (t) => {
  const home = await makeAuthHome(auth('access-managed'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const restoreHome = withEnv('CODEX_HOME', home);
  const queue = spawnQueue();
  let releases = 0;
  let registered: { request<T>(method: string, params?: unknown): Promise<T> } | null = null;
  const coordinator = {
    async reserveManagedWriter() {
      let released = false;
      return { release: () => { if (released) return; released = true; releases++; } };
    },
    registerManagedChat(chat: typeof registered) { registered = chat; },
  };
  const transport = new CodexAppServerTransport({ spawn: queue.spawn, timeoutMs: 100, authCoordinator: coordinator });
  try {
    await transport.request('ping');
    assert.ok(registered, 'the live managed child registers for idle renewal');
    const beforeStop = registered as { request<T>(method: string, params?: unknown): Promise<T> };
    await transport.stop();
    assert.equal(releases, 1, 'the writer lease is released on the real exit');
    await assert.rejects(beforeStop.request('account/read', { refreshToken: true }),
      /connection changed/);
    assert.equal(queue.children.length, 1, 'renewal must not start or reopen a child');
  } finally {
    await transport.close();
    restoreHome();
  }
});

test('stop during a deferred writer election releases the lease and starts no child', async (t) => {
  const home = await makeAuthHome(auth('access-managed'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const restoreHome = withEnv('CODEX_HOME', home);
  const queue = spawnQueue();
  let releaseReserve!: () => void;
  const gate = new Promise<void>((resolve) => { releaseReserve = resolve; });
  let reserveStarted!: () => void;
  const reserveStartedPromise = new Promise<void>((resolve) => { reserveStarted = resolve; });
  let reserving = true;
  const releases: number[] = [];
  const coordinator = {
    async reserveManagedWriter() {
      if (reserving) {
        reserving = false;
        reserveStarted();
        await gate;
      }
      let released = false;
      return {
        release: () => {
          if (released) return;
          released = true;
          releases.push(1);
        },
      };
    },
    registerManagedChat() {},
  };
  const transport = new CodexAppServerTransport({ spawn: queue.spawn, timeoutMs: 100, authCoordinator: coordinator });
  try {
    const pending = transport.request('ping').catch((error: { code?: string }) => error);
    await reserveStartedPromise;
    await transport.stop();
    releaseReserve();
    const error = await pending;
    assert.equal(error.code, 'CODEX_APP_SERVER_STOPPING');
    assert.equal(queue.children.length, 0, 'a cancelled election must not spawn a child');
    assert.equal(releases.length, 1, 'the reserved writer slot is released on cancellation');

    await transport.request('ping');
    assert.equal(queue.children.length, 1, 'new demand after stop may start normally');
  } finally {
    releaseReserve?.();
    await transport.close();
    restoreHome();
  }
});

test('close during a deferred writer election releases the lease and starts no child', async (t) => {
  const home = await makeAuthHome(auth('access-managed'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const restoreHome = withEnv('CODEX_HOME', home);
  const queue = spawnQueue();
  let releaseReserve!: () => void;
  const gate = new Promise<void>((resolve) => { releaseReserve = resolve; });
  let reserveStarted!: () => void;
  const reserveStartedPromise = new Promise<void>((resolve) => { reserveStarted = resolve; });
  let releases = 0;
  const coordinator = {
    async reserveManagedWriter() {
      reserveStarted();
      await gate;
      let released = false;
      return {
        release: () => { if (released) return; released = true; releases++; },
      };
    },
    registerManagedChat() {},
  };
  const transport = new CodexAppServerTransport({ spawn: queue.spawn, timeoutMs: 100, authCoordinator: coordinator });
  const pending = transport.request('ping').catch((error: { message?: string }) => error);
  await reserveStartedPromise;
  await transport.close();
  releaseReserve();
  const error = await pending;
  assert.match(error.message ?? '', /shutting down/);
  assert.equal(queue.children.length, 0, 'a closed transport never spawns after the election resumes');
  assert.equal(releases, 1);
  restoreHome();
});

test('follower auth uses the fixture and never forwards the refresh token', async (t) => {
  const home = await makeAuthHome(auth('access-fixture'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const restoreHome = withEnv('CODEX_HOME', home);
  const queue = spawnQueue();
  const transport = new CodexAppServerTransport({
    spawn: queue.spawn,
    authMode: 'follower',
    timeoutMs: 100,
  });
  try {
    await transport.request('ping');
    const login = loginFrames(queue.children[0]!);
    assert.equal(login.length, 1);
    assert.deepEqual(login[0]!.params, {
      type: 'chatgptAuthTokens',
      accessToken: 'access-fixture',
      chatgptAccountId: 'acc-1',
    });
    assert.equal(JSON.stringify(queue.children[0]!.frames).includes('refresh-secret-value'), false);
  } finally {
    await transport.close();
    restoreHome();
  }
});

test('shared-auth election starts lazily on first app-server demand, before spawn', async (t) => {
  const home = await makeAuthHome(auth('access-managed'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const restoreHome = withEnv('CODEX_HOME', home);
  const coordinator = new CodexAuthCoordinator({
    authPath: path.join(home, 'auth.json'),
    lockRoot: path.join(home, 'locks'),
  });
  const queue = spawnQueue();
  let electedAtSpawn = false;
  const transport = new CodexAppServerTransport({
    spawn: () => {
      electedAtSpawn = coordinator.describe().transactionHeld;
      return queue.spawn();
    },
    authCoordinator: coordinator,
    timeoutMs: 100,
  });
  try {
    assert.equal(coordinator.describe().lockFile, null, 'constructing the transport opens no lock file');
    assert.equal(coordinator.describe().transactionHeld, false, 'constructing the transport elects nothing');
    await transport.request('ping');
    assert.equal(electedAtSpawn, true, 'the election completes before the child spawns');
    assert.equal(coordinator.describe().transactionHeld, true, 'the first request becomes the manager');
  } finally {
    await transport.close();
    await coordinator.close();
    restoreHome();
  }
});

test('a missing auth file still elects before spawn, skips login and serves the request', async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'codex-follower-missing-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const restoreHome = withEnv('CODEX_HOME', home);
  const queue = spawnQueue();
  let elections = 0;
  let electionsAtSpawn = 0;
  const coordinator = {
    async reserveManagedWriter() {
      elections++;
      return null;
    },
    registerManagedChat() {},
  };
  const transport = new CodexAppServerTransport({
    spawn: () => {
      electionsAtSpawn = elections;
      return queue.spawn();
    },
    authCoordinator: coordinator,
    timeoutMs: 100,
  });
  try {
    await transport.request('ping');
    assert.equal(electionsAtSpawn, 1, 'the election still runs before spawn without auth.json');
    const frames = queue.children[0]!.frames;
    assert.equal(frames.some((frame) => frame.method === 'account/login/start'), false);
    assert.equal(frames.some((frame) => frame.method === 'ping'), true, 'the follower serves a real request');
  } finally {
    await transport.close();
    restoreHome();
  }
});

test('malformed follower credentials stay explicit, sanitized and never fall back to managed login', async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'codex-follower-empty-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  await writeFile(path.join(home, 'auth.json'), '{not-json');
  const restoreHome = withEnv('CODEX_HOME', home);
  const queue = spawnQueue();
  const transport = new CodexAppServerTransport({
    spawn: queue.spawn,
    authMode: 'follower',
    timeoutMs: 100,
  });
  try {
    await assert.rejects(transport.request('ping'), (error: { code?: string; message?: string }) => {
      assert.equal(error.code, 'CODEX_FOLLOWER_AUTH_UNAVAILABLE');
      assert.equal(error.message?.includes('refresh-secret-value') ?? false, false);
      return true;
    });
    const frames = queue.children[0]!.frames;
    assert.equal(frames.some((frame) => frame.method === 'account/login/start'), false);
    assert.equal(frames.some((frame) => frame.method === 'ping'), false);
  } finally {
    await transport.close();
    restoreHome();
  }
});

test('a follower auth exit waits for a newer auth timestamp, then restarts exactly one child', async (t) => {
  const home = await makeAuthHome(auth('access-1', 'acc-1', '2026-01-01T00:00:00Z'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const restoreHome = withEnv('CODEX_HOME', home);
  const queue = spawnQueue();
  const transport = new CodexAppServerTransport({
    spawn: queue.spawn,
    authMode: 'follower',
    authRefreshPollMs: 10,
    timeoutMs: 100,
  });
  try {
    await transport.request('ping');
    queue.children[0]!.exit(1, 'stream error: 401 Unauthorized (auth token rejected)\n');
    await sleep(60);
    assert.equal(queue.children.length, 1, 'an unchanged file must not start a replacement');

    await writeAuth(home, auth('access-token-only', 'acc-1', '2026-01-01T00:00:00Z'));
    await sleep(60);
    assert.equal(queue.children.length, 1, 'an access-token change without a newer timestamp must not restart');

    await writeAuth(home, auth('access-2', 'acc-1', '2026-01-01T00:01:00Z'));
    await waitFor(() => queue.children.length === 2, 'one eager restart');
    await waitFor(() => loginFrames(queue.children[1]!).length === 1, 'restart login');
    assert.equal((loginFrames(queue.children[1]!)[0]!.params as { accessToken?: string }).accessToken, 'access-2');
    await sleep(60);
    assert.equal(queue.children.length, 2, 'only one replacement child may be started');
  } finally {
    await transport.close();
    restoreHome();
  }
});

for (const evidence of ['structured', 'stderr', 'late-stderr'] as const) {
  test(`${evidence} 401 followed by EPIPE arms recovery only on the real exit`, async (t) => {
    const home = await makeAuthHome(auth('access-1', 'acc-1', '2026-01-01T00:00:00Z'));
    t.after(() => rm(home, { recursive: true, force: true }));
    const restoreHome = withEnv('CODEX_HOME', home);
    const queue = spawnQueue();
    const transport = new CodexAppServerTransport({
      spawn: queue.spawn,
      authMode: 'follower',
      authRefreshPollMs: 10,
      timeoutMs: 100,
    });
    let exits = 0;
    transport.onExit(() => { exits++; });
    try {
      await transport.request('ping');
      if (evidence === 'structured') {
        queue.children[0]!.serverRequest({
          id: 820,
          method: 'account/chatgptAuthTokens/refresh',
          params: { reason: 'unauthorized', previousAccountId: 'acc-1' },
        });
        await waitFor(() => queue.children[0]!.responses.length === 1, 'failed refresh response');
      } else if (evidence === 'stderr') {
        queue.children[0]!.child.stderr.emit('data', 'stream error: 401 Unauthorized (auth token rejected)\n');
      }

      queue.children[0]!.child.stdin.emit('error', new Error('EPIPE'));
      if (evidence === 'late-stderr') {
        queue.children[0]!.child.stderr.emit('data', 'stream error: 401 Unauthorized (auth token rejected)\n');
      }
      assert.equal(exits, 1, 'the pipe error still fails the old connection once');
      queue.children[0]!.exit(1);
      await sleep(60);
      assert.equal(exits, 1, 'the real exit does not replay onExit');
      assert.equal(queue.children.length, 1, 'unchanged last_refresh must not restart');

      await writeAuth(home, auth('access-2', 'acc-1', '2026-01-01T00:01:00Z'));
      await waitFor(() => queue.children.length === 2, 'one post-EPIPE restart');
      await waitFor(() => loginFrames(queue.children[1]!).length === 1, 'post-EPIPE login');
      assert.equal((loginFrames(queue.children[1]!)[0]!.params as { accessToken?: string }).accessToken, 'access-2');
      await sleep(60);
      assert.equal(queue.children.length, 2, 'the real exit schedules only one replacement');
    } finally {
      await transport.close();
      restoreHome();
    }
  });
}

test('session demand and stop invalidate a detached follower recovery', async (t) => {
  const home = await makeAuthHome(auth('access-1', 'acc-1', '2026-01-01T00:00:00Z'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const restoreHome = withEnv('CODEX_HOME', home);
  const queue = spawnQueue();
  const transport = new CodexAppServerTransport({
    spawn: queue.spawn,
    authMode: 'follower',
    authRefreshPollMs: 100,
    timeoutMs: 100,
  });
  try {
    await transport.request('ping');
    queue.children[0]!.child.stdin.emit('error', new Error('EPIPE'));
    queue.children[0]!.child.stderr.emit('data', 'stream error: 401 Unauthorized (auth token rejected)\n');
    queue.children[0]!.exit(1);

    await transport.request('ping');
    assert.equal(queue.children.length, 2, 'new demand may start one current child');
    await writeAuth(home, auth('access-2', 'acc-1', '2026-01-01T00:01:00Z'));
    await sleep(150);
    assert.equal(queue.children.length, 2, 'demand supersedes the detached child recovery');

    queue.children[1]!.exit(1, 'stream error: 401 Unauthorized (auth token rejected)\n');
    await transport.stop();
    await writeAuth(home, auth('access-3', 'acc-1', '2026-01-01T00:02:00Z'));
    await sleep(150);
    assert.equal(queue.children.length, 2, 'explicit stop supersedes the latest recovery');
  } finally {
    await transport.close();
    restoreHome();
  }
});

test('stop signals the current child while an older detached child still blocks its exit', async (t) => {
  const home = await makeAuthHome(auth('access-managed'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const restoreHome = withEnv('CODEX_HOME', home);
  const oldSignals: Array<NodeJS.Signals | number> = [];
  const currentSignals: Array<NodeJS.Signals | number> = [];
  let queue!: ReturnType<typeof spawnQueue>;
  queue = spawnQueue((index) => index === 0
    ? { kill(signal) { oldSignals.push(signal); return false; } }
    : {
        kill(signal) {
          currentSignals.push(signal);
          queueMicrotask(() => queue.children[1]!.child.emit('exit', 0, null));
          return true;
        },
      });
  const transport = new CodexAppServerTransport({
    spawn: queue.spawn,
    timeoutMs: 100,
    stopTimeoutMs: 100,
  });
  try {
    await transport.request('ping');
    queue.children[0]!.child.stdin.emit('error', new Error('EPIPE'));
    await transport.request('ping');
    oldSignals.length = 0;

    const stopping = transport.stop();
    queue.children[0]!.exit(1);
    await stopping;
    assert.deepEqual(oldSignals, [], 'an already signalled detached child is not targeted again');
    assert.deepEqual(currentSignals, ['SIGTERM'], 'the live current child still receives SIGTERM');
    assert.equal(transport.isStopping, false);
    assert.equal(transport.status.running, false);
  } finally {
    await transport.close();
    restoreHome();
  }
});

test('real demand during a pending auth poll cancels it even with the same timestamp', async (t) => {
  const home = await makeAuthHome(auth('access-1', 'acc-1', '2026-01-01T00:00:00Z'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const restoreHome = withEnv('CODEX_HOME', home);
  const queue = spawnQueue();
  const transport = new CodexAppServerTransport({
    spawn: queue.spawn,
    authMode: 'follower',
    authRefreshPollMs: 10,
    timeoutMs: 100,
  });
  try {
    await transport.request('ping');
    queue.children[0]!.exit(1, 'auth token request failed with 401\n');
    await waitFor(() => transport.status.running === false, 'first exit');

    await transport.request('ping');
    assert.equal(queue.children.length, 2);
    assert.equal((loginFrames(queue.children[1]!)[0]!.params as { accessToken?: string }).accessToken, 'access-1');

    await writeAuth(home, auth('access-2', 'acc-1', '2026-01-01T00:01:00Z'));
    await sleep(60);
    assert.equal(queue.children.length, 2, 'the pending poll was cancelled by the real launch');
  } finally {
    await transport.close();
    restoreHome();
  }
});

test('a keepalive that does not start a child leaves the auth poll armed', async (t) => {
  const home = await makeAuthHome(auth('access-1', 'acc-1', '2026-01-01T00:00:00Z'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const restoreHome = withEnv('CODEX_HOME', home);
  const queue = spawnQueue();
  const transport = new CodexAppServerTransport({
    spawn: queue.spawn,
    authMode: 'follower',
    authRefreshPollMs: 10,
    timeoutMs: 100,
  });
  try {
    await transport.request('ping');
    queue.children[0]!.exit(1, 'auth token request failed with 401\n');
    await waitFor(() => transport.status.running === false, 'first exit');

    assert.deepEqual(await transport.request('thread/loaded/list'), { data: [] });
    assert.equal(queue.children.length, 1);

    await writeAuth(home, auth('access-2', 'acc-1', '2026-01-01T00:01:00Z'));
    await waitFor(() => queue.children.length === 2, 'restart after keepalive');
  } finally {
    await transport.close();
    restoreHome();
  }
});

test('unrelated exits and tool-level 401s never schedule a follower restart', async (t) => {
  const home = await makeAuthHome(auth('access-1', 'acc-1', '2026-01-01T00:00:00Z'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const restoreHome = withEnv('CODEX_HOME', home);
  const queue = spawnQueue();
  const transport = new CodexAppServerTransport({
    spawn: queue.spawn,
    authMode: 'follower',
    authRefreshPollMs: 10,
    timeoutMs: 100,
  });
  try {
    await transport.request('ping');
    queue.children[0]!.exit(1, 'tool output: 401 Unauthorized\n');
    await writeAuth(home, auth('access-2', 'acc-1', '2026-01-01T00:01:00Z'));
    await sleep(60);
    assert.equal(queue.children.length, 1);
  } finally {
    await transport.close();
    restoreHome();
  }
});

test('close and stop cancel a pending follower auth poll', async (t) => {
  const home = await makeAuthHome(auth('access-1', 'acc-1', '2026-01-01T00:00:00Z'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const restoreHome = withEnv('CODEX_HOME', home);
  const queue = spawnQueue();
  const transport = new CodexAppServerTransport({
    spawn: queue.spawn,
    authMode: 'follower',
    authRefreshPollMs: 10,
    timeoutMs: 100,
  });
  try {
    await transport.request('ping');
    queue.children[0]!.exit(1, 'auth token request failed with 401\n');
    await waitFor(() => transport.status.running === false, 'first exit');
    await transport.close();
    await writeAuth(home, auth('access-2', 'acc-1', '2026-01-01T00:01:00Z'));
    await sleep(60);
    assert.equal(queue.children.length, 1);

    const stoppedQueue = spawnQueue();
    const stopped = new CodexAppServerTransport({
      spawn: stoppedQueue.spawn,
      authMode: 'follower',
      authRefreshPollMs: 10,
      timeoutMs: 100,
    });
    await stopped.request('ping');
    stoppedQueue.children[0]!.exit(1, 'auth token request failed with 401\n');
    await waitFor(() => stopped.status.running === false, 'stopped exit');
    await stopped.stop();
    await writeAuth(home, auth('access-3', 'acc-1', '2026-01-01T00:02:00Z'));
    await sleep(60);
    assert.equal(stoppedQueue.children.length, 1);
  } finally {
    await transport.close();
    restoreHome();
  }
});

test('stop during a pending auth read cannot spawn or rearm', async (t) => {
  const home = await makeAuthHome(auth('access-1', 'acc-1', '2026-01-01T00:00:00Z'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const restoreHome = withEnv('CODEX_HOME', home);
  const queue = spawnQueue();
  const transport = new CodexAppServerTransport({
    spawn: queue.spawn,
    authMode: 'follower',
    authRefreshPollMs: 10,
    timeoutMs: 100,
  });
  const realReadFile = fsPromises.readFile;
  let pauseAuthReads = false;
  let paused = false;
  let releaseRead!: () => void;
  let readStarted!: () => void;
  const readStartedPromise = new Promise<void>((resolve) => { readStarted = resolve; });
  const readMock = t.mock.method(fsPromises, 'readFile', async (...args: Parameters<typeof realReadFile>) => {
    const [file, options] = args;
    if (pauseAuthReads && !paused && String(file).endsWith('auth.json')) {
      paused = true;
      readStarted();
      await new Promise<void>((resolve) => { releaseRead = resolve; });
    }
    return realReadFile(file, options);
  });
  syncBuiltinESMExports();
  try {
    await transport.request('ping');
    pauseAuthReads = true;
    queue.children[0]!.exit(1, 'auth token request failed with 401\n');
    await readStartedPromise;
    await transport.stop();
    await writeAuth(home, auth('access-2', 'acc-1', '2026-01-01T00:01:00Z'));
    releaseRead();
    await sleep(60);
    assert.equal(queue.children.length, 1);
  } finally {
    releaseRead?.();
    readMock.mock.restore();
    syncBuiltinESMExports();
    await transport.close();
    restoreHome();
  }
});

test('structured unauthorized failure arms recovery after an abnormal exit without stderr', async (t) => {
  const home = await makeAuthHome(auth('access-1', 'acc-1', null));
  t.after(() => rm(home, { recursive: true, force: true }));
  const restoreHome = withEnv('CODEX_HOME', home);
  const queue = spawnQueue();
  const transport = new CodexAppServerTransport({
    spawn: queue.spawn,
    authMode: 'follower',
    authRefreshPollMs: 10,
    timeoutMs: 100,
  });
  try {
    await transport.request('ping');
    queue.children[0]!.serverRequest({
      id: 800,
      method: 'account/chatgptAuthTokens/refresh',
      params: { reason: 'unauthorized', previousAccountId: 'acc-1' },
    });
    await waitFor(() => queue.children[0]!.responses.length === 1, 'failed refresh response');
    const failure = queue.children[0]!.responses[0] as { error?: { message?: string } };
    assert.ok(failure.error?.message);
    assert.equal(failure.error?.message?.includes('access-1') ?? false, false);

    queue.children[0]!.exit(1);
    await sleep(60);
    assert.equal(queue.children.length, 1, 'an unchanged file must not start a replacement');

    await writeAuth(home, auth('access-2', 'acc-1', '2026-01-01T00:01:00Z'));
    await waitFor(() => queue.children.length === 2, 'structured failure restart');
    await waitFor(() => loginFrames(queue.children[1]!).length === 1, 'structured failure login');
    assert.equal((loginFrames(queue.children[1]!)[0]!.params as { accessToken?: string }).accessToken, 'access-2');
  } finally {
    await transport.close();
    restoreHome();
  }
});

test('handing the child a fresh token clears its structured failure state', async (t) => {
  const home = await makeAuthHome(auth('access-1', 'acc-1', '2026-01-01T00:00:00Z'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const restoreHome = withEnv('CODEX_HOME', home);
  const queue = spawnQueue();
  const transport = new CodexAppServerTransport({
    spawn: queue.spawn,
    authMode: 'follower',
    authRefreshPollMs: 10,
    timeoutMs: 100,
  });
  try {
    await transport.request('ping');
    queue.children[0]!.serverRequest({
      id: 810,
      method: 'account/chatgptAuthTokens/refresh',
      params: { reason: 'unauthorized', previousAccountId: 'acc-1' },
    });
    await waitFor(() => queue.children[0]!.responses.length === 1, 'stale refresh');

    await writeAuth(home, auth('access-2', 'acc-1', '2026-01-01T00:01:00Z'));
    queue.children[0]!.serverRequest({
      id: 811,
      method: 'account/chatgptAuthTokens/refresh',
      params: { reason: 'unauthorized', previousAccountId: 'acc-1' },
    });
    await waitFor(() => queue.children[0]!.responses.length === 2, 'fresh refresh');
    assert.deepEqual(queue.children[0]!.responses[1], {
      id: 811,
      result: { accessToken: 'access-2', chatgptAccountId: 'acc-1' },
    });

    await writeAuth(home, auth('access-3', 'acc-1', '2026-01-01T00:02:00Z'));
    queue.children[0]!.exit(1);
    await sleep(60);
    assert.equal(queue.children.length, 1, 'a successful token handoff clears the earlier failure');
  } finally {
    await transport.close();
    restoreHome();
  }
});

test('native unauthorized refresh consumes a newer same-account token and fails safely otherwise', async (t) => {
  const home = await makeAuthHome(auth('access-1', 'acc-1', '2026-01-01T00:00:00Z'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const restoreHome = withEnv('CODEX_HOME', home);
  const queue = spawnQueue();
  const transport = new CodexAppServerTransport({
    spawn: queue.spawn,
    authMode: 'follower',
    timeoutMs: 100,
  });
  try {
    await transport.request('ping');
    await writeAuth(home, auth('access-2', 'acc-1', '2026-01-01T00:01:00Z'));
    queue.children[0]!.serverRequest({
      id: 900,
      method: 'account/chatgptAuthTokens/refresh',
      params: { reason: 'unauthorized', previousAccountId: 'acc-1' },
    });
    await waitFor(() => queue.children[0]!.responses.length === 1, 'token response');
    assert.deepEqual(queue.children[0]!.responses[0], {
      id: 900,
      result: { accessToken: 'access-2', chatgptAccountId: 'acc-1' },
    });
    assert.equal(queue.children.length, 1, 'handling the live signal must not start a child');
    assert.equal(transport.status.running, true);

    queue.children[0]!.serverRequest({
      id: 901,
      method: 'account/chatgptAuthTokens/refresh',
      params: { reason: 'unauthorized', previousAccountId: 'acc-1' },
    });
    await waitFor(() => queue.children[0]!.responses.length === 2, 'stale response');
    const stale = queue.children[0]!.responses[1] as { error?: { message?: string } };
    assert.ok(stale.error?.message);
    assert.equal(stale.error?.message?.includes('access-2') ?? false, false);

    await writeAuth(home, auth('access-3', 'acc-2', '2026-01-01T00:02:00Z'));
    queue.children[0]!.serverRequest({
      id: 902,
      method: 'account/chatgptAuthTokens/refresh',
      params: { reason: 'unauthorized', previousAccountId: 'acc-1' },
    });
    await waitFor(() => queue.children[0]!.responses.length === 3, 'account mismatch response');
    const mismatch = queue.children[0]!.responses[2] as { error?: { message?: string } };
    assert.ok(mismatch.error?.message);
    assert.equal(mismatch.error?.message?.includes('access-3') ?? false, false);
    assert.equal(transport.status.running, true);
  } finally {
    await transport.close();
    restoreHome();
  }
});

test('a startup auth failure owns the draining child until exit, then retries once', async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'codex-follower-invalid-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  await writeFile(path.join(home, 'auth.json'), '{not-json');
  const restoreHome = withEnv('CODEX_HOME', home);
  let releaseExit!: () => void;
  const killGate = new Promise<void>((resolve) => { releaseExit = resolve; });
  const queue = spawnQueue(() => ({ killGate }));
  const transport = new CodexAppServerTransport({
    spawn: queue.spawn,
    authMode: 'follower',
    timeoutMs: 100,
  });
  try {
    const first = await transport.request('ping').catch((error: { code?: string }) => error);
    assert.equal(first.code, 'CODEX_FOLLOWER_AUTH_UNAVAILABLE');
    assert.equal(queue.children.length, 1);

    const second = await transport.request('ping').catch((error: { code?: string }) => error);
    assert.equal(second.code, 'CODEX_APP_SERVER_STOPPING');
    assert.equal(queue.children.length, 1, 'a draining child must not be replaced or overwritten');

    releaseExit();
    await waitFor(() => transport.status.running === false, 'drained child exit');

    await writeAuth(home, auth('access-retry'));
    await transport.request('ping');
    assert.equal(queue.children.length, 2, 'a later caller may start normally after the exit');
    assert.equal((loginFrames(queue.children[1]!)[0]!.params as { accessToken?: string }).accessToken, 'access-retry');
  } finally {
    releaseExit();
    await transport.close();
    restoreHome();
  }
});

test('stop during a pending follower login surfaces the stop, not an auth failure', async (t) => {
  const home = await makeAuthHome(auth('access-fixture'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const restoreHome = withEnv('CODEX_HOME', home);
  const queue = spawnQueue(() => ({ login: 'ignore' }));
  const transport = new CodexAppServerTransport({
    spawn: queue.spawn,
    authMode: 'follower',
    timeoutMs: 5_000,
  });
  try {
    const pending = transport.request('ping').catch((error: { code?: string }) => error);
    await waitFor(() => loginFrames(queue.children[0]!).length === 1, 'pending follower login');
    await transport.stop();
    const error = await pending;
    assert.equal(error.code, 'CODEX_APP_SERVER_STOPPED');
    assert.notEqual(error.code, 'CODEX_FOLLOWER_AUTH_FAILED');
    assert.equal(transport.status.running, false);
  } finally {
    await transport.close();
    restoreHome();
  }
});

test('a follower login timeout is not reported as an auth rejection', async (t) => {
  const home = await makeAuthHome(auth('access-fixture'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const restoreHome = withEnv('CODEX_HOME', home);
  const queue = spawnQueue(() => ({ login: 'ignore' }));
  const transport = new CodexAppServerTransport({
    spawn: queue.spawn,
    authMode: 'follower',
    timeoutMs: 40,
  });
  try {
    const error = await transport.request('ping').catch((failure: { code?: string }) => failure);
    assert.equal(error.code, 'CODEX_APP_SERVER_TIMEOUT');
    assert.notEqual(error.code, 'CODEX_FOLLOWER_AUTH_FAILED');
    await waitFor(() => transport.status.running === false, 'timed-out child exit');
  } finally {
    await transport.close();
    restoreHome();
  }
});

test('an actual rejected follower login stays redacted and distinct', async (t) => {
  const home = await makeAuthHome(auth('access-secret-fixture'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const restoreHome = withEnv('CODEX_HOME', home);
  const queue = spawnQueue(() => ({
    login: { error: { code: -32600, message: 'invalid access-secret-fixture', data: { token: 'access-secret-fixture' } } },
  }));
  const transport = new CodexAppServerTransport({
    spawn: queue.spawn,
    authMode: 'follower',
    timeoutMs: 100,
  });
  try {
    const error = await transport.request('ping').catch((failure: { code?: string; message?: string; details?: unknown }) => failure);
    assert.equal(error.code, 'CODEX_FOLLOWER_AUTH_FAILED');
    assert.equal(error.message?.includes('access-secret-fixture') ?? false, false);
    assert.equal(JSON.stringify(error.details ?? {}).includes('access-secret-fixture'), false);
    await waitFor(() => transport.status.running === false, 'rejected child exit');
  } finally {
    await transport.close();
    restoreHome();
  }
});
