/**
 * Real-model replay. Sends each canonical request exactly once against the local gateway and
 * records native `usage`, so the tokenizer accounting can be checked instead of assumed.
 *
 *   node src/cli.mjs replay
 *
 * Each request asks for one output token with tool_choice "none": the trace's assistant content is
 * frozen in the fixture, so only input accounting is measured here. No credentials are read; the
 * local gateway accepts loopback requests.
 */
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { BENCH_ROOT, MIN_OUTPUT_TOKENS, TARGET } from "./lib.mjs";
import { fixedPrefix } from "./accounting.mjs";

const LOG = resolve(BENCH_ROOT, "results/replay.log");

function toApiTool(tool) {
  return {
    type: "function",
    name: tool.name,
    description: tool.description ?? "",
    parameters: tool.inputSchema ?? { type: "object", properties: {} },
  };
}

async function post(body, timeoutMs = 60_000) {
  const started = Date.now();
  const res = await fetch(`${TARGET.gateway}/responses`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  const meta = {
    status: res.status,
    requestId: res.headers.get("x-request-id") ?? null,
    at: new Date().toISOString(),
    ms: Date.now() - started,
  };
  if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status}: ${text.slice(0, 400)}`), { meta });
  const json = JSON.parse(text);
  meta.responseStatus = json.status ?? null;
  return { json, meta };
}

export async function replayAll(results, frozen) {
  mkdirSync(resolve(BENCH_ROOT, "results"), { recursive: true });
  writeFileSync(LOG, `# replay ${new Date().toISOString()} model=${TARGET.model}\n`);

  const paths = [];
  let ok = 0;
  let total = 0;

  for (const path of results) {
    const calls = [];
    const history = [];
    const original = (await import("./scenarios.mjs")).SCENARIOS.find((s) => s.id === path.id);
    const prefix = fixedPrefix(frozen, null, { skill: original.skillLoaded !== false });
    for (const req of original.requests) {
      const input = [...history, ...req.append].map((item) => item.api);
      const body = {
        model: TARGET.model,
        instructions: prefix.instructionsText,
        tools: prefix.tools.map(toApiTool),
        tool_choice: "none",
        input,
        max_output_tokens: MIN_OUTPUT_TOKENS,
        temperature: 0,
        store: false,
      };
      total += 1;
      const contentTokens = path.calls.find((c) => c.id === req.id)?.inputTokens ?? null;
      try {
        const { json, meta } = await post(body);
        const usage = json.usage ?? {};
        if (usage.input_tokens == null) throw Object.assign(new Error("missing native usage"), { meta: { ...meta, responseStatus: json.status ?? null } });
        ok += 1;
        const cached = usage.input_tokens_details?.cached_tokens ?? null;
        const record = {
          request: req.id,
          trigger: req.trigger,
          httpStatus: meta.status,
          requestId: meta.requestId,
          responseStatus: meta.responseStatus,
          contentTokens,
          nativeInputTokens: usage.input_tokens,
          residual: usage.input_tokens != null && contentTokens != null ? usage.input_tokens - contentTokens : null,
          cachedTokens: cached,
          outputTokens: usage.output_tokens ?? null,
          reasoningTokens: usage.output_tokens_details?.reasoning_tokens ?? null,
          totalTokens: usage.total_tokens ?? null,
          ms: meta.ms,
        };
        calls.push(record);
        appendFileSync(LOG, `${JSON.stringify(record)}\n`);
      } catch (error) {
        calls.push({ request: req.id, error: String(error), meta: error.meta ?? null, nativeInputTokens: null });
        appendFileSync(LOG, `${JSON.stringify({ request: req.id, error: String(error), meta: error.meta ?? null })}\n`);
        // A failed request aborts this path: later contexts depend on it.
        break;
      }
      history.push(...[...req.append, ...req.output]);
    }
    const complete = calls.length === original.requests.length && calls.every((c) => c.nativeInputTokens != null);
    const sum = (key) => (complete ? calls.reduce((acc, c) => acc + (c[key] ?? 0), 0) : null);
    paths.push({
      id: path.id,
      calls,
      complete,
      responses: calls.map((c) => c.responseStatus ?? null),
      missingRequests: complete ? [] : original.requests.slice(calls.length).map((r) => r.id),
      nativeInputTotal: sum("nativeInputTokens"),
      contentInputTotal: sum("contentTokens"),
      cachedTotal: complete ? calls.reduce((acc, c) => acc + (c.cachedTokens ?? 0), 0) : null,
      cachedReported: complete ? calls.every((c) => c.cachedTokens != null) : false,
      nativeOutputTotal: sum("outputTokens"),
      ok: complete,
    });
  }

  const replay = {
    ranAt: new Date().toISOString(),
    model: TARGET.model,
    gateway: TARGET.gateway,
    maxOutputTokens: MIN_OUTPUT_TOKENS,
    toolChoice: "none",
    total,
    ok,
    paths,
  };
  writeFileSync(resolve(BENCH_ROOT, "results/replay.json"), `${JSON.stringify(replay, null, 2)}\n`);
  return replay;
}
