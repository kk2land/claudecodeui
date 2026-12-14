import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { WorkerWorkspace } from "../shared/contracts.js";

const GIT_MAX_BUFFER = 16 * 1024 * 1024;
const GIT_TIMEOUT_MS = 30_000;

/** A file or directory a finished task hands to a target workspace. */
export type TaskHandoffArtifact = {
  /** Artifact path relative to the producer cwd, or an absolute path. */
  path: string;
  /**
   * Isolated commit whose tree contains the artifact. Required for independent targets;
   * optional for a shared cwd, where it turns the check into a content comparison.
   */
  commit?: string;
};

// --------------------------- GIT AND PATH HELPERS ------------

/** Runs a read-only git command and returns trimmed stdout, or null on any failure. */
function gitOutput(cwd: string, args: string[]): string | null {
  try {
    const stdout = execFileSync("git", ["-C", cwd, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      maxBuffer: GIT_MAX_BUFFER,
      timeout: GIT_TIMEOUT_MS,
    });
    return stdout.trim();
  } catch {
    return null;
  }
}

/** True only when the git command exits successfully. */
function gitSucceeds(cwd: string, args: string[]): boolean {
  try {
    execFileSync("git", ["-C", cwd, ...args], {
      stdio: "ignore",
      timeout: GIT_TIMEOUT_MS,
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolves symlinks through the deepest existing ancestor so not-yet-created children compare
 * with their real parents. A path whose root cannot be resolved falls back to its lexical form.
 */
function canonicalize(target: string): string {
  let current = path.resolve(target);
  const missing: string[] = [];
  for (;;) {
    try {
      const real = fs.realpathSync(current);
      return missing.length > 0 ? path.join(real, ...missing.reverse()) : real;
    } catch {
      const parent = path.dirname(current);
      if (parent === current) {
        return path.join(current, ...missing.reverse());
      }
      missing.push(path.basename(current));
      current = parent;
    }
  }
}

/** True when both paths name the same entry or `parent` is an ancestor of `child`. */
function isSameOrAncestor(parent: string, child: string): boolean {
  if (parent === child) return true;
  const relative = path.relative(parent, child);
  return (
    relative.length > 0 &&
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

function isDirectory(target: string): boolean {
  try {
    return fs.statSync(target).isDirectory();
  } catch {
    return false;
  }
}

/** True when the path is available, following symlinks; a dangling link is not available. */
function entryExists(target: string): boolean {
  try {
    fs.statSync(target);
    return true;
  } catch {
    return false;
  }
}

/** Canonical git toplevel for an existing directory, or null when it is not a checkout. */
function repoRoot(cwd: string): string | null {
  const toplevel = gitOutput(cwd, ["rev-parse", "--show-toplevel"]);
  return toplevel ? canonicalize(toplevel) : null;
}

/** Git toplevel of the deepest existing ancestor directory, used for not-yet-created probes. */
function existingRepoRoot(target: string): string | null {
  let current = path.resolve(target);
  for (;;) {
    if (isDirectory(current)) return repoRoot(current);
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

/** Resolves any revision to a full commit id and rejects option-like or non-commit input. */
function resolveCommit(cwd: string, ref: string): string | null {
  const requested = ref.trim();
  if (!requested || requested.startsWith("-")) return null;
  const resolved = gitOutput(cwd, ["rev-parse", "--verify", `${requested}^{commit}`]);
  if (!resolved) return null;
  const firstLine = resolved.split("\n")[0]?.trim() ?? "";
  return /^[0-9a-f]{40,64}$/i.test(firstLine) ? firstLine : null;
}

/** True when `ancestor` is reachable from `descendant` in the repository containing `cwd`. */
function isAncestor(cwd: string, ancestor: string, descendant: string): boolean {
  return gitSucceeds(cwd, ["merge-base", "--is-ancestor", ancestor, descendant]);
}

/**
 * Repo-relative git path for an absolute artifact. Git path specs use forward slashes and never
 * escape the workspace; "." addresses the whole tree.
 */
function repoRelative(root: string, absolute: string): string | null {
  const relative = path.relative(root, absolute);
  if (relative === "") return ".";
  if (
    relative === ".." ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    return null;
  }
  return relative.split(path.sep).join("/");
}

/**
 * Literal pathspec for a repo-relative path so artifact names containing glob characters are
 * matched exactly. The whole tree needs no pathspec restriction.
 */
function literalPathspec(relative: string): string[] {
  return relative === "." ? [] : ["--", `:(literal)${relative}`];
}

/** True when the path exists as a blob or tree in the commit. */
function existsAtCommit(cwd: string, commit: string, relative: string): boolean {
  const spec = relative === "." ? `${commit}^{tree}` : `${commit}:${relative}`;
  return gitSucceeds(cwd, ["cat-file", "-e", spec]);
}

/** True when both commits have identical content at the path. */
function sameContentBetween(
  cwd: string,
  left: string,
  right: string,
  relative: string,
): boolean {
  return gitSucceeds(cwd, [
    "diff",
    "--quiet",
    left,
    right,
    ...literalPathspec(relative),
  ]);
}

/**
 * True when the working tree content for the path matches the commit. The path is repo-relative,
 * so status and the commit-to-worktree diff run from the repository root. Staged, unstaged and
 * untracked changes cannot pass by relying on HEAD alone.
 */
function matchesCommit(cwd: string, commit: string, relative: string): boolean {
  const pathspec = literalPathspec(relative);
  const status = gitOutput(cwd, [
    "status",
    "--porcelain=v1",
    "--untracked-files=normal",
    ...pathspec,
  ]);
  if (status === null || status.length > 0) return false;
  return gitSucceeds(cwd, ["diff", "--quiet", commit, ...pathspec]);
}

// --------------------------- WRITE-SCOPE RESOLUTION ------------

/**
 * Resolves a declared write scope to canonical absolute paths. Legacy `writePaths` may stay
 * cwd-relative; absolute values are accepted without being rebased. Blank entries are dropped and
 * duplicates removed while order is preserved. An empty result means a read-only task. Symlinks
 * are resolved through the deepest existing ancestor, and project membership is the caller's
 * responsibility.
 */
export function resolveTaskWritePaths(cwd: string, paths: string[]): string[] {
  const base = canonicalize(cwd);
  const resolved: string[] = [];
  const seen = new Set<string>();

  for (const entry of paths) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    const canonical = canonicalize(
      path.isAbsolute(trimmed) ? trimmed : path.join(base, trimmed),
    );
    if (seen.has(canonical)) continue;
    seen.add(canonical);
    resolved.push(canonical);
  }

  return resolved;
}

/**
 * Reports whether two resolved write scopes could modify the same path. Equal paths and directory
 * ancestors conflict, while `/repo/app` and `/repo/application` do not. Non-existent children
 * compare through their existing parent, and an empty read-only scope never conflicts. Separate
 * worktrees with disjoint paths remain parallel-safe. Inputs are expected to be absolute paths
 * from `resolveTaskWritePaths`; relative inputs fall back to the process cwd.
 */
export function taskPathsOverlap(left: string[], right: string[]): boolean {
  if (left.length === 0 || right.length === 0) return false;

  const canonicalLeft = left.map(canonicalize);
  const canonicalRight = right.map(canonicalize);
  for (const a of canonicalLeft) {
    for (const b of canonicalRight) {
      if (isSameOrAncestor(a, b) || isSameOrAncestor(b, a)) return true;
    }
  }
  return false;
}

// --------------------------- INPUT VERSION AND HANDOFF ------------

/**
 * Returns a verifiable input identity for verification-key comparison, or null when no
 * trustworthy version exists. At the repository root the identity is the commit SHA. In a
 * subdirectory it is `<commit>:<cwd relative to the git toplevel, posix separators>`, so the same
 * subpackage in two clean worktrees compares equal while different packages at one commit do not;
 * the absolute worktree name never enters the identity. The ref (default HEAD) must resolve, the
 * checked-out commit must be exactly that version when a ref is supplied, and the whole tree must
 * be clean: staged, unstaged and untracked changes all return null because HEAD alone cannot
 * represent them. Ignored files do not count. Handoff verification uses the real commit
 * separately.
 */
export function taskInputVersion(cwd: string, baseRef?: string): string | null {
  const root = repoRoot(cwd);
  if (!root) return null;

  const requested = baseRef?.trim();
  const commit = resolveCommit(cwd, requested || "HEAD");
  if (!commit) return null;

  if (requested && resolveCommit(cwd, "HEAD") !== commit) return null;

  const status = gitOutput(cwd, [
    "status",
    "--porcelain=v1",
    "--untracked-files=normal",
  ]);
  if (status === null || status.length > 0) return null;

  const realCwd = canonicalize(cwd);
  if (!isSameOrAncestor(root, realCwd)) return null;
  const relative = path.relative(root, realCwd);
  return relative ? `${commit}:${relative.split(path.sep).join("/")}` : commit;
}

/**
 * Verifies that a producer task's declared artifacts are readable by the target workspace. An
 * empty handoff is not evidence, so it never verifies.
 *
 * Artifact paths are the producer's contract: relative paths resolve from the run's
 * actual cwd, and absolute paths are accepted inside the repository. A shared cwd requires the
 * producer's real file to live inside the target workspace and be the same checkout; supplying a
 * commit also requires the visible content to match it. Nested or sibling directories never let a
 * same-named downstream file stand in for the producer's file.
 *
 * An independent target maps the producer's repo-relative path into the target checkout and
 * requires a verifiable commit for every artifact, the target to contain that commit, the path to
 * exist in it, and the visible content to match. A live source can also declare an absolute path
 * inside that checkout. A supplied base must be an ancestor of the target HEAD. Before the target
 * worktree exists, its base must contain the artifact commit and match its content at the path.
 *
 * For a removed worktree, pass the producer's persisted plugin-created workspace. Its recorded
 * path gives the original root for path mapping, and its sourcePath must still be a Git root.
 * Recovery requires a full artifact commit OID, a path inside the original worktree, and a full
 * target base OID for a future checkout. A live source keeps the legacy HEAD default.
 * Invalid input or normal git/path failure is reported as false.
 */
export function verifyTaskHandoff(
  source: string | WorkerWorkspace,
  targetCwd: string,
  artifacts: TaskHandoffArtifact[],
  targetBaseRef?: string,
): boolean {
  try {
    if (artifacts.length === 0) return false;

    const sourceCwd = typeof source === "string" ? source : source.path;
    const managed =
      typeof source !== "string" &&
      source.mode === "worktree" &&
      source.createdByPlugin === true
        ? source
        : null;
    const sourceRoot = repoRoot(sourceCwd);
    const sourceReal = canonicalize(sourceCwd);
    if (managed && (sourceCwd !== sourceReal || (sourceRoot && sourceRoot !== sourceReal)))
      return false;

    const targetExists = isDirectory(targetCwd);
    const targetReal = targetExists ? canonicalize(targetCwd) : path.resolve(targetCwd);
    const targetRoot = targetExists ? repoRoot(targetCwd) : null;
    const shared =
      targetExists &&
      (targetReal === sourceReal ||
        (sourceRoot !== null && sourceRoot === targetRoot));
    const pinnedBase = targetBaseRef?.trim();
    const head = targetRoot && (!shared || pinnedBase)
      ? resolveCommit(targetRoot, "HEAD")
      : null;
    if (targetExists && pinnedBase) {
      if (!targetRoot || !head) return false;
      const baseCommit = resolveCommit(targetRoot, pinnedBase);
      if (!baseCommit || !isAncestor(targetRoot, baseCommit, head)) return false;
    }

    if (shared) {
      for (const artifact of artifacts) {
        const declared = artifact.path.trim();
        if (!declared) return false;
        const absolute = path.resolve(sourceReal, declared);
        const canonical = canonicalize(absolute);
        if (!isSameOrAncestor(targetReal, canonical)) return false;
        if (sourceRoot && !isSameOrAncestor(sourceRoot, canonical)) return false;
        if (!entryExists(canonical)) return false;

        const commitRef = artifact.commit?.trim();
        if (!commitRef) continue;
        if (!sourceRoot) return false;
        const commit = resolveCommit(sourceCwd, commitRef);
        if (!commit) return false;
        const relative = repoRelative(sourceRoot, absolute);
        if (!relative || !existsAtCommit(sourceCwd, commit, relative)) return false;
        if (!matchesCommit(sourceRoot, commit, relative)) return false;
      }
      return true;
    }

    const sourceWasRemoved = sourceRoot === null;
    let sourceRepo = sourceRoot;
    if (!sourceRepo) {
      if (!managed?.sourcePath || fs.lstatSync(sourceCwd, { throwIfNoEntry: false }))
        return false;
      sourceRepo = repoRoot(managed.sourcePath);
      if (sourceRepo !== managed.sourcePath) return false;
    }

    if (targetExists && !targetRoot) return false;
    const probeRepo = !targetExists ? existingRepoRoot(targetCwd) : null;
    const comparisonRepo = targetRoot ?? probeRepo ?? sourceRepo;
    const targetCommit = targetRoot
      ? head
      : resolveCommit(comparisonRepo, pinnedBase || (sourceWasRemoved ? "" : "HEAD"));
    if (!targetCommit) return false;
    if (
      sourceWasRemoved &&
      !targetExists &&
      (targetCommit !== pinnedBase?.toLowerCase() ||
        fs.lstatSync(targetCwd, { throwIfNoEntry: false }))
    ) return false;

    for (const artifact of artifacts) {
      const declared = artifact.path.trim();
      if (!declared) return false;
      const absolute = path.resolve(sourceReal, declared);
      const fromSource = repoRelative(sourceRoot ?? sourceReal, absolute);
      const relative =
        fromSource ??
        (!sourceWasRemoved && targetRoot ? repoRelative(targetRoot, absolute) : null);
      if (!relative) return false;

      const commitRef = artifact.commit?.trim() ?? "";
      const commit = resolveCommit(sourceWasRemoved ? sourceRepo : comparisonRepo, commitRef);
      if (!commit || (sourceWasRemoved && commit !== commitRef.toLowerCase())) return false;
      if (!existsAtCommit(comparisonRepo, commit, relative)) return false;
      if (!isAncestor(comparisonRepo, commit, targetCommit)) return false;

      if (targetRoot) {
        const targetArtifact = path.resolve(targetRoot, relative);
        if (
          sourceWasRemoved &&
          (!isSameOrAncestor(targetReal, targetArtifact) ||
            !isSameOrAncestor(targetReal, canonicalize(targetArtifact)))
        ) return false;
        if (!entryExists(targetArtifact) || !matchesCommit(targetRoot, commit, relative))
          return false;
      } else {
        if (!existsAtCommit(comparisonRepo, targetCommit, relative)) return false;
        if (!sameContentBetween(comparisonRepo, targetCommit, commit, relative)) return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}
