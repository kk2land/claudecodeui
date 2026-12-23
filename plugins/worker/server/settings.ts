import os from "node:os";
import path from "node:path";
import TOML from "@iarna/toml";
import { WorkerFailure } from "./shared/index.js";
import type {
  LegacyWorkerType,
  WorkerCodexConfig,
  WorkerConfig,
  WorkerDefault,
  SupportedWorkerType,
  WorkerSettings,
  WorkerSettingsRecord,
  WorkerTaskRole,
  WorkerType,
} from "./shared/index.js";
import {
  ACP_IDLE_TIMEOUT_DEFAULT_SECONDS,
  ACP_IDLE_TIMEOUT_ENV,
  ACP_IDLE_TIMEOUT_MAX_SECONDS,
} from "../shared/contracts.js";
import {
  AGY_ACP_EFFORT_LEVELS,
  AGY_EFFORT_LEVELS,
  agyEffortConflict,
} from "../shared/agy.js";
import { WORKER_TASK_ROLES } from "../shared/task-roles.js";

/** Fixed ids of the executable configs the schema-2 migration creates. */
export const INITIAL_CONFIG_IDS: Record<SupportedWorkerType, string> = {
  pi: "pi-default",
  codex: "codex-default",
  "codex-magpie": "codex-magpie-default",
  agy: "agy-default",
  geminidock: "geminidock-default",
};

/** Display names of the fixed initial configs; renaming them keeps the id unchanged. */
export const INITIAL_CONFIG_NAMES: Record<SupportedWorkerType, string> = {
  pi: "pi#1",
  codex: "codex#1",
  "codex-magpie": "codex-magpie#1",
  agy: "agy#1",
  geminidock: "geminidock#1",
};

/** Engines the schema-2 migration and legacy settings input still cover. */
export const LEGACY_WORKER_TYPES: LegacyWorkerType[] = ["pi", "codex"];
/** Every engine a stored worker/run may name, including historical DSH records. */
export const WORKER_TYPES: WorkerType[] = [
  "dsh",
  "pi",
  "codex",
  "codex-magpie",
  "agy",
  "geminidock",
];
/** Engines that may appear in a new executable config and accept starts/resumes. */
export const SUPPORTED_WORKER_TYPES: SupportedWorkerType[] = [
  "pi",
  "codex",
  "codex-magpie",
  "agy",
  "geminidock",
];
const CODEX_PROXY_BYPASS_ENV = "CODEX_PROXY_BYPASS";
const DEFAULT_CONCURRENCY = 3;

/** True when a provider id names Magpie (case-insensitive, trimmed). */
export function isMagpieProvider(value: unknown): boolean {
  return clean(value)?.toLowerCase() === "magpie";
}

function clean(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function positiveInteger(value: unknown, fallback: number): number {
  return Number.isSafeInteger(value) && (value as number) > 0
    ? (value as number)
    : fallback;
}

/** Whether a value is a valid persisted/UI ACP idle window in whole seconds. */
export function validAcpIdleTimeoutSeconds(value: unknown): value is number {
  return (
    Number.isSafeInteger(value) &&
    (value as number) >= 1 &&
    (value as number) <= ACP_IDLE_TIMEOUT_MAX_SECONDS
  );
}

/**
 * Reads the ACP idle fallback once at the service boundary. Missing, malformed, or out-of-range
 * environment values keep the five-minute default; a saved UI value overrides this later.
 */
export function acpIdleTimeoutSecondsFromEnvironment(
  environment: NodeJS.ProcessEnv,
): number {
  const raw = environment[ACP_IDLE_TIMEOUT_ENV]?.trim();
  if (!raw || !/^\d+$/.test(raw)) return ACP_IDLE_TIMEOUT_DEFAULT_SECONDS;
  const seconds = Number(raw);
  return validAcpIdleTimeoutSeconds(seconds)
    ? seconds
    : ACP_IDLE_TIMEOUT_DEFAULT_SECONDS;
}

function parseCodexConfigAssignment(
  assignment: string,
): { key: string; value: string } | null {
  const eq = assignment.indexOf("=");
  if (eq <= 0) return null;
  const key = assignment.slice(0, eq).trim();
  if (!key) return null;
  const raw = assignment.slice(eq + 1).trim();
  if (!raw) return { key, value: "" };
  try {
    const parsed = JSON.parse(raw) as unknown;
    return { key, value: typeof parsed === "string" ? parsed.trim() : raw };
  } catch {
    return { key, value: raw.replace(/^["']|["']$/g, "").trim() };
  }
}

function codexConfigOptionAt(
  args: string[],
  index: number,
): { assignment: string; consumed: 1 | 2 } | null {
  const arg = args[index]!;
  if (arg === "-c" || arg === "--config") {
    const next = args[index + 1];
    return typeof next === "string" ? { assignment: next, consumed: 2 } : null;
  }
  if (arg.startsWith("--config=")) {
    return { assignment: arg.slice("--config=".length), consumed: 1 };
  }
  if (arg.startsWith("-c=")) {
    return { assignment: arg.slice(3), consumed: 1 };
  }
  if (arg.startsWith("-c") && arg.length > 2) {
    return { assignment: arg.slice(2), consumed: 1 };
  }
  return null;
}

/** Supplies the same worker skill override to Codex exec and Magpie app-server. */
export function codexWorkerSkillConfig(
  environment: NodeJS.ProcessEnv,
  args: string[],
): string {
  const userHome = environment.HOME || environment.USERPROFILE || os.homedir();
  const skillPath = path.join(userHome, ".agents", "skills", "cloudcli-workers", "SKILL.md");
  let skillsAssignment: string | undefined;
  for (let index = 0; index < args.length;) {
    const option = codexConfigOptionAt(args, index);
    index += option?.consumed ?? 1;
    if (!option) continue;
    const key = option.assignment.split("=", 1)[0]?.trim();
    if (key === "skills.config" || key === "skills") skillsAssignment = option.assignment;
  }

  // Codex applies file settings separately, but a CLI array replaces earlier CLI arrays.
  const skills = skillsAssignment ? TOML.parse(skillsAssignment).skills : undefined;
  const entries = isRecord(skills) && Array.isArray(skills.config)
    ? skills.config as ReturnType<typeof TOML.parse>[]
    : [];
  return "skills.config=" + TOML.stringify.value([
    ...entries.filter((entry) => entry.path !== skillPath),
    { path: skillPath, enabled: false },
  ]);
}

/**
 * Splits a legacy Codex extra-args list into the canonical `modelProvider` and the remaining
 * argv entries. The provider pair is removed from the retained args so it cannot override the
 * canonical service after later edits; every other entry keeps its original order.
 */
export function extractCodexLaunch(args: string[]): {
  modelProvider: string | null;
  legacyExtraArgs: string[];
} {
  const legacyExtraArgs: string[] = [];
  let modelProvider: string | null = null;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    const configOption = codexConfigOptionAt(args, index);
    if (configOption) {
      const parsed = parseCodexConfigAssignment(configOption.assignment);
      if (parsed?.key === "model_provider") {
        modelProvider = parsed.value || null;
        index += configOption.consumed - 1;
        continue;
      }
      if (configOption.consumed === 2) {
        legacyExtraArgs.push(arg, args[index + 1]!);
        index++;
        continue;
      }
    }
    legacyExtraArgs.push(arg);
  }
  return { modelProvider, legacyExtraArgs };
}

/**
 * Removes `--model`/`-m` (separate or merged) and `-c`/`--config` overrides for `model` or
 * `model_reasoning_effort` from a normal `codex` config's legacy extra args when the config
 * explicitly belonged to Magpie, preserving every other argument in its original order.
 */
function stripMagpieCodexModelAndEffortArgs(args: string[]): string[] {
  const cleaned: string[] = [];
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    if (arg === "--model" || arg === "-m") {
      if (index + 1 < args.length) index++;
      continue;
    }
    if (arg.startsWith("--model=") || (arg.startsWith("-m") && arg.length > 2)) {
      continue;
    }
    const configOption = codexConfigOptionAt(args, index);
    if (configOption) {
      const parsed = parseCodexConfigAssignment(configOption.assignment);
      if (
        parsed &&
        (parsed.key === "model" || parsed.key === "model_reasoning_effort")
      ) {
        index += configOption.consumed - 1;
        continue;
      }
      if (configOption.consumed === 2) {
        cleaned.push(arg, args[index + 1]!);
        index++;
        continue;
      }
    }
    cleaned.push(arg);
  }
  return cleaned;
}

/**
 * Rebuilds a valid legacy argv view for the configured service. The canonical config never
 * stores the provider pair inside `legacyExtraArgs`; this projection restores it for older
 * clients without mutating canonical state.
 */
export function codexProjectionArgs(
  legacyExtraArgs: string[],
  modelProvider: string | null,
): string[] {
  const args = [...legacyExtraArgs];
  if (modelProvider) args.push("-c", "model_provider=" + modelProvider);
  return args;
}

function codexConfig(
  env: Record<string, string>,
  extraArgs: string[],
): WorkerCodexConfig {
  const extracted = extractCodexLaunch(extraArgs);
  return {
    modelProvider: extracted.modelProvider,
    env,
    legacyExtraArgs: extracted.legacyExtraArgs,
  };
}

/**
 * Cleans legacy Magpie configuration out of a normal `codex` config: removes any explicit Magpie
 * `modelProvider` (along with its `model`/`effort` defaults and Magpie-associated `--model`/`-m`
 * and `-c`/`--config` `model`/`model_reasoning_effort` extra args) and strips `CODEX_PROXY_BYPASS`
 * from `env`, while preserving config identity, non-Magpie providers and defaults, unrelated env
 * vars, and all other extra args in order.
 */
export function sanitizeNormalCodexConfig(
  config: WorkerConfig,
): { config: WorkerConfig; changed: boolean } {
  if (config.type !== "codex" || !config.codex) {
    return { config, changed: false };
  }
  const extracted = extractCodexLaunch(config.codex.legacyExtraArgs);
  const effectiveProvider = clean(config.codex.modelProvider) ?? extracted.modelProvider;
  const hadMagpie = isMagpieProvider(effectiveProvider);
  const hadBypass = Object.prototype.hasOwnProperty.call(
    config.codex.env,
    CODEX_PROXY_BYPASS_ENV,
  );
  const hadProviderArg =
    extracted.legacyExtraArgs.length !== config.codex.legacyExtraArgs.length;
  if (!hadMagpie && !hadBypass && !hadProviderArg) {
    return { config, changed: false };
  }
  const env: Record<string, string> = { ...config.codex.env };
  delete env[CODEX_PROXY_BYPASS_ENV];
  const legacyExtraArgs = hadMagpie
    ? stripMagpieCodexModelAndEffortArgs(extracted.legacyExtraArgs)
    : extracted.legacyExtraArgs;
  return {
    changed: true,
    config: {
      ...config,
      model: hadMagpie ? null : config.model,
      effort: hadMagpie ? null : config.effort,
      codex: {
        modelProvider: hadMagpie ? null : effectiveProvider,
        env,
        legacyExtraArgs,
      },
    },
  };
}

/** Applies `sanitizeNormalCodexConfig` to every normal `codex` config in a canonical record. */
export function sanitizeCodexMagpieSettings(
  record: WorkerSettingsRecord,
): { record: WorkerSettingsRecord; changed: boolean } {
  let changed = false;
  const configs = record.configs.map((config) => {
    const cleaned = sanitizeNormalCodexConfig(config);
    if (cleaned.changed) changed = true;
    return cleaned.config;
  });
  return changed ? { record: { ...record, configs }, changed: true } : { record, changed: false };
}

/**
 * Validates agy effort levels and known fixed-suffix conflicts. New ACP settings and runs accept
 * only `AGY_ACP_EFFORT_LEVELS`; historical configs keeping an unchanged legacy value and legacy
 * CLI runs opt into `allowLegacy` so `max` stays accepted there without permitting new ACP `max`.
 */
export function validateConfigEffort(
  type: SupportedWorkerType,
  model: string | null,
  effort: string | null,
  options: { allowLegacy?: boolean } = {},
): string | null {
  if (type === "agy" && effort) {
    const allowed: readonly string[] = options.allowLegacy
      ? AGY_EFFORT_LEVELS
      : AGY_ACP_EFFORT_LEVELS;
    if (!allowed.includes(effort))
      return options.allowLegacy
        ? "agy 配置的 effort 必须是 low、medium、high、xhigh 或 max"
        : effort === "max"
          ? "AGY ACP 不支持 effort=max；可用级别为 low、medium、high、xhigh"
          : "agy 配置的 effort 必须是 low、medium、high 或 xhigh";
  }
  if (type === "agy") {
    const conflict = agyEffortConflict(model, effort);
    if (conflict) return conflict;
  }
  return null;
}

/** Fresh-install settings used by WorkerStore; only Pi is configured by default. */
export function defaultSettingsRecord(): WorkerSettingsRecord {
  return {
    schemaVersion: 2,
    configs: [{
      id: INITIAL_CONFIG_IDS.pi,
      name: "pi default",
      type: "pi",
      enabled: true,
      roles: [],
      concurrency: DEFAULT_CONCURRENCY,
      hardTimeoutSeconds: 600,
      model: null,
      effort: null,
    }],
    defaultConfigId: INITIAL_CONFIG_IDS.pi,
    retentionDays: 1,
    blockedProjectIds: [],
    softReminderSeconds: 600,
    softReminderSteps: 20,
  };
}

function roleList(value: unknown, fallback: WorkerTaskRole[]): WorkerTaskRole[] {
  if (!Array.isArray(value)) return fallback;
  const roles = value.filter(
    (role): role is WorkerTaskRole =>
      typeof role === "string" &&
      WORKER_TASK_ROLES.some((item) => item.value === role),
  );
  return roles.length === value.length ? roles : fallback;
}

function defaultEntry(value: unknown): WorkerDefault {
  const entry = isRecord(value) ? value : {};
  return { model: clean(entry.model), effort: clean(entry.effort) };
}

function stringMap(value: unknown): Record<string, string> | null {
  if (!isRecord(value)) return null;
  const output: Record<string, string> = {};
  for (const [key, item] of Object.entries(value)) {
    if (typeof item !== "string") return null;
    output[key] = item;
  }
  return output;
}

function stringList(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string"))
    return null;
  return [...value];
}

/**
 * Normalizes a project blacklist: trims ids, drops blanks, and de-duplicates while keeping order.
 * Returns null for a malformed value so callers can distinguish it from a valid empty list.
 */
export function normalizeBlockedProjectIds(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const ids: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") return null;
    const id = item.trim();
    if (id && !ids.includes(id)) ids.push(id);
  }
  return ids;
}

/** Normalizes the line format and leaves configuration keys and values to Codex. */
export function normalizeCodexMagpieExtraArgs(value: unknown): string {
  if (typeof value !== "string")
    throw new WorkerFailure("INVALID_SETTINGS", "codexMagpieExtraArgs 必须是字符串");
  const lines = value.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (lines.some((line) => line.indexOf("=") <= 0))
    throw new WorkerFailure("INVALID_SETTINGS", "codexMagpieExtraArgs 每行必须是 key=value 格式");
  return lines.join("\n");
}

/**
 * One-time mapping of the pre-schema-2 settings row. Missing maps and individual entries keep
 * their historical defaults; explicit empty Codex env/args stay empty. The result is canonical
 * and never re-creates a config that a later canonical update deletes.
 */
export function migrateLegacySettings(
  stored: Record<string, unknown>,
): WorkerSettingsRecord {
  const concurrency = isRecord(stored.concurrency) ? stored.concurrency : {};
  const enabled = isRecord(stored.enabled) ? stored.enabled : {};
  const roles = isRecord(stored.roles) ? stored.roles : {};
  const defaults = isRecord(stored.defaults) ? stored.defaults : {};
  const legacyCodex = isRecord(stored.codex) ? stored.codex : {};
  const rawCodexArgs = stringList(legacyCodex.extraArgs);
  // Pre-upgrade schema-1 defaulted missing or invalid `codex.extraArgs` to Magpie; an explicit
  // empty `[]` meant no provider override and therefore keeps its configured model/effort.
  const implicitLegacyMagpie = rawCodexArgs === null;
  const codexEnv = stringMap(legacyCodex.env) ?? {};
  const codexArgs = rawCodexArgs ?? [];

  const configs = LEGACY_WORKER_TYPES.map((type): WorkerConfig => {
    const config: WorkerConfig = {
      id: INITIAL_CONFIG_IDS[type],
      name: INITIAL_CONFIG_NAMES[type],
      type,
      enabled:
        typeof enabled[type] === "boolean" ? (enabled[type] as boolean) : true,
      roles: roleList(roles[type], []),
      concurrency: positiveInteger(concurrency[type], DEFAULT_CONCURRENCY),
      hardTimeoutSeconds: positiveInteger(stored.hardTimeoutSeconds, 600),
      model: defaultEntry(defaults[type]).model,
      effort: defaultEntry(defaults[type]).effort,
    };
    if (type === "codex") {
      config.codex = codexConfig({ ...codexEnv }, [...codexArgs]);
      if (implicitLegacyMagpie) {
        config.model = null;
        config.effort = null;
      }
      return sanitizeNormalCodexConfig(config).config;
    }
    return config;
  });

  const requested = SUPPORTED_WORKER_TYPES.includes(
    stored.defaultWorkerType as SupportedWorkerType,
  )
    ? (stored.defaultWorkerType as SupportedWorkerType)
    : null;
  // A stored DSH (or unknown) default, or an all-disabled map, falls back to the first enabled
  // supported config; when none is enabled the usable Pi default is restored.
  let chosen =
    (requested
      ? configs.find((config) => config.type === requested && config.enabled)
      : undefined) ?? configs.find((config) => config.enabled);
  if (!chosen) {
    const pi = configs.find((config) => config.type === "pi")!;
    pi.enabled = true;
    chosen = pi;
  }

  return {
    schemaVersion: 2,
    configs,
    defaultConfigId: chosen.id,
    retentionDays: positiveInteger(stored.retentionDays, 1),
    blockedProjectIds: normalizeBlockedProjectIds(stored.blockedProjectIds) ?? [],
    softReminderSeconds: positiveInteger(stored.softReminderSeconds, 600),
    softReminderSteps: positiveInteger(stored.softReminderSteps, 20),
  };
}

export function isCanonicalSettings(value: unknown): boolean {
  return (
    isRecord(value) &&
    value.schemaVersion === 2 &&
    Array.isArray(value.configs)
  );
}

/**
 * Repairs a canonical record read from storage. DSH configs are dropped because the engine is no
 * longer executable; a default that no longer names an enabled supported config falls back to the
 * first enabled supported config, and when none is enabled a usable Pi default is restored.
 * This is an in-memory projection only: hidden DSH rows are never migrated or persisted by reads.
 */
export function normalizeSettingsRecord(record: WorkerSettingsRecord): WorkerSettingsRecord {
  let configs = record.configs.filter((config) =>
    SUPPORTED_WORKER_TYPES.includes(config.type),
  );
  let chosen = configs.find(
    (config) => config.id === record.defaultConfigId && config.enabled,
  ) ?? configs.find((config) => config.enabled);
  if (!chosen) {
    // Restore the fixed Pi default rather than enabling an arbitrary custom Pi config.
    const existing = configs.find(
      (config) => config.id === INITIAL_CONFIG_IDS.pi && config.type === "pi",
    );
    const pi: WorkerConfig = existing
      ? { ...existing, enabled: true }
      : defaultPiConfig();
    configs = existing
      ? configs.map((config) => (config.id === pi.id ? pi : config))
      : [pi, ...configs];
    chosen = pi;
  }
  const next: WorkerSettingsRecord = {
    ...record,
    configs,
    defaultConfigId: chosen.id,
    blockedProjectIds: record.blockedProjectIds ?? [],
  };
  return next;
}

function defaultPiConfig(): WorkerConfig {
  return {
    id: INITIAL_CONFIG_IDS.pi,
    name: INITIAL_CONFIG_NAMES.pi,
    type: "pi",
    enabled: true,
    roles: [],
    concurrency: DEFAULT_CONCURRENCY,
    hardTimeoutSeconds: 600,
    model: null,
    effort: null,
  };
}

function configForType(
  configs: WorkerConfig[],
  defaultConfigId: string,
  type: WorkerType,
): WorkerConfig | null {
  const preferred = configs.find(
    (config) => config.type === type && config.id === defaultConfigId,
  );
  return preferred ?? configs.find((config) => config.type === type) ?? null;
}

/**
 * Derives the read-only per-engine compatibility maps and Codex launch view. These values are
 * never persisted; the canonical `configs` list remains the only source of truth.
 */
export function projectSettings(
  record: WorkerSettingsRecord,
  acpIdleFallbackSeconds: number = ACP_IDLE_TIMEOUT_DEFAULT_SECONDS,
  options: { geminidockEnabled?: boolean } = {},
): WorkerSettings {
  const geminidockEnabled = options.geminidockEnabled === true;
  let configs = geminidockEnabled
    ? record.configs
    : record.configs.filter((config) => config.type !== "geminidock");
  let defaultConfig = geminidockEnabled
    ? configs.find((config) => config.id === record.defaultConfigId) ?? configs[0]
    : configs.find(
        (config) => config.id === record.defaultConfigId && config.enabled,
      ) ?? configs.find((config) => config.enabled);
  if (!defaultConfig) {
    // A stored record may contain only hidden GeminiDock configs while the capability is off.
    // Project the fixed Pi default without touching the saved record or its default.
    const existing = configs.find(
      (config) => config.id === INITIAL_CONFIG_IDS.pi && config.type === "pi",
    );
    const pi: WorkerConfig = existing
      ? { ...existing, enabled: true }
      : defaultPiConfig();
    configs = existing
      ? configs.map((config) => (config.id === pi.id ? pi : config))
      : [pi, ...configs];
    defaultConfig = pi;
  }
  const defaultConfigId = geminidockEnabled
    ? record.defaultConfigId
    : defaultConfig.id;
  const concurrency = {} as Record<WorkerType, number>;
  const enabled = {} as Record<WorkerType, boolean>;
  const roles = {} as Record<WorkerType, WorkerTaskRole[]>;
  const defaults = {} as Record<WorkerType, WorkerDefault>;
  for (const type of WORKER_TYPES) {
    const config = configForType(configs, defaultConfigId, type);
    concurrency[type] = config?.concurrency ?? 1;
    enabled[type] = config?.enabled ?? false;
    roles[type] = config ? [...config.roles] : [];
    defaults[type] = {
      model: config?.model ?? null,
      effort: config?.effort ?? null,
    };
  }
  const codexConfig = configForType(configs, defaultConfigId, "codex");
  return {
    schemaVersion: 2,
    configs,
    defaultConfigId,
    defaultWorkerType: defaultConfig.type,
    geminidockEnabled,
    blockedProjectIds: [...(record.blockedProjectIds ?? [])],
    concurrency,
    enabled,
    roles,
    defaults,
    codex: codexConfig?.codex
      ? {
          env: { ...codexConfig.codex.env },
          extraArgs: codexProjectionArgs(
            codexConfig.codex.legacyExtraArgs,
            codexConfig.codex.modelProvider,
          ),
        }
      : { env: {}, extraArgs: [] },
    retentionDays: record.retentionDays,
    acpIdleTimeoutSeconds:
      record.acpIdleTimeoutSeconds ?? acpIdleFallbackSeconds,
    codexMagpieExtraArgs:
      typeof record.codexMagpieExtraArgs === "string"
        ? record.codexMagpieExtraArgs
        : "",
    softReminderSeconds: record.softReminderSeconds,
    softReminderSteps: record.softReminderSteps,
    hardTimeoutSeconds: defaultConfig.hardTimeoutSeconds,
  };
}

/** Finds a canonical config by the id recorded on a worker. */
export function configById(
  settings: WorkerSettings,
  configId: string,
): WorkerConfig | null {
  return settings.configs.find((config) => config.id === configId) ?? null;
}
