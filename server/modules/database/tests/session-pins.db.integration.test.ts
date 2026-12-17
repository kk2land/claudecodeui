import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, getConnection } from '@/modules/database/connection.js';
import { initializeDatabase } from '@/modules/database/init-db.js';
import { runMigrations } from '@/modules/database/migrations.js';
import { residentBindingsDb } from '@/modules/database/repositories/resident-bindings.db.js';
import { residentRotationDb } from '@/modules/database/repositories/resident-rotation.db.js';
import { sessionPinsDb } from '@/modules/database/repositories/session-pins.db.js';
import { CODEX_MAGPIE_WORKER_SESSION_SOURCE, sessionsDb } from '@/modules/database/repositories/sessions.db.js';
import { projectsDb } from '@/modules/database/repositories/projects.db.js';
import { userDb } from '@/modules/database/repositories/users.js';

async function withDatabase(run: (userId: number, otherUserId: number) => void): Promise<void> {
  const previous = process.env.DATABASE_PATH;
  const directory = await mkdtemp(path.join(tmpdir(), 'session-pins-'));
  closeConnection();
  process.env.DATABASE_PATH = path.join(directory, 'auth.db');
  try {
    await initializeDatabase();
    const userId = Number(userDb.createUser('pin-owner', 'unused-test-hash').id);
    const otherUserId = Number(userDb.createUser('other-owner', 'unused-test-hash').id);
    sessionsDb.createAppSession('old-session', 'codex', '/workspace/one', 'Old session');
    sessionsDb.createAppSession('new-session', 'claude', '/workspace/two', 'New session');
    run(userId, otherUserId);
  } finally {
    closeConnection();
    if (previous === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = previous;
    await rm(directory, { recursive: true, force: true });
  }
}

test('pin order is persistent, idempotent, user scoped and independent of activity', async () => {
  await withDatabase((userId, otherUserId) => {
    const before = sessionsDb.getSessionById('old-session');
    sessionPinsDb.setPinned(userId, 'old-session', true);
    sessionPinsDb.setPinned(userId, 'new-session', true);
    sessionPinsDb.setPinned(userId, 'old-session', true);
    assert.deepEqual(sessionsDb.getSessionById('old-session'), before, 'pinning must not alter activity or runtime metadata');
    assert.deepEqual(sessionPinsDb.list(otherUserId), []);
    assert.deepEqual(sessionPinsDb.list(userId).map((row) => row.session_id), ['new-session', 'old-session']);
    getConnection().prepare("UPDATE sessions SET updated_at = '2099-01-01T00:00:00Z' WHERE session_id = 'old-session'").run();
    assert.deepEqual(sessionPinsDb.list(userId).map((row) => row.session_id), ['new-session', 'old-session']);

    closeConnection();
    assert.deepEqual(sessionPinsDb.list(userId).map((row) => row.session_id), ['new-session', 'old-session'], 'survives a new connection');
    sessionPinsDb.setPinned(userId, 'old-session', false);
    sessionPinsDb.setPinned(userId, 'old-session', true);
    assert.deepEqual(sessionPinsDb.list(userId).map((row) => row.session_id), ['old-session', 'new-session']);
  });
});

test('archived sessions and projects are hidden, restored pins reappear, deletion cascades', async () => {
  await withDatabase((userId) => {
    sessionPinsDb.setPinned(userId, 'old-session', true);
    sessionPinsDb.setPinned(userId, 'new-session', true);
    sessionsDb.updateSessionIsArchived('old-session', true);
    projectsDb.updateProjectIsArchived('/workspace/two', true);
    assert.deepEqual(sessionPinsDb.list(userId), []);
    sessionsDb.updateSessionIsArchived('old-session', false);
    projectsDb.updateProjectIsArchived('/workspace/two', false);
    assert.deepEqual(sessionPinsDb.list(userId).map((row) => row.session_id), ['new-session', 'old-session']);
    getConnection().prepare('DELETE FROM sessions WHERE session_id = ?').run('new-session');
    assert.deepEqual(sessionPinsDb.list(userId).map((row) => row.session_id), ['old-session']);
    assert.deepEqual(getConnection().prepare("SELECT COUNT(*) AS count FROM session_pins WHERE session_id = 'new-session'").get(), { count: 0 });
    getConnection().prepare('DELETE FROM users WHERE id = ?').run(userId);
    assert.deepEqual(getConnection().prepare('SELECT * FROM session_pins').all(), []);
  });
});

test('migration upgrades the previous schema without changing sessions and preserves existing pins on rerun', async () => {
  await withDatabase((userId) => {
    const db = getConnection();
    db.exec('DROP TABLE session_pins');
    sessionsDb.assignProviderSessionId('old-session', 'native-old-session');
    const before = sessionsDb.getSessionById('old-session');
    runMigrations(db);
    sessionPinsDb.setPinned(userId, 'old-session', true);
    const pins = db.prepare('SELECT * FROM session_pins').all();
    runMigrations(db);
    assert.deepEqual(sessionsDb.getSessionById('old-session'), before);
    assert.deepEqual(db.prepare('SELECT * FROM session_pins').all(), pins);
    assert.deepEqual(db.pragma('foreign_key_check'), []);
  });
});


for (const replacement of ['assign', 'repoint', 'fork'] as const) {
  test(`${replacement} preserves duplicate pins, user ownership and pin order`, async () => {
    await withDatabase((userId, otherUserId) => {
      sessionsDb.createAppSession('native-duplicate', 'codex', '/workspace/one');
      sessionPinsDb.setPinned(userId, 'old-session', true);
      sessionPinsDb.setPinned(userId, 'new-session', true);
      sessionPinsDb.setPinned(userId, 'native-duplicate', true);
      sessionPinsDb.setPinned(otherUserId, 'native-duplicate', true);
      const previousPin = getConnection().prepare('SELECT pin_id FROM session_pins WHERE user_id = ?').get(otherUserId);
      const target = replacement === 'fork' ? 'fork-target' : 'old-session';
      if (replacement === 'assign') sessionsDb.assignProviderSessionId(target, 'native-duplicate');
      else if (replacement === 'repoint') sessionsDb.repointSessionToProviderSession(target, {
        providerSessionId: 'native-duplicate', jsonlPath: '/transcripts/duplicate.jsonl',
      });
      else sessionsDb.createForkedSession({ sessionId: target, provider: 'codex', projectPath: '/workspace/one',
        customName: 'Fork target', providerSessionId: 'native-duplicate', jsonlPath: '/transcripts/duplicate.jsonl',
        forkedFromSessionId: 'old-session', model: null, effort: null });
      assert.equal(sessionsDb.getSessionById('native-duplicate'), null);
      assert.deepEqual(sessionPinsDb.list(otherUserId).map((pin) => pin.session_id), [target]);
      assert.deepEqual(getConnection().prepare('SELECT pin_id FROM session_pins WHERE user_id = ?').get(otherUserId), previousPin);
      assert.deepEqual(sessionPinsDb.list(userId).map((pin) => pin.session_id), replacement === 'fork'
        ? [target, 'new-session', 'old-session'] : ['new-session', 'old-session']);
      sessionsDb.deleteSessionById(target);
      assert.deepEqual(sessionPinsDb.list(otherUserId), [], 'permanent deletion still cascades');
      assert.deepEqual(getConnection().pragma('foreign_key_check'), []);
    });
  });
}

test('list hides pre-existing pins on Codex Magpie Worker sessions while preserving ordinary, exec, and non-Codex pins', async () => {
  await withDatabase((userId) => {
    sessionsDb.createSession(
      'codex-magpie-worker',
      'codex',
      '/workspace/one',
      'Worker session',
      undefined,
      '2026-07-01T10:00:00Z',
      '/tmp/worker.jsonl',
      CODEX_MAGPIE_WORKER_SESSION_SOURCE,
    );
    sessionsDb.createSession(
      'codex-regular-magpie',
      'codex',
      '/workspace/one',
      'Regular Magpie',
      undefined,
      '2026-07-01T10:01:00Z',
      '/tmp/regular.jsonl',
      'magpie',
    );
    sessionsDb.createSession(
      'codex-exec-legacy',
      'codex',
      '/workspace/one',
      'Legacy exec',
      undefined,
      '2026-07-01T10:02:00Z',
      '/tmp/exec.jsonl',
      'exec',
    );
    sessionsDb.createSession(
      'claude-same-source',
      'claude',
      '/workspace/two',
      'Claude same marker',
      undefined,
      '2026-07-01T10:03:00Z',
      '/tmp/claude.jsonl',
      CODEX_MAGPIE_WORKER_SESSION_SOURCE,
    );

    sessionPinsDb.setPinned(userId, 'old-session', true);
    sessionPinsDb.setPinned(userId, 'codex-magpie-worker', true);
    sessionPinsDb.setPinned(userId, 'codex-regular-magpie', true);
    sessionPinsDb.setPinned(userId, 'codex-exec-legacy', true);
    sessionPinsDb.setPinned(userId, 'claude-same-source', true);

    assert.deepEqual(
      sessionPinsDb.list(userId).map((row) => row.session_id),
      ['claude-same-source', 'codex-exec-legacy', 'codex-regular-magpie', 'old-session'],
    );

    // Unpinning the hidden worker row still deletes the stale pin cleanly.
    sessionPinsDb.setPinned(userId, 'codex-magpie-worker', false);
    assert.deepEqual(
      getConnection().prepare("SELECT COUNT(*) AS count FROM session_pins WHERE session_id = 'codex-magpie-worker'").get(),
      { count: 0 },
    );
  });
});

test('list keeps stored pins but hides hidden residents, rotation candidates, retired generations, and retired providers', { concurrency: false }, async () => {
  const previousRuntime = process.env.CLOUDCLI_CODEX_RUNTIME_MODE;
  delete process.env.CLOUDCLI_CODEX_RUNTIME_MODE;
  try {
    await withDatabase((userId) => {
      const db = getConnection();
      const bindResident = (
        taskId: string,
        sessionId: string,
        visible: boolean,
        runtime: 'app-server' | 'sdk',
      ): void => {
        residentBindingsDb.insert({
          taskId,
          sessionId,
          projectId: '',
          name: sessionId,
          provider: 'codex',
          providerSessionId: `native-${sessionId}`,
          enabled: true,
          visible,
          status: 'stopped',
          executionId: null,
          stopCause: null,
          terminal: null,
          permissionMode: null,
          sandboxMode: null,
          model: null,
          effort: null,
          runtime,
        });
      };

      sessionsDb.createAppSession('resident-hidden', 'codex', '/workspace/one', 'Hidden resident');
      bindResident('task-hidden', 'resident-hidden', false, 'app-server');
      sessionsDb.createAppSession('resident-visible-sdk', 'codex', '/workspace/one', 'Visible SDK resident');
      sessionsDb.setSessionSource('resident-visible-sdk', 'exec');
      bindResident('task-visible-sdk', 'resident-visible-sdk', true, 'sdk');
      sessionsDb.createAppSession('rotation-candidate', 'codex', '/workspace/one', 'Candidate');
      residentRotationDb.createHandoff({
        taskId: 'task-candidate',
        generation: 0,
        sessionId: 'old-session',
        providerSessionId: 'native-origin',
        executionId: 'exec-origin',
        requestedAt: '2026-07-01T10:00:00Z',
      });
      residentRotationDb.updateHandoff('task-candidate', {
        candidateSessionId: 'rotation-candidate',
        candidateExecutionId: 'exec-candidate',
      });
      sessionsDb.createAppSession('rotation-retired', 'codex', '/workspace/one', 'Retired generation');
      db.prepare(
        `INSERT INTO resident_rotation_history (
           session_id, task_id, provider_session_id, rotated_at, size_bytes,
           original, retired, reused, updated_at
         ) VALUES (?, ?, ?, ?, 0, 0, 1, 0, ?)`,
      ).run('rotation-retired', 'task-retired', 'native-retired', '2026-07-01T09:00:00Z', '2026-07-01T09:00:00Z');
      sessionsDb.createAppSession('rotation-reused', 'codex', '/workspace/one', 'Reused generation');
      db.prepare(
        `INSERT INTO resident_rotation_history (
           session_id, task_id, provider_session_id, rotated_at, size_bytes,
           original, retired, reused, updated_at
         ) VALUES (?, ?, ?, ?, 0, 0, 1, 0, ?)`,
      ).run('rotation-reused', 'task-reused', 'native-reused', '2026-07-01T08:00:00Z', '2026-07-01T08:00:00Z');
      assert.equal(residentRotationDb.markHistoryReused('rotation-reused'), true);
      sessionsDb.createSession('retired-dsh', 'dsh', '/workspace/one', 'Retired DSH');

      const pinned = [
        'resident-hidden',
        'rotation-candidate',
        'rotation-retired',
        'retired-dsh',
        'rotation-reused',
        'resident-visible-sdk',
        'old-session',
      ];
      for (const sessionId of pinned) sessionPinsDb.setPinned(userId, sessionId, true);

      assert.deepEqual(
        sessionPinsDb.list(userId).map((row) => row.session_id),
        ['old-session', 'resident-visible-sdk', 'rotation-reused'],
      );
      assert.equal(
        (db.prepare('SELECT COUNT(*) AS count FROM session_pins WHERE user_id = ?').get(userId) as { count: number }).count,
        pinned.length,
        'hidden rows keep their stored pins',
      );
      const expectedVisibility = new Map([
        ['resident-hidden', false],
        ['resident-visible-sdk', true],
        ['rotation-candidate', false],
        ['rotation-retired', false],
        ['rotation-reused', true],
        ['retired-dsh', false],
        ['old-session', true],
      ]);
      for (const [sessionId, expected] of expectedVisibility) {
        assert.equal(
          sessionsDb.isSessionVisibleToUser(sessionsDb.getSessionById(sessionId)!),
          expected,
          sessionId,
        );
      }
    });
  } finally {
    if (previousRuntime === undefined) delete process.env.CLOUDCLI_CODEX_RUNTIME_MODE;
    else process.env.CLOUDCLI_CODEX_RUNTIME_MODE = previousRuntime;
  }
});

test('completeRotation moves every user pin in place only after a successful switch', async () => {
  await withDatabase((userId, otherUserId) => {
    const db = getConnection();
    sessionsDb.createAppSession('pinned-other', 'claude', '/workspace/one', 'Pinned other');
    sessionsDb.createAppSession('pinned-top', 'claude', '/workspace/one', 'Pinned top');
    sessionsDb.createAppSession('unpinned', 'claude', '/workspace/one', 'Unpinned');
    sessionPinsDb.setPinned(userId, 'old-session', true);
    sessionPinsDb.setPinned(userId, 'pinned-other', true);
    sessionPinsDb.setPinned(userId, 'pinned-top', true);
    sessionPinsDb.setPinned(otherUserId, 'pinned-other', true);
    sessionPinsDb.setPinned(otherUserId, 'old-session', true);
    const before = db
      .prepare('SELECT pin_id, user_id, session_id FROM session_pins ORDER BY pin_id')
      .all() as Array<{ pin_id: number; user_id: number; session_id: string }>;

    residentBindingsDb.insert({
      taskId: 'task-rotate-pins',
      sessionId: 'old-session',
      projectId: '',
      name: 'Old',
      provider: 'codex',
      providerSessionId: 'native-old',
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
      rotationCount: 0,
    });
    const rotation = {
      taskId: 'task-rotate-pins',
      expected: {
        sessionId: 'old-session',
        providerSessionId: 'native-old',
        executionId: 'exec-old',
        generation: 0,
      },
      next: {
        sessionId: 'new-session',
        providerSessionId: 'native-new',
        executionId: 'exec-new',
      },
      memory: 'memory',
      rotatedAt: '2026-12-16T12:00:00.000Z',
      oldSizeBytes: 1024,
      original: true,
      snapshot: {
        permissionMode: null,
        model: null,
        effort: null,
        runtime: null,
        mode: null,
        modelProvider: null,
        cwd: null,
      },
    };

    // Stale expectations reject before touching pins.
    assert.equal(
      residentBindingsDb.completeRotation({
        ...rotation,
        expected: { ...rotation.expected, generation: 1 },
      }),
      null,
    );
    assert.deepEqual(
      db.prepare('SELECT pin_id, user_id, session_id FROM session_pins ORDER BY pin_id').all(),
      before,
    );

    // A failure inside the transaction rolls the binding, history and pins back.
    assert.throws(() => residentBindingsDb.completeRotation({
      ...rotation,
      next: { ...rotation.next, sessionId: 'missing-session' },
    }));
    assert.deepEqual(
      db.prepare('SELECT pin_id, user_id, session_id FROM session_pins ORDER BY pin_id').all(),
      before,
    );
    assert.equal(residentRotationDb.getHistoryBySession('old-session'), null);
    assert.equal(residentBindingsDb.getByTaskId('task-rotate-pins')?.sessionId, 'old-session');

    const updated = residentBindingsDb.completeRotation(rotation);
    assert.equal(updated?.sessionId, 'new-session');
    const rows = db
      .prepare('SELECT pin_id, user_id, session_id FROM session_pins ORDER BY pin_id')
      .all() as Array<{ pin_id: number; user_id: number; session_id: string }>;
    assert.deepEqual(rows, before.map((row) => ({
      ...row,
      session_id: row.session_id === 'old-session' ? 'new-session' : row.session_id,
    })));
    assert.equal(
      (db.prepare("SELECT COUNT(*) AS count FROM session_pins WHERE session_id = 'old-session'")
        .get() as { count: number }).count,
      0,
    );
    assert.equal(
      (db.prepare("SELECT COUNT(*) AS count FROM session_pins WHERE session_id = 'unpinned'")
        .get() as { count: number }).count,
      0,
    );
    assert.deepEqual(
      sessionPinsDb.list(userId).map((row) => row.session_id),
      ['pinned-top', 'pinned-other', 'new-session'],
    );
    assert.deepEqual(
      sessionPinsDb.list(otherUserId).map((row) => row.session_id),
      ['new-session', 'pinned-other'],
    );
    const history = residentRotationDb.getHistoryBySession('old-session');
    assert.equal(history?.original, true);
    assert.equal(history?.retired, true);
    assert.equal(sessionsDb.deleteSessionById('new-session'), false, 'current switched session stays protected');
    assert.equal(sessionsDb.deleteSessionById('old-session'), false, 'retired original stays protected until plugin cleanup');
  });
});
