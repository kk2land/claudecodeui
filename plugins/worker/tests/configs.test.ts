import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import { WorkerService } from "../server/service.js";
import { WorkerStore } from "../server/store.js";
import type { WorkerConfig, WorkerMcpSettings } from "../shared/contracts.js";
import {
  createService,
  owner,
  startInput,
  temporaryRoot,
  waitStatus,
} from "./helpers.js";

function piNamed(overrides: Partial<WorkerConfig> = {}): WorkerConfig {
  return {
    id: "dsh-default",
    name: "Pi default (legacy id)",
    type: "pi",
    enabled: true,
    roles: [],
    concurrency: 3,
    hardTimeoutSeconds: 300,
    model: null,
    effort: null,
    ...overrides,
  };
}

function pi(overrides: Partial<WorkerConfig> = {}): WorkerConfig {
  return {
    id: "pi-default",
    name: "Pi default",
    type: "pi",
    enabled: true,
    roles: [],
    concurrency: 3,
    hardTimeoutSeconds: 300,
    model: null,
    effort: null,
    ...overrides,
  };
}

function codex(overrides: Partial<WorkerConfig> = {}): WorkerConfig {
  return {
    id: "codex-default",
    name: "Codex default",
    type: "codex",
    enabled: true,
    roles: [],
    concurrency: 3,
    hardTimeoutSeconds: 300,
    model: null,
    effort: null,
    codex: {
      modelProvider: "custom-gateway",
      env: { CUSTOM_ENV: "1" },
      legacyExtraArgs: [],
    },
    ...overrides,
  };
}

test("canonical settings persist only canonical fields and project per-engine defaults", async (t) => {
  const root = temporaryRoot("worker-configs-canonical-");
  const { service, data } = createService(t, root);
  const configs = [
    piNamed({ name: "Fast DSH", concurrency: 2, roles: ["development"], model: "dsh-m", effort: "high" }),
    pi({ id: "cfg-pi-openrouter", name: "OpenRouter", concurrency: 1, model: "openrouter/fast", effort: "low" }),
    pi({ enabled: false }),
    codex(),
  ];
  const saved = service.updateSettings({
    configs,
    defaultConfigId: "dsh-default",
    retentionDays: 4,
  });
  assert.equal(saved.schemaVersion, 2);
  assert.equal(saved.defaultWorkerType, "pi");
  assert.equal(saved.defaultConfigId, "dsh-default");
  assert.deepEqual(saved.concurrency, {
    dsh: 1,
    pi: 2,
    codex: 3,
    "codex-magpie": 1,
    agy: 1,
  });
  assert.deepEqual(saved.enabled, {
    dsh: false,
    pi: true,
    codex: true,
    "codex-magpie": false,
    agy: false,
  });
  assert.deepEqual(saved.roles, {
    dsh: [],
    pi: ["development"],
    codex: [],
    "codex-magpie": [],
    agy: [],
  });
  assert.deepEqual(saved.defaults, {
    dsh: { model: null, effort: null },
    // The default config is Pi, so it supplies the Pi projection.
    pi: { model: "dsh-m", effort: "high" },
    codex: { model: null, effort: null },
    "codex-magpie": { model: null, effort: null },
    agy: { model: null, effort: null },
  });
  assert.deepEqual(saved.codex, {
    env: { CUSTOM_ENV: "1" },
    extraArgs: ["-c", "model_provider=custom-gateway"],
  });
  assert.equal(saved.retentionDays, 4);

  const database = new Database(path.join(data, "worker.db"), { readonly: true });
  t.after(() => database.close());
  const row = database
    .prepare("SELECT body FROM settings WHERE id=1")
    .get() as { body: string };
  const persisted = JSON.parse(row.body) as Record<string, unknown>;
  assert.deepEqual(Object.keys(persisted).sort(), [
    "blockedProjectIds",
    "configs",
    "defaultConfigId",
    "retentionDays",
    "schemaVersion",
    "softReminderSeconds",
    "softReminderSteps",
  ]);

  const reopened = new WorkerStore(data);
  t.after(() => reopened.close());
  assert.deepEqual(reopened.settings().configs, configs);
  assert.equal(reopened.settings().retentionDays, 4);
});

function agy(overrides: Partial<WorkerConfig> = {}): WorkerConfig {
  return {
    id: "agy-default",
    name: "AGY default",
    type: "agy",
    enabled: true,
    roles: [],
    concurrency: 2,
    hardTimeoutSeconds: 300,
    model: null,
    effort: null,
    ...overrides,
  };
}

test("an AGY config keeps its Gemini model plus an optional Claude fallback", async (t) => {
  const root = temporaryRoot("worker-configs-agy-pools-");
  const { service, data } = createService(t, root);
  const configs = [
    agy({
      name: "AGY dual",
      model: "gemini-4-neon-high",
      agy: { fallbackModel: "claude-opus-4-1-high" },
    }),
    agy({ id: "agy-single", name: "AGY single", model: "gemini-3.8-flash-low" }),
    agy({ id: "agy-claude-only", name: "AGY claude", model: "claude-sonnet-4-5" }),
  ];
  service.updateSettings({ configs, defaultConfigId: "agy-default" });

  // A stored fallback round-trips; a config without one keeps the old single-model shape.
  const reopened = new WorkerStore(data);
  t.after(() => reopened.close());
  assert.deepEqual(reopened.settings().configs, configs);

  // A config saved without a fallback keeps the behaviour of every existing AGY config.
  const single = reopened.settings().configs.find((config) => config.id === "agy-single");
  assert.equal(single?.agy, undefined);
  // The old Claude/GPT-only config stays a single model as well.
  const claudeOnly = reopened.settings().configs.find(
    (config) => config.id === "agy-claude-only",
  );
  assert.equal(claudeOnly?.agy, undefined);
  assert.equal(claudeOnly?.model, "claude-sonnet-4-5");
});

test("the AGY fallback is a Claude model behind a concrete Gemini model", async (t) => {
  const root = temporaryRoot("worker-configs-agy-fallback-");
  const { service } = createService(t, root);
  const invalid = (agyConfig: unknown, pattern: RegExp) =>
    assert.throws(
      () =>
        service.updateSettings({
          configs: [
            agy({
              model: "gemini-4-neon-high",
              agy: agyConfig as WorkerConfig["agy"],
            }),
          ],
          defaultConfigId: "agy-default",
        }),
      (error: Error & { code?: string }) => {
        assert.equal(error.code, "INVALID_SETTINGS");
        assert.match(error.message, pattern);
        return true;
      },
    );
  // Gemini and GPT draw from their own pools, so neither can be the Claude stand-in.
  invalid({ fallbackModel: "gemini-3.8-flash-low" }, /只能是 Claude 模型/);
  invalid({ fallbackModel: "gpt-oss-120b-medium" }, /只能是 Claude 模型/);
  invalid({ fallbackModel: "gemini-4-neon-high" }, /只能是 Claude 模型/);
  invalid({ fallbackModel: 42 }, /必须是字符串或 null/);
  invalid("claude-sonnet-4-5", /必须是配置对象/);
  // A rejected save keeps the previous settings instead of storing a partial config.
  assert.equal(
    service.settings().configs.some((config) => config.agy !== undefined),
    false,
  );
  // The two rows are different model families, so a Claude fallback needs a concrete Gemini
  // preferred model: the runner default or another Claude id is rejected instead of stored.
  assert.throws(
    () =>
      service.updateSettings({
        configs: [
          agy({ model: null, agy: { fallbackModel: "claude-opus-4-1-high" } }),
        ],
        defaultConfigId: "agy-default",
      }),
    /必须先选择一个具体的 Gemini 模型/,
  );
  assert.throws(
    () =>
      service.updateSettings({
        configs: [
          agy({
            model: "claude-sonnet-4-5",
            agy: { fallbackModel: "claude-opus-4-1-high" },
          }),
        ],
        defaultConfigId: "agy-default",
      }),
    /必须先选择一个具体的 Gemini 模型/,
  );
  // A Claude fallback with a fixed effort suffix is accepted as the native id it is.
  const saved = service.updateSettings({
    configs: [
      agy({
        model: "gemini-3.8-flash-low",
        agy: { fallbackModel: "claude-opus-4-1-high" },
      }),
    ],
    defaultConfigId: "agy-default",
  });
  assert.deepEqual(saved.configs[0]?.agy, { fallbackModel: "claude-opus-4-1-high" });
  assert.equal(saved.configs[0]?.model, "gemini-3.8-flash-low");
});

test("the AGY config's single effort must fit both models' fixed reasoning levels", async (t) => {
  const root = temporaryRoot("worker-configs-agy-effort-");
  const { service } = createService(t, root);
  const save = (model: string, effort: string | null, fallbackModel: string) =>
    service.updateSettings({
      configs: [agy({ model, effort, agy: { fallbackModel } })],
      defaultConfigId: "agy-default",
    });
  // Both ids fix "high", so the shared effort agrees with either row and either pool can run.
  const saved = save("gemini-4-neon-high", "high", "claude-opus-4-1-high");
  assert.equal(saved.configs[0]?.effort, "high");
  assert.deepEqual(saved.configs[0]?.agy, { fallbackModel: "claude-opus-4-1-high" });
  // A conflict with either row is known at save time, so neither is dispatched as if usable.
  assert.throws(
    () => save("gemini-4-neon-high", "low", "claude-opus-4-1-high"),
    /固定使用 .*high.* reasoning/,
  );
  assert.throws(
    () => save("gemini-3.8-flash-low", "high", "claude-opus-4-1-high"),
    /固定使用 .*low.* reasoning/,
  );
});

test("ACP idle settings default, use the env fallback, persist explicit saves, and keep omissions", async (t) => {
  const root = temporaryRoot("worker-configs-acp-idle-");
  const { service, data } = createService(t, root, {
    CLOUDCLI_WORKER_ACP_IDLE_TIMEOUT_SECONDS: "7",
  });
  assert.equal(service.settings().acpIdleTimeoutSeconds, 7);
  const current = service.settings();
  const base = {
    configs: current.configs,
    defaultConfigId: current.defaultConfigId,
  };
  const persisted = (): Record<string, unknown> => {
    const database = new Database(path.join(data, "worker.db"), { readonly: true });
    try {
      const row = database
        .prepare("SELECT body FROM settings WHERE id=1")
        .get() as { body: string };
      return JSON.parse(row.body) as Record<string, unknown>;
    } finally {
      database.close();
    }
  };

  // An unrelated save keeps the env fallback available instead of materializing it.
  const untouched = service.updateSettings({ ...base, retentionDays: 2 });
  assert.equal(untouched.acpIdleTimeoutSeconds, 7);
  assert.equal("acpIdleTimeoutSeconds" in persisted(), false);
  const fallbackStore = new WorkerStore(data, { acpIdleTimeoutSeconds: 11 });
  t.after(() => fallbackStore.close());
  assert.equal(fallbackStore.settings().acpIdleTimeoutSeconds, 11);

  const saved = service.updateSettings({ ...base, acpIdleTimeoutSeconds: 42 });
  assert.equal(saved.acpIdleTimeoutSeconds, 42);
  assert.equal(persisted().acpIdleTimeoutSeconds, 42);
  const kept = service.updateSettings({ ...base, retentionDays: 3 });
  assert.equal(kept.acpIdleTimeoutSeconds, 42);
  const reopened = new WorkerStore(data, { acpIdleTimeoutSeconds: 5 });
  t.after(() => reopened.close());
  assert.equal(reopened.settings().acpIdleTimeoutSeconds, 42);
  const serviceWithNewEnv = new WorkerService({
    dataDirectory: data,
    environment: {
      ...process.env,
      CLOUDCLI_WORKER_ACP_IDLE_TIMEOUT_SECONDS: "5",
    },
  });
  t.after(async () => {
    await serviceWithNewEnv.close();
  });
  assert.equal(serviceWithNewEnv.settings().acpIdleTimeoutSeconds, 42);
});

test("ACP idle settings default to five minutes and reject invalid values atomically", async (t) => {
  const root = temporaryRoot("worker-configs-acp-idle-invalid-");
  const { service, data } = createService(t, root);
  assert.equal(service.settings().acpIdleTimeoutSeconds, 300);
  const current = service.settings();
  const base = {
    configs: current.configs,
    defaultConfigId: current.defaultConfigId,
  };
  for (const value of [0, -1, 1.5, 2_147_484, "5", null]) {
    assert.throws(
      () =>
        service.updateSettings({
          ...base,
          acpIdleTimeoutSeconds: value as unknown as number,
        }),
      /acpIdleTimeoutSeconds/,
    );
  }
  assert.equal(service.settings().acpIdleTimeoutSeconds, 300);
  const database = new Database(path.join(data, "worker.db"), { readonly: true });
  t.after(() => database.close());
  const row = database
    .prepare("SELECT body FROM settings WHERE id=1")
    .get() as { body: string };
  assert.equal("acpIdleTimeoutSeconds" in JSON.parse(row.body), false);
});

test("config timeouts apply independently to starts and resumes with per-run overrides", async (t) => {
  const root = temporaryRoot("worker-configs-timeout-");
  const { service, env } = createService(t, root);
  const configs = [
    piNamed({ hardTimeoutSeconds: 60 }),
    piNamed({ id: "dsh-unlimited", hardTimeoutSeconds: null }),
  ];
  service.updateSettings({ configs, defaultConfigId: "dsh-default" });
  assert.deepEqual(
    (service.context("owner-1").settings as WorkerMcpSettings).configs.map((config) => config.hardTimeoutSeconds),
    [60, null],
  );
  const first = await service.start("owner-1", startInput());
  const unlimited = await service.start("owner-1", startInput({ configId: "dsh-unlimited" }));
  const overridden = await service.start("owner-1", startInput({ timeoutSeconds: 45 }));
  const disabled = await service.start("owner-1", startInput({ timeoutSeconds: null }));
  assert.equal(first.run.timeoutSeconds, 60);
  assert.equal(unlimited.run.timeoutSeconds, null);
  assert.equal(overridden.run.timeoutSeconds, 45);
  assert.equal(disabled.run.timeoutSeconds, null);
  const completedOverridden = await waitStatus(service, overridden.worker.id, ["completed"]);

  service.updateSettings({
    configs: [piNamed({ hardTimeoutSeconds: 600 }), configs[1]!],
    defaultConfigId: "dsh-default",
  });
  assert.equal(service.get(first.worker.id).worker.latestRun?.timeoutSeconds, 60);
  env.TEST_SESSION_ID = completedOverridden.latestRun!.nativeSessionId!;
  const resumed = await service.resume("owner-1", {
    workerId: overridden.worker.id,
    prompt: "continue",
    requestId: "resume-config-timeout",
  });
  assert.equal(resumed.run.timeoutSeconds, 600);
  await waitStatus(service, resumed.worker.id, ["completed"]);
  const resumeOverride = await service.resume("owner-1", {
    workerId: resumed.worker.id,
    prompt: "continue with a per-run timeout",
    requestId: "resume-timeout-override",
    timeoutSeconds: 90,
  });
  assert.equal(resumeOverride.run.timeoutSeconds, 90);
});

test("config timeout defaults to 600 and rejects invalid values atomically", (t) => {
  const root = temporaryRoot("worker-configs-timeout-validation-");
  const { service } = createService(t, root);
  const config = piNamed();
  delete (config as Partial<WorkerConfig>).hardTimeoutSeconds;
  const saved = service.updateSettings({ configs: [config], defaultConfigId: config.id });
  assert.equal(saved.configs[0]!.hardTimeoutSeconds, 600);
  for (const hardTimeoutSeconds of [0, -1, 1.5, "300", Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(
      () => service.updateSettings({
        configs: [piNamed({ hardTimeoutSeconds: hardTimeoutSeconds as number })],
        defaultConfigId: config.id,
      }),
      /hardTimeoutSeconds 必须是正整数或 null/,
    );
    assert.deepEqual(service.settings(), saved);
  }
});

test("config routing filters by enabled configs, type, role, then default and list order", async (t) => {
  const root = temporaryRoot("worker-configs-routing-");
  const { service } = createService(t, root);
  const configs = [
    piNamed({ roles: ["testing"], concurrency: 1 }),
    pi({ roles: ["testing"], concurrency: 1 }),
    codex(),
    pi({ id: "pi-plan", name: "Pi plan", roles: ["plan_review"], concurrency: 1 }),
  ];
  service.updateSettings({ configs, defaultConfigId: "dsh-default" });
  const started: string[] = [];
  const start = async (overrides: Parameters<typeof startInput>[0]) => {
    const result = await service.start("owner-1", startInput(overrides));
    started.push(result.worker.id);
    return result.worker;
  };

  // Both Pi configs accept `testing`; the first list entry is selected, which here is also the
  // default config.
  assert.equal((await start({ type: undefined, taskRole: "testing" })).configId, "dsh-default");
  // Only the matching config for the role.
  assert.equal((await start({ type: undefined, taskRole: "plan_review" })).configId, "pi-plan");
  // No role match falls back to the default, not to the first list entry.
  assert.equal((await start({ type: undefined, taskRole: "code_review" })).configId, "dsh-default");
  // Explicit type constrains candidates; no role match returns that type's config.
  assert.equal((await start({ type: "codex", taskRole: "testing" })).configId, "codex-default");
  // Explicit configId is authoritative.
  assert.equal((await start({ configId: "pi-plan", type: undefined })).configId, "pi-plan");

  await assert.rejects(
    () => start({ configId: "pi-plan", type: "codex" }),
    /configId 与 type 不一致/,
  );
  await assert.rejects(
    () => start({ configId: "missing-config", type: undefined }),
    /worker 配置不存在/,
  );

  service.updateSettings({
    configs: configs.map((config) =>
      config.type === "pi" ? { ...config, enabled: false } : config,
    ),
    defaultConfigId: "codex-default",
  });
  await assert.rejects(
    () => start({ configId: "pi-plan", type: undefined }),
    /该 worker 配置已停用/,
  );
  await assert.rejects(
    () => start({ type: "pi" }),
    /该 worker 类型已禁用/,
  );

  for (const workerId of started)
    await waitStatus(service, workerId, ["completed"]);
});

test("role routing follows persisted config order instead of the default config", async (t) => {
  const root = temporaryRoot("worker-configs-order-");
  const { service, data } = createService(t, root);
  const piA = pi({ id: "pi-a", name: "Pi A", roles: ["testing"], concurrency: 1 });
  const dshDefault = piNamed({ roles: ["testing"], concurrency: 1 });
  // The default config is deliberately after another config that accepts the same role.
  service.updateSettings({
    configs: [piA, dshDefault],
    defaultConfigId: "dsh-default",
  });
  const started: string[] = [];
  const start = async (overrides: Parameters<typeof startInput>[0] = {}) => {
    const result = await service.start(
      "owner-1",
      startInput({ type: undefined, ...overrides }),
    );
    started.push(result.worker.id);
    return result;
  };

  // First matching config in list order wins; the default does not override it.
  assert.equal((await start({ taskRole: "testing" })).worker.configId, "pi-a");
  // Without a role the default still wins over the first list entry.
  assert.equal((await start()).worker.configId, "dsh-default");
  // An unmatched role falls back to the default, not to the first candidate.
  assert.equal((await start({ taskRole: "code_review" })).worker.configId, "dsh-default");
  // Explicit type narrows the candidates before the role match.
  assert.equal((await start({ type: "pi", taskRole: "testing" })).worker.configId, "pi-a");

  // A disabled earlier entry is skipped in favour of the next match.
  service.updateSettings({
    configs: [{ ...piA, enabled: false }, dshDefault],
    defaultConfigId: "dsh-default",
  });
  assert.equal((await start({ taskRole: "testing" })).worker.configId, "dsh-default");

  // Drain the accepted workers before the capacity-aware reorder checks below, so the assertion
  // observes config order rather than a still-occupied slot.
  for (const workerId of started)
    await waitStatus(service, workerId, ["completed"]);

  // Reordering through the canonical settings save changes selection, and the new order persists.
  service.updateSettings({
    configs: [dshDefault, piA],
    defaultConfigId: "dsh-default",
  });
  assert.equal((await start({ taskRole: "testing" })).worker.configId, "dsh-default");
  const reopened = new WorkerStore(data).settings();
  assert.deepEqual(
    reopened.configs.map((config) => config.id),
    ["dsh-default", "pi-a"],
  );
  assert.equal(reopened.defaultConfigId, "dsh-default");
  for (const workerId of started)
    await waitStatus(service, workerId, ["completed"]);

  // Replaying an accepted request keeps its original config after the order changes.
  const request = startInput({
    type: undefined,
    taskRole: "testing",
    requestId: "config-order-replay",
  });
  const original = await service.start("owner-1", request);
  started.push(original.worker.id);
  service.updateSettings({
    configs: [piA, dshDefault],
    defaultConfigId: "dsh-default",
  });
  const replayed = await service.start("owner-1", request);
  assert.equal(replayed.run.id, original.run.id);
  assert.equal(replayed.worker.configId, "dsh-default");

  for (const workerId of started)
    await waitStatus(service, workerId, ["completed"]);
});

test("worker records snapshot config identity and rename keeps the id", async (t) => {
  const root = temporaryRoot("worker-configs-identity-");
  const { service } = createService(t, root);
  const configs = [piNamed({ name: "Before rename" }), pi(), codex()];
  service.updateSettings({ configs, defaultConfigId: "dsh-default" });
  const started = await service.start(
    "owner-1",
    startInput({ configId: "dsh-default" }),
  );
  assert.equal(started.worker.configId, "dsh-default");
  assert.equal(started.worker.configName, "Before rename");
  await waitStatus(service, started.worker.id, ["completed"]);

  service.updateSettings({
    configs: configs.map((config) =>
      config.id === "dsh-default"
        ? { ...config, name: "After rename", concurrency: 2 }
        : config,
    ),
    defaultConfigId: "dsh-default",
  });
  assert.equal(service.get(started.worker.id).worker.configName, "Before rename");
  const next = await service.start(
    "owner-1",
    startInput({ configId: "dsh-default" }),
  );
  assert.equal(next.worker.configId, "dsh-default");
  assert.equal(next.worker.configName, "After rename");
  await waitStatus(service, next.worker.id, ["completed"]);
});

test("configUsage is global, active runs block deletion, history locks engine and id reuse", async (t) => {
  const root = temporaryRoot("worker-configs-usage-");
  const { service } = createService(t, root, {
    TEST_SCENARIO: "sleep",
    TEST_DELAY_MS: "400",
  });
  const configs = [
    piNamed({ concurrency: 1 }),
    piNamed({ id: "dsh-alt", name: "Alt DSH", concurrency: 1 }),
    piNamed({ id: "dsh-unused", name: "Unused DSH", concurrency: 1 }),
    pi(),
    codex(),
  ];
  service.updateSettings({ configs, defaultConfigId: "dsh-default" });
  service.registerOwner(
    { ...owner(path.join(root, "project")), id: "owner-2", projectId: "project-2" },
    "owner-token-2",
  );
  const referenced = await service.start(
    "owner-1",
    startInput({ configId: "dsh-default", requestId: "usage-terminal" }),
  );
  await waitStatus(service, referenced.worker.id, ["completed"]);
  const started = await service.start(
    "owner-1",
    startInput({ configId: "dsh-alt", requestId: "usage-active" }),
  );
  await waitStatus(service, started.worker.id, ["running"]);
  // A different project's filtered state still reports whole-store usage.
  const filtered = service.state({ projectId: "project-2" });
  assert.deepEqual(filtered.configUsage["dsh-alt"], {
    referenced: true,
    activeRuns: 1,
  });
  assert.throws(
    () =>
      service.updateSettings({
        configs: configs.filter((config) => config.id !== "dsh-alt"),
        defaultConfigId: "dsh-default",
      }),
    /活动运行/,
  );
  await waitStatus(service, started.worker.id, ["completed"]);

  // Terminal history no longer blocks deletion, but keeps the id referenced.
  service.updateSettings({
    configs: configs.filter((config) => config.id !== "dsh-alt"),
    defaultConfigId: "dsh-default",
  });
  assert.deepEqual(service.state().configUsage["dsh-alt"], {
    referenced: true,
    activeRuns: 0,
  });
  assert.throws(
    () =>
      service.updateSettings({
        configs: [
          ...configs.filter((config) => config.id !== "dsh-alt"),
          piNamed({ id: "dsh-alt", name: "Reused" }),
        ],
        defaultConfigId: "dsh-default",
      }),
    /历史记录引用/,
  );
  assert.throws(
    () =>
      service.updateSettings({
        configs: configs.map((config) =>
          config.id === "dsh-default" ? codex({ id: "dsh-default" }) : config,
        ),
        defaultConfigId: "dsh-default",
      }),
    /不能修改执行引擎/,
  );
  // An unreferenced config may change engines.
  const changedEngine = service.updateSettings({
    configs: configs
      .filter((config) => config.id !== "dsh-alt")
      .map((config) =>
        config.id === "dsh-unused" ? codex({ id: "dsh-unused", name: "Unused" }) : config,
      ),
    defaultConfigId: "dsh-default",
  });
  assert.equal(
    changedEngine.configs.find((config) => config.id === "dsh-unused")?.type,
    "codex",
  );
});

test("legacy PUT edits renamed initial configs by id and rejects missing ones", async (t) => {
  const root = temporaryRoot("worker-configs-legacy-");
  const { service } = createService(t, root);
  service.updateSettings({
    configs: [piNamed({ name: "Renamed DSH" }), pi(), codex()],
    defaultConfigId: "dsh-default",
  });
  const updated = service.updateSettings({
    concurrency: { pi: 2 },
    roles: { pi: [], codex: [] },
  });
  assert.equal(updated.configs.find((config) => config.id === "dsh-default")?.name, "Renamed DSH");
  assert.equal(updated.concurrency.pi, 3);

  service.updateSettings({
    configs: [piNamed(), pi(), codex()].filter((config) => config.id !== "codex-default"),
    defaultConfigId: "dsh-default",
  });
  assert.throws(
    () =>
      service.updateSettings({
        concurrency: { pi: 1 },
        codex: { env: {}, extraArgs: [] },
      }),
    /初始配置 codex-default 已不存在/,
  );
});

test("legacy Codex launch blocks extract the service and keep a consistent projection", async (t) => {
  const root = temporaryRoot("worker-configs-codex-launch-");
  const { service, data } = createService(t, root);
  const saved = service.updateSettings({
    concurrency: { pi: 3 },
    codex: {
      env: { CUSTOM: "value" },
      extraArgs: ["--sandbox", "read-only", "-c", "model_provider=args-provider", "--search"],
    },
  });
  assert.deepEqual(
    saved.configs.find((config) => config.id === "codex-default")?.codex,
    {
      modelProvider: "args-provider",
      env: { CUSTOM: "value" },
      legacyExtraArgs: ["--sandbox", "read-only", "--search"],
    },
  );
  assert.deepEqual(saved.codex, {
    env: { CUSTOM: "value" },
    extraArgs: ["--sandbox", "read-only", "--search", "-c", "model_provider=args-provider"],
  });
  const started = await service.start(
    "owner-1",
    startInput({ type: "codex", requestId: "codex-launch-extracted" }),
  );
  const worker = await waitStatus(service, started.worker.id, ["completed"]);
  assert.equal(worker.latestRun?.provider, "args-provider");
  const spec = JSON.parse(
    fs.readFileSync(
      path.join(data, "logs", worker.id, worker.latestRun!.id, "spec.json"),
      "utf8",
    ),
  ) as { argv: string[] };
  assert.equal(
    spec.argv.filter((value) => value.includes("model_provider=")).length,
    1,
  );
  assert.ok(spec.argv.includes('model_provider="args-provider"'));

  const cleared = service.updateSettings({
    concurrency: { pi: 3 },
    codex: { env: {}, extraArgs: [] },
  });
  assert.equal(
    cleared.configs.find((config) => config.id === "codex-default")?.codex
      ?.modelProvider,
    null,
  );
  assert.deepEqual(cleared.codex, { env: {}, extraArgs: [] });
});

test("replays survive config disable and deletion while new requests still route", async (t) => {
  const root = temporaryRoot("worker-configs-replay-");
  const { service } = createService(t, root);
  const configs = [
    piNamed({ roles: ["testing"] }),
    pi({ id: "pi-alt", name: "Pi alt", roles: ["testing"] }),
    codex(),
  ];
  service.updateSettings({ configs, defaultConfigId: "dsh-default" });
  const implicit = startInput({
    type: undefined,
    taskRole: "testing",
    requestId: "config-replay-implicit",
  });
  const first = await service.start("owner-1", implicit);
  assert.equal(first.worker.configId, "dsh-default");
  await waitStatus(service, first.worker.id, ["completed"]);

  // Changing the default config must not reinterpret the already accepted payload.
  service.updateSettings({ configs, defaultConfigId: "pi-alt" });
  const replayed = await service.start("owner-1", implicit);
  assert.equal(replayed.worker.id, first.worker.id);
  assert.equal(replayed.run.id, first.run.id);

  const explicit = await service.start(
    "owner-1",
    startInput({ configId: "pi-alt", type: undefined, requestId: "config-replay-explicit" }),
  );
  await waitStatus(service, explicit.worker.id, ["completed"]);
  service.updateSettings({
    configs: configs.filter((config) => config.id !== "pi-alt"),
    defaultConfigId: "dsh-default",
  });
  const replayedExplicit = await service.start(
    "owner-1",
    startInput({ configId: "pi-alt", type: undefined, requestId: "config-replay-explicit" }),
  );
  assert.equal(replayedExplicit.run.id, explicit.run.id);
  await assert.rejects(
    () =>
      service.start(
        "owner-1",
        startInput({ configId: "pi-alt", type: undefined, requestId: "config-deleted-new" }),
      ),
    /worker 配置不存在/,
  );
});

test("concurrency is keyed by config id, not by worker type", async (t) => {
  const root = temporaryRoot("worker-configs-concurrency-");
  const { service } = createService(t, root, {
    TEST_SCENARIO: "sleep",
    TEST_DELAY_MS: "500",
  });
  const configs = [
    piNamed({ concurrency: 1 }),
    piNamed({ id: "dsh-b", name: "DSH B", concurrency: 1 }),
    pi(),
    codex(),
  ];
  service.updateSettings({ configs, defaultConfigId: "dsh-default" });
  const first = await service.start(
    "owner-1",
    startInput({ configId: "dsh-default", requestId: "concurrent-a" }),
  );
  const second = await service.start(
    "owner-1",
    startInput({ configId: "dsh-b", requestId: "concurrent-b" }),
  );
  await waitStatus(service, first.worker.id, ["running"]);
  await waitStatus(service, second.worker.id, ["running"]);
  await waitStatus(service, first.worker.id, ["completed"]);
  await waitStatus(service, second.worker.id, ["completed"]);
});

test("Pi passes the full configured model id through and ignores env services", async (t) => {
  const root = temporaryRoot("worker-configs-pi-selection-");
  const { service, data } = createService(t, root, {
    CODEX_PI_MODEL: "env-model",
    CODEX_PI_PROVIDER: "env-provider",
  });
  const configs = [
    piNamed(),
    pi({ model: "config-provider/sub/config-model", effort: "medium" }),
    codex(),
  ];
  service.updateSettings({ configs, defaultConfigId: "pi-default" });
  const configured = await service.start(
    "owner-1",
    startInput({ type: "pi", requestId: "pi-config-selection" }),
  );
  const configuredWorker = await waitStatus(service, configured.worker.id, ["completed"]);
  assert.equal(configuredWorker.latestRun?.model, "config-provider/sub/config-model");
  assert.equal(configuredWorker.latestRun?.provider, null);
  assert.equal(configuredWorker.latestRun?.effort, "medium");
  const spec = JSON.parse(
    fs.readFileSync(
      path.join(data, "logs", configuredWorker.id, configuredWorker.latestRun!.id, "spec.json"),
      "utf8",
    ),
  ) as { argv: string[] };
  assert.deepEqual(spec.argv.slice(-4), ["--model", "config-provider/sub/config-model", "--thinking", "medium"]);
  assert.equal(spec.argv.includes("--session-dir"), true);
  assert.equal(spec.argv.includes("--provider"), false);
  assert.equal(spec.argv.includes("env-provider"), false);

  const explicit = await service.start(
    "owner-1",
    startInput({
      type: "pi",
      model: "explicit-provider/sub/model",
      requestId: "pi-explicit-selection",
    }),
  );
  const explicitWorker = await waitStatus(service, explicit.worker.id, ["completed"]);
  assert.equal(explicitWorker.latestRun?.model, "explicit-provider/sub/model");
  assert.equal(explicitWorker.latestRun?.provider, null);

  // Resume keeps the previous full model and only folds an old independent provider when no new
  // model is supplied.
  service.updateSettings({
    configs: configs.map((config) =>
      config.id === "pi-default"
        ? { ...config, model: "other-provider/sub/other-model" }
        : config,
    ),
    defaultConfigId: "pi-default",
  });
  await service.resume("owner-1", {
    workerId: explicitWorker.id,
    prompt: "continue without new selection",
    requestId: "pi-resume-selection",
  });
  const resumed = await waitStatus(service, explicitWorker.id, ["completed"]);
  assert.equal(resumed.latestRun?.model, "explicit-provider/sub/model");
  assert.equal(resumed.latestRun?.provider, null);
});

test("canonical settings reject invalid configs atomically", async (t) => {
  const root = temporaryRoot("worker-configs-validation-");
  const { service } = createService(t, root);
  const base = [piNamed(), pi(), codex()];
  service.updateSettings({ configs: base, defaultConfigId: "dsh-default" });
  const before = service.settings();

  assert.throws(
    () =>
      service.updateSettings({
        configs: [piNamed({ id: "same" }), piNamed({ id: "same" })],
        defaultConfigId: "same",
      }),
    /不能重复/,
  );
  assert.throws(
    () =>
      service.updateSettings({
        configs: base.map((config) =>
          config.id === "dsh-default" ? { ...config, enabled: false } : config,
        ),
        defaultConfigId: "dsh-default",
      }),
    /defaultConfigId 必须指向已启用的配置/,
  );
  assert.throws(
    () =>
      service.updateSettings({
        configs: base.map((config) => ({ ...config, enabled: false })),
        defaultConfigId: "dsh-default",
      }),
    /defaultConfigId 必须指向已启用的配置|至少需要一个已启用的配置/,
  );
  assert.throws(
    () =>
      service.updateSettings({
        configs: base.map((config) =>
          config.id === "codex-default"
            ? { ...config, codex: undefined }
            : config,
        ),
        defaultConfigId: "dsh-default",
      }),
    /Codex 配置必须包含 codex/,
  );
  assert.throws(
    () =>
      service.updateSettings({
        configs: base.map((config) =>
          config.id === "pi-default"
            ? { ...config, model: "provider/model", effort: "impossible" }
            : config,
        ),
        defaultConfigId: "dsh-default",
      }),
    /thinking/,
  );
  assert.deepEqual(service.settings(), before);
});

test("Pi CLI accepts max while AGY ACP preserves only stored legacy max settings", async (t) => {
  const root = temporaryRoot("worker-configs-legacy-max-");
  const { service } = createService(t, root);
  const agyLegacy: WorkerConfig = {
    id: "agy-legacy",
    name: "Legacy AGY",
    type: "agy",
    enabled: true,
    roles: [],
    concurrency: 2,
    hardTimeoutSeconds: 600,
    model: null,
    effort: "max",
  };
  const persistedPi = pi({ effort: "max" });
  // Seed pre-existing persisted configs with legacy `max` effort for both Pi and AGY.
  service.store.saveSettings({
    schemaVersion: 2,
    configs: [persistedPi, agyLegacy, codex()],
    defaultConfigId: "pi-default",
    retentionDays: 1,
    softReminderSeconds: 600,
    softReminderSteps: 20,
  });

  // Changing only acpIdleTimeoutSeconds via full canonical PUT preserves both stored `max` values.
  const current = service.settings();
  const saved = service.updateSettings({
    configs: current.configs,
    defaultConfigId: current.defaultConfigId,
    acpIdleTimeoutSeconds: 120,
  });
  assert.equal(saved.acpIdleTimeoutSeconds, 120);
  assert.equal(saved.configs.find((c) => c.id === "pi-default")?.effort, "max");
  assert.equal(saved.configs.find((c) => c.id === "agy-legacy")?.effort, "max");

  // Legacy PUT also preserves the stored Pi/AGY `max` without mutating or failing.
  const legacySaved = service.updateSettings({
    concurrency: { pi: 2 },
    defaults: { pi: { model: null, effort: "max" } },
  });
  assert.equal(legacySaved.configs.find((c) => c.id === "pi-default")?.effort, "max");
  assert.equal(legacySaved.configs.find((c) => c.id === "agy-legacy")?.effort, "max");

  const piRun = await service.start(
    "owner-1",
    startInput({ configId: "pi-default", type: "pi", requestId: "pi-stored-max" }),
  );
  assert.equal(piRun.run.effort, "max");
  await assert.rejects(
    () => service.start("owner-1", startInput({ configId: "agy-legacy", type: "agy", requestId: "agy-stored-max" })),
    /max/,
  );

  // Adding a new AGY config with `effort: "max"` or switching an existing config to `max` is rejected.
  assert.throws(
    () =>
      service.updateSettings({
        configs: [
          ...saved.configs,
          { ...agyLegacy, id: "agy-new", name: "New AGY", effort: "max" },
        ],
        defaultConfigId: saved.defaultConfigId,
      }),
    /AGY ACP 不支持 effort=max/,
  );
  const newPi = service.updateSettings({
    configs: [...saved.configs, pi({ id: "pi-new", name: "New Pi", effort: "max" })],
    defaultConfigId: saved.defaultConfigId,
  });
  assert.equal(newPi.configs.find((c) => c.id === "pi-new")?.effort, "max");
  // Once cleared, setting AGY back to `max` is also rejected.
  const cleared = service.updateSettings({
    configs: saved.configs.map((c) =>
      c.id === "agy-legacy" ? { ...c, effort: "high" } : c,
    ),
    defaultConfigId: saved.defaultConfigId,
  });
  assert.throws(
    () =>
      service.updateSettings({
        configs: cleared.configs.map((c) =>
          c.id === "agy-legacy" ? { ...c, effort: "max" } : c,
        ),
        defaultConfigId: cleared.defaultConfigId,
      }),
    /AGY ACP 不支持 effort=max/,
  );
});

test("role routing spills across matching engines by config order and queues at the first full match", async (t) => {
  const root = temporaryRoot("worker-configs-capacity-");
  const { service, project } = createService(t, root, {
    TEST_SCENARIO: "sleep",
    TEST_DELAY_MS: "1000",
  });
  const configs = [
    pi({ id: "pi-first", name: "Pi first", roles: ["testing"], concurrency: 1 }),
    codex({ id: "codex-match", name: "Codex match", roles: ["testing"], concurrency: 1 }),
    pi({ id: "pi-unrelated", name: "Pi unrelated", roles: ["development"], concurrency: 1 }),
  ];
  // The default config deliberately does not list the role.
  service.updateSettings({ configs, defaultConfigId: "pi-unrelated" });
  const started: string[] = [];
  const start = async (overrides: Parameters<typeof startInput>[0]) => {
    const accepted = await service.start(
      "owner-1",
      startInput({ type: undefined, taskRole: "testing", ...overrides }),
    );
    started.push(accepted.worker.id);
    return accepted.worker;
  };

  const first = await start({ requestId: "capacity-pi" });
  assert.equal(first.configId, "pi-first");
  await waitStatus(service, first.id, ["running"]);

  // An explicit type keeps the task on that engine even while the other match has a free slot.
  const typed = await start({ requestId: "capacity-type", type: "pi" });
  assert.equal(typed.configId, "pi-first");
  assert.equal(service.get(typed.id).worker.latestRun?.status, "queued");

  // A native selection locks the engine the same way.
  const native = await start({ requestId: "capacity-native", model: "explicit-model" });
  assert.equal(native.configId, "pi-first");
  assert.equal(service.get(native.id).worker.latestRun?.status, "queued");

  // The first matching config is full, so the same role moves to the next match (another engine).
  const second = await start({ requestId: "capacity-codex" });
  assert.equal(second.configId, "codex-match");
  await waitStatus(service, second.id, ["running"]);

  // All role matches are full: the first match keeps the task queued instead of using the idle
  // config that does not list the role.
  const third = await start({ requestId: "capacity-queue" });
  assert.equal(third.configId, "pi-first");
  assert.equal(service.get(third.id).worker.latestRun?.status, "queued");

  // An explicit configId is authoritative even while its slots are occupied.
  const explicit = await start({ requestId: "capacity-explicit", configId: "codex-match" });
  assert.equal(explicit.configId, "codex-match");
  assert.equal(service.get(explicit.id).worker.latestRun?.status, "queued");

  const explicitUnrelated = await start({
    requestId: "capacity-explicit-unrelated",
    configId: "pi-unrelated",
  });
  assert.equal(explicitUnrelated.configId, "pi-unrelated");
  assert.ok(
    ["queued", "starting", "running"].includes(
      service.get(explicitUnrelated.id).worker.latestRun?.status ?? "",
    ),
  );

  // The queued role work stays FIFO on the first match after the occupying run finishes.
  await waitStatus(service, first.id, ["completed"]);
  await waitStatus(service, typed.id, ["running"]);
  for (const workerId of started) await waitStatus(service, workerId, ["completed"]);
  assert.equal(service.state({ projectId: "project-1" }).workers.length, started.length);
  assert.equal(project, path.join(root, "project"));
});

test("parallel role starts reserve admitted same-key slots before dispatch", async (t) => {
  const root = temporaryRoot("worker-configs-parallel-");
  const { service } = createService(t, root, {
    TEST_SCENARIO: "sleep",
    TEST_DELAY_MS: "1000",
  });
  const configs = [
    pi({
      id: "pi-a",
      name: "Pi A",
      roles: ["development", "testing", "code_review"],
      concurrency: 1,
    }),
    codex({
      id: "codex-b",
      name: "Codex B",
      roles: ["development", "testing", "code_review"],
      concurrency: 1,
    }),
  ];
  service.updateSettings({ configs, defaultConfigId: "pi-a" });
  const [one, two] = await Promise.all([
    service.start(
      "owner-1",
      startInput({ type: undefined, taskRole: "development", requestId: "parallel-1" }),
    ),
    service.start(
      "owner-1",
      startInput({ type: undefined, taskRole: "testing", requestId: "parallel-2" }),
    ),
  ]);
  assert.equal(one.worker.configId, "pi-a");
  assert.equal(two.worker.configId, "codex-b");
  await waitStatus(service, one.worker.id, ["running"]);
  await waitStatus(service, two.worker.id, ["running"]);
  // Both capacity-1 configs are now occupied, so the third role queues at its first match.
  const three = await service.start(
    "owner-1",
    startInput({ type: undefined, taskRole: "code_review", requestId: "parallel-3" }),
  );
  assert.equal(three.worker.configId, "pi-a");
  assert.equal(service.get(three.worker.id).worker.latestRun?.status, "queued");
  for (const accepted of [one, two, three])
    await waitStatus(service, accepted.worker.id, ["completed"]);
});

test("role capacity is scoped to the parent session and project", async (t) => {
  const root = temporaryRoot("worker-configs-capacity-scope-");
  const { service, project } = createService(t, root, {
    TEST_SCENARIO: "sleep",
    TEST_DELAY_MS: "1000",
  });
  const configs = [
    pi({ id: "pi-a", name: "Pi A", roles: ["testing"], concurrency: 1 }),
    codex({ id: "codex-b", name: "Codex B", roles: ["testing"], concurrency: 1 }),
  ];
  service.updateSettings({ configs, defaultConfigId: "pi-a" });
  service.registerOwner(
    { ...owner(project), id: "owner-2", parentSessionId: "parent-2" },
    "owner-token-2",
  );
  service.registerOwner(
    { ...owner(project), id: "owner-3", projectId: "project-2" },
    "owner-token-3",
  );
  const started: string[] = [];
  const start = async (ownerId: string, requestId: string) => {
    const accepted = await service.start(
      ownerId,
      startInput({ type: undefined, taskRole: "testing", requestId }),
    );
    started.push(accepted.worker.id);
    return accepted.worker;
  };

  const first = await start("owner-1", "scope-own-1");
  assert.equal(first.configId, "pi-a");
  await waitStatus(service, first.id, ["running"]);

  // Another parent session on the same project has its own `pi-a` slot.
  const otherParent = await start("owner-2", "scope-other-parent");
  assert.equal(otherParent.configId, "pi-a");
  await waitStatus(service, otherParent.id, ["running"]);

  // Another project on the same parent session also has its own slot.
  const otherProject = await start("owner-3", "scope-other-project");
  assert.equal(otherProject.configId, "pi-a");
  await waitStatus(service, otherProject.id, ["running"]);

  // The original key is still full, so its second task spills to the second role match.
  const sameKey = await start("owner-1", "scope-own-2");
  assert.equal(sameKey.configId, "codex-b");

  for (const workerId of started) await waitStatus(service, workerId, ["completed"]);
});

test("codex-magpie configs are manually created without a codex object, route by type/configId, and reject provider overrides", async (t) => {
  const root = temporaryRoot("worker-configs-codex-magpie-");
  const { service, project, data } = createService(t, root);

  // Fresh/migrated defaults never auto-add a codex-magpie config.
  assert.equal(
    service.settings().configs.some((config) => config.type === "codex-magpie"),
    false,
  );
  assert.equal(service.settings().enabled["codex-magpie"], false);

  // Reject a codex-magpie config that carries a normal codex launch block.
  assert.throws(
    () =>
      service.updateSettings({
        configs: [
          pi(),
          {
            id: "magpie-invalid",
            name: "Invalid Magpie",
            type: "codex-magpie",
            enabled: true,
            roles: [],
            concurrency: 2,
            hardTimeoutSeconds: 300,
            model: "gpt-5.4",
            effort: "high",
            codex: { modelProvider: "magpie", env: {}, legacyExtraArgs: [] },
          },
        ],
        defaultConfigId: "pi-default",
      }),
    (error: Error & { code?: string }) => {
      assert.equal(error.code, "INVALID_SETTINGS");
      assert.match(error.message, /codex-magpie 配置不能包含/);
      return true;
    },
  );

  // Canonical and legacy settings writes strip Magpie + CODEX_PROXY_BYPASS from normal codex configs.
  const magpieConfig: WorkerConfig = {
    id: "magpie-1",
    name: "Codex Magpie",
    type: "codex-magpie",
    enabled: true,
    roles: ["code_review"],
    concurrency: 2,
    hardTimeoutSeconds: 300,
    model: "gpt-5.4",
    effort: "high",
  };
  const saved = service.updateSettings({
    configs: [
      pi(),
      codex({
        model: "gpt-5.4",
        effort: "high",
        codex: {
          modelProvider: "magpie",
          env: { CODEX_PROXY_BYPASS: "1", KEEP_ENV: "ok" },
          legacyExtraArgs: ["--search"],
        },
      }),
      magpieConfig,
    ],
    defaultConfigId: "pi-default",
  });
  const cleanedCodex = saved.configs.find((config) => config.id === "codex-default")!;
  assert.equal(cleanedCodex.model, null);
  assert.equal(cleanedCodex.effort, null);
  assert.deepEqual(cleanedCodex.codex, {
    modelProvider: null,
    env: { KEEP_ENV: "ok" },
    legacyExtraArgs: ["--search"],
  });
  const storedMagpie = saved.configs.find((config) => config.id === "magpie-1")!;
  assert.deepEqual(storedMagpie, magpieConfig);
  assert.equal("codex" in storedMagpie, false);
  assert.equal(saved.enabled["codex-magpie"], true);
  assert.equal(saved.concurrency["codex-magpie"], 2);
  assert.deepEqual(saved.roles["codex-magpie"], ["code_review"]);
  assert.deepEqual(saved.defaults["codex-magpie"], { model: "gpt-5.4", effort: "high" });

  // Legacy settings API also cannot write back Magpie / CODEX_PROXY_BYPASS onto codex-default.
  const afterLegacy = service.updateSettings({
    concurrency: { pi: 3, codex: 2 },
    defaults: {
      pi: { model: null, effort: null },
      codex: { model: "gpt-5.4", effort: "xhigh" },
    },
    codex: {
      env: { CODEX_PROXY_BYPASS: "1", KEEP_LEGACY: "yes" },
      extraArgs: ["-c", "model_provider=magpie", "--search"],
    },
  });
  const legacyCodex = afterLegacy.configs.find((config) => config.id === "codex-default")!;
  assert.equal(legacyCodex.model, null);
  assert.equal(legacyCodex.effort, null);
  assert.deepEqual(legacyCodex.codex, {
    modelProvider: null,
    env: { KEEP_LEGACY: "yes" },
    legacyExtraArgs: ["--search"],
  });

  // Routing by type or configId selects codex-magpie, snapshots provider="magpie", and rejects overrides.
  await assert.rejects(
    () =>
      service.start(
        "owner-1",
        startInput({
          type: "codex-magpie",
          provider: "openai",
          requestId: "magpie-provider-override",
        }),
      ),
    (error: Error & { code?: string }) => {
      assert.equal(error.code, "PROVIDER_UNSUPPORTED");
      return true;
    },
  );
  await assert.rejects(
    () =>
      service.start(
        "owner-1",
        startInput({
          configId: "magpie-1",
          type: "codex",
          requestId: "magpie-type-mismatch",
        }),
      ),
    (error: Error & { code?: string }) => {
      assert.equal(error.code, "INVALID_INPUT");
      assert.match(error.message, /configId 与 type 不一致/);
      return true;
    },
  );

  // Pause dispatch briefly only for clean admission inspection? No—normal start admission snapshots
  // selection synchronously and records provider="magpie" on the run even before W2 wires the runner.
  const byType = await service.start(
    "owner-1",
    startInput({ type: "codex-magpie", requestId: "magpie-by-type" }),
  );
  assert.equal(byType.worker.type, "codex-magpie");
  assert.equal(byType.worker.configId, "magpie-1");
  assert.equal(byType.run.model, "gpt-5.4");
  assert.equal(byType.run.effort, "high");
  assert.equal(byType.run.provider, "magpie");

  const byConfigId = await service.start(
    "owner-1",
    startInput({
      type: undefined,
      configId: "magpie-1",
      model: "gpt-5-mini",
      effort: "low",
      requestId: "magpie-by-config-id",
    }),
  );
  assert.equal(byConfigId.worker.type, "codex-magpie");
  assert.equal(byConfigId.worker.configId, "magpie-1");
  assert.equal(byConfigId.run.model, "gpt-5-mini");
  assert.equal(byConfigId.run.effort, "low");
  assert.equal(byConfigId.run.provider, "magpie");

  // Wait for W1's unimplemented launch path to settle so no background timers linger.
  await waitStatus(service, byType.worker.id, ["failed", "completed"]);
  await waitStatus(service, byConfigId.worker.id, ["failed", "completed"]);

  // Resume on a completed codex-magpie worker keeps provider="magpie" and rejects provider overrides.
  const resumedWorkerId = "worker-magpie-resume-check";
  const reopenedStore = new WorkerStore(data);
  t.after(() => reopenedStore.close());
  reopenedStore.createWorker(
    {
      id: resumedWorkerId,
      type: "codex-magpie",
      configId: "magpie-1",
      configName: "Codex Magpie",
      taskName: "magpie resume check",
      ownerId: "owner-1",
      parentSessionId: "parent-1",
      projectId: "project-1",
      projectPath: project,
      writePaths: [],
      workspace: { mode: "existing", path: project },
      cwd: project,
      createdAt: new Date().toISOString(),
      latestRun: null,
    },
    {
      id: "run-magpie-initial",
      workerId: resumedWorkerId,
      requestId: "req-magpie-initial",
      status: "completed",
      startedAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(),
      model: "gpt-5.4",
      provider: "magpie",
      effort: "high",
      timeoutSeconds: 300,
      home: path.join(root, "codex-home"),
      sessionsRoot: path.join(root, "codex-home", "sessions"),
      nativeSessionId: "magpie-thread-1",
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
    },
    "parent-1\u0000project-1",
    "req-magpie-initial",
    "start",
    "fp-magpie-initial",
  );
  await assert.rejects(
    () =>
      service.resume("owner-1", {
        workerId: resumedWorkerId,
        prompt: "override provider",
        provider: "openai",
        requestId: "magpie-resume-override",
      }),
    (error: Error & { code?: string }) => {
      assert.equal(error.code, "PROVIDER_UNSUPPORTED");
      return true;
    },
  );
  const resumed = await service.resume("owner-1", {
    workerId: resumedWorkerId,
    prompt: "continue magpie",
    effort: "medium",
    requestId: "magpie-resume-ok",
  });
  assert.equal(resumed.run.model, "gpt-5.4");
  assert.equal(resumed.run.effort, "medium");
  assert.equal(resumed.run.provider, "magpie");
  assert.equal(resumed.run.legacyCodexProvider, undefined);
  await waitStatus(service, resumedWorkerId, ["completed"]);
  assert.ok(service.state().counts["codex-magpie"].completed >= 1);
});

test("codexMagpieExtraArgs normalizes at the server boundary, persists, keeps omissions, and clears explicitly", async (t) => {
  const root = temporaryRoot("worker-configs-magpie-extra-args-");
  const { service, data } = createService(t, root);
  const current = service.settings();
  assert.equal(current.codexMagpieExtraArgs, "", "new backends project an empty default");
  const base = {
    configs: current.configs,
    defaultConfigId: current.defaultConfigId,
  };
  const persisted = (): Record<string, unknown> => {
    const database = new Database(path.join(data, "worker.db"), { readonly: true });
    try {
      const row = database
        .prepare("SELECT body FROM settings WHERE id=1")
        .get() as { body: string };
      return JSON.parse(row.body) as Record<string, unknown>;
    } finally {
      database.close();
    }
  };

  const normalized =
    "model_auto_compact_token_limit=160000\nmodel_context_window=200000";
  const saved = service.updateSettings({
    ...base,
    codexMagpieExtraArgs:
      "\n  model_auto_compact_token_limit=160000  \n\n model_context_window=200000 \n",
  });
  assert.equal(saved.codexMagpieExtraArgs, normalized);
  assert.equal(persisted().codexMagpieExtraArgs, normalized);

  // Unrelated canonical and legacy saves keep the stored value.
  const kept = service.updateSettings({ ...base, retentionDays: 2 });
  assert.equal(kept.codexMagpieExtraArgs, normalized);
  const legacyKept = service.updateSettings({ concurrency: { pi: 3, codex: 2 } });
  assert.equal(legacyKept.codexMagpieExtraArgs, normalized);
  const reopened = new WorkerStore(data);
  t.after(() => reopened.close());
  assert.equal(reopened.settings().codexMagpieExtraArgs, normalized);

  // Every malformed shape is rejected atomically and never persisted.
  const rejected: unknown[] = [
    42,
    "unknown_key=5",
    "model_context_window=5\nmodel_context_window=6",
    "model_context_window=0",
    "model_context_window=-1",
    "model_context_window=1.5",
    "model_context_window=abc",
    "model_context_window",
    "model_context_window=9007199254740992",
    "=5",
    "model_context_window=5=6",
  ];
  for (const value of rejected) {
    assert.throws(
      () =>
        service.updateSettings({
          ...base,
          codexMagpieExtraArgs: value as string,
        }),
      (error: Error & { code?: string }) => {
        assert.equal(error.code, "INVALID_SETTINGS");
        return true;
      },
      `rejects ${JSON.stringify(value)}`,
    );
    assert.equal(service.settings().codexMagpieExtraArgs, normalized);
    assert.equal(persisted().codexMagpieExtraArgs, normalized);
  }

  // An empty or blank string explicitly clears the stored value.
  const cleared = service.updateSettings({ ...base, codexMagpieExtraArgs: "  \n\t " });
  assert.equal(cleared.codexMagpieExtraArgs, "");
  assert.equal("codexMagpieExtraArgs" in persisted(), false);
  assert.equal(reopened.settings().codexMagpieExtraArgs, "");
});
