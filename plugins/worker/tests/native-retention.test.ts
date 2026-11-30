import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { TestContext } from "node:test";
import Database from "better-sqlite3";
import { WorkerService } from "../server/service.js";
import type { WorkerStore } from "../server/store.js";
import {
  createService,
  agyFixture,
  startInput,
  waitFor,
  waitStatus,
} from "./helpers.js";
import {
  nativeSessionRoots,
  sweepNativeSessions,
} from "../server/native-retention.js";
import type { WorkerConfig, WorkerRecord, WorkerRun, WorkerStatus } from "../shared/contracts.js";
import type { ActiveNativeSession } from "../server/native-retention.js";

const DAY = 86_400_000;
const NOW = new Date(2026, 9, 31, 12, 0, 0, 0).getTime();
const AGY_CONVERSATIONS = path.join(".gemini", "antigravity-cli", "conversations");
const AGY_CONFIG: WorkerConfig = {
  id: "agy-default",
  name: "agy#1",
  type: "agy",
  enabled: true,
  roles: [],
  concurrency: 1,
  hardTimeoutSeconds: 600,
  model: null,
  effort: null,
};

function temporaryRoot(prefix: string): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function write(file: string, content = "session"): string {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return file;
}

function age(file: string, milliseconds: number): void {
  const time = new Date(milliseconds);
  fs.utimesSync(file, time, time);
}

function environment(root: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return { HOME: path.join(root, "home"), ...extra };
}

function cleanup(
  data: string,
  env: NodeJS.ProcessEnv,
  options: {
    activeRuns?: ActiveNativeSession[];
    agyFiles?: string[];
    log?: (message: string) => void;
  } = {},
) {
  const agyIds = new Set(options.agyFiles?.map((file) => path.basename(file, ".db")));
  return sweepNativeSessions({
    dataDirectory: data,
    environment: env,
    now: NOW,
    activeRuns: options.activeRuns ?? [],
    agySessions: {
      agySessionIds: () => agyIds,
      forgetAgySession: (_home, id) => { agyIds.delete(id); },
    },
    log: options.log,
  });
}

test("native cleanup applies the strict three-day cutoff to Pi and AGY and preserves DSH files", (t) => {
  const root = temporaryRoot("worker-native-retention-");
  const data = path.join(root, "data");
  const home = path.join(root, "home");
  const agyRoot = path.join(home, AGY_CONVERSATIONS);
  fs.mkdirSync(agyRoot, { recursive: true });
  const withWal = path.join(agyRoot, randomUUID() + ".db");
  const openDatabase = new Database(withWal);
  t.after(() => {
    openDatabase.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  // Exclusive locking leaves only the WAL sidecar. Test SHM-only separately.
  openDatabase.pragma("locking_mode = EXCLUSIVE");
  openDatabase.pragma("journal_mode = WAL");
  openDatabase.exec("CREATE TABLE messages (id INTEGER PRIMARY KEY)");
  assert.ok(fs.existsSync(withWal + "-wal"));
  assert.equal(fs.existsSync(withWal + "-shm"), false);

  const configured = path.join(root, "custom-dsh");
  const env = environment(root, { CODEX_DSH_SESSIONS_ROOT: configured });
  const old = NOW - 3 * DAY - 1;
  const boundary = NOW - 3 * DAY;

  const custom = path.join(configured, "session-a");
  const dshFiles = [
    write(path.join(custom, "session.jsonl")),
    write(path.join(custom, "session.v1.jsonl")),
    write(path.join(custom, "session.v12.jsonl.zstd")),
    write(path.join(data, "sessions", "dsh", "worker-a", "session.jsonl")),
  ];
  const piRoot = path.join(home, ".pi", "agent", "sessions", "encoded-project");
  const pi = write(path.join(piRoot, "pi-session.jsonl"));
  const piBoundary = write(path.join(piRoot, "boundary.jsonl"));
  const workerPi = write(path.join(data, "sessions", "pi", "worker-pi.jsonl"));
  const agy = write(path.join(agyRoot, randomUUID() + ".db"));
  const agyBoundary = write(path.join(agyRoot, randomUUID() + ".db"));
  const agyNewer = write(path.join(agyRoot, randomUUID() + ".db"));
  const withShm = write(path.join(agyRoot, randomUUID() + ".db"));
  const outside = write(path.join(root, "outside.db"));
  const linked = path.join(agyRoot, randomUUID() + ".db");
  fs.symlinkSync(outside, linked);
  const linkTime = new Date(old);
  fs.lutimesSync(linked, linkTime, linkTime);

  const expired = [pi, workerPi, agy];
  const preservedOld = [
    ...dshFiles,
    write(path.join(piRoot, "pi-session.jsonl.lock")),
    write(path.join(piRoot, "pi-session.txt")),
    withWal,
    withWal + "-wal",
    withShm,
    write(withShm + "-shm"),
    write(path.join(agyRoot, "settings.db")),
    write(path.join(agyRoot, "nested", randomUUID() + ".db")),
    outside,
  ];
  for (const file of [...expired, ...preservedOld]) age(file, old);
  age(piBoundary, boundary);
  age(agyBoundary, boundary);
  age(agyNewer, NOW - DAY);

  const agyFiles = [agy, agyBoundary, agyNewer, withWal, withShm, linked];
  assert.deepEqual(cleanup(data, env, { agyFiles }), { roots: 3, deleted: 3, skipped: 5, failed: 0 });
  for (const file of expired) assert.equal(fs.existsSync(file), false, file);
  for (const file of [...preservedOld, piBoundary, agyBoundary, agyNewer])
    assert.ok(fs.existsSync(file), file);
  assert.ok(fs.lstatSync(linked).isSymbolicLink());
});

test("default roots exclude DSH and missing roots are harmless", (t) => {
  const root = temporaryRoot("worker-native-roots-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const data = path.join(root, "data");
  const home = path.join(root, "home");
  const env = environment(root);

  assert.deepEqual(
    nativeSessionRoots(data, env).map((item) => [item.type, item.directory]),
    [
      ["pi", path.join(home, ".pi", "agent", "sessions")],
      ["pi", path.join(data, "sessions", "pi")],
      ["agy", path.join(home, AGY_CONVERSATIONS)],
    ],
  );
  assert.deepEqual(cleanup(data, env), { roots: 3, deleted: 0, skipped: 0, failed: 0 });

  const defaultFile = write(
    path.join(home, "tmp", "codex-dsh-sessions", "session-default", "session.jsonl"),
  );
  age(defaultFile, NOW - 3 * DAY - 1);
  const piFile = write(path.join(home, ".pi", "agent", "sessions", "default.jsonl"));
  age(piFile, NOW - 3 * DAY - 1);
  assert.deepEqual(cleanup(data, env), { roots: 3, deleted: 1, skipped: 0, failed: 0 });
  assert.ok(fs.existsSync(defaultFile));
  assert.equal(fs.existsSync(piFile), false);
});

test("Pi protects only the referenced file and AGY protects only the database matching the session ID", (t) => {
  const root = temporaryRoot("worker-native-protected-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const data = path.join(root, "data");
  const env = environment(root);
  const agyRoot = path.join(root, "home", AGY_CONVERSATIONS);
  const piRoot = path.join(data, "sessions", "pi");
  const old = NOW - 3 * DAY - 1;

  const agyId = randomUUID();
  const activeAgy = write(path.join(agyRoot, agyId + ".db"));
  const inactiveAgy = write(path.join(agyRoot, randomUUID() + ".db"));
  const activePi = write(path.join(piRoot, "active.jsonl"));
  const inactivePi = write(path.join(piRoot, "inactive.jsonl"));
  for (const file of [activeAgy, inactiveAgy, activePi, inactivePi]) age(file, old);

  const summary = cleanup(data, env, {
    agyFiles: [activeAgy, inactiveAgy],
    activeRuns: [
      {
        type: "agy",
        sessionsRoot: agyRoot,
        nativeSessionId: agyId,
        nativeSessionFile: null,
      },
      {
        type: "pi",
        sessionsRoot: piRoot,
        nativeSessionId: null,
        nativeSessionFile: activePi,
      },
    ],
  });

  assert.deepEqual(summary, { roots: 3, deleted: 2, skipped: 2, failed: 0 });
  assert.ok(fs.existsSync(activeAgy));
  assert.equal(fs.existsSync(inactiveAgy), false);
  assert.ok(fs.existsSync(activePi));
  assert.equal(fs.existsSync(inactivePi), false);
});

test("the scheduled sweep protects active Pi and AGY references in every active status", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const root = temporaryRoot("worker-native-status-");
  const data = path.join(root, "data");
  const service = new WorkerService({
    dataDirectory: data,
    environment: environment(root),
    now: () => NOW,
  });
  t.after(async () => {
    finishActive(service);
    await service.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  service.recoverFromDisk();
  await flushPromises();
  t.mock.timers.tick(DAY - 1);

  const old = NOW - 3 * DAY - 1;
  const agyRoot = path.join(root, "home", AGY_CONVERSATIONS);
  const agyPlaceholder = path.join(data, "sessions", "agy");
  const agyHome = path.dirname(agyRoot);
  const piRoot = path.join(data, "sessions", "pi");
  const statuses: WorkerStatus[] = ["queued", "starting", "running", "stopping", "unknown"];
  const activeFiles: string[] = [];
  for (const status of statuses) {
    const agyId = randomUUID();
    seedRun(service.store, "agy-" + status, status, "agy", agyPlaceholder, null, {
      sessionId: agyId,
      home: agyHome,
    });
    seedRun(service.store, "pi-" + status, status, "pi", piRoot, status + ".jsonl");
    activeFiles.push(write(path.join(agyRoot, agyId + ".db")), path.join(piRoot, status + ".jsonl"));
  }
  const terminalAgyId = randomUUID();
  seedRun(service.store, "agy-terminal", "completed", "agy", agyPlaceholder, null, {
    sessionId: terminalAgyId,
    home: agyHome,
  });
  seedRun(service.store, "pi-terminal", "completed", "pi", piRoot, "terminal.jsonl");
  const terminalFiles = [
    write(path.join(agyRoot, terminalAgyId + ".db")),
    path.join(piRoot, "terminal.jsonl"),
  ];
  service.store.backfillAgySessions();
  for (const file of [...activeFiles, ...terminalFiles]) age(file, old);

  t.mock.timers.tick(1);
  await flushPromises();

  for (const file of activeFiles) assert.ok(fs.existsSync(file), file);
  for (const file of terminalFiles) assert.equal(fs.existsSync(file), false, file);
  assert.equal(service.store.run("agy-terminal")?.status, "completed");
  assert.equal(service.store.run("pi-terminal")?.status, "completed");
});

test("one failing root is logged and does not abort remaining roots", (t) => {
  const root = temporaryRoot("worker-native-failure-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const data = path.join(root, "data");
  const env = environment(root);
  write(path.join(root, "home", ".pi", "agent", "sessions"));
  const file = write(path.join(data, "sessions", "pi", "healthy.jsonl"));
  age(file, NOW - 3 * DAY - 1);
  const messages: string[] = [];

  const summary = cleanup(data, env, { log: (message) => messages.push(message) });

  assert.equal(summary.deleted, 1);
  assert.equal(summary.failed, 1);
  assert.equal(fs.existsSync(file), false);
  assert.ok(messages.some((message) => message.includes("root is not a directory")));
  assert.ok(messages.some((message) => message.includes("deleted=1")));
});

function serviceAt(
  t: TestContext,
  root: string,
  options: { now: () => number; data?: string } = { now: () => NOW },
): { service: WorkerService; data: string } {
  const data = options.data ?? path.join(root, "data");
  const service = new WorkerService({
    dataDirectory: data,
    environment: { ...environment(root), PATH: process.env.PATH },
    executablePaths: { agy: agyFixture },
    now: options.now,
  });
  t.after(async () => {
    await service.close();
  });
  return { service, data };
}

test("startup sweeps immediately and every fresh service sweeps again", async (t) => {
  const root = temporaryRoot("worker-native-startup-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const data = path.join(root, "data");
  const firstFile = write(
    path.join(data, "sessions", "pi", "first-start.jsonl"),
  );
  age(firstFile, NOW - 3 * DAY - 1);
  const first = serviceAt(t, root);
  first.service.recoverFromDisk();
  await waitUntil(() => !fs.existsSync(firstFile));
  await first.service.close();

  const restartFile = write(
    path.join(data, "sessions", "pi", "second-start.jsonl"),
  );
  age(restartFile, NOW - 3 * DAY - 1);
  const second = serviceAt(t, root);
  second.service.recoverFromDisk();
  await waitUntil(() => !fs.existsSync(restartFile));
});

test("startup cleans only its own AGY databases when two Worker stores share HOME", async (t) => {
  const root = temporaryRoot("worker-native-shared-home-");
  const { service: first, data: firstData } = serviceAt(t, root, {
    data: path.join(root, "first-data"),
    now: () => NOW,
  });
  const resumedId = randomUUID();
  const { service: second, env } = createService(
    t, root, { TEST_AGY_SESSION_ID: resumedId }, { now: () => NOW },
  );
  second.updateSettings({ configs: [AGY_CONFIG], defaultConfigId: AGY_CONFIG.id });
  const original = await second.start("owner-1", startInput({ type: "agy" }));
  await waitStatus(second, original.worker.id, ["completed"]);
  delete env.TEST_AGY_SESSION_ID;
  const blocker = await second.start("owner-1", startInput({
    type: "agy",
    prompt: "[scenario:sleep:30000] occupy the slot",
  }));
  await waitStatus(second, blocker.worker.id, ["running"]);
  const queued = await second.resume("owner-1", {
    workerId: original.worker.id,
    prompt: "resume the original conversation",
    requestId: "queued-resume",
  });
  assert.equal(queued.run.status, "queued");
  assert.equal(queued.run.nativeSessionId, resumedId);

  const agyRoot = path.join(root, "home", AGY_CONVERSATIONS);
  const agyHome = path.dirname(agyRoot);
  const ownedId = randomUUID();
  const externalId = randomUUID();
  const previousHomeId = randomUUID();
  fs.mkdirSync(agyRoot, { recursive: true });
  const databaseFiles = [ownedId, resumedId, externalId, previousHomeId].map((id) => {
    const file = path.join(agyRoot, id + ".db");
    const db = new Database(file);
    db.exec("CREATE TABLE messages (id INTEGER PRIMARY KEY)");
    db.close();
    age(file, NOW - 3 * DAY - 1);
    return file;
  });
  const [ownedFile, ...preservedFiles] = databaseFiles;
  seedRun(first.store, "legacy-agy", "completed", "agy", path.join(firstData, "sessions", "agy"), null, {
    sessionId: ownedId,
    home: agyHome,
    finishedAt: NOW - 2 * DAY,
  });
  seedRun(first.store, "previous-home", "completed", "agy", agyRoot, null, {
    sessionId: previousHomeId,
    home: path.join(root, "previous-home", ".gemini", "antigravity-cli"),
  });
  assert.equal(first.store.agySessionIds(agyHome).size, 0);
  assert.ok(second.store.agySessionIds(agyHome).has(resumedId));

  first.recoverFromDisk();
  await waitUntil(() => !fs.existsSync(ownedFile!));
  assert.equal(first.store.run("legacy-agy"), null);
  assert.equal(first.store.agySessionIds(agyHome).size, 0);
  for (const file of preservedFiles) assert.ok(fs.existsSync(file), file);
  assert.equal(second.store.run(queued.run.id)?.status, "queued");
  await first.close();
});

test("a new ACP session remains eligible after one-day history retention and restart", async (t) => {
  const root = temporaryRoot("worker-native-agy-acp-");
  let now = NOW;
  const sessionId = randomUUID();
  const { service, data } = createService(
    t, root, { TEST_AGY_SESSION_ID: sessionId }, { now: () => now },
  );
  service.updateSettings({ configs: [AGY_CONFIG], defaultConfigId: AGY_CONFIG.id });
  const started = await service.start("owner-1", startInput({
    type: "agy",
    prompt: "[scenario:sleep:30000] wait for cancellation",
  }));
  const run = await waitFor(
    () => service.store.run(started.run.id),
    (value) => value?.nativeSessionId === sessionId,
  );
  assert.equal(run?.status, "running");
  const agyRoot = path.join(root, "home", AGY_CONVERSATIONS);
  const agyHome = path.dirname(agyRoot);
  assert.deepEqual(service.store.agySessionIds(agyHome), new Set([sessionId]));
  const file = write(path.join(agyRoot, sessionId + ".db"));
  age(file, NOW);

  await service.cancel({ workerIds: [started.worker.id] }, "ui", "owner-1");
  await waitStatus(service, started.worker.id, ["cancelled"]);
  const logs = path.join(data, "logs", started.worker.id, started.run.id);
  assert.ok(fs.existsSync(path.join(logs, "events.log")));
  now += 2 * DAY;
  service.updateSettings({ configs: [AGY_CONFIG], defaultConfigId: AGY_CONFIG.id, retentionDays: 1 });
  assert.equal(service.store.run(started.run.id), null);
  assert.equal(fs.existsSync(logs), false);
  assert.ok(fs.existsSync(file));
  await service.close();

  now += 2 * DAY;
  const { service: restarted } = serviceAt(t, root, { data, now: () => now });
  assert.deepEqual(restarted.store.agySessionIds(agyHome), new Set([sessionId]));
  restarted.recoverFromDisk();
  await waitUntil(() => !fs.existsSync(file));
  assert.equal(restarted.store.agySessionIds(agyHome).size, 0);
  await restarted.close();
});

test("AGY refuses links below HOME and allows aliases above HOME", async (t) => {
  const parts = [".gemini", "antigravity-cli", "conversations"];
  for (const [index, part] of parts.entries()) {
    await t.test(part, (t) => {
      const root = temporaryRoot("worker-native-agy-link-");
      t.after(() => fs.rmSync(root, { recursive: true, force: true }));
      const env = environment(root);
      const home = env.HOME!;
      const outside = write(path.join(root, "outside", ...parts.slice(index + 1), randomUUID() + ".db"));
      age(outside, NOW - 3 * DAY - 1);
      const link = path.join(home, ...parts.slice(0, index + 1));
      fs.mkdirSync(path.dirname(link), { recursive: true });
      fs.symlinkSync(path.join(root, "outside"), link, "dir");
      const pi = write(path.join(home, ".pi", "agent", "sessions", "pi.jsonl"));
      age(pi, NOW - 3 * DAY - 1);

      const summary = cleanup(path.join(root, "data"), env, { agyFiles: [outside] });
      assert.equal(summary.deleted, 1);
      assert.equal(summary.failed, 0);
      assert.equal(fs.existsSync(pi), false);
      assert.ok(fs.existsSync(outside));
    });
  }

  await t.test("alias above HOME", (t) => {
    const root = temporaryRoot("worker-native-agy-alias-");
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const file = write(path.join(root, "actual", "home", AGY_CONVERSATIONS, randomUUID() + ".db"));
    age(file, NOW - 3 * DAY - 1);
    fs.symlinkSync(path.join(root, "actual"), path.join(root, "alias"), "dir");

    const summary = cleanup(path.join(root, "data"), environment(path.join(root, "alias")), { agyFiles: [file] });
    assert.equal(summary.deleted, 1);
    assert.equal(fs.existsSync(file), false);
  });
});

test("the 24-hour interval is measured from startup, not calendar 03:00", async (t) => {
  t.mock.timers.enable({
    apis: ["Date", "setInterval"],
    now: new Date(2026, 9, 31, 12, 0, 0, 0).getTime(),
  });
  const root = temporaryRoot("worker-native-interval-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const data = path.join(root, "data");
  const service = new WorkerService({
    dataDirectory: data,
    environment: environment(root),
    now: () => Date.now(),
  });
  t.after(async () => {
    await service.close();
  });
  const agyRoot = path.join(root, "home", AGY_CONVERSATIONS);
  const sessionId = randomUUID();
  seedRun(service.store, "scheduled-agy", "completed", "agy", agyRoot, null, {
    sessionId,
    home: path.dirname(agyRoot),
  });
  service.recoverFromDisk();
  await flushPromises();

  const file = write(path.join(agyRoot, sessionId + ".db"));
  age(file, Date.now() - 3 * DAY - 1);
  // The next calendar 03:00 is 15 hours after startup and must not sweep.
  t.mock.timers.tick(15 * 60 * 60 * 1000);
  await flushPromises();
  assert.ok(fs.existsSync(file));
  t.mock.timers.tick(9 * 60 * 60 * 1000 - 1);
  await flushPromises();
  assert.ok(fs.existsSync(file));
  t.mock.timers.tick(1);
  await flushPromises();
  assert.equal(fs.existsSync(file), false);
});

test("repeated recovery starts only one immediate sweep and one 24-hour timer", async (t) => {
  t.mock.timers.enable({
    apis: ["Date", "setInterval"],
    now: new Date(2026, 9, 31, 12, 0, 0, 0).getTime(),
  });
  const root = temporaryRoot("worker-native-repeat-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const data = path.join(root, "data");
  const messages: string[] = [];
  const writeStderr = process.stderr.write;
  process.stderr.write = ((chunk: unknown) => {
    messages.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
  t.after(() => {
    process.stderr.write = writeStderr;
  });
  const service = new WorkerService({
    dataDirectory: data,
    environment: environment(root),
    now: () => Date.now(),
  });
  t.after(async () => {
    await service.close();
  });
  service.recoverFromDisk();
  await flushPromises();
  service.recoverFromDisk();
  await flushPromises();
  assert.equal(
    messages.filter((message) => message.includes("native session cleanup deleted="))
      .length,
    1,
  );

  const file = write(path.join(data, "sessions", "pi", "repeat.jsonl"));
  age(file, Date.now() - 3 * DAY - 1);
  t.mock.timers.tick(DAY);
  await flushPromises();
  assert.equal(fs.existsSync(file), false);
  assert.equal(
    messages.filter((message) => message.includes("native session cleanup deleted="))
      .length,
    2,
  );
});

test("close awaits the in-flight sweep and clears the 24-hour timer", async (t) => {
  t.mock.timers.enable({
    apis: ["Date", "setInterval"],
    now: new Date(2026, 9, 31, 12, 0, 0, 0).getTime(),
  });
  const root = temporaryRoot("worker-native-close-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const data = path.join(root, "data");
  const file = write(path.join(data, "sessions", "pi", "closing.jsonl"));
  age(file, Date.now() - 3 * DAY - 1);
  const service = new WorkerService({
    dataDirectory: data,
    environment: environment(root),
    now: () => Date.now(),
  });
  service.recoverFromDisk();
  await service.close();
  assert.equal(fs.existsSync(file), false);

  const afterClose = write(
    path.join(data, "sessions", "pi", "closed.jsonl"),
  );
  age(afterClose, Date.now() - 3 * DAY - 1);
  t.mock.timers.tick(DAY);
  await flushPromises();
  assert.ok(fs.existsSync(afterClose));
});

test("recovery protects a known AGY ID in the recorded home with a legacy sessionsRoot", async (t) => {
  const root = temporaryRoot("worker-native-recover-id-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const data = path.join(root, "data");
  const env = environment(root);
  const agyRoot = path.join(root, "home", AGY_CONVERSATIONS);
  const placeholder = path.join(data, "sessions", "agy");
  const service = new WorkerService({
    dataDirectory: data,
    environment: env,
    now: () => NOW,
  });
  t.after(async () => {
    finishActive(service);
    await service.close();
  });
  const sessionId = randomUUID();
  const sessionFile = write(path.join(agyRoot, sessionId + ".db"));
  const terminalId = randomUUID();
  const terminalFile = write(path.join(agyRoot, terminalId + ".db"));
  age(sessionFile, NOW - 3 * DAY - 1);
  age(terminalFile, NOW - 3 * DAY - 1);
  seedRun(service.store, "terminal-id", "completed", "agy", placeholder, null, {
    sessionId: terminalId,
    home: path.dirname(agyRoot),
  });
  seedRun(
    service.store,
    "recovered-id",
    "running",
    "agy",
    placeholder,
    null,
    { sessionId, home: path.dirname(agyRoot) },
  );
  const messages = captureCleanupLogs(t);

  service.recoverFromDisk();
  await waitUntil(() => messages.some((message) => message.includes("deleted=")));

  assert.ok(fs.existsSync(sessionFile));
  assert.equal(fs.existsSync(terminalFile), false);
  const run = service.store.run("recovered-id")!;
  assert.equal(run.status, "unknown");
  assert.equal(run.nativeSessionId, sessionId);
  assert.equal(run.sessionsRoot, placeholder);
});

test("AGY recovery without an identity protects the recorded conversations root", async (t) => {
  const root = temporaryRoot("worker-native-recover-root-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const data = path.join(root, "data");
  const env = environment(root);
  const agyRoot = path.join(root, "home", AGY_CONVERSATIONS);
  const placeholder = path.join(data, "sessions", "agy");
  const piRoot = path.join(data, "sessions", "pi");
  const service = new WorkerService({
    dataDirectory: data,
    environment: env,
    now: () => NOW,
  });
  t.after(async () => {
    finishActive(service);
    await service.close();
  });
  const terminalId = randomUUID();
  const agyFile = write(path.join(agyRoot, terminalId + ".db"));
  const piFile = write(path.join(piRoot, "unrelated.jsonl"));
  age(agyFile, NOW - 3 * DAY - 1);
  age(piFile, NOW - 3 * DAY - 1);
  seedRun(service.store, "terminal-id", "completed", "agy", placeholder, null, {
    sessionId: terminalId,
    home: path.dirname(agyRoot),
  });
  seedRun(service.store, "no-identity", "unknown", "agy", placeholder, null, {
    sessionId: null,
    home: path.dirname(agyRoot),
  });
  const messages = captureCleanupLogs(t);

  service.recoverFromDisk();
  await waitUntil(() => messages.some((message) => message.includes("deleted=")));

  assert.ok(fs.existsSync(agyFile));
  assert.equal(fs.existsSync(piFile), false);
});

test("Pi launch persists its session file before finalize and cleanup protects it", async (t) => {
  const root = temporaryRoot("worker-native-pi-launch-");
  const { service, data, env } = createService(
    t,
    root,
    { TEST_SCENARIO: "sleep", TEST_DELAY_MS: "2000" },
    { now: () => NOW },
  );
  const started = await service.start(
    "owner-1",
    startInput({ type: "pi", requestId: "pi-launch-retention" }),
  );
  const running = await waitStatus(service, started.worker.id, [
    "starting",
    "running",
  ]);
  const run = await waitFor(
    () => service.store.run(running.latestRun!.id),
    (value) => value?.nativeSessionFile !== null && value !== null,
  );
  assert.ok(run);
  assert.equal(run.nativeSessionFile, path.join(data, "sessions", "pi", run.id + ".jsonl"));
  await waitFor(() => fs.existsSync(run.nativeSessionFile!), Boolean);
  age(run.nativeSessionFile!, NOW - 3 * DAY - 1);

  const summary = cleanup(data, env, {
    activeRuns: [{
      type: "pi",
      sessionsRoot: run.sessionsRoot,
      nativeSessionId: run.nativeSessionId,
      nativeSessionFile: run.nativeSessionFile,
    }],
  });
  assert.equal(summary.deleted, 0);
  assert.ok(fs.existsSync(run.nativeSessionFile!));
  await waitStatus(service, started.worker.id, ["completed"]);
});

test("invalid Pi protocol values do not crash live identity tracking", async (t) => {
  const root = temporaryRoot("worker-native-invalid-event-");
  const { service, env } = createService(t, root, { TEST_SCENARIO: "null-before-session" });
  const started = await service.start("owner-1", startInput({ requestId: "invalid-event" }));
  const failed = await waitStatus(service, started.worker.id, ["failed"]);
  assert.equal(failed.latestRun?.exitCode, 0, "invalid protocol is rejected despite a successful process exit");

  env.TEST_SCENARIO = "ok";
  const next = await service.start("owner-1", startInput({ requestId: "after-invalid-event" }));
  const completed = await waitStatus(service, next.worker.id, ["completed"]);
  assert.equal(completed.latestRun?.nativeSessionId, "session-fixture-1");
});

test("Pi and AGY roots follow their home resolution rules", (t) => {
  const root = temporaryRoot("worker-native-home-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const data = path.join(root, "data");
  const osHome = path.join(root, "os-home");
  const profileHome = path.join(root, "profile-home");
  const envHome = path.join(root, "env-home");
  t.mock.method(os, "homedir", () => osHome);

  for (const [env, piHome, agyHome] of [
    [{}, osHome, osHome],
    [{ USERPROFILE: profileHome }, profileHome, osHome],
    [{ HOME: envHome, USERPROFILE: profileHome }, envHome, envHome],
  ] as const) {
    assert.deepEqual(nativeSessionRoots(data, env).map((item) => item.directory), [
      path.join(piHome, ".pi", "agent", "sessions"),
      path.join(data, "sessions", "pi"),
      path.join(agyHome, AGY_CONVERSATIONS),
    ]);
  }
});

function seedRun(
  store: WorkerStore,
  id: string,
  status: WorkerStatus,
  type: WorkerRecord["type"],
  sessionsRoot: string,
  sessionFile: string | null,
  identity: { sessionId?: string | null; home?: string; finishedAt?: number } = {},
): void {
  const { sessionId = id, home = store.directory, finishedAt = NOW - DAY / 2 } = identity;
  const workerId = "worker-" + id;
  const worker: WorkerRecord = {
    id: workerId,
    type,
    configId: type + "-default",
    configName: type + " default",
    taskName: id,
    ownerId: "owner-1",
    parentSessionId: "parent-1",
    projectId: "project-1",
    projectPath: store.directory,
    writePaths: [],
    workspace: { mode: "existing", path: store.directory },
    cwd: store.directory,
    createdAt: new Date(NOW - 7 * DAY).toISOString(),
    latestRun: null,
  };
  const run: WorkerRun = {
    id,
    workerId,
    requestId: id,
    status,
    startedAt: new Date(NOW - 7 * DAY).toISOString(),
    finishedAt: status === "completed" ? new Date(finishedAt).toISOString() : null,
    model: null,
    provider: null,
    effort: null,
    timeoutSeconds: null,
    home,
    sessionsRoot,
    nativeSessionId: sessionId,
    nativeSessionFile:
      sessionFile === null ? null : path.join(sessionsRoot, sessionFile),
    exitCode: 0,
    finalText: null,
    error: null,
    usage: null,
    progress: {
      steps: null,
      phase: status,
      currentTool: null,
      lastEventAt: null,
      softReminderSentAt: null,
      hardTimeoutAt: null,
    },
  };
  if (run.nativeSessionFile) write(run.nativeSessionFile);
  store.createWorker(worker, run, "scope", id, "start", id);
}

function finishActive(service: WorkerService): void {
  for (const run of service.store.activeRuns()) {
    run.status = "interrupted";
    service.store.saveRun(run);
  }
}

function captureCleanupLogs(t: TestContext): string[] {
  const messages: string[] = [];
  t.mock.method(process.stderr, "write", (chunk: unknown) => {
    messages.push(String(chunk));
    return true;
  });
  return messages;
}

async function flushPromises(): Promise<void> {
  for (let index = 0; index < 5; index++) await Promise.resolve();
}

async function waitUntil(check: () => boolean, timeoutMs = 1000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for native cleanup");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test("native retention leaves a non-default PI_CODING_AGENT_DIR untouched", (t) => {
  const root = temporaryRoot("worker-pi-acp-retention-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const data = path.join(root, "data");
  const home = path.join(root, "home");
  const customAgentDir = path.join(root, "custom-pi-agent");
  const env = { HOME: home, PI_CODING_AGENT_DIR: customAgentDir };
  const roots = nativeSessionRoots(data, env).map((item) => item.directory);
  assert.ok(!roots.includes(path.resolve(path.join(customAgentDir, "sessions"))));
  assert.ok(roots.includes(path.resolve(path.join(home, ".pi", "agent", "sessions"))));
  assert.ok(roots.includes(path.resolve(path.join(data, "sessions", "pi"))));

  const now = Date.parse("2026-11-24T12:00:00.000Z");
  const oldTime = new Date(now - 3 * 86_400_000 - 1000);
  const encodedDir = path.join(customAgentDir, "sessions", "--tmp-project--");
  fs.mkdirSync(encodedDir, { recursive: true });
  const activeFile = path.join(encodedDir, "2026-11-20_active-sid.jsonl");
  const staleFile = path.join(encodedDir, "2026-11-20_stale-sid.jsonl");
  fs.writeFileSync(activeFile, "{}\n");
  fs.writeFileSync(staleFile, "{}\n");
  fs.utimesSync(activeFile, oldTime, oldTime);
  fs.utimesSync(staleFile, oldTime, oldTime);

  const summary = sweepNativeSessions({
    dataDirectory: data,
    environment: env,
    now,
    agySessions: { agySessionIds: () => new Set(), forgetAgySession: () => {} },
    activeRuns: [
      {
        type: "pi",
        sessionsRoot: path.join(customAgentDir, "sessions"),
        nativeSessionId: "active-sid",
        nativeSessionFile: activeFile,
      },
    ],
  });
  // The custom directory is outside the supported default roots and is never swept.
  assert.equal(summary.deleted, 0);
  assert.equal(fs.existsSync(activeFile), true);
  assert.equal(fs.existsSync(staleFile), true);
});
