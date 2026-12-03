/**
 * Offline ledger of the earlier hand-written direct-HTTP experiments (`/tmp/wb-*.json`).
 *
 * These files are not normal Codex app-server tasks: they were produced by ad-hoc scripts calling
 * `/v1/responses` directly. They are recorded here only so the extra spend is visible and auditable.
 * They are NOT savings evidence, and they are NOT part of the matched pairs in section 1.
 *
 * Dedupe rule: (target, scenario name, startedAt). Identical snapshots written to several files
 * count once; raw request bodies are never copied, only per-attempt usage and the source file hash.
 */
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { BENCH_ROOT, writeJson } from "./lib.mjs";

export const DEFAULT_DIR = "/tmp";
export const FILE_PATTERN = /^wb-.*\.json$/;

/** The old main-file archive is a subset of one snapshot, never the whole experiment history. */
export const PRIOR_ARCHIVE_NOTE =
  "主 JSON 的 priorNonNativeArchive（2 条失败、73,478 input）只是原主文件最后快照的子集，" +
  "不能描述为全部额外实验；本表以 /tmp/wb-*.json 按 (target, name, startedAt) 去重为准。";

const sha = (buf) => createHash("sha256").update(buf).digest("hex");

function attemptsOf(data) {
  const rows = [];
  for (const [target, value] of Object.entries(data.targets ?? {})) {
    for (const scenario of value?.scenarios ?? []) {
      const usage = scenario?.model?.usage;
      if (!usage || typeof usage.input !== "number") continue;
      rows.push({
        target,
        name: String(scenario.name ?? ""),
        ok: scenario.ok === true,
        startedAt: scenario.startedAt ?? null,
        requests: scenario.model?.requests ?? (Array.isArray(scenario.model?.turns) ? scenario.model.turns.length : null),
        usage: {
          input: usage.input,
          cached: typeof usage.cached === "number" ? usage.cached : null,
          output: typeof usage.output === "number" ? usage.output : null,
          total: typeof usage.total === "number" ? usage.total : null,
        },
        error: Array.isArray(scenario.errors) && scenario.errors.length ? String(scenario.errors[0]).slice(0, 160) : null,
      });
    }
  }
  return rows;
}

/**
 * Scan a directory for direct-HTTP experiment snapshots. Returns per-attempt rows (deduped),
 * skipped files with reasons, and aggregates. `dir` is injectable so tests never touch /tmp.
 */
export function scanExtraUsage(options = {}) {
  const dir = options.dir ?? DEFAULT_DIR;
  const pattern = options.pattern ?? FILE_PATTERN;
  const files = existsSync(dir) ? readdirSync(dir).filter((file) => pattern.test(file)).sort() : [];
  const seen = new Map();
  const duplicates = [];
  const skipped = [];
  let rawSamples = 0;

  for (const file of files) {
    const path = resolve(dir, file);
    let buf;
    let data;
    try {
      buf = readFileSync(path);
      data = JSON.parse(buf.toString("utf8"));
    } catch (error) {
      skipped.push({ file, reason: `无法解析：${error.message}` });
      continue;
    }
    if (data.schema !== 1) {
      skipped.push({ file, reason: `schema=${data.schema ?? "缺失"}（不是 schema 1 直连实验）` });
      continue;
    }
    const rows = attemptsOf(data);
    if (!rows.length) {
      skipped.push({ file, reason: "没有 targets.*.scenarios[].model.usage" });
      continue;
    }
    for (const row of rows) {
      rawSamples += 1;
      const key = `${row.target}|${row.name}|${row.startedAt}`;
      if (seen.has(key)) {
        duplicates.push({ key, file, firstFile: seen.get(key).source.file });
        continue;
      }
      seen.set(key, {
        ...row,
        source: { file, sha256: sha(buf), bytes: buf.length, modifiedAt: statSync(path).mtime.toISOString() },
      });
    }
  }

  const attempts = [...seen.values()];
  const sum = (key) => (attempts.length ? attempts.reduce((total, row) => total + (row.usage[key] ?? 0), 0) : null);
  const by = (field) => {
    const map = new Map();
    for (const row of attempts) {
      const key = row[field];
      const current = map.get(key) ?? { key, samples: 0, requests: 0, input: 0, cached: 0, output: 0, failed: 0 };
      current.samples += 1;
      current.requests += row.requests ?? 0;
      current.input += row.usage.input ?? 0;
      current.cached += row.usage.cached ?? 0;
      current.output += row.usage.output ?? 0;
      current.failed += row.ok ? 0 : 1;
      map.set(key, current);
    }
    return [...map.values()].sort((a, b) => a.key.localeCompare(b.key));
  };

  return {
    generatedAt: new Date().toISOString(),
    sourceDir: dir,
    filePattern: String(pattern),
    dedupeRule: "(target, name, startedAt)",
    note: PRIOR_ARCHIVE_NOTE,
    files: { scanned: files.length, used: files.length - skipped.length, skipped },
    rawSamples,
    duplicates,
    aggregate: {
      samples: attempts.length,
      requests: attempts.reduce((total, row) => total + (row.requests ?? 0), 0),
      input: sum("input"),
      cached: sum("cached"),
      output: sum("output"),
      total: sum("total"),
      succeeded: attempts.filter((row) => row.ok).length,
      failed: attempts.filter((row) => !row.ok).length,
    },
    byTarget: by("target"),
    byScenario: by("name"),
    attempts,
  };
}

/** Ledger recorded under results/; the default compare source and the fallback for empty scans. */
export const RECORDED_PATH = resolve(BENCH_ROOT, "results/extra-experiments.json");

export function loadRecordedExtraUsage(path = RECORDED_PATH) {
  if (!existsSync(path)) return null;
  try {
    const data = JSON.parse(readFileSync(path, "utf8"));
    return Array.isArray(data?.attempts) ? data : null;
  } catch {
    return null;
  }
}

/** Same sampled attempts, ignoring scan-time metadata (generatedAt/sourceDir/mtime). */
const sampleIdentity = (row) => `${row.target}|${row.name}|${row.startedAt}`;
const sampleSubstance = ({ usage, ok, requests }) => JSON.stringify({ usage, ok, requests });

function sameSamples(a, b) {
  if (!a || !b) return false;
  if (a.aggregate?.samples !== b.aggregate?.samples) return false;
  const normalize = (ledger) =>
    (ledger.attempts ?? [])
      .map((row) => [sampleIdentity(row), sampleSubstance(row)])
      .sort(([a], [b]) => a.localeCompare(b));
  return JSON.stringify(normalize(a)) === JSON.stringify(normalize(b));
}

/** Recorded attempts the scan would drop or alter, matched by (target, name, startedAt) identity. */
function lostSamples(recorded, live) {
  const byIdentity = new Map((live.attempts ?? []).map((row) => [sampleIdentity(row), row]));
  return (recorded?.attempts ?? []).filter((row) => {
    const match = byIdentity.get(sampleIdentity(row));
    return !match || sampleSubstance(match) !== sampleSubstance(row);
  });
}

/**
 * Default (compare/report) reads the recorded ledger so repeated runs stay byte-stable; a live
 * scan only happens when the caller names a directory or passes `live: true`. A live scan with no
 * usable samples still falls back to the recorded ledger.
 */
export function resolveExtraUsage(options = {}) {
  const wantsLive = options.live === true || options.dir !== undefined;
  const live = wantsLive ? scanExtraUsage(options) : null;
  if (live && live.aggregate.samples > 0) return live;
  const recorded = loadRecordedExtraUsage(options.recordedPath);
  if (!recorded) return live ?? scanExtraUsage(options);
  return {
    ...recorded,
    note: `${recorded.note ?? ""}（${wantsLive ? "/tmp 无可用快照，" : "默认"}沿用已记录台账 results/extra-experiments.json）`.trim(),
    recordedFallback: true,
  };
}

/**
 * Refresh the extra-experiment ledger without ever destroying recorded history by accident.
 *
 * - no usable samples: keep the recorded ledger bytes untouched (never write an empty/zero ledger);
 * - identical samples: report unchanged instead of rewriting;
 * - the scan missing or altering any recorded sample: refuse to overwrite the existing archive;
 *   pass a different `out` (CLI `--out`) to keep a new experiment separately.
 */
export function writeExtraUsage(options = {}) {
  const out = resolve(options.out ?? RECORDED_PATH);
  const recordedPath = options.recordedPath ?? RECORDED_PATH;
  const recorded = loadRecordedExtraUsage(recordedPath);
  const recordedCount = recorded?.aggregate?.samples ?? 0;
  const live = scanExtraUsage(options);
  const scannedCount = live.aggregate.samples;

  if (!scannedCount) {
    if (recordedCount > 0) {
      return {
        ledger: recorded,
        scan: live,
        out: recordedPath,
        status: "kept-recorded",
        written: false,
        reason: `扫描到 0 个有效样本，保留已记录 ${recordedCount} 条原始台账，未写入 0`,
      };
    }
    return { ledger: live, out, status: "no-samples", written: false, reason: "扫描到 0 个有效样本且没有已记录台账，未写入空账本" };
  }
  if (out === recordedPath && sameSamples(recorded, live)) {
    return { ledger: recorded, out: recordedPath, status: "unchanged", written: false, reason: `现有台账已与扫描一致（${scannedCount} 条），未更新` };
  }
  const lost = out === recordedPath ? lostSamples(recorded, live) : [];
  if (lost.length) {
    return {
      ledger: recorded,
      scan: live,
      out: recordedPath,
      status: "refused-history",
      written: false,
      reason:
        `扫描缺少或改动了已记录样本 ${lost.length}/${recordedCount} 条（如 ${sampleIdentity(lost[0])}），` +
        "拒绝覆盖既有存档；如需另存请用 --out 指定输出路径",
    };
  }
  writeJson(out, live);
  return { ledger: live, out, status: "written", written: true };
}
