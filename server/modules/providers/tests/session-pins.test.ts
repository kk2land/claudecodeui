import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import express, { type Request, type Response, type NextFunction } from 'express';

import {
  CODEX_MAGPIE_WORKER_SESSION_SOURCE,
  closeConnection,
  getConnection,
  initializeDatabase,
  projectsDb,
  residentBindingsDb,
  residentRotationDb,
  sessionPinsDb,
  sessionsDb,
  userDb,
} from '@/modules/database/index.js';
import providerRouter from '@/modules/providers/provider.routes.js';
import { sessionsService } from '@/modules/providers/services/sessions.service.js';
import { AppError } from '@/shared/index.js';

async function withServer(run: (baseUrl: string, userId: number, otherUserId: number) => Promise<void>): Promise<void> {
  const previous = process.env.DATABASE_PATH;
  const directory = await mkdtemp(path.join(tmpdir(), 'session-pins-routes-'));
  closeConnection();
  process.env.DATABASE_PATH = path.join(directory, 'auth.db');
  await initializeDatabase();
  const userId = Number(userDb.createUser('pin-owner', 'unused-test-hash').id);
  const otherUserId = Number(userDb.createUser('another-owner', 'unused-test-hash').id);
  sessionsDb.createAppSession('pin-target', 'codex', '/workspace/pins', 'Pin this session');
  const app = express().use(express.json());
  app.use((req, _res, next) => {
    (req as Request & { user: { id: number } }).user = { id: Number(req.get('x-test-user')) };
    next();
  });
  app.use('/api/providers', providerRouter);
  app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const appError = error instanceof AppError ? error : new AppError(String(error));
    res.status(appError.statusCode).json({ error: { code: appError.code } });
  });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/providers/sessions`, userId, otherUserId);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    closeConnection();
    if (previous === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = previous;
    await rm(directory, { recursive: true, force: true });
  }
}

test('pins API uses authenticated ownership, serves complete summaries, and accepts idempotent explicit state', async () => {
  await withServer(async (baseUrl, userId, otherUserId) => {
    const pin = await fetch(`${baseUrl}/pin-target/pin`, {
      method: 'PUT', headers: { 'content-type': 'application/json', 'x-test-user': String(userId) },
      body: JSON.stringify({ isPinned: true, userId: otherUserId }),
    });
    assert.equal(pin.status, 200);
    const { data } = await pin.json() as { data: { sessions: Array<Record<string, unknown>> } };
    assert.equal(data.sessions[0]?.sessionId, 'pin-target');
    assert.equal(data.sessions[0]?.sessionTitle, 'Pin this session');
    assert.equal(data.sessions[0]?.projectDisplayName, 'pins');
    assert.ok(data.sessions[0]?.projectId);
    assert.match(String(data.sessions[0]?.lastActivity), /T.*Z$/);
    sessionsDb.createAppSession('recent-session', 'codex', '/workspace/pins', 'Recent session');
    assert.equal(sessionsService.listRecentSessions(1, 0).conversations[0]?.sessionId, 'recent-session');
    assert.equal(sessionsService.listPinnedSessions(userId)[0]?.sessionId, 'pin-target', 'pins are queried beyond the recent page');
    assert.deepEqual(sessionsService.listPinnedSessions(otherUserId), []);
    const list = await fetch(`${baseUrl}/pinned`, { headers: { 'x-test-user': String(userId) } });
    assert.equal(list.status, 200, 'static pinned route must precede session-id lookup');

    sessionsDb.updateSessionCustomName('pin-target', 'Renamed while pinned');
    projectsDb.updateCustomProjectName('/workspace/pins', 'Renamed workspace');
    const renamed = sessionsService.setSessionPinned(userId, 'pin-target', true);
    assert.equal(renamed.length, 1);
    assert.equal(renamed[0]?.sessionTitle, 'Renamed while pinned');
    assert.equal(renamed[0]?.projectDisplayName, 'Renamed workspace');
    const unpin = await fetch(`${baseUrl}/pin-target/pin`, {
      method: 'PUT', headers: { 'content-type': 'application/json', 'x-test-user': String(userId) },
      body: JSON.stringify({ isPinned: false }),
    });
    assert.equal(unpin.status, 200);
    assert.deepEqual(sessionsService.listPinnedSessions(userId), []);
  });
});

test('pins API validates authentication, body, id and archive state without changing pins', async () => {
  await withServer(async (baseUrl, userId) => {
    assert.equal((await fetch(`${baseUrl}/pinned`)).status, 401);
    for (const [id, body, expected] of [
      ['pin-target', {}, 400], ['pin-target', { isPinned: 'true' }, 400],
      ['pin-target', { isPinned: 1 }, 400], ['bad%2Fid', { isPinned: true }, 400],
      ['missing-session', { isPinned: true }, 404],
    ] as const) {
      const response = await fetch(`${baseUrl}/${id}/pin`, {
        method: 'PUT', headers: { 'content-type': 'application/json', 'x-test-user': String(userId) },
        body: JSON.stringify(body),
      });
      assert.equal(response.status, expected, JSON.stringify({ id, body }));
    }
    sessionsDb.updateSessionIsArchived('pin-target', true);
    assert.throws(() => sessionsService.setSessionPinned(userId, 'pin-target', true), { code: 'SESSION_ARCHIVED' });
    sessionsDb.updateSessionIsArchived('pin-target', false);
    projectsDb.updateProjectIsArchived('/workspace/pins', true);
    assert.throws(() => sessionsService.setSessionPinned(userId, 'pin-target', true), { code: 'SESSION_ARCHIVED' });
    assert.deepEqual(sessionsService.setSessionPinned(userId, 'already-deleted', false), [], 'unpin remains idempotent after deletion');
  });
});


test('pinned forks include canonical ancestry beyond project pages and stop at archived parents', async () => {
  await withServer(async (baseUrl, userId) => {
    sessionsDb.createForkedSession({ sessionId: 'child', provider: 'codex', projectPath: '/workspace/pins',
      customName: 'Child', providerSessionId: 'native-child', jsonlPath: '/transcripts/child.jsonl',
      forkedFromSessionId: 'pin-target', model: null, effort: null });
    const pin = await fetch(`${baseUrl}/child/pin`, {
      method: 'PUT', headers: { 'content-type': 'application/json', 'x-test-user': String(userId) },
      body: JSON.stringify({ isPinned: true }),
    });
    assert.equal(pin.status, 200);
    const { data } = await pin.json() as { data: { sessions: Array<Record<string, unknown>> } };
    assert.equal(data.sessions[0]?.forkedFromSessionId, 'pin-target');
    const ancestors = data.sessions[0]?.forkAncestors as Array<{ id: string; provider: string }>;
    assert.deepEqual(ancestors.map(({ id, provider }) => ({ id, provider })), [{ id: 'pin-target', provider: 'codex' }]);
    sessionsDb.updateSessionIsArchived('pin-target', true);
    const list = await fetch(`${baseUrl}/pinned`, { headers: { 'x-test-user': String(userId) } });
    const archived = await list.json() as { data: { sessions: Array<Record<string, unknown>> } };
    assert.deepEqual(archived.data.sessions[0]?.forkAncestors, []);
  });
});

test('pins API hides pre-existing Codex Magpie Worker pins, rejects pinning them by id with 404, and keeps unpin idempotent', async () => {
  await withServer(async (baseUrl, userId) => {
    sessionsDb.createSession(
      'codex-worker-pin',
      'codex',
      '/workspace/pins',
      'Codex Magpie Worker',
      undefined,
      '2026-07-01T10:00:00Z',
      '/tmp/worker-pin.jsonl',
      CODEX_MAGPIE_WORKER_SESSION_SOURCE,
    );
    sessionsDb.createSession(
      'codex-regular-pin',
      'codex',
      '/workspace/pins',
      'Regular Magpie',
      undefined,
      '2026-07-01T10:01:00Z',
      '/tmp/regular-pin.jsonl',
      'magpie',
    );
    sessionsDb.createSession(
      'codex-exec-pin',
      'codex',
      '/workspace/pins',
      'Legacy exec',
      undefined,
      '2026-07-01T10:02:00Z',
      '/tmp/exec-pin.jsonl',
      'exec',
    );

    // Simulate a pre-existing pin on the worker session alongside ordinary pins.
    sessionPinsDb.setPinned(userId, 'pin-target', true);
    sessionPinsDb.setPinned(userId, 'codex-worker-pin', true);

    const listed = await fetch(`${baseUrl}/pinned`, { headers: { 'x-test-user': String(userId) } });
    assert.equal(listed.status, 200);
    const listedBody = await listed.json() as { data: { sessions: Array<{ sessionId: string }> } };
    assert.deepEqual(listedBody.data.sessions.map((row) => row.sessionId), ['pin-target']);

    // Unpinning a pre-existing worker pin remains idempotent and preserves visible pins.
    const unpin = await fetch(`${baseUrl}/codex-worker-pin/pin`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', 'x-test-user': String(userId) },
      body: JSON.stringify({ isPinned: false }),
    });
    assert.equal(unpin.status, 200);
    const unpinBody = await unpin.json() as { data: { sessions: Array<{ sessionId: string }> } };
    assert.deepEqual(unpinBody.data.sessions.map((row) => row.sessionId), ['pin-target']);

    // Pinning the worker session by known id returns 404 SESSION_NOT_FOUND without creating a pin.
    const pinWorker = await fetch(`${baseUrl}/codex-worker-pin/pin`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', 'x-test-user': String(userId) },
      body: JSON.stringify({ isPinned: true }),
    });
    assert.equal(pinWorker.status, 404);
    assert.deepEqual(await pinWorker.json(), { error: { code: 'SESSION_NOT_FOUND' } });
    assert.throws(
      () => sessionsService.setSessionPinned(userId, 'codex-worker-pin', true),
      { code: 'SESSION_NOT_FOUND', statusCode: 404 },
    );

    // Unpinning when no pin exists stays idempotent too.
    assert.deepEqual(
      sessionsService.setSessionPinned(userId, 'codex-worker-pin', false).map((row) => row.sessionId),
      ['pin-target'],
    );

    // Ordinary Magpie and legacy exec Codex sessions still pin normally.
    for (const id of ['codex-regular-pin', 'codex-exec-pin']) {
      const response = await fetch(`${baseUrl}/${id}/pin`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json', 'x-test-user': String(userId) },
        body: JSON.stringify({ isPinned: true }),
      });
      assert.equal(response.status, 200, id);
    }
    assert.deepEqual(
      sessionsService.listPinnedSessions(userId).map((row) => row.sessionId),
      ['codex-exec-pin', 'codex-regular-pin', 'pin-target'],
    );
  });
});

test('pins API hides hidden residents, candidates, retired generations, and retired providers while keeping visible SDK residents', { concurrency: false }, async () => {
  const previousRuntime = process.env.CLOUDCLI_CODEX_RUNTIME_MODE;
  delete process.env.CLOUDCLI_CODEX_RUNTIME_MODE;
  try {
    await withServer(async (_baseUrl, userId) => {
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

      sessionsDb.createAppSession('hidden-resident', 'codex', '/workspace/pins', 'Hidden resident');
      bindResident('task-hidden', 'hidden-resident', false, 'app-server');
      sessionsDb.createAppSession('visible-sdk-resident', 'codex', '/workspace/pins', 'Visible SDK resident');
      sessionsDb.setSessionSource('visible-sdk-resident', 'exec');
      bindResident('task-visible-sdk', 'visible-sdk-resident', true, 'sdk');
      sessionsDb.createAppSession('rotation-candidate', 'codex', '/workspace/pins', 'Candidate');
      residentRotationDb.createHandoff({
        taskId: 'task-candidate',
        generation: 0,
        sessionId: 'pin-target',
        providerSessionId: 'native-origin',
        executionId: 'exec-origin',
        requestedAt: '2026-07-01T10:00:00Z',
      });
      residentRotationDb.updateHandoff('task-candidate', {
        candidateSessionId: 'rotation-candidate',
        candidateExecutionId: 'exec-candidate',
      });
      sessionsDb.createAppSession('rotation-retired', 'codex', '/workspace/pins', 'Retired generation');
      db.prepare(
        `INSERT INTO resident_rotation_history (
           session_id, task_id, provider_session_id, rotated_at, size_bytes,
           original, retired, reused, updated_at
         ) VALUES (?, ?, ?, ?, 0, 0, 1, 0, ?)`,
      ).run('rotation-retired', 'task-retired', 'native-retired', '2026-07-01T09:00:00Z', '2026-07-01T09:00:00Z');
      sessionsDb.createSession('retired-dsh', 'dsh', '/workspace/pins', 'Retired DSH');

      const hiddenIds = ['hidden-resident', 'rotation-candidate', 'rotation-retired', 'retired-dsh'];
      for (const sessionId of [...hiddenIds, 'visible-sdk-resident']) {
        sessionPinsDb.setPinned(userId, sessionId, true);
      }

      assert.deepEqual(
        sessionsService.listPinnedSessions(userId).map((row) => row.sessionId),
        ['visible-sdk-resident'],
      );
      assert.equal(
        (db.prepare('SELECT COUNT(*) AS count FROM session_pins WHERE user_id = ?').get(userId) as { count: number }).count,
        hiddenIds.length + 1,
        'hidden rows keep their stored pins',
      );

      for (const sessionId of hiddenIds) {
        sessionPinsDb.setPinned(userId, sessionId, false);
        assert.throws(
          () => sessionsService.setSessionPinned(userId, sessionId, true),
          { code: 'SESSION_NOT_FOUND', statusCode: 404 },
          sessionId,
        );
        assert.equal(
          (db.prepare('SELECT COUNT(*) AS count FROM session_pins WHERE user_id = ? AND session_id = ?')
            .get(userId, sessionId) as { count: number }).count,
          0,
          sessionId,
        );
      }

      assert.deepEqual(
        sessionsService.setSessionPinned(userId, 'visible-sdk-resident', true).map((row) => row.sessionId),
        ['visible-sdk-resident'],
      );
    });
  } finally {
    if (previousRuntime === undefined) delete process.env.CLOUDCLI_CODEX_RUNTIME_MODE;
    else process.env.CLOUDCLI_CODEX_RUNTIME_MODE = previousRuntime;
  }
});
