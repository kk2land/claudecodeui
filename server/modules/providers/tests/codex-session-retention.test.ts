import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { afterEach, beforeEach } from 'node:test';

import { CODEX_MAGPIE_WORKER_SESSION_SOURCE, closeConnection, getConnection, initializeDatabase, sessionsDb } from '@/modules/database/index.js';
import { codexAppServer } from '@/modules/providers/list/codex/codex-app-server.client.js';
import { CodexAppServerTransport, codexAppServerTransport } from '@/modules/providers/list/codex/codex-app-server.transport.js';
import { cleanupExpiredCodexSessions } from '@/modules/providers/list/codex/codex-session-retention.provider.js';
import { sessionHistoryCache } from '@/modules/providers/services/session-history-cache.service.js';
import { sessionsService } from '@/modules/providers/services/sessions.service.js';

const DAY = 86_400_000;
const NOW = Date.parse('2026-10-31T12:00:00Z');
let root: string;
const previousDatabasePath = process.env.DATABASE_PATH;
beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'codex-retention-'));
  closeConnection();
  process.env.DATABASE_PATH = path.join(root, 'auth.db');
  await initializeDatabase();
});
afterEach(async () => {
  closeConnection();
  if (previousDatabasePath === undefined) delete process.env.DATABASE_PATH;
  else process.env.DATABASE_PATH = previousDatabasePath;
  await rm(root, { recursive: true, force: true });
});

function thread(id: string, source: unknown, age: number, extra: Record<string, unknown> = {}) {
  return { id, source, recencyAt: (NOW - age * DAY) / 1000, updatedAt: (NOW - 60 * DAY) / 1000,
    status: { type: 'notLoaded' }, ...extra };
}

test('retention covers every source and archive page, uses native recency, and removes only successful app mappings', async (t) => {
  const pages = [
    [thread('old-cli', 'cli', 31), thread('recently-opened', 'vscode', 1),
      thread('old-exec', 'exec', 8), thread('exec-boundary', 'exec', 3),
      thread('interactive-boundary', 'appServer', 30)],
    [thread('fallback-null', 'cli', 1, { recencyAt: null }),
      thread('fallback-missing', 'unknown', 1, { recencyAt: undefined }),
      thread('child', { subAgent: { thread_spawn: {} } }, 31),
      thread('active-native', 'cli', 45, { status: { type: 'active', activeFlags: [] } }),
      thread('active-sdk', 'exec', 45)],
    [thread('archived-exec', 'exec', 9), thread('archived-interactive', 'cli', 32),
      thread('failed-exec', 'exec', 9), thread('unindexed-cli', 'unknown', 31)],
  ];
  for (const item of pages.flat()) {
    if (item.id === 'unindexed-cli') continue;
    sessionsDb.createSession(item.id, 'codex', root, item.id, undefined, undefined,
      path.join(root, item.id + '.jsonl'), typeof item.source === 'string' ? item.source : 'unknown');
  }
  sessionsDb.createAppSession('app-old-cli', 'codex', root, 'App name');
  sessionsDb.assignProviderSessionId('app-old-cli', 'old-cli');
  sessionsDb.updateSessionIsArchived('archived-exec', true);
  const invalidate = t.mock.method(sessionHistoryCache, 'invalidate');
  const failures = t.mock.method(console, 'error', () => {});
  const listed: Array<Record<string, unknown>> = [];
  const readStream = fs.createReadStream.bind(fs) as (...args: unknown[]) => fs.ReadStream;
  const opened: string[] = [];
  t.mock.method(fs, 'createReadStream', ((...args: unknown[]) => {
    opened.push(String(args[0]));
    return readStream(...args);
  }) as typeof fs.createReadStream);
  const deleted: string[] = [];
  t.mock.method(codexAppServerTransport, 'request', async (method: string, params: Record<string, unknown>) => {
    if (method === 'thread/list') {
      listed.push(params);
      const index = params.archived ? 2 : params.cursor ? 1 : 0;
      return { data: pages[index], nextCursor: index === 0 ? 'next-page' : null };
    }
    assert.equal(method, 'thread/delete');
    assert.equal(listed.length, 3, 'all pages must be collected before deleting');
    deleted.push(params.threadId as string);
    if (params.threadId === 'failed-exec') throw new Error('native delete rejected');
    return {};
  });

  const result = await cleanupExpiredCodexSessions(NOW, new Set(['active-sdk']));
  assert.deepEqual(result, {
    exec: { deleted: 2, skipped: 2, failed: 1 },
    other: { deleted: 6, skipped: 3, failed: 0 },
  });
  assert.deepEqual(deleted.sort(), [
    'old-cli', 'old-exec', 'fallback-null', 'fallback-missing', 'child',
    'archived-exec', 'archived-interactive', 'failed-exec', 'unindexed-cli',
  ].sort());
  assert.equal(sessionsDb.getSessionById('app-old-cli'), null);
  assert.ok(sessionsDb.getSessionById('failed-exec'));
  assert.ok(sessionsDb.getSessionById('active-sdk'));
  assert.ok(sessionsDb.getSessionById('recently-opened'));
  assert.ok(invalidate.mock.calls.some((call) => call.arguments[0] === 'app-old-cli'));
  assert.equal(failures.mock.callCount(), 1);
  assert.deepEqual(listed.map((params) => [params.archived, params.cursor]), [
    [false, undefined], [false, 'next-page'], [true, undefined],
  ]);
  for (const params of listed) {
    assert.deepEqual(params.modelProviders, []);
    for (const source of ['exec', 'cli', 'vscode', 'appServer', 'subAgent', 'unknown'])
      assert.ok((params.sourceKinds as string[]).includes(source));
  }
});

test('retention protects an exact Magpie marker while a Worker record still references it', async (t) => {
  const workerFile = path.join(root, 'native-worker.jsonl');
  const plainFile = path.join(root, 'plain-vscode.jsonl');
  const meta = (threadSource: string) => JSON.stringify({
    type: 'session_meta', payload: { thread_source: threadSource },
  }) + '\n';
  await writeFile(workerFile, meta(CODEX_MAGPIE_WORKER_SESSION_SOURCE));
  await writeFile(plainFile, meta('vscode'));

  const page = [
    // The native list can report an ordinary source while the app index already
    // recorded the exact marker; either exact marker must win.
    thread('indexed-worker', 'vscode', 31, { threadSource: 'vscode' }),
    thread('listed-worker', 'vscode', 31, { threadSource: CODEX_MAGPIE_WORKER_SESSION_SOURCE }),
    thread('native-worker', 'vscode', 31, { path: workerFile }),
    thread('unindexed-normal', 'vscode', 31, { path: plainFile }),
    thread('active-native-worker', 'vscode', 31, { path: workerFile, status: { type: 'active' } }),
    thread('recent-native-worker', 'vscode', 1, { path: workerFile }),
    thread('indexed-normal', 'vscode', 31),
    thread('listed-normal', 'vscode', 31, { threadSource: 'vscode', path: plainFile }),
    thread('near-marker', 'vscode', 31, { threadSource: CODEX_MAGPIE_WORKER_SESSION_SOURCE + '-other' }),
  ];
  const indexedWorker = sessionsDb.createSession('indexed-worker', 'codex', root, 'Worker', undefined, undefined,
    path.join(root, 'indexed-worker.jsonl'), 'vscode');
  sessionsDb.setSessionSource(indexedWorker, CODEX_MAGPIE_WORKER_SESSION_SOURCE);
  sessionsDb.createSession('indexed-normal', 'codex', root, 'Normal', undefined, undefined,
    path.join(root, 'indexed-normal.jsonl'), 'vscode');
  const readStream = fs.createReadStream.bind(fs) as (...args: unknown[]) => fs.ReadStream;
  const opened: string[] = [];
  t.mock.method(fs, 'createReadStream', ((...args: unknown[]) => {
    opened.push(String(args[0]));
    return readStream(...args);
  }) as typeof fs.createReadStream);
  const deleted: string[] = [];
  t.mock.method(codexAppServerTransport, 'request', async (method: string, params: Record<string, unknown>) => {
    if (method === 'thread/list') return { data: params.archived ? [] : page, nextCursor: null };
    assert.equal(method, 'thread/delete');
    deleted.push(params.threadId as string);
    const index = page.findIndex((item) => item.id === params.threadId);
    if (index >= 0) page.splice(index, 1);
    return {};
  });
  let workerLookups = 0;
  const retainedWorkerIds = async () => {
    workerLookups++;
    return new Set(['indexed-worker', 'listed-worker', 'native-worker']);
  };

  const result = await cleanupExpiredCodexSessions(NOW, new Set(), retainedWorkerIds);
  assert.deepEqual(result, {
    exec: { deleted: 0, skipped: 0, failed: 0 },
    other: { deleted: 4, skipped: 5, failed: 0 },
  });
  assert.deepEqual(deleted.sort(), ['indexed-normal', 'listed-normal', 'near-marker', 'unindexed-normal'].sort());
  assert.deepEqual(opened, [workerFile, plainFile],
    'only unknown-source candidates older than 3 days read their rollout header');
  assert.equal(workerLookups, 1, 'one Worker reference lookup covers every expired Worker candidate');
  assert.ok(sessionsDb.getSessionById('indexed-worker'));
  assert.equal(sessionsDb.getSessionById('indexed-normal'), null);

  // Removing the references makes the exact marker expire like any other
  // unreferenced Worker session; ordinary Codex rows keep their 30-day window.
  const afterRemoval = await cleanupExpiredCodexSessions(NOW + DAY, new Set(), async () => {
    workerLookups++;
    return new Set();
  });
  assert.deepEqual(afterRemoval, {
    exec: { deleted: 0, skipped: 0, failed: 0 },
    other: { deleted: 3, skipped: 2, failed: 0 },
  });
  assert.deepEqual(deleted.sort(), [
    'indexed-normal', 'listed-normal', 'near-marker', 'unindexed-normal',
    'indexed-worker', 'listed-worker', 'native-worker',
  ].sort());
  assert.equal(workerLookups, 2);
  assert.equal(sessionsDb.getSessionById('indexed-worker'), null);
});

test('retention keeps exactly 3 days for Worker sessions, 30 days for ordinary chats, and deletes an empty reference set', async (t) => {
  const page = [
    thread('worker-marker', 'vscode', 4, { threadSource: CODEX_MAGPIE_WORKER_SESSION_SOURCE }),
    thread('worker-boundary', 'vscode', 3, { threadSource: CODEX_MAGPIE_WORKER_SESSION_SOURCE }),
    thread('exec-referenced', 'exec', 10),
    thread('exec-unreferenced', 'exec', 10),
    thread('normal-boundary', 'vscode', 30),
    thread('normal-expired', 'vscode', 31),
  ];
  t.mock.method(codexAppServerTransport, 'request', async (method: string, params: Record<string, unknown>) => {
    if (method === 'thread/list') return { data: params.archived ? [] : page, nextCursor: null };
    assert.equal(method, 'thread/delete');
    const index = page.findIndex((item) => item.id === params.threadId);
    if (index >= 0) page.splice(index, 1);
    return {};
  });
  let workerLookups = 0;
  const retainedWorkerIds = async () => {
    workerLookups++;
    return new Set(['worker-marker', 'exec-referenced']);
  };

  const result = await cleanupExpiredCodexSessions(NOW, new Set(), retainedWorkerIds);
  assert.deepEqual(result, {
    exec: { deleted: 1, skipped: 1, failed: 0 },
    other: { deleted: 1, skipped: 3, failed: 0 },
  });
  assert.equal(workerLookups, 1, 'the exact 3-day boundary never triggers the Worker lookup');

  // Once the Worker records are gone, an empty set is authoritative: the
  // marker and the exec thread expire immediately, while the ordinary
  // 30-day boundary has also just passed.
  const emptySet = await cleanupExpiredCodexSessions(NOW + DAY, new Set(), async () => new Set());
  assert.deepEqual(emptySet, {
    exec: { deleted: 1, skipped: 0, failed: 0 },
    other: { deleted: 3, skipped: 0, failed: 0 },
  });
  assert.deepEqual(page, []);
});

test('retention protects Magpie sessions when the Worker reference lookup fails and logs once', async (t) => {
  const page = [
    thread('worker-a', 'vscode', 5, { threadSource: CODEX_MAGPIE_WORKER_SESSION_SOURCE }),
    thread('worker-b', 'vscode', 5, { threadSource: CODEX_MAGPIE_WORKER_SESSION_SOURCE }),
    thread('exec-old', 'exec', 5),
    thread('normal-old', 'vscode', 31),
  ];
  const deleted: string[] = [];
  t.mock.method(codexAppServerTransport, 'request', async (method: string, params: Record<string, unknown>) => {
    if (method === 'thread/list') return { data: params.archived ? [] : page, nextCursor: null };
    assert.equal(method, 'thread/delete');
    deleted.push(params.threadId as string);
    return {};
  });
  const failures = t.mock.method(console, 'error', () => {});
  let workerLookups = 0;
  const result = await cleanupExpiredCodexSessions(NOW, new Set(), async () => {
    workerLookups++;
    throw new Error('Worker store unavailable');
  });

  assert.deepEqual(result, {
    exec: { deleted: 1, skipped: 0, failed: 0 },
    other: { deleted: 1, skipped: 2, failed: 0 },
  });
  assert.deepEqual(deleted.sort(), ['exec-old', 'normal-old'].sort(),
    'only exact Magpie markers are protected without a usable Worker lookup');
  assert.equal(workerLookups, 1, 'a failed lookup is not retried for every candidate');
  assert.equal(failures.mock.callCount(), 1, 'a failed lookup is logged once per sweep');
});

test('retention keeps unknown rollouts on the ordinary window when the header is unreadable', async (t) => {
  const page = [thread('unreadable', 'unknown', 5, {
    path: path.join(root, 'missing-rollout.jsonl'),
    threadSource: null,
  })];
  t.mock.method(codexAppServerTransport, 'request', async (method: string, params: Record<string, unknown>) => {
    if (method === 'thread/list') return { data: params.archived ? [] : page, nextCursor: null };
    assert.equal(method, 'thread/delete');
    const index = page.findIndex((item) => item.id === params.threadId);
    if (index >= 0) page.splice(index, 1);
    return {};
  });

  const young = await cleanupExpiredCodexSessions(NOW, new Set());
  assert.deepEqual(young, {
    exec: { deleted: 0, skipped: 0, failed: 0 },
    other: { deleted: 0, skipped: 1, failed: 0 },
  }, 'an unreadable header must not shorten an unknown rollout to the Worker window');

  const expired = await cleanupExpiredCodexSessions(NOW + 26 * DAY, new Set());
  assert.deepEqual(expired, {
    exec: { deleted: 0, skipped: 0, failed: 0 },
    other: { deleted: 1, skipped: 0, failed: 0 },
  });
});

test('global exec retention skips the original resident session and rotation-managed history', async (t) => {
  const pages = [[
    thread('native-original-resident', 'exec', 4),
    thread('native-rotated-resident', 'exec', 4),
    thread('native-ordinary-exec', 'exec', 4),
  ]];
  sessionsDb.createAppSession('app-original-resident', 'codex', root, 'Original');
  sessionsDb.assignProviderSessionId('app-original-resident', 'native-original-resident');
  sessionsDb.createAppSession('app-rotated-resident', 'codex', root, 'Rotated');
  sessionsDb.assignProviderSessionId('app-rotated-resident', 'native-rotated-resident');
  const insertHistory = getConnection().prepare(
    `INSERT INTO resident_rotation_history (
       session_id, task_id, provider_session_id, rotated_at, size_bytes,
       original, retired, reused, updated_at
     ) VALUES (?, 'resident-rotation-task', ?, ?, 1024, ?, 1, 0, ?)`,
  );
  const timestamp = new Date(NOW).toISOString();
  insertHistory.run('app-original-resident', 'native-original-resident', timestamp, 1, timestamp);
  insertHistory.run('app-rotated-resident', 'native-rotated-resident', timestamp, 0, timestamp);

  const deleted: string[] = [];
  t.mock.method(codexAppServerTransport, 'request', async (method: string, params: Record<string, unknown>) => {
    if (method === 'thread/list') {
      return { data: params.archived ? [] : pages[0], nextCursor: null };
    }
    assert.equal(method, 'thread/delete');
    deleted.push(String(params.threadId));
    return {};
  });

  const result = await cleanupExpiredCodexSessions(NOW, new Set());
  assert.deepEqual(deleted, ['native-ordinary-exec']);
  assert.deepEqual(result.exec, { deleted: 1, skipped: 2, failed: 0 });
  assert.ok(sessionsDb.getSessionById('app-original-resident'));
  assert.ok(sessionsDb.getSessionById('app-rotated-resident'));
});

test('a failed or malformed native list never starts a partially collected deletion sweep', async (t) => {
  const remove = t.mock.method(codexAppServer, 'deleteThread', async () => {});
  t.mock.method(codexAppServerTransport, 'request', async (_method: string, params: { archived: boolean }) => {
    if (params.archived) throw new Error('archive listing unavailable');
    return { data: [thread('candidate', 'exec', 10)], nextCursor: null };
  });
  await assert.rejects(cleanupExpiredCodexSessions(NOW, new Set()), /archive listing unavailable/);
  assert.equal(remove.mock.callCount(), 0);

  t.mock.method(codexAppServerTransport, 'request', async () => ({
    data: [{ ...thread('candidate', 'exec', 10), updatedAt: 'invalid' }],
  }));
  await assert.rejects(cleanupExpiredCodexSessions(NOW, new Set()));
  assert.equal(remove.mock.callCount(), 0);
});

test('pinned app-server retains opened chats through their policy boundaries and preserves retained fork history', { timeout: 30_000 }, async (t) => {
  const binary = process.env.CLOUDCLI_CODEX_TEST_BINARY;
  const launcher = codexAppServerTransport.status.launcherPath;
  assert.ok(binary || launcher, 'the pinned Codex app-server launcher must be installed');
  const home = path.join(root, 'codex-home');
  const directory = path.join(home, 'sessions', '2026', '08', '01');
  await mkdir(directory, { recursive: true });
  await writeFile(path.join(home, 'config.toml'), '');
  const ids = {
    source: randomUUID(), exec: randomUUID(), archive: randomUUID(), openedCli: randomUUID(),
    openedExec: randomUUID(), worker: randomUUID(), plainVscode: randomUUID(),
    execWorker: randomUUID(), active: randomUUID(), nearMarker: randomUUID(),
  };
  const files = new Map<string, string>();
  for (const [kind, id] of Object.entries(ids)) {
    const file = path.join(directory, 'rollout-2026-08-01T00-00-00-' + id + '.jsonl');
    const source = kind === 'exec' || kind === 'openedExec' || kind === 'execWorker' || kind === 'active'
      ? 'exec' : kind === 'worker' || kind === 'plainVscode' || kind === 'nearMarker' ? 'vscode' : 'cli';
    const rows = [
      { timestamp: '2026-08-01T00:00:00Z', type: 'session_meta', payload: {
        id, timestamp: '2026-08-01T00:00:00Z', cwd: root,
        source, originator: 'retention-test', cli_version: '0.165.0', model_provider: 'openai',
        ...(kind === 'worker' ? { thread_source: CODEX_MAGPIE_WORKER_SESSION_SOURCE } : {}),
        ...(kind === 'nearMarker' ? { thread_source: CODEX_MAGPIE_WORKER_SESSION_SOURCE + '-other' } : {}),
      } },
      { timestamp: '2026-08-01T00:00:01Z', type: 'response_item', payload: {
        type: 'message', role: 'user', content: [{ type: 'input_text', text: 'isolated retained fork history' }],
      } },
      { timestamp: '2026-08-01T00:00:01Z', type: 'event_msg', payload: {
        type: 'user_message', message: 'isolated retained fork history', images: [],
      } },
    ];
    await writeFile(file, rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
    await utimes(file, new Date(NOW - 60 * DAY), new Date(NOW - 60 * DAY));
    files.set(id, file);
  }
  const command = binary || process.execPath;
  const commandArgs = binary ? ['app-server'] : [launcher!, 'app-server'];
  const transport = new CodexAppServerTransport({ spawn: () => spawn(command, commandArgs, {
    stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, CODEX_HOME: home },
  }), timeoutMs: 5000 });
  t.mock.method(codexAppServerTransport, 'request', transport.request.bind(transport));
  try {
    // Scan before archiving so the native index has the fixtures.
    await codexAppServer.listThreads(false);
    await transport.request('thread/archive', { threadId: ids.archive });
    const fork = await transport.request('thread/fork', { threadId: ids.source, cwd: root });
    await transport.request('thread/unsubscribe', { threadId: fork.thread.id });
    const sweepAt = Date.now() + 31 * DAY;
    t.mock.method(Date, 'now', () => sweepAt);
    for (const [kind, id] of [['openedCli', ids.openedCli], ['openedExec', ids.openedExec]]) {
      const appId = 'app-' + kind;
      sessionsDb.createSession(id, 'codex', root, 'Opened history', undefined, undefined, files.get(id));
      sessionsDb.createAppSession(appId, 'codex', root);
      sessionsDb.assignProviderSessionId(appId, id);
      const history = await sessionsService.fetchHistory(appId, { offset: 0, limit: 20 });
      assert.ok(JSON.stringify(history.messages).includes('isolated retained fork history'));
      assert.equal(sessionsDb.getSessionById(appId)?.last_opened_at, new Date(sweepAt).toISOString());
    }
    const nativeOpened = (await codexAppServer.listThreads(false)).threads.filter((item) => item.id === ids.openedCli || item.id === ids.openedExec);
    assert.equal(nativeOpened.length, 2);
    assert.ok(nativeOpened.every((item) => item.lastUsedAt < sweepAt - 30 * DAY), 'history reads leave native recency stale');

    // The first sweep sees Worker records for the exact Magpie marker and for
    // an exec worker. Both stay, while ordinary expired Codex threads go.
    let workerLookups = 0;
    const retainedWorkerIds = async () => {
      workerLookups++;
      return new Set([ids.worker, ids.execWorker]);
    };
    const summaries = await cleanupExpiredCodexSessions(
      sweepAt, new Set([fork.thread.id, ids.active]), retainedWorkerIds);
    assert.deepEqual(summaries, {
      exec: { deleted: 1, skipped: 3, failed: 0 },
      other: { deleted: 4, skipped: 3, failed: 0 },
    });
    assert.equal(workerLookups, 1, 'one Worker record lookup protects every expired Worker candidate');
    const live = await codexAppServer.listThreads(false);
    const archived = await codexAppServer.listThreads(true);
    assert.ok(live.threads.some((item) => item.id === fork.thread.id));
    assert.ok(![...live.threads, ...archived.threads].some((item) => [ids.source, ids.exec, ids.archive, ids.plainVscode, ids.nearMarker].some((id) => id === item.id)));
    for (const id of [ids.worker, ids.execWorker, ids.active, ids.openedCli, ids.openedExec, fork.thread.id]) {
      assert.ok(live.threads.some((item) => item.id === id), `${id} must remain after the first sweep`);
    }
    await stat(files.get(ids.worker)!);
    await stat(files.get(ids.execWorker)!);
    await assert.rejects(stat(files.get(ids.exec)!), { code: 'ENOENT' });
    await assert.rejects(stat(files.get(ids.plainVscode)!), { code: 'ENOENT' });
    await assert.rejects(stat(files.get(ids.nearMarker)!), { code: 'ENOENT' });

    // Removing the Worker references lets both native sessions expire; the
    // app-opened chats still respect their later policy boundaries.
    const removed = await cleanupExpiredCodexSessions(
      sweepAt + DAY, new Set([fork.thread.id, ids.active]), async () => new Set());
    assert.deepEqual(removed, {
      exec: { deleted: 1, skipped: 2, failed: 0 },
      other: { deleted: 1, skipped: 2, failed: 0 },
    });
    await assert.rejects(stat(files.get(ids.worker)!), { code: 'ENOENT' });
    await assert.rejects(stat(files.get(ids.execWorker)!), { code: 'ENOENT' });

    // A thread in the host's active set is protected until that set changes.
    const activeRemoved = await cleanupExpiredCodexSessions(
      sweepAt + 2 * DAY, new Set([fork.thread.id]), async () => new Set());
    assert.deepEqual(activeRemoved, {
      exec: { deleted: 1, skipped: 1, failed: 0 },
      other: { deleted: 0, skipped: 2, failed: 0 },
    });
    await assert.rejects(stat(files.get(ids.active)!), { code: 'ENOENT' });

    // Persisted app opens retain each source through its exact policy boundary:
    // exec/Magpie use 3 days, ordinary Codex chats use 30.
    await cleanupExpiredCodexSessions(sweepAt + 3 * DAY, new Set([fork.thread.id]));
    await stat(files.get(ids.openedExec)!);
    await cleanupExpiredCodexSessions(sweepAt + 3 * DAY + 1, new Set([fork.thread.id]));
    await assert.rejects(stat(files.get(ids.openedExec)!), { code: 'ENOENT' });
    assert.equal(sessionsDb.getSessionById('app-openedExec'), null);
    await cleanupExpiredCodexSessions(sweepAt + 30 * DAY, new Set([fork.thread.id]));
    await stat(files.get(ids.openedCli)!);
    await cleanupExpiredCodexSessions(sweepAt + 30 * DAY + 1, new Set([fork.thread.id]));
    await assert.rejects(stat(files.get(ids.openedCli)!), { code: 'ENOENT' });

    // New paginated forks borrow a prefix instead of copying it. Native delete
    // must be allowed to refuse removing that prefix while the child is kept;
    // the sweep records the failure and leaves both rollouts intact.
    const paginated = await transport.request('thread/start', { cwd: root, historyMode: 'paginated' });
    await transport.request('thread/inject_items', { threadId: paginated.thread.id, items: [
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'paginated retained history' }] },
    ] });
    const referenceFork = await transport.request('thread/fork', { threadId: paginated.thread.id, cwd: root });
    await transport.request('thread/unsubscribe', { threadId: referenceFork.thread.id });
    await transport.request('thread/unsubscribe', { threadId: paginated.thread.id });
    await transport.request('thread/archive', { threadId: paginated.thread.id });
    const header = JSON.parse((await readFile(referenceFork.thread.path, 'utf8')).split('\n')[0]);
    assert.equal(header.payload.history_base.thread_id, paginated.thread.id);
    const refused = await cleanupExpiredCodexSessions(
      sweepAt + 30 * DAY + 2, new Set([fork.thread.id, referenceFork.thread.id]), async () => new Set());
    assert.equal(refused.other.failed, 1, 'a native refusal is reported as a failed deletion');
    const archivedAfter = await codexAppServer.listThreads(true);
    assert.ok(archivedAfter.threads.some((item) => item.id === paginated.thread.id),
      'the refused parent rollout must survive the failed deletion');
    const readable = await transport.request('thread/read', { threadId: referenceFork.thread.id });
    assert.equal(readable.thread.id, referenceFork.thread.id);
  } finally {
    await transport.close();
  }
});
