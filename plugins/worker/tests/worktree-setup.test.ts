import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { WorkspaceManager } from "../server/worktree.js";
import type { WorkerRecord } from "../shared/contracts.js";

function temporaryRoot(t: TestContext, prefix: string): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
}

function waitForFile(file: string): Promise<void> {
  return new Promise((resolve) => {
    const attempt = (): void => {
      if (fs.existsSync(file)) resolve();
      else setImmediate(attempt);
    };
    attempt();
  });
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function repository(root: string): string {
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo, { recursive: true });
  git(repo, ["init", "-b", "main"]);
  git(repo, ["config", "user.email", "worker@example.test"]);
  git(repo, ["config", "user.name", "Worker Test"]);
  fs.writeFileSync(
    path.join(repo, ".gitignore"),
    ".env.local\n.local/\nlink.txt\n",
  );
  fs.writeFileSync(path.join(repo, "tracked.txt"), "one\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "initial"]);
  return repo;
}

function configure(repo: string, config: unknown): void {
  const directory = path.join(repo, ".git", "info");
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(
    path.join(directory, "cloudcli-worker.json"),
    JSON.stringify(config),
  );
}

test("worktree setup stays disabled unless explicitly enabled", async (t) => {
  const root = temporaryRoot(t, "worker-setup-off-");
  const repo = repository(root);
  fs.writeFileSync(path.join(repo, ".env.local"), "TOKEN=off\n");
  configure(repo, {
    copy: [".env.local"],
    setup: "mkdir -p .local && echo ran > .local/setup.txt",
    port: true,
  });
  const manager = new WorkspaceManager(path.join(root, "data"));
  const workspace = await manager.resolve("w-off", repo, { mode: "worktree" });
  assert.equal(workspace.setup, undefined);
  assert.equal(workspace.port, undefined);
  assert.equal(fs.existsSync(path.join(workspace.path, ".env.local")), false);
  assert.equal(fs.existsSync(path.join(workspace.path, ".local")), false);
});

test("copies ignored files and runs setup with context env and a free port", async (t) => {
  const root = temporaryRoot(t, "worker-setup-on-");
  const repo = repository(root);
  fs.writeFileSync(path.join(repo, ".env.local"), "TOKEN=abc\n");
  configure(repo, {
    copy: [".env.local"],
    setup:
      'mkdir -p .local && printf "%s|%s|%s|%s|%s" "$CLOUDCLI_WORKTREE" "$CLOUDCLI_PROJECT_ROOT" "$CLOUDCLI_WORKER_ID" "$PORT" "$SECRET_TOKEN" > .local/setup.txt',
    port: true,
    env: { SECRET_TOKEN: "s3cr3t" },
  });
  const manager = new WorkspaceManager(path.join(root, "data"));
  const workspace = await manager.resolve("w-on", repo, {
    mode: "worktree",
    setup: true,
  });

  assert.equal(workspace.setup, true);
  assert.equal(typeof workspace.port, "number");
  assert.equal(
    fs.readFileSync(path.join(workspace.path, ".env.local"), "utf8"),
    "TOKEN=abc\n",
  );
  const parts = fs
    .readFileSync(path.join(workspace.path, ".local", "setup.txt"), "utf8")
    .split("|");
  assert.deepEqual(parts.slice(0, 3), [
    workspace.path,
    fs.realpathSync(repo),
    "w-on",
  ]);
  assert.equal(Number(parts[3]), workspace.port);
  assert.equal(parts[4], "s3cr3t");
  assert.equal(git(workspace.path, ["status", "--porcelain"]).trim(), "");
});

test("cleanup script runs with recorded port before the worktree is removed", async (t) => {
  const root = temporaryRoot(t, "worker-cleanup-script-");
  const repo = repository(root);
  process.env.CLOUDCLI_PLUGIN_HOST_SECRET = "fake-host-secret";
  t.after(() => delete process.env.CLOUDCLI_PLUGIN_HOST_SECRET);
  configure(repo, {
    port: true,
    env: {
      CLOUDCLI_PLUGIN_CONFIG_SECRET: "fake-config-secret",
      VISIBLE_SETTING: "ok",
    },
    cleanup:
      'printf "%s|%s|%s|%s|%s" "$CLOUDCLI_WORKER_ID" "$PORT" "${CLOUDCLI_PLUGIN_HOST_SECRET:-none}" "${CLOUDCLI_PLUGIN_CONFIG_SECRET:-none}" "$VISIBLE_SETTING" > "$CLOUDCLI_PROJECT_ROOT/cleanup-ran.txt"',
  });
  const manager = new WorkspaceManager(path.join(root, "data"));
  const workspace = await manager.resolve("w-clean", repo, {
    mode: "worktree",
    setup: true,
  });
  const worker = { id: "w-clean", workspace, type: "dsh" } as WorkerRecord;
  await manager.cleanup(worker);
  assert.equal(fs.existsSync(workspace.path), false);
  assert.equal(
    fs.readFileSync(path.join(repo, "cleanup-ran.txt"), "utf8"),
    "w-clean|" + workspace.port + "|none|none|ok",
  );
});

test("setup does not inherit plugin-private environment variables", async (t) => {
  const root = temporaryRoot(t, "worker-setup-env-");
  const repo = repository(root);
  process.env.CLOUDCLI_PLUGIN_HOST_SECRET = "fake-host-secret";
  t.after(() => delete process.env.CLOUDCLI_PLUGIN_HOST_SECRET);
  configure(repo, {
    setup:
      'mkdir -p .local && printf "%s|%s|%s" "${CLOUDCLI_PLUGIN_HOST_SECRET:-none}" "${CLOUDCLI_PLUGIN_CONFIG_SECRET:-none}" "$VISIBLE_SETTING" > .local/env.txt',
    env: {
      CLOUDCLI_PLUGIN_CONFIG_SECRET: "fake-config-secret",
      VISIBLE_SETTING: "ok",
    },
  });
  const manager = new WorkspaceManager(path.join(root, "data"));
  const workspace = await manager.resolve("w-env", repo, {
    mode: "worktree",
    setup: true,
  });
  assert.equal(
    fs.readFileSync(path.join(workspace.path, ".local", "env.txt"), "utf8"),
    "none|none|ok",
  );
});

test("existing cwd resolves relative to the project root", async (t) => {
  const root = temporaryRoot(t, "worker-existing-relative-");
  const repo = repository(root);
  fs.mkdirSync(path.join(repo, "nested"));
  fs.mkdirSync(path.join(root, "outside"));
  const manager = new WorkspaceManager(path.join(root, "data"));
  const expected = fs.realpathSync(path.join(repo, "nested"));
  const relative = await manager.resolve("w-rel", repo, {
    mode: "existing",
    cwd: "nested",
  });
  assert.equal(relative.path, expected);
  const absolute = await manager.resolve("w-abs", repo, {
    mode: "existing",
    cwd: path.join(repo, "nested"),
  });
  assert.equal(absolute.path, expected);
  await assert.rejects(
    manager.resolve("w-escape", repo, {
      mode: "existing",
      cwd: "../outside",
    }),
    /不属于项目/,
  );
});

test("a failing cleanup script keeps the workspace", async (t) => {
  const root = temporaryRoot(t, "worker-cleanup-fail-");
  const repo = repository(root);
  configure(repo, { cleanup: "exit 3" });
  const manager = new WorkspaceManager(path.join(root, "data"));
  const workspace = await manager.resolve("w-clean-fail", repo, {
    mode: "worktree",
    setup: true,
  });
  const worker = { id: "w-clean-fail", workspace, type: "dsh" } as WorkerRecord;
  await assert.rejects(manager.cleanup(worker), /清理脚本失败/);
  assert.equal(fs.existsSync(workspace.path), true);
});

test("rejects malicious copy paths and removes the failed worktree", async (t) => {
  const root = temporaryRoot(t, "worker-copy-bad-");
  const repo = repository(root);
  fs.writeFileSync(path.join(repo, ".env.local"), "TOKEN=abc\n");
  fs.writeFileSync(path.join(root, "outside.txt"), "outside\n");
  fs.symlinkSync(path.join(repo, "tracked.txt"), path.join(repo, "link.txt"));
  const manager = new WorkspaceManager(path.join(root, "data"));
  const cases: Array<{ name: string; copy: string[]; error: RegExp }> = [
    {
      name: "absolute",
      copy: [path.join(repo, ".env.local")],
      error: /相对路径/,
    },
    { name: "escaping", copy: ["../outside.txt"], error: /相对路径/ },
    { name: "symlink", copy: ["link.txt"], error: /符号链接/ },
    { name: "tracked", copy: ["tracked.txt"], error: /gitignored/ },
    {
      name: "overwrite",
      copy: [".env.local", ".env.local"],
      error: /拒绝覆盖/,
    },
  ];
  for (const [index, entry] of cases.entries()) {
    const workerId = "w-bad-" + index;
    configure(repo, { copy: entry.copy });
    await assert.rejects(
      manager.resolve(workerId, repo, { mode: "worktree", setup: true }),
      entry.error,
      entry.name,
    );
    assert.equal(
      fs.existsSync(path.join(root, "data", "worktrees", workerId)),
      false,
      entry.name + " must not leave an orphan worktree",
    );
  }
});

test("a failing setup script removes the worktree instead of leaving it orphaned", async (t) => {
  const root = temporaryRoot(t, "worker-setup-fail-");
  const repo = repository(root);
  configure(repo, { setup: "exit 7" });
  const manager = new WorkspaceManager(path.join(root, "data"));
  await assert.rejects(
    manager.resolve("w-setup-fail", repo, { mode: "worktree", setup: true }),
    /初始化脚本失败/,
  );
  assert.equal(
    fs.existsSync(path.join(root, "data", "worktrees", "w-setup-fail")),
    false,
  );
});

test("enabling setup without a local preset fails explicitly", async (t) => {
  const root = temporaryRoot(t, "worker-setup-missing-");
  const repo = repository(root);
  const manager = new WorkspaceManager(path.join(root, "data"));
  await assert.rejects(
    manager.resolve("w-missing", repo, { mode: "worktree", setup: true }),
    /缺少本地配置/,
  );
  assert.equal(
    fs.existsSync(path.join(root, "data", "worktrees", "w-missing")),
    false,
  );
});

test("a copy failure does not run cleanup for resources never created", async (t) => {
  const root = temporaryRoot(t, "worker-copy-no-cleanup-");
  const repo = repository(root);
  configure(repo, {
    copy: ["../outside.txt"],
    cleanup: 'touch "$CLOUDCLI_PROJECT_ROOT/cleanup-should-not-run"',
  });
  const manager = new WorkspaceManager(path.join(root, "data"));
  await assert.rejects(
    manager.resolve("w-no-cleanup", repo, { mode: "worktree", setup: true }),
    /相对路径/,
  );
  assert.equal(fs.existsSync(path.join(repo, "cleanup-should-not-run")), false);
  assert.equal(
    fs.existsSync(path.join(root, "data", "worktrees", "w-no-cleanup")),
    false,
  );
});

test("a failed setup still runs preset cleanup before removing the worktree", async (t) => {
  const root = temporaryRoot(t, "worker-setup-recover-");
  const repo = repository(root);
  configure(repo, {
    setup: "exit 9",
    cleanup:
      'printf "%s" "$CLOUDCLI_WORKER_ID" > "$CLOUDCLI_PROJECT_ROOT/setup-cleanup.txt"',
  });
  const manager = new WorkspaceManager(path.join(root, "data"));
  await assert.rejects(
    manager.resolve("w-recover", repo, { mode: "worktree", setup: true }),
    /初始化脚本失败/,
  );
  assert.equal(
    fs.readFileSync(path.join(repo, "setup-cleanup.txt"), "utf8"),
    "w-recover",
  );
  assert.equal(
    fs.existsSync(path.join(root, "data", "worktrees", "w-recover")),
    false,
  );
});

test("large setup output does not abort the script", async (t) => {
  const root = temporaryRoot(t, "worker-setup-output-");
  const repo = repository(root);
  configure(repo, {
    setup: "mkdir -p .local && (yes x | head -c 2097152) && touch .local/done",
  });
  const manager = new WorkspaceManager(path.join(root, "data"));
  const workspace = await manager.resolve("w-output", repo, {
    mode: "worktree",
    setup: true,
  });
  assert.equal(fs.existsSync(path.join(workspace.path, ".local", "done")), true);
});

test("setup timeout kills the whole script process group", async (t) => {
  const root = temporaryRoot(t, "worker-setup-timeout-");
  const repo = repository(root);
  const pidFile = path.join(root, "sleep.pid");
  configure(repo, {
    setup: "sleep 60 & echo $! > " + JSON.stringify(pidFile) + "; wait",
  });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const manager = new WorkspaceManager(path.join(root, "data"));
  const pending = manager.resolve("w-timeout", repo, {
    mode: "worktree",
    setup: true,
  });
  await waitForFile(pidFile);
  const pid = Number(fs.readFileSync(pidFile, "utf8"));
  assert.ok(pid > 0);
  t.mock.timers.tick(5 * 60 * 1000 + 1);
  t.mock.timers.reset();
  await assert.rejects(pending, /初始化脚本失败（超时）/);
  for (let index = 0; index < 50 && alive(pid); index++)
    await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(alive(pid), false);
});

test("successful setup keeps its background service running", async (t) => {
  const root = temporaryRoot(t, "worker-setup-background-");
  const repo = repository(root);
  const pidFile = path.join(root, "service.pid");
  configure(repo, {
    setup: "sleep 30 & echo $! > " + JSON.stringify(pidFile),
  });
  const manager = new WorkspaceManager(path.join(root, "data"));
  await manager.resolve("w-background", repo, {
    mode: "worktree",
    setup: true,
  });
  const pid = Number(fs.readFileSync(pidFile, "utf8"));
  assert.ok(pid > 0);
  assert.equal(alive(pid), true);
  t.after(() => {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      /* the service may already have exited */
    }
  });
});
