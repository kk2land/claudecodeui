#!/usr/bin/env node
/**
 * CLI for the Worker token baseline.
 *
 *   node src/cli.mjs freeze            # freeze git bf808b79 inputs + tool surface
 *   node src/cli.mjs baseline          # deterministic accounting for the six paths
 *   node src/cli.mjs replay            # real-model replay (validates tokenizer + totals)
 *   node src/cli.mjs compare           # read scripts/worker-benchmark-usage.json, write the report; no model calls
 *   node src/cli.mjs extra [--dir <dir>] [--out <path>]
 *                                       # ledger of earlier /tmp/wb-*.json direct-HTTP experiments; read-only, offline
 *                                       #   default keeps the recorded ledger when /tmp has no usable samples
 *   node src/cli.mjs tokenize <file...> # tokenize files; relative paths resolve against the caller's cwd
 *   echo -n "text" | node src/cli.mjs tokenize -
 */
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { BENCH_ROOT, TARGET, tokens } from "./lib.mjs";
import { accountAll, loadFrozen } from "./accounting.mjs";
import { SCENARIOS, validateScenarios } from "./scenarios.mjs";

const [, , command, ...args] = process.argv;

function printBalance(results) {
  const headers = ["path", "calls", "wake", "tools", "dispatch", "input", "output", "workerIn", "workerOut"];
  const rows = results.map((r) => [
    r.id,
    r.mainCalls,
    r.wakeups,
    r.toolCalls,
    r.dispatches,
    r.input.total,
    r.output.total,
    r.workerUsage.input,
    r.workerUsage.output,
  ]);
  const widths = headers.map((h, i) => Math.max(h.length, ...rows.map((row) => String(row[i]).length)));
  const line = (cells) => cells.map((cell, i) => String(cell).padEnd(widths[i])).join("  ");
  console.log(line(headers));
  console.log(widths.map((w) => "-".repeat(w)).join("  "));
  for (const row of rows) console.log(line(row));
  const totals = rows.reduce(
    (acc, row) => acc.map((value, i) => (i === 0 ? "TOTAL" : value + row[i])),
    ["", ...new Array(headers.length - 1).fill(0)],
  );
  console.log(widths.map((w) => "-".repeat(w)).join("  "));
  console.log(line(totals));
}

if (command === "freeze") {
  await import("./freeze.mjs");
} else if (command === "baseline") {
  validateScenarios();
  const frozen = loadFrozen();
  const results = accountAll(frozen);
  printBalance(results);
  const { writeBaseline } = await import("./report.mjs");
  let replay = null;
  try {
    replay = JSON.parse(readFileSync(resolve(BENCH_ROOT, "results/replay.json"), "utf8"));
  } catch {
    replay = null; // no evidence yet: the report shows "未运行", never fabricated numbers
  }
  const out = writeBaseline(frozen, results, replay);
  console.log(`\nwrote ${out.json} and ${out.md}`);
} else if (command === "calibrate") {
  await import("./calibrate.mjs");
} else if (command === "replay") {
  validateScenarios();
  const frozen = loadFrozen();
  const results = accountAll(frozen);
  const { replayAll } = await import("./replay.mjs");
  const replay = await replayAll(results, frozen);
  const { writeBaseline } = await import("./report.mjs");
  const out = writeBaseline(frozen, results, replay);
  console.log(`\nreplay: ${replay.ok}/${replay.total} calls ok; wrote ${out.json} and ${out.md}`);
} else if (command === "compare") {
  validateScenarios();
  const { compareAndWrite, loadUsage } = await import("./compare.mjs");
  const { writeReport } = await import("./report.mjs");
  const frozen = loadFrozen();
  const results = accountAll(frozen);
  let replay = null;
  try {
    replay = JSON.parse(readFileSync(resolve(BENCH_ROOT, "results/replay.json"), "utf8"));
  } catch {
    replay = null;
  }
  const calibration = (() => {
    try {
      return JSON.parse(readFileSync(resolve(BENCH_ROOT, "results/calibration.json"), "utf8"));
    } catch {
      return null;
    }
  })();
  const candidates = (() => {
    try {
      return JSON.parse(readFileSync(resolve(BENCH_ROOT, "fixtures/candidates.json"), "utf8"));
    } catch {
      return null;
    }
  })();
  const usageState = loadUsage();
  let comparison = null;
  let written = null;
  if (!usageState.error) {
    const result = compareAndWrite();
    comparison = result.comparison;
    written = result.out;
  }
  const md = writeReport({ frozen, results, replay, calibration, candidates, comparison, usageState });
  if (!comparison) {
    console.log(`compare: ${usageState.error}; report keeps section 1 as N/A`);
    console.log(`wrote ${md}`);
    process.exitCode = 0;
  } else {
    const { complete, totals } = comparison;
    const parent = (side) => (side.input ?? 0) + (side.output ?? 0);
    const summary = totals
      ? `parent in+out ${parent(totals.legacy)} -> ${parent(totals.candidate)} (${totals.parentPct.toFixed(1)}%), input ${totals.deltaPct.toFixed(1)}%`
      : "no matched pair yet; all N/A";
    console.log(`compare: ${totals ? totals.pairs : 0}/6 pairs; ${summary}`);
    console.log(`wrote ${written} and ${md}`);
  }
} else if (command === "probe") {
  await import("./probe.mjs");
} else if (command === "extra") {
  const { writeExtraUsage } = await import("./extra-usage.mjs");
  const options = {};
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--dir") options.dir = args[++i];
    else if (arg.startsWith("--dir=")) options.dir = arg.slice("--dir=".length);
    else if (arg === "--out") options.out = args[++i];
    else if (arg.startsWith("--out=")) options.out = arg.slice("--out=".length);
    else {
      console.error(`extra: unknown argument ${arg}`);
      process.exit(1);
    }
  }
  const { ledger, scan, out, status, written, reason } = writeExtraUsage(options);
  const fallback = status === "kept-recorded" || status === "refused-history";
  if (fallback) {
    // The ledger is the recorded archive, not this scan: report the scan and the retained samples
    // separately so the old sample count and old skip list are never shown as scan results.
    // `scan` is the live scan writeExtraUsage already ran; never scan the directory twice.
    console.log(
      `extra scan (${scan.sourceDir}): ${scan.aggregate.samples} valid samples from ${scan.files.scanned} matched file(s), not written`,
    );
    for (const skip of scan.files.skipped) console.log(`skipped ${skip.file}: ${skip.reason}`);
    if (scan.duplicates?.length) console.log(`skipped ${scan.duplicates.length} duplicate snapshots in scan`);
    const kept = ledger.aggregate;
    console.log(
      `retained ledger (${out}): ${kept.samples} samples, ${kept.requests} requests, input ${kept.input}, cached ${kept.cached}, output ${kept.output}, failed ${kept.failed}`,
    );
  } else {
    const a = ledger.aggregate;
    console.log(
      `extra: ${a.samples} samples, ${a.requests} requests, input ${a.input}, cached ${a.cached}, output ${a.output}, failed ${a.failed}`,
    );
    if (ledger.duplicates?.length) console.log(`skipped ${ledger.duplicates.length} duplicate snapshots`);
    for (const skip of ledger.files?.skipped ?? []) console.log(`skipped ${skip.file}: ${skip.reason}`);
  }
  if (reason) console.log(`${status}: ${reason}`);
  if (written) console.log(`wrote ${out}`);
  if (status === "refused-history") process.exitCode = 1;
} else if (command === "tokenize") {
  const json = args.includes("--json");
  const files = args.filter((arg) => arg !== "--json");
  const targets = files.length ? files : ["-"];
  const byFile = [];
  for (const file of targets) {
    let path = file;
    if (file !== "-") {
      // Prefer the caller's cwd (commands in the docs run from the repo root). Keep absolute
      // paths untouched and fall back to the benchmark root for `src/...`-style relative use.
      const fromCwd = resolve(process.cwd(), file);
      path = existsSync(fromCwd) ? fromCwd : isAbsolute(file) ? file : resolve(BENCH_ROOT, file);
    }
    const text = file === "-" ? readFileSync(0, "utf8") : readFileSync(path, "utf8");
    byFile.push({ path: file, tokens: tokens(text), bytes: Buffer.byteLength(text) });
  }
  if (json) {
    console.log(
      JSON.stringify(
        { encoding: TARGET.encoding, model: TARGET.model, files: byFile, total: byFile.reduce((sum, f) => sum + f.tokens, 0) },
        null,
        2,
      ),
    );
  } else {
    for (const row of byFile) {
      console.log(`${String(row.tokens).padStart(8)}  ${String(row.bytes).padStart(8)} B  ${row.path}`);
    }
    if (byFile.length > 1) console.log(`${String(byFile.reduce((sum, f) => sum + f.tokens, 0)).padStart(8)}  total (${TARGET.encoding})`);
  }
} else if (command === "scenarios") {
  validateScenarios();
  for (const scenario of SCENARIOS) {
    console.log(`${scenario.id.padEnd(11)} ${scenario.requests.length} calls  ${scenario.task}`);
  }
} else {
  console.error("usage: cli.mjs freeze|baseline|calibrate|replay|compare|extra|probe|tokenize|scenarios [args]");
  process.exit(1);
}
