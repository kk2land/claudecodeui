import assert from 'node:assert/strict';

import { test } from 'vitest';

import type { NormalizedMessage } from '@/shared/types';
import { normalizedToChatMessages } from '@/modules/chat/hooks/useChatMessages';

function message(
  id: string,
  overrides: Partial<NormalizedMessage>,
): NormalizedMessage {
  return {
    id,
    sessionId: 'session-1',
    timestamp: '2026-08-19T12:00:00.000Z',
    provider: 'claude',
    kind: 'text',
    role: 'assistant',
    content: id,
    ...overrides,
  };
}

for (const provider of ['codex', 'opencode'] as const) {
  for (const status of ['completed', 'running', 'failed', 'cancelled', 'interrupted', 'unknown']) {
    test(`${provider} renders a Worker ${status} wake-up as a task notification and result`, () => {
      const title = `Worker ${status === 'running' ? 'progress' : 'result'} (batch batch-1).`;
      const statusLine = { running: 'running (soft)', completed: 'completed (needs acceptance)', failed: 'failed', cancelled: 'cancelled', interrupted: 'interrupted', unknown: 'unknown' }[status];
      const result = [
        'Worker: worker-1',
        'Run: run-1',
        `Status: ${statusLine}`,
        'Event: notification-1',
        'Task: W1 v2',
        'Reason: plan checkpoint',
        'Evidence:',
        '- npm test passed',
        'Summary: First line',
      ].join('\n');
      const content = [title, '', result].join('\n');
      const live = message('worker-live', { provider, role: 'user', content });
      const history = message('worker-history', { provider, role: 'user', content });

      for (const source of [live, history]) {
        const rows = normalizedToChatMessages([source]);
        assert.equal(rows.length, 2);
        assert.equal(rows[0].type, 'assistant');
        assert.equal(rows[0].isTaskNotification, true);
        assert.equal(rows[0].taskNotificationStatus, status);
        assert.equal(rows[0].content, title);
        assert.equal(rows[1].type, 'assistant');
        assert.equal(rows[1].content, result);
        assert.ok(rows.every((row) => !row.content?.includes('Flag:')));
      }
    });
  }
}

test('renders the bf808b79 running wake-up with guard and old tutorial paragraphs', () => {
  const content = [
    'Automatic Worker progress reminder / execution result (batch batch-1).',
    'This is not user acceptance. Review the result before continuing.',
    'A running status is a soft reminder. Match this notification in one worker_context call, read worker_logs by runId to compare deliverables, diff and verification evidence, and wait for the next notification while there is useful progress. Use worker_list only when the user explicitly asks for status.',
    'For deviation or a persistent stall cancel only that worker with worker_cancel (pause: false) and confirm the stop before resuming. A user Stop needs an explicit continuation, and an unknown run needs verification that it stopped before worker_recover.',
    '',
    'Worker: worker-1\nRun: run-1\nStatus: running\nSummary: Still working.',
  ].join('\n');
  const rows = normalizedToChatMessages([message('bf-running', { provider: 'codex', role: 'user', content })]);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].isTaskNotification, true);
  assert.equal(rows[0].taskNotificationStatus, 'running');
  assert.equal(rows[0].content, 'Automatic Worker progress reminder / execution result (batch batch-1).');
  assert.equal(rows[1].content, 'Worker: worker-1\nRun: run-1\nStatus: running\nSummary: Still working.');
  assert.ok(rows.every((row) => !row.content?.includes('worker_context')));
});

test('renders the f3654489 wake-up whose guard mentions Codex', () => {
  const result = 'Worker: worker-2\nRun: run-2\nStatus: completed\nEvent: notification-2\nSummary: Done.';
  const content = [
    'Automatic Worker execution result (batch batch-2).',
    'This is not user acceptance. Review the result with Codex before continuing.',
    '',
    result,
  ].join('\n');
  const rows = normalizedToChatMessages([message('f365', { provider: 'claude', role: 'user', content })]);
  assert.equal(rows[0].isTaskNotification, true);
  assert.equal(rows[0].taskNotificationStatus, 'completed');
  assert.equal(rows[1].content, result);
});

test('parses a legacy batch with multiple results after old envelope prose', () => {
  const result = [
    'Worker: worker-1\nRun: run-1\nStatus: completed\nSummary: Done.',
    'Worker: worker-2\nRun: run-2\nStatus: cancelled\nSummary: Stopped.',
  ].join('\n');
  const content = [
    'Automatic Worker progress reminder / execution result (batch batch-3).',
    'This is not user acceptance. Review the result before continuing.',
    'Ack each event id with worker_ack; that only confirms receipt.',
    '',
    result,
  ].join('\n');
  const rows = normalizedToChatMessages([message('legacy-batch', { provider: 'codex', role: 'user', content })]);
  assert.equal(rows[0].isTaskNotification, true);
  assert.equal(rows[0].taskNotificationStatus, 'cancelled');
  assert.equal(rows[1].content, result);
});

test('keeps rendering a legacy Worker wake-up without ledger fields', () => {
  const result = 'Worker: worker-1\nRun: run-1\nStatus: completed\nSummary: Legacy result.';
  const content = `Automatic Worker execution result (batch batch-1).\nThis is not user acceptance. Review the result before continuing.\n\n${result}`;
  const rows = normalizedToChatMessages([message('legacy', { provider: 'codex', role: 'user', content })]);
  assert.equal(rows[0].isTaskNotification, true);
  assert.equal(rows[0].taskNotificationStatus, 'completed');
  assert.equal(rows[1].content, result);
});

test('keeps every result in a merged Worker batch and reports an unfinished status', () => {
  const result = [
    'Worker: worker-1\nRun: run-1\nStatus: completed (needs acceptance)\nEvent: notification-1\nSummary: Done.',
    'Worker: worker-2\nRun: run-2\nStatus: running (soft)\nEvent: notification-2\nSummary: Still working.',
  ].join('\n');
  const content = `Worker progress + result (batch batch-1).\n\n${result}`;
  const rows = normalizedToChatMessages([message('batch', { provider: 'codex', role: 'user', content })]);
  assert.equal(rows[0].taskNotificationStatus, 'running');
  assert.equal(rows[1].content, result);
});

test('ignores Status lines quoted inside a multi-line Summary', () => {
  // A completed result can quote a build log whose own lines look like status fields.
  const result = [
    'Worker: worker-1',
    'Run: run-1',
    'Status: completed (needs acceptance)',
    'Summary: Build finished.',
    'Status: failed to compile',
    'Status: failed',
  ].join('\n');
  const content = `Worker result (batch batch-1).\n\n${result}`;
  const rows = normalizedToChatMessages([message('quoted-status', { provider: 'codex', role: 'user', content })]);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].isTaskNotification, true);
  assert.equal(rows[0].taskNotificationStatus, 'completed');
  assert.equal(rows[1].content, result);
});

test('keeps a real failed run when its Summary quotes a completed status', () => {
  const result = [
    'Worker: worker-1',
    'Run: run-1',
    'Status: failed',
    'Summary: Retried and reported Status: completed at first.',
  ].join('\n');
  const content = `Worker progress + result (batch batch-1).\n\n${result}`;
  const rows = normalizedToChatMessages([message('real-failed', { provider: 'codex', role: 'user', content })]);
  assert.equal(rows[0].isTaskNotification, true);
  assert.equal(rows[0].taskNotificationStatus, 'failed');
  assert.equal(rows[1].content, result);
});

test('ordinary messages mentioning Worker results keep their author and content', () => {
  for (const content of [
    'Please fix Automatic Worker execution result rendering.',
    'Automatic Worker execution result (batch batch-1).\nThis is my own message.',
    'Automatic Worker execution result (batch batch-1).\nThis is not user acceptance. Review the result before continuing.\n\nNo result fields.',
    'Worker result (batch batch-1).\n\nNo result fields.',
    'Worker result (batch batch-1).\n\nWorker: worker-1\nRun: run-1\nStatus: completed\nStill my text.',
  ]) {
    const [row] = normalizedToChatMessages([message('human', { provider: 'codex', role: 'user', content })]);
    assert.equal(row.type, 'user');
    assert.equal(row.content, content);
  }
});

test('preserves historical UI message identity when only the stream record changes', () => {
  const first = message('first', { content: 'First answer' });
  const second = message('second', { content: 'Second answer' });
  const firstStream = message('stream', {
    kind: 'stream_delta',
    content: 'Part one',
  });

  const initial = normalizedToChatMessages([first, second, firstStream]);
  const nextStream = { ...firstStream, content: 'Part one and two' };
  const updated = normalizedToChatMessages([first, second, nextStream]);

  assert.notStrictEqual(updated, initial);
  assert.strictEqual(updated[0], initial[0]);
  assert.strictEqual(updated[1], initial[1]);
  assert.notStrictEqual(updated[2], initial[2]);
  assert.equal(updated[2]?.content, 'Part one and two');
});

test('rebuilds a tool-use UI message when its separately received result changes', () => {
  const toolUse = message('tool-use', {
    kind: 'tool_use',
    toolId: 'tool-1',
    toolName: 'Read',
    toolInput: { file_path: 'README.md' },
  });

  const withoutResult = normalizedToChatMessages([toolUse]);
  assert.equal(withoutResult[0]?.toolResult, null);

  const toolResult = message('tool-result', {
    kind: 'tool_result',
    toolId: 'tool-1',
    content: 'file contents',
  });
  const withResult = normalizedToChatMessages([toolUse, toolResult]);

  assert.equal(withResult.length, 1);
  assert.notStrictEqual(withResult[0], withoutResult[0]);
  assert.deepEqual(withResult[0]?.toolResult, {
    content: 'file contents',
    isError: false,
    toolUseResult: undefined,
  });

  const unrelatedStream = message('stream', {
    kind: 'stream_delta',
    content: 'Still working',
  });
  const afterUnrelatedUpdate = normalizedToChatMessages([
    toolUse,
    toolResult,
    unrelatedStream,
  ]);
  assert.strictEqual(afterUnrelatedUpdate[0], withResult[0]);

  const changedToolResult = {
    ...toolResult,
    content: 'updated file contents',
  };
  const afterResultChange = normalizedToChatMessages([
    toolUse,
    changedToolResult,
    unrelatedStream,
  ]);

  assert.notStrictEqual(afterResultChange[0], afterUnrelatedUpdate[0]);
  assert.strictEqual(afterResultChange[1], afterUnrelatedUpdate[1]);
  assert.equal(afterResultChange[0]?.toolResult?.content, 'updated file contents');
});

const question = 'How should the report be exported?';
const questionToolInput = {
  questions: [{ question, header: 'Export format', options: [{ label: 'Markdown' }, { label: 'Text' }] }],
};
const questionCall = message('question-call', {
  kind: 'tool_use',
  toolId: 'question-1',
  toolName: 'AskUserQuestion',
  toolInput: JSON.stringify(questionToolInput),
});
const questionReply = message('question-reply', {
  kind: 'tool_result',
  toolId: 'question-1',
  content: `Your questions have been answered: "${question}"="Markdown". You can now continue with these answers in mind.`,
});

for (const { label, result, answers } of [
  { label: 'plain acknowledgement', result: questionReply, answers: { [question]: 'Markdown' } },
  {
    label: 'legacy nested acknowledgement',
    result: { ...questionReply, content: undefined, toolResult: { content: questionReply.content!, isError: false } },
    answers: { [question]: 'Markdown' },
  },
  {
    label: 'structured answer over acknowledgement',
    result: { ...questionReply, toolUseResult: { answers: { [question]: 'Text' } } },
    answers: { [question]: 'Text' },
  },
  { label: 'skipped question', result: { ...questionReply, content: 'The user did not answer the questions.' } },
  { label: 'failed tool result', result: { ...questionReply, isError: true } },
]) {
  test(`updates the original live question card for a ${label}`, () => {
    const [pending] = normalizedToChatMessages([questionCall]);
    const rows = normalizedToChatMessages([questionCall, result]);

    assert.equal(rows.length, 1);
    assert.notStrictEqual(rows[0], pending);
    assert.deepEqual(JSON.parse(String(rows[0]?.toolInput)), {
      ...questionToolInput,
      ...(answers && { answers }),
    });
    assert.equal(pending?.toolInput, questionCall.toolInput);
  });
}

test('preserves the canonical answers already attached to a history row', () => {
  const toolInput = { ...questionToolInput, answers: { [question]: 'Text' } };
  const historyCall = { ...questionCall, toolInput, toolResult: { content: questionReply.content!, isError: false } };
  const [row] = normalizedToChatMessages([historyCall]);
  assert.deepEqual(JSON.parse(String(row?.toolInput)), toolInput);
});

test('preserves existing UI objects when an older message is prepended', () => {
  const first = message('first', { content: 'First loaded message' });
  const second = message('second', { content: 'Second loaded message' });
  const initial = normalizedToChatMessages([first, second]);

  const older = message('older', {
    content: 'Older paginated message',
    timestamp: '2026-08-18T12:00:00.000Z',
  });
  const withOlderHistory = normalizedToChatMessages([older, first, second]);

  assert.strictEqual(withOlderHistory[1], initial[0]);
  assert.strictEqual(withOlderHistory[2], initial[1]);
});

test('attaches legacy nested tool results and refreshes the cached tool row', () => {
  const call = message('call', { provider: 'codex', kind: 'tool_use', toolId: 'read-1', toolName: 'read' });
  const result = message('result', {
    provider: 'codex', kind: 'tool_result', toolId: 'read-1', content: undefined,
    toolResult: { content: 'file contents', isError: false },
  });
  const pending = normalizedToChatMessages([call]);
  const completed = normalizedToChatMessages([call, result]);
  assert.equal(completed.length, 1);
  assert.notStrictEqual(completed[0], pending[0]);
  assert.equal(completed[0].toolResult?.content, 'file contents');
  assert.equal(completed[0].toolResult?.isError, false);
  assert.strictEqual(normalizedToChatMessages([call, result])[0], completed[0]);

  const failed = normalizedToChatMessages([call, {
    ...result,
    toolResult: { content: '<tool_use_error>Access denied</tool_use_error>', isError: true },
  }]);
  assert.notStrictEqual(failed[0], completed[0]);
  assert.equal(failed[0].toolResult?.content, 'Access denied');
  assert.equal(failed[0].toolResult?.isError, true);
});

test.each([undefined, null])('renders a tool result with %s content as empty output', (content) => {
  const call = message('call', { kind: 'tool_use', toolId: 'tool-1' });
  // JSON responses can contain null even though the client contract uses optional strings.
  const result = JSON.parse(JSON.stringify(message('result', { kind: 'tool_result', toolId: 'tool-1', content: undefined })));
  result.content = content;
  const rows = normalizedToChatMessages([call, result]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].toolResult?.content, '');
  assert.equal(rows[0].toolResult?.isError, false);
});

test('flat tool results take precedence over legacy nested fields, including empty output and false errors', () => {
  const call = message('call', { kind: 'tool_use', toolId: 'tool-1' });
  const result = message('result', {
    kind: 'tool_result', toolId: 'tool-1', content: '', isError: false,
    toolResult: { content: 'stale failure', isError: true },
    toolUseResult: { status: 'done' },
  });
  assert.deepEqual(normalizedToChatMessages([call, result])[0].toolResult, {
    content: '', isError: false, toolUseResult: { status: 'done' },
  });
});

test('retains inline tool results and structured output formatting', () => {
  const call = message('call', {
    kind: 'tool_use', toolId: 'tool-1',
    toolResult: { content: '<tool_use_error>Failed</tool_use_error>', isError: true, toolUseResult: { exitCode: 1 } },
  });
  assert.deepEqual(normalizedToChatMessages([call])[0].toolResult, {
    content: 'Failed', isError: true, toolUseResult: { exitCode: 1 },
  });

  const structured = JSON.parse(JSON.stringify(call));
  structured.toolResult = { content: { files: ['README.md'] }, isError: false };
  const rows = normalizedToChatMessages([structured]);
  assert.equal(rows[0].toolResult?.content, '{"files":["README.md"]}');
});

test('renders a legacy nested result without a tool id with its error status', () => {
  const result = message('result', {
    provider: 'codex', kind: 'tool_result', content: undefined,
    toolResult: { content: 'Read failed', isError: true },
  });
  const rows = normalizedToChatMessages([result]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].type, 'error');
  assert.equal(rows[0].content, 'Read failed');
});

test('preserves both UI objects produced by an unchanged task notification', () => {
  const notification = message('task-notification', {
    role: 'user',
    content: [
      '<task-notification>',
      '<status>completed</status>',
      '<summary>Background task finished</summary>',
      '<result>Detailed result</result>',
      '</task-notification>',
    ].join('\n'),
  });

  const initial = normalizedToChatMessages([notification]);
  assert.equal(initial.length, 2);

  const unrelated = message('unrelated', { content: 'A later message' });
  const updated = normalizedToChatMessages([notification, unrelated]);

  assert.strictEqual(updated[0], initial[0]);
  assert.strictEqual(updated[1], initial[1]);
  assert.equal(updated[0]?.isTaskNotification, true);
  assert.equal(updated[1]?.content, 'Detailed result');
});

test('folds the live task events of a background launch onto the tool row that launched it', () => {
  // The four `system` task subtypes the SDK emits for a running workflow,
  // normalized to `task_status` by the server. `updated` names only the task
  // id, so the row has to be found through the start event that paired it
  // with its tool call.
  const workflowCall = message('workflow-call', {
    kind: 'tool_use',
    toolId: 'toolu_workflow_1',
    toolName: 'Workflow',
    toolInput: { script: "export const meta = { name: 'audit' }", description: 'Audit the frontend' },
  });
  const started = message('task-started', {
    kind: 'task_status',
    event: 'started',
    taskId: 'wxkj4kcvd',
    toolUseId: 'toolu_workflow_1',
    taskType: 'local_workflow',
    workflowName: 'audit',
    description: 'Audit the frontend',
  });
  const progress = message('task-progress', {
    kind: 'task_status',
    event: 'progress',
    taskId: 'wxkj4kcvd',
    toolUseId: 'toolu_workflow_1',
    summary: 'Verify 3/6',
    usage: { totalTokens: 1_000, toolUses: 12, durationMs: 65_000 },
  });

  const running = normalizedToChatMessages([workflowCall, started, progress]);
  assert.equal(running.length, 1, 'task events are folded, never rendered on their own');
  assert.deepEqual(running[0]?.taskStatus, {
    status: 'running',
    taskId: 'wxkj4kcvd',
    taskType: 'local_workflow',
    workflowName: 'audit',
    description: 'Audit the frontend',
    summary: 'Verify 3/6',
    usage: { totalTokens: 1_000, toolUses: 12, durationMs: 65_000 },
  });

  // A newer event must rebuild the row's cached projection, or the card keeps
  // drawing the state it had when the row was first converted.
  const stopped = message('task-updated', {
    kind: 'task_status',
    event: 'updated',
    taskId: 'wxkj4kcvd',
    status: 'stopped',
  });
  const afterStop = normalizedToChatMessages([workflowCall, started, progress, stopped]);
  assert.notStrictEqual(afterStop[0], running[0]);
  assert.equal(afterStop[0]?.taskStatus?.status, 'stopped');
  assert.equal(afterStop[0]?.taskStatus?.summary, 'Verify 3/6', 'what earlier events said is kept');

  const finished = message('task-notification-live', {
    kind: 'task_status',
    event: 'notification',
    taskId: 'wxkj4kcvd',
    toolUseId: 'toolu_workflow_1',
    status: 'completed',
    summary: 'Dynamic workflow "audit" completed',
  });
  const afterFinish = normalizedToChatMessages([workflowCall, started, progress, finished]);
  assert.equal(afterFinish[0]?.taskStatus?.status, 'completed');
  assert.equal(afterFinish[0]?.taskStatus?.summary, 'Dynamic workflow "audit" completed');

  // Unchanged events leave the row's identity alone, like any other source.
  assert.strictEqual(normalizedToChatMessages([workflowCall, started, progress, finished])[0], afterFinish[0]);
});

test('keeps the last agent list a workflow\'s progress named through events that name none', () => {
  // A run's progress events report on its agents only once it has spawned
  // some, and later ones can carry an empty list; the card must keep drawing
  // the last list it was given rather than blanking between events.
  //
  // A fresh row per scenario: the projection cache keys a launch row on the
  // newest event folded onto it, which both scenarios below end on.
  const workflowCall = () => message('workflow-call', {
    kind: 'tool_use',
    toolId: 'toolu_workflow_1',
    toolName: 'Workflow',
    toolInput: { script: "export const meta = { name: 'audit' }" },
  });
  const agents = [
    { index: 0, label: 'audit:chat', agentId: 'aa1e064cf8bd159d6', state: 'done' as const },
    { index: 1, label: 'audit:sidebar', agentId: 'a9cfe29aa8f2afcbf', state: 'running' as const, lastToolName: 'Grep' },
  ];
  const withAgents = message('task-progress-1', {
    kind: 'task_status',
    event: 'progress',
    taskId: 'wxkj4kcvd',
    toolUseId: 'toolu_workflow_1',
    usage: { totalTokens: 1_000, toolUses: 12, durationMs: 65_000 },
    agents,
  });
  const withoutAgents = message('task-progress-2', {
    kind: 'task_status',
    event: 'progress',
    taskId: 'wxkj4kcvd',
    toolUseId: 'toolu_workflow_1',
    usage: { totalTokens: 1_200, toolUses: 14, durationMs: 70_000 },
    agents: [],
  });

  // Before any event names agents, the row carries none at all.
  const [early] = normalizedToChatMessages([workflowCall(), withoutAgents]);
  assert.equal('agents' in (early?.taskStatus ?? {}), false);

  const [row] = normalizedToChatMessages([workflowCall(), withAgents, withoutAgents]);
  assert.deepEqual(row?.taskStatus?.agents, agents);
  assert.equal(row?.taskStatus?.usage?.toolUses, 14, 'the rest of the newer event still lands');
});

test('an updated event finds a call launched before this page loaded through its acknowledgement', () => {
  // After a reload mid-run the `started` event that pairs task and call is
  // gone; the launch acknowledgement in history names the task, and a
  // `task_updated` — the only event that says a task was killed — names
  // nothing else.
  const workflowCall = message('workflow-call', {
    kind: 'tool_use',
    toolId: 'toolu_workflow_1',
    toolName: 'Workflow',
    toolInput: { script: "export const meta = { name: 'audit' }" },
  });
  const launchAck = message('workflow-ack', {
    kind: 'tool_result',
    toolId: 'toolu_workflow_1',
    content: 'Workflow launched in background. Task ID: wxkj4kcvd',
    toolUseResult: { status: 'async_launched', taskId: 'wxkj4kcvd', taskType: 'local_workflow', workflowName: 'audit' },
  });
  const killed = message('task-updated', {
    kind: 'task_status',
    event: 'updated',
    taskId: 'wxkj4kcvd',
    status: 'stopped',
  });

  const [row] = normalizedToChatMessages([workflowCall, launchAck, killed]);
  assert.equal(row?.taskStatus?.status, 'stopped');
});
