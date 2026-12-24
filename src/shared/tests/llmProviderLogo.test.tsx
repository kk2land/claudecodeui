import assert from 'node:assert/strict';

import { render } from '@testing-library/react';
import { test } from 'vitest';

import { LLMProviderLogo } from '@/shared/ui';

test('geminidock renders the Gemini icon with GeminiDock alt text', () => {
  const { container } = render(<LLMProviderLogo provider="geminidock" />);
  const icon = container.querySelector<HTMLImageElement>('img[alt="GeminiDock"]');

  assert.ok(icon);
  assert.equal(icon.getAttribute('src'), '/icons/gemini.svg');
  assert.equal(container.querySelector('svg[aria-label="Claude"]'), null);
});

test('other providers keep their own marks', () => {
  const { container } = render(<LLMProviderLogo provider="codex" />);

  assert.ok(container.querySelector('svg[aria-label="Codex"]'));
});
