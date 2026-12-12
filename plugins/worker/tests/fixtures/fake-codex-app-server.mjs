#!/usr/bin/env node
/**
 * Minimal fake `codex app-server` used by codex-magpie tests.
 *
 * Speaks NDJSON JSON-RPC over stdio, records every inbound message to TEST_LOG, and can
 * inject hostile/out-of-order notifications so the adapter proves per-thread and per-turn
 * isolation, threadSource rejection, interrupt confirmation, and cumulative turn usage.
 *
 * Env:
 * - TEST_LOG: file receiving one JSON line per inbound message.
 * - TEST_SCENARIO: ok | wrong-source | cancel | cancel-slow-ack | cancel-unconfirmed |
 *   no-usage | partial-usage | late-usage | slow-release | slow-release-long |
 *   not-subscribed | resume-closing | resume-delayed | no-ack | terminal-then-reject | silent |
 *   hold-turn | turn-rejected | setup-error | setup-delayed | no-close | subscribed |
 *   resume-different | no-identity.
 * - TEST_TURN_DELAY_MS: terminal delay for `hold-turn` (default 800).
 * - TEST_THREAD_ID: fixed thread id for thread/start (default thread-N).
 * - TEST_RESUME_SOURCE: threadSource reported by thread/resume (default magpie).
 */
import fs from "node:fs";

const logFile = process.env.TEST_LOG;
const scenario = process.env.TEST_SCENARIO ?? "ok";
const threadSource = "cloudcli_worker_codex_magpie";
const resumeSource = process.env.TEST_RESUME_SOURCE ?? threadSource;
let threadCounter = 0;
let resumeAttempts = 0;
let remainder = "";

function log(message) {
  if (!logFile) return;
  fs.appendFileSync(logFile, JSON.stringify({ ...message, pid: process.pid }) + "\n");
}

function send(message) {
  process.stdout.write(JSON.stringify(message) + "\n");
}

function notify(method, params) {
  send({ method, params });
}

function threadPayload(id, source) {
  return {
    id,
    sessionId: id,
    threadSource: source,
    path: "/tmp/" + id + ".jsonl",
    cwd: process.cwd(),
    status: { type: "idle" },
    turns: [],
  };
}

function usage(totalTokens = 130) {
  const total = {
    totalTokens,
    inputTokens: 100,
    cachedInputTokens: 40,
    cacheWriteInputTokens: 10,
    outputTokens: 25,
    reasoningOutputTokens: 5,
  };
  return { total, last: total, modelContextWindow: 200000 };
}

function partialUsage() {
  // Deliberately incomplete: the adapter must not invent zeros for missing counters.
  const total = { totalTokens: 130, inputTokens: 100 };
  return { total, last: total, modelContextWindow: 200000 };
}

function emitToolItems(threadId, turnId) {
  notify("item/started", {
    threadId,
    turnId,
    item: { type: "commandExecution", id: "cmd-1", command: "echo hi", status: "inProgress" },
  });
  notify("item/completed", {
    threadId,
    turnId,
    item: {
      type: "commandExecution",
      id: "cmd-1",
      command: "echo hi",
      status: "completed",
      aggregatedOutput: "hi\n",
      exitCode: 0,
    },
  });
  notify("item/completed", {
    threadId,
    turnId,
    item: {
      type: "fileChange",
      id: "patch-1",
      status: "completed",
      changes: [{ path: "/tmp/project/a.ts", kind: "update" }],
    },
  });
  notify("item/completed", {
    threadId,
    turnId,
    item: {
      type: "mcpToolCall",
      id: "mcp-1",
      server: "worker",
      tool: "list",
      arguments: { limit: 1 },
      result: { items: [] },
      error: null,
    },
  });
}

function handle(message) {
  const method = message.method;
  const params = message.params ?? {};
  const reply = (result) => send({ id: message.id, result });
  switch (method) {
    case "initialize": {
      if (process.env.TEST_INITIALIZE_HANG) return;
      const delay = Number(process.env.TEST_INITIALIZE_DELAY_MS ?? "0");
      if (delay > 0) {
        setTimeout(
          () =>
            reply({
              userAgent: "fake-codex-app-server/0.0.0",
              codexHome: "/tmp/fake-codex-home",
              platformFamily: "unix",
              platformOs: "macos",
            }),
          delay,
        );
        return;
      }
      reply({
        userAgent: "fake-codex-app-server/0.0.0",
        codexHome: "/tmp/fake-codex-home",
        platformFamily: "unix",
        platformOs: "macos",
      });
      return;
    }
    case "initialized":
      return;
    case "thread/start": {
      if (scenario === "setup-error") {
        send({ id: message.id, error: { code: -32603, message: "thread/start boom" } });
        return;
      }
      const id = process.env.TEST_THREAD_ID ?? `thread-${++threadCounter}`;
      const source = scenario === "wrong-source" ? "appServer" : threadSource;
      const thread = threadPayload(id, source);
      const open = () => {
        notify("thread/started", { thread });
        reply({ thread, model: params.model ?? "gpt-5-codex", modelProvider: "openai" });
      };
      // Lets a test abort the run while the thread is still being opened.
      if (scenario === "setup-delayed") setTimeout(open, 120);
      else open();
      return;
    }
    case "thread/resume": {
      resumeAttempts++;
      if (scenario === "resume-closing" && resumeAttempts === 1) {
        send({ id: message.id, error: { code: -32600, message: "thread is closing; retry" } });
        return;
      }
      const id = scenario === "resume-different" ? "thread-other" : params.threadId;
      const thread = threadPayload(id, resumeSource);
      const open = () => {
        notify("thread/started", { thread });
        reply({ thread, model: params.model ?? "gpt-5-codex", modelProvider: "openai" });
      };
      // Lets a test cancel while the first resume is still waiting for its late response.
      if (scenario === "resume-delayed" && resumeAttempts === 1) setTimeout(open, 120);
      else open();
      return;
    }
    case "turn/start": {
      const threadId = params.threadId;
      const turnId = `turn-${threadId}`;
      if (scenario === "no-identity") return; // No ACK and no notifications at all.
      if (scenario === "turn-rejected") {
        send({ id: message.id, error: { code: -32602, message: "turn rejected by policy" } });
        return;
      }
      // Notifications for a sibling thread and a foreign turn on this thread.
      notify("item/completed", {
        threadId: "thread-sibling",
        turnId: "turn-sibling",
        item: { type: "agentMessage", id: "sib-msg", text: "sibling text" },
      });
      notify("turn/completed", {
        threadId: "thread-sibling",
        turn: { id: "turn-sibling", status: "completed" },
      });
      notify("item/completed", {
        threadId,
        turnId: "turn-other",
        item: { type: "agentMessage", id: "other-msg", text: "other turn text" },
      });
      notify("turn/completed", {
        threadId,
        turn: { id: "turn-other", status: "failed", error: { message: "other turn failed" } },
      });
      notify("turn/started", { threadId, turn: { id: turnId, status: "inProgress" } });
      if (scenario === "hold-turn") {
        // ACK promptly but keep the turn active so a settings change can be admitted meanwhile.
        setTimeout(() => reply({ turn: { id: turnId, status: "inProgress" } }), 20);
        const delay = Number(process.env.TEST_TURN_DELAY_MS ?? "800");
        setTimeout(
          () =>
            notify("turn/completed", {
              threadId,
              turn: { id: turnId, status: "completed" },
            }),
          delay,
        );
        return;
      }
      if (scenario === "silent") return; // No ACK, no terminal: an unconfirmed turn.
      if (scenario === "resume-delayed") {
        // Keep the new turn active while the previous cancelled resume answers late.
        setTimeout(() => reply({ turn: { id: turnId, status: "inProgress" } }), 30);
        setTimeout(() => {
          notify("thread/tokenUsage/updated", { threadId, turnId, tokenUsage: usage() });
          notify("turn/completed", { threadId, turn: { id: turnId, status: "completed" } });
        }, 300);
        return;
      }
      if (scenario === "cancel" || scenario === "cancel-unconfirmed" || scenario === "cancel-slow-ack") {
        // Terminal (or nothing) only after turn/interrupt arrives; ACK may lag the cancel.
        const ackDelay = scenario === "cancel-slow-ack" ? 400 : 20;
        setTimeout(() => reply({ turn: { id: turnId, status: "inProgress" } }), ackDelay);
        return;
      }
      emitToolItems(threadId, turnId);
      if (scenario === "partial-usage") {
        notify("thread/tokenUsage/updated", { threadId, turnId, tokenUsage: partialUsage() });
      } else if (scenario !== "no-usage" && scenario !== "late-usage") {
        notify("thread/tokenUsage/updated", { threadId, turnId, tokenUsage: usage() });
      }
      notify("item/completed", {
        threadId,
        turnId,
        item: { type: "agentMessage", id: "msg-1", text: `magpie answer ${threadId}` },
      });
      notify("turn/completed", { threadId, turn: { id: turnId, status: "completed" } });
      if (scenario === "late-usage") {
        // Usage that lands after the terminal notification but before the thread is released
        // must still be reflected in the emitted turn.completed event.
        setTimeout(
          () => notify("thread/tokenUsage/updated", { threadId, turnId, tokenUsage: usage(200) }),
          5,
        );
      }
      // `no-ack`: never acknowledge, proving the terminal notification alone settles the run.
      // `terminal-then-reject`: a late ACK error must not override the confirmed terminal.
      if (scenario === "terminal-then-reject") {
        setTimeout(
          () => send({ id: message.id, error: { code: -32603, message: "late ack boom" } }),
          30,
        );
        return;
      }
      // Otherwise acknowledge after the terminal: the adapter must tolerate that ordering.
      if (scenario !== "no-ack") {
        setTimeout(() => reply({ turn: { id: turnId, status: "inProgress" } }), 30);
      }
      return;
    }
    case "turn/steer": {
      const turnId = "turn-" + params.threadId;
      if (process.env.TEST_REJECT_STEER_AFTER_CLOSE) {
        setTimeout(() => send({ id: message.id, error: { code: -32602, message: "turn closed" } }), 550);
        return;
      }
      if (params.expectedTurnId === turnId) reply({ turnId });
      else send({ id: message.id, error: { code: -32602, message: "wrong turn" } });
      return;
    }
    case "turn/interrupt": {
      reply({});
      if (scenario === "cancel" || scenario === "cancel-slow-ack") {
        setTimeout(
          () =>
            notify("turn/completed", {
              threadId: params.threadId,
              turn: { id: params.turnId, status: "interrupted", error: { message: "已中断" } },
            }),
          20,
        );
      }
      return;
    }
    case "thread/unsubscribe": {
      if (scenario === "subscribed") {
        reply({ status: "unsubscribed" });
        setTimeout(() => notify("thread/closed", { threadId: params.threadId }), 40);
        return;
      }
      if (scenario === "slow-release") {
        // Deliberately keep the run pending so a test can observe onTurnSettled firing first.
        setTimeout(() => reply({ status: "notSubscribed" }), 200);
        return;
      }
      if (scenario === "slow-release-long") {
        // Outlasts a short hard timeout, proving the confirmed terminal disarmed it.
        setTimeout(() => reply({ status: "notSubscribed" }), 1800);
        return;
      }
      if (scenario === "late-usage") {
        // Leave enough time for the 5ms trailing usage to arrive before release completes.
        setTimeout(() => reply({ status: "notSubscribed" }), 80);
        return;
      }
      if (scenario === "not-subscribed") {
        reply({ status: "notSubscribed" });
        return;
      }
      reply({ status: "notLoaded" });
      if (scenario !== "no-close") notify("thread/closed", { threadId: params.threadId });
      return;
    }
    default:
      if (message.id !== undefined) {
        send({ id: message.id, error: { code: -32601, message: `fake: 未知方法 ${method}` } });
      }
  }
}

process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  remainder += chunk;
  let index = remainder.indexOf("\n");
  while (index >= 0) {
    const line = remainder.slice(0, index).trim();
    remainder = remainder.slice(index + 1);
    if (line) {
      let message = null;
      try {
        message = JSON.parse(line);
      } catch {
        message = null;
      }
      if (message) {
        log(message);
        handle(message);
      }
    }
    index = remainder.indexOf("\n");
  }
});
process.stdin.on("end", () => process.exit(0));
