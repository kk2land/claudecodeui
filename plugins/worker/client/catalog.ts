import type {
  AgyModelCatalog,
  CodexModelsDirectory,
  CodexServiceModelCatalog,
  PiModelCatalog,
  WorkerModelCatalog,
  WorkerModelOption,
  SupportedWorkerType,
} from "../shared/contracts.js";
import { agyIsClaudeModel, agyIsGeminiModel } from "../shared/agy.js";
import type { AgyQuotaGroupKind } from "../shared/agy.js";
import type { WorkerHost } from "./api.js";

/**
 * Model/effort select rows and the pure option builders used by the Worker config editor.
 * `value: ""` always means "runner default" and is persisted as `null`, never as a string.
 */
export type SelectOption = { value: string; label: string };

/** One model row plus the effort levels the catalog reports for that model. */
export type ModelSelectOption = SelectOption & { effort: string[] };

/** The fixed Codex inference service behind the Codex Magpie engine. */
export const CODEX_MAGPIE_PROVIDER = "magpie";

/**
 * A Codex service model catalog stays valid for one minute. Expiry is checked lazily when the
 * model select is opened or reused; nothing polls in the background.
 */
export const CODEX_PROVIDER_MODELS_TTL_MS = 60_000;

/** True while a fetched catalog may still be shown without another gateway request. */
export function providerCatalogFresh(
  fetchedAt: number | undefined,
  now: number,
): boolean {
  return fetchedAt !== undefined && now - fetchedAt < CODEX_PROVIDER_MODELS_TTL_MS;
}

export const DEFAULT_MODEL_LABEL = "使用默认值";
export const DEFAULT_EFFORT_LABEL = "默认（沿用执行器）";
/** AGY's own model directory is optional, so its empty row states the runner fallback explicitly. */
export const AGY_DEFAULT_MODEL_LABEL = "默认（沿用执行器）";
export const SAVED_SUFFIX = "（当前已保存）";

/**
 * Reads the optional host Codex model catalog. A missing capability rejects so the editor shows a
 * local, retryable error instead of pretending the catalog is empty.
 */
export async function readHostModels(
  host: WorkerHost,
): Promise<WorkerModelCatalog> {
  if (!host.models) throw new Error("宿主未提供 Codex 模型目录");
  return host.models("codex");
}

/** Reads the Codex inference-service directory; never carries provider credentials. */
export async function readCodexProviders(
  host: WorkerHost,
): Promise<CodexModelsDirectory> {
  if (!host.codexModelProviders)
    throw new Error("宿主未提供 Codex 模型服务目录");
  return host.codexModelProviders();
}

/**
 * One successful service catalog read plus the instant the host actually fetched it. A host
 * that reuses its own cached gateway listing reports the original success time so the editor's
 * TTL does not restart on every settings reopen; older hosts omit it and the caller counts
 * from now.
 */
export type CodexProviderCatalogRead = {
  catalog: CodexServiceModelCatalog;
  fetchedAt?: number;
};

/** Reads the models of one Codex inference service. */
export async function readCodexProviderModels(
  host: WorkerHost,
  modelProvider: string,
  source?: "gateway",
): Promise<CodexProviderCatalogRead> {
  if (!host.codexModelProviderModels)
    throw new Error("宿主未提供 Codex 模型服务模型目录");
  const response = await host.codexModelProviderModels(modelProvider, source);
  // `fetchedAt` is an optional host addition; keep it out of the catalog value itself.
  const { fetchedAt, ...catalog } = response as CodexServiceModelCatalog & {
    fetchedAt?: unknown;
  };
  return {
    catalog,
    fetchedAt:
      typeof fetchedAt === "number" && Number.isFinite(fetchedAt)
        ? fetchedAt
        : undefined,
  };
}

function effortValues(option: WorkerModelOption | undefined): string[] {
  return option?.effort?.values.map((value) => value.value) ?? [];
}

/** Keeps an out-of-catalog stored model selectable so a load or plain save never drops it. */
function withSavedModel(
  options: ModelSelectOption[],
  model: string | null,
  effort: string | null,
): ModelSelectOption[] {
  if (!model || options.some((option) => option.value === model)) return options;
  return [
    ...options,
    { value: model, label: model + SAVED_SUFFIX, effort: effort ? [effort] : [] },
  ];
}

/**
 * Codex model rows. The candidates are always `models`, the ids the configured inference
 * service (`modelProvider`, or the directory's `defaultProvider` when the config keeps Codex's
 * default service) accepts; `items` only supplies metadata for those same ids, and the host
 * `models('codex')` catalog supplements older responses that carry no items. Hidden native
 * rows stay out because they are absent from `models`; while the directory or its models are
 * unavailable `providerModels` is null and only the null default (unless `fixedProvider`) plus
 * any already stored model/effort stay selectable.
 */
export function codexModelOptions(
  metadata: WorkerModelCatalog | null,
  providerModels: string[] | CodexServiceModelCatalog | null,
  model: string | null,
  effort: string | null,
  fixedProvider = false,
): ModelSelectOption[] {
  const ids = Array.isArray(providerModels)
    ? providerModels
    : providerModels?.models ?? [];
  const items = Array.isArray(providerModels) ? [] : providerModels?.items ?? [];
  const options: ModelSelectOption[] = ids.map((id) => {
    // `items` is matched by the exact submitted id, never by position. Service lists may
    // namespace ids (for example `openai/gpt-6-astra`) while the host catalog keys the same
    // model without that prefix; only labels/effort are borrowed, never the value.
    const item = items.find((candidate) => candidate.value === id);
    // A fixed service (Codex Magpie) trusts only its own gateway items: host codex metadata
    // must not lend a label or effort to a same-named model from another service.
    const known = fixedProvider
      ? undefined
      : (metadata?.OPTIONS.find((option) => option.value === id) ??
        metadata?.OPTIONS.find(
          (option) => option.value === id.slice(id.lastIndexOf("/") + 1),
        ));
    return {
      value: id,
      label: item?.label ?? known?.label ?? id,
      effort: item?.effort?.values.length
        ? effortValues(item)
        : fixedProvider
          ? []
          : effortValues(known),
    };
  });
  return withSavedModel(
    fixedProvider
      ? options
      : [{ value: "", label: DEFAULT_MODEL_LABEL, effort: [] }, ...options],
    model,
    effort,
  );
}

/**
 * Codex Magpie has no runner-default row: an unset selection resolves to the first gateway model
 * and that model's first effort level, and both the select and the save payload use this same
 * result. Only unset values fall back; explicit selections (including saved values the current
 * catalog no longer reports) stay exactly as stored. Without a catalog, a model, or any effort
 * level, the existing values are left untouched.
 */
export function resolveMagpieSelection(
  models: ModelSelectOption[],
  model: string | null,
  effort: string | null,
): { model: string | null; effort: string | null } {
  const resolvedModel = model ?? models[0]?.value ?? null;
  const resolvedEffort =
    effort ??
    models.find((option) => option.value === resolvedModel)?.effort[0] ??
    null;
  return { model: resolvedModel, effort: resolvedEffort };
}

/**
 * Pi model rows. The persisted value is `provider/id` so equally named models from different
 * providers stay distinct; reasoning levels come from the endpoint, and a model that reports no
 * reasoning support only offers the default (plus `off` when the endpoint lists it).
 */
export function piModelOptions(
  catalog: PiModelCatalog | null,
  model: string | null,
  effort: string | null,
): ModelSelectOption[] {
  const levels = catalog?.thinkingLevels ?? [];
  const options: ModelSelectOption[] = [
    // Pi may apply effort to its configured default model, so the default row carries the
    // endpoint's thinking levels.
    { value: "", label: DEFAULT_MODEL_LABEL, effort: levels },
    ...(catalog?.models ?? []).map((option) => {
      const value = option.provider + "/" + option.id;
      return {
        value,
        label: value,
        effort: option.reasoning ? levels : levels.filter((level) => level === "off"),
      };
    }),
  ];
  return withSavedModel(options, model, effort);
}

/** Empty row for the optional second model: an unset fallback keeps the single-model config. */
export const AGY_NO_FALLBACK_LABEL = "不设置（只用 Gemini 额度）";

/**
 * Antigravity rows from the real `agy models` directory, limited to one model family. The
 * persisted value is the native CLI id and the label is the CLI's display name. Each model
 * carries its own effort, so no row exposes a selectable reasoning level; a saved id missing from
 * the directory stays selectable, as does the empty row that follows the runner's own default.
 *
 * The preferred row is the Gemini family and the fallback row is the Claude family, so neither
 * row can offer a model from the other pool: GPT models share the Claude/GPT quota pool but are
 * not offered as a second model, and Qwen or the runner default belong to the Gemini pool without
 * being Gemini models.
 */
export function agyModelOptions(
  catalog: AgyModelCatalog | null,
  model: string | null,
  pool: AgyQuotaGroupKind = "gemini",
  emptyLabel: string = AGY_DEFAULT_MODEL_LABEL,
): ModelSelectOption[] {
  const options: ModelSelectOption[] = [
    { value: "", label: emptyLabel, effort: [] },
    ...(catalog?.models ?? [])
      .filter((option) =>
        pool === "claude-gpt"
          ? agyIsClaudeModel(option.id)
          : agyIsGeminiModel(option.id),
      )
      .map((option) => ({
        value: option.id,
        label: option.label,
        effort: [],
      })),
  ];
  if (model && !options.some((option) => option.value === model))
    options.push({
      value: model,
      label: model + SAVED_SUFFIX,
      effort: [],
    });
  return options;
}

/** Rows for the optional Claude model that keeps an AGY config usable when Gemini is spent. */
export function agyFallbackModelOptions(
  catalog: AgyModelCatalog | null,
  model: string | null,
): ModelSelectOption[] {
  return agyModelOptions(catalog, model, "claude-gpt", AGY_NO_FALLBACK_LABEL);
}

/** Model rows for a draft config, including saved values missing from its catalog. */
export function modelOptionsFor(
  config: {
    type: SupportedWorkerType;
    model: string | null;
    effort: string | null;
  },
  catalogs: {
    agy: AgyModelCatalog | null;
    codex: WorkerModelCatalog | null;
    codexProviderModels: string[] | CodexServiceModelCatalog | null;
    pi: PiModelCatalog | null;
  },
): ModelSelectOption[] {
  if (config.type === "pi")
    return piModelOptions(catalogs.pi, config.model, config.effort);
  if (config.type === "agy")
    return agyModelOptions(catalogs.agy, config.model);
  // GeminiDock accepts a free-form CLI model name and has no catalog.
  if (config.type === "geminidock") return [];
  return codexModelOptions(
    catalogs.codex,
    catalogs.codexProviderModels,
    config.model,
    config.effort,
    config.type === "codex-magpie",
  );
}

/**
 * Effort rows for the selected model; an unsupported stored effort stays selectable. The empty
 * runner-default row follows the model list, so Codex Magpie never offers it.
 */
export function effortOptionsFor(
  models: ModelSelectOption[],
  model: string | null,
  effort: string | null,
): SelectOption[] {
  const selected = models.find((option) => option.value === (model ?? ""));
  const levels = selected?.effort ?? [];
  const hasDefault = models.some((option) => option.value === "");
  const options: SelectOption[] = [
    ...(hasDefault ? [{ value: "", label: DEFAULT_EFFORT_LABEL }] : []),
    ...levels.map((level) => ({ value: level, label: level })),
  ];
  if (effort && !levels.includes(effort))
    options.push({ value: effort, label: effort + SAVED_SUFFIX });
  return options;
}
