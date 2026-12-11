import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { CodexAuthCoordinator } from '@/modules/providers/list/codex/codex-auth-coordinator.js';

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const FIXTURE = fileURLToPath(new URL('./fixtures/codex-auth-lock-child.ts', import.meta.url));

async function waitFor(predicate: () => boolean, label: string, timeoutMs = 2_000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${label}`);
    await sleep(5);
  }
}

function jwt(expSeconds: number, account = 'acc-1'): string {
  const payload = Buffer.from(JSON.stringify({ exp: expSeconds, chatgpt_account_id: account })).toString('base64url');
  return `header.${payload}.signature`;
}

function chatGptAuth(expSeconds: number, account = 'acc-1') {
  return {
    auth_mode: 'chatgpt',
    tokens: { access_token: jwt(expSeconds, account), account_id: account, refresh_token: 'secret-refresh' },
    last_refresh: new Date().toISOString(),
  };
}

async function tempAuth(record: unknown): Promise<{ dir: string; authPath: string }> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'codex-auth-coord-'));
  const authPath = path.join(dir, 'auth.json');
  if (record !== undefined) await writeFile(authPath, JSON.stringify(record));
  return { dir, authPath };
}

test('canonical path follows dangling file and directory symlinks and survives atomic replacement', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'codex-auth-canonical-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const shared = path.join(root, 'shared');
  const realHome = path.join(root, 'real-home');
  const otherHome = path.join(root, 'other-home');
  await Promise.all([mkdir(shared), mkdir(realHome), mkdir(otherHome)]);
  const homeLink = path.join(realHome, '.codex');
  await symlink(shared, homeLink, 'dir');
  const danglingFile = path.join(otherHome, 'auth.json');
  await symlink(path.join(shared, 'auth.json'), danglingFile, 'file');
  const lockRoot = path.join(root, 'locks');
  const expected = path.join(await realpath(shared), 'auth.json');

  const byDirectoryLink = new CodexAuthCoordinator({ authPath: path.join(homeLink, 'auth.json'), lockRoot });
  const byDanglingFileLink = new CodexAuthCoordinator({ authPath: danglingFile, lockRoot });
  t.after(() => Promise.all([byDirectoryLink.close(), byDanglingFileLink.close()]));
  await Promise.all([byDirectoryLink.start(), byDanglingFileLink.start()]);
  assert.equal(byDirectoryLink.canonicalAuthPath, expected);
  assert.equal(byDanglingFileLink.canonicalAuthPath, expected, 'a dangling shared symlink resolves to its missing target');

  const lockName = `${createHash('sha256').update(expected).digest('hex')}.sqlite`;
  assert.equal(byDirectoryLink.describe().lockFile, path.join(lockRoot, lockName));

  await writeFile(path.join(shared, 'auth.json'), JSON.stringify(chatGptAuth(Math.floor(Date.now() / 1000) + 3600)));
  const replacement = path.join(shared, 'auth.json.next');
  await writeFile(replacement, JSON.stringify(chatGptAuth(Math.floor(Date.now() / 1000) + 7200)));
  await rename(replacement, path.join(shared, 'auth.json'));

  const afterReplacement = new CodexAuthCoordinator({ authPath: path.join(homeLink, 'auth.json'), lockRoot });
  t.after(() => afterReplacement.close());
  await afterReplacement.start();
  assert.equal(afterReplacement.canonicalAuthPath, expected);
  assert.equal(afterReplacement.describe().lockFile, path.join(lockRoot, lockName));
});

test('production lock lives under the effective system user home, not HOME or CODEX_HOME', async (t) => {
  const { dir, authPath } = await tempAuth(chatGptAuth(Math.floor(Date.now() / 1000) + 3600));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const fakeSystemHome = path.join(dir, 'fake-system-home');
  const restoreHome = process.env.HOME;
  const restoreCodex = process.env.CODEX_HOME;
  process.env.HOME = path.join(dir, 'different-home');
  process.env.CODEX_HOME = path.join(dir, 'different-codex');
  const coordinator = new CodexAuthCoordinator({ authPath, resolveSystemHome: () => fakeSystemHome });
  t.after(async () => {
    await coordinator.close();
    if (restoreHome === undefined) delete process.env.HOME; else process.env.HOME = restoreHome;
    if (restoreCodex === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = restoreCodex;
  });
  await coordinator.start();
  const canonical = coordinator.canonicalAuthPath!;
  const expectedRoot = path.join(fakeSystemHome, '.cloudcli', 'locks', 'codex-auth');
  assert.equal(coordinator.describe().lockFile,
    path.join(expectedRoot, `${createHash('sha256').update(canonical).digest('hex')}.sqlite`));
});

test('an unavailable system home fails safe, then retries instead of falling back to HOME', async (t) => {
  const { dir, authPath } = await tempAuth(chatGptAuth(Math.floor(Date.now() / 1000) + 3600));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const systemHome = path.join(dir, 'system-home');
  let resolvedHome: string | null = null;
  const coordinator = new CodexAuthCoordinator({
    authPath,
    resolveSystemHome: () => resolvedHome,
    cadenceMs: 10,
  });
  t.after(() => coordinator.close());
  await coordinator.start();
  assert.equal(coordinator.describe().lockFile, null);
  assert.equal(coordinator.describe().transactionHeld, false);
  assert.equal(await coordinator.reserveManagedWriter(), null);

  resolvedHome = systemHome;
  await waitFor(() => coordinator.describe().transactionHeld, 'election after system home becomes available');
  const canonical = coordinator.canonicalAuthPath!;
  assert.equal(coordinator.describe().lockFile,
    path.join(systemHome, '.cloudcli', 'locks', 'codex-auth',
      `${createHash('sha256').update(canonical).digest('hex')}.sqlite`));
});

test('transient lock-directory initialization failures retry on the cadence without a later request', async (t) => {
  const { dir, authPath } = await tempAuth(chatGptAuth(Math.floor(Date.now() / 1000) + 3600));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const blocker = path.join(dir, 'blocker');
  await writeFile(blocker, 'not a directory');
  const lockRoot = path.join(blocker, 'locks');
  const coordinator = new CodexAuthCoordinator({ authPath, lockRoot, cadenceMs: 10 });
  t.after(() => coordinator.close());
  await coordinator.start();
  assert.equal(coordinator.describe().lockFile, null);
  await rm(blocker);
  await waitFor(() => coordinator.describe().lockFile !== null, 'initialization retry', 2_000);
  await waitFor(() => coordinator.describe().transactionHeld, 'election after retry');
});

test('one elected manager holds leadership and only one managed writer may reserve', async (t) => {
  const { dir, authPath } = await tempAuth(undefined);
  const lockRoot = path.join(dir, 'locks');
  t.after(() => rm(dir, { recursive: true, force: true }));
  const first = new CodexAuthCoordinator({ authPath, lockRoot });
  const second = new CodexAuthCoordinator({ authPath, lockRoot });
  t.after(() => Promise.all([first.close(), second.close()]));
  await first.start();
  await second.start();
  assert.equal(first.describe().transactionHeld, true, 'start elects without a managed child');
  const concurrent = await Promise.all([
    first.reserveManagedWriter(),
    first.reserveManagedWriter(),
  ]);
  assert.equal(concurrent.filter(Boolean).length, 1, 'only one concurrent request may reserve the writer slot');
  const firstLease = concurrent.find(Boolean);
  assert.ok(firstLease);
  assert.equal(await second.reserveManagedWriter(), null, 'a second process must not become a duplicate writer');
  firstLease.release();
  assert.equal(first.describe().transactionHeld, true, 'releasing the writer slot keeps leadership');
  const nextLease = await first.reserveManagedWriter();
  assert.ok(nextLease, 'the same leader may reserve again after release');
  assert.equal(await second.reserveManagedWriter(), null, 'the leader still owns the transaction');
  nextLease.release();
  await first.close();
  const secondLease = await second.reserveManagedWriter();
  assert.ok(secondLease, 'closing the leader lets the standby take over');
  secondLease.release();
});

test('the first managed reservation wins even when near-expiry renewal is due', async (t) => {
  const { dir, authPath } = await tempAuth(chatGptAuth(Math.floor(Date.now() / 1000) + 60));
  const coordinator = new CodexAuthCoordinator({
    authPath,
    lockRoot: path.join(dir, 'locks'),
    cadenceMs: 10,
  });
  let renewals = 0;
  coordinator.setRenewalRunner(async () => { renewals++; });
  t.after(async () => { await coordinator.close(); await rm(dir, { recursive: true, force: true }); });
  const lease = await coordinator.reserveManagedWriter();
  assert.ok(lease, 'the first caller must own the initial requested managed slot');
  await sleep(30);
  assert.equal(renewals, 0, 'idle renewal cannot take the only slot from the first caller');
  lease.release();
  await waitFor(() => renewals > 0, 'idle renewal after the first caller releases');
});

test('owner renews an idle near-expiry ChatGPT token with no chat process', async (t) => {
  const { dir, authPath } = await tempAuth(chatGptAuth(Math.floor(Date.now() / 1000) + 60));
  const lockRoot = path.join(dir, 'locks');
  t.after(() => rm(dir, { recursive: true, force: true }));
  const coordinator = new CodexAuthCoordinator({ authPath, lockRoot, cadenceMs: 10 });
  let renewals = 0;
  coordinator.setRenewalRunner(async () => { renewals++; });
  t.after(() => coordinator.close());
  await coordinator.start();
  await waitFor(() => renewals > 0, 'idle renewal');
  assert.equal(coordinator.describe().transactionHeld, true, 'the owner keeps leadership after renewal');
});

test('an older ChatGPT auth file without auth_mode still renews; explicit other modes do not', async (t) => {
  const legacy = chatGptAuth(Math.floor(Date.now() / 1000) + 60);
  delete (legacy as { auth_mode?: string }).auth_mode;
  const { dir, authPath } = await tempAuth(legacy);
  const coordinator = new CodexAuthCoordinator({ authPath, lockRoot: path.join(dir, 'locks'), cadenceMs: 10 });
  let renewals = 0;
  coordinator.setRenewalRunner(async () => { renewals++; });
  t.after(async () => { await coordinator.close(); await rm(dir, { recursive: true, force: true }); });
  await coordinator.start();
  await waitFor(() => renewals > 0, 'legacy ChatGPT renewal');

  const apiKey = await tempAuth({
    auth_mode: 'apiKey',
    tokens: { access_token: jwt(Math.floor(Date.now() / 1000) + 60) },
  });
  const apiCoordinator = new CodexAuthCoordinator({
    authPath: apiKey.authPath, lockRoot: path.join(apiKey.dir, 'locks'), cadenceMs: 5,
  });
  let apiRenewals = 0;
  apiCoordinator.setRenewalRunner(async () => { apiRenewals++; });
  t.after(async () => { await apiCoordinator.close(); await rm(apiKey.dir, { recursive: true, force: true }); });
  await apiCoordinator.start();
  await sleep(60);
  assert.equal(apiRenewals, 0, 'an explicit non-ChatGPT mode is never renewed proactively');
});

test('fresh, absent and non-ChatGPT auth never spawns a native renewal', async (t) => {
  const cases = [
    chatGptAuth(Math.floor(Date.now() / 1000) + 3600),
    undefined,
    { auth_mode: 'apiKey', tokens: { access_token: jwt(Math.floor(Date.now() / 1000) + 60) } },
    { auth_mode: 'chatgpt', tokens: { access_token: 'opaque-token' } },
  ];
  for (const record of cases) {
    const { dir, authPath } = await tempAuth(record);
    const coordinator = new CodexAuthCoordinator({ authPath, lockRoot: path.join(dir, 'locks'), cadenceMs: 5 });
    let renewals = 0;
    coordinator.setRenewalRunner(async () => { renewals++; });
    try {
      await coordinator.start();
      await sleep(60);
      assert.equal(renewals, 0, `unexpected renewal for ${JSON.stringify(record)}`);
    } finally {
      await coordinator.close();
      await rm(dir, { recursive: true, force: true });
    }
  }
});

test('a live managed chat renews in place instead of starting a second writer', async (t) => {
  const { dir, authPath } = await tempAuth(chatGptAuth(Math.floor(Date.now() / 1000) + 60));
  const coordinator = new CodexAuthCoordinator({ authPath, lockRoot: path.join(dir, 'locks'), cadenceMs: 10 });
  let readerCalls = 0;
  let renewals = 0;
  coordinator.setRenewalRunner(async () => { renewals++; });
  coordinator.registerManagedChat({
    async request<T>(method: string): Promise<T> {
      if (method === 'account/read') readerCalls++;
      return {} as T;
    },
  });
  t.after(async () => { await coordinator.close(); await rm(dir, { recursive: true, force: true }); });
  await coordinator.start();
  await waitFor(() => readerCalls > 0, 'live chat refresh');
  assert.equal(renewals, 0, 'the live managed connection owns the writer slot');
  assert.equal(coordinator.describe().transactionHeld, true);
});

test('a standby automatically takes over a closed idle owner with fresh auth and no chat', async (t) => {
  const { dir, authPath } = await tempAuth(chatGptAuth(Math.floor(Date.now() / 1000) + 3600));
  const lockRoot = path.join(dir, 'locks');
  t.after(() => rm(dir, { recursive: true, force: true }));
  const owner = new CodexAuthCoordinator({ authPath, lockRoot, cadenceMs: 10 });
  const standby = new CodexAuthCoordinator({ authPath, lockRoot, cadenceMs: 10 });
  let renewals = 0;
  owner.setRenewalRunner(async () => { renewals++; });
  standby.setRenewalRunner(async () => { renewals++; });
  t.after(() => Promise.all([owner.close(), standby.close()]));
  await owner.start();
  await standby.start();
  await waitFor(() => owner.describe().transactionHeld, 'owner election');
  assert.equal(standby.describe().transactionHeld, false, 'the standby is busy while the owner lives');
  await sleep(50);
  assert.equal(owner.describe().transactionHeld, true, 'an idle owner never drops leadership');
  await owner.close();
  await waitFor(() => standby.describe().transactionHeld, 'standby takeover');
  assert.equal(renewals, 0, 'fresh auth needs no native process');
});

test('shutdown waits for an in-flight renewal and then frees the SQLite lock', async (t) => {
  const { dir, authPath } = await tempAuth(chatGptAuth(Math.floor(Date.now() / 1000) + 60));
  const lockRoot = path.join(dir, 'locks');
  t.after(() => rm(dir, { recursive: true, force: true }));
  let started = false;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const coordinator = new CodexAuthCoordinator({ authPath, lockRoot, cadenceMs: 5 });
  coordinator.setRenewalRunner(async () => {
    started = true;
    await gate;
  });
  await coordinator.start();
  await waitFor(() => started, 'renewal start');
  const closing = coordinator.close();
  let closed = false;
  void closing.then(() => { closed = true; });
  await sleep(30);
  assert.equal(closed, false, 'close must wait for the writer to exit');
  release();
  await closing;
  const next = new CodexAuthCoordinator({ authPath, lockRoot });
  t.after(() => next.close());
  const lease = await next.reserveManagedWriter();
  assert.ok(lease, 'the lock is available after shutdown');
  lease.release();
});

test('quiesce stops new elections without releasing an active managed writer', async (t) => {
  const { dir, authPath } = await tempAuth(chatGptAuth(Math.floor(Date.now() / 1000) + 3600));
  const lockRoot = path.join(dir, 'locks');
  t.after(() => rm(dir, { recursive: true, force: true }));
  const owner = new CodexAuthCoordinator({ authPath, lockRoot, cadenceMs: 10 });
  const standby = new CodexAuthCoordinator({ authPath, lockRoot, cadenceMs: 10 });
  t.after(() => Promise.all([owner.close(), standby.close()]));
  const lease = await owner.reserveManagedWriter();
  assert.ok(lease);
  await owner.quiesce();
  assert.equal(await owner.reserveManagedWriter(), null, 'quiesced owner starts nothing new');
  assert.equal(await standby.reserveManagedWriter(), null, 'the active writer still holds the lock');
  lease.release();
  assert.equal(await standby.reserveManagedWriter(), null, 'leadership survives the writer slot release');
  await owner.close();
  const next = await standby.reserveManagedWriter();
  assert.ok(next, 'the lock is available once the writer exits');
  next.release();
});

function runLockChild(authPath: string, lockRoot: string, home: string) {
  const child = spawn(process.execPath, ['--import', 'tsx', FIXTURE, authPath, lockRoot, 'hold'], {
    env: { ...process.env, HOME: home, CODEX_HOME: '', TSX_TSCONFIG_PATH: 'server/tsconfig.json' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const events: Array<{ event: string; canonicalAuthPath?: string }> = [];
  const lines = createInterface({ input: child.stdout });
  lines.on('line', (line) => {
    try { events.push(JSON.parse(line) as { event: string; canonicalAuthPath?: string }); } catch { /* banner */ }
  });
  const stderr: string[] = [];
  createInterface({ input: child.stderr }).on('line', (line) => { stderr.push(line); });
  child.once('exit', (code) => { events.push({ event: `exit:${code ?? 'signal'}` }); });
  return {
    child,
    events,
    stderr,
    release: () => child.stdin.write('release\n'),
    exited: new Promise<number | null>((resolve) => child.once('exit', (code) => resolve(code))),
  };
}

test('real OS processes sharing a canonical auth symlink contend, release and take over', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'codex-auth-process-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const shared = path.join(root, 'shared');
  const otherShared = path.join(root, 'other-shared');
  const homeA = path.join(root, 'home-a');
  const homeB = path.join(root, 'home-b');
  const homeC = path.join(root, 'home-c');
  await Promise.all([mkdir(shared), mkdir(otherShared), mkdir(homeA), mkdir(homeB), mkdir(homeC)]);
  await symlink(shared, path.join(homeA, '.codex'), 'dir');
  await symlink(shared, path.join(homeB, '.codex'), 'dir');
  await symlink(otherShared, path.join(homeC, '.codex'), 'dir');
  const lockRoot = path.join(root, 'locks');

  const first = runLockChild(path.join(homeA, '.codex', 'auth.json'), lockRoot, homeA);
  t.after(() => { if (first.child.exitCode === null) first.child.kill('SIGKILL'); });
  await waitFor(() => first.events.length > 0, 'first process election', 10_000);
  assert.equal(first.events[0]!.event, 'locked', `child stderr: ${first.stderr.join('\n')}`);
  const canonical = first.events[0]!.canonicalAuthPath!;
  assert.equal(canonical, path.join(await realpath(shared), 'auth.json'));

  const second = runLockChild(path.join(homeB, '.codex', 'auth.json'), lockRoot, homeB);
  t.after(() => { if (second.child.exitCode === null) second.child.kill('SIGKILL'); });
  await waitFor(() => second.events.length > 0, 'second process busy', 10_000);
  assert.equal(second.events[0]!.event, 'busy', 'the second OS process must be a standby');
  assert.equal(second.events[0]!.canonicalAuthPath, canonical, 'different HOME symlinks resolve to one lock');
  await sleep(100);
  assert.equal(second.events.some((entry) => entry.event === 'acquired'), false,
    'an idle owner must not drop leadership while its process lives');

  const other = runLockChild(path.join(homeC, '.codex', 'auth.json'), lockRoot, homeC);
  t.after(() => { if (other.child.exitCode === null) other.child.kill('SIGKILL'); });
  await waitFor(() => other.events.length > 0, 'unrelated credential group election', 10_000);
  assert.equal(other.events[0]!.event, 'locked', 'an unrelated canonical auth file has its own lock');

  first.release();
  assert.equal(await first.exited, 0);
  await waitFor(() => second.events.some((entry) => entry.event === 'acquired'), 'standby takeover', 10_000);
  second.release();
  const code = await second.exited;
  assert.equal(code, 0);
  other.release();
  assert.equal(await other.exited, 0);
});
