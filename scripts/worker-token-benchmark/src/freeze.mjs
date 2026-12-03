/**
 * Freeze every immutable benchmark input from git bf808b79 plus the extracted MCP tool surface.
 * Working-tree edits must never change the baseline, so all plugin text comes from git show().
 */
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { BASE_REV, BENCH_ROOT, REPO_ROOT, TARGET, fingerprint, gitShow, tokens, writeJson } from "./lib.mjs";

const BASE_SURFACE = resolve(BENCH_ROOT, "fixtures/tool-surface-base.json");
const CURRENT_SURFACE = resolve(BENCH_ROOT, "fixtures/tool-surface-current.json");
const OUT = resolve(BENCH_ROOT, "fixtures/baseline-bf808b79.json");

const docPath = "plugins/worker/CLOUDCLI-WORKERS.md";
const skillPath = "plugins/worker/skills/cloudcli-workers/SKILL.md";
const referencePaths = [
  "plugins/worker/skills/cloudcli-workers/references/routing.md",
  "plugins/worker/skills/cloudcli-workers/references/workflows.md",
  "plugins/worker/skills/cloudcli-workers/references/legacy.md",
];

// Historical sample of the rendered AGENTS.md pointer. It is recorded with provenance instead of
// being presented as a reproducible install location: the installer substitutes the absolute path
// of whichever checkout it runs from, so this exact string is a dated sample, not a requirement.
const entryPointer = [
  "<!-- cloudcli-workers:start -->",
  "开始任务时，请先阅读并遵循 `/Users/agent/workspaces/tap/claudecodeui/plugins/worker/CLOUDCLI-WORKERS.md` 中的技能禁用、分流与回退规则。通过入口检查后加载 `cloudcli-workers` 技能。",
  "<!-- cloudcli-workers:end -->",
].join("\n");

const texts = {
  entryPointer,
  globalEntry: gitShow(docPath),
  skill: gitShow(skillPath),
  skillRoutingRef: gitShow("plugins/worker/skills/cloudcli-workers/references/routing.md"),
  skillWorkflowsRef: gitShow("plugins/worker/skills/cloudcli-workers/references/workflows.md"),
  projectAgents: gitShow("AGENTS.md"),
  installScript: gitShow("plugins/worker/install-instructions.sh"),
  repoAgentsForWorker: gitShow("AGENTS.md"),
};

const baseSurface = JSON.parse(readFileSync(BASE_SURFACE, "utf8"));
if (baseSurface.rev !== BASE_REV) throw new Error(`base surface rev ${baseSurface.rev} != ${BASE_REV}`);
if (baseSurface.toolCount !== 12) throw new Error(`base surface has ${baseSurface.toolCount} tools, expected 12`);
const taskTools = baseSurface.toolNames.filter((n) => n.startsWith("worker_task_"));
if (taskTools.length) throw new Error(`base surface leaked working-tree tools: ${taskTools.join(",")}`);
const currentSurface = JSON.parse(readFileSync(CURRENT_SURFACE, "utf8"));

// The current surface is extracted from the working tree, so its recorded source hashes must still
// describe the files on disk. A mismatch means the extraction is stale: re-run `npm run tools`.
for (const source of currentSurface.sources ?? []) {
  const live = readFileSync(resolve(REPO_ROOT, source.path));
  const sha = createHash("sha256").update(live).digest("hex");
  if (sha !== source.sha256) {
    throw new Error(
      `current surface is stale: ${source.path} is ${sha.slice(0, 12)}, fixture recorded ${String(source.sha256).slice(0, 12)}; ` +
        "run `npm run tools -- --root ../.. --out fixtures/tool-surface-current.json` first",
    );
  }
}

const liveDocs = {
  entry: docPath,
  core: skillPath,
  routing: referencePaths[0],
  workflows: referencePaths[1],
  legacy: referencePaths[2],
};
const currentInputs = {
  capturedAt: new Date().toISOString(),
  note: "Current production docs read from the working tree. Regenerate freeze after any edit to these files; the report never mixes these counts with the historical bilingual sample.",
  files: Object.fromEntries(
    Object.entries(liveDocs).map(([key, path]) => {
      const text = readFileSync(resolve(REPO_ROOT, path), "utf8");
      return [key, { path, ...fingerprint(text), tokens: tokens(text) }];
    }),
  ),
  hot: null,
};
currentInputs.hot = currentInputs.files.entry.tokens + currentInputs.files.core.tokens;
currentInputs.total = Object.values(currentInputs.files).reduce((sum, file) => sum + file.tokens, 0);
writeJson(resolve(BENCH_ROOT, "fixtures/current-inputs.json"), currentInputs);
const toolSurface = baseSurface;

const manifest = Object.fromEntries(
  Object.entries(texts).map(([key, text]) => [
    key,
    {
      source: {
        entryPointer: "plugins/worker/install-instructions.sh (printf block)",
        globalEntry: docPath,
        skill: skillPath,
        skillRoutingRef: "plugins/worker/skills/cloudcli-workers/references/routing.md",
        skillWorkflowsRef: "plugins/worker/skills/cloudcli-workers/references/workflows.md",
        projectAgents: "AGENTS.md",
        installScript: "plugins/worker/install-instructions.sh",
        repoAgentsForWorker: "AGENTS.md",
      }[key],
      rev: BASE_REV,
      ...fingerprint(text),
      tokens: tokens(text),
    },
  ]),
);

const payload = {
  schemaVersion: 1,
  frozenAt: new Date().toISOString(),
  baseRev: BASE_REV,
  baseCommit: {
    subject: "codex-app-server",
    note: "Immutable inputs are read with `git show bf808b79:<path>`; uncommitted working-tree edits are excluded.",
  },
  target: TARGET,
  assumptions: {
    tokenizer: `${TARGET.encoding} via js-tiktoken; calibrated 1.000 against native input_tokens on ${TARGET.model}.`,
    prefixLoaded: "The global entry (3317 B) and skill (7182 B) are modelled as present in the first request (warm prefix). The cold-read sensitivity adds two read calls instead.",
    entryPointer:
      "The AGENTS.md pointer is a dated rendered sample (install-instructions.sh printf block, 2026-12-02) and is recorded with provenance; the real installer substitutes the absolute path of its own checkout, so the sample path is not a reproducible install location.",
    framing: "Native input_tokens include protocol framing not visible as text (6 tokens for a lone user message, 15 with instructions); the replay records it as a residual instead of guessing per-item.",
    caching: "Cached tokens are only reported per replay request; the standalone 1296-token probe got cached=0, while the full prefix showed ~2.6k-3.1k cached on later calls. Never extrapolated.",
    toolSerialization:
      "Tool definitions are charged at the native delta recorded in results/calibration.json; the tokenizer's JSON count is kept for comparison. A native delta is only used while the surface fingerprint still matches that calibration.",
    receipts: "MCP receipt payloads are excluded: their shapes were not verified, so the estimate undercounts those turns slightly and the live run measures them.",
    skillLoading: "Direct hot-path requests do not load SKILL.md; delegated paths do.",
    excluded: "Codex/Pi/AGY engine system prompts and built-in tool schemas are engine baselines, not Worker-plugin cost, and are excluded from main-model totals.",
  },
  manifest,
  texts,
  currentInputs,
  toolSurface,
  toolSurfaces: {
    base: baseSurface,
    current: {
      label: currentSurface.label,
      toolCount: currentSurface.toolCount,
      toolNames: currentSurface.toolNames,
      fingerprint: currentSurface.fingerprint,
      source: currentSurface.source,
      sources: currentSurface.sources,
    },
  },
};

writeJson(OUT, payload);

console.log(`frozen ${Object.keys(texts).length} texts + ${toolSurface.tools.length} base tools (current has ${currentSurface.toolCount}) -> ${OUT}`);
for (const [key, value] of Object.entries(manifest)) {
  console.log(`  ${key.padEnd(24)} ${String(value.bytes).padStart(6)} B ${String(value.tokens).padStart(6)} tok  ${value.sha256.slice(0, 12)}`);
}
