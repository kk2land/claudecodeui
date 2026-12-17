import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  closeConnection,
  getConnection,
  initializeDatabase,
  residentBindingsDb,
  residentRotationDb,
  scheduledMessagesDb,
  sessionDraftsDb,
  sessionsDb,
  userDb,
} from '@/modules/database/index.js';
import {
  dispatchDueScheduledMessages,
  dispatchQueuedMessages,
} from '@/modules/scheduled-messages/index.js';
import {
  chatRunRegistry,
  connectedClients,
  handleChatConnection,
  runDetachedChatTurn,
  startResidentContinueTurn,
} from '@/modules/websocket/index.js';
import {
  RESIDENT_HISTORY_CLEANING_CODE,
  RESIDENT_HISTORY_CLEANING_MESSAGE,
} from '@/shared/index.js';
import type {
  AnyRecord,
  CodexSessionState,
  ProviderRuntimeGateway,
} from '@/shared/index.js';

import { createResidentHostService } from '../resident-host.service.js';

const NOW = Date.parse('2026-12-16T12:00:00Z');
const DAY = 86_400_000;
const TASK_ID = 'task-history-guard';
const SETTINGS = {
  enabled: true,
  maxSizeMB: 102_400,
  maxAgeHours: 8_760,
  historyDays: 7,
  historyMaxMB: 500,
  memoryKB: 128,
};

type Gate = {
  promise: Promise<void>;
  release: () => void;
};

function createGate(): Gate {
  let release: (() => void) | null = null;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release: () => release?.() };
}

type TestRuntime = {
  runtime: ProviderRuntimeGateway;
  states: Map<string, CodexSessionState>;
  runs: Array<{ sessionId: string; content: string; options: AnyRecord }>;
  controls: Array<{ action: string }>;
  aborts: string[];
};

function createRuntime(): TestRuntime {
  const states = new Map<string, CodexSessionState>();
  const runs: TestRuntime['runs'] = [];
  const controls: TestRuntime['controls'] = [];
  const aborts: string[] = [];
  const idle = (): CodexSessionState => ({
    runtime: 'app-server',
    mode: 'default',
    turnId: null,
    phase: 'idle',
    goal: null,
    questions: [],
    queueHeld: false,
    workerEnabled: false,
  } as CodexSessionState);
  const runtime = {
    hasRuntime: () => true,
    hasBackgroundWork: () => false,
    getState: (_provider: string, sessionId: string) => states.get(sessionId) ?? idle(),
    isQueueBlocked: (sessionId: string) => Boolean(states.get(sessionId)?.queueHeld),
    getPendingApprovalsForSession: () => [],
    resolveToolApproval: () => {},
    stopBackgroundTask: async () => false,
    async abort(_provider: string, sessionId: string) {
      aborts.push(sessionId);
      return true;
    },
    async control(_provider: string, sessionId: string, action: AnyRecord) {
      controls.push({ action: String(action.action) });
      return states.get(sessionId) ?? idle();
    },
    async run(_provider: string, content: string, options: AnyRecord) {
      runs.push({ sessionId: String(options.sessionId), content, options });
      (options.onTurnStarting as (() => void) | undefined)?.();
      (options.onInputAccepted as (() => void) | undefined)?.();
    },
    steer: async () => true,
  };
  return { runtime: runtime as unknown as ProviderRuntimeGateway, states, runs, controls, aborts };
}

function createSocket(): EventEmitter & { readyState: number; frames: AnyRecord[]; send(text: string): void } {
  const socket = Object.assign(new EventEmitter(), {
    readyState: 1,
    frames: [] as AnyRecord[],
    send(text: string) {
      this.frames.push(JSON.parse(text) as AnyRecord);
    },
  });
  return socket;
}

const settle = () => new Promise((resolve) => { setTimeout(resolve, 20); });

async function withDatabase(run: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'history-cleanup-guard-'));
  const previous = process.env.DATABASE_PATH;
  closeConnection();
  process.env.DATABASE_PATH = path.join(root, 'auth.db');
  chatRunRegistry.clearAll();
  try {
    await initializeDatabase();
    await run(root);
  } finally {
    connectedClients.clear();
    chatRunRegistry.clearAll();
    closeConnection();
    if (previous === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = previous;
    await rm(root, { recursive: true, force: true });
  }
}

function addHistorySession(
  root: string,
  sessionId: string,
  nativeId: string,
  rotatedAt: string,
  taskId = TASK_ID,
): void {
  sessionsDb.createAppSession(sessionId, 'codex', root, sessionId);
  sessionsDb.assignProviderSessionId(sessionId, nativeId);
  getConnection().prepare(
    `INSERT INTO resident_rotation_history (
       session_id, task_id, provider_session_id, rotated_at, size_bytes,
       original, retired, reused, updated_at
     ) VALUES (?, ?, ?, ?, 1024, 0, 1, 0, ?)`,
  ).run(sessionId, taskId, nativeId, rotatedAt, new Date(NOW).toISOString());
}

function addHistoryBinding(root: string): void {
  sessionsDb.createAppSession('current-session', 'codex', root, 'Current');
  sessionsDb.assignProviderSessionId('current-session', 'native-current');
  residentBindingsDb.insert({
    taskId: TASK_ID,
    sessionId: 'current-session',
    projectId: '',
    name: 'Current',
    provider: 'codex',
    providerSessionId: 'native-current',
    enabled: true,
    visible: true,
    status: 'stopped',
    executionId: null,
    stopCause: null,
    terminal: null,
    permissionMode: null,
    sandboxMode: null,
    model: null,
    effort: null,
    runtime: 'app-server',
    rotationEnabled: true,
    rotationCount: 3,
  });
}

async function configureHostAndWaitForDelete(
  root: string,
  testRuntime: TestRuntime,
  deleteCodexThread: (threadId: string) => Promise<void>,
): Promise<{
  host: ReturnType<typeof createResidentHostService>;
  maintenance: Promise<void>;
}> {
  const host = createResidentHostService({
    runtime: testRuntime.runtime,
    isPluginEnabled: () => true,
    emitEvent: () => undefined,
    continueTurn: () => ({ accepted: false, reason: 'unavailable', error: 'not used' }),
    requestQueueDispatch: () => undefined,
    announceSession: () => undefined,
    announceSessionRemoved: () => undefined,
    deleteCodexThread,
    invalidateSessionHistory: () => undefined,
    now: () => NOW,
    rotationScanIntervalMs: 3_600_000,
  });
  host.initialize();
  await host.handleRequest('configureRotation', { settings: SETTINGS });
  const maintenance = host.runRotationMaintenance();
  return { host, maintenance };
}

test('rotation history cleanup owns the deleting session until native delete and index cleanup finish', async () => {
  await withDatabase(async (root) => {
    const testRuntime = createRuntime();
    const userId = Number(userDb.createUser('history-guard', 'hash').id);
    addHistoryBinding(root);
    const expired = new Date(NOW - 10 * DAY).toISOString();
    addHistorySession(root, 'a-queued-first', 'native-queued-first', expired);
    addHistorySession(root, 'b-cleaning', 'native-cleaning', expired);
    addHistorySession(root, 'c-queued-during', 'native-queued-during', expired);
    addHistorySession(root, 'd-stale-reused', 'native-stale', expired);
    addHistorySession(root, 'e-owner-changed', 'native-owner', expired);
    sessionsDb.createAppSession('other-session', 'codex', root, 'Other');
    sessionsDb.assignProviderSessionId('other-session', 'native-other');
    // A message queued before cleanup protects that row from deletion.
    sessionDraftsDb.enqueueChatMessage(userId, 'a-queued-first', {
      content: 'queued before cleanup',
      options: {},
      attachments: [],
    }, 'queued-first');

    const gate = createGate();
    let deleteStartedResolve: (() => void) | null = null;
    const deleteStarted = new Promise<void>((resolve) => { deleteStartedResolve = resolve; });
    const deletedThreads: string[] = [];
    const { host, maintenance } = await configureHostAndWaitForDelete(root, testRuntime, async (threadId) => {
      deletedThreads.push(threadId);
      if (threadId === 'native-cleaning') {
        deleteStartedResolve?.();
        await gate.promise;
      }
    });

    try {
      await deleteStarted;
      assert.equal(chatRunRegistry.isHistoryCleaning('b-cleaning'), true);
      assert.equal(chatRunRegistry.isHistoryCleaning('a-queued-first'), false);
      assert.equal(chatRunRegistry.isHistoryCleaning('c-queued-during'), false);
      assert.equal(chatRunRegistry.isHistoryCleaning('other-session'), false);

      const socket = createSocket();
      handleChatConnection(socket as never, { user: { id: userId } } as never, {
        runtime: testRuntime.runtime,
      });
      const send = (data: AnyRecord) => socket.emit('message', JSON.stringify(data));

      // Every WebSocket entry that could send or start work on the cleaning
      // session refuses with the fixed code and message and keeps its ticket.
      send({
        type: 'chat.send',
        sessionId: 'b-cleaning',
        content: 'not sent',
        options: { clientMessageId: 'client-draft-1' },
      });
      await settle();
      const sendError = socket.frames.find((frame) => frame.kind === 'protocol_error')!;
      assert.equal(sendError.code, RESIDENT_HISTORY_CLEANING_CODE);
      assert.equal(sendError.error, RESIDENT_HISTORY_CLEANING_MESSAGE);
      assert.equal(sendError.clientMessageId, 'client-draft-1');
      assert.equal(sendError.sessionId, 'b-cleaning');
      assert.equal(chatRunRegistry.getRun('b-cleaning'), undefined);
      assert.equal(testRuntime.runs.some((run) => run.sessionId === 'b-cleaning'), false);
      assert.equal(sessionDraftsDb.hasQueuedMessages('b-cleaning'), false);

      send({
        type: 'chat.steer',
        sessionId: 'b-cleaning',
        messageId: '11111111-1111-4111-8111-111111111111',
        content: 'not steered',
      });
      await settle();
      const steerError = socket.frames.at(-1)!;
      assert.equal(steerError.code, RESIDENT_HISTORY_CLEANING_CODE);
      assert.equal(steerError.error, RESIDENT_HISTORY_CLEANING_MESSAGE);
      assert.equal(steerError.messageId, '11111111-1111-4111-8111-111111111111');

      send({
        type: 'chat.edit-send',
        sessionId: 'b-cleaning',
        anchorId: 'anchor-1',
        content: 'not edited',
        options: { clientMessageId: 'client-draft-edit' },
      });
      await settle();
      const editError = socket.frames.at(-1)!;
      assert.equal(editError.code, RESIDENT_HISTORY_CLEANING_CODE);
      assert.equal(editError.error, RESIDENT_HISTORY_CLEANING_MESSAGE);
      assert.equal(editError.clientMessageId, 'client-draft-edit');

      send({
        type: 'chat.control',
        sessionId: 'b-cleaning',
        requestId: 'control-request-1',
        control: {
          action: 'steer',
          messageId: '22222222-2222-4222-8222-222222222222',
          expectedTurnId: 'turn-1',
        },
      });
      await settle();
      const controlError = socket.frames.at(-1)!;
      assert.equal(controlError.kind, 'control_result');
      assert.equal(controlError.ok, false);
      assert.equal(controlError.code, RESIDENT_HISTORY_CLEANING_CODE);
      assert.equal(controlError.error, RESIDENT_HISTORY_CLEANING_MESSAGE);
      assert.equal(controlError.requestId, 'control-request-1');
      assert.equal(testRuntime.controls.length, 0);
      assert.equal(sessionDraftsDb.hasQueuedMessages('b-cleaning'), false);

      send({
        type: 'chat.side_question',
        sessionId: 'b-cleaning',
        sideQuestionId: 'side-question-1',
        question: 'still there?',
      });
      await settle();
      const sideError = socket.frames.find((frame) => frame.kind === 'side_question')!;
      assert.equal(sideError.phase, 'error');
      assert.equal(sideError.code, RESIDENT_HISTORY_CLEANING_CODE);
      assert.equal(sideError.error, RESIDENT_HISTORY_CLEANING_MESSAGE);
      assert.equal(sideError.sideQuestionId, 'side-question-1');

      const detached = await runDetachedChatTurn({
        sessionId: 'b-cleaning',
        userId,
        content: 'detached not sent',
      }, { runtime: testRuntime.runtime });
      assert.equal(detached.started, false);
      assert.equal(detached.error, RESIDENT_HISTORY_CLEANING_MESSAGE);

      const continued = startResidentContinueTurn({
        sessionId: 'b-cleaning',
        userId,
      }, { runtime: testRuntime.runtime });
      assert.equal(continued.accepted, false);
      assert.equal(continued.error, RESIDENT_HISTORY_CLEANING_MESSAGE);

      assert.equal(await dispatchQueuedMessages(testRuntime.runtime, { sessionId: 'b-cleaning' }), 0);
      assert.equal(sessionDraftsDb.hasQueuedMessages('b-cleaning'), false);
      assert.equal(testRuntime.runs.some((run) => run.sessionId === 'b-cleaning'), false);

      // Another session is not globally blocked, including its queued dispatch.
      send({
        type: 'chat.send',
        sessionId: 'other-session',
        content: 'other session works',
        options: { clientMessageId: 'other-draft' },
      });
      await settle();
      assert.equal(testRuntime.runs.some((run) => run.sessionId === 'other-session'), true);
      sessionDraftsDb.enqueueChatMessage(userId, 'other-session', {
        content: 'other queued works',
        options: {},
        attachments: [],
      }, 'other-queued');
      assert.equal(await dispatchQueuedMessages(testRuntime.runtime, { sessionId: 'other-session' }), 1);
      assert.equal(sessionDraftsDb.hasQueuedMessages('other-session'), false);

      // A short turn that already ran and finished on a later stale-snapshot
      // row marks its history reused; cleanup must re-read and skip it.
      const staleRun = chatRunRegistry.startRun({
        appSessionId: 'd-stale-reused',
        provider: 'codex',
        providerSessionId: 'native-stale',
        connection: null,
        userId,
      });
      assert.ok(staleRun);
      chatRunRegistry.completeRunIfCurrent(staleRun, { exitCode: 0 });
      assert.equal(residentRotationDb.getHistoryBySession('d-stale-reused')?.reused, true);

      // A queue added while an earlier row is awaiting its native delete must
      // be seen by the re-read before this row is deleted.
      sessionDraftsDb.enqueueChatMessage(userId, 'c-queued-during', {
        content: 'queued during cleanup',
        options: {},
        attachments: [],
      }, 'queued-during');

      // Ownership moved while the first row was awaiting its native delete.
      getConnection().prepare(
        'UPDATE resident_rotation_history SET task_id = ? WHERE session_id = ?',
      ).run('another-task', 'e-owner-changed');

      gate.release();
      await maintenance;

      assert.deepEqual(deletedThreads, ['native-cleaning']);
      assert.equal(sessionsDb.getSessionById('b-cleaning'), null);
      assert.equal(chatRunRegistry.isHistoryCleaning('b-cleaning'), false);
      assert.ok(sessionsDb.getSessionById('a-queued-first'));
      assert.equal(sessionDraftsDb.hasQueuedMessages('a-queued-first'), true);
      assert.ok(sessionsDb.getSessionById('c-queued-during'));
      assert.equal(sessionDraftsDb.hasQueuedMessages('c-queued-during'), true);
      assert.ok(sessionsDb.getSessionById('d-stale-reused'));
      assert.ok(sessionsDb.getSessionById('e-owner-changed'));
      assert.equal(residentRotationDb.getHistoryBySession('e-owner-changed')?.taskId, 'another-task');
    } finally {
      await host.shutdown();
    }
  });
});

test('rotation history cleanup skips pending scheduled messages before and during cleanup', async () => {
  await withDatabase(async (root) => {
    const testRuntime = createRuntime();
    const userId = Number(userDb.createUser('history-scheduled-guard', 'hash').id);
    addHistoryBinding(root);
    const expired = new Date(NOW - 10 * DAY).toISOString();
    addHistorySession(root, 'a-scheduled-before', 'native-scheduled-before', expired);
    addHistorySession(root, 'b-clean-now', 'native-clean-now', expired);
    addHistorySession(root, 'c-scheduled-during', 'native-scheduled-during', expired);
    sessionsDb.createAppSession('other-session', 'codex', root, 'Other');
    sessionsDb.assignProviderSessionId('other-session', 'native-other');

    scheduledMessagesDb.create({
      userId,
      sessionId: 'a-scheduled-before',
      content: 'due schedule before cleanup',
      options: {},
      scheduledFor: new Date(NOW - 60_000),
    });

    const gate = createGate();
    let deleteStartedResolve: (() => void) | null = null;
    const deleteStarted = new Promise<void>((resolve) => { deleteStartedResolve = resolve; });
    const deletedThreads: string[] = [];
    const { host, maintenance } = await configureHostAndWaitForDelete(root, testRuntime, async (threadId) => {
      deletedThreads.push(threadId);
      if (threadId === 'native-clean-now') {
        deleteStartedResolve?.();
        await gate.promise;
      }
    });

    try {
      await deleteStarted;
      assert.equal(chatRunRegistry.isHistoryCleaning('b-clean-now'), true);

      scheduledMessagesDb.create({
        userId,
        sessionId: 'c-scheduled-during',
        content: 'scheduled after cleanup started',
        options: {},
        scheduledFor: new Date(NOW + 60_000),
      });
      scheduledMessagesDb.create({
        userId,
        sessionId: 'other-session',
        content: 'other session schedule',
        options: {},
        scheduledFor: new Date(NOW + 60_000),
      });

      gate.release();
      await maintenance;

      assert.deepEqual(deletedThreads, ['native-clean-now']);
      assert.ok(sessionsDb.getSessionById('a-scheduled-before'));
      assert.equal(sessionsDb.getSessionById('b-clean-now'), null);
      assert.ok(sessionsDb.getSessionById('c-scheduled-during'));
      assert.ok(sessionsDb.getSessionById('other-session'));
      assert.equal(scheduledMessagesDb.hasPendingForSession('a-scheduled-before'), true);
      assert.equal(scheduledMessagesDb.hasPendingForSession('c-scheduled-during'), true);
      assert.equal(scheduledMessagesDb.hasPendingForSession('other-session'), true);

      assert.equal(await dispatchDueScheduledMessages(testRuntime.runtime, new Date(NOW)), 1);
      assert.deepEqual(testRuntime.runs.map((run) => run.sessionId), ['a-scheduled-before']);
      assert.equal(scheduledMessagesDb.listForSession(userId, 'a-scheduled-before')[0]?.status, 'sent');
      assert.equal(scheduledMessagesDb.hasPendingForSession('c-scheduled-during'), true);
      assert.equal(scheduledMessagesDb.hasPendingForSession('other-session'), true);
    } finally {
      await host.shutdown();
    }
  });
});

test('rotation history cleanup releases the session marker when native deletion fails', async () => {
  await withDatabase(async (root) => {
    const testRuntime = createRuntime();
    const userId = Number(userDb.createUser('history-guard-fail', 'hash').id);
    addHistoryBinding(root);
    addHistorySession(root, 'd-fail', 'native-fail', new Date(NOW - 10 * DAY).toISOString());

    const { host, maintenance } = await configureHostAndWaitForDelete(root, testRuntime, async () => {
      throw new Error('native thread delete failed');
    });
    try {
      await maintenance;
      assert.equal(chatRunRegistry.isHistoryCleaning('d-fail'), false);
      assert.ok(sessionsDb.getSessionById('d-fail'));
      assert.ok(residentRotationDb.getHistoryBySession('d-fail'));

      // The released session accepts a message again.
      const socket = createSocket();
      handleChatConnection(socket as never, { user: { id: userId } } as never, {
        runtime: testRuntime.runtime,
      });
      socket.emit('message', JSON.stringify({
        type: 'chat.send',
        sessionId: 'd-fail',
        content: 'after failed cleanup',
        options: { clientMessageId: 'after-fail' },
      }));
      await settle();
      assert.equal(socket.frames.some((frame) => frame.kind === 'protocol_error'), false);
      assert.equal(testRuntime.runs.some((run) => run.sessionId === 'd-fail'), true);
    } finally {
      await host.shutdown();
    }
  });
});
