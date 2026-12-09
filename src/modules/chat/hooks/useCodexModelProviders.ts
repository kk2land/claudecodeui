import { useCallback, useEffect, useMemo, useState } from 'react';

import { api } from '@/shared/api';
import { CODEX_MODEL_PROVIDERS_CHANGED_EVENT, DEFAULT_EFFORT_VALUE } from '@/shared/constants';
import type {
  CodexBranchForkResult,
  CodexControls,
  CodexModelDraftStatus,
  CodexModelCatalog,
  CodexModelProviderControls,
  CodexModelProviders,
  CodexSessionState,
  ProviderModelOption,
} from '@/shared/types';

/** Body of a fork request; only the fields this hook reads are typed. */
type ForkResponseBody = {
  data?: { sessionId?: unknown };
  error?: { code?: unknown; message?: unknown };
  message?: unknown;
};

/** ChatInterface exposes the saved service and its model catalog to Codex settings and the composer. */
export function useCodexModelProviders({ enabled, controls, model, rememberedModel = '', rememberedEffort = DEFAULT_EFFORT_VALUE, onSessionForked }: {
  enabled: boolean;
  controls: CodexControls;
  model: string;
  /** The raw browser-remembered draft model, before any catalog fallback. */
  rememberedModel?: string;
  /** The raw browser-remembered draft effort. */
  rememberedEffort?: string;
  /** The app's own catalog for this provider; native metadata is authoritative, so it is accepted but not consulted. */
  knownModels: ProviderModelOption[];
  /** ChatInterface opens the new branch; the source conversation is never navigated away from on failure. */
  onSessionForked: (sessionId: string) => void;
}): CodexModelProviderControls {
  // The directory determines whether this installation has any extra services to expose.
  const [directory, setDirectory] = useState<CodexModelProviders | null>(null);
  // A directory read failure is reported without discarding the last confirmed directory.
  const [directoryError, setDirectoryError] = useState<string | null>(null);
  // Native catalogs supply model ids with their own label, description and
  // reasoning-effort choices; HTTP freshness is owned by the server's cache.
  const [catalogs, setCatalogs] = useState<Record<string, CodexModelCatalog>>({});
  // Loading belongs to a service so a late response cannot repaint another service's menu.
  const [loadingProviders, setLoadingProviders] = useState<Set<string>>(new Set());
  // Endpoint failures leave the selected service/model unchanged and appear inside the model menu.
  const [errors, setErrors] = useState<Record<string, string | null>>({});
  const selection = enabled ? controls.state?.modelSelection : undefined;
  const activeSelection = enabled ? controls.state?.activeModelSelection : undefined;
  // A saved selection naming another service can only be a branch target: the
  // native thread keeps its own route, so the composer shows what really runs
  // and the settings recover the target from `selection`.
  const pendingBranchTarget = Boolean(selection && activeSelection && selection.modelProvider !== activeSelection.modelProvider);
  const appliedSelection = pendingBranchTarget ? activeSelection : selection;
  const modelProvider = appliedSelection?.modelProvider ?? activeSelection?.modelProvider ?? directory?.defaultProvider ?? 'openai';
  const available = enabled && directory?.hasCustomProviders === true;

  const refresh = useCallback(async () => {
    try {
      const response = await api.providers.codexModelProviders();
      const body = await response.json() as { success: boolean; data: CodexModelProviders; error?: { message?: string } };
      if (!response.ok || !body.success) throw new Error(body.error?.message ?? 'Could not read Codex model providers.');
      setDirectory(body.data);
      setDirectoryError(null);
    } catch (cause) {
      // Keep the confirmed directory so a failed refresh cannot blank the
      // selected service or its models; the reason stays visible instead.
      setDirectoryError(cause instanceof Error ? cause.message : String(cause));
      throw cause;
    }
  }, []);

  const loadModels = useCallback(async (id: string) => {
    setLoadingProviders((old) => new Set(old).add(id));
    setErrors((old) => ({ ...old, [id]: null }));
    try {
      // Ask for the configured gateway's own `/models` listing: the native
      // model/list only knows Codex's catalog, so switching a chat to a gateway
      // service would otherwise drop the ids only that gateway advertises. A
      // service without a gateway address keeps the server's native fallback.
      const response = await api.providers.codexModelProviderModels(id, 'gateway');
      const body = await response.json() as { success: boolean; data: CodexModelCatalog; error?: { message?: string } };
      if (!response.ok || !body.success) throw new Error(body.error?.message ?? 'Could not load this service’s models.');
      // A service with no models is a real, empty catalog: keep it so the menu
      // can say so instead of staying on "loading" forever.
      setCatalogs((old) => ({ ...old, [id]: { modelProvider: id, models: body.data.models, items: body.data.items ?? [] } }));
      return body.data.models;
    } catch (error) {
      setErrors((old) => ({ ...old, [id]: error instanceof Error ? error.message : String(error) }));
      throw error;
    } finally {
      setLoadingProviders((old) => { const next = new Set(old); next.delete(id); return next; });
    }
  }, []);

  // Session changes re-read the directory so a new conversation uses the latest
  // global default, while saved session selections still win over it below.
  useEffect(() => {
    let active = true;
    queueMicrotask(() => { if (active && enabled) void refresh().catch(() => {}); });
    return () => { active = false; };
  }, [enabled, controls.sessionId, refresh]);

  // Settings saves announce the new default; re-read it so the next new
  // conversation follows the value the server confirmed. The same service's
  // catalog is re-read too, so an edited endpoint is not left on stale models.
  useEffect(() => {
    if (!enabled) return;
    const onChanged = () => {
      void refresh().catch(() => {});
      void loadModels(modelProvider).catch(() => {});
    };
    window.addEventListener(CODEX_MODEL_PROVIDERS_CHANGED_EVENT, onChanged);
    return () => window.removeEventListener(CODEX_MODEL_PROVIDERS_CHANGED_EVENT, onChanged);
  }, [enabled, refresh, loadModels, modelProvider]);

  // The built-in OpenAI service also has a native catalog, so this loads for
  // every native Codex session; extra services only widen the picker. The
  // directory is read first because it owns which service a new chat starts on.
  const directoryLoaded = directory !== null;
  useEffect(() => {
    let active = true;
    queueMicrotask(() => { if (active && enabled && directoryLoaded) void loadModels(modelProvider).catch(() => {}); });
    return () => { active = false; };
  }, [enabled, directoryLoaded, modelProvider, loadModels]);

  // The model the composer really shows: a saved or applied selection, else the
  // caller's current model. It decides whether a hidden catalog row is needed.
  const shownModel = appliedSelection ? appliedSelection.model ?? '' : model;

  const modelOptionsFor = useCallback((id: string) => {
    // Outside native Codex nothing here is rendered; a stale catalog must never
    // leak another provider's models or effort levels into the composer.
    if (!enabled) return null;
    const catalog = catalogs[id];
    if (!catalog) return null;
    const described = new Map(catalog.items.map((item) => [item.value, item]));
    // Native metadata is authoritative per service: two services listing the
    // same model id keep their own label, description and effort levels, and an
    // empty native effort list stays empty rather than borrowing fallback levels.
    const options = catalog.models.map((modelId) => {
      const item = described.get(modelId);
      // An id without a catalog row shows the id itself; no label or effort is invented for it.
      if (!item) return { value: modelId, label: modelId };
      return { value: item.value, label: item.label, description: item.description, effort: item.effort };
    });
    // A saved conversation can keep running a model the service has since hidden
    // from its picker. Only this service's current selection is described here,
    // so the composer can still show its label and effort; no other hidden row
    // and no other service's hidden row becomes selectable.
    if (id === modelProvider && shownModel && !catalog.models.includes(shownModel)) {
      const item = described.get(shownModel);
      if (item?.hidden) options.push({ value: item.value, label: item.label, description: item.description, effort: item.effort });
    }
    return options;
  }, [enabled, catalogs, modelProvider, shownModel]);

  const modelOptions = useMemo(() => modelOptionsFor(modelProvider), [modelOptionsFor, modelProvider]);

  /**
   * A blank draft has no saved selection, so its model and effort come from the
   * default gateway's own catalog. Keep the raw remembered model when the
   * catalog advertises it; otherwise only the gateway's advertised default is
   * acceptable — never the first entry merely because it exists. No default
   * asks the user to choose. This never rewrites the remembered pair.
   */
  const draft = useMemo<{
    status: CodexModelDraftStatus;
    model: string;
    effort: string;
    error: string | null;
  }>(() => {
    if (appliedSelection || !enabled) {
      return { status: 'session', model: '', effort: DEFAULT_EFFORT_VALUE, error: null };
    }
    const failure = errors[modelProvider] ?? directoryError;
    if (failure) {
      return { status: 'error', model: '', effort: DEFAULT_EFFORT_VALUE, error: failure };
    }
    const catalog = catalogs[modelProvider];
    if (!directoryLoaded || !catalog) {
      return { status: 'loading', model: '', effort: DEFAULT_EFFORT_VALUE, error: null };
    }
    const advertisedDefault = catalog.items.find(
      (item) => item.isDefault && !item.hidden && catalog.models.includes(item.value),
    )?.value;
    const candidate = rememberedModel && catalog.models.includes(rememberedModel)
      ? rememberedModel
      : advertisedDefault;
    if (!candidate) {
      return { status: 'choose', model: '', effort: DEFAULT_EFFORT_VALUE, error: null };
    }
    const item = catalog.items.find((candidateItem) => candidateItem.value === candidate);
    const values = item?.effort?.values ?? [];
    // A native draft keeps the Default sentinel when the remembered effort is
    // incompatible; a catalog's named default is not substituted for it.
    const effort = values.length === 0
      ? DEFAULT_EFFORT_VALUE
      : values.some((option) => option.value === rememberedEffort)
        ? rememberedEffort
        : DEFAULT_EFFORT_VALUE;
    return { status: 'ready', model: candidate, effort, error: null };
  }, [appliedSelection, catalogs, directoryError, directoryLoaded, enabled, errors, modelProvider, rememberedEffort, rememberedModel]);

  const control = controls.control;
  // The acknowledgement state lets a caller persist only what the app-server
  // actually applied on this exact session.
  const select = useCallback((id: string, nextModel: string | null): Promise<CodexSessionState | null> => control({
    action: 'model-provider', modelProvider: id, model: nextModel,
  }), [control]);

  /** Re-reads the directory and gateway catalog; retry stays available without custom gateways. */
  const retryDraft = useCallback(async () => {
    try {
      await refresh();
    } catch {
      // The visible error already explains the failure; the catalog retry below still runs.
    }
    await loadModels(modelProvider).catch(() => {});
  }, [loadModels, modelProvider, refresh]);

  const sourceSessionId = controls.sessionId;
  const forkWithHistory = useCallback(async (target: { modelProvider: string; model: string }): Promise<CodexBranchForkResult> => {
    if (!sourceSessionId) return { ok: false, code: null, message: 'Open a saved conversation before branching.' };
    try {
      // Full history: no anchor is sent, so the copy carries every turn. The
      // source's saved selection stays exactly as it is.
      const response = await api.forkSession(sourceSessionId, { codexModelSelection: target });
      const body = await response.json().catch(() => null) as ForkResponseBody | null;
      const forkedSessionId = body?.data?.sessionId;
      if (!response.ok || typeof forkedSessionId !== 'string') {
        const failureCode = body?.error?.code;
        const failureMessage = body?.error?.message ?? body?.message;
        return {
          ok: false,
          code: typeof failureCode === 'string' && failureCode ? failureCode : null,
          message: typeof failureMessage === 'string' && failureMessage ? failureMessage : `HTTP ${response.status}`,
        };
      }
      onSessionForked(forkedSessionId);
      return { ok: true, sessionId: forkedSessionId };
    } catch (error) {
      return { ok: false, code: null, message: error instanceof Error ? error.message : String(error) };
    }
  }, [onSessionForked, sourceSessionId]);

  return { available, providers: directory?.providers ?? [], modelProvider, selection, appliedSelection, activeSelection,
    model: appliedSelection ? appliedSelection.model ?? '' : draft.status === 'ready' ? draft.model : '',
    draftStatus: draft.status, draftModel: draft.status === 'ready' ? draft.model : '',
    draftEffort: draft.effort, draftError: draft.error,
    modelOptions, modelOptionsFor, loading: loadingProviders.has(modelProvider) || draft.status === 'loading',
    pending: controls.pending, error: errors[modelProvider] ?? directoryError, refresh, loadModels, select, retryDraft, forkWithHistory };
}
