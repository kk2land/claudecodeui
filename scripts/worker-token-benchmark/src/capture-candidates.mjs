#!/usr/bin/env node
/**
 * One-off capture of the final bilingual candidate measurements into a small, auditable fixture.
 * The source directories are temporary copies; only token counts, hashes and per-key deltas are
 * kept here, never a second copy of the rule set or of the MCP descriptions.
 *
 *   node src/capture-candidates.mjs /tmp/w8-docs-candidates-final /tmp/w1-worker-mcp-copy /tmp/w1-worker-wake-copy
 */
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { BENCH_ROOT, REPO_ROOT, TARGET, tokens } from "./lib.mjs";

const [docsDir, mcpDir, wakeDir] = process.argv.slice(2);
if (!docsDir || !mcpDir || !wakeDir) {
  console.error("usage: capture-candidates.mjs <w8-dir> <w5-dir> <w6-dir>");
  process.exit(1);
}
const sha = (buf) => createHash("sha256").update(buf).digest("hex");
const live = (path) => readFileSync(resolve(REPO_ROOT, path));

const entryPath = "plugins/worker/CLOUDCLI-WORKERS.md";
const skillPath = "plugins/worker/skills/cloudcli-workers/SKILL.md";
const entryBuf = live(entryPath);
const skillBuf = live(skillPath);
// Tokenize the final candidate files directly: a stale measurement.json must never leak counts.
const countOf = (path) => tokens(readFileSync(resolve(docsDir, path), "utf8"));
const packed = (lang) => {
  const entry = countOf(`${lang}/CLOUDCLI-WORKERS.md`);
  const core = countOf(`${lang}/SKILL.md`);
  const routing = countOf(`${lang}/references/routing.md`);
  const workflows = countOf(`${lang}/references/workflows.md`);
  const legacy = countOf(`${lang}/references/legacy.md`);
  return { entry, core, routing, workflows, legacy, hot: entry + core, total: entry + core + routing + workflows + legacy };
};

const summary = readFileSync(resolve(mcpDir, "token-summary.txt"), "utf8");
const keys = [];
for (const line of summary.split("\n")) {
  const match = line.match(/^(\w+)\s+(\d+)\s+(\d+)\s+(\w+)/);
  if (match && match[1] !== "TOTAL") keys.push({ key: match[1], zh: Number(match[2]), en: Number(match[3]), cheaper: match[4] });
}
const toolsSha = readFileSync(resolve(mcpDir, "tools-list.sha256"), "utf8");
const counts = JSON.parse(readFileSync(resolve(wakeDir, "counts.json"), "utf8"));
const wakeTokens = Object.fromEntries(counts.files.map((f) => [f.path.split("/").pop(), f.tokens]));

const fixture = {
  schemaVersion: 1,
  generatedAt: new Date().toISOString(),
  encoding: TARGET.encoding,
  model: TARGET.model,
  docs: {
    source: "等义英中候选（临时目录，未随仓保存）",
    entry: { path: entryPath, sha256: sha(entryBuf), bytes: entryBuf.length, tokens: tokens(entryBuf.toString("utf8")) },
    core: { path: skillPath, sha256: sha(skillBuf), bytes: skillBuf.length, tokens: tokens(skillBuf.toString("utf8")) },
    en: packed("en"),
    zh: packed("zh"),
    winner: "en",
  },
  mcp: {
    source: "工具与属性描述双语文案（临时目录，未随仓保存）",
    mcpSha256: sha(live("plugins/worker/server/mcp.ts")),
    listedSha256: toolsSha.split(/\s+/)[0],
    keys,
    total: Object.fromEntries([
      ["zh", keys.reduce((sum, key) => sum + key.zh, 0)],
      ["en", keys.reduce((sum, key) => sum + key.en, 0)],
    ]),
    note: "描述文案增量，不是工具表总量；工具表原生口径见 calibration.toolSurfaces",
  },
  wake: {
    source: "自动唤醒文案（2 条完成 + 1 条软提醒）",
    completed: { en: wakeTokens["en-completion-final.txt"], zh: wakeTokens["zh-completion-final.txt"], old: wakeTokens["en-completion-current.txt"] },
    soft: { en: wakeTokens["en-soft-final.txt"], zh: wakeTokens["zh-soft-final.txt"], old: wakeTokens["en-soft-current.txt"] },
    hostFile: "server/modules/workers/worker-host.service.ts",
    hostLines: "102-121, 412-415",
  },
};

writeFileSync(resolve(BENCH_ROOT, "fixtures/candidates.json"), `${JSON.stringify(fixture, null, 2)}\n`);
console.log(JSON.stringify({ docs: { en: fixture.docs.en.hot, zh: fixture.docs.zh.hot }, mcp: fixture.mcp.total, wake: fixture.wake }, null, 2));
