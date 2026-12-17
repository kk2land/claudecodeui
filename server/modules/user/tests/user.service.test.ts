import assert from 'node:assert/strict';
import test from 'node:test';

import { chatRunRegistry } from '@/modules/websocket/index.js';
import {
  AppError,
  RESIDENT_HISTORY_CLEANING_CODE,
  RESIDENT_HISTORY_CLEANING_MESSAGE,
} from '@/shared/index.js';

import { createUserService } from '../user.service.js';

type UserDependencies = Parameters<typeof createUserService>[0];

const noDrafts: UserDependencies['drafts'] = {
  getDrafts: () => [],
  saveDraft: () => undefined,
  saveDraftText: () => undefined,
  appendQueuedMessage: (_userId, _scope, message) => ({ queuedMessage: message, appended: false }),
  enqueueChatMessage: (_userId, _scope, message) => ({
    queuedMessage: { ...message, id: 'ticket' },
    appended: false,
    alreadySent: false,
  }),
  clearQueuedMessage: () => undefined,
  deleteDraft: () => undefined,
};

function createDependencies(overrides: Partial<UserDependencies> = {}): UserDependencies {
  return {
    users: {
      getGitConfig: () => undefined,
      updateGitConfig: () => undefined,
      completeOnboarding: () => undefined,
      hasCompletedOnboarding: () => false,
    },
    preferences: {
      getPreferences: () => ({}),
      savePreferences: () => undefined,
    },
    drafts: noDrafts,
    readSystemGitConfig: async () => ({ git_name: null, git_email: null }),
    applyGlobalGitConfig: async () => undefined,
    logInfo: () => undefined,
    logError: () => undefined,
    ...overrides,
  };
}

test('getGitConfig imports system configuration when the repository is empty', async () => {
  const updates: unknown[][] = [];
  const service = createUserService(createDependencies({
    users: {
      getGitConfig: () => undefined,
      updateGitConfig: (...args) => updates.push(args),
      completeOnboarding: () => undefined,
      hasCompletedOnboarding: () => false,
    },
    readSystemGitConfig: async () => ({ git_name: 'Alice', git_email: 'alice@example.com' }),
  }));

  const result = await service.getGitConfig(7);

  assert.equal(result.gitName, 'Alice');
  assert.deepEqual(updates, [[7, 'Alice', 'alice@example.com']]);
});

test('updateGitConfig persists valid input and invokes the Git adapter', async () => {
  const operations: string[] = [];
  const service = createUserService(createDependencies({
    users: {
      getGitConfig: () => undefined,
      updateGitConfig: (_id, name, email) => operations.push(`persist:${name}:${email}`),
      completeOnboarding: () => undefined,
      hasCompletedOnboarding: () => false,
    },
    applyGlobalGitConfig: async (name, email) => {
      operations.push(`git:${name}:${email}`);
    },
  }));

  await service.updateGitConfig(1, 'Alice', 'alice@example.com');
  assert.deepEqual(operations, [
    'persist:Alice:alice@example.com',
    'git:Alice:alice@example.com',
  ]);
});

test('savePreferences forwards only the keys the client sent', () => {
  const saved: Array<Record<string, unknown>> = [];
  const service = createUserService(createDependencies({
    preferences: {
      getPreferences: () => ({ theme: 'dark' }),
      savePreferences: (_id, updates) => saved.push(updates),
    },
  }));

  const result = service.savePreferences(3, { theme: 'light' });

  assert.deepEqual(saved, [{ theme: 'light' }]);
  assert.deepEqual(result.preferences, { theme: 'dark' });
});

test('savePreferences rejects a non-object body', () => {
  const service = createUserService(createDependencies());

  assert.throws(() => service.savePreferences(3, ['theme']), /object/i);
  assert.throws(() => service.savePreferences(3, 'theme'), /object/i);
});

test('savePreferences rejects an over-long preference key', () => {
  const service = createUserService(createDependencies());

  assert.throws(() => service.savePreferences(3, { ['k'.repeat(201)]: 1 }), /1-200/);
});

test('saveDraft stores the text and queued message under the given scope', () => {
  const saved: unknown[][] = [];
  const service = createUserService(createDependencies({
    drafts: { ...noDrafts, saveDraft: (...args) => saved.push(args) },
  }));

  service.saveDraft(5, 'session-1', {
    scope: 'session-1',
    text: 'half a thought',
    queuedMessage: { content: 'later' },
  });

  assert.deepEqual(saved, [[5, 'session-1', {
    text: 'half a thought',
    queuedMessages: [{ content: 'later' }],
  }]]);
});

test('saveDraft without a queue writes only text and preserves the stored FIFO', () => {
  const saved: unknown[][] = [];
  const textOnly: unknown[][] = [];
  const service = createUserService(createDependencies({
    drafts: {
      ...noDrafts,
      saveDraft: (...args) => saved.push(args),
      saveDraftText: (...args) => textOnly.push(args),
    },
  }));

  service.saveDraft(5, 'session-1', { scope: 'session-1', text: 'typing' });

  assert.deepEqual(textOnly, [[5, 'session-1', 'typing']]);
  assert.deepEqual(saved, []);
});

test('saveDraft accepts a five-entry queue and rejects a sixth', () => {
  const saved: unknown[][] = [];
  const service = createUserService(createDependencies({
    drafts: {
      ...noDrafts,
      getDrafts: () => [],
      saveDraft: (...args) => saved.push(args),
      deleteDraft: () => undefined,
    },
  }));
  const queue = ['one', 'two', 'three', 'four', 'five'].map((content) => ({ content }));

  service.saveDraft(5, 'session-1', { scope: 'session-1', queuedMessages: queue });
  assert.deepEqual(saved, [[5, 'session-1', { text: '', queuedMessages: queue }]]);

  assert.throws(
    () => service.saveDraft(5, 'session-1', {
      queuedMessages: [...queue, { content: 'six' }],
    }),
    (error: Error & { code?: string }) => error.code === 'QUEUE_LIMIT_REACHED',
  );
});

test('saveDraft adopts a legacy single queued message and rejects a non-array queue', () => {
  const saved: unknown[][] = [];
  const service = createUserService(createDependencies({
    drafts: {
      ...noDrafts,
      getDrafts: () => [],
      saveDraft: (...args) => saved.push(args),
      deleteDraft: () => undefined,
    },
  }));

  service.saveDraft(5, 'session-1', { queuedMessage: { content: 'legacy' } });
  assert.deepEqual(saved, [[5, 'session-1', { text: '', queuedMessages: [{ content: 'legacy' }] }]]);

  assert.throws(
    () => service.saveDraft(5, 'session-1', { queuedMessages: 'not-an-array' }),
    (error: Error & { code?: string }) => error.code === 'INVALID_QUEUED_MESSAGES',
  );
});

test('appendQueuedMessage hands the repository the message and returns what is now queued', () => {
  const appended: unknown[][] = [];
  const changed: string[] = [];
  const service = createUserService(createDependencies({
    drafts: {
      ...noDrafts,
      appendQueuedMessage: (...args) => {
        appended.push(args);
        return { queuedMessage: { ...args[2], id: 'voice-ticket' }, appended: false };
      },
    },
    onQueueChanged: (scope) => changed.push(scope),
  }));

  const result = service.appendQueuedMessage(5, 'session-1', {
    content: 'B',
    options: { model: 'opus' },
    attachments: [{ name: 'b.txt' }],
    stray: 'dropped',
  }, true);

  assert.deepEqual(appended, [[5, 'session-1', {
    content: 'B',
    options: { model: 'opus' },
    attachments: [{ name: 'b.txt' }],
  }, true]]);
  assert.deepEqual(result, {
    success: true,
    queuedMessage: {
      content: 'B',
      options: { model: 'opus' },
      attachments: [{ name: 'b.txt' }],
      id: 'voice-ticket',
    },
    appended: false,
  });
  assert.deepEqual(changed, ['session-1'], 'an enqueue asks the dispatcher to try this scope immediately');
});

test('appendQueuedMessage forwards ifEmpty and skips notifying the dispatcher on a conflict', () => {
  const conflict = new AppError('A message is waiting.', { code: 'QUEUE_NOT_EMPTY', statusCode: 409 });
  const service = createUserService(createDependencies({
    drafts: {
      ...noDrafts,
      appendQueuedMessage: (_userId, _scope, _message, ifEmpty) => {
        assert.equal(ifEmpty, true);
        throw conflict;
      },
    },
    onQueueChanged: () => assert.fail('A refused append must not notify the dispatcher'),
  }));

  assert.throws(
    () => service.appendQueuedMessage(5, 'session-1', { content: 'voice follow-up' }, true),
    (error) => error === conflict,
  );
});

test('appendQueuedMessage refuses a message with nothing to send, or a bad scope', () => {
  const service = createUserService(createDependencies());

  assert.throws(() => service.appendQueuedMessage(5, 'session-1', { content: '  ', attachments: [] }), /text or attachments/);
  assert.throws(() => service.appendQueuedMessage(5, 'session-1', 'not an object'), /text or attachments/);
  assert.throws(() => service.appendQueuedMessage(5, '   ', { content: 'B' }), /scope/i);
});

test('appendQueuedMessage refuses, as a conflict, a slash command the repository cannot combine', () => {
  const service = createUserService(createDependencies({
    drafts: { ...noDrafts, appendQueuedMessage: () => null },
  }));

  assert.throws(
    () => service.appendQueuedMessage(5, 'session-1', { content: '/compact', attachments: [] }),
    (error: unknown) => {
      const appError = error as { code?: string; statusCode?: number; message?: string };
      assert.equal(appError.code, 'QUEUED_MESSAGE_NOT_COMBINABLE');
      assert.equal(appError.statusCode, 409);
      assert.match(appError.message ?? '', /slash command/);
      return true;
    },
  );
});

test('enqueueQueuedMessage uses the body ticket as the queue id and normalizes options', () => {
  const enqueued: unknown[][] = [];
  const changed: string[] = [];
  const service = createUserService(createDependencies({
    drafts: {
      ...noDrafts,
      enqueueChatMessage: (...args) => {
        enqueued.push(args);
        return { queuedMessage: { ...args[2], id: args[3] }, appended: true, alreadySent: false };
      },
    },
    onQueueChanged: (scope) => changed.push(scope),
  }));

  const result = service.enqueueQueuedMessage(5, ' session-1 ', ' ticket-1 ', {
    content: 'voice note',
    options: { model: 'opus', clientMessageId: 'stale-ticket' },
    attachments: [],
    stray: 'dropped',
  });

  assert.deepEqual(enqueued, [[5, 'session-1', {
    content: 'voice note',
    options: { model: 'opus', clientMessageId: 'ticket-1' },
    attachments: [],
  }, 'ticket-1', { preserveHold: true }]]);
  assert.deepEqual(result, {
    success: true,
    queuedMessage: {
      content: 'voice note',
      options: { model: 'opus', clientMessageId: 'ticket-1' },
      attachments: [],
      id: 'ticket-1',
    },
    appended: true,
    alreadySent: false,
  });
  assert.deepEqual(changed, ['session-1']);
});

test('enqueueQueuedMessage does not re-notify for a replay or an already-claimed ticket', () => {
  for (const outcome of [
    { appended: false, alreadySent: false },
    { appended: false, alreadySent: true },
  ]) {
    const service = createUserService(createDependencies({
      drafts: {
        ...noDrafts,
        enqueueChatMessage: (_userId, _scope, message) => ({
          queuedMessage: { ...message, id: 'ticket-1' },
          ...outcome,
        }),
      },
      onQueueChanged: () => assert.fail('A repeated ticket must not request a new delivery'),
    }));

    assert.deepEqual(
      service.enqueueQueuedMessage(5, 'session-1', 'ticket-1', { content: 'voice note' }),
      {
        success: true,
        queuedMessage: {
          content: 'voice note',
          options: { clientMessageId: 'ticket-1' },
          attachments: [],
          id: 'ticket-1',
        },
        ...outcome,
      },
    );
  }
});

test('enqueueQueuedMessage requires a non-empty ticket and a sendable message', () => {
  const service = createUserService(createDependencies());

  for (const ticket of [undefined, null, '', '   ', 7]) {
    assert.throws(
      () => service.enqueueQueuedMessage(5, 'session-1', ticket, { content: 'voice note' }),
      (error: Error & { code?: string; statusCode?: number }) => (
        error.code === 'INVALID_CLIENT_MESSAGE_ID' && error.statusCode === 400
      ),
    );
  }
  assert.throws(() => service.enqueueQueuedMessage(5, '   ', 'ticket-1', { content: 'x' }), /scope/i);
  assert.throws(() => service.enqueueQueuedMessage(5, 'session-1', 'ticket-1', { content: '  ' }), /text or attachments/);
});

test('durable queue entries reject a session whose history is being cleaned', () => {
  const release = chatRunRegistry.beginHistoryCleanup('cleaning-session');
  try {
    const saved: unknown[][] = [];
    const service = createUserService(createDependencies({
      drafts: {
        ...noDrafts,
        saveDraft: (...args) => saved.push(args),
        appendQueuedMessage: () => assert.fail('an append must not be persisted while cleaning'),
        enqueueChatMessage: () => assert.fail('an idempotent enqueue must not be persisted while cleaning'),
      },
      onQueueChanged: () => assert.fail('a refused queue entry must not request dispatch'),
    }));
    const cleaned = (error: unknown) => {
      const appError = error as { code?: string; statusCode?: number; message?: string };
      assert.equal(appError.code, RESIDENT_HISTORY_CLEANING_CODE);
      assert.equal(appError.statusCode, 409);
      assert.equal(appError.message, RESIDENT_HISTORY_CLEANING_MESSAGE);
      return true;
    };

    assert.throws(
      () => service.saveDraft(5, 'cleaning-session', {
        queuedMessages: [{ id: 'queued-1', content: 'not queued', attachments: [] }],
      }),
      cleaned,
    );
    assert.throws(
      () => service.appendQueuedMessage(5, 'cleaning-session', { content: 'not queued', attachments: [] }),
      cleaned,
    );
    assert.throws(
      () => service.enqueueQueuedMessage(5, 'cleaning-session', 'ticket-1', {
        content: 'not queued',
        attachments: [],
      }),
      cleaned,
    );

    // Clearing an existing queue and unrelated sessions keep working.
    assert.deepEqual(service.saveDraft(5, 'cleaning-session', { queuedMessages: [] }), { success: true });
    assert.deepEqual(service.saveDraft(5, 'other-session', { queuedMessages: [] }), { success: true });
    assert.deepEqual(saved, [
      [5, 'cleaning-session', { text: '', queuedMessages: [] }],
      [5, 'other-session', { text: '', queuedMessages: [] }],
    ]);
  } finally {
    release();
  }
});

test('clearQueuedMessage clears the named scope', () => {
  const cleared: unknown[][] = [];
  const service = createUserService(createDependencies({
    drafts: { ...noDrafts, clearQueuedMessage: (...args) => cleared.push(args) },
  }));

  assert.deepEqual(service.clearQueuedMessage(5, 'session-1'), { success: true });
  assert.deepEqual(cleared, [[5, 'session-1']]);
});

test('saveDraft rejects a blank or over-long scope', () => {
  const service = createUserService(createDependencies());

  assert.throws(() => service.saveDraft(5, '   ', { text: 'x' }), /scope/i);
  assert.throws(() => service.saveDraft(5, 'x'.repeat(201), { text: 'x' }), /scope/i);
});

test('saveDraft rejects text past the storage limit', () => {
  const service = createUserService(createDependencies());

  assert.throws(
    () => service.saveDraft(5, 'session-1', { text: 'x'.repeat(100_001) }),
    /too long/i,
  );
});

test('saveDraft validates and forwards the optional known ticket set', () => {
  const saved: unknown[][] = [];
  const service = createUserService(createDependencies({
    drafts: { ...noDrafts, saveDraft: (...args) => saved.push(args) },
  }));

  service.saveDraft(5, 'session-1', {
    queuedMessages: [{ id: 'A', content: 'A' }],
    knownQueuedMessageIds: ['A', 'A', ' B '],
  });
  assert.deepEqual(saved, [[5, 'session-1', {
    text: '',
    queuedMessages: [{ id: 'A', content: 'A' }],
    knownQueuedMessageIds: ['A', 'B'],
  }]]);

  for (const invalid of ['A', [1], ['']]) {
    assert.throws(
      () => service.saveDraft(5, 'session-1', {
        queuedMessages: [],
        knownQueuedMessageIds: invalid,
      }),
      (error: Error & { code?: string }) => error.code === 'INVALID_KNOWN_QUEUED_MESSAGE_IDS',
    );
  }
});

test('saveDraft passes validated todo meta through with the queue', () => {
  const saved: unknown[][] = [];
  const service = createUserService(createDependencies({
    drafts: { ...noDrafts, saveDraft: (...args) => saved.push(args) },
  }));

  service.saveDraft(5, 'session-1', {
    text: 'do it',
    queuedMessages: [],
    meta: { todoIds: ['todo-1', 'todo-1'], attachments: [{ path: 'asset.png', name: 'asset.png' }] },
  });

  assert.deepEqual(saved[0][2], {
    text: 'do it',
    queuedMessages: [],
    meta: { todoIds: ['todo-1'], attachments: [{ path: 'asset.png', name: 'asset.png' }] },
  });
});

test('saveDraft omits meta when absent and clears it on null', () => {
  const saved: unknown[][] = [];
  const service = createUserService(createDependencies({
    drafts: { ...noDrafts, saveDraft: (...args) => saved.push(args) },
  }));

  service.saveDraft(5, 'session-1', { text: 'a', queuedMessages: [] });
  service.saveDraft(5, 'session-1', { text: 'b', queuedMessages: [], meta: null });

  assert.equal('meta' in (saved[0][2] as Record<string, unknown>), false);
  assert.equal((saved[1][2] as Record<string, unknown>).meta, null);
});

test('saveDraft text-only writes keep an explicit meta and drop an invalid attachment path', () => {
  const textOnly: unknown[][] = [];
  const service = createUserService(createDependencies({
    drafts: { ...noDrafts, saveDraftText: (...args) => textOnly.push(args) },
  }));

  service.saveDraft(5, 'session-1', { text: 'typing' });
  service.saveDraft(5, 'session-1', {
    text: 'typing',
    meta: { todoIds: ['todo-1'], attachments: [{ path: '../escape.png' }, { path: 'cli/missing.png' }] },
  });
  service.saveDraft(5, 'session-1', { text: 'typing', meta: null });

  assert.equal(textOnly[0].length, 3);
  assert.deepEqual(textOnly[1][3], { todoIds: ['todo-1'], attachments: [] });
  assert.equal(textOnly[2][3], null);
});

test('saveDraft rejects malformed meta shapes and todo ids', () => {
  const service = createUserService(createDependencies());

  assert.throws(
    () => service.saveDraft(5, 'session-1', { text: 'x', meta: { todoIds: 'todo-1', attachments: [] } }),
    /meta\.todoIds/,
  );
  assert.throws(
    () => service.saveDraft(5, 'session-1', { text: 'x', meta: { todoIds: [1], attachments: [] } }),
    /meta\.todoIds/,
  );
  assert.throws(
    () => service.saveDraft(5, 'session-1', { text: 'x', meta: [] }),
    /meta must be an object or null/,
  );
});

test('queued messages keep their todo source ids in options', () => {
  const queued: unknown[] = [];
  const service = createUserService(createDependencies({
    drafts: {
      ...noDrafts,
      appendQueuedMessage: (_userId, _scope, message) => {
        queued.push(message);
        return { queuedMessage: message, appended: false };
      },
    },
  }));

  service.appendQueuedMessage(5, 'session-1', {
    content: 'todo text',
    options: { todoIds: ['todo-1', 'todo-1'], model: 'x' },
    attachments: [],
  });

  assert.deepEqual((queued[0] as { options: unknown }).options, { todoIds: ['todo-1'], model: 'x' });
});
