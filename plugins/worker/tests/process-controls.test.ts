import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import type { WorkerConfig } from "../shared/contracts.js";
import { WorkerFailure } from "../server/shared/index.js";
import {
  codexManagedEnvironment,
  codexNpmPackageRoot,
} from "../../../shared/codex-native-package.js";
import {
  agyAcpFixture,
  agyFixture,
  codexFixture,
  codexMagpieFixture,
  pluginRoot,
  createService,
  piFixture,
  startInput,
  temporaryRoot,
  waitFor,
  waitStatus,
} from "./helpers.js";

test("recognized Codex installs keep their owning package-manager identity", () => {
  for (const [packageRoot, expected] of [
    ["/npm/lib/node_modules/@openai/codex", "CODEX_MANAGED_BY_NPM"],
    ["/store/.pnpm/@openai+codex@1/node_modules/@openai/codex", "CODEX_MANAGED_BY_PNPM"],
    ["/home/.bun/install/global/node_modules/@openai/codex", "CODEX_MANAGED_BY_BUN"],
    ["/vp/.vite-plus/packages/@openai/codex", "CODEX_MANAGED_BY_VITE_PLUS"],
  ] as const) {
    const env = codexManagedEnvironment(
      { PATH: "/usr/bin", CODEX_MANAGED_BY_NPM: "1" },
      packageRoot,
      [],
    );
    assert.equal(env.CODEX_MANAGED_PACKAGE_ROOT, packageRoot);
    assert.deepEqual(
      [
        "CODEX_MANAGED_BY_NPM",
        "CODEX_MANAGED_BY_PNPM",
        "CODEX_MANAGED_BY_BUN",
        "CODEX_MANAGED_BY_VITE_PLUS",
      ].filter((flag) => env[flag] === "1"),
      [expected],
    );
  }
});

test("pnpm global flat metadata identifies the owning package manager", () => {
  const root = temporaryRoot("worker-codex-pnpm-owner-");
  const packageRoot = path.join(root, "node_modules/@openai/codex");
  fs.mkdirSync(packageRoot, { recursive: true });
  fs.writeFileSync(
    path.join(root, "node_modules/.modules.yaml"),
    [
      'virtualStoreDir: ".pnpm"',
      '"packageManager": "pnpm@12.15.0"',
      "",
    ].join("\n"),
  );
  const env = codexManagedEnvironment({ PATH: "/usr/bin" }, packageRoot, []);
  assert.equal(env.CODEX_MANAGED_BY_PNPM, "1");
  assert.equal(env.CODEX_MANAGED_BY_NPM, undefined);
});

test("npm launcher identity requires the exact bin/codex.js entry", (t) => {
  if (process.platform === "win32") {
    t.skip("POSIX symlink layout");
    return;
  }
  const root = temporaryRoot("worker-codex-launcher-identity-");
  const packageRoot = path.join(root, "node_modules/@openai/codex");
  fs.mkdirSync(path.join(packageRoot, "bin"), { recursive: true });
  fs.writeFileSync(
    path.join(packageRoot, "package.json"),
    JSON.stringify({ name: "@openai/codex" }),
  );
  const launcher = path.join(packageRoot, "bin/codex.js");
  fs.writeFileSync(launcher, "");
  const official = path.join(root, "official-codex");
  fs.symlinkSync(launcher, official);
  assert.equal(codexNpmPackageRoot(official), packageRoot);

  const customScript = path.join(packageRoot, "bin/custom.js");
  fs.writeFileSync(customScript, "");
  const customLink = path.join(root, "custom-codex");
  fs.symlinkSync(customScript, customLink);
  assert.equal(codexNpmPackageRoot(customLink), null);
});

test("pnpm shim identity requires generated text and the exact official launcher", (t) => {
  if (process.platform === "win32") {
    t.skip("POSIX shell shim layout");
    return;
  }
  const root = temporaryRoot("worker-codex-pnpm-identity-");
  const shim = path.join(root, "bin with spaces/codex");
  const relativeTarget =
    "../global/v11/fixture/node_modules/@openai/codex/bin/codex.js";
  writePnpmGlobalShim(shim, relativeTarget);
  assert.equal(codexNpmPackageRoot(shim), null, "missing target stays unresolved");

  const packageRoot = path.join(
    root,
    "global/v11/fixture/node_modules/.pnpm/@openai+codex@1/node_modules/@openai/codex",
  );
  fs.mkdirSync(path.join(packageRoot, "bin"), { recursive: true });
  fs.writeFileSync(
    path.join(packageRoot, "package.json"),
    JSON.stringify({ name: "@openai/codex" }),
  );
  fs.writeFileSync(path.join(packageRoot, "bin/codex.js"), "");
  const linkedPackage = path.join(
    root,
    "global/v11/fixture/node_modules/@openai/codex",
  );
  fs.mkdirSync(path.dirname(linkedPackage), { recursive: true });
  fs.symlinkSync(
    path.relative(path.dirname(linkedPackage), packageRoot),
    linkedPackage,
  );
  assert.equal(codexNpmPackageRoot(shim), packageRoot);

  const flatRoot = path.join(root, "flat/global/v11/fixture");
  const flatPackageRoot = path.join(
    flatRoot,
    "node_modules/@openai/codex",
  );
  fs.mkdirSync(path.join(flatPackageRoot, "bin"), { recursive: true });
  fs.writeFileSync(
    path.join(flatPackageRoot, "package.json"),
    JSON.stringify({ name: "@openai/codex" }),
  );
  fs.writeFileSync(path.join(flatPackageRoot, "bin/codex.js"), "");
  fs.writeFileSync(
    path.join(flatRoot, "node_modules/.modules.yaml"),
    'packageManager: "pnpm@12.15.0"\n',
  );
  const flatShim = path.join(root, "flat/bin/codex");
  writePnpmGlobalShim(
    flatShim,
    "../global/v11/fixture/node_modules/@openai/codex/bin/codex.js",
  );
  assert.equal(codexNpmPackageRoot(flatShim), flatPackageRoot);

  const customShim = path.join(root, "custom/bin/codex");
  writePnpmGlobalShim(
    customShim,
    "../global/v11/fixture/node_modules/@openai/codex/bin/custom.js",
  );
  fs.mkdirSync(
    path.join(root, "custom/global/v11/fixture/node_modules/@openai/codex/bin"),
    { recursive: true },
  );
  fs.writeFileSync(
    path.join(root, "custom/global/v11/fixture/node_modules/@openai/codex/bin/custom.js"),
    "",
  );
  assert.equal(codexNpmPackageRoot(customShim), null);

  const plainWrapper = path.join(root, "plain/bin/codex");
  fs.mkdirSync(path.dirname(plainWrapper), { recursive: true });
  fs.writeFileSync(
    plainWrapper,
    `#!/bin/sh\nexec node "$basedir/../../global/v11/fixture/node_modules/@openai/codex/bin/codex.js" "$@"\n`,
    { mode: 0o755 },
  );
  assert.equal(codexNpmPackageRoot(plainWrapper), null);

  const commentedWrapper = path.join(root, "commented/bin/codex");
  fs.mkdirSync(path.dirname(commentedWrapper), { recursive: true });
  fs.writeFileSync(
    commentedWrapper,
    [
      "#!/bin/sh",
      'basedir_abs=$(CDPATH= cd -P -- "$basedir" && pwd -P) || exit $?',
      `# exec "$basedir_abs/${relativeTarget}" "$@"`,
      `# cmd-shim-target=${path.resolve(path.dirname(commentedWrapper), relativeTarget)}`,
      'exec /bin/true "$@"',
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  assert.equal(codexNpmPackageRoot(commentedWrapper), null);

  const foreignExecWrapper = path.join(root, "foreign-exec/bin/codex");
  fs.mkdirSync(path.dirname(foreignExecWrapper), { recursive: true });
  fs.writeFileSync(
    foreignExecWrapper,
    [
      "#!/bin/sh",
      'basedir_abs=$(CDPATH= cd -P -- "$basedir" && pwd -P) || exit $?',
      `exec /bin/true "$basedir_abs/${relativeTarget}" "$@"`,
      `# cmd-shim-target=${path.resolve(path.dirname(foreignExecWrapper), relativeTarget)}`,
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  assert.equal(codexNpmPackageRoot(foreignExecWrapper), null);
});

const CODEX_TARGETS: Record<string, { triple: string; platformPackage: string }> = {
  "linux-x64": { triple: "x86_64-unknown-linux-musl", platformPackage: "@openai/codex-linux-x64" },
  "linux-arm64": { triple: "aarch64-unknown-linux-musl", platformPackage: "@openai/codex-linux-arm64" },
  "darwin-x64": { triple: "x86_64-apple-darwin", platformPackage: "@openai/codex-darwin-x64" },
  "darwin-arm64": { triple: "aarch64-apple-darwin", platformPackage: "@openai/codex-darwin-arm64" },
};

/** Static shim generated by pnpm 12.15.0, with its embedded target substituted. */
function writePnpmGlobalShim(file: string, relativeTarget: string): void {
  const template = fs.readFileSync(
    path.join(pluginRoot, "tests/fixtures/pnpm-global-shim-12.15.0.sh"),
    "utf8",
  );
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    template
      .replaceAll("__TARGET__", relativeTarget)
      .replaceAll("__ABS_TARGET__", path.resolve(path.dirname(file), relativeTarget)),
    { mode: 0o755 },
  );
}

function magpieConfig(): WorkerConfig {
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
  };
}

function agyConfig(): WorkerConfig {
  return {
    id: "agy-default",
    name: "agy#1",
    type: "agy",
    enabled: true,
    roles: [],
    concurrency: 3,
    hardTimeoutSeconds: 600,
    model: null,
    effort: null,
  };
}

function withEngines(service: ReturnType<typeof createService>["service"]) {
  const current = service.settings();
  return service.updateSettings({
    configs: [...current.configs, magpieConfig(), agyConfig()],
    defaultConfigId: current.defaultConfigId,
  });
}

function lastBootPid(file: string): number {
  const lines = fs
    .readFileSync(file, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean);
  const last = JSON.parse(lines.at(-1)!) as { pid: number };
  return last.pid;
}

function readPid(file: string): number | null {
  try {
    const value = Number(fs.readFileSync(file, "utf8").trim());
    return Number.isSafeInteger(value) && value > 0 ? value : null;
  } catch {
    return null;
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test("shared process controls report native PIDs and stop only the selected engine", async (t) => {
  const root = temporaryRoot("worker-process-controls-");
  const agyPidFile = path.join(root, "agy.pid");
  const bootLog = path.join(root, "codex-boot.log");
  const { service } = createService(t, root, {
    TEST_AGY_PID_FILE: agyPidFile,
    TEST_BOOT_LOG: bootLog,
  });
  withEngines(service);

  const magpie = await service.start(
    "owner-1",
    startInput({ type: "codex-magpie", requestId: "process-magpie-1" }),
  );
  await waitStatus(service, magpie.worker.id, ["completed"], 15000);
  const magpiePid = lastBootPid(bootLog);

  const agy = await service.start(
    "owner-1",
    startInput({
      type: "agy",
      prompt: "[scenario:hang] hold",
      requestId: "process-agy-1",
    }),
  );
  await waitStatus(service, agy.worker.id, ["running"], 15000);
  const agyPid = await waitFor(() => readPid(agyPidFile), (value) => value !== null, 5000);
  assert.ok(agyPid);

  const running = await waitFor(
    () => service.sharedProcesses(),
    (value) =>
      value.processes.every(
        (process) => process.state === "running" && process.pid !== null,
      ),
    5000,
  );
  assert.equal(
    running.processes.find((process) => process.engine === "agy-acp")?.pid,
    agyPid,
  );
  assert.equal(
    running.processes.find((process) => process.engine === "codex-magpie")?.pid,
    magpiePid,
  );

  // A mismatched PID is stale and must not shut anything down.
  await assert.rejects(
    () =>
      service.stopSharedProcess({
        engine: "agy-acp",
        pid: agyPid + 1,
      }),
    (error: unknown) => error instanceof WorkerFailure && error.code === "STALE_PID",
  );
  const stillRunning = service.sharedProcesses().processes.find(
    (process) => process.engine === "agy-acp",
  );
  assert.equal(stillRunning?.state, "running");
  assert.equal(stillRunning?.pid, agyPid);

  const stopping = service.stopSharedProcess({
    engine: "agy-acp",
    pid: agyPid,
  });
  assert.equal(
    service.sharedProcesses().processes.find(
      (process) => process.engine === "agy-acp",
    )?.state,
    "stopping",
  );
  await assert.rejects(
    () =>
      service.stopSharedProcess({
        engine: "agy-acp",
        pid: agyPid,
      }),
    (error: unknown) => {
      assert.ok(error instanceof WorkerFailure);
      assert.equal(error.code, "STOP_UNCONFIRMED");
      assert.match(error.message, /正在停止，尚未确认退出/);
      assert.doesNotMatch(error.message, /PID 已变化/);
      return true;
    },
  );
  const stopped = await stopping;
  assert.equal(stopped.stopped, true);
  assert.equal(stopped.process.state, "stopped");
  await waitStatus(service, agy.worker.id, ["cancelled", "failed"], 15000);

  const sibling = service.sharedProcesses().processes.find(
    (process) => process.engine === "codex-magpie",
  );
  assert.equal(sibling?.state, "running");
  assert.equal(sibling?.pid, magpiePid);

  await assert.rejects(
    () =>
      service.stopSharedProcess({
        engine: "agy-acp",
        pid: agyPid,
      }),
    (error: unknown) => error instanceof WorkerFailure && error.code === "STALE_PID",
  );

  // A confirmed stop leaves the slot reusable: the next turn spawns a new native PID.
  const restarted = await service.start(
    "owner-1",
    startInput({
      type: "agy",
      prompt: "after stop",
      requestId: "process-agy-2",
    }),
  );
  await waitStatus(service, restarted.worker.id, ["completed"], 15000);
  const replacementPid = await waitFor(
    () => readPid(agyPidFile),
    (value) => value !== null && value !== agyPid,
    5000,
  );
  assert.ok(replacementPid);
  const replacement = await waitFor(
    () => service.sharedProcesses(),
    (value) =>
      value.processes.some(
        (process) =>
          process.engine === "agy-acp" &&
          process.state === "running" &&
          process.pid === replacementPid,
      ),
    5000,
  );
  assert.equal(
    replacement.processes.find((process) => process.engine === "agy-acp")?.pid,
    replacementPid,
  );
});

test("stopping Codex Magpie restarts it lazily with a new native PID", async (t) => {
  const root = temporaryRoot("worker-process-codex-restart-");
  const bootLog = path.join(root, "codex-boot.log");
  const { service } = createService(t, root, { TEST_BOOT_LOG: bootLog });
  withEngines(service);

  const first = await service.start(
    "owner-1",
    startInput({ type: "codex-magpie", requestId: "process-codex-1" }),
  );
  await waitStatus(service, first.worker.id, ["completed"], 15000);
  const firstPid = lastBootPid(bootLog);
  const running = await waitFor(
    () => service.sharedProcesses(),
    (value) =>
      value.processes.some(
        (process) =>
          process.engine === "codex-magpie" &&
          process.state === "running" &&
          process.pid === firstPid,
      ),
    5000,
  );
  assert.equal(
    running.processes.find((process) => process.engine === "codex-magpie")?.pid,
    firstPid,
  );

  const stopped = await service.stopSharedProcess({
    engine: "codex-magpie",
    pid: firstPid,
  });
  assert.equal(stopped.stopped, true);
  assert.equal(stopped.process.state, "stopped");

  const second = await service.start(
    "owner-1",
    startInput({ type: "codex-magpie", requestId: "process-codex-2" }),
  );
  await waitStatus(service, second.worker.id, ["completed"], 15000);
  const secondPid = lastBootPid(bootLog);
  assert.notEqual(secondPid, firstPid);
  const restarted = await waitFor(
    () => service.sharedProcesses(),
    (value) =>
      value.processes.some(
        (process) =>
          process.engine === "codex-magpie" &&
          process.state === "running" &&
          process.pid === secondPid,
      ),
    5000,
  );
  assert.equal(
    restarted.processes.find((process) => process.engine === "codex-magpie")?.pid,
    secondPid,
  );
});

test("agy ACP reports its native PID during initialize and stops without touching the sibling", async (t) => {
  const root = temporaryRoot("worker-process-agy-starting-");
  const agyPidFile = path.join(root, "agy.pid");
  const bootLog = path.join(root, "codex-boot.log");
  const { service, env } = createService(t, root, {
    TEST_AGY_PID_FILE: agyPidFile,
    TEST_BOOT_LOG: bootLog,
  });
  withEngines(service);

  const sibling = await service.start(
    "owner-1",
    startInput({ type: "codex-magpie", requestId: "starting-agy-sibling" }),
  );
  await waitStatus(service, sibling.worker.id, ["completed"], 15000);
  const siblingPid = lastBootPid(bootLog);

  env.TEST_INITIALIZE_HANG = "1";
  const started = await service.start(
    "owner-1",
    startInput({ type: "agy", prompt: "never initialized", requestId: "starting-agy-1" }),
  );
  const pid = await waitFor(() => readPid(agyPidFile), (value) => value !== null, 5000);
  assert.ok(pid);
  await waitFor(
    () => service.sharedProcesses(),
    (value) =>
      value.processes.some(
        (process) =>
          process.engine === "agy-acp" &&
          process.state === "starting" &&
          process.pid === pid,
      ),
    5000,
  );

  await assert.rejects(
    () => service.stopSharedProcess({ engine: "agy-acp", pid: pid + 1 }),
    (error: unknown) => error instanceof WorkerFailure && error.code === "STALE_PID",
  );
  const stillStarting = service.sharedProcesses().processes.find(
    (process) => process.engine === "agy-acp",
  );
  assert.equal(stillStarting?.state, "starting");
  assert.equal(stillStarting?.pid, pid);

  const stopped = await service.stopSharedProcess({ engine: "agy-acp", pid });
  assert.equal(stopped.stopped, true);
  assert.equal(stopped.process.state, "stopped");
  await waitStatus(service, started.worker.id, ["failed", "cancelled"], 15000);
  await waitFor(() => isAlive(pid), (alive) => !alive, 5000);

  const siblingAfter = service.sharedProcesses().processes.find(
    (process) => process.engine === "codex-magpie",
  );
  assert.equal(siblingAfter?.state, "running");
  assert.equal(siblingAfter?.pid, siblingPid);

  // The confirmed drain permits lazy replacement on the same slot.
  env.TEST_INITIALIZE_HANG = "";
  const replacement = await service.start(
    "owner-1",
    startInput({ type: "agy", prompt: "after startup stop", requestId: "starting-agy-2" }),
  );
  await waitStatus(service, replacement.worker.id, ["completed"], 15000);
  const replacementPid = await waitFor(
    () => readPid(agyPidFile),
    (value) => value !== null && value !== pid,
    5000,
  );
  assert.ok(replacementPid);
  const running = await waitFor(
    () => service.sharedProcesses(),
    (value) =>
      value.processes.some(
        (process) =>
          process.engine === "agy-acp" &&
          process.state === "running" &&
          process.pid === replacementPid,
      ),
    5000,
  );
  assert.equal(
    running.processes.find((process) => process.engine === "agy-acp")?.pid,
    replacementPid,
  );
});

test("Codex Magpie reports the app-server PID during initialize, fences the late handshake, and replaces lazily", async (t) => {
  const root = temporaryRoot("worker-process-codex-starting-");
  const bootLog = path.join(root, "codex-boot.log");
  const logFile = path.join(root, "app-server.log");
  const { service, env } = createService(t, root, {
    TEST_BOOT_LOG: bootLog,
    TEST_LOG: logFile,
    TEST_INITIALIZE_HANG: "1",
  });
  withEngines(service);

  const started = await service.start(
    "owner-1",
    startInput({ type: "codex-magpie", requestId: "starting-codex-1" }),
  );
  const pid = await waitFor(
    () => {
      try {
        return lastBootPid(bootLog);
      } catch {
        return null;
      }
    },
    (value) => value !== null,
    5000,
  );
  assert.ok(pid);
  await waitFor(
    () => service.sharedProcesses(),
    (value) =>
      value.processes.some(
        (process) =>
          process.engine === "codex-magpie" &&
          process.state === "starting" &&
          process.pid === pid,
      ),
    5000,
  );

  await assert.rejects(
    () => service.stopSharedProcess({ engine: "codex-magpie", pid: pid + 1 }),
    (error: unknown) => error instanceof WorkerFailure && error.code === "STALE_PID",
  );
  const stopped = await service.stopSharedProcess({ engine: "codex-magpie", pid });
  assert.equal(stopped.stopped, true);
  await waitStatus(service, started.worker.id, ["failed", "cancelled"], 15000);
  await waitFor(() => isAlive(pid), (alive) => !alive, 5000);

  const oldGeneration = fs
    .readFileSync(logFile, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { pid?: number; method?: string })
    .filter((entry) => entry.pid === pid);
  assert.ok(oldGeneration.some((entry) => entry.method === "initialize"));
  assert.equal(
    oldGeneration.some(
      (entry) => entry.method === "thread/start" || entry.method === "turn/start",
    ),
    false,
  );

  env.TEST_INITIALIZE_HANG = "";
  const replacement = await service.start(
    "owner-1",
    startInput({ type: "codex-magpie", requestId: "starting-codex-2" }),
  );
  await waitStatus(service, replacement.worker.id, ["completed"], 15000);
  const replacementPid = lastBootPid(bootLog);
  assert.notEqual(replacementPid, pid);
  const running = await waitFor(
    () => service.sharedProcesses(),
    (value) =>
      value.processes.some(
        (process) =>
          process.engine === "codex-magpie" &&
          process.state === "running" &&
          process.pid === replacementPid,
      ),
    5000,
  );
  assert.equal(
    running.processes.find((process) => process.engine === "codex-magpie")?.pid,
    replacementPid,
  );
});

test("an unconfirmed startup stop retains the known PID and blocks a duplicate spawn", async (t) => {
  const root = temporaryRoot("worker-process-unconfirmed-start-");
  const agyPidFile = path.join(root, "agy.pid");
  const spawnLog = path.join(root, "agy-spawn.log");
  const guardian = path.join(pluginRoot, "tests/fixtures/guardian-unconfirmed.mjs");
  const { service } = createService(
    t,
    root,
    {
      TEST_AGY_PID_FILE: agyPidFile,
      TEST_SPAWN_LOG_FILE: spawnLog,
      TEST_INITIALIZE_HANG: "1",
    },
    { guardianCommand: [process.execPath, guardian] },
  );
  withEngines(service);

  const started = await service.start(
    "owner-1",
    startInput({ type: "agy", prompt: "unconfirmed", requestId: "unconfirmed-agy-1" }),
  );
  const pid = await waitFor(() => readPid(agyPidFile), (value) => value !== null, 5000);
  assert.ok(pid);
  await waitFor(
    () => service.sharedProcesses(),
    (value) =>
      value.processes.some(
        (process) =>
          process.engine === "agy-acp" &&
          process.state === "starting" &&
          process.pid === pid,
      ),
    5000,
  );

  await assert.rejects(
    () => service.stopSharedProcess({ engine: "agy-acp", pid }),
    (error: unknown) => error instanceof WorkerFailure && error.code === "STOP_UNCONFIRMED",
  );
  const unconfirmed = await waitFor(
    () => service.sharedProcesses(),
    (value) =>
      value.processes.some(
        (process) =>
          process.engine === "agy-acp" &&
          process.state === "unconfirmed" &&
          process.pid === pid,
      ),
    5000,
  );
  assert.equal(
    unconfirmed.processes.find((process) => process.engine === "agy-acp")?.pid,
    pid,
  );
  await waitStatus(service, started.worker.id, ["failed", "cancelled"], 15000);

  const duplicate = await service.start(
    "owner-1",
    startInput({ type: "agy", prompt: "must not spawn", requestId: "unconfirmed-agy-2" }),
  );
  const failed = await waitStatus(service, duplicate.worker.id, ["failed"], 5000);
  assert.match(failed.latestRun!.error!.message, /未能确认退出/);
  const spawns = fs.readFileSync(spawnLog, "utf8").trim().split("\n").filter(Boolean);
  assert.equal(spawns.length, 1, "an unconfirmed startup group must not be replaced");
});

test("an official npm Codex launcher is bypassed for the exact native app-server", {
  skip:
    process.platform === "win32"
      ? "POSIX npm symlink layout"
      : !CODEX_TARGETS[`${process.platform}-${process.arch}`]
        ? "unsupported platform"
        : false,
}, async (t) => {
  const root = temporaryRoot("worker-process-codex-npm-");
  const target = CODEX_TARGETS[`${process.platform}-${process.arch}`]!;
  const prefix = path.join(root, "npm-prefix");
  const packageRoot = path.join(prefix, "lib/node_modules/@openai/codex");
  const platformRoot = path.join(packageRoot, "node_modules", target.platformPackage);
  const targetDir = path.join(platformRoot, "vendor", target.triple);
  const helperDir = path.join(targetDir, "codex-path");
  const nativePath = path.join(targetDir, "bin", "codex");
  const launcherMarker = path.join(root, "launcher-ran");
  const bootLog = path.join(root, "codex-boot.log");
  const logFile = path.join(root, "app-server.log");

  fs.mkdirSync(path.join(packageRoot, "bin"), { recursive: true });
  fs.writeFileSync(
    path.join(packageRoot, "package.json"),
    JSON.stringify({ name: "@openai/codex", version: "9999.0.0" }),
  );
  fs.writeFileSync(
    path.join(packageRoot, "bin/codex.js"),
    [
      "#!/usr/bin/env node",
      'import fs from "node:fs";',
      'import { spawn } from "node:child_process";',
      "fs.writeFileSync(process.env.TEST_LAUNCHER_MARKER, 'launcher');",
      'spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });',
      "setTimeout(() => process.exit(0), 1000);",
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  fs.mkdirSync(path.dirname(nativePath), { recursive: true });
  fs.copyFileSync(
    path.join(pluginRoot, "tests/fixtures/codex-app-server.mjs"),
    nativePath,
  );
  fs.copyFileSync(
    path.join(pluginRoot, "tests/fixtures/fake-codex-app-server.mjs"),
    path.join(path.dirname(nativePath), "fake-codex-app-server.mjs"),
  );
  fs.chmodSync(nativePath, 0o755);
  fs.mkdirSync(helperDir, { recursive: true });
  fs.writeFileSync(
    path.join(platformRoot, "package.json"),
    JSON.stringify({ name: target.platformPackage }),
  );
  fs.mkdirSync(path.join(prefix, "bin"), { recursive: true });
  fs.symlinkSync(
    "../lib/node_modules/@openai/codex/bin/codex.js",
    path.join(prefix, "bin/codex"),
  );

  const { service, data } = createService(
    t,
    root,
    {
      PATH: [path.join(prefix, "bin"), process.env.PATH ?? ""].join(path.delimiter),
      TEST_BOOT_LOG: bootLog,
      TEST_LOG: logFile,
      TEST_LAUNCHER_MARKER: launcherMarker,
    },
    {
      executablePaths: {
        pi: piFixture,
        codex: codexFixture,
        agy: agyFixture,
        "agy-acp": agyAcpFixture,
      },
    },
  );
  withEngines(service);

  const started = await service.start(
    "owner-1",
    startInput({ type: "codex-magpie", requestId: "npm-codex-1" }),
  );
  const worker = await waitStatus(service, started.worker.id, ["completed"], 15000);
  const boot = JSON.parse(
    fs.readFileSync(bootLog, "utf8").trim().split("\n").at(-1)!,
  ) as {
    pid: number;
    argv: string[];
    codexHome: string | null;
    path: string | null;
    managedByNpm: string | null;
    managedPackageRoot: string | null;
  };
  assert.equal(fs.existsSync(launcherMarker), false, "the npm launcher must not run");
  assert.equal(boot.argv[0], "app-server");
  assert.ok(boot.argv.includes('model_provider="magpie"'));
  assert.ok(boot.argv.includes("thread_unload_delay_secs=0"));
  assert.ok(boot.argv.includes('model_catalog_json="/Users/agent/.codex/magpie-models.json"'));
  assert.equal(boot.codexHome, path.join(root, "codex-home"));
  assert.equal(
    boot.path,
    [helperDir, path.join(prefix, "bin"), process.env.PATH ?? ""].join(path.delimiter),
  );
  assert.equal(boot.managedByNpm, "1");
  assert.equal(boot.managedPackageRoot, packageRoot);

  const spec = JSON.parse(
    fs.readFileSync(
      path.join(data, "logs", worker.id, worker.latestRun!.id, "spec.json"),
      "utf8",
    ),
  ) as { argv: string[] };
  assert.equal(fs.realpathSync(spec.argv[0]), fs.realpathSync(nativePath));
  const running = await waitFor(
    () => service.sharedProcesses(),
    (value) =>
      value.processes.some(
        (process) =>
          process.engine === "codex-magpie" &&
          process.state === "running" &&
          process.pid === boot.pid,
      ),
    5000,
  );
  assert.equal(
    running.processes.find((process) => process.engine === "codex-magpie")?.pid,
    boot.pid,
  );
  const initialize = fs
    .readFileSync(logFile, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as { method?: string; params?: { clientInfo?: { name?: string } } })
    .find((entry) => entry.method === "initialize");
  assert.equal(initialize?.params?.clientInfo?.name, "cloudcli-codex");

  await service.stopSharedProcess({ engine: "codex-magpie", pid: boot.pid });
  fs.rmSync(nativePath);
  const broken = await service.start(
    "owner-1",
    startInput({ type: "codex-magpie", requestId: "npm-codex-broken" }),
  );
  const brokenWorker = await waitStatus(service, broken.worker.id, ["failed"], 5000);
  assert.equal(brokenWorker.latestRun!.error!.code, "CODEX_INSTALL_BROKEN");
  assert.match(brokenWorker.latestRun!.error!.message, /缺少当前平台的原生二进制/);
  assert.equal(fs.existsSync(launcherMarker), false);
});

test("an official pnpm global shim is bypassed for the exact native app-server", {
  skip:
    process.platform === "win32"
      ? "POSIX pnpm shell shim layout"
      : !CODEX_TARGETS[`${process.platform}-${process.arch}`]
        ? "unsupported platform"
        : false,
}, async (t) => {
  const root = temporaryRoot("worker-process-codex-pnpm-");
  const target = CODEX_TARGETS[`${process.platform}-${process.arch}`]!;
  const pnpmHome = path.join(root, "pnpm home");
  const buildHash = "b17f-18edfde9ffc50c18-0";
  const globalRoot = path.join(pnpmHome, "global/v11", buildHash);
  const packageRoot = path.join(
    globalRoot,
    "node_modules/@openai/codex",
  );
  const targetDir = path.join(packageRoot, "vendor", target.triple);
  const helperDir = path.join(targetDir, "codex-path");
  const nativePath = path.join(targetDir, "bin", "codex");
  const launcherMarker = path.join(root, "launcher-ran");
  const bootLog = path.join(root, "codex-boot.log");
  const logFile = path.join(root, "app-server.log");
  const shimDir = path.join(pnpmHome, "bin");

  fs.mkdirSync(path.join(packageRoot, "bin"), { recursive: true });
  fs.writeFileSync(
    path.join(packageRoot, "package.json"),
    JSON.stringify({ name: "@openai/codex", version: "9999.0.0" }),
  );
  fs.writeFileSync(
    path.join(packageRoot, "bin/codex.js"),
    [
      "#!/usr/bin/env node",
      'import fs from "node:fs";',
      'import { spawn } from "node:child_process";',
      "fs.writeFileSync(process.env.TEST_LAUNCHER_MARKER, 'launcher');",
      `const child = spawn(process.execPath, [${JSON.stringify(codexMagpieFixture)}], { stdio: "inherit" });`,
      "child.on('exit', (code) => process.exit(code ?? 1));",
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  fs.mkdirSync(path.dirname(nativePath), { recursive: true });
  fs.copyFileSync(codexMagpieFixture, nativePath);
  fs.copyFileSync(
    path.join(pluginRoot, "tests/fixtures/fake-codex-app-server.mjs"),
    path.join(path.dirname(nativePath), "fake-codex-app-server.mjs"),
  );
  fs.chmodSync(nativePath, 0o755);
  fs.mkdirSync(helperDir, { recursive: true });

  fs.writeFileSync(
    path.join(globalRoot, "node_modules/.modules.yaml"),
    [
      'virtualStoreDir: ".pnpm"',
      '"packageManager": "pnpm@12.15.0"',
      "",
    ].join("\n"),
  );
  writePnpmGlobalShim(
    path.join(shimDir, "codex"),
    `../global/v11/${buildHash}/node_modules/@openai/codex/bin/codex.js`,
  );

  const { service, data } = createService(
    t,
    root,
    {
      PATH: [shimDir, process.env.PATH ?? ""].join(path.delimiter),
      TEST_BOOT_LOG: bootLog,
      TEST_LOG: logFile,
      TEST_LAUNCHER_MARKER: launcherMarker,
    },
    {
      executablePaths: {
        pi: piFixture,
        codex: codexFixture,
        agy: agyFixture,
        "agy-acp": agyAcpFixture,
      },
    },
  );
  withEngines(service);

  const started = await service.start(
    "owner-1",
    startInput({ type: "codex-magpie", requestId: "pnpm-codex-1" }),
  );
  const worker = await waitStatus(service, started.worker.id, ["completed"], 15000);
  const boot = JSON.parse(
    fs.readFileSync(bootLog, "utf8").trim().split("\n").at(-1)!,
  ) as {
    pid: number;
    argv: string[];
    codexHome: string | null;
    path: string | null;
    managedByNpm: string | null;
    managedByPnpm: string | null;
    managedPackageRoot: string | null;
  };
  assert.equal(fs.existsSync(launcherMarker), false, "the pnpm target launcher must not run");
  assert.equal(boot.argv[0], "app-server");
  assert.ok(boot.argv.includes('model_provider="magpie"'));
  assert.ok(boot.argv.includes("thread_unload_delay_secs=0"));
  assert.equal(boot.codexHome, path.join(root, "codex-home"));
  assert.equal(
    boot.path,
    [helperDir, shimDir, process.env.PATH ?? ""].join(path.delimiter),
  );
  assert.equal(boot.managedByNpm, null);
  assert.equal(boot.managedByPnpm, "1");
  assert.equal(boot.managedPackageRoot, packageRoot);

  const spec = JSON.parse(
    fs.readFileSync(
      path.join(data, "logs", worker.id, worker.latestRun!.id, "spec.json"),
      "utf8",
    ),
  ) as { argv: string[] };
  assert.deepEqual(spec.argv.slice(1), boot.argv);
  assert.equal(fs.realpathSync(spec.argv[0]), fs.realpathSync(nativePath));
  const running = await waitFor(
    () => service.sharedProcesses(),
    (value) =>
      value.processes.some(
        (process) =>
          process.engine === "codex-magpie" &&
          process.state === "running" &&
          process.pid === boot.pid,
      ),
    5000,
  );
  assert.equal(
    running.processes.find((process) => process.engine === "codex-magpie")?.pid,
    boot.pid,
  );
  const initialize = fs
    .readFileSync(logFile, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as { method?: string; params?: { clientInfo?: { name?: string } } })
    .find((entry) => entry.method === "initialize");
  assert.equal(initialize?.params?.clientInfo?.name, "cloudcli-codex");
});
