import assert from 'node:assert/strict';
import { mkdtemp, rm, truncate, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  closeConnection,
  getConnection,
  initializeDatabase,
  residentBindingsDb,
  residentRotationDb,
  sessionRuntimeDb,
  sessionsDb,
} from '@/modules/database/index.js';
import { createProjectSchedulerModule } from '@/modules/project-scheduler/index.js';
import { chatRunRegistry, startResidentRotationTurn } from '@/modules/websocket/index.js';
import { createCompleteMessage } from '@/shared/index.js';
import type {
  AnyRecord,
  CodexSessionState,
  ProviderRuntimeGateway,
  ResidentRotationSettings,
} from '@/shared/index.js';
import { AppError } from '@/shared/utils.js';

import { createResidentHostService } from '../resident-host.service.js';
import {
  DEFAULT_ROTATION_SCAN_INTERVAL_MS,
  readRotationSettings,
} from '../resident-rotation.service.js';
import { createStageLogService } from '../stage-log.service.js';

const DAY = 86_400_000;
const NOW = Date.parse('2026-12-16T12:00:00Z');
const SETTINGS: ResidentRotationSettings = {
  enabled: true,
  maxSizeMB: 1,
  maxAgeHours: 24,
  historyDays: 7,
  historyMaxMB: 500,
  memoryKB: 1,
};

type TestRuntime = ProviderRuntimeGateway & {
  states: Map<string, CodexSessionState>;
  backgroundWork: Set<string>;
  controls: Array<{ action: string; expectedTurnId?: string }>;
  aborts: string[];
  runs: Array<{ content: string; options: AnyRecord }>;
  abortOutcome: boolean;
  candidateGate: { promise: Promise<void>; release: () => void } | null;
  finishCandidate: ((writer: {
    setSessionId?(sessionId: string): void;
    send(message: unknown): void;
  }, sessionId: string) => void) | null;
};

function createRuntime(): TestRuntime {
  const states = new Map<string, CodexSessionState>();
  const backgroundWork = new Set<string>();
  const controls: TestRuntime['controls'] = [];
  const aborts: string[] = [];
  const runs: TestRuntime['runs'] = [];
  let candidateGate: TestRuntime['candidateGate'] = null;
  const runtime = {
    states,
    backgroundWork,
    controls,
    aborts,
    runs,
    abortOutcome: true,
    candidateGate,
    finishCandidate: null as TestRuntime['finishCandidate'],
    hasRuntime: () => true,
    hasBackgroundWork: (sessionId: string) => backgroundWork.has(sessionId),
    getState: (_provider: string, sessionId: string) => states.get(sessionId),
    isQueueBlocked: (sessionId: string) => Boolean(states.get(sessionId)?.queueHeld),
    async control(_provider: string, sessionId: string, action: AnyRecord) {
      controls.push({
        action: String(action.action),
        ...(typeof action.expectedTurnId === 'string' ? { expectedTurnId: action.expectedTurnId } : {}),
      });
      return states.get(sessionId) ?? ({ phase: 'idle' } as CodexSessionState);
    },
    async abort(_provider: string, sessionId: string) {
      aborts.push(sessionId);
      return runtime.abortOutcome;
    },
    async run(_provider: string, content: string, options: AnyRecord, writer: {
      setSessionId?(sessionId: string): void;
      send(message: unknown): void;
    }) {
      runs.push({ content, options });
      const nativeId = `native-rotation-${runs.length}`;
      writer.setSessionId?.(nativeId);
      const session = sessionsDb.getSessionById(String(options.sessionId));
      const settings = sessionRuntimeDb.get(String(options.sessionId));
      states.set(String(options.sessionId), {
        runtime: settings.runtime,
        mode: settings.mode,
        turnId: `turn-rotation-${runs.length}`,
        phase: 'running',
        goal: null,
        questions: [],
        queueHeld: false,
        stageLogEnabled: true,
      } as CodexSessionState);
      (options.onTurnStarting as (() => void) | undefined)?.();
      if (runtime.candidateGate) await runtime.candidateGate.promise;
      (options.onInputAccepted as (() => void) | undefined)?.();
      if (runtime.finishCandidate) {
        runtime.finishCandidate(writer, String(options.sessionId));
        return undefined;
      }
      await new Promise<void>(() => undefined);
      return undefined;
    },
  } as unknown as TestRuntime;
  return runtime;
}

function setSessionState(
  runtime: TestRuntime,
  sessionId: string,
  patch: Partial<CodexSessionState> = {},
): void {
  runtime.states.set(sessionId, {
    runtime: 'app-server',
    mode: 'plan',
    turnId: 'turn-old',
    phase: 'idle',
    goal: null,
    questions: [],
    queueHeld: false,
    stageLogEnabled: true,
    ...patch,
  } as CodexSessionState);
}

async function withDatabase(run: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'resident-rotation-'));
  const previous = process.env.DATABASE_PATH;
  closeConnection();
  process.env.DATABASE_PATH = path.join(root, 'auth.db');
  chatRunRegistry.clearAll();
  try {
    await initializeDatabase();
    await run(root);
  } finally {
    chatRunRegistry.clearAll();
    closeConnection();
    if (previous === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = previous;
    await rm(root, { recursive: true, force: true });
  }
}

function createOriginalSession(
  root: string,
  sessionId = 'rotation-original',
  nativeId = 'native-original',
): {
  sessionId: string;
  nativeId: string;
  jsonlPath: string;
} {
  const jsonlPath = path.join(root, `${sessionId}.jsonl`);
  sessionsDb.createAppSession(sessionId, 'codex', root, 'Rotation Task');
  sessionsDb.assignProviderSessionId(sessionId, nativeId);
  sessionsDb.createSession(nativeId, 'codex', root, 'Rotation Task', undefined, undefined, jsonlPath, 'appServer');
  sessionRuntimeDb.update(sessionId, {
    runtime: 'app-server',
    mode: 'plan',
    queueHeld: false,
    modelSelection: { modelProvider: 'openai', model: 'gpt-5' },
  });
  return { sessionId, nativeId, jsonlPath };
}

function admitOldRun(sessionId: string, nativeId: string) {
  const run = chatRunRegistry.startRun({
    appSessionId: sessionId,
    provider: 'codex',
    providerSessionId: nativeId,
    connection: null,
    userId: null,
    dispatch: {
      origin: 'foreground',
      permissionMode: 'acceptEdits',
      sandboxMode: 'workspace-write',
      model: 'gpt-5',
      effort: 'high',
      runtimeMode: 'app-server',
      cwd: '/tmp/rotation-cwd',
    },
  });
  assert.ok(run);
  return run;
}

type Announcement = { kind: 'upsert' | 'removed'; sessionId: string };

function createAnnouncingRotationHost(
  runtime: TestRuntime,
  announcements: Announcement[],
  deleteCodexThread?: (threadId: string) => Promise<void>,
) {
  const host = createResidentHostService({
    runtime,
    isPluginEnabled: () => true,
    emitEvent: () => undefined,
    continueTurn: () => ({ accepted: false, reason: 'unavailable', error: 'not used' }),
    startRotationTurn: (input) => startResidentRotationTurn(
      input,
      { runtime, notifyQueueChanged: () => undefined },
    ),
    deleteCodexThread,
    requestQueueDispatch: () => undefined,
    announceSession: (sessionId) => announcements.push({ kind: 'upsert', sessionId }),
    announceSessionRemoved: (sessionId) => announcements.push({ kind: 'removed', sessionId }),
    now: () => NOW,
    rotationScanIntervalMs: 3_600_000,
  });
  host.initialize();
  return host;
}

async function completeHostRotation(input: {
  root: string;
  host: ReturnType<typeof createResidentHostService>;
  runtime: TestRuntime;
  announcements: Announcement[];
  taskId: string;
  sessionId: string;
  nativeId: string;
  jsonlPath: string;
  visible: boolean;
}) {
  await writeFile(input.jsonlPath, Buffer.alloc(1024 * 1024 + 1, 'a'));
  await input.host.handleRequest('configureRotation', {
    settings: { ...SETTINGS, maxSizeMB: 1, memoryKB: 128 },
  });
  const oldRun = admitOldRun(input.sessionId, input.nativeId);
  setSessionState(input.runtime, input.sessionId, { phase: 'running' });
  await input.host.handleRequest('adopt', { taskId: input.taskId, sessionId: input.sessionId });
  if (!input.visible) {
    await input.host.handleRequest('setVisible', { taskId: input.taskId, visible: false });
  }
  input.announcements.length = 0;
  await input.host.runRotationMaintenance();
  const accepted = input.host.handleRotationStageLog(input.sessionId, {
    content: 'handoff',
    status: 'rotation_handoff',
    data: { goal: 'goal', progress: 'progress', nextStep: 'next', rules: '', processedCursor: '' },
  });
  assert.equal(accepted?.accepted, true);
  oldRun.writer.send(createCompleteMessage({
    provider: 'codex',
    sessionId: input.sessionId,
    exitCode: 0,
    aborted: false,
  }));
  input.host.onSessionSettled(input.sessionId);
  for (let attempt = 0; attempt < 200
    && residentBindingsDb.getByTaskId(input.taskId)?.sessionId === input.sessionId; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  return residentBindingsDb.getByTaskId(input.taskId)!;
}

test('rotation steers app-server, requires strict handoff memory, starts a hidden fresh session, and switches both ids', async () => {
  await withDatabase(async (root) => {
    const { sessionId, nativeId, jsonlPath } = createOriginalSession(root);
    await writeFile(jsonlPath, Buffer.alloc(1024 * 1024 + 1, 'a'));
    const runtime = createRuntime();
    const module = createProjectSchedulerModule({ runtime });
    module.initialize();
    try {
      await module.host.handleRequest('configureRotation', { settings: SETTINGS });
      const oldRun = admitOldRun(sessionId, nativeId);
      setSessionState(runtime, sessionId, { phase: 'running' });
      await module.host.handleRequest('adopt', { taskId: 'task-rotation', sessionId });

      await module.host.runRotationMaintenance();
      assert.deepEqual(runtime.controls[0], { action: 'steer', expectedTurnId: 'turn-old' });
      assert.ok(residentRotationDb.getHandoff('task-rotation'));

      // A normal stage log with similar keys is not a handoff memory.
      const ordinary = module.host.handleRotationStageLog(sessionId, {
        content: 'progress',
        status: 'ok',
        data: { goal: 'g', progress: 'p', nextStep: 'n' },
      });
      assert.equal(ordinary?.pending, true);
      assert.equal(residentRotationDb.getHandoff('task-rotation')?.memory, null);

      // Missing required nextStep and oversized memory are rejected, not truncated.
      const missing = module.host.handleRotationStageLog(sessionId, {
        content: 'handoff',
        status: 'rotation_handoff',
        data: { goal: 'goal', progress: 'progress' },
      });
      assert.equal(missing?.pending, true);
      const missingRuleFields = module.host.handleRotationStageLog(sessionId, {
        content: 'handoff',
        status: 'rotation_handoff',
        data: { goal: 'goal', progress: 'progress', nextStep: 'next' },
      });
      assert.equal(missingRuleFields?.pending, true);
      const oversized = module.host.handleRotationStageLog(sessionId, {
        content: 'handoff',
        status: 'rotation_handoff',
        data: {
          goal: 'goal',
          progress: 'x'.repeat(1200),
          nextStep: 'next',
          rules: '',
          processedCursor: '',
        },
      });
      assert.equal(oversized?.accepted, false);
      assert.match(String(oversized?.error), /缩减/);

      const accepted = module.host.handleRotationStageLog(sessionId, {
        content: 'handoff',
        status: 'rotation_handoff',
        data: {
          goal: 'ship rotation',
          progress: 'old turn done',
          nextStep: 'run focused tests',
          rules: 'do not repeat completed work',
          processedCursor: 'step-3',
        },
      });
      assert.equal(accepted?.accepted, true);

      oldRun.writer.send(createCompleteMessage({
        provider: 'codex',
        sessionId,
        exitCode: 0,
        aborted: false,
      }));
      module.host.onSessionSettled(sessionId);

      let gateResolve: (() => void) | null = null;
      runtime.candidateGate = {
        promise: new Promise<void>((resolve) => { gateResolve = resolve; }),
        release: () => gateResolve?.(),
      };
      for (let attempt = 0; attempt < 200 && runtime.runs.length === 0; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      assert.equal(runtime.runs.length, 1);
      const candidateSessionId = residentRotationDb.getHandoff('task-rotation')?.candidateSessionId;
      assert.ok(candidateSessionId);
      const candidateRow = sessionsDb.getSessionById(candidateSessionId!);
      assert.ok(candidateRow);
      assert.equal(sessionsDb.isSessionVisibleToUser(candidateRow!), false);
      assert.match(runtime.runs[0].content, /ship rotation/);
      assert.match(runtime.runs[0].content, /不要自动重跑已完成的工作/);
      assert.equal(runtime.runs[0].options.userTurn, true);

      runtime.candidateGate.release();
      for (let attempt = 0; attempt < 200
        && residentBindingsDb.getByTaskId('task-rotation')?.sessionId === sessionId; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      const binding = residentBindingsDb.getByTaskId('task-rotation')!;
      assert.notEqual(binding.sessionId, sessionId);
      assert.equal(binding.providerSessionId, 'native-rotation-1');
      assert.equal(binding.executionId, chatRunRegistry.getRun(candidateSessionId!)?.executionId);
      assert.equal(binding.rotationCount, 1);
      assert.equal(binding.rotationEnabled, true);
      assert.equal(binding.rotationError, null);
      assert.equal(binding.visible, true);
      assert.equal(binding.cwd, '/tmp/rotation-cwd');
      assert.equal(runtime.aborts.length, 0, 'the old turn is never interrupted');

      const newSession = sessionsDb.getSessionById(binding.sessionId)!;
      assert.equal(newSession.custom_name, 'Rotation Task');
      assert.equal(newSession.model, 'gpt-5');
      assert.equal(newSession.effort, 'high');
      assert.equal(newSession.permission_mode, 'acceptEdits');
      const newSettings = sessionRuntimeDb.get(binding.sessionId);
      assert.equal(newSettings.runtime, 'app-server');
      assert.equal(newSettings.mode, 'plan');
      assert.deepEqual(newSettings.modelSelection, { modelProvider: 'openai', model: 'gpt-5' });
      assert.equal(sessionsDb.isSessionVisibleToUser(newSession), true);
      assert.equal(sessionsDb.isSessionVisibleToUser(sessionsDb.getSessionById(sessionId)!), false);

      const detail = await module.host.handleRequest('rotationDetail', { taskId: 'task-rotation' }) as {
        memory: string;
        history: Array<{ sessionId: string; rotatedAt: string; sizeBytes: number; original: boolean }>;
      };
      assert.match(detail.memory, /ship rotation/);
      assert.equal(detail.history[0].sessionId, sessionId);
      assert.equal(detail.history[0].original, true);
      assert.equal(detail.history[0].sizeBytes, 1024 * 1024 + 1);
      assert.ok(!Number.isNaN(Date.parse(detail.history[0].rotatedAt)));
    } finally {
      await module.shutdown();
    }
  });
});

test('rotation IPC accepts zero maxAgeHours as unlimited and keeps other thresholds positive', () => {
  const unlimited = readRotationSettings({
    settings: { ...SETTINGS, maxAgeHours: 0 },
  });
  assert.equal(unlimited.maxAgeHours, 0);

  for (const maxAgeHours of [1, 8_760]) {
    assert.equal(
      readRotationSettings({ settings: { ...SETTINGS, maxAgeHours } }).maxAgeHours,
      maxAgeHours,
    );
  }

  for (const settings of [
    { ...SETTINGS, maxAgeHours: -1 },
    { ...SETTINGS, maxAgeHours: 1.5 },
    { ...SETTINGS, maxAgeHours: 8_761 },
    { ...SETTINGS, maxAgeHours: '0' },
    { ...SETTINGS, maxSizeMB: 0 },
    { ...SETTINGS, historyDays: 0 },
    { ...SETTINGS, historyMaxMB: 0 },
    { ...SETTINGS, memoryKB: 0 },
  ]) {
    assert.throws(
      () => readRotationSettings({ settings }),
      (error: unknown) => error instanceof AppError
        && error.code === 'invalid_request'
        && error.statusCode === 400,
    );
  }
});

test('rotation and resume use settings tightened before the switch instead of the old binding snapshot', async () => {
  await withDatabase(async (root) => {
    const { sessionId, nativeId, jsonlPath } = createOriginalSession(root);
    await writeFile(jsonlPath, Buffer.alloc(1024 * 1024 + 1, 'a'));
    sessionsDb.setSessionModel(sessionId, 'gpt-5');
    sessionsDb.setSessionEffort(sessionId, 'high');
    sessionsDb.setSessionPermissionMode(sessionId, 'bypassPermissions');
    const runtime = createRuntime();
    const module = createProjectSchedulerModule({ runtime });
    module.initialize();
    try {
      await module.host.handleRequest('configureRotation', { settings: SETTINGS });
      const oldRun = chatRunRegistry.startRun({
        appSessionId: sessionId,
        provider: 'codex',
        providerSessionId: nativeId,
        connection: null,
        userId: null,
        dispatch: {
          origin: 'foreground',
          permissionMode: 'bypassPermissions',
          sandboxMode: null,
          model: 'gpt-5',
          effort: 'high',
          runtimeMode: 'app-server',
          cwd: root,
        },
      });
      assert.ok(oldRun);
      setSessionState(runtime, sessionId, { phase: 'running' });
      await module.host.handleRequest('adopt', { taskId: 'task-tighten', sessionId });
      await module.host.runRotationMaintenance();
      assert.ok(residentRotationDb.getHandoff('task-tighten'));

      // The user tightens permissions and changes model, effort, runtime and
      // mode while the rotation handoff is still waiting for the old turn.
      sessionsDb.setSessionPermissionMode(sessionId, 'default');
      sessionsDb.setSessionModel(sessionId, 'gpt-5-mini');
      sessionsDb.setSessionEffort(sessionId, 'low');
      sessionRuntimeDb.update(sessionId, {
        runtime: 'sdk',
        mode: 'default',
        modelSelection: { modelProvider: 'other', model: 'gpt-5-mini' },
      });

      const accepted = module.host.handleRotationStageLog(sessionId, {
        content: 'handoff',
        status: 'rotation_handoff',
        data: {
          goal: 'ship rotation',
          progress: 'old turn done',
          nextStep: 'run focused tests',
          rules: '',
          processedCursor: '',
        },
      });
      assert.equal(accepted?.accepted, true);

      runtime.finishCandidate = (writer, candidateSessionId) => {
        writer.send(createCompleteMessage({
          provider: 'codex',
          sessionId: candidateSessionId,
          exitCode: 0,
          aborted: false,
        }));
      };
      oldRun.writer.send(createCompleteMessage({
        provider: 'codex',
        sessionId,
        exitCode: 0,
        aborted: false,
      }));
      module.host.onSessionSettled(sessionId);
      for (let attempt = 0; attempt < 200
        && residentBindingsDb.getByTaskId('task-tighten')?.rotationCount !== 1; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }

      assert.equal(runtime.runs.length, 1);
      assert.equal(runtime.runs[0].options.permissionMode, 'default');
      assert.equal(runtime.runs[0].options.model, 'gpt-5-mini');
      assert.equal(runtime.runs[0].options.effort, 'low');
      assert.equal(runtime.runs[0].options.cwd, root);

      const binding = residentBindingsDb.getByTaskId('task-tighten')!;
      assert.notEqual(binding.sessionId, sessionId);
      assert.equal(binding.permissionMode, 'default');
      assert.equal(binding.model, 'gpt-5-mini');
      assert.equal(binding.effort, 'low');
      assert.equal(binding.runtime, 'sdk');
      assert.equal(binding.mode, 'default');
      assert.equal(binding.modelProvider, 'other');
      const candidateSession = sessionsDb.getSessionById(binding.sessionId)!;
      assert.equal(candidateSession.permission_mode, 'default');
      assert.equal(candidateSession.model, 'gpt-5-mini');
      assert.equal(candidateSession.effort, 'low');
      const candidateSettings = sessionRuntimeDb.get(binding.sessionId);
      assert.equal(candidateSettings.runtime, 'sdk');
      assert.equal(candidateSettings.mode, 'default');
      assert.deepEqual(candidateSettings.modelSelection, {
        modelProvider: 'other',
        model: 'gpt-5-mini',
      });

      for (let attempt = 0; attempt < 200
        && residentBindingsDb.getByTaskId('task-tighten')?.status === 'running'; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      const stopped = residentBindingsDb.getByTaskId('task-tighten')!;
      assert.equal(stopped.status, 'stopped');

      // A later change before resume must win over both the binding and the
      // candidate's original settings.
      sessionsDb.setSessionPermissionMode(stopped.sessionId, 'acceptEdits');
      sessionsDb.setSessionModel(stopped.sessionId, 'gpt-5-nano');
      sessionRuntimeDb.update(stopped.sessionId, {
        modelSelection: { modelProvider: 'other', model: 'gpt-5-nano' },
      });
      runtime.finishCandidate = null;
      const continued = await module.host.handleRequest('continue', {
        taskId: 'task-tighten',
      }) as { result: { accepted: boolean } };
      assert.equal(continued.result.accepted, true);
      for (let attempt = 0; attempt < 200 && runtime.runs.length < 2; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      assert.equal(runtime.runs[1]?.options.permissionMode, 'acceptEdits');
      assert.equal(runtime.runs[1]?.options.model, 'gpt-5-nano');
      assert.equal(runtime.runs[1]?.options.effort, 'low');
    } finally {
      await module.shutdown();
    }
  });
});

test('missing stage_log MCP disables rotation without interrupting and requires a reload before re-enabling', async () => {
  await withDatabase(async (root) => {
    const { sessionId, nativeId, jsonlPath } = createOriginalSession(root);
    await writeFile(jsonlPath, Buffer.alloc(1024 * 1024 + 1, 'a'));
    const runtime = createRuntime();
    const module = createProjectSchedulerModule({ runtime });
    module.initialize();
    try {
      await module.host.handleRequest('configureRotation', { settings: SETTINGS });
      const oldRun = admitOldRun(sessionId, nativeId);
      setSessionState(runtime, sessionId, { phase: 'running', stageLogEnabled: false });
      const adopted = await module.host.handleRequest('adopt', {
        taskId: 'task-mcp',
        sessionId,
      }) as { binding: { rotationEnabled?: boolean; rotationError?: string | null } };
      assert.equal(adopted.binding.rotationEnabled, false);
      assert.match(adopted.binding.rotationError ?? '', /stage_log MCP.*重新加载/);

      await assert.rejects(
        module.host.handleRequest('setRotation', { taskId: 'task-mcp', enabled: true }),
        (error: unknown) => {
          assert.ok(error instanceof AppError);
          assert.equal(error.code, 'rotation_mcp_unavailable');
          assert.equal(error.statusCode, 409);
          assert.equal(
            error.message,
            '当前 app-server 会话未加载 stage_log MCP，无法轮换；已保留原会话，请重新加载后再试。',
          );
          return true;
        },
      );
      assert.equal(residentBindingsDb.getByTaskId('task-mcp')?.rotationEnabled, false);

      // After a real reload, the accepted thread reports the stage-log server.
      setSessionState(runtime, sessionId, { phase: 'running', stageLogEnabled: true });
      await module.host.handleRequest('setRotation', { taskId: 'task-mcp', enabled: true });

      // A later loaded thread without the MCP is stopped at the scan gate.
      setSessionState(runtime, sessionId, { phase: 'running', stageLogEnabled: false });
      await module.host.runRotationMaintenance();
      assert.equal(residentRotationDb.getHandoff('task-mcp'), null);
      assert.equal(runtime.controls.length, 0);
      assert.equal(runtime.aborts.length, 0);
      const unavailable = residentBindingsDb.getByTaskId('task-mcp')!;
      assert.equal(unavailable.sessionId, sessionId);
      assert.equal(unavailable.rotationEnabled, false);
      assert.match(unavailable.rotationError ?? '', /stage_log MCP.*重新加载/);

      setSessionState(runtime, sessionId, { phase: 'running', stageLogEnabled: true });
      await module.host.handleRequest('setRotation', { taskId: 'task-mcp', enabled: true });
      await module.host.runRotationMaintenance();
      assert.deepEqual(runtime.controls[0], { action: 'steer', expectedTurnId: 'turn-old' });
      assert.ok(residentRotationDb.getHandoff('task-mcp'));
      assert.equal(runtime.aborts.length, 0);
    } finally {
      await module.shutdown();
    }
  });
});

test('enabling rotation refuses a retired provider without changing stored history', async () => {
  await withDatabase(async () => {
    const sessionId = 'rotation-retired-dsh';
    sessionsDb.createAppSession(sessionId, 'dsh', path.join('dsh-project'), 'Retired DSH');
    sessionsDb.assignProviderSessionId(sessionId, 'native-retired-dsh');
    residentBindingsDb.insert({
      taskId: 'task-retired',
      sessionId,
      projectId: '',
      name: 'Retired DSH',
      provider: 'dsh',
      providerSessionId: 'native-retired-dsh',
      enabled: true,
      visible: true,
      status: 'running',
      executionId: 'exec-retired-dsh',
      stopCause: null,
      terminal: null,
      permissionMode: null,
      sandboxMode: null,
      model: 'gw/model',
      effort: null,
      runtime: null,
    });
    const runtime = createRuntime();
    const module = createProjectSchedulerModule({ runtime });
    module.initialize();
    try {
      const before = residentBindingsDb.getByTaskId('task-retired')!;
      await assert.rejects(
        module.host.handleRequest('setRotation', { taskId: 'task-retired', enabled: true }),
        (error: unknown) => {
          assert.ok(error instanceof AppError);
          assert.equal(error.code, 'unsupported_provider');
          assert.equal(error.statusCode, 409);
          assert.equal(
            error.message,
            'This resident task uses an Agent that is no longer available; remove it to clean up.',
          );
          return true;
        },
      );
      assert.deepEqual(residentBindingsDb.getByTaskId('task-retired'), before);
      const session = sessionsDb.getSessionById(sessionId)!;
      assert.equal(session.provider, 'dsh');
      assert.equal(session.session_id, sessionId);
    } finally {
      await module.shutdown();
    }
  });
});

test('a rotation candidate that finishes before the switch replays the full terminal gate', async () => {
  for (const scenario of ['quick', 'worker', 'background'] as const) {
    await withDatabase(async (root) => {
      const { sessionId, nativeId } = createOriginalSession(root);
      const runtime = createRuntime();
      const module = createProjectSchedulerModule({ runtime });
      module.initialize();
      try {
        await module.host.handleRequest('configureRotation', { settings: SETTINGS });
        const oldRun = admitOldRun(sessionId, nativeId);
        setSessionState(runtime, sessionId, { phase: 'running' });
        await module.host.handleRequest('adopt', {
          taskId: `task-candidate-${scenario}`,
          sessionId,
        });
        residentRotationDb.createHandoff({
          taskId: `task-candidate-${scenario}`,
          generation: 0,
          sessionId,
          providerSessionId: nativeId,
          executionId: oldRun.executionId,
          requestedAt: new Date().toISOString(),
        });
        residentRotationDb.updateHandoff(`task-candidate-${scenario}`, {
          status: 'memory_received',
          memory: JSON.stringify({
            goal: 'g',
            rules: '',
            progress: 'p',
            processedCursor: '',
            nextStep: 'n',
          }),
        });
        runtime.finishCandidate = (writer, candidateSessionId) => {
          if (scenario === 'background') runtime.backgroundWork.add(candidateSessionId);
          writer.send(createCompleteMessage({
            provider: 'codex',
            sessionId: candidateSessionId,
            exitCode: 0,
            aborted: false,
            ...(scenario === 'worker' ? { workerHandoff: true } : {}),
          }));
        };
        oldRun.writer.send(createCompleteMessage({
          provider: 'codex',
          sessionId,
          exitCode: 0,
          aborted: false,
        }));
        module.host.onSessionSettled(sessionId);

        for (let attempt = 0; attempt < 200
          && residentBindingsDb.getByTaskId(`task-candidate-${scenario}`)?.sessionId === sessionId;
          attempt += 1) {
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
        await new Promise((resolve) => setTimeout(resolve, 0));
        const switched = residentBindingsDb.getByTaskId(`task-candidate-${scenario}`)!;
        assert.notEqual(switched.sessionId, sessionId);
        assert.equal(switched.rotationCount, 1);

        if (scenario === 'quick') {
          assert.equal(switched.status, 'stopped');
          assert.equal(switched.terminal?.cause, 'completed');
          assert.equal(switched.terminal?.alert, true);
        } else {
          assert.equal(switched.status, 'running');
          assert.equal(switched.terminal, null);
          if (scenario === 'worker') {
            module.host.onSessionSettled(switched.sessionId);
            assert.equal(residentBindingsDb.getByTaskId(switched.taskId)?.status, 'running');
            const wake = chatRunRegistry.startRun({
              appSessionId: switched.sessionId,
              provider: 'codex',
              providerSessionId: switched.providerSessionId,
              connection: null,
              userId: null,
              dispatch: {
                origin: 'foreground',
                permissionMode: null,
                sandboxMode: null,
                model: null,
                effort: null,
                runtimeMode: 'app-server',
              },
            });
            assert.ok(wake);
            wake.writer.send(createCompleteMessage({
              provider: 'codex',
              sessionId: switched.sessionId,
              exitCode: 0,
              aborted: false,
            }));
            module.host.onSessionSettled(switched.sessionId);
          } else {
            runtime.backgroundWork.delete(switched.sessionId);
            module.host.onSessionSettled(switched.sessionId);
          }
          const settled = residentBindingsDb.getByTaskId(switched.taskId)!;
          assert.equal(settled.status, 'stopped');
          assert.equal(settled.terminal?.cause, 'completed');
        }
      } finally {
        await module.shutdown();
      }
    });
  }
});

test('a candidate stop that is not confirmed keeps the hidden candidate and handoff instead of dropping it', async () => {
  await withDatabase(async (root) => {
    const { sessionId, nativeId } = createOriginalSession(root);
    const runtime = createRuntime();
    const module = createProjectSchedulerModule({ runtime });
    module.initialize();
    try {
      await module.host.handleRequest('configureRotation', { settings: SETTINGS });
      const oldRun = admitOldRun(sessionId, nativeId);
      setSessionState(runtime, sessionId);
      await module.host.handleRequest('adopt', { taskId: 'task-stop', sessionId });
      residentRotationDb.createHandoff({
        taskId: 'task-stop',
        generation: 0,
        sessionId,
        providerSessionId: nativeId,
        executionId: oldRun.executionId,
        requestedAt: new Date().toISOString(),
      });
      residentRotationDb.updateHandoff('task-stop', {
        status: 'memory_received',
        memory: JSON.stringify({ goal: 'g', rules: '', progress: 'p', processedCursor: '', nextStep: 'n' }),
      });
      oldRun.writer.send(createCompleteMessage({ provider: 'codex', sessionId, exitCode: 0, aborted: false }));
      let gateResolve: (() => void) | null = null;
      runtime.candidateGate = {
        promise: new Promise<void>((resolve) => { gateResolve = resolve; }),
        release: () => gateResolve?.(),
      };
      module.host.onSessionSettled(sessionId);
      for (let attempt = 0; attempt < 200 && runtime.runs.length === 0; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      const candidateId = residentRotationDb.getHandoff('task-stop')?.candidateSessionId;
      assert.ok(candidateId);
      runtime.abortOutcome = false;
      await assert.rejects(
        module.host.handleRequest('stop', { taskId: 'task-stop' }),
        (error: unknown) => error instanceof AppError && error.code === 'stop_failed',
      );
      assert.ok(residentRotationDb.getHandoff('task-stop'));
      assert.equal(chatRunRegistry.isProcessing(candidateId!), true);
      assert.equal(sessionsDb.getSessionById(candidateId!)?.isArchived, 0);

      runtime.abortOutcome = true;
      await module.host.handleRequest('stop', { taskId: 'task-stop' });
      assert.equal(residentRotationDb.getHandoff('task-stop'), null);
      assert.equal(chatRunRegistry.isProcessing(candidateId!), false);
      assert.equal(sessionsDb.getSessionById(candidateId!)?.isArchived, 1);
    } finally {
      await module.shutdown();
    }
  });
});

test('stopping while a rotation candidate is starting cancels it without switching the binding', async () => {
  await withDatabase(async (root) => {
    const { sessionId, nativeId } = createOriginalSession(root);
    const runtime = createRuntime();
    const module = createProjectSchedulerModule({ runtime });
    module.initialize();
    try {
      await module.host.handleRequest('configureRotation', { settings: SETTINGS });
      const oldRun = admitOldRun(sessionId, nativeId);
      setSessionState(runtime, sessionId);
      await module.host.handleRequest('adopt', { taskId: 'task-stop-rotation', sessionId });
      residentRotationDb.createHandoff({
        taskId: 'task-stop-rotation',
        generation: 0,
        sessionId,
        providerSessionId: nativeId,
        executionId: oldRun.executionId,
        requestedAt: new Date().toISOString(),
      });
      residentRotationDb.updateHandoff('task-stop-rotation', {
        status: 'memory_received',
        memory: JSON.stringify({
          goal: 'g',
          rules: '',
          progress: 'p',
          processedCursor: '',
          nextStep: 'n',
        }),
      });
      let gateResolve: (() => void) | null = null;
      runtime.candidateGate = {
        promise: new Promise<void>((resolve) => { gateResolve = resolve; }),
        release: () => gateResolve?.(),
      };
      oldRun.writer.send(createCompleteMessage({
        provider: 'codex',
        sessionId,
        exitCode: 0,
        aborted: false,
      }));
      module.host.onSessionSettled(sessionId);
      for (let attempt = 0; attempt < 200 && runtime.runs.length === 0; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      const candidateId = residentRotationDb.getHandoff('task-stop-rotation')?.candidateSessionId;
      assert.ok(candidateId);

      // The original turn already settled. Only the candidate may be aborted;
      // an old-session abort refusal must not prevent the task from stopping.
      runtime.abort = async (_provider: string, targetSessionId: string) => {
        runtime.aborts.push(targetSessionId);
        return targetSessionId !== sessionId;
      };
      await module.host.handleRequest('stop', { taskId: 'task-stop-rotation' });

      const binding = residentBindingsDb.getByTaskId('task-stop-rotation')!;
      assert.equal(binding.status, 'stopped');
      assert.equal(binding.terminal?.cause, 'user_stopped');
      assert.equal(binding.sessionId, sessionId);
      assert.equal(binding.providerSessionId, nativeId);
      assert.equal(residentRotationDb.getHandoff('task-stop-rotation'), null);
      assert.equal(sessionsDb.getSessionById(candidateId!)?.isArchived, 1);
      assert.deepEqual(runtime.aborts, [candidateId]);
    } finally {
      await module.shutdown();
    }
  });
});

test('exec rotation uses stage_log without steer and alerts on timeout while preserving the running turn', async () => {
  await withDatabase(async (root) => {
    const { sessionId, nativeId } = createOriginalSession(root);
    const runtime = createRuntime();
    const logs = createStageLogService();
    let clock = NOW;
    const host = createResidentHostService({
      runtime,
      isPluginEnabled: () => true,
      emitEvent: () => undefined,
      continueTurn: () => ({ accepted: false, reason: 'unavailable', error: 'not used' }),
      requestQueueDispatch: () => undefined,
      announceSession: () => undefined,
      announceSessionRemoved: () => undefined,
      logSystem: (input) => { logs.recordSystem(input); },
      logs: (query) => logs.list(query),
      now: () => clock,
      rotationHandoffTimeoutMs: 1_000,
      rotationScanIntervalMs: 3_600_000,
    });
    host.initialize();
    try {
      residentBindingsDb.insert({
        taskId: 'task-exec-rotation',
        sessionId,
        projectId: '',
        name: 'Exec rotation',
        provider: 'codex',
        providerSessionId: nativeId,
        enabled: true,
        visible: true,
        status: 'running',
        executionId: null,
        stopCause: null,
        terminal: null,
        permissionMode: null,
        sandboxMode: null,
        model: null,
        effort: null,
        runtime: 'sdk',
        rotationEnabled: true,
        generationStartedAt: new Date(NOW - 2 * 3_600_000).toISOString(),
      });
      chatRunRegistry.startRun({
        appSessionId: sessionId,
        provider: 'codex',
        providerSessionId: nativeId,
        connection: null,
        userId: null,
        dispatch: {
          origin: 'resident',
          permissionMode: null,
          sandboxMode: null,
          model: null,
          effort: null,
          runtimeMode: 'sdk',
        },
      });
      runtime.states.set(sessionId, {
        runtime: 'sdk',
        mode: 'default',
        turnId: 'turn-exec',
        phase: 'running',
        goal: null,
        questions: [],
        queueHeld: false,
      } as CodexSessionState);
      await host.handleRequest('configureRotation', {
        settings: { ...SETTINGS, maxAgeHours: 1, maxSizeMB: 102400, memoryKB: 128 },
      });
      await host.runRotationMaintenance();
      assert.equal(runtime.controls.length, 0, 'exec is not steered');
      const pending = host.handleRotationStageLog(sessionId, {
        content: 'progress',
        status: 'ok',
      });
      assert.equal(pending?.pending, true);

      clock = NOW + 2_000;
      await host.runRotationMaintenance();
      assert.equal(residentRotationDb.getHandoff('task-exec-rotation')?.status, 'timed_out');
      const binding = residentBindingsDb.getByTaskId('task-exec-rotation')!;
      assert.equal(binding.status, 'running');
      assert.equal(binding.sessionId, sessionId);
      assert.match(binding.rotationError ?? '', /超时/);
      assert.equal(runtime.aborts.length, 0);
      assert.equal(chatRunRegistry.isProcessing(sessionId), true);
    } finally {
      await host.shutdown();
    }
  });
});

async function adoptRunningRotationTask(
  host: ReturnType<typeof createResidentHostService>,
  runtime: TestRuntime,
  taskId: string,
  session: { sessionId: string; nativeId: string },
  generationStartedAt?: number,
): Promise<void> {
  admitOldRun(session.sessionId, session.nativeId);
  setSessionState(runtime, session.sessionId, { phase: 'running' });
  await host.handleRequest('adopt', { taskId, sessionId: session.sessionId });
  if (generationStartedAt !== undefined) {
    residentBindingsDb.update(taskId, {
      generationStartedAt: new Date(generationStartedAt).toISOString(),
    });
  }
}

test('rotation scan ignores age at zero hours while exact size and positive hours still trigger', async () => {
  await withDatabase(async (root) => {
    const sizeSession = createOriginalSession(root, 'rotation-size', 'native-size');
    const ageSession = createOriginalSession(root, 'rotation-age', 'native-age');
    await writeFile(sizeSession.jsonlPath, '');
    await truncate(sizeSession.jsonlPath, 200 * 1024 * 1024 - 1);
    await writeFile(ageSession.jsonlPath, '');

    let clock = NOW;
    const runtime = createRuntime();
    const host = createResidentHostService({
      runtime,
      isPluginEnabled: () => true,
      emitEvent: () => undefined,
      continueTurn: () => ({ accepted: false, reason: 'unavailable', error: 'not used' }),
      requestQueueDispatch: () => undefined,
      announceSession: () => undefined,
      announceSessionRemoved: () => undefined,
      now: () => clock,
      rotationScanIntervalMs: 3_600_000,
    });
    host.initialize();
    try {
      await host.handleRequest('configureRotation', {
        settings: { ...SETTINGS, maxSizeMB: 200, maxAgeHours: 0, memoryKB: 128 },
      });
      await adoptRunningRotationTask(
        host,
        runtime,
        'task-size-limit',
        sizeSession,
        NOW - 10 * 365 * DAY,
      );
      await adoptRunningRotationTask(
        host,
        runtime,
        'task-age-limit',
        ageSession,
        NOW - 59 * 60_000,
      );

      await host.runRotationMaintenance();
      assert.equal(residentRotationDb.getHandoff('task-size-limit'), null);
      assert.equal(residentRotationDb.getHandoff('task-age-limit'), null);

      await truncate(sizeSession.jsonlPath, 200 * 1024 * 1024);
      await host.runRotationMaintenance();
      assert.ok(residentRotationDb.getHandoff('task-size-limit'));
      assert.equal(residentRotationDb.getHandoff('task-age-limit'), null);

      await host.handleRequest('configureRotation', {
        settings: { ...SETTINGS, maxSizeMB: 200, maxAgeHours: 1, memoryKB: 128 },
      });
      await host.runRotationMaintenance();
      assert.equal(residentRotationDb.getHandoff('task-age-limit'), null);

      clock = NOW + 60_000;
      await host.runRotationMaintenance();
      assert.ok(residentRotationDb.getHandoff('task-age-limit'));
      assert.equal(
        runtime.controls.filter((control) => control.action === 'steer').length,
        2,
      );
    } finally {
      await host.shutdown();
    }
  });
});

test('rotation maintenance timer uses the ten-minute default interval', async (t) => {
  await withDatabase(async (root) => {
    const { sessionId, nativeId, jsonlPath } = createOriginalSession(root, 'rotation-timer');
    await writeFile(jsonlPath, '');
    await truncate(jsonlPath, 200 * 1024 * 1024);

    const runtime = createRuntime();
    const host = createResidentHostService({
      runtime,
      isPluginEnabled: () => true,
      emitEvent: () => undefined,
      continueTurn: () => ({ accepted: false, reason: 'unavailable', error: 'not used' }),
      requestQueueDispatch: () => undefined,
      announceSession: () => undefined,
      announceSessionRemoved: () => undefined,
      now: () => NOW,
    });
    await host.handleRequest('configureRotation', {
      settings: { ...SETTINGS, maxSizeMB: 200, maxAgeHours: 0, memoryKB: 128 },
    });
    await adoptRunningRotationTask(host, runtime, 'task-timer', { sessionId, nativeId });

    assert.equal(DEFAULT_ROTATION_SCAN_INTERVAL_MS, 600_000);
    t.mock.timers.enable({ apis: ['setInterval'] });
    host.initialize();
    try {
      t.mock.timers.tick(599_999);
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(residentRotationDb.getHandoff('task-timer'), null);

      t.mock.timers.tick(1);
      for (let attempt = 0;
        attempt < 100 && !residentRotationDb.getHandoff('task-timer');
        attempt += 1) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      assert.ok(residentRotationDb.getHandoff('task-timer'));
    } finally {
      await host.shutdown();
      t.mock.timers.reset();
    }
  });
});

test('rotation history cleanup deletes eligible oldest rows including the original and protects reused/bound/active', async () => {
  await withDatabase(async (root) => {
    const runtime = createRuntime();
    const deletedThreads: string[] = [];
    const invalidated: string[] = [];
    const logs = createStageLogService();
    const host = createResidentHostService({
      runtime,
      isPluginEnabled: () => true,
      emitEvent: () => undefined,
      continueTurn: () => ({ accepted: false, reason: 'unavailable', error: 'not used' }),
      requestQueueDispatch: () => undefined,
      announceSession: () => undefined,
      announceSessionRemoved: () => undefined,
      logSystem: (input) => { logs.recordSystem(input); },
      logs: (query) => logs.list(query),
      deleteCodexThread: async (threadId) => { deletedThreads.push(threadId); },
      invalidateSessionHistory: (sessionId) => { invalidated.push(sessionId); },
      now: () => NOW,
      rotationScanIntervalMs: 3_600_000,
    });
    host.initialize();
    try {
      const current = createOriginalSession(root, 'current-session');
      residentBindingsDb.insert({
        taskId: 'task-history',
        sessionId: current.sessionId,
        projectId: '',
        name: 'Current',
        provider: 'codex',
        providerSessionId: current.nativeId,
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
        rotationCount: 5,
      });
      const makeSession = (sessionId: string, nativeId: string) => {
        sessionsDb.createAppSession(sessionId, 'codex', root, sessionId);
        sessionsDb.assignProviderSessionId(sessionId, nativeId);
      };
      const addHistory = (
        sessionId: string,
        nativeId: string,
        rotatedAt: string,
        sizeBytes: number,
        flags: { original?: boolean; retired?: boolean; reused?: boolean } = {},
      ) => {
        makeSession(sessionId, nativeId);
        getConnection().prepare(
          `INSERT INTO resident_rotation_history (
             session_id, task_id, provider_session_id, rotated_at, size_bytes,
             original, retired, reused, updated_at
           ) VALUES (?, 'task-history', ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          sessionId,
          nativeId,
          rotatedAt,
          sizeBytes,
          Number(flags.original ?? false),
          Number(flags.retired ?? true),
          Number(flags.reused ?? false),
          new Date(NOW).toISOString(),
        );
      };
      addHistory('original-old', 'native-original-old', new Date(NOW - 10 * DAY).toISOString(), 900 * 1024 * 1024, { original: true });
      addHistory('reused-old', 'native-reused-old', new Date(NOW - 10 * DAY).toISOString(), 900 * 1024 * 1024, { retired: false, reused: true });
      addHistory('expired-old', 'native-expired-old', new Date(NOW - 10 * DAY).toISOString(), 10 * 1024 * 1024);
      addHistory('capacity-old', 'native-capacity-old', new Date(NOW - 2 * DAY).toISOString(), 400 * 1024 * 1024);
      addHistory('capacity-new', 'native-capacity-new', new Date(NOW - DAY).toISOString(), 200 * 1024 * 1024);
      addHistory('mapped-changed', 'native-old-map', new Date(NOW - 10 * DAY).toISOString(), 10 * 1024 * 1024);
      sessionsDb.assignProviderSessionId('mapped-changed', 'native-new-map');

      // Another task binding owns this retired session; it must stay.
      addHistory('other-bound', 'native-other-bound', new Date(NOW - 10 * DAY).toISOString(), 10 * 1024 * 1024);
      residentBindingsDb.insert({
        taskId: 'task-other',
        sessionId: 'other-bound',
        projectId: '',
        name: 'Other',
        provider: 'codex',
        providerSessionId: 'native-other-bound',
        enabled: true,
        visible: true,
        status: 'running',
        executionId: null,
        stopCause: null,
        terminal: null,
        permissionMode: null,
        sandboxMode: null,
        model: null,
        effort: null,
        runtime: 'app-server',
        rotationEnabled: false,
      });

      // Active retired sessions are protected too.
      addHistory('active-old', 'native-active-old', new Date(NOW - 10 * DAY).toISOString(), 10 * 1024 * 1024);
      chatRunRegistry.startRun({
        appSessionId: 'active-old',
        provider: 'codex',
        providerSessionId: 'native-active-old',
        connection: null,
        userId: null,
      });

      // No configureRotation in this process yet: cleanup must not run.
      await host.runRotationMaintenance();
      assert.deepEqual(deletedThreads, []);
      await host.handleRequest('configureRotation', {
        settings: {
          ...SETTINGS,
          maxSizeMB: 102400,
          historyDays: 7,
          historyMaxMB: 500,
          memoryKB: 128,
        },
      });
      await host.runRotationMaintenance();
      assert.deepEqual(deletedThreads.sort(), [
        'native-capacity-old',
        'native-expired-old',
        'native-original-old',
      ]);
      assert.deepEqual(invalidated.sort(), ['capacity-old', 'expired-old', 'original-old']);
      assert.equal(sessionsDb.getSessionById('expired-old'), null);
      assert.equal(sessionsDb.getSessionById('capacity-old'), null);
      assert.ok(sessionsDb.getSessionById('capacity-new'));
      assert.equal(sessionsDb.getSessionById('original-old'), null);
      assert.ok(sessionsDb.getSessionById('reused-old'));
      assert.ok(sessionsDb.getSessionById('other-bound'));
      assert.ok(sessionsDb.getSessionById('active-old'));
      assert.equal(residentRotationDb.getHistoryBySession('mapped-changed')?.reused, true);

      // A later run in a retired generation is explicit reuse, not merely a
      // history view (last_opened_at alone never clears the cleanup flag).
      chatRunRegistry.startRun({
        appSessionId: 'capacity-new',
        provider: 'codex',
        providerSessionId: 'native-capacity-new',
        connection: null,
        userId: null,
      });
      const reused = residentRotationDb.getHistoryBySession('capacity-new')!;
      assert.equal(reused.reused, true);
      assert.equal(reused.retired, false);
      assert.equal(sessionsDb.isSessionVisibleToUser(sessionsDb.getSessionById('capacity-new')!), true);

      await host.handleRequest('remove', { taskId: 'task-history' });
      assert.equal(sessionsDb.getSessionById('capacity-new')?.isArchived, 0);
    } finally {
      await host.shutdown();
    }
  });
});

test('visible rotation announces old removal and new upsert', async () => {
  await withDatabase(async (root) => {
    const runtime = createRuntime();
    const announcements: Announcement[] = [];
    const host = createAnnouncingRotationHost(runtime, announcements);
    try {
      const original = createOriginalSession(root);
      const binding = await completeHostRotation({
        root,
        host,
        runtime,
        announcements,
        taskId: 'task-visible-rotation',
        sessionId: original.sessionId,
        nativeId: original.nativeId,
        jsonlPath: original.jsonlPath,
        visible: true,
      });
      assert.equal(binding.visible, true);
      assert.deepEqual(announcements, [
        { kind: 'removed', sessionId: original.sessionId },
        { kind: 'upsert', sessionId: binding.sessionId },
      ]);
    } finally {
      await host.shutdown();
    }
  });
});

test('hidden rotation sends no extra removal, re-show upserts the new session, and its retired original is cleaned by age', async () => {
  await withDatabase(async (root) => {
    const runtime = createRuntime();
    const announcements: Announcement[] = [];
    const deletedThreads: string[] = [];
    const host = createAnnouncingRotationHost(runtime, announcements, async (threadId) => {
      deletedThreads.push(threadId);
    });
    try {
      const original = createOriginalSession(root);
      const binding = await completeHostRotation({
        root,
        host,
        runtime,
        announcements,
        taskId: 'task-hidden-rotation',
        sessionId: original.sessionId,
        nativeId: original.nativeId,
        jsonlPath: original.jsonlPath,
        visible: false,
      });
      assert.equal(binding.visible, false);
      assert.deepEqual(announcements, [], 'a never-visible candidate must not be removed again');
      assert.equal(
        sessionsDb.isSessionVisibleToUser(sessionsDb.getSessionById(binding.sessionId)!),
        false,
      );
      assert.equal(residentRotationDb.getHistoryBySession(original.sessionId)?.original, true);
      assert.equal(sessionsDb.deleteSessionById(original.sessionId), false);
      assert.equal(sessionsDb.isProviderSessionResidentProtected('codex', original.nativeId), true);
      setSessionState(runtime, original.sessionId, { phase: 'idle' });

      // Before the retention window expires the retired original stays put.
      await host.runRotationMaintenance();
      assert.deepEqual(deletedThreads, []);
      assert.ok(sessionsDb.getSessionById(original.sessionId));

      getConnection().prepare(
        `UPDATE resident_rotation_history SET rotated_at = ? WHERE session_id = ?`,
      ).run(new Date(NOW - 10 * DAY).toISOString(), original.sessionId);
      await host.runRotationMaintenance();
      assert.deepEqual(deletedThreads, [original.nativeId]);
      assert.equal(sessionsDb.getSessionById(original.sessionId), null);
      assert.equal(residentRotationDb.getHistoryBySession(original.sessionId), null);
      assert.ok(sessionsDb.getSessionById(binding.sessionId));
      assert.equal(sessionsDb.deleteSessionById(binding.sessionId), false);

      announcements.length = 0;
      const shown = await host.handleRequest('setVisible', {
        taskId: 'task-hidden-rotation',
        visible: true,
      }) as { binding: { visible: boolean } };
      assert.equal(shown.binding.visible, true);
      assert.deepEqual(announcements, [{ kind: 'upsert', sessionId: binding.sessionId }]);
      assert.equal(
        sessionsDb.isSessionVisibleToUser(sessionsDb.getSessionById(binding.sessionId)!),
        true,
      );
    } finally {
      await host.shutdown();
    }
  });
});

test('retired original is protected before retention and deleted by capacity while current stays protected', async () => {
  await withDatabase(async (root) => {
    const runtime = createRuntime();
    const deletedThreads: string[] = [];
    const logs = createStageLogService();
    const host = createResidentHostService({
      runtime,
      isPluginEnabled: () => true,
      emitEvent: () => undefined,
      continueTurn: () => ({ accepted: false, reason: 'unavailable', error: 'not used' }),
      requestQueueDispatch: () => undefined,
      announceSession: () => undefined,
      announceSessionRemoved: () => undefined,
      logSystem: (input) => { logs.recordSystem(input); },
      logs: (query) => logs.list(query),
      deleteCodexThread: async (threadId) => { deletedThreads.push(threadId); },
      now: () => NOW,
      rotationScanIntervalMs: 3_600_000,
    });
    host.initialize();
    try {
      const current = createOriginalSession(root, 'current-session');
      residentBindingsDb.insert({
        taskId: 'task-original-capacity',
        sessionId: current.sessionId,
        projectId: '',
        name: 'Current',
        provider: 'codex',
        providerSessionId: current.nativeId,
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
        rotationCount: 1,
      });
      sessionsDb.createAppSession('original-recent', 'codex', root, 'Original');
      sessionsDb.assignProviderSessionId('original-recent', 'native-original-recent');
      getConnection().prepare(
        `INSERT INTO resident_rotation_history (
           session_id, task_id, provider_session_id, rotated_at, size_bytes,
           original, retired, reused, updated_at
         ) VALUES (?, 'task-original-capacity', ?, ?, ?, 1, 1, 0, ?)`,
      ).run(
        'original-recent',
        'native-original-recent',
        new Date(NOW - DAY).toISOString(),
        2 * 1024 * 1024,
        new Date(NOW).toISOString(),
      );

      await host.handleRequest('configureRotation', {
        settings: { ...SETTINGS, historyDays: 7, historyMaxMB: 5, memoryKB: 128 },
      });
      await host.runRotationMaintenance();
      assert.deepEqual(deletedThreads, []);
      assert.ok(sessionsDb.getSessionById('original-recent'));
      assert.equal(sessionsDb.deleteSessionById('original-recent'), false);
      assert.equal(sessionsDb.deleteSessionById(current.sessionId), false);

      await host.handleRequest('configureRotation', {
        settings: { ...SETTINGS, historyDays: 7, historyMaxMB: 1, memoryKB: 128 },
      });
      await host.runRotationMaintenance();
      assert.deepEqual(deletedThreads, ['native-original-recent']);
      assert.equal(sessionsDb.getSessionById('original-recent'), null);
      assert.equal(residentRotationDb.getHistoryBySession('original-recent'), null);
      assert.ok(sessionsDb.getSessionById(current.sessionId));
      assert.equal(sessionsDb.deleteSessionById(current.sessionId), false);
    } finally {
      await host.shutdown();
    }
  });
});

test('restart recovery refuses to resume an old generation when a rotation candidate result is unknown', async () => {
  await withDatabase(async (root) => {
    const { sessionId, nativeId } = createOriginalSession(root);
    const runtime = createRuntime();
    const logs = createStageLogService();
    const continueCalls: string[] = [];
    const host = createResidentHostService({
      runtime,
      isPluginEnabled: () => true,
      emitEvent: () => undefined,
      continueTurn: (input) => {
        continueCalls.push(input.sessionId);
        return { accepted: false, reason: 'unavailable', error: 'not expected' };
      },
      requestQueueDispatch: () => undefined,
      announceSession: () => undefined,
      announceSessionRemoved: () => undefined,
      logSystem: (input) => { logs.recordSystem(input); },
      logs: (query) => logs.list(query),
      now: () => NOW,
    });
    host.initialize();
    try {
      residentBindingsDb.insert({
        taskId: 'task-recover',
        sessionId,
        projectId: '',
        name: 'Recover',
        provider: 'codex',
        providerSessionId: nativeId,
        enabled: true,
        visible: true,
        status: 'running',
        executionId: 'exec-old',
        stopCause: null,
        terminal: null,
        permissionMode: null,
        sandboxMode: null,
        model: null,
        effort: null,
        runtime: 'app-server',
        rotationEnabled: true,
      });
      residentRotationDb.createHandoff({
        taskId: 'task-recover',
        generation: 0,
        sessionId,
        providerSessionId: nativeId,
        executionId: 'exec-old',
        requestedAt: new Date(NOW).toISOString(),
      });
      residentRotationDb.updateHandoff('task-recover', {
        status: 'candidate_starting',
        candidateSessionId: 'candidate-hidden',
      });
      await host.recoverAfterRestart();
      assert.deepEqual(continueCalls, []);
      const record = residentBindingsDb.getByTaskId('task-recover')!;
      assert.equal(record.status, 'stopped');
      assert.equal(record.terminal?.cause, 'recovery_failed');
      assert.equal(record.terminal?.alert, true);
      assert.equal(record.sessionId, sessionId);
      assert.equal(record.providerSessionId, nativeId);
      assert.match(record.rotationError ?? '', /结果不明/);
      assert.equal(residentRotationDb.getHandoff('task-recover')?.status, 'unknown');
    } finally {
      await host.shutdown();
    }
  });
});

test('project scheduler constructs before database initialization and configures after startup', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'resident-rotation-boot-'));
  const previous = process.env.DATABASE_PATH;
  closeConnection();
  process.env.DATABASE_PATH = path.join(root, 'auth.db');
  chatRunRegistry.clearAll();
  const module = createProjectSchedulerModule({ runtime: createRuntime() });
  let initialized = false;
  try {
    await initializeDatabase();
    module.initialize();
    initialized = true;
    await module.host.handleRequest('configureRotation', { settings: SETTINGS });
    const status = await module.host.handleRequest('status', {});
    assert.deepEqual(status, { bindings: [] });
  } finally {
    if (initialized) await module.shutdown();
    chatRunRegistry.clearAll();
    closeConnection();
    if (previous === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = previous;
    await rm(root, { recursive: true, force: true });
  }
});

test('legacy resident bindings gain rotation columns and history tables without losing rows', async () => {
  await withDatabase(async () => {
    const db = getConnection();
    db.exec(`
      DROP TABLE resident_rotation_handoffs;
      DROP TABLE resident_rotation_history;
      DROP TABLE resident_bindings;
      CREATE TABLE resident_bindings (
        task_id TEXT PRIMARY KEY NOT NULL,
        session_id TEXT NOT NULL UNIQUE,
        project_id TEXT NOT NULL,
        name TEXT NOT NULL,
        provider TEXT NOT NULL,
        provider_session_id TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        visible INTEGER NOT NULL DEFAULT 1,
        status TEXT NOT NULL DEFAULT 'idle',
        execution_id TEXT,
        stop_cause TEXT,
        terminal_json TEXT,
        permission_mode TEXT,
        sandbox_mode TEXT,
        model TEXT,
        effort TEXT,
        runtime TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      INSERT INTO resident_bindings (
        task_id, session_id, project_id, name, provider, provider_session_id,
        enabled, visible, status, created_at, updated_at
      ) VALUES (
        'legacy-task', 'legacy-session', 'project-1', 'Legacy', 'codex', 'native-legacy',
        1, 1, 'stopped', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'
      );
    `);

    await initializeDatabase();
    await initializeDatabase();

    const row = residentBindingsDb.getByTaskId('legacy-task')!;
    assert.equal(row.sessionId, 'legacy-session');
    assert.equal(row.providerSessionId, 'native-legacy');
    assert.equal(row.rotationEnabled, false);
    assert.equal(row.rotationCount, 0);
    assert.equal(row.rotationError, null);
    assert.equal(row.generationStartedAt, '2026-01-01T00:00:00.000Z');
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all() as Array<{ name: string }>;
    const names = new Set(tables.map((entry) => entry.name));
    assert.equal(names.has('resident_rotation_handoffs'), true);
    assert.equal(names.has('resident_rotation_history'), true);
    assert.equal(names.has('resident_rotation_policy'), false);
  });
});
