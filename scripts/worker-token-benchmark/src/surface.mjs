/**
 * Tool-surface identity and calibration freshness.
 *
 * A native tool cost (and any prefix built on it) is only usable while the calibrated surface is
 * byte-identical to the surface being reported. Comparing the tool count alone is not enough: the
 * 16-tool Chinese candidate and the 16-tool English production surface differ in descriptions and
 * schemas while sharing a count, so a same-count/different-fingerprint pair must read as 未测.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

export function fingerprintTools(tools) {
  return createHash("sha256").update(JSON.stringify(tools)).digest("hex");
}

function fixtureSurface(fixture) {
  if (!fixture) return null;
  return {
    label: fixture.label ?? null,
    toolCount: fixture.toolCount ?? fixture.tools?.length ?? null,
    fingerprint: fixture.fingerprint ?? (Array.isArray(fixture.tools) ? fingerprintTools(fixture.tools) : null),
    toolNames: fixture.toolNames ?? null,
    sources: fixture.sources ?? (fixture.source ? [fixture.source] : []),
  };
}

/**
 * Compare the reported current surface against the surface a real calibration measured.
 * `calibration.toolSurfaces.current` is the only record that may supply native tool tokens.
 */
export function evaluateSurfaceCalibration({ fixture, calibration, calibratedFixture = null } = {}) {
  const current = fixtureSurface(fixture);
  const calibrated = calibration?.toolSurfaces?.current ?? null;
  const historical = calibratedFixture ? fixtureSurface(calibratedFixture) : null;

  if (!current) {
    return { status: "invalid", reason: "missing-current-surface", nativeToolTokens: null, current, calibrated, historical };
  }
  if (!calibrated) {
    return { status: "uncalibrated", reason: "missing-calibration", nativeToolTokens: null, current, calibrated, historical };
  }
  if (calibrated.fingerprint === current.fingerprint) {
    return {
      status: "calibrated",
      reason: null,
      nativeToolTokens: calibrated.nativeToolTokens ?? null,
      current,
      calibrated,
      historical,
    };
  }
  const reason =
    calibrated.count === current.toolCount ? "same-count-schema-changed" : "tool-count-changed";
  return { status: "uncalibrated", reason, nativeToolTokens: null, current, calibrated, historical };
}

/** Verify the fixture's recorded source hashes against the files they claim to describe. */
export function sourceProblems(fixture, root) {
  const problems = [];
  if (!fixture) return ["missing fixture"];
  const recomputed = Array.isArray(fixture.tools) ? fingerprintTools(fixture.tools) : null;
  if (recomputed && fixture.fingerprint && recomputed !== fixture.fingerprint) {
    problems.push(`tools fingerprint ${recomputed.slice(0, 12)} != recorded ${fixture.fingerprint.slice(0, 12)}`);
  }
  const names = (fixture.tools ?? []).map((tool) => tool.name);
  if (new Set(names).size !== names.length) problems.push("duplicate tool names");
  if (Array.isArray(fixture.toolNames) && JSON.stringify([...names].sort()) !== JSON.stringify(fixture.toolNames)) {
    problems.push("toolNames does not match tools[]");
  }
  const sources = fixture.sources ?? (fixture.source ? [fixture.source] : []);
  if (!sources.length) problems.push("no source files recorded");
  if (root) {
    for (const source of sources) {
      const path = resolve(root, source.path);
      if (!existsSync(path)) {
        problems.push(`missing source ${source.path}`);
        continue;
      }
      const buf = readFileSync(path);
      const sha = createHash("sha256").update(buf).digest("hex");
      if (sha !== source.sha256) problems.push(`${source.path} sha256 ${sha.slice(0, 12)} != recorded ${String(source.sha256).slice(0, 12)}`);
      if (buf.length !== source.bytes) problems.push(`${source.path} is ${buf.length} B, recorded ${source.bytes} B`);
    }
  }
  return problems;
}
