import assert from 'node:assert/strict';
import test, { afterEach, beforeEach } from 'node:test';

import { VOICE_INPUT_CUE } from '@/modules/providers/list/codex/codex-app-server.events.js';
import {
  CODEX_COMMAND_OUTPUT_OMISSION_MARKER,
  CODEX_LIVE_COMMAND_OUTPUT_LIMIT,
  CodexAppServerRuntime,
} from '@/modules/providers/list/codex/codex-app-server.runtime.js';
import { createCodexRuntimeRouter } from '@/modules/providers/list/codex/codex-runtime-router.provider.js';
import { AppError } from '@/shared/index.js';
import type { AnyRecord, CodexRpcClient, CodexRpcFrame, NormalizedMessage, ProviderRuntimeContext, ProviderRuntimeWriter, SessionRuntimeSettings } from '@/shared/index.js';

const originalGoalSetting = process.env.CLOUDCLI_CODEX_GOAL_ENABLED;
beforeEach(() => { process.env.CLOUDCLI_CODEX_GOAL_ENABLED = 'true'; });
afterEach(() => {
  if (originalGoalSetting === undefined) delete process.env.CLOUDCLI_CODEX_GOAL_ENABLED;
  else process.env.CLOUDCLI_CODEX_GOAL_ENABLED = originalGoalSetting;
});

function harness(
  timeout = 100,
  overrides: { defaultProvider?: () => string; directoryReads?: string[]; models?: () => string[] } = {},
) {
  const calls: Array<{ method: string; params: AnyRecord }> = [];
  const directoryReads = overrides.directoryReads ?? [];
  const modelSources: Array<'gateway' | undefined> = [];
  let notify: (frame: CodexRpcFrame) => void = () => {};
  let request: (frame: CodexRpcFrame) => Promise<unknown> = async () => ({});
  let exit: Parameters<CodexRpcClient['onExit']>[0] = () => {};
  let nativeId: string | null = null;
  let goal: AnyRecord | null = null;
  let nextTurnId = 1;
  const handlers = new Map<string, (params: AnyRecord) => Promise<AnyRecord>>();
  const rpc: CodexRpcClient = {
    async request<T>(method: string, params: AnyRecord = {}) {
      calls.push({ method, params });
      if (handlers.has(method)) return await handlers.get(method)!(params) as T;
      switch (method) {
        case 'thread/start': case 'thread/resume': return { thread: { id: 'native-thread' } } as T;
        case 'thread/read': return { thread: { turns: [] } } as T;
        case 'thread/goal/get': return { goal } as T;
        case 'thread/goal/set': goal = { threadId: 'native-thread', objective: 'goal', tokensUsed: 0, tokenBudget: null, timeUsedSeconds: 0, ...goal, ...params }; return { goal } as T;
        case 'thread/goal/clear': goal = null; return {} as T;
        case 'turn/start': return { turn: { id: `turn-${nextTurnId++}` } } as T;
        case 'thread/unsubscribe': return { status: 'notLoaded' } as T;
        default: return {} as T;
      }
    },
    onNotification(fn) { notify = fn; return () => {}; },
    onRequest(fn) { request = fn; return () => {}; },
    onExit(fn) { exit = fn; return () => {}; },
  };
  const settings = new Map<string, SessionRuntimeSettings>();
  const accepted: string[] = [];
  const storedMessages: NormalizedMessage[] = [];
  const historyReads: string[] = [];
  const settingsDb = {
    get: (id: string): SessionRuntimeSettings => settings.get(id) ?? { runtime: 'app-server', mode: 'default', queueHeld: false },
    update(id: string, patch: Partial<SessionRuntimeSettings>) {
      const value = { ...this.get(id), ...patch };
      settings.set(id, value);
      return value;
    },
    holdCodexAppServerQueues() {
      for (const [id, value] of settings) if (value.runtime === 'app-server') this.update(id, { queueHeld: true });
    },
  };
  const runtime = new CodexAppServerRuntime(rpc, settingsDb, timeout, (_, id) => accepted.push(id), async (sessionId) => {
    historyReads.push(sessionId);
    return storedMessages;
  }, 30_000, { modelProviders: {
    list: async () => {
      const defaultProvider = overrides.defaultProvider?.() ?? 'openai';
      directoryReads.push(defaultProvider);
      return { defaultProvider, hasCustomProviders: false, canChangeDefault: true, providers: [{ id: 'openai', name: 'OpenAI', baseUrl: null, canEdit: true, settings: { type: 'openai' as const } }] };
    },
    models: async (modelProvider, source) => { modelSources.push(source); return { modelProvider, models: overrides.models?.() ?? ['test-model', 'second-model'], items: [] }; },
  } });
  const events: AnyRecord[] = [];
  let writerNumber = 1;
  const writer: ProviderRuntimeWriter = { send: (data) => events.push({ ...data as AnyRecord, writer: 1 }), setSessionId: (id) => { nativeId = id; }, nextTurn: () => {
    const current = ++writerNumber;
    return { ...writer, send: (data) => events.push({ ...data as AnyRecord, writer: current }) };
  } };
  const context: ProviderRuntimeContext = { resolveProviderSessionId: () => nativeId, resolveResumeModel: async () => 'test-model', getProviderModels: async () => ({ DEFAULT: 'test-model', OPTIONS: [] }), normalizeMessage: () => [], isProviderInstalled: async () => true };
  const options = { sessionId: 'app-session', cwd: '/tmp', model: 'test-model', effort: 'high' };
  const event = (method: string, params: AnyRecord = {}) => notify({ method, params: { threadId: 'native-thread', ...params } });
  const finish = (id = 'turn-1', status = 'completed') => event('turn/completed', { turn: { id, status } });
  return { runtime, rpc, calls, handlers, events, event, finish, request: (frame: CodexRpcFrame) => request(frame), exit: (...args: Parameters<typeof exit>) => exit(...args), accepted,
    options, writer, context, settingsDb, storedMessages, historyReads, directoryReads, modelSources, settings: () => settingsDb.get('app-session'),
    control: (action: Parameters<CodexAppServerRuntime['control']>[1]) => runtime.control('app-session', action, options, writer, context),
    run: (text = 'hello', extra: AnyRecord = {}) => runtime.run(text, { ...options, ...extra }, writer, context) };
}

async function eventually(predicate: () => boolean) {
  for (let i = 0; i < 100; i++) { if (predicate()) return; await new Promise((resolve) => setTimeout(resolve, 1)); }
  assert.ok(predicate(), 'expected state was never reached');
}

function startTimeoutError() {
  return new AppError('Codex app-server did not confirm turn/start.', {
    code: 'CODEX_APP_SERVER_TIMEOUT', statusCode: 504, details: { method: 'turn/start', resultUnknown: true },
  });
}

test('manual compaction resumes the existing thread and follows its native turn lifecycle', async (t) => {
  const h = harness();
  t.after(() => h.runtime.close());
  h.context.resolveProviderSessionId = () => 'native-thread';
  let acknowledgeStart!: () => void;
  h.handlers.set('thread/compact/start', () => new Promise((resolve) => { acknowledgeStart = () => resolve({}); }));
  const admission = h.control({ action: 'compact' });
  await eventually(() => Boolean(acknowledgeStart));
  const state = await Promise.race([admission, new Promise<undefined>((resolve) => setImmediate(resolve, undefined))]);
  acknowledgeStart();
  await admission;
  assert.equal(state?.phase, 'starting', 'CloudCLI acknowledges compaction while the proxy waits to start the native turn');
  assert.equal(h.calls.some(({ method }) => method === 'thread/resume'), true);
  assert.deepEqual(h.calls.at(-1), { method: 'thread/compact/start', params: { threadId: 'native-thread' } });
  assert.equal(h.calls.some(({ method }) => method === 'turn/start' || method === 'thread/start'), false);

  h.event('turn/started', { turn: { id: 'compaction', status: 'inProgress' } });
  assert.equal(h.runtime.getState('app-session').phase, 'running');
  await assert.rejects(h.control({ action: 'compact' }), { code: 'RUN_IN_PROGRESS' });
  h.event('item/completed', { turnId: 'compaction', item: { id: 'summary', type: 'contextCompaction' } });
  h.finish('compaction');
  assert.deepEqual(h.events.find(({ id }) => id === 'codex:compaction:summary')?.compact, { phase: 'done' });
  assert.equal(h.events.filter(({ kind, turnId }) => kind === 'complete' && turnId === 'compaction').length, 1);
  assert.equal(h.runtime.getState('app-session').phase, 'idle');
});

test('manual compaction requires an existing native thread', async (t) => {
  const h = harness();
  t.after(() => h.runtime.close());
  await assert.rejects(h.control({ action: 'compact' }), { code: 'CODEX_COMPACTION_NEEDS_SESSION' });
  assert.deepEqual(h.calls, []);
});

test('an unconfirmed compaction stays active until its native turn completes', async (t) => {
  const h = harness();
  t.after(() => h.runtime.close());
  h.context.resolveProviderSessionId = () => 'native-thread';
  h.handlers.set('thread/compact/start', async () => {
    throw new AppError('Codex did not confirm compaction.', { code: 'CODEX_APP_SERVER_TIMEOUT' });
  });
  await h.control({ action: 'compact' });
  await eventually(() => h.runtime.getState('app-session').phase === 'stopFailed');
  assert.equal(h.runtime.isBusy('app-session'), true);
  h.event('turn/started', { turn: { id: 'compaction', status: 'inProgress' } });
  h.finish('compaction');
  assert.equal(h.runtime.isBusy('app-session'), false);
  assert.equal(h.runtime.getState('app-session').phase, 'idle');
});

test('a native compaction rejection reports a failure and releases the turn', async (t) => {
  const h = harness();
  t.after(() => h.runtime.close());
  h.context.resolveProviderSessionId = () => 'native-thread';
  h.handlers.set('thread/compact/start', async () => {
    throw new AppError('Native compaction rejected.', { code: 'CODEX_APP_SERVER_REJECTED' });
  });
  await h.control({ action: 'compact' });
  await eventually(() => h.runtime.getState('app-session').phase === 'failed');
  assert.equal(h.runtime.isBusy('app-session'), false);
  assert.equal(h.events.find(({ kind }) => kind === 'error')?.content, 'Native compaction rejected.');
  assert.equal(h.events.find(({ kind }) => kind === 'complete')?.success, false);
});

test('a model service process exit leaves another service turn running', async (t) => {
  const h = harness();
  t.after(() => h.runtime.close());
  h.context.resolveProviderSessionId = () => null;
  h.handlers.set('thread/start', async (params) => ({ thread: { id: `${params.modelProvider}-thread` }, model: params.model, modelProvider: params.modelProvider }));
  h.settingsDb.update('magpie-session', { modelSelection: { modelProvider: 'magpie', model: 'test-model' } });
  const magpie = h.run('magpie', { sessionId: 'magpie-session' });
  await eventually(() => h.runtime.getState('magpie-session').turnId === 'turn-1');
  const openai = h.run('openai', { sessionId: 'openai-session' });
  await eventually(() => h.runtime.getState('openai-session').turnId === 'turn-2');

  h.exit(new Error('Magpie process exited'), undefined, new Set(['magpie-thread']));
  await magpie;
  assert.equal(h.runtime.getState('magpie-session').phase, 'failed');
  assert.equal(h.runtime.getState('openai-session').phase, 'running');
  assert.equal(h.runtime.getState('openai-session').turnId, 'turn-2');
  assert.equal(h.settingsDb.get('openai-session').queueHeld, false);
  h.event('turn/completed', { threadId: 'openai-thread', turn: { id: 'turn-2', status: 'completed' } });
  await openai;
  assert.equal(h.runtime.getState('openai-session').phase, 'idle');
});

test('failed sessions retain their own process diagnostics while another service stays running', async (t) => {
  const h = harness();
  t.after(() => h.runtime.close());
  const openai: NonNullable<CodexRpcClient['status']> = {
    running: true, pid: 6002, startedAt: 1, pendingRequests: 0, launcherPath: '/fake/codex', cliVersion: '0.165.0',
  };
  const magpie: NonNullable<CodexRpcClient['status']> = { ...openai, pid: 6001 };
  Object.defineProperty(h.rpc, 'status', { value: openai });
  h.rpc.statusForThread = (id) => id === 'magpie-thread' ? { ...magpie } : openai;
  h.context.resolveProviderSessionId = () => null;
  h.handlers.set('thread/start', async (params) => ({ thread: { id: 'magpie-thread' }, model: params.model, modelProvider: 'magpie' }));
  h.settingsDb.update('magpie-session', { modelSelection: { modelProvider: 'magpie', model: 'test-model' } });
  const run = h.run('magpie', { sessionId: 'magpie-session' });
  await eventually(() => h.runtime.getState('magpie-session').turnId === 'turn-1');
  assert.equal(h.runtime.getState('magpie-session').diagnostics?.pid, 6001);
  Object.assign(magpie, { running: false, pid: null });
  h.exit(new Error('Magpie exited'), undefined, new Set(['magpie-thread']));
  await run;
  const failed = h.runtime.getState('magpie-session');
  assert.equal(failed.phase, 'failed');
  assert.equal(failed.diagnostics?.running, false);
  assert.equal(failed.diagnostics?.pid, null);
  assert.equal(failed.diagnostics?.cliVersion, '0.165.0');
  assert.equal(h.rpc.status?.running, true);
  assert.equal(h.rpc.status?.pid, 6002);
});

test('model providers switch only after the current task ends, and a switch on an existing thread requires a branch', async () => {
  const h = harness();
  h.handlers.set('thread/start', async () => ({ thread: { id: 'native-thread' }, model: 'test-model', modelProvider: 'alpha' }));
  h.handlers.set('thread/resume', async (params) => ({ thread: { id: params.threadId }, model: params.model, modelProvider: params.modelProvider }));
  const first = h.run();
  await eventually(() => h.runtime.getState('app-session').turnId === 'turn-1');
  await assert.rejects(h.control({ action: 'model-provider', modelProvider: 'beta', model: 'second-model' }), { code: 'CODEX_MODEL_PROVIDER_BUSY' });
  assert.equal(h.settings().modelSelection, undefined);
  h.finish(); await first;
  // Codex cannot change an existing thread's provider on resume, so the
  // switch is refused before the selection is persisted anywhere.
  await assert.rejects(h.control({ action: 'model-provider', modelProvider: 'beta', model: 'second-model' }), { code: 'CODEX_MODEL_PROVIDER_FORK_REQUIRED' });
  assert.equal(h.settings().modelSelection, undefined);
  assert.deepEqual(h.runtime.getState('app-session').activeModelSelection, { modelProvider: 'alpha', model: 'test-model' });
  assert.equal(h.settingsDb.get('another-session').modelSelection, undefined);
  assert.equal(h.calls.some(({ method }) => method === 'thread/unsubscribe'), false);
  assert.equal(h.calls.some(({ method }) => method === 'thread/resume'), false);
  assert.equal(h.calls.filter(({ method }) => method === 'thread/start').length, 1);
  await h.runtime.close();
});

test('new threads read the latest configured default service on every thread/start', { timeout: 5_000 }, async (t) => {
  let defaultProvider = 'alpha';
  const h = harness(100, { defaultProvider: () => defaultProvider });
  t.after(async () => { await h.runtime.close(); });
  h.context.resolveProviderSessionId = () => null;
  h.handlers.set('thread/start', async (params) => ({ thread: { id: 'first-thread' }, model: params.model, modelProvider: params.modelProvider }));

  const first = h.runtime.run('first', { ...h.options, sessionId: 'first-session' }, h.writer, h.context);
  first.catch(() => {});
  await eventually(() => h.runtime.getState('first-session').turnId === 'turn-1');
  h.event('turn/completed', { threadId: 'first-thread', turn: { id: 'turn-1', status: 'completed' } });
  await first;

  defaultProvider = 'beta';
  h.handlers.set('thread/start', async (params) => ({ thread: { id: 'second-thread' }, model: params.model, modelProvider: params.modelProvider }));
  const second = h.runtime.run('second', { ...h.options, sessionId: 'second-session' }, h.writer, h.context);
  second.catch(() => {});
  await eventually(() => h.runtime.getState('second-session').turnId === 'turn-2');
  h.event('turn/completed', { threadId: 'second-thread', turn: { id: 'turn-2', status: 'completed' } });
  await second;

  const starts = h.calls.filter(({ method }) => method === 'thread/start');
  assert.equal(starts.length, 2);
  assert.equal(starts[0].params.modelProvider, 'alpha');
  assert.equal(starts[1].params.modelProvider, 'beta');
  assert.deepEqual(h.directoryReads, ['alpha', 'beta']);
});

test('an explicit session selection wins over the default and resume keeps its recorded provider', { timeout: 5_000 }, async (t) => {
  const h = harness(100, { defaultProvider: () => 'alpha' });
  t.after(async () => { await h.runtime.close(); });
  h.settingsDb.update('explicit-session', { modelSelection: { modelProvider: 'beta', model: 'second-model' } });
  h.handlers.set('thread/start', async (params) => ({ thread: { id: 'native-thread' }, model: params.model, modelProvider: params.modelProvider }));
  h.handlers.set('thread/resume', async (params) => ({ thread: { id: params.threadId }, model: params.model, modelProvider: params.modelProvider ?? 'recorded-service' }));

  const explicit = h.runtime.run('explicit', { ...h.options, sessionId: 'explicit-session' }, h.writer, h.context);
  explicit.catch(() => {});
  await eventually(() => h.runtime.getState('explicit-session').turnId === 'turn-1');
  h.event('turn/completed', { threadId: 'native-thread', turn: { id: 'turn-1', status: 'completed' } });
  await explicit;
  assert.equal(h.calls.find(({ method }) => method === 'thread/start')?.params.modelProvider, 'beta');
  assert.deepEqual(h.directoryReads, [], 'an explicit selection never reads the global directory');

  // The writer now maps app-session to the native thread, so this is a resume.
  await h.control({ action: 'goal', operation: 'get' });
  const resume = h.calls.find(({ method }) => method === 'thread/resume')!;
  assert.equal(resume.params.threadId, 'native-thread');
  assert.equal(Object.hasOwn(resume.params, 'modelProvider'), false);
  assert.deepEqual(h.directoryReads, [], 'resume never re-reads the global default');
});

test('unavailable models clear the selection and failed resumes hold the queue before delivering input', async () => {
  const h = harness();
  h.handlers.set('thread/start', async () => ({ thread: { id: 'native-thread' }, model: 'test-model', modelProvider: 'alpha' }));
  const first = h.run();
  await eventually(() => h.runtime.getState('app-session').turnId === 'turn-1');
  h.finish(); await first;
  // The model, not the service, is what is missing here: an unavailable model
  // still clears the selection inside the conversation's own provider.
  await h.control({ action: 'model-provider', modelProvider: 'alpha', model: 'missing-model' });
  assert.deepEqual(h.settings().modelSelection, { modelProvider: 'alpha', model: null });
  await assert.rejects(h.run('must remain unsent', { model: 'test-model' }), { code: 'CODEX_MODEL_REQUIRED' });
  assert.equal(h.settings().queueHeld, false);
  await h.control({ action: 'model-provider', modelProvider: 'alpha', model: 'test-model' });
  // A failed cold resume must not deliver the queued input or clear the hold.
  h.handlers.set('thread/resume', async () => { throw new Error('provider unavailable'); });
  h.settingsDb.update('cold-session', { modelSelection: { modelProvider: 'alpha', model: 'test-model' } });
  h.context.resolveProviderSessionId = (sessionId) => sessionId === 'cold-session' ? 'native-thread' : null;
  let delivered = false;
  await assert.rejects(h.runtime.run('retain this input', {
    ...h.options, sessionId: 'cold-session', onTurnStarting: () => { delivered = true; },
  }, h.writer, h.context), /provider unavailable/);
  assert.equal(delivered, false);
  assert.equal(h.calls.filter(({ method }) => method === 'turn/start').length, 1);
  assert.equal(h.settingsDb.get('cold-session').queueHeld, true);
  assert.equal(h.runtime.getState('cold-session').phase, 'failed');
  assert.deepEqual(h.settingsDb.get('cold-session').modelSelection, { modelProvider: 'alpha', model: 'test-model' });
  await h.runtime.close();
});

test('switching services reads the gateway catalog and keeps a gateway-only model id verbatim', async () => {
  // Regression: the switch used the native `model/list`, so a Magpie gateway's
  // own ids were missing from the catalog and the current model was cleared.
  const h = harness(100, { models: () => ['test-model', 'auto/deepseek-v4.1-flash'] });
  await h.control({ action: 'model-provider', modelProvider: 'magpie', model: 'auto/deepseek-v4.1-flash' });
  assert.deepEqual(h.modelSources, ['gateway'], 'the switch asks the service for its gateway catalog');
  assert.deepEqual(h.settings().modelSelection, { modelProvider: 'magpie', model: 'auto/deepseek-v4.1-flash' });
  // Missing ids still clear the choice instead of substituting another model.
  await h.control({ action: 'model-provider', modelProvider: 'magpie', model: 'native-only-model' });
  assert.deepEqual(h.settings().modelSelection, { modelProvider: 'magpie', model: null });
  assert.deepEqual(h.modelSources, ['gateway', 'gateway']);
  await h.runtime.close();
});

test('a cold goal read with no model chosen reports the real source route without resuming or starting a Goal', async () => {
  const h = harness();
  h.writer.setSessionId!('native-thread');
  h.settingsDb.update('app-session', { modelSelection: { modelProvider: 'beta', model: null } });
  h.handlers.set('thread/read', async () => ({ thread: { id: 'native-thread', modelProvider: 'alpha', model: 'source-model' } }));
  await h.control({ action: 'goal', operation: 'get' });
  // Read-only: the source route is reported beside the pending target, and
  // nothing was resumed, prepared or activated.
  assert.deepEqual(h.calls.map(({ method }) => method), ['thread/read']);
  const state = h.runtime.getState('app-session');
  assert.deepEqual(state.modelSelection, { modelProvider: 'beta', model: null });
  assert.deepEqual(state.activeModelSelection, { modelProvider: 'alpha', model: 'source-model' });
  await h.runtime.close();
});

test('Goal activation with no model chosen still fails as a model choice, not as a fork requirement', async () => {
  const h = harness();
  h.writer.setSessionId!('native-thread');
  h.settingsDb.update('app-session', { modelSelection: { modelProvider: 'beta', model: null } });
  h.handlers.set('thread/read', async () => ({ thread: { id: 'native-thread', modelProvider: 'alpha' } }));
  for (const operation of ['set', 'resume'] as const) {
    await assert.rejects(h.control({ action: 'goal', operation, objective: 'must not start' }), { code: 'CODEX_MODEL_REQUIRED' });
  }
  assert.equal(h.calls.some(({ method }) => ['thread/resume', 'thread/start', 'thread/goal/set', 'thread/goal/get'].includes(method)), false);
  assert.equal(h.runtime.getState('app-session').goal, null);
  assert.deepEqual(h.runtime.getState('app-session').modelSelection, { modelProvider: 'beta', model: null });
  await h.runtime.close();
});

test('a native provider without a model still counts as the source route when a selection targets another service', async () => {
  const h = harness();
  h.writer.setSessionId!('native-thread');
  h.settingsDb.update('app-session', { modelSelection: { modelProvider: 'beta', model: 'second-model' } });
  // Legacy rollouts can carry the provider but no model; the provider alone is
  // the route and must not be ignored just because the model is missing.
  h.handlers.set('thread/read', async () => ({ thread: { id: 'native-thread', modelProvider: 'alpha' } }));
  await assert.rejects(h.control({ action: 'goal', operation: 'get' }), { code: 'CODEX_MODEL_PROVIDER_FORK_REQUIRED' });
  const state = h.runtime.getState('app-session');
  assert.deepEqual(state.activeModelSelection, { modelProvider: 'alpha', model: null });
  assert.deepEqual(state.modelSelection, { modelProvider: 'beta', model: 'second-model' });
  assert.equal(h.calls.some(({ method }) => method === 'thread/resume'), false);
  await h.runtime.close();
});

test('sending into a loaded thread whose selection names another service requires a fork and leaves it loaded', async () => {
  const h = harness();
  h.handlers.set('thread/start', async () => ({ thread: { id: 'native-thread' }, model: 'test-model', modelProvider: 'alpha' }));
  const first = h.run();
  await eventually(() => h.runtime.getState('app-session').turnId === 'turn-1');
  h.finish(); await first;
  h.settingsDb.update('app-session', { modelSelection: { modelProvider: 'beta', model: 'second-model' } });
  const turnsBefore = h.calls.filter(({ method }) => method === 'turn/start').length;
  await assert.rejects(h.run('never sent'), { code: 'CODEX_MODEL_PROVIDER_FORK_REQUIRED' });
  // The source thread is not unloaded or re-routed, and no input is delivered.
  assert.equal(h.calls.some(({ method }) => method === 'thread/unsubscribe'), false);
  assert.equal(h.calls.some(({ method }) => method === 'thread/resume'), false);
  assert.equal(h.calls.filter(({ method }) => method === 'turn/start').length, turnsBefore);
  assert.deepEqual(h.runtime.getState('app-session').activeModelSelection, { modelProvider: 'alpha', model: 'test-model' });
  assert.deepEqual(h.runtime.getState('app-session').modelSelection, { modelProvider: 'beta', model: 'second-model' });
  await h.runtime.close();
});

test('a saved model-provider selection is applied when reopening a session after restart', async () => {
  const h = harness();
  h.writer.setSessionId!('native-thread');
  h.settingsDb.update('app-session', { modelSelection: { modelProvider: 'beta', model: 'second-model' } });
  // The native thread is authoritative: the saved selection is only applied
  // because the thread really runs on that same service.
  h.handlers.set('thread/read', async () => ({ thread: { id: 'native-thread', modelProvider: 'beta', model: 'second-model' } }));
  h.handlers.set('thread/resume', async (params) => ({ thread: { id: params.threadId }, model: params.model, modelProvider: params.modelProvider }));
  await h.control({ action: 'goal', operation: 'get' });
  assert.deepEqual(h.calls.slice(0, 2).map(({ method }) => method), ['thread/read', 'thread/resume']);
  assert.equal(h.calls[1].params.modelProvider, 'beta');
  assert.equal(h.calls[1].params.model, 'second-model');
  assert.deepEqual(h.runtime.getState('app-session').activeModelSelection, h.settings().modelSelection);
  await h.runtime.close();
});

test('a cold resume whose native thread runs another service requires a fork and keeps both routes visible', async () => {
  const h = harness();
  h.writer.setSessionId!('native-thread');
  h.settingsDb.update('app-session', { modelSelection: { modelProvider: 'beta', model: 'second-model' } });
  h.handlers.set('thread/read', async () => ({ thread: { id: 'native-thread', modelProvider: 'alpha', model: 'source-model' } }));
  await assert.rejects(h.control({ action: 'goal', operation: 'get' }), { code: 'CODEX_MODEL_PROVIDER_FORK_REQUIRED' });
  assert.equal(h.calls.some(({ method }) => method === 'thread/resume'), false);
  assert.equal(h.calls.some(({ method }) => method === 'thread/unsubscribe'), false);
  // The pending selection stays the branch target; the snapshot names the
  // service the source thread actually runs.
  const state = h.runtime.getState('app-session');
  assert.deepEqual(state.modelSelection, { modelProvider: 'beta', model: 'second-model' });
  assert.deepEqual(state.activeModelSelection, { modelProvider: 'alpha', model: 'source-model' });
  await h.runtime.close();
});

test('a missing model survives reconnect without resuming defaults and blocks the queue until a model is chosen', async () => {
  const h = harness();
  h.writer.setSessionId!('native-thread');
  h.settingsDb.update('app-session', { modelSelection: { modelProvider: 'beta', model: null } });
  const router = createCodexRuntimeRouter({ native: h.runtime, settings: h.settingsDb });
  await h.control({ action: 'goal', operation: 'get' });
  // The read-only route probe is the only native call: no resume, no Worker
  // preparation and no Goal read/activation while the model is unchosen.
  assert.deepEqual(h.calls.map(({ method }) => method), ['thread/read']);
  assert.equal(router.isQueueBlocked!('app-session'), true);
  await assert.rejects(h.run('blocked prompt', { model: 'old-model' }), { code: 'CODEX_MODEL_REQUIRED' });
  await assert.rejects(h.control({ action: 'goal', operation: 'set', objective: 'blocked goal' }), { code: 'CODEX_MODEL_REQUIRED' });
  assert.deepEqual(h.calls.map(({ method }) => method), ['thread/read']);
  await h.control({ action: 'model-provider', modelProvider: 'beta', model: 'second-model' });
  assert.equal(router.isQueueBlocked!('app-session'), false);
  h.handlers.set('thread/resume', async (params) => ({ thread: { id: params.threadId }, model: params.model, modelProvider: params.modelProvider }));
  const next = h.run('now ready', { model: 'old-model' });
  await eventually(() => h.runtime.getState('app-session').turnId === 'turn-1');
  assert.equal(h.calls.find(({ method }) => method === 'thread/resume')?.params.model, 'second-model');
  h.finish(); await next;
  await h.runtime.close();
});

test('changing the next model within the current service remains available while a task is running', async () => {
  const h = harness();
  h.handlers.set('thread/start', async () => ({ thread: { id: 'native-thread' }, model: 'test-model', modelProvider: 'alpha' }));
  const running = h.run();
  await eventually(() => h.runtime.getState('app-session').turnId === 'turn-1');
  await h.control({ action: 'model-provider', modelProvider: 'alpha', model: 'second-model' });
  assert.deepEqual(h.settings().modelSelection, { modelProvider: 'alpha', model: 'second-model' });
  assert.equal(h.runtime.getState('app-session').activeModelSelection?.model, 'test-model');
  assert.equal(h.calls.some(({ method }) => method === 'thread/unsubscribe'), false);
  h.finish(); await running;
  await h.runtime.close();
});

test('an active goal must pause before changing model providers, and the switch itself needs a branch', async () => {
  const h = harness();
  h.handlers.set('thread/start', async () => ({ thread: { id: 'native-thread' }, model: 'test-model', modelProvider: 'alpha' }));
  h.handlers.set('thread/resume', async (params) => ({ thread: { id: params.threadId }, model: params.model, modelProvider: params.modelProvider }));
  await h.control({ action: 'goal', operation: 'set', objective: 'goal task' });
  await assert.rejects(h.control({ action: 'model-provider', modelProvider: 'beta', model: 'second-model' }), { code: 'CODEX_MODEL_PROVIDER_BUSY' });
  assert.equal(h.calls.some(({ method }) => method === 'thread/unsubscribe'), false);
  await h.control({ action: 'goal', operation: 'pause' });
  // Pausing frees the busy check, but the provider still belongs to the
  // thread: only a branch can change it.
  await assert.rejects(h.control({ action: 'model-provider', modelProvider: 'beta', model: 'second-model' }), { code: 'CODEX_MODEL_PROVIDER_FORK_REQUIRED' });
  assert.equal(h.settings().modelSelection, undefined);
  await h.control({ action: 'goal', operation: 'resume' });
  assert.equal(h.runtime.getState('app-session').activeModelSelection?.modelProvider, 'alpha');
  assert.equal(h.runtime.getState('app-session').goal?.status, 'active');
  assert.equal(h.calls.find(({ method }) => method === 'thread/resume'), undefined);
  await h.runtime.close();
});

test('disabled Goals reject activation before any native call, while Plan and normal turns still work', async () => {
  delete process.env.CLOUDCLI_CODEX_GOAL_ENABLED;
  const h = harness();
  for (const operation of ['set', 'resume'] as const) {
    await assert.rejects(h.control({ action: 'goal', operation, objective: 'disabled' }), { code: 'CODEX_GOAL_DISABLED' });
  }
  assert.equal(h.calls.length, 0);
  await h.control({ action: 'mode', mode: 'plan' });
  const running = h.run();
  await eventually(() => Boolean(h.runtime.getState('app-session').turnId));
  assert.equal(h.calls.find((call) => call.method === 'turn/start')?.params.collaborationMode.mode, 'plan');
  assert.equal(h.calls.some((call) => call.method.startsWith('thread/goal/')), false);
  h.event('thread/goal/updated', { goal: { objective: 'old persisted goal', status: 'active' } });
  assert.equal(h.runtime.getState('app-session').goal, null);
  h.finish();
  await running;
  assert.equal(h.runtime.listActiveSessions().length, 0);
});

test('restoring an existing thread confirms persisted steer receipts with Goals disabled', async () => {
  delete process.env.CLOUDCLI_CODEX_GOAL_ENABLED;
  const h = harness();
  h.writer.setSessionId!('native-thread');
  h.handlers.set('thread/read', async () => ({ thread: { turns: [
    { items: [{ type: 'userMessage', clientId: 'lost-steer-receipt' }] },
  ] } }));

  await h.control({ action: 'state' });
  assert.equal(h.calls.length, 0);
  assert.deepEqual(h.accepted, []);

  await h.control({ action: 'goal', operation: 'get' });
  assert.deepEqual(h.calls.map(({ method }) => method), ['thread/resume', 'thread/read']);
  assert.equal(h.calls[0].params.excludeTurns, true);
  assert.equal('historyMode' in h.calls[0].params, false);
  assert.deepEqual(h.accepted, ['lost-steer-receipt']);
  assert.deepEqual(h.historyReads, []);
  assert.equal(h.runtime.getState('app-session').goal, null);
  assert.equal(h.runtime.getState('app-session').phase, 'idle');
});

test('restoring a thread without list_turns uses persisted receipts and allows another native send', async () => {
  delete process.env.CLOUDCLI_CODEX_GOAL_ENABLED;
  const h = harness();
  h.writer.setSessionId!('native-thread');
  h.handlers.set('thread/resume', async (params) => {
    if (!params.excludeTurns) throw new AppError('list_turns is not supported yet', { code: 'CODEX_APP_SERVER_REJECTED' });
    return { thread: { id: 'native-thread' } };
  });
  h.handlers.set('thread/read', async () => {
    throw new AppError('list_turns is not supported yet', { code: 'CODEX_APP_SERVER_REJECTED' });
  });
  h.storedMessages.push({
    id: 'received-steer', clientMessageId: 'received-steer', kind: 'text', role: 'user',
    provider: 'codex', sessionId: 'app-session', timestamp: '2026-10-13T00:00:00.000Z', content: 'continue',
  }, {
    id: 'legacy-user-id', kind: 'text', role: 'user', provider: 'codex', sessionId: 'app-session',
    timestamp: '2026-10-13T00:00:00.000Z', content: 'continue',
  });

  const restored = await h.control({ action: 'goal', operation: 'get' });
  assert.equal(restored.phase, 'idle');
  assert.deepEqual(h.accepted, ['received-steer']);
  assert.deepEqual(h.historyReads, ['app-session']);
  assert.equal(h.calls.some(({ method }) => method === 'thread/start'), false);

  const running = h.run('next prompt');
  await eventually(() => Boolean(h.runtime.getState('app-session').turnId));
  assert.equal(h.calls.find(({ method }) => method === 'turn/start')?.params.threadId, 'native-thread');
  h.finish();
  await running;
});

test('unsupported history restoration preserves the running turn and never confirms missing receipts', async () => {
  const h = harness();
  const running = h.run();
  await eventually(() => Boolean(h.runtime.getState('app-session').turnId));
  h.handlers.set('thread/read', async () => {
    throw new AppError('list_turns is not supported yet', { code: 'CODEX_APP_SERVER_REJECTED' });
  });

  const restored = await h.control({ action: 'goal', operation: 'get' });
  assert.equal(restored.phase, 'running');
  assert.equal(restored.turnId, 'turn-1');
  assert.deepEqual(h.accepted, []);
  assert.equal(h.events.some((event) => event.kind === 'complete'), false);
  h.finish();
  await running;
});

for (const goalsEnabled of [false, true]) {
  test(`history refresh before the first user message preserves its pending turn with Goals ${goalsEnabled ? 'enabled' : 'disabled'}`, async () => {
    process.env.CLOUDCLI_CODEX_GOAL_ENABLED = String(goalsEnabled);
    const h = harness();
    let acknowledge!: (value: AnyRecord) => void;
    h.handlers.set('turn/start', () => new Promise((resolve) => { acknowledge = resolve; }));
    h.handlers.set('thread/read', async () => {
      throw new AppError('thread native-thread is not materialized yet; includeTurns is unavailable before first user message', {
        code: 'CODEX_APP_SERVER_REJECTED',
      });
    });
    h.storedMessages.push({
      id: 'first-message', clientMessageId: 'first-message', kind: 'text', role: 'user',
      provider: 'codex', sessionId: 'app-session', timestamp: '2026-10-20T00:00:00.000Z', content: 'hello',
    });
    const running = h.run('hello', { clientMessageId: 'first-message' });
    await eventually(() => h.calls.some(({ method }) => method === 'turn/start'));
    try {
      const restored = await h.control({ action: 'goal', operation: 'get' });
      assert.equal(restored.phase, 'starting');
      assert.equal(restored.turnId, null);
      assert.equal(h.calls.filter(({ method }) => method === 'thread/read').length, 0);
      assert.deepEqual(h.historyReads, []);
      assert.deepEqual(h.accepted, []);
      assert.equal(h.events.some((event) => event.kind === 'error' || event.kind === 'complete'), false);

      acknowledge({ turn: { id: 'turn-1' } });
      await eventually(() => h.runtime.getState('app-session').turnId === 'turn-1');
      const pendingHistory = await h.control({ action: 'goal', operation: 'get' });
      assert.equal(pendingHistory.phase, 'running');
      assert.equal(pendingHistory.turnId, 'turn-1');
      assert.equal(h.calls.filter(({ method }) => method === 'thread/read').length, 1);
      assert.deepEqual(h.accepted, []);
      h.handlers.set('thread/read', async () => ({ thread: { turns: [
        { items: [{ type: 'userMessage', clientId: 'first-message' }] },
      ] } }));
      const materialized = await h.control({ action: 'goal', operation: 'get' });
      assert.equal(materialized.phase, 'running');
      assert.equal(materialized.turnId, 'turn-1');
      assert.deepEqual(h.accepted, ['first-message']);
      assert.equal(h.calls.filter(({ method }) => method === 'thread/start').length, 1);
      assert.equal(h.calls.filter(({ method }) => method === 'turn/start').length, 1);
    } finally {
      acknowledge({ turn: { id: 'turn-1' } });
      await eventually(() => h.runtime.getState('app-session').turnId === 'turn-1');
      h.finish();
      await running;
    }
  });
}

test('an unmaterialized history refresh preserves a paused Plan goal before any user message', async () => {
  const h = harness();
  await h.control({ action: 'mode', mode: 'plan' });
  const planned = await h.control({ action: 'goal', operation: 'set', objective: 'plan the change' });
  h.handlers.set('thread/read', async () => {
    throw new AppError('thread native-thread is not materialized yet; includeTurns is unavailable before first user message', {
      code: 'CODEX_APP_SERVER_REJECTED',
    });
  });

  const restored = await h.control({ action: 'goal', operation: 'get' });
  assert.equal(restored.phase, 'idle');
  assert.equal(restored.mode, 'plan');
  assert.equal(restored.goal?.status, 'paused');
  assert.deepEqual(restored.goal, planned.goal);
  assert.equal(h.calls.some(({ method }) => method === 'turn/start'), false);
  assert.equal(h.calls.some(({ method }) => method === 'thread/read'), false);
  assert.deepEqual(h.historyReads, []);
  assert.deepEqual(h.accepted, []);
});

test('a new thread starts reading history after its first native goal turn begins', async () => {
  const h = harness();
  await h.control({ action: 'goal', operation: 'set', objective: 'run the change' });
  await h.control({ action: 'goal', operation: 'get' });
  assert.equal(h.calls.some(({ method }) => method === 'thread/read'), false);

  h.event('turn/started', { turn: { id: 'goal-turn' } });
  h.handlers.set('thread/read', async () => ({ thread: { turns: [
    { items: [{ type: 'userMessage', clientId: 'native-receipt' }] },
  ] } }));
  const restored = await h.control({ action: 'goal', operation: 'get' });
  assert.equal(restored.phase, 'running');
  assert.equal(restored.turnId, 'goal-turn');
  assert.equal(h.calls.filter(({ method }) => method === 'thread/read').length, 1);
  assert.deepEqual(h.accepted, ['native-receipt']);
  h.finish('goal-turn');
});

test('history restoration still reports unrelated RPC failures', async () => {
  const h = harness();
  h.writer.setSessionId!('native-thread');
  h.handlers.set('thread/read', async () => {
    throw new AppError('Unable to read the thread', { code: 'CODEX_APP_SERVER_REJECTED' });
  });

  await assert.rejects(h.control({ action: 'goal', operation: 'get' }), /Unable to read the thread/);
  assert.deepEqual(h.historyReads, []);
  assert.deepEqual(h.accepted, []);
});

for (const [limitation, message] of [
  ['unsupported', 'list_turns is not supported yet'],
  ['unmaterialized', 'thread native-thread is not materialized yet; includeTurns is unavailable before first user message'],
]) {
  test(`${limitation} history never substitutes for native confirmation of an uncertain stop`, async () => {
    const h = harness();
    h.handlers.set('turn/start', async () => {
      throw new AppError('Start acknowledgement timed out', { code: 'CODEX_APP_SERVER_TIMEOUT' });
    });
    h.handlers.set('thread/read', async () => {
      throw new AppError(message, { code: 'CODEX_APP_SERVER_REJECTED' });
    });
    const running = h.run();
    await eventually(() => h.runtime.getState('app-session').phase === 'stopFailed');

    assert.equal(await h.runtime.abort('app-session'), false);
    assert.equal(h.runtime.getState('app-session').phase, 'stopFailed');
    assert.deepEqual(h.historyReads, []);
    assert.equal(h.events.some((event) => event.kind === 'complete'), false);
    h.finish('turn-1', 'interrupted');
    await running;
  });
}

test('native turn uses independent Plan/permission settings and stable message identity', async () => {
  const h = harness();
  const running = h.run('design a page', { collaborationMode: 'plan', permissionMode: 'acceptEdits', clientMessageId: 'client-1' });
  await eventually(() => h.runtime.getState('app-session').turnId === 'turn-1');
  assert.equal(h.calls.find((call) => call.method === 'thread/start')?.params.historyMode, 'legacy');
  const start = h.calls.find((call) => call.method === 'turn/start')!.params;
  assert.equal(start.collaborationMode.mode, 'plan');
  assert.equal(start.collaborationMode.settings.model, 'test-model');
  assert.equal(start.approvalPolicy, 'never');
  assert.equal(start.sandboxPolicy.type, 'workspaceWrite');
  assert.equal(start.clientUserMessageId, 'client-1');
  h.event('item/started', { turnId: 'turn-1', item: { type: 'agentMessage', id: 'item-1', text: '' } });
  h.event('item/agentMessage/delta', { turnId: 'turn-1', itemId: 'item-1', delta: 'one' });
  h.event('item/agentMessage/delta', { turnId: 'turn-1', itemId: 'item-1', delta: ' two' });
  assert.equal(h.events.filter((event) => event.kind === 'text').at(-1)?.content, 'one two');
  assert.equal(new Set(h.events.filter((event) => event.kind === 'text').map((event) => event.id)).size, 1);
  h.finish(); await running;
  assert.equal(h.events.filter((event) => event.kind === 'complete').length, 1);
});

test('voice transcription adds a per-turn companion Text and the next turn resets it', async () => {
  const h = harness();
  const first = h.run('spoken request', { inputSource: 'voice', clientMessageId: 'voice-1' });
  await eventually(() => h.runtime.getState('app-session').turnId === 'turn-1');
  let start = h.calls.find((call) => call.method === 'turn/start')!.params;
  assert.equal(start.collaborationMode.settings.developer_instructions, null);
  assert.equal(start.clientUserMessageId, 'voice-1');
  assert.deepEqual(start.input.map((part: AnyRecord) => part.type), ['text', 'text']);
  assert.equal(start.input[0].text, 'spoken request');
  assert.equal(start.input[1].text, VOICE_INPUT_CUE);
  assert.equal(VOICE_INPUT_CUE, "Voice input. Brief spoken answer first in user's language. Details if needed.");
  assert.equal(start.input.filter((part: AnyRecord) => part.text === VOICE_INPUT_CUE).length, 1);
  assert.equal(VOICE_INPUT_CUE.includes('spoken request'), false);
  // The native echo still binds by ID; CloudCLI restores the voice tag from the
  // cue rather than assuming the provider repeats any marker.
  h.event('item/completed', { turnId: 'turn-1', item: {
    type: 'userMessage', id: 'u1', clientId: 'voice-1', content: start.input,
  } });
  const echo = h.events.filter((event) => event.role === 'user').at(-1);
  assert.equal(echo?.id, 'voice-1');
  assert.equal(echo?.content, '<voice>spoken request');
  h.finish('turn-1');
  await first;

  const second = h.run('typed request', { clientMessageId: 'typed-1' });
  await eventually(() => h.runtime.getState('app-session').turnId === 'turn-2');
  start = h.calls.filter((call) => call.method === 'turn/start')[1].params;
  assert.equal(start.collaborationMode.settings.developer_instructions, null);
  assert.equal(start.clientUserMessageId, 'typed-1');
  assert.deepEqual(start.input.map((part: AnyRecord) => part.type), ['text']);
  assert.equal(start.input[0].text, 'typed request');
  h.finish('turn-2');
  await second;
});

test('voice Plan turns keep the native plan template and permission settings', async () => {
  const h = harness();
  const running = h.run('plan by voice', {
    inputSource: 'voice', collaborationMode: 'plan', permissionMode: 'acceptEdits', clientMessageId: 'voice-plan-1',
  });
  await eventually(() => h.runtime.getState('app-session').turnId === 'turn-1');
  const start = h.calls.find((call) => call.method === 'turn/start')!.params;
  assert.equal(start.collaborationMode.mode, 'plan');
  assert.equal(start.collaborationMode.settings.developer_instructions, null);
  assert.equal(start.approvalPolicy, 'never');
  assert.equal(start.sandboxPolicy.type, 'workspaceWrite');
  assert.equal(start.clientUserMessageId, 'voice-plan-1');
  assert.equal(start.input[0].text, 'plan by voice');
  assert.equal(start.input[1].text, VOICE_INPUT_CUE);
  h.finish();
  await running;
});

test('steer binds the active turn and user echo confirms delivery', async () => {
  const h = harness(); const running = h.run();
  await eventually(() => Boolean(h.runtime.getState('app-session').turnId));
  await h.control({ action: 'steer', expectedTurnId: 'turn-1', requestId: 'receipt-1', content: 'also test it', attachments: [] });
  const steer = h.calls.find((call) => call.method === 'turn/steer')?.params;
  assert.equal(steer?.clientUserMessageId, 'receipt-1');
  assert.deepEqual(steer?.input.map((part: AnyRecord) => part.type), ['text']);
  assert.equal(steer?.input[0].text, 'also test it');
  assert.equal(h.events.filter((event) => event.role === 'user').at(-1)?.content, 'also test it');
  h.event('item/completed', { turnId: 'turn-1', item: { type: 'userMessage', id: 'u1', clientId: 'receipt-1', content: [{ type: 'text', text: 'also test it' }] } });
  assert.deepEqual(h.accepted, ['receipt-1']);
  assert.equal(h.events.find((event) => event.role === 'user')?.id, 'receipt-1');
  h.finish(); await running;
  await assert.rejects(h.control({ action: 'steer', expectedTurnId: 'turn-1', requestId: 'receipt-2', content: 'late', attachments: [] }), /ended or is stopping/);
  assert.equal(h.calls.filter((call) => call.method === 'turn/steer').length, 1);
});

test('a voice steer sends one cue part and its immediate echo carries the voice tag', async () => {
  const h = harness(); const running = h.run();
  await eventually(() => Boolean(h.runtime.getState('app-session').turnId));
  await h.control({ action: 'steer', expectedTurnId: 'turn-1', requestId: 'voice-steer-1', content: 'spoken steer',
    attachments: [], inputSource: 'voice' });
  const steer = h.calls.find((call) => call.method === 'turn/steer')?.params;
  assert.deepEqual(steer?.input.map((part: AnyRecord) => part.type), ['text', 'text']);
  assert.equal(steer?.input[0].text, 'spoken steer');
  assert.equal(steer?.input[1].text, VOICE_INPUT_CUE);
  assert.equal(steer?.input.filter((part: AnyRecord) => part.text === VOICE_INPUT_CUE).length, 1);
  const echo = h.events.filter((event) => event.role === 'user').at(-1);
  assert.equal(echo?.id, 'voice-steer-1');
  assert.equal(echo?.content, '<voice>spoken steer');
  h.finish(); await running;
});

test('stop pauses the goal, holds queue, then waits for native terminal confirmation', async () => {
  const h = harness(); const running = h.run();
  await eventually(() => Boolean(h.runtime.getState('app-session').turnId));
  await h.control({ action: 'goal', operation: 'set', objective: 'finish' });
  let stopped = false;
  const stopping = h.runtime.abort('app-session').then((ok) => { stopped = ok; });
  await eventually(() => h.calls.some((call) => call.method === 'turn/interrupt'));
  assert.equal(stopped, false);
  assert.equal(h.settings().queueHeld, true);
  assert.equal(h.runtime.getState('app-session').goal?.status, 'paused');
  assert.equal(h.runtime.getState('app-session').phase, 'stopping');
  assert.equal(h.events.filter((event) => event.kind === 'complete').length, 0);
  h.finish('turn-1', 'interrupted');
  await stopping; await running;
  assert.equal(stopped, true);
  assert.equal(h.runtime.getState('app-session').phase, 'idle');
  assert.ok(h.calls.some((call) => call.method === 'thread/backgroundTerminals/clean'));
});

test('a timed-out stop remains uncertain and can be confirmed by retry', async () => {
  const h = harness(15); const running = h.run();
  await eventually(() => Boolean(h.runtime.getState('app-session').turnId));
  assert.equal(await h.runtime.abort('app-session'), false);
  assert.equal(h.runtime.getState('app-session').phase, 'stopFailed');
  assert.equal(h.events.filter((event) => event.kind === 'complete').length, 0);
  await assert.rejects(h.control({ action: 'steer', expectedTurnId: 'turn-1', requestId: 'late', content: 'late', attachments: [] }));
  h.finish('turn-1', 'interrupted'); await running;
  assert.equal(await h.runtime.abort('app-session'), true);
});

test('native goal continuations receive a new writer without redundant turn/start', async () => {
  const h = harness();
  await h.control({ action: 'goal', operation: 'set', objective: 'complete it', tokenBudget: 1000 });
  assert.equal(h.calls.filter((call) => call.method === 'turn/start').length, 0);
  h.event('turn/started', { turn: { id: 'auto-1' } });
  h.finish('auto-1');
  h.event('turn/started', { turn: { id: 'auto-2' } });
  h.event('thread/goal/updated', { goal: { objective: 'complete it', status: 'complete', tokensUsed: 100 } });
  h.finish('auto-2');
  const complete = h.events.filter((event) => event.kind === 'complete');
  assert.deepEqual(complete.map((event) => event.writer), [2, 3]);
  assert.deepEqual(complete.map((event) => event.goalActive), [true, false]);
  h.finish('auto-1');
  assert.equal(h.events.filter((event) => event.kind === 'complete').length, 2);
});

test('a Plan goal is saved paused until explicitly resumed in execution mode', async () => {
  const h = harness();
  await h.control({ action: 'mode', mode: 'plan' });
  await h.control({ action: 'goal', operation: 'set', objective: 'plan only' });
  assert.equal(h.runtime.getState('app-session').goal?.status, 'paused');
  await assert.rejects(h.control({ action: 'goal', operation: 'resume' }), /execution mode/);
  await h.control({ action: 'mode', mode: 'default' });
  await h.control({ action: 'goal', operation: 'resume' });
  assert.equal(h.runtime.getState('app-session').goal?.status, 'active');
});

test('native questions preserve answers and reject stale or incomplete submissions', async () => {
  const h = harness(); const running = h.run();
  await eventually(() => Boolean(h.runtime.getState('app-session').turnId));
  const answer = h.request({ id: 'server-rpc-1', method: 'item/tool/requestUserInput', params: { threadId: 'native-thread', turnId: 'turn-1', isBlocking: false,
    questions: [{ id: 'q', question: 'Choose', header: 'Choice', isOther: true, isSecret: false, options: [{ label: 'A', description: 'first' }] }] } });
  const q = h.runtime.getState('app-session').questions[0];
  assert.equal(q.isBlocking, false);
  await assert.rejects(h.control({ action: 'answer', requestId: q.requestId, answers: {} }), /every question/);
  await h.control({ action: 'answer', requestId: q.requestId, answers: { q: { answers: ['custom answer'] } } });
  assert.deepEqual(await answer, { answers: { q: { answers: ['custom answer'] } } });
  await assert.rejects(h.control({ action: 'answer', requestId: q.requestId, answers: { q: { answers: ['late'] } } }), /already been resolved/);
  h.finish(); await running;
});

test('a terminal event arriving before turn/start ack cannot complete the next goal turn', async () => {
  const h = harness(); let acknowledge!: (value: AnyRecord) => void;
  h.handlers.set('turn/start', () => new Promise((resolve) => { acknowledge = resolve; }));
  const running = h.run(); await eventually(() => Boolean(acknowledge));
  h.event('turn/started', { turn: { id: 'turn-1' } }); h.finish();
  h.event('turn/started', { turn: { id: 'turn-2' } });
  acknowledge({ turn: { id: 'turn-1' } }); await running;
  assert.equal(h.runtime.getState('app-session').turnId, 'turn-2');
  assert.equal(h.events.filter((event) => event.kind === 'complete').length, 1);
  h.finish('turn-2');
});

test('stop waits for owned subagents without touching unrelated threads', async () => {
  const h = harness(); const running = h.run();
  await eventually(() => Boolean(h.runtime.getState('app-session').turnId));
  h.event('thread/started', { thread: { id: 'child-1', parentThreadId: 'native-thread' } });
  h.event('thread/started', { thread: { id: 'unrelated', parentThreadId: 'someone-else' } });
  h.handlers.set('thread/read', async (params) => ({ thread: { turns: params.threadId === 'child-1' ? [{ id: 'child-turn', status: 'inProgress' }] : [] } }));
  let stopped = false;
  const stopping = h.runtime.abort('app-session').then((ok) => { stopped = ok; });
  await eventually(() => h.calls.some((call) => call.method === 'turn/interrupt'));
  h.finish('turn-1', 'interrupted'); await running;
  await eventually(() => h.calls.some((call) => call.method === 'turn/interrupt' && call.params.threadId === 'child-1'));
  assert.equal(stopped, false);
  h.event('turn/completed', { threadId: 'child-1', turn: { id: 'child-turn', status: 'interrupted' } });
  await stopping;
  assert.equal(stopped, true);
  assert.ok(!h.calls.some((call) => call.params.threadId === 'unrelated'));
});

test('late native auto-turns after a goal-gap stop are interrupted and reconciled back to idle', async () => {
  const h = harness();
  await h.control({ action: 'goal', operation: 'set', objective: 'finish' });
  assert.equal(await h.runtime.abort('app-session'), true);
  h.event('turn/started', { turn: { id: 'late-auto' } });
  await eventually(() => h.calls.some((call) => call.method === 'turn/interrupt' && call.params.turnId === 'late-auto'));
  assert.equal(h.runtime.getState('app-session').phase, 'stopping');
  h.finish('late-auto', 'interrupted');
  await eventually(() => h.runtime.getState('app-session').phase === 'idle');
});

test('stop during turn/start preserves intent until the native id arrives', async () => {
  const h = harness(); let acknowledge!: (value: AnyRecord) => void;
  h.handlers.set('turn/start', () => new Promise((resolve) => { acknowledge = resolve; }));
  const running = h.run(); await eventually(() => Boolean(acknowledge));
  const stopping = h.runtime.abort('app-session');
  acknowledge({ turn: { id: 'turn-1' } });
  await eventually(() => h.calls.some((call) => call.method === 'turn/interrupt' && call.params.turnId === 'turn-1'));
  h.finish('turn-1', 'interrupted');
  assert.equal(await stopping, true); await running;
});

test('stop waits for an unacknowledged first turn/start instead of reading unmaterialized history', async () => {
  const h = harness();
  let acknowledge: ((value: AnyRecord) => void) | undefined;
  h.handlers.set('turn/start', () => new Promise((resolve) => { acknowledge = resolve; }));
  h.handlers.set('thread/read', async () => {
    throw new AppError('thread native-thread is not materialized yet; includeTurns is unavailable before first user message', {
      code: 'CODEX_APP_SERVER_REJECTED',
    });
  });
  const running = h.run();
  await eventually(() => Boolean(acknowledge));
  const stopping = h.runtime.abort('app-session');
  try {
    await eventually(() => h.runtime.getState('app-session').phase === 'stopping');
    // Prove Stop neither reads unusable history nor reports a premature failure.
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(h.calls.some((call) => call.method === 'thread/read'), false);
    assert.equal(h.events.some((event) => event.kind === 'complete'), false);
    assert.equal(h.runtime.getState('app-session').phase, 'stopping');
    assert.equal(h.settings().queueHeld, true);

    acknowledge!({ turn: { id: 'turn-1' } });
    await eventually(() => h.calls.some((call) => call.method === 'turn/interrupt' && call.params.turnId === 'turn-1'));
    h.finish('turn-1', 'interrupted');
    assert.equal(await stopping, true);
    await running;
    assert.equal(h.runtime.getState('app-session').phase, 'idle');
    assert.equal(h.runtime.getState('app-session').error, undefined);
    assert.equal(h.calls.filter((call) => call.method === 'turn/start').length, 1);
  } finally {
    acknowledge?.({ turn: { id: 'turn-1' } });
    h.finish('turn-1', 'interrupted');
    await running.catch(() => {});
  }
});

test('a late turn/start ack confirms a stop that timed out without a turn/started notification', async () => {
  const h = harness(15);
  let acknowledge: ((value: AnyRecord) => void) | undefined;
  h.handlers.set('turn/start', () => new Promise((resolve) => { acknowledge = resolve; }));
  h.handlers.set('thread/read', async () => {
    throw new AppError('thread native-thread is not materialized yet; includeTurns is unavailable before first user message', {
      code: 'CODEX_APP_SERVER_REJECTED',
    });
  });
  const running = h.run();
  await eventually(() => Boolean(acknowledge));
  try {
    assert.equal(await h.runtime.abort('app-session'), false);
    assert.equal(h.runtime.getState('app-session').phase, 'stopFailed');

    acknowledge!({ turn: { id: 'turn-1' } });
    await eventually(() => h.calls.some((call) => call.method === 'turn/interrupt' && call.params.turnId === 'turn-1'));
    h.finish('turn-1', 'interrupted');
    await eventually(() => h.runtime.getState('app-session').phase === 'idle');
    assert.equal(h.runtime.getState('app-session').error, undefined);
    assert.equal(h.settings().queueHeld, true);
    await running;
  } finally {
    acknowledge?.({ turn: { id: 'turn-1' } });
    h.finish('turn-1', 'interrupted');
    await running.catch(() => {});
  }
});

test('native terminal evidence settles a stop before the turn/start ack returns', async () => {
  const h = harness();
  let acknowledge: ((value: AnyRecord) => void) | undefined;
  h.handlers.set('turn/start', () => new Promise((resolve) => { acknowledge = resolve; }));
  h.handlers.set('thread/read', async () => {
    throw new AppError('thread native-thread is not materialized yet; includeTurns is unavailable before first user message', {
      code: 'CODEX_APP_SERVER_REJECTED',
    });
  });
  const running = h.run();
  await eventually(() => Boolean(acknowledge));
  const stopping = h.runtime.abort('app-session');
  let settled = false;
  void stopping.then(() => { settled = true; });
  // Let abort reach its pending-start wait; the RPC ack is still outstanding.
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(settled, false);
  assert.equal(h.runtime.getState('app-session').phase, 'stopping');
  assert.equal(h.calls.some((call) => call.method === 'thread/read'), false);

  h.event('turn/started', { turn: { id: 'turn-1' } });
  h.finish('turn-1', 'interrupted');
  assert.equal(await stopping, true);
  assert.equal(h.runtime.getState('app-session').phase, 'idle');

  // The late ack neither reopens the turn nor changes the settled state.
  acknowledge!({ turn: { id: 'turn-1' } });
  await running;
  assert.equal(h.runtime.getState('app-session').phase, 'idle');
  assert.equal(h.runtime.getState('app-session').turnId, null);
});

test('a late turn/start timeout cannot reopen a stop settled by native terminal evidence', async () => {
  const h = harness();
  let rejectStart: ((error: Error) => void) | undefined;
  h.handlers.set('turn/start', () => new Promise((_resolve, reject) => { rejectStart = reject; }));
  h.handlers.set('thread/read', async () => {
    throw new AppError('thread native-thread is not materialized yet; includeTurns is unavailable before first user message', {
      code: 'CODEX_APP_SERVER_REJECTED',
    });
  });
  const running = h.run();
  await eventually(() => Boolean(rejectStart));
  const stopping = h.runtime.abort('app-session');
  await new Promise((resolve) => setImmediate(resolve));
  h.event('turn/started', { turn: { id: 'turn-1' } });
  h.finish('turn-1', 'interrupted');
  assert.equal(await stopping, true);
  assert.equal(h.runtime.getState('app-session').phase, 'idle');

  rejectStart!(new AppError('Start acknowledgement timed out', { code: 'CODEX_APP_SERVER_TIMEOUT' }));
  await running;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.runtime.getState('app-session').phase, 'idle');
  assert.equal(h.runtime.getState('app-session').error, undefined);
  assert.equal(h.events.some((event) => event.kind === 'error'), false);
});

test('turn/started before a start timeout keeps the turn running without an error', async () => {
  const h = harness();
  let rejectStart!: (error: Error) => void;
  h.handlers.set('turn/start', () => new Promise((_resolve, reject) => { rejectStart = reject; }));
  const running = h.run();
  await eventually(() => Boolean(rejectStart));
  h.event('turn/started', { turn: { id: 'turn-1' } });
  await eventually(() => h.runtime.getState('app-session').phase === 'running');

  rejectStart(startTimeoutError());
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.runtime.getState('app-session').phase, 'running');
  assert.equal(h.runtime.getState('app-session').error, undefined);
  assert.equal(h.events.some((event) => event.codexState?.phase === 'stopFailed'), false);

  h.finish('turn-1'); await running;
  assert.equal(h.runtime.getState('app-session').phase, 'idle');
  assert.equal(h.runtime.getState('app-session').error, undefined);
});

test('a start timeout before turn/started recovers when the native start arrives', async () => {
  const h = harness();
  let rejectStart!: (error: Error) => void;
  h.handlers.set('turn/start', () => new Promise((_resolve, reject) => { rejectStart = reject; }));
  const running = h.run();
  await eventually(() => Boolean(rejectStart));

  rejectStart(startTimeoutError());
  await eventually(() => h.runtime.getState('app-session').phase === 'stopFailed');
  assert.equal(h.runtime.getState('app-session').error, 'Codex app-server did not confirm turn/start.');

  h.event('turn/started', { turn: { id: 'turn-1' } });
  await eventually(() => h.runtime.getState('app-session').phase === 'running' && h.runtime.getState('app-session').error === undefined);
  h.finish('turn-1'); await running;
  assert.equal(h.runtime.getState('app-session').phase, 'idle');
  assert.equal(h.runtime.getState('app-session').error, undefined);
});

test('a normal completed turn clears a prior start timeout error', async () => {
  const h = harness();
  let rejectStart!: (error: Error) => void;
  h.handlers.set('turn/start', () => new Promise((_resolve, reject) => { rejectStart = reject; }));
  const running = h.run();
  await eventually(() => Boolean(rejectStart));

  rejectStart(startTimeoutError());
  await eventually(() => h.runtime.getState('app-session').phase === 'stopFailed');
  assert.equal(h.runtime.getState('app-session').error, 'Codex app-server did not confirm turn/start.');

  h.finish('turn-1'); await running;
  assert.equal(h.runtime.getState('app-session').phase, 'idle');
  assert.equal(h.runtime.getState('app-session').error, undefined);
  assert.equal(h.events.find((event) => event.kind === 'complete')?.success, true);
});

test('a failed turn and an unconfirmed stop keep their own errors', async () => {
  const failed = harness();
  const failing = failed.run();
  await eventually(() => Boolean(failed.runtime.getState('app-session').turnId));
  failed.event('turn/completed', { turn: { id: 'turn-1', status: 'failed', error: { message: 'Temporary failure' } } });
  await failing;
  assert.equal(failed.runtime.getState('app-session').error, 'Temporary failure');
  assert.equal(failed.events.find((event) => event.kind === 'complete')?.success, false);

  const stopped = harness(15);
  const stoppingRun = stopped.run();
  await eventually(() => Boolean(stopped.runtime.getState('app-session').turnId));
  assert.equal(await stopped.runtime.abort('app-session'), false);
  const stopError = stopped.runtime.getState('app-session').error;
  assert.match(stopError ?? '', /has not confirmed the stop/);
  stopped.event('turn/completed', { turn: { id: 'turn-1', status: 'completed' } }); await stoppingRun;
  assert.equal(stopped.runtime.getState('app-session').error, stopError);
  assert.notEqual(stopped.runtime.getState('app-session').phase, 'idle');
  assert.equal(await stopped.runtime.abort('app-session'), true);
  assert.equal(stopped.runtime.getState('app-session').error, undefined);
});

test('a native terminal settles the run before the start acknowledgement and ignores it afterwards', { timeout: 1_000 }, async () => {
  const h = harness();
  let acknowledge!: (value: AnyRecord) => void;
  h.handlers.set('turn/start', () => new Promise((resolve) => { acknowledge = resolve; }));
  const running = h.run();
  await eventually(() => Boolean(acknowledge));
  h.event('turn/started', { turn: { id: 'turn-1' } });
  h.finish('turn-1');
  await running; // not held for the longer acknowledgement budget
  assert.equal(h.runtime.getState('app-session').phase, 'idle');
  assert.equal(h.runtime.getState('app-session').error, undefined);

  let rejectStart!: (error: Error) => void;
  h.handlers.set('turn/start', () => new Promise((_resolve, reject) => { rejectStart = reject; }));
  const next = h.run('next');
  await eventually(() => Boolean(rejectStart));
  h.event('turn/started', { turn: { id: 'turn-2' } });
  await eventually(() => h.runtime.getState('app-session').phase === 'running');

  // The first turn's late ACK lands while the second turn is running.
  acknowledge({ turn: { id: 'turn-1' } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.runtime.getState('app-session').turnId, 'turn-2');
  assert.equal(h.runtime.getState('app-session').phase, 'running');
  assert.equal(h.runtime.getState('app-session').error, undefined);

  h.finish('turn-2'); await next;
  h.handlers.set('turn/start', async () => ({ turn: { id: 'turn-3' } }));
  const third = h.run('third');
  await eventually(() => h.runtime.getState('app-session').turnId === 'turn-3');
  // The second start's late rejection lands while the third turn is running.
  rejectStart(startTimeoutError());
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.runtime.getState('app-session').turnId, 'turn-3');
  assert.equal(h.runtime.getState('app-session').phase, 'running');
  assert.equal(h.runtime.getState('app-session').error, undefined);

  h.finish('turn-3'); await third;
  assert.equal(h.runtime.getState('app-session').phase, 'idle');
  assert.equal(h.runtime.getState('app-session').error, undefined);
});

test('a rejected turn/start lets Stop clean up without an uncertain state', async () => {
  const h = harness();
  let rejectStart: ((error: Error) => void) | undefined;
  h.handlers.set('turn/start', () => new Promise((_resolve, reject) => { rejectStart = reject; }));
  const running = h.run();
  await eventually(() => Boolean(rejectStart));
  const stopping = h.runtime.abort('app-session');
  rejectStart!(new AppError('Invalid turn input', { code: 'CODEX_APP_SERVER_REJECTED', statusCode: 400 }));
  await assert.rejects(running, /Invalid turn input/);
  assert.equal(await stopping, true);
  assert.equal(h.runtime.getState('app-session').phase, 'idle');
  assert.equal(h.calls.some((call) => call.method === 'thread/read'), false);
});

test('pausing a blocked goal persists paused, and exhausted budgets stay enforced after pause', async () => {
  const h = harness();
  await h.control({ action: 'goal', operation: 'set', objective: 'finish', tokenBudget: 20 });
  h.event('thread/goal/updated', { goal: { threadId: 'native-thread', objective: 'finish', status: 'blocked', tokenBudget: 20, tokensUsed: 20 } });
  await h.control({ action: 'goal', operation: 'pause' });
  assert.equal(h.calls.at(-2)?.method, 'thread/goal/set');
  h.event('thread/goal/updated', { goal: { threadId: 'native-thread', objective: 'finish', status: 'paused', tokenBudget: 20, tokensUsed: 20 } });
  await assert.rejects(h.control({ action: 'goal', operation: 'resume' }), /Increase the goal budget/);
});

test('process exit fails the turn once and leaves an explicit recoverable failure snapshot', async () => {
  const h = harness(); const running = h.run();
  await eventually(() => Boolean(h.runtime.getState('app-session').turnId));
  h.exit(new Error('native process exited'));
  await running;
  assert.equal(h.events.filter((event) => event.kind === 'complete').length, 1);
  assert.equal(h.runtime.getState('app-session').phase, 'failed');
  assert.equal(h.settings().queueHeld, true);
  assert.match(h.runtime.getState('app-session').error ?? '', /native process exited/);
});


test('Stop waits for an in-flight goal activation and cancels an older queued resume', async () => {
  const h = harness(500);
  let activate!: () => void;
  h.handlers.set('thread/goal/set', async (params) => {
    if (params.status === 'active') await new Promise<void>((resolve) => { activate = resolve; });
    return { goal: { threadId: 'native-thread', objective: 'goal', status: params.status, tokensUsed: 0, tokenBudget: null, timeUsedSeconds: 0 } };
  });
  const setting = h.control({ action: 'goal', operation: 'set', objective: 'goal' });
  await eventually(() => Boolean(activate));
  const resume = h.control({ action: 'goal', operation: 'resume' });
  const rejected = assert.rejects(resume, /cancelled by Stop/);
  let stopped = false;
  const stop = h.runtime.abort('app-session').then((result) => { stopped = result; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(stopped, false);
  activate();
  await Promise.all([setting, rejected, stop]);
  assert.equal(stopped, true);
  assert.equal(h.runtime.getState('app-session').goal?.status, 'paused');
  assert.equal(h.calls.filter((call) => call.method === 'thread/goal/set' && call.params.status === 'active').length, 1);
});

test('replacing an idle thread cleans the previous thread before resuming its fork', async () => {
  const h = harness();
  await h.control({ action: 'goal', operation: 'set', objective: 'first goal' });
  h.context.resolveProviderSessionId = () => 'fork-thread';
  h.handlers.set('thread/resume', async () => ({ thread: { id: 'fork-thread' } }));
  await h.control({ action: 'goal', operation: 'get' });
  const cleanup = h.calls.findIndex((call) => call.method === 'thread/backgroundTerminals/clean' && call.params.threadId === 'native-thread');
  const resume = h.calls.findIndex((call) => call.method === 'thread/resume');
  assert.ok(cleanup >= 0 && cleanup < resume);
  assert.equal(h.runtime.getState('app-session').goal?.status, 'paused');
});

test('setting and resuming a goal apply the current permissions before native activation', async () => {
  const h = harness();
  const first = h.run('first', { permissionMode: 'bypassPermissions' });
  await eventually(() => Boolean(h.runtime.getState('app-session').turnId));
  h.finish(); await first;
  await h.control({ action: 'mode', mode: 'plan' });
  await h.runtime.control('app-session', { action: 'goal', operation: 'set', objective: 'finish' }, { ...h.options, permissionMode: 'default' }, h.writer, h.context);
  let update = h.calls.filter((call) => call.method === 'thread/settings/update').at(-1)!.params;
  assert.equal(update.approvalPolicy, 'on-request');
  assert.equal(update.sandboxPolicy.type, 'workspaceWrite');
  assert.equal(update.sandboxPolicy.networkAccess, false);
  assert.deepEqual(update.sandboxPolicy.writableRoots, ['/tmp']);
  assert.equal(update.collaborationMode.mode, 'plan');
  await h.control({ action: 'mode', mode: 'default' });
  await h.runtime.control('app-session', { action: 'goal', operation: 'resume' }, { ...h.options, permissionMode: 'acceptEdits' }, h.writer, h.context);
  update = h.calls.filter((call) => call.method === 'thread/settings/update').at(-1)!.params;
  assert.equal(update.approvalPolicy, 'never');
  assert.equal(update.sandboxPolicy.type, 'workspaceWrite');
  assert.deepEqual(h.calls.slice(-2).map((call) => call.method), ['thread/settings/update', 'thread/goal/set']);
});

for (const resumed of [false, true]) {
  test(`Stop during thread/${resumed ? 'resume' : 'start'} cancels that submission and permits a later explicit send`, async () => {
    const h = harness();
    if (resumed) h.context.resolveProviderSessionId = () => 'native-thread';
    let acknowledge!: (result: AnyRecord) => void;
    h.handlers.set(resumed ? 'thread/resume' : 'thread/start', () => new Promise((resolve) => { acknowledge = resolve; }));
    const running = h.run();
    await eventually(() => Boolean(acknowledge));
    const stopping = h.runtime.abort('app-session');
    acknowledge({ thread: { id: 'native-thread' } });
    assert.equal(await stopping, true);
    await running;
    assert.equal(h.calls.filter((call) => call.method === 'turn/start').length, 0);
    assert.equal(h.runtime.getState('app-session').phase, 'idle');
    assert.equal(h.events.at(-1)?.aborted, true);
    const next = h.run('explicit new submission');
    await eventually(() => Boolean(h.runtime.getState('app-session').turnId));
    h.finish(); await next;
    assert.equal(h.calls.filter((call) => call.method === 'turn/start').length, 1);
  });
}

test('Stop before thread creation leaves no unusable cached session', async () => {
  const h = harness();
  let resolveModel!: (model: string) => void;
  h.context.resolveResumeModel = () => new Promise((resolve) => { resolveModel = resolve; });
  const running = h.run();
  await eventually(() => Boolean(resolveModel));
  const stopping = h.runtime.abort('app-session');
  resolveModel('test-model');
  assert.equal(await stopping, true); await running;
  assert.equal(h.calls.length, 0);
  h.context.resolveResumeModel = async () => 'test-model';
  const next = h.run('try again');
  await eventually(() => Boolean(h.runtime.getState('app-session').turnId));
  assert.equal(h.calls.find((call) => call.method === 'turn/start')?.params.threadId, 'native-thread');
  h.finish(); await next;
});

test('Stop during model resolution prevents a pending send after an existing turn', async () => {
  const h = harness(); const first = h.run();
  await eventually(() => Boolean(h.runtime.getState('app-session').turnId)); h.finish(); await first;
  let resolveModel!: (model: string) => void;
  h.context.resolveResumeModel = () => new Promise((resolve) => { resolveModel = resolve; });
  const running = h.run(); await eventually(() => Boolean(resolveModel));
  assert.equal(await h.runtime.abort('app-session'), true);
  resolveModel('test-model'); await running;
  assert.equal(h.calls.filter((call) => call.method === 'turn/start').length, 1);
  assert.equal(h.events.at(-1)?.aborted, true);
});

test('child request resolution and terminal events clear only that child’s interactions', async () => {
  const h = harness(); const running = h.run();
  await eventually(() => Boolean(h.runtime.getState('app-session').turnId));
  h.event('thread/started', { thread: { id: 'child', parentThreadId: 'native-thread' } });
  const question = (id: number, threadId: string) => h.request({ id, method: 'item/tool/requestUserInput', params: {
    threadId, turnId: 'turn-1', questions: [{ id: 'q', question: 'Choose' }],
  } });
  const parentAnswer = question(1, 'native-thread');
  const childAnswer = question(2, 'child');
  h.event('serverRequest/resolved', { threadId: 'unrelated', requestId: 2 });
  assert.equal(h.runtime.getState('app-session').questions.length, 2);
  h.event('serverRequest/resolved', { threadId: 'child', requestId: 2 });
  assert.deepEqual(await childAnswer, { answers: {} });
  assert.equal(h.runtime.getState('app-session').questions.length, 1);
  const approval = h.request({ id: 3, method: 'item/commandExecution/requestApproval', params: { threadId: 'child', turnId: 'turn-1' } });
  h.event('turn/completed', { threadId: 'child', turn: { id: 'turn-1', status: 'completed' } });
  assert.deepEqual(await approval, { decision: 'cancel' });
  assert.equal(h.runtime.permissions.listPending('app-session').length, 0);
  assert.equal(h.runtime.getState('app-session').turnId, 'turn-1');
  assert.equal(h.runtime.getState('app-session').questions.length, 1);
  assert.equal(h.events.filter((event) => event.kind === 'complete').length, 0);
  const lateQuestion = question(4, 'child');
  h.event('thread/closed', { threadId: 'child' });
  assert.deepEqual(await lateQuestion, { answers: {} });
  h.finish(); await running; await parentAnswer;
  assert.equal(h.runtime.getState('app-session').questions.length, 0);
  assert.equal(h.runtime.isBusy(), false);
});

test('a successful retry clears the prior failure before streaming the new turn', async () => {
  const h = harness(); const first = h.run();
  await eventually(() => Boolean(h.runtime.getState('app-session').turnId));
  h.event('turn/completed', { turn: { id: 'turn-1', status: 'failed', error: { message: 'Temporary failure' } } });
  await first;
  assert.equal(h.runtime.getState('app-session').error, 'Temporary failure');
  const next = h.run('retry');
  await eventually(() => h.runtime.getState('app-session').turnId === 'turn-2');
  assert.equal(h.runtime.getState('app-session').error, undefined);
  h.finish('turn-2'); await next;
  assert.equal(h.runtime.getState('app-session').error, undefined);
});

test('the Codex router holds automatic queues during turns, goal gaps and persisted pauses', async () => {
  const h = harness();
  const router = createCodexRuntimeRouter({ native: h.runtime, settings: h.settingsDb });
  assert.equal(router.isQueueBlocked!('app-session'), false);
  assert.equal(h.calls.length, 0);

  const running = h.run();
  await eventually(() => Boolean(h.runtime.getState('app-session').turnId));
  assert.equal(router.isQueueBlocked!('app-session'), true);
  h.finish();
  await running;
  assert.equal(router.isQueueBlocked!('app-session'), false);

  await h.control({ action: 'goal', operation: 'set', objective: 'continue across turns' });
  assert.equal(h.runtime.getState('app-session').turnId, null);
  assert.equal(router.isQueueBlocked!('app-session'), true);
  await h.control({ action: 'goal', operation: 'pause' });
  assert.equal(h.runtime.getState('app-session').phase, 'idle');
  assert.equal(router.isQueueBlocked!('app-session'), true);
  h.settingsDb.update('app-session', { queueHeld: false });
  assert.equal(router.isQueueBlocked!('app-session'), false);
});

test('process stop interrupts a running turn, holds its queue and stays stopped during history polling', async () => {
  const h = harness();
  let confirmStop!: () => void;
  let stops = 0;
  const router = createCodexRuntimeRouter({ native: h.runtime, settings: h.settingsDb, stop: async () => {
    stops++;
    await new Promise<void>((resolve) => { confirmStop = resolve; });
    h.exit(new AppError('Codex app-server was stopped.', { code: 'CODEX_APP_SERVER_STOPPED' }));
  } });
  const control = (action: Parameters<NonNullable<typeof router.control>>[1]) => router.control!('app-session', action, h.options, h.writer, h.context);
  const running = router.run('hello', h.options, h.writer, h.context);
  await eventually(() => Boolean(h.runtime.getState('app-session').turnId));
  const stopping = control({ action: 'stop-app-server' });
  const duplicate = control({ action: 'stop-app-server' });
  await assert.rejects(router.run('racing', h.options, h.writer, h.context), { code: 'CODEX_APP_SERVER_STOPPING' });
  assert.equal(stops, 1);
  confirmStop();
  const [state] = await Promise.all([stopping, duplicate, running]);
  assert.equal(state.phase, 'idle');
  assert.equal(state.turnId, null);
  assert.equal(state.error, undefined);
  assert.equal(state.queueHeld, true);
  assert.equal(h.events.filter((event) => event.kind === 'error').length, 0);
  assert.equal(h.events.find((event) => event.kind === 'complete')?.aborted, true);
  assert.equal(router.isQueueBlocked!('app-session'), true);
  const calls = h.calls.length;
  await control({ action: 'goal', operation: 'get' });
  assert.equal(h.calls.length, calls);

  const next = router.run('explicit continuation', h.options, h.writer, h.context);
  await eventually(() => h.runtime.getState('app-session').turnId === 'turn-2');
  assert.equal(h.calls.filter((call) => call.method === 'thread/resume').length, 1);
  h.finish('turn-2'); await next;
});

test('process stop holds idle native sessions too, preventing queued work from restarting the process', async () => {
  const h = harness();
  const running = h.run();
  await eventually(() => Boolean(h.runtime.getState('app-session').turnId));
  h.finish(); await running;
  h.exit(new AppError('Codex app-server was stopped.', { code: 'CODEX_APP_SERVER_STOPPED' }));
  assert.equal(h.settings().queueHeld, true);
  assert.equal(h.runtime.getState('app-session').phase, 'idle');
  assert.equal(h.runtime.getState('app-session').error, undefined);
});

test('a rejected compaction keeps a stopped app-server closed during history polling', async (t) => {
  const h = harness();
  t.after(() => h.runtime.close());
  const router = createCodexRuntimeRouter({ native: h.runtime, settings: h.settingsDb, stop: async () => {} });
  const control = (sessionId: string, action: Parameters<NonNullable<typeof router.control>>[1]) =>
    router.control!(sessionId, action, { ...h.options, sessionId }, h.writer, h.context);

  await control('app-session', { action: 'stop-app-server' });
  await assert.rejects(control('app-session', { action: 'compact' }), { code: 'CODEX_COMPACTION_NEEDS_SESSION' });
  h.context.resolveProviderSessionId = () => 'native-thread';
  await control('existing-session', { action: 'goal', operation: 'get' });
  assert.deepEqual(h.calls, []);
});

test('stopping app-server during a compaction route lookup cancels the pending resume', async (t) => {
  const h = harness();
  t.after(() => h.runtime.close());
  h.context.resolveProviderSessionId = () => 'native-thread';
  h.settingsDb.update('app-session', { modelSelection: { modelProvider: 'openai', model: 'test-model' } });
  let resolveRoute!: (route: AnyRecord) => void;
  h.handlers.set('thread/read', () => new Promise((resolve) => { resolveRoute = resolve; }));
  const router = createCodexRuntimeRouter({ native: h.runtime, settings: h.settingsDb, stop: async () => {} });
  const control = (action: Parameters<NonNullable<typeof router.control>>[1]) =>
    router.control!('app-session', action, h.options, h.writer, h.context);

  const compacting = assert.rejects(control({ action: 'compact' }), /cancelled by Stop/);
  await eventually(() => Boolean(resolveRoute));
  await control({ action: 'stop-app-server' });
  resolveRoute({ thread: { modelProvider: 'openai', model: 'test-model' } });
  await compacting;
  assert.deepEqual(h.calls.map(({ method }) => method), ['thread/read']);
});

test('process stop blocks other native queues through SIGTERM timeout without blocking SDK or other providers', async () => {
  const h = harness();
  h.settingsDb.update('other-codex', { queueHeld: false });
  h.settingsDb.update('sdk-session', { runtime: 'sdk' });
  let rejectStop!: (error: Error) => void;
  let signalPending = false;
  const router = createCodexRuntimeRouter({ native: h.runtime, settings: h.settingsDb,
    isCodexSession: (id) => id !== 'claude-session', isStopping: () => signalPending,
    stop: () => {
      assert.equal(h.settingsDb.get('other-codex').queueHeld, true, 'hold every native queue before signaling');
      signalPending = true;
      return new Promise<void>((_resolve, reject) => { rejectStop = reject; });
    },
  });
  const stopping = assert.rejects(router.control!('app-session', { action: 'stop-app-server' }, h.options, h.writer, h.context), /not exited/);
  assert.equal(router.isQueueBlocked!('other-codex'), true);
  assert.equal(router.isQueueBlocked!('sdk-session'), false);
  assert.equal(router.isQueueBlocked!('claude-session'), false);
  // Even an explicit queue resume cannot dispatch into a process still stopping.
  h.settingsDb.update('other-codex', { queueHeld: false });
  assert.equal(router.isQueueBlocked!('other-codex'), true);
  rejectStop(new Error('Codex has not exited'));
  await stopping;
  assert.equal(router.isQueueBlocked!('other-codex'), true);
  await assert.rejects(router.run('queued', { ...h.options, sessionId: 'other-codex' }, h.writer, h.context), { code: 'CODEX_APP_SERVER_STOPPING' });
  signalPending = false;
  assert.equal(router.isQueueBlocked!('other-codex'), false);
  assert.equal(router.isQueueBlocked!('app-session'), true);
  assert.equal(h.calls.length, 0);
});

test('process exit finishes an abort waiting for a child turn without sending cleanup or publishing stale state', async () => {
  const h = harness(1000);
  const running = h.run();
  await eventually(() => Boolean(h.runtime.getState('app-session').turnId));
  h.event('thread/started', { thread: { id: 'child', parentThreadId: 'native-thread' } });
  h.handlers.set('thread/read', async () => ({ thread: { ephemeral: true, turns: [{ id: 'child-turn', status: 'inProgress' }] } }));
  h.handlers.set('turn/interrupt', async ({ threadId }) => {
    if (threadId === 'native-thread') h.finish('turn-1', 'interrupted');
    return {};
  });
  const aborting = h.runtime.abort('app-session');
  await eventually(() => h.calls.some(({ method, params }) => method === 'turn/interrupt' && params.threadId === 'child'));
  h.exit(new AppError('Stopped', { code: 'CODEX_APP_SERVER_STOPPED' }));
  const callsAtExit = h.calls.length;
  const eventsAtExit = h.events.length;
  await running;
  assert.equal(await Promise.race([aborting, new Promise((resolve) => setTimeout(() => resolve('timed out'), 50))]), true);
  assert.equal(h.calls.length, callsAtExit);
  assert.equal(h.events.length, eventsAtExit);
  assert.equal(h.runtime.getState('app-session').phase, 'idle');
});

test('late abort setup completion cannot mutate a replacement session after process exit', async () => {
  const h = harness();
  let resolveModel!: (model: string) => void;
  h.context.resolveResumeModel = () => new Promise((resolve) => { resolveModel = resolve; });
  const running = h.run();
  await eventually(() => Boolean(resolveModel));
  const aborting = h.runtime.abort('app-session');
  h.exit(new AppError('Stopped', { code: 'CODEX_APP_SERVER_STOPPED' }));
  assert.equal(await aborting, true);
  h.context.resolveResumeModel = async () => 'test-model';
  const next = h.run('explicit continuation');
  await eventually(() => Boolean(h.runtime.getState('app-session').turnId));
  const calls = h.calls.length;
  resolveModel('test-model');
  await running;
  assert.equal(h.calls.length, calls);
  assert.equal(h.runtime.getState('app-session').phase, 'running');
  h.finish(); await next;
});

test('process exit prevents a pending resume lookup from reopening the native process', async () => {
  const h = harness();
  h.writer.setSessionId!('native-thread');
  let resolveModel!: (model: string) => void;
  h.context.resolveResumeModel = () => new Promise((resolve) => { resolveModel = resolve; });
  const restoring = assert.rejects(h.control({ action: 'goal', operation: 'get' }), { code: 'CODEX_APP_SERVER_SESSION_CLOSED' });
  await eventually(() => Boolean(resolveModel));
  h.exit(new AppError('Codex app-server was stopped.', { code: 'CODEX_APP_SERVER_STOPPED' }));
  resolveModel('test-model');
  await restoring;
  assert.equal(h.calls.length, 0);
  assert.equal(h.runtime.getState('app-session').phase, 'idle');
});

test('a stopped initialization cannot delete a replacement session started by a later send', async () => {
  const h = harness();
  h.writer.setSessionId!('native-thread');
  let resolveModel!: (model: string) => void;
  h.context.resolveResumeModel = () => new Promise((resolve) => { resolveModel = resolve; });
  const first = h.run('cancel this initialization');
  await eventually(() => Boolean(resolveModel));
  h.exit(new AppError('Codex app-server was stopped.', { code: 'CODEX_APP_SERVER_STOPPED' }));
  h.context.resolveResumeModel = async () => 'test-model';
  const next = h.run('explicit replacement');
  await eventually(() => Boolean(h.runtime.getState('app-session').turnId));
  resolveModel('test-model'); await first;
  assert.equal(h.runtime.getState('app-session').phase, 'running');
  assert.equal(h.events.find((event) => event.kind === 'complete')?.aborted, true);
  h.finish(); await next;
});

test('process stop cancels an unacknowledged turn without reporting it as a failed turn', async () => {
  const h = harness();
  let rejectStart!: (error: Error) => void;
  h.handlers.set('turn/start', () => new Promise((_resolve, reject) => { rejectStart = reject; }));
  const running = h.run();
  await eventually(() => Boolean(rejectStart));
  const error = new AppError('Codex app-server was stopped.', { code: 'CODEX_APP_SERVER_STOPPED' });
  h.exit(error);
  rejectStart(error);
  await running;
  assert.equal(h.events.filter((event) => event.kind === 'complete').length, 1);
  assert.equal(h.events.find((event) => event.kind === 'complete')?.aborted, true);
  assert.equal(h.events.filter((event) => event.kind === 'error').length, 0);
  assert.equal(h.runtime.getState('app-session').phase, 'idle');
});

test('stopping the process cancels a runtime handoff before it can resume a native thread', async (t) => {
  const h = harness();
  h.settingsDb.update('app-session', { runtime: 'sdk' });
  h.writer.setSessionId!('native-thread');
  let release!: () => void;
  t.mock.method(h.runtime, 'releaseSession', () => new Promise<void>((resolve) => { release = resolve; }));
  const router = createCodexRuntimeRouter({ native: h.runtime, settings: h.settingsDb, stop: async () => {} });
  const switching = assert.rejects(router.control!('app-session', { action: 'runtime', runtime: 'app-server' }, h.options, h.writer, h.context), /cancelled by stopping/);
  await eventually(() => Boolean(release));
  await router.control!('app-session', { action: 'stop-app-server' }, h.options, h.writer, h.context);
  release(); await switching;
  assert.equal(h.settings().runtime, 'sdk');
  assert.equal(h.calls.length, 0);
});

test('runtime handoff waits for thread closure, excludes racing sends and resumes after SDK use', async () => {
  const h = harness(); let sdkRuns = 0;
  const router = createCodexRuntimeRouter({ native: h.runtime, settings: h.settingsDb, sdk: { run: async () => { sdkRuns++; }, abort: () => true } });
  const control = (runtime: 'sdk' | 'app-server') => router.control!('app-session', { action: 'runtime', runtime }, h.options, h.writer, h.context);
  const run = () => router.run('hello', h.options, h.writer, h.context);
  const first = run(); await eventually(() => Boolean(h.runtime.getState('app-session').turnId)); h.finish(); await first;
  await h.control({ action: 'mode', mode: 'plan' });
  await h.control({ action: 'goal', operation: 'set', objective: 'resume after SDK' });
  await h.control({ action: 'mode', mode: 'default' });
  h.handlers.set('thread/unsubscribe', async () => ({ status: 'unsubscribed' }));
  const switching = control('sdk');
  await eventually(() => h.calls.some((call) => call.method === 'thread/unsubscribe'));
  assert.equal(h.settings().runtime, 'app-server');
  await assert.rejects(run(), /runtime change/);
  await assert.rejects(control('app-server'), /runtime change/);
  h.event('thread/closed'); await switching;
  assert.equal(h.settings().runtime, 'sdk');
  assert.equal(h.settings().queueHeld, false);
  await run(); assert.equal(sdkRuns, 1);
  h.handlers.set('thread/unsubscribe', async () => ({ status: 'notLoaded' }));
  await control('app-server');
  assert.equal(h.runtime.getState('app-session').goal?.objective, 'resume after SDK');
  assert.equal(h.events.at(-1)?.codexState.goal.status, 'paused');
  assert.equal(h.events.at(-1)?.codexState.runtime, 'app-server');
  const second = run(); await eventually(() => h.runtime.getState('app-session').turnId === 'turn-2');
  assert.equal(h.calls.filter((call) => call.method === 'thread/resume').length, 1);
  h.finish('turn-2'); await second;
});

test('an unconfirmed thread unload never commits the runtime switch', async () => {
  const h = harness(15);
  const router = createCodexRuntimeRouter({ native: h.runtime, settings: h.settingsDb });
  const running = h.run(); await eventually(() => Boolean(h.runtime.getState('app-session').turnId)); h.finish(); await running;
  h.handlers.set('thread/unsubscribe', async () => ({ status: 'unsubscribed' }));
  await assert.rejects(router.control!('app-session', { action: 'runtime', runtime: 'sdk' }, h.options, h.writer, h.context), /not confirmed/);
  assert.equal(h.settings().runtime, 'app-server');
  assert.equal(h.runtime.isBusy(), false);
  h.handlers.set('thread/unsubscribe', async () => ({ status: 'notLoaded' }));
  await router.control!('app-session', { action: 'runtime', runtime: 'sdk' }, h.options, h.writer, h.context);
  assert.equal(h.settings().runtime, 'sdk');
});

test('a native user item without clientId inherits the submitted send ID for started and completed', async () => {
  const h = harness();
  let acknowledge!: (value: AnyRecord) => void;
  h.handlers.set('turn/start', () => new Promise((resolve) => { acknowledge = resolve; }));
  const running = h.run('hello', { clientMessageId: 'composer-id' });
  await eventually(() => h.calls.some(({ method }) => method === 'turn/start'));

  // The notification arrives while turn/start is still awaiting its reply, so
  // correlation cannot depend on the response having been applied first.
  h.event('item/started', { turnId: 'turn-1', item: {
    type: 'userMessage', id: 'native-item', content: [{ type: 'text', text: 'hello' }],
  } });
  const started = h.events.filter((event) => event.kind === 'text' && event.role === 'user');
  assert.equal(started.length, 1);
  assert.equal(started[0].id, 'composer-id');
  assert.equal(started[0].clientMessageId, 'composer-id');

  acknowledge({ turn: { id: 'turn-1' } });
  await eventually(() => h.runtime.getState('app-session').turnId === 'turn-1');

  h.event('item/completed', { turnId: 'turn-1', item: {
    type: 'userMessage', id: 'native-item', content: [{ type: 'text', text: 'hello' }],
  } });
  const completed = h.events.filter((event) => event.kind === 'text' && event.role === 'user');
  assert.equal(completed.length, 2);
  for (const snapshot of completed) {
    assert.equal(snapshot.id, 'composer-id');
    assert.equal(snapshot.clientMessageId, 'composer-id');
  }

  h.finish();
  await running;
});

test('native echoes without clientId keep sequential identical submissions and their own IDs distinct', async () => {
  const h = harness();

  const first = h.run('ping', { clientMessageId: 'first-send' });
  await eventually(() => h.runtime.getState('app-session').turnId === 'turn-1');
  h.event('item/started', { turnId: 'turn-1', item: {
    type: 'userMessage', id: 'native-a', content: [{ type: 'text', text: 'ping' }],
  } });

  // A different native item repeating the words, still inside the same turn,
  // must not reuse the ID the first item already owns.
  h.event('item/started', { turnId: 'turn-1', item: {
    type: 'userMessage', id: 'native-a-lookalike', content: [{ type: 'text', text: 'ping' }],
  } });
  const afterLookalike = h.events.filter((event) => event.kind === 'text' && event.role === 'user');
  assert.equal(afterLookalike.at(-1)?.id, 'codex:turn-1:native-a-lookalike');
  assert.equal(afterLookalike.at(-1)?.clientMessageId, undefined);

  h.finish('turn-1');
  await first;

  const second = h.run('ping', { clientMessageId: 'second-send' });
  await eventually(() => h.runtime.getState('app-session').turnId === 'turn-2');
  h.event('item/started', { turnId: 'turn-2', item: {
    type: 'userMessage', id: 'native-b', content: [{ type: 'text', text: 'ping' }],
  } });
  h.finish('turn-2');
  await second;

  const userRows = h.events.filter((event) => event.kind === 'text' && event.role === 'user');
  const ids = userRows.map((event) => event.clientMessageId ?? event.id);
  assert.deepEqual(ids, ['first-send', 'codex:turn-1:native-a-lookalike', 'second-send']);
});

test('only a matching submitted input binds; foreign IDs, other content and autonomous turns do not', async () => {
  const h = harness();
  const running = h.run('ping', { clientMessageId: 'composer-id' });
  await eventually(() => h.runtime.getState('app-session').turnId === 'turn-1');

  h.event('item/started', { turnId: 'turn-1', item: {
    type: 'userMessage', id: 'unrelated', content: [{ type: 'text', text: 'something else' }],
  } });
  const unrelated = h.events.filter((event) => event.kind === 'text' && event.role === 'user').at(-1);
  assert.equal(unrelated?.id, 'codex:turn-1:unrelated');
  assert.equal(unrelated?.clientMessageId, undefined);

  // An explicit foreign ID stays authoritative even when the text matches.
  h.event('item/started', { turnId: 'turn-1', item: {
    type: 'userMessage', id: 'foreign', clientId: 'foreign-send', content: [{ type: 'text', text: 'ping' }],
  } });
  const foreign = h.events.filter((event) => event.kind === 'text' && event.role === 'user').at(-1);
  assert.equal(foreign?.id, 'foreign-send');
  assert.equal(foreign?.clientMessageId, 'foreign-send');

  // The first submitted input is still unclaimed, so its own echo binds once.
  h.event('item/started', { turnId: 'turn-1', item: {
    type: 'userMessage', id: 'actual', content: [{ type: 'text', text: 'ping' }],
  } });
  const actual = h.events.filter((event) => event.kind === 'text' && event.role === 'user').at(-1);
  assert.equal(actual?.clientMessageId, 'composer-id');

  h.finish('turn-1');
  await running;

  // An autonomous goal turn has no submitted record, so it never inherits one.
  h.event('turn/started', { turn: { id: 'goal-turn' } });
  h.event('item/started', { turnId: 'goal-turn', item: {
    type: 'userMessage', id: 'goal-item', content: [{ type: 'text', text: 'ping' }],
  } });
  const goal = h.events.filter((event) => event.kind === 'text' && event.role === 'user').at(-1);
  assert.equal(goal?.id, 'codex:goal-turn:goal-item');
  assert.equal(goal?.clientMessageId, undefined);
  h.finish('goal-turn');
});

test('correlation compares input semantics and tolerates metadata differences', async () => {
  const h = harness();
  const running = h.run('describe this', {
    clientMessageId: 'with-image',
    attachments: [
      { path: '/tmp/a.png', name: 'a.png', type: 'image/png' },
      { path: '/tmp/notes.txt', name: 'notes.txt', type: 'text/plain' },
    ],
  });
  await eventually(() => h.runtime.getState('app-session').turnId === 'turn-1');

  const submitted = h.calls.find(({ method }) => method === 'turn/start')!.params;
  h.event('item/started', { turnId: 'turn-1', item: {
    type: 'userMessage', id: 'native-with-image',
    content: (submitted.input as AnyRecord[]).map((part) => (
      part.type === 'text'
        ? { type: 'text', text: part.text, text_elements: [{ start: 0, end: 4 }] }
        : { type: 'localImage', path: part.path }
    )),
  } });

  const row = h.events.filter((event) => event.kind === 'text' && event.role === 'user').at(-1);
  assert.equal(row?.clientMessageId, 'with-image');
  assert.deepEqual((row?.images as AnyRecord[] | undefined)?.map((image) => image.path), ['/tmp/a.png']);
  h.finish();
  await running;
});

test('an explicit matching clientId claims the submission for its own item only', async () => {
  const h = harness();
  const running = h.run('ping', { clientMessageId: 'first-send' });
  await eventually(() => h.runtime.getState('app-session').turnId === 'turn-1');

  // The provider names the send itself and may normalize the displayed text.
  // A supplied matching clientId is stronger evidence than content, so that
  // item owns the submission and a later item repeating the words must not
  // inherit it as well.
  h.event('item/started', { turnId: 'turn-1', item: {
    type: 'userMessage', id: 'native-first', clientId: 'first-send',
    content: [{ type: 'text', text: 'ping (normalized display)' }],
  } });
  // Its completion snapshot omits clientId and inherits the ID from the item.
  h.event('item/completed', { turnId: 'turn-1', item: {
    type: 'userMessage', id: 'native-first',
    content: [{ type: 'text', text: 'ping (normalized display)' }],
  } });
  h.event('item/started', { turnId: 'turn-1', item: {
    type: 'userMessage', id: 'native-later', content: [{ type: 'text', text: 'ping' }],
  } });

  const userRows = h.events.filter((event) => event.kind === 'text' && event.role === 'user');
  assert.equal(userRows.length, 3);
  assert.deepEqual(
    userRows.map((row) => row.clientMessageId),
    ['first-send', 'first-send', undefined],
  );
  assert.equal(userRows[2].id, 'codex:turn-1:native-later');

  h.finish();
  await running;
});

test('context usage uses last request and accepts updates after completion', async () => {
  const h = harness();
  const running = h.run();
  await eventually(() => Boolean(h.runtime.getState('app-session').turnId));
  const tokenUsage = {
    total: { totalTokens: 900000, inputTokens: 800000, outputTokens: 100000 },
    last: { totalTokens: 32000, inputTokens: 30000, outputTokens: 2000 },
    modelContextWindow: 200000,
  };
  h.event('thread/tokenUsage/updated', { tokenUsage });
  assert.deepEqual(h.events.find((event) => event.text === 'token_budget')?.tokenBudget,
    { used: 32000, total: 200000, inputTokens: 30000, outputTokens: 2000 });
  h.finish();
  await running;
  h.event('thread/tokenUsage/updated', { tokenUsage: { ...tokenUsage, last: { ...tokenUsage.last, totalTokens: 14000 } } });
  assert.equal(h.events.filter((event) => event.text === 'token_budget').at(-1)?.tokenBudget.used, 14000);
});

test('a short native turn confirms the input from turn/started before turn/start acknowledges', async () => {
  const h = harness(200);
  let acknowledge: ((value: AnyRecord) => void) | null = null;
  h.handlers.set('turn/start', () => new Promise((resolve) => { acknowledge = resolve; }));
  let accepted = 0;
  const running = h.run('short turn', { onInputAccepted: () => { accepted += 1; } });
  await eventually(() => h.calls.some(({ method }) => method === 'turn/start'));

  // The whole turn arrives before the RPC acknowledgement does.
  h.event('turn/started', { turn: { id: 'turn-1' } });
  h.finish('turn-1');
  assert.equal(accepted, 1);
  h.event('turn/started', { turn: { id: 'turn-1' } });

  acknowledge!({ turn: { id: 'turn-1' } });
  await running;
  assert.equal(accepted, 1, 'the acknowledgement and a repeated notification must not confirm twice');
});

test('an explicit turn/start rejection never confirms the input', async () => {
  const h = harness(200);
  h.handlers.set('turn/start', async () => {
    throw new AppError('Codex rejected the turn.', { code: 'CODEX_APP_SERVER_REJECTED', statusCode: 409 });
  });
  let accepted = 0;
  await assert.rejects(h.run('rejected turn', { onInputAccepted: () => { accepted += 1; } }), /rejected the turn/);
  assert.equal(accepted, 0);
});

test('a tool-only native turn confirms without assistant text', async () => {
  const h = harness(200);
  let accepted = 0;
  const running = h.run('run a command', { onInputAccepted: () => { accepted += 1; } });
  await eventually(() => h.calls.some(({ method }) => method === 'turn/start'));
  h.event('turn/started', { turn: { id: 'turn-1' } });
  // The only real output is a tool call; no assistant prose ever arrives.
  h.event('item/completed', {
    turnId: 'turn-1',
    item: { type: 'command_execution', id: 'cmd-1', command: 'ls', status: 'completed', exit_code: 0 },
  });
  h.finish('turn-1');
  await running;
  assert.equal(accepted, 1);
});

test('the session-held options never keep a run callback, for a new and an existing session', async () => {
  const h = harness(200);
  const sessions = (h.runtime as unknown as { sessions: Map<string, AnyRecord> }).sessions;
  let firstAccepted = 0;
  const first = h.run('first turn', { onInputAccepted: () => { firstAccepted += 1; } });
  await eventually(() => h.calls.some(({ method }) => method === 'turn/start'));
  h.event('turn/started', { turn: { id: 'turn-1' } });
  h.finish('turn-1');
  await first;
  assert.equal(firstAccepted, 1);
  assert.equal('onInputAccepted' in sessions.get('app-session')!.options, false);

  let secondAccepted = 0;
  const second = h.run('second turn', { onInputAccepted: () => { secondAccepted += 1; } });
  await eventually(() => h.calls.filter(({ method }) => method === 'turn/start').length === 2);
  h.event('turn/started', { turn: { id: 'turn-2' } });
  h.finish('turn-2');
  await second;
  assert.equal(secondAccepted, 1);
  assert.equal('onInputAccepted' in sessions.get('app-session')!.options, false);
});

/** The command result snapshots the live runtime emitted, in order. */
function commandResults(events: AnyRecord[]): AnyRecord[] {
  return events.filter((event) => event.kind === 'tool_result' && event.toolId === 'cmd-1');
}

test('a thousand command deltas coalesce and an oversized final snapshot stays bounded', async (t) => {
  const h = harness(500);
  t.after(() => h.runtime.close());
  const running = h.run('run a noisy command');
  await eventually(() => h.runtime.getState('app-session').turnId === 'turn-1');
  h.event('item/started', { turnId: 'turn-1', item: {
    type: 'commandExecution', id: 'cmd-1', command: 'yes', status: 'inProgress',
  } });

  let expected = '';
  for (let index = 0; index < 1000; index++) {
    const delta = `chunk-${String(index).padStart(4, '0')};`;
    expected += delta;
    h.event('item/commandExecution/outputDelta', { turnId: 'turn-1', itemId: 'cmd-1', delta });
  }
  await new Promise((resolve) => setTimeout(resolve, 80));

  const coalesced = commandResults(h.events);
  assert.ok(coalesced.length >= 1 && coalesced.length <= 4, `expected coalesced snapshots, got ${coalesced.length}`);
  const liveBytes = coalesced.reduce((total, event) => total + JSON.stringify(event).length, 0);
  assert.ok(liveBytes <= 256 * 1024, `live command snapshots used ${liveBytes} bytes`);
  assert.equal(coalesced.at(-1)?.content, expected, 'normal output below the cap is unchanged');

  const huge = expected + 'x'.repeat(CODEX_LIVE_COMMAND_OUTPUT_LIMIT * 2);
  h.event('item/completed', { turnId: 'turn-1', item: {
    type: 'commandExecution', id: 'cmd-1', command: 'yes', aggregatedOutput: huge, status: 'completed', exitCode: 0,
  } });
  const final = commandResults(h.events).at(-1)!;
  assert.equal(
    final.content,
    expected + 'x'.repeat(CODEX_LIVE_COMMAND_OUTPUT_LIMIT - expected.length) + CODEX_COMMAND_OUTPUT_OMISSION_MARKER,
  );
  assert.ok(String(final.content).length <= CODEX_LIVE_COMMAND_OUTPUT_LIMIT + CODEX_COMMAND_OUTPUT_OMISSION_MARKER.length);

  h.finish('turn-1');
  await running;
  assert.equal(h.events.at(-1)?.kind, 'complete');
});

test('small command output is emitted exactly without an omission marker', async (t) => {
  const h = harness(500);
  t.after(() => h.runtime.close());
  const running = h.run('run a small command');
  await eventually(() => h.runtime.getState('app-session').turnId === 'turn-1');
  h.event('item/started', { turnId: 'turn-1', item: {
    type: 'commandExecution', id: 'cmd-1', command: 'printf abc', status: 'inProgress',
  } });
  for (const delta of ['a', 'b', 'c']) {
    h.event('item/commandExecution/outputDelta', { turnId: 'turn-1', itemId: 'cmd-1', delta });
  }
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(commandResults(h.events).at(-1)?.content, 'abc');

  h.event('item/completed', { turnId: 'turn-1', item: {
    type: 'commandExecution', id: 'cmd-1', command: 'printf abc', aggregatedOutput: 'abc', status: 'completed', exitCode: 0,
  } });
  const final = commandResults(h.events).at(-1)!;
  assert.equal(final.content, 'abc');
  assert.equal(String(final.content).includes(CODEX_COMMAND_OUTPUT_OMISSION_MARKER), false);

  h.finish('turn-1');
  await running;
});

test('one oversized delta is shortened without retaining or emitting the full chunk', async (t) => {
  const h = harness(500);
  t.after(() => h.runtime.close());
  const running = h.run('run one huge chunk');
  await eventually(() => h.runtime.getState('app-session').turnId === 'turn-1');
  h.event('item/started', { turnId: 'turn-1', item: {
    type: 'commandExecution', id: 'cmd-1', command: 'yes', status: 'inProgress',
  } });
  h.event('item/commandExecution/outputDelta', {
    turnId: 'turn-1', itemId: 'cmd-1', delta: 'z'.repeat(CODEX_LIVE_COMMAND_OUTPUT_LIMIT * 2),
  });
  await new Promise((resolve) => setTimeout(resolve, 80));

  const snapshot = commandResults(h.events).at(-1)!;
  assert.equal(
    snapshot.content,
    'z'.repeat(CODEX_LIVE_COMMAND_OUTPUT_LIMIT) + CODEX_COMMAND_OUTPUT_OMISSION_MARKER,
  );
  assert.ok(JSON.stringify(snapshot).length <= CODEX_LIVE_COMMAND_OUTPUT_LIMIT + CODEX_COMMAND_OUTPUT_OMISSION_MARKER.length + 512);

  h.finish('turn-1');
  await running;
});

test('a late command completion supersedes its pending snapshot and stays final', async (t) => {
  const h = harness(500);
  t.after(() => h.runtime.close());
  const running = h.run('run a command');
  await eventually(() => h.runtime.getState('app-session').turnId === 'turn-1');
  h.event('item/started', { turnId: 'turn-1', item: {
    type: 'commandExecution', id: 'cmd-1', command: 'printf partial-final', status: 'inProgress',
  } });
  h.event('item/commandExecution/outputDelta', { turnId: 'turn-1', itemId: 'cmd-1', delta: 'par' });
  h.event('item/commandExecution/outputDelta', { turnId: 'turn-1', itemId: 'cmd-1', delta: 'tial' });
  h.event('item/completed', { turnId: 'turn-1', item: {
    type: 'commandExecution', id: 'cmd-1', command: 'printf partial-final', aggregatedOutput: 'partial-final',
    status: 'completed', exitCode: 0,
  } });
  const emittedAtCompletion = commandResults(h.events).length;
  assert.equal(commandResults(h.events).at(-1)?.content, 'partial-final');

  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(commandResults(h.events).length, emittedAtCompletion, 'the cleared timer emits no late snapshot');
  assert.equal(commandResults(h.events).at(-1)?.content, 'partial-final');

  h.finish('turn-1');
  await running;
  assert.equal(h.events.at(-1)?.kind, 'complete');
});

test('completing short commands does not flush another command\'s coalesced output early', async (t) => {
  const h = harness(500);
  t.after(() => h.runtime.close());
  const running = h.run('run many short commands');
  await eventually(() => h.runtime.getState('app-session').turnId === 'turn-1');
  h.event('item/started', { turnId: 'turn-1', item: {
    type: 'commandExecution', id: 'cmd-long', command: 'long', status: 'inProgress',
  } });
  h.event('item/commandExecution/outputDelta', { turnId: 'turn-1', itemId: 'cmd-long', delta: 'long-output' });

  // Many short commands complete inside one tick. None of them may drain the
  // long command's pending snapshot; only the 50 ms timer should emit it.
  for (let index = 0; index < 50; index++) {
    const id = `cmd-${index}`;
    const output = `short-${index}`;
    h.event('item/started', { turnId: 'turn-1', item: {
      type: 'commandExecution', id, command: 'true', status: 'inProgress',
    } });
    h.event('item/commandExecution/outputDelta', { turnId: 'turn-1', itemId: id, delta: output });
    h.event('item/completed', { turnId: 'turn-1', item: {
      type: 'commandExecution', id, command: 'true', aggregatedOutput: output, status: 'completed', exitCode: 0,
    } });
  }

  await new Promise((resolve) => setTimeout(resolve, 80));
  const longSnapshots = h.events.filter((event) => event.kind === 'tool_result' && event.toolId === 'cmd-long');
  assert.equal(longSnapshots.length, 1, 'only the coalescing timer emits the long command');
  assert.equal(longSnapshots[0]?.content, 'long-output');

  h.finish('turn-1');
  await running;
});

test('interruption flushes pending command output before the terminal frame', async (t) => {
  const h = harness(500);
  t.after(() => h.runtime.close());
  const running = h.run('run until interrupted');
  await eventually(() => h.runtime.getState('app-session').turnId === 'turn-1');
  h.event('item/started', { turnId: 'turn-1', item: {
    type: 'commandExecution', id: 'cmd-1', command: 'sleep 60', status: 'inProgress',
  } });
  for (const delta of ['still ', 'running']) {
    h.event('item/commandExecution/outputDelta', { turnId: 'turn-1', itemId: 'cmd-1', delta });
  }

  h.finish('turn-1', 'interrupted');
  await running;
  const lastResult = commandResults(h.events).at(-1);
  assert.equal(lastResult?.content, 'still running');
  const terminal = h.events.at(-1)!;
  assert.equal(terminal.kind, 'complete');
  assert.equal(terminal.aborted, true);

  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(h.events.at(-1)?.kind, 'complete', 'no command snapshot arrives after the terminal frame');
});
