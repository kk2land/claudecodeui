import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";

import {
  resolveTaskWritePaths,
  taskInputVersion,
  taskPathsOverlap,
  verifyTaskHandoff,
} from "../server/task-workspace.js";
import { WorkspaceManager } from "../server/worktree.js";

const GIT_ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
};

function git(cwd: string, args: string[], input?: string): string {
  return execFileSync(
    "git",
    [
      "-c",
      "user.name=Task Workspace Test",
      "-c",
      "user.email=task-workspace@example.com",
      "-c",
      "commit.gpgsign=false",
      "-c",
      "init.defaultBranch=main",
      ...args,
    ],
    {
      cwd,
      encoding: "utf8",
      env: GIT_ENV,
      input,
      maxBuffer: 16 * 1024 * 1024,
      stdio: ["pipe", "pipe", "pipe"],
    },
  ).trim();
}

function tempDirectory(t: TestContext, prefix: string): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function createRepo(t: TestContext, prefix = "task-workspace-repo-"): {
  repo: string;
  realRepo: string;
} {
  const root = tempDirectory(t, prefix);
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  git(repo, ["init", "-q"]);
  fs.writeFileSync(path.join(repo, "README.md"), "base\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-qm", "base"]);
  return { repo, realRepo: fs.realpathSync(repo) };
}

function createWorktree(t: TestContext, repo: string, name: string): string {
  const root = path.dirname(repo);
  const worktree = path.join(root, name);
  git(repo, ["worktree", "add", "-q", "-b", `task/${name}`, worktree, "HEAD"]);
  return worktree;
}

function commitFile(worktree: string, file: string, content: string): string {
  fs.writeFileSync(path.join(worktree, file), content);
  git(worktree, ["add", "--", file]);
  git(worktree, ["commit", "-qm", `add ${file}`]);
  return git(worktree, ["rev-parse", "HEAD"]);
}

// --------------------------- resolveTaskWritePaths ------------

test("resolveTaskWritePaths canonicalizes legacy relative paths and preserves order", (t) => {
  const { repo, realRepo } = createRepo(t);
  fs.mkdirSync(path.join(repo, "src"));

  const resolved = resolveTaskWritePaths(repo, [
    "src/new.ts",
    "./src/../src/other.ts",
    "src/new.ts",
    "   ",
  ]);

  assert.deepEqual(resolved, [
    path.join(realRepo, "src/new.ts"),
    path.join(realRepo, "src/other.ts"),
  ]);
});

test("resolveTaskWritePaths returns an empty read-only scope", (t) => {
  const { repo } = createRepo(t);
  assert.deepEqual(resolveTaskWritePaths(repo, []), []);
});

test("resolveTaskWritePaths resolves symlinked parents for non-existent children", (t) => {
  const { repo, realRepo } = createRepo(t);
  fs.mkdirSync(path.join(repo, "real"));
  fs.symlinkSync("real", path.join(repo, "alias"), "dir");

  const resolved = resolveTaskWritePaths(repo, ["alias/new.txt"]);

  assert.deepEqual(resolved, [path.join(realRepo, "real", "new.txt")]);
});

test("resolveTaskWritePaths keeps absolute legacy paths outside cwd", (t) => {
  const { repo } = createRepo(t);
  const outside = path.join(fs.realpathSync(os.tmpdir()), `outside-${process.pid}.txt`);

  assert.deepEqual(resolveTaskWritePaths(repo, [outside]), [outside]);
});

// --------------------------- taskPathsOverlap ------------

test("taskPathsOverlap treats equal and ancestor paths as conflicting", (t) => {
  const { repo } = createRepo(t);

  assert.equal(taskPathsOverlap([path.join(repo, "src")], [path.join(repo, "src")]), true);
  assert.equal(
    taskPathsOverlap([path.join(repo, "src")], [path.join(repo, "src", "app.ts")]),
    true,
  );
  assert.equal(
    taskPathsOverlap([path.join(repo, "src", "app.ts")], [path.join(repo, "src")]),
    true,
  );
});

test("taskPathsOverlap honours path-component boundaries", (t) => {
  const { repo } = createRepo(t);

  assert.equal(
    taskPathsOverlap([path.join(repo, "app")], [path.join(repo, "application")]),
    false,
  );
  assert.equal(
    taskPathsOverlap([path.join(repo, "src", "a.ts")], [path.join(repo, "src", "b.ts")]),
    false,
  );
  assert.equal(
    taskPathsOverlap([path.join(repo, "new", "a.ts")], [path.join(repo, "new", "b.ts")]),
    false,
  );
});

test("taskPathsOverlap never conflicts for a read-only empty scope", (t) => {
  const { repo } = createRepo(t);

  assert.equal(taskPathsOverlap([], [path.join(repo, "src")]), false);
  assert.equal(taskPathsOverlap([path.join(repo, "src")], []), false);
  assert.equal(taskPathsOverlap([], []), false);
});

test("taskPathsOverlap resolves symlinked aliases to the same target", (t) => {
  const { repo } = createRepo(t);
  fs.mkdirSync(path.join(repo, "real"));
  fs.symlinkSync("real", path.join(repo, "alias"), "dir");

  assert.equal(
    taskPathsOverlap(
      [path.join(repo, "alias", "new.ts")],
      [path.join(repo, "real")],
    ),
    true,
  );
});

test("taskPathsOverlap keeps separate worktrees with disjoint paths parallel", (t) => {
  const { repo } = createRepo(t);
  const first = createWorktree(t, repo, "first");
  const second = createWorktree(t, repo, "second");

  assert.equal(
    taskPathsOverlap([path.join(first, "src", "app.ts")], [path.join(second, "src", "app.ts")]),
    false,
  );
});

// --------------------------- taskInputVersion ------------

test("taskInputVersion returns the clean HEAD commit", (t) => {
  const { repo } = createRepo(t);
  const head = git(repo, ["rev-parse", "HEAD"]);

  assert.equal(taskInputVersion(repo), head);
  assert.equal(taskInputVersion(repo, "HEAD"), head);
});

test("taskInputVersion rejects staged, unstaged and untracked changes", (t) => {
  const staged = createRepo(t, "task-workspace-staged-").repo;
  fs.writeFileSync(path.join(staged, "staged.txt"), "staged\n");
  git(staged, ["add", "staged.txt"]);
  assert.equal(taskInputVersion(staged), null);

  const unstaged = createRepo(t, "task-workspace-unstaged-").repo;
  fs.appendFileSync(path.join(unstaged, "README.md"), "changed\n");
  assert.equal(taskInputVersion(unstaged), null);

  const untracked = createRepo(t, "task-workspace-untracked-").repo;
  fs.writeFileSync(path.join(untracked, "loose.txt"), "loose\n");
  assert.equal(taskInputVersion(untracked), null);
});

test("taskInputVersion ignores gitignored files", (t) => {
  const { repo } = createRepo(t);
  fs.writeFileSync(path.join(repo, ".gitignore"), "*.log\n");
  git(repo, ["add", ".gitignore"]);
  git(repo, ["commit", "-qm", "ignore logs"]);
  fs.writeFileSync(path.join(repo, "debug.log"), "ignored\n");

  assert.equal(taskInputVersion(repo), git(repo, ["rev-parse", "HEAD"]));
});

test("taskInputVersion pins an explicit base ref to the checked-out commit", (t) => {
  const { repo } = createRepo(t);
  const previous = git(repo, ["rev-parse", "HEAD"]);
  commitFile(repo, "next.txt", "next\n");
  const head = git(repo, ["rev-parse", "HEAD"]);

  assert.equal(taskInputVersion(repo, previous), null);
  assert.equal(taskInputVersion(repo, "no-such-ref"), null);
  assert.equal(taskInputVersion(repo, head), head);
});

test("taskInputVersion returns an isolated worktree commit", (t) => {
  const { repo } = createRepo(t);
  const worktree = createWorktree(t, repo, "isolated");
  const commit = commitFile(worktree, "feature.ts", "export const value = 1;\n");

  assert.equal(taskInputVersion(worktree), commit);
});

test("taskInputVersion distinguishes subpackages at the same commit", (t) => {
  const { repo } = createRepo(t);
  fs.mkdirSync(path.join(repo, "pkgA"));
  fs.mkdirSync(path.join(repo, "pkgB"));
  fs.writeFileSync(path.join(repo, "pkgA", "package.json"), "{}\n");
  fs.writeFileSync(path.join(repo, "pkgB", "package.json"), "{}\n");
  git(repo, ["add", "pkgA", "pkgB"]);
  git(repo, ["commit", "-qm", "two packages"]);
  const head = git(repo, ["rev-parse", "HEAD"]);

  const pkgA = taskInputVersion(path.join(repo, "pkgA"));
  const pkgB = taskInputVersion(path.join(repo, "pkgB"));

  assert.equal(taskInputVersion(repo), head);
  assert.equal(pkgA, `${head}:pkgA`);
  assert.equal(pkgB, `${head}:pkgB`);
  assert.notEqual(pkgA, pkgB);

  fs.writeFileSync(path.join(repo, "pkgA", "draft.log"), "dirty\n");
  assert.equal(taskInputVersion(path.join(repo, "pkgA")), null);
});

test("taskInputVersion shares a subpackage identity across clean worktrees", (t) => {
  const { repo } = createRepo(t);
  fs.mkdirSync(path.join(repo, "pkgA"));
  fs.mkdirSync(path.join(repo, "pkgB"));
  fs.writeFileSync(path.join(repo, "pkgA", "package.json"), "{}\n");
  fs.writeFileSync(path.join(repo, "pkgB", "package.json"), "{}\n");
  git(repo, ["add", "pkgA", "pkgB"]);
  git(repo, ["commit", "-qm", "two packages"]);
  const head = git(repo, ["rev-parse", "HEAD"]);

  const first = createWorktree(t, repo, "first");
  const second = createWorktree(t, repo, "second");
  const firstIdentity = taskInputVersion(path.join(first, "pkgA"));
  const secondIdentity = taskInputVersion(path.join(second, "pkgA"));

  assert.equal(firstIdentity, `${head}:pkgA`);
  assert.equal(firstIdentity, secondIdentity);
  assert.equal(firstIdentity?.includes(first), false);
  assert.equal(taskInputVersion(path.join(first, "pkgB")), `${head}:pkgB`);
});

test("taskInputVersion returns null outside a git repository", (t) => {
  const directory = tempDirectory(t, "task-workspace-plain-");
  assert.equal(taskInputVersion(directory), null);
});

// --------------------------- verifyTaskHandoff: shared cwd ------------

test("verifyTaskHandoff verifies shared cwd artifacts by real existence", (t) => {
  const { repo } = createRepo(t);
  fs.mkdirSync(path.join(repo, "out"));
  fs.writeFileSync(path.join(repo, "out", "result.json"), "{}\n");

  assert.equal(
    verifyTaskHandoff(repo, repo, [{ path: "out/result.json" }, { path: "out" }]),
    true,
  );
  // The producer path resolves from the producer cwd, so a nested target sees out/result.json.
  assert.equal(
    verifyTaskHandoff(repo, path.join(repo, "out"), [{ path: "out/result.json" }]),
    true,
  );
  // A downstream-relative path must not select the same-named file inside the target.
  assert.equal(
    verifyTaskHandoff(repo, path.join(repo, "out"), [{ path: "result.json" }]),
    false,
  );
  assert.equal(verifyTaskHandoff(repo, repo, [{ path: "out/missing.json" }]), false);
  assert.equal(verifyTaskHandoff(repo, repo, []), false);
});

test("verifyTaskHandoff checks a committed artifact from a nested shared cwd", (t) => {
  const { repo } = createRepo(t);
  fs.mkdirSync(path.join(repo, "out"));
  const commit = commitFile(repo, "out/result.json", "{}\n");

  assert.equal(
    verifyTaskHandoff(repo, path.join(repo, "out"), [{ path: "out/result.json", commit }]),
    true,
  );
  fs.appendFileSync(path.join(repo, "out", "result.json"), "changed\n");
  assert.equal(
    verifyTaskHandoff(repo, path.join(repo, "out"), [{ path: "out/result.json", commit }]),
    false,
  );
});

test("verifyTaskHandoff rejects shared cwd artifacts changed after their commit", (t) => {
  const { repo } = createRepo(t);
  const commit = commitFile(repo, "artifact.txt", "v1\n");

  assert.equal(
    verifyTaskHandoff(repo, repo, [{ path: "artifact.txt", commit }]),
    true,
  );

  fs.appendFileSync(path.join(repo, "artifact.txt"), "unstaged\n");
  assert.equal(
    verifyTaskHandoff(repo, repo, [{ path: "artifact.txt", commit }]),
    false,
  );

  git(repo, ["checkout", "--", "artifact.txt"]);
  fs.appendFileSync(path.join(repo, "artifact.txt"), "staged\n");
  git(repo, ["add", "artifact.txt"]);
  assert.equal(
    verifyTaskHandoff(repo, repo, [{ path: "artifact.txt", commit }]),
    false,
  );
});

test("verifyTaskHandoff rejects untracked shared cwd artifacts declared with a commit", (t) => {
  const { repo } = createRepo(t);
  fs.writeFileSync(path.join(repo, "loose.txt"), "loose\n");
  const head = git(repo, ["rev-parse", "HEAD"]);

  assert.equal(
    verifyTaskHandoff(repo, repo, [{ path: "loose.txt", commit: head }]),
    false,
  );
});

test("verifyTaskHandoff does not confuse same-named files in nested directories", (t) => {
  const { repo } = createRepo(t);
  fs.mkdirSync(path.join(repo, "sub"));
  fs.writeFileSync(path.join(repo, "result.json"), "repo root\n");
  fs.writeFileSync(path.join(repo, "sub", "result.json"), "subdir\n");
  git(repo, ["add", "result.json", "sub/result.json"]);
  git(repo, ["commit", "-qm", "two results"]);
  const commit = git(repo, ["rev-parse", "HEAD"]);
  const sub = path.join(repo, "sub");

  // The producer file is the repo-root one, so the nested target's result.json is not the artifact.
  assert.equal(verifyTaskHandoff(repo, sub, [{ path: "result.json" }]), false);
  assert.equal(
    verifyTaskHandoff(repo, sub, [{ path: "result.json", commit }]),
    false,
  );
  // Naming the producer path explicitly must work, including an absolute in-repo path.
  assert.equal(
    verifyTaskHandoff(repo, sub, [{ path: "sub/result.json", commit }]),
    true,
  );
  assert.equal(
    verifyTaskHandoff(repo, sub, [{ path: path.join(sub, "result.json"), commit }]),
    true,
  );
});

test("verifyTaskHandoff maps sibling subdirectory artifacts through the producer cwd", (t) => {
  const { repo } = createRepo(t);
  fs.mkdirSync(path.join(repo, "left"));
  fs.mkdirSync(path.join(repo, "right"));
  fs.writeFileSync(path.join(repo, "left", "result.txt"), "left\n");
  fs.writeFileSync(path.join(repo, "right", "result.txt"), "right\n");
  git(repo, ["add", "left", "right"]);
  git(repo, ["commit", "-qm", "two sides"]);
  const commit = git(repo, ["rev-parse", "HEAD"]);
  const left = path.join(repo, "left");
  const right = path.join(repo, "right");

  // A bare downstream name still points at the producer's own file.
  assert.equal(verifyTaskHandoff(left, right, [{ path: "result.txt", commit }]), false);
  assert.equal(
    verifyTaskHandoff(left, right, [{ path: "../right/result.txt", commit }]),
    true,
  );
  assert.equal(
    verifyTaskHandoff(left, right, [{ path: path.join(right, "result.txt"), commit }]),
    true,
  );
  assert.equal(verifyTaskHandoff(left, left, [{ path: "result.txt", commit }]), true);
});

test("verifyTaskHandoff keeps shared artifacts inside the repository", (t) => {
  const { repo } = createRepo(t);
  const outside = path.dirname(repo);
  fs.writeFileSync(path.join(outside, "secret.txt"), "outside\n");
  fs.mkdirSync(path.join(outside, "elsewhere"));
  fs.writeFileSync(path.join(outside, "elsewhere", "note.txt"), "note\n");
  fs.symlinkSync(path.join(outside, "elsewhere"), path.join(repo, "link"), "dir");

  assert.equal(verifyTaskHandoff(repo, repo, [{ path: "../secret.txt" }]), false);
  assert.equal(verifyTaskHandoff(repo, repo, [{ path: "link/note.txt" }]), false);
  assert.equal(verifyTaskHandoff(repo, repo, [{ path: "README.md" }]), true);
});

// --------------------------- verifyTaskHandoff: independent worktree ------------

test("verifyTaskHandoff accepts a committed worktree artifact and rejects changes", (t) => {
  const { repo } = createRepo(t);
  const worktree = createWorktree(t, repo, "handoff");
  const commit = commitFile(worktree, "feature.ts", "export const value = 1;\n");

  assert.equal(
    verifyTaskHandoff(repo, worktree, [{ path: "feature.ts", commit }]),
    true,
  );

  fs.appendFileSync(path.join(worktree, "feature.ts"), "export const other = 2;\n");
  assert.equal(
    verifyTaskHandoff(repo, worktree, [{ path: "feature.ts", commit }]),
    false,
  );

  git(worktree, ["checkout", "--", "feature.ts"]);
  assert.equal(
    verifyTaskHandoff(repo, worktree, [{ path: "feature.ts", commit }]),
    true,
  );
});

test("verifyTaskHandoff maps a producer subdirectory path into another worktree", (t) => {
  const { repo } = createRepo(t);
  const producer = createWorktree(t, repo, "producer");
  fs.mkdirSync(path.join(producer, "pkg"));
  fs.writeFileSync(path.join(producer, "pkg", "out.txt"), "built\n");
  git(producer, ["add", "pkg/out.txt"]);
  git(producer, ["commit", "-qm", "build output"]);
  const commit = git(producer, ["rev-parse", "HEAD"]);

  const consumer = path.join(path.dirname(repo), "consumer");
  git(repo, ["worktree", "add", "-q", "-b", "consume", consumer, commit]);

  assert.equal(
    verifyTaskHandoff(producer, consumer, [{ path: "pkg/out.txt", commit }]),
    true,
  );
  assert.equal(
    verifyTaskHandoff(producer, consumer, [
      { path: path.join(producer, "pkg", "out.txt"), commit },
    ]),
    true,
  );

  fs.writeFileSync(path.join(consumer, "pkg", "out.txt"), "local draft\n");
  git(consumer, ["add", "pkg/out.txt"]);
  git(consumer, ["commit", "-qm", "replace output"]);
  assert.equal(
    verifyTaskHandoff(producer, consumer, [{ path: "pkg/out.txt", commit }]),
    false,
  );
});

test("verifyTaskHandoff judges declared artifacts rather than whole-worktree cleanliness", (t) => {
  const { repo } = createRepo(t);
  const worktree = createWorktree(t, repo, "partial");
  const commit = commitFile(worktree, "feature.ts", "export const value = 1;\n");
  fs.writeFileSync(path.join(worktree, "scratch.txt"), "unrelated draft\n");

  assert.equal(
    verifyTaskHandoff(repo, worktree, [{ path: "feature.ts", commit }]),
    true,
  );
  assert.equal(taskInputVersion(worktree), null);
});

test("verifyTaskHandoff requires verifiable commits for independent targets", (t) => {
  const { repo } = createRepo(t);
  const worktree = createWorktree(t, repo, "unverified");
  const commit = commitFile(worktree, "feature.ts", "export const value = 1;\n");

  assert.equal(verifyTaskHandoff(repo, worktree, [{ path: "feature.ts" }]), false);
  assert.equal(
    verifyTaskHandoff(repo, worktree, [{ path: "feature.ts", commit: "no-such-ref" }]),
    false,
  );
  assert.equal(
    verifyTaskHandoff(repo, worktree, [{ path: "missing.ts", commit }]),
    false,
  );
  assert.equal(
    verifyTaskHandoff(repo, worktree, [{ path: "../escape.ts", commit }]),
    false,
  );
});

test("verifyTaskHandoff verifies an independent target from a base that already sees the content", (t) => {
  const { repo } = createRepo(t);
  const worktree = createWorktree(t, repo, "planned");
  const commit = commitFile(worktree, "feature.ts", "export const value = 1;\n");
  const future = path.join(path.dirname(repo), "future-worktree");

  assert.equal(fs.existsSync(future), false);
  // The target base must itself provide the artifact content, so an older base cannot pass.
  assert.equal(
    verifyTaskHandoff(repo, future, [{ path: "feature.ts", commit }], "HEAD"),
    false,
  );
  assert.equal(
    verifyTaskHandoff(repo, future, [{ path: "feature.ts", commit }], commit),
    true,
  );
  assert.equal(
    verifyTaskHandoff(repo, future, [{ path: "feature.ts", commit }], "no-such-ref"),
    false,
  );
  assert.equal(verifyTaskHandoff(repo, future, [{ path: "feature.ts" }]), false);
  assert.equal(
    verifyTaskHandoff(repo, future, [{ path: "missing.ts", commit }], commit),
    false,
  );
});

test("verifyTaskHandoff compares pre-creation artifacts at the target base, not its history", (t) => {
  const { repo } = createRepo(t);
  const oldBase = git(repo, ["rev-parse", "HEAD"]);
  commitFile(repo, "upstream.txt", "upstream\n");
  const upstream = git(repo, ["rev-parse", "HEAD"]);

  const worktree = createWorktree(t, repo, "stacked");
  const artifact = commitFile(worktree, "feature.ts", "export const value = 1;\n");
  const future = path.join(path.dirname(repo), "stacked-worktree");

  assert.equal(
    verifyTaskHandoff(repo, future, [{ path: "feature.ts", commit: artifact }], oldBase),
    false,
  );
  assert.equal(
    verifyTaskHandoff(repo, future, [{ path: "feature.ts", commit: artifact }], upstream),
    false,
  );
  assert.equal(
    verifyTaskHandoff(repo, future, [{ path: "feature.ts", commit: artifact }], artifact),
    true,
  );
});

test("verifyTaskHandoff rejects a pre-creation artifact whose base content differs", (t) => {
  const { repo } = createRepo(t);
  const oldBase = git(repo, ["rev-parse", "HEAD"]);
  const overwrite = commitFile(repo, "README.md", "v2\n");
  const future = path.join(path.dirname(repo), "overwrite-worktree");

  assert.equal(
    verifyTaskHandoff(repo, future, [{ path: "README.md", commit: overwrite }], oldBase),
    false,
  );
  assert.equal(
    verifyTaskHandoff(repo, future, [{ path: "README.md", commit: overwrite }], overwrite),
    true,
  );
});

test("verifyTaskHandoff rejects coincidentally identical content from an unrelated commit", (t) => {
  const { repo } = createRepo(t);
  const base = git(repo, ["rev-parse", "HEAD"]);
  const blob = git(repo, ["hash-object", "-w", "--stdin"], "base\n");
  const tree = git(repo, ["mktree"], `100644 blob ${blob}\tREADME.md\n`);
  const unrelated = git(repo, ["commit-tree", tree, "-m", "unrelated identical"]);
  const future = path.join(path.dirname(repo), "unrelated-worktree");

  assert.equal(
    verifyTaskHandoff(repo, future, [{ path: "README.md", commit: unrelated }], base),
    false,
  );
  assert.equal(
    verifyTaskHandoff(repo, future, [{ path: "README.md", commit: base }], base),
    true,
  );
});

test("verifyTaskHandoff rejects a pre-creation commit outside the resolved base history", (t) => {
  const { repo } = createRepo(t);
  const base = git(repo, ["rev-parse", "HEAD"]);

  const blob = git(repo, ["hash-object", "-w", "--stdin"], "orphan\n");
  const tree = git(repo, ["mktree"], `100644 blob ${blob}\torphan.ts\n`);
  const orphan = git(repo, ["commit-tree", tree, "-m", "orphan root"]);
  const future = path.join(path.dirname(repo), "orphan-worktree");

  assert.equal(
    verifyTaskHandoff(repo, future, [{ path: "orphan.ts", commit: orphan }], base),
    false,
  );
  assert.equal(
    verifyTaskHandoff(repo, future, [{ path: "orphan.ts", commit: orphan }]),
    false,
  );
});

async function createManagedProducer(t: TestContext) {
  const { realRepo: repo } = createRepo(t);
  const manager = new WorkspaceManager(path.join(path.dirname(repo), "worker-data"));
  const source = await manager.resolve("producer", repo, { mode: "worktree" });
  fs.mkdirSync(path.join(source.path, "pkg"));
  const artifact = {
    path: "pkg/result.txt",
    commit: commitFile(source.path, "pkg/result.txt", "built\n"),
  };
  return { repo, source, artifact };
}

test("verifyTaskHandoff reads merged artifacts after a managed worktree is removed", async (t) => {
  const { repo, source, artifact } = await createManagedProducer(t);
  const future = path.join(path.dirname(repo), "future");
  git(repo, ["merge", "--ff-only", artifact.commit]);

  assert.equal(verifyTaskHandoff(source, repo, [artifact]), true);
  assert.equal(
    verifyTaskHandoff(source.path, repo, [
      { path: path.join(repo, artifact.path), commit: "HEAD" },
    ]),
    true,
  );

  git(repo, ["worktree", "remove", source.path]);
  assert.equal(fs.existsSync(source.path), false);
  assert.equal(verifyTaskHandoff(source, repo, [artifact]), true);
  assert.equal(
    verifyTaskHandoff(source, path.join(repo, "pkg"), [
      { ...artifact, path: path.join(source.path, artifact.path) },
    ]),
    true,
  );
  assert.equal(verifyTaskHandoff(source, future, [artifact], artifact.commit), true);
  assert.equal(verifyTaskHandoff(source.path, repo, [artifact]), false);
});

test("verifyTaskHandoff requires the managed record and original artifact path and commit", async (t) => {
  const { repo, source, artifact } = await createManagedProducer(t);
  git(repo, ["merge", "--ff-only", artifact.commit]);
  git(repo, ["worktree", "remove", source.path]);

  assert.equal(
    verifyTaskHandoff({ mode: "existing", path: source.path }, repo, [artifact]),
    false,
  );
  assert.equal(verifyTaskHandoff({ ...source, createdByPlugin: false }, repo, [artifact]), false);
  assert.equal(verifyTaskHandoff({ ...source, sourcePath: undefined }, repo, [artifact]), false);
  assert.equal(
    verifyTaskHandoff({ ...source, sourcePath: path.join(repo, "pkg") }, repo, [artifact]),
    false,
  );

  for (const commit of [undefined, "HEAD", "main", artifact.commit.slice(0, 12)]) {
    assert.equal(verifyTaskHandoff(source, repo, [{ ...artifact, commit }]), false);
  }
  for (const declared of ["result.txt", "../result.txt", path.join(repo, artifact.path)]) {
    assert.equal(verifyTaskHandoff(source, repo, [{ ...artifact, path: declared }]), false);
  }

  const unrelatedDirectory = path.join(repo, "elsewhere");
  fs.mkdirSync(unrelatedDirectory);
  assert.equal(verifyTaskHandoff(source, unrelatedDirectory, [artifact]), false);
  const future = path.join(path.dirname(repo), "future");
  assert.equal(
    verifyTaskHandoff(source, future, [{ ...artifact, commit: "HEAD" }], artifact.commit),
    false,
  );
  assert.equal(verifyTaskHandoff(source, future, [artifact]), false);
  assert.equal(verifyTaskHandoff(source, future, [artifact], "HEAD"), false);
  fs.writeFileSync(future, "occupied\n");
  assert.equal(verifyTaskHandoff(source, future, [artifact], artifact.commit), false);

  fs.mkdirSync(source.path);
  assert.equal(verifyTaskHandoff(source, repo, [artifact]), false);
});

test("verifyTaskHandoff checks target ancestry and content after managed worktree removal", async (t) => {
  const { repo, source, artifact } = await createManagedProducer(t);
  const sibling = createWorktree(t, repo, "sibling");
  commitFile(sibling, "sibling.txt", "different history\n");
  fs.mkdirSync(path.join(sibling, "pkg"));
  const siblingCommit = commitFile(sibling, artifact.path, "built\n");
  const future = path.join(path.dirname(repo), "future");

  git(repo, ["worktree", "remove", source.path]);
  assert.equal(verifyTaskHandoff(source, sibling, [artifact]), false);
  assert.equal(verifyTaskHandoff(source, future, [artifact], siblingCommit), false);

  git(repo, ["merge", "--ff-only", artifact.commit]);
  assert.equal(verifyTaskHandoff(source, repo, [artifact], artifact.commit), true);
  assert.equal(verifyTaskHandoff(source, repo, [artifact], siblingCommit), false);
  assert.equal(verifyTaskHandoff(repo, repo, [artifact], siblingCommit), false);

  fs.writeFileSync(path.join(repo, artifact.path), "changed\n");
  assert.equal(verifyTaskHandoff(source, repo, [artifact]), false);
  const changed = commitFile(repo, artifact.path, "changed\n");
  assert.equal(verifyTaskHandoff(source, repo, [artifact], artifact.commit), false);
  assert.equal(verifyTaskHandoff(source, future, [artifact], changed), false);
  assert.equal(verifyTaskHandoff(source, future, [artifact], artifact.commit), true);
});
