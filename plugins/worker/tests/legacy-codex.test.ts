import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import test from "node:test";
import { WorkerService } from "../server/service.js";
import { WorkerStore } from "../server/store.js";
import type { WorkerRecord, WorkerRun } from "../shared/contracts.js";
import {
  codexFixture,
  environment,
  guardianSource,
  owner,
  temporaryRoot,
  tsxLoader,
  waitStatus,
} from "./helpers.js";

function legacyRun(workerId: string, home: string): WorkerRun {
  return {
    id: "legacy-run",
    workerId,
    requestId: "legacy-start",
    status: "completed",
    startedAt: new Date().toISOString(),
    finishedAt: new Date().toISOString(),
    model: null,
    provider: null,
    effort: null,
    timeoutSeconds: null,
    home,
    sessionsRoot: path.join(home, "sessions"),
    nativeSessionId: "legacy-thread",
    nativeSessionFile: null,
    exitCode: 0,
    finalText: "legacy answer",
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
  };
}

function legacyWorker(project: string): WorkerRecord {
  return {
    id: "worker-legacy-codex",
    type: "codex",
    configId: undefined as unknown as string,
    configName: undefined as unknown as string,
    taskName: "legacy codex",
    ownerId: "owner-1",
    parentSessionId: "parent-1",
    projectId: "project-1",
    projectPath: project,
    writePaths: [],
    workspace: { mode: "existing", path: project },
    cwd: project,
    createdAt: new Date().toISOString(),
    latestRun: null,
  };
}

function specProvider(data: string, workerId: string, runId: string): string | null {
  const spec = JSON.parse(
    fs.readFileSync(path.join(data, "logs", workerId, runId, "spec.json"), "utf8"),
  ) as { argv: string[] };
  for (const value of spec.argv)
    if (value.startsWith("model_provider=")) return value;
  return null;
}

test("legacy Codex resume keeps its old provider fallback without fabricating history", async (t) => {
  const root = temporaryRoot("worker-legacy-codex-");
  const data = path.join(root, "data");
  const project = path.join(root, "project");
  fs.mkdirSync(project, { recursive: true });
  const env = environment(root);
  fs.mkdirSync(path.join(env.CODEX_HOME!, "sessions"), { recursive: true });
  fs.writeFileSync(
    path.join(env.CODEX_HOME!, "sessions", "legacy-thread.jsonl"),
    JSON.stringify({ thread_id: "legacy-thread", cwd: project }) + "\n",
  );

  const store = new WorkerStore(data);
  store.saveSettings({
    concurrency: { pi: 3 },
    defaultWorkerType: "dsh",
    codex: {
      env: { CUSTOM_ENV: "1" },
      extraArgs: ["-c", "model_provider=custom-gateway"],
    },
  });
  const legacy = legacyWorker(project);
  store.createWorker(
    legacy,
    legacyRun(legacy.id, env.CODEX_HOME!),
    "parent-1",
    "legacy-start",
    "start",
    "legacy-fingerprint",
  );
  // A replay written before schema 2 must still return the migrated worker on the first call.
  const replayInput = {
    taskName: "legacy replay",
    type: "codex" as const,
    prompt: "legacy replay prompt",
    workspace: { mode: "existing" as const },
    writePaths: [],
    requestId: "legacy-replay",
  };
  const replayFingerprint = createHash("sha256")
    .update(
      JSON.stringify({
        operation: "start",
        payload: {
          taskName: replayInput.taskName,
          type: replayInput.type,
          prompt: replayInput.prompt,
          workspace: {
            mode: replayInput.workspace.mode,
            cwd: null,
            baseRef: null,
            allowDirtySource: false,
          },
          writePaths: [],
          model: null,
          provider: null,
          effort: null,
          timeoutSeconds: "default",
        },
      }),
    )
    .digest("hex");
  store.addRequest(
    "parent-1\u0000project-1",
    replayInput.requestId,
    legacy.id,
    "legacy-run",
    "start",
    replayFingerprint,
  );
  store.close();

  const service = new WorkerService({
    dataDirectory: data,
    environment: env,
    executablePaths: { codex: codexFixture },
    guardianCommand: [process.execPath, "--import", tsxLoader, guardianSource],
  });
  t.after(async () => {
    await service.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  service.registerOwner(owner(project), "owner-token");

  // The constructor migration has already run, so the very first state read is consistent.
  const first = service.state().workers.find((worker) => worker.id === legacy.id)!;
  assert.equal(first.configId, "codex-default");
  assert.equal(first.configName, "codex#1");
  assert.equal(first.latestRun?.provider, null);
  assert.equal(first.latestRun?.legacyCodexProvider, true);

  const replay = await service.start("owner-1", replayInput);
  assert.equal(replay.worker.id, legacy.id);
  assert.equal(replay.worker.configId, "codex-default");
  assert.equal(replay.run.id, "legacy-run");

  await service.resume("owner-1", {
    workerId: legacy.id,
    prompt: "continue legacy",
    requestId: "legacy-resume-1",
  });
  const firstResume = await waitStatus(service, legacy.id, ["completed"]);
  assert.equal(firstResume.latestRun?.provider, null);
  assert.equal(firstResume.latestRun?.legacyCodexProvider, true);
  assert.equal(
    specProvider(data, legacy.id, firstResume.latestRun!.id),
    'model_provider="custom-gateway"',
  );

  // A changed config service is read at launch, not written into run history.
  const current = service.settings();
  service.updateSettings({
    configs: current.configs.map((config) =>
      config.id === "codex-default"
        ? {
            ...config,
            codex: {
              ...config.codex!,
              modelProvider: "changed-provider",
            },
          }
        : config,
    ),
    defaultConfigId: current.defaultConfigId,
  });
  await service.resume("owner-1", {
    workerId: legacy.id,
    prompt: "continue after service change",
    requestId: "legacy-resume-2",
  });
  const secondResume = await waitStatus(service, legacy.id, ["completed"]);
  assert.equal(secondResume.latestRun?.provider, null);
  assert.equal(secondResume.latestRun?.legacyCodexProvider, true);
  assert.equal(
    specProvider(data, legacy.id, secondResume.latestRun!.id),
    'model_provider="changed-provider"',
  );

  // An explicit provider wins and stops the legacy fallback for later resumes.
  const explicit = await service.resume("owner-1", {
    workerId: legacy.id,
    prompt: "explicit provider",
    provider: "explicit-provider",
    requestId: "legacy-resume-3",
  });
  const explicitRun = await waitStatus(service, legacy.id, ["completed"]);
  assert.equal(explicitRun.latestRun?.provider, "explicit-provider");
  assert.equal(explicitRun.latestRun?.legacyCodexProvider, undefined);
  assert.equal(
    specProvider(data, legacy.id, explicit.run.id),
    'model_provider="explicit-provider"',
  );
  await service.resume("owner-1", {
    workerId: legacy.id,
    prompt: "keep explicit",
    requestId: "legacy-resume-4",
  });
  const kept = await waitStatus(service, legacy.id, ["completed"]);
  assert.equal(kept.latestRun?.provider, "explicit-provider");
  assert.equal(kept.latestRun?.legacyCodexProvider, undefined);
  assert.equal(
    specProvider(data, legacy.id, kept.latestRun!.id),
    'model_provider="explicit-provider"',
  );

  // A newly started native-default run has no legacy flag and no provider fallback.
  service.updateSettings({
    configs: service.settings().configs.map((config) =>
      config.id === "codex-default"
        ? { ...config, codex: { ...config.codex!, modelProvider: null } }
        : config,
    ),
    defaultConfigId: service.settings().defaultConfigId,
  });
  const fresh = await service.start("owner-1", {
    taskName: "fresh codex",
    type: "codex",
    prompt: "fresh native default",
    workspace: { mode: "existing" },
    writePaths: [],
    requestId: "legacy-new-default",
  });
  const freshRun = await waitStatus(service, fresh.worker.id, ["completed"]);
  assert.equal(freshRun.latestRun?.provider, null);
  assert.equal(freshRun.latestRun?.legacyCodexProvider, undefined);
  assert.equal(specProvider(data, fresh.worker.id, fresh.run.id), null);
});

test("historical normal Codex runs with recorded or spec-argv Magpie keep exec resume after upgrade clears config", async (t) => {
  const root = temporaryRoot("worker-legacy-codex-magpie-");
  const data = path.join(root, "data");
  const project = path.join(root, "project");
  fs.mkdirSync(project, { recursive: true });
  const env = environment(root);
  fs.mkdirSync(path.join(env.CODEX_HOME!, "sessions"), { recursive: true });
  for (const threadId of ["magpie-recorded-thread", "magpie-spec-thread", "global-default-thread"]) {
    fs.writeFileSync(
      path.join(env.CODEX_HOME!, "sessions", `${threadId}.jsonl`),
      JSON.stringify({ thread_id: threadId, cwd: project }) + "\n",
    );
  }

  const store = new WorkerStore(data);
  store.saveSettings({
    schemaVersion: 2,
    configs: [
      {
        id: "pi-default",
        name: "pi#1",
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
        name: "codex#1",
        type: "codex",
        enabled: true,
        roles: [],
        concurrency: 3,
        hardTimeoutSeconds: 600,
        model: "gpt-5.4",
        effort: "high",
        codex: {
          modelProvider: "magpie",
          env: { CODEX_PROXY_BYPASS: "1", KEEP_ME: "yes" },
          legacyExtraArgs: [],
        },
      },
    ],
    defaultConfigId: "codex-default",
    retentionDays: 1,
    blockedProjectIds: [],
    softReminderSeconds: 600,
    softReminderSteps: 20,
  });

  // 1. Historical normal Codex run with explicit run.provider === "magpie".
  const recordedWorker: WorkerRecord = {
    ...legacyWorker(project),
    id: "worker-magpie-recorded",
    configId: "codex-default",
    configName: "codex#1",
  };
  store.createWorker(
    recordedWorker,
    {
      ...legacyRun(recordedWorker.id, env.CODEX_HOME!),
      id: "run-magpie-recorded",
      provider: "magpie",
      nativeSessionId: "magpie-recorded-thread",
    },
    "parent-1",
    "req-recorded",
    "start",
    "fp-recorded",
  );

  // 2. Historical normal Codex run with provider: null + spec.json Magpie argv evidence.
  const specWorker: WorkerRecord = {
    ...legacyWorker(project),
    id: "worker-magpie-spec",
    configId: "codex-default",
    configName: "codex#1",
  };
  store.createWorker(
    specWorker,
    {
      ...legacyRun(specWorker.id, env.CODEX_HOME!),
      id: "run-magpie-spec",
      provider: null,
      legacyCodexProvider: true,
      nativeSessionId: "magpie-spec-thread",
    },
    "parent-1",
    "req-spec",
    "start",
    "fp-spec",
  );
  const specDir = path.join(data, "logs", specWorker.id, "run-magpie-spec");
  fs.mkdirSync(specDir, { recursive: true });
  fs.writeFileSync(
    path.join(specDir, "spec.json"),
    JSON.stringify({ argv: ["codex", "exec", "--json", "-c", 'model_provider="magpie"', "-"] }),
  );

  // 3. Historical normal Codex run that ran with implicit global default (no provider in run or spec).
  const globalWorker: WorkerRecord = {
    ...legacyWorker(project),
    id: "worker-global-default",
    configId: "codex-default",
    configName: "codex#1",
  };
  store.createWorker(
    globalWorker,
    {
      ...legacyRun(globalWorker.id, env.CODEX_HOME!),
      id: "run-global-default",
      provider: null,
      nativeSessionId: "global-default-thread",
    },
    "parent-1",
    "req-global",
    "start",
    "fp-global",
  );
  const globalSpecDir = path.join(data, "logs", globalWorker.id, "run-global-default");
  fs.mkdirSync(globalSpecDir, { recursive: true });
  fs.writeFileSync(
    path.join(globalSpecDir, "spec.json"),
    JSON.stringify({ argv: ["codex", "exec", "--json", "-"] }),
  );
  store.close();

  const service = new WorkerService({
    dataDirectory: data,
    environment: env,
    executablePaths: { codex: codexFixture },
    guardianCommand: [process.execPath, "--import", tsxLoader, guardianSource],
  });
  t.after(async () => {
    await service.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  service.registerOwner(owner(project), "owner-token");

  // Upgrade cleared Magpie + model/effort + CODEX_PROXY_BYPASS from codex-default.
  const upgradedCodex = service.settings().configs.find((c) => c.id === "codex-default")!;
  assert.equal(upgradedCodex.model, null);
  assert.equal(upgradedCodex.effort, null);
  assert.deepEqual(upgradedCodex.codex, {
    modelProvider: null,
    env: { KEEP_ME: "yes" },
    legacyExtraArgs: [],
  });

  // Even after changing codex-default to another provider, historical Magpie runs keep "magpie" on exec resume.
  const current = service.settings();
  service.updateSettings({
    configs: current.configs.map((config) =>
      config.id === "codex-default"
        ? { ...config, codex: { ...config.codex!, modelProvider: "other-provider" } }
        : config,
    ),
    defaultConfigId: current.defaultConfigId,
  });

  await service.resume("owner-1", {
    workerId: recordedWorker.id,
    prompt: "resume recorded magpie",
    requestId: "resume-recorded-magpie",
  });
  const resumedRecorded = await waitStatus(service, recordedWorker.id, ["completed"]);
  assert.equal(resumedRecorded.latestRun?.provider, "magpie");
  assert.equal(
    specProvider(data, recordedWorker.id, resumedRecorded.latestRun!.id),
    'model_provider="magpie"',
  );

  await service.resume("owner-1", {
    workerId: specWorker.id,
    prompt: "resume spec magpie",
    requestId: "resume-spec-magpie",
  });
  const resumedSpec = await waitStatus(service, specWorker.id, ["completed"]);
  assert.equal(resumedSpec.latestRun?.provider, "magpie");
  assert.equal(resumedSpec.latestRun?.legacyCodexProvider, undefined);
  assert.equal(
    specProvider(data, specWorker.id, resumedSpec.latestRun!.id),
    'model_provider="magpie"',
  );

  // Implicit global-default historical run stays null (never picks up Magpie or other-provider).
  await service.resume("owner-1", {
    workerId: globalWorker.id,
    prompt: "resume global default",
    requestId: "resume-global-default",
  });
  const resumedGlobal = await waitStatus(service, globalWorker.id, ["completed"]);
  assert.equal(resumedGlobal.latestRun?.provider, null);
  assert.equal(resumedGlobal.latestRun?.legacyCodexProvider, undefined);
  assert.equal(
    specProvider(data, globalWorker.id, resumedGlobal.latestRun!.id),
    null,
  );
});
