/**
 * Real end-to-end comparison: read the behaviour-test usage JSON and pair the six scenarios.
 *
 * Source of truth is `scripts/worker-benchmark-usage.json` (written by the live harness, not by
 * this benchmark). Shape:
 *
 *   targets: {
 *     legacy:    { scenarios: [ { name, ok, model: { usage: { input, cached, output, total },
 *                                                   turns, requests }, wakeups, toolCallCount,
 *                                                   workers } ] },
 *     candidate: { scenarios: [...] }
 *   }
 *
 * Rules:
 * - A percentage is computed ONLY for a scenario that exists on both sides, passed on both sides
 *   (`ok === true` with native usage), and ran under the same conditions: same model/effort, and
 *   for every path that spawns children the same real child engine. An offline fixture engine is
 *   never paired with a real child sample; such rows stay N/A.
 * - Of several passing attempts under the same conditions, the FIRST one is paired; the rest are
 *   listed as extra attempts.
 * - `usage.input` already includes `usage.cached`; cached is shown as a subset, never added twice.
 * - Savings are reported on parent `input + output` (and on native `total` when both sides have
 *   it), not on input alone.
 * - Non-paired attempts (failures, retries, samples under other conditions) and the earlier
 *   hand-written direct-HTTP experiments are reported separately and never enter the totals.
 * - `workers` submodel usage is reported separately; absent data is N/A.
 * - No model request is sent here, so the command is safe to re-run while the live harness is
 *   still filling scenarios.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { REPO_ROOT, readJson, writeJson } from "./lib.mjs";
import { resolveExtraUsage } from "./extra-usage.mjs";

export const USAGE_PATH = resolve(REPO_ROOT, "scripts/worker-benchmark-usage.json");

/** Benchmark path order; `restart` is the live harness' name for the interrupt-resume path. */
export const PATH_ORDER = ["direct", "single", "parallel", "dependency", "rework", "interrupt"];

const ALIASES = { restart: "interrupt" };

export const PATH_LABELS = {
  direct: "直接回答",
  single: "单 Worker",
  parallel: "并行 Worker",
  dependency: "依赖放行",
  rework: "上游返工",
  interrupt: "中断恢复",
};

export const TARGET_LABELS = { legacy: "旧版 bf808b79", candidate: "候选版" };

function canonicalName(raw) {
  const name = String(raw ?? "").trim().toLowerCase();
  return ALIASES[name] ?? name;
}

function numberOrNull(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function turnsOf(model) {
  if (Array.isArray(model?.turns)) return model.turns.length;
  return numberOrNull(model?.turns) ?? numberOrNull(model?.requests);
}

/** Native main-model usage for one scenario, or null when the harness did not report it. */
export function mainUsage(scenario) {
  const usage = scenario?.model?.usage;
  if (!usage || typeof usage.input !== "number") return null;
  return {
    input: usage.input,
    cached: numberOrNull(usage.cached),
    output: numberOrNull(usage.output),
    total: numberOrNull(usage.total),
    cacheWrite: numberOrNull(usage.cacheWrite),
    reasoning: numberOrNull(usage.reasoning),
    turns: turnsOf(scenario.model),
    requests: numberOrNull(scenario.model?.requests),
  };
}

/**
 * Submodel usage is optional. The live harness lists the submodel replay of the real dispatch
 * prompt separately; accept that object when present and return null otherwise.
 */
export function workerUsage(scenario) {
  const usage = scenario?.workers?.usage ?? scenario?.workerUsage ?? scenario?.submodel?.usage;
  if (!usage || typeof usage.input !== "number") return null;
  return {
    input: usage.input,
    cached: numberOrNull(usage.cached),
    output: numberOrNull(usage.output),
    total: numberOrNull(usage.total),
  };
}

/** Explicit per-scenario fingerprint written by the live harness, when present. */
export function scenarioFingerprint(scenario) {
  return scenario?.scenarioFingerprint ?? scenario?.evidence?.scenarioFingerprint ?? null;
}

/**
 * Child-engine identity for pairing. The direct path never spawns a child, so its engine is
 * irrelevant; every other path must expose the same real engine on both sides.
 */
export function childEngine(scenario) {
  const workers = scenario?.workers;
  if (!workers) {
    const engine = scenario?.children?.engine;
    if (!engine) return "unknown";
    return /fixture|fake/i.test(String(engine)) ? "fixture" : /codex|native|worker/i.test(String(engine)) ? "native" : String(engine);
  }
  const runs = Array.isArray(workers.runs) ? workers.runs : [];
  const sources = new Set(runs.map((run) => run?.usageSource).filter(Boolean));
  if (sources.has("fixture") || workers.fixture === true) return "fixture";
  if (runs.some((run) => run?.native === true) || workers.usageSource === "worker-run-usage") return "native";
  return workers.usageSource ? String(workers.usageSource) : "unknown";
}

/**
 * Child usage for one sample, with completeness. Native child totals are only usable when the
 * harness reported a usage object, every run says `usageScope: "run"` and no run is missing.
 */
export function childInfo(scenario, name) {
  if (name === "direct") {
    return { needed: false, engine: "none", native: false, complete: false, partial: false,
      status: "无需子会话", usage: null, runs: 0, missingRuns: 0, partialRuns: 0 };
  }
  const group = scenario?.workers ?? scenario?.children ?? null;
  const runs = Array.isArray(group?.runs) ? group.runs : [];
  const usage = group?.usage && typeof group.usage.input === "number"
    ? {
        input: group.usage.input,
        cached: numberOrNull(group.usage.cached),
        cacheWrite: numberOrNull(group.usage.cacheWrite),
        output: numberOrNull(group.usage.output),
        total: numberOrNull(group.usage.total),
      }
    : null;
  const engine = childEngine(scenario);
  const native = engine === "native";
  const absent = !group || scenario?.ok === false;
  const missingRuns = numberOrNull(group?.missingRuns) ?? runs.filter((run) => run?.usageMissing === true).length;
  const partialRuns = runs.filter((run) => run?.usagePartial === true || run?.usageScope === "session").length;
  const partial = Boolean(group?.partial ?? group?.partialUsage) || partialRuns > 0 || missingRuns > 0;
  const complete = native && Boolean(usage) && !partial;
  const observed = usage ?? (group?.partialUsage && typeof group.partialUsage.input === "number"
    ? {
        input: group.partialUsage.input,
        cached: numberOrNull(group.partialUsage.cached),
        cacheWrite: numberOrNull(group.partialUsage.cacheWrite),
        output: numberOrNull(group.partialUsage.output),
        total: numberOrNull(group.partialUsage.total),
      }
    : null);
  const observedScope = runs.some((run) => run?.usageScope === "session")
    ? "session"
    : runs.some((run) => run?.usage && typeof run.usage.input === "number")
      ? "run"
      : null;
  let status;
  if (absent && !observed) status = "缺失（样本未通过或无子数据）";
  else if (engine === "fixture") status = "fixture（不进入原生合计）";
  else if (!native) status = `非原生（${engine}）`;
  else if (partial) status = `部分（缺失 ${missingRuns} run${partialRuns ? `，session 级 ${partialRuns} run` : ""}）`;
  else if (!usage) status = "缺失";
  else status = `完整（${runs.length || numberOrNull(group?.runCount) || "?"} run）`;
  if (scenario?.ok === false) status += "，样本验收未通过";
  return { needed: true, engine, native, complete, partial, status, usage, observed, observedScope,
    runs: runs.length, missingRuns, partialRuns };
}

/** Conditions that must match before two passing samples may be paired. */
export function conditionOf(scenario, name) {
  const model = scenario?.model ?? {};
  return {
    model: model.model ?? null,
    provider: model.provider ?? null,
    effort: model.effort ?? null,
    cli: model.cliVersion ?? null,
    child: name === "direct" ? "none" : childEngine(scenario),
  };
}

export function conditionsMatch(legacyScenario, candidateScenario, name) {
  if (!legacyScenario || !candidateScenario) return false;
  const a = conditionOf(legacyScenario, name);
  const b = conditionOf(candidateScenario, name);
  for (const key of ["model", "provider", "effort", "cli"]) {
    if (a[key] && b[key] && a[key] !== b[key]) return false;
  }
  if (name === "direct") return true;
  // Non-direct paths: both sides must show the same real child engine. "unknown" never pairs.
  return a.child !== "unknown" && a.child === b.child;
}

/** Parent usage must come from the native Codex rollout; replay/fixture numbers never pair. */
export function nativeMainSource(scenario) {
  const source = scenario?.usageSource;
  if (!source) return true; // older fixtures do not tag it; the live harness always does
  return /native|rollout|codex/i.test(String(source)) && !/replay|fixture|simulated/i.test(String(source));
}

function view(scenario, name) {
  if (!scenario) return { present: false, ok: false, usage: null, worker: null, child: childInfo(null, name), fingerprint: null, toolCallCount: null, wakeups: null };
  return {
    fingerprint: scenarioFingerprint(scenario),
    child: childInfo(scenario, name),
    present: true,
    ok: scenario.ok === true && mainUsage(scenario) != null,
    nativeSource: nativeMainSource(scenario),
    usageSource: scenario?.usageSource ?? null,
    usage: mainUsage(scenario),
    worker: workerUsage(scenario),
    toolCallCount: numberOrNull(scenario.toolCallCount) ?? (Array.isArray(scenario.toolCalls) ? scenario.toolCalls.length : null),
    wakeups: numberOrNull(scenario.wakeups),
    startedAt: scenario.startedAt ?? null,
    errors: Array.isArray(scenario.errors) ? scenario.errors.slice(0, 2) : [],
    scenario,
  };
}

function indexTarget(target) {
  const scenarios = Array.isArray(target?.scenarios) ? target.scenarios : [];
  const passing = new Map();
  const attempted = new Set();
  const attemptedUsage = new Map();
  const extras = [];
  for (const scenario of scenarios) {
    const name = canonicalName(scenario.name);
    attempted.add(name);
    const entry = view(scenario, name);
    if (entry.ok) {
      if (!passing.has(name)) passing.set(name, []);
      passing.get(name).push(entry);
    } else if (entry.usage) {
      extras.push({
        name,
        ok: false,
        input: entry.usage.input,
        output: entry.usage.output,
        cached: entry.usage.cached,
        total: entry.usage.total,
        startedAt: entry.startedAt,
        errors: entry.errors,
        checks: Array.isArray(entry.scenario?.checks)
          ? entry.scenario.checks.map((check) => ({ id: check.id, ok: check.ok === true, detail: check.detail ?? null }))
          : [],
        finalText: entry.scenario?.finalText ?? null,
        child: childInfo(entry.scenario, name),
        reason: "未通过尝试",
      });
      if (entry.usage) attemptedUsage.set(name, entry.usage);
    }
  }
  return { passing, attempted, attemptedUsage, extras };
}

/** First passing sample on each side under identical conditions, plus a reason when none exists. */
function pickPair(name, legacyTarget, candidateTarget) {
  const legacyList = legacyTarget.passing.get(name) ?? [];
  const candidateList = candidateTarget.passing.get(name) ?? [];
  const matches = [];
  for (const legacy of legacyList) {
    for (const candidate of candidateList) {
      if (!conditionsMatch(legacy.scenario, candidate.scenario, name)) continue;
      if (name !== "direct" && childEngine(legacy.scenario) !== "native") continue;
      const fa = legacy.fingerprint;
      const fb = candidate.fingerprint;
      if (fa && fb && fa !== fb) continue;
      matches.push({ legacy, candidate, strong: Boolean(fa && fb) });
    }
  }
  if (matches.length) {
    const chosen = matches.find((match) => match.strong) ?? matches[0];
    if (!chosen.legacy.nativeSource || !chosen.candidate.nativeSource) {
      return {
        legacy: chosen.legacy,
        candidate: chosen.candidate,
        reason: `主模型用量来源不是原生（${chosen.legacy.usageSource ?? "?"} / ${chosen.candidate.usageSource ?? "?"}）`,
      };
    }
    return { legacy: chosen.legacy, candidate: chosen.candidate, reason: null };
  }
  if (!legacyList.length && !candidateList.length) {
    const attempted = legacyTarget.attempted.has(name) || candidateTarget.attempted.has(name);
    return { legacy: null, candidate: null, reason: attempted ? "存在未通过尝试，无可用原生用量" : "两侧均无数据" };
  }
  if (!legacyList.length) {
    return {
      legacy: null,
      candidate: candidateList[0],
      reason: legacyTarget.attempted.has(name)
        ? (legacyTarget.attemptedUsage?.get(name) ? "旧版有用量，验收未通过" : "旧版未通过（无可用的原生用量）")
        : "旧版缺失",
    };
  }
  if (!candidateList.length) {
    return {
      legacy: legacyList[0],
      candidate: null,
      reason: candidateTarget.attempted.has(name)
        ? (candidateTarget.attemptedUsage?.get(name) ? "候选有用量，验收未通过" : "候选未通过（无可用的原生用量）")
        : "候选缺失",
    };
  }
  const a = conditionOf(legacyList[0].scenario, name);
  const b = conditionOf(candidateList[0].scenario, name);
  const fpA = legacyList[0].fingerprint;
  const fpB = candidateList[0].fingerprint;
  if (name !== "direct" && a.child === "fixture") {
    return { legacy: null, candidate: null, reason: "子引擎为 fixture，不进入原生对照与合计" };
  }
  if (fpA && fpB && fpA !== fpB) {
    return { legacy: null, candidate: null, reason: `题面指纹不同（${fpA} / ${fpB}），不配对` };
  }
  return {
    legacy: null,
    candidate: null,
    reason: `条件不一致（模型 ${a.model ?? "?"}/${b.model ?? "?"}，provider ${a.provider ?? "?"}/${b.provider ?? "?"}，effort ${a.effort ?? "?"}/${b.effort ?? "?"}，CLI ${a.cli ?? "?"}/${b.cli ?? "?"}，子引擎 ${a.child}/${b.child}）`,
  };
}

/** How well the pairing is evidenced: explicit equal fingerprints vs. historical records. */
export function evidenceLevel(legacyFp, candidateFp, name) {
  if (legacyFp && candidateFp) return "两侧显式指纹一致";
  if (name === "direct") return "direct 记录未写每场景指纹，按场景名、同一任务集与同配置核对（证据级别 B）";
  if (!legacyFp && candidateFp) {
    return "旧通过记录早于每场景指纹，仅按场景名、留存题面与同配置核对（证据级别 B）";
  }
  if (legacyFp && !candidateFp) return "候选记录无每场景指纹，仅按场景名与同配置核对（证据级别 B）";
  return "两侧均无每场景指纹，仅按场景名与同配置核对（证据级别 B）";
}

const fmtPlain = (value) => (value == null ? "N/A" : new Intl.NumberFormat("en-US").format(value));
const signedPlain = (value) => (value == null ? "N/A" : `${value > 0 ? "+" : ""}${fmtPlain(value)}`);
const pctPlain = (value) => (value == null ? "N/A" : `${value > 0 ? "+" : ""}${value.toFixed(1)}%`);

/** One human-readable change note per path; never turns missing data into a number. */
export function explainRow(row, extraRows = []) {
  const parts = [];
  const failed = extraRows.filter((extra) => !extra.ok);
  const unpairedPasses = extraRows.filter((extra) => extra.ok);
  if (row.pairOk) {
    parts.push(
      `父会话 input ${fmtPlain(row.legacy.usage.input)} → ${fmtPlain(row.candidate.usage.input)}` +
        `（${signedPlain(row.deltaInput)}，${pctPlain(row.deltaPct)}${row.deltaInput > 0 ? "，父会话退步" : ""}），` +
        `输出 ${fmtPlain(row.legacy.usage.output)} → ${fmtPlain(row.candidate.usage.output)}；` +
        `父用量（input+output）${signedPlain(row.deltaParent)}（${pctPlain(row.parentPct)}）。`,
    );
    if (row.name === "direct") {
      parts.push("该路径不产生子会话。");
    } else if (row.child.completeBoth) {
      const a = row.child.legacy.usage;
      const b = row.child.candidate.usage;
      parts.push(
        `子会话 input ${fmtPlain(a.input)} → ${fmtPlain(b.input)}（${signedPlain(b.input - a.input)}），out ${fmtPlain(a.output)} → ${fmtPlain(b.output)}；` +
          `父子完整合计 ${fmtPlain(row.combined.legacy)} → ${fmtPlain(row.combined.candidate)}（${signedPlain(row.combined.delta)}，${pctPlain(row.combined.pct)}），仅此条计入。`,
      );
    } else {
      const a = row.child.legacy.usage ? fmtPlain(row.child.legacy.usage.input) : "N/A";
      const b = row.child.candidate.usage ? fmtPlain(row.child.candidate.usage.input) : "N/A";
      parts.push(
        `子用量：旧 ${row.child.legacy.status}（input ${a}），候选 ${row.child.candidate.status}（input ${b}）；` +
          "子数据不完整，父与子不合计。",
      );
    }
    if (row.name === "rework") parts.push("旧版返工通过样本仅有同 run 通知摘要可追溯（无每场景指纹），不据此补写同条件。");
    if (!row.evidenceLevel.startsWith("两侧显式指纹")) parts.push(row.evidenceLevel + "。");
  } else {
    const src = row.reason ?? "无可用配对";
    parts.push(`未配对：${src}。`);
    if (row.name === "rework" && row.legacy?.usage) {
      const candidateFailures = failed.filter((extra) => extra.target === "candidate");
      const fail = candidateFailures[0] ?? null;
      const detail = (id) => fail?.checks?.find((check) => check.id === id)?.detail ?? "未记录";
      const child = fail?.child?.observed;
      parts.push(
        `旧版通过样本父 input ${fmtPlain(row.legacy.usage.input)}，但仅有同 run 通知摘要可追溯（无每场景指纹）；` +
          `候选 ${candidateFailures.length} 次未通过但有用量：父 ${fmtPlain(fail?.input)} input / ${fmtPlain(fail?.output)} output` +
          (child ? `，子 ${fmtPlain(child.input)} / ${fmtPlain(child.output)}（cached ${fmtPlain(child.cached)}）` : "") +
          "。验收原因（原始 checks/finalText）：同一 task v2（" + detail("same-task-reworked") + "），" +
          `两次完成并已签收（${detail("acked")}），4096/4=1024 正确（${detail("rework-changed-requirement")}），` +
          `但换算字段位于正文代码块、不在规定位置，workerId 已变更，父会话拒收并留在 review；finalText=${fail?.finalText ?? "无"}。` +
          "失败照旧不配对、不补跑，因此不计算前后变化。",
      );
    } else if (row.legacy?.usage) parts.push(`旧版父 input ${fmtPlain(row.legacy.usage.input)}，候选 ${row.candidate?.usage ? fmtPlain(row.candidate.usage.input) : "N/A"}；不做百分比。`);
    else if (row.candidate?.usage) parts.push(`候选父 input ${fmtPlain(row.candidate.usage.input)}，旧版 N/A；不做百分比。`);
    else parts.push("两侧均无可用原生父用量。");
  }
  if (failed.length) {
    const input = failed.every((extra) => extra.input != null) ? failed.reduce((sum, extra) => sum + extra.input, 0) : null;
    const byTarget = ["legacy", "candidate"]
      .map((target) => {
        const rows = failed.filter((extra) => extra.target === target);
        if (!rows.length) return null;
        const sum = rows.every((extra) => extra.input != null) ? rows.reduce((total, extra) => total + extra.input, 0) : null;
        return `${target} ${rows.length} 次/input ${fmtPlain(sum)}`;
      })
      .filter(Boolean)
      .join("，");
    parts.push(`另有 ${failed.length} 次未通过尝试（${byTarget}；合计 input ${fmtPlain(input)}）单列为额外成本。`);
  }
  if (unpairedPasses.length) parts.push(`${unpairedPasses.length} 次通过样本未配对，单列。`);
  return parts.join("");
}

/**
 * Build the paired comparison. Pure data in / data out so tests can drive it with fixtures.
 * `usage` is the parsed behaviour-test JSON.
 */
export function buildComparison(usage, options = {}) {
  const targets = {
    legacy: indexTarget(usage?.targets?.legacy),
    candidate: indexTarget(usage?.targets?.candidate),
  };
  const rows = PATH_ORDER.map((name) => {
    const { legacy, candidate, reason } = pickPair(name, targets.legacy, targets.candidate);
    const pairOk = Boolean(legacy?.ok && candidate?.ok && !reason);
    const legacyTotal = pairOk ? legacy.usage.input + (legacy.usage.output ?? 0) : null;
    const candidateTotal = pairOk ? candidate.usage.input + (candidate.usage.output ?? 0) : null;
    const deltaInput = pairOk ? candidate.usage.input - legacy.usage.input : null;
    const childBoth = Boolean(pairOk && name !== "direct" && legacy.child.complete && candidate.child.complete);
    const combined = childBoth
      ? {
          legacy: legacyTotal + legacy.child.usage.input + (legacy.child.usage.output ?? 0),
          candidate: candidateTotal + candidate.child.usage.input + (candidate.child.usage.output ?? 0),
        }
      : null;
    if (combined) {
      combined.delta = combined.candidate - combined.legacy;
      combined.pct = combined.legacy > 0 ? (combined.delta / combined.legacy) * 100 : null;
    }
    return {
      name,
      label: PATH_LABELS[name],
      legacy,
      candidate,
      pairOk,
      legacyTotal,
      candidateTotal,
      deltaInput,
      deltaPct: pairOk && legacy.usage.input > 0 ? (deltaInput / legacy.usage.input) * 100 : null,
      deltaParent: pairOk ? candidateTotal - legacyTotal : null,
      parentPct: pairOk && legacyTotal > 0 ? ((candidateTotal - legacyTotal) / legacyTotal) * 100 : null,
      conditions: { legacy: conditionOf(legacy?.scenario, name), candidate: conditionOf(candidate?.scenario, name) },
      child: {
        legacy: legacy?.child ?? childInfo(null, name),
        candidate: candidate?.child ?? childInfo(null, name),
        completeBoth: childBoth,
      },
      combined,
      fingerprints: { legacy: legacy?.fingerprint ?? null, candidate: candidate?.fingerprint ?? null },
      evidenceLevel: evidenceLevel(legacy?.fingerprint ?? null, candidate?.fingerprint ?? null, name),
      reason,
    };
  });

  // An unpaired row still shows the child usage its failed attempt actually reported.
  for (const row of rows) {
    if (row.pairOk) continue;
    for (const target of ["legacy", "candidate"]) {
      if (row[target]) continue;
      const failed = targets[target].extras.filter((extra) => !extra.ok && extra.name === row.name && extra.child?.observed);
      if (failed.length) row.child[target] = failed[failed.length - 1].child;
    }
  }

  // Every passing attempt that is not the paired one is an extra attempt (retry or other condition).
  for (const target of ["legacy", "candidate"]) {
    for (const [name, list] of targets[target].passing) {
      const chosen = rows.find((row) => row.name === name)?.[target] ?? null;
      for (const entry of list) {
        if (entry === chosen) continue;
        const pairedCondition = chosen && conditionsMatch(entry.scenario, chosen.scenario, name);
        targets[target].extras.push({
          name,
          ok: true,
          input: entry.usage.input,
          output: entry.usage.output,
          cached: entry.usage.cached,
          total: entry.usage.total,
          startedAt: entry.startedAt,
          errors: entry.errors,
          reason: !chosen ? "未配对的通过尝试（对侧缺失或未通过）" : pairedCondition ? "重复通过尝试" : "条件不同的通过尝试",
        });
      }
    }
  }

  const pairs = rows.filter((row) => row.pairOk);
  const sum = (pick) => (pairs.length ? pairs.reduce((total, row) => total + pick(row), 0) : null);
  const side = (which) => ({
    input: sum((row) => row[which].usage.input),
    cached: pairs.every((row) => row[which].usage.cached != null) ? sum((row) => row[which].usage.cached) : null,
    output: pairs.every((row) => row[which].usage.output != null) ? sum((row) => row[which].usage.output) : null,
    total: pairs.every((row) => row[which].usage.total != null) ? sum((row) => row[which].usage.total) : null,
    turns: sum((row) => row[which].usage.turns),
    wakeups: pairs.every((row) => row[which].wakeups != null) ? sum((row) => row[which].wakeups) : null,
    toolCalls: pairs.every((row) => row[which].toolCallCount != null) ? sum((row) => row[which].toolCallCount) : null,
  });

  const totals = pairs.length
    ? {
        pairs: pairs.length,
        legacy: side("legacy"),
        candidate: side("candidate"),
        deltaInput: sum((row) => row.candidate.usage.input) - sum((row) => row.legacy.usage.input),
        deltaParent: sum((row) => row.candidateTotal) - sum((row) => row.legacyTotal),
      }
    : null;
  if (totals) {
    const legacyInput = totals.legacy.input;
    totals.deltaPct = legacyInput > 0 ? (totals.deltaInput / legacyInput) * 100 : null;
    const legacyParent = totals.legacy.input + (totals.legacy.output ?? 0);
    totals.parentPct = legacyParent > 0 ? (totals.deltaParent / legacyParent) * 100 : null;
    totals.nativeDelta = totals.legacy.total != null && totals.candidate.total != null
      ? totals.candidate.total - totals.legacy.total
      : null;
  }

  const workersPaired = pairs.filter((row) => row.legacy.worker && row.candidate.worker);
  const workerTotals = workersPaired.length
    ? {
        pairs: workersPaired.length,
        legacy: {
          input: workersPaired.reduce((s, r) => s + r.legacy.worker.input, 0),
          output: workersPaired.every((r) => r.legacy.worker.output != null)
            ? workersPaired.reduce((s, r) => s + r.legacy.worker.output, 0)
            : null,
        },
        candidate: {
          input: workersPaired.reduce((s, r) => s + r.candidate.worker.input, 0),
          output: workersPaired.every((r) => r.candidate.worker.output != null)
            ? workersPaired.reduce((s, r) => s + r.candidate.worker.output, 0)
            : null,
        },
      }
    : null;
  if (workerTotals) {
    workerTotals.deltaInput = workerTotals.candidate.input - workerTotals.legacy.input;
    workerTotals.deltaPct = workerTotals.legacy.input > 0 ? (workerTotals.deltaInput / workerTotals.legacy.input) * 100 : null;
  }

  const childPairs = rows.filter((row) => row.pairOk && row.child.completeBoth);
  const childTotals = childPairs.length
    ? {
        pairs: childPairs.length,
        legacy: {
          input: childPairs.reduce((sum, row) => sum + row.child.legacy.usage.input, 0),
          cached: childPairs.every((row) => row.child.legacy.usage.cached != null)
            ? childPairs.reduce((sum, row) => sum + row.child.legacy.usage.cached, 0) : null,
          output: childPairs.every((row) => row.child.legacy.usage.output != null)
            ? childPairs.reduce((sum, row) => sum + row.child.legacy.usage.output, 0) : null,
        },
        candidate: {
          input: childPairs.reduce((sum, row) => sum + row.child.candidate.usage.input, 0),
          cached: childPairs.every((row) => row.child.candidate.usage.cached != null)
            ? childPairs.reduce((sum, row) => sum + row.child.candidate.usage.cached, 0) : null,
          output: childPairs.every((row) => row.child.candidate.usage.output != null)
            ? childPairs.reduce((sum, row) => sum + row.child.candidate.usage.output, 0) : null,
        },
      }
    : null;
  if (childTotals) {
    childTotals.deltaInput = childTotals.candidate.input - childTotals.legacy.input;
    childTotals.deltaPct = childTotals.legacy.input > 0 ? (childTotals.deltaInput / childTotals.legacy.input) * 100 : null;
  }
  const combinedPairs = rows.filter((row) => row.combined);
  const combinedTotals = combinedPairs.length
    ? {
        pairs: combinedPairs.length,
        paths: combinedPairs.map((row) => row.name),
        legacy: combinedPairs.reduce((sum, row) => sum + row.combined.legacy, 0),
        candidate: combinedPairs.reduce((sum, row) => sum + row.combined.candidate, 0),
      }
    : null;
  if (combinedTotals) {
    combinedTotals.delta = combinedTotals.candidate - combinedTotals.legacy;
    combinedTotals.pct = combinedTotals.legacy > 0 ? (combinedTotals.delta / combinedTotals.legacy) * 100 : null;
  }

  const extras = ["legacy", "candidate"].flatMap((target) =>
    targets[target].extras.map((extra) => ({ target, ...extra })),
  );
  const extraTotals = extras.length
    ? {
        attempts: extras.length,
        input: extras.every((e) => e.input != null) ? extras.reduce((s, e) => s + e.input, 0) : null,
        output: extras.every((e) => e.output != null) ? extras.reduce((s, e) => s + (e.output ?? 0), 0) : null,
      }
    : null;

  for (const row of rows) {
    row.explanation = explainRow(row, extras.filter((extra) => extra.name === row.name));
  }

  const extraUsage = options.extraUsage ?? resolveExtraUsage(options.extraUsageOptions);

  return {
    source: {
      path: options.sourcePath ?? "scripts/worker-benchmark-usage.json",
      schema: usage?.schema ?? null,
      generatedAt: usage?.generatedAt ?? null,
      harness: usage?.harness ?? null,
      limitations: Array.isArray(usage?.limitations) ? usage.limitations : [],
      priorFakeChildSamples: usage?.priorFakeChildSamples
        ? {
            note: usage.priorFakeChildSamples.note ?? null,
            legacy: Array.isArray(usage.priorFakeChildSamples.legacy) ? usage.priorFakeChildSamples.legacy.length : 0,
            candidate: Array.isArray(usage.priorFakeChildSamples.candidate) ? usage.priorFakeChildSamples.candidate.length : 0,
          }
        : null,
    },
    rows,
    totals,
    childTotals,
    combinedTotals,
    workerTotals,
    extras,
    extraTotals,
    extraUsage: extraUsage
      ? {
          note: extraUsage.note,
          aggregate: extraUsage.aggregate,
          byTarget: extraUsage.byTarget,
          files: extraUsage.files,
          duplicates: extraUsage.duplicates.length,
          skipped: extraUsage.files.skipped,
        }
      : null,
    complete: pairs.length === PATH_ORDER.length,
    comparedAt: new Date().toISOString(),
    note: pairs.length
      ? null
      : "暂无“两侧都存在、都通过且条件一致”的配对场景：上表全部为 N/A，百分比不做计算。",
  };
}

export function loadUsage(path = USAGE_PATH) {
  if (!existsSync(path)) {
    return { usage: null, error: `未找到 ${path}` };
  }
  try {
    return { usage: readJson(path), error: null };
  } catch (error) {
    return { usage: null, error: `无法解析 ${path}: ${error.message}` };
  }
}

export function compareAndWrite(options = {}) {
  const source = options.usagePath ?? USAGE_PATH;
  const { usage, error } = loadUsage(source);
  if (error) throw new Error(error);
  const comparison = buildComparison(usage, {
    sourcePath: options.linkPath ?? "scripts/worker-benchmark-usage.json",
    extraUsageOptions: options.extraUsageOptions,
  });
  comparison.source.sha256 = createHash("sha256").update(readFileSync(source)).digest("hex");
  const out = writeJson(resolve(REPO_ROOT, "scripts/worker-token-benchmark/results/comparison.json"), comparison);
  return { comparison, out };
}

export function staticTotals(results) {
  const rows = Array.isArray(results) ? results : (results?.paths ?? []);
  if (!rows.length) return null;
  const field = (key) => rows.reduce((sum, row) => sum + (row[key] ?? 0), 0);
  return {
    input: rows.reduce((sum, row) => sum + (row.input?.total ?? 0), 0),
    output: rows.reduce((sum, row) => sum + (row.output?.total ?? 0), 0),
    workerInput: rows.reduce((sum, row) => sum + (row.workerUsage?.input ?? 0), 0),
    workerOutput: rows.reduce((sum, row) => sum + (row.workerUsage?.output ?? 0), 0),
    calls: field("mainCalls"),
    wakeups: field("wakeups"),
    toolCalls: field("toolCalls"),
  };
}

/** Sum one breakdown component (entryPointer, skill, toolDefinitions, ...) over the six paths. */
export function componentTotal(results, component) {
  const rows = Array.isArray(results) ? results : (results?.paths ?? []);
  if (!rows.length) return null;
  return rows.reduce((sum, row) => sum + (row.input?.breakdown?.[component] ?? 0), 0);
}
