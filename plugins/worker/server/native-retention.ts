import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { nativeHome } from "./native.js";
import type { WorkerStore } from "./store.js";

/** Native session transcripts are independent of the one-day terminal history retention. */
const NATIVE_SESSION_RETENTION_MS = 3 * 86_400_000;

const PI_SESSION_FILE = /\.jsonl$/;
/** AGY keeps one SQLite main database per conversation, named by its UUID. */
const AGY_SESSION_FILE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.db$/i;

type NativeSessionRoot = {
  directory: string;
  type: "pi" | "agy";
  label: string;
};

export type ActiveNativeSession = {
  type: "pi" | "agy";
  sessionsRoot: string;
  nativeSessionId: string | null;
  nativeSessionFile: string | null;
};

type NativeSessionSweep = {
  dataDirectory: string;
  environment: NodeJS.ProcessEnv;
  now: number;
  activeRuns: ActiveNativeSession[];
  agySessions: Pick<WorkerStore, "agySessionIds" | "forgetAgySession">;
  log?: (message: string) => void;
};

type NativeSessionSweepSummary = {
  roots: number;
  deleted: number;
  skipped: number;
  failed: number;
};

/** Every root the Worker plugin cleans native sessions from, without duplicates. */
export function nativeSessionRoots(
  dataDirectory: string,
  environment: NodeJS.ProcessEnv,
): NativeSessionRoot[] {
  const home =
    environment.HOME?.trim() ||
    environment.USERPROFILE?.trim() ||
    os.homedir();
  const roots: NativeSessionRoot[] = [
    {
      directory: path.resolve(path.join(home, ".pi", "agent", "sessions")),
      type: "pi",
      label: "Pi default",
    },
    {
      directory: path.resolve(path.join(dataDirectory, "sessions", "pi")),
      type: "pi",
      label: "Worker Pi",
    },
    {
      directory: path.resolve(
        nativeHome("agy", dataDirectory, environment).home,
        "conversations",
      ),
      type: "agy",
      label: "AGY conversations",
    },
  ];
  const seen = new Set<string>();
  return roots.filter((root) => {
    if (seen.has(root.directory)) return false;
    seen.add(root.directory);
    return true;
  });
}

/** Deletes Pi and AGY native sessions older than three days while retaining referenced active sessions. */
export function sweepNativeSessions(
  options: NativeSessionSweep,
): NativeSessionSweepSummary {
  const roots = nativeSessionRoots(options.dataDirectory, options.environment);
  const protectedFiles = new Set<string>();
  const protectedRoots = new Set<string>();
  for (const run of options.activeRuns) {
    let located = false;
    if (run.nativeSessionFile) {
      protectedFiles.add(path.resolve(run.nativeSessionFile));
      located = true;
    }
    if (run.type === "agy" && run.nativeSessionId && path.basename(run.nativeSessionId) === run.nativeSessionId) {
      protectedFiles.add(path.resolve(run.sessionsRoot, run.nativeSessionId + ".db"));
      located = true;
    }
    // A recovered run without a usable identity must keep its own native root intact.
    if (!located) protectedRoots.add(path.resolve(run.sessionsRoot));
  }
  const summary: NativeSessionSweepSummary = {
    roots: roots.length,
    deleted: 0,
    skipped: 0,
    failed: 0,
  };
  const cutoff = options.now - NATIVE_SESSION_RETENTION_MS;
  const log = options.log ?? (() => {});
  for (const root of roots) {
    if (protectedRoots.has(root.directory)) continue;
    try {
      const stats = fs.lstatSync(root.directory);
      if (stats.isSymbolicLink()) continue;
      if (!stats.isDirectory()) {
        summary.failed++;
        log(
          `native session cleanup root is not a directory: ${root.label} ${root.directory}`,
        );
        continue;
      }
      if (root.type === "agy") {
        // Resolve HOME itself to allow OS aliases, then require the standard path below it.
        const userHome = path.resolve(root.directory, "../../..");
        const expected = path.join(
          fs.realpathSync(userHome),
          path.relative(userHome, root.directory),
        );
        if (fs.realpathSync(root.directory) !== expected) continue;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      summary.failed++;
      log(
        `native session cleanup root failed: ${root.label} ${root.directory}: ${message(error)}`,
      );
      continue;
    }
    sweepDirectory(root, root.directory, false);
  }
  log(
    `native session cleanup deleted=${summary.deleted} skipped=${summary.skipped} failed=${summary.failed}`,
  );
  return summary;

  function sweepDirectory(
    root: NativeSessionRoot,
    directory: string,
    inheritedProtection: boolean,
  ): void {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(directory, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      summary.failed++;
      log(
        `native session cleanup directory failed: ${root.label} ${directory}: ${message(error)}`,
      );
      return;
    }
    const agyHome = root.type === "agy" ? path.dirname(directory) : null;
    const ownedAgyIds = agyHome ? options.agySessions.agySessionIds(agyHome) : null;
    // AGY databases with -wal/-shm siblings may still be open; SQLite owns those files.
    const names = agyHome ? new Set(entries.map((entry) => entry.name)) : null;
    for (const entry of entries) {
      const file = path.join(directory, entry.name);
      // Never traverse links, even when a linked entry names a session file.
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        // AGY conversations are flat; only Pi stores sessions below encoded cwd directories.
        if (root.type === "pi")
          sweepDirectory(root, file, inheritedProtection || protectedRoots.has(file));
        continue;
      }
      const pattern = root.type === "agy" ? AGY_SESSION_FILE : PI_SESSION_FILE;
      if (!entry.isFile() || !pattern.test(entry.name)) continue;
      const sessionId = entry.name.slice(0, -".db".length);
      if (
        inheritedProtection ||
        protectedFiles.has(file) ||
        (ownedAgyIds && !ownedAgyIds.has(sessionId)) ||
        names?.has(entry.name + "-wal") ||
        names?.has(entry.name + "-shm")
      ) {
        summary.skipped++;
        continue;
      }
      try {
        if (fs.lstatSync(file).mtimeMs >= cutoff) {
          summary.skipped++;
          continue;
        }
        fs.unlinkSync(file);
        summary.deleted++;
        if (agyHome) options.agySessions.forgetAgySession(agyHome, sessionId);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        summary.failed++;
        log(
          `native session cleanup file failed: ${root.label} ${file}: ${message(error)}`,
        );
      }
    }
  }
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
