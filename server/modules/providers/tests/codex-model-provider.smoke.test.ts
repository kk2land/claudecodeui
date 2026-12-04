import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, initializeDatabase, sessionRuntimeDb, sessionsDb } from '@/modules/database/index.js';
import { codexAppServer } from '@/modules/providers/list/codex/codex-app-server.client.js';
import { CodexAppServerRuntime } from '@/modules/providers/list/codex/codex-app-server.runtime.js';
import { codexAppServerTransport, CodexAppServerTransport } from '@/modules/providers/list/codex/codex-app-server.transport.js';
import { CodexModelProviderService, codexModelProviderService } from '@/modules/providers/list/codex/codex-model-provider.service.js';
import { sessionsService } from '@/modules/providers/services/sessions.service.js';
import type { AnyRecord, ProviderRuntimeContext, SessionRuntimeSettings } from '@/shared/index.js';

// The native app-server runs the pinned compatible CLI (`@openai/codex-app-server-compat`),
// not the root package whose model catalog and SDK runs stay on the main-branch release.
const compatTransportIdentity = new CodexAppServerTransport().status;
const APP_SERVER_COMPAT_LAUNCHER = compatTransportIdentity.launcherPath ?? '';
// The pinned app-server catalog decides which slugs a thread may run; `gpt-5.4`
// was removed from it, so every isolated config and expectation below uses one
// slug both the package-pinned and a developer-supplied compat CLI still ship.
const CODEX_TEST_MODEL = 'gpt-5.6-sol';

/** Reproduces first-send admission using the installed CLI and isolated local endpoints. */
test('a new magpie conversation sends and resumes independently of the OpenAI default', { timeout: 30_000 }, async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'codex-magpie-session-'));
  const requests: string[] = [];
  const server = createServer(async (request, response) => {
    if (request.url?.endsWith('/models')) {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      // A gateway-only id is absent from Codex's native catalog; the switch must
      // still offer and keep it exactly as configured.
      response.end(JSON.stringify({ data: [{ id: CODEX_TEST_MODEL }, { id: 'magpie-gateway-only' }] }));
      return;
    }
    // A default OpenAI thread may warm up a WebSocket on creation. No OpenAI
    // turn is submitted here; only custom-provider inference is served locally.
    if (request.method !== 'POST') {
      response.writeHead(404, { 'Content-Length': '0' });
      response.end();
      return;
    }
    for await (const _chunk of request) { /* Drain the request before responding. */ }
    requests.push(request.url!);
    const id = `response-${requests.length}`;
    const item = { id: `message-${requests.length}`, type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] };
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const emit = (type: string, data: AnyRecord) => response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    emit('response.created', { response: { id } });
    emit('response.output_item.added', { output_index: 0, item });
    emit('response.output_item.done', { output_index: 0, item });
    emit('response.completed', { response: { id, status: 'completed', output: [item], usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } } });
    response.end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  const config = `model="${CODEX_TEST_MODEL}"\nweb_search="disabled"\nopenai_base_url="http://127.0.0.1:${address.port}/openai"\n`
    + `[model_providers.magpie]\nname="Magpie"\nbase_url="http://127.0.0.1:${address.port}/magpie"\nwire_api="responses"\nrequires_openai_auth=false\n`;
  await writeFile(path.join(root, 'config.toml'), config);
  const transports: CodexAppServerTransport[] = [];
  // CI normally uses the package-pinned compat CLI. An explicit test-only binary
  // lets a developer validate that same release without replacing the local
  // launcher a proxy deployment owns.
  const binary = process.env.CLOUDCLI_CODEX_TEST_BINARY;
  const createTransport = () => {
    const transport = new CodexAppServerTransport({
      spawn: () => spawn(binary || process.execPath, [...(binary ? [] : [APP_SERVER_COMPAT_LAUNCHER]), 'app-server',
        '-c', 'thread_unload_delay_secs=0', '-c', 'features.goals=false'], {
        cwd: root, stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, CODEX_HOME: root, OPENAI_API_KEY: 'local-test-only' },
      }), timeoutMs: 10_000,
    });
    transports.push(transport);
    return transport;
  };
  const saved = new Map<string, SessionRuntimeSettings>();
  const settings = {
    get: (id: string): SessionRuntimeSettings => saved.get(id) ?? { runtime: 'app-server', mode: 'default', queueHeld: false },
    update: (id: string, patch: Partial<SessionRuntimeSettings>) => { saved.set(id, { ...settings.get(id), ...patch }); return settings.get(id); },
  };
  // The service reads the same isolated app-server the runtime uses, never the
  // machine's real Codex home or the production singleton.
  const initialTransport = createTransport();
  const modelProviders = new CodexModelProviderService(initialTransport);
  const createRuntime = (transport: CodexAppServerTransport) => new CodexAppServerRuntime(transport, settings, 10_000,
    () => {}, async () => [], 30_000, { modelProviders });
  const bindings = new Map<string, string>();
  const context: ProviderRuntimeContext = {
    resolveProviderSessionId: (id) => bindings.get(id ?? '') ?? null,
    resolveResumeModel: async () => CODEX_TEST_MODEL, getProviderModels: async () => ({ DEFAULT: CODEX_TEST_MODEL, OPTIONS: [] }),
    normalizeMessage: () => [], isProviderInstalled: async () => true,
  };
  const failures: AnyRecord[] = [];
  const writer = (id: string) => ({ send: (message: unknown) => {
    const event = message as AnyRecord;
    if (event.kind === 'error' || event.kind === 'complete' && event.exitCode !== 0) failures.push(event);
  }, setSessionId: (threadId: string) => { bindings.set(id, threadId); } });
  const options = (id: string) => ({ sessionId: id, cwd: root, model: CODEX_TEST_MODEL, permissionMode: 'default' });
  const originalGoals = process.env.CLOUDCLI_CODEX_GOAL_ENABLED;
  process.env.CLOUDCLI_CODEX_GOAL_ENABLED = 'false';
  let runtime = createRuntime(initialTransport);
  t.after(async () => {
    await Promise.all(transports.map((transport) => transport.close()));
    await runtime.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (originalGoals === undefined) delete process.env.CLOUDCLI_CODEX_GOAL_ENABLED; else process.env.CLOUDCLI_CODEX_GOAL_ENABLED = originalGoals;
    await rm(root, { recursive: true, force: true });
  });

  await runtime.control('magpie', { action: 'model-provider', modelProvider: 'magpie', model: 'magpie-gateway-only' }, options('magpie'), writer('magpie'), context);
  assert.equal(runtime.getState('magpie').modelSelection?.model, 'magpie-gateway-only');
  await runtime.control('magpie', { action: 'model-provider', modelProvider: 'magpie', model: CODEX_TEST_MODEL }, options('magpie'), writer('magpie'), context);
  await runtime.run('first-magpie-message', options('magpie'), writer('magpie'), context);
  const magpieThread = bindings.get('magpie');
  // Load a native default-provider conversation without using paid inference.
  const defaultThread = await transports[0].request('thread/start', { modelProvider: (await modelProviders.list()).defaultProvider,
    model: CODEX_TEST_MODEL, cwd: root, historyMode: 'legacy' });
  await runtime.run('second-magpie-message', options('magpie'), writer('magpie'), context);
  assert.deepEqual(failures, [], 'magpie turns must succeed while the default service remains loaded');
  assert.deepEqual(requests, ['/magpie/responses', '/magpie/responses']);
  assert.equal(runtime.getState('magpie').activeModelSelection?.modelProvider, 'magpie');
  assert.equal(defaultThread.modelProvider, 'openai');
  assert.equal(runtime.getState('magpie').diagnostics?.pid, transports[0].status.pid,
    'both configured services share one host process');

  // Discard both process and routing state; persisted conversation settings and
  // native history must still select their services after a backend restart.
  await transports[0].close();
  await runtime.close();
  runtime = createRuntime(createTransport());
  await runtime.run('magpie-after-restart', options('magpie'), writer('magpie'), context);
  assert.equal(bindings.get('magpie'), magpieThread);
  assert.deepEqual(failures, []);
  assert.deepEqual(requests.slice(2), ['/magpie/responses']);
  assert.equal(await readFile(path.join(root, 'config.toml'), 'utf8'), config);
  // The directory is read through the restarted transport: closing the first
  // router discarded the service bound to it, exactly like a backend restart.
  assert.equal((await new CodexModelProviderService(transports.at(-1)!).list()).defaultProvider, 'openai');
});


/** Uses an isolated Codex home and two local Responses endpoints; no credentials or paid inference. */
test('pinned Codex preserves model services across switching, forking, and independent session resumes', { timeout: 30_000 }, async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'codex-model-provider-smoke-'));
  const requests: Array<{ url: string; body: AnyRecord }> = [];
  let finishFirst: (() => void) | undefined;
  const server = createServer(async (request, response) => {
    if (request.url?.endsWith('/models')) {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ data: [{ id: CODEX_TEST_MODEL }] }));
      return;
    }
    let raw = ''; for await (const chunk of request) raw += chunk;
    const body = JSON.parse(raw);
    requests.push({ url: request.url!, body });
    const number = requests.length;
    const finish = () => {
      const id = `response-${number}`;
      const item = { id: `message-${number}`, type: 'message', role: 'assistant', content: [{ type: 'output_text', text: `answer-${number}` }] };
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const emit = (type: string, data: AnyRecord) => response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
      emit('response.created', { response: { id } });
      emit('response.output_item.added', { output_index: 0, item });
      emit('response.output_item.done', { output_index: 0, item });
      emit('response.completed', { response: { id, status: 'completed', output: [item], usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } } });
      response.end();
    };
    if (number === 1) finishFirst = finish; else finish();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  await writeFile(path.join(root, 'config.toml'), `model="${CODEX_TEST_MODEL}"\nmodel_provider="alpha"\nweb_search="disabled"\n`
    + ['alpha', 'beta'].map((id) => `[model_providers.${id}]\nname="${id}"\nbase_url="http://127.0.0.1:${address.port}/${id}"\nwire_api="responses"\nrequires_openai_auth=false\n`).join(''));
  // CI normally uses the package-pinned CLI. An explicit test-only binary lets
  // a developer validate that same release without replacing a local launcher.
  const binary = process.env.CLOUDCLI_CODEX_TEST_BINARY;
  const transport = new CodexAppServerTransport({ spawn: () => spawn(binary || process.execPath,
    [...(binary ? [] : [APP_SERVER_COMPAT_LAUNCHER]), 'app-server', '-c', 'thread_unload_delay_secs=0', '-c', 'features.goals=false'],
    { cwd: root, stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, CODEX_HOME: root } }), timeoutMs: 10_000 });
  const previousDatabasePath = process.env.DATABASE_PATH;
  closeConnection();
  process.env.DATABASE_PATH = path.join(root, 'cloudcli.db');
  await initializeDatabase();
  for (const id of ['one', 'two']) {
    sessionsDb.createAppSession(id, 'codex', root);
    sessionRuntimeDb.update(id, { runtime: 'app-server' });
  }
  // The production fork client shares this same isolated native process.
  const bridgeCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
  t.mock.method(codexAppServerTransport, 'request', (method: string, params: unknown) => {
    bridgeCalls.push({ method, params: params as Record<string, unknown> });
    return transport.request(method, params);
  });
  // The fork client waits for `thread/closed` on this transport; forward the
  // isolated process's notifications so that confirmation is observed here too.
  t.mock.method(codexAppServerTransport, 'onNotification', (listener: Parameters<typeof transport.onNotification>[0]) => transport.onNotification(listener));
  const modelProviders = new CodexModelProviderService(transport);
  // The fork adapter validates its target against this same isolated config.
  t.mock.method(codexModelProviderService, 'models', (modelProvider: string, source?: 'gateway') => modelProviders.models(modelProvider, source));
  const runtime = new CodexAppServerRuntime(transport, sessionRuntimeDb, 10_000, () => {}, async () => [], 30_000,
    { modelProviders });
  const bindings = new Map<string, string>();
  const context: ProviderRuntimeContext = {
    resolveProviderSessionId: (id) => bindings.get(id ?? '') ?? null,
    resolveResumeModel: async () => CODEX_TEST_MODEL, getProviderModels: async () => ({ DEFAULT: CODEX_TEST_MODEL, OPTIONS: [] }),
    normalizeMessage: () => [], isProviderInstalled: async () => true,
  };
  const writer = (id: string) => ({ send: () => {}, setSessionId: (threadId: string) => {
    bindings.set(id, threadId);
    sessionsDb.assignProviderSessionId(id, threadId);
  } });
  const options = (id: string) => ({ sessionId: id, cwd: root, model: CODEX_TEST_MODEL, effort: 'high', permissionMode: 'default' });
  const originalGoals = process.env.CLOUDCLI_CODEX_GOAL_ENABLED;
  process.env.CLOUDCLI_CODEX_GOAL_ENABLED = 'false';
  try {
    const first = runtime.run('remember-first-input', options('one'), writer('one'), context);
    const deadline = Date.now() + 10_000;
    while (!finishFirst) { assert.ok(Date.now() < deadline, 'first model request'); await new Promise((resolve) => setTimeout(resolve, 10)); }
    const originalThread = bindings.get('one');
    await assert.rejects(runtime.control('one', { action: 'model-provider', modelProvider: 'beta', model: CODEX_TEST_MODEL }, options('one'), writer('one'), context), { code: 'CODEX_MODEL_PROVIDER_BUSY' });
    assert.equal(runtime.getState('one').activeModelSelection?.modelProvider, 'alpha');
    await runtime.run('other-session-input', options('two'), writer('two'), context);
    const completeFirst = finishFirst;
    finishFirst = undefined;
    completeFirst(); await first;
    // Moving an existing thread to another service is a branch decision:
    // Codex cannot change a loaded thread's provider on resume, so the switch
    // is refused instead of silently re-pointing the source thread.
    await assert.rejects(runtime.control('one', { action: 'model-provider', modelProvider: 'beta', model: CODEX_TEST_MODEL }, options('one'), writer('one'), context), { code: 'CODEX_MODEL_PROVIDER_FORK_REQUIRED' });
    assert.equal(runtime.getState('one').modelSelection, undefined);
    // With no switch persisted, the same thread keeps taking its own service's
    // turns exactly as before.
    await runtime.run('next-input', { ...options('one'), model: 'stale-queued-model' }, writer('one'), context);
    assert.equal(bindings.get('one'), originalThread);
    assert.equal(runtime.getState('one').activeModelSelection?.modelProvider, 'alpha');
    assert.equal(runtime.getState('one').diagnostics?.cliVersion, transport.status.cliVersion);
    assert.equal(runtime.getState('two').activeModelSelection?.modelProvider, 'alpha');
    await runtime.run('other-session-again', options('two'), writer('two'), context);
    assert.deepEqual(requests.map((request) => request.url), ['/alpha/responses', '/alpha/responses', '/alpha/responses', '/alpha/responses']);
    assert.ok(JSON.stringify(requests[2].body.input).includes('remember-first-input'));
    assert.ok(JSON.stringify(requests[2].body.input).includes('next-input'));
    assert.equal(requests[2].body.model, CODEX_TEST_MODEL);
    assert.deepEqual(requests.map((request) => request.body.reasoning?.effort), ['high', 'high', 'high', 'high']);
    assert.equal(JSON.stringify(requests[2].body.input).includes('other-session-input'), false);

    const source = await transport.request<{ thread: { path: string } }>('thread/read', { threadId: originalThread });
    sessionsDb.repointSessionToProviderSession('one', { providerSessionId: originalThread!, jsonlPath: source.thread.path });
    // The explicit target is what the user asked for; the source's own
    // settings must not change when the branch is created.
    const fork = await sessionsService.forkSessionById('one', { codexModelSelection: { modelProvider: 'beta', model: CODEX_TEST_MODEL } });
    const childThread = sessionsDb.getSessionById(fork.sessionId)!.provider_session_id!;
    assert.notEqual(childThread, originalThread);
    bindings.set(fork.sessionId, childThread);
    assert.deepEqual(sessionRuntimeDb.get(fork.sessionId).modelSelection, { modelProvider: 'beta', model: CODEX_TEST_MODEL });
    assert.equal(sessionRuntimeDb.get('one').modelSelection, undefined);

    await runtime.run('fork-only-input', options(fork.sessionId), writer(fork.sessionId), context);
    assert.equal(runtime.getState(fork.sessionId).activeModelSelection?.modelProvider, 'beta');
    assert.equal(requests[4].url, '/beta/responses');
    assert.equal(requests[4].body.model, CODEX_TEST_MODEL);
    // The branch carries every completed turn of its source (including the
    // most recent one), not the other session's turn.
    for (const prompt of ['remember-first-input', 'next-input', 'fork-only-input']) {
      assert.ok(JSON.stringify(requests[4].body.input).includes(prompt), prompt);
    }
    assert.equal(JSON.stringify(requests[4].body.input).includes('other-session-input'), false);
    await runtime.run('source-after-fork', options('one'), writer('one'), context);
    assert.equal(bindings.get('one'), originalThread);
    assert.equal(requests[5].url, '/alpha/responses');
    // The source keeps its own two turns and never sees the branch-only one.
    for (const prompt of ['remember-first-input', 'next-input']) {
      assert.ok(JSON.stringify(requests[5].body.input).includes(prompt), prompt);
    }
    assert.equal(JSON.stringify(requests[5].body.input).includes('fork-only-input'), false);

    // Saving the global default affects only threads created afterwards: the
    // already-loaded alpha session stays on alpha and the process is not restarted.
    const processId = transport.status.pid;
    assert.ok(processId);
    const saved = await modelProviders.setDefault('beta');
    assert.equal(saved.defaultProvider, 'beta');
    await runtime.run('existing-session-keeps-alpha', options('two'), writer('two'), context);
    assert.equal(requests[6].url, '/alpha/responses');
    sessionsDb.createAppSession('three', 'codex', root);
    sessionRuntimeDb.update('three', { runtime: 'app-server' });
    await runtime.run('new-session-uses-saved-default', options('three'), writer('three'), context);
    assert.equal(requests[7].url, '/beta/responses');
    assert.equal(transport.status.pid, processId);
    assert.equal(bindings.get('one'), originalThread);

    // Retention's real list/delete RPCs stay provider-agnostic on the same host.
    assert.equal(transport.status.pid, processId);
    const listed = await codexAppServer.listThreads(false);
    assert.ok(listed.threads.some((thread) => thread.id === originalThread), 'alpha thread is listed');
    assert.ok(listed.threads.some((thread) => thread.id === childThread), 'beta thread is listed');
    const listCall = bridgeCalls.filter((call) => call.method === 'thread/list').at(-1)!;
    assert.deepEqual(listCall.params.modelProviders, []);
    await transport.request('thread/unsubscribe', { threadId: childThread });
    await codexAppServer.deleteThread(childThread);
    const deleteCall = bridgeCalls.filter((call) => call.method === 'thread/delete').at(-1)!;
    assert.deepEqual(deleteCall.params, { threadId: childThread });
    const afterDelete = await codexAppServer.listThreads(false);
    assert.equal(afterDelete.threads.some((thread) => thread.id === childThread), false);
    assert.equal(transport.status.pid, processId);
  } finally {
    finishFirst?.();
    await transport.close(); await runtime.close();
    server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve()));
    if (originalGoals === undefined) delete process.env.CLOUDCLI_CODEX_GOAL_ENABLED; else process.env.CLOUDCLI_CODEX_GOAL_ENABLED = originalGoals;
    closeConnection();
    if (previousDatabasePath === undefined) delete process.env.DATABASE_PATH; else process.env.DATABASE_PATH = previousDatabasePath;
    await rm(root, { recursive: true, force: true });
  }
});
