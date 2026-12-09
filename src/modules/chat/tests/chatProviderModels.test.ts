import assert from 'node:assert/strict';

import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import { resetUserPreferences, writeUserPreference } from '@/shared/userSettings';
import type { ProjectSession } from '@/shared/types';

/**
 * The four per-provider default models used to be four useState slots with four
 * copy-pasted reconciliation effects and a four-branch setter. They are now one
 * Record with one loop. These tests pin the behaviour that has to survive that:
 * each provider keeps its own model, under its own storage key, and choosing a
 * model persists it.
 */

const okJson = (data: unknown) => Promise.resolve({
  ok: true,
  json: async () => data,
});

vi.mock('@/shared/api', () => ({
  api: {
    // The preference store PATCHes through api.user; it is stubbed rather than
    // exercised here, which keeps these tests about the model record.
    user: {
      preferences: () => okJson({ success: true, preferences: {} }),
      savePreferences: () => okJson({ success: true, preferences: {} }),
    },
    providers: {
      models: () => okJson({ success: true, data: null }),
      capabilities: () => okJson({ success: true, data: { providers: [] } }),
      sessionActiveModel: () => okJson({ success: true, data: null }),
      setSessionActiveModel: () => okJson({ success: true, data: null }),
      setSessionActiveEffort: () => okJson({ success: true, data: null }),
      createModel: () => okJson({ success: true, data: null }),
      updateModel: () => okJson({ success: true, data: null }),
      removeModel: () => okJson({ success: true, data: null }),
    },
  },
}));

const renderProviderState = async () => {
  const { useChatProviderState } = await import(
    '@/modules/chat/hooks/useChatProviderState'
  );
  return renderHook(() =>
    useChatProviderState({ selectedSession: null, selectedProject: null }),
  );
};

beforeEach(() => {
  localStorage.clear();
  // The preference store is a module-level singleton, so its in-memory copy
  // outlives localStorage.clear() and would leak one test's writes into the next.
  resetUserPreferences();
});

afterEach(() => {
  vi.resetModules();
});

test('each provider gets its own model from its own storage key', async () => {
  localStorage.setItem('claude-model', 'claude-stored');
  localStorage.setItem('cursor-model', 'cursor-stored');
  localStorage.setItem('codex-model', 'codex-stored');
  localStorage.setItem('opencode-model', 'opencode-stored');

  const { result } = await renderProviderState();

  await waitFor(() => {
    assert.equal(result.current.providerModels.claude, 'claude-stored');
  });
  assert.equal(result.current.providerModels.cursor, 'cursor-stored');
  assert.equal(result.current.providerModels.codex, 'codex-stored');
  assert.equal(result.current.providerModels.opencode, 'opencode-stored');
});

test('a provider with no stored model falls back to its own default, not another provider’s', async () => {
  const { result } = await renderProviderState();

  await waitFor(() => {
    assert.ok(result.current.providerModels.claude);
  });

  assert.equal(
    new Set(Object.values(result.current.providerModels)).size,
    Object.keys(result.current.providerModels).length,
    'each provider must have a distinct default model',
  );
});

test('choosing a model persists it in that provider’s remembered pair only', async () => {
  const { result } = await renderProviderState();
  await waitFor(() => {
    assert.ok(result.current.providerModels.codex);
  });
  const claudeBefore = result.current.providerModels.claude;

  act(() => {
    result.current.setStoredProviderModel('codex', 'codex-chosen');
  });

  assert.equal(result.current.providerModels.codex, 'codex-chosen');
  assert.deepEqual(JSON.parse(localStorage.getItem('provider-defaults-codex') ?? '{}').model, 'codex-chosen');
  assert.equal(
    result.current.providerModels.claude,
    claudeBefore,
    'setting one provider must not disturb another',
  );
  assert.equal(localStorage.getItem('provider-defaults-claude'), null);
});

test('a native session model acknowledgement updates reasoning metadata; an explicit effort pick updates the pair', async () => {
  const { api } = await import('@/shared/api');
  vi.spyOn(api.providers, 'models').mockImplementation((provider) => okJson({ success: true, data: provider === 'codex' ? { models: {
    DEFAULT: 'base-model', OPTIONS: [
      { value: 'base-model', label: 'Base', effort: { values: [{ value: 'low' }] } },
      { value: 'next-model', label: 'Next', effort: { values: [{ value: 'ultra' }] } },
    ],
  } } : null }) as Promise<Response>);
  vi.spyOn(api.providers, 'sessionActiveModel').mockImplementation(() => okJson({ success: true, data: { model: 'base-model', effort: 'low', source: 'session' } }) as Promise<Response>);
  localStorage.setItem('codex-model', 'base-model');
  const { useChatProviderState } = await import('@/modules/chat/hooks/useChatProviderState');
  const { result } = renderHook(() => useChatProviderState({ selectedSession: { id: 'native-selection', __provider: 'codex' } as ProjectSession, selectedProject: null }));
  await waitFor(() => assert.equal(result.current.currentProviderModel, 'base-model'));
  await waitFor(() => assert.equal(result.current.providerModelsLoading, false));
  act(() => { result.current.syncSessionModel('codex', 'native-selection', 'next-model'); });
  assert.equal(result.current.currentProviderModel, 'next-model');
  assert.deepEqual(result.current.currentProviderEffortOptions.map((option) => option.value), ['ultra']);
  await act(async () => { await result.current.selectProviderEffort('codex', 'ultra', 'native-selection'); });
  assert.equal(result.current.currentProviderEffort, 'ultra');
  // An explicit pick on the open chat updates the remembered pair after success.
  assert.deepEqual(
    JSON.parse(localStorage.getItem('provider-defaults-codex') ?? '{}'),
    { model: 'next-model', effort: 'ultra' },
  );
  assert.equal(localStorage.getItem('codex-model'), 'base-model');
  act(() => { result.current.syncSessionModel('codex', 'another-session', 'base-model'); });
  assert.equal(result.current.currentProviderModel, 'next-model');
});

test('setting the same model twice keeps the record identity stable', async () => {
  const { result } = await renderProviderState();
  await waitFor(() => {
    assert.ok(result.current.providerModels.claude);
  });

  act(() => {
    result.current.setStoredProviderModel('claude', 'pinned');
  });
  const afterFirst = result.current.providerModels;

  act(() => {
    result.current.setStoredProviderModel('claude', 'pinned');
  });

  assert.equal(
    result.current.providerModels,
    afterFirst,
    'a no-op write must not allocate a new record and wake consumers',
  );
});

test('the active provider’s model is what currentProviderModel reports', async () => {
  // The provider selection is a stored preference; the per-provider model is
  // still a plain localStorage key.
  writeUserPreference('selectedProvider', 'cursor');
  localStorage.setItem('cursor-model', 'cursor-active');

  const { result } = await renderProviderState();

  await waitFor(() => {
    assert.equal(result.current.provider, 'cursor');
  });
  assert.equal(result.current.currentProviderModel, 'cursor-active');
});
