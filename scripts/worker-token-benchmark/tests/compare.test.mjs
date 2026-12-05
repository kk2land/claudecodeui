import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { copyFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { BENCH_ROOT, REPO_ROOT } from "../src/lib.mjs";
import { PATH_ORDER, buildComparison, componentTotal, conditionsMatch, staticTotals } from "../src/compare.mjs";
import { loadRecordedExtraUsage, resolveExtraUsage, scanExtraUsage, writeExtraUsage } from "../src/extra-usage.mjs";
import { renderMarkdown } from "../src/report.mjs";

const cli = resolve(BENCH_ROOT, "src/cli.mjs");
const runTokenize = (args, cwd) =>
  execFileSync(process.execPath, [cli, "tokenize", ...args], { cwd, encoding: "utf8" });

test("tokenize resolves relative paths against the caller cwd (repo root)", () => {
  const out = runTokenize(["plugins/worker/CLOUDCLI-WORKERS.md"], REPO_ROOT);
  assert.match(out, /^\s+\d+\s+\d+ B\s+plugins\/worker\/CLOUDCLI-WORKERS\.md$/m);
});

test("tokenize still accepts absolute paths and benchmark-root relative paths", () => {
  const absolute = runTokenize([resolve(REPO_ROOT, "plugins/worker/CLOUDCLI-WORKERS.md")], "/tmp");
  const relative = runTokenize(["plugins/worker/CLOUDCLI-WORKERS.md"], REPO_ROOT);
  const counts = (out) => out.match(/^\s+(\d+)\s+(\d+) B\s+/m)?.slice(1);
  assert.deepEqual(counts(absolute), counts(relative));
  assert.match(absolute, /^\s+\d+\s+\d+ B\s+\/.*CLOUDCLI-WORKERS\.md$/m);
  const benchRelative = runTokenize(["src/lib.mjs"], BENCH_ROOT);
  assert.match(benchRelative, /^\s+\d+\s+\d+ B\s+src\/lib\.mjs$/m);
});

const usageOf = (input, cached = 0, output = 10) => ({
  input,
  cached,
  uncached: input - cached,
  output,
  total: input + output,
});
const nativeChild = (input = 100, output = 10) => ({
  usageSource: "worker-run-usage",
  usage: { input, cached: 0, output, total: input + output },
  runs: [{ usageSource: "native", native: true }],
});
const scenario = (
  name,
  ok,
  input,
  { cached = 0, output = 10, wakeups = 1, toolCallCount = 2, workers, model = "gpt-6.2-sol", effort = "low" } = {},
) => ({
  name,
  ok,
  model: { model, effort, usage: usageOf(input, cached, output), turns: [{}, {}], requests: 2 },
  wakeups,
  toolCallCount,
  toolCalls: [],
  workers: workers === undefined && name !== "direct" ? nativeChild() : workers,
});

function fixture() {
  return {
    schema: 1,
    generatedAt: "2026-12-02T00:00:00.000Z",
    targets: {
      legacy: {
        scenarios: [
          scenario("direct", true, 1000, { cached: 400 }),
          scenario("single", true, 2000, { cached: 800 }),
          scenario("parallel", true, 3000, { cached: 900 }),
          scenario("dependency", true, 4000, { cached: 1000 }),
          scenario("rework", true, 5000),
          scenario("restart", true, 6000),
          scenario("single", true, 2200, { cached: 800 }), // retry after a pass: extra attempt
          scenario("parallel", false, 900, { cached: 0 }), // failed attempt: extra attempt
        ],
      },
      candidate: {
        scenarios: [
          scenario("direct", true, 800, { cached: 300 }),
          scenario("single", true, 1500, { cached: 600 }),
          scenario("parallel", false, 700),
          scenario("dependency", true, 3200, { cached: 900 }),
          scenario("rework", true, 3900),
        ],
      },
    },
  };
}

test("percentages only for pairs that pass on both sides", () => {
  const comparison = buildComparison(fixture(), { sourcePath: "scripts/worker-benchmark-usage.json" });
  const byName = Object.fromEntries(comparison.rows.map((row) => [row.name, row]));
  assert.equal(byName.direct.pairOk, true);
  assert.equal(byName.direct.deltaInput, -200);
  assert.equal(byName.direct.deltaPct, -20);
  assert.equal(byName.parallel.pairOk, false);
  assert.equal(byName.parallel.deltaPct, null);
  assert.match(byName.parallel.reason, /候选有用量，验收未通过/);
  assert.equal(byName.interrupt.pairOk, false); // restart maps to interrupt, candidate missing
  assert.equal(byName.interrupt.deltaInput, null);
  assert.equal(comparison.totals.pairs, 4);
  assert.equal(comparison.complete, false);
});

test("savings are computed on parent input+output, not input alone", () => {
  const comparison = buildComparison(fixture());
  const direct = comparison.rows.find((row) => row.name === "direct");
  assert.equal(direct.legacyTotal, 1010);
  assert.equal(direct.candidateTotal, 810);
  assert.equal(direct.deltaParent, -200);
  assert.equal(direct.parentPct.toFixed(1), "-19.8");
  const totals = comparison.totals;
  assert.equal(totals.deltaParent, totals.candidate.input + totals.candidate.output - totals.legacy.input - totals.legacy.output);
  assert.equal(totals.nativeDelta, totals.deltaParent); // total === input + output in this fixture
});

test("totals use input once and never add cached twice", () => {
  const comparison = buildComparison(fixture());
  const totals = comparison.totals;
  assert.equal(totals.legacy.input, 1000 + 2000 + 4000 + 5000);
  assert.equal(totals.candidate.input, 800 + 1500 + 3200 + 3900);
  assert.equal(totals.legacy.cached, 400 + 800 + 1000); // rework has no cached value
  assert.equal(totals.deltaInput, totals.candidate.input - totals.legacy.input);
  assert.equal(
    comparison.rows.filter((row) => row.pairOk).reduce((sum, row) => sum + row.legacy.usage.input, 0),
    totals.legacy.input,
  );
});

test("failed and retried attempts are listed as extra cost, not summed into totals", () => {
  const comparison = buildComparison(fixture());
  const names = comparison.extras.map((extra) => `${extra.target}:${extra.name}:${extra.ok}`);
  assert.deepEqual(names.sort(), ["candidate:parallel:false", "legacy:parallel:false", "legacy:single:true"]);
  assert.equal(comparison.extraTotals.attempts, 3);
  assert.equal(comparison.extraTotals.input, 2200 + 900 + 700);
  assert.ok(!comparison.totals.legacy.input.toString().includes("2200"));
});

test("an offline fixture child engine never pairs with a real child sample", () => {
  const usage = fixture();
  usage.targets.legacy.scenarios = usage.targets.legacy.scenarios.filter(
    (row) => !(row.name === "single" && row.model.usage.input === 2200),
  );
  usage.targets.legacy.scenarios[1].workers = {
    usageSource: "fixture",
    usage: { input: 100, cached: 0, output: 10, total: 110 },
    runs: [{ usageSource: "fixture", native: false }],
  };
  const comparison = buildComparison(usage);
  const single = comparison.rows.find((row) => row.name === "single");
  assert.equal(single.pairOk, false);
  assert.match(single.reason, /fixture/);
  assert.match(single.reason, /不进入原生/);
  // both passing samples stay outside the totals, labelled as unpaired attempts
  const extras = comparison.extras.filter((extra) => extra.name === "single" && extra.ok);
  assert.equal(extras.length, 2);
  assert.ok(extras.every((extra) => /未配对/.test(extra.reason)));
  assert.ok(!comparison.totals || comparison.totals.pairs === 3);
});

test("replay-derived parent usage never pairs with native rollout usage", () => {
  const usage = fixture();
  usage.targets.candidate.scenarios[0].usageSource = "input-replay";
  const comparison = buildComparison(usage);
  const direct = comparison.rows.find((row) => row.name === "direct");
  assert.equal(direct.pairOk, false);
  assert.match(direct.reason, /来源不是原生/);
});

test("child usage is split per path and only complete native children enter totals", () => {
  const usage = fixture();
  const partial = { input: 5000, cached: 4000, output: 50, total: 5050 };
  for (const target of ["legacy", "candidate"]) {
    const rows = usage.targets[target].scenarios;
    const restart = rows.find((row) => row.name === "restart") ?? scenario("restart", true, 5500);
    if (!rows.includes(restart)) rows.push(restart);
    restart.workers = {
      usage: null,
      partialUsage: partial,
      usageSource: "worker-run-usage",
      missingRuns: 1,
      runs: [
        { usageSource: "native", native: false, usageMissing: true },
        { usageSource: "native", native: false, usageScope: "session", usagePartial: true, usage: partial },
      ],
    };
  }
  const comparison = buildComparison(usage);
  const byName = Object.fromEntries(comparison.rows.map((row) => [row.name, row]));
  assert.equal(byName.direct.child.legacy.needed, false);
  assert.equal(byName.direct.child.legacy.status, "无需子会话");
  assert.equal(byName.direct.combined, null);
  assert.equal(byName.single.child.completeBoth, true);
  assert.equal(byName.single.child.legacy.usage.input, 100);
  assert.equal(byName.single.combined.legacy, 2000 + 10 + 100 + 10);
  assert.equal(byName.single.combined.candidate, 1500 + 10 + 100 + 10);
  assert.equal(byName.single.combined.delta, -500);
  assert.equal(byName.interrupt.child.completeBoth, false);
  assert.equal(byName.interrupt.combined, null);
  assert.match(byName.interrupt.child.legacy.status, /部分/);
  assert.match(byName.interrupt.child.candidate.status, /部分/);
  // complete pairs: single, dependency, rework; parallel failed, restart partial
  assert.equal(comparison.childTotals.pairs, 3);
  assert.equal(comparison.childTotals.legacy.input, 300);
  assert.equal(comparison.combinedTotals.pairs, 3);
  assert.equal(comparison.combinedTotals.paths.includes("interrupt"), false);
});

test("explicit scenario fingerprints must match; missing legacy fingerprint is level B", () => {
  const usage = fixture();
  usage.targets.legacy.scenarios[3].scenarioFingerprint = "aaaa";
  usage.targets.candidate.scenarios[3].scenarioFingerprint = "bbbb";
  let comparison = buildComparison(usage);
  let dependency = comparison.rows.find((row) => row.name === "dependency");
  assert.equal(dependency.pairOk, false);
  assert.match(dependency.reason, /题面指纹不同/);

  usage.targets.candidate.scenarios[3].scenarioFingerprint = "aaaa";
  comparison = buildComparison(usage);
  dependency = comparison.rows.find((row) => row.name === "dependency");
  assert.equal(dependency.pairOk, true);
  assert.match(dependency.evidenceLevel, /两侧显式指纹一致/);

  delete usage.targets.legacy.scenarios[3].scenarioFingerprint;
  comparison = buildComparison(usage);
  dependency = comparison.rows.find((row) => row.name === "dependency");
  assert.equal(dependency.pairOk, true);
  assert.match(dependency.evidenceLevel, /旧通过记录早于每场景指纹/);
  assert.match(dependency.evidenceLevel, /证据级别 B/);
  assert.doesNotMatch(dependency.explanation, /两侧显式指纹/);
});

test("fixture/fixture children never enter totals either", () => {
  const usage = fixture();
  const fixtureChild = {
    usageSource: "fixture",
    usage: { input: 100, cached: 0, output: 10, total: 110 },
    runs: [{ usageSource: "fixture", native: false }],
  };
  usage.targets.legacy.scenarios[1].workers = fixtureChild;
  usage.targets.candidate.scenarios[1].workers = fixtureChild;
  const comparison = buildComparison(usage);
  const single = comparison.rows.find((row) => row.name === "single");
  assert.equal(single.pairOk, false);
  assert.match(single.reason, /fixture/);
  assert.equal(single.combined, null);
  assert.equal(comparison.combinedTotals.paths.includes("single"), false);
});

test("model or effort mismatch is also N/A", () => {
  const usage = fixture();
  usage.targets.candidate.scenarios[0].model.effort = "high";
  const comparison = buildComparison(usage);
  const direct = comparison.rows.find((row) => row.name === "direct");
  assert.equal(direct.pairOk, false);
  assert.match(direct.reason, /条件不一致/);
});

test("first passing sample under matching conditions is paired", () => {
  const usage = fixture();
  usage.targets.legacy.scenarios.splice(1, 0, scenario("single", true, 1900, { cached: 800 }));
  const comparison = buildComparison(usage);
  const single = comparison.rows.find((row) => row.name === "single");
  assert.equal(single.legacy.usage.input, 1900);
  assert.ok(comparison.extras.some((extra) => extra.name === "single" && extra.input === 2000));
});

test("missing scenarios and missing usage are N/A, never zero", () => {
  const comparison = buildComparison({ targets: { legacy: { scenarios: [] }, candidate: { scenarios: [] } } });
  assert.equal(comparison.totals, null);
  assert.equal(comparison.workerTotals, null);
  assert.equal(comparison.complete, false);
  assert.ok(comparison.rows.every((row) => row.pairOk === false && row.deltaPct === null));
  assert.match(comparison.note, /N\/A/);
});

test("submodel usage is reported separately only when present", () => {
  const withoutWorkers = fixture();
  for (const target of Object.values(withoutWorkers.targets)) {
    for (const row of target.scenarios) delete row.workers;
  }
  assert.equal(buildComparison(withoutWorkers).workerTotals, null);

  const comparison = buildComparison(fixture());
  assert.equal(comparison.workerTotals.pairs, 3); // direct has no child
  assert.equal(comparison.workerTotals.legacy.input, 300);
  assert.equal(comparison.workerTotals.candidate.input, 300);
  assert.equal(comparison.workerTotals.deltaInput, 0);
  assert.equal(comparison.totals.legacy.input, 1000 + 2000 + 4000 + 5000); // submodel not added
});

test("child engine conditions must match for non-direct paths", () => {
  const matching = scenario("single", true, 100);
  const fixtureEngine = scenario("single", true, 100, {
    workers: { usageSource: "fixture", usage: { input: 1 }, runs: [{ usageSource: "fixture" }] },
  });
  assert.equal(conditionsMatch(matching, scenario("single", true, 100), "single"), true);
  assert.equal(conditionsMatch(fixtureEngine, matching, "single"), false);
  assert.equal(conditionsMatch(fixtureEngine, fixtureEngine, "single"), true);
});

test("default report/compare/tokenize stay offline", () => {
  for (const file of ["src/compare.mjs", "src/extra-usage.mjs", "src/report.mjs", "src/accounting.mjs"]) {
    const text = readFileSync(resolve(BENCH_ROOT, file), "utf8");
    assert.equal(/\bfetch\s*\(/.test(text), false, `${file} must not call fetch`);
    assert.equal(/node:https?/.test(text), false, `${file} must not import a network module`);
  }
  const cliText = readFileSync(resolve(BENCH_ROOT, "src/cli.mjs"), "utf8");
  const compareBranch = cliText.slice(cliText.indexOf('command === "compare"'), cliText.indexOf('command === "probe"'));
  assert.equal(/fetch\s*\(/.test(compareBranch), false);
  assert.equal(/calibrate|replay\.mjs|probe\.mjs/.test(compareBranch), false);
});

test("real partial-usage shape shows observed values without subtracting or totalling", async () => {
  const usage = fixture();
  const legacyPartial = { input: 32792, cached: 28928, cacheWrite: 0, output: 87, total: 32879 };
  const candidatePartial = { input: 29520, cached: 27136, cacheWrite: 0, output: 121, total: 29641 };
  const legacyRestart = usage.targets.legacy.scenarios.find((row) => row.name === "restart");
  legacyRestart.workers = {
    usage: null,
    partialUsage: legacyPartial,
    usageSource: "worker-run-usage",
    runs: [{ usageMissing: true }, { usageScope: "session", usagePartial: true, usage: legacyPartial }],
  };
  const candidateRestart = usage.targets.candidate.scenarios.find((row) => row.name === "restart")
    ?? scenario("restart", true, 5500);
  if (!usage.targets.candidate.scenarios.includes(candidateRestart)) usage.targets.candidate.scenarios.push(candidateRestart);
  candidateRestart.workers = {
    usage: null,
    partialUsage: candidatePartial,
    usageSource: "worker-run-usage",
    runs: [{ usageMissing: true }, { usageScope: "run", usage: candidatePartial }],
  };
  const comparison = buildComparison(usage);
  const restart = comparison.rows.find((row) => row.name === "interrupt");
  assert.equal(restart.pairOk, true);
  assert.equal(restart.child.legacy.complete, false);
  assert.equal(restart.child.legacy.observedScope, "session");
  assert.deepEqual(
    { in: restart.child.legacy.observed.input, cached: restart.child.legacy.observed.cached, out: restart.child.legacy.observed.output },
    { in: 32792, cached: 28928, out: 87 },
  );
  assert.equal(restart.child.candidate.observedScope, "run");
  assert.equal(restart.child.completeBoth, false);
  assert.equal(restart.combined, null);
  assert.equal(comparison.combinedTotals.paths.includes("interrupt"), false);
  const { accountAll, loadFrozen } = await import("../src/accounting.mjs");
  const md = renderMarkdown({ frozen: loadFrozen(), results: accountAll(loadFrozen()), comparison });
  assert.match(md, /旧观测 32,792 in \/ 28,928 cached \/ 87 out（session 级）/);
  assert.match(md, /新观测 29,520 in \/ 27,136 cached \/ 121 out（run 级）/);
  assert.match(md, /各缺 1 个 run/);
  assert.match(md, /不作为精确下限/);
  assert.doesNotMatch(md, /-3,272|-3,792/);
});

test("failed rework with full usage keeps its numbers and real check reasons", async () => {
  const usage = fixture();
  const rework = usage.targets.candidate.scenarios.find((row) => row.name === "rework");
  rework.ok = false;
  rework.model.usage = { input: 169968, cached: 148480, cacheWrite: 0, output: 784, reasoning: 26, total: 170752 };
  rework.workers = {
    usage: { input: 80797, cached: 70016, cacheWrite: 0, output: 539, total: 81336 },
    usageSource: "worker-run-usage",
    runs: [{ usageSource: "native", native: true }, { usageSource: "native", native: true }],
  };
  rework.checks = [
    { id: "same-task-reworked", ok: false, detail: "tasks=1 v=2 status=review" },
    { id: "acked", ok: true, detail: "acked=2/2 ackCalls=2 delivered=true" },
    { id: "rework-changed-requirement", ok: true, detail: "tokens1024=true mapping=true wrongValues=false" },
  ];
  rework.finalText = "结论 rework: first=rejected second=failed | 验证 首次拒收、同任务返工复核未通过";
  const comparison = buildComparison(usage);
  const row = comparison.rows.find((entry) => entry.name === "rework");
  assert.equal(row.pairOk, false);
  assert.match(row.reason, /有用量，验收未通过/);
  assert.match(row.explanation, /父 169,968 input \/ 784 output/);
  assert.match(row.explanation, /子 80,797 \/ 539（cached 70,016）/);
  assert.match(row.explanation, /同一 task v2/);
  assert.match(row.explanation, /4096\/4=1024 正确/);
  assert.match(row.explanation, /留在 review/);
  assert.match(row.child.candidate.status, /样本验收未通过/);
  const { accountAll, loadFrozen } = await import("../src/accounting.mjs");
  const md = renderMarkdown({ frozen: loadFrozen(), results: accountAll(loadFrozen()), comparison });
  assert.match(md, /候选有用量，验收未通过/);
  assert.match(md, /169,968/);
  assert.match(md, /80,797/);
});

test("recorded extra ledger is reused when /tmp snapshots are gone", () => {
  const recorded = loadRecordedExtraUsage();
  assert.ok(recorded && recorded.aggregate.samples > 0, "recorded ledger must exist for the fallback");
  const resolved = resolveExtraUsage({ dir: mkdtempSync(join(tmpdir(), "wb-empty-")) });
  assert.equal(resolved.aggregate.samples, recorded.aggregate.samples);
  assert.equal(resolved.aggregate.input, recorded.aggregate.input);
  assert.match(resolved.note, /沿用已记录台账/);
  const comparison = buildComparison(fixture(), { extraUsage: resolved });
  assert.equal(comparison.extraUsage.aggregate.samples, recorded.aggregate.samples);
});

test("extra-experiment ledger dedupes snapshots and skips non-schema files", () => {
  const dir = mkdtempSync(join(tmpdir(), "wb-extra-"));
  const snapshot = {
    schema: 1,
    targets: { legacy: { scenarios: [scenario("single", true, 1234, { cached: 500 })] } },
  };
  writeFileSync(join(dir, "wb-a.json"), JSON.stringify(snapshot));
  writeFileSync(join(dir, "wb-b.json"), JSON.stringify(snapshot));
  writeFileSync(join(dir, "wb-native.json"), JSON.stringify({ schema: 2, targets: {} }));
  writeFileSync(join(dir, "wb-preflight.json"), JSON.stringify({ ok: true }));
  const ledger = scanExtraUsage({ dir });
  assert.equal(ledger.aggregate.samples, 1);
  assert.equal(ledger.aggregate.requests, 2);
  assert.equal(ledger.aggregate.input, 1234);
  assert.equal(ledger.duplicates.length, 1);
  assert.equal(ledger.files.skipped.length, 2);
  assert.equal(ledger.attempts[0].source.sha256.length, 64);
  assert.equal(ledger.attempts[0].source.file, "wb-a.json");
});

test("default compare reads the recorded ledger for reproducibility", () => {
  const recorded = loadRecordedExtraUsage();
  assert.ok(recorded && recorded.aggregate.samples > 0, "recorded ledger must exist");
  const resolved = resolveExtraUsage();
  assert.equal(resolved.recordedFallback, true);
  assert.equal(resolved.aggregate.samples, recorded.aggregate.samples);
  assert.equal(resolved.aggregate.input, recorded.aggregate.input);
  assert.match(resolved.note, /沿用已记录台账/);
});

// Explicit `extra` must never replace recorded history with zeros or a silent subset.
function tempRecorded() {
  const root = mkdtempSync(join(tmpdir(), "wb-recorded-"));
  const recordedPath = join(root, "extra-experiments.json");
  copyFileSync(resolve(BENCH_ROOT, "results/extra-experiments.json"), recordedPath);
  return { root, recordedPath };
}

const writeScenario = (dir, file, name, startedAt, input) =>
  writeFileSync(
    join(dir, file),
    JSON.stringify({ schema: 1, targets: { legacy: { scenarios: [{ ...scenario(name, true, input), startedAt }] } } }),
  );

const writeSamples = (dir, rows) => {
  const file = `wb-${rows.map((row) => row.startedAt).join("-")}.json`;
  writeFileSync(
    join(dir, file),
    JSON.stringify({
      schema: 1,
      targets: { legacy: { scenarios: rows.map((row) => ({ ...scenario(row.name, true, row.input), startedAt: row.startedAt })) } },
    }),
  );
};

test("extra keeps the recorded ledger bytes when the scan has no usable sample", () => {
  const { root, recordedPath } = tempRecorded();
  const before = readFileSync(recordedPath);
  const empty = mkdtempSync(join(tmpdir(), "wb-empty-"));
  // unrelated files: wrong name, malformed JSON, foreign schema, no usage
  writeFileSync(join(empty, "notes.json"), JSON.stringify({ schema: 1 }));
  writeFileSync(join(empty, "wb-broken.json"), "{not json");
  writeFileSync(join(empty, "wb-native.json"), JSON.stringify({ schema: 2, targets: {} }));
  writeFileSync(join(empty, "wb-preflight.json"), JSON.stringify({ ok: true }));
  const result = writeExtraUsage({ dir: empty, recordedPath, out: recordedPath });
  assert.equal(result.status, "kept-recorded");
  assert.equal(result.written, false);
  assert.equal(result.ledger.aggregate.samples, 18);
  assert.match(result.reason, /保留已记录 18 条/);
  assert.deepEqual(readFileSync(recordedPath), before);
  assert.equal(existsSync(join(root, "extra-experiments.json")), true);
});

test("extra does not create a zero ledger when nothing is recorded", () => {
  const root = mkdtempSync(join(tmpdir(), "wb-norec-"));
  const recordedPath = join(root, "missing.json");
  const out = join(root, "out.json");
  const empty = mkdtempSync(join(tmpdir(), "wb-empty-"));
  const result = writeExtraUsage({ dir: empty, recordedPath, out });
  assert.equal(result.status, "no-samples");
  assert.equal(result.written, false);
  assert.equal(existsSync(out), false);
  assert.equal(existsSync(recordedPath), false);
});

test("extra refuses to drop or alter any recorded sample, even when the scan has equal or more rows", () => {
  const recordedDir = mkdtempSync(join(tmpdir(), "wb-base-"));
  writeSamples(recordedDir, [
    { name: "a", startedAt: "t1", input: 1000 },
    { name: "b", startedAt: "t2", input: 2000 },
  ]);
  const recordedPath = join(mkdtempSync(join(tmpdir(), "wb-rec-")), "extra.json");
  assert.equal(writeExtraUsage({ dir: recordedDir, recordedPath, out: recordedPath }).status, "written");
  const before = readFileSync(recordedPath);

  const keepB = { name: "b", startedAt: "t2", input: 2000 };
  const cases = [
    // same count: B,C silently drops A
    [keepB, { name: "c", startedAt: "t3", input: 3000 }],
    // larger count: B,C,D still drops A
    [keepB, { name: "c", startedAt: "t3", input: 3000 }, { name: "d", startedAt: "t4", input: 4000 }],
  ];
  for (const rows of cases) {
    const dir = mkdtempSync(join(tmpdir(), "wb-scan-"));
    writeSamples(dir, rows);
    const refused = writeExtraUsage({ dir, recordedPath, out: recordedPath });
    assert.equal(refused.status, "refused-history");
    assert.equal(refused.written, false);
    assert.match(refused.reason, /缺少或改动了已记录样本 1\/2 条/);
    assert.match(refused.reason, /legacy\|a\|t1/);
    assert.deepEqual(readFileSync(recordedPath), before);
  }

  // Explicit separate output keeps the new experiment without touching the archive.
  const dir = mkdtempSync(join(tmpdir(), "wb-scan-"));
  writeSamples(dir, cases[1]);
  const out = join(mkdtempSync(join(tmpdir(), "wb-new-")), "extra.json");
  const written = writeExtraUsage({ dir, recordedPath, out });
  assert.equal(written.status, "written");
  assert.equal(written.written, true);
  assert.equal(JSON.parse(readFileSync(out, "utf8")).aggregate.samples, 3);
  assert.deepEqual(readFileSync(recordedPath), before);
});

test("extra refuses the real 18-sample archive when a partial scan would overwrite it", () => {
  const { recordedPath } = tempRecorded();
  const before = readFileSync(recordedPath);
  const partial = mkdtempSync(join(tmpdir(), "wb-partial-"));
  writeSamples(partial, [{ name: "single", startedAt: "only", input: 999 }]);
  const refused = writeExtraUsage({ dir: partial, recordedPath, out: recordedPath });
  assert.equal(refused.status, "refused-history");
  assert.equal(refused.written, false);
  assert.deepEqual(readFileSync(recordedPath), before);
});

test("extra reports unchanged instead of rewriting a matching archive", () => {
  const dir = mkdtempSync(join(tmpdir(), "wb-same-"));
  writeScenario(dir, "wb-a.json", "single", "t1", 1000);
  writeScenario(dir, "wb-b.json", "single", "t2", 2000);
  const recordedPath = join(mkdtempSync(join(tmpdir(), "wb-rec-")), "extra.json");
  const first = writeExtraUsage({ dir, recordedPath, out: recordedPath });
  assert.equal(first.status, "written");
  assert.equal(first.ledger.aggregate.samples, 2);
  const before = readFileSync(recordedPath);
  const second = writeExtraUsage({ dir, recordedPath, out: recordedPath });
  assert.equal(second.status, "unchanged");
  assert.equal(second.written, false);
  assert.match(second.reason, /未更新/);
  assert.deepEqual(readFileSync(recordedPath), before);
});

test("static component totals cover the six paths and sum to the input total", async () => {
  // imported lazily so this test file does not depend on run order
  const { accountAll, loadFrozen } = await import("../src/accounting.mjs");
  const results = accountAll(loadFrozen());
  const totals = staticTotals(results);
  assert.equal(totals.input, results.reduce((sum, row) => sum + row.input.total, 0));
  const components = ["entryPointer", "globalEntry", "skill", "toolDefinitions", "user", "dispatch", "notificationEnvelope", "workerResult"];
  const summed = components.reduce((sum, key) => sum + (componentTotal(results, key) ?? 0), 0);
  assert.ok(summed <= totals.input);
  assert.equal(PATH_ORDER.length, 6);
});

test("report renders percentages only where a pair passed", async () => {
  const { renderMarkdown } = await import("../src/report.mjs");
  const { accountAll, loadFrozen } = await import("../src/accounting.mjs");
  const comparison = buildComparison(fixture(), {
    extraUsage: scanExtraUsage({ dir: mkdtempSync(join(tmpdir(), "wb-empty-")) }),
  });
  const md = renderMarkdown({
    frozen: loadFrozen(),
    results: accountAll(loadFrozen()),
    replay: null,
    calibration: null,
    candidates: null,
    comparison,
    usageState: null,
  });
  const direct = md.split("\n").find((line) => line.startsWith("| 直接回答（`direct`）"));
  assert.match(direct, /-200/);
  assert.match(direct, /-20\.0%/);
  const parallel = md.split("\n").find((line) => line.startsWith("| 并行 Worker（`parallel`）"));
  assert.match(parallel, /N\/A/);
  assert.equal(/-20\.0%/.test(parallel), false);
  assert.match(md, /## 1\. 六路径前后对照/);
  assert.match(md, /Δinput%|变化%/);
  assert.match(md, /子合计（分母/);
  assert.match(md, /父合计（分母/);
  assert.match(md, /证据级别 B/);
  assert.match(md, /无子会话/);
  assert.match(md, /## 2\. 已记录的额外实验用量/);
  assert.match(md, /## 3\. 静态指令与工具表/);
  assert.match(md, /额外尝试/);
  assert.match(md, /不能用来主张任何节省/);
});
