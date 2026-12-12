import assert from 'node:assert/strict';

import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import '@/modules/i18n';
import { useChatComposerState } from '@/modules/chat/hooks/useChatComposerState';
import { readDraftText, readQueuedMessages, resetChatDrafts, writeDraftText, writeQueuedMessages } from '@/shared/chatDrafts';
import { MAX_QUEUED_MESSAGES } from '@/shared/constants';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { 'Content-Type': 'application/json' },
});
const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
};
let fetchMock: ReturnType<typeof vi.fn>;
const renderComposer = (steering = false) => {
  const sent: { type: string; sessionId: string; messageId?: string }[] = [];
  const args = {
    selectedProject: { projectId: 'project', displayName: 'Project', fullPath: '/test' },
    selectedSession: { id: 'A' }, currentSessionId: 'A',
    provider: 'claude' as const, permissionMode: 'default', cyclePermissionMode() {},
    resolvePermissionModeForProvider: () => 'default' as const,
    currentProviderModel: 'test', currentProviderEffort: 'medium', isLoading: true,
    canAbortSession: false, tokenBudget: null, supportsSteering: steering,
    sendMessage: (frame: unknown) => { sent.push(frame as typeof sent[number]); return true; },
    scrollToBottom() {}, addMessage() {}, setIsUserScrolledUp() {}, setPendingPermissionRequests() {},
  };
  const view = renderHook(({ route }: { route: string }) => useChatComposerState({
    ...args, routeSessionId: route,
  }), { initialProps: { route: 'A' } });
  return { view, sent };
};

beforeEach(() => {
  resetChatDrafts(); localStorage.clear();
  fetchMock = vi.fn(async () => json([]));
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => { resetChatDrafts(); localStorage.clear(); vi.unstubAllGlobals(); });

for (const steering of [false, true]) {
  test(`a ${steering ? 'steer' : 'queue'} upload finishing on route B while A is still bound keeps B's identical draft`, async () => {
    const upload = deferred<Response>();
    fetchMock.mockImplementation(async (url: RequestInfo | URL) => String(url) === '/api/assets/files'
      ? upload.promise : json([]));
    const { view, sent } = renderComposer(steering);
    await act(async () => {
      view.result.current.setInput('same text');
      view.result.current.setAttachedFiles([new File(['a'], 'a.png', { type: 'image/png' })]);
    });
    let sending!: Promise<void>;
    await act(async () => { sending = view.result.current.handleSendMenuChoice(steering ? 'steer' : 'queue'); });
    writeDraftText('B', 'same text');
    await act(async () => { view.rerender({ route: 'B' }); });
    await act(async () => { view.result.current.setInput('same text'); });
    await act(async () => { upload.resolve(json({ attachments: [{ path: '/assets/a.png', mimeType: 'image/png' }] })); await sending; });
    assert.equal(view.result.current.input, 'same text');
    assert.equal(readDraftText('B'), 'same text');
    assert.equal(readDraftText('A'), '');
    if (steering) assert.equal(sent.find((frame) => frame.type === 'chat.steer')?.sessionId, 'A');
    else {
      assert.deepEqual(readQueuedMessages('A').map(({ content }) => content), ['same text']);
      assert.deepEqual(readQueuedMessages('B'), []);
      assert.ok(fetchMock.mock.calls.some(([url, init]) => String(url) === '/api/user/drafts'
        && init.method === 'PUT' && JSON.parse(init.body).queuedMessages?.[0].content === 'same text'));
    }
  });
}

test("a failed save keeps A's queued turn for retry and leaves route B's draft unchanged", async () => {
  // The FIFO store keeps a failed write locally. Restoring the text too would send it twice.
  const queue = deferred<Response>();
  fetchMock.mockImplementation(async (url: RequestInfo | URL, init?: RequestInit) => String(url) === '/api/assets/files'
    ? json({ attachments: [{ path: '/assets/a.png', mimeType: 'image/png' }] })
    : String(url) === '/api/user/drafts' && init?.method === 'PUT' ? queue.promise : json([]));
  const { view } = renderComposer();
  const file = new File(['a'], 'a.png', { type: 'image/png' });
  await act(async () => { view.result.current.setInput('A message'); view.result.current.setAttachedFiles([file]); });
  let sending!: Promise<void>;
  await act(async () => { sending = view.result.current.handleSubmit({ preventDefault() {} } as never); });
  writeDraftText('B', 'B message');
  await act(async () => { view.rerender({ route: 'B' }); });
  await act(async () => { queue.resolve(json({ message: 'refused' }, 500)); await sending; });
  assert.equal(view.result.current.input, 'B message');
  assert.equal(readDraftText('B'), 'B message');
  assert.equal(readDraftText('A'), '');
  assert.deepEqual(readQueuedMessages('A').map(({ content }) => content), ['A message']);
  await act(async () => { view.rerender({ route: 'A' }); });
  assert.equal(view.result.current.input, '');
  assert.equal(view.result.current.queuedDraft?.content, 'A message');
});

test.each([false, true])("a refused queue keeps A's draft without duplicating it after a route switch (edited: %s)", async (edited) => {
  const upload = deferred<Response>();
  fetchMock.mockImplementation(async (url: RequestInfo | URL) => String(url) === '/api/assets/files'
    ? upload.promise : json([]));
  const { view } = renderComposer();
  await act(async () => {
    view.result.current.setInput('original');
    view.result.current.setAttachedFiles([new File(['a'], 'a.png', { type: 'image/png' })]);
  });
  let sending!: Promise<void>;
  await act(async () => { sending = view.result.current.handleSubmit({ preventDefault() {} } as never); });
  if (edited) await act(async () => { view.result.current.setInput('edited'); });
  writeDraftText('B', 'B message');
  await act(async () => { view.rerender({ route: 'B' }); });
  // Another tab filled the queue while the upload was in progress.
  await act(async () => { writeQueuedMessages('A', Array.from({ length: MAX_QUEUED_MESSAGES }, (_, i) => ({ content: String(i) }))); });
  await act(async () => { upload.resolve(json({ attachments: [{ path: '/assets/a.png', mimeType: 'image/png' }] })); await sending; });
  assert.equal(view.result.current.input, 'B message');
  assert.equal(readDraftText('A'), edited ? 'edited' : 'original');
  await act(async () => { view.rerender({ route: 'A' }); });
  assert.equal(view.result.current.input, edited ? 'edited' : 'original');
});

for (const switchRoute of [false, true]) {
  test(`a successful schedule request keeps the ${switchRoute ? 'draft of the new route B' : 'newer edit in the original session'}`, async () => {
    const scheduled = deferred<boolean>();
    const { view } = renderComposer();
    await act(async () => { view.result.current.setInput('schedule A'); });
    let scheduling!: Promise<void>;
    await act(async () => { scheduling = view.result.current.submitDraftAction(() => scheduled.promise); });
    if (switchRoute) {
      writeDraftText('B', 'new draft');
      await act(async () => { view.rerender({ route: 'B' }); });
    } else await act(async () => { view.result.current.setInput('new draft'); });
    await act(async () => { scheduled.resolve(true); await scheduling; });
    assert.equal(view.result.current.input, 'new draft');
    if (switchRoute) assert.equal(readDraftText('A'), '');
  });
}
