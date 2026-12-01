import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, getConnection } from '@/modules/database/connection.js';
import { initializeDatabase } from '@/modules/database/init-db.js';
import { runMigrations } from '@/modules/database/migrations.js';
import { projectsDb } from '@/modules/database/repositories/projects.db.js';
import { sessionPinsDb } from '@/modules/database/repositories/session-pins.db.js';
import { sessionRuntimeDb } from '@/modules/database/repositories/session-runtime.db.js';
import { sessionsDb } from '@/modules/database/repositories/sessions.db.js';
import { userDb } from '@/modules/database/repositories/users.js';

async function withIsolatedDatabase(runTest: () => void | Promise<void>): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(tmpdir(), 'sessions-db-'));
  const databasePath = path.join(tempDirectory, 'auth.db');

  closeConnection();
  process.env.DATABASE_PATH = databasePath;
  await initializeDatabase();

  try {
    await runTest();
  } finally {
    closeConnection();
    if (previousDatabasePath === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = previousDatabasePath;
    }
    await rm(tempDirectory, { recursive: true, force: true });
  }
}

test('session archive queries hide archived rows from active project views', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createSession('session-active', 'claude', '/workspace/demo-project', 'Active Session');
    sessionsDb.createSession('session-archived', 'claude', '/workspace/demo-project', 'Archived Session');
    sessionsDb.updateSessionIsArchived('session-archived', true);

    const activeSessions = sessionsDb.getAllSessions();
    const archivedSessions = sessionsDb.getArchivedSessions();
    const activeProjectSessions = sessionsDb.getSessionsByProjectPath('/workspace/demo-project');
    const allProjectSessions = sessionsDb.getSessionsByProjectPathIncludingArchived('/workspace/demo-project');

    assert.deepEqual(activeSessions.map((session) => session.session_id), ['session-active']);
    assert.deepEqual(archivedSessions.map((session) => session.session_id), ['session-archived']);
    assert.deepEqual(activeProjectSessions.map((session) => session.session_id), ['session-active']);
    assert.deepEqual(
      allProjectSessions.map((session) => session.session_id).sort(),
      ['session-active', 'session-archived'],
    );
    assert.equal(sessionsDb.countSessionsByProjectPath('/workspace/demo-project'), 1);
  });
});

test('createSession reactivates archived rows when the session becomes active again', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createSession('session-reused', 'claude', '/workspace/demo-project', 'First Name');
    sessionsDb.updateSessionIsArchived('session-reused', true);

    sessionsDb.createSession('session-reused', 'claude', '/workspace/demo-project', 'Updated Name');

    const activeSessions = sessionsDb.getAllSessions();
    const archivedSessions = sessionsDb.getArchivedSessions();
    const restoredSession = sessionsDb.getSessionById('session-reused');

    assert.equal(activeSessions.length, 1);
    assert.equal(activeSessions[0]?.session_id, 'session-reused');
    assert.equal(activeSessions[0]?.custom_name, 'Updated Name');
    assert.equal(archivedSessions.length, 0);
    assert.equal(restoredSession?.isArchived, 0);
  });
});

test("createSession leaves an archived row archived when the transcript has not changed", async () => {
  await withIsolatedDatabase(() => {
    const createdAt = "2026-07-18T09:00:00.000Z";
    const updatedAt = "2026-07-18T10:00:00.000Z";
    const jsonlPath = "/transcripts/session-untouched.jsonl";

    sessionsDb.createSession("session-untouched", "claude", "/workspace/demo-project", "A Name", createdAt, updatedAt, jsonlPath);
    sessionsDb.updateSessionIsArchived("session-untouched", true);

    // A full rescan re-indexes every transcript created since the last scan,
    // changed or not, and hands over the timestamps the file still carries.
    sessionsDb.createSession("session-untouched", "claude", "/workspace/demo-project", "A Name", createdAt, updatedAt, jsonlPath);

    assert.equal(sessionsDb.getSessionById("session-untouched")?.isArchived, 1);
    assert.equal(sessionsDb.getArchivedSessions().length, 1);
    assert.equal(sessionsDb.getAllSessions().length, 0);

    // Actually writing to the session again still brings it back.
    sessionsDb.createSession("session-untouched", "claude", "/workspace/demo-project", "A Name", createdAt, "2026-07-18T11:00:00.000Z", jsonlPath);

    assert.equal(sessionsDb.getSessionById("session-untouched")?.isArchived, 0);
  });
});

test("the upsert path counts an omitted timestamp as activity", async () => {
  await withIsolatedDatabase(() => {
    // An app-created row carries no provider id, so indexing it takes the
    // INSERT ... ON CONFLICT branch rather than the UPDATE above. Its
    // updated_at is CURRENT_TIMESTAMP, which resolves to whole seconds, so a
    // call in the same second is not *newer* -- the omitted timestamp itself
    // has to be what reactivates the row.
    sessionsDb.createAppSession("session-legacy", "claude", "/workspace/demo-project");
    sessionsDb.updateSessionIsArchived("session-legacy", true);

    sessionsDb.createSession("session-legacy", "claude", "/workspace/demo-project", "Indexed Name");

    assert.equal(sessionsDb.getSessionById("session-legacy")?.isArchived, 0);
  });
});

test("the upsert path leaves an archived row alone for a transcript older than it", async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession("session-stale", "claude", "/workspace/demo-project");
    sessionsDb.updateSessionIsArchived("session-stale", true);

    sessionsDb.createSession("session-stale", "claude", "/workspace/demo-project", "Indexed Name", "2026-07-18T09:00:00.000Z", "2026-07-18T10:00:00.000Z", "/transcripts/session-stale.jsonl");

    assert.equal(sessionsDb.getSessionById("session-stale")?.isArchived, 1);
  });
});


test('repository reads normalize SQLite UTC timestamps to ISO strings', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('session-timezone', 'claude', '/workspace/demo-project');

    const row = sessionsDb.getSessionById('session-timezone');
    assert.ok(row?.created_at.endsWith('Z'));
    assert.ok(row?.updated_at.endsWith('Z'));
    assert.match(row?.created_at ?? '', /^\d{4}-\d{2}-\d{2}T/);
    assert.match(row?.updated_at ?? '', /^\d{4}-\d{2}-\d{2}T/);
  });
});

test('last-opened migration preserves existing rows and opens survive reindexing and restart', async () => {
  await withIsolatedDatabase(async () => {
    const timestamp = '2026-08-01T00:00:00.000Z';
    const openedAt = Date.parse('2026-10-31T12:00:00.123Z');
    sessionsDb.createSession('opened-session', 'codex', '/workspace/demo-project', 'Keep name',
      timestamp, timestamp, '/transcripts/opened-session.jsonl', 'exec');
    sessionsDb.updateSessionIsArchived('opened-session', true);
    const db = getConnection();
    const indexes = db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'sessions' ORDER BY name").all();
    db.exec('ALTER TABLE sessions DROP COLUMN last_opened_at');

    runMigrations(db);
    const migrated = sessionsDb.getSessionById('opened-session')!;
    assert.equal(migrated.last_opened_at, null);
    assert.equal(migrated.custom_name, 'Keep name');
    assert.equal(migrated.provider_session_id, 'opened-session');
    assert.equal(migrated.session_source, 'exec');
    assert.equal(migrated.isArchived, 1);
    assert.deepEqual(db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'sessions' ORDER BY name").all(), indexes);

    sessionsDb.recordSessionOpened('opened-session', openedAt);
    runMigrations(db);
    sessionsDb.createSession('opened-session', 'codex', '/workspace/demo-project', 'Keep name',
      timestamp, timestamp, '/transcripts/opened-session.jsonl', 'exec');
    closeConnection();
    await initializeDatabase();

    const reopened = sessionsDb.getSessionById('opened-session')!;
    assert.equal(reopened.last_opened_at, new Date(openedAt).toISOString());
    assert.equal(reopened.created_at, timestamp);
    assert.equal(reopened.updated_at, timestamp);
    assert.equal(reopened.isArchived, 1, 'opening a chat does not unarchive it');
  });
});

test('recent sessions are globally ordered, paginated, and limited to visible conversations', async () => {
  await withIsolatedDatabase(() => {
    const fixtures: Array<Parameters<typeof sessionsDb.createSession>> = [
      ['session-oldest', 'claude', '/workspace/project-a', 'Oldest', '2026-07-18T09:00:00.000Z', '2026-07-18T10:00:00.000Z'],
      ['session-newest', 'codex', '/workspace/project-b', 'Newest', '2026-07-18T11:00:00.000Z', '2026-07-18T12:00:00.900Z'],
      ['session-same-second', 'claude', '/workspace/project-a', 'Same second, slightly older', '2026-07-18T12:00:00.000Z', '2026-07-18T12:00:00.100Z'],
      ['session-middle', 'claude', '/workspace/project-a', 'Middle', '2026-07-18T10:00:00.000Z', '2026-07-18T11:00:00.000Z'],
      ['session-archived', 'claude', '/workspace/project-a', 'Archived session', '2026-07-18T13:00:00.000Z', '2026-07-18T13:00:00.000Z'],
      ['session-hidden-project', 'claude', '/workspace/project-hidden', 'Archived project session', '2026-07-18T14:00:00.000Z', '2026-07-18T14:00:00.000Z'],
    ];
    fixtures.forEach((fixture) => sessionsDb.createSession(...fixture));

    sessionsDb.updateSessionIsArchived('session-archived', true);
    projectsDb.updateProjectIsArchived('/workspace/project-hidden', true);

    const firstPage = sessionsDb.getRecentSessionsPage(2, 0);
    const secondPage = sessionsDb.getRecentSessionsPage(2, 2);

    assert.equal(firstPage.total, 4);
    assert.deepEqual(
      firstPage.sessions.map((session) => session.session_id),
      ['session-newest', 'session-same-second'],
    );
    assert.equal(secondPage.total, 4);
    assert.deepEqual(
      secondPage.sessions.map((session) => session.session_id),
      ['session-middle', 'session-oldest'],
    );
  });
});

test('getLatestProjectSelection reads the newest session of that provider in the project', async () => {
  await withIsolatedDatabase(() => {
    const project = '/workspace/demo-project';
    sessionsDb.createSession('session-old', 'claude', project, 'Old', '2026-07-18T09:00:00.000Z', '2026-07-18T09:00:00.000Z');
    sessionsDb.createSession('session-new', 'claude', project, 'New', '2026-07-18T10:00:00.000Z', '2026-07-18T10:00:00.000Z');
    sessionsDb.createSession('session-codex', 'codex', project, 'Codex', '2026-07-18T11:00:00.000Z', '2026-07-18T11:00:00.000Z');
    sessionsDb.createSession('session-other', 'claude', '/workspace/other', 'Other', '2026-07-18T12:00:00.000Z', '2026-07-18T12:00:00.000Z');
    sessionsDb.setSessionModel('session-old', 'sonnet');
    sessionsDb.setSessionModel('session-new', 'opus');
    sessionsDb.setSessionEffort('session-new', 'high');
    sessionsDb.setSessionPermissionMode('session-new', 'acceptEdits');
    sessionsDb.setSessionModel('session-codex', 'gpt-5.4');
    sessionsDb.setSessionModel('session-other', 'haiku');

    assert.deepEqual({ ...sessionsDb.getLatestProjectSelection(project, 'claude') }, {
      model: 'opus',
      effort: 'high',
      permission_mode: 'acceptEdits',
    });
    assert.equal(sessionsDb.getLatestProjectSelection(project, 'cursor'), null);

    sessionsDb.updateSessionIsArchived('session-new', true);
    assert.equal(sessionsDb.getLatestProjectSelection(project, 'claude')?.model, 'sonnet');
  });
});

test('a fork keeps the permission mode of the session it was branched from', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createForkedSession({
      sessionId: 'fork', provider: 'claude', projectPath: '/workspace/demo-project', customName: 'Fork',
      providerSessionId: 'native-fork', jsonlPath: '/transcripts/fork.jsonl', forkedFromSessionId: 'source',
      model: 'opus', effort: 'high', permissionMode: 'plan',
    });
    assert.equal(sessionsDb.getSessionById('fork')?.permission_mode, 'plan');
  });
});

test('getLatestProjectSelection normalizes paths and excludes hidden Codex exec and retired DSH rows', { concurrency: false }, async () => {
  const previousRuntime = process.env.CLOUDCLI_CODEX_RUNTIME_MODE;
  delete process.env.CLOUDCLI_CODEX_RUNTIME_MODE;
  try {
    await withIsolatedDatabase(() => {
      const project = '/workspace/codex-project';
      sessionsDb.createAppSession('codex-app', 'codex', `${project}/`);
      sessionsDb.assignProviderSessionId('codex-app', 'native-codex-app');
      sessionsDb.setSessionModel('codex-app', 'gpt-5.4');
      sessionsDb.setSessionEffort('codex-app', 'high');
      sessionsDb.setSessionPermissionMode('codex-app', 'acceptEdits');
      getConnection().prepare("UPDATE sessions SET updated_at = '2026-07-18T10:00:00.000Z' WHERE session_id = ?").run('codex-app');

      // Newer hidden exec-origin Codex row must not hijack default app-server project selection.
      sessionsDb.createSession('codex-exec', 'codex', project, 'Exec', '2026-07-18T11:00:00.000Z', '2026-07-18T11:00:00.000Z', '/tmp/exec.jsonl', 'exec');
      sessionsDb.setSessionModel('codex-exec', 'gpt-5.4-mini');
      sessionsDb.setSessionPermissionMode('codex-exec', 'bypassPermissions');

      // Retired DSH rows stay archivable and readable by id, never surfaced in lists or project selection.
      sessionsDb.createSession('legacy-dsh', 'dsh', project, 'Legacy DSH', '2026-07-18T12:00:00.000Z', '2026-07-18T12:00:00.000Z');
      sessionsDb.setSessionModel('legacy-dsh', 'deepseek-chat');
      sessionsDb.setSessionPermissionMode('legacy-dsh', 'default');

      assert.deepEqual({ ...sessionsDb.getLatestProjectSelection(`${project}/sub/..`, 'codex') }, {
        model: 'gpt-5.4',
        effort: 'high',
        permission_mode: 'acceptEdits',
      });
      assert.equal(sessionsDb.getLatestProjectSelection(project, 'dsh'), null);

      sessionsDb.updateSessionIsArchived('legacy-dsh', true);
      assert.equal(sessionsDb.getSessionById('legacy-dsh')?.isArchived, 1);
      assert.equal(sessionsDb.getArchivedSessions().some((row) => row.session_id === 'legacy-dsh'), false);
      assert.equal(sessionsDb.getAllSessions().some((row) => row.session_id === 'legacy-dsh'), false);

      process.env.CLOUDCLI_CODEX_RUNTIME_MODE = 'sdk';
      assert.equal(sessionsDb.getLatestProjectSelection(project, 'codex')?.model, 'gpt-5.4-mini');
    });
  } finally {
    if (previousRuntime === undefined) delete process.env.CLOUDCLI_CODEX_RUNTIME_MODE;
    else process.env.CLOUDCLI_CODEX_RUNTIME_MODE = previousRuntime;
  }
});

test('permission_mode migration preserves Codex runtime settings, pins, handoff turns, and retired DSH rows', async () => {
  await withIsolatedDatabase(() => {
    const db = getConnection();
    const userId = Number(userDb.createUser('perm-mig-user', 'unused-hash').id);
    sessionsDb.createAppSession('codex-app', 'codex', '/workspace/demo-project', 'Codex App');
    sessionsDb.assignProviderSessionId('codex-app', 'codex-native');
    sessionsDb.setSessionModel('codex-app', 'gpt-5.4');
    sessionsDb.setSessionEffort('codex-app', 'high');
    sessionsDb.setSessionSource('codex-app', 'vscode');
    sessionsDb.recordSessionOpened('codex-app', Date.parse('2026-10-01T00:00:00.000Z'));
    sessionRuntimeDb.update('codex-app', { runtime: 'app-server', mode: 'plan', queueHeld: true });
    sessionRuntimeDb.recordWorkerHandoffTurn('codex-app', 'turn-1');
    sessionPinsDb.setPinned(userId, 'codex-app', true);

    sessionsDb.createSession('dsh-row', 'dsh', '/workspace/demo-project', 'Retired DSH');
    sessionsDb.updateSessionIsArchived('dsh-row', true);

    // Model an installation from before permission_mode existed.
    db.exec('ALTER TABLE sessions DROP COLUMN permission_mode');
    runMigrations(db);
    runMigrations(db);

    const row = sessionsDb.getSessionById('codex-app')!;
    assert.equal(row.provider_session_id, 'codex-native');
    assert.equal(row.session_source, 'vscode');
    assert.equal(row.model, 'gpt-5.4');
    assert.equal(row.effort, 'high');
    assert.equal(row.permission_mode, null);
    assert.equal(row.last_opened_at, '2026-10-01T00:00:00.000Z');
    assert.deepEqual(sessionRuntimeDb.get('codex-app'), { runtime: 'app-server', mode: 'plan', queueHeld: true });
    assert.deepEqual([...sessionRuntimeDb.getWorkerHandoffTurnIds('codex-app')], ['turn-1']);
    assert.deepEqual(sessionPinsDb.list(userId).map((pin) => pin.session_id), ['codex-app']);
    assert.equal(sessionsDb.getSessionById('dsh-row')?.isArchived, 1);

    sessionsDb.setSessionPermissionMode('codex-app', 'acceptEdits');
    assert.equal(sessionsDb.getSessionById('codex-app')?.permission_mode, 'acceptEdits');
    assert.deepEqual(db.pragma('foreign_key_check'), []);
  });
});

test('createForkedSession preserves permission_mode, pins, and Codex worker handoff turns', async () => {
  await withIsolatedDatabase(() => {
    const userId = Number(userDb.createUser('fork-pin-user', 'unused-hash').id);
    sessionsDb.createAppSession('source-codex', 'codex', '/workspace/demo-project', 'Source');
    sessionRuntimeDb.recordWorkerHandoffTurn('source-codex', 'turn-root');
    sessionsDb.createAppSession('native-fork-dup', 'codex', '/workspace/demo-project', 'Watcher Dup');
    sessionPinsDb.setPinned(userId, 'native-fork-dup', true);

    sessionsDb.createForkedSession({
      sessionId: 'fork-codex',
      provider: 'codex',
      projectPath: '/workspace/demo-project/',
      customName: 'Fork Codex',
      providerSessionId: 'native-fork-dup',
      jsonlPath: '/transcripts/fork-codex.jsonl',
      forkedFromSessionId: 'source-codex',
      model: 'gpt-5.4',
      effort: 'high',
      permissionMode: 'acceptEdits',
    });

    const fork = sessionsDb.getSessionById('fork-codex')!;
    assert.equal(fork.permission_mode, 'acceptEdits');
    assert.equal(fork.forked_from_session_id, 'source-codex');
    assert.equal(fork.provider_session_id, 'native-fork-dup');
    assert.equal(fork.project_path, '/workspace/demo-project');
    assert.deepEqual(sessionPinsDb.list(userId).map((pin) => pin.session_id), ['fork-codex']);
    assert.deepEqual([...sessionRuntimeDb.getWorkerHandoffTurnIds('fork-codex')], ['turn-root']);
  });
});
