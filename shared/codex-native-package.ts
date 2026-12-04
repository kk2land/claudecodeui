import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

/** Native target triple and npm platform package per platform and CPU. */
const CODEX_TARGETS: Record<string, { triple: string; platformPackage: string }> = {
  'linux-x64': { triple: 'x86_64-unknown-linux-musl', platformPackage: '@openai/codex-linux-x64' },
  'linux-arm64': { triple: 'aarch64-unknown-linux-musl', platformPackage: '@openai/codex-linux-arm64' },
  'darwin-x64': { triple: 'x86_64-apple-darwin', platformPackage: '@openai/codex-darwin-x64' },
  'darwin-arm64': { triple: 'aarch64-apple-darwin', platformPackage: '@openai/codex-darwin-arm64' },
  'win32-x64': { triple: 'x86_64-pc-windows-msvc', platformPackage: '@openai/codex-win32-x64' },
  'win32-arm64': { triple: 'aarch64-pc-windows-msvc', platformPackage: '@openai/codex-win32-arm64' },
};

/**
 * The native binary and helper directories of one installed Codex package. Used by the
 * provider CLI resolver and by Worker app-server launches that must bypass the Node launcher.
 */
type CodexNativeBinary = {
  executablePath: string;
  pathDirs: string[];
};

/**
 * Describes one `@openai/codex` npm package root. `native` is null when the package is the
 * official launcher but its platform binary is missing; null is returned when the directory is
 * not an `@openai/codex` package at all, which lets callers keep custom wrappers untouched.
 */
type CodexPackageDescription = {
  launcherPath: string;
  native: CodexNativeBinary | null;
};

function isFile(filePath: string): boolean {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function isDirectory(directoryPath: string): boolean {
  try {
    return fs.statSync(directoryPath).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Finds the native binary in one `<triple>` folder. Current packages and the standalone
 * installer use `bin/codex` with helpers in `codex-path`; older npm packages used
 * `codex/codex` with helpers in `path`.
 */
function findCodexNativeInTargetDir(
  targetDir: string,
  platform: NodeJS.Platform = process.platform,
): CodexNativeBinary | null {
  const binaryName = platform === 'win32' ? 'codex.exe' : 'codex';
  for (const [binaryDir, helperDir] of [['bin', 'codex-path'], ['codex', 'path']] as const) {
    const executablePath = path.join(targetDir, binaryDir, binaryName);
    if (isFile(executablePath)) {
      const helpers = path.join(targetDir, helperDir);
      return { executablePath, pathDirs: isDirectory(helpers) ? [helpers] : [] };
    }
  }
  return null;
}

/**
 * Reads an `@openai/codex` npm package root and resolves its native binary from the optional
 * platform package relative to that root, falling back to the package's own legacy `vendor`
 * folder. The package name is checked so arbitrary `.js` scripts are never treated as Codex.
 */
export function describeCodexPackage(
  packageRoot: string,
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): CodexPackageDescription | null {
  const target = CODEX_TARGETS[`${platform === 'android' ? 'linux' : platform}-${arch}`];
  const packageJsonPath = path.join(packageRoot, 'package.json');
  const launcherPath = path.join(packageRoot, 'bin', 'codex.js');
  if (!target || !isFile(launcherPath)) {
    return null;
  }
  try {
    const manifest = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8')) as { name?: unknown };
    if (manifest.name !== '@openai/codex') {
      return null;
    }
  } catch {
    return null;
  }

  let vendorRoot = path.join(packageRoot, 'vendor');
  try {
    const platformPackageJson = createRequire(packageJsonPath).resolve(
      `${target.platformPackage}/package.json`,
    );
    vendorRoot = path.join(path.dirname(platformPackageJson), 'vendor');
  } catch {
    // Older releases ship the binaries inside @openai/codex itself.
  }
  return {
    launcherPath,
    native: findCodexNativeInTargetDir(path.join(vendorRoot, target.triple), platform),
  };
}

/**
 * Maps a PATH entry to an npm `@openai/codex` package root: a POSIX symlink that resolves to the
 * package's exact `bin/codex.js` launcher, a generated pnpm global shell shim that launches that
 * same launcher, or a Windows `.cmd` shim beside `node_modules`. Other entries return null so
 * standalone, custom `.js` wrappers and direct binaries keep running exactly as the user
 * configured them.
 */
export function codexNpmPackageRoot(
  pathEntry: string,
  platform: NodeJS.Platform = process.platform,
): string | null {
  let realPath: string;
  try {
    realPath = fs.realpathSync(pathEntry);
  } catch {
    return null;
  }
  const realName = path.basename(realPath).toLowerCase();
  if (realName === 'codex.js' && path.basename(path.dirname(realPath)) === 'bin') {
    return path.dirname(path.dirname(realPath));
  }
  if (platform === 'win32' && path.extname(pathEntry).toLowerCase() === '.cmd') {
    return path.join(path.dirname(pathEntry), 'node_modules', '@openai', 'codex');
  }
  if (platform !== 'win32') {
    return codexPnpmShimPackageRoot(realPath);
  }
  return null;
}

/** Generated pnpm global shims are small shell scripts; native Codex binaries are far larger. */
const PNPM_SHIM_MAX_BYTES = 64 * 1024;

/**
 * Reads only a generated pnpm global shell shim. The marker and `${basedir_abs}` line are part of
 * pnpm's static shim text; the target is resolved from the shim's physical directory instead of
 * executing or sourcing it, so a moved PNPM_HOME and paths with spaces keep working. A custom
 * wrapper with other text is left untouched.
 */
function codexPnpmShimPackageRoot(realPath: string): string | null {
  let size: number;
  try {
    const stat = fs.statSync(realPath);
    if (!stat.isFile() || stat.size > PNPM_SHIM_MAX_BYTES) return null;
    size = stat.size;
  } catch {
    return null;
  }
  if (size < 64) return null;
  let text: string;
  try {
    text = fs.readFileSync(realPath, 'utf8');
  } catch {
    return null;
  }
  if (
    !text.startsWith('#!/bin/sh\n') ||
    !text.includes('basedir_abs=$(CDPATH= cd -P -- "$basedir" && pwd -P)') ||
    !text.includes('\n# cmd-shim-target=')
  ) {
    return null;
  }
  // Only the generated Node forms (`exec node ...` or `exec "$basedir/node" ...`) count. A
  // comment, another binary with the same argument, or an unrelated line must not redirect a
  // custom wrapper.
  const targets = new Set<string>();
  const pattern =
    /^[ \t]*exec (?:node|"\$basedir\/node")[ \t]+"\$basedir_abs\/([^"\r\n]+?\/node_modules\/@openai\/codex\/bin\/codex\.js)" "\$@"$/gm;
  for (const match of text.matchAll(pattern)) {
    const relative = match[1]!;
    if (/["'`$\\]/.test(relative)) return null;
    targets.add(relative);
  }
  if (targets.size !== 1) return null;
  let target: string;
  try {
    target = fs.realpathSync(path.resolve(path.dirname(realPath), [...targets][0]!));
  } catch {
    return null;
  }
  if (
    path.basename(target) !== 'codex.js' ||
    path.basename(path.dirname(target)) !== 'bin' ||
    path.basename(path.dirname(path.dirname(target))) !== 'codex' ||
    path.basename(path.dirname(path.dirname(path.dirname(target)))) !== '@openai'
  ) {
    return null;
  }
  return path.dirname(path.dirname(target));
}

/** Package manager that owns one recognized `@openai/codex` install. */
type CodexPackageManager = 'npm' | 'pnpm' | 'bun' | 'vite-plus';

const CODEX_MANAGED_FLAGS: Record<CodexPackageManager, string> = {
  npm: 'CODEX_MANAGED_BY_NPM',
  pnpm: 'CODEX_MANAGED_BY_PNPM',
  bun: 'CODEX_MANAGED_BY_BUN',
  'vite-plus': 'CODEX_MANAGED_BY_VITE_PLUS',
};

/**
 * Best-effort ownership from an install's path. The official launcher runs a full metadata scan;
 * direct native launches only need to avoid claiming npm for a clearly pnpm/bun/vite-plus store.
 */
function codexPackageManager(packageRoot: string): CodexPackageManager {
  const normalized = packageRoot.split(path.sep).join('/');
  if (normalized.includes('/.bun/')) return 'bun';
  if (normalized.includes('/.pnpm/')) return 'pnpm';
  if (normalized.includes('/.vite-plus/')) return 'vite-plus';
  // pnpm's global flat layout keeps the package at node_modules/@openai/codex without a
  // .pnpm path segment. Its generated node_modules/.modules.yaml still records the owner.
  if (isPnpmNodeModules(path.dirname(path.dirname(packageRoot)))) return 'pnpm';
  return 'npm';
}

/** True when a node_modules directory carries pnpm's generated installation metadata. */
function isPnpmNodeModules(nodeModulesDir: string): boolean {
  let text: string;
  try {
    const metadataPath = path.join(nodeModulesDir, '.modules.yaml');
    const stat = fs.statSync(metadataPath);
    if (!stat.isFile() || stat.size > PNPM_SHIM_MAX_BYTES) return false;
    text = fs.readFileSync(metadataPath, 'utf8');
  } catch {
    return false;
  }
  return /(?:^|\n)\s*"?packageManager"?\s*:\s*"?pnpm@/.test(text);
}

/**
 * Copies an environment for a direct native launch of one recognized install: helper directories
 * first on PATH, the package root recorded, and exactly the install's owning package-manager flag
 * set so the app-server does not mistake a pnpm/bun install for npm.
 */
export function codexManagedEnvironment(
  baseEnv: NodeJS.ProcessEnv,
  packageRoot: string,
  pathDirs: string[],
  platform: NodeJS.Platform = process.platform,
): Record<string, string> {
  const env = prependCodexPathDirs(baseEnv, pathDirs, platform);
  for (const flag of Object.values(CODEX_MANAGED_FLAGS)) delete env[flag];
  env.CODEX_MANAGED_PACKAGE_ROOT = packageRoot;
  env[CODEX_MANAGED_FLAGS[codexPackageManager(packageRoot)]] = '1';
  return env;
}

/**
 * Copies an environment with the install's helper directories first on PATH. Windows keeps one
 * PATH key under any casing, so duplicate keys are removed rather than passed to the child.
 */
export function prependCodexPathDirs(
  baseEnv: NodeJS.ProcessEnv,
  pathDirs: string[],
  platform: NodeJS.Platform = process.platform,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value !== undefined) {
      env[key] = value;
    }
  }
  if (pathDirs.length === 0) {
    return env;
  }

  let pathKey = 'PATH';
  if (platform === 'win32') {
    const pathKeys = Object.keys(env).filter((key) => key.toLowerCase() === 'path');
    pathKey = pathKeys.includes('Path') ? 'Path' : pathKeys.at(-1) ?? 'Path';
    for (const key of pathKeys) {
      if (key !== pathKey) {
        delete env[key];
      }
    }
  }
  const rest = (env[pathKey] ?? '')
    .split(path.delimiter)
    .filter((entry) => entry && !pathDirs.includes(entry));
  env[pathKey] = [...pathDirs, ...rest].join(path.delimiter);
  return env;
}
