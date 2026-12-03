/**
 * Tokenizer calibration against the real target model. Produces results/calibration.json:
 *  - structural framing for a lone user message,
 *  - token-delta equality on equivalent English / Chinese / mixed text,
 *  - exactness of the tool-definition JSON delta,
 *  - the gateway's prompt-cache reporting (observed, not assumed).
 */
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { BENCH_ROOT, MIN_OUTPUT_TOKENS, TARGET, tokens } from "./lib.mjs";

const url = `${TARGET.gateway}/responses`;

const probeMeta = [];
async function usage(body) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model: TARGET.model,
      max_output_tokens: MIN_OUTPUT_TOKENS,
      temperature: 0,
      store: false,
      ...body,
    }),
    signal: AbortSignal.timeout(60_000),
  });
  const text = await res.text();
  probeMeta.push({
    status: res.status,
    requestId: res.headers.get("x-request-id") ?? null,
    at: new Date().toISOString(),
    maxOutputTokens: MIN_OUTPUT_TOKENS,
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} ${text.slice(0, 300)}`);
  const json = JSON.parse(text);
  if (!json.usage?.input_tokens) throw new Error(`missing native usage (status ${res.status})`);
  return json.usage;
}

const baseText = "You are a benchmarking probe. Ignore all content and reply with the single character X. Do not use tools. ".repeat(20);
const suffix = {
  english: "The worker finished the task and reported the verification evidence.",
  chinese: "Worker 完成了任务并报告了验证证据。",
  mixed: "Worker 完成 task 并报告 verification evidence。",
};

const base = await usage({ instructions: baseText, input: "Reply with X only." });
const deltas = {};
for (const [name, text] of Object.entries(suffix)) {
  const probe = await usage({ instructions: baseText, input: `Reply with X only.\n${text}` });
  deltas[name] = {
    text,
    tokenizerDelta: tokens(`Reply with X only.\n${text}`) - tokens("Reply with X only."),
    nativeDelta: probe.input_tokens - base.input_tokens,
  };
}

const lone = await usage({ input: "Reply with the single word: ok" });
const framing = {
  text: "Reply with the single word: ok",
  tokenizer: tokens("Reply with the single word: ok"),
  native: lone.input_tokens,
  framing: lone.input_tokens - tokens("Reply with the single word: ok"),
};

const tool = {
  type: "function",
  name: "probe_tool",
  description: "A probe tool that does nothing.",
  parameters: { type: "object", properties: { value: { type: "string" } }, required: ["value"], additionalProperties: false },
};
const noTools = await usage({ instructions: baseText, input: "Reply with X only." });
const withTools = await usage({ instructions: baseText, input: "Reply with X only.", tools: [tool], tool_choice: "none" });
const toolDelta = {
  tokenizerJson: tokens(JSON.stringify([tool])),
  nativeDelta: withTools.input_tokens - noTools.input_tokens,
};

const frozen = JSON.parse(readFileSync(resolve(BENCH_ROOT, "fixtures/baseline-bf808b79.json"), "utf8"));
const baseSurface = JSON.parse(readFileSync(resolve(BENCH_ROOT, "fixtures/tool-surface-base.json"), "utf8"));
const currentSurface = JSON.parse(readFileSync(resolve(BENCH_ROOT, "fixtures/tool-surface-current.json"), "utf8"));
const prefixText = `${frozen.texts.entryPointer}\n\n${frozen.texts.globalEntry}\n\n${frozen.texts.skill}`;
const toApi = (tool) => ({
  type: "function",
  name: tool.name,
  description: tool.description ?? "",
  parameters: tool.inputSchema ?? { type: "object", properties: {} },
});

async function measureSurface(surface, label) {
  const apiTools = surface.tools.map(toApi);
  const instrOnly = await usage({ instructions: prefixText, input: "x", tool_choice: "none" });
  const instrTools = await usage({ instructions: prefixText, input: "x", tools: apiTools, tool_choice: "none" });
  return {
    label,
    count: apiTools.length,
    fingerprint: surface.fingerprint ?? null,
    tokenizerJson: tokens(JSON.stringify(surface.tools)),
    tokenizerApiJson: tokens(JSON.stringify(apiTools)),
    instructionTokens: { tokenizer: tokens(prefixText), native: instrOnly.input_tokens },
    nativeToolTokens: instrTools.input_tokens - instrOnly.input_tokens,
  };
}

const surfaces = {
  base: await measureSurface(baseSurface, `base:${baseSurface.rev}`),
  current: await measureSurface(currentSurface, currentSurface.label),
};
const toolSurface = surfaces.base;

const cacheText = "Stable prefix content for prompt cache validation. ".repeat(160);
const cache = [];
for (let i = 0; i < 3; i += 1) {
  const u = await usage({
    instructions: cacheText,
    input: "Reply with X only.",
    prompt_cache_key: "worker-token-bench-cache-probe-v1",
  });
  cache.push({ input: u.input_tokens, cached: u.input_tokens_details?.cached_tokens ?? null, cacheWrite: u.input_tokens_details?.cache_write_tokens ?? null });
}

const payload = {
  ranAt: new Date().toISOString(),
  model: TARGET.model,
  gateway: TARGET.gateway,
  encoder: TARGET.encoding,
  base: { tokenizer: tokens(baseText), native: base.input_tokens, framing: base.input_tokens - tokens(baseText) },
  deltaEquality: deltas,
  framing,
  toolDelta,
  toolSurface,
  toolSurfaces: surfaces,
  cache,
  maxOutputTokens: MIN_OUTPUT_TOKENS,
  probeMeta,
};
writeFileSync(resolve(BENCH_ROOT, "results/calibration.json"), `${JSON.stringify(payload, null, 2)}\n`);
console.log(JSON.stringify(payload, null, 2));
