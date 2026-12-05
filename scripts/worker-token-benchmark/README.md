# Worker token benchmark

Reproducible baseline for the approved Worker main-session token plan. The report is
[`docs/worker-token-benchmark.md`](../../docs/worker-token-benchmark.md); this directory holds the
fixtures, the accounting code, and the real-call evidence.

## Three layers, never mixed

| Layer | Source | Answers | Status |
| --- | --- | --- | --- |
| A 分词估算 | frozen texts + target tokenizer | content mass and per-item split for one fixed trace | complete |
| B 输入重放 | local gateway `usage.input_tokens` | native per-request input, cached subset, framing residual | 21/21 historical requests (2026-12-02); not re-run this round |
| C 真实整项 | live run JSON (`scripts/worker-benchmark-usage.json`) | end-to-end totals, real outputs and wakeups | `compare` renders it as 变化% (negative = fewer tokens); N/A until both sides pass under the same conditions |

Missing samples are `null`/缺失, never `0`. Cross-layer numbers are reported as differences, not
merged percentages. Changes use parent `input + output` (and native `total` when both sides report
it), never input alone; cached is a subset of input and is added only once. A sample only pairs when
both sides passed with the same model/provider/effort/CLI and, for paths that spawn children, the
same real native child engine — fixture children, fixture/fixture included, never enter native
totals. Explicit scenario fingerprints must be equal when both sides have them; legacy pass records
predate per-scenario fingerprints, so those pairs are labelled evidence level B instead of a
fingerprint match. Parent, child and combined (parent+child) totals are separate and each states its
denominator; child usage is only summed when both sides report complete run-scoped usage. Earlier
hand-written direct-HTTP experiments (`/tmp/wb-*.json`) are listed separately as recorded spend in
section 2 of the report and are never counted as savings.

## Prerequisites for a clean clone

- Full git history that contains the frozen revision: `git rev-parse bf808b79` must succeed.
  A shallow clone stops at HEAD, so `freeze` cannot read the baseline texts.
- Node.js 20+ and this repo's root `npm install` (the extractor imports the MCP SDK and `tsx`).
- `npm install` **in this directory** for `js-tiktoken` (it is intentionally not a root dependency).
- A local gateway only for `calibrate` / `replay` / `probe`; `freeze`, `baseline`, `compare`,
  `extra`, `tokenize` and `check-surface` are fully offline and need no login.
- Network sampling uses the fixed benchmark constants in `src/lib.mjs`: gateway
  `http://127.0.0.1:3425/v1`, model `openai/gpt-6.2-sol` (encoding from `TARGET.encoding`), and the
  repo-locked Codex CLI `0.169.1` (`@openai/codex`). `replay` fixes `max_output_tokens=16` and
  `tool_choice=none`. Only the explicitly run `calibrate`/`replay`/`probe` commands contact it.

## Frozen inputs and tool surfaces

Every old plugin text comes from `git show bf808b79:<path>`, recorded with sha256 and byte length in
`fixtures/baseline-bf808b79.json`. The old tool surface is produced by exporting the revision with
`git archive` into `.cache/base-bf808b79/` and actually running that MCP server (`tools/list` over
`InMemoryTransport`), with hard assertions: exactly 12 tools and no `worker_task_*`.

The current surface is extracted from the real working tree by
`npm run tools -- --root ../.. --out fixtures/tool-surface-current.json`. It calls the same MCP
`tools/list` path and records `sources` for **both** `plugins/worker/server/mcp.ts` (session tools)
and `plugins/worker/server/tasks.ts` (the `worker_task_*` definitions), plus the sha256 of the tool
list itself. `fixtures/tool-surface-calibrated-zh.json` keeps the historical 16-tool Chinese
candidate surface that `results/calibration.json` actually measured (`2,614` native tok); it is not
the production English surface.

A native tool cost is only quoted while the fingerprint is unchanged. `check-surface` recomputes the
fixture fingerprint, verifies both source hashes and compares the result against the calibration. A
same-count/different-schema pair is reported as `未测` (N/A), never as a reused number:

```bash
node src/check-surface.mjs          # human readable, exit 1 only for a broken fixture
node src/check-surface.mjs --json   # {status: calibrated|uncalibrated|invalid, reason, ...}
```

After any edit to `mcp.ts`, `tasks.ts`, `CLOUDCLI-WORKERS.md` or the skill files, re-run
`npm run tools -- …` and `freeze` before regenerating the report. The offline tests fail when
`fixtures/current-inputs.json` no longer matches the live docs, which is the intended invalidation
signal rather than a stale number.

## Commands

```bash
npm install                         # js-tiktoken for this directory
npm run tools -- --root ../.. --out fixtures/tool-surface-current.json --label current-worktree \
  --expect-count 16                # run the real MCP tools/list on the worktree
node src/cli.mjs freeze            # git inputs + base surface + live docs snapshot (asserts 12 + no worker_task_*)
node src/cli.mjs calibrate         # real calls: equivalence, framing, both tool surfaces, cache probe
node src/cli.mjs baseline          # A layer for the six paths (reuses results/replay.json when present)
node src/cli.mjs replay            # B layer, 21 requests, records native usage/status/request-id
node src/cli.mjs compare           # read the live JSON, write results/comparison.json + report; no model calls
node src/cli.mjs extra             # per-attempt ledger of /tmp/wb-*.json experiments; read-only, offline
node src/cli.mjs probe             # one minimal real request, verifies the >=16 output-token contract
node src/cli.mjs tokenize [--json] <file... | ->   # relative paths resolve against the caller cwd
node src/check-surface.mjs         # offline surface fingerprint / source hash preflight
node src/capture-candidates.mjs <en-dir> <mcp-dir> <wake-dir>  # one-off: freeze candidate counts
node --test tests/*.test.mjs       # accounting/compare/evidence/surface tests
```

The offline commands above (`freeze`/`baseline`/`compare`/`extra`/`tokenize`/`check-surface`) read
only local files and never log in or call the gateway. The optional network commands (`calibrate`,
`replay`, `probe`) need the fixed local gateway/model/CLI listed under prerequisites; section 1 of the
report is a historical native sample, not a re-run of the current checkout.

### `extra` behaviour

`extra` scans `/tmp/wb-*.json` by default (or `--dir <dir>`); `--out` selects where a new ledger is
written. When the scan finds no usable samples it keeps the recorded ledger
`results/extra-experiments.json` byte-for-byte (the archived 18 samples, sha256 `71eac7a8…`) instead
of overwriting it with zeros; identical samples report `unchanged` without a rewrite. If the scan is
missing or alters any recorded sample, it refuses to overwrite the archive
(`refused-history`, exit 1) and asks for an explicit `--out`; there is no `--allow-shrink`.

### Fixture-child output

`scripts/worker-benchmark-live.ts --fixture-children` writes
`scripts/worker-benchmark-usage.fixture.json` by default, so cheap local runs never overwrite the
native evidence `scripts/worker-benchmark-usage.json`. Only an explicit `--output` changes the target.
Fixture children report `usage: null`, `usageSource: "fixture"`, `native: false` and are excluded
from native parent/child totals.

## Output-token floor

The gateway rejects `max_output_tokens` below 16 (`Invalid max_output_tokens: expected >=16 got 1`).
Every request imports one audited constant, `MIN_OUTPUT_TOKENS = 16` in `src/lib.mjs`; a test fails
on any stray lower literal or non-constant cap. `results/gateway-probe.json` keeps the non-sensitive
proof (timestamp, HTTP status, request id, response status, usage) of the single verification call.

## Candidate measurements (final bilingual set)

`fixtures/candidates.json` keeps only hashes, token counts and per-key deltas from the three
behaviour-tested candidate sets; it deliberately stores no second copy of the rule text and no tool
schemas. The `docs.en` / `docs.zh` block is the historical bilingual sample measured on entry
`8eba8da1…` and core `8c247a32…`. The live production docs are re-read into
`fixtures/current-inputs.json` by `freeze`; at the time of writing the entry is `47341626…` and the
core is `6750f970…`.

| version | entry | core | tools (native) | direct | delegated |
| --- | ---: | ---: | ---: | ---: | ---: |
| old `bf808b79` | 850 | 1,987 | 1,937 | 2,858 | 4,845 |
| historical English docs + calibrated Chinese tool surface | 132 | 1,513 | 2,614 | 2,817 | 4,330 |
| current production docs | live `current-inputs.json` | live | 未测 until re-calibrated | N/A | N/A |

English wins on docs (1,805 → 1,645 for entry+core), wake copy (127 → 121 completed, 51 → 44 soft) and
tool descriptions (900 → 780, description text only). The old English wake copy was 156/76. The extra
four tool definitions are a real increase, but the historical calibrated sample still shows both
prefixes below the old ones once the shorter entry and core are used; the current English tool
surface has not been re-calibrated, so its native tool cost and prefix totals are N/A, not 2,614.

## Accounting rule

```
total_input = Σ_calls [ fixed prefix + history + new items + protocol framing ]
```

The prefix is charged on every request and differs per path: direct hot-path requests do not load
`SKILL.md` (entry pointer + entry + tools), delegated paths do (entry pointer + entry + core skill +
tools). Tool definitions are charged at the measured native delta only while the surface fingerprint
matches the calibration; the tokenizer's JSON count is kept for comparison, not as the native cost.
MCP receipt payloads are not scripted because their shapes were not verified; that small omission is
documented and covered by the real end-to-end comparison.

## Boundaries

- Engine system prompts and built-in tools (Codex/Pi/AGY) are excluded.
- Worker-side tool round trips are not modelled.
- `max_output_tokens=16` truncates replay responses (`status: incomplete`); they measure input only
  and are never presented as complete task results.
- One compliant batched trace per path; other batching changes call counts.
- Micro tasks only; not a predictor for long tasks or large log reads.
- The AGENTS.md pointer in `baseline-bf808b79.json` is a dated rendered sample of the installer output;
  a real install substitutes its own absolute plugin path, so the sample path is not an install path.
- `src/scenarios.mjs` keeps the same recorded project directory (`HISTORICAL_PROJECT_DIR`) only as
  scripted fixture text copied from the frozen snapshot; it never locates a live checkout, so the
  runtime cwd cannot change the historical scenario bytes.
