import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { BENCH_ROOT, REPO_ROOT } from "../src/lib.mjs";
import { evaluateSurfaceCalibration, fingerprintTools, sourceProblems } from "../src/surface.mjs";

const fixture = JSON.parse(readFileSync(resolve(BENCH_ROOT, "fixtures/tool-surface-current.json"), "utf8"));
const calibration = JSON.parse(readFileSync(resolve(BENCH_ROOT, "results/calibration.json"), "utf8"));
const historical = JSON.parse(readFileSync(resolve(BENCH_ROOT, "fixtures/tool-surface-calibrated-zh.json"), "utf8"));
const script = resolve(BENCH_ROOT, "src/check-surface.mjs");

test("recorded current fixture fingerprint is the fingerprint of its own tools", () => {
  assert.equal(fixture.fingerprint, fingerprintTools(fixture.tools));
  assert.deepEqual(sourceProblems(fixture, REPO_ROOT), []);
});

test("surface sources cover both mcp.ts and the task-tool definitions in tasks.ts", () => {
  assert.deepEqual(fixture.sources.map((s) => s.path).sort(), [
    "plugins/worker/server/mcp.ts",
    "plugins/worker/server/tasks.ts",
  ]);
  const names = fixture.tools.map((t) => t.name);
  for (const required of ["worker_task_submit", "worker_task_update", "worker_task_snapshot", "worker_task_result"]) {
    assert.ok(names.includes(required), `missing ${required}`);
  }
  const tasksSource = readFileSync(resolve(REPO_ROOT, "plugins/worker/server/tasks.ts"), "utf8");
  for (const required of ["worker_task_submit", "worker_task_update", "worker_task_snapshot", "worker_task_result"]) {
    assert.ok(tasksSource.includes(`"${required}"`), `tasks.ts no longer defines ${required}`);
  }
});

test("same tool count but a changed schema invalidates the native calibration", () => {
  const evaluation = evaluateSurfaceCalibration({ fixture, calibration, calibratedFixture: historical });
  assert.equal(evaluation.current.toolCount, evaluation.calibrated.count);
  assert.notEqual(evaluation.current.fingerprint, evaluation.calibrated.fingerprint);
  assert.equal(evaluation.status, "uncalibrated");
  assert.equal(evaluation.reason, "same-count-schema-changed");
  assert.equal(evaluation.nativeToolTokens, null);
});

test("a matching fingerprint is the only way to obtain native tool tokens", () => {
  const matching = structuredClone(calibration);
  matching.toolSurfaces.current.fingerprint = fixture.fingerprint;
  matching.toolSurfaces.current.count = fixture.toolCount;
  const evaluation = evaluateSurfaceCalibration({ fixture, calibration: matching, calibratedFixture: historical });
  assert.equal(evaluation.status, "calibrated");
  assert.equal(evaluation.nativeToolTokens, calibration.toolSurfaces.current.nativeToolTokens);
});

test("source hash drift and a corrupt fingerprint are reported as problems", () => {
  const dir = mkdtempSync(join(tmpdir(), "surface-problems-"));
  writeFileSync(join(dir, "mcp.ts"), "changed");
  const broken = structuredClone(fixture);
  broken.sources = [{ path: "mcp.ts", sha256: "0".repeat(64), bytes: 1 }];
  broken.fingerprint = "f".repeat(64);
  const problems = sourceProblems(broken, dir);
  assert.ok(problems.some((p) => p.includes("fingerprint")));
  assert.ok(problems.some((p) => p.includes("mcp.ts")));
});

test("check-surface exits 0 and prints 未测 for an uncalibrated but valid fixture", () => {
  const out = execFileSync(process.execPath, [script, "--json"], { cwd: REPO_ROOT, encoding: "utf8" });
  const summary = JSON.parse(out);
  assert.equal(summary.status, "uncalibrated");
  assert.equal(summary.reason, "same-count-schema-changed");
  assert.equal(summary.nativeToolTokens, null);
  assert.equal(summary.current.toolCount, 16);
  assert.equal(summary.current.sources.length, 2);
});

test("check-surface fails closed when the fixture fingerprint is edited", () => {
  const dir = mkdtempSync(join(tmpdir(), "surface-fixture-"));
  const corrupt = structuredClone(fixture);
  corrupt.fingerprint = "e".repeat(64);
  const path = join(dir, "tool-surface-current.json");
  writeFileSync(path, `${JSON.stringify(corrupt, null, 2)}\n`);
  let exitCode = 0;
  try {
    execFileSync(process.execPath, [script, "--fixture", path, "--root", REPO_ROOT], { encoding: "utf8" });
  } catch (error) {
    exitCode = error.status;
  }
  assert.equal(exitCode, 1);
});

test("historical tool tokens need an exact calibration-to-fixture fingerprint match", () => {
  const exact = evaluateSurfaceCalibration({ fixture: historical, calibration });
  assert.equal(exact.status, "calibrated");
  assert.equal(exact.nativeToolTokens, calibration.toolSurfaces.current.nativeToolTokens);

  // A later recalibration of the production surface must not be relabelled as the Chinese sample.
  const recalibrated = structuredClone(calibration);
  recalibrated.toolSurfaces.current.fingerprint = fixture.fingerprint;
  recalibrated.toolSurfaces.current.count = fixture.toolCount;
  recalibrated.toolSurfaces.current.nativeToolTokens = 3000;
  const stale = evaluateSurfaceCalibration({ fixture: historical, calibration: recalibrated });
  assert.equal(stale.status, "uncalibrated");
  assert.equal(stale.nativeToolTokens, null);
});

/** Run the offline `baseline` command over a throwaway copy so a fixture variant renders a report. */
function renderWithFixture(mutate) {
  const root = mkdtempSync(join(tmpdir(), "bench-report-"));
  const bench = join(root, "scripts", "worker-token-benchmark");
  mkdirSync(join(root, "docs"), { recursive: true });
  for (const dir of ["src", "fixtures", "results"]) {
    cpSync(resolve(BENCH_ROOT, dir), join(bench, dir), { recursive: true });
  }
  cpSync(resolve(BENCH_ROOT, "package.json"), join(bench, "package.json"));
  symlinkSync(resolve(BENCH_ROOT, "node_modules"), join(bench, "node_modules"), "dir");
  symlinkSync(resolve(REPO_ROOT, "plugins"), join(root, "plugins"), "dir");
  mutate(bench);
  execFileSync(process.execPath, [join(bench, "src", "cli.mjs"), "baseline"], { cwd: root, encoding: "utf8" });
  const markdown = readFileSync(join(root, "docs", "worker-token-benchmark.md"), "utf8");
  return { markdown, row: (prefix) => markdown.split("\n").find((line) => line.startsWith(prefix)) ?? "" };
}

function addTool(bench) {
  const path = join(bench, "fixtures", "tool-surface-current.json");
  const data = JSON.parse(readFileSync(path, "utf8"));
  data.tools.push({ name: "worker_task_extra", description: "extra task tool", inputSchema: { type: "object" } });
  data.toolCount = data.tools.length;
  data.toolNames = data.tools.map((tool) => tool.name).sort();
  data.fingerprint = fingerprintTools(data.tools);
  writeFileSync(path, `${JSON.stringify(data, null, 2)}\n`);
  return data;
}

test("a 17-tool surface takes its counts from the fixture and keeps native costs N/A", () => {
  const { markdown, row } = renderWithFixture((bench) => {
    addTool(bench);
  });
  assert.match(markdown, /当前 17 条工具面/);
  assert.match(markdown, /工具条数或指纹已变/);
  assert.doesNotMatch(markdown, /当前 16 条工具面/);
  assert.ok(row("| 候选（英文").endsWith("| N/A | N/A | N/A |"));
  assert.match(row("| 历史样本"), /已校准/);
  assert.ok(row("| 历史样本").endsWith("| 2,614 | 2,817 | 4,330 |"));
});

test("recalibrating the production surface does not relabel its tokens as the Chinese history", () => {
  const { row } = renderWithFixture((bench) => {
    const data = addTool(bench);
    const path = join(bench, "results", "calibration.json");
    const cal = JSON.parse(readFileSync(path, "utf8"));
    cal.toolSurfaces.current = {
      ...cal.toolSurfaces.current,
      count: data.toolCount,
      fingerprint: data.fingerprint,
      tokenizerJson: 9999,
      nativeToolTokens: 3000,
    };
    writeFileSync(path, `${JSON.stringify(cal, null, 2)}\n`);
  });
  const currentCells = row("| 候选（英文").split("|").map((cell) => cell.trim());
  assert.equal(currentCells[4], "3,000");
  const historyRow = row("| 历史样本");
  assert.match(historyRow, /无匹配校准/);
  assert.ok(historyRow.endsWith("| N/A | N/A | N/A |"));
  assert.doesNotMatch(historyRow, /3,000|9,999/);
});

test("an edited fixture fingerprint is reported as invalid instead of calibrated", () => {
  const { markdown, row } = renderWithFixture((bench) => {
    const path = join(bench, "fixtures", "tool-surface-current.json");
    const data = JSON.parse(readFileSync(path, "utf8"));
    data.fingerprint = calibration.toolSurfaces.current.fingerprint;
    writeFileSync(path, `${JSON.stringify(data, null, 2)}\n`);
  });
  assert.match(markdown, /无法评估当前工具面校准状态/);
  assert.match(markdown, /tools fingerprint .* != recorded/);
  assert.ok(row("| 候选（英文").endsWith("| N/A | N/A | N/A |"));
});

test("drifted source hashes invalidate the surface instead of citing native tokens", () => {
  const { markdown, row } = renderWithFixture((bench) => {
    const path = join(bench, "fixtures", "tool-surface-current.json");
    const data = JSON.parse(readFileSync(path, "utf8"));
    data.sources[0].sha256 = "0".repeat(64);
    writeFileSync(path, `${JSON.stringify(data, null, 2)}\n`);
  });
  assert.match(markdown, /无法评估当前工具面校准状态/);
  assert.match(markdown, /mcp\.ts sha256/);
  assert.ok(row("| 候选（英文").endsWith("| N/A | N/A | N/A |"));
});
