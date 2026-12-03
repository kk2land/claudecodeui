import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import express from 'express';

import { providerSkillsService } from '@/modules/providers/index.js';
import { AppError } from '@/shared/index.js';
import type {
  WorkerIpcTransport,
  WorkerNotification,
  WorkerOwner,
} from '@/shared/index.js';

import { createWorkerHostService } from '../worker-host.service.js';
import { WorkerIpcClient } from '../worker-ipc.client.js';
import { createWorkerMcpRouter } from '../worker-mcp.routes.js';

const repositoryRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../..',
);
const pluginRoot = path.join(repositoryRoot, 'plugins/worker');
const builtEntry = path.join(pluginRoot, 'dist/server.mjs');

/** Rebuilds the bundled Worker entry when its sources are newer than the output. */
function ensureBuiltEntry(): void {
  const sources = [
    'server/entry.ts',
    'server/service.ts',
    'server/mcp.ts',
    'server/store.ts',
    'server/native.ts',
    'server/guardian.ts',
    'server/worktree.ts',
    'server/logs.ts',
    'server/agy-quota.ts',
    'shared/contracts.ts',
  ];
  const newest = Math.max(
    ...sources.map((source) => fs.statSync(path.join(pluginRoot, source)).mtimeMs),
  );
  const built = fs.existsSync(builtEntry) ? fs.statSync(builtEntry).mtimeMs : 0;
  if (built >= newest) return;
  const result = spawnSync(process.execPath, ['scripts/build-builtin-plugins.mjs'], {
    cwd: repositoryRoot,
    stdio: 'inherit',
  });
  assert.equal(result.status, 0, 'the bundled Worker entry failed to build');
}

function childTransport(child: ReturnType<typeof spawn>): WorkerIpcTransport {
  let running = true;
  child.once('exit', () => { running = false; });
  return {
    isRunning: () => running,
    ensureReady: async () => true,
    send: (message) => {
      if (!child.connected) return false;
      child.send(message);
      return true;
    },
    onMessage: (listener) => {
      child.on('message', listener as (message: unknown) => void);
      return () => child.off('message', listener as (message: unknown) => void);
    },
    onExit: (listener) => {
      child.on('exit', listener);
      return () => child.off('exit', listener);
    },
    onReady: () => () => {},
  };
}

async function waitFor<T>(
  read: () => T | Promise<T>,
  accept: (value: T) => boolean,
  timeoutMs = 15_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (accept(value)) return value;
    if (Date.now() > deadline) throw new Error('timed out waiting for condition');
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

function toolResult(result: unknown): Record<string, unknown> {
  const content = (result as { content?: { type: string; text?: string }[] }).content;
  const text = content?.find((item) => item.type === 'text')?.text ?? '{}';
  return JSON.parse(text) as Record<string, unknown>;
}

/**
 * End-to-end Worker path: built plugin entry subprocess, real child-process IPC,
 * host service, host MCP proxy, SDK MCP client and fixture CLI. No model or
 * user configuration is touched.
 */
test('worker entry, host IPC and MCP proxy deliver and hold real results for Codex parents', { timeout: 90_000 }, async (t) => {
  ensureBuiltEntry();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'worker-e2e-'));
  const project = path.join(root, 'project');
  const data = path.join(root, 'data');
  const bin = path.join(root, 'bin');
  fs.mkdirSync(project, { recursive: true });
  fs.mkdirSync(bin, { recursive: true });
  const codexHome = path.join(root, 'codex-home');
  const skillDirectory = path.join(project, '.agents/skills/cloudcli-workers');
  const skillPath = path.join(skillDirectory, 'SKILL.md');
  fs.mkdirSync(codexHome, { recursive: true });
  fs.mkdirSync(skillDirectory, { recursive: true });
  fs.writeFileSync(skillPath, '---\nname: cloudcli-workers\ndescription: Test Worker skill\n---\n');
  const previousCodexHome = process.env.CODEX_HOME;
  process.env.CODEX_HOME = codexHome;
  t.mock.method(os, 'homedir', () => path.join(root, 'home'));
  t.after(() => {
    if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previousCodexHome;
  });

  for (const [name, fixture] of [
    ['pi', path.join(pluginRoot, 'tests/fixtures/fake-pi.mjs')],
  ] as const) {
    const wrapper = path.join(bin, name);
    fs.writeFileSync(wrapper, `#!/bin/sh\nexec "${process.execPath}" "${fixture}" "$@"\n`, { mode: 0o755 });
  }

  const child = spawn(process.execPath, [builtEntry], {
    env: {
      // Only the fixture wrapper is visible: the entry queries `agy /usage` on startup
      // and must never reach the caller's real CLI on its PATH.
      PATH: bin,
      HOME: path.join(root, 'home'),
      TMPDIR: process.env.TMPDIR,
      LANG: process.env.LANG,
      PI_CODING_AGENT_DIR: path.join(root, 'pi-home'),
      TEST_SCENARIO: 'sleep',
      TEST_DELAY_MS: '4000',
      TEST_STEPS_BEFORE_DELAY: '20',
      CLOUDCLI_PLUGIN_TOKEN: 'plugin-ui-token',
      CLOUDCLI_PLUGIN_DATA_DIR: data,
      CLOUDCLI_HOST_ROOT: pluginRoot,
    },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  let stderr = '';
  child.stderr!.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });
  t.after(() => {
    try { process.kill(child.pid!, 'SIGKILL'); } catch { /* already gone */ }
    fs.rmSync(root, { recursive: true, force: true });
  });

  const ready = await new Promise<number>((resolve, reject) => {
    let stdout = '';
    const timer = setTimeout(() => reject(new Error('Worker entry did not become ready')), 20_000);
    child.stdout!.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
      for (const line of stdout.split('\n')) {
        if (!line.includes('"ready":true')) continue;
        clearTimeout(timer);
        resolve((JSON.parse(line) as { port: number }).port);
      }
    });
    child.once('exit', () => {
      clearTimeout(timer);
      reject(new Error(`Worker entry exited early: ${stderr}`));
    });
  });

  const ipc = new WorkerIpcClient(childTransport(child), 20_000);
  const owner: WorkerOwner = {
    id: 'instance-1:session-1',
    parentSessionId: 'session-1',
    projectId: 'project-1',
    projectPath: project,
    userId: 7,
    appServerInstanceId: 'instance-1',
    paused: false,
  };
  const sessions = new Map([
    ['session-1', { project_path: project, provider: 'codex' }],
  ]);
  const wakeCalls: Record<string, unknown>[] = [];
  let parentBusy = true;
  let proxyPort = 0;
  let capturedInterrupts = 0;
  let yieldCapture: { interrupt(): Promise<boolean> } | null = null;
  const host = createWorkerHostService({
    ipc,
    isEnabled: () => true,
    skills: providerSkillsService,
    resolveMcpUrl: () => `http://127.0.0.1:${proxyPort}/api/worker-mcp`,
    runtime: {
      isQueueBlocked: () => false,
      hasBackgroundWork: () => false,
      getState: () => ({ runtime: 'app-server', phase: 'idle', queueHeld: false }),
    },
    codexWorker: {
      prepareWorkerYield: () => yieldCapture && {
        interrupt: async () => { capturedInterrupts += 1; return true; },
      },
    },
    hasActiveRun: () => parentBusy,
    sessions: { getSessionById: (sessionId) => sessions.get(sessionId) ?? null },
    projects: {
      getProjectPath: (candidate) =>
        path.resolve(candidate) === path.resolve(project) ? { project_id: 'project-1' } : null,
    },
    drafts: { hasQueuedMessages: () => false },
    settings: { get: () => ({ queueHeld: false }) },
    runTurn: async (input) => {
      wakeCalls.push(input as unknown as Record<string, unknown>);
      return { started: true, error: null };
    },
    log: () => {},
  });
  host.initialize();

  const app = express();
  app.use(express.json({ limit: '2mb' }));
  app.use('/api/worker-mcp', createWorkerMcpRouter({
    host,
    isEnabled: () => true,
    getPort: () => ready,
  }));
  app.use((error: AppError, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(error.statusCode).json({ error: { code: error.code } });
  });
  const proxy = http.createServer(app);
  await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  const address = proxy.address();
  assert.ok(address && typeof address !== 'string');
  proxyPort = address.port;
  t.after(() => new Promise<void>((resolve) => {
    proxy.closeAllConnections();
    proxy.close(() => resolve());
  }));

  const codexInput = {
    sessionId: 'session-1',
    projectPath: project,
    userId: 7,
    appServerInstanceId: 'instance-1',
  };
  const config = await host.bridge.prepareSession(codexInput);
  const mcp = (config as {
    'mcp_servers.cloudcli_workers': { url: string; http_headers: { Authorization: string } };
  })['mcp_servers.cloudcli_workers'];
  assert.equal(mcp.url, `http://127.0.0.1:${proxyPort}/api/worker-mcp`);
  assert.match(mcp.http_headers.Authorization, /^Bearer /);

  const client = new Client({ name: 'worker-e2e', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(mcp.url), {
    requestInit: { headers: { authorization: mcp.http_headers.Authorization } },
  });
  await client.connect(transport);
  t.after(async () => { await client.close(); });

  {
    await providerSkillsService.setProviderSkillEnabled('codex', { sourcePath: skillPath, enabled: false });
    assert.equal(await host.bridge.prepareSession(codexInput), null);
    for (const name of ['worker_start', 'worker_resume']) {
      const response = await fetch(mcp.url, {
        method: 'POST',
        headers: { authorization: mcp.http_headers.Authorization, 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: {} } }),
      });
      assert.equal(response.status, 403);
      assert.equal((await response.json() as { error: { code: string } }).error.code, 'WORKER_SKILL_DISABLED');
    }
    const disabledState = await (await fetch(`http://127.0.0.1:${ready}/state`, {
      headers: { authorization: 'Bearer plugin-ui-token' },
    })).json() as { workers: unknown[] };
    assert.equal(disabledState.workers.length, 0, 'stale credentials must not create plugin tasks');
    await providerSkillsService.setProviderSkillEnabled('codex', { sourcePath: skillPath, enabled: true });
    assert.deepEqual(await host.bridge.prepareSession(codexInput), config);
  }

  // A fresh plugin install ships an enabled Pi config, which is all this path needs.
  const freshState = await (await fetch(`http://127.0.0.1:${ready}/state`, {
    headers: { authorization: 'Bearer plugin-ui-token' },
  })).json() as { settings: { configs: Array<{ type: string }>; defaultConfigId: string } };
  assert.deepEqual(freshState.settings.configs.map((item) => item.type), ['pi'],
    'a fresh entry data directory only ships the Pi config');

  const started = toolResult(await client.callTool({
    name: 'worker_start',
    arguments: {
      taskName: 'e2e pi',
      type: 'pi',
      prompt: 'fixture e2e',
      workspace: { mode: 'existing' },
      writePaths: [],
      requestId: 'e2e-first-pi',
    },
  })) as { worker: { id: string }; run: { id: string } };
  // Recreating the parent's transport while its child is running must keep
  // the live MCP credential usable and allow the same Worker to finish.
  assert.deepEqual(await host.bridge.prepareSession(codexInput), config);
  const waited = toolResult(await client.callTool({
    name: 'worker_wait',
    arguments: { workerId: started.worker.id, timeoutSeconds: 20 },
  })) as { run: { status: string }; notifications: WorkerNotification[] };
  assert.equal(waited.run.status, 'completed');
  assert.equal(waited.notifications.length, 2);
  assert.equal(waited.notifications.find((item) => item.status === 'running')?.delivery, 'held',
    'completion supersedes a reminder waiting behind the busy parent');
  const firstNotification = waited.notifications.find((item) => item.status === 'completed')!;
  const context = toolResult(await client.callTool({ name: 'worker_context', arguments: {} })) as { owner: WorkerOwner };
  assert.equal(context.owner.parentSessionId, 'session-1', 'the original MCP token remains valid after transport recycling');

  // A valid owner without a captured turn is deferred over the real plugin transport: the
  // answer is an error and the host interrupt never runs; the ready success below still works.
  const deferredYield = await client.callTool({ name: 'worker_yield', arguments: {} });
  assert.equal(deferredYield.isError, true);
  const deferredText = (deferredYield.content as { type: string; text?: string }[])[0]?.text ?? '';
  assert.match(deferredText, /当前回合暂不能交接/);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(capturedInterrupts, 0);

  // An explicit worker_yield is accepted through the real proxy, ends the captured turn only
  // after the marked answer is flushed downstream, and leaves the Worker and owner untouched.
  yieldCapture = { interrupt: async () => { capturedInterrupts += 1; return true; } };
  const yielded = toolResult(await client.callTool({ name: 'worker_yield', arguments: {} }));
  assert.deepEqual(yielded, { handoffRequested: true });
  await waitFor(() => capturedInterrupts, (count) => count === 1, 2_000);
  // An ordinary tool call is forwarded the same way but never hands the turn back.
  toolResult(await client.callTool({ name: 'worker_list', arguments: {} }));
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(capturedInterrupts, 1);
  yieldCapture = null;
  const afterYield = toolResult(await client.callTool({
    name: 'worker_list', arguments: {},
  })) as { workers: Array<{ id: string; latestRun: { status: string } }> };
  const yieldedWorker = afterYield.workers.find((worker) => worker.id === started.worker.id);
  assert.equal(yieldedWorker?.id, started.worker.id, 'the handed-off turn must not cancel its Worker');
  assert.equal(yieldedWorker?.latestRun.status, 'completed');

  // The real SQLite outbox keeps the result pending while the parent is busy.
  await new Promise((resolve) => setTimeout(resolve, 800));
  assert.equal(wakeCalls.length, 0);
  let state = await (await fetch(`http://127.0.0.1:${ready}/state`, {
    headers: { authorization: 'Bearer plugin-ui-token' },
  })).json() as { notifications: WorkerNotification[] };
  assert.equal(state.notifications.find((item) => item.id === firstNotification.id)?.delivery, 'pending');

  parentBusy = false;
  await waitFor(() => wakeCalls.length, (count) => count === 1, 8_000);
  const firstWake = wakeCalls[0]!;
  const firstSource = firstWake.workerSource as { batchId: string; results: Array<Record<string, string>> };
  assert.match(String(firstWake.content), new RegExp(`Worker: ${started.worker.id}`));
  assert.match(String(firstWake.content), new RegExp(`Run: ${started.run.id}`));
  assert.match(String(firstWake.content), /Status: completed \(needs acceptance\)/);
  assert.match(String(firstWake.content), new RegExp(`Event: ${firstNotification.id}`));
  assert.match(String(firstWake.content), new RegExp(`batch ${firstSource.batchId}`));
  assert.doesNotMatch(String(firstWake.content), /worker_context|worker_logs|worker_cancel|worker_recover/);

  const acked = toolResult(await client.callTool({
    name: 'worker_ack',
    arguments: { eventIds: [firstNotification.id] },
  })) as { acknowledged: number };
  assert.equal(acked.acknowledged, 1);
  state = await (await fetch(`http://127.0.0.1:${ready}/state`, {
    headers: { authorization: 'Bearer plugin-ui-token' },
  })).json() as { notifications: WorkerNotification[] };
  assert.equal(state.notifications.find((item) => item.id === firstNotification.id)?.delivery, 'delivered');

  // An idle parent receives the next run's reminder while the actual fixture
  // CLI is still running, then gets a separate result through the same outbox.
  const resumed = toolResult(await client.callTool({
    name: 'worker_resume',
    arguments: { workerId: started.worker.id, prompt: 'Continue the targeted fixture check.', requestId: 'e2e-first-pi-reminder' },
  })) as { run: { id: string } };
  await waitFor(() => wakeCalls.length, (count) => count === 2, 8_000);
  assert.match(String(wakeCalls[1]!.content), /^Worker progress \(batch/);
  assert.match(String(wakeCalls[1]!.content), new RegExp(`Run: ${resumed.run.id}`));
  assert.match(String(wakeCalls[1]!.content), /Status: running \(soft\)/);
  const active = toolResult(await client.callTool({ name: 'worker_list', arguments: {} })) as {
    workers: Array<{ id: string; latestRun: { status: string } }>;
  };
  assert.equal(active.workers.find((worker) => worker.id === started.worker.id)?.latestRun.status, 'running');
  await client.callTool({ name: 'worker_wait', arguments: { workerId: started.worker.id, timeoutSeconds: 20 } });
  await waitFor(() => wakeCalls.length, (count) => count === 3, 8_000);
  assert.match(String(wakeCalls[2]!.content), /Status: completed/);

  // An explicit Stop pauses the live owner and cancels the active Pi run.
  // Keep the parent busy until Stop synchronously fences the owner so a fast
  // soft-budget reminder from the fixture run cannot legitimately wake the idle
  // parent beforehand; clearing busy right after Stop initiates still proves
  // the cancelled event stays held solely because the owner is paused.
  parentBusy = true;
  const stoppedWorker = toolResult(await client.callTool({
    name: 'worker_start',
    arguments: {
      taskName: 'e2e pi',
      type: 'pi',
      prompt: 'fixture pi e2e',
      workspace: { mode: 'existing' },
      writePaths: [],
      requestId: 'e2e-stop-pi',
    },
  })) as { worker: { id: string }; run: { id: string } };
  await waitFor(async () => {
    const current = await (await fetch(`http://127.0.0.1:${ready}/state`, {
      headers: { authorization: 'Bearer plugin-ui-token' },
    })).json() as { workers: Array<{ id: string; latestRun: { status: string } | null }> };
    return current.workers.find((item) => item.id === stoppedWorker.worker.id)?.latestRun?.status;
  }, (status) => status === 'running', 10_000);
  const stopping = host.bridge.stopSession('session-1', 'user-stop');
  parentBusy = false;
  assert.equal(await stopping, true);
  const pausedStart = await client.callTool({
    name: 'worker_start',
    arguments: {
      taskName: 'blocked while paused',
      type: 'pi',
      prompt: 'must not run',
      workspace: { mode: 'existing' },
      writePaths: [],
      requestId: 'e2e-pi-paused',
    },
  });
  assert.equal(pausedStart.isError, true);
  // A stopped run may already have a held `running` progress reminder from the
  // same run; target its exact terminal `cancelled` event through wait/retry.
  const isStoppedTerminalNotification = (item: WorkerNotification): boolean =>
    item.workerId === stoppedWorker.worker.id
    && item.runId === stoppedWorker.run.id
    && item.status === 'cancelled';
  const heldStoppedNotification = await waitFor(async () => {
    const current = await (await fetch(`http://127.0.0.1:${ready}/state`, {
      headers: { authorization: 'Bearer plugin-ui-token' },
    })).json() as { notifications: WorkerNotification[] };
    return current.notifications.find(isStoppedTerminalNotification);
  }, (notification) => notification?.delivery === 'held', 10_000);
  assert.ok(heldStoppedNotification);
  await new Promise((resolve) => setTimeout(resolve, 800));
  assert.equal(wakeCalls.length, 3);

  // Manual retry is the only path from held to a new automatic delivery.
  await host.bridge.activateSession('session-1');
  state = await (await fetch(`http://127.0.0.1:${ready}/state`, {
    headers: { authorization: 'Bearer plugin-ui-token' },
  })).json() as { notifications: WorkerNotification[] };
  const stoppedNotification = state.notifications.find(isStoppedTerminalNotification);
  assert.ok(stoppedNotification);
  assert.equal(stoppedNotification.id, heldStoppedNotification.id);
  assert.equal(stoppedNotification.delivery, 'held');
  const retried = await fetch(`http://127.0.0.1:${ready}/notifications/retry`, {
    method: 'POST',
    headers: {
      authorization: 'Bearer plugin-ui-token',
      'content-type': 'application/json',
    },
    body: JSON.stringify({ eventIds: [stoppedNotification.id] }),
  });
  assert.equal(retried.status, 200);
  const retriedBody = await retried.json() as { retried: number };
  assert.equal(retriedBody.retried, 1);
  await waitFor(() => wakeCalls.length, (count) => count === 4, 8_000);
  assert.match(String(wakeCalls[3]!.content), new RegExp(`Worker: ${stoppedWorker.worker.id}`));
  assert.match(String(wakeCalls[3]!.content), new RegExp(`Run: ${stoppedWorker.run.id}`));
  assert.match(String(wakeCalls[3]!.content), /Status: cancelled/);

  await host.shutdown();
  child.kill('SIGTERM');
  await new Promise<void>((resolve) => child.once('exit', () => resolve()));
});
