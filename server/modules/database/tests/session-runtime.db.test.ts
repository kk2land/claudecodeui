import assert from 'node:assert/strict';
import test from 'node:test';

import { closeConnection, getConnection, initializeDatabase, sessionDraftsDb, sessionRuntimeDb, sessionsDb, userDb } from '@/modules/database/index.js';
import { runMigrations } from '@/modules/database/migrations.js';

test('model-provider migration preserves runtime settings and persists only the chosen session', async () => {
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const directory = await mkdtemp(join(tmpdir(), 'codex-model-selection-'));
  const previous = process.env.DATABASE_PATH;
  closeConnection(); process.env.DATABASE_PATH = join(directory, 'auth.db');
  try {
    await initializeDatabase();
    sessionsDb.createAppSession('selected', 'codex', directory);
    sessionsDb.createAppSession('untouched', 'codex', directory);
    sessionRuntimeDb.update('selected', { mode: 'plan', queueHeld: true });
    getConnection().exec('ALTER TABLE session_runtime_settings DROP COLUMN model_provider');
    runMigrations(getConnection());
    const before = sessionRuntimeDb.get('selected');
    assert.equal(before.mode, 'plan');
    assert.equal(before.queueHeld, true);
    assert.equal(before.modelSelection, undefined);
    sessionRuntimeDb.update('selected', { modelSelection: { modelProvider: 'gateway', model: 'remote-model' } });
    assert.equal(sessionsDb.getSessionById('selected')?.model, 'remote-model');
    closeConnection(); await initializeDatabase();
    assert.deepEqual(sessionRuntimeDb.get('selected'), { ...before, modelSelection: { modelProvider: 'gateway', model: 'remote-model' } });
    assert.equal(sessionRuntimeDb.get('untouched').modelSelection, undefined);
    sessionRuntimeDb.holdCodexAppServerQueues();
    assert.deepEqual(sessionRuntimeDb.get('selected').modelSelection, { modelProvider: 'gateway', model: 'remote-model' });
    sessionsDb.setSessionModel('selected', 'another-model');
    assert.equal(sessionRuntimeDb.get('selected').modelSelection?.model, 'another-model');
    sessionRuntimeDb.update('selected', { modelSelection: { modelProvider: 'next-service', model: null } });
    closeConnection(); await initializeDatabase();
    assert.deepEqual(sessionRuntimeDb.get('selected').modelSelection, { modelProvider: 'next-service', model: null });
    assert.equal(sessionsDb.getSessionById('selected')?.model, null);
  } finally {
    closeConnection();
    if (previous === undefined) delete process.env.DATABASE_PATH; else process.env.DATABASE_PATH = previous;
    await rm(directory, { recursive: true, force: true });
  }
});

test('process stop persists holds for every native Codex queue while preserving messages, modes and other runtimes', async () => {
  const previousDatabase = process.env.DATABASE_PATH;
  const previousRuntime = process.env.CLOUDCLI_CODEX_RUNTIME_MODE;
  closeConnection();
  process.env.DATABASE_PATH = ':memory:';
  try {
    await initializeDatabase();
    const userId = Number(userDb.createUser('queue-stop-test', 'hash').id);
    for (const defaultRuntime of ['app-server', 'sdk']) {
      process.env.CLOUDCLI_CODEX_RUNTIME_MODE = defaultRuntime;
      const ids = ['default', 'native', 'sdk', 'claude'].map((id) => `${defaultRuntime}-${id}`);
      for (const id of ids) {
        sessionsDb.createAppSession(id, id.endsWith('claude') ? 'claude' : 'codex', '/tmp');
        sessionDraftsDb.saveDraft(userId, id, { text: '', queuedMessage: { id, content: `pending ${id}` } });
      }
      sessionRuntimeDb.update(ids[1], { runtime: 'app-server', mode: 'plan' });
      sessionRuntimeDb.update(ids[2], { runtime: 'sdk' });
      const before = sessionDraftsDb.getDrafts(userId);
      sessionRuntimeDb.holdCodexAppServerQueues();
      assert.deepEqual(sessionRuntimeDb.get(ids[1]), { runtime: 'app-server', mode: 'plan', queueHeld: true });
      assert.equal(sessionRuntimeDb.get(ids[0]).queueHeld, defaultRuntime === 'app-server');
      assert.equal(sessionRuntimeDb.get(ids[2]).queueHeld, false);
      assert.equal(sessionRuntimeDb.get(ids[3]).queueHeld, false);
      assert.deepEqual(sessionDraftsDb.getDrafts(userId), before);
      sessionRuntimeDb.update(ids[1], { queueHeld: false });
      assert.equal(sessionRuntimeDb.get(ids[1]).queueHeld, false);
    }
  } finally {
    closeConnection();
    if (previousDatabase === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = previousDatabase;
    if (previousRuntime === undefined) delete process.env.CLOUDCLI_CODEX_RUNTIME_MODE;
    else process.env.CLOUDCLI_CODEX_RUNTIME_MODE = previousRuntime;
  }
});

test('a stored session-runtime row for a legacy provider survives reconnecting without changing Codex settings', async () => {
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const directory = await mkdtemp(join(tmpdir(), 'legacy-runtime-settings-'));
  const previous = process.env.DATABASE_PATH;
  closeConnection();
  process.env.DATABASE_PATH = join(directory, 'auth.db');
  try {
    await initializeDatabase();
    // A row left behind by a provider this build no longer registers keeps its
    // stored runtime and queue intent; nothing rewrites or deletes it.
    sessionsDb.createAppSession('legacy-provider-settings', 'dsh', directory);
    sessionsDb.createAppSession('codex-settings', 'codex', directory);
    sessionRuntimeDb.update('codex-settings', { runtime: 'sdk', mode: 'plan', queueHeld: true });
    sessionRuntimeDb.update('legacy-provider-settings', { runtime: 'app-server', queueHeld: true });
    closeConnection();
    await initializeDatabase();
    assert.deepEqual(sessionRuntimeDb.get('legacy-provider-settings'), {
      runtime: 'app-server', mode: 'default', queueHeld: true,
    });
    assert.deepEqual(sessionRuntimeDb.get('codex-settings'), { runtime: 'sdk', mode: 'plan', queueHeld: true });
    sessionRuntimeDb.holdCodexAppServerQueues();
    assert.deepEqual(sessionRuntimeDb.get('legacy-provider-settings'), {
      runtime: 'app-server', mode: 'default', queueHeld: true,
    });
  } finally {
    closeConnection();
    if (previous === undefined) delete process.env.DATABASE_PATH; else process.env.DATABASE_PATH = previous;
    await rm(directory, { recursive: true, force: true });
  }
});

test('confirmed Codex Worker handoff turn markers persist across reconnect and cascade on session delete', async () => {
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const directory = await mkdtemp(join(tmpdir(), 'codex-handoff-turns-'));
  const previous = process.env.DATABASE_PATH;
  closeConnection();
  process.env.DATABASE_PATH = join(directory, 'auth.db');
  try {
    await initializeDatabase();
    sessionsDb.createAppSession('handoff-session', 'codex', directory);
    sessionRuntimeDb.recordWorkerHandoffTurn('handoff-session', 'turn-1');
    sessionRuntimeDb.recordWorkerHandoffTurn('handoff-session', 'turn-1');
    sessionRuntimeDb.recordWorkerHandoffTurn('missing-session', 'turn-x');
    closeConnection();
    await initializeDatabase();
    assert.deepEqual([...sessionRuntimeDb.getWorkerHandoffTurnIds('handoff-session')], ['turn-1']);
    assert.equal(sessionRuntimeDb.getWorkerHandoffTurnIds('missing-session').size, 0);
    assert.equal(sessionRuntimeDb.getWorkerHandoffTurnIds('').size, 0);
    assert.equal(sessionsDb.deleteSessionById('handoff-session'), true);
    assert.equal(sessionRuntimeDb.getWorkerHandoffTurnIds('handoff-session').size, 0);
  } finally {
    closeConnection();
    if (previous === undefined) delete process.env.DATABASE_PATH; else process.env.DATABASE_PATH = previous;
    await rm(directory, { recursive: true, force: true });
  }
});

test('worker handoff turn lookup follows same-project same-provider fork chains including archived sessions and cycles', async () => {
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const directory = await mkdtemp(join(tmpdir(), 'codex-handoff-forks-'));
  const otherDirectory = join(directory, 'other-project');
  const previous = process.env.DATABASE_PATH;
  closeConnection();
  process.env.DATABASE_PATH = join(directory, 'auth.db');
  try {
    await initializeDatabase();
    const seedFork = (id: string, parent: string, projectPath = directory, provider = 'codex') => {
      sessionsDb.createForkedSession({
        sessionId: id,
        provider,
        projectPath,
        customName: id,
        providerSessionId: `native-${id}`,
        jsonlPath: join(directory, `${id}.jsonl`),
        forkedFromSessionId: parent,
        model: null,
        effort: null,
      });
    };

    sessionsDb.createAppSession('root', 'codex', directory);
    seedFork('child', 'root');
    seedFork('grandchild', 'child');
    sessionRuntimeDb.recordWorkerHandoffTurn('root', 'turn-root');
    sessionRuntimeDb.recordWorkerHandoffTurn('child', 'turn-child');
    sessionRuntimeDb.recordWorkerHandoffTurn('grandchild', 'turn-grandchild');

    assert.deepEqual(
      [...sessionRuntimeDb.getWorkerHandoffTurnIds('grandchild')].sort(),
      ['turn-child', 'turn-grandchild', 'turn-root'],
    );

    sessionsDb.updateSessionIsArchived('root', true);
    sessionsDb.updateSessionIsArchived('child', true);
    sessionsDb.updateSessionIsArchived('grandchild', true);
    assert.deepEqual(
      [...sessionRuntimeDb.getWorkerHandoffTurnIds('grandchild')].sort(),
      ['turn-child', 'turn-grandchild', 'turn-root'],
    );

    // Branch constraints: do not cross project or provider boundaries.
    seedFork('other-project-fork', 'root', otherDirectory, 'codex');
    sessionsDb.createAppSession('claude-root', 'claude', directory);
    sessionRuntimeDb.recordWorkerHandoffTurn('claude-root', 'turn-claude');
    seedFork('other-provider-fork', 'claude-root', directory, 'codex');
    assert.equal(sessionRuntimeDb.getWorkerHandoffTurnIds('other-project-fork').size, 0);
    assert.equal(sessionRuntimeDb.getWorkerHandoffTurnIds('other-provider-fork').size, 0);

    // Damaged cyclic fork metadata terminates cleanly.
    seedFork('cycle-a', 'cycle-b');
    seedFork('cycle-b', 'cycle-a');
    sessionRuntimeDb.recordWorkerHandoffTurn('cycle-a', 'turn-cycle-a');
    sessionRuntimeDb.recordWorkerHandoffTurn('cycle-b', 'turn-cycle-b');
    assert.deepEqual(
      [...sessionRuntimeDb.getWorkerHandoffTurnIds('cycle-a')].sort(),
      ['turn-cycle-a', 'turn-cycle-b'],
    );
  } finally {
    closeConnection();
    if (previous === undefined) delete process.env.DATABASE_PATH; else process.env.DATABASE_PATH = previous;
    await rm(directory, { recursive: true, force: true });
  }
});

test('modelSelection update clears saved effort only when changing an unstarted session away from a prior model', async () => {
  const previous = process.env.DATABASE_PATH;
  closeConnection();
  process.env.DATABASE_PATH = ':memory:';
  try {
    await initializeDatabase();
    // Empty prior model keeps saved effort when a model is first chosen.
    sessionsDb.createAppSession('unstarted', 'codex', '/tmp');
    sessionsDb.setSessionEffort('unstarted', 'low');
    sessionsDb.setSessionPermissionMode('unstarted', 'acceptEdits');
    sessionRuntimeDb.update('unstarted', {
      mode: 'plan',
      queueHeld: true,
      modelSelection: { modelProvider: 'alpha', model: 'model-a' },
    });
    assert.equal(sessionsDb.getSessionById('unstarted')?.model, 'model-a');
    assert.equal(sessionsDb.getSessionById('unstarted')?.effort, 'low');

    // Re-selecting the same model keeps saved effort.
    sessionRuntimeDb.update('unstarted', {
      modelSelection: { modelProvider: 'alpha', model: 'model-a' },
    });
    assert.equal(sessionsDb.getSessionById('unstarted')?.effort, 'low');

    // Switching away from a prior model before native thread start clears effort
    // while preserving mode, queue hold and permission mode.
    sessionRuntimeDb.update('unstarted', {
      modelSelection: { modelProvider: 'beta', model: 'model-b' },
    });
    assert.equal(sessionsDb.getSessionById('unstarted')?.model, 'model-b');
    assert.equal(sessionsDb.getSessionById('unstarted')?.effort, null);
    assert.equal(sessionsDb.getSessionById('unstarted')?.permission_mode, 'acceptEdits');
    assert.deepEqual(sessionRuntimeDb.get('unstarted'), {
      runtime: sessionRuntimeDb.getDefaultCodexRuntime(),
      mode: 'plan',
      queueHeld: true,
      modelSelection: { modelProvider: 'beta', model: 'model-b' },
    });

    // Switching from a chosen model to null also clears saved effort.
    sessionsDb.setSessionEffort('unstarted', 'high');
    sessionRuntimeDb.update('unstarted', {
      modelSelection: { modelProvider: 'gamma', model: null },
    });
    assert.equal(sessionsDb.getSessionById('unstarted')?.model, null);
    assert.equal(sessionsDb.getSessionById('unstarted')?.effort, null);

    // A started native thread retains its saved effort when modelSelection changes.
    sessionsDb.createAppSession('started', 'codex', '/tmp');
    sessionsDb.assignProviderSessionId('started', 'native-thread-1');
    sessionRuntimeDb.update('started', {
      modelSelection: { modelProvider: 'alpha', model: 'model-a' },
    });
    sessionsDb.setSessionEffort('started', 'low');
    sessionRuntimeDb.update('started', {
      modelSelection: { modelProvider: 'beta', model: 'model-b' },
    });
    assert.equal(sessionsDb.getSessionById('started')?.model, 'model-b');
    assert.equal(sessionsDb.getSessionById('started')?.effort, 'low');
  } finally {
    closeConnection();
    if (previous === undefined) delete process.env.DATABASE_PATH; else process.env.DATABASE_PATH = previous;
  }
});
