import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { PassThrough, Writable } from 'node:stream';
import test from 'node:test';

import { codexAppServer } from '@/modules/providers/list/codex/codex-app-server.client.js';
import { codexAppServerTransport, CodexAppServerTransport } from '@/modules/providers/list/codex/codex-app-server.transport.js';
import type { CodexRpcFrame } from '@/shared/index.js';

type FakeProcess = {
  child: ChildProcessWithoutNullStreams;
  frames: CodexRpcFrame[];
  reply(frame: CodexRpcFrame): void;
};

function harness(options: { exitAfterRead?: boolean } = {}) {
  const saved = new Map<string, string>([['saved-magpie', 'magpie']]);
  const processes: FakeProcess[] = [];
  let nextThread = 0;
  let nextTurn = 0;

  const spawn = () => {
    const child = new EventEmitter() as ChildProcessWithoutNullStreams;
    Object.defineProperty(child, 'pid', { value: 4000 + processes.length });
    child.stdout = new PassThrough(); child.stderr = new PassThrough();
    const frames: CodexRpcFrame[] = [];
    const reply = (frame: CodexRpcFrame) => { child.stdout.emit('data', `${JSON.stringify(frame)}\n`); };
    child.stdin = new Writable({ write(chunk, _encoding, done) {
      const frame = JSON.parse(String(chunk)) as CodexRpcFrame;
      frames.push(frame);
      queueMicrotask(() => {
        let result: unknown = {};
        if (frame.method === 'initialize') result = { userAgent: 'cloudcli/0.169.1' };
        if (frame.method === 'thread/start') {
          const id = `thread-${++nextThread}`;
          saved.set(id, frame.params?.modelProvider ?? 'openai');
          result = { thread: { id }, modelProvider: saved.get(id), model: 'shared-model' };
        }
        if (frame.method === 'thread/fork') {
          const id = `fork-${++nextThread}`;
          const parent = saved.get(frame.params?.threadId);
          saved.set(id, frame.params?.modelProvider ?? parent ?? 'openai');
          result = { thread: { id }, modelProvider: saved.get(id), model: 'shared-model' };
        }
        if (frame.method === 'turn/start') result = { turn: { id: `turn-${++nextTurn}` } };
        if (frame.method === 'thread/read' || frame.method === 'thread/resume') {
          const id = frame.params!.threadId as string;
          result = { thread: { id, modelProvider: saved.get(id), model: 'shared-model' },
            modelProvider: saved.get(id), model: 'shared-model' };
        }
        if (frame.method === 'thread/loaded/list') result = { data: [...saved.keys()] };
        if (frame.method === 'thread/unsubscribe') result = { status: 'unsubscribed' };
        if (frame.id !== undefined) reply({ id: frame.id, result });
        if (options.exitAfterRead && frame.method === 'thread/read') child.emit('exit', 0, null);
      });
      done();
    } });
    child.kill = () => { queueMicrotask(() => child.emit('exit', 0, null)); return true; };
    processes.push({ child, frames, reply });
    return child;
  };
  const transport = new CodexAppServerTransport({ spawn, timeoutMs: 100 });
  return { transport, processes, saved, spawns: () => processes.length };
}

test('two configured services share one lazy host process and keep per-thread routes', async (t) => {
  const { transport, processes, spawns } = harness();
  t.after(() => transport.close());
  assert.equal(spawns(), 0, 'opening controls never starts the host');
  const magpie = await transport.request('thread/start', { modelProvider: 'magpie' });
  const openai = await transport.request('thread/start', { modelProvider: 'openai' });
  await transport.request('turn/start', { threadId: magpie.thread.id });
  await transport.request('turn/start', { threadId: openai.thread.id });
  await transport.request('turn/start', { threadId: magpie.thread.id });
  assert.equal(spawns(), 1);
  assert.equal(transport.status.pid, processes[0].child.pid);
  assert.ok(transport.instanceId);
  assert.equal(processes[0].frames.filter((frame) => frame.method === 'turn/start').length, 3);

  // An explicit branch is still a normal native fork on the same host; the
  // target provider travels on the fork, not on a new process.
  const branch = await transport.request('thread/fork', { threadId: magpie.thread.id, modelProvider: 'openai' });
  assert.equal(branch.modelProvider, 'openai');
  assert.equal(spawns(), 1);
});

test('a cold resume sends the original thread id and keeps its persisted provider', async (t) => {
  const { transport, processes, spawns } = harness();
  t.after(() => transport.close());
  await transport.request('thread/read', { threadId: 'saved-magpie' });
  const resumed = await transport.request('thread/resume', { threadId: 'saved-magpie' });
  await transport.request('turn/start', { threadId: 'saved-magpie' });
  assert.equal(resumed.thread.id, 'saved-magpie');
  assert.equal(resumed.thread.modelProvider, 'magpie');
  assert.equal(spawns(), 1);
  assert.equal(processes[0].frames.filter((frame) => frame.method === 'thread/resume').length, 1);
  assert.equal(processes[0].frames.find((frame) => frame.method === 'thread/resume')!.params?.modelProvider, undefined,
    'a cold resume leaves the persisted route to the native thread');
});

test('concurrent conversations on different providers do not allocate another process', async (t) => {
  const { transport, spawns } = harness();
  t.after(() => transport.close());
  await Promise.all([
    transport.request('thread/start', { modelProvider: 'magpie' }),
    transport.request('thread/start', { modelProvider: 'openai' }),
    transport.request('thread/start', { modelProvider: 'magpie' }),
  ]);
  assert.equal(spawns(), 1);
});

test('an exit clears the process identity and loaded/list stays no-spawn while idle', async (t) => {
  const { transport, processes, spawns } = harness();
  t.after(() => transport.close());
  assert.deepEqual(await transport.request('thread/loaded/list'), { data: [] });
  assert.equal(spawns(), 0, 'an idle keepalive never starts the host');
  await transport.request('thread/start', { modelProvider: 'magpie' });
  const instance = transport.instanceId;
  assert.ok(instance);
  const exits: Array<string | undefined> = [];
  transport.onExit((_error, instanceId) => { exits.push(instanceId); });
  processes[0].child.emit('exit', 0, null);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(exits, [instance]);
  assert.equal(transport.status.running, false);
  assert.equal(transport.instanceId, null);
  assert.deepEqual(await transport.request('thread/loaded/list'), { data: [] });
  assert.equal(spawns(), 1, 'idle keepalive never spawns the host');
  await transport.request('thread/start', { modelProvider: 'magpie' });
  assert.equal(spawns(), 2, 'a later request may lazily start a new host');
});

test('stopping blocks requests until the host exit is confirmed, then allows one restart', async (t) => {
  const { transport, processes, spawns } = harness();
  t.after(() => transport.close());
  await transport.request('thread/start', { modelProvider: 'openai' });
  const child = processes[0].child;
  child.kill = () => true;
  const stopped = transport.stop();
  assert.equal(transport.isStopping, true);
  await assert.rejects(transport.request('thread/start', { modelProvider: 'magpie' }), { code: 'CODEX_APP_SERVER_STOPPING' });
  await assert.rejects(transport.request('thread/loaded/list'), { code: 'CODEX_APP_SERVER_STOPPING' });
  assert.equal(spawns(), 1);
  child.emit('exit', null, 'SIGTERM');
  await stopped;
  assert.equal(transport.isStopping, false);
  assert.deepEqual(await transport.request('thread/loaded/list'), { data: [] });
  assert.equal(spawns(), 1);
  await transport.request('thread/start', { modelProvider: 'magpie' });
  assert.equal(spawns(), 2);
});

test('notifications reach every listener without a provider-specific route', async (t) => {
  const { transport, processes } = harness();
  t.after(() => transport.close());
  await transport.request('thread/start', { modelProvider: 'magpie' });
  const notifications: CodexRpcFrame[] = [];
  transport.onNotification((frame) => notifications.push(frame));
  processes[0].reply({ method: 'thread/started', params: { thread: { id: 'native-child' } } });
  assert.deepEqual(notifications.map((frame) => frame.method), ['thread/started']);
  await transport.request('thread/goal/get', { threadId: 'native-child' });
  assert.equal(processes[0].frames.some((frame) => frame.params?.threadId === 'native-child'), true);
});

test('a completed side question cleans up on the same host that serves its parent', async (t) => {
  const { transport, processes } = harness();
  t.mock.method(codexAppServer, 'transport', () => transport);
  t.after(() => transport.close());
  const parent = await transport.request('thread/start', { modelProvider: 'magpie' });
  const answer = codexAppServer.askSideQuestion({ threadId: parent.thread.id, cwd: '/project',
    model: 'shared-model', modelProvider: 'magpie', question: 'Which file?', signal: new AbortController().signal }, () => {});
  for (let i = 0; i < 100 && !processes[0].frames.some((frame) => frame.method === 'turn/start'); i++) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  const turn = processes[0].frames.find((frame) => frame.method === 'turn/start')!.params!.threadId as string;
  processes[0].reply({ method: 'turn/completed', params: { threadId: turn, turn: { id: 'turn-1', status: 'completed' } } });
  assert.equal(await answer, '');
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(processes[0].frames.find((frame) => frame.method === 'thread/unsubscribe')?.params, { threadId: turn });
  assert.equal(transport.status.pid, processes[0].child.pid);
  assert.equal(processes.length, 1);
});

test('side-question cleanup after an exit never addresses a replacement process', async (t) => {
  const { transport, processes } = harness();
  const abort = new AbortController();
  t.mock.method(codexAppServer, 'transport', () => transport);
  t.after(async () => { abort.abort(); await transport.close(); });
  let settled = false;
  const answer = codexAppServer.askSideQuestion({ threadId: 'saved-magpie', cwd: '/project', model: 'shared-model',
    modelProvider: 'magpie', question: 'Which file?', signal: abort.signal }, () => {});
  void answer.then(() => { settled = true; }, () => { settled = true; });
  for (let i = 0; i < 100 && !processes[0]?.frames.some((frame) => frame.method === 'turn/start'); i++) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  assert.ok(processes[0].frames.some((frame) => frame.method === 'turn/start'));
  processes[0].child.emit('exit', 0, null);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(settled, true);
  await assert.rejects(answer, /Codex exited/);

  await transport.request('thread/start', { modelProvider: 'openai' });
  assert.equal(processes.length, 2);
  assert.equal(processes[1].frames.some((frame) => frame.method === 'turn/interrupt'
    || frame.method === 'thread/unsubscribe'), false);
});

test('an ordinary fork stops at the source-route preflight instead of replaying on a replacement', async (t) => {
  const { transport, processes, spawns } = harness({ exitAfterRead: true });
  t.mock.method(codexAppServer, 'transport', () => transport);
  t.after(() => transport.close());

  await assert.rejects(codexAppServer.forkThread({ threadId: 'saved-magpie', cwd: '/project' }), {
    code: 'CODEX_APP_SERVER_STOPPED',
  });
  assert.equal(spawns(), 1);
  assert.equal(processes[0].frames.some((frame) => frame.method === 'thread/fork'), false);

  await transport.request('thread/start', { modelProvider: 'magpie' });
  assert.equal(spawns(), 2);
  assert.equal(processes[1].frames.some((frame) => frame.method === 'thread/fork'), false);
});

test('a side question stops at the source-route preflight instead of forking on a replacement', async (t) => {
  const { transport, processes, spawns } = harness({ exitAfterRead: true });
  t.mock.method(codexAppServer, 'transport', () => transport);
  t.after(() => transport.close());

  await assert.rejects(codexAppServer.askSideQuestion({
    threadId: 'saved-magpie', cwd: '/project', model: '', question: 'Which file?',
    signal: new AbortController().signal,
  }, () => {}), /Codex app-server/);
  assert.equal(spawns(), 1);
  assert.equal(processes[0].frames.some((frame) => frame.method === 'thread/fork'), false);

  await transport.request('thread/start', { modelProvider: 'magpie' });
  assert.equal(spawns(), 2);
  assert.equal(processes[1].frames.some((frame) => frame.method === 'thread/fork'
    || frame.method === 'thread/unsubscribe'), false);
});
