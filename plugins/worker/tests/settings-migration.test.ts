import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import { WorkerStore } from "../server/store.js";
import { migrateLegacySettings } from "../server/settings.js";
import type { WorkerRecord, WorkerRun } from "../shared/contracts.js";
import { temporaryRoot } from "./helpers.js";

function run(workerId: string, id: string, overrides: Partial<WorkerRun> = {}): WorkerRun {
  return {
    id,
    workerId,
    requestId: id,
    status: "completed",
    startedAt: new Date().toISOString(),
    finishedAt: new Date().toISOString(),
    model: null,
    provider: null,
    effort: null,
    timeoutSeconds: null,
    home: "/tmp/home",
    sessionsRoot: "/tmp/sessions",
    nativeSessionId: "native-" + id,
    nativeSessionFile: null,
    exitCode: 0,
    finalText: "done",
    error: null,
    usage: null,
    progress: {
      steps: null,
      phase: "completed",
      currentTool: null,
      lastEventAt: null,
      softReminderSentAt: null,
      hardTimeoutAt: null,
    },
    ...overrides,
  };
}

function worker(
  id: string,
  type: WorkerRecord["type"],
  overrides: Partial<WorkerRecord> = {},
): WorkerRecord {
  return {
    id,
    type,
    configId: undefined as unknown as string,
    configName: undefined as unknown as string,
    taskName: id,
    ownerId: "owner-1",
    parentSessionId: "parent-1",
    projectId: "project-1",
    projectPath: "/tmp/project",
    writePaths: [],
    workspace: { mode: "existing", path: "/tmp/project" },
    cwd: "/tmp/project",
    createdAt: new Date().toISOString(),
    latestRun: null,
    ...overrides,
  };
}

function writeSpec(
  data: string,
  workerId: string,
  runId: string,
  argv: string[],
): void {
  const directory = path.join(data, "logs", workerId, runId);
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, "spec.json"), JSON.stringify({ argv }));
}

function rawSettings(data: string): Record<string, unknown> {
  const database = new Database(path.join(data, "worker.db"), { readonly: true });
  try {
    const row = database.prepare("SELECT body FROM settings WHERE id=1").get() as {
      body: string;
    };
    return JSON.parse(row.body) as Record<string, unknown>;
  } finally {
    database.close();
  }
}

test("legacy settings migrate once into fixed initial configs and canonical storage", (t) => {
  const root = temporaryRoot("worker-settings-migration-");
  const data = path.join(root, "data");
  const store = new WorkerStore(data);
  t.after(() => store.close());
  store.saveSettings({
    concurrency: { pi: 4 },
    defaultWorkerType: "codex",
    enabled: { dsh: false, pi: true, codex: true },
    roles: { pi: [], codex: ["code_review"] },
    defaults: { pi: { model: "provider/pi-legacy", effort: "medium" },
      codex: { model: "gpt6-astra", effort: "max" },
    },
    codex: {
      env: { CODEX_PROXY_BYPASS: "0", CUSTOM: "value" },
      extraArgs: ["-c", "model_provider=magpie", "--search"],
    },
    retentionDays: 7,
    softReminderSeconds: 42,
    softReminderSteps: 7,
    hardTimeoutSeconds: 90,
  });

  const settings = store.settings();
  assert.deepEqual(settings.configs.map((config) => config.id), [
    "pi-default",
    "codex-default",
  ]);
  assert.equal(settings.defaultConfigId, "codex-default");
  assert.equal(settings.defaultWorkerType, "codex");
  assert.deepEqual(settings.concurrency, {
    dsh: 1,
    pi: 4,
    codex: 3,
    "codex-magpie": 1,
    agy: 1,
    geminidock: 1,
  });
  assert.deepEqual(settings.enabled, {
    dsh: false,
    pi: true,
    codex: true,
    "codex-magpie": false,
    agy: false,
    geminidock: false,
  });
  assert.deepEqual(settings.roles, {
    dsh: [],
    pi: [],
    codex: ["code_review"],
    "codex-magpie": [],
    agy: [],
    geminidock: [],
  });
  assert.deepEqual(settings.defaults, {
    dsh: { model: null, effort: null },
    pi: { model: "provider/pi-legacy", effort: "medium" },
    // Explicit Magpie in schema-1 clears its model/effort alongside modelProvider.
    codex: { model: null, effort: null },
    "codex-magpie": { model: null, effort: null },
    agy: { model: null, effort: null },
    geminidock: { model: null, effort: null },
  });
  const codex = settings.configs.find((config) => config.id === "codex-default")!;
  assert.deepEqual(codex.codex, {
    modelProvider: null,
    env: { CUSTOM: "value" },
    legacyExtraArgs: ["--search"],
  });
  assert.deepEqual(settings.codex, {
    env: { CUSTOM: "value" },
    extraArgs: ["--search"],
  });
  assert.equal(settings.retentionDays, 7);
  assert.equal(settings.softReminderSeconds, 42);
  assert.equal(settings.softReminderSteps, 7);
  assert.equal(settings.hardTimeoutSeconds, 90);
  assert.deepEqual(settings.configs.map((config) => config.hardTimeoutSeconds), [90, 90]);

  const persisted = rawSettings(data);
  assert.equal(persisted.schemaVersion, 2);
  assert.deepEqual(Object.keys(persisted).sort(), [
    "blockedProjectIds",
    "configs",
    "defaultConfigId",
    "retentionDays",
    "schemaVersion",
    "softReminderSeconds",
    "softReminderSteps",
  ]);
  assert.equal("codex" in persisted, false);
  assert.equal("concurrency" in persisted, false);

  // A later read keeps a deleted config deleted instead of recreating the fixed initial one.
  store.saveSettings({
    ...(persisted as Record<string, unknown>),
    configs: (persisted.configs as unknown[]).filter(
      (config) =>
        (config as { id?: string }).id !== "pi-default",
    ),
    defaultConfigId: "codex-default",
  });
  assert.deepEqual(
    store.settings().configs.map((config) => config.id),
    ["codex-default"],
  );
});

for (const legacyTimeout of [undefined, null, 90]) {
  test(`canonical settings migrate global timeout ${legacyTimeout} into each config once`, (t) => {
    const root = temporaryRoot("worker-config-timeout-migration-");
    const data = path.join(root, "data");
    const store = new WorkerStore(data);
    t.after(() => store.close());
    store.settings();
    const initial = rawSettings(data);
    store.saveSettings({
      ...initial,
      hardTimeoutSeconds: legacyTimeout,
      configs: [
        { ...(initial.configs as object[])[0], hardTimeoutSeconds: undefined },
        { ...(initial.configs as object[])[0], id: "custom", hardTimeoutSeconds: 600 },
        { ...(initial.configs as object[])[0], id: "unlimited", hardTimeoutSeconds: null },
      ],
    });
    const settings = store.settings();
    assert.deepEqual(
      settings.configs.map((config) => config.hardTimeoutSeconds),
      [legacyTimeout ?? 600, 600, null],
    );
    const persisted = rawSettings(data);
    assert.equal("hardTimeoutSeconds" in persisted, false);
    const reopened = new WorkerStore(data);
    t.after(() => reopened.close());
    assert.deepEqual(reopened.settings(), settings);
    assert.deepEqual(rawSettings(data), persisted);
  });
}

test("migration preserves explicit empty Codex env/args", (t) => {
  const root = temporaryRoot("worker-settings-migration-empty-");
  const data = path.join(root, "data");
  const store = new WorkerStore(data);
  t.after(() => store.close());
  store.saveSettings({
    concurrency: { pi: 3 },
    codex: { env: {}, extraArgs: [] },
  });
  const settings = store.settings();
  assert.deepEqual(settings.codex, { env: {}, extraArgs: [] });
  assert.equal(
    settings.configs.find((config) => config.id === "codex-default")?.codex
      ?.modelProvider,
    null,
  );
});

test("migration backfills worker config identity and run selection from spec argv", (t) => {
  const root = temporaryRoot("worker-settings-history-");
  const data = path.join(root, "data");
  const store = new WorkerStore(data);
  t.after(() => store.close());
  store.saveSettings({
    concurrency: { pi: 3 },
    defaultWorkerType: "dsh",
  });
  const legacyWorker = worker("worker-legacy", "codex");
  const legacyRun = run("worker-legacy", "run-legacy");
  store.createWorker(legacyWorker, legacyRun, "owner-1", "request-legacy", "start", "fp");
  writeSpec(data, "worker-legacy", "run-legacy", [
    "codex",
    "exec",
    "--json",
    "--model",
    "argv-model",
    "-c",
    "model_provider=magpie",
    "-c",
    'model_reasoning_effort="high"',
    "-",
  ]);

  const explicitWorker = worker("worker-explicit", "codex");
  const explicitRun = run("worker-explicit", "run-explicit", {
    model: "explicit-model",
    provider: "explicit-provider",
    effort: "low",
  });
  store.createWorker(explicitWorker, explicitRun, "owner-1", "request-explicit", "start", "fp");
  writeSpec(data, "worker-explicit", "run-explicit", [
    "codex",
    "exec",
    "-c",
    "model_provider=argv-provider",
    "--model",
    "argv-model",
  ]);

  const noEvidenceWorker = worker("worker-no-spec", "dsh");
  store.createWorker(
    noEvidenceWorker,
    run("worker-no-spec", "run-no-spec"),
    "owner-1",
    "request-no-spec",
    "start",
    "fp",
  );

  // DSH selection lives in the model patch file, never in argv; unrelated argv text must not
  // be misread as a Codex/Pi selection.
  const dshWorker = worker("worker-dsh-spec", "dsh");
  store.createWorker(
    dshWorker,
    run("worker-dsh-spec", "run-dsh-spec"),
    "owner-1",
    "request-dsh-spec",
    "start",
    "fp",
  );
  writeSpec(data, "worker-dsh-spec", "run-dsh-spec", [
    "dsh",
    "--profile",
    "headless",
    "--patch",
    "/tmp/model.patch.yml",
    "--json",
    "-",
  ]);

  const settings = store.settings();
  assert.equal(store.worker("worker-legacy")?.configId, "codex-default");
  assert.equal(store.worker("worker-legacy")?.configName, "codex#1");
  const migrated = store.run("run-legacy")!;
  assert.equal(migrated.model, "argv-model");
  assert.equal(migrated.provider, "magpie");
  assert.equal(migrated.effort, "high");

  const explicit = store.run("run-explicit")!;
  assert.equal(explicit.model, "explicit-model");
  assert.equal(explicit.provider, "explicit-provider");
  assert.equal(explicit.effort, "low");

  const noEvidence = store.run("run-no-spec")!;
  assert.equal(noEvidence.model, null);
  assert.equal(noEvidence.provider, null);
  assert.equal(noEvidence.effort, null);
  const dshSpec = store.run("run-dsh-spec")!;
  assert.equal(dshSpec.model, null);
  assert.equal(dshSpec.provider, null);
  assert.equal(dshSpec.effort, null);
  // DSH rows are never backfilled or rewritten; their config identity stays as stored.
  assert.equal(store.worker("worker-no-spec")?.configId, undefined);
  assert.equal(store.worker("worker-no-spec")?.type, "dsh");
  assert.equal(store.worker("worker-dsh-spec")?.configId, undefined);
  assert.equal(settings.configs.length, 2);
});

test("a store without a settings row persists defaults and backfills legacy workers", (t) => {
  const root = temporaryRoot("worker-settings-backfill-");
  const data = path.join(root, "data");
  const store = new WorkerStore(data);
  t.after(() => store.close());
  store.createWorker(
    worker("worker-defaults", "dsh"),
    run("worker-defaults", "run-defaults"),
    "owner-1",
    "request-defaults",
    "start",
    "fp",
  );
  const settings = store.settings();
  assert.equal(settings.defaultConfigId, "pi-default");
  assert.equal(settings.defaultWorkerType, "pi");
  assert.deepEqual(settings.configs, [{
    id: "pi-default",
    name: "pi default",
    type: "pi",
    enabled: true,
    roles: [],
    concurrency: 3,
    hardTimeoutSeconds: 600,
    model: null,
    effort: null,
  }]);
  assert.deepEqual(settings.enabled, {
    dsh: false,
    pi: true,
    codex: false,
    "codex-magpie": false,
    agy: false,
    geminidock: false,
  });
  assert.deepEqual(settings.codex, { env: {}, extraArgs: [] });
  assert.equal(store.worker("worker-defaults")?.configId, undefined);
  assert.equal(store.worker("worker-defaults")?.type, "dsh");
  assert.equal(
    rawSettings(data).schemaVersion,
    2,
    "canonical defaults are persisted once so later reads stay canonical",
  );
  const reopened = new WorkerStore(data);
  t.after(() => reopened.close());
  assert.deepEqual(reopened.settings(), settings);
});

test("schema-1 migration clears implicit-Magpie model/effort while keeping explicit empty args and non-Magpie provider selections", (t) => {
  const root = temporaryRoot("worker-settings-migration-codex-clean-");
  const omittedData = path.join(root, "omitted");
  const omittedStore = new WorkerStore(omittedData);
  t.after(() => omittedStore.close());
  // Omitted `codex` / `codex.extraArgs` previously injected `-c model_provider=magpie` implicitly,
  // so its stored model/effort belonged to Magpie and must be cleared on migration.
  omittedStore.saveSettings({
    concurrency: { pi: 2, codex: 2 },
    defaultWorkerType: "codex",
    defaults: {
      pi: { model: "provider/pi-keep", effort: "low" },
      codex: { model: "gpt6-astra", effort: "high" },
    },
  });
  const omittedSettings = omittedStore.settings();
  assert.deepEqual(
    omittedSettings.configs.map((config) => config.id),
    ["pi-default", "codex-default"],
    "migration never auto-adds a codex-magpie config",
  );
  const omittedCodex = omittedSettings.configs.find((config) => config.id === "codex-default")!;
  assert.equal(omittedCodex.model, null);
  assert.equal(omittedCodex.effort, null);
  assert.deepEqual(omittedCodex.codex, {
    modelProvider: null,
    env: {},
    legacyExtraArgs: [],
  });
  assert.deepEqual(omittedSettings.codex, { env: {}, extraArgs: [] });
  assert.equal(
    omittedSettings.configs.find((config) => config.id === "pi-default")?.model,
    "provider/pi-keep",
  );

  // Invalid `codex.extraArgs` also fell back to the implicit Magpie default in schema-1.
  const invalidArgsData = path.join(root, "invalid-args");
  const invalidArgsStore = new WorkerStore(invalidArgsData);
  t.after(() => invalidArgsStore.close());
  invalidArgsStore.saveSettings({
    concurrency: { pi: 2, codex: 2 },
    defaults: {
      pi: { model: null, effort: null },
      codex: { model: "gpt6-astra", effort: "max" },
    },
    codex: {
      env: { CODEX_PROXY_BYPASS: "1", KEEP_ENV: "ok" },
      extraArgs: "not-an-array",
    },
  });
  const invalidArgsCodex = invalidArgsStore.settings().configs.find(
    (config) => config.id === "codex-default",
  )!;
  assert.equal(invalidArgsCodex.model, null);
  assert.equal(invalidArgsCodex.effort, null);
  assert.deepEqual(invalidArgsCodex.codex, {
    modelProvider: null,
    env: { KEEP_ENV: "ok" },
    legacyExtraArgs: [],
  });

  // Explicit empty `extraArgs: []` was valid and meant no provider override, so model/effort stay.
  const explicitEmptyData = path.join(root, "explicit-empty");
  const explicitEmptyStore = new WorkerStore(explicitEmptyData);
  t.after(() => explicitEmptyStore.close());
  explicitEmptyStore.saveSettings({
    concurrency: { pi: 2, codex: 2 },
    defaults: {
      pi: { model: null, effort: null },
      codex: { model: "o3", effort: "medium" },
    },
    codex: {
      env: { CODEX_PROXY_BYPASS: "1", KEEP_EMPTY: "yes" },
      extraArgs: [],
    },
  });
  const explicitEmptyCodex = explicitEmptyStore.settings().configs.find(
    (config) => config.id === "codex-default",
  )!;
  assert.equal(explicitEmptyCodex.model, "o3");
  assert.equal(explicitEmptyCodex.effort, "medium");
  assert.deepEqual(explicitEmptyCodex.codex, {
    modelProvider: null,
    env: { KEEP_EMPTY: "yes" },
    legacyExtraArgs: [],
  });

  const customData = path.join(root, "custom");
  const customStore = new WorkerStore(customData);
  t.after(() => customStore.close());
  customStore.saveSettings({
    concurrency: { pi: 2, codex: 2 },
    defaults: {
      pi: { model: null, effort: null },
      codex: { model: "o3", effort: "high" },
    },
    codex: {
      env: { CODEX_PROXY_BYPASS: "1", OPENAI_ORG: "org-1" },
      extraArgs: ["-c", "model_provider=openai", "--search"],
    },
  });
  const customCodex = customStore.settings().configs.find(
    (config) => config.id === "codex-default",
  )!;
  assert.equal(customCodex.model, "o3");
  assert.equal(customCodex.effort, "high");
  assert.deepEqual(customCodex.codex, {
    modelProvider: "openai",
    env: { OPENAI_ORG: "org-1" },
    legacyExtraArgs: ["--search"],
  });
});

test("schema-2 upgrade cleans Magpie and CODEX_PROXY_BYPASS across all normal Codex configs and backfills Magpie spec history", (t) => {
  const root = temporaryRoot("worker-settings-schema2-magpie-");
  const data = path.join(root, "data");
  const store = new WorkerStore(data);
  t.after(() => store.close());

  store.saveSettings({
    schemaVersion: 2,
    configs: [
      {
        id: "pi-default",
        name: "Pi",
        type: "pi",
        enabled: true,
        roles: [],
        concurrency: 3,
        hardTimeoutSeconds: 600,
        model: null,
        effort: null,
      },
      {
        id: "codex-default",
        name: "Codex Main",
        type: "codex",
        enabled: true,
        roles: ["development"],
        concurrency: 2,
        hardTimeoutSeconds: 450,
        model: "gpt-5.4",
        effort: "high",
        codex: {
          modelProvider: "magpie",
          env: { CODEX_PROXY_BYPASS: "1", CUSTOM_ENV: "keep" },
          // The reported repro: model/effort defaults were cleared but these argv overrides
          // still launched Magpie's old model and effort.
          legacyExtraArgs: [
            "--model",
            "openai/gpt-6-astra",
            "-c",
            "model_reasoning_effort=max",
            "--search",
          ],
        },
      },
      {
        id: "codex-args-magpie",
        name: "Codex Args Magpie",
        type: "codex",
        enabled: true,
        roles: [],
        concurrency: 1,
        hardTimeoutSeconds: 300,
        model: "gpt-5-mini",
        effort: "low",
        codex: {
          modelProvider: null,
          env: { CODEX_PROXY_BYPASS: "0" },
          legacyExtraArgs: [
            "-c",
            "model_provider=Magpie",
            "--model=openai/gpt-6-astra",
            "--config",
            "model_reasoning_effort=max",
            "--sandbox",
            "read-only",
            "-mmerged-model",
          ],
        },
      },
      {
        id: "codex-openai",
        name: "Codex OpenAI",
        type: "codex",
        enabled: true,
        roles: [],
        concurrency: 1,
        hardTimeoutSeconds: 300,
        model: "o3",
        effort: "medium",
        codex: {
          modelProvider: "openai",
          env: { CODEX_PROXY_BYPASS: "1", OPENAI_ORG: "org-2" },
          // Non-Magpie configs keep their model/effort argv untouched and in order.
          legacyExtraArgs: [
            "--model",
            "o4-mini",
            "--config=model_reasoning_effort=high",
            "--search",
          ],
        },
      },
    ],
    defaultConfigId: "codex-default",
    retentionDays: 5,
    blockedProjectIds: [],
    softReminderSeconds: 600,
    softReminderSteps: 20,
  });

  // Historical schema-2 Codex run with null provider + Magpie spec argv evidence.
  store.createWorker(
    worker("worker-spec-magpie", "codex", {
      configId: "codex-default",
      configName: "Codex Main",
    }),
    run("worker-spec-magpie", "run-spec-magpie", {
      provider: null,
      legacyCodexProvider: true,
    }),
    "owner-1",
    "req-spec-magpie",
    "start",
    "fp-spec-magpie",
  );
  writeSpec(data, "worker-spec-magpie", "run-spec-magpie", [
    "codex",
    "exec",
    "--json",
    "-c",
    'model_provider="magpie"',
    "-",
  ]);

  // Historical schema-2 Codex run with implicit global default (no model_provider in spec).
  store.createWorker(
    worker("worker-global-default", "codex", {
      configId: "codex-default",
      configName: "Codex Main",
    }),
    run("worker-global-default", "run-global-default", { provider: null }),
    "owner-1",
    "req-global-default",
    "start",
    "fp-global-default",
  );
  writeSpec(data, "worker-global-default", "run-global-default", [
    "codex",
    "exec",
    "--json",
    "-",
  ]);

  const settings = store.settings();
  assert.deepEqual(
    settings.configs.map((config) => config.id),
    ["pi-default", "codex-default", "codex-args-magpie", "codex-openai"],
    "schema-2 upgrade keeps config ids and never auto-adds codex-magpie",
  );
  assert.equal(settings.defaultConfigId, "codex-default");
  assert.equal(settings.enabled["codex-magpie"], false);

  const mainCodex = settings.configs.find((config) => config.id === "codex-default")!;
  assert.equal(mainCodex.model, null);
  assert.equal(mainCodex.effort, null);
  assert.deepEqual(mainCodex.roles, ["development"]);
  assert.equal(mainCodex.concurrency, 2);
  assert.equal(mainCodex.hardTimeoutSeconds, 450);
  assert.deepEqual(mainCodex.codex, {
    modelProvider: null,
    env: { CUSTOM_ENV: "keep" },
    legacyExtraArgs: ["--search"],
  });

  const argsMagpie = settings.configs.find((config) => config.id === "codex-args-magpie")!;
  assert.equal(argsMagpie.model, null);
  assert.equal(argsMagpie.effort, null);
  assert.deepEqual(argsMagpie.codex, {
    modelProvider: null,
    env: {},
    legacyExtraArgs: ["--sandbox", "read-only"],
  });
  // Magpie via stored modelProvider also drops every model/effort argv override.
  assert.deepEqual(mainCodex.codex?.legacyExtraArgs, ["--search"]);

  const openaiCodex = settings.configs.find((config) => config.id === "codex-openai")!;
  assert.equal(openaiCodex.model, "o3");
  assert.equal(openaiCodex.effort, "medium");
  assert.deepEqual(openaiCodex.codex, {
    modelProvider: "openai",
    env: { OPENAI_ORG: "org-2" },
    legacyExtraArgs: [
      "--model",
      "o4-mini",
      "--config=model_reasoning_effort=high",
      "--search",
    ],
  });

  // Backfill preserved Magpie spec evidence while keeping implicit global-default runs null.
  const backfilled = store.run("run-spec-magpie")!;
  assert.equal(backfilled.provider, "magpie");
  assert.equal(backfilled.legacyCodexProvider, undefined);
  const globalDefault = store.run("run-global-default")!;
  assert.equal(globalDefault.provider, null);
  assert.equal(globalDefault.legacyCodexProvider, undefined);

  // Persisted to SQLite and idempotent on reopen.
  const reopened = new WorkerStore(data);
  t.after(() => reopened.close());
  assert.deepEqual(reopened.settings(), settings);
});

test("schema-1 explicit Magpie args lose --model/-m and -c/--config model or effort overrides in both CLI arg forms", () => {
  const migrated = migrateLegacySettings({
    concurrency: { pi: 1, codex: 1 },
    defaults: {
      pi: { model: null, effort: null },
      codex: { model: "gpt-6-astra", effort: "max" },
    },
    codex: {
      env: { CODEX_PROXY_BYPASS: "1", KEEP_ENV: "kept" },
      extraArgs: [
        "--search",
        "-m",
        "openai/gpt-6-astra",
        "--model=openai/gpt-6-astra",
        "-mmerged-model",
        "-c",
        "model_provider=magpie",
        "-c",
        "model=gpt-6-astra",
        "--config",
        "model_reasoning_effort=max",
        "--config=model_reasoning_effort=high",
        "-c=model_auto_compact_token_limit=5",
        "--sandbox",
        "read-only",
      ],
    },
  });
  const codex = migrated.configs.find((config) => config.type === "codex")!;
  assert.equal(codex.model, null, "Magpie model default cleared");
  assert.equal(codex.effort, null, "Magpie effort default cleared");
  assert.deepEqual(codex.codex, {
    modelProvider: null,
    env: { KEEP_ENV: "kept" },
    legacyExtraArgs: [
      "--search",
      "-c=model_auto_compact_token_limit=5",
      "--sandbox",
      "read-only",
    ],
  });
  assert.equal(
    migrated.configs.find((config) => config.type === "pi")?.model,
    null,
    "Pi migration stays untouched",
  );

  // A non-Magpie provider keeps every model/effort argv entry and the stored defaults in order;
  // only the extracted provider pair leaves the legacy argv view.
  const openai = migrateLegacySettings({
    defaults: {
      pi: { model: null, effort: null },
      codex: { model: "o3", effort: "medium" },
    },
    codex: {
      env: { CODEX_PROXY_BYPASS: "1" },
      extraArgs: [
        "--model",
        "gpt-6",
        "-c",
        "model_provider=openai",
        "--config=model_reasoning_effort=high",
        "-mfast",
        "--search",
      ],
    },
  });
  const openaiCodex = openai.configs.find((config) => config.type === "codex")!;
  assert.equal(openaiCodex.model, "o3");
  assert.equal(openaiCodex.effort, "medium");
  assert.deepEqual(openaiCodex.codex, {
    modelProvider: "openai",
    env: {},
    legacyExtraArgs: [
      "--model",
      "gpt-6",
      "--config=model_reasoning_effort=high",
      "-mfast",
      "--search",
    ],
  });

  // No provider evidence means "not Magpie": model/effort argv and defaults stay.
  const noProvider = migrateLegacySettings({
    defaults: {
      pi: { model: null, effort: null },
      codex: { model: "o3", effort: "low" },
    },
    codex: { env: {}, extraArgs: ["--model", "gpt-6", "-mfast"] },
  });
  const noProviderCodex = noProvider.configs.find((config) => config.type === "codex")!;
  assert.equal(noProviderCodex.model, "o3");
  assert.equal(noProviderCodex.effort, "low");
  assert.deepEqual(noProviderCodex.codex?.legacyExtraArgs, [
    "--model",
    "gpt-6",
    "-mfast",
  ]);
});
