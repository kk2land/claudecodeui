#!/usr/bin/env node
/**
 * Offline preflight for the reported tool surface. No model calls, no gateway, no credentials.
 *
 *   node src/check-surface.mjs [--fixture fixtures/tool-surface-current.json] \
 *     [--calibration results/calibration.json] [--calibrated-fixture fixtures/tool-surface-calibrated-zh.json] \
 *     [--root <repo>] [--json]
 *
 * Exit 1 only when the fixture itself is inconsistent or its recorded source hashes no longer match
 * the files they describe (the fixture must be re-extracted). A fixture that is valid but not the
 * surface the real calibration measured is reported as `未测` with exit 0: that is the expected state
 * after a tool-description change, and the report must not reuse the old native number.
 */
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { BENCH_ROOT, REPO_ROOT } from "./lib.mjs";
import { evaluateSurfaceCalibration, sourceProblems } from "./surface.mjs";

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i === -1 ? fallback : process.argv[i + 1];
}
const read = (path) => (existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : null);

const root = resolve(arg("root", REPO_ROOT));
const fixturePath = resolve(arg("fixture", resolve(BENCH_ROOT, "fixtures/tool-surface-current.json")));
const calibrationPath = resolve(arg("calibration", resolve(BENCH_ROOT, "results/calibration.json")));
const historicalPath = resolve(arg("calibrated-fixture", resolve(BENCH_ROOT, "fixtures/tool-surface-calibrated-zh.json")));

const fixture = read(fixturePath);
const calibration = read(calibrationPath);
const historical = read(historicalPath);
const problems = sourceProblems(fixture, root);
const evaluation = evaluateSurfaceCalibration({ fixture, calibration, calibratedFixture: historical });

const status = problems.length ? "invalid" : evaluation.status;
const summary = {
  status,
  reason: problems.length ? problems.join("; ") : evaluation.reason,
  fixture: fixturePath,
  current: evaluation.current && {
    label: evaluation.current.label,
    toolCount: evaluation.current.toolCount,
    fingerprint: evaluation.current.fingerprint,
    sources: evaluation.current.sources.map((s) => `${s.path}@${String(s.sha256).slice(0, 8)}`),
  },
  calibrated: evaluation.calibrated && {
    label: evaluation.calibrated.label,
    toolCount: evaluation.calibrated.count,
    fingerprint: evaluation.calibrated.fingerprint,
    nativeToolTokens: evaluation.calibrated.nativeToolTokens ?? null,
  },
  historical:
    evaluation.historical && evaluation.historical.fingerprint !== evaluation.calibrated?.fingerprint
      ? { fingerprint: evaluation.historical.fingerprint, toolCount: evaluation.historical.toolCount }
      : null,
  nativeToolTokens: evaluation.nativeToolTokens,
};

if (process.argv.includes("--json")) {
  console.log(JSON.stringify(summary, null, 2));
} else if (status === "calibrated") {
  console.log(
    `✓ surface calibrated: ${evaluation.current.toolCount} tools ${evaluation.current.fingerprint.slice(0, 12)} ` +
      `= native ${evaluation.nativeToolTokens} tok`,
  );
} else if (status === "uncalibrated") {
  console.log(
    `未测: ${evaluation.current.toolCount} tools ${evaluation.current.fingerprint.slice(0, 12)} is not the calibrated ` +
      `${evaluation.calibrated?.count ?? "?"}-tool surface ${String(evaluation.calibrated?.fingerprint ?? "").slice(0, 12)} (${evaluation.reason}); ` +
      "native tool tokens / prefix totals stay N/A.",
  );
} else {
  console.error(`✗ surface fixture invalid: ${summary.reason}`);
}
process.exitCode = status === "invalid" ? 1 : 0;
