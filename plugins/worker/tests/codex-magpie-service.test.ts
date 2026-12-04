import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import type { WorkerConfig, WorkerRun } from "../shared/contracts.js";
import {
  agyAcpFixture,
  agyFixture,
  codexFixture,
  codexMagpieFixture,
  createService,
  environment,
  guardianSource,
  owner,
  piFixture,
  startInput,
  temporaryRoot,
  tsxLoader,
  waitFor,
  waitStatus,
} from "./helpers.js";
import { WorkerService } from "../server/service.js";

function magpieConfig(overrides: Partial<WorkerConfig> = {}): WorkerConfig {
  return {
    id: "codex-magpie-default",
    name: "codex-magpie#1",
    type: "codex-magpie",
    enabled: true,
    roles: [],
    concurrency: 3,
    hardTimeoutSeconds: 600,
    model: null,
    effort: null,
    ...overrides,
  };
}

function settingsWithMagpie(
  service: ReturnType<typeof createService>["service"],
  overrides: Partial<WorkerConfig> = {},
) {
  const current = service.settings();
  return service.updateSettings({
    configs: [...current.configs, magpieConfig(overrides)],
    defaultConfigId: current.defaultConfigId,
  });
}

function inbound(logFile: string): Array<Record<string, unknown>> {
  if (!fs.existsSync(logFile)) return [];
  return fs
    .readFileSync(logFile, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function methodCalls(logFile: string, method: string) {
  return inbound(logFile).filter((message) => message.method === method);
}

function specFor(data: string, workerId: string, run: WorkerRun) {
  return JSON.parse(
    fs.readFileSync(path.join(data, "logs", workerId, run.id, "spec.json"), "utf8"),
  ) as { argv: string[]; cwd: string; codexAppServer: Record<string, unknown> };
}

function evidenceFor(data: string, workerId: string, run: WorkerRun) {
  return JSON.parse(
    fs.readFileSync(path.join(data, "logs", workerId, run.id, "final.json"), "utf8"),
  ) as Record<string, unknown>;
}

type BootLog = {
  at: number;
  pid: number;
  argv: string[];
  codexHome: string | null;
};

function bootLogFor(file: string): BootLog[] {
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as BootLog);
}

function guardianDirectories(data: string): string[] {
  const root = path.join(data, "codex-magpie-guardian");
  if (!fs.existsSync(root)) return [];
  return fs.readdirSync(root);
}

test("codex-magpie launches a dedicated app-server with fixed argv and run-scoped usage", async (t) => {
  const root = temporaryRoot("worker-magpie-launch-");
  const logFile = path.join(root, "app-server.log");
  const skillPath = path.join(
    root,
    "home",
    ".agents",
    "skills",
    "cloudcli-workers",
    "SKILL.md",
  );
  const { service, project, data } = createService(t, root, { TEST_LOG: logFile });
  settingsWithMagpie(service);
  const started = await service.start(
    "owner-1",
    startInput({
      type: "codex-magpie",
      configId: "codex-magpie-default",
      requestId: "magpie-launch",
    }),
  );
  const worker = await waitStatus(service, started.worker.id, ["completed"], 15000);
  const run = worker.latestRun!;
  assert.equal(run.provider, "magpie");
  assert.equal(run.nativeSessionId, "thread-1");
  assert.equal(run.finalText, "magpie answer thread-1");
  assert.deepEqual(run.usage, {
    inputTokens: 100,
    outputTokens: 25,
    cacheReadTokens: 40,
    cacheWriteTokens: 10,
    totalTokens: 130,
    scope: "run",
    partial: false,
  });
  assert.equal(run.home, path.join(root, "codex-home"));
  assert.equal(run.sessionsRoot, path.join(root, "codex-home", "sessions"));

  const spec = specFor(data, worker.id, run);
  assert.ok(spec.argv[0].endsWith("codex-app-server.mjs"));
  assert.deepEqual(spec.argv.slice(1), [
    "app-server",
    "-c",
    'model_provider="magpie"',
    "-c",
    "thread_unload_delay_secs=0",
    "-c",
    'model_catalog_json="/Users/agent/.codex/magpie-models.json"',
    "-c",
    `skills.config=[\n  { path = ${JSON.stringify(skillPath)}, enabled = false }\n]`,
  ]);
  assert.equal(spec.cwd, project);
  assert.deepEqual(spec.codexAppServer, {
    threadSource: "cloudcli_worker_codex_magpie",
    threadId: null,
  });

  const initialize = methodCalls(logFile, "initialize")[0]!;
  const initializeParams = initialize.params as {
    capabilities: { experimentalApi: boolean };
    clientInfo: { name: string; title: string; version: string };
  };
  assert.equal(initializeParams.capabilities.experimentalApi, true);
  assert.deepEqual(initializeParams.clientInfo, {
    name: "cloudcli-codex",
    title: "CloudCLI Worker",
    version: "1.0.0",
  });
  const start = methodCalls(logFile, "thread/start")[0]!;
  assert.equal((start.params as Record<string, unknown>).threadSource, "cloudcli_worker_codex_magpie");
  const turn = methodCalls(logFile, "turn/start")[0]!;
  assert.equal((turn.params as Record<string, unknown>).threadId, "thread-1");
  assert.equal(evidenceFor(data, worker.id, run).sessionClosed, true);
});

test("codex-magpie names initialize from CLOUDCLI_USER and defaults when empty", async (t) => {
  for (const [label, user, expected] of [
    ["set", "alice", "cloudcli-codex-alice"],
    ["empty", "", "cloudcli-codex"],
  ] as const) {
    const root = temporaryRoot(`worker-magpie-user-${label}-`);
    const logFile = path.join(root, "app-server.log");
    const { service } = createService(t, root, {
      TEST_LOG: logFile,
      CLOUDCLI_USER: user,
    });
    settingsWithMagpie(service);
    const started = await service.start(
      "owner-1",
      startInput({ type: "codex-magpie", requestId: `magpie-user-${label}` }),
    );
    await waitStatus(service, started.worker.id, ["completed"], 15000);
    const initialize = methodCalls(logFile, "initialize")[0]!;
    assert.equal(
      (initialize.params as { clientInfo: { name: string } }).clientInfo.name,
      expected,
    );
  }
});

test("codex-magpie rejects a thread it did not create and never starts a turn", async (t) => {
  const root = temporaryRoot("worker-magpie-source-");
  const logFile = path.join(root, "app-server.log");
  const { service } = createService(t, root, {
    TEST_LOG: logFile,
    TEST_SCENARIO: "wrong-source",
  });
  settingsWithMagpie(service);
  const started = await service.start(
    "owner-1",
    startInput({ type: "codex-magpie", requestId: "magpie-source" }),
  );
  const worker = await waitStatus(service, started.worker.id, ["failed"], 15000);
  assert.match(worker.latestRun!.error!.message, /threadSource/);
  // A created-but-rejected thread is a native run failure, not a protocol violation.
  assert.equal(worker.latestRun!.error!.code, "NATIVE_FAILED");
  assert.equal(methodCalls(logFile, "turn/start").length, 0);
});

test("codex-magpie releases a failed startup lease so the retry can idle out", async (t) => {
  const root = temporaryRoot("worker-magpie-setup-failure-");
  const logFile = path.join(root, "app-server.log");
  const { service, data, env } = createService(t, root, {
    TEST_LOG: logFile,
    TEST_SCENARIO: "setup-error",
    CLOUDCLI_WORKER_ACP_IDLE_TIMEOUT_SECONDS: "1",
  });
  settingsWithMagpie(service);
  const failed = await service.start(
    "owner-1",
    startInput({ type: "codex-magpie", requestId: "magpie-setup-failure-1" }),
  );
  await waitStatus(service, failed.worker.id, ["failed"], 15000);
  await waitFor(() => guardianDirectories(data).length, (count) => count === 0, 5000);

  env.TEST_SCENARIO = "ok";
  const retried = await service.start(
    "owner-1",
    startInput({ type: "codex-magpie", requestId: "magpie-setup-failure-2" }),
  );
  const completed = await waitStatus(service, retried.worker.id, ["completed"], 15000);
  assert.equal(completed.latestRun!.nativeSessionId, "thread-1");
  // The retry must release its own lease too; otherwise the shared slot stays occupied forever.
  await waitFor(() => guardianDirectories(data).length, (count) => count === 0, 5000);
});

test("codex-magpie refuses a new app-server after an unconfirmed handshake exit", async (t) => {
  const root = temporaryRoot("worker-magpie-unconfirmed-setup-");
  // The guardian dies before writing final evidence, so the failed handshake cannot confirm that
  // its process group is gone. The slot must block rather than starting a second app-server.
  const { service } = createService(t, root, {}, {
    guardianCommand: [process.execPath, "--eval", "process.exit(0)"],
  });
  settingsWithMagpie(service);
  const failed = await service.start(
    "owner-1",
    startInput({ type: "codex-magpie", requestId: "magpie-unconfirmed-setup-1" }),
  );
  await waitStatus(service, failed.worker.id, ["failed"], 5000);
  const blocked = await service.start(
    "owner-1",
    startInput({ type: "codex-magpie", requestId: "magpie-unconfirmed-setup-2" }),
  );
  const blockedWorker = await waitStatus(service, blocked.worker.id, ["failed"], 5000);
  assert.match(
    blockedWorker.latestRun!.error!.message,
    /未能确认退出，拒绝启动新进程/,
  );
  assert.equal(blockedWorker.latestRun!.error!.code, "ACP_TRANSPORT_CLOSED");
});

test("codex-magpie passes saved overrides with the fixed catalog before the worker skill", async (t) => {
  const root = temporaryRoot("worker-magpie-extra-args-");
  const bootLog = path.join(root, "boot.log");
  const skillPath = path.join(
    root,
    "home",
    ".agents",
    "skills",
    "cloudcli-workers",
    "SKILL.md",
  );
  const { service, data } = createService(t, root, { TEST_BOOT_LOG: bootLog });
  const catalogOverride = 'model_catalog_json="/tmp/local models=custom.json"';
  const extraArgs = "model_context_window=950000\n" + catalogOverride;
  const current = service.settings();
  service.updateSettings({
    configs: [...current.configs, magpieConfig()],
    defaultConfigId: current.defaultConfigId,
    codexMagpieExtraArgs: extraArgs,
  });
  const started = await service.start(
    "owner-1",
    startInput({
      type: "codex-magpie",
      configId: "codex-magpie-default",
      requestId: "magpie-extra-args",
    }),
  );
  const worker = await waitStatus(service, started.worker.id, ["completed"], 15000);
  const spec = specFor(data, worker.id, worker.latestRun!);
  assert.deepEqual(spec.argv.slice(1), [
    "app-server",
    "-c",
    "model_context_window=950000",
    "-c",
    catalogOverride,
    "-c",
    'model_provider="magpie"',
    "-c",
    "thread_unload_delay_secs=0",
    "-c",
    'model_catalog_json="/Users/agent/.codex/magpie-models.json"',
    "-c",
    `skills.config=[\n  { path = ${JSON.stringify(skillPath)}, enabled = false }\n]`,
  ]);
  assert.deepEqual(bootLogFor(bootLog)[0]?.argv, spec.argv.slice(1));
  assert.equal(service.settings().codexMagpieExtraArgs, extraArgs);
});

test("codex-magpie settles an unconfirmed turn from its guardian generation and keeps serving", async (t) => {
  const root = temporaryRoot("worker-magpie-generation-");
  const logFile = path.join(root, "app-server.log");
  const { service, data, env } = createService(t, root, {
    TEST_LOG: logFile,
    TEST_SCENARIO: "cancel",
    CLOUDCLI_WORKER_ACP_IDLE_TIMEOUT_SECONDS: "1",
  });
  settingsWithMagpie(service);
  const started = await service.start(
    "owner-1",
    startInput({ type: "codex-magpie", requestId: "magpie-generation-1" }),
  );
  const running = await waitStatus(service, started.worker.id, ["running"], 15000);
  const run = running.latestRun!;
  const runDirectory = path.join(data, "logs", started.worker.id, run.id);
  const spec = JSON.parse(
    fs.readFileSync(path.join(runDirectory, "spec.json"), "utf8"),
  ) as { acp: { generationId: string } };
  const startedAt = new Date().toISOString();
  // A crash can lose the per-run final while the guardian still records its exact generation.
  fs.writeFileSync(
    path.join(runDirectory, "final.json"),
    JSON.stringify({
      kind: "acp_session",
      reason: "timeout",
      exitCode: 0,
      signal: null,
      startedAt,
      finishedAt: new Date().toISOString(),
      sessionClosed: false,
      promptStarted: true,
      groupExited: true,
      error: "per-run timeout",
    }),
  );
  const generationDirectory = path.join(
    data,
    "codex-magpie-guardian",
    spec.acp.generationId,
  );
  fs.mkdirSync(generationDirectory, { recursive: true });
  fs.writeFileSync(
    path.join(generationDirectory, "final.json"),
    JSON.stringify({
      reason: "exit",
      exitCode: null,
      signal: "SIGKILL",
      startedAt,
      finishedAt: new Date().toISOString(),
      groupExited: true,
      error: null,
    }),
  );
  const merged = (
    service as unknown as {
      readEvidence(runId: string): {
        sessionClosed?: boolean;
        reason?: string;
        exitCode?: number | null;
        promptStarted?: boolean;
        error?: string;
      } | null;
    }
  ).readEvidence(run.id)!;
  assert.equal(merged.sessionClosed, true);
  // Only the confirmation fields are added; the per-run outcome remains authoritative.
  assert.equal(merged.reason, "timeout");
  assert.equal(merged.exitCode, 0);
  assert.equal(merged.promptStarted, true);
  assert.equal(merged.error, "per-run timeout");

  // Cancellation releases the active handle, and recovery must settle the run from the generation
  // instead of leaving it unknown and blocking the shared slot.
  await service.cancel({ workerIds: [started.worker.id] });
  const settled = await waitStatus(service, started.worker.id, ["cancelled", "failed"], 15000);
  assert.notEqual(settled.latestRun!.status, "unknown");
  await waitFor(() => guardianDirectories(data).length, (count) => count === 0, 5000);

  env.TEST_SCENARIO = "ok";
  await service.resume("owner-1", {
    workerId: started.worker.id,
    prompt: "after crash",
    requestId: "magpie-generation-2",
  });
  const resumed = await waitStatus(service, started.worker.id, ["completed"], 15000);
  assert.equal(resumed.latestRun!.nativeSessionId, "thread-1");
  assert.equal(methodCalls(logFile, "thread/resume").length, 1);
});

test("codex-magpie confirms group exit when the service force-closes a running turn", async (t) => {
  const root = temporaryRoot("worker-magpie-close-");
  const logFile = path.join(root, "app-server.log");
  const { service, data } = createService(t, root, {
    TEST_LOG: logFile,
    TEST_SCENARIO: "silent",
  });
  settingsWithMagpie(service);
  const started = await service.start(
    "owner-1",
    startInput({ type: "codex-magpie", requestId: "magpie-close-1" }),
  );
  const running = await waitStatus(service, started.worker.id, ["running"], 15000);
  const run = running.latestRun!;
  await service.close();
  const evidence = evidenceFor(data, started.worker.id, run);
  // The slot force-reaps the shared group; waiting for that reaper must confirm the session is
  // closed instead of persisting an unknown stop for a group that already exited.
  assert.equal(evidence.reason, "cancelled");
  assert.equal(evidence.sessionClosed, true);
});

test("codex-magpie reuses one app-server and resumes the original thread", async (t) => {
  const root = temporaryRoot("worker-magpie-reuse-");
  const logFile = path.join(root, "app-server.log");
  const { service } = createService(t, root, { TEST_LOG: logFile });
  settingsWithMagpie(service);
  const started = await service.start(
    "owner-1",
    startInput({ type: "codex-magpie", requestId: "magpie-reuse-1" }),
  );
  const first = (await waitStatus(service, started.worker.id, ["completed"])).latestRun!;
  // A resumed thread reads its rollout baseline, so the fixture's cumulative snapshot yields a
  // run-scoped diff exactly like normal Codex.
  const sessions = path.join(root, "codex-home", "sessions");
  fs.mkdirSync(sessions, { recursive: true });
  fs.writeFileSync(
    path.join(sessions, first.nativeSessionId + ".jsonl"),
    JSON.stringify({
      type: "token_count",
      info: {
        total_token_usage: {
          input_tokens: 50,
          output_tokens: 10,
          cached_input_tokens: 0,
          cache_write_input_tokens: 0,
          total_tokens: 60,
        },
      },
    }) + "\n",
  );
  await service.resume("owner-1", {
    workerId: started.worker.id,
    prompt: "continue",
    requestId: "magpie-reuse-2",
  });
  const second = (await waitStatus(service, started.worker.id, ["completed"])).latestRun!;
  assert.notEqual(second.id, first.id);
  assert.equal(second.nativeSessionId, first.nativeSessionId);
  assert.equal(second.home, first.home);
  assert.equal(methodCalls(logFile, "initialize").length, 1);
  const resumes = methodCalls(logFile, "thread/resume");
  assert.equal(resumes.length, 1);
  assert.equal((resumes[0]!.params as Record<string, unknown>).threadId, first.nativeSessionId);
  assert.deepEqual(second.usage, {
    inputTokens: 50,
    outputTokens: 15,
    cacheReadTokens: 40,
    cacheWriteTokens: 10,
    totalTokens: 70,
    scope: "run",
    partial: false,
  });
});

test("codex-magpie cancellation interrupts only its own thread and keeps the sibling running", async (t) => {
  const root = temporaryRoot("worker-magpie-cancel-");
  const logFile = path.join(root, "app-server.log");
  const { service } = createService(t, root, {
    TEST_LOG: logFile,
    TEST_SCENARIO: "cancel-slow-ack",
  });
  settingsWithMagpie(service);
  const first = await service.start(
    "owner-1",
    startInput({ type: "codex-magpie", requestId: "magpie-cancel-1" }),
  );
  const second = await service.start(
    "owner-1",
    startInput({ type: "codex-magpie", requestId: "magpie-cancel-2" }),
  );
  await waitStatus(service, first.worker.id, ["running"], 15000);
  await waitStatus(service, second.worker.id, ["running"], 15000);
  await service.cancel({ workerIds: [first.worker.id] });
  const cancelled = await waitStatus(service, first.worker.id, ["cancelled"], 15000);
  assert.equal(cancelled.latestRun!.nativeSessionId, "thread-1");
  // The sibling thread on the same process must still be running.
  assert.equal(service.get(second.worker.id).worker.latestRun!.status, "running");

  const interrupts = methodCalls(logFile, "turn/interrupt");
  assert.equal(interrupts.length, 1);
  assert.deepEqual(interrupts[0]!.params, { threadId: "thread-1", turnId: "turn-thread-1" });

  await service.cancel({ workerIds: [second.worker.id] });
  await waitStatus(service, second.worker.id, ["cancelled"], 15000);
  const siblingInterrupt = methodCalls(logFile, "turn/interrupt")[1]!;
  assert.deepEqual(siblingInterrupt.params, {
    threadId: "thread-2",
    turnId: "turn-thread-2",
  });
  // Both targeted cancellations reused the same app-server process.
  assert.equal(methodCalls(logFile, "initialize").length, 1);
});

test("codex-magpie hard timeout interrupts its turn and marks the run failed", async (t) => {
  const root = temporaryRoot("worker-magpie-timeout-");
  const logFile = path.join(root, "app-server.log");
  const { service, data } = createService(t, root, {
    TEST_LOG: logFile,
    TEST_SCENARIO: "cancel",
  });
  settingsWithMagpie(service);
  const started = await service.start(
    "owner-1",
    startInput({
      type: "codex-magpie",
      timeoutSeconds: 1,
      requestId: "magpie-timeout",
    }),
  );
  const failed = await waitStatus(service, started.worker.id, ["failed"], 15000);
  assert.equal(failed.latestRun!.error!.code, "TIMEOUT");
  assert.equal(failed.latestRun!.nativeSessionId, "thread-1");
  assert.equal(methodCalls(logFile, "turn/interrupt").length, 1);
  const evidence = evidenceFor(data, started.worker.id, failed.latestRun!);
  assert.equal(evidence.reason, "timeout");
  assert.equal(evidence.sessionClosed, true);
});

test("codex-magpie idle reaps its own process and resume starts a fresh one on the same thread", async (t) => {
  const root = temporaryRoot("worker-magpie-idle-");
  const logFile = path.join(root, "app-server.log");
  const { service, data } = createService(t, root, {
    TEST_LOG: logFile,
    CLOUDCLI_WORKER_ACP_IDLE_TIMEOUT_SECONDS: "1",
  });
  settingsWithMagpie(service);
  const started = await service.start(
    "owner-1",
    startInput({ type: "codex-magpie", requestId: "magpie-idle-1" }),
  );
  const first = (await waitStatus(service, started.worker.id, ["completed"])).latestRun!;
  await waitFor(() => guardianDirectories(data).length, (count) => count === 0, 5000);

  await service.resume("owner-1", {
    workerId: started.worker.id,
    prompt: "after idle",
    requestId: "magpie-idle-2",
  });
  const second = (await waitStatus(service, started.worker.id, ["completed"])).latestRun!;
  assert.equal(second.nativeSessionId, first.nativeSessionId);
  assert.equal(methodCalls(logFile, "initialize").length, 2);
  const resumes = methodCalls(logFile, "thread/resume");
  assert.equal(resumes.length, 1);
  assert.equal((resumes[0]!.params as Record<string, unknown>).threadId, first.nativeSessionId);
});

test("codex-magpie resumes the recorded thread after a service restart", async (t) => {
  const root = temporaryRoot("worker-magpie-restart-");
  const logFile = path.join(root, "app-server.log");
  const first = createService(t, root, { TEST_LOG: logFile });
  settingsWithMagpie(first.service);
  const data = first.data;
  const started = await first.service.start(
    "owner-1",
    startInput({ type: "codex-magpie", requestId: "magpie-restart-1" }),
  );
  const completed = (
    await waitStatus(first.service, started.worker.id, ["completed"])
  ).latestRun!;
  await first.service.close();

  const restarted = new WorkerService({
    dataDirectory: data,
    environment: environment(root, { TEST_LOG: logFile }),
    executablePaths: {
      pi: piFixture,
      codex: codexFixture,
      agy: agyFixture,
      "agy-acp": agyAcpFixture,
      "codex-magpie": codexMagpieFixture,
    },
    guardianCommand: [process.execPath, "--import", tsxLoader, guardianSource],
  });
  restarted.recoverFromDisk();
  restarted.registerOwner(owner(first.project), "owner-token");
  t.after(async () => {
    await restarted.close();
  });
  await restarted.resume("owner-1", {
    workerId: started.worker.id,
    prompt: "after restart",
    requestId: "magpie-restart-2",
  });
  const resumed = await waitStatus(restarted, started.worker.id, ["completed"]);
  assert.equal(resumed.latestRun!.nativeSessionId, completed.nativeSessionId);
  assert.equal(resumed.latestRun!.home, completed.home);
  const resumes = methodCalls(logFile, "thread/resume");
  assert.equal(resumes.length, 1);
  assert.equal(
    (resumes[0]!.params as Record<string, unknown>).threadId,
    completed.nativeSessionId,
  );
  assert.equal(methodCalls(logFile, "turn/start").length, 2);
  // Close before the fixture root is removed so shutdown reads real guardian evidence.
  await restarted.close();
});

test("codex-magpie keeps its own idle timer while agy is active", async (t) => {
  const root = temporaryRoot("worker-magpie-idle-shared-");
  const logFile = path.join(root, "app-server.log");
  const agySpawnLog = path.join(root, "agy-spawn.log");
  const { service, data } = createService(t, root, {
    TEST_LOG: logFile,
    TEST_SPAWN_LOG_FILE: agySpawnLog,
    CLOUDCLI_WORKER_ACP_IDLE_TIMEOUT_SECONDS: "10",
  });
  const current = service.settings();
  service.updateSettings({
    configs: [
      ...current.configs,
      magpieConfig(),
      {
        id: "agy-slot",
        name: "agy#slot",
        type: "agy",
        enabled: true,
        roles: [],
        concurrency: 3,
        hardTimeoutSeconds: 600,
        model: null,
        effort: null,
      } as WorkerConfig,
    ],
    defaultConfigId: current.defaultConfigId,
  });
  const agy = await service.start(
    "owner-1",
    startInput({
      type: "agy",
      configId: "agy-slot",
      prompt: "[scenario:hang] hold",
      requestId: "agy-idle-b",
    }),
  );
  await waitStatus(service, agy.worker.id, ["running"], 15000);
  const magpie = await service.start(
    "owner-1",
    startInput({ type: "codex-magpie", requestId: "magpie-idle-a" }),
  );
  await waitStatus(service, magpie.worker.id, ["completed"], 15000);

  // Both slots started under the old ten-second window. Shortening it applies to both from
  // their existing idle starts: the already-idle Magpie slot closes while AGY still runs.
  await new Promise((resolve) => setTimeout(resolve, 1200));
  const latest = service.settings();
  const saved = service.updateSettings({
    configs: latest.configs,
    defaultConfigId: latest.defaultConfigId,
    acpIdleTimeoutSeconds: 1,
  });
  assert.equal(saved.acpIdleTimeoutSeconds, 1);
  await waitFor(() => guardianDirectories(data).length, (count) => count === 0, 3000);
  assert.equal(service.get(agy.worker.id).worker.latestRun!.status, "running");
  const agyDirectories = path.join(data, "agy-acp-guardian");
  assert.equal(fs.readdirSync(agyDirectories).length, 1);
  assert.ok(fs.readFileSync(agySpawnLog, "utf8").trim());

  // Once AGY stops being active, its own slot also uses the saved one-second window.
  await service.cancel({ workerIds: [agy.worker.id] });
  await waitStatus(service, agy.worker.id, ["cancelled"], 15000);
  await waitFor(
    () => fs.readdirSync(agyDirectories).length,
    (count) => count === 0,
    5000,
  );
});

test("codex-magpie keeps a completed turn when its thread release outlasts the hard timeout", async (t) => {
  const root = temporaryRoot("worker-magpie-settled-slow-release-");
  const logFile = path.join(root, "app-server.log");
  const { service, data } = createService(t, root, {
    TEST_LOG: logFile,
    TEST_SCENARIO: "slow-release-long",
  });
  settingsWithMagpie(service);
  const startedAt = Date.now();
  const started = await service.start(
    "owner-1",
    startInput({
      type: "codex-magpie",
      timeoutSeconds: 1,
      requestId: "magpie-settled-slow-release",
    }),
  );
  const worker = await waitStatus(service, started.worker.id, ["completed"], 15000);
  // The terminal preceded the 1s hard timeout; only the slow unsubscribe ran past it.
  assert.ok(Date.now() - startedAt >= 1500);
  assert.equal(worker.latestRun!.finalText, "magpie answer thread-1");
  assert.equal(worker.latestRun!.error, null);
  const evidence = evidenceFor(data, worker.id, worker.latestRun!);
  assert.equal(evidence.reason, "exit");
  assert.equal(evidence.exitCode, 0);
  assert.equal(evidence.sessionClosed, true);
});

test("codex-magpie resumes an old home on a live slot and switches to the new home when idle", async (t) => {
  const root = temporaryRoot("worker-magpie-profile-switch-");
  const logFile = path.join(root, "app-server.log");
  const bootLog = path.join(root, "boot.log");
  const { service, data, env } = createService(t, root, {
    TEST_LOG: logFile,
    TEST_BOOT_LOG: bootLog,
  });
  settingsWithMagpie(service);
  const started = await service.start(
    "owner-1",
    startInput({ type: "codex-magpie", requestId: "magpie-profile-switch-1" }),
  );
  const first = (await waitStatus(service, started.worker.id, ["completed"])).latestRun!;
  const firstHome = first.home;

  const newHome = path.join(root, "codex-home-new");
  env.CODEX_HOME = newHome;
  // Resuming keeps the recorded home even though the service environment moved on.
  await service.resume("owner-1", {
    workerId: started.worker.id,
    prompt: "resume on the old home",
    requestId: "magpie-profile-switch-2",
  });
  const resumed = (await waitStatus(service, started.worker.id, ["completed"])).latestRun!;
  assert.equal(resumed.home, firstHome);

  // A brand-new run is admitted under the new home; the now-idle slot is replaced.
  const fresh = await service.start(
    "owner-1",
    startInput({ type: "codex-magpie", requestId: "magpie-profile-switch-3" }),
  );
  const switched = (await waitStatus(service, fresh.worker.id, ["completed"])).latestRun!;
  assert.equal(switched.home, newHome);

  const boots = bootLogFor(bootLog);
  assert.equal(boots.length, 2);
  assert.equal(boots[0]!.codexHome, firstHome);
  assert.equal(boots[1]!.codexHome, newHome);
  assert.deepEqual(boots[1]!.argv, specFor(data, fresh.worker.id, switched).argv.slice(1));
  assert.equal(boots[1]!.argv.includes("thread_unload_delay_secs=0"), true);
});

test("codex-magpie queues a run with changed settings until the busy slot is replaced", async (t) => {
  const root = temporaryRoot("worker-magpie-profile-busy-");
  const logFile = path.join(root, "app-server.log");
  const bootLog = path.join(root, "boot.log");
  const { service, data } = createService(t, root, {
    TEST_LOG: logFile,
    TEST_BOOT_LOG: bootLog,
    TEST_SCENARIO: "hold-turn",
    TEST_TURN_DELAY_MS: "500",
  });
  settingsWithMagpie(service);
  const first = await service.start(
    "owner-1",
    startInput({ type: "codex-magpie", requestId: "magpie-profile-busy-1" }),
  );
  await waitStatus(service, first.worker.id, ["running"], 5000);
  const latest = service.settings();
  service.updateSettings({
    configs: latest.configs,
    defaultConfigId: latest.defaultConfigId,
    codexMagpieExtraArgs: "model_context_window=300000",
  });
  const second = await service.start(
    "owner-1",
    startInput({ type: "codex-magpie", requestId: "magpie-profile-busy-2" }),
  );

  // The busy app-server keeps its old profile; the new admission must not spawn in parallel.
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(service.get(second.worker.id, "owner-1").worker.latestRun!.status, "queued");

  const firstDone = (await waitStatus(service, first.worker.id, ["completed"], 15000)).latestRun!;
  const secondDone = (await waitStatus(service, second.worker.id, ["completed"], 15000)).latestRun!;
  const boots = bootLogFor(bootLog);
  assert.equal(boots.length, 2);
  assert.ok(boots[1]!.at >= Date.parse(firstDone.finishedAt!));
  assert.equal(boots[1]!.argv.includes("model_context_window=300000"), true);
  assert.deepEqual(boots[1]!.argv, specFor(data, second.worker.id, secondDone).argv.slice(1));
});
