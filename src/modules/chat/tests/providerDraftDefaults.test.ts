import assert from 'node:assert/strict';

import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import type { Project, ProjectSession } from '@/shared/types';
import { resetUserPreferences } from '@/shared/userSettings';

/**
 * The browser-wide remembered model/effort pair, independent of project
 * history and of each open session's own recorded selection.
 */

const { backend } = vi.hoisted(() => {
  const okJson = (data: unknown) => ({ ok: true, json: async () => data });
  type Row = { model: string | null; effort: string | null; permissionMode: string | null };
  const backend = {
    okJson,
    rows: new Map<string, Row>(),
    failModelSave: false,
    failReads: 0,
    reads: 0,
    beforeRead: null as Promise<void> | null,
    beforeModels: null as Promise<void> | null,
    async save(sessionId: string, field: 'model' | 'effort', value: string) {
      if (field === 'model' && backend.failModelSave) {
        return { ok: false, status: 400, json: async () => ({ success: false }) };
      }
      const row = backend.rows.get(sessionId) ?? { model: null, effort: null, permissionMode: null };
      row[field] = value;
      backend.rows.set(sessionId, row);
      return okJson({ success: true, data: { ...row } });
    },
  };
  return { backend };
});

vi.mock('@/shared/api', () => ({
  api: {
    user: {
      preferences: async () => backend.okJson({ success: true, preferences: {} }),
      savePreferences: async () => backend.okJson({ success: true, preferences: {} }),
    },
    providers: {
      models: async (provider: string) => {
        if (backend.beforeModels) await backend.beforeModels;
        return backend.okJson({
          success: true,
          data: provider === 'claude'
          ? {
            models: {
              OPTIONS: [
                ...['sonnet', 'opus'].map((value) => ({
                  value,
                  label: value,
                  effort: { values: [{ value: 'low' }, { value: 'high' }, { value: 'max' }] },
                })),
                { value: 'low-only', label: 'low-only', effort: { values: [{ value: 'low' }] } },
                { value: 'max-only', label: 'max-only', effort: { values: [{ value: 'max' }] } },
              ],
              DEFAULT: 'sonnet',
            },
          }
          : null,
        });
      },
      capabilities: async () => backend.okJson({ success: true, data: null }),
      sessionActiveModel: async (_provider: string, sessionId: string) => {
        backend.reads += 1;
        if (backend.beforeRead) await backend.beforeRead;
        if (backend.failReads > 0) {
          backend.failReads -= 1;
          return { ok: false, status: 500, json: async () => ({ success: false }) };
        }
        const row = backend.rows.get(sessionId) ?? { model: null, effort: null, permissionMode: null };
        return backend.okJson({ success: true, data: { ...row, source: 'session' } });
      },
      setSessionActiveModel: (_provider: string, sessionId: string, model: string) => backend.save(sessionId, 'model', model),
      setSessionActiveEffort: (_provider: string, sessionId: string, effort: string) => backend.save(sessionId, 'effort', effort),
      deleteModel: async () => backend.okJson({
        success: true,
        data: {
          model: { value: 'sonnet', label: 'sonnet' },
          models: {
            OPTIONS: [{ value: 'sonnet', label: 'sonnet' }],
            DEFAULT: 'sonnet',
          },
        },
      }),
      projectSelection: async () => backend.okJson({
        success: true,
        data: { model: 'opus', effort: 'max', permissionMode: 'acceptEdits' },
      }),
    },
  },
}));

const project = (projectId: string): Project => ({
  projectId,
  displayName: projectId,
  fullPath: `/${projectId}`,
  path: `/${projectId}`,
});

type Props = {
  selectedSession: ProjectSession | null;
  selectedProject: Project;
};

const renderProviderState = async () => {
  const { useChatProviderState } = await import('@/modules/chat/hooks/useChatProviderState');
  let props: Props = { selectedSession: null, selectedProject: project('a') };
  const hook = renderHook(
    (props: Props) => useChatProviderState(props),
    { initialProps: props },
  );
  return {
    result: hook.result,
    rerender: (next: Partial<Props>) => {
      props = { ...props, ...next };
      hook.rerender(props);
    },
  };
};

const pair = (provider: string) => JSON.parse(localStorage.getItem(`provider-defaults-${provider}`) ?? '{}');

beforeEach(() => {
  localStorage.clear();
  resetUserPreferences();
  backend.rows.clear();
  backend.failModelSave = false;
  backend.failReads = 0;
  backend.reads = 0;
  backend.beforeRead = null;
  backend.beforeModels = null;
});

afterEach(() => {
  vi.resetModules();
});

test('a draft pick is remembered across projects', async () => {
  const { result, rerender } = await renderProviderState();
  await waitFor(() => assert.equal(result.current.provider, 'claude'));

  await act(async () => {
    await result.current.selectProviderModel('claude', 'opus');
  });
  assert.deepEqual(pair('claude'), { model: 'opus', effort: 'default' });

  rerender({ selectedProject: project('b') });
  await act(async () => {});
  assert.equal(result.current.currentProviderModel, 'opus');

  // A pick made while project B is open is what project C's draft starts from;
  // the pair is browser-wide, not project history.
  await act(async () => {
    await result.current.selectProviderModel('claude', 'sonnet');
  });
  rerender({ selectedProject: project('c') });
  await act(async () => {});
  assert.equal(result.current.currentProviderModel, 'sonnet');
  assert.deepEqual(pair('claude'), { model: 'sonnet', effort: 'default' });
});

test('the remembered pair is restored on a reload', async () => {
  localStorage.setItem('provider-defaults-claude', JSON.stringify({ model: 'opus', effort: 'high' }));

  const { result } = await renderProviderState();

  await waitFor(() => {
    assert.equal(result.current.currentProviderModel, 'opus');
    assert.equal(result.current.currentProviderEffort, 'high');
  });
});

test('reopening B restores B’s own model+effort without touching the remembered pair', async () => {
  backend.rows.set('b', { model: 'opus', effort: 'high', permissionMode: 'plan' });
  localStorage.setItem('provider-defaults-claude', JSON.stringify({ model: 'sonnet', effort: 'low' }));
  const { result } = await renderProviderState();

  const { useChatProviderState } = await import('@/modules/chat/hooks/useChatProviderState');
  const b = renderHook(() => useChatProviderState({
    selectedSession: { id: 'b', __provider: 'claude' } as ProjectSession,
    selectedProject: project('b'),
  }));

  await waitFor(() => {
    assert.equal(b.result.current.currentProviderModel, 'opus');
    assert.equal(b.result.current.currentProviderEffort, 'high');
  });
  assert.deepEqual(pair('claude'), { model: 'sonnet', effort: 'low' });
  assert.equal(result.current.currentProviderModel, 'sonnet');
});

test('an effort-only save on old B uses B’s model, not the draft’s latest model', async () => {
  backend.rows.set('b', { model: 'sonnet', effort: 'low', permissionMode: 'default' });
  localStorage.setItem('provider-defaults-claude', JSON.stringify({ model: 'opus', effort: 'max' }));
  const { useChatProviderState } = await import('@/modules/chat/hooks/useChatProviderState');
  const { result } = renderHook(() => useChatProviderState({
    selectedSession: { id: 'b', __provider: 'claude' } as ProjectSession,
    selectedProject: project('b'),
  }));
  await waitFor(() => assert.equal(result.current.currentProviderModel, 'sonnet'));

  await act(async () => {
    await result.current.selectProviderEffort('claude', 'high');
  });

  assert.deepEqual(pair('claude'), { model: 'sonnet', effort: 'high' });
});

test('a failed model acknowledgement leaves the remembered pair unchanged', async () => {
  backend.rows.set('a', { model: 'sonnet', effort: 'low', permissionMode: 'default' });
  localStorage.setItem('provider-defaults-claude', JSON.stringify({ model: 'sonnet', effort: 'low' }));
  backend.failModelSave = true;
  const { useChatProviderState } = await import('@/modules/chat/hooks/useChatProviderState');
  const { result } = renderHook(() => useChatProviderState({
    selectedSession: { id: 'a', __provider: 'claude' } as ProjectSession,
    selectedProject: project('a'),
  }));
  await waitFor(() => assert.equal(result.current.currentProviderModel, 'sonnet'));

  await act(async () => {
    await result.current.selectProviderModel('claude', 'opus').catch(() => {});
  });

  assert.deepEqual(pair('claude'), { model: 'sonnet', effort: 'low' });
});

test('quick navigation before a session’s settings load never rewrites the pair', async () => {
  backend.rows.set('b', { model: 'sonnet', effort: 'low', permissionMode: 'default' });
  backend.rows.set('a', { model: 'opus', effort: 'max', permissionMode: 'plan' });
  localStorage.setItem('provider-defaults-claude', JSON.stringify({ model: 'opus', effort: 'high' }));
  const read = (() => {
    let open: () => void = () => {};
    const promise = new Promise<void>((resolve) => { open = resolve; });
    return { promise, open };
  })();
  backend.beforeRead = read.promise;

  const { useChatProviderState } = await import('@/modules/chat/hooks/useChatProviderState');
  const hook = renderHook(
    (props: Props) => useChatProviderState(props),
    { initialProps: { selectedSession: { id: 'b', __provider: 'claude' } as ProjectSession, selectedProject: project('b') } },
  );
  await waitFor(() => assert.equal(backend.reads, 1));

  hook.rerender({ selectedSession: { id: 'a', __provider: 'claude' } as ProjectSession, selectedProject: project('a') });
  backend.beforeRead = null;
  act(() => read.open());
  await act(async () => {});

  assert.deepEqual(pair('claude'), { model: 'opus', effort: 'high' });
});

test('a draft provider pick is remembered, but opening an old session does not rewrite it', async () => {
  backend.rows.set('old', { model: 'sonnet', effort: 'low', permissionMode: 'default' });
  const { result } = await renderProviderState();
  await waitFor(() => assert.equal(result.current.provider, 'claude'));

  act(() => result.current.setProvider('codex'));
  const { readSelectedProvider } = await import('@/shared/selectedProvider');
  assert.equal(readSelectedProvider(), 'codex');

  const { useChatProviderState } = await import('@/modules/chat/hooks/useChatProviderState');
  renderHook(() => useChatProviderState({
    selectedSession: { id: 'old', __provider: 'claude' } as ProjectSession,
    selectedProject: project('a'),
  }));

  assert.equal(readSelectedProvider(), 'codex');
});

test('a session edit is refused until that session’s own row answers', async () => {
  backend.rows.set('b', { model: 'sonnet', effort: 'low', permissionMode: 'default' });
  localStorage.setItem('provider-defaults-claude', JSON.stringify({ model: 'opus', effort: 'high' }));
  const read = (() => {
    let open: () => void = () => {};
    const promise = new Promise<void>((resolve) => { open = resolve; });
    return { promise, open };
  })();
  backend.beforeRead = read.promise;

  const { useChatProviderState } = await import('@/modules/chat/hooks/useChatProviderState');
  const { result } = renderHook(() => useChatProviderState({
    selectedSession: { id: 'b', __provider: 'claude' } as ProjectSession,
    selectedProject: project('b'),
  }));
  await waitFor(() => assert.equal(backend.reads, 1));

  await act(async () => {
    await result.current.selectProviderModel('claude', 'opus').catch((error: Error) => {
      assert.match(error.message, /still loading/);
    });
    await result.current.selectProviderEffort('claude', 'max').catch((error: Error) => {
      assert.match(error.message, /still loading/);
    });
  });
  // Neither the row nor the remembered pair moved while loading.
  assert.deepEqual(backend.rows.get('b'), { model: 'sonnet', effort: 'low', permissionMode: 'default' });
  assert.deepEqual(pair('claude'), { model: 'opus', effort: 'high' });

  backend.beforeRead = null;
  await act(async () => { read.open(); });
  await waitFor(() => assert.equal(result.current.currentProviderModel, 'sonnet'));

  await act(async () => { await result.current.selectProviderModel('claude', 'opus'); });
  assert.deepEqual(backend.rows.get('b'), { model: 'opus', effort: 'low', permissionMode: 'default' });
  assert.deepEqual(pair('claude'), { model: 'opus', effort: 'low' });
});

test('a failed old-session read has a scoped retry and accepts the next save', async () => {
  backend.rows.set('b', { model: 'low-only', effort: 'low', permissionMode: 'default' });
  localStorage.setItem('provider-defaults-claude', JSON.stringify({ model: 'opus', effort: 'high' }));
  backend.failReads = 1;
  let releaseModels: () => void = () => {};
  backend.beforeModels = new Promise<void>((resolve) => { releaseModels = resolve; });
  const { useChatProviderState } = await import('@/modules/chat/hooks/useChatProviderState');
  const { result } = renderHook(() => useChatProviderState({
    selectedSession: { id: 'b', __provider: 'claude' } as ProjectSession,
    selectedProject: project('b'),
  }));

  await waitFor(() => assert.equal(result.current.sessionSettingsFailed, true));
  assert.deepEqual(pair('claude'), { model: 'opus', effort: 'high' });
  await act(async () => {
    await result.current.selectProviderModel('claude', 'max-only').catch((error: Error) => {
      assert.match(error.message, /failed to load/);
    });
  });
  assert.deepEqual(pair('claude'), { model: 'opus', effort: 'high' });

  act(() => result.current.retrySessionSettings());
  await waitFor(() => {
    assert.equal(result.current.sessionSettingsFailed, false);
    assert.equal(result.current.currentProviderModel, 'low-only');
    assert.equal(result.current.currentProviderEffort, 'low');
  });

  await act(async () => { await result.current.selectProviderEffort('claude', 'low'); });
  assert.deepEqual(pair('claude'), { model: 'low-only', effort: 'low' });
  releaseModels();
});

test('a model save keeps a compatible effort echoed by the old row', async () => {
  backend.rows.set('b', { model: 'sonnet', effort: 'high', permissionMode: 'default' });
  const { useChatProviderState } = await import('@/modules/chat/hooks/useChatProviderState');
  const { result } = renderHook(() => useChatProviderState({
    selectedSession: { id: 'b', __provider: 'claude' } as ProjectSession,
    selectedProject: project('b'),
  }));
  await waitFor(() => assert.equal(result.current.currentProviderModel, 'sonnet'));

  await act(async () => { await result.current.selectProviderModel('claude', 'opus'); });

  assert.equal(result.current.currentProviderModel, 'opus');
  assert.equal(result.current.currentProviderEffort, 'high');
  assert.deepEqual(pair('claude'), { model: 'opus', effort: 'high' });
});

test('an incompatible echoed effort becomes Default and cannot revive on a later switch', async () => {
  backend.rows.set('b', { model: 'low-only', effort: 'low', permissionMode: 'default' });
  const { useChatProviderState } = await import('@/modules/chat/hooks/useChatProviderState');
  const first = renderHook(() => useChatProviderState({
    selectedSession: { id: 'b', __provider: 'claude' } as ProjectSession,
    selectedProject: project('b'),
  }));
  await waitFor(() => assert.equal(first.result.current.currentProviderModel, 'low-only'));

  await act(async () => { await first.result.current.selectProviderModel('claude', 'max-only'); });
  assert.equal(first.result.current.currentProviderModel, 'max-only');
  assert.equal(first.result.current.currentProviderEffort, 'default');
  assert.deepEqual(pair('claude'), { model: 'max-only', effort: 'default' });
  // The real model-only route leaves the old effort on the row.
  assert.deepEqual(backend.rows.get('b'), { model: 'max-only', effort: 'low', permissionMode: 'default' });
  first.unmount();

  const reloaded = renderHook(() => useChatProviderState({
    selectedSession: { id: 'b', __provider: 'claude' } as ProjectSession,
    selectedProject: project('b'),
  }));
  await waitFor(() => {
    // The remembered pair can already match before the session is ready to accept another pick.
    assert.ok(reloaded.result.current.isSessionSettingsLoaded('claude', 'b'));
    assert.equal(reloaded.result.current.currentProviderModel, 'max-only');
    assert.equal(reloaded.result.current.currentProviderEffort, 'default');
  });

  await act(async () => { await reloaded.result.current.selectProviderModel('claude', 'low-only'); });
  assert.equal(reloaded.result.current.currentProviderEffort, 'default');
  assert.deepEqual(pair('claude'), { model: 'low-only', effort: 'default' });
});

test('a native acknowledgement writes only for the session whose settings are loaded', async () => {
  backend.rows.set('b', { model: 'sonnet', effort: 'low', permissionMode: 'default' });
  localStorage.setItem('provider-defaults-claude', JSON.stringify({ model: 'opus', effort: 'high' }));
  const { useChatProviderState } = await import('@/modules/chat/hooks/useChatProviderState');
  const { result } = renderHook(() => useChatProviderState({
    selectedSession: { id: 'b', __provider: 'claude' } as ProjectSession,
    selectedProject: project('b'),
  }));
  await waitFor(() => assert.equal(result.current.currentProviderModel, 'sonnet'));

  act(() => {
    assert.equal(result.current.acknowledgeNativeModel('claude', 'other-session', 'opus', 'high'), false);
  });
  assert.deepEqual(pair('claude'), { model: 'opus', effort: 'high' });

  act(() => {
    assert.equal(result.current.acknowledgeNativeModel('claude', 'b', 'opus', 'max'), true);
  });
  assert.deepEqual(pair('claude'), { model: 'opus', effort: 'max' });
});

test('deleting a custom model falls back in memory but leaves the remembered pair alone', async () => {
  localStorage.setItem('provider-defaults-claude', JSON.stringify({ model: 'opus', effort: 'high' }));
  const { result } = await renderProviderState();
  await waitFor(() => assert.equal(result.current.currentProviderModel, 'opus'));

  await act(async () => {
    await result.current.providerModelActions.remove('claude', {
      value: 'opus', label: 'opus', recordId: 1, isCustom: true,
    });
  });

  assert.equal(result.current.currentProviderModel, 'sonnet');
  assert.deepEqual(pair('claude'), { model: 'opus', effort: 'high' });
});
