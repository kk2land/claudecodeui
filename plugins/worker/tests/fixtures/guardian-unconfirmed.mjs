#!/usr/bin/env node
import fs from "node:fs";
import { spawn } from "node:child_process";

/**
 * Test-only guardian: reports the native PID, then kills its group on stop without writing
 * `final.json`. This simulates an unconfirmable group exit so service tests can prove the PID
 * is retained and a replacement stays blocked.
 */
const spec = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
const [executable, ...args] = spec.argv;
const child = spawn(executable, args, {
  cwd: spec.cwd,
  env: process.env,
  detached: process.platform !== "win32",
  stdio: ["inherit", "inherit", "inherit"],
});
process.send?.({ type: "started", pid: child.pid ?? null });

function terminate() {
  try {
    if (process.platform !== "win32" && child.pid) process.kill(-child.pid, "SIGKILL");
    else child.kill("SIGKILL");
  } catch {
    /* already gone */
  }
  setTimeout(() => process.exit(0), 50);
}

process.on("message", (message) => {
  if (message?.type === "stop") terminate();
});
process.on("disconnect", terminate);
process.on("SIGTERM", terminate);
