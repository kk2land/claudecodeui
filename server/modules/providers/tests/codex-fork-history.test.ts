import assert from 'node:assert/strict';
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, initializeDatabase, sessionRuntimeDb, sessionsDb } from '@/modules/database/index.js';
import { CodexSessionsProvider } from '@/modules/providers/list/codex/codex-sessions.provider.js';

type Row = Record<string, unknown>;

function turn(id: string, prompt: string, clientId?: string): Row[] {
  return [
    { type: 'event_msg', payload: { type: 'task_started', turn_id: id } },
    { type: 'event_msg', payload: { type: 'item_completed', turn_id: id,
      item: { type: 'UserMessage', client_id: clientId, content: [{ type: 'input_text', text: prompt }] } } },
    { type: 'response_item', payload: { type: 'message', role: 'assistant',
      content: [{ type: 'output_text', text: `answer: ${prompt}` }] } },
    { type: 'event_msg', payload: { type: 'task_complete', turn_id: id } },
  ];
}

function encode(rows: Row[]): string {
  return rows.map((row) => JSON.stringify({ timestamp: '2026-10-08T14:00:00Z', ...row })).join('\n') + '\n';
}

async function withRollouts(run: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'codex-fork-history-'));
  const previous = process.env.DATABASE_PATH;
  closeConnection();
  process.env.DATABASE_PATH = path.join(root, 'auth.db');
  await initializeDatabase();
  try {
    await run(root);
  } finally {
    closeConnection();
    if (previous === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = previous;
    await rm(root, { recursive: true, force: true });
  }
}

async function rollout(root: string, id: string, rows: Row[], metadata: Row = {}, index = true): Promise<string> {
  const directory = path.join(root, '.codex', 'sessions', '2026', '10', '08');
  await mkdir(directory, { recursive: true });
  const file = path.join(directory, `rollout-${id}.jsonl`);
  await writeFile(file, encode([{ type: 'session_meta', payload: { id, cwd: root, ...metadata } }, ...rows]));
  if (index) sessionsDb.createSession(id, 'codex', root, id, undefined, undefined, file);
  return file;
}

async function reference(id: string, file: string): Promise<Row> {
  const content = await readFile(file);
  return { history_mode: 'paginated', forked_from_id: id, history_base: {
    thread_id: id, end_ordinal_exclusive: content.toString().split('\n').length - 1,
    end_byte_offset: content.length,
  } };
}

test('metadata-only Codex forks show frozen inherited prompts, replies and edit anchors', async () => {
  await withRollouts(async (root) => {
    const source = await rollout(root, 'source', turn('turn-a', '한글 원본', 'client-source'));
    await rollout(root, 'fork', [], await reference('source', source));
    // A fork remains a snapshot while the source keeps receiving turns.
    await appendFile(source, encode(turn('turn-later', 'must stay on the source')));
    const provider = new CodexSessionsProvider();
    const history = await provider.fetchHistory('fork');
    assert.deepEqual(history.messages.map((message) => message.content), ['한글 원본', 'answer: 한글 원본']);
    assert.equal(history.messages[0].transcriptAnchorId, 'turn-a');
    assert.equal(history.messages[0].clientMessageId, 'client-source');
    assert.ok(history.messages.every((message) => message.sessionId === 'fork'));
    assert.deepEqual(await provider.resolveEditAnchor('fork', 'turn-a'), { found: true, resumeThroughId: null });
    assert.equal((await provider.resolveEditAnchor('fork', 'turn-later')).found, false);
  });
});

test('retained provider rows cannot shadow an indexed Codex fork history source', async () => {
  await withRollouts(async (root) => {
    const source = await rollout(root, 'shared-source', turn('turn-a', 'native source'));
    await rollout(root, 'fork', [], await reference('shared-source', source));
    const movedSource = path.join(root, 'retained-native-source.jsonl');
    await writeFile(movedSource, await readFile(source));
    await rm(source);
    sessionsDb.createSession('shared-source', 'codex', root, 'Native', undefined, undefined, movedSource);
    sessionsDb.createSession('shared-source', 'gptweb', root, 'Retired', undefined, '2099-01-01T00:00:00Z');

    const provider = new CodexSessionsProvider();
    const history = await provider.fetchHistory('fork');
    assert.deepEqual(history.messages.map((message) => message.content), ['native source', 'answer: native source']);
    assert.deepEqual(await provider.resolveEditAnchor('fork', 'turn-a'), { found: true, resumeThroughId: null });
  });
});

test('forks of forks combine frozen ancestors and new local turns in order, including pagination', async () => {
  await withRollouts(async (root) => {
    const source = await rollout(root, 'source', turn('turn-a', 'first'));
    const child = await rollout(root, 'child', turn('turn-b', 'second'), await reference('source', source));
    await rollout(root, 'grandchild', turn('turn-c', 'third'), await reference('child', child));
    await appendFile(child, encode(turn('turn-later', 'not inherited')));
    const provider = new CodexSessionsProvider();
    const history = await provider.fetchHistory('grandchild');
    assert.deepEqual(history.messages.map((message) => message.content), [
      'first', 'answer: first', 'second', 'answer: second', 'third', 'answer: third',
    ]);
    assert.deepEqual(await provider.resolveEditAnchor('grandchild', 'turn-c'), { found: true, resumeThroughId: 'turn-b' });
    const page = await provider.fetchHistory('grandchild', { limit: 2, offset: 2 });
    assert.deepEqual(page.messages.map((message) => message.content), ['second', 'answer: second']);
    assert.equal(page.total, 6);
    assert.equal(page.hasMore, true);
  });
});

test('history_base can point at a grandparent rather than the immediate fork source', async () => {
  await withRollouts(async (root) => {
    const source = await rollout(root, 'source', turn('turn-a', 'first'));
    await rollout(root, 'child', turn('turn-b', 'excluded'), await reference('source', source));
    await rollout(root, 'grandchild', [], { ...await reference('source', source), forked_from_id: 'child' });
    const history = await new CodexSessionsProvider().fetchHistory('grandchild');
    assert.deepEqual(history.messages.map((message) => message.content), ['first', 'answer: first']);
  });
});

test('unindexed and archived history sources are resolved from native storage', async () => {
  await withRollouts(async (root) => {
    const source = await rollout(root, 'source', turn('turn-a', 'still available'), {}, false);
    await rollout(root, 'fork', [], await reference('source', source));
    const archived = path.join(root, '.codex', 'archived_sessions');
    await mkdir(archived);
    await writeFile(path.join(archived, 'rollout-source.jsonl'), await readFile(source));
    await rm(source);
    const history = await new CodexSessionsProvider().fetchHistory('fork');
    assert.equal(history.messages[0].content, 'still available');
  });
});

test('copied legacy forks do not duplicate history using forked_from_id', async () => {
  await withRollouts(async (root) => {
    await rollout(root, 'source', turn('turn-a', 'copied'));
    await rollout(root, 'fork', turn('turn-a', 'copied'), { forked_from_id: 'source' });
    assert.equal((await new CodexSessionsProvider().fetchHistory('fork')).messages.length, 2);
  });
});

test('missing and invalid inherited history fail visibly instead of returning an empty conversation', async () => {
  await withRollouts(async (root) => {
    const provider = new CodexSessionsProvider();
    await rollout(root, 'missing', [], { history_base: { thread_id: 'absent', end_byte_offset: 100 } });
    await assert.rejects(provider.fetchHistory('missing'), { code: 'CODEX_HISTORY_SOURCE_UNAVAILABLE' });
    await rollout(root, 'invalid', [], { history_base: { thread_id: '../source', end_byte_offset: -1 } });
    await assert.rejects(provider.fetchHistory('invalid'), { code: 'CODEX_HISTORY_SOURCE_INVALID' });
    const source = await rollout(root, 'source', turn('turn-a', 'short'));
    await rollout(root, 'truncated', [], await reference('source', source));
    await writeFile(source, '');
    await assert.rejects(provider.fetchHistory('truncated'), { code: 'CODEX_HISTORY_SOURCE_INVALID' });
    const cyclic = await rollout(root, 'cycle', [], { history_base: { thread_id: 'cycle', end_byte_offset: 1 } });
    assert.ok(cyclic);
    await assert.rejects(provider.fetchHistory('cycle'), { code: 'CODEX_HISTORY_SOURCE_INVALID' });
  });
});

test('archived source and fork sessions preserve confirmed Worker handoff history without masking real stops', async () => {
  await withRollouts(async (root) => {
    const pureExecYield = 'const t=await tools.mcp__cloudcli_workers__worker_yield({});if(t.isError)text(t);';
    const sourceFile = await rollout(root, 'source-native', [
      { type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-handoff' } },
      { type: 'event_msg', payload: { type: 'item_completed', turn_id: 'turn-handoff',
        item: { type: 'UserMessage', content: [{ type: 'input_text', text: 'delegate work' }] } } },
      { type: 'response_item', payload: { type: 'function_call', name: 'mcp__cloudcli_workers__worker_start', call_id: 'start-1', arguments: '{}' } },
      { type: 'response_item', payload: { type: 'function_call_output', call_id: 'start-1', output: '{"workerId":"w1"}' } },
      { type: 'response_item', payload: { type: 'custom_tool_call', name: 'exec', call_id: 'yield-pure', input: pureExecYield } },
      { type: 'response_item', payload: { type: 'custom_tool_call_output', call_id: 'yield-pure', output: 'aborted by user' } },
      { type: 'event_msg', payload: { type: 'turn_aborted', reason: 'interrupted' } },

      { type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-real-stop' } },
      { type: 'event_msg', payload: { type: 'item_completed', turn_id: 'turn-real-stop',
        item: { type: 'UserMessage', content: [{ type: 'input_text', text: 'stop manually' }] } } },
      { type: 'response_item', payload: { type: 'function_call', name: 'mcp__cloudcli_workers__worker_yield', call_id: 'yield-unmarked', arguments: '{}' } },
      { type: 'response_item', payload: { type: 'function_call_output', call_id: 'yield-unmarked', output: 'aborted by user' } },
      { type: 'event_msg', payload: { type: 'turn_aborted', reason: 'interrupted' } },
    ], {}, false);

    sessionsDb.createAppSession('app-source', 'codex', root, 'Source');
    sessionsDb.assignProviderSessionId('app-source', 'source-native');
    sessionsDb.createSession('source-native', 'codex', root, 'Source', undefined, undefined, sourceFile);
    sessionRuntimeDb.recordWorkerHandoffTurn('app-source', 'turn-handoff');

    const forkFile = await rollout(root, 'fork-native', [], await reference('source-native', sourceFile), false);
    sessionsDb.createForkedSession({
      sessionId: 'app-fork',
      provider: 'codex',
      projectPath: root,
      customName: 'Fork',
      providerSessionId: 'fork-native',
      jsonlPath: forkFile,
      forkedFromSessionId: 'app-source',
      model: null,
      effort: null,
    });

    const provider = new CodexSessionsProvider();
    const assertForkHandoffHistory = async () => {
      const history = await provider.fetchHistory('app-fork');
      const tools = history.messages.filter((message) => message.kind === 'tool_use');
      const notes = history.messages.filter((message) => message.kind === 'task_notification');

      assert.deepEqual(tools.map((tool) => tool.toolId), ['start-1', 'yield-unmarked']);
      assert.deepEqual(
        notes.map((note) => ({ status: note.status, summary: note.summary })),
        [
          { status: 'worker_handoff', summary: 'Waiting for Worker' },
          { status: 'info', summary: 'Turn interrupted' },
        ],
      );
      assert.equal(notes[0]?.id, 'codex:turn-handoff:worker_handoff');
    };

    // Active source + active fork.
    await assertForkHandoffHistory();

    // Archiving the source hides it from sidebar forkAncestors, but history keeps handoff rendering.
    sessionsDb.updateSessionIsArchived('app-source', true);
    assert.deepEqual(sessionsDb.getForkAncestors('app-fork'), []);
    await assertForkHandoffHistory();

    // Archiving the fork as well keeps the same history rendering.
    sessionsDb.updateSessionIsArchived('app-fork', true);
    await assertForkHandoffHistory();

    // Codex's native archive moves the source transcript, and the app's
    // synchronizer prunes the stale indexed row, cascading its markers. The
    // fork must read the archived file and keep rendering the handoff.
    const archived = path.join(root, '.codex', 'archived_sessions');
    await mkdir(archived, { recursive: true });
    await writeFile(path.join(archived, path.basename(sourceFile)), await readFile(sourceFile));
    await rm(sourceFile);
    assert.equal(sessionsDb.deleteSessionById('app-source'), true);
    assert.equal(sessionsDb.getSessionById('app-source'), null);
    assert.equal(sessionRuntimeDb.getWorkerHandoffTurnIds('app-fork').has('turn-handoff'), true);
    await assertForkHandoffHistory();
  });
});
