import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { WorkerService, type WorkerServiceOptions } from "../server/service.js";
import { WorkerFailure } from "../server/shared/index.js";
import type { WorkerConfig } from "../shared/contracts.js";
import {
  agyAcpFixture,
  agyFixture,
  codexFixture,
  codexMagpieFixture,
  environment,
  guardianSource,
  owner,
  piFixture,
  pluginRoot,
  startInput,
  temporaryRoot,
  tsxLoader,
  waitFor,
  waitStatus,
} from "./helpers.js";

const geminidockFixture = path.join(
  pluginRoot,
  "tests/fixtures/fake-geminidock.mjs",
);
const requiresMacLockf: { skip?: string } =
  process.platform === "darwin"
    ? {}
    : { skip: "requires macOS /usr/bin/lockf" };

type Capture = {
  pid: number;
  argv: string[];
  cwd: string;
  dir: string;
  brief: string;
  prompt: string;
  model: string | null;
  timeout: number;
  convId: string | null;
  lockFdOpen: boolean;
  env: {
    HOME: string | null;
    GEMINI_APP_RUN_STATE_DIR: string | null;
  };
};

type Harness = {
  root: string;
  project: string;
  data: string;
  lockDir: string;
  env: NodeJS.ProcessEnv;
  service: WorkerService;
};

function hasCode(code: string) {
  return (error: unknown): boolean =>
    error instanceof WorkerFailure && error.code === code;
}

function makeEnvironment(
  root: string,
  extra: Record<string, string | undefined>,
): NodeJS.ProcessEnv {
  const values: Record<string, string> = {};
  for (const [key, value] of Object.entries(extra))
    if (value !== undefined) values[key] = value;
  return environment(root, values);
}

function buildService(
  dataDirectory: string,
  env: NodeJS.ProcessEnv,
  options: Partial<WorkerServiceOptions> = {},
): WorkerService {
  return new WorkerService({
    dataDirectory,
    environment: env,
    executablePaths: {
      pi: piFixture,
      codex: codexFixture,
      agy: agyFixture,
      "agy-acp": agyAcpFixture,
      "codex-magpie": codexMagpieFixture,
    },
    guardianCommand: [process.execPath, "--import", tsxLoader, guardianSource],
    ...options,
  });
}

function createHarness(
  t: TestContext,
  prefix: string,
  extraEnv: Record<string, string | undefined> = {},
  options: Partial<WorkerServiceOptions> = {},
): Harness {
  const root = temporaryRoot(prefix);
  const project = path.join(root, "project");
  const data = path.join(root, "data");
  const lockDir = path.join(root, "locks");
  fs.mkdirSync(project, { recursive: true });
  const env = makeEnvironment(root, {
    CLOUDCLI_ENABLE_GEMINIDOCK_WORKER: "true",
    CLOUDCLI_GEMINIDOCK_PATH: geminidockFixture,
    ...extraEnv,
  });
  const service = buildService(data, env, {
    geminidockLockDirectory: lockDir,
    ...options,
  });
  service.registerOwner(owner(project), "owner-token");
  t.after(async () => {
    await service.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { root, project, data, lockDir, env, service };
}

function geminidockConfig(overrides: Partial<WorkerConfig> = {}): WorkerConfig {
  return {
    id: "geminidock-default",
    name: "geminidock#1",
    type: "geminidock",
    enabled: true,
    roles: [],
    concurrency: 1,
    hardTimeoutSeconds: 600,
    model: null,
    effort: null,
    ...overrides,
  };
}

function piConfig(overrides: Partial<WorkerConfig> = {}): WorkerConfig {
  return {
    id: "pi-default",
    name: "pi#1",
    type: "pi",
    enabled: true,
    roles: [],
    concurrency: 1,
    hardTimeoutSeconds: 600,
    model: null,
    effort: null,
    ...overrides,
  };
}

function addGeminidock(
  service: WorkerService,
  overrides: Partial<WorkerConfig> = {},
  makeDefault = false,
): WorkerConfig {
  const config = geminidockConfig(overrides);
  const current = service.settings();
  const configs = current.configs.some((item) => item.id === config.id)
    ? current.configs.map((item) => (item.id === config.id ? config : item))
    : [...current.configs, config];
  service.updateSettings({
    configs,
    defaultConfigId: makeDefault ? config.id : current.defaultConfigId,
  });
  return config;
}

function runDirectory(data: string, workerId: string, runId: string): string {
  return path.join(data, "logs", workerId, runId);
}

function readCaptures(directory: string): Capture[] {
  if (!fs.existsSync(directory)) return [];
  return fs
    .readdirSync(directory)
    .filter((name) => name.endsWith(".json"))
    .sort()
    .map(
      (name) =>
        JSON.parse(
          fs.readFileSync(path.join(directory, name), "utf8"),
        ) as Capture,
    );
}

function taskStates(
  data: string,
  workerId: string,
  runId: string,
): Array<Record<string, unknown>> {
  const directory = path.join(
    runDirectory(data, workerId, runId),
    "geminidock-state",
    "tasks",
  );
  return fs
    .readdirSync(directory)
    .filter((name) => name.endsWith(".json"))
    .sort()
    .map(
      (name) =>
        JSON.parse(
          fs.readFileSync(path.join(directory, name), "utf8"),
        ) as Record<string, unknown>,
    );
}

function readSpec(
  data: string,
  workerId: string,
  runId: string,
): {
  argv: string[];
  timeoutSeconds: number | null;
  runDirectory: string;
} {
  return JSON.parse(
    fs.readFileSync(
      path.join(runDirectory(data, workerId, runId), "spec.json"),
      "utf8",
    ),
  );
}

function probeLock(lockDir: string) {
  return probeSlotLock(lockDir, 0);
}

function probeSlotLock(lockDir: string, slot: number) {
  const name =
    slot === 0
      ? "cloudcli-geminidock-worker.lock"
      : `cloudcli-geminidock-worker-${slot}.lock`;
  return spawnSync(
    "/usr/bin/lockf",
    [
      "-k",
      "-t",
      "0",
      path.join(lockDir, name),
      "/usr/bin/true",
    ],
    { encoding: "utf8" },
  );
}

function readEvents(file: string): Array<{
  event: string;
  pid: number;
  exitCode?: number;
}> {
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { event: string; pid: number });
}

function git(cwd: string, args: string[]): string {
  return execFileSync(
    "git",
    [
      "-c",
      "user.name=GeminiDock Test",
      "-c",
      "user.email=geminidock@example.test",
      "-c",
      "commit.gpgsign=false",
      "-c",
      "init.defaultBranch=main",
      ...args,
    ],
    {
      cwd,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
      },
    },
  ).trim();
}

test("geminidock settings preserve name, model, roles, default and hidden rows across saves", async (t) => {
  const root = temporaryRoot("worker-geminidock-settings-");
  const project = path.join(root, "project");
  const data = path.join(root, "data");
  fs.mkdirSync(project, { recursive: true });
  const services: WorkerService[] = [];
  t.after(async () => {
    for (const service of services) await service.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const onEnv = makeEnvironment(root, {
    CLOUDCLI_ENABLE_GEMINIDOCK_WORKER: "true",
    CLOUDCLI_GEMINIDOCK_PATH: geminidockFixture,
  });
  const on = buildService(data, onEnv, {
    geminidockLockDirectory: path.join(root, "locks"),
  });
  services.push(on);
  on.registerOwner(owner(project), "owner-token");
  assert.equal(on.settings().geminidockEnabled, true);

  const config = geminidockConfig({
    name: "dock custom",
    model: "gemini-2.5-pro",
    roles: ["testing"],
    hardTimeoutSeconds: 120,
  });
  const before = on.settings();
  const saved = on.updateSettings({
    configs: [...before.configs, config],
    defaultConfigId: config.id,
    retentionDays: 2,
  });
  assert.equal(saved.geminidockEnabled, true);
  assert.equal(saved.defaultConfigId, config.id);
  assert.equal(saved.defaultWorkerType, "geminidock");
  assert.deepEqual(
    saved.configs.find((item) => item.id === config.id),
    config,
  );
  assert.equal(saved.defaults.geminidock.model, "gemini-2.5-pro");
  assert.deepEqual(saved.roles.geminidock, ["testing"]);
  assert.equal(saved.concurrency.geminidock, 1);
  const projected = saved.configs.find((item) => item.id === config.id)!;
  assert.equal("provider" in projected, false);
  assert.equal("apiKey" in projected, false);
  await on.close();

  const off = buildService(
    data,
    makeEnvironment(root, {
      CLOUDCLI_ENABLE_GEMINIDOCK_WORKER: "false",
    }),
    { geminidockLockDirectory: path.join(root, "locks") },
  );
  services.push(off);
  off.registerOwner(owner(project), "owner-token");
  const hidden = off.settings();
  assert.equal(hidden.geminidockEnabled, false);
  assert.equal(
    hidden.configs.some((item) => item.type === "geminidock"),
    false,
  );
  assert.notEqual(hidden.defaultConfigId, config.id);
  assert.ok(
    hidden.configs.some((item) => item.id === hidden.defaultConfigId),
  );
  const visible = hidden.configs[0]!;
  const resaved = off.updateSettings({
    configs: hidden.configs.map((item) =>
      item.id === visible.id ? { ...item, name: "pi renamed" } : item,
    ),
    defaultConfigId: hidden.defaultConfigId,
    retentionDays: 3,
  });
  assert.equal(resaved.geminidockEnabled, false);
  assert.equal(
    resaved.configs.some((item) => item.type === "geminidock"),
    false,
  );
  await off.close();

  const again = buildService(data, onEnv, {
    geminidockLockDirectory: path.join(root, "locks"),
  });
  services.push(again);
  again.registerOwner(owner(project), "owner-token");
  const restored = again.settings();
  assert.equal(restored.geminidockEnabled, true);
  assert.equal(restored.defaultConfigId, config.id);
  assert.deepEqual(
    restored.configs.find((item) => item.id === config.id),
    config,
  );
  assert.equal(restored.retentionDays, 3);
});

test("geminidock rejects more than one config, including disabled configs, without deleting rows", async (t) => {
  const h = createHarness(t, "worker-geminidock-one-config-");
  const settings = h.service.settings();
  const defaultConfigId = settings.configs.find((config) => config.enabled)!.id;
  const first = geminidockConfig({
    id: "dock-first",
    name: "Dock first",
    enabled: false,
  });
  const second = geminidockConfig({
    id: "dock-second",
    name: "Dock second",
    enabled: false,
  });

  assert.throws(
    () =>
      h.service.updateSettings({
        configs: [...settings.configs, first, second],
        defaultConfigId,
      }),
    hasCode("INVALID_SETTINGS"),
  );
  assert.equal(
    h.service.settings().configs.some((config) => config.type === "geminidock"),
    false,
  );

  h.service.updateSettings({
    configs: [...settings.configs, first],
    defaultConfigId,
  });
  const before = h.service.settings().configs;
  assert.throws(
    () =>
      h.service.updateSettings({
        configs: [...before, second],
        defaultConfigId,
      }),
    hasCode("INVALID_SETTINGS"),
  );
  assert.deepEqual(h.service.settings().configs, before);
});

test("geminidock disabled capability hides config and preserves history while forbidding start and resume", requiresMacLockf, async (t) => {
  const root = temporaryRoot("worker-geminidock-off-");
  const project = path.join(root, "project");
  const data = path.join(root, "data");
  fs.mkdirSync(project, { recursive: true });
  const services: WorkerService[] = [];
  t.after(async () => {
    for (const service of services) await service.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const on = buildService(
    data,
    makeEnvironment(root, {
      CLOUDCLI_ENABLE_GEMINIDOCK_WORKER: "true",
      CLOUDCLI_GEMINIDOCK_PATH: geminidockFixture,
    }),
    { geminidockLockDirectory: path.join(root, "locks") },
  );
  services.push(on);
  on.registerOwner(owner(project), "owner-token");
  addGeminidock(on, {}, true);
  const started = await on.start(
    "owner-1",
    startInput({ type: "geminidock", requestId: "off-history-start" }),
  );
  await waitStatus(on, started.worker.id, ["completed"]);
  await on.close();

  const off = buildService(
    data,
    makeEnvironment(root, {
      CLOUDCLI_ENABLE_GEMINIDOCK_WORKER: "false",
    }),
    { geminidockLockDirectory: path.join(root, "locks") },
  );
  services.push(off);
  off.registerOwner(owner(project), "owner-token");
  assert.equal(off.settings().geminidockEnabled, false);
  assert.equal(
    off.settings().configs.some((item) => item.type === "geminidock"),
    false,
  );
  const detail = off.get(started.worker.id);
  assert.equal(detail.worker.type, "geminidock");
  assert.equal(detail.runs.length, 1);
  assert.equal(detail.runs[0]!.status, "completed");
  await assert.rejects(
    off.start(
      "owner-1",
      startInput({ type: "geminidock", requestId: "off-start" }),
    ),
    hasCode("WORKER_TYPE_DISABLED"),
  );
  await assert.rejects(
    off.start(
      "owner-1",
      startInput({
        configId: "geminidock-default",
        requestId: "off-config-start",
      }),
    ),
    hasCode("WORKER_TYPE_DISABLED"),
  );
  await assert.rejects(
    off.resume("owner-1", {
      workerId: started.worker.id,
      prompt: "again",
      requestId: "off-resume",
    }),
    hasCode("WORKER_TYPE_DISABLED"),
  );
  assert.equal(off.get(started.worker.id).runs.length, 1);
});

test("geminidock startup is strict about env and executable resolution without disabling other engines", async (t) => {
  const root = temporaryRoot("worker-geminidock-env-");
  const project = path.join(root, "project");
  const bin = path.join(root, "bin");
  fs.mkdirSync(project, { recursive: true });
  fs.mkdirSync(bin, { recursive: true });
  const pathExecutable = path.join(bin, "geminidock");
  fs.copyFileSync(geminidockFixture, pathExecutable);
  fs.chmodSync(pathExecutable, 0o755);
  const services: WorkerService[] = [];
  t.after(async () => {
    for (const service of services) await service.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  let index = 0;
  const open = (
    extra: Record<string, string | undefined>,
  ): { service: WorkerService; data: string } => {
    const data = path.join(root, `data-${index++}`);
    const service = buildService(
      data,
      makeEnvironment(root, {
        CLOUDCLI_ENABLE_GEMINIDOCK_WORKER: "true",
        CLOUDCLI_GEMINIDOCK_PATH: geminidockFixture,
        ...extra,
      }),
      { geminidockLockDirectory: path.join(root, "locks") },
    );
    service.registerOwner(owner(project), "owner-token");
    services.push(service);
    return { service, data };
  };

  for (const value of ["TRUE", "1", "yes"]) {
    const { service } = open({
      CLOUDCLI_ENABLE_GEMINIDOCK_WORKER: value,
      CLOUDCLI_GEMINIDOCK_PATH: "relative/geminidock",
    });
    assert.equal(service.settings().geminidockEnabled, false);
    await assert.rejects(
      service.start(
        "owner-1",
        startInput({ type: "geminidock", requestId: `off-${value}` }),
      ),
      hasCode("WORKER_TYPE_DISABLED"),
    );
    assert.throws(
      () =>
        service.updateSettings({
          configs: [...service.settings().configs, geminidockConfig()],
          defaultConfigId: service.settings().defaultConfigId,
        }),
      hasCode("WORKER_TYPE_DISABLED"),
    );
  }

  const nonExecutable = path.join(root, "not-executable");
  fs.writeFileSync(nonExecutable, "#!/bin/sh\nexit 0\n");
  fs.chmodSync(nonExecutable, 0o644);
  const invalidOverrides = [
    "relative/geminidock",
    path.join(root, "missing-geminidock"),
    nonExecutable,
  ];
  for (let position = 0; position < invalidOverrides.length; position++) {
    const invalid = invalidOverrides[position]!;
    const { service } = open({
      CLOUDCLI_GEMINIDOCK_PATH: invalid,
      PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
    });
    assert.equal(service.settings().geminidockEnabled, false);
    assert.equal(
      service.settings().configs.some((item) => item.type === "geminidock"),
      false,
    );
    await assert.rejects(
      service.start(
        "owner-1",
        startInput({
          type: "geminidock",
          requestId: `invalid-override-${position}`,
        }),
      ),
      hasCode("GEMINIDOCK_EXECUTABLE_INVALID"),
    );
    assert.throws(
      () =>
        service.updateSettings({
          configs: [...service.settings().configs, geminidockConfig()],
          defaultConfigId: service.settings().defaultConfigId,
        }),
      hasCode("GEMINIDOCK_EXECUTABLE_INVALID"),
    );
    if (position === 0) {
      const pi = await service.start(
        "owner-1",
        startInput({ type: "pi", requestId: "pi-still-works" }),
      );
      const done = await waitStatus(service, pi.worker.id, ["completed"]);
      assert.equal(done.latestRun?.status, "completed");
    }
  }

  const { service: emptyOverride } = open({
    CLOUDCLI_GEMINIDOCK_PATH: "   ",
    PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
  });
  assert.equal(emptyOverride.settings().geminidockEnabled, true);
  addGeminidock(emptyOverride);
  assert.equal(
    emptyOverride.settings().configs.some(
      (item) => item.type === "geminidock",
    ),
    true,
  );

  const emptyBin = path.join(root, "empty-bin");
  fs.mkdirSync(emptyBin, { recursive: true });
  const { service: missing } = open({
    CLOUDCLI_GEMINIDOCK_PATH: undefined,
    PATH: emptyBin,
  });
  assert.equal(missing.settings().geminidockEnabled, false);
  await assert.rejects(
    missing.start(
      "owner-1",
      startInput({ type: "geminidock", requestId: "missing-path" }),
    ),
    hasCode("EXECUTABLE_MISSING"),
  );
  assert.throws(
    () =>
      missing.updateSettings({
        configs: [...missing.settings().configs, geminidockConfig()],
        defaultConfigId: missing.settings().defaultConfigId,
      }),
    hasCode("EXECUTABLE_MISSING"),
  );
});

test("geminidock resolves a blank override from PATH when executing", requiresMacLockf, async (t) => {
  const root = temporaryRoot("worker-geminidock-path-exec-");
  const project = path.join(root, "project");
  const bin = path.join(root, "bin");
  fs.mkdirSync(project, { recursive: true });
  fs.mkdirSync(bin, { recursive: true });
  const pathExecutable = path.join(bin, "geminidock");
  fs.copyFileSync(geminidockFixture, pathExecutable);
  fs.chmodSync(pathExecutable, 0o755);
  const data = path.join(root, "data");
  const env = makeEnvironment(root, {
    CLOUDCLI_ENABLE_GEMINIDOCK_WORKER: "true",
    CLOUDCLI_GEMINIDOCK_PATH: "   ",
    PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
  });
  const service = buildService(data, env, {
    geminidockLockDirectory: path.join(root, "locks"),
  });
  t.after(async () => {
    await service.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  service.registerOwner(owner(project), "owner-token");
  addGeminidock(service, {}, true);
  const started = await service.start(
    "owner-1",
    startInput({ type: "geminidock", requestId: "empty-override-exec" }),
  );
  const done = await waitStatus(service, started.worker.id, ["completed"]);
  assert.equal(done.latestRun?.status, "completed");
  assert.equal(
    readSpec(data, started.worker.id, started.run.id).argv[0],
    pathExecutable,
  );
});

test("geminidock kills a hanging CLI at the exact one second hard timeout", requiresMacLockf, async (t) => {
  const h = createHarness(t, "worker-geminidock-hang-timeout-");
  h.env.TEST_GEMINIDOCK_SCENARIO = "hang";
  addGeminidock(h.service, {}, true);
  const started = await h.service.start(
    "owner-1",
    startInput({
      type: "geminidock",
      timeoutSeconds: 1,
      requestId: "dock-hang-timeout",
    }),
  );
  const failed = await waitStatus(
    h.service,
    started.worker.id,
    ["failed"],
    5000,
  );
  assert.equal(failed.latestRun?.error?.code, "TIMEOUT");
  assert.equal(
    readSpec(h.data, started.worker.id, started.run.id).timeoutSeconds,
    1,
  );
  const duration =
    Date.parse(failed.latestRun!.finishedAt!) -
    Date.parse(failed.latestRun!.startedAt!);
  assert.ok(duration >= 900, `timeout fired too early: ${duration}ms`);
  assert.ok(duration < 4000, `timeout exceeded strict 1s window: ${duration}ms`);
  assert.equal(probeLock(h.lockDir).status, 0);
});

test("geminidock marks a silent hang running and sends a timed soft reminder before its hard timeout", requiresMacLockf, async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  let now = Date.parse("2026-12-24T00:00:00.000Z");
  const h = createHarness(
    t,
    "worker-geminidock-silent-reminder-",
    { TEST_GEMINIDOCK_SCENARIO: "hang" },
    { now: () => now },
  );
  const eventLog = path.join(h.root, "events.log");
  h.env.TEST_GEMINIDOCK_EVENT_LOG = eventLog;
  addGeminidock(h.service, { hardTimeoutSeconds: 1200 }, true);
  const started = await h.service.start(
    "owner-1",
    startInput({
      type: "geminidock",
      timeoutSeconds: 1200,
      requestId: "dock-silent-reminder",
    }),
  );
  await waitFor(
    () => readEvents(eventLog),
    (events) => events.some((item) => item.event === "start"),
    5000,
  );
  const runDir = runDirectory(h.data, started.worker.id, started.run.id);
  const eventsPath = path.join(runDir, "events.log");
  assert.equal(
    fs.existsSync(eventsPath) ? fs.readFileSync(eventsPath, "utf8") : "",
    "",
    "the hanging CLI produces no output",
  );
  const running = await waitStatus(h.service, started.worker.id, ["running"], 5000);
  const run = running.latestRun!;
  assert.equal(run.status, "running");
  assert.equal(run.finishedAt, null);
  assert.equal(h.service.notifications().length, 0);

  now += 599_000;
  t.mock.timers.tick(1000);
  assert.equal(
    h.service.get(started.worker.id).worker.latestRun?.progress.softReminderSentAt,
    null,
    "no reminder before the soft budget is reached",
  );
  assert.equal(h.service.notifications().length, 0);

  now += 2_000;
  t.mock.timers.tick(1000);
  const current = h.service.get(started.worker.id).worker.latestRun!;
  assert.equal(current.status, "running", "a reminder never cancels the run");
  assert.equal(
    current.progress.softReminderSentAt,
    new Date(now).toISOString(),
  );
  assert.equal(
    current.progress.hardTimeoutAt,
    new Date(Date.parse(run.startedAt!) + 1_200_000).toISOString(),
  );
  assert.ok(Date.parse(current.progress.hardTimeoutAt!) > now);
  assert.equal(current.finishedAt, null);
  const reminders = h.service.notifications();
  assert.equal(reminders.length, 1);
  const reminder = reminders[0]!;
  assert.equal(reminder.runId, started.run.id);
  assert.equal(reminder.workerId, started.worker.id);
  assert.equal(reminder.status, "running");
  assert.equal(reminder.delivery, "pending");
  assert.equal(reminder.createdAt, new Date(now).toISOString());
  assert.match(reminder.summary, /soft budget reached \(601s elapsed/);
});

test("geminidock rejects unsupported config fields and start selections", async (t) => {
  const h = createHarness(t, "worker-geminidock-config-");
  const base = h.service.settings();
  const invalidConfigs: Array<[string, Record<string, unknown>]> = [
    ["concurrency", { ...geminidockConfig(), concurrency: 0 }],
    ["fractional concurrency", { ...geminidockConfig(), concurrency: 1.5 }],
    ["effort", { ...geminidockConfig(), effort: "low" }],
    ["provider", { ...geminidockConfig(), provider: "openai" }],
    ["apiKey", { ...geminidockConfig(), apiKey: "secret" }],
    [
      "codex",
      {
        ...geminidockConfig(),
        codex: { modelProvider: null, env: {}, legacyExtraArgs: [] },
      },
    ],
    ["agy", { ...geminidockConfig(), agy: { fallbackModel: null } }],
  ];
  for (const [name, config] of invalidConfigs) {
    assert.throws(
      () =>
        h.service.updateSettings({
          configs: [...base.configs, config as unknown as WorkerConfig],
          defaultConfigId: base.defaultConfigId,
        }),
      hasCode("INVALID_SETTINGS"),
      name,
    );
  }
  assert.equal(
    h.service.settings().configs.some((item) => item.type === "geminidock"),
    false,
  );
  const savedTwo = addGeminidock(h.service, { concurrency: 2 });
  assert.equal(
    h.service.settings().configs.find((item) => item.id === savedTwo.id)
      ?.concurrency,
    2,
  );
  h.service.updateSettings({
    configs: h.service
      .settings()
      .configs.filter((item) => item.id !== savedTwo.id),
    defaultConfigId: base.defaultConfigId,
  });
  addGeminidock(h.service);
  await assert.rejects(
    h.service.start(
      "owner-1",
      startInput({
        type: "geminidock",
        effort: "low",
        requestId: "dock-bad-effort",
      }),
    ),
    hasCode("INVALID_INPUT"),
  );
  await assert.rejects(
    h.service.start(
      "owner-1",
      startInput({
        type: "geminidock",
        provider: "openai",
        requestId: "dock-bad-provider",
      }),
    ),
    hasCode("PROVIDER_UNSUPPORTED"),
  );
});

test("geminidock rejects unsupported resume selections", requiresMacLockf, async (t) => {
  const h = createHarness(t, "worker-geminidock-resume-selection-");
  addGeminidock(h.service, {}, true);
  const started = await h.service.start(
    "owner-1",
    startInput({
      type: "geminidock",
      requestId: "dock-valid-start-before-resume-selection",
    }),
  );
  const done = await waitStatus(h.service, started.worker.id, ["completed"]);
  await assert.rejects(
    h.service.resume("owner-1", {
      workerId: done.id,
      prompt: "again",
      effort: "low",
      requestId: "dock-bad-resume-effort",
    }),
    hasCode("INVALID_INPUT"),
  );
  await assert.rejects(
    h.service.resume("owner-1", {
      workerId: done.id,
      prompt: "again",
      provider: "openai",
      requestId: "dock-bad-resume-provider",
    }),
    hasCode("PROVIDER_UNSUPPORTED"),
  );
  assert.equal(h.service.get(done.id).runs.length, 1);
});

test("geminidock serializes across independent instances and keeps queue wait outside the execution timeout", requiresMacLockf, async (t) => {
  const lockRoot = temporaryRoot("worker-geminidock-lock-");
  t.after(() => fs.rmSync(lockRoot, { recursive: true, force: true }));
  const lockDir = path.join(lockRoot, "locks");
  const eventLog = path.join(lockRoot, "events.log");
  const a = createHarness(
    t,
    "worker-geminidock-a-",
    {
      TEST_GEMINIDOCK_DELAY_MS: "2500",
      TEST_GEMINIDOCK_EVENT_LOG: eventLog,
    },
    { geminidockLockDirectory: lockDir },
  );
  const b = createHarness(
    t,
    "worker-geminidock-b-",
    { TEST_GEMINIDOCK_EVENT_LOG: eventLog },
    { geminidockLockDirectory: lockDir },
  );
  a.env.TEST_GEMINIDOCK_CAPTURE_DIR = path.join(a.root, "captures");
  b.env.TEST_GEMINIDOCK_CAPTURE_DIR = path.join(b.root, "captures");
  addGeminidock(a.service, {}, true);
  addGeminidock(b.service, {}, true);
  assert.notEqual(a.data, b.data);
  assert.notEqual(a.project, b.project);
  assert.notEqual(a.env.HOME, b.env.HOME);

  const first = await a.service.start(
    "owner-1",
    startInput({ type: "geminidock", requestId: "dock-serial-a" }),
  );
  await waitFor(() => readEvents(eventLog).length, (count) => count >= 1, 5000);
  assert.ok(
    ["starting", "running"].includes(
      a.service.get(first.worker.id).worker.latestRun?.status ?? "",
    ),
  );
  assert.equal(probeLock(lockDir).status, 75);

  const second = await b.service.start(
    "owner-1",
    startInput({
      type: "geminidock",
      timeoutSeconds: 1,
      requestId: "dock-serial-b",
    }),
  );
  await new Promise((resolve) => setTimeout(resolve, 1500));
  const queued = b.service.get(second.worker.id).worker.latestRun!;
  assert.equal(queued.status, "queued");
  assert.equal(queued.startedAt, null);
  assert.equal(queued.progress.hardTimeoutAt, null);

  const secondDone = await waitStatus(
    b.service,
    second.worker.id,
    ["completed"],
    15000,
  );
  const firstDone = await waitStatus(
    a.service,
    first.worker.id,
    ["completed"],
    15000,
  );
  const secondRun = secondDone.latestRun!;
  assert.equal(secondRun.status, "completed");
  assert.equal(secondRun.error, null);
  assert.equal(
    secondRun.progress.hardTimeoutAt,
    new Date(Date.parse(secondRun.startedAt!) + 1000).toISOString(),
  );
  assert.ok(
    Date.parse(secondRun.finishedAt!) >=
      Date.parse(firstDone.latestRun!.finishedAt!),
  );
  assert.equal(probeLock(lockDir).status, 0);

  const events = readEvents(eventLog);
  assert.deepEqual(
    events.map((item) => item.event),
    ["start", "end", "start", "end"],
  );
  const capturesA = readCaptures(path.join(a.root, "captures"));
  const capturesB = readCaptures(path.join(b.root, "captures"));
  assert.equal(capturesA.length, 1);
  assert.equal(capturesB.length, 1);
  assert.equal(events[0]!.pid, capturesA[0]!.pid);
  assert.equal(events[1]!.pid, capturesA[0]!.pid);
  assert.equal(events[2]!.pid, capturesB[0]!.pid);
  assert.equal(events[3]!.pid, capturesB[0]!.pid);
  assert.notEqual(capturesA[0]!.env.HOME, capturesB[0]!.env.HOME);
});

test("geminidock automatic admission keeps its lock through AGY quota refresh while preparing", requiresMacLockf, async (t) => {
  const lockRoot = temporaryRoot("worker-geminidock-agy-refresh-");
  t.after(() => fs.rmSync(lockRoot, { recursive: true, force: true }));
  const lockDir = path.join(lockRoot, "locks");
  const quotaExecutable = path.join(lockRoot, "fake-agy-quota.mjs");
  fs.writeFileSync(
    quotaExecutable,
    '#!/usr/bin/env node\nprocess.stdout.write(JSON.stringify({status:"SUCCESS",command:{name:"usage",data:{groups:[{name:"Gemini Models",buckets:[{window:"5h",remaining_fraction:1}]}]}}}));\n',
    { mode: 0o755 },
  );
  const first = createHarness(
    t,
    "worker-geminidock-agy-refresh-a-",
    {},
    {
      geminidockLockDirectory: lockDir,
      executablePaths: { agy: quotaExecutable },
    },
  );
  const second = createHarness(
    t,
    "worker-geminidock-agy-refresh-b-",
    {},
    { geminidockLockDirectory: lockDir },
  );
  first.service.updateSettings({
    configs: [
      geminidockConfig({
        id: "dock-auto",
        name: "Dock auto",
        roles: ["testing"],
      }),
    ],
    defaultConfigId: "dock-auto",
  });
  addGeminidock(second.service, {}, true);

  let releaseWorkspace!: () => void;
  const workspaceGate = new Promise<void>((resolve) => {
    releaseWorkspace = resolve;
  });
  const workspace = first.service.workspace;
  const originalResolve = workspace.resolve.bind(workspace);
  workspace.resolve = async (...args) => {
    await workspaceGate;
    return originalResolve(...args);
  };
  const lockPath = path.join(lockDir, "cloudcli-geminidock-worker.lock");
  fs.mkdirSync(lockDir, { recursive: true });
  fs.writeFileSync(lockPath, "previous-run");
  const starting = first.service.start(
    "owner-1",
    startInput({
      type: undefined,
      taskRole: "testing",
      requestId: "dock-auto-prepare",
    }),
  );
  try {
    assert.equal(probeLock(lockDir).status, 75);
    assert.equal(fs.readFileSync(lockPath, "utf8"), "");
    await first.service.refreshAgyQuota();
    const competing = await second.service.start(
      "owner-1",
      startInput({ type: "geminidock", requestId: "dock-auto-competing" }),
    );
    assert.equal(competing.run.status, "queued");
    assert.equal(
      second.service.get(competing.worker.id).worker.latestRun?.status,
      "queued",
    );
    releaseWorkspace();
    const started = await starting;
    await waitStatus(first.service, started.worker.id, ["completed"]);
  } finally {
    releaseWorkspace();
  }
});

test("geminidock busy OS lock routes automatic roles elsewhere and keeps locked requests queued", requiresMacLockf, async (t) => {
  const lockRoot = temporaryRoot("worker-geminidock-route-lock-");
  t.after(() => fs.rmSync(lockRoot, { recursive: true, force: true }));
  const lockDir = path.join(lockRoot, "locks");
  const holder = createHarness(
    t,
    "worker-geminidock-route-holder-",
    { TEST_GEMINIDOCK_SCENARIO: "hang" },
    { geminidockLockDirectory: lockDir },
  );
  const router = createHarness(
    t,
    "worker-geminidock-route-router-",
    { TEST_SCENARIO: "hang" },
    { geminidockLockDirectory: lockDir },
  );
  const routerOwner = {
    ...owner(router.project),
    id: "owner-2",
    parentSessionId: "parent-2",
    projectId: "project-2",
  };
  router.service.registerOwner(routerOwner, "owner-token-2");

  holder.service.updateSettings({
    configs: [
      geminidockConfig({
        id: "dock-holder",
        name: "Dock holder",
        roles: ["testing"],
      }),
    ],
    defaultConfigId: "dock-holder",
  });
  router.service.updateSettings({
    configs: [
      geminidockConfig({
        id: "dock-match",
        name: "Dock match",
        roles: ["testing"],
      }),
      piConfig({
        id: "pi-match",
        name: "Pi match",
        roles: ["testing"],
      }),
      piConfig({
        id: "pi-unrelated",
        name: "Pi unrelated",
        roles: ["development"],
      }),
    ],
    defaultConfigId: "pi-unrelated",
  });

  const prior = await router.service.start(
    "owner-2",
    startInput({
      configId: "dock-match",
      type: undefined,
      requestId: "dock-route-resume-prior",
    }),
  );
  await waitStatus(router.service, prior.worker.id, ["completed"]);
  await waitFor(() => probeLock(lockDir).status, (code) => code === 0, 5000);

  const held = await holder.service.start(
    "owner-1",
    startInput({
      configId: "dock-holder",
      type: undefined,
      taskRole: "testing",
      requestId: "dock-route-holder",
    }),
  );
  await waitStatus(holder.service, held.worker.id, ["starting", "running"]);
  await waitFor(() => probeLock(lockDir).status, (code) => code === 75, 5000);

  const automatic = await router.service.start(
    "owner-2",
    startInput({
      type: undefined,
      taskRole: "testing",
      requestId: "dock-route-next-match",
    }),
  );
  assert.equal(automatic.worker.type, "pi");
  assert.equal(automatic.worker.configId, "pi-match");
  await waitStatus(router.service, automatic.worker.id, ["running"]);

  const queued = await router.service.start(
    "owner-2",
    startInput({
      type: undefined,
      taskRole: "testing",
      requestId: "dock-route-all-full",
    }),
  );
  assert.equal(queued.worker.type, "geminidock");
  assert.equal(queued.worker.configId, "dock-match");
  assert.equal(
    router.service.get(queued.worker.id).worker.latestRun?.status,
    "queued",
  );

  const explicitConfig = await router.service.start(
    "owner-2",
    startInput({
      configId: "dock-match",
      type: undefined,
      taskRole: "testing",
      requestId: "dock-route-explicit-config",
    }),
  );
  assert.equal(explicitConfig.worker.type, "geminidock");
  assert.equal(explicitConfig.worker.configId, "dock-match");
  assert.equal(
    router.service.get(explicitConfig.worker.id).worker.latestRun?.status,
    "queued",
  );

  const explicitType = await router.service.start(
    "owner-2",
    startInput({
      type: "geminidock",
      taskRole: "testing",
      requestId: "dock-route-explicit-type",
    }),
  );
  assert.equal(explicitType.worker.type, "geminidock");
  assert.equal(explicitType.worker.configId, "dock-match");
  assert.equal(
    router.service.get(explicitType.worker.id).worker.latestRun?.status,
    "queued",
  );

  const resumed = await router.service.resume("owner-2", {
    workerId: prior.worker.id,
    prompt: "wait for the global lock",
    requestId: "dock-route-resume-wait",
  });
  assert.equal(resumed.worker.type, "geminidock");
  assert.equal(resumed.worker.configId, "dock-match");
  assert.equal(resumed.run.status, "queued");
  assert.equal(
    router.service.get(prior.worker.id).worker.latestRun?.status,
    "queued",
  );

  await router.service.cancel(
    {
      workerIds: [
        automatic.worker.id,
        queued.worker.id,
        explicitConfig.worker.id,
        explicitType.worker.id,
        prior.worker.id,
      ],
    },
    "ui",
    "owner-2",
  );
  await holder.service.cancel(
    { workerIds: [held.worker.id] },
    "ui",
    "owner-1",
  );
  await waitStatus(holder.service, held.worker.id, ["cancelled"]);
});

test("geminidock task graph reserves one automatic slot across instances and routes the next role to Pi", requiresMacLockf, async (t) => {
  const lockRoot = temporaryRoot("worker-geminidock-task-graph-lock-");
  t.after(() => fs.rmSync(lockRoot, { recursive: true, force: true }));
  const lockDir = path.join(lockRoot, "locks");
  const firstHarness = createHarness(
    t,
    "worker-geminidock-task-graph-a-",
    { TEST_GEMINIDOCK_DELAY_MS: "1000" },
    { geminidockLockDirectory: lockDir },
  );
  const secondHarness = createHarness(
    t,
    "worker-geminidock-task-graph-b-",
    {},
    { geminidockLockDirectory: lockDir },
  );
  for (const harness of [firstHarness, secondHarness])
    harness.service.updateSettings({
      configs: [
        geminidockConfig({
          id: "dock-role",
          name: "Dock role",
          roles: ["testing"],
        }),
        piConfig({
          id: "pi-role",
          name: "Pi role",
          roles: ["testing"],
        }),
        piConfig({
          id: "pi-unrelated",
          name: "Pi unrelated",
          roles: ["development"],
        }),
      ],
      defaultConfigId: "pi-unrelated",
    });
  const batch = (taskIds: string[]) => ({
    planId: "dock-task-graph",
    tasks: taskIds.map((taskId) => ({
      taskId,
      taskName: `task ${taskId}`,
      prompt: `finish ${taskId}`,
      acceptance: `${taskId} done`,
      workspace: { mode: "existing" as const },
      writePaths: [],
      taskRole: "testing" as const,
    })),
  });

  const firstSubmit = firstHarness.service.submitTasks(
    "owner-1",
    batch(["A", "C"]),
  );
  const secondSubmit = secondHarness.service.submitTasks(
    "owner-1",
    batch(["B"]),
  );
  await Promise.all([firstSubmit, secondSubmit]);

  const scope = { projectId: "project-1", parentSessionId: "parent-1" };
  const first = firstHarness.service.taskPanelResult(scope, "A");
  const sameBatch = firstHarness.service.taskPanelResult(scope, "C");
  const second = secondHarness.service.taskPanelResult(scope, "B");

  assert.ok(first.summary.workerId);
  assert.ok(sameBatch.summary.workerId);
  assert.ok(second.summary.workerId);
  assert.equal(
    firstHarness.service.get(first.summary.workerId).worker.configId,
    "dock-role",
  );
  assert.equal(
    firstHarness.service.get(sameBatch.summary.workerId).worker.configId,
    "pi-role",
  );
  assert.equal(
    secondHarness.service.get(second.summary.workerId).worker.configId,
    "pi-role",
  );
  assert.equal(first.attempts[0]?.configId, "dock-role");
  assert.equal(sameBatch.attempts[0]?.configId, "pi-role");
  assert.equal(second.attempts[0]?.configId, "pi-role");

  await waitFor(
    () => [
      firstHarness.service.taskPanelResult(scope, "A").summary.status,
      firstHarness.service.taskPanelResult(scope, "C").summary.status,
      secondHarness.service.taskPanelResult(scope, "B").summary.status,
    ],
    (statuses) => statuses.every((status) => status === "review"),
    5000,
  );
  assert.equal(
    firstHarness.service.get(first.summary.workerId).worker.latestRun?.status,
    "completed",
  );
  assert.equal(
    firstHarness.service.get(sameBatch.summary.workerId).worker.latestRun
      ?.status,
    "completed",
  );
  assert.equal(
    secondHarness.service.get(second.summary.workerId).worker.latestRun?.status,
    "completed",
  );
  assert.equal(
    firstHarness.service.taskPanelResult(scope, "A").attempts[0]?.configId,
    "dock-role",
  );
  assert.equal(
    firstHarness.service.taskPanelResult(scope, "C").attempts[0]?.configId,
    "pi-role",
  );
  assert.equal(
    secondHarness.service.taskPanelResult(scope, "B").attempts[0]?.configId,
    "pi-role",
  );
});

test("geminidock task graph @geminidock group selects only the GeminiDock task", requiresMacLockf, async (t) => {
  const h = createHarness(t, "worker-geminidock-group-", {
    TEST_SCENARIO: "hang",
    TEST_GEMINIDOCK_SCENARIO: "hang",
  });
  h.service.updateSettings({
    configs: [
      geminidockConfig({
        id: "dock-group",
        name: "Dock group",
        roles: ["testing"],
      }),
      piConfig({
        id: "pi-group",
        name: "Pi group",
        roles: ["testing"],
      }),
    ],
    defaultConfigId: "pi-group",
  });
  await h.service.submitTasks("owner-1", {
    planId: "dock-group-plan",
    tasks: ["A", "B"].map((taskId) => ({
      taskId,
      taskName: `task ${taskId}`,
      prompt: `finish ${taskId}`,
      acceptance: `${taskId} done`,
      workspace: { mode: "existing" as const },
      writePaths: [],
      taskRole: "testing" as const,
    })),
  });
  const scope = { projectId: "project-1", parentSessionId: "parent-1" };
  await waitFor(
    () =>
      ["A", "B"].map(
        (taskId) => h.service.taskPanelResult(scope, taskId).summary.status,
      ),
    (statuses) => statuses.every((status) => status === "running"),
    5000,
  );
  const dock = h.service.taskPanelResult(scope, "A").summary;
  const pi = h.service.taskPanelResult(scope, "B").summary;
  assert.equal(h.service.get(dock.workerId!).worker.type, "geminidock");
  assert.equal(h.service.get(pi.workerId!).worker.type, "pi");

  const sent = h.service.sendTaskMessage(
    "owner-1",
    "dock-group-plan",
    ["@geminidock"],
    "dock only",
  );
  assert.deepEqual(
    sent.map(({ taskId, queued, engine, delivery }) => ({
      taskId,
      queued,
      engine,
      delivery,
    })),
    [
      {
        taskId: "A",
        queued: true,
        engine: "geminidock",
        delivery: "queued",
      },
    ],
  );
});

test("geminidock refuses a symlink slot without overwriting its target", requiresMacLockf, async (t) => {
  const h = createHarness(t, "worker-geminidock-link-");
  addGeminidock(h.service);
  fs.mkdirSync(h.lockDir, { recursive: true });
  const target = path.join(h.root, "target");
  fs.writeFileSync(target, "unchanged");
  fs.symlinkSync(target, path.join(h.lockDir, "cloudcli-geminidock-worker.lock"));
  const started = await h.service.start("owner-1", startInput({ type: "geminidock" }));
  const failed = await waitStatus(h.service, started.worker.id, ["failed"]);
  assert.equal(failed.latestRun?.error?.code, "GEMINIDOCK_LOCK_FAILED");
  assert.equal(fs.readFileSync(target, "utf8"), "unchanged");
});

test("geminidock treats only lockf exit 75 as busy and reports other lockf failures", requiresMacLockf, async (t) => {
  const h = createHarness(t, "worker-geminidock-lock-error-");
  const lockPath = path.join(
    h.lockDir,
    "cloudcli-geminidock-worker.lock",
  );
  fs.mkdirSync(h.lockDir, { recursive: true });
  const created = spawnSync("/usr/bin/mkfifo", [lockPath], {
    encoding: "utf8",
  });
  assert.equal(created.status, 0, created.stderr);
  const reader = fs.openSync(lockPath, "r+");
  h.service.updateSettings({
    configs: [
      geminidockConfig({
        id: "dock-error",
        name: "Dock error",
        roles: ["testing"],
      }),
      piConfig({
        id: "pi-fallback",
        name: "Pi fallback",
        roles: ["testing"],
      }),
    ],
    defaultConfigId: "pi-fallback",
  });

  try {
    await assert.rejects(
      h.service.start(
        "owner-1",
        startInput({
          type: undefined,
          taskRole: "testing",
          requestId: "dock-lock-auto-error",
        }),
      ),
      (error: unknown) => {
        assert.ok(error instanceof WorkerFailure);
        assert.equal(error.code, "GEMINIDOCK_LOCK_FAILED");
        assert.match(error.message, /73/);
        return true;
      },
    );

    const explicit = await h.service.start(
      "owner-1",
      startInput({
        type: "geminidock",
        requestId: "dock-lock-explicit-error",
      }),
    );
    const failed = await waitStatus(
      h.service,
      explicit.worker.id,
      ["failed"],
    );
    assert.equal(failed.latestRun?.error?.code, "GEMINIDOCK_LOCK_FAILED");
    assert.match(failed.latestRun?.error?.message ?? "", /73/);
  } finally {
    fs.closeSync(reader);
  }
});

test("geminidock released OS lock restores preferred automatic role routing", requiresMacLockf, async (t) => {
  const h = createHarness(t, "worker-geminidock-route-free-", {
    TEST_GEMINIDOCK_SCENARIO: "hang",
  });
  h.service.updateSettings({
    configs: [
      geminidockConfig({
        id: "dock-first",
        name: "Dock first",
        roles: ["testing"],
      }),
      piConfig({
        id: "pi-match",
        name: "Pi match",
        roles: ["testing"],
      }),
      piConfig({
        id: "pi-unrelated",
        name: "Pi unrelated",
        roles: ["development"],
      }),
    ],
    defaultConfigId: "pi-unrelated",
  });

  const held = await h.service.start(
    "owner-1",
    startInput({
      configId: "dock-first",
      type: undefined,
      taskRole: "testing",
      requestId: "dock-route-free-holder",
    }),
  );
  await waitStatus(h.service, held.worker.id, ["starting", "running"]);
  await waitFor(() => probeLock(h.lockDir).status, (code) => code === 75, 5000);

  const busy = await h.service.start(
    "owner-1",
    startInput({
      type: undefined,
      taskRole: "testing",
      requestId: "dock-route-free-while-busy",
    }),
  );
  assert.equal(busy.worker.type, "pi");
  assert.equal(busy.worker.configId, "pi-match");
  await waitStatus(h.service, busy.worker.id, ["completed"]);

  await h.service.cancel(
    { workerIds: [held.worker.id] },
    "ui",
    "owner-1",
  );
  await waitStatus(h.service, held.worker.id, ["cancelled"]);
  await waitFor(() => probeLock(h.lockDir).status, (code) => code === 0, 5000);

  h.env.TEST_GEMINIDOCK_SCENARIO = "ok";
  const preferred = await h.service.start(
    "owner-1",
    startInput({
      type: undefined,
      taskRole: "testing",
      requestId: "dock-route-free-preferred",
    }),
  );
  assert.equal(preferred.worker.type, "geminidock");
  assert.equal(preferred.worker.configId, "dock-first");
  await waitStatus(h.service, preferred.worker.id, ["completed"]);
});

test("geminidock runs with upstream argv, per-run state, strips DONE and resumes conv_id", requiresMacLockf, async (t) => {
  const h = createHarness(t, "worker-geminidock-run-", {
    TEST_GEMINIDOCK_CONV_ID: "conv-first-1",
  });
  const capturesDir = path.join(h.root, "captures");
  h.env.TEST_GEMINIDOCK_CAPTURE_DIR = capturesDir;
  addGeminidock(
    h.service,
    { model: "gemini-2.5-pro", hardTimeoutSeconds: 120 },
    true,
  );
  const started = await h.service.start(
    "owner-1",
    startInput({
      type: "geminidock",
      prompt: "dock first run",
      timeoutSeconds: 120,
      requestId: "dock-run-first",
    }),
  );
  const firstDone = await waitStatus(h.service, started.worker.id, [
    "completed",
  ]);
  const firstRun = firstDone.latestRun!;
  const realProject = fs.realpathSync(h.project);
  const firstDir = runDirectory(h.data, started.worker.id, firstRun.id);
  const firstBrief = path.join(firstDir, "prompt.md");
  const firstStateDir = path.join(firstDir, "geminidock-state");
  assert.equal(firstRun.status, "completed");
  assert.equal(firstRun.exitCode, 0);
  assert.equal(firstRun.error, null);
  assert.equal(firstRun.usage, null);
  assert.equal(firstRun.nativeSessionId, "conv-first-1");
  assert.equal(firstRun.nativeSessionFile, null);
  assert.equal(
    firstRun.finalText,
    "状态: ok\n结果: fake geminidock conv-first-1 dock first run",
  );
  assert.equal(
    firstRun.progress.hardTimeoutAt,
    new Date(Date.parse(firstRun.startedAt!) + 120_000).toISOString(),
  );
  const firstSpec = readSpec(h.data, started.worker.id, firstRun.id);
  assert.equal(firstSpec.timeoutSeconds, 120);
  const firstCaptures = readCaptures(capturesDir);
  assert.equal(firstCaptures.length, 1);
  const firstCapture = firstCaptures[0]!;
  assert.deepEqual(firstCapture.argv, [
    "--dir",
    realProject,
    "--brief",
    firstBrief,
    "--allow-folder-menu",
    "--model",
    "gemini-2.5-pro",
    "--timeout",
    "2",
  ]);
  assert.equal(firstCapture.cwd, realProject);
  assert.equal(firstCapture.dir, realProject);
  assert.equal(firstCapture.brief, firstBrief);
  assert.equal(fs.readFileSync(firstBrief, "utf8"), "dock first run");
  assert.equal(firstCapture.prompt, "dock first run");
  assert.equal(firstCapture.model, "gemini-2.5-pro");
  assert.equal(firstCapture.timeout, 2);
  assert.equal(firstCapture.convId, null);
  assert.equal(
    firstCapture.env.GEMINI_APP_RUN_STATE_DIR,
    firstStateDir,
  );
  const firstStates = taskStates(h.data, started.worker.id, firstRun.id);
  assert.equal(firstStates.length, 1);
  assert.equal(firstStates[0]!.conv_id, "conv-first-1");
  assert.equal(firstStates[0]!.brief_src, firstBrief);
  const firstResultPath = String(firstStates[0]!.result_path);
  assert.ok(firstResultPath.startsWith(path.join(realProject, ".gemini-task")));
  assert.match(fs.readFileSync(firstResultPath, "utf8"), /\nDONE\n?$/);

  const resumed = await h.service.resume("owner-1", {
    workerId: firstDone.id,
    prompt: "dock follow up",
    model: "gemini-3.0-pro",
    timeoutSeconds: 60,
    requestId: "dock-run-resume",
  });
  const secondDone = await waitStatus(h.service, firstDone.id, ["completed"]);
  const secondRun = secondDone.latestRun!;
  assert.notEqual(resumed.run.id, firstRun.id);
  const secondDir = runDirectory(h.data, firstDone.id, secondRun.id);
  const secondBrief = path.join(secondDir, "prompt.md");
  const secondStateDir = path.join(secondDir, "geminidock-state");
  assert.equal(secondRun.nativeSessionId, "conv-first-1");
  assert.equal(secondRun.usage, null);
  assert.equal(secondRun.finalText, "状态: ok\n结果: fake geminidock conv-first-1 dock follow up");
  assert.equal(
    secondRun.progress.hardTimeoutAt,
    new Date(Date.parse(secondRun.startedAt!) + 60_000).toISOString(),
  );
  assert.equal(readSpec(h.data, firstDone.id, secondRun.id).timeoutSeconds, 60);
  const captures = readCaptures(capturesDir);
  assert.equal(captures.length, 2);
  const secondCapture = captures.find(
    (capture) => capture.prompt === "dock follow up",
  );
  assert.ok(secondCapture);
  assert.deepEqual(secondCapture.argv, [
    "--dir",
    realProject,
    "--brief",
    secondBrief,
    "--allow-folder-menu",
    "--conv-id",
    "conv-first-1",
    "--model",
    "gemini-3.0-pro",
    "--timeout",
    "1",
  ]);
  assert.equal(secondCapture.env.GEMINI_APP_RUN_STATE_DIR, secondStateDir);
  assert.notEqual(secondStateDir, firstStateDir);
  const secondStates = taskStates(h.data, firstDone.id, secondRun.id);
  assert.equal(secondStates.length, 1);
  assert.equal(secondStates[0]!.conv_id, "conv-first-1");
  assert.notEqual(secondStates[0]!.task_id, firstStates[0]!.task_id);
  assert.equal(
    fs.readFileSync(String(secondStates[0]!.result_path), "utf8").includes(
      "dock follow up",
    ),
    true,
  );
  assert.equal(h.service.get(firstDone.id).runs.length, 2);
});

test("geminidock reports failures, preserves partial 124 timeout output and releases the lock", requiresMacLockf, async (t) => {
  const h = createHarness(t, "worker-geminidock-fail-", {
    TEST_GEMINIDOCK_CONV_ID: "conv-fail-1",
  });
  addGeminidock(h.service, {}, true);
  h.env.TEST_GEMINIDOCK_SCENARIO = "fail";
  h.env.TEST_GEMINIDOCK_EXIT_CODE = "13";
  const failed = await h.service.start(
    "owner-1",
    startInput({ type: "geminidock", requestId: "dock-fail" }),
  );
  const failedDone = await waitStatus(h.service, failed.worker.id, [
    "failed",
  ]);
  assert.equal(failedDone.latestRun?.error?.code, "NATIVE_FAILED");
  assert.match(
    failedDone.latestRun?.error?.message ?? "",
    /fixture geminidock failure 13/,
  );
  assert.equal(failedDone.latestRun?.exitCode, 13);
  assert.equal(probeLock(h.lockDir).status, 0);

  h.env.TEST_GEMINIDOCK_SCENARIO = "timeout-124";
  const timed = await h.service.start(
    "owner-1",
    startInput({
      type: "geminidock",
      timeoutSeconds: 60,
      requestId: "dock-timeout",
    }),
  );
  const timedDone = await waitStatus(h.service, timed.worker.id, ["failed"]);
  assert.equal(timedDone.latestRun?.error?.code, "TIMEOUT");
  assert.equal(timedDone.latestRun?.exitCode, 124);
  assert.equal(timedDone.latestRun?.nativeSessionId, "conv-fail-1");
  assert.equal(timedDone.latestRun?.usage, null);
  assert.match(timedDone.latestRun?.finalText ?? "", /partial/);
  assert.equal(probeLock(h.lockDir).status, 0);

  h.env.TEST_GEMINIDOCK_SCENARIO = "ok";
  const recovered = await h.service.start(
    "owner-1",
    startInput({ type: "geminidock", requestId: "dock-after-timeout" }),
  );
  const recoveredDone = await waitStatus(
    h.service,
    recovered.worker.id,
    ["completed"],
  );
  assert.equal(recoveredDone.latestRun?.status, "completed");
});

test("geminidock rejects invalid result paths and conv_id protocol violations", requiresMacLockf, async (t) => {
  const h = createHarness(t, "worker-geminidock-protocol-", {
    TEST_GEMINIDOCK_CONV_ID: "conv-protocol-1",
  });
  addGeminidock(h.service, {}, true);

  for (const scenario of ["result-outside", "result-symlink"] as const) {
    h.env.TEST_GEMINIDOCK_SCENARIO = scenario;
    const started = await h.service.start(
      "owner-1",
      startInput({
        type: "geminidock",
        requestId: `dock-${scenario}`,
      }),
    );
    const done = await waitStatus(h.service, started.worker.id, ["failed"]);
    assert.equal(done.latestRun?.error?.code, "PROTOCOL_INVALID", scenario);
    assert.match(
      done.latestRun?.error?.message ?? "",
      /\.gemini-task|普通文件/,
      scenario,
    );
    assert.equal(done.latestRun?.finalText, null, scenario);
  }

  h.env.TEST_GEMINIDOCK_SCENARIO = "no-done";
  const noDone = await h.service.start(
    "owner-1",
    startInput({ type: "geminidock", requestId: "dock-no-done" }),
  );
  const noDoneDone = await waitStatus(h.service, noDone.worker.id, [
    "failed",
  ]);
  assert.equal(noDoneDone.latestRun?.error?.code, "PROTOCOL_INVALID");
  assert.match(noDoneDone.latestRun?.error?.message ?? "", /DONE/);
  assert.match(noDoneDone.latestRun?.finalText ?? "", /missing done marker/);

  h.env.TEST_GEMINIDOCK_SCENARIO = "missing-conv";
  const noConv = await h.service.start(
    "owner-1",
    startInput({ type: "geminidock", requestId: "dock-missing-conv" }),
  );
  const noConvDone = await waitStatus(h.service, noConv.worker.id, [
    "failed",
  ]);
  assert.equal(noConvDone.latestRun?.error?.code, "PROTOCOL_INVALID");
  assert.match(noConvDone.latestRun?.error?.message ?? "", /conv_id/);
  assert.equal(noConvDone.latestRun?.nativeSessionId, null);

  h.env.TEST_GEMINIDOCK_SCENARIO = "ok";
  const valid = await h.service.start(
    "owner-1",
    startInput({ type: "geminidock", requestId: "dock-valid-before-mismatch" }),
  );
  const validDone = await waitStatus(h.service, valid.worker.id, [
    "completed",
  ]);
  assert.equal(validDone.latestRun?.nativeSessionId, "conv-protocol-1");

  h.env.TEST_GEMINIDOCK_SCENARIO = "conv-mismatch";
  await h.service.resume("owner-1", {
    workerId: validDone.id,
    prompt: "resume with mismatched conv",
    requestId: "dock-conv-mismatch",
  });
  const mismatch = await waitStatus(h.service, validDone.id, ["completed"]);
  assert.match(mismatch.latestRun?.nativeSessionId ?? "", /^conv-mismatch-/);
  assert.notEqual(
    mismatch.latestRun?.nativeSessionId,
    "conv-protocol-1",
  );
  assert.match(mismatch.latestRun?.finalText ?? "", /^状态: ok/);
  assert.equal(h.service.get(validDone.id).runs.length, 2);
});

test("geminidock cancellation stops the process, releases the lock and allows a follow-up run", requiresMacLockf, async (t) => {
  const h = createHarness(t, "worker-geminidock-cancel-", {
    TEST_GEMINIDOCK_CONV_ID: "conv-cancel-1",
  });
  const eventLog = path.join(h.root, "events.log");
  h.env.TEST_GEMINIDOCK_EVENT_LOG = eventLog;
  h.env.TEST_GEMINIDOCK_SCENARIO = "hang";
  addGeminidock(h.service, {}, true);
  const started = await h.service.start(
    "owner-1",
    startInput({ type: "geminidock", requestId: "dock-cancel" }),
  );
  await waitFor(() => readEvents(eventLog).length, (count) => count >= 1, 5000);
  assert.ok(
    ["starting", "running"].includes(
      h.service.get(started.worker.id).worker.latestRun?.status ?? "",
    ),
  );
  assert.equal(probeLock(h.lockDir).status, 75);
  await h.service.cancel({ workerIds: [started.worker.id] }, "ui", "owner-1");
  const cancelled = await waitStatus(h.service, started.worker.id, [
    "cancelled",
  ]);
  assert.equal(cancelled.latestRun?.status, "cancelled");
  assert.equal(cancelled.latestRun?.error?.code, "CANCELLED");
  assert.ok(cancelled.latestRun?.finishedAt);
  assert.equal(probeLock(h.lockDir).status, 0);
  await waitFor(
    () => readEvents(eventLog).filter((item) => item.event === "end").length,
    (count) => count >= 1,
    5000,
  );
  assert.equal(readEvents(eventLog).at(-1)?.exitCode, 130);

  h.env.TEST_GEMINIDOCK_SCENARIO = "ok";
  const followUp = await h.service.start(
    "owner-1",
    startInput({ type: "geminidock", requestId: "dock-after-cancel" }),
  );
  const followUpDone = await waitStatus(
    h.service,
    followUp.worker.id,
    ["completed"],
  );
  assert.equal(followUpDone.latestRun?.status, "completed");
});

test("geminidock worktree artifacts are preserved and block unsafe cleanup", requiresMacLockf, async (t) => {
  const h = createHarness(t, "worker-geminidock-worktree-", {
    TEST_GEMINIDOCK_CONV_ID: "conv-worktree-1",
  });
  git(h.project, ["init", "-q"]);
  fs.writeFileSync(path.join(h.project, "README.md"), "base\n");
  git(h.project, ["add", "-A"]);
  git(h.project, ["commit", "-qm", "base"]);
  addGeminidock(h.service, {}, true);
  const started = await h.service.start(
    "owner-1",
    startInput({
      type: "geminidock",
      prompt: "worktree task",
      workspace: { mode: "worktree" },
      requestId: "dock-worktree",
    }),
  );
  const done = await waitStatus(h.service, started.worker.id, ["completed"]);
  const worker = done;
  assert.equal(worker.workspace.mode, "worktree");
  assert.equal(worker.workspace.createdByPlugin, true);
  assert.match(
    done.latestRun?.finalText ?? "",
    /fake geminidock conv-worktree-1 worktree task/,
  );
  const taskRoot = path.join(worker.cwd, ".gemini-task");
  assert.equal(fs.existsSync(taskRoot), true);
  const taskFiles = fs.readdirSync(taskRoot);
  assert.equal(taskFiles.length, 1);
  assert.equal(
    fs.existsSync(path.join(taskRoot, taskFiles[0]!, "result.md")),
    true,
  );
  await assert.rejects(
    h.service.cleanup({ workerId: worker.id }),
    hasCode("WORKTREE_DIRTY"),
  );
  assert.equal(fs.existsSync(worker.cwd), true);
  assert.equal(fs.existsSync(taskRoot), true);

  fs.rmSync(taskRoot, { recursive: true, force: true });
  await h.service.cleanup({ workerId: worker.id });
  assert.equal(fs.existsSync(worker.cwd), false);
  assert.match(
    git(h.project, ["branch", "--list", worker.workspace.branch!]),
    /cloudcli-worker\//,
  );
  assert.equal(h.service.get(worker.id).runs.length, 1);
});

test("geminidock limit 2 runs two across instances/projects, refills released slots, and honors lowered high slots", requiresMacLockf, async (t) => {
  const lockRoot = temporaryRoot("worker-geminidock-conc2-");
  t.after(() => fs.rmSync(lockRoot, { recursive: true, force: true }));
  const lockDir = path.join(lockRoot, "locks");
  const eventLog = path.join(lockRoot, "events.log");
  const a = createHarness(
    t,
    "worker-geminidock-conc2-a-",
    {
      TEST_GEMINIDOCK_SCENARIO: "hang",
      TEST_GEMINIDOCK_EVENT_LOG: eventLog,
      TEST_GEMINIDOCK_CAPTURE_DIR: path.join(lockRoot, "caps"),
    },
    { geminidockLockDirectory: lockDir },
  );
  const b = createHarness(
    t,
    "worker-geminidock-conc2-b-",
    {
      TEST_GEMINIDOCK_SCENARIO: "hang",
      TEST_GEMINIDOCK_EVENT_LOG: eventLog,
      TEST_GEMINIDOCK_CAPTURE_DIR: path.join(lockRoot, "caps"),
    },
    { geminidockLockDirectory: lockDir },
  );
  addGeminidock(a.service, { concurrency: 2 }, true);
  addGeminidock(b.service, { concurrency: 2 }, true);
  assert.notEqual(a.project, b.project);
  assert.notEqual(a.data, b.data);

  const first = await a.service.start(
    "owner-1",
    startInput({ type: "geminidock", requestId: "conc2-a1" }),
  );
  await waitStatus(a.service, first.worker.id, ["running"]);
  assert.equal(probeSlotLock(lockDir, 0).status, 75);
  assert.equal(probeSlotLock(lockDir, 1).status, 0);

  const second = await b.service.start(
    "owner-1",
    startInput({ type: "geminidock", requestId: "conc2-b1" }),
  );
  await waitStatus(b.service, second.worker.id, ["running"]);
  assert.equal(probeSlotLock(lockDir, 0).status, 75);
  assert.equal(probeSlotLock(lockDir, 1).status, 75);

  const third = await b.service.start(
    "owner-1",
    startInput({ type: "geminidock", requestId: "conc2-b2" }),
  );
  await new Promise((resolve) => setTimeout(resolve, 1200));
  assert.equal(b.service.get(third.worker.id).worker.latestRun?.status, "queued");
  assert.equal(readEvents(eventLog).filter((e) => e.event === "start").length, 2);

  await a.service.cancel({ workerIds: [first.worker.id] }, "ui", "owner-1");
  await waitStatus(a.service, first.worker.id, ["cancelled"]);
  await waitStatus(b.service, third.worker.id, ["running"]);
  assert.equal(probeSlotLock(lockDir, 0).status, 75);
  assert.equal(probeSlotLock(lockDir, 1).status, 75);
  const captures = await waitFor(
    () => readCaptures(path.join(lockRoot, "caps")),
    (items) => items.length >= 3,
    5000,
  );
  assert.equal(captures.length, 3);
  assert.ok(captures.every((capture) => capture.lockFdOpen));

  await b.service.cancel({ workerIds: [third.worker.id] }, "ui", "owner-1");
  await waitStatus(b.service, third.worker.id, ["cancelled"]);
  await waitFor(() => probeSlotLock(lockDir, 0).status, (code) => code === 0, 5000);
  assert.equal(probeSlotLock(lockDir, 1).status, 75);

  // Only high slot 1 remains occupied; lowering to 1 must still queue a new run even with slot 0 free.
  addGeminidock(a.service, { concurrency: 1 }, true);
  addGeminidock(b.service, { concurrency: 1 }, true);
  const lowered = await a.service.start(
    "owner-1",
    startInput({ type: "geminidock", requestId: "conc2-lowered" }),
  );
  await new Promise((resolve) => setTimeout(resolve, 1200));
  assert.equal(a.service.get(lowered.worker.id).worker.latestRun?.status, "queued");
  assert.equal(probeSlotLock(lockDir, 0).status, 0);

  addGeminidock(a.service, { concurrency: 2 }, true);
  await waitStatus(a.service, lowered.worker.id, ["running"]);
  assert.equal(probeSlotLock(lockDir, 0).status, 75);
  assert.equal(probeSlotLock(lockDir, 1).status, 75);

  await b.service.cancel({ workerIds: [second.worker.id] }, "ui", "owner-1");
  await a.service.cancel({ workerIds: [lowered.worker.id] }, "ui", "owner-1");
  await Promise.all([
    waitStatus(b.service, second.worker.id, ["cancelled"]),
    waitStatus(a.service, lowered.worker.id, ["cancelled"]),
  ]);
  await waitFor(() => probeLock(lockDir).status, (code) => code === 0, 5000);
  assert.equal(probeSlotLock(lockDir, 1).status, 0);
});

test("geminidock limit 2 automatic role routing reserves slots and falls back when full", requiresMacLockf, async (t) => {
  const h = createHarness(t, "worker-geminidock-auto2-", {
    TEST_GEMINIDOCK_DELAY_MS: "1500",
  });
  h.service.updateSettings({
    configs: [
      geminidockConfig({
        id: "dock-auto2",
        name: "Dock auto 2",
        roles: ["testing"],
        concurrency: 2,
      }),
      piConfig({ id: "pi-match2", name: "Pi match 2", roles: ["testing"] }),
    ],
    defaultConfigId: "pi-match2",
  });

  const one = await h.service.start(
    "owner-1",
    startInput({
      type: undefined,
      taskRole: "testing",
      requestId: "auto2-1",
    }),
  );
  assert.equal(one.worker.type, "geminidock");
  await waitStatus(h.service, one.worker.id, ["running"]);
  assert.equal(probeSlotLock(h.lockDir, 0).status, 75);

  const two = await h.service.start(
    "owner-1",
    startInput({
      type: undefined,
      taskRole: "testing",
      requestId: "auto2-2",
    }),
  );
  assert.equal(two.worker.type, "geminidock");
  await waitStatus(h.service, two.worker.id, ["running"]);
  assert.equal(probeSlotLock(h.lockDir, 1).status, 75);

  const three = await h.service.start(
    "owner-1",
    startInput({
      type: undefined,
      taskRole: "testing",
      requestId: "auto2-3",
    }),
  );
  assert.equal(three.worker.type, "pi");
  assert.equal(three.worker.configId, "pi-match2");
  await Promise.all([
    waitStatus(h.service, one.worker.id, ["completed"]),
    waitStatus(h.service, two.worker.id, ["completed"]),
    waitStatus(h.service, three.worker.id, ["completed"]),
  ]);
  assert.equal(probeLock(h.lockDir).status, 0);
  assert.equal(probeSlotLock(h.lockDir, 1).status, 0);
});

test("geminidock concurrent starts never exceed limit 1 across shared lock slots", requiresMacLockf, async (t) => {
  const lockRoot = temporaryRoot("worker-geminidock-race-");
  t.after(() => fs.rmSync(lockRoot, { recursive: true, force: true }));
  const lockDir = path.join(lockRoot, "locks");
  const a = createHarness(
    t,
    "worker-geminidock-race-a-",
    { TEST_GEMINIDOCK_SCENARIO: "hang" },
    { geminidockLockDirectory: lockDir },
  );
  const b = createHarness(
    t,
    "worker-geminidock-race-b-",
    { TEST_GEMINIDOCK_SCENARIO: "hang" },
    { geminidockLockDirectory: lockDir },
  );
  addGeminidock(a.service, { concurrency: 1 }, true);
  addGeminidock(b.service, { concurrency: 1 }, true);

  const fromA = [
    a.service.start("owner-1", startInput({ type: "geminidock", requestId: "race-a1" })),
    a.service.start("owner-1", startInput({ type: "geminidock", requestId: "race-a2" })),
  ];
  const fromB = [
    b.service.start("owner-1", startInput({ type: "geminidock", requestId: "race-b1" })),
    b.service.start("owner-1", startInput({ type: "geminidock", requestId: "race-b2" })),
  ];
  const [startedA, startedB] = await Promise.all([
    Promise.all(fromA),
    Promise.all(fromB),
  ]);
  await waitFor(() => probeLock(lockDir).status, (code) => code === 75, 5000);
  await new Promise((resolve) => setTimeout(resolve, 1500));
  const statuses = [
    ...startedA.map((item) => a.service.get(item.worker.id).worker.latestRun?.status),
    ...startedB.map((item) => b.service.get(item.worker.id).worker.latestRun?.status),
  ];
  assert.equal(
    statuses.filter((status) => status === "starting" || status === "running").length,
    1,
    `expected exactly 1 active run under limit 1, got ${statuses.join(",")}`,
  );
  assert.equal(probeSlotLock(lockDir, 1).status, 0);
  await Promise.all(startedA.map((item) => a.service.cancel({ workerIds: [item.worker.id] }, "ui", "owner-1")));
  await Promise.all(startedB.map((item) => b.service.cancel({ workerIds: [item.worker.id] }, "ui", "owner-1")));
  await waitFor(() => probeLock(lockDir).status, (code) => code === 0, 5000);
});

function insertUnknownRun(h: Harness, seedWorkerId: string, seedRunId: string, idSuffix: string) {
  const worker = h.service.get(seedWorkerId).worker;
  const baseRun = h.service.store.run(seedRunId)!;
  h.service.store.createWorker(
    { ...worker, id: `unk-worker-${idSuffix}`, configId: `geminidock-sim-${idSuffix}`, latestRun: null },
    {
      ...baseRun,
      id: `unk-run-${idSuffix}`,
      workerId: `unk-worker-${idSuffix}`,
      status: "unknown",
      finishedAt: null,
      exitCode: null,
    },
    `req-unk-${idSuffix}`,
    `req-unk-${idSuffix}`,
    "start",
    "fp",
  );
}

test("geminidock counts a surviving guardian and its restart unknown once at limit 2", requiresMacLockf, async (t) => {
  const h = createHarness(t, "worker-geminidock-restart-", {
    TEST_GEMINIDOCK_SCENARIO: "hang",
  });
  addGeminidock(h.service, { concurrency: 2 });
  const first = await h.service.start("owner-1", startInput({ type: "geminidock" }));
  await waitStatus(h.service, first.worker.id, ["running"]);

  // Recover the same database with fresh in-memory state, leaving the original guardian alive.
  const restarted = buildService(h.data, h.env, { geminidockLockDirectory: h.lockDir });
  try {
    restarted.recoverFromDisk();
    assert.equal(restarted.store.run(first.run.id)?.status, "unknown");
    assert.equal(probeLock(h.lockDir).status, 75);
    // A different parent keeps the third run below its per-parent limit.
    restarted.registerOwner(
      { ...owner(h.project), id: "owner-2", parentSessionId: "parent-2" },
      "token-2",
    );
    const second = await restarted.start("owner-2", startInput({ type: "geminidock" }));
    await waitStatus(restarted, second.worker.id, ["running"], 5000);
    assert.equal(probeSlotLock(h.lockDir, 1).status, 75);
    const third = await restarted.start("owner-2", startInput({ type: "geminidock" }));
    assert.equal(third.run.status, "queued");
    assert.equal(restarted.store.run(first.run.id)?.status, "unknown");
    assert.equal(probeLock(h.lockDir).status, 75);
    await restarted.cancel({ workerIds: [second.worker.id] }, "ui", "owner-2");
    await waitStatus(restarted, third.worker.id, ["running"]);
  } finally {
    await h.service.cancel({ workerIds: [first.worker.id] }, "ui", "owner-1");
    await restarted.close();
  }
});

test("geminidock counts an unknown separately when another instance reuses its slot", requiresMacLockf, async (t) => {
  const h = createHarness(t, "worker-geminidock-reuse-");
  addGeminidock(h.service, { concurrency: 2 });
  const seed = await h.service.start("owner-1", startInput({ type: "geminidock" }));
  await waitStatus(h.service, seed.worker.id, ["completed"]);
  insertUnknownRun(h, seed.worker.id, seed.run.id, "reuse");
  const lockPath = path.join(h.lockDir, "cloudcli-geminidock-worker.lock");
  fs.writeFileSync(lockPath, "unk-run-reuse");

  const other = createHarness(t, "worker-geminidock-other-", {
    TEST_GEMINIDOCK_SCENARIO: "hang",
  }, { geminidockLockDirectory: h.lockDir });
  addGeminidock(other.service, { concurrency: 2 });
  const held = await other.service.start("owner-1", startInput({ type: "geminidock" }));
  await waitStatus(other.service, held.worker.id, ["running"]);
  assert.equal(probeLock(h.lockDir).status, 75);
  assert.equal(fs.readFileSync(lockPath, "utf8"), held.run.id);
  const waiting = await h.service.start("owner-1", startInput({ type: "geminidock" }));
  assert.equal(waiting.run.status, "queued");
  h.service.recover({ workerId: "unk-worker-reuse", confirmedStopped: true, notes: "stopped" });
  await waitStatus(h.service, waiting.worker.id, ["completed"]);
});

test("geminidock counts local unknown runs without fds toward global limit", requiresMacLockf, async (t) => {
  const h = createHarness(t, "worker-geminidock-unknown-occupy-");
  addGeminidock(h.service, { concurrency: 2 });
  const dockId = h.service.settings().configs.find((c) => c.type === "geminidock")!.id;
  const seed = await h.service.start(
    "owner-1",
    startInput({ configId: dockId, type: "geminidock", requestId: "unk-seed" }),
  );
  await waitStatus(h.service, seed.worker.id, ["completed"]);
  insertUnknownRun(h, seed.worker.id, seed.run.id, "a");
  insertUnknownRun(h, seed.worker.id, seed.run.id, "b");

  const queued = await h.service.start(
    "owner-1",
    startInput({ configId: dockId, type: "geminidock", requestId: "unk-blocked" }),
  );
  await new Promise((resolve) => setTimeout(resolve, 1200));
  assert.equal(h.service.get(queued.worker.id).worker.latestRun?.status, "queued");

  const row = h.service.store.run("unk-run-a")!;
  h.service.store.saveRun({ ...row, status: "completed", finishedAt: new Date().toISOString() });
  await waitStatus(h.service, queued.worker.id, ["running"]);
  await h.service.cancel({ workerIds: [queued.worker.id] }, "ui", "owner-1");
  await waitStatus(h.service, queued.worker.id, ["cancelled"]);
});
