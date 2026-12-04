#!/usr/bin/env node
/**
 * Executable wrapper for service-level tests. The shared fake app-server fixture is spawned by
 * the guardian as the process entry point, so it needs a shebang + executable bit of its own.
 * The dynamic import lets the wrapper record the real spawn argv/CODEX_HOME before the fixture's
 * stdio loop starts, which asserts the service's profile plumbing end to end.
 */
import fs from "node:fs";

const bootLog = process.env.TEST_BOOT_LOG;
if (bootLog) {
  fs.appendFileSync(
    bootLog,
    JSON.stringify({
      at: Date.now(),
      pid: process.pid,
      argv: process.argv.slice(2),
      codexHome: process.env.CODEX_HOME ?? null,
      path: process.env.PATH ?? null,
      managedByNpm: process.env.CODEX_MANAGED_BY_NPM ?? null,
      managedByPnpm: process.env.CODEX_MANAGED_BY_PNPM ?? null,
      managedPackageRoot: process.env.CODEX_MANAGED_PACKAGE_ROOT ?? null,
    }) + "\n",
  );
}

await import("./fake-codex-app-server.mjs");
