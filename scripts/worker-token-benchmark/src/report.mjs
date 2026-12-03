/**
 * Markdown report. Reads only generated artifacts; every number is either measured (replay,
 * behaviour-test JSON) or a labelled tokenizer estimate over frozen text. Missing data is "N/A".
 */
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { BENCH_ROOT, REPO_ROOT, TARGET, readJson, tokens, writeJson } from "./lib.mjs";
import { fixedPrefix } from "./accounting.mjs";
import { PATH_ORDER, componentTotal, staticTotals } from "./compare.mjs";
import { evaluateSurfaceCalibration, sourceProblems } from "./surface.mjs";

const num = (value) => (value == null ? "N/A" : new Intl.NumberFormat("en-US").format(value));
const pct = (value) => (value == null ? "N/A" : `${value > 0 ? "+" : ""}${value.toFixed(1)}%`);
const optionalJson = (path) => {
  try {
    return readJson(path);
  } catch {
    return null;
  }
};

/** Current surface, the surface the calibration measured, and the live production docs. */
function loadSurfaceContext() {
  const calibration = optionalJson(resolve(BENCH_ROOT, "results/calibration.json"));
  const fixture = optionalJson(resolve(BENCH_ROOT, "fixtures/tool-surface-current.json"));
  const calibratedFixture = optionalJson(resolve(BENCH_ROOT, "fixtures/tool-surface-calibrated-zh.json"));
  const currentInputs = optionalJson(resolve(BENCH_ROOT, "fixtures/current-inputs.json"));
  const evaluation = evaluateSurfaceCalibration({ fixture, calibration, calibratedFixture });
  // A JSON declaration is not evidence: the fixture's own tools/source hashes must still match.
  const problems = sourceProblems(fixture, REPO_ROOT);
  return {
    calibration,
    fixture,
    calibratedFixture,
    currentInputs,
    problems,
    evaluation: problems.length
      ? { ...evaluation, status: "invalid", reason: problems.join("; "), nativeToolTokens: null }
      : evaluation,
    // Historical tool tokens stay usable only while a calibration record exactly matches the
    // archived Chinese fixture; a later English recalibration must not be relabelled as history.
    historicalEvaluation: calibratedFixture
      ? evaluateSurfaceCalibration({ fixture: calibratedFixture, calibration })
      : null,
  };
}

const shortSha = (value) => (value ? String(value).slice(0, 8) : "N/A");

const COMPONENT_LABELS = {
  entryPointer: "入口指针（AGENTS.md 常驻句）",
  globalEntry: "常驻入口 CLOUDCLI-WORKERS.md",
  skill: "核心技能 SKILL.md",
  toolDefinitions: "工具定义",
  user: "用户任务",
  plan: "计划回传",
  dispatch: "派单提示词（主模型写）",
  notificationEnvelope: "自动唤醒信封",
  workerResult: "Worker 结果正文",
  commandOutput: "命令输出（工具返回）",
  toolArgs: "工具参数重读",
  assistantText: "助手文本重读",
};

function renderComparison(comparison, usageState) {
  const lines = [];
  if (!comparison || !comparison.rows) {
    lines.push(
      "尚未生成真实对照。运行 `node scripts/worker-token-benchmark/src/cli.mjs compare`，它只读",
      "`scripts/worker-benchmark-usage.json`，不会发送模型请求。",
    );
    return lines;
  }

  const parent = (row, side, key) => (row[side]?.present ? num(row[side].usage?.[key] ?? null) : "N/A");
  const child = (row, side, key) => (row.child?.[side]?.usage ? num(row.child[side].usage[key]) : "N/A");
  const status = (row, side) => row.child?.[side]?.status ?? "N/A";
  const wake = (row, side) => (row[side]?.present ? num(row[side].wakeups) : "N/A");
  const tools = (row, side) => (row[side]?.present ? num(row[side].toolCallCount) : "N/A");
  const evidence = (row) => (row.evidenceLevel?.startsWith("两侧显式指纹") ? "指纹一致" : "B（见说明）");

  lines.push(
    "本节是**真实整项**：父会话是正常 Codex app-server rollout（原生 provider，累计用量取自 rollout `total_token_usage`），" +
      "子任务是该样本实际使用的 Worker 引擎（逐条列在子表；fixture 不进入原生合计）。只有两侧都存在、都通过、同 model/provider/effort/CLI、" +
      "同题面（显式指纹相等，或按留存历史核对并标注证据级别）且子引擎条件一致时才配对；`direct` 无子会话。",
    "",
    "**口径**：本节数字取自 `scripts/worker-benchmark-usage.json` 记录的历史原生会话，不是当前 checkout 的重跑；" +
      "5/6 配对与 -18.4% 只描述那份历史记录，历史 usage 与父/子数值原样保留。",
    "",
    "**父会话用量**（cached 是 input 的子集，不重复相加；百分比为“变化”，负号表示减少）：",
    "",
    "| 路径 | 旧采样 input | 候选采样 input | Δinput | Δinput% | 旧 cached | 候选 cached | 旧 out | 候选 out | Δ父用量（in+out） | 证据 | 唤醒 旧/候选 | 工具 旧/候选 |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- | ---: | ---: |",
  );
  for (const name of PATH_ORDER) {
    const row = comparison.rows.find((entry) => entry.name === name);
    if (!row) {
      lines.push(`| ${name} | N/A | N/A | N/A | N/A | N/A | N/A | N/A | N/A | N/A | — | N/A | N/A |`);
      continue;
    }
    lines.push(
      `| ${row.label}（\`${row.name}\`） | ${parent(row, "legacy", "input")} | ${parent(row, "candidate", "input")} | ` +
        `${num(row.deltaInput)} | ${pct(row.deltaPct)} | ${parent(row, "legacy", "cached")} | ${parent(row, "candidate", "cached")} | ` +
        `${parent(row, "legacy", "output")} | ${parent(row, "candidate", "output")} | ${num(row.deltaParent)}（${pct(row.parentPct)}） | ` +
        `${evidence(row)} | ${wake(row, "legacy")}/${wake(row, "candidate")} | ${tools(row, "legacy")}/${tools(row, "candidate")} |`,
    );
  }
  const totals = comparison.totals;
  lines.push(
    `| **父合计（分母：配对 ${totals ? totals.pairs : 0}/6 条）** | ${num(totals?.legacy.input)} | ${num(totals?.candidate.input)} | ` +
      `${num(totals?.deltaInput)} | ${pct(totals?.deltaPct)} | ${num(totals?.legacy.cached)} | ${num(totals?.candidate.cached)} | ` +
      `${num(totals?.legacy.output)} | ${num(totals?.candidate.output)} | ${num(totals?.deltaParent)}（${pct(totals?.parentPct)}） | — | ` +
      `${num(totals?.legacy.wakeups)}/${num(totals?.candidate.wakeups)} | ${num(totals?.legacy.toolCalls)}/${num(totals?.candidate.toolCalls)} |`,
    "",
    "父合计只累加配对样本，不含失败、缺失、未配对或条件不同的尝试；没有配对时整行 N/A。这 5/6 与百分比属于历史采样，不代表当前修复后的 checkout。",
    "",
    "**子会话用量（单列；仅完整样本另见表末父子合计）**：",
    "",
    "| 路径 | 旧采样子 in | 旧采样子 out | 旧采样状态 | 候选采样子 in | 候选采样子 out | 候选采样状态 | 父子完整合计 旧 → 候选 |",
    "| --- | ---: | ---: | --- | ---: | ---: | --- | --- |",
  );
  for (const name of PATH_ORDER) {
    const row = comparison.rows.find((entry) => entry.name === name);
    if (!row) {
      lines.push(`| ${name} | N/A | N/A | — | N/A | N/A | — | N/A |`);
      continue;
    }
    const combined = row.combined
      ? `${num(row.combined.legacy)} → ${num(row.combined.candidate)}（${num(row.combined.delta)}，${pct(row.combined.pct)}）`
      : "N/A";
    lines.push(
      `| ${row.name === "direct" ? "直接回答（无子）" : row.label} | ${child(row, "legacy", "input")} | ${child(row, "legacy", "output")} | ` +
        `${status(row, "legacy")} | ${child(row, "candidate", "input")} | ${child(row, "candidate", "output")} | ${status(row, "candidate")} | ${combined} |`,
    );
  }
  const ct = comparison.childTotals;
  lines.push(
    `| **子合计（分母：两侧子用量都完整的 ${ct ? ct.pairs : 0} 条）** | ${num(ct?.legacy.input)} | ${num(ct?.legacy.output)} | — | ` +
      `${num(ct?.candidate.input)} | ${num(ct?.candidate.output)} | — | — |`,
    "",
    ct
      ? `子合计只覆盖“两侧子用量都完整”的 ${ct.pairs} 条（${comparison.rows.filter((r) => r.child.completeBoth).map((r) => `\`${r.name}\``).join("、")}）：` +
        `input ${num(ct.legacy.input)} → ${num(ct.candidate.input)}（${num(ct.deltaInput)}，${pct(ct.deltaPct)}）。` +
        "部分上报（session 级或缺失 run）与 fixture 子引擎一律不进入子合计。"
      : "没有任何一条路径的两侧子用量都完整上报，因此子合计为 N/A，不填 0。",
    "",
    comparison.combinedTotals
      ? `父子完整合计仅覆盖 ${comparison.combinedTotals.pairs} 条（${comparison.combinedTotals.paths.map((n) => `\`${n}\``).join("、")}），` +
        `旧 ${num(comparison.combinedTotals.legacy)} → 新 ${num(comparison.combinedTotals.candidate)}（${num(comparison.combinedTotals.delta)}，${pct(comparison.combinedTotals.pct)}）；` +
        "分母就是这几条完整样本，不代表六条路径。"
      : "没有任何一条非 direct 路径在两侧都具备完整的父子原生用量，因此不给父子合计。",
  );

  const observedNotes = [];
  for (const name of PATH_ORDER) {
    const row = comparison.rows.find((entry) => entry.name === name);
    if (!row || row.combined) continue;
    const sides = ["legacy", "candidate"].map((side) => {
      const info = row.child?.[side];
      if (!info?.observed || info.usage) return null;
      const scope = info.observedScope === "session" ? "session 级" : "run 级";
      return `${side === "legacy" ? "旧" : "新"}观测 ${num(info.observed.input)} in / ${num(info.observed.cached)} cached / ${num(info.observed.output)} out（${scope}）`;
    }).filter(Boolean);
    if (sides.length === 2) {
      const missing = [row.child.legacy.missingRuns, row.child.candidate.missingRuns];
      observedNotes.push(`${row.label} ${sides.join("，")}，${missing.every((n) => n === 1) ? "各缺 1 个 run" : `缺失 run：旧 ${missing[0]} / 新 ${missing[1]}`}`);
    }
  }
  if (observedNotes.length) {
    lines.push(
      "",
      `部分观测（取自已有的 \`workers.partialUsage\`/\`children.partialUsage\`，不相减、不进入完整子/父子合计，也不作为精确下限）：${observedNotes.join("；")}。`,
    );
  }

  lines.push("", "**六条路径的变化说明**（失败与退步直接写出）：", "");
  for (const name of PATH_ORDER) {
    const row = comparison.rows.find((entry) => entry.name === name);
    lines.push(`- **${row?.label ?? name}（\`${name}\`）**：${row?.explanation ?? "无数据。"}`);
  }

  lines.push(
    "",
    `来源：\`${comparison.source.path}\`（生成于 ${comparison.source.generatedAt ?? "未知时间"}），` +
      `sha256 见 \`results/comparison.json\`。父用量来源 \`${comparison.source.harness?.usageSource ?? "未标注"}\`；` +
      `每个样本的实际子引擎见上表状态列与 \`results/comparison.json\` 的 \`child.*.engine\`。` +
      `${comparison.note ?? ""}`,
    "",
    "配对口径：model/provider/effort/CLI 与（非 direct 的）真实子引擎必须一致；两侧都写明题面指纹且不同则不配对。旧版通过记录早于每场景指纹，" +
      "只能按场景名与留存题面历史核对，标为证据级别 B，不补写指纹、不假定同条件。",
  );

  if (comparison.extras.length) {
    lines.push("", "**额外尝试成本（失败、重试或条件不同的尝试；不计入上面的父/子合计）**：", "");
    lines.push("| 目标 | 场景 | 状态 | 父 input | 父 output | 子 input | 子 output | 说明 |", "| --- | --- | --- | ---: | ---: | ---: | ---: | --- |");
    for (const extra of comparison.extras) {
      const childUsage = extra.child?.observed ?? extra.child?.usage;
      lines.push(
        `| ${extra.target} | \`${extra.name}\` | ${extra.ok ? "通过（未配对）" : extra.input != null ? "未通过（有用量）" : "未通过"} | ${num(extra.input)} | ${num(extra.output)} | ` +
          `${childUsage ? num(childUsage.input) : "N/A"} | ${childUsage ? num(childUsage.output) : "N/A"} | ${extra.errors?.[0] ?? extra.reason} |`,
      );
    }
    lines.push(
      "",
      `额外尝试合计 ${num(comparison.extraTotals?.attempts)} 次、父 input ${num(comparison.extraTotals?.input)}、父 output ${num(comparison.extraTotals?.output)}；` +
        "cached 是 input 的子集，不重复相加。旧版返工的通过样本只能由同 run 通知摘要追溯（无每场景指纹），不据此假定同条件；" +
        "其 3 次原生失败与候选 1 次返工失败均在上表单列，不进入配对合计。",
    );
  } else if (usageState?.error) {
    lines.push("", `当前无法读取真实 JSON：${usageState.error}。`);
  }
  return lines;
}

/** Earlier hand-written direct-HTTP experiments: visible cost, never savings evidence. */
function renderExtraExperiments(extraUsage) {
  if (!extraUsage) {
    return ["没有可用的额外实验账本：运行 `cli extra`（只读 `/tmp/wb-*.json`，不发请求）。"];
  }
  const a = extraUsage.aggregate;
  const lines = [
    "这些是早期手写脚本直连 `/v1/responses` 的实验，不是 Codex app-server 的正常任务；只用于透明记录开销，" +
      "**不能用来主张任何节省**，也不与第 1 节的配对合计或 native Codex 的失败重试相加。",
    "",
    "| 目标 | 样本 | 请求 | input | cached（子集） | output | 失败样本 |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: |",
    ...extraUsage.byTarget.map(
      (row) =>
        `| ${row.key} | ${num(row.samples)} | ${num(row.requests)} | ${num(row.input)} | ${num(row.cached)} | ${num(row.output)} | ${num(row.failed)} |`,
    ),
    `| **合计** | ${num(a.samples)} | ${num(a.requests)} | ${num(a.input)} | ${num(a.cached)} | ${num(a.output)} | ${num(a.failed)} |`,
    "",
    `按 \`(target, name, startedAt)\` 去重后共 ${num(a.samples)} 个样本；逐条摘要（源文件 sha256、时间、场景、用量、成败）见 \`results/extra-experiments.json\`。cached 已含在 input 内，不重复相加。` +
      `扫描时目录内 ${num(extraUsage.files?.scanned ?? null)} 个匹配文件，纳入 ${num(extraUsage.files?.used ?? null)} 个；账本只覆盖扫描时仍存在的快照。`,
    "",
    "本账本只覆盖这些直连 `/v1/responses` 快照：不含 `results/calibration.json`、`results/replay.json`（分词校准与输入重放），" +
      "也不含主 JSON 中由正常 Codex app-server 产生的 native 线程；后者只在第 1 节按配对规则出现。",
    "",
    extraUsage.note ?? "",
  ];
  if (extraUsage.duplicates) lines.push("", `扫描时跳过 ${num(extraUsage.duplicates)} 个重复快照（同一 target/name/startedAt）。`);
  if (extraUsage.skipped?.length) {
    lines.push("", `未纳入的文件：${extraUsage.skipped.map((s) => `\`${s.file}\`（${s.reason}）`).join("；")}。`);
  }
  return lines;
}

export function renderMarkdown({ frozen, results, replay, calibration, candidates, comparison, usageState }) {
  const prefix = fixedPrefix(frozen, calibration);
  const surface = loadSurfaceContext();
  const surfaceEval = surface.evaluation;
  const currentFiles = surface.currentInputs?.files ?? null;
  const historical = surface.calibratedFixture ?? null;
  const prefixCandidate = {
    entry: currentFiles?.entry?.tokens ?? candidates?.docs?.entry?.tokens ?? null,
    core: currentFiles?.core?.tokens ?? candidates?.docs?.core?.tokens ?? null,
    tools: surfaceEval.nativeToolTokens,
  };
  const pointerTokens = prefix.tokens.entryPointer;
  const stat = staticTotals(results);
  const lines = [];
  const push = (...rows) => lines.push(...rows);

  push(
    "# Worker 主会话 Token 基准（bf808b79 → 候选）",
    "",
    `目标模型 \`${TARGET.model}\`，编码 \`${TARGET.encoding}\`；冻结版本 \`${frozen.baseRev}\`。生成于 ${new Date().toISOString()}。`,
    "",
    "本基准回答三个不同的问题，证据分三层，互不混算：**分词估算**（同一轨迹下文本与工具各占多少）、" +
      "**真实输入重放**（本地网关返回的原生 input 与 cached）、**真实整项**（六条小任务端到端跑完，含输出与唤醒）。" +
      "下面先给真实整项对照与已记录的额外实验开销，再给静态估算、语言对照和复现命令。",
    "",
    "## 1. 六路径前后对照（真实整项）",
    "",
  );
  push(...renderComparison(comparison, usageState));

  push(
    "",
    "## 2. 已记录的额外实验用量（不计入节省）",
    "",
    ...renderExtraExperiments(comparison?.extraUsage),
  );

  const surfaceNow = surfaceEval.current;
  const surfaceCalibrated = surfaceEval.calibrated;
  const currentDocsLabel = currentFiles
    ? `候选（英文，当前入口 \`${shortSha(currentFiles.entry.sha256)}\` / 核心 \`${shortSha(currentFiles.core.sha256)}\`）`
    : "候选（英文）";
  const historicalTools =
    surface.historicalEvaluation?.status === "calibrated" ? surface.historicalEvaluation.nativeToolTokens ?? null : null;
  const historicalCore = historicalTools != null && historical?.tools ? candidates?.docs?.core?.tokens ?? null : null;
  const historicalEntry = candidates?.docs?.entry?.tokens ?? null;
  const historicalDirect =
    historicalTools == null || historicalEntry == null ? null : pointerTokens + historicalEntry + historicalTools;
  const historicalDelegated =
    historicalDirect == null || historicalCore == null ? null : historicalDirect + historicalCore;
  push(
    "",
    "## 3. 静态指令与工具表",
    "",
    "### 3.1 常驻前缀（分词估算）",
    "",
    "| 版本 | 常驻入口 | 核心技能 | 工具定义（原生） | direct（常驻+工具） | 委派（+核心） |",
    "| --- | ---: | ---: | ---: | ---: | ---: |",
    `| 旧 \`bf808b79\` | ${num(prefix.tokens.globalEntry)} | ${num(prefix.tokens.skill)} | ${num(prefix.tokens.toolDefinitions)} | ${num(prefix.tokens.globalEntry + pointerTokens + prefix.tokens.toolDefinitions)} | ${num(pointerTokens + prefix.tokens.globalEntry + prefix.tokens.skill + prefix.tokens.toolDefinitions)} |`,
    `| ${historicalTools == null ? "历史样本（英文入口/核心 + 中文工具面，无匹配校准）" : "历史样本（英文入口/核心 + 中文工具面，已校准）"} | ${num(historicalEntry)} | ${num(historicalCore)} | ${num(historicalTools)} | ${num(historicalDirect)} | ${num(historicalDelegated)} |`,
    `| ${currentDocsLabel} | ${num(prefixCandidate.entry)} | ${num(prefixCandidate.core)} | ${num(prefixCandidate.tools)} | ${num(prefixCandidate.entry == null || prefixCandidate.tools == null ? null : pointerTokens + prefixCandidate.entry + prefixCandidate.tools)} | ${num(prefixCandidate.entry == null || prefixCandidate.core == null || prefixCandidate.tools == null ? null : pointerTokens + prefixCandidate.entry + prefixCandidate.core + prefixCandidate.tools)} |`,
    "",
    "direct 只加载常驻入口与工具，不加载核心技能；核心与按需 references 只在委派时进入上下文。工具定义用实测原生增量：" +
      `旧版 ${num(calibration?.toolSurfaces?.base?.count)} 条 = ${num(calibration?.toolSurfaces?.base?.nativeToolTokens)} tok（JSON 记录 ${num(calibration?.toolSurfaces?.base?.tokenizerJson)}）。` +
      (historicalTools == null
        ? `历史中文工具面${historical?.toolCount == null ? "" : `（${num(historical.toolCount)} 条）`}没有与之精确匹配的 calibration 记录，历史成本显示未测（N/A）。`
        : `历史中文候选 ${num(historical?.toolCount)} 条 = ${num(historicalTools)} tok（JSON 记录 ${num(surface.historicalEvaluation.calibrated?.tokenizerJson)}，指纹 \`${shortSha(surface.historicalEvaluation.calibrated?.fingerprint)}\`），` +
          "该行把已校准的中文工具面与历史英文入口/核心组合展示，是历史样本，不代表当前生产组合。") +
      "",
    surfaceEval.status === "calibrated"
      ? `当前 ${num(surfaceNow?.toolCount)} 条工具面与真实校准指纹一致（\`${shortSha(surfaceNow?.fingerprint)}\`），原生工具 token = ${num(surfaceEval.nativeToolTokens)}。`
      : surfaceEval.status === "uncalibrated"
        ? `当前 ${num(surfaceNow?.toolCount)} 条工具面（指纹 \`${shortSha(surfaceNow?.fingerprint)}\`，来源 ${(surfaceNow?.sources ?? [])
            .map((s) => `\`${s.path}\`@\`${shortSha(s.sha256)}\``)
            .join(" + ")}）与真实校准的 ${num(surfaceCalibrated?.count)} 条工具面（指纹 \`${shortSha(surfaceCalibrated?.fingerprint)}\`）` +
          (surfaceEval.reason === "same-count-schema-changed"
            ? `**同为 ${num(surfaceNow?.toolCount)} 条但描述/schema 已变**，指纹不匹配；本轮未重新校准，因此原生工具 token 和两个前缀合计显示**未测（N/A）**，不沿用历史值。`
            : "**工具条数或指纹已变**；本轮未重新校准，因此原生工具 token 和两个前缀合计显示**未测（N/A）**。") +
          (historicalTools == null
            ? ""
            : `${num(historicalTools)} tok 属于已校准的历史中文工具面（\`results/calibration.json\` 原样保留），不能当作当前英文面的原生成本；`) +
          "JSON 分词记录只作分词参考，不是原生口径。"
        : `无法评估当前工具面校准状态（${surfaceEval.reason}），原生工具 token 与前缀合计显示未测（N/A）。`,
    "",
    "工具定义的原生增量只在工具面指纹与校准时一致才可引用；工具面由 `plugins/worker/server/mcp.ts` 注册的工具和 `plugins/worker/server/tasks.ts` 定义的 `worker_task_*` 工具共同组成，来源哈希记录在 `fixtures/tool-surface-current.json` 的 `sources`。",
    "",
    "### 3.2 六路径静态分项（内容 token，不含协议框架）",
    "",
  );
  if (stat) {
    push(
      `六条路径合计 input **${num(stat.input)}**、output ${num(stat.output)}、主模型调用 ${num(stat.calls)} 次、自动唤醒 ${num(stat.wakeups)} 次、工具调用 ${num(stat.toolCalls)} 次；` +
        `子模型（Worker）input ${num(stat.workerInput)}、output ${num(stat.workerOutput)}。`,
      "",
      "| 分项 | token | 占静态 input |",
      "| --- | ---: | ---: |",
    );
    for (const [key, baseLabel] of Object.entries(COMPONENT_LABELS)) {
      const value = componentTotal(results, key);
      if (!value) continue;
      const label =
        key === "toolDefinitions"
          ? `${baseLabel}（MCP ${num(frozen.toolSurface?.tools?.length)}/${num(surfaceNow?.toolCount)} 条）`
          : baseLabel;
      push(`| ${label} | ${num(value)} | ${stat.input ? `${((value / stat.input) * 100).toFixed(1)}%` : "N/A"} |`);
    }
    push("", "逐路径明细与每条请求的构成见 `results/baseline.json`，此处不重复展开。");
  } else {
    push("尚未生成静态估算，运行 `baseline`。");
  }

  push(
    "",
    "## 4. 语言对照（英文与中文等义候选）",
    "",
  );
  const en = candidates?.docs?.en;
  const zh = candidates?.docs?.zh;
  if (en && zh) {
    push(
      `下表是历史等义候选对照：入口 \`${shortSha(candidates.docs.entry?.sha256)}\`、核心 \`${shortSha(candidates.docs.core?.sha256)}\`（测于 2026-12-02）。` +
        (currentFiles
          ? `当前生产入口/核心为 \`${shortSha(currentFiles.entry.sha256)}\` / \`${shortSha(currentFiles.core.sha256)}\`（核心 ${num(currentFiles.core.tokens)} tok，重新分词）；历史表不随本次技能改动重写。`
          : ""),
      "",
      "| 项目 | 英文 | 中文 | 差（英 − 中） |",
      "| --- | ---: | ---: | ---: |",
      `| 热路径（入口+核心） | ${num(en.hot)} | ${num(zh.hot)} | ${num(en.hot - zh.hot)} |`,
      `| 常驻入口+核心+按需 references | ${num(en.total)} | ${num(zh.total)} | ${num(en.total - zh.total)} |`,
      `| 唤醒完成回执 | ${num(candidates.wake?.completed?.en)} | ${num(candidates.wake?.completed?.zh)} | ${num((candidates.wake?.completed?.en ?? 0) - (candidates.wake?.completed?.zh ?? 0))} |`,
      `| 唤醒软提醒 | ${num(candidates.wake?.soft?.en)} | ${num(candidates.wake?.soft?.zh)} | ${num((candidates.wake?.soft?.en ?? 0) - (candidates.wake?.soft?.zh ?? 0))} |`,
      "",
      `结论：历史等义文本英文更省（热路径少 ${num(zh.hot - en.hot)} tok，${zh.hot ? `${(((zh.hot - en.hot) / zh.hot) * 100).toFixed(1)}%` : "N/A"}）。` +
        `仓内历史入口 \`${shortSha(candidates.docs.entry?.sha256)}\`、核心 \`${shortSha(candidates.docs.core?.sha256)}\` 对应那一版英文候选；` +
        "中文候选与逐键工具描述只保留计数，见 `fixtures/candidates.json`。",
    );
  } else {
    push("候选计数缺失，运行 `freeze` 前的候选采集脚本。");
  }

  push(
    "",
    "## 5. 方法与边界",
    "",
    "### 5.1 三层各自的边界",
    "",
    "- **A 分词估算（静态）**：对冻结文本做确定性分词，**不含**协议框架、引擎系统提示、内置工具与 Worker 侧工具往返；" +
      "它回答“同一轨迹下各分项占多少”，不能当作任何一次原生会话的累计用量。",
    "- **B 真实输入重放**：只测 `input`（含 cached 子集）与网关 framing 残差，固定小额输出上限，输出列不是路径输出；" +
      "重放不产生唤醒、工具往返或子会话。",
    "- **C 真实整项**：父会话是正常 Codex app-server rollout，原生 `total_token_usage` **包含引擎系统提示与内置工具**，" +
      "因此 A/B 的“不计入项”不适用于 C；C 的子任务是该样本真实使用的 Worker 引擎（逐样本见第 1 节子表）。" +
      `输入 JSON 的 \`priorFakeChildSamples\`（旧 ${comparison?.source?.priorFakeChildSamples?.legacy ?? "?"} 条 / 候选 ${comparison?.source?.priorFakeChildSamples?.candidate ?? "?"} 条）` +
      "是早期 fixture-child 样本，已整体归档排除；fixture 子引擎永远不进入原生父子合计；" +
      "早期的直连 `/v1/responses` 只作开销记录（第 2 节）。",
    "- **cached 不重复相加**：`usage.input` 已含 cached，报告只把 cached 作为子集单列；总用量按 input 计。",
    "- **缺失即 N/A**：请求失败、被截断未完成、子用量部分上报、没有原生 usage 的场景一律不进入合计，不填 0，也不把末次窗口当累计。",
    "- **输入重放的边界**：重放固定 `max_output_tokens=" +
      `${replay?.maxOutputTokens ?? 16}\`、\`tool_choice=none\`，只用于验证分词与网关 framing；` +
      `输出列是上限探针，不是路径输出。${replay ? `历史记录 ${replay.ok}/${replay.total} 条请求成功（\`results/replay.json\`，${replay.ranAt ?? "时间未记录"}；本轮未重跑），残差（原生 − 估算）约 +10…+303 tok/请求。` : ""}`,
    "- **网关上限**：`max_output_tokens` 必须 ≥ 16；一次性修复复验为 HTTP 200、request id `req_9c2d70d74ded48519104c64704766f59`、" +
      "usage input 13 / output 5 / total 18，见 `results/gateway-probe.json`。",
    "- **单次微任务限制**：每条路径只跑一次小型任务，样本量不足以推断长期分布；同一任务的多次尝试单列为额外成本，不平均、不串联。",
    "- **原始证据**：`results/baseline.json`、`results/comparison.json`、`results/replay.json`、" +
      "`fixtures/candidates.json`、`fixtures/tool-surface-base.json`、`fixtures/tool-surface-current.json`、" +
      "`fixtures/tool-surface-calibrated-zh.json`、`fixtures/current-inputs.json`。",
    "",
    "### 5.2 输入 JSON 的历史措辞（原样保留，不代表当前样本）",
    "",
    comparison?.source?.limitations?.length
      ? "以下文字来自输入 JSON 的顶层 `limitations`，是早期 harness 快照的原文，可能仍写“fixture Worker”等旧口径；" +
        "报告与 `results/comparison.json` 一律按每个样本实际的 `usageSource`、子引擎和完整度叙述，不以这段历史文字为准。"
      : "输入 JSON 未提供顶层 `limitations`。",
    "",
    ...(comparison?.source?.limitations ?? []).map((line) => `> ${line}`),
    "## 6. 复现命令",
    "",
    "```bash",
    "# 在仓库根目录执行（tokenize 的相对路径按当前目录解析）",
    "node scripts/worker-token-benchmark/src/cli.mjs freeze       # 冻结 bf808b79 文本与两版工具面（只读 git）",
    "node scripts/worker-token-benchmark/src/cli.mjs calibrate    # 校准分词器与工具原生增量（每请求 ≥16 输出上限）",
    "node scripts/worker-token-benchmark/src/cli.mjs baseline     # 静态估算 + 本报告骨架",
    "node scripts/worker-token-benchmark/src/cli.mjs compare      # 读真实 JSON 生成第 1 节并重写本报告；不发模型请求，可重复运行",
    "node scripts/worker-token-benchmark/src/cli.mjs extra        # 扫描 /tmp/wb-*.json 生成第 2 节开销账本；不发模型请求",
    "node scripts/worker-token-benchmark/src/cli.mjs tokenize plugins/worker/CLOUDCLI-WORKERS.md [--json]",
    "node scripts/worker-token-benchmark/src/check-surface.mjs   # 离线校验工具面指纹与来源哈希；不发请求",
    "node --test scripts/worker-token-benchmark/tests/*.test.mjs",
    "```",
    "",
    "`tokenize` 的相对路径按调用者当前目录解析，在仓库根目录可直接使用；基准内部仍可写相对 `scripts/worker-token-benchmark/` 的路径。",
    "",
    "联网命令的固定条件：本地网关 `http://127.0.0.1:3425/v1`、模型 `openai/gpt-6.2-sol`（编码 `" +
      `${TARGET.encoding}\`，均来自 \`src/lib.mjs\` 的 TARGET）、项目锁定的 Codex CLI \`0.169.1\`（\`@openai/codex\`）；` +
      "`replay` 固定 `max_output_tokens=16`、`tool_choice=none`。只有显式运行 `calibrate`/`replay`/`probe` 才会访问网关并联网采样；" +
      "`freeze`/`baseline`/`compare`/`extra`/`tokenize`/`check-surface` 只读本地文件，不需要登录，也不发送任何模型请求。",
    "",
    "## 7. 分发与隔离",
    "",
    "- 开发用基准材料不进入 npm 包：`scripts/worker-benchmark-live*.ts`、`scripts/fixtures/`（含专用的 `fake-pi-restart.mjs`）、" +
      "`scripts/worker-benchmark-usage*.json` 和整个 `scripts/worker-token-benchmark/` 目录都由 `package.json` 的 `files` 负向模式排除" +
      "（`files` 优先，不能用根 `.npmignore` 排除）；构建插件、发布与桌面打包等运行时脚本以及 `plugins/` 仍随包分发。" +
      "用 `npm pack --dry-run --json --ignore-scripts` 核对清单。",
    "- 真实整项模式（未加 `--fixture-children`）每次运行在 /tmp 下创建 0700 的临时 HOME/CODEX_HOME，" +
      "登录、配置与缓存文件以 0600 副本放入临时目录，不使用可写符号链接指回用户文件，运行结束随工作区一起删除。" +
      "无论哪种模式，`/tmp` 都不是长期证据位置。",
    "- fixture 子引擎不产生真实子模型用量，默认报告写入 `scripts/worker-benchmark-usage.fixture.json`（已在 `.gitignore` 中），" +
      "不会覆盖本文件第 1 节引用的原生证据 `scripts/worker-benchmark-usage.json`；只有显式传 `--output` 才改写指定文件。",
    "- 基准自检用 `npx tsx --tsconfig server/tsconfig.json scripts/worker-benchmark-live.ts --offline-check`：" +
      "它以人造 home 和假凭据文件验证 0700/0600 隔离、副本不写回源目录、fixture 默认输出与原生证据分离，" +
      "不读取真实凭据，也不发送任何请求。",
    "",
  );

  return lines.join("\n");
}

export function writeReport(context) {
  const md = resolve(REPO_ROOT, "docs/worker-token-benchmark.md");
  // renderMarkdown already ends with the section separator; keep exactly one trailing newline.
  writeFileSync(md, `${renderMarkdown(context).replace(/\n+$/, "")}\n`);
  return md;
}

export function writeBaseline(frozen, results, replay) {
  const calibration = optionalJson(resolve(BENCH_ROOT, "results/calibration.json"));
  const candidates = optionalJson(resolve(BENCH_ROOT, "fixtures/candidates.json"));
  const comparison = optionalJson(resolve(BENCH_ROOT, "results/comparison.json"));
  const surface = loadSurfaceContext();
  const prefix = fixedPrefix(frozen, calibration);
  const payload = {
    schemaVersion: 3,
    generatedAt: new Date().toISOString(),
    baseRev: frozen.baseRev,
    target: frozen.target,
    layers: {
      A: "deterministic tokenizer estimate over frozen texts; no protocol framing",
      B: "native replay input_tokens; complete paths only, missing = null",
      C: "real end-to-end run, read from scripts/worker-benchmark-usage.json",
    },
    tokenizer: {
      encoding: TARGET.encoding,
      calibration: calibration
        ? { deltaEquality: calibration.deltaEquality, framing: calibration.framing, toolSurfaces: calibration.toolSurfaces }
        : null,
    },
    frozenManifest: frozen.manifest,
    currentInputs: surface.currentInputs ?? frozen.currentInputs ?? null,
    toolSurfaces: frozen.toolSurfaces,
    surfaceCalibration: {
      status: surface.evaluation.status,
      reason: surface.evaluation.reason,
      nativeToolTokens: surface.evaluation.nativeToolTokens,
      currentFingerprint: surface.evaluation.current?.fingerprint ?? null,
      calibratedFingerprint: surface.evaluation.calibrated?.fingerprint ?? null,
      calibratedToolCount: surface.evaluation.calibrated?.count ?? null,
      historicalFingerprint: surface.calibratedFixture?.fingerprint ?? null,
    },
    prefix: { tokens: prefix.tokens, bytes: prefix.bytes },
    paths: results.map((p) => ({
      id: p.id,
      label: p.label,
      labelEn: p.labelEn,
      task: p.task,
      skillLoaded: p.skillLoaded,
      mainCalls: p.mainCalls,
      wakeups: p.wakeups,
      toolCalls: p.toolCalls,
      dispatches: p.dispatches,
      workerRuns: p.workerRuns,
      input: p.input,
      output: p.output,
      workerUsage: p.workerUsage,
      coldStart: p.coldStart,
      calls: p.calls.map(({ apiInput, ...call }) => call),
    })),
    replay: replay ?? null,
    boundaries: [
      "A layer excludes protocol framing; B layer residual reports it per request",
      "MCP receipts excluded from A: shapes unverified",
      "engine system prompts and built-in tools excluded",
      "Worker-side tool round trips not modelled",
      "warm prefix; cold-start variant reported separately; direct does not load the skill",
      "one compliant batched trace per path",
      "frozen output text for reproducibility",
      "micro tasks only",
      "cached is a subset of input and is never added twice",
      "percentages only for matched passing pairs; failures and missing data are N/A",
      "native tool tokens are only cited while the tool-surface fingerprint matches the calibration",
      "current docs counts come from fixtures/current-inputs.json; the historical bilingual sample is never relabelled",
    ],
  };
  const json = resolve(BENCH_ROOT, "results/baseline.json");
  writeJson(json, payload);
  const md = writeReport({ frozen, results, replay, calibration, candidates, comparison });
  return { json, md };
}
