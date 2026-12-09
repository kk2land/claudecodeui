import { createContext, useContext } from 'react';
import type { ReactNode } from 'react';

import type { LLMProvider } from '@/shared/types';

/**
 * The provider the open session actually runs under, or null when no session
 * is open. Consumed by shell consumers such as the git and quick-settings
 * panels so they act on the conversation on screen, not the remembered draft
 * provider. Backed by `selectedSession.__provider` in the project workspace.
 */
const SelectedSessionProviderContext = createContext<LLMProvider | null>(null);

/** Used by the project-workspace module to expose the selected session's provider to its subtree. */
export function SelectedSessionProvider({
  provider,
  children,
}: {
  provider: LLMProvider | null;
  children: ReactNode;
}) {
  return (
    <SelectedSessionProviderContext.Provider value={provider}>
      {children}
    </SelectedSessionProviderContext.Provider>
  );
}

/** Used by shell consumers to prefer the open session's provider over the remembered draft one. */
export function useSelectedSessionProvider(): LLMProvider | null {
  return useContext(SelectedSessionProviderContext);
}
