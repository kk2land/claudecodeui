import type { LLMProvider } from '@/shared/types';
import { readUserPreference, writeUserPreference } from '@/shared/userSettings';

/**
 * The provider the user last chose, shared by chat, the shell, the git panel and
 * the project workspace.
 *
 * It was read from localStorage in six places with four different hand-rolled
 * readers — only one of which validated the stored string — and written from
 * three modules. Nothing published a same-tab change, so the git panel's reader
 * (which listens only for the cross-tab `storage` event) never saw a switch made
 * in its own tab.
 *
 * The value now lives in `auth.db` through the preference store, which notifies
 * its subscribers synchronously — including in the tab that wrote — so the
 * choice both reaches every reader at once and follows the user between devices.
 */

const PROVIDERS: LLMProvider[] = ['claude', 'cursor', 'codex', 'opencode'];

const DEFAULT_PROVIDER: LLMProvider = 'claude';

export function readSelectedProvider(): LLMProvider {
  const stored = readUserPreference<string | null>('selectedProvider', null);
  return PROVIDERS.includes(stored as LLMProvider) ? (stored as LLMProvider) : DEFAULT_PROVIDER;
}

export function writeSelectedProvider(provider: LLMProvider): void {
  writeUserPreference('selectedProvider', provider);
}

//----------------- REMEMBERED DRAFT MODEL + EFFORT ------------

/** The model and reasoning effort a new draft for one provider starts with. */
export type ProviderDraftDefaults = {
  model: string;
  effort: string;
};

/** The remembered pair for one provider is browser-wide, shared by every project. */
const pairStorageKey = (provider: LLMProvider): string => `provider-defaults-${provider}`;

/** The keys each provider's model and effort were stored under before the pair. */
const legacyModelStorageKey = (provider: LLMProvider): string => `${provider}-model`;
const legacyEffortStorageKey = (provider: LLMProvider): string => `${provider}-effort`;

/**
 * Reads the remembered model/effort pair for one provider.
 *
 * The pair is authoritative. A browser that never wrote one falls back to the
 * old individual keys once, so an upgrade keeps the selection it already had.
 * Missing fields are omitted so the caller can apply its own catalog default.
 */
export function readProviderDraftDefaults(provider: LLMProvider): Partial<ProviderDraftDefaults> {
  try {
    const raw = localStorage.getItem(pairStorageKey(provider));
    if (raw) {
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const { model, effort } = parsed as { model?: unknown; effort?: unknown };
        return {
          ...(typeof model === 'string' && model ? { model } : {}),
          ...(typeof effort === 'string' && effort ? { effort } : {}),
        };
      }
    }
  } catch {
    // A corrupt pair is treated as unset; the legacy keys below may still hold a value.
  }

  try {
    const model = localStorage.getItem(legacyModelStorageKey(provider));
    const effort = localStorage.getItem(legacyEffortStorageKey(provider));
    return {
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
    };
  } catch {
    return {};
  }
}

/** Writes the remembered pair; automatic catalog fallbacks never call this. */
export function writeProviderDraftDefaults(provider: LLMProvider, defaults: ProviderDraftDefaults): void {
  try {
    localStorage.setItem(pairStorageKey(provider), JSON.stringify(defaults));
  } catch {
    // A full or unavailable localStorage only costs persistence, not this session.
  }
}

// ---------------------------
