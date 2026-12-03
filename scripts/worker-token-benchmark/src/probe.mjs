/**
 * One minimal real request used to verify the gateway contract after the
 * `Invalid max_output_tokens: expected >=16 got 1` regression. It deliberately sends a single
 * request (no retry loop) and records only non-sensitive evidence: HTTP status, request id,
 * timestamp, response status and native usage.
 *
 *   node src/probe.mjs > results/gateway-probe.json
 */
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { BENCH_ROOT, MIN_OUTPUT_TOKENS, TARGET, tokens } from "./lib.mjs";

const text = "Reply with the single word: ok";
const startedAt = new Date().toISOString();
const res = await fetch(`${TARGET.gateway}/responses`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({
    model: TARGET.model,
    input: text,
    max_output_tokens: MIN_OUTPUT_TOKENS,
    temperature: 0,
    store: false,
  }),
  signal: AbortSignal.timeout(60_000),
});
const raw = await res.text();
let json = null;
try {
  json = JSON.parse(raw);
} catch {}
const evidence = {
  at: startedAt,
  model: TARGET.model,
  maxOutputTokens: MIN_OUTPUT_TOKENS,
  tokenizerTokens: tokens(text),
  httpStatus: res.status,
  requestId: res.headers.get("x-request-id") ?? null,
  responseStatus: json?.status ?? null,
  usage: json?.usage ?? null,
  error: res.ok ? null : raw.slice(0, 300),
};
writeFileSync(resolve(BENCH_ROOT, "results/gateway-probe.json"), `${JSON.stringify(evidence, null, 2)}\n`);
console.log(JSON.stringify(evidence, null, 2));
if (!res.ok) process.exitCode = 1;
