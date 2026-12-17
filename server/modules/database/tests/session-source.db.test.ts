import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  CODEX_MAGPIE_WORKER_SESSION_SOURCE,
  closeConnection,
  getConnection,
  initializeDatabase,
  residentBindingsDb,
  residentRotationDb,
  sessionRuntimeDb,
  sessionsDb,
} from '@/modules/database/index.js';
import { runMigrations } from '@/modules/database/migrations.js';

async function withIsolatedDatabase(runTest: () => void | Promise<void>): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(os.tmpdir(), 'session-source-db-'));

  closeConnection();
  process.env.DATABASE_PATH = path.join(tempDirectory, 'auth.db');
  await initializeDatabase();

  try {
    await runTest();
  } finally {
    closeConnection();
    if (previousDatabasePath === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = previousDatabasePath;
    await rm(tempDirectory, { recursive: true, force: true });
  }
}

test('source visibility filters every list before pagination while keeping rows readable by id', { concurrency: false }, async () => {
  const previousRuntime = process.env.CLOUDCLI_CODEX_RUNTIME_MODE;
  delete process.env.CLOUDCLI_CODEX_RUNTIME_MODE;
  const root = '/workspace/source-project';

  try {
    await withIsolatedDatabase(() => {
      sessionsDb.createSession('codex-exec', 'codex', root, 'Exec transcript', undefined, '2026-07-01T10:00:00Z', '/tmp/exec.jsonl', 'exec');
      sessionsDb.createSession('codex-vscode', 'codex', root, 'App server', undefined, '2026-07-01T11:00:00Z', '/tmp/vscode.jsonl', 'vscode');
      sessionsDb.createSession('codex-unknown', 'codex', root, 'Older transcript', undefined, '2026-07-01T12:00:00Z', '/tmp/old.jsonl');
      sessionsDb.createSession('claude-plain', 'claude', root, 'Claude', undefined, '2026-07-01T13:00:00Z');
      sessionsDb.createSession('codex-exec-archived', 'codex', root, 'Archived exec', undefined, '2026-07-01T14:00:00Z', '/tmp/archived.jsonl', 'exec');
      sessionsDb.createSession('codex-vscode-archived', 'codex', root, 'Archived app', undefined, '2026-07-01T15:00:00Z', '/tmp/archived-vscode.jsonl', 'vscode');
      sessionsDb.updateSessionIsArchived('codex-exec-archived', true);
      sessionsDb.updateSessionIsArchived('codex-vscode-archived', true);
      // A persisted per-session SDK runtime does not override the process mode.
      sessionRuntimeDb.update('codex-exec', { runtime: 'sdk', queueHeld: false });

      assert.deepEqual(
        sessionsDb.getAllSessions().map((row) => row.session_id).sort(),
        ['claude-plain', 'codex-unknown', 'codex-vscode'],
      );

      const firstPage = sessionsDb.getRecentSessionsPage(2, 0);
      assert.equal(firstPage.total, 3);
      assert.deepEqual(firstPage.sessions.map((row) => row.session_id), ['claude-plain', 'codex-unknown']);
      const secondPage = sessionsDb.getRecentSessionsPage(2, 2);
      assert.equal(secondPage.total, 3);
      assert.deepEqual(secondPage.sessions.map((row) => row.session_id), ['codex-vscode']);

      assert.equal(sessionsDb.countSessionsByProjectPath(root), 3);
      assert.deepEqual(
        sessionsDb.getSessionsByProjectPathPage(root, 10, 0).map((row) => row.session_id),
        ['claude-plain', 'codex-unknown', 'codex-vscode'],
      );
      assert.deepEqual(
        sessionsDb.getArchivedSessions().map((row) => row.session_id),
        ['codex-vscode-archived'],
      );

      // Permanent project deletion still sees hidden rows; the archived view opts in.
      assert.equal(sessionsDb.getSessionsByProjectPathIncludingArchived(root).length, 6);
      assert.deepEqual(
        sessionsDb.getSessionsByProjectPathIncludingArchived(root, { visibleOnly: true })
          .map((row) => row.session_id).sort(),
        ['claude-plain', 'codex-unknown', 'codex-vscode', 'codex-vscode-archived'],
      );

      const hidden = sessionsDb.getSessionById('codex-exec');
      assert.equal(hidden?.session_source, 'exec');
      assert.equal(hidden?.custom_name, 'Exec transcript');

      process.env.CLOUDCLI_CODEX_RUNTIME_MODE = 'sdk';
      assert.equal(sessionsDb.getAllSessions().length, 4);
      assert.equal(sessionsDb.getRecentSessionsPage(10, 0).total, 4);
      assert.equal(sessionsDb.countSessionsByProjectPath(root), 4);
    });
  } finally {
    if (previousRuntime === undefined) delete process.env.CLOUDCLI_CODEX_RUNTIME_MODE;
    else process.env.CLOUDCLI_CODEX_RUNTIME_MODE = previousRuntime;
  }
});

test('source survives watcher merges and is cleared when the thread changes', { concurrency: false }, async () => {
  const previousRuntime = process.env.CLOUDCLI_CODEX_RUNTIME_MODE;
  delete process.env.CLOUDCLI_CODEX_RUNTIME_MODE;
  const root = '/workspace/source-lifecycle';

  try {
    await withIsolatedDatabase(() => {
      // A watcher-indexed exec row merges into the app session: the canonical
      // row inherits the source and the duplicate disappears.
      sessionsDb.createAppSession('app-lifecycle', 'codex', root, 'Lifecycle');
      sessionsDb.createSession('native-exec', 'codex', root, 'Watcher exec', undefined, undefined, '/tmp/native-exec.jsonl', 'exec');
      sessionsDb.assignProviderSessionId('app-lifecycle', 'native-exec');

      assert.equal(sessionsDb.getSessionById('native-exec'), null);
      assert.equal(sessionsDb.getSessionById('app-lifecycle')?.session_source, 'exec');
      assert.deepEqual(sessionsDb.getAllSessions(), []);

      sessionsDb.detachProviderSession('app-lifecycle');
      assert.equal(sessionsDb.getSessionById('app-lifecycle')?.session_source, null);
      assert.deepEqual(sessionsDb.getAllSessions().map((row) => row.session_id), ['app-lifecycle']);

      // Mapping a vscode-origin transcript makes the canonical row visible.
      sessionsDb.createSession('native-vscode', 'codex', root, 'Watcher vscode', undefined, undefined, '/tmp/native-vscode.jsonl', 'vscode');
      sessionsDb.assignProviderSessionId('app-lifecycle', 'native-vscode');
      assert.equal(sessionsDb.getSessionById('native-vscode'), null);
      assert.equal(sessionsDb.getSessionById('app-lifecycle')?.session_source, 'vscode');
      assert.deepEqual(sessionsDb.getAllSessions().map((row) => row.session_id), ['app-lifecycle']);

      // Repointing to a new thread must not keep the old origin.
      sessionsDb.createSession('native-repoint', 'codex', root, 'Watcher exec 2', undefined, undefined, '/tmp/native-repoint.jsonl', 'exec');
      sessionsDb.repointSessionToProviderSession('app-lifecycle', {
        providerSessionId: 'native-repoint',
        jsonlPath: '/tmp/native-repoint.jsonl',
      });

      const repointed = sessionsDb.getSessionById('app-lifecycle');
      assert.equal(repointed?.session_source, null);
      assert.equal(repointed?.jsonl_path, '/tmp/native-repoint.jsonl');
      assert.deepEqual(sessionsDb.getAllSessions().map((row) => row.session_id), ['app-lifecycle']);
    });
  } finally {
    if (previousRuntime === undefined) delete process.env.CLOUDCLI_CODEX_RUNTIME_MODE;
    else process.env.CLOUDCLI_CODEX_RUNTIME_MODE = previousRuntime;
  }
});

test('session source migration is idempotent and preserves rows and indexes', { concurrency: false }, async () => {
  await withIsolatedDatabase(() => {
    const db = getConnection();
    sessionsDb.createSession(
      'legacy-codex', 'codex', '/workspace/legacy-project', 'Keep this title',
      '2026-01-01T00:00:00Z', '2026-01-02T00:00:00Z', '/tmp/legacy.jsonl', 'exec',
    );
    sessionsDb.updateSessionIsArchived('legacy-codex', true);

    // Model an installation that predates the source column.
    db.exec('ALTER TABLE sessions DROP COLUMN session_source');
    assert.equal(
      (db.prepare('PRAGMA table_info(sessions)').all() as Array<{ name: string }>)
        .some((column) => column.name === 'session_source'),
      false,
    );

    runMigrations(db);
    runMigrations(db);

    const sourceColumns = (db.prepare('PRAGMA table_info(sessions)').all() as Array<{ name: string }>)
      .filter((column) => column.name === 'session_source');
    assert.equal(sourceColumns.length, 1);

    const row = db.prepare(
      `SELECT provider_session_id, custom_name, isArchived, jsonl_path, session_source
       FROM sessions WHERE session_id = 'legacy-codex'`,
    ).get() as Record<string, unknown>;
    assert.deepEqual(row, {
      provider_session_id: 'legacy-codex',
      custom_name: 'Keep this title',
      isArchived: 1,
      jsonl_path: '/tmp/legacy.jsonl',
      session_source: null,
    });
    for (const index of [
      'idx_session_ids_lookup',
      'idx_sessions_provider_session_id',
      'idx_sessions_project_path',
      'idx_sessions_is_archived',
    ]) {
      assert.ok(
        db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = ?").get(index),
        `index ${index} must survive the migration`,
      );
    }
  });
});

test('Magpie Worker source stays hidden in every SQL list across runtime modes while non-worker sources stay visible', { concurrency: false }, async () => {
  const previousRuntime = process.env.CLOUDCLI_CODEX_RUNTIME_MODE;
  delete process.env.CLOUDCLI_CODEX_RUNTIME_MODE;
  const root = '/workspace/magpie-source-project';

  try {
    await withIsolatedDatabase(() => {
      sessionsDb.createSession('codex-worker', 'codex', root, 'Worker run', undefined, '2026-07-01T16:00:00Z', '/tmp/worker.jsonl', CODEX_MAGPIE_WORKER_SESSION_SOURCE);
      sessionsDb.setSessionModel('codex-worker', 'worker-only-model');
      sessionsDb.setSessionEffort('codex-worker', 'high');
      sessionsDb.createSession('codex-worker-archived', 'codex', root, 'Archived worker', undefined, '2026-07-01T15:00:00Z', '/tmp/worker-archived.jsonl', CODEX_MAGPIE_WORKER_SESSION_SOURCE);
      sessionsDb.updateSessionIsArchived('codex-worker-archived', true);
      sessionsDb.createSession('codex-exec', 'codex', root, 'Exec run', undefined, '2026-07-01T14:00:00Z', '/tmp/exec.jsonl', 'exec');
      sessionsDb.createSession('codex-magpie-main', 'codex', root, 'Regular Magpie', undefined, '2026-07-01T13:00:00Z', '/tmp/magpie.jsonl', 'vscode');
      sessionsDb.setSessionModel('codex-magpie-main', 'magpie-main-model');
      sessionsDb.setSessionEffort('codex-magpie-main', 'medium');
      sessionsDb.createSession('codex-other-source', 'codex', root, 'Custom source', undefined, '2026-07-01T12:00:00Z', '/tmp/custom.jsonl', 'custom_other');
      sessionsDb.createSession('claude-other', 'claude', root, 'Claude', undefined, '2026-07-01T11:00:00Z', '/tmp/claude.jsonl', CODEX_MAGPIE_WORKER_SESSION_SOURCE);

      assert.deepEqual(
        sessionsDb.getAllSessions().map((row) => row.session_id).sort(),
        ['claude-other', 'codex-magpie-main', 'codex-other-source'],
      );
      const recent = sessionsDb.getRecentSessionsPage(10, 0);
      assert.equal(recent.total, 3);
      assert.deepEqual(
        recent.sessions.map((row) => row.session_id),
        ['codex-magpie-main', 'codex-other-source', 'claude-other'],
      );
      assert.equal(sessionsDb.countSessionsByProjectPath(root), 3);
      assert.deepEqual(
        sessionsDb.getSessionsByProjectPath(root).map((row) => row.session_id).sort(),
        ['claude-other', 'codex-magpie-main', 'codex-other-source'],
      );
      assert.deepEqual(
        sessionsDb.getSessionsByProjectPathPage(root, 10, 0).map((row) => row.session_id),
        ['codex-magpie-main', 'codex-other-source', 'claude-other'],
      );
      assert.deepEqual(sessionsDb.getArchivedSessions(), []);
      assert.equal(sessionsDb.getSessionsByProjectPathIncludingArchived(root).length, 6);
      assert.deepEqual(
        sessionsDb.getSessionsByProjectPathIncludingArchived(root, { visibleOnly: true })
          .map((row) => row.session_id).sort(),
        ['claude-other', 'codex-magpie-main', 'codex-other-source'],
      );
      assert.equal(sessionsDb.getLatestProjectSelection(root, 'codex')?.model, 'magpie-main-model');
      assert.equal(sessionsDb.isSessionVisibleToUser(sessionsDb.getSessionById('codex-worker')!), false);
      assert.equal(sessionsDb.isSessionVisibleToUser(sessionsDb.getSessionById('codex-magpie-main')!), true);
      assert.equal(sessionsDb.isSessionVisibleToUser(sessionsDb.getSessionById('claude-other')!), true);

      // Switching to SDK mode exposes exec, never Magpie Worker.
      process.env.CLOUDCLI_CODEX_RUNTIME_MODE = 'sdk';
      assert.deepEqual(
        sessionsDb.getAllSessions().map((row) => row.session_id).sort(),
        ['claude-other', 'codex-exec', 'codex-magpie-main', 'codex-other-source'],
      );
      assert.equal(sessionsDb.getRecentSessionsPage(10, 0).total, 4);
      assert.equal(sessionsDb.countSessionsByProjectPath(root), 4);
      assert.deepEqual(sessionsDb.getArchivedSessions(), []);
      assert.equal(sessionsDb.isSessionVisibleToUser(sessionsDb.getSessionById('codex-worker')!), false);
      assert.equal(sessionsDb.isSessionVisibleToUser(sessionsDb.getSessionById('codex-exec')!), true);
    });
  } finally {
    if (previousRuntime === undefined) delete process.env.CLOUDCLI_CODEX_RUNTIME_MODE;
    else process.env.CLOUDCLI_CODEX_RUNTIME_MODE = previousRuntime;
  }
});

test('default app-server mode exposes only explicitly visible SDK resident exec sessions', { concurrency: false }, async () => {
  const previousRuntime = process.env.CLOUDCLI_CODEX_RUNTIME_MODE;
  delete process.env.CLOUDCLI_CODEX_RUNTIME_MODE;
  const root = '/workspace/sdk-resident-source';

  const bindResident = (
    taskId: string,
    sessionId: string,
    options: { provider?: string; visible: boolean; runtime: 'app-server' | 'sdk' },
  ): void => {
    residentBindingsDb.insert({
      taskId,
      sessionId,
      projectId: '',
      name: sessionId,
      provider: options.provider ?? 'codex',
      providerSessionId: `native-${sessionId}`,
      enabled: true,
      visible: options.visible,
      status: 'stopped',
      executionId: null,
      stopCause: null,
      terminal: null,
      permissionMode: null,
      sandboxMode: null,
      model: null,
      effort: null,
      runtime: options.runtime,
    });
  };

  try {
    await withIsolatedDatabase(() => {
      sessionsDb.createSession('ordinary-app-server', 'codex', root, 'Ordinary', undefined, '2026-07-01T16:00:00Z', '/tmp/ordinary.jsonl', 'vscode');
      sessionsDb.createSession('sdk-visible', 'codex', root, 'SDK visible', undefined, '2026-07-01T15:00:00Z', '/tmp/sdk-visible.jsonl', 'exec');
      sessionsDb.createSession('sdk-hidden', 'codex', root, 'SDK hidden', undefined, '2026-07-01T14:00:00Z', '/tmp/sdk-hidden.jsonl', 'exec');
      sessionsDb.createSession('app-server-visible', 'codex', root, 'App server exec', undefined, '2026-07-01T13:00:00Z', '/tmp/app-server-exec.jsonl', 'exec');
      sessionsDb.createSession('plain-exec', 'codex', root, 'Plain exec', undefined, '2026-07-01T12:00:00Z', '/tmp/plain-exec.jsonl', 'exec');
      sessionsDb.createSession('worker-bound', 'codex', root, 'Worker bound', undefined, '2026-07-01T11:00:00Z', '/tmp/worker-bound.jsonl', CODEX_MAGPIE_WORKER_SESSION_SOURCE);
      sessionsDb.createSession('dsh-sdk', 'dsh', root, 'DSH SDK', undefined, '2026-07-01T10:00:00Z', '/tmp/dsh-sdk.jsonl', 'exec');
      sessionsDb.createSession('rotation-candidate', 'codex', root, 'Candidate', undefined, '2026-07-01T09:00:00Z', '/tmp/candidate.jsonl', 'exec');

      bindResident('task-sdk-visible', 'sdk-visible', { visible: true, runtime: 'sdk' });
      bindResident('task-sdk-hidden', 'sdk-hidden', { visible: false, runtime: 'sdk' });
      bindResident('task-app-server', 'app-server-visible', { visible: true, runtime: 'app-server' });
      bindResident('task-worker', 'worker-bound', { visible: true, runtime: 'sdk' });
      bindResident('task-dsh', 'dsh-sdk', { provider: 'dsh', visible: true, runtime: 'sdk' });
      bindResident('task-candidate', 'rotation-candidate', { visible: true, runtime: 'sdk' });
      residentRotationDb.createHandoff({
        taskId: 'task-candidate',
        generation: 0,
        sessionId: 'ordinary-app-server',
        providerSessionId: 'native-origin',
        executionId: 'exec-origin',
        requestedAt: '2026-07-01T08:00:00Z',
      });
      residentRotationDb.updateHandoff('task-candidate', {
        candidateSessionId: 'rotation-candidate',
        candidateExecutionId: 'exec-candidate',
      });

      const visibleIds = ['ordinary-app-server', 'sdk-visible'];
      const expectedVisibility = new Map([
        ['ordinary-app-server', true],
        ['sdk-visible', true],
        ['sdk-hidden', false],
        ['app-server-visible', false],
        ['plain-exec', false],
        ['worker-bound', false],
        ['dsh-sdk', false],
        ['rotation-candidate', false],
      ]);
      assert.deepEqual(sessionsDb.getAllSessions().map((row) => row.session_id).sort(), visibleIds);
      assert.equal(sessionsDb.getRecentSessionsPage(10, 0).total, visibleIds.length);
      assert.equal(sessionsDb.countSessionsByProjectPath(root), visibleIds.length);
      for (const [sessionId, expected] of expectedVisibility) {
        assert.equal(
          sessionsDb.isSessionVisibleToUser(sessionsDb.getSessionById(sessionId)!),
          expected,
          sessionId,
        );
      }

      process.env.CLOUDCLI_CODEX_RUNTIME_MODE = 'sdk';
      assert.deepEqual(
        sessionsDb.getAllSessions().map((row) => row.session_id).sort(),
        ['app-server-visible', 'ordinary-app-server', 'plain-exec', 'sdk-visible'],
      );
      for (const sessionId of ['sdk-hidden', 'worker-bound', 'dsh-sdk', 'rotation-candidate']) {
        assert.equal(
          sessionsDb.isSessionVisibleToUser(sessionsDb.getSessionById(sessionId)!),
          false,
          sessionId,
        );
      }
    });
  } finally {
    if (previousRuntime === undefined) delete process.env.CLOUDCLI_CODEX_RUNTIME_MODE;
    else process.env.CLOUDCLI_CODEX_RUNTIME_MODE = previousRuntime;
  }
});
