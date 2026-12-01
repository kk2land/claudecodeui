import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  closeConnection,
  initializeDatabase,
  residentBindingsDb,
  sessionDraftsDb,
  sessionRuntimeDb,
  sessionsDb,
  userDb,
} from '@/modules/database/index.js';
import {
  closeScheduledMessageDispatcher,
  dispatchQueuedMessages,
  initializeScheduledMessageDispatcher,
} from '@/modules/scheduled-messages/index.js';
import { createProjectSchedulerModule } from '@/modules/project-scheduler/index.js';
import { handleChatConnection, runDetachedChatTurn } from '@/modules/websocket/services/chat-websocket.service.js';
import { chatRunRegistry } from '@/modules/websocket/services/chat-run-registry.service.js';
import { connectedClients } from '@/modules/websocket/services/websocket-state.service.js';
import { AppError, createCompleteMessage } from '@/shared/index.js';
import type {
  AnyRecord,
  CodexSessionState,
  ProviderRuntimeGateway,
} from '@/shared/index.js';

type Harness = {
  sessionId: string;
  userId: number;
  runtime: ProviderRuntimeGateway;
  runs: Array<{ content: string; options: AnyRecord; writer: { send(message: AnyRecord): void } }>;
  aborts: string[];
  /** One outcome per `chat.abort`; `reject` keeps the native run alive. */
  abortOutcomes: Array<'ok' | 'reject'>;
  /** Frames the real socket sent back (control results, chat events). */
  frames: AnyRecord[];
  /** Actions the mocked provider control received, in order. */
  controlCalls: string[];
  /** One outcome per `stop-app-server` call; `resolve` holds the queue like the router. */
  controlOutcomes: Array<'reject' | 'resolve'>;
  host: ReturnType<typeof createProjectSchedulerModule>['host'];
  stopModule(): Promise<void>;
  /** Holds the next `chat.abort` past its abort call until the returned release runs. */
  holdAbort(): () => void;
  send(data: AnyRecord): void;
  finishCurrent(): Promise<void>;
  waitFor(predicate: () => boolean): Promise<void>;
  queued(): Array<Record<string, unknown>>;
  /** Seeds a saved pending queue entry through the real queue database. */
  enqueue(content: string, id: string): void;
};

/** One real WS chat connection over the real registry, queue DB and dispatcher. */
async function harness(
  runTest: (h: Harness) => Promise<void>,
  options: { appServer?: boolean } = {},
): Promise<void> {
  const previous = process.env.DATABASE_PATH;
  const root = await mkdtemp(path.join(os.tmpdir(), 'resident-exec-ws-'));
  closeConnection();
  process.env.DATABASE_PATH = path.join(root, 'auth.db');
  await initializeDatabase();
  chatRunRegistry.clearAll();

  const sessionId = 'resident-exec-session';
  const userId = Number(userDb.createUser('resident-exec', 'hash').id);
  sessionsDb.createAppSession(sessionId, 'codex', root, 'Resident exec');
  sessionsDb.assignProviderSessionId(sessionId, 'native-exec-thread');
  sessionRuntimeDb.update(sessionId, {
    runtime: options.appServer ? 'app-server' : 'sdk',
    modelSelection: { modelProvider: 'openai', model: 'gpt-5' },
  });

  const runs: Array<{
    content: string;
    options: AnyRecord;
    writer: { send(message: AnyRecord): void };
  }> = [];
  const aborts: string[] = [];
  const abortOutcomes: Array<'ok' | 'reject'> = [];
  const controlCalls: string[] = [];
  const controlOutcomes: Array<'reject' | 'resolve'> = [];
  let releaseRun: (() => void) | null = null;
  let abortHold: Promise<void> | null = null;
  let releaseAbort: (() => void) | null = null;
  let runAborted = false;

  const runtime = {
    hasRuntime: () => true,
    hasBackgroundWork: () => false,
    // The router merges the persisted settings into state; mirror that here.
    getState: () => ({
      runtime: sessionRuntimeDb.get(sessionId).runtime,
      mode: 'default',
      turnId: null,
      phase: 'idle',
      goal: null,
      questions: [],
      queueHeld: sessionRuntimeDb.get(sessionId).queueHeld,
    }),
    isQueueBlocked: (id: string) => Boolean(sessionRuntimeDb.get(id).queueHeld),
    getPendingApprovalsForSession: () => [],
    resolveToolApproval: () => {},
    stopBackgroundTask: async () => false,
    // The router stops the process and holds the queue; a stop that cannot
    // confirm keeps failing instead of reporting a stop.
    async control(_provider: string, _sessionId: string, action: AnyRecord) {
      controlCalls.push(String(action.action));
      if ((controlOutcomes.shift() ?? 'resolve') === 'reject') {
        throw new AppError('The Codex app-server did not stop.', {
          code: 'CODEX_APP_SERVER_REJECTED', statusCode: 500,
        });
      }
      sessionRuntimeDb.update(sessionId, { queueHeld: true });
      return { runtime: sessionRuntimeDb.get(sessionId).runtime, queueHeld: true };
    },
    async abort(_provider: string, id: string) {
      aborts.push(id);
      if ((abortOutcomes.shift() ?? 'ok') === 'reject') return false;
      if (abortHold) {
        await abortHold;
        abortHold = null;
        releaseAbort = null;
      }
      // The real router aborts the live exec run; the chat handler emits the
      // terminal complete on its behalf.
      runAborted = true;
      releaseRun?.();
      releaseRun = null;
      return true;
    },
    async run(
      _provider: string,
      content: string,
      options: AnyRecord,
      writer: {
        sendComplete: (opts: { exitCode: number; aborted?: boolean }) => void;
        send: (message: AnyRecord) => void;
      },
    ) {
      // The Codex app-server re-checks the Worker gate immediately before
      // `turn/start` and defers the wake-up when a user turn won it meanwhile.
      if (options.deferTurn && !(options.deferTurn as () => boolean)()) {
        throw new AppError('The Worker wake-up was deferred until the session is idle.', {
          code: 'WORKER_WAKE_DEFERRED', statusCode: 409,
        });
      }
      (options.onTurnStarting as (() => void) | undefined)?.();
      runs.push({ content, options, writer });
      await new Promise<void>((resolve) => { releaseRun = resolve; });
      if (!runAborted) writer.sendComplete({ exitCode: 0 });
      runAborted = false;
      return undefined;
    },
  } as unknown as ProviderRuntimeGateway;

  const module = createProjectSchedulerModule({ runtime });
  const host = module.host;
  module.initialize();
  initializeScheduledMessageDispatcher(runtime, {
    onSessionSettled: (id) => host.onSessionSettled(id),
  });

  const socket = Object.assign(new EventEmitter(), {
    readyState: 1,
    frames: [] as AnyRecord[],
    send(text: string) { this.frames.push(JSON.parse(text) as AnyRecord); },
  });
  handleChatConnection(socket as never, { user: { id: userId } } as never, {
    runtime,
    notifyQueueChanged: () => undefined,
    onAppServerStopped: () => host.onAppServerStopped(),
    captureResidentStop: (id) => host.captureStopTarget(id),
    settleResidentStop: (target) => host.settleStopTarget(target),
  });

  const waitFor = async (predicate: () => boolean) => {
    for (let attempt = 0; attempt < 200 && !predicate(); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.ok(predicate(), 'condition did not become true');
  };

  try {
    await runTest({
      sessionId,
      userId,
      runtime,
      runs,
      aborts,
      abortOutcomes,
      frames: socket.frames,
      controlCalls,
      controlOutcomes,
      host,
      stopModule: () => module.shutdown(),
      holdAbort() {
        abortHold = new Promise<void>((resolve) => { releaseAbort = resolve; });
        return () => { releaseAbort?.(); };
      },
      send(data) { socket.emit('message', JSON.stringify({ sessionId, ...data })); },
      async finishCurrent() {
        const finish = releaseRun;
        releaseRun = null;
        finish?.();
        await new Promise((resolve) => setTimeout(resolve, 20));
      },
      waitFor,
      queued() {
        return (sessionDraftsDb.getDrafts(userId)[0]?.queuedMessages ?? []) as Array<Record<string, unknown>>;
      },
      enqueue(content: string, id: string) {
        sessionDraftsDb.enqueueChatMessage(
          userId,
          sessionId,
          { content, options: { model: 'gpt-5' }, attachments: [] },
          id,
        );
      },
    });
  } finally {
    closeScheduledMessageDispatcher();
    await module.shutdown();
    connectedClients.clear();
    chatRunRegistry.clearAll();
    closeConnection();
    if (previous === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = previous;
    await rm(root, { recursive: true, force: true });
  }
}

async function adoptRunning(h: Harness, taskId: string) {
  const adopted = await h.host.handleRequest('adopt', { taskId, sessionId: h.sessionId }) as {
    binding: { runtime: { provider: string } };
  };
  assert.equal(adopted.binding.runtime.provider, 'codex');
  // The recorded runtime is the session's configured exec runtime, not app-server.
  assert.equal(residentBindingsDb.getByTaskId(taskId)?.runtime, 'sdk');
}

test('exec foreground Stop holds its pending queue; the monitor stops, the queue never auto-runs, and a restart never continues', async () => {
  await harness(async (h) => {
    h.send({ type: 'chat.send', content: 'long task', options: { model: 'gpt-5' } });
    await h.waitFor(() => h.runs.length === 1);
    await adoptRunning(h, 'task-exec-stop');

    // A saved pending queue entry exists from the existing queue database.
    h.enqueue('saved follow-up', 'saved-1');
    assert.equal(h.queued().length, 1);

    // Foreground Stop through the real chat.abort path.
    h.send({ type: 'chat.abort', requestId: 'stop-1' });
    await h.waitFor(() => h.aborts.length === 1);
    await h.waitFor(() => residentBindingsDb.getByTaskId('task-exec-stop')?.status === 'stopped');
    // Exec runtime now persists the same queue hold as app-server.
    assert.equal(sessionRuntimeDb.get(h.sessionId).queueHeld, true);
    const stopped = residentBindingsDb.getByTaskId('task-exec-stop')!;
    assert.equal(stopped.terminal?.cause, 'user_stopped');
    assert.equal(stopped.terminal?.alert, false);

    // A real dispatcher pass must not start the saved entry while the queue is held.
    await dispatchQueuedMessages(h.runtime, { sessionId: h.sessionId });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(h.runs.length, 1);
    assert.equal(h.queued().length, 1);

    // After a restart the stopped task is not continued: recovery never sends a
    // turn, so no provider run is started.
    await h.stopModule();
    chatRunRegistry.clearAll();
    const restarted = createProjectSchedulerModule({ runtime: h.runtime });
    restarted.initialize();
    await restarted.recover();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(h.runs.length, 1);
    await restarted.shutdown();
  });
});

test('after a plugin stop of an exec task, a foreground message runs the same session, releases the hold and settles with one alert', async () => {
  await harness(async (h) => {
    h.send({ type: 'chat.send', content: 'first turn', options: { model: 'gpt-5' } });
    await h.waitFor(() => h.runs.length === 1);
    await adoptRunning(h, 'task-exec-continue');
    await h.finishCurrent();

    h.send({ type: 'chat.send', content: 'second turn', options: { model: 'gpt-5' } });
    await h.waitFor(() => h.runs.length === 2);
    const stopped = await h.host.handleRequest('stop', { taskId: 'task-exec-continue' }) as {
      binding: { status: string };
    };
    assert.equal(stopped.binding.status, 'stopped');
    assert.equal(sessionRuntimeDb.get(h.sessionId).queueHeld, true);
    const silentStop = residentBindingsDb.getByTaskId('task-exec-continue')!;
    assert.equal(silentStop.terminal?.cause, 'user_stopped');
    assert.equal(silentStop.terminal?.alert, false);
    await new Promise((resolve) => setTimeout(resolve, 20));

    // Explicit foreground input with an empty queue resumes the empty queue.
    h.send({ type: 'chat.send', content: 'after stop', options: { model: 'gpt-5' } });
    await h.waitFor(() => h.runs.length === 3);
    const last = h.runs.at(-1)!;
    assert.equal(last.options.sessionId, h.sessionId);
    assert.equal(sessionRuntimeDb.get(h.sessionId).runtime, 'sdk');
    assert.equal(sessionsDb.getSessionById(h.sessionId)?.provider_session_id, 'native-exec-thread');
    assert.equal(sessionRuntimeDb.get(h.sessionId).queueHeld, false);

    // The natural end is one alerting terminal, not a stuck "running" binding.
    await h.finishCurrent();
    await dispatchQueuedMessages(h.runtime, { sessionId: h.sessionId });
    await h.waitFor(() => residentBindingsDb.getByTaskId('task-exec-continue')?.status === 'stopped');
    const settled = residentBindingsDb.getByTaskId('task-exec-continue')!;
    assert.equal(settled.terminal?.cause, 'completed');
    assert.equal(settled.terminal?.alert, true);
    // A distinct episode id: exactly one new terminal after the silent stop.
    assert.notEqual(settled.terminal?.id, silentStop.terminal?.id);
  });
});

test('a user-held saved queue does not keep the monitor running: the explicit turn ends as a stopped alert', async () => {
  await harness(async (h) => {
    h.send({ type: 'chat.send', content: 'long task', options: { model: 'gpt-5' } });
    await h.waitFor(() => h.runs.length === 1);
    await adoptRunning(h, 'task-exec-held-queue');
    h.enqueue('saved follow-up', 'saved-held');
    assert.equal(h.queued().length, 1);
    h.send({ type: 'chat.abort', requestId: 'stop-held' });
    await h.waitFor(() => h.aborts.length === 1);
    await h.waitFor(() => residentBindingsDb.getByTaskId('task-exec-held-queue')?.status === 'stopped');
    assert.equal(sessionRuntimeDb.get(h.sessionId).queueHeld, true);

    // The user explicitly sends a new message while the saved queue is held:
    // it is admitted, but the saved queue stays held for an explicit resume.
    h.send({ type: 'chat.send', content: 'explicit turn', options: { model: 'gpt-5' } });
    await h.waitFor(() => h.runs.length === 2);
    assert.equal(sessionRuntimeDb.get(h.sessionId).queueHeld, true);

    await h.finishCurrent();
    await h.waitFor(() => residentBindingsDb.getByTaskId('task-exec-held-queue')?.terminal?.cause === 'completed');
    const stopped = residentBindingsDb.getByTaskId('task-exec-held-queue')!;
    assert.equal(stopped.status, 'stopped');
    assert.equal(stopped.terminal?.alert, true);

    // The saved entry still waits for the user; it is never auto-run.
    assert.equal(h.queued().length, 1);
    await dispatchQueuedMessages(h.runtime, { sessionId: h.sessionId });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(h.runs.length, 2);
    assert.equal(h.queued().length, 1);
  });
});

test('a non-held saved queue still auto-continues without a false stopped episode', async () => {
  await harness(async (h) => {
    h.send({ type: 'chat.send', content: 'first turn', options: { model: 'gpt-5' } });
    await h.waitFor(() => h.runs.length === 1);
    await adoptRunning(h, 'task-exec-auto-queue');
    h.enqueue('queued follow-up', 'saved-auto');
    assert.equal(h.queued().length, 1);

    await h.finishCurrent();
    // The dispatched queued turn stays open, so the pass is not awaited.
    void dispatchQueuedMessages(h.runtime, { sessionId: h.sessionId });
    await h.waitFor(() => h.runs.length === 2);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(h.queued().length, 0);
    const running = residentBindingsDb.getByTaskId('task-exec-auto-queue')!;
    assert.equal(running.status, 'running');
    assert.equal(running.terminal, null);

    await h.finishCurrent();
    await dispatchQueuedMessages(h.runtime, { sessionId: h.sessionId });
    await h.waitFor(() => residentBindingsDb.getByTaskId('task-exec-auto-queue')?.terminal?.cause === 'completed');
  });
});

test('a deferred Worker wake-up yields to a user turn without settling the resident episode', async () => {
  await harness(async (h) => {
    // The resident episode ends its native turn with an explicit Worker handoff.
    h.send({ type: 'chat.send', content: 'first turn', options: { model: 'gpt-5' } });
    await h.waitFor(() => h.runs.length === 1);
    await adoptRunning(h, 'task-worker-defer');
    h.runs.at(-1)!.writer.send({
      ...createCompleteMessage({
        provider: 'codex', sessionId: 'native-exec-thread', exitCode: 0, aborted: false, workerHandoff: true,
      }),
      goalActive: false,
      stopping: false,
    });
    await h.finishCurrent();
    const waiting = residentBindingsDb.getByTaskId('task-worker-defer')!;
    assert.equal(waiting.status, 'running');
    assert.equal(waiting.terminal, null);

    // The user's turn wins the gate after the pre-check and before turn/start.
    let gateChecks = 0;
    const finalGuard = () => {
      gateChecks += 1;
      return gateChecks === 1;
    };
    const deferred = await runDetachedChatTurn({
      sessionId: h.sessionId,
      userId: h.userId,
      content: 'Worker result: done',
      workerSource: {
        batchId: 'batch-1',
        results: [{ workerId: 'worker-1', runId: 'run-1', status: 'completed', summary: 'done' }],
      },
      finalGuard,
    }, { runtime: h.runtime });

    assert.equal(deferred.started, false);
    assert.equal(deferred.error, 'The Worker wake-up was deferred until the session is idle.');
    // The reservation is released to clients, but it is neither a Stop nor a terminal.
    const replayed = chatRunRegistry.getSnapshot(h.sessionId)!;
    assert.equal(replayed.deferred, true);
    assert.equal(replayed.aborted, true);
    assert.equal(residentBindingsDb.getByTaskId('task-worker-defer')?.status, 'running');
    assert.equal(residentBindingsDb.getByTaskId('task-worker-defer')?.terminal, null);
    // It never replaced the waiting episode's execution identity.
    assert.equal(residentBindingsDb.getByTaskId('task-worker-defer')?.executionId, waiting.executionId);
    h.host.onSessionSettled(h.sessionId);
    assert.equal(residentBindingsDb.getByTaskId('task-worker-defer')?.status, 'running');

    // The next real user turn opens an ordinary run and settles the episode.
    h.send({ type: 'chat.send', content: 'user turn', options: { model: 'gpt-5' } });
    await h.waitFor(() => h.runs.length === 2);
    await h.finishCurrent();
    await dispatchQueuedMessages(h.runtime, { sessionId: h.sessionId });
    await h.waitFor(() => residentBindingsDb.getByTaskId('task-worker-defer')?.status === 'stopped');
    const settled = residentBindingsDb.getByTaskId('task-worker-defer')!;
    assert.equal(settled.terminal?.cause, 'completed');
  });
});

test('a failed app-server stop keeps the resident handoff wait and the confirmed retry settles it silently', async () => {
  await harness(async (h) => {
    h.send({ type: 'chat.send', content: 'first turn', options: { model: 'gpt-5' } });
    await h.waitFor(() => h.runs.length === 1);
    const adopted = await h.host.handleRequest('adopt', {
      taskId: 'task-app-server-stop',
      sessionId: h.sessionId,
    }) as { binding: { runtime: { provider: string } } };
    assert.equal(adopted.binding.runtime.provider, 'codex');
    assert.equal(residentBindingsDb.getByTaskId('task-app-server-stop')?.runtime, 'app-server');
    // The native turn ends in an explicit Worker handoff, so the host holds a wait.
    h.runs.at(-1)!.writer.send({
      ...createCompleteMessage({
        provider: 'codex', sessionId: 'native-exec-thread', exitCode: 0, aborted: false, workerHandoff: true,
      }),
      goalActive: false,
      stopping: false,
    });
    await h.finishCurrent();
    const waiting = residentBindingsDb.getByTaskId('task-app-server-stop')!;
    assert.equal(waiting.status, 'running');
    assert.equal(waiting.terminal, null);

    // A stop that cannot confirm keeps its failure and the waiting episode.
    h.controlOutcomes.push('reject');
    h.send({ type: 'chat.control', requestId: 'stop-failed', control: { action: 'stop-app-server' } });
    await h.waitFor(() => h.frames.some((frame) => frame.requestId === 'stop-failed'));
    assert.deepEqual(h.controlCalls, ['stop-app-server']);
    const failed = h.frames.find((frame) => frame.requestId === 'stop-failed')!;
    assert.equal(failed.kind, 'control_result');
    assert.equal(failed.ok, false);
    const afterFailure = residentBindingsDb.getByTaskId('task-app-server-stop')!;
    assert.equal(afterFailure.status, 'running');
    assert.equal(afterFailure.terminal, null);
    assert.equal(afterFailure.executionId, waiting.executionId);

    // The confirmed stop settles that same wait as a silent user stop.
    h.controlOutcomes.push('resolve');
    h.send({ type: 'chat.control', requestId: 'stop-ok', control: { action: 'stop-app-server' } });
    await h.waitFor(() => h.frames.some((frame) => frame.requestId === 'stop-ok'));
    assert.deepEqual(h.controlCalls, ['stop-app-server', 'stop-app-server']);
    const stopped = h.frames.find((frame) => frame.requestId === 'stop-ok')!;
    assert.equal(stopped.ok, true);
    const settled = residentBindingsDb.getByTaskId('task-app-server-stop')!;
    assert.equal(settled.status, 'stopped');
    assert.equal(settled.terminal?.cause, 'user_stopped');
    assert.equal(settled.terminal?.alert, false);
    assert.equal(sessionRuntimeDb.get(h.sessionId).queueHeld, true);
  }, { appServer: true });
});

/** Ends the current native turn with the explicit Worker handoff terminal. */
function handOffToWorker(h: Harness): void {
  h.runs.at(-1)!.writer.send({
    ...createCompleteMessage({
      provider: 'codex', sessionId: 'native-exec-thread', exitCode: 0, aborted: false, workerHandoff: true,
    }),
    goalActive: false,
    stopping: false,
  });
}

test('chat.abort after an app-server Worker handoff settles that episode silently and a restart never continues', async () => {
  await harness(async (h) => {
    h.send({ type: 'chat.send', content: 'first turn', options: { model: 'gpt-5' } });
    await h.waitFor(() => h.runs.length === 1);
    await h.host.handleRequest('adopt', { taskId: 'task-abort-handoff', sessionId: h.sessionId });
    handOffToWorker(h);
    await h.finishCurrent();
    const waiting = residentBindingsDb.getByTaskId('task-abort-handoff')!;
    assert.equal(waiting.status, 'running');
    assert.equal(waiting.terminal, null);

    // The real composer Stop frame arrives while the app-server is idle: the
    // captured run already completed, so only the host can settle the episode.
    h.send({ type: 'chat.abort', requestId: 'stop-handoff' });
    await h.waitFor(() => h.frames.some((frame) => frame.requestId === 'stop-handoff'));
    const result = h.frames.find((frame) => frame.requestId === 'stop-handoff')!;
    assert.equal(result.kind, 'control_result');
    assert.equal(result.ok, true);
    assert.deepEqual(h.aborts, [h.sessionId]);

    const stopped = residentBindingsDb.getByTaskId('task-abort-handoff')!;
    assert.equal(stopped.status, 'stopped');
    assert.equal(stopped.executionId, waiting.executionId);
    assert.equal(stopped.terminal?.cause, 'user_stopped');
    assert.equal(stopped.terminal?.alert, false);
    assert.equal(sessionRuntimeDb.get(h.sessionId).queueHeld, true);

    // The stop started no turn, and the wait no longer keeps the episode open.
    h.host.onSessionSettled(h.sessionId);
    assert.equal(residentBindingsDb.getByTaskId('task-abort-handoff')?.status, 'stopped');
    assert.equal(h.runs.length, 1);

    // A restart never continues an episode the confirmed Stop already ended.
    await h.stopModule();
    chatRunRegistry.clearAll();
    const restarted = createProjectSchedulerModule({ runtime: h.runtime });
    restarted.initialize();
    await restarted.recover();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(h.runs.length, 1);
    await restarted.shutdown();
  }, { appServer: true });
});

test('a Stop that arrives while the turn still runs covers a handoff during its round trip', async () => {
  await harness(async (h) => {
    h.send({ type: 'chat.send', content: 'first turn', options: { model: 'gpt-5' } });
    await h.waitFor(() => h.runs.length === 1);
    await h.host.handleRequest('adopt', { taskId: 'task-abort-race', sessionId: h.sessionId });
    const running = residentBindingsDb.getByTaskId('task-abort-race')!;
    assert.equal(running.status, 'running');

    const release = h.holdAbort();
    h.send({ type: 'chat.abort', requestId: 'stop-race' });
    await h.waitFor(() => h.aborts.length === 1);
    // The native turn hands off to its Worker while the abort is still in flight.
    handOffToWorker(h);
    await h.finishCurrent();
    assert.equal(residentBindingsDb.getByTaskId('task-abort-race')?.status, 'running');

    release();
    await h.waitFor(() => h.frames.some((frame) => frame.requestId === 'stop-race'));
    const result = h.frames.find((frame) => frame.requestId === 'stop-race')!;
    assert.equal(result.ok, true);
    const settled = residentBindingsDb.getByTaskId('task-abort-race')!;
    assert.equal(settled.status, 'stopped');
    // The stop settled the execution it was aimed at, not a later one.
    assert.equal(settled.executionId, running.executionId);
    assert.equal(settled.terminal?.cause, 'user_stopped');
    assert.equal(settled.terminal?.alert, false);
    assert.equal(sessionRuntimeDb.get(h.sessionId).queueHeld, true);
  }, { appServer: true });
});

test('an unconfirmed foreground Stop keeps the handoff wait, and the confirmed retry settles it once', async () => {
  await harness(async (h) => {
    h.send({ type: 'chat.send', content: 'first turn', options: { model: 'gpt-5' } });
    await h.waitFor(() => h.runs.length === 1);
    await h.host.handleRequest('adopt', { taskId: 'task-abort-retry', sessionId: h.sessionId });
    handOffToWorker(h);
    await h.finishCurrent();
    const waiting = residentBindingsDb.getByTaskId('task-abort-retry')!;
    assert.equal(waiting.status, 'running');

    h.abortOutcomes.push('reject');
    h.send({ type: 'chat.abort', requestId: 'stop-unconfirmed' });
    await h.waitFor(() => h.frames.some((frame) => frame.requestId === 'stop-unconfirmed'));
    const failed = h.frames.find((frame) => frame.requestId === 'stop-unconfirmed')!;
    assert.equal(failed.ok, false);
    assert.equal(failed.code, 'STOP_NOT_CONFIRMED');
    const afterFailure = residentBindingsDb.getByTaskId('task-abort-retry')!;
    assert.equal(afterFailure.status, 'running');
    assert.equal(afterFailure.terminal, null);
    assert.equal(afterFailure.executionId, waiting.executionId);
    // The wait still guards the episode from an ordinary settle.
    h.host.onSessionSettled(h.sessionId);
    assert.equal(residentBindingsDb.getByTaskId('task-abort-retry')?.status, 'running');

    // The confirmed retry settles that same waiting execution silently.
    h.send({ type: 'chat.abort', requestId: 'stop-confirmed' });
    await h.waitFor(() => h.frames.some((frame) => frame.requestId === 'stop-confirmed'));
    const confirmed = h.frames.find((frame) => frame.requestId === 'stop-confirmed')!;
    assert.equal(confirmed.ok, true);
    const settled = residentBindingsDb.getByTaskId('task-abort-retry')!;
    assert.equal(settled.status, 'stopped');
    assert.equal(settled.executionId, waiting.executionId);
    assert.equal(settled.terminal?.cause, 'user_stopped');
    assert.equal(settled.terminal?.alert, false);
  }, { appServer: true });
});
