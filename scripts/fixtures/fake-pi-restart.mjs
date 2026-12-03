#!/usr/bin/env node
// Controlled native engine fixture for the restart path only.
//
// The archived fake-pi writes its session header before it blocks, so a SIGKILL leaves a
// readable (but incomplete) session and the plugin reports `interrupted` with evidence instead
// of the `unknown` state a real orphaned native process produces. This fixture blocks before
// creating any session file; after the host restart the harness switches TEST_SCENARIO to "ok"
// and the resumed native run writes a normal session and final report.
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

const scenario = process.env.TEST_SCENARIO || "ok";
const args = process.argv.slice(2);
const file = args[args.indexOf("--session") + 1];
const root = path.dirname(file);
fs.mkdirSync(root, { recursive: true });
if (process.env.TEST_PID_FILE) {
  fs.writeFileSync(process.env.TEST_PID_FILE, String(process.pid));
}
const emit = (value) => process.stdout.write(JSON.stringify(value) + "\n");
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

if (scenario === "hold-before-session") {
  emit({ type: "agent_start" });
  emit({ type: "turn_start" });
  emit({ type: "tool_execution_start", toolName: "read", toolCallId: "c1" });
  while (true) {
    emit({ type: "tool_execution_update", toolCallId: "c1", toolName: "read" });
    await wait(100);
  }
}

const sessionId = process.env.TEST_SESSION_ID || randomUUID();
fs.writeFileSync(
  file,
  JSON.stringify({ type: "session", id: sessionId, cwd: process.cwd() }) + "\n",
);
emit({ type: "session", id: sessionId, cwd: process.cwd() });
emit({ type: "agent_start" });
emit({ type: "turn_start" });
const message = {
  role: "assistant",
  stopReason: "stop",
  content: [{ type: "text", text: process.env.TEST_FINAL_TEXT ?? "fixture report" }],
  usage: process.env.TEST_USAGE_JSON
    ? JSON.parse(process.env.TEST_USAGE_JSON)
    : { input: 12, output: 5, cacheRead: 2, cacheWrite: 1, totalTokens: 20 },
};
fs.appendFileSync(file, JSON.stringify({ type: "message", message }) + "\n");
emit({ type: "message_end", message });
emit({ type: "turn_end", message });
emit({ type: "agent_end", willRetry: false });
emit({ type: "agent_settled", aborted: false });
