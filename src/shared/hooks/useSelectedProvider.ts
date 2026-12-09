import { useEffect, useState } from 'react';

import { useSelectedSessionProvider } from '@/shared/context/SelectedSessionProviderContext';
import { readSelectedProvider } from '@/shared/selectedProvider';
import { subscribeToUserPreferences } from '@/shared/userSettings';
import type { LLMProvider } from '@/shared/types';

/** Used by the git-panel module (to attribute a generated commit message to a provider) and the quick-settings-panel module (to list the provider's slash commands). */
export function useSelectedProvider(): LLMProvider {
  // The open session's own provider wins: generating a commit message or
  // listing commands must act on the conversation on screen, even when the
  // browser remembers a different provider for new drafts.
  const sessionProvider = useSelectedSessionProvider();
  // Mirrors the stored selection so the panel re-renders when it changes.
  // Reading storage during render would not, and this value decides which
  // provider a generated commit message is attributed to.
  const [provider, setProvider] = useState(readSelectedProvider);

  // One subscription covers a switch made in this tab and one hydrated from the
  // server, including a switch made on another device: the store notifies
  // synchronously in the writing tab too.
  useEffect(() => subscribeToUserPreferences(() => {
    setProvider(readSelectedProvider());
  }), []);

  return sessionProvider ?? provider;
}
