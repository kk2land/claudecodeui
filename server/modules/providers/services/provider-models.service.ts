import { appConfigDb, isRetiredSessionProvider, providerModelsDb, sessionsDb, sessionRuntimeDb } from '@/modules/database/index.js';
import { codexModelProviderService } from '@/modules/providers/list/codex/codex-model-provider.service.js';
import { providerRegistry } from '@/modules/providers/provider.registry.js';
import { providerCapabilitiesService } from '@/modules/providers/services/provider-capabilities.service.js';
import type {
  CustomProviderModelInput,
  CustomProviderModelRecord,
  IProvider,
  LLMProvider,
  ProviderCurrentActiveModel,
  ProviderModelOption,
  ProviderModelsDefinition,
  ProviderSessionModel,
  SessionRuntimeSettings,
} from '@/shared/index.js';
import { AppError } from '@/shared/index.js';

/** Session-row access the service needs, narrowed so tests can stub it. */
type ProviderModelsSessionStore = {
  getSessionById(sessionId: string): {
    model: string | null;
    effort: string | null;
    permission_mode?: string | null;
    provider?: string | null;
  } | null;
  setSessionModel(sessionId: string, model: string): void;
  setSessionEffort(sessionId: string, effort: string): void;
  setSessionPermissionMode(sessionId: string, permissionMode: string): void;
  getLatestProjectSelection(projectPath: string, provider: string): {
    model: string | null;
    effort: string | null;
    permission_mode: string | null;
  } | null;
};

/** SQLite catalog operations used by the Providers service and its unit fakes. */
type ProviderModelsCatalogStore = Pick<
  typeof providerModelsDb,
  | 'listCustomProviderModels'
  | 'getCustomProviderModel'
  | 'findCustomProviderModelByModelId'
  | 'createCustomProviderModel'
  | 'updateCustomProviderModel'
  | 'deleteCustomProviderModel'
>;

/** App-wide key-value settings, narrowed to what the "custom models only" flag needs. */
type ProviderModelsSettingsStore = Pick<typeof appConfigDb, 'get' | 'set'>;

/** The selection a new chat inherits from the project's latest session. */
type ProjectSelection = {
  provider: LLMProvider;
  model: string | null;
  effort: string | null;
  permissionMode: string | null;
};

type ProviderModelsServiceDependencies = {
  resolveProvider?: (provider: LLMProvider) => Pick<IProvider, 'models'>;
  catalog?: ProviderModelsCatalogStore;
  sessions?: ProviderModelsSessionStore;
  settings?: ProviderModelsSettingsStore;
  /** Codex's model-provider directory and catalogs; injectable so tests never start the real app-server. */
  codexModelProviders?: Pick<typeof codexModelProviderService, 'list' | 'models'>;
  /** Deployment default runtime; a new Codex chat on the SDK never inherits the default service's catalog. */
  defaultCodexRuntime?: () => SessionRuntimeSettings['runtime'];
};

/**
 * `app_config` key of one provider's "use only my models" flag. It is app-wide
 * like the custom rows it filters, which carry no user id either.
 */
const customModelsOnlyConfigKey = (provider: LLMProvider): string => (
  `provider_models_custom_only:${provider}`
);

/**
 * Converts a stored custom row into a catalog option.
 *
 * `effort` is emitted in the same shape predefined models use, so the composer
 * and every runtime's effort validation treat declared levels identically.
 * Rows without declared levels omit `effort` on purpose: the composer then
 * hides Reasoning and runtimes send no effort, instead of guessing levels the
 * model might reject.
 */
const toCustomProviderModelOption = (
  record: CustomProviderModelRecord,
): ProviderModelOption => ({
  value: record.modelId,
  label: record.model,
  recordId: record.recordId,
  isCustom: true,
  ...(record.effort
    ? {
      effort: {
        ...(record.effort.default ? { default: record.effort.default } : {}),
        values: record.effort.values.map((value) => ({ value })),
      },
    }
    : {}),
});

/**
 * Effort levels a custom model of this provider may declare, weakest first:
 * the levels its runtime can pass on, from the capability matrix. Empty
 * (Cursor) means no effort support at all.
 *
 * Deliberately not derived from the predefined models: OpenCode narrows its
 * catalog to the upstream providers this machine has connected, and only its
 * OpenCode Go models declare effort, so a catalog-derived set would vanish for
 * Zen, Anthropic, or OpenAI users and change with unrelated credentials.
 */
const readCustomModelEffortLevels = (provider: LLMProvider): string[] => (
  providerCapabilitiesService.getProviderCapabilities(provider).effortLevels
);

/**
 * Builds the catalog every picker, command, and runtime reads.
 *
 * Built-in models come first, then custom ones. Existing custom rows take
 * precedence when a provider later discovers the same ID, preserving their
 * labels, effort metadata, and mutation identity. With `customModelsOnly` set the
 * built-ins are left out and the first custom model becomes the default, so a
 * provider pointed at a gateway lists only what that gateway serves. The flag
 * only applies while at least one custom model exists: an empty catalog would
 * leave the composer and the runtimes with no model at all.
 *
 * A custom row whose id later became a built-in (a user added a new model by
 * hand, then an update shipped it) is left out while the built-ins are listed:
 * ids must stay unique in a picker, and lookups already found the built-in
 * first. The row is kept, so it returns if the built-in is ever removed.
 */
const mergeProviderModels = (
  provider: LLMProvider,
  predefined: ProviderModelsDefinition,
  custom: CustomProviderModelRecord[],
  customModelsOnly: boolean,
): ProviderModelsDefinition => {
  const customOptions = custom.map(toCustomProviderModelOption);
  const customIds = new Set(customOptions.map((option) => option.value));
  const listOnlyCustomModels = customModelsOnly && customOptions.length > 0;
  const builtInIds = new Set(predefined.OPTIONS.map((option) => option.value));
  return {
    OPTIONS: listOnlyCustomModels
      ? customOptions
      : [
        ...predefined.OPTIONS
          .filter((option) => !customIds.has(option.value))
          .map((option) => ({ ...option, isCustom: false })),
        ...customOptions,
      ],
    DEFAULT: listOnlyCustomModels ? customOptions[0].value : predefined.DEFAULT,
    // Copied so no caller can mutate the shared capability matrix.
    EFFORT_LEVELS: [...readCustomModelEffortLevels(provider)],
    CUSTOM_MODELS_ONLY: customModelsOnly,
    ...(predefined.BEDROCK ? { BEDROCK: predefined.BEDROCK } : {}),
  };
};

const normalizeCustomModelInput = (input: CustomProviderModelInput): CustomProviderModelInput => ({
  id: input.id.trim(),
  model: input.model.trim(),
  ...(input.effort === undefined ? {} : { effort: input.effort }),
});

const assertEffortLevelsSupported = (
  provider: LLMProvider,
  input: CustomProviderModelInput,
): void => {
  const declaredLevels = input.effort?.values ?? [];
  if (declaredLevels.length === 0) {
    return;
  }

  const supportedLevels = readCustomModelEffortLevels(provider);
  if (supportedLevels.length === 0) {
    throw new AppError(`${provider} models do not support reasoning effort.`, {
      code: 'MODEL_EFFORT_NOT_SUPPORTED',
      statusCode: 400,
    });
  }

  const unsupportedLevel = declaredLevels.find((level) => !supportedLevels.includes(level));
  if (unsupportedLevel) {
    throw new AppError(
      `"${unsupportedLevel}" is not a ${provider} effort level. Use one of: ${supportedLevels.join(', ')}.`,
      {
        code: 'INVALID_MODEL_EFFORT',
        statusCode: 400,
      },
    );
  }
};

const isUniqueConstraintError = (error: unknown): boolean => (
  error !== null
  && error !== undefined
  && typeof error === 'object'
  && 'code' in error
  && String(error.code).startsWith('SQLITE_CONSTRAINT')
);

/**
 * Creates the provider model application service used by Providers routes,
 * Commands, and provider runtimes.
 *
 * Adapter catalogs (curated or discovered by the provider) are merged at read
 * time with custom SQLite rows. This service neither persists nor caches the
 * adapter's rows. Tests inject a small custom-model store through the same boundary.
 */
export const createProviderModelsService = (dependencies: ProviderModelsServiceDependencies = {}) => {
  const resolveProvider = dependencies.resolveProvider ?? providerRegistry.resolveProvider;
  const catalog = dependencies.catalog ?? providerModelsDb;
  const sessions = dependencies.sessions ?? sessionsDb;
  const settings = dependencies.settings ?? appConfigDb;
  const codexModelProviders = dependencies.codexModelProviders ?? codexModelProviderService;
  const defaultCodexRuntime = dependencies.defaultCodexRuntime ?? (() => sessionRuntimeDb.getDefaultCodexRuntime());

  const isCustomModelsOnly = (provider: LLMProvider): boolean => (
    settings.get(customModelsOnlyConfigKey(provider)) === 'true'
  );

  /** Merges the adapter catalog with the provider's stored custom rows and flag. */
  const readMergedCatalog = (
    provider: LLMProvider,
    predefined: ProviderModelsDefinition,
  ): ProviderModelsDefinition => mergeProviderModels(
    provider,
    predefined,
    catalog.listCustomProviderModels(provider),
    isCustomModelsOnly(provider),
  );

  const getProviderModels = async (provider: LLMProvider): Promise<ProviderModelsDefinition> => {
    const predefined = await resolveProvider(provider).models.getSupportedModels();
    return readMergedCatalog(provider, predefined);
  };

  /**
   * Has the adapter list its models again where it lists them from outside
   * the source tree (Claude and Codex on Amazon Bedrock), and returns the
   * merged catalog. For every other adapter this reads the catalog as usual.
   */
  const refreshProviderModels = async (provider: LLMProvider): Promise<ProviderModelsDefinition> => {
    const models = resolveProvider(provider).models;
    const predefined = await (models.refreshSupportedModels?.() ?? models.getSupportedModels());
    return readMergedCatalog(provider, predefined);
  };

  /**
   * Turns "use only my models" on or off for one provider and returns the
   * catalog it produces. Turning it on with no custom models is allowed: the
   * built-ins stay listed until the first custom model is added.
   */
  const setCustomModelsOnly = async (
    provider: LLMProvider,
    enabled: boolean,
  ): Promise<ProviderModelsDefinition> => {
    const predefined = await resolveProvider(provider).models.getSupportedModels();
    settings.set(customModelsOnlyConfigKey(provider), enabled ? 'true' : 'false');
    return readMergedCatalog(provider, predefined);
  };

  const getCurrentActiveModel = async (
    provider: LLMProvider,
    sessionId?: string,
  ): Promise<ProviderCurrentActiveModel> => resolveProvider(provider).models.getCurrentActiveModel(sessionId);

  const readCustomModel = (
    provider: LLMProvider,
    recordId: number,
  ): CustomProviderModelRecord => {
    const existing = catalog.getCustomProviderModel(provider, recordId);
    if (!existing) {
      throw new AppError('Model not found.', {
        code: 'MODEL_NOT_FOUND',
        statusCode: 404,
      });
    }

    return existing;
  };

  const assertModelIdAvailable = (
    provider: LLMProvider,
    predefined: ProviderModelsDefinition,
    modelId: string,
    currentModel?: CustomProviderModelRecord,
  ): void => {
    // Discovery can add an ID after the user created it. Allow edits that keep
    // that row's ID, while still rejecting new duplicates or renames onto it.
    if (currentModel?.modelId !== modelId && predefined.OPTIONS.some((option) => option.value === modelId)) {
      throw new AppError(`A ${provider} model with this ID already exists.`, {
        code: 'MODEL_ID_ALREADY_EXISTS',
        statusCode: 409,
      });
    }

    const duplicate = catalog.findCustomProviderModelByModelId(provider, modelId);
    if (duplicate && duplicate.recordId !== currentModel?.recordId) {
      throw new AppError(`A ${provider} model with this ID already exists.`, {
        code: 'MODEL_ID_ALREADY_EXISTS',
        statusCode: 409,
      });
    }
  };

  const createCustomModel = async (
    provider: LLMProvider,
    input: CustomProviderModelInput,
  ): Promise<{ model: ProviderModelOption; models: ProviderModelsDefinition }> => {
    const predefined = await resolveProvider(provider).models.getSupportedModels();
    const normalized = normalizeCustomModelInput(input);
    assertModelIdAvailable(provider, predefined, normalized.id);
    assertEffortLevelsSupported(provider, normalized);

    try {
      const created = catalog.createCustomProviderModel(provider, normalized);
      return {
        model: toCustomProviderModelOption(created),
        models: readMergedCatalog(provider, predefined),
      };
    } catch (error) {
      if (isUniqueConstraintError(error)) {
        throw new AppError(`A ${provider} model with this ID already exists.`, {
          code: 'MODEL_ID_ALREADY_EXISTS',
          statusCode: 409,
        });
      }
      throw error;
    }
  };

  const updateCustomModel = async (
    provider: LLMProvider,
    recordId: number,
    input: CustomProviderModelInput,
  ): Promise<{ model: ProviderModelOption; models: ProviderModelsDefinition }> => {
    const predefined = await resolveProvider(provider).models.getSupportedModels();
    const existing = readCustomModel(provider, recordId);
    const normalized = normalizeCustomModelInput(input);
    assertModelIdAvailable(provider, predefined, normalized.id, existing);
    assertEffortLevelsSupported(provider, normalized);

    try {
      const updated = catalog.updateCustomProviderModel(provider, recordId, normalized);
      if (!updated) {
        throw new AppError('Model not found.', {
          code: 'MODEL_NOT_FOUND',
          statusCode: 404,
        });
      }

      return {
        model: toCustomProviderModelOption(updated),
        models: readMergedCatalog(provider, predefined),
      };
    } catch (error) {
      if (isUniqueConstraintError(error)) {
        throw new AppError(`A ${provider} model with this ID already exists.`, {
          code: 'MODEL_ID_ALREADY_EXISTS',
          statusCode: 409,
        });
      }
      throw error;
    }
  };

  const deleteCustomModel = async (
    provider: LLMProvider,
    recordId: number,
  ): Promise<{ model: ProviderModelOption; models: ProviderModelsDefinition }> => {
    const predefined = await resolveProvider(provider).models.getSupportedModels();
    const existing = readCustomModel(provider, recordId);
    // Compute visibility after deletion before deciding whether sessions can
    // keep their model or need the remaining catalog's default.
    const remainingCatalog = mergeProviderModels(
      provider,
      predefined,
      catalog.listCustomProviderModels(provider).filter((record) => record.recordId !== recordId),
      isCustomModelsOnly(provider),
    );
    // Removing a custom override can reveal a discovered row with the same ID.
    // Keep sessions on that model if it remains selectable in the resulting catalog.
    const fallbackModelId = remainingCatalog.OPTIONS.some((option) => option.value === existing.modelId)
      ? existing.modelId
      : remainingCatalog.DEFAULT;
    const removed = catalog.deleteCustomProviderModel(provider, recordId, fallbackModelId);
    if (!removed) {
      throw new AppError('Model not found.', {
        code: 'MODEL_NOT_FOUND',
        statusCode: 404,
      });
    }

    return {
      model: toCustomProviderModelOption(removed),
      models: readMergedCatalog(provider, predefined),
    };
  };

  const readRecordedSessionSelection = (
    sessionId: string,
  ): { model: string | null; effort: string | null } | null => {
    const session = sessions.getSessionById(sessionId);
    if (!session) {
      return null;
    }

    return {
      model: session.model?.trim() || null,
      effort: session.effort?.trim() || null,
    };
  };

  /**
   * Records the model one session runs with.
   *
   * Called from the active-model route when the user picks a model and from
   * `chat.send` on every turn, so the row always matches what the session last
   * ran with. Sessions the app has not created yet (no row) are ignored rather
   * than treated as an error: the client keeps its own pending selection and
   * the value lands on the row with the first send.
   */
  const setSessionModel = (
    provider: LLMProvider,
    sessionId: string,
    model: string,
  ): ProviderSessionModel | null => {
    const normalizedSessionId = sessionId.trim();
    const normalizedModel = model.trim();
    if (!normalizedSessionId || !normalizedModel) {
      return null;
    }

    const recordedSelection = readRecordedSessionSelection(normalizedSessionId);
    if (!recordedSelection) {
      return null;
    }

    sessions.setSessionModel(normalizedSessionId, normalizedModel);
    return {
      provider,
      sessionId: normalizedSessionId,
      model: normalizedModel,
      effort: recordedSelection.effort,
      source: 'session',
    };
  };

  /**
   * Records the reasoning effort one session runs with.
   *
   * Like `setSessionModel`, this ignores an id that has not been allocated by
   * the session gateway yet. The websocket send path records it once the row
   * exists, so a pre-session composer choice is not lost.
   */
  const setSessionEffort = (
    provider: LLMProvider,
    sessionId: string,
    effort: string,
  ): { provider: LLMProvider; sessionId: string; effort: string; source: 'session' } | null => {
    const normalizedSessionId = sessionId.trim();
    const normalizedEffort = effort.trim();
    if (!normalizedSessionId || !normalizedEffort) {
      return null;
    }

    if (!readRecordedSessionSelection(normalizedSessionId)) {
      return null;
    }

    sessions.setSessionEffort(normalizedSessionId, normalizedEffort);
    return {
      provider,
      sessionId: normalizedSessionId,
      effort: normalizedEffort,
      source: 'session',
    };
  };

  /**
   * Records the permission mode one session runs with.
   *
   * Like `setSessionEffort`, this ignores an id without a session row. A mode
   * the provider does not offer is ignored too, so the row only ever holds a
   * mode the composer can show again.
   */
  const setSessionPermissionMode = (
    provider: LLMProvider,
    sessionId: string,
    permissionMode: string,
  ): { provider: LLMProvider; sessionId: string; permissionMode: string; source: 'session' } | null => {
    const normalizedSessionId = sessionId.trim();
    const row = normalizedSessionId ? sessions.getSessionById(normalizedSessionId) : null;
    if (!row) {
      return null;
    }

    // Checked against the session's own provider: the URL's can name another one,
    // and stored retired/unregistered rows (e.g. dsh, gptweb) have no live capabilities.
    const rowProvider = row.provider || provider;
    const capabilities = isRetiredSessionProvider(rowProvider)
      ? undefined
      : providerCapabilitiesService.listAllProviderCapabilities().find((entry) => entry.provider === rowProvider);
    if (!capabilities || !capabilities.permissionModes.includes(permissionMode)) {
      return null;
    }

    sessions.setSessionPermissionMode(normalizedSessionId, permissionMode);
    return { provider: capabilities.provider, sessionId: normalizedSessionId, permissionMode, source: 'session' };
  };

  /**
   * Records the model, effort and permission mode a session runs with, from an
   * untrusted payload. Blank or missing values are skipped, so a partial
   * payload never clears what the row already holds.
   */
  const recordSessionSelection = (
    provider: LLMProvider,
    sessionId: string,
    selection: { model?: unknown; effort?: unknown; permissionMode?: unknown },
  ): void => {
    if (typeof selection.model === 'string' && selection.model.trim()) {
      setSessionModel(provider, sessionId, selection.model);
    }
    if (typeof selection.effort === 'string' && selection.effort.trim()) {
      setSessionEffort(provider, sessionId, selection.effort);
    }
    if (typeof selection.permissionMode === 'string') {
      setSessionPermissionMode(provider, sessionId, selection.permissionMode);
    }
  };

  /** Whether the session has a row the selection setters can write to. */
  const hasSession = (sessionId: string): boolean => Boolean(sessions.getSessionById(sessionId.trim()));

  /** The permission mode recorded on one session row, or null when none was. */
  const readSessionPermissionMode = (sessionId: string): string | null => (
    sessions.getSessionById(sessionId.trim())?.permission_mode?.trim() || null
  );

  /**
   * Clears the model and the effort that belongs to it, keeping the mode.
   * Used when the inherited model cannot be verified for the current service.
   */
  const clearInheritedModel = (selection: ProjectSelection): ProjectSelection => ({
    ...selection,
    model: null,
    effort: null,
  });

  /**
   * Verifies a new Codex app-server chat's inherited model against the model
   * catalog of Codex's current default service.
   *
   * A new thread starts on that default service and submits the inherited model
   * unchanged, so a model the service no longer lists (the default service was
   * switched, or the catalog moved on) would fail its first turn. The effort is
   * kept only when the catalog entry declares it; the permission mode does not
   * depend on the model and always stays. An unreadable directory or catalog
   * clears model and effort too, so the composer keeps its regular fallback
   * instead of offering an unverified model. The one exception is a configured
   * gateway that could not return its listing (`CODEX_MODEL_CATALOG_UNAVAILABLE`):
   * its catalog is unknown rather than known not to contain the model, so the
   * inherited selection is kept as is instead of being downgraded.
   *
   * The catalog is the same one the composer and fork validation read:
   * `source: 'gateway'` asks a configured gateway for its own `/models` listing,
   * preserving the exact ids it advertises, and keeps the native listing when
   * the service has no gateway address.
   *
   * Consumers: `resolveProjectSelection` for new Codex chats. Other providers,
   * the SDK runtime and projects without an inherited model never read the
   * catalog.
   */
  const verifyCodexInheritance = async (selection: ProjectSelection): Promise<ProjectSelection> => {
    if (selection.provider !== 'codex' || !selection.model || defaultCodexRuntime() !== 'app-server') {
      return selection;
    }
    try {
      const directory = await codexModelProviders.list();
      const catalog = await codexModelProviders.models(directory.defaultProvider, 'gateway');
      if (!catalog.models.includes(selection.model)) {
        return clearInheritedModel(selection);
      }
      const entry = catalog.items.find((item) => item.value === selection.model);
      const levels = entry?.effort?.values.map((level) => level.value) ?? [];
      return {
        ...selection,
        effort: selection.effort && levels.includes(selection.effort) ? selection.effort : null,
      };
    } catch (error) {
      // An unreachable gateway says nothing about whether it still lists the
      // inherited model; clearing here would drop the user's project default
      // whenever the gateway is temporarily unavailable.
      if (error instanceof AppError && error.code === 'CODEX_MODEL_CATALOG_UNAVAILABLE') {
        return selection;
      }
      return clearInheritedModel(selection);
    }
  };

  /**
   * What a new chat in a project starts with: the selection of the provider's
   * most recently active session there. Nulls mean the project has no answer
   * and the composer keeps its per-provider default.
   *
   * For a new Codex app-server chat the inherited model is verified against the
   * catalog of the current default service first, because the runtime submits
   * it unchanged on the new thread.
   */
  const resolveProjectSelection = async (
    provider: LLMProvider,
    projectPath: string,
  ): Promise<ProjectSelection> => {
    const row = sessions.getLatestProjectSelection(projectPath, provider);
    return verifyCodexInheritance({
      provider,
      model: row?.model?.trim() || null,
      effort: row?.effort?.trim() || null,
      permissionMode: row?.permission_mode?.trim() || null,
    });
  };

  /**
   * Answers "which model is this session using?" for every display surface.
   *
   * Precedence, highest first:
   *   1. the model recorded on the session row;
   *   2. the provider's own session state for externally-created sessions;
   *   3. `requestedModel`, the client's current default;
   *   4. the source-controlled provider catalog default.
   */
  const resolveSessionModel = async (
    provider: LLMProvider,
    options: { sessionId?: string | null; requestedModel?: string | null } = {},
  ): Promise<ProviderSessionModel> => {
    const normalizedSessionId = typeof options.sessionId === 'string' ? options.sessionId.trim() : '';
    const normalizedRequestedModel = typeof options.requestedModel === 'string'
      ? options.requestedModel.trim()
      : '';

    if (normalizedSessionId) {
      const recordedSelection = readRecordedSessionSelection(normalizedSessionId);
      if (recordedSelection?.model) {
        return {
          provider,
          sessionId: normalizedSessionId,
          model: recordedSelection.model,
          effort: recordedSelection.effort,
          source: 'session',
        };
      }

      const predefined = await resolveProvider(provider).models.getSupportedModels();
      const providerCatalog = readMergedCatalog(provider, predefined);
      const providerModel = await getCurrentActiveModel(provider, normalizedSessionId);
      const resolvedProviderModel = providerModel.model?.trim();
      // Adapters flag the built-in default they answer with when they know
      // nothing about the session; a session that really runs on that model
      // (e.g. Cursor's `auto`) is still a provider answer.
      if (resolvedProviderModel && !providerModel.isFallback) {
        return {
          provider,
          sessionId: normalizedSessionId,
          model: resolvedProviderModel,
          effort: recordedSelection?.effort ?? null,
          source: 'provider',
        };
      }

      return {
        provider,
        sessionId: normalizedSessionId,
        model: normalizedRequestedModel || providerCatalog.DEFAULT,
        effort: recordedSelection?.effort ?? null,
        source: normalizedRequestedModel ? 'session' : 'default',
      };
    }

    if (normalizedRequestedModel) {
      return {
        provider,
        sessionId: null,
        model: normalizedRequestedModel,
        effort: null,
        source: 'session',
      };
    }

    const providerCatalog = await getProviderModels(provider);
    return {
      provider,
      sessionId: null,
      model: providerCatalog.DEFAULT,
      effort: null,
      source: 'default',
    };
  };

  /**
   * Picks the model one resumed provider run should use.
   *
   * Provider-global state is deliberately ignored because it must never
   * override the model explicitly selected in the composer.
   */
  const resolveResumeModel = async (
    provider: LLMProvider,
    sessionId: string | undefined,
    requestedModel?: string | null,
  ): Promise<string | undefined> => {
    void provider;
    const normalizedRequestedModel = typeof requestedModel === 'string' ? requestedModel.trim() : '';
    const normalizedSessionId = sessionId?.trim();
    if (!normalizedSessionId) {
      return normalizedRequestedModel || undefined;
    }

    const recordedModel = readRecordedSessionSelection(normalizedSessionId)?.model;
    return recordedModel || normalizedRequestedModel || undefined;
  };

  return {
    getProviderModels,
    refreshProviderModels,
    setCustomModelsOnly,
    createCustomModel,
    updateCustomModel,
    deleteCustomModel,
    setSessionModel,
    setSessionEffort,
    setSessionPermissionMode,
    recordSessionSelection,
    readSessionPermissionMode,
    hasSession,
    resolveProjectSelection,
    resolveSessionModel,
    resolveResumeModel,
  };
};

/** Shared Providers service used by routes, Commands, and provider runtimes. */
export const providerModelsService = createProviderModelsService();
