# Batch plans, handoff, and low-frequency collaboration

Read on demand. Normal dispatch, status, and acceptance are in [SKILL.md](../SKILL.md). This file
covers the batch record, submit example, actions, complex decomposition, and recovery. The old
Markdown protocol is in [legacy.md](legacy.md), used only for an old host or an existing plan.

## Batch record

The ledger is the source of truth. If a Markdown record is kept for a batch, write only the goal and
decisions with reasons; do not copy versions, status, dependencies, evidence, or run IDs, and do not
save after every submit/ack/update.

~~~markdown
# Goal: concrete deliverable

## Decisions
- Change scope: reason and affected tasks.
- Rework: failed condition, preserved result, next deliverable.
~~~

Task IDs are stable across the parent/project scope, not just one plan. `rework` keeps the ID; a new
unrelated task gets a new ID. Task IDs are independent of run IDs.

For status-only counts where supported, `worker_list({ view: "counts" })` returns per-status totals;
use `view: "compact"` for specific items. Do not poll.

## Batch submit

Call `worker_task_submit` once for the whole graph. Shared context goes at the top level; tasks
carry only their differences:

~~~json
{
  "planId": "checkout-hardening-1",
  "baseline": "main@<commit>; existing API and fixtures unchanged",
  "constraints": "no new dependencies; no commit/merge/push; one sync wait <=60s",
  "checks": "npm test -- <suite>; build and typecheck via repo scripts",
  "tasks": [
    {
      "taskId": "W1",
      "taskName": "Define shared contract",
      "prompt": "Implement per the handoff and self-test; report changes, commands, results.",
      "acceptance": "Contract tests pass, caller fixture compiles, other write scopes untouched.",
      "workspace": {"mode": "existing", "cwd": "/abs/project"},
      "writePaths": ["src/contract.ts", "src/contract.test.ts"],
      "taskRole": "development",
      "verificationKey": "contract-v1"
    },
    {
      "taskId": "W2",
      "taskName": "Integrate caller",
      "prompt": "Integrate against the accepted W1 contract; do not change the contract.",
      "acceptance": "Caller tests pass, W1 artifact is in the current baseline, contract untouched.",
      "dependsOn": ["W1"],
      "workspace": {"mode": "existing", "cwd": "/abs/project"},
      "writePaths": ["src/client.ts", "src/client.test.ts"],
      "taskRole": "development"
    }
  ]
}
~~~

The submission is atomic and idempotent for the same payload. The server launches ready tasks and
holds dependency-waiting tasks without consuming concurrency; acceptance releases downstream. Do not
start the same batch with `worker_start` or poll for it.

In a normal new session, submit the batch directly after the gate. Query `worker_task_snapshot` or
the full `worker_context` only for real recovery, a scope change, or missing configuration.

Each child prompt/constraints block must also say: do not recursively delegate; do not commit,
merge, or push; do not clean worktrees; run long commands in the background and keep one synchronous
wait at or below 60 seconds; report changes, commands, results, and artifact paths. A project
verification checklist assigns repository checks to the assigned Worker; read-only evidence
inspection remains the parent's duty.

## Gates, follow-ups, groups, and recovery

- A `gate` blocks launch with `TASK_GATE_PENDING` until `action: "resolve"` stores the answer in
  `notes`; the same answer is idempotent, a different one conflicts. A child's structured
  `WORKER_ASK {"question":…,"options":[…]}` must be the whole final reply, and is answered with
  `action: "answer"`.
- A `followUp: {taskId, version, runId}` is a new read-only task (`writePaths: []`) with a frozen
  report and a new `taskId`; it is not a dependency. Terminal tasks reached through `worker_send`
  need `followUpId`; the same key with different text conflicts. If the source worktree was
  cleaned, the follow-up uses the same execution project root without running setup.
- A real start failure stays in `review` with its non-null `runId`. After three consecutive real
  native start failures, recover with `rework` at the current version and that `runId`, plus
  explicit `reopen: true`; prefer `mode: "fresh"` if it never started. `retry` + `runId: null` is
  only for an undispatched block. `configId` keeps the task identity and history;
  `summary.next` states the next step.
- `worker_send.to` also accepts `@all`, `@idle`, engine selectors, and
  `@worktree:<workerId>` (a Worker record id). Overlaps deduplicate, the sender is excluded, and
  each recipient's delivery or skip is returned. Group selectors address active tasks only;
  `@idle` excludes queued tasks and tasks produced by an automatic follow-up dispatch.
- A local target project is selected with `workspace.projectId`; `setup: true` applies the target
  repo's local `info/cloudcli-worker.json`. A read-only report may cross projects; a write task's
  commit/content must be verifiable in the target repo, never an unrelated repo's commit as its
  baseline.

Parameter details and examples are in [coordination.md](coordination.md).

## Notification and acceptance

A notification with `taskId`, `version`, `reason`, and sufficient `evidence` can be verified directly:
check the actual diff/artifact and make a CAS `worker_task_update`, then `ack`. Routine completion
does not require `worker_task_result`, `worker_task_snapshot`, or `worker_logs`; use the summary,
full report, pagination, or logs only when the evidence is insufficient.

Prefer the compact fast path when the host schema offers it. `worker_task_result({ view: "compact" })`
returns the current task state plus the exact selected attempt locator, actual cwd/artifacts, and
conclusion/verification/evidence/reason with a parsed flag and excerpt, but no plan or attempt
history. `view: "report"` adds only that selected attempt's verbatim final text. Use `full: true`
only for intentional history; `full: true` wins over `view` and returns the full-history result. Use
`worker_logs` for narrow raw-log pages when the evidence is still insufficient.

Pass `view: "compact"` and the matching terminal notification's `eventId` in the same CAS
`worker_task_update` to decide and acknowledge in one call, then read `ack.acknowledged`. A
successful update applied the decision even when `ack.acknowledged: false`; do not retry the
decision. Use standalone `worker_ack` only for the verified event you actually handled if it still
requires a receipt (for example an old or invalidated terminal record, or a reminder with no
matching CAS). Only an event matching that task/version/run is acknowledged after the CAS succeeds;
a stale, mismatched, or `running` reminder event reports `acknowledged: false`. The compact update
receipt is only the post-CAS `taskId`/`version`/`status`/`runId`/`workerId`, `affected`, and that
actual ack. Older hosts without these fields keep the default result and the standalone
`worker_ack`.

~~~json
{"taskId": "W1", "version": 1, "runId": "r-1", "action": "accept",
 "notes": "contract tests and caller fixture checked",
 "artifacts": [{"path": "src/contract.ts", "commit": "<commit>"}],
 "view": "compact", "eventId": "<terminal-notification-id>"}
~~~

- `accept`: only `review`, with a successful attempt and accepted dependencies. Duplicate accept is
  idempotent.
- `rework`: `review` or `accepted`; state the failed condition, preserved result, and next
  deliverable. It keeps the same `taskId`, increments the version, starts a new attempt, and
  invalidates downstream. If the run is still active, stop it first (`worker_cancel` with its
  `workerIds` and `pause: false`) and confirm the stop; an unconfirmed stop blocks rework.
- `handoff`: for an existing result (`running`/`review`/`accepted`), supplement `artifacts` (path
  plus optional commit, the evidence reference) and `notes` (explanation) for the same
  `taskId`/`version`/`runId`. There is no separate `evidence` input. It does not start a new attempt
  or run and does not invalidate downstream. For an independent worktree the authorized main
  session verifies and commits/merges first, then hands off the path plus the commit that contains
  it. Resolve the path from the producer's actual cwd (a run in a repository subdirectory stays
  relative to that subdirectory), then map it into the target repo; after a managed worktree is
  cleaned, pass the full commit OID for that attempt. Workers do not commit by default.
- `abandon`: terminate the task, stop its active run with the same confirmed stop, mark the active
  attempt abandoned, and invalidate downstream. It closes that side branch; to continue the work,
  rework it before abandoning or submit a new task, not a reuse of the abandoned ID.
- `reuse`: `waiting`/`ready`/`review` with a prior success after upstream invalidation. It starts no
  run, reuses the result, and re-accepts downstream after the new version is reviewed.

### 任务图错误码（中文速查）

- 提交：`TASK_INVALID_INPUT` 输入或角色非法；`TASK_CONTENT_CONFLICT` 同 `taskId` 内容冲突；
  `TASK_DEPENDENCY_MISSING` 依赖不存在；`TASK_DEPENDENCY_CYCLE` 依赖成环。
- 关卡：`TASK_GATE_PENDING` 任务的决策关卡尚未解决，不能启动；解决后按版本幂等，不同答案冲突。
- 更新：`TASK_STALE` `version` 已过期；`TASK_NOT_READY` 当前状态不允许该动作；
  `TASK_DEPENDENCIES_UNMET` 依赖尚未验收；`TASK_ALREADY_CLOSED` 任务已接收或终止；
  `TASK_RUN_NOT_SUCCEEDED` 尝试未成功，不能 `accept`；`TASK_NOTHING_TO_REUSE` 没有可复用成功尝试；
  `TASK_REUSE_UNAVAILABLE` 复用条件不满足；`TASK_ATTEMPT_MISSING` 找不到对应尝试。
- 查询：`TASK_NOT_FOUND` 当前父会话/项目范围无此任务。
- 交接：`YIELD_DEFERRED` 当前回合暂不能交接，先处理用户输入；`YIELD_UNSUPPORTED` 宿主不支持；
  `YIELD_IDLE` 没有可唤醒的运行或待领取通知。

~~~json
{"taskId": "W1", "version": 1, "runId": "r-1", "action": "handoff",
 "notes": "add the missing verification artifact",
 "artifacts": [{"path": "reports/w1.log", "commit": "<commit>"}]}
~~~

If upstream changes after downstream B has started, let B finish. The old receipt must not release
its dependents. B becomes `review` with a bumped version; after the new upstream version is reviewed,
explicitly `reuse` B's prior result or `rework` it under the same `taskId`; do not create a new ID for
the same task. On a version/run mismatch, refetch the result/snapshot and decide; never accept an old
attempt. An invalidated current version may have no run yet: address it with the returned `version`
and `runId: null`; never borrow the old run ID. An accepted version may still be reworked in place;
new unrelated work uses a new `taskId`.

`worker_task_snapshot` defaults to unresolved tasks and is paged with `nextCursor`.
`worker_task_result` returns a summary by default; `full: true` returns the report. Reconcile old
Markdown against the ledger, not self-reports. A task's `startFailures`, `question`, `gate`, and
`targetProjectId` are read-only context.

## Complex decomposition

- When scope is unclear, dispatch read-only `plan_research` (`writePaths: []`) to establish facts,
  repro conditions, options, and gaps. The main agent finalizes before writer tasks.
- Before parallel work in a shared workspace, confirm stable inputs, non-overlapping write paths,
  and independent build/test artifacts (shared build/temp/DB has one owner or isolated
  environments). One writer owns shared entry points. If two tasks must edit one file, keep separate
  tasks, serialize, and hand off the accepted snapshot.
- Split development by stable interfaces and independent modules/changes. When a shared contract can
  be fixed first, put the agreement and sample in the handoff, let one writer own it, and let others
  parallelize against the sample or mock/fixture. Add dependencies only when the artifact must exist
  first; do not always create a separate contract task.
- Split tests by independent scenario, suite, or environment, starting from needed artifacts rather
  than waiting for full integration. For one deliverable, use local verification on shared criteria;
  for different deliverables, link only real cross-effects. Split review by independent check surface
  or file range; reviewers may share a fixed diff, each giving evidence/conclusion for its surface,
  without repeating a full scan.
- For isolation, start a `worktree` from a baseline containing accepted prerequisite artifacts. The
  ledger releases by dependency and write range; record user decisions under “Decisions”, ask in one
  batch, and resume only affected tasks with the answer.

## Artifacts, dirty worktrees, and history

- Handoff includes artifact path + exact commit (or `baseRef`) + verification conclusion; “done/
  tested” without evidence is insufficient. Before downstream work, confirm the artifact is in its
  cwd/baseline; independent worktrees are not auto-synced.
- `existing` shares a directory; overlapping write ranges serialize, except that dispatch may
  auto-promote an eligible cross-session root writer to a worktree (in a task graph only
  independent tasks with no upstream or downstream links; downstream handoff stays on the existing
  path; see [coordination.md](coordination.md)). `worktree` rejects a dirty source by default. Only
  with authorization, no dependency on uncommitted changes, and a recorded baseline may you pass
  `allowDirtySource: true`; dirty/unresolved input versions are untrusted and do not participate in
  `verificationKey` reuse.
- Do not clean the user's or other tasks' worktrees during acceptance. Clean only a plugin-created,
  stopped, clean, unoccupied worktree; keep branches, sessions, and logs.
- On recovery, old Markdown may be stale. Trust unresolved snapshot status and result acceptance
  records. Do not skip the actual diff/evidence check because an old plan says “accepted”.
