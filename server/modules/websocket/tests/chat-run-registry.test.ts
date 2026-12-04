import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { mock } from 'node:test';

import { closeConnection, initializeDatabase, sessionsDb } from '@/modules/database/index.js';
import { chatRunRegistry } from '@/modules/websocket/services/chat-run-registry.service.js';
import {
  connectedClients,
  MAX_CHAT_SOCKET_PENDING_BYTES,
} from '@/modules/websocket/services/websocket-state.service.js';

const FIVE_MINUTES = 5 * 60 * 1000;

/**
 * Minimal stand-in for a websocket connection: collects every JSON frame the
 * gateway writer forwards so assertions can inspect the outbound protocol.
 */
class FakeConnection {
  readyState = 1; // WS_OPEN_STATE
  bufferedAmount = 0;
  closedCode: number | null = null;
  frames: Array<Record<string, unknown>> = [];
  queuedBytes = 0;

  send(data: string): void {
    this.queuedBytes += data.length;
    this.frames.push(JSON.parse(data) as Record<string, unknown>);
  }

  close(code = 1000): void {
    this.closedCode = code;
    this.readyState = 3;
  }
}

async function withIsolatedDatabase(runTest: () => void | Promise<void>): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(tmpdir(), 'chat-run-registry-'));
  const databasePath = path.join(tempDirectory, 'auth.db');

  closeConnection();
  process.env.DATABASE_PATH = databasePath;
  await initializeDatabase();

  try {
    await runTest();
  } finally {
    connectedClients.clear();
    chatRunRegistry.clearAll();
    closeConnection();
    if (previousDatabasePath === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = previousDatabasePath;
    }
    await rm(tempDirectory, { recursive: true, force: true });
  }
}

test('live events are remapped to the app session id and sequenced', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('app-run-1', 'claude', '/workspace/demo');
    const connection = new FakeConnection();
    const run = chatRunRegistry.startRun({
      appSessionId: 'app-run-1',
      provider: 'claude',
      providerSessionId: null,
      connection,
      userId: 'user-1',
    });
    assert.ok(run);

    run.writer.send({ kind: 'stream_delta', provider: 'claude', sessionId: 'provider-id-9', content: 'hello' });
    run.writer.send({ kind: 'text', provider: 'claude', sessionId: 'provider-id-9', content: 'hello world' });

    assert.equal(connection.frames.length, 2);
    assert.equal(connection.frames[0]?.sessionId, 'app-run-1');
    assert.equal(connection.frames[0]?.seq, 1);
    assert.equal(connection.frames[1]?.sessionId, 'app-run-1');
    assert.equal(connection.frames[1]?.seq, 2);
  });
});

test('session_created is swallowed and persisted as the provider-id mapping', async () => {
  await withIsolatedDatabase(async () => {
    sessionsDb.createAppSession('app-run-2', 'cursor', '/workspace/demo');
    const connection = new FakeConnection();
    connectedClients.add(connection as never);
    const run = chatRunRegistry.startRun({
      appSessionId: 'app-run-2',
      provider: 'cursor',
      providerSessionId: null,
      connection,
      userId: null,
    });
    assert.ok(run);

    run.writer.send({
      kind: 'session_created',
      provider: 'cursor',
      sessionId: 'cursor-native-7',
      newSessionId: 'cursor-native-7',
    });

    // The upsert is broadcast without blocking the run: resolving the owning
    // project's display name is async, so let that settle before asserting.
    await new Promise((resolve) => { setTimeout(resolve, 0); });

    // The provider-native event itself is never forwarded...
    const sessionUpserts = connection.frames.filter((frame) => frame.kind === 'session_upserted');
    assert.equal(sessionUpserts.length, 1);
    assert.equal(sessionUpserts[0]?.sessionId, 'app-run-2');
    assert.equal(sessionUpserts[0]?.providerSessionId, 'cursor-native-7');
    // ...but the canonical mapping is recorded and persisted in the database.
    assert.equal(run.providerSessionId, 'cursor-native-7');
    assert.equal(sessionsDb.getSessionById('app-run-2')?.provider_session_id, 'cursor-native-7');
  });
});

test('complete marks the run finished and duplicate completes are dropped', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('app-run-3', 'codex', '/workspace/demo');
    const connection = new FakeConnection();
    const run = chatRunRegistry.startRun({
      appSessionId: 'app-run-3',
      provider: 'codex',
      providerSessionId: null,
      connection,
      userId: null,
    });
    assert.ok(run);

    run.writer.send({ kind: 'complete', provider: 'codex', sessionId: 'native-3', exitCode: 0 });
    // Late duplicate from a killed runtime's exit handler.
    run.writer.send({ kind: 'complete', provider: 'codex', sessionId: 'native-3', exitCode: 1 });

    const completes = connection.frames.filter((frame) => frame.kind === 'complete');
    assert.equal(completes.length, 1);
    assert.equal(completes[0]?.actualSessionId, 'app-run-3');
    assert.equal(chatRunRegistry.isProcessing('app-run-3'), false);

    // completeRun is also a no-op once the run already completed.
    chatRunRegistry.completeRun('app-run-3', { exitCode: 1 });
    assert.equal(connection.frames.filter((frame) => frame.kind === 'complete').length, 1);
  });
});

test('a finished run\'s safety net cannot complete the session\'s next run', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('app-run-9', 'codex', '/workspace/demo');
    const connection = new FakeConnection();

    const firstRun = chatRunRegistry.startRun({
      appSessionId: 'app-run-9',
      provider: 'codex',
      providerSessionId: null,
      connection,
      userId: null,
    });
    assert.ok(firstRun);
    firstRun.writer.send({ kind: 'complete', provider: 'codex', sessionId: 'native-9', exitCode: 0 });

    // A queued message starts the next run before the first run's runtime
    // promise settles (the chat handler's `finally` hasn't executed yet).
    const secondRun = chatRunRegistry.startRun({
      appSessionId: 'app-run-9',
      provider: 'codex',
      providerSessionId: null,
      connection,
      userId: null,
    });
    assert.ok(secondRun);

    // First run's safety net fires late: it must not touch the new run.
    chatRunRegistry.completeRunIfCurrent(firstRun, { exitCode: 1 });
    assert.equal(chatRunRegistry.isProcessing('app-run-9'), true);
    assert.equal(connection.frames.filter((frame) => frame.kind === 'complete').length, 1);

    // The second run's own safety net still works while it is current.
    chatRunRegistry.completeRunIfCurrent(secondRun, { exitCode: 1 });
    assert.equal(chatRunRegistry.isProcessing('app-run-9'), false);
    assert.equal(connection.frames.filter((frame) => frame.kind === 'complete').length, 2);
  });
});

test('listRunningRuns returns only currently running app sessions', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('app-run-7', 'claude', '/workspace/demo');
    sessionsDb.createAppSession('app-run-8', 'codex', '/workspace/demo');
    const connection = new FakeConnection();

    const completedRun = chatRunRegistry.startRun({
      appSessionId: 'app-run-7',
      provider: 'claude',
      providerSessionId: null,
      connection,
      userId: null,
    });
    assert.ok(completedRun);

    const runningRun = chatRunRegistry.startRun({
      appSessionId: 'app-run-8',
      provider: 'codex',
      providerSessionId: null,
      connection,
      userId: null,
    });
    assert.ok(runningRun);

    chatRunRegistry.completeRun('app-run-7', { exitCode: 0 });

    const runningSessions = chatRunRegistry.listRunningRuns();
    assert.deepEqual(runningSessions.map((session) => session.sessionId), ['app-run-8']);
    assert.equal(runningSessions[0]?.provider, 'codex');
  });
});

test('replayEvents returns only events after the requested seq', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('app-run-4', 'claude', '/workspace/demo');
    const connection = new FakeConnection();
    const run = chatRunRegistry.startRun({
      appSessionId: 'app-run-4',
      provider: 'claude',
      providerSessionId: null,
      connection,
      userId: null,
    });
    assert.ok(run);

    run.writer.send({ kind: 'stream_delta', provider: 'claude', sessionId: 'x', content: 'a' });
    run.writer.send({ kind: 'stream_delta', provider: 'claude', sessionId: 'x', content: 'b' });
    run.writer.send({ kind: 'stream_delta', provider: 'claude', sessionId: 'x', content: 'c' });

    const replayed = chatRunRegistry.replayEvents('app-run-4', 1);
    assert.deepEqual(replayed.map((event) => event.content), ['b', 'c']);
    assert.deepEqual(replayed.map((event) => event.seq), [2, 3]);
  });
});

test('replay retains the first and latest full snapshots without retaining every growing copy', async () => {
  await withIsolatedDatabase(() => {
    const run = chatRunRegistry.startRun({
      appSessionId: 'snapshot-memory', provider: 'codex', providerSessionId: null, connection: null, userId: null,
    });
    assert.ok(run);

    let content = '';
    for (let index = 0; index < 1000; index++) {
      content += '内容'.repeat(64);
      run.writer.send({ kind: 'thinking', id: 'reasoning', provider: 'codex', content });
    }

    const replay = chatRunRegistry.replayEvents('snapshot-memory', 0);
    assert.equal(replay.at(-1)?.content, content);
    assert.deepEqual(replay.map((event) => event.seq), [1, 1000]);
    assert.ok(replay.reduce((total, event) => total + (event.content?.length ?? 0), 0) <= content.length + 128);
    assert.deepEqual(chatRunRegistry.replayEvents('snapshot-memory', 500).map((event) => event.content), [content]);
  });
});

test('compacted snapshot replay preserves message order, live delivery and interleaved controls', async () => {
  await withIsolatedDatabase(() => {
    const connection = new FakeConnection();
    const run = chatRunRegistry.startRun({
      appSessionId: 'snapshot-order', provider: 'codex', providerSessionId: null, connection, userId: null,
    });
    assert.ok(run);

    run.writer.send({ kind: 'text', id: 'reply', provider: 'codex', content: 'first' });
    run.writer.send({ kind: 'tool_use', id: 'command', provider: 'codex', toolId: 'command', toolName: 'Bash' });
    run.writer.send({ kind: 'text', id: 'reply', provider: 'codex', content: 'first update' });
    run.writer.send({ kind: 'permission_request', id: 'approval', provider: 'codex', requestId: 'approval' });
    run.writer.send({ kind: 'text', id: 'reply', provider: 'codex', content: 'first update finished' });
    run.writer.send({ kind: 'permission_resolved', id: 'approval', provider: 'codex', requestId: 'approval' });

    assert.deepEqual(connection.frames.map((frame) => frame.seq), [1, 2, 3, 4, 5, 6]);
    const replay = chatRunRegistry.replayEvents('snapshot-order', 0);
    assert.deepEqual(replay.map((event) => event.seq), [1, 2, 4, 5, 6]);
    // Applying these frames by message id leaves the reply before its tool card.
    const rows = new Map<string, string | undefined>();
    for (const event of replay) if (event.kind === 'text' || event.kind === 'tool_use') rows.set(event.id, event.content);
    assert.deepEqual([...rows], [['reply', 'first update finished'], ['command', undefined]]);
    assert.deepEqual(chatRunRegistry.replayEvents('snapshot-order', 3).map((event) => event.seq), [4, 5, 6]);
  });
});

test('interleaved tool snapshots keep only the first and latest state of each row', async () => {
  await withIsolatedDatabase(() => {
    const run = chatRunRegistry.startRun({
      appSessionId: 'snapshot-tool', provider: 'codex', providerSessionId: null, connection: null, userId: null,
    });
    assert.ok(run);

    for (let index = 1; index <= 1000; index++) {
      run.writer.send({ kind: 'tool_use', id: 'command', provider: 'codex', toolId: 'command', toolName: 'Bash',
        status: index === 1000 ? 'completed' : 'in_progress' });
      // A provider may use the same id for a tool call and its result.
      run.writer.send({ kind: 'tool_result', id: 'command', provider: 'codex', toolId: 'command', content: `output ${index}` });
    }

    const replay = chatRunRegistry.replayEvents('snapshot-tool', 0);
    assert.deepEqual(replay.map((event) => event.seq), [1, 2, 1999, 2000]);
    assert.equal(replay.at(-2)?.status, 'completed');
    assert.equal(replay.at(-1)?.content, 'output 1000');
  });
});

test('delta and control events sharing an id remain complete and ordered', async () => {
  await withIsolatedDatabase(() => {
    const run = chatRunRegistry.startRun({
      appSessionId: 'delta-replay', provider: 'claude', providerSessionId: null, connection: null, userId: null,
    });
    assert.ok(run);

    for (const content of ['a', 'b', 'c']) {
      run.writer.send({ kind: 'stream_delta', id: 'reply', provider: 'claude', content });
    }
    run.writer.send({ kind: 'stream_end', id: 'reply', provider: 'claude' });
    run.writer.send({ kind: 'status', id: 'status', provider: 'claude', text: 'working' });
    run.writer.send({ kind: 'status', id: 'status', provider: 'claude', text: 'done' });

    const replay = chatRunRegistry.replayEvents('delta-replay', 0);
    assert.deepEqual(replay.map((event) => event.seq), [1, 2, 3, 4, 5, 6]);
    assert.equal(replay.slice(0, 3).map((event) => event.content).join(''), 'abc');
  });
});

test('snapshot compaction remains bounded and replayable after the event cap evicts an anchor', async () => {
  await withIsolatedDatabase(() => {
    const run = chatRunRegistry.startRun({
      appSessionId: 'snapshot-cap', provider: 'codex', providerSessionId: null, connection: null, userId: null,
    });
    assert.ok(run);

    for (let index = 0; index < 5000; index++) {
      run.writer.send({ kind: 'text', id: `reply-${index}`, provider: 'codex', content: `message ${index}` });
    }
    for (const content of ['updated', 'updated again', 'finished']) {
      run.writer.send({ kind: 'text', id: 'reply-0', provider: 'codex', content });
    }

    const replay = chatRunRegistry.replayEvents('snapshot-cap', 0);
    assert.equal(replay.length, 5000);
    assert.deepEqual(replay.filter((event) => event.id === 'reply-0').map((event) => event.seq), [5001, 5003]);
    assert.equal(replay.at(-1)?.content, 'finished');
    assert.deepEqual(chatRunRegistry.replayEvents('snapshot-cap', 5001).map((event) => event.content), ['finished']);
  });
});

test('outbound JSON is serialized once for live subscribers and skipped for detached or closed sockets', async () => {
  await withIsolatedDatabase(() => {
    const run = chatRunRegistry.startRun({
      appSessionId: 'lazy-json', provider: 'codex', providerSessionId: null, connection: null, userId: null,
    });
    assert.ok(run);

    let serializations = 0;
    const message = { kind: 'tool_use', id: 'command', provider: 'codex', toolInput: {
      toJSON() { serializations++; return { command: 'echo hello' }; },
    } };
    run.writer.send(message);
    assert.equal(serializations, 0);
    assert.equal(chatRunRegistry.replayEvents('lazy-json', 0).length, 1);

    const closed = new FakeConnection();
    closed.readyState = 3;
    chatRunRegistry.attachConnection('lazy-json', closed);
    run.writer.send(message);
    assert.equal(serializations, 0);

    const first = new FakeConnection();
    const second = new FakeConnection();
    chatRunRegistry.attachConnection('lazy-json', first);
    chatRunRegistry.attachConnection('lazy-json', second);
    run.writer.send(message);
    assert.equal(serializations, 1);
    assert.deepEqual(first.frames, second.frames);
    assert.deepEqual(closed.frames, []);
  });
});

test('attachConnection adds a socket without cutting off the ones already watching', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('app-run-5', 'opencode', '/workspace/demo');
    const firstConnection = new FakeConnection();
    const run = chatRunRegistry.startRun({
      appSessionId: 'app-run-5',
      provider: 'opencode',
      providerSessionId: null,
      connection: firstConnection,
      userId: null,
    });
    assert.ok(run);

    run.writer.send({ kind: 'stream_delta', provider: 'opencode', sessionId: 'o', content: 'before' });

    // A second tab on the same session subscribes mid-run.
    const secondConnection = new FakeConnection();
    assert.equal(chatRunRegistry.attachConnection('app-run-5', secondConnection), true);
    run.writer.send({ kind: 'stream_delta', provider: 'opencode', sessionId: 'o', content: 'after' });

    assert.deepEqual(firstConnection.frames.map((frame) => frame.content), ['before', 'after']);
    assert.deepEqual(secondConnection.frames.map((frame) => frame.content), ['after']);
  });
});

test('a congested codex socket is closed while a healthy subscriber keeps receiving output', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('slow-subscriber', 'codex', '/workspace/demo');
    const slow = new FakeConnection();
    slow.bufferedAmount = MAX_CHAT_SOCKET_PENDING_BYTES + 1;
    const run = chatRunRegistry.startRun({
      appSessionId: 'slow-subscriber', provider: 'codex', providerSessionId: null, connection: slow, userId: null,
    });
    assert.ok(run);

    const healthy = new FakeConnection();
    assert.equal(chatRunRegistry.attachConnection('slow-subscriber', healthy), true);
    const output = 'x'.repeat(16 * 1024);
    for (let index = 0; index < 200; index++) {
      run.writer.send({
        kind: 'tool_result', id: 'cmd-1:result', provider: 'codex', toolId: 'cmd-1', content: `${index}:${output}`,
      });
    }
    assert.equal(slow.frames.length, 0, 'a congested socket receives no live snapshots');
    assert.equal(slow.queuedBytes, 0);
    assert.equal(slow.closedCode, 1013, 'the congested Codex socket is closed gracefully, not silently skipped');
    assert.equal(healthy.frames.length, 200);
    assert.ok(healthy.queuedBytes > 3 * 1024 * 1024, `healthy subscriber received ${healthy.queuedBytes} bytes`);

    run.writer.send({ kind: 'complete', provider: 'codex', sessionId: 'native', exitCode: 0 });
    assert.equal(healthy.frames.at(-1)?.kind, 'complete', 'the terminal frame still reaches the healthy subscriber');
    assert.equal(slow.frames.length, 0, 'a closed socket receives no further frames');

    // The reconnect starts from the cursor the closed socket actually got: no
    // live frame was delivered, so replay supplies the compacted catch-up.
    const reconnected = new FakeConnection();
    assert.equal(chatRunRegistry.attachConnection('slow-subscriber', reconnected), true);
    const replay = chatRunRegistry.replayEvents('slow-subscriber', 0);
    assert.equal(replay.at(-1)?.kind, 'complete');
    assert.equal(replay.at(-1)?.content, undefined, 'the terminal frame is replayed last');
  });
});

test('reconnect replay keeps only the first and latest command snapshots', async () => {
  await withIsolatedDatabase(() => {
    const run = chatRunRegistry.startRun({
      appSessionId: 'command-replay', provider: 'codex', providerSessionId: null, connection: null, userId: null,
    });
    assert.ok(run);

    run.writer.send({ kind: 'tool_use', id: 'cmd-1', provider: 'codex', toolId: 'cmd-1', toolName: 'Bash' });
    for (let index = 0; index < 1000; index++) {
      run.writer.send({
        kind: 'tool_result', id: 'cmd-1:result', provider: 'codex', toolId: 'cmd-1',
        content: `${index}:${'x'.repeat(1024)}`,
      });
    }
    const replay = chatRunRegistry.replayEvents('command-replay', 0);
    assert.deepEqual(replay.map((event) => event.seq), [1, 2, 1001]);
    assert.equal(replay.at(-1)?.content, `999:${'x'.repeat(1024)}`);
    assert.ok(
      replay.reduce((total, event) => total + (typeof event.content === 'string' ? event.content.length : 0), 0) <= 2100,
      'a reconnect does not enqueue every historical command snapshot',
    );
    assert.deepEqual(chatRunRegistry.replayEvents('command-replay', 1001), []);
  });
});

test('an expired run releases its replay cache and late writer events cannot regrow it', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    await withIsolatedDatabase(() => {
      sessionsDb.createAppSession('expired-writer', 'codex', '/workspace/demo');
      const connection = new FakeConnection();
      const run = chatRunRegistry.startRun({
        appSessionId: 'expired-writer', provider: 'codex', providerSessionId: null, connection, userId: null,
      });
      assert.ok(run);

      run.writer.send({ kind: 'text', id: 'reply', provider: 'codex', content: 'hello' });
      run.writer.send({ kind: 'complete', provider: 'codex', sessionId: 'native', exitCode: 0 });

      // Still replayable during the retention window.
      assert.equal(chatRunRegistry.getRun('expired-writer'), run);
      assert.equal(chatRunRegistry.replayEvents('expired-writer', 0).length, 2);
      assert.equal(run.events.size, 2);
      assert.equal(run.snapshotSeqs.size, 1);

      mock.timers.tick(FIVE_MINUTES);
      assert.equal(chatRunRegistry.getRun('expired-writer'), undefined);
      assert.equal(run.events.size, 0, 'expiry releases the buffered payloads');
      assert.equal(run.snapshotSeqs.size, 0, 'expiry releases the replay index');

      const deliveredBefore = connection.frames.length;
      run.writer.send({ kind: 'stream_delta', provider: 'codex', sessionId: 'native', content: 'late' });
      assert.equal(connection.frames.length, deliveredBefore + 1, 'the retained writer still delivers late frames');
      assert.equal(connection.frames.at(-1)?.seq, 3, 'late frames keep a continuing sequence');
      assert.equal(run.events.size, 0, 'late frames do not rebuild the expired replay cache');
      assert.equal(run.snapshotSeqs.size, 0, 'late frames do not rebuild the replay index');
      assert.deepEqual(chatRunRegistry.replayEvents('expired-writer', 0), []);

      // Terminal idempotence still holds after the payloads are gone.
      run.writer.send({ kind: 'complete', provider: 'codex', sessionId: 'native', exitCode: 1 });
      assert.equal(connection.frames.filter((frame) => frame.kind === 'complete').length, 1);
      assert.equal(run.events.size, 0);
    });
  } finally {
    mock.timers.reset();
  }
});

test('replacing a completed run releases its cache immediately and its late events cannot regrow it', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    await withIsolatedDatabase(() => {
      sessionsDb.createAppSession('replaced-writer', 'codex', '/workspace/demo');
      const oldConnection = new FakeConnection();
      const oldRun = chatRunRegistry.startRun({
        appSessionId: 'replaced-writer', provider: 'codex', providerSessionId: null, connection: oldConnection, userId: null,
      });
      assert.ok(oldRun);
      oldRun.writer.send({ kind: 'text', id: 'old-reply', provider: 'codex', content: 'old' });
      oldRun.writer.send({ kind: 'complete', provider: 'codex', sessionId: 'native', exitCode: 0 });

      const newRun = chatRunRegistry.startRun({
        appSessionId: 'replaced-writer', provider: 'codex', providerSessionId: null, connection: new FakeConnection(), userId: null,
      });
      assert.ok(newRun);
      assert.equal(chatRunRegistry.getRun('replaced-writer'), newRun);
      assert.equal(oldRun.events.size, 0, 'replacement releases the old payloads without waiting for the timer');
      assert.equal(oldRun.snapshotSeqs.size, 0, 'replacement releases the old replay index');

      newRun.writer.send({ kind: 'text', id: 'new-reply', provider: 'codex', content: 'new' });
      assert.deepEqual(chatRunRegistry.replayEvents('replaced-writer', 0).map((event) => event.id), ['new-reply']);

      const deliveredBefore = oldConnection.frames.length;
      oldRun.writer.send({
        kind: 'tool_result', id: 'old-tool:result', provider: 'codex', toolId: 'old-tool', content: 'late old',
      });
      assert.equal(oldConnection.frames.length, deliveredBefore + 1, 'the old writer still delivers late frames');
      assert.equal(oldRun.events.size, 0, 'a late keyed snapshot cannot regrow the displaced cache');
      assert.equal(oldRun.snapshotSeqs.size, 0, 'a late keyed snapshot cannot regrow the displaced index');

      mock.timers.tick(FIVE_MINUTES);
      assert.equal(chatRunRegistry.getRun('replaced-writer'), newRun, 'the newer run keeps its own slot');
      assert.equal(oldRun.events.size, 0, 'the old timer does not resurrect the displaced cache');
      assert.equal(oldRun.snapshotSeqs.size, 0);

      assert.deepEqual(
        chatRunRegistry.replayEvents('replaced-writer', 0).map((event) => event.id),
        ['new-reply'],
        'the old timer never disturbs the newer run\'s replay',
      );
      assert.equal(newRun.events.size, 1);
    });
  } finally {
    mock.timers.reset();
  }
});

test('replacing a passive run without an eviction timer releases its cache immediately', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('passive-replaced', 'codex', '/workspace/demo');
    const passiveRun = chatRunRegistry.startRun({
      appSessionId: 'passive-replaced', provider: 'codex', providerSessionId: null, connection: null, userId: null,
      passive: true,
    });
    assert.ok(passiveRun);
    passiveRun.writer.send({ kind: 'text', id: 'passive-reply', provider: 'codex', content: 'passive' });
    assert.equal(passiveRun.events.size, 1);

    const newRun = chatRunRegistry.startRun({
      appSessionId: 'passive-replaced', provider: 'codex', providerSessionId: null, connection: null, userId: null,
    });
    assert.ok(newRun);
    assert.equal(chatRunRegistry.getRun('passive-replaced'), newRun);
    assert.equal(passiveRun.events.size, 0, 'replacement releases a passive run even though it never armed a timer');
    assert.equal(passiveRun.snapshotSeqs.size, 0);

    passiveRun.writer.send({
      kind: 'tool_result', id: 'passive-tool:result', provider: 'codex', toolId: 'passive-tool', content: 'late',
    });
    assert.equal(passiveRun.events.size, 0, 'late keyed snapshots cannot regrow the passive cache');
    assert.equal(passiveRun.snapshotSeqs.size, 0, 'late keyed snapshots cannot regrow the passive index');
    assert.deepEqual(chatRunRegistry.replayEvents('passive-replaced', 0), []);
  });
});

test('a refreshed tab stops receiving once its old socket is closed', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('app-run-5b', 'opencode', '/workspace/demo');
    const staleConnection = new FakeConnection();
    const run = chatRunRegistry.startRun({
      appSessionId: 'app-run-5b',
      provider: 'opencode',
      providerSessionId: null,
      connection: staleConnection,
      userId: null,
    });
    assert.ok(run);

    // The page reloads: the original socket closes and the fresh one subscribes.
    staleConnection.readyState = 3;
    const reloadedConnection = new FakeConnection();
    assert.equal(chatRunRegistry.attachConnection('app-run-5b', reloadedConnection), true);

    run.writer.send({ kind: 'stream_delta', provider: 'opencode', sessionId: 'o', content: 'after' });
    run.writer.send({ kind: 'stream_delta', provider: 'opencode', sessionId: 'o', content: 'later' });

    assert.deepEqual(staleConnection.frames, []);
    assert.deepEqual(reloadedConnection.frames.map((frame) => frame.content), ['after', 'later']);
  });
});

test('startRun rejects a second concurrent run for the same session', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('app-run-6', 'opencode', '/workspace/demo');
    const connection = new FakeConnection();
    const first = chatRunRegistry.startRun({
      appSessionId: 'app-run-6',
      provider: 'opencode',
      providerSessionId: null,
      connection,
      userId: null,
    });
    assert.ok(first);

    const second = chatRunRegistry.startRun({
      appSessionId: 'app-run-6',
      provider: 'opencode',
      providerSessionId: null,
      connection,
      userId: null,
    });
    assert.equal(second, null);

    // After the run finishes a new one is allowed again.
    chatRunRegistry.completeRun('app-run-6', { exitCode: 0 });
    const third = chatRunRegistry.startRun({
      appSessionId: 'app-run-6',
      provider: 'opencode',
      providerSessionId: null,
      connection,
      userId: null,
    });
    assert.ok(third);
  });
});
