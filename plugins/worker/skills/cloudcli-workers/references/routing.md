# Roles and configuration routing

Read on demand: deciding scale/roles, checking config routing, batch dependencies, or timeouts.
The MCP schema and server are authoritative for valid combinations and defaults; budgets and report
format are in [SKILL.md](../SKILL.md) and [workflows.md](workflows.md).

## taskRole

Tag a new task with one `taskRole` by its main deliverable, not by prompt keywords. A resume keeps
the original type. The main agent owns the technical plan, architecture, decomposition, and decision
revisions. Trim write scope per task rather than binding it to a role; read-only tasks cannot resume
as writers. Task IDs are stable across the parent/project scope for all plans; `rework` keeps the
same ID, while a new unrelated task gets a new one.

| Role | Responsibility |
| --- | --- |
| `development` | Implement changes and self-test |
| `testing` | Write and run verification covering acceptance |
| `ui_design` | Layout, visual style, and interaction |
| `code_review` | Review completed code/tests for defects and risks |
| `plan_research` | Investigate current state and compare options |
| `plan_review` | Read-only review of a complete plan (`writePaths: []`) |

## Plan scale

- Small: local change using existing architecture/interfaces with clear implementation and
  acceptance; review may be skipped.
- Medium: a complete feature in the plan with several linked modules.
- Large: architecture/core-flow changes, shared protocol compatibility, data migration, multiple
  critical parallel dependencies, or unresolved trade-offs that affect the whole implementation.

Medium/large plans get `plan_review` before finalization. Do not decide by file/line count, elapsed
time, or Worker count. Research missing facts read-only first; the main agent finalizes. Batch tasks
do not change scale: confirm shared contracts, write ranges, and independently acceptable results
before submitting.

## Batch dependencies and concurrency

`dependsOn` means “must wait for this accepted artifact/fixed version”, not workflow decoration:

- Shared contracts (types, interfaces, schemas, migrations, fixtures): define the contract and
  sample first, owned by one writer; others work in parallel against the sample/fixture. Do not
  always create a separate contract task.
- Tasks with overlapping `writePaths`, the same file, or shared build/temp/DB must serialize or be
  split into disjoint ranges. Dispatch may auto-isolate an eligible cross-session root writer (in a
  task graph only independent tasks with no upstream or downstream links), but same-session/mixed/
  unsupported overlaps still serialize; downstream handoff stays on the existing path. Do not rely
  on automatic promotion instead of ordering with `dependsOn` where shared inputs or artifacts
  require it.
- Read-only review depends on a fixed diff/artifact version; tests depend on their required inputs,
  not full integration. Independent items run in parallel.
- Acceptance releases downstream work. `rework` (from `review` or `accepted`) and `abandon`
  invalidate downstream; `handoff` only supplements the same attempt/version/run and does not. Do not
  manually flip waiting tasks to running, and do not start the same batch with `worker_start`.
- Give `verificationKey` only to tasks in the same plan, with the same trusted input version and a
  reusable identical result. Dirty/unresolved workspaces do not participate. Different acceptance
  targets are independent reviews.

## Configuration routing

The source of truth is `settings.configs` and `defaultConfigId` from full `worker_context`
(including the compatibility projection `settings.enabled`/`roles`). Normal dispatch passes
`configId`, `type`, `model`, `provider`, or `effort` only when the user explicitly chooses them;
omitted fields and model defaults come from the server and selected config.

Enabled configs are considered in the settings-page order:

1. An explicit `configId` wins, must exist and be enabled, and an explicit `type` must match it.
2. Without `configId`, `type` filters engines (filter only, not a replacement); unless locked by an
   explicit `type` or native option, selection may cross engines.
3. Among candidates, take the first matching `taskRole` with a free concurrency slot; if full, move
   on. If all matching configs are full, queue on the first one passing quota checks; do not occupy
   configs that do not include the role.
4. Fall back to later candidates only when all matches are unavailable due to AGY quota.
5. If nothing matches or no role was passed, use `defaultConfigId` when it is a candidate, otherwise
   the first candidate.

The default config does not override an earlier matching config. `reasoning` maps to `effort`.
Batch tasks use the same rules per task's `taskRole`/`configId`; auto-scheduling does not change
config preference. When a task falls back to the default config after a failure, pass
`settings.defaultConfigId` as the new `worker_start` `configId`, keep the original `taskRole`, and
use a new `requestId`.

### Recovery routing

For a ledger task, change the config on the task itself instead of starting a second worker:

- `rework` on a persisted failed attempt, or `retry` on an undispatched/blocked task, may carry
  `configId`. `rework` with `configId` forces `mode: "fresh"`; the same `taskId` and submission
  identity stay, and attempt history records the config used.
- A real start failure stays in `review` with a non-null `runId`. Three consecutive real native
  start failures open a persistent breaker; recover with `rework` at the current version and that
  `runId`, and the third requires explicit `reopen: true`. `retry` with `runId: null` is only for a
  task with no dispatched attempt. Config errors, workspace preparation, pump loops, queueing,
  quota, and execution failures do not count toward the three.
- `summary.next` and the failure notification state the concrete next action; read them before
  choosing `retry` or `rework` and deciding whether to pass `reopen: true`. `reopen` is a field on
  those actions, not a separate action.

Details and examples are in [coordination.md](coordination.md).

### 配置路由（中文速查）

显式 `configId` 必须存在且启用；省略时按已启用配置路由：有角色匹配则按配置顺序取第一个尚有并发空位的匹配项（可跨引擎），都满时在第一个匹配项排队，不为了容量改用不含该角色的配置；无角色匹配时默认配置优先。AGY 配置在 Gemini 额度耗尽时按其 Claude 备用模型派发，两个额度组都耗尽时跳过该配置；无可选配置时返回 `AGY_QUOTA_REACHED`。故障后为同一任务回退默认配置时，传完整 `worker_context` 的 `settings.defaultConfigId`、原 `taskRole` 和新 `requestId`。

## Timeouts

- `start`/`resume` and batch tasks omit `timeoutSeconds` by default: the selected config's hard
  timeout applies, and long tasks resume by acceptable stage.
- Only when the user explicitly sets a hard timeout for this turn, pass that integer to override the
  config for this run; a passing mention of seconds does not count.
- If the user explicitly asks to remove the hard timeout, pass `null` and state the reason and stop
  conditions in the handoff.
- Estimated duration, quick review, waiting windows, and budget reminders are not hard timeouts; use
  the config default instead of estimating seconds.
