import assert from 'node:assert/strict';

import React from 'react';
import { render } from '@testing-library/react';
import { describe, expect, it, test } from 'vitest';

import { i18n } from '@/modules/i18n';
import { normalizedToChatMessages } from '@/modules/chat/hooks/useChatMessages';
import MessageComponent from '@/modules/chat/transcript/MessageComponent';
import { formatAnsweringModelLabel } from '@/modules/chat/utils/modelLabel';
import { UiPreferencesProvider } from '@/shared/context/UiPreferencesContext';
import type { ChatMessage, NormalizedMessage } from '@/shared/types';

// The model ids that actually appear on assistant rows in real Claude Code
// transcripts, taken from a ~86k-row sample of this machine's `~/.claude`.
describe('the label a reported model is shortened to', () => {
  it('names the family for a dated or undated id', () => {
    expect(formatAnsweringModelLabel('claude-opus-5')).toBe('Opus');
    expect(formatAnsweringModelLabel('claude-sonnet-5')).toBe('Sonnet');
    expect(formatAnsweringModelLabel('claude-haiku-4-5-20251001')).toBe('Haiku');
    expect(formatAnsweringModelLabel('claude-fable-5-1')).toBe('Fable');
    expect(formatAnsweringModelLabel('opus')).toBe('Opus');
  });

  it('keeps a 1M-context id distinct from the base model if one is ever reported', () => {
    // Claude Code writes the base id on assistant rows today, so this guards
    // the mapping rather than describing current transcripts: the same family
    // at a different context window and price must not read as the base.
    expect(formatAnsweringModelLabel('claude-opus-5[1m]')).toBe('Opus 1M');
    expect(formatAnsweringModelLabel('claude-opus-5')).toBe('Opus');
  });

  it('shows an unrecognized id verbatim rather than dropping it', () => {
    expect(formatAnsweringModelLabel('grok-4.6')).toBe('grok-4.6');
  });

  it('has nothing to show when the provider reported no model', () => {
    expect(formatAnsweringModelLabel(undefined)).toBeNull();
    expect(formatAnsweringModelLabel('   ')).toBeNull();
  });
});

const normalized = (overrides: Partial<NormalizedMessage>): NormalizedMessage => ({
  id: 'row-1',
  sessionId: 'session-1',
  timestamp: '2026-08-19T12:00:00.000Z',
  provider: 'claude',
  kind: 'text',
  role: 'assistant',
  content: 'Here is the plan.',
  ...overrides,
});

test('the model the backend reported survives the conversion into a rendered message', () => {
  const [reply] = normalizedToChatMessages([normalized({ model: 'claude-opus-5' })]);
  assert.equal(reply?.model, 'claude-opus-5');

  // A reply the provider named no model for must not inherit one.
  const [unlabelled] = normalizedToChatMessages([normalized({ id: 'row-2', model: undefined })]);
  assert.equal(unlabelled?.model, undefined);
});

const renderMessage = (message: ChatMessage) =>
  render(
    <UiPreferencesProvider>
      <MessageComponent message={message} prevMessage={null} createDiff={() => []} provider="claude" />
    </UiPreferencesProvider>,
  );

describe('the model label in the message footer', () => {
  it('names the model that answered, beside the copy control', () => {
    const { container } = renderMessage({
      type: 'assistant',
      content: 'Here is the plan.',
      timestamp: '2026-08-19T12:00:00.000Z',
      model: 'claude-opus-5',
    });

    const label = container.querySelector('[title="Answered by claude-opus-5"]');
    assert.ok(label, 'the footer must carry the model the provider reported');
    assert.equal(label?.textContent, 'Opus');
  });

  it('shows nothing for a reply the provider reported no model for', () => {
    // A row Claude Code fabricated locally — the usage-limit notice — reaches
    // the client with no model, and a guessed label would claim a request that
    // never ran.
    const { container } = renderMessage({
      type: 'assistant',
      content: 'Claude usage limit reached.',
      timestamp: '2026-08-19T12:00:00.000Z',
    });

    assert.equal(container.querySelector('[title^="Answered by"]'), null);
  });

  it('leaves the user turn unlabelled', () => {
    const { container } = renderMessage({
      type: 'user',
      content: 'Plan the refactor.',
      timestamp: '2026-08-19T12:00:00.000Z',
    });

    assert.equal(container.querySelector('[title^="Answered by"]'), null);
  });
});

describe('Worker handoff status row rendering', () => {
  it('renders a neutral localized waiting row while leaving Turn interrupted untouched', async () => {
    const previousLanguage = i18n.language;
    try {
      await i18n.changeLanguage('zh-CN');
      const [handoffRow] = normalizedToChatMessages([
        normalized({
          id: 'codex:turn-1:worker_handoff',
          provider: 'codex',
          kind: 'task_notification',
          status: 'worker_handoff',
          summary: 'Waiting for Worker',
        }),
      ]);
      const zhRender = renderMessage(handoffRow);
      expect(zhRender.container.textContent).toContain('等待 Worker');
      expect(zhRender.container.querySelector('.bg-gray-400')).not.toBeNull();
      zhRender.unmount();

      await i18n.changeLanguage('en');
      const enRender = renderMessage(handoffRow);
      expect(enRender.container.textContent).toContain('Waiting for Worker');
      expect(enRender.container.querySelector('.bg-gray-400')).not.toBeNull();
      enRender.unmount();

      const [stopRow] = normalizedToChatMessages([
        normalized({
          id: 'stop-1',
          provider: 'codex',
          kind: 'task_notification',
          status: 'info',
          summary: 'Turn interrupted',
        }),
      ]);
      const stopRender = renderMessage(stopRow);
      expect(stopRender.container.textContent).toContain('Turn interrupted');
      expect(stopRender.container.querySelector('.bg-amber-400')).not.toBeNull();
      stopRender.unmount();
    } finally {
      await i18n.changeLanguage(previousLanguage);
    }
  });
});
