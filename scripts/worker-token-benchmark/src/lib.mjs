import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getEncoding } from "js-tiktoken";

export const HERE = dirname(fileURLToPath(import.meta.url));
export const BENCH_ROOT = resolve(HERE, "..");
export const REPO_ROOT = resolve(BENCH_ROOT, "../..");

/** Frozen revision for every immutable input. */
export const BASE_REV = "bf808b79";

/**
 * Target model under test. The tokenizer was calibrated against this exact model on the local
 * gateway: o200k token deltas matched native input_tokens 1.000 on English, Chinese and mixed
 * text (see docs/worker-token-benchmark.md).
 */
export const TARGET = {
  model: "openai/gpt-6.2-sol",
  modelFamily: "gpt-6.2",
  encoding: "o200k_base",
  gateway: "http://127.0.0.1:3425/v1",
  contextWindow: 500_000,
  reasoningEffort: "max",
  codexConfig: '~/.codex/config.toml model="gpt-6.2-sol", model_provider="openai", model_context_window=500000, model_reasoning_effort="max"',
};

/**
 * Gateway contract: `max_output_tokens` must be >= 16. A probe with 1 is rejected upstream with
 * `Invalid max_output_tokens: expected >=16 got 1`, so every calibration/replay/probe request uses
 * this single audited constant; tests assert the floor and scan for stray literals.
 */
export const MIN_OUTPUT_TOKENS = 16;

let encoder;
export function enc() {
  encoder ??= getEncoding(TARGET.encoding);
  return encoder;
}

export function tokens(text) {
  if (typeof text !== "string") throw new TypeError("tokens() expects a string");
  return enc().encode(text).length;
}

/** sha256 + utf8 byte length, for the frozen-input manifest. */
export function fingerprint(text) {
  return {
    sha256: createHash("sha256").update(text, "utf8").digest("hex"),
    bytes: Buffer.byteLength(text, "utf8"),
  };
}

/** Read an immutable blob from the frozen revision, never from the working tree. */
export function gitShow(path) {
  return execFileSync("git", ["-C", REPO_ROOT, "show", `${BASE_REV}:${path}`], {
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });
}

export function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

export function writeJson(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
  return path;
}

export function clip(text, max) {
  const collapsed = text.replace(/\s+/g, " ").trim();
  return collapsed.length <= max ? collapsed : `${collapsed.slice(0, max - 1)}…`;
}

/** First non-blank line, per plugins/worker/server/service.ts:4633. */
export function firstNonBlankLine(text) {
  return text.split(/\r?\n/).find((line) => line.trim().length > 0) ?? "";
}

/**
 * Mirror of completedSummary() in plugins/worker/server/service.ts:4633-4667: the first line
 * becomes the notification Summary; a structured `结论 … | 验证 … | 证据 …` line is capped at
 * 240 chars with evidence clipped to 90.
 */
export function completedSummary(finalText) {
  const line = firstNonBlankLine(finalText);
  if (!line) return "无最终回复（仅运行结束）";
  const structured = line.match(/^结论[：:]\s*(.*?)\s*\|\s*验证[：:]\s*(.*?)\s*\|\s*证据[：:]\s*(.*)$/);
  if (!structured) return `结论 ${clip(line, 200)} | 验证 未提供 | 证据 未提供`;
  return clip(`结论 ${structured[1]} | 验证 ${structured[2]} | 证据 ${clip(structured[3], 90)}`, 240);
}
