/**
 * Extract the Worker MCP tool surface by actually running the MCP server from a given tree and
 * calling tools/list, so the frozen surface comes from the code under test instead of a
 * hand-written list. The tree must be a real checkout/export (a `git archive` of the revision),
 * never the working tree when freezing an older revision.
 *
 * Usage (tsx):
 *   tsx src/extract-tools.ts --root <dir> --out <file> [--rev <rev>] [--expect-count N] \
 *     [--forbid-prefix worker_task_] [--label base|current]
 */
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

function arg(name: string, fallback?: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i === -1 ? fallback : process.argv[i + 1];
}

const root = resolve(arg("root", ".")!);
const out = resolve(arg("out", "fixtures/tool-surface-current.json")!);
const rev = arg("rev", "");
const label = arg("label", rev || "current")!;
const expectCount = arg("expect-count") ? Number(arg("expect-count")) : null;
const forbidPrefix = arg("forbid-prefix", "")!;

// Both files define the listed surface: mcp.ts registers the session tools and imports the task
// tools from tasks.ts, so the provenance must cover both rather than mcp.ts alone.
const SOURCE_PATHS = ["plugins/worker/server/mcp.ts", "plugins/worker/server/tasks.ts"];
const mcpPath = resolve(root, SOURCE_PATHS[0]);
const mcpSource = readFileSync(mcpPath);
const mcpSha = createHash("sha256").update(mcpSource).digest("hex");
const sources = SOURCE_PATHS.flatMap((rel) => {
  try {
    const buf = readFileSync(resolve(root, rel));
    return [{ path: rel, sha256: createHash("sha256").update(buf).digest("hex"), bytes: buf.length }];
  } catch {
    return [];
  }
});

const mod = await import(pathToFileURL(mcpPath).href);
const service = {} as never;
const { server } = (mod as { createWorkerMcpServer: Function }).createWorkerMcpServer(
  service,
  "owner-benchmark",
  { hostYield: "ready" },
);

const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
const client = new Client({ name: "worker-token-benchmark", version: "0.0.0" });
await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
const { tools } = await client.listTools();
await client.close();
await server.close();

const names = tools.map((t) => t.name).sort();
const violations: string[] = [];
if (expectCount !== null && tools.length !== expectCount) {
  violations.push(`expected ${expectCount} tools, got ${tools.length}: ${names.join(",")}`);
}
if (forbidPrefix) {
  const bad = names.filter((n) => n.startsWith(forbidPrefix));
  if (bad.length) violations.push(`forbidden prefix ${forbidPrefix}: ${bad.join(",")}`);
}

let gitTracked: { path: string; sha256: string; bytes: number }[] = [];
if (rev) {
  for (const rel of ["plugins/worker/server/mcp.ts", "plugins/worker/server/tasks.ts"]) {
    try {
      const buf = execFileSync("git", ["show", `${rev}:${rel}`], {
        maxBuffer: 64 * 1024 * 1024,
        stdio: ["ignore", "pipe", "ignore"],
      });
      gitTracked.push({
        path: rel,
        sha256: createHash("sha256").update(buf).digest("hex"),
        bytes: buf.length,
      });
    } catch {
      gitTracked.push({ path: rel, sha256: "", bytes: -1 }); // absent at that revision
    }
  }
}

writeFileSync(
  out,
  `${JSON.stringify(
    {
      schemaVersion: 1,
      label,
      rev: rev || null,
      extractedAt: new Date().toISOString(),
      source: { path: "plugins/worker/server/mcp.ts", sha256: mcpSha, bytes: mcpSource.length },
      sources,
      gitTracked,
      toolCount: tools.length,
      toolNames: names,
      fingerprint: createHash("sha256").update(JSON.stringify(tools)).digest("hex"),
      tools,
      violations,
    },
    null,
    2,
  )}\n`,
);

if (violations.length) {
  console.error(`✗ ${label}: ${violations.join("; ")}`);
  process.exitCode = 1;
} else {
  console.log(`✓ ${label}: ${tools.length} tools (${names.join(", ")})`);
}
