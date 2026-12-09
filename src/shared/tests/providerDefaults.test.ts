import assert from 'node:assert/strict';

import { beforeEach, test } from 'vitest';

import { readProviderDraftDefaults, writeProviderDraftDefaults } from '@/shared/selectedProvider';

/**
 * One browser-wide pair per provider replaced the separate `${provider}-model`
 * and `${provider}-effort` keys. The old keys remain a one-time read fallback
 * so an upgrade does not lose the selection the browser already had.
 */

beforeEach(() => {
  localStorage.clear();
});

test('a stored pair is read back as both fields', () => {
  writeProviderDraftDefaults('codex', { model: 'gpt-5.6-sol', effort: 'high' });

  assert.deepEqual(readProviderDraftDefaults('codex'), { model: 'gpt-5.6-sol', effort: 'high' });
});

test('an unset pair falls back to the old individual keys', () => {
  localStorage.setItem('claude-model', 'opus');
  localStorage.setItem('claude-effort', 'max');

  assert.deepEqual(readProviderDraftDefaults('claude'), { model: 'opus', effort: 'max' });
});

test('the pair wins over stale individual keys', () => {
  localStorage.setItem('claude-model', 'sonnet');
  localStorage.setItem('claude-effort', 'low');
  writeProviderDraftDefaults('claude', { model: 'opus', effort: 'high' });

  assert.deepEqual(readProviderDraftDefaults('claude'), { model: 'opus', effort: 'high' });
});

test('a corrupt pair is ignored and the legacy keys still answer', () => {
  localStorage.setItem('provider-defaults-codex', '{not json');
  localStorage.setItem('codex-model', 'gpt-5.6-sol');

  assert.deepEqual(readProviderDraftDefaults('codex'), { model: 'gpt-5.6-sol' });
});

test('one provider’s pair is independent of another’s', () => {
  writeProviderDraftDefaults('claude', { model: 'opus', effort: 'high' });
  writeProviderDraftDefaults('codex', { model: 'gpt-5.6-sol', effort: 'low' });

  assert.deepEqual(readProviderDraftDefaults('claude'), { model: 'opus', effort: 'high' });
  assert.deepEqual(readProviderDraftDefaults('codex'), { model: 'gpt-5.6-sol', effort: 'low' });
  assert.deepEqual(readProviderDraftDefaults('cursor'), {});
});
