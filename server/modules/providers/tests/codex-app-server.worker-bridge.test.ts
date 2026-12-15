import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';

import { CodexAppServerRuntime } from '@/modules/providers/list/codex/codex-app-server.runtime.js';
import { createCodexRuntimeRouter } from '@/modules/providers/list/codex/codex-runtime-router.provider.js';
import { AppError } from '@/shared/index.js';
import type {
  AnyRecord,
  CodexRpcClient,
  CodexRpcFrame,
  CodexWorkerBridge,
  ProviderRuntimeContext,
  ProviderRuntimeWriter,
  SessionRuntimeSettings,
} from '@/shared/index.js';

function harness(config: { keepaliveIntervalMs?: number } = {}) {
  const calls: Array<{ method: string; params: AnyRecord }> = [];
  let notify: (frame: CodexRpcFrame) => void = () => {};
  let exit: (error: Error, instanceId?: string) => void = () => {};
  let nextTurn = 1;
  let running = true;
  let requestOverride: ((method: string, params: AnyRecord) => Promise<unknown>) | null = null;
  const rpc: CodexRpcClient = {
    instanceId: 'transport-instance',
    ensureInstanceId: () => 'transport-instance',
    get status() {
      return { running, pid: running ? 1 : null, startedAt: running ? 1 : null, pendingRequests: 0, launcherPath: null, cliVersion: '0.163.0' };
    },
    async request<T>(method: string, params: AnyRecord = {}) {
      calls.push({ method, params });
      if (requestOverride) return await requestOverride(method, params) as T;
      switch (method) {
        case 'thread/start': return { thread: { id: 'native-thread' } } as T;
        case 'thread/resume': return { thread: { id: params.threadId ?? 'native-thread' } } as T;
        case 'thread/read': return { thread: { turns: [] } } as T;
        case 'thread/goal/get': return { goal: null } as T;
        case 'thread/unsubscribe': return { status: 'notLoaded' } as T;
        case 'turn/start': return { turn: { id: `turn-${nextTurn++}` } } as T;
        default: return {} as T;
      }
    },
    onNotification(listener) { notify = listener; return () => {}; },
    onRequest() { return () => {}; },
    onExit(listener) { exit = listener; return () => {}; },
  };
  const settings = new Map<string, SessionRuntimeSettings>();
  const recordedHandoffs: Array<{ sessionId: string; turnId: string }> = [];
  let recordHandoffError: Error | null = null;
  const settingsDb = {
    get: (id: string): SessionRuntimeSettings => settings.get(id) ?? { runtime: 'app-server' as const, mode: 'default' as const, queueHeld: false },
    update(id: string, patch: Partial<SessionRuntimeSettings>) {
      const value = { ...this.get(id), ...patch };
      settings.set(id, value);
      return value;
    },
    holdCodexAppServerQueues() {
      for (const [id, value] of settings) if (value.runtime === 'app-server') this.update(id, { queueHeld: true });
    },
    recordWorkerHandoffTurn(sessionId: string, turnId: string) {
      if (recordHandoffError) throw recordHandoffError;
      recordedHandoffs.push({ sessionId, turnId });
    },
  };
  const runtime = new CodexAppServerRuntime(rpc, settingsDb, 100, () => {}, async () => [], 30_000, {
    modelProviders: {
      list: async () => ({ defaultProvider: 'openai', hasCustomProviders: false, canChangeDefault: true, providers: [{ id: 'openai', name: 'OpenAI', baseUrl: null, canEdit: true, settings: { type: 'openai' as const } }] }),
      models: async (provider: string) => ({ modelProvider: provider, models: ['test-model'], items: [] }),
    },
    keepaliveIntervalMs: config.keepaliveIntervalMs,
  });
  const events: AnyRecord[] = [];
  const writer: ProviderRuntimeWriter = { send: (data) => events.push(data as AnyRecord), userId: null };
  const context: ProviderRuntimeContext = {
    resolveProviderSessionId: () => null,
    resolveResumeModel: async () => 'test-model',
    getProviderModels: async () => ({ DEFAULT: 'test-model', OPTIONS: [] }),
    normalizeMessage: () => [],
    isProviderInstalled: async () => true,
  };
  const bridgeCalls: string[] = [];
  let prepareConfig: Record<string, unknown> | null = {
    'mcp_servers.cloudcli_workers': { enabled: true, url: 'http://127.0.0.1:3001/api/worker-mcp' },
  };
  const stoppedSessions: string[] = [];
  let stopImpl: (sessionId: string) => Promise<boolean> = async () => true;
  let closeImpl: () => Promise<void> = async () => {};
  let activeWorkers: boolean | ((sessionId: string) => boolean) = false;
  const hasActiveWorkerChecks: string[] = [];
  const bridge: CodexWorkerBridge = {
    async prepareSession(input) {
      bridgeCalls.push(`prepare:${input.appServerInstanceId}:${input.sessionId}`);
      return prepareConfig;
    },
    async activateSession(sessionId) { bridgeCalls.push(`activate:${sessionId}`); },
    async stopSession(sessionId) { stoppedSessions.push(sessionId); return stopImpl(sessionId); },
    async closeAppServer(instanceId) { bridgeCalls.push(`close:${instanceId}`); await closeImpl(); },
    async hasActiveWorkers(sessionId) {
      hasActiveWorkerChecks.push(sessionId);
      return typeof activeWorkers === 'function' ? activeWorkers(sessionId) : activeWorkers;
    },
  };
  runtime.setWorkerBridge(bridge);
  return {
    runtime, bridge, bridgeCalls, stoppedSessions, calls, events, writer, context, settingsDb, hasActiveWorkerChecks, recordedHandoffs,
    setPrepare(value: Record<string, unknown> | null) { prepareConfig = value; },
    setRecordHandoffError(error: Error | null) { recordHandoffError = error; },
    setStopSession(impl: (sessionId: string) => Promise<boolean>) { stopImpl = impl; },
    setClose(impl: () => Promise<void>) { closeImpl = impl; },
    setActiveWorkers(value: boolean | ((sessionId: string) => boolean)) { activeWorkers = value; },
    setRunning(value: boolean) { running = value; },
    setRequest(impl: ((method: string, params: AnyRecord) => Promise<unknown>) | null) { requestOverride = impl; },
    event: (frame: CodexRpcFrame) => notify(frame),
    exit: (error: Error, instanceId?: string) => exit(error, instanceId),
  };
}

async function eventually(predicate: () => boolean): Promise<void> {
  for (let index = 0; index < 200; index++) {
    if (predicate()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.ok(predicate(), 'condition was not reached');
}

const options = { sessionId: 'session-1', cwd: '/repo', projectPath: '/repo', model: 'test-model' };

test('a user turn prepares the thread config and activates the Worker owner', async () => {
  const h = harness();
  const run = h.runtime.run('hello', { ...options, userTurn: true }, h.writer, h.context);
  await eventually(() => h.calls.some((call) => call.method === 'turn/start'));
  const start = h.calls.find((call) => call.method === 'thread/start')!;
  assert.deepEqual(start.params.config, {
    'mcp_servers.cloudcli_workers': { enabled: true, url: 'http://127.0.0.1:3001/api/worker-mcp' },
  });
  assert.match(h.bridgeCalls.find((call) => call.startsWith('prepare:'))!, /^prepare:codex:[^:]+:session-1$/);
  assert.ok(h.bridgeCalls.includes('activate:session-1'));
  const stopping = h.runtime.abort('session-1');
  await new Promise((resolve) => setImmediate(resolve));
  h.event({ method: 'turn/completed', params: { threadId: 'native-thread', turn: { id: 'turn-1', status: 'completed' } } });
  await run;
  await stopping;
  await h.runtime.close();
});

test('a worker wake-up never clears a held queue', async () => {
  const h = harness();
  h.settingsDb.update('session-1', { queueHeld: true });
  await assert.rejects(
    h.runtime.run('wake', { ...options, workerWakeup: true }, h.writer, h.context),
    { code: 'CODEX_WORKER_WAKE_STOPPED' },
  );
  assert.equal(h.calls.some((call) => call.method === 'turn/start'), false);
  assert.equal(h.bridgeCalls.some((call) => call.startsWith('activate:')), false);
  await h.runtime.close();
});

test('replacing an edited thread keeps its queue open for a later Worker wake-up', async () => {
  const h = harness();
  const first = h.runtime.run('start Workers', { ...options, userTurn: true }, h.writer, h.context);
  await eventually(() => h.calls.filter((call) => call.method === 'turn/start').length === 1);
  h.event({ method: 'turn/completed', params: { threadId: 'native-thread', turn: { id: 'turn-1', status: 'completed' } } });
  await first;

  h.context.resolveProviderSessionId = () => 'fork-thread';
  const edited = h.runtime.run('edited message', { ...options, userTurn: true }, h.writer, h.context);
  await eventually(() => h.calls.filter((call) => call.method === 'turn/start').length === 2);
  h.event({ method: 'turn/completed', params: { threadId: 'fork-thread', turn: { id: 'turn-2', status: 'completed' } } });
  await edited;

  assert.equal(h.calls.filter((call) => call.method === 'thread/resume').length, 1);
  assert.equal(h.calls.find((call) => call.method === 'thread/resume')?.params.threadId, 'fork-thread');
  assert.equal(h.settingsDb.get('session-1').queueHeld, false);

  const wake = h.runtime.run('Worker result', { ...options, workerWakeup: true }, h.writer, h.context);
  await eventually(() => h.calls.filter((call) => call.method === 'turn/start').length === 3);
  h.event({ method: 'turn/completed', params: { threadId: 'fork-thread', turn: { id: 'turn-3', status: 'completed' } } });
  await wake;
  assert.equal(h.settingsDb.get('session-1').queueHeld, false);

  await h.runtime.abort('session-1');
  assert.equal(h.settingsDb.get('session-1').queueHeld, true);
  await assert.rejects(
    h.runtime.run('wake after Stop', { ...options, workerWakeup: true }, h.writer, h.context),
    { code: 'CODEX_WORKER_WAKE_STOPPED' },
  );
  await h.runtime.close();
});

test('replacing an edited thread preserves an existing queue hold', async () => {
  const h = harness();
  const first = h.runtime.run('start Workers', { ...options, userTurn: true }, h.writer, h.context);
  await eventually(() => h.calls.filter((call) => call.method === 'turn/start').length === 1);
  h.event({ method: 'turn/completed', params: { threadId: 'native-thread', turn: { id: 'turn-1', status: 'completed' } } });
  await first;

  h.settingsDb.update('session-1', { queueHeld: true });
  h.context.resolveProviderSessionId = () => 'fork-thread';
  const edited = h.runtime.run('edited while held', { ...options, userTurn: true }, h.writer, h.context);
  await eventually(() => h.calls.filter((call) => call.method === 'turn/start').length === 2);
  h.event({ method: 'turn/completed', params: { threadId: 'fork-thread', turn: { id: 'turn-2', status: 'completed' } } });
  await edited;

  assert.equal(h.settingsDb.get('session-1').queueHeld, true);
  await assert.rejects(
    h.runtime.run('wake while held', { ...options, workerWakeup: true }, h.writer, h.context),
    { code: 'CODEX_WORKER_WAKE_STOPPED' },
  );
  assert.equal(h.calls.filter((call) => call.method === 'turn/start').length, 2);
  await h.runtime.close();
});

test('Stop with no native session still cancels the session workers', async () => {
  const h = harness();
  assert.equal(await h.runtime.abort('session-1'), true);
  assert.deepEqual(h.stoppedSessions, ['session-1']);
});

test('idle proxy exit preserves Workers and their logical owner when a result resumes the native thread', async () => {
  const h = harness();
  const first = h.runtime.run('start Workers', { ...options, userTurn: true }, h.writer, h.context);
  await eventually(() => h.calls.some((call) => call.method === 'turn/start'));
  h.event({ method: 'turn/completed', params: { threadId: 'native-thread', turn: { id: 'turn-1', status: 'completed' } } });
  await first;
  const registration = h.bridgeCalls.find((call) => call.startsWith('prepare:'))!;

  h.exit(new AppError('Proxy idle timeout.', { code: 'CODEX_APP_SERVER_CLEAN_EXIT' }), 'old-proxy');
  assert.equal(h.bridgeCalls.some((call) => call.startsWith('close:')), false);
  assert.equal(h.runtime.getState('session-1').phase, 'idle');
  assert.equal(h.runtime.getState('session-1').error, undefined);
  assert.equal(h.runtime.getState('session-1').workerEnabled, true);
  assert.equal(h.settingsDb.get('session-1').queueHeld, false);

  const resumed = h.runtime.run('Worker result', { ...options, workerWakeup: true }, h.writer,
    { ...h.context, resolveProviderSessionId: () => 'native-thread' });
  await eventually(() => h.calls.filter((call) => call.method === 'turn/start').length === 2);
  assert.equal(h.calls.filter((call) => call.method === 'thread/resume').length, 1);
  assert.deepEqual(h.bridgeCalls.filter((call) => call.startsWith('prepare:')), [registration, registration]);
  assert.equal(h.bridgeCalls.filter((call) => call.startsWith('activate:')).length, 1);
  h.event({ method: 'turn/completed', params: { threadId: 'native-thread', turn: { id: 'turn-2', status: 'completed' } } });
  await resumed;
  await h.runtime.close();
  assert.equal(h.bridgeCalls.filter((call) => call.startsWith('close:')).length, 1);
});

test('exit during a native turn keeps the failure and queue hold without replaying input or cancelling Workers', async () => {
  const h = harness();
  const run = h.runtime.run('in flight', { ...options, userTurn: true }, h.writer, h.context);
  await eventually(() => h.calls.some((call) => call.method === 'turn/start'));
  h.exit(new AppError('Process exited.', { code: 'CODEX_APP_SERVER_CLEAN_EXIT' }));
  await run;
  assert.equal(h.runtime.getState('session-1').phase, 'failed');
  assert.equal(h.settingsDb.get('session-1').queueHeld, true);
  assert.equal(h.calls.filter((call) => call.method === 'turn/start').length, 1);
  assert.equal(h.bridgeCalls.some((call) => call.startsWith('close:')), false);
  await h.runtime.close();
});

test('explicit process Stop still cancels Workers after idle exit without starting another proxy', async () => {
  const h = harness();
  const run = h.runtime.run('start Workers', { ...options, userTurn: true }, h.writer, h.context);
  await eventually(() => h.calls.some((call) => call.method === 'turn/start'));
  h.event({ method: 'turn/completed', params: { threadId: 'native-thread', turn: { id: 'turn-1', status: 'completed' } } });
  await run;
  h.exit(new AppError('Proxy idle timeout.', { code: 'CODEX_APP_SERVER_CLEAN_EXIT' }));
  const callsBeforeStop = h.calls.length;
  let finishCleanup!: () => void;
  const cleanup = new Promise<void>((resolve) => { finishCleanup = resolve; });
  h.setClose(() => cleanup);
  let stops = 0;
  const router = createCodexRuntimeRouter({ native: h.runtime, settings: h.settingsDb, stop: async () => { stops++; } });
  let confirmed = false;
  const stopping = router.control!('session-1', { action: 'stop-app-server' }, options, h.writer, h.context)
    .then(() => { confirmed = true; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(stops, 1);
  assert.equal(confirmed, false, 'process Stop waits for Worker cleanup even with no live proxy');
  assert.equal(h.calls.length, callsBeforeStop);
  assert.equal(h.settingsDb.get('session-1').queueHeld, true);
  assert.equal(h.bridgeCalls.filter((call) => call.startsWith('close:')).length, 1);
  finishCleanup();
  await stopping;
  await h.runtime.close();
});

test('explicit process Stop reports unconfirmed Worker cleanup and leaves the queue paused', async () => {
  const h = harness();
  h.setClose(async () => { throw new Error('Worker cleanup not confirmed'); });
  let stopped = false;
  const router = createCodexRuntimeRouter({
    native: h.runtime, settings: h.settingsDb, stop: async () => { stopped = true; },
  });
  await assert.rejects(router.control!('session-1', { action: 'stop-app-server' }, options, h.writer, h.context), /not confirmed/);
  assert.equal(stopped, true, 'Worker failure must not skip native process termination');
  assert.equal(h.settingsDb.get('session-1').queueHeld, true);
  // Runtime shutdown still tears down its own resources after a Worker error.
  await h.runtime.close();
  assert.equal(h.calls.length, 0);
});

for (const blockedAt of ['model', 'worker-registration']) test(`process Stop after idle exit cancels setup waiting for ${blockedAt}`, async () => {
  const h = harness();
  const first = h.runtime.run('start Workers', { ...options, userTurn: true }, h.writer, h.context);
  await eventually(() => h.calls.some((call) => call.method === 'turn/start'));
  h.event({ method: 'turn/completed', params: { threadId: 'native-thread', turn: { id: 'turn-1', status: 'completed' } } });
  await first;
  h.exit(new AppError('Proxy idle timeout.', { code: 'CODEX_APP_SERVER_CLEAN_EXIT' }));
  const before = h.calls.length;
  let release!: () => void;
  let blocked = false;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const context = { ...h.context, resolveProviderSessionId: () => 'native-thread',
    resolveResumeModel: async () => {
      if (blockedAt === 'model') { blocked = true; await gate; }
      return 'test-model';
    } };
  const prepare = h.bridge.prepareSession;
  h.bridge.prepareSession = async (input) => {
    if (blockedAt === 'worker-registration') { blocked = true; await gate; }
    return prepare(input);
  };
  const router = createCodexRuntimeRouter({ native: h.runtime, settings: h.settingsDb, stop: async () => {}, isStopping: () => false });
  const pending = router.run('do not restart after Stop', { ...options, userTurn: true }, h.writer, context);
  await eventually(() => blocked);
  await router.control!('session-1', { action: 'stop-app-server' }, options, h.writer, context);
  release();
  await eventually(() => h.events.some((event) => event.kind === 'complete' && event.aborted)
    || h.calls.slice(before).some((call) => call.method === 'turn/start'));
  const staleCalls = h.calls.slice(before);
  // Settle the buggy path too, so a regression reports an assertion instead of hanging.
  if (staleCalls.some((call) => call.method === 'turn/start')) {
    h.event({ method: 'turn/completed', params: { threadId: 'native-thread', turn: { id: 'turn-2', status: 'completed' } } });
  }
  await pending;
  await h.runtime.close();
  assert.deepEqual(staleCalls, [], 'no old initialization may spawn a proxy or send a turn after Stop');
  assert.equal(h.settingsDb.get('session-1').queueHeld, true);
});

test('runtime handoff stops the associated workers and still unsubscribes a known thread without a cached session', async () => {
  const h = harness();
  await h.runtime.releaseSession('session-1', 'native-thread');
  assert.deepEqual(h.stoppedSessions, ['session-1']);
  assert.equal(h.calls.some((call) => call.method === 'thread/unsubscribe' && call.params.threadId === 'native-thread'), true);
  await h.runtime.close();
});

test('Stop interrupts native work immediately and stays stopping until Worker cleanup finishes', { timeout: 10_000 }, async (t) => {
  const h = harness();
  let releaseWorker!: (value: boolean) => void;
  const workerCleanup = new Promise<boolean>((resolve) => { releaseWorker = resolve; });
  h.setStopSession(() => workerCleanup);
  const run = h.runtime.run('hello', { ...options, userTurn: true }, h.writer, h.context);
  await eventually(() => h.calls.some((call) => call.method === 'turn/start'));
  const stopping = h.runtime.abort('session-1');
  t.after(async () => {
    releaseWorker?.(true);
    await stopping;
    await h.runtime.close();
  });
  await eventually(() => h.calls.some((call) => call.method === 'turn/interrupt'));
  assert.ok(releaseWorker);
  // Native interruption was observed while Worker cleanup is still pending.
  h.event({ method: 'turn/completed', params: { threadId: 'native-thread', turn: { id: 'turn-1', status: 'completed' } } });
  await run;
  await eventually(() => h.calls.some((call) => call.method === 'thread/backgroundTerminals/clean'));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.runtime.getState('session-1').phase, 'stopping');
  await assert.rejects(
    h.runtime.run('too early', { ...options, userTurn: true }, h.writer, {
      ...h.context,
      resolveProviderSessionId: () => 'native-thread',
    }),
    /The previous Codex stop has not been confirmed/,
  );
  assert.equal(h.calls.filter((call) => call.method === 'turn/start').length, 1);
  assert.equal(h.bridgeCalls.filter((call) => call === 'activate:session-1').length, 1);
  releaseWorker(true);
  assert.equal(await stopping, true);
  assert.equal(h.runtime.getState('session-1').phase, 'idle');
});

test('an unconfirmed Worker cleanup makes Stop false even after native interruption succeeds', async () => {
  const h = harness();
  h.setStopSession(async () => false);
  const run = h.runtime.run('hello', { ...options, userTurn: true }, h.writer, h.context);
  await eventually(() => h.calls.some((call) => call.method === 'turn/start'));
  const stopping = h.runtime.abort('session-1');
  await eventually(() => h.calls.some((call) => call.method === 'turn/interrupt'));
  h.event({ method: 'turn/completed', params: { threadId: 'native-thread', turn: { id: 'turn-1', status: 'completed' } } });
  await run;
  assert.equal(await stopping, false);
  assert.equal(h.runtime.getState('session-1').phase, 'stopFailed');
  await h.runtime.close();
});

test('failed Worker cleanup blocks an uncached SDK handoff before unsubscribe', async () => {
  const h = harness();
  h.setStopSession(async () => false);
  await assert.rejects(
    h.runtime.releaseSession('session-1', 'native-thread'),
    /Could not stop the previous Worker cleanup/,
  );
  assert.equal(h.calls.some((call) => call.method === 'thread/unsubscribe'), false);
  await h.runtime.close();
});

test('a successful Worker config is reported on the session state', async () => {
  const h = harness();
  const run = h.runtime.run('hello', { ...options, userTurn: true }, h.writer, h.context);
  await eventually(() => h.calls.some((call) => call.method === 'turn/start'));
  assert.equal(h.runtime.getState('session-1').workerEnabled, true);
  h.event({ method: 'turn/completed', params: { threadId: 'native-thread', turn: { id: 'turn-1', status: 'completed' } } });
  await run;
  await h.runtime.close();
});

test('a missing Worker config never advertises Worker tools', async () => {
  const h = harness();
  h.setPrepare(null);
  const run = h.runtime.run('hello', { ...options, userTurn: true }, h.writer, h.context);
  await eventually(() => h.calls.some((call) => call.method === 'turn/start'));
  assert.equal(h.runtime.getState('session-1').workerEnabled, false);
  h.event({ method: 'turn/completed', params: { threadId: 'native-thread', turn: { id: 'turn-1', status: 'completed' } } });
  await run;
  await h.runtime.close();
});

test('a deferred Worker wake-up creates no native turn and no failed state', async () => {
  const h = harness();
  await assert.rejects(
    h.runtime.run('wake', {
      ...options,
      workerWakeup: true,
      deferTurn: () => false,
    }, h.writer, h.context),
    { code: 'WORKER_WAKE_DEFERRED' },
  );
  assert.equal(h.calls.some((call) => call.method === 'turn/start'), false);
  assert.equal(h.runtime.getState('session-1').phase, 'idle');
  assert.equal(h.events.some((event) => event.kind === 'error'), false);
  await h.runtime.close();
});

/**
 * Lets the async Worker-activity query and any loaded-list RPC started by a
 * keepalive tick settle. Microtasks drain before this setImmediate runs, so a
 * single turn is enough even when the bridge resolves asynchronously.
 */
async function settleKeepalive(): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve));
}

/**
 * Advances the test's mocked keepalive clock by `ms` and settles the tick. The
 * production cadence stays untouched, but the assertions no longer race a real
 * 20ms interval against how fast setImmediate turns resolve on a busy machine.
 */
async function tickKeepalive(t: TestContext, ms = 20): Promise<void> {
  t.mock.timers.tick(ms);
  await settleKeepalive();
}

test('thread/loaded/list keepalive runs only for this session while its Worker is active and the proxy is ready', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const h = harness({ keepaliveIntervalMs: 20 });
  const run = h.runtime.run('start Workers', { ...options, userTurn: true }, h.writer, h.context);
  await eventually(() => h.calls.some((call) => call.method === 'turn/start'));
  h.event({ method: 'turn/completed', params: { threadId: 'native-thread', turn: { id: 'turn-1', status: 'completed' } } });
  await run;
  const loaded = () => h.calls.filter((call) => call.method === 'thread/loaded/list');
  const messagesAfterTurn = h.events.length;

  // A loaded Worker-enabled thread alone is not activity: the timer ticks,
  // asks the bridge, and sends nothing while no Worker is active.
  await tickKeepalive(t);
  assert.equal(loaded().length, 0);
  assert.equal(h.events.length, messagesAfterTurn, 'keepalive never publishes UI messages');

  h.setActiveWorkers((sessionId) => sessionId === 'session-1');
  await tickKeepalive(t);
  assert.ok(loaded().length > 0);
  assert.ok(h.hasActiveWorkerChecks.every((sessionId) => sessionId === 'session-1'));
  assert.deepEqual(loaded()[0].params, {});
  assert.equal(h.events.length, messagesAfterTurn);

  // Worker completion stops further proxy activity.
  h.setActiveWorkers(false);
  await tickKeepalive(t);
  const settled = loaded().length;
  await tickKeepalive(t, 40);
  assert.equal(loaded().length, settled);

  // An exited proxy is never restarted merely by the timer.
  h.setActiveWorkers(true);
  h.setRunning(false);
  const beforeExit = loaded().length;
  await tickKeepalive(t, 40);
  assert.equal(loaded().length, beforeExit);

  await h.runtime.close();
  h.setRunning(true);
  h.setActiveWorkers(true);
  await tickKeepalive(t, 40);
  assert.equal(loaded().length, beforeExit, 'close releases the keepalive timer');
});

test('a persistent loaded thread resumes keepalive after Stop and a later user turn', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const h = harness({ keepaliveIntervalMs: 20 });
  const first = h.runtime.run('start Workers', { ...options, userTurn: true }, h.writer, h.context);
  await eventually(() => h.calls.some((call) => call.method === 'turn/start'));
  h.event({ method: 'turn/completed', params: { threadId: 'native-thread', turn: { id: 'turn-1', status: 'completed' } } });
  await first;
  await h.runtime.abort('session-1');

  const loaded = () => h.calls.filter((call) => call.method === 'thread/loaded/list');
  const persistentContext = { ...h.context, resolveProviderSessionId: () => 'native-thread' };
  const next = h.runtime.run('after Stop', { ...options, userTurn: true }, h.writer, persistentContext);
  await eventually(() => h.calls.filter((call) => call.method === 'turn/start').length === 2);
  // No Worker is active yet: the restored timer still sends no keepalive.
  await tickKeepalive(t);
  assert.equal(loaded().length, 0);

  h.setActiveWorkers(true);
  await tickKeepalive(t);
  assert.ok(loaded().length > 0, 'a later Worker on the same loaded thread is kept alive');
  assert.equal(h.calls.filter((call) => call.method === 'thread/start').length, 1);
  assert.equal(h.calls.filter((call) => call.method === 'thread/resume').length, 0);

  h.event({ method: 'turn/completed', params: { threadId: 'native-thread', turn: { id: 'turn-2', status: 'completed' } } });
  await next;
  await h.runtime.close();
});

test('a loaded thread resumes keepalive after Stop and an explicit Goal action', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const previousGoalSetting = process.env.CLOUDCLI_CODEX_GOAL_ENABLED;
  process.env.CLOUDCLI_CODEX_GOAL_ENABLED = 'true';
  const h = harness({ keepaliveIntervalMs: 20 });
  try {
    const first = h.runtime.run('start Workers', { ...options, userTurn: true }, h.writer, h.context);
    await eventually(() => h.calls.some((call) => call.method === 'turn/start'));
    h.event({ method: 'turn/completed', params: { threadId: 'native-thread', turn: { id: 'turn-1', status: 'completed' } } });
    await first;
    await h.runtime.abort('session-1');

    const loaded = () => h.calls.filter((call) => call.method === 'thread/loaded/list');
    await h.runtime.control('session-1', { action: 'goal', operation: 'set', objective: 'continue the task' }, options, h.writer,
      { ...h.context, resolveProviderSessionId: () => 'native-thread' });
    await tickKeepalive(t);
    assert.equal(loaded().length, 0);

    h.setActiveWorkers(true);
    await tickKeepalive(t);
    assert.ok(loaded().length > 0, 'the Goal resume path restored the stopped keepalive timer');
    assert.equal(h.calls.filter((call) => call.method === 'thread/start').length, 1);
    assert.equal(h.calls.filter((call) => call.method === 'thread/resume').length, 0);
  } finally {
    await h.runtime.close();
    if (previousGoalSetting === undefined) delete process.env.CLOUDCLI_CODEX_GOAL_ENABLED;
    else process.env.CLOUDCLI_CODEX_GOAL_ENABLED = previousGoalSetting;
  }
});

test('explicit process Stop discards an in-flight Worker activity query and releases keepalive', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const h = harness({ keepaliveIntervalMs: 20 });
  let queryStarted = false;
  let releaseQuery!: (active: boolean) => void;
  h.bridge.hasActiveWorkers = () => {
    queryStarted = true;
    return new Promise<boolean>((resolve) => { releaseQuery = resolve; });
  };
  const run = h.runtime.run('start Workers', { ...options, userTurn: true }, h.writer, h.context);
  await eventually(() => h.calls.some((call) => call.method === 'turn/start'));
  h.event({ method: 'turn/completed', params: { threadId: 'native-thread', turn: { id: 'turn-1', status: 'completed' } } });
  await run;
  const messagesAfterTurn = h.events.length;
  const loaded = () => h.calls.filter((call) => call.method === 'thread/loaded/list');
  await tickKeepalive(t);
  assert.equal(queryStarted, true, 'the keepalive tick reached the activity query');

  const router = createCodexRuntimeRouter({ native: h.runtime, settings: h.settingsDb, stop: async () => {}, isStopping: () => false });
  await router.control!('session-1', { action: 'stop-app-server' }, options, h.writer, h.context);
  assert.equal(h.bridgeCalls.filter((call) => call.startsWith('close:')).length, 1);
  assert.equal(h.settingsDb.get('session-1').queueHeld, true);

  // The old generation returns active=true only after Stop cleared the timer;
  // it must not send loaded/list, restart a proxy, or publish another message.
  releaseQuery(true);
  await settleKeepalive();
  await tickKeepalive(t, 80);
  assert.equal(loaded().length, 0);
  assert.equal(h.calls.filter((call) => call.method === 'thread/start').length, 1);
  assert.equal(h.events.length, messagesAfterTurn);
  await h.runtime.close();
});

test('an explicit worker_yield interrupts only its captured turn and turns idle on the native terminal', async () => {
  const h = harness();
  const run = h.runtime.run('in flight', { ...options, userTurn: true }, h.writer, h.context);
  await eventually(() => h.calls.some((call) => call.method === 'turn/start'));
  const handoff = h.runtime.prepareWorkerYield('session-1');
  assert.ok(handoff);
  const interrupted = handoff.interrupt();
  // A duplicate confirmation for the same turn never resends the native RPC.
  assert.equal(await handoff.interrupt(), false);
  await eventually(() => h.calls.some((call) => call.method === 'turn/interrupt'));
  assert.equal(h.calls.filter((call) => call.method === 'turn/interrupt').length, 1);
  assert.deepEqual(h.calls.find((call) => call.method === 'turn/interrupt')?.params,
    { threadId: 'native-thread', turnId: 'turn-1' });
  // A handoff never reports idle itself: the real native terminal still owns that transition.
  assert.equal(h.runtime.getState('session-1').phase, 'running');
  h.event({ method: 'turn/completed', params: { threadId: 'native-thread', turn: { id: 'turn-1', status: 'interrupted' } } });
  assert.equal(await interrupted, true);
  await run;
  assert.equal(h.runtime.getState('session-1').phase, 'idle');
  assert.equal(h.settingsDb.get('session-1').queueHeld, false);
  const complete = h.events.filter((event) => event.kind === 'complete');
  assert.equal(complete.length, 1);
  // A handoff is not a user Stop: no aborted flag, no suggestion behind it.
  assert.equal(complete[0].aborted, false);
  assert.equal(h.calls.some((call) => call.method === 'thread/fork'), false);
  await h.runtime.close();
});

test('an unconfirmed interrupt keeps the handoff fence until the native terminal', async () => {
  const h = harness();
  const run = h.runtime.run('in flight', { ...options, userTurn: true }, h.writer, h.context);
  await eventually(() => h.calls.some((call) => call.method === 'turn/start'));
  h.setRequest(async (method) => {
    if (method === 'turn/interrupt') {
      throw new AppError('Codex app-server did not confirm turn/interrupt.', {
        code: 'CODEX_APP_SERVER_TIMEOUT', statusCode: 504, details: { method, resultUnknown: true },
      });
    }
    return {};
  });
  const handoff = h.runtime.prepareWorkerYield('session-1');
  assert.ok(handoff);
  await assert.rejects(handoff.interrupt(), { code: 'WORKER_HANDOFF_UNCONFIRMED' });
  // The unconfirmed interrupt neither claims idle nor delivery: the session keeps running
  // until the real native terminal arrives.
  assert.equal(h.runtime.getState('session-1').phase, 'running');
  assert.equal(h.events.some((event) => event.kind === 'complete'), false);
  // The timeout only means the acknowledgement is missing: the interrupt may still land, so
  // new input must stay fenced until the native terminal proves this turn ended.
  await assert.rejects(h.runtime.control('session-1', {
    action: 'steer', expectedTurnId: 'turn-1', requestId: 'receipt-1', content: 'new input', attachments: [],
  }, options, h.writer, h.context), { code: 'STALE_TURN' });
  assert.equal(await handoff.interrupt(), false, 'a duplicate handoff never resends the unconfirmed RPC');

  h.event({ method: 'turn/completed', params: { threadId: 'native-thread', turn: { id: 'turn-1', status: 'interrupted' } } });
  await run;
  const complete = h.events.filter((event) => event.kind === 'complete');
  assert.equal(complete.length, 1);
  assert.equal(complete[0].workerHandoff, true);
  assert.equal(complete[0].aborted, false);
  assert.equal(complete[0].success, false);

  // The next turn is a fresh fence and accepts input normally.
  h.setRequest(null);
  const next = h.runtime.run('next', { ...options, userTurn: true }, h.writer, h.context);
  await eventually(() => h.calls.filter((call) => call.method === 'turn/start').length === 2);
  await h.runtime.control('session-1', {
    action: 'steer', expectedTurnId: 'turn-2', requestId: 'receipt-2', content: 'next input', attachments: [],
  }, options, h.writer, h.context);
  assert.ok(h.calls.some((call) => call.method === 'turn/steer'));
  h.event({ method: 'turn/completed', params: { threadId: 'native-thread', turn: { id: 'turn-2', status: 'completed' } } });
  await next;
  await h.runtime.close();
});

test('a deterministically rejected interrupt releases the handoff fence', async () => {
  const h = harness();
  const run = h.runtime.run('in flight', { ...options, userTurn: true }, h.writer, h.context);
  await eventually(() => h.calls.some((call) => call.method === 'turn/start'));
  h.setRequest(async (method) => {
    if (method === 'turn/interrupt') {
      throw new AppError('method not found', { code: 'CODEX_APP_SERVER_REJECTED', statusCode: 502 });
    }
    return {};
  });
  const handoff = h.runtime.prepareWorkerYield('session-1');
  assert.ok(handoff);
  await assert.rejects(handoff.interrupt(), { code: 'CODEX_APP_SERVER_REJECTED' });
  // A rejection proves no interrupt is pending, so the same turn accepts new input again.
  await h.runtime.control('session-1', {
    action: 'steer', expectedTurnId: 'turn-1', requestId: 'receipt-1', content: 'still here', attachments: [],
  }, options, h.writer, h.context);
  assert.ok(h.calls.some((call) => call.method === 'turn/steer'));
  h.event({ method: 'turn/completed', params: { threadId: 'native-thread', turn: { id: 'turn-1', status: 'completed' } } });
  await run;
  assert.notEqual(h.events.filter((event) => event.kind === 'complete')[0]?.workerHandoff, true);
  await h.runtime.close();
});

test('a native failure after the interrupt is not reported as a handoff', async () => {
  const h = harness();
  const run = h.runtime.run('in flight', { ...options, userTurn: true }, h.writer, h.context);
  await eventually(() => h.calls.some((call) => call.method === 'turn/start'));
  const handoff = h.runtime.prepareWorkerYield('session-1');
  assert.ok(handoff);
  assert.equal(await handoff.interrupt(), true);
  h.event({
    method: 'turn/completed',
    params: { threadId: 'native-thread', turn: { id: 'turn-1', status: 'failed', error: { message: 'proxy crashed' } } },
  });
  await run;
  const complete = h.events.filter((event) => event.kind === 'complete');
  assert.equal(complete.length, 1);
  assert.notEqual(complete[0].workerHandoff, true);
  assert.equal(complete[0].aborted, false);
  assert.equal(complete[0].exitCode, 1);
  await h.runtime.close();
});

test('a turn started after the capture and a user Stop are never interrupted by the old handoff', async () => {
  const h = harness();
  const first = h.runtime.run('first', { ...options, userTurn: true }, h.writer, h.context);
  await eventually(() => h.calls.some((call) => call.method === 'turn/start'));
  const handoff = h.runtime.prepareWorkerYield('session-1');
  assert.ok(handoff);
  h.event({ method: 'turn/completed', params: { threadId: 'native-thread', turn: { id: 'turn-1', status: 'completed' } } });
  await first;
  const second = h.runtime.run('second', { ...options, userTurn: true }, h.writer, h.context);
  await eventually(() => h.calls.filter((call) => call.method === 'turn/start').length === 2);
  assert.equal(await handoff.interrupt(), false);
  assert.equal(h.calls.some((call) => call.method === 'turn/interrupt'), false);
  await h.runtime.abort('session-1');
  h.event({ method: 'turn/completed', params: { threadId: 'native-thread', turn: { id: 'turn-2', status: 'interrupted' } } });
  await second;
  await h.runtime.close();
});

test('a steer acknowledged by RPC but not echoed natively defers the handoff until its native item', async () => {
  const h = harness();
  const run = h.runtime.run('in flight', { ...options, userTurn: true }, h.writer, h.context);
  await eventually(() => h.calls.some((call) => call.method === 'turn/start'));
  await h.runtime.control('session-1', {
    action: 'steer', expectedTurnId: 'turn-1', requestId: 'receipt-1', content: 'also do this', attachments: [],
  }, options, h.writer, h.context);
  // The RPC acknowledgement and the synthetic outward user event are not native proof:
  // interrupting here would drop the steer, so no capture is offered yet.
  assert.equal(h.runtime.prepareWorkerYield('session-1'), null);
  assert.equal(h.calls.some((call) => call.method === 'turn/interrupt'), false);

  // Only the native userMessage item with the matching client ID confirms the steer.
  h.event({ method: 'item/completed', params: { threadId: 'native-thread', turnId: 'turn-1',
    item: { type: 'userMessage', id: 'native-steer-1', clientId: 'receipt-1', content: [{ type: 'text', text: 'also do this' }] } } });
  const handoff = h.runtime.prepareWorkerYield('session-1');
  assert.ok(handoff);
  const interrupted = handoff.interrupt();
  await eventually(() => h.calls.some((call) => call.method === 'turn/interrupt'));
  h.event({ method: 'turn/completed', params: { threadId: 'native-thread', turn: { id: 'turn-1', status: 'interrupted' } } });
  assert.equal(await interrupted, true);
  await run;
  await h.runtime.close();
});

test('user input accepted before the handoff wins, and one that arrives after it keeps its draft queued', async () => {
  const h = harness();
  const run = h.runtime.run('in flight', { ...options, userTurn: true }, h.writer, h.context);
  await eventually(() => h.calls.some((call) => call.method === 'turn/start'));
  const stale = h.runtime.prepareWorkerYield('session-1');
  assert.ok(stale);
  await h.runtime.control('session-1', {
    action: 'steer', expectedTurnId: 'turn-1', requestId: 'receipt-1', content: 'also do this', attachments: [],
  }, options, h.writer, h.context);
  assert.equal(await stale.interrupt(), false);
  assert.equal(h.calls.some((call) => call.method === 'turn/interrupt'), false);

  // The steer is acknowledged but not yet echoed natively, so no handoff may be captured.
  assert.equal(h.runtime.prepareWorkerYield('session-1'), null);
  h.event({ method: 'item/completed', params: { threadId: 'native-thread', turnId: 'turn-1',
    item: { type: 'userMessage', id: 'native-steer-1', clientId: 'receipt-1', content: [{ type: 'text', text: 'also do this' }] } } });

  // A handoff captured after the steer is confirmed still interrupts, but a later steer is
  // rejected with STALE_TURN so the caller requeues the draft instead of losing it.
  const handoff = h.runtime.prepareWorkerYield('session-1');
  assert.ok(handoff);
  const interrupted = handoff.interrupt();
  await eventually(() => h.calls.some((call) => call.method === 'turn/interrupt'));
  await assert.rejects(
    h.runtime.control('session-1', {
      action: 'steer', expectedTurnId: 'turn-1', requestId: 'receipt-2', content: 'too late', attachments: [],
    }, options, h.writer, h.context),
    { code: 'STALE_TURN' },
  );
  h.event({ method: 'turn/completed', params: { threadId: 'native-thread', turn: { id: 'turn-1', status: 'interrupted' } } });
  assert.equal(await interrupted, true);
  await run;
  await h.runtime.close();
});

test('each MCP request captures its own turn and a Stop or ended turn refuses the capture', async () => {
  const h = harness();
  const first = h.runtime.run('first', { ...options, userTurn: true }, h.writer, h.context);
  await eventually(() => h.calls.some((call) => call.method === 'turn/start'));
  const firstHandoff = h.runtime.prepareWorkerYield('session-1');
  assert.ok(firstHandoff);
  h.event({ method: 'turn/completed', params: { threadId: 'native-thread', turn: { id: 'turn-1', status: 'completed' } } });
  await first;

  const second = h.runtime.run('second', { ...options, userTurn: true }, h.writer, h.context);
  await eventually(() => h.calls.filter((call) => call.method === 'turn/start').length === 2);
  const secondHandoff = h.runtime.prepareWorkerYield('session-1');
  assert.ok(secondHandoff);
  assert.equal(await firstHandoff.interrupt(), false);
  assert.equal(h.calls.some((call) => call.method === 'turn/interrupt'), false);
  const stopping = h.runtime.abort('session-1');
  // User Stop wins: no capture while it settles.
  assert.equal(h.runtime.prepareWorkerYield('session-1'), null);
  h.event({ method: 'turn/completed', params: { threadId: 'native-thread', turn: { id: 'turn-2', status: 'interrupted' } } });
  await stopping;
  await second;
  await h.runtime.close();
});

test('an active Goal owns the turn and refuses a Worker handoff until it clears', async () => {
  const previous = process.env.CLOUDCLI_CODEX_GOAL_ENABLED;
  process.env.CLOUDCLI_CODEX_GOAL_ENABLED = 'true';
  try {
    const h = harness();
    const turn = h.runtime.run('goal turn', { ...options, userTurn: true }, h.writer, h.context);
    await eventually(() => h.calls.some((call) => call.method === 'turn/start'));
    h.event({
      method: 'thread/goal/updated',
      params: { threadId: 'native-thread', goal: { threadId: 'native-thread', objective: 'finish it', status: 'active' } },
    });
    assert.equal(h.runtime.prepareWorkerYield('session-1'), null);
    h.event({ method: 'thread/goal/cleared', params: { threadId: 'native-thread' } });
    assert.ok(h.runtime.prepareWorkerYield('session-1'));
    h.event({ method: 'turn/completed', params: { threadId: 'native-thread', turn: { id: 'turn-1', status: 'completed' } } });
    await turn;
    await h.runtime.close();
  } finally {
    if (previous === undefined) delete process.env.CLOUDCLI_CODEX_GOAL_ENABLED;
    else process.env.CLOUDCLI_CODEX_GOAL_ENABLED = previous;
  }
});

test('confirmed live handoff hides pure worker_yield errors, keeps real tools, and isolates DB write failures', async () => {
  for (const yieldItem of [
    { type: 'mcpToolCall', id: 'yield-mcp', server: 'cloudcli_workers', tool: 'worker_yield', arguments: {} },
    { type: 'dynamicToolCall', id: 'yield-v2', namespace: 'mcp__cloudcli_workers', tool: 'worker_yield', arguments: {} },
    {
      type: 'dynamicToolCall',
      id: 'yield-exec',
      tool: 'exec',
      arguments: '// @exec: {"max_output_tokens": 300}\nconst t=await tools.mcp__cloudcli_workers__worker_yield({});if(t.isError)text(t);',
    },
  ]) {
    const h = harness();
    const run = h.runtime.run('dispatch workers', { ...options, userTurn: true }, h.writer, h.context);
    await eventually(() => h.calls.some((call) => call.method === 'turn/start'));

    // Earlier real work must remain visible.
    h.event({
      method: 'item/completed',
      params: {
        threadId: 'native-thread',
        turnId: 'turn-1',
        item: { type: 'mcpToolCall', id: 'start-1', server: 'cloudcli_workers', tool: 'worker_start', arguments: { taskName: 't1' }, result: { workerId: 'w1' } },
      },
    });
    // Pure yield starts while an earlier command finishes right after it; unrelated completions must not flush the pending yield card.
    h.event({ method: 'item/started', params: { threadId: 'native-thread', turnId: 'turn-1', item: { ...yieldItem, status: 'inProgress' } } });
    h.event({
      method: 'item/completed',
      params: {
        threadId: 'native-thread',
        turnId: 'turn-1',
        item: { type: 'commandExecution', id: 'cmd-prev', command: 'echo ok', aggregatedOutput: 'ok\n', exitCode: 0, status: 'completed' },
      },
    });
    assert.equal(h.events.some((event) => event.toolId === yieldItem.id), false);
    assert.equal(h.events.some((event) => event.kind === 'tool_use' && event.toolId === 'cmd-prev'), true);

    const handoff = h.runtime.prepareWorkerYield('session-1');
    assert.ok(handoff);
    const interrupted = handoff.interrupt();
    await eventually(() => h.calls.some((call) => call.method === 'turn/interrupt'));
    h.event({
      method: 'item/completed',
      params: { threadId: 'native-thread', turnId: 'turn-1', item: { ...yieldItem, status: 'failed', error: { message: 'aborted by user' } } },
    });
    // A trailing non-yield event after the held error must not flush the aborted yield card before turn/completed.
    h.event({
      method: 'item/commandExecution/outputDelta',
      params: { threadId: 'native-thread', turnId: 'turn-1', itemId: 'cmd-prev', delta: 'done\n' },
    });
    assert.equal(h.events.some((event) => event.toolId === yieldItem.id), false);
    assert.equal(h.events.some((event) => String(event.content ?? '').includes('aborted by user')), false);

    h.event({ method: 'turn/completed', params: { threadId: 'native-thread', turn: { id: 'turn-1', status: 'interrupted' } } });
    assert.equal(await interrupted, true);
    await run;

    assert.deepEqual(h.recordedHandoffs, [{ sessionId: 'session-1', turnId: 'turn-1' }]);
    assert.equal(h.events.some((event) => event.toolId === yieldItem.id), false);
    assert.equal(h.events.some((event) => String(event.content ?? '').includes('aborted by user')), false);
    assert.equal(h.events.some((event) => event.kind === 'tool_use' && event.toolName === 'mcp__cloudcli_workers__worker_start'), true);
    const waiting = h.events.filter((event) => event.kind === 'task_notification');
    assert.equal(waiting.length, 1);
    assert.equal(waiting[0].id, 'codex:turn-1:worker_handoff');
    assert.equal(waiting[0].status, 'worker_handoff');
    assert.equal(waiting[0].summary, 'Waiting for Worker');
    await h.runtime.close();
  }

  // Direct native turn/completed(interrupted) without yield item/completed must not leave an orphan in_progress card.
  const directTerminal = harness();
  const directRun = directTerminal.runtime.run('dispatch direct', { ...options, userTurn: true }, directTerminal.writer, directTerminal.context);
  await eventually(() => directTerminal.calls.some((call) => call.method === 'turn/start'));
  directTerminal.event({
    method: 'item/started',
    params: { threadId: 'native-thread', turnId: 'turn-1', item: { type: 'mcpToolCall', id: 'yield-direct', server: 'cloudcli_workers', tool: 'worker_yield', arguments: {}, status: 'inProgress' } },
  });
  directTerminal.event({
    method: 'item/completed',
    params: { threadId: 'native-thread', turnId: 'turn-1', item: { type: 'commandExecution', id: 'cmd-1', command: 'pwd', aggregatedOutput: '/repo\n', exitCode: 0, status: 'completed' } },
  });
  const directHandoff = directTerminal.runtime.prepareWorkerYield('session-1');
  assert.ok(directHandoff);
  const directInterrupted = directHandoff.interrupt();
  await eventually(() => directTerminal.calls.some((call) => call.method === 'turn/interrupt'));
  directTerminal.event({ method: 'turn/completed', params: { threadId: 'native-thread', turn: { id: 'turn-1', status: 'interrupted' } } });
  assert.equal(await directInterrupted, true);
  await directRun;
  assert.equal(directTerminal.events.some((event) => event.toolId === 'yield-direct'), false);
  assert.equal(directTerminal.events.some((event) => event.kind === 'tool_use' && event.toolId === 'cmd-1'), true);
  assert.equal(directTerminal.events.filter((event) => event.kind === 'task_notification')[0]?.status, 'worker_handoff');
  await directTerminal.runtime.close();

  // A failure recording the marker must never prevent terminal completion from settling.
  const failingDb = harness();
  failingDb.setRecordHandoffError(new Error('sqlite busy'));
  const run = failingDb.runtime.run('dispatch', { ...options, userTurn: true }, failingDb.writer, failingDb.context);
  await eventually(() => failingDb.calls.some((call) => call.method === 'turn/start'));
  const handoff = failingDb.runtime.prepareWorkerYield('session-1');
  assert.ok(handoff);
  const interrupted = handoff.interrupt();
  await eventually(() => failingDb.calls.some((call) => call.method === 'turn/interrupt'));
  failingDb.event({ method: 'turn/completed', params: { threadId: 'native-thread', turn: { id: 'turn-1', status: 'interrupted' } } });
  assert.equal(await interrupted, true);
  await run;
  assert.equal(failingDb.events.filter((event) => event.kind === 'complete')[0]?.workerHandoff, true);
  assert.equal(failingDb.events.filter((event) => event.kind === 'task_notification')[0]?.status, 'worker_handoff');
  await failingDb.runtime.close();
});

test('refused live worker_yield, real Stop, and mixed exec scripts remain visible without handoff status', async () => {
  const h = harness();
  const run = h.runtime.run('check yield', { ...options, userTurn: true }, h.writer, h.context);
  await eventually(() => h.calls.some((call) => call.method === 'turn/start'));

  // Refused yield completes without handoff and must flush its diagnostic immediately.
  h.event({
    method: 'item/started',
    params: { threadId: 'native-thread', turnId: 'turn-1', item: { type: 'mcpToolCall', id: 'refused-1', server: 'cloudcli_workers', tool: 'worker_yield', arguments: {}, status: 'inProgress' } },
  });
  h.event({
    method: 'item/completed',
    params: { threadId: 'native-thread', turnId: 'turn-1', item: { type: 'mcpToolCall', id: 'refused-1', server: 'cloudcli_workers', tool: 'worker_yield', arguments: {}, status: 'failed', error: { message: 'YIELD_DEFERRED' } } },
  });
  assert.equal(h.events.some((event) => event.kind === 'tool_result' && event.toolId === 'refused-1' && String(event.content).includes('YIELD_DEFERRED')), true);

  // Mixed exec script doing extra work via alias must never be treated as pure yield.
  h.event({
    method: 'item/completed',
    params: {
      threadId: 'native-thread',
      turnId: 'turn-1',
      item: {
        type: 'dynamicToolCall',
        id: 'mixed-exec-1',
        tool: 'exec',
        arguments: 'const run=tools.shell_command;await run({command:"ls"});await tools.mcp__cloudcli_workers__worker_yield({});',
        status: 'completed',
        result: 'ok',
      },
    },
  });
  assert.equal(h.events.some((event) => event.kind === 'tool_use' && event.toolId === 'mixed-exec-1'), true);

  // Real user Stop flushes any in-flight yield and never records a handoff.
  h.event({
    method: 'item/started',
    params: { threadId: 'native-thread', turnId: 'turn-1', item: { type: 'mcpToolCall', id: 'stopped-yield', server: 'cloudcli_workers', tool: 'worker_yield', arguments: {}, status: 'inProgress' } },
  });
  const stopping = h.runtime.abort('session-1');
  h.event({
    method: 'item/completed',
    params: { threadId: 'native-thread', turnId: 'turn-1', item: { type: 'mcpToolCall', id: 'stopped-yield', server: 'cloudcli_workers', tool: 'worker_yield', arguments: {}, status: 'failed', error: { message: 'aborted by user' } } },
  });
  h.event({ method: 'turn/completed', params: { threadId: 'native-thread', turn: { id: 'turn-1', status: 'interrupted' } } });
  await stopping;
  await run;

  assert.deepEqual(h.recordedHandoffs, []);
  assert.equal(h.events.some((event) => event.kind === 'tool_result' && event.toolId === 'stopped-yield' && String(event.content).includes('aborted by user')), true);
  assert.equal(h.events.some((event) => event.kind === 'task_notification'), false);
  await h.runtime.close();
});
