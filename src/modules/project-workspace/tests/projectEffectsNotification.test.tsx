import assert from 'node:assert/strict';

import { act, render } from '@testing-library/react';
import { beforeEach, test, vi } from 'vitest';

import { readSelectedProvider, writeSelectedProvider } from '@/shared/selectedProvider';
import { resetUserPreferences } from '@/shared/userSettings';

const { setActiveTab, setSidebarOpen, refreshProjectsSilently } = vi.hoisted(() => ({
  setActiveTab: vi.fn(),
  setSidebarOpen: vi.fn(),
  refreshProjectsSilently: vi.fn(),
}));

vi.mock('@/modules/command-palette', () => ({ usePaletteOpsRegister: () => {} }));
vi.mock('@/modules/project-workspace/context/ProjectsStateContext', () => ({
  useProjectEffectsState: () => ({
    openSettings: vi.fn(),
    refreshProjectsSilently,
    setActiveTab,
    setSidebarOpen,
  }),
}));

const { default: ProjectEffects } = await import('@/modules/project-workspace/controllers/ProjectEffects');

type Listener = (event: MessageEvent) => void;
let listener: Listener | null = null;

beforeEach(() => {
  localStorage.clear();
  resetUserPreferences();
  setActiveTab.mockClear();
  setSidebarOpen.mockClear();
  refreshProjectsSilently.mockClear();
  listener = null;
  Object.defineProperty(navigator, 'serviceWorker', {
    configurable: true,
    value: {
      addEventListener: (_type: string, next: Listener) => { listener = next; },
      removeEventListener: () => {},
    },
  });
});

test('a notification opens the session without rewriting the remembered draft provider', () => {
  writeSelectedProvider('claude');
  const navigate = vi.fn();
  render(<ProjectEffects navigate={navigate} />);

  act(() => {
    listener?.({ data: { type: 'notification:navigate', provider: 'codex', sessionId: 'session-old' } } as MessageEvent);
  });

  // The session's own provider comes from its metadata; the draft pair stays.
  assert.equal(readSelectedProvider(), 'claude');
  assert.deepEqual(setActiveTab.mock.calls, [['chat']]);
  assert.deepEqual(setSidebarOpen.mock.calls, [[false]]);
  assert.equal(refreshProjectsSilently.mock.calls.length, 1);
  assert.deepEqual(navigate.mock.calls, [['/session/session-old']]);
});
