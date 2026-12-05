import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import test from "node:test";
import { accountAll, accountScenario, fixedPrefix, loadFrozen } from "../src/accounting.mjs";
import { BENCH_ROOT, MIN_OUTPUT_TOKENS, REPO_ROOT, tokens } from "../src/lib.mjs";
import { SCENARIOS, TASK_ROLE_PROMPTS, TASK_ROLE_REPORT, validateScenarios, workerPrompt } from "../src/scenarios.mjs";

const frozen = loadFrozen();
const results = accountAll(frozen);
const byId = Object.fromEntries(results.map((r) => [r.id, r]));

test("six paths are present and every request has input and output", () => {
  assert.equal(validateScenarios(), true);
  assert.deepEqual(
    results.map((r) => r.id),
    ["direct", "single", "parallel", "dependency", "rework", "interrupt"],
  );
});

test("frozen inputs match git bf808b79 byte-for-byte", () => {
  for (const [key, path] of [
    ["globalEntry", "plugins/worker/CLOUDCLI-WORKERS.md"],
    ["skill", "plugins/worker/skills/cloudcli-workers/SKILL.md"],
    ["projectAgents", "AGENTS.md"],
  ]) {
    const blob = execFileSync("git", ["-C", REPO_ROOT, "show", `${frozen.baseRev}:${path}`], { encoding: "utf8" });
    assert.equal(blob, frozen.texts[key], `${key} drifted from ${frozen.baseRev}`);
    assert.equal(Buffer.byteLength(blob), frozen.manifest[key].bytes);
  }
  assert.equal(frozen.manifest.globalEntry.bytes, 3317);
  assert.equal(frozen.manifest.skill.bytes, 7182);
});

test("base tool surface comes from the old MCP run, not the working tree", () => {
  assert.equal(frozen.toolSurface.tools.length, 12);
  assert.equal(frozen.toolSurface.rev, frozen.baseRev);
  const names = frozen.toolSurface.tools.map((tool) => tool.name);
  assert.equal(names.filter((n) => n.startsWith("worker_task_")).length, 0, "old surface leaked worker_task_*");
  assert.deepEqual(frozen.toolSurfaces.base.toolNames, [...names].sort());
  if (frozen.toolSurfaces.current) {
    assert.equal(frozen.toolSurfaces.current.toolCount, 16);
    assert.ok(frozen.toolSurfaces.current.toolNames.some((n) => n.startsWith("worker_task_")));
    assert.notEqual(frozen.toolSurfaces.current.fingerprint, frozen.toolSurfaces.base.fingerprint);
  }
  for (const required of ["worker_start", "worker_resume", "worker_recover", "worker_yield", "worker_ack"]) {
    assert.ok(names.includes(required), `missing ${required}`);
  }
  for (const tool of frozen.toolSurface.tools) {
    assert.equal(typeof tool.description, "string");
    assert.equal(typeof tool.inputSchema, "object");
  }
});

test("fixed prefix is charged once per request, never once per session", () => {
  for (const path of results) {
    const perRequest = path.stablePrefixPerCall;
    assert.equal(path.calls.length, path.mainCalls);
    for (const call of path.calls) {
      const fixed = call.inputBreakdown.entryPointer + call.inputBreakdown.globalEntry + call.inputBreakdown.skill + call.inputBreakdown.toolDefinitions;
      assert.equal(fixed, perRequest, `${call.id} lost its prefix`);
      assert.ok(call.inputTokens >= perRequest, `${call.id} below prefix`);
    }
    assert.ok(path.input.total >= perRequest * path.mainCalls, `${path.id} under-counted`);
  }
});

test("direct hot path does not load the skill", () => {
  assert.equal(byId.direct.input.breakdown.skill, 0);
  assert.equal(byId.direct.skillLoaded, false);
  assert.ok(byId.direct.input.perCallPrefix < byId.single.input.perCallPrefix);
  assert.ok(byId.single.input.breakdown.skill > 0);
});

test("no unverified MCP receipt payloads are scripted", () => {
  for (const scenario of SCENARIOS) {
    for (const req of scenario.requests) {
      for (const item of req.append) {
        assert.ok(
          ["user", "notification", "commandOutput"].includes(item.component),
          `${req.id}: unexpected fabricated receipt component ${item.component}`,
        );
      }
    }
  }
});

test("probe output floor is a single audited constant >= 16", () => {
  assert.ok(MIN_OUTPUT_TOKENS >= 16, `gateway requires >=16, got ${MIN_OUTPUT_TOKENS}`);
  const dir = resolve(REPO_ROOT, "scripts/worker-token-benchmark/src");
  const sites = [];
  for (const name of ["lib.mjs", "calibrate.mjs", "replay.mjs", "probe.mjs"]) {
    const text = readFileSync(resolve(dir, name), "utf8");
    text.split("\n").forEach((line, i) => {
      const code = line.trim();
      if (code.startsWith("*") || code.startsWith("//")) return; // comments/documentation
      if (/max_output_tokens\s*:/.test(code)) sites.push({ file: name, line: code, index: i });
    });
  }
  assert.ok(sites.length >= 2, `expected request sites, found ${sites.length}`);
  for (const site of sites) {
    const literal = site.line.match(/max_output_tokens\s*:\s*(\d+)/);
    if (literal) assert.ok(Number(literal[1]) >= 16, `stray low cap in ${site.file}: ${site.line}`);
    else assert.match(site.line, /max_output_tokens\s*:\s*MIN_OUTPUT_TOKENS/, `un-audited cap in ${site.file}: ${site.line}`);
  }
  for (const name of ["calibrate.mjs", "replay.mjs", "probe.mjs"]) {
    const text = readFileSync(resolve(dir, name), "utf8");
    assert.match(text, /MIN_OUTPUT_TOKENS/, `${name} must import the audited cap`);
  }
});

test("recorded replay/calibration evidence never used a sub-16 cap", () => {
  for (const file of ["results/replay.json", "results/calibration.json"]) {
    let data;
    try {
      data = JSON.parse(readFileSync(resolve(REPO_ROOT, "scripts/worker-token-benchmark", file), "utf8"));
    } catch {
      continue;
    }
    const cap = data.maxOutputTokens ?? data.maxOutputTokens;
    if (cap != null) assert.ok(cap >= 16, `${file} used max_output_tokens=${cap}`);
  }
});

test("candidate fixture is a historical bilingual snapshot and keeps only counts", () => {
  const fixture = JSON.parse(readFileSync(resolve(BENCH_ROOT, "fixtures/candidates.json"), "utf8"));
  // The bilingual sample is historical and self-contained; live docs legitimately move on.
  assert.equal(fixture.docs.entry.sha256, "8eba8da14891779469d5b892fd8229bb84c0d1853c4881a683d96bc456c1c56d");
  assert.equal(fixture.docs.versions.measured.coreSha256, fixture.docs.core.sha256);
  assert.equal(fixture.docs.versions.measured.entrySha256, fixture.docs.entry.sha256);
  assert.equal(fixture.docs.versions.measured.coreSha256, "8c247a326e2a9c659546addbe586ef20dcc1ede6b8dd64b69169d8f4f238a91b");
  assert.equal(fixture.docs.en.hot, fixture.docs.en.entry + fixture.docs.en.core);
  assert.equal(fixture.docs.en.total, fixture.docs.en.hot + fixture.docs.en.routing + fixture.docs.en.workflows + fixture.docs.en.legacy);
  assert.ok(fixture.docs.en.hot < fixture.docs.zh.hot, "English docs must be cheaper");
  assert.equal(fixture.mcp.keys.length, 31);
  assert.equal(fixture.mcp.total.zh, fixture.mcp.keys.reduce((s, k) => s + k.zh, 0));
  assert.equal(fixture.mcp.total.en, fixture.mcp.keys.reduce((s, k) => s + k.en, 0));
  assert.ok(fixture.mcp.total.en < fixture.mcp.total.zh);
  assert.ok(fixture.wake.completed.en < fixture.wake.completed.zh);
  assert.ok(fixture.wake.completed.en < fixture.wake.completed.old);
  assert.ok(fixture.wake.soft.en < fixture.wake.soft.zh);
  assert.ok(fixture.wake.soft.en < fixture.wake.soft.old);
  assert.equal(/worker_task_submit|"inputSchema"/.test(JSON.stringify(fixture)), false, "fixture must not duplicate tool schemas");
});

test("historical calibrated prefix matrix stays attributable to its own fixture", () => {
  const calibration = JSON.parse(readFileSync(resolve(BENCH_ROOT, "results/calibration.json"), "utf8"));
  const fixture = JSON.parse(readFileSync(resolve(BENCH_ROOT, "fixtures/candidates.json"), "utf8"));
  const historical = JSON.parse(readFileSync(resolve(BENCH_ROOT, "fixtures/tool-surface-calibrated-zh.json"), "utf8"));
  const pointer = frozen.manifest.entryPointer.tokens;
  const baseTools = calibration.toolSurfaces.base.nativeToolTokens;
  const candidateTools = calibration.toolSurfaces.current.nativeToolTokens;
  // The real calibration measured this exact Chinese-description surface, not the production one.
  assert.equal(calibration.toolSurfaces.current.fingerprint, historical.fingerprint);
  const baseDirect = pointer + frozen.manifest.globalEntry.tokens + baseTools;
  const baseDelegated = baseDirect + frozen.manifest.skill.tokens;
  const candidateDirect = pointer + fixture.docs.entry.tokens + candidateTools;
  const candidateDelegated = candidateDirect + fixture.docs.core.tokens;
  assert.deepEqual(
    [baseDirect, baseDelegated, candidateDirect, candidateDelegated],
    [2858, 4845, 2817, 4330],
  );
  assert.ok(candidateTools > baseTools, "16 tools are a real cost increase");
  assert.ok(candidateDirect < baseDirect, "shorter entry outweighs the extra tools on the hot path");
  assert.ok(candidateDelegated < baseDelegated, "shorter docs win on the delegated path");
});

test("current docs counts come from the live snapshot and the current surface is not the calibrated one", () => {
  const currentInputs = JSON.parse(readFileSync(resolve(BENCH_ROOT, "fixtures/current-inputs.json"), "utf8"));
  const currentSurface = JSON.parse(readFileSync(resolve(BENCH_ROOT, "fixtures/tool-surface-current.json"), "utf8"));
  const calibration = JSON.parse(readFileSync(resolve(BENCH_ROOT, "results/calibration.json"), "utf8"));
  assert.deepEqual(
    Object.keys(currentInputs.files),
    ["entry", "core", "routing", "workflows", "legacy"],
  );
  for (const file of Object.values(currentInputs.files)) {
    assert.equal(typeof file.sha256, "string");
    assert.equal(file.tokens, tokens(readFileSync(resolve(REPO_ROOT, file.path), "utf8")), `${file.path} token drift`);
  }
  assert.equal(currentInputs.files.entry.sha256, fixtureDocsSha("plugins/worker/CLOUDCLI-WORKERS.md"));
  assert.equal(currentInputs.files.core.sha256, fixtureDocsSha("plugins/worker/skills/cloudcli-workers/SKILL.md"));
  assert.equal(currentSurface.toolCount, calibration.toolSurfaces.current.count);
  assert.notEqual(currentSurface.fingerprint, calibration.toolSurfaces.current.fingerprint);
  const doc = readFileSync(resolve(REPO_ROOT, "docs/worker-token-benchmark.md"), "utf8");
  assert.match(doc, /同为 16 条但描述\/schema 已变/);
  assert.match(doc, /未测（N\/A）/);
  assert.doesNotMatch(doc, /\| 候选（英文） \| 132 \| 1,513 \| 2,614/);
});

function fixtureDocsSha(path) {
  return createHash("sha256").update(readFileSync(resolve(REPO_ROOT, path))).digest("hex");
}

test("report leads with the six-path comparison and keeps the layers apart", () => {
  const doc = readFileSync(resolve(REPO_ROOT, "docs/worker-token-benchmark.md"), "utf8");
  const firstSection = doc.indexOf("## 1. 六路径前后对照（真实整项）");
  assert.ok(firstSection > 0, "six-path table must be the first section");
  for (const needle of ["## 2. 已记录的额外实验用量", "## 3. 静态指令与工具表", "## 4. 语言对照", "## 6. 复现命令", "真实整项", "输入重放", "分词估算", "不能用来主张任何节省", "父会话退步", "子合计（分母", "Δinput%"]) {
    assert.ok(doc.includes(needle), `missing ${needle}`);
  }
  const narrative = doc.split("\n").filter((line) => !line.startsWith("> ")).join("\n");
  for (const stale of ["108%", "179%", "待 W12", "W12", "W1", "W8", "1-token 探针", "max_output_tokens=1、", "确定性替身"]) {
    assert.equal(narrative.includes(stale), false, `stale wording: ${stale}`);
  }
  assert.match(doc, /历史措辞|不代表当前样本|历史/);
  assert.match(doc, /max_output_tokens=16/);
  assert.match(doc, /N\/A/);
  assert.match(doc, /1,513|1,494|132/);
});

test("cumulative input is not the last context window", () => {
  for (const path of results) {
    const last = path.calls.at(-1).inputTokens;
    assert.ok(path.input.total > last, `${path.id}: total must exceed one window`);
    if (path.mainCalls > 1) assert.ok(path.input.total > last * 1.2, `${path.id}: suspiciously window-like`);
  }
  assert.ok(byId.interrupt.input.total > byId.single.input.total);
});

test("notification envelope and Worker result split exactly", () => {
  for (const scenario of SCENARIOS) {
    for (const req of scenario.requests) {
      for (const item of req.append) {
        if (item.component !== "notification") continue;
        const envelope = tokens(item.envelope);
        const result = tokens(item.text) - envelope;
        assert.ok(result > 0, `${req.id}: notification has no result text`);
        assert.equal(envelope + result, tokens(item.text));
      }
    }
  }
  const single = byId.single;
  assert.ok(single.input.breakdown.notificationEnvelope > 0);
  assert.ok(single.input.breakdown.workerResult > 0);
});

test("dispatch, wakeups and Worker runs match the trace", () => {
  assert.equal(byId.direct.dispatches, 0);
  assert.equal(byId.direct.wakeups, 0);
  assert.equal(byId.parallel.dispatches, 3);
  assert.equal(byId.dependency.wakeups, 2);
  assert.equal(byId.interrupt.dispatches, 3, "start + recover + resume");
  assert.equal(byId.interrupt.mainCalls, 5);
  assert.equal(byId.rework.dispatches, 2, "start + resume");
  for (const path of results) assert.equal(path.workerRuns, path.workerUsage.runs.length);
});

test("Worker own usage uses the exact role prompt composition", () => {
  const scenario = SCENARIOS.find((s) => s.id === "single");
  const worker = scenario.workers[0];
  const composed = `${TASK_ROLE_PROMPTS[worker.role]}\n${TASK_ROLE_REPORT}\n\n${worker.prompt}`;
  assert.equal(workerPrompt(worker.role, worker.prompt), composed);
  assert.equal(byId.single.workerUsage.input, tokens(composed));
  assert.equal(byId.single.workerUsage.output, tokens(worker.finalText));
});

test("cold start costs one more call and a permanently larger context", () => {
  for (const path of results) {
    assert.equal(path.coldStart.mainCalls, path.mainCalls + 1);
    assert.ok(path.coldStart.delta > 0);
    assert.ok(path.coldStart.inputTotal > path.input.total);
  }
});

test("accounting is deterministic across runs", () => {
  const again = accountAll(loadFrozen());
  assert.deepEqual(
    again.map((path) => [path.id, path.input.total, path.output.total, path.workerUsage.input]),
    results.map((path) => [path.id, path.input.total, path.output.total, path.workerUsage.input]),
  );
});

test("a single re-accounted scenario equals its entry in accountAll", () => {
  const single = accountScenario(SCENARIOS.find((s) => s.id === "single"), frozen);
  assert.equal(single.input.total, byId.single.input.total);
  assert.equal(single.output.total, byId.single.output.total);
});
