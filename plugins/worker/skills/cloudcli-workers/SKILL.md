---
name: cloudcli-workers
description: Delegate CloudCLI Worker tasks through MCP, or manage existing Workers, for research, implementation, tests, and acceptance.
---

# CloudCLI Worker checklist

The resident entry owns selection and fallback. If no global entry was loaded, apply that gate here:
any skill marked disabled uses normal tools. When project Workers are enabled, delegate all
implementation and validation to Workers. Work directly only when project Workers are explicitly
disabled or the environment has no configured Worker workflow. Then follow this checklist. Details
are in `references/routing.md` and `references/workflows.md`. `references/legacy.md` is only for an
old host or an existing Markdown plan.

## 1. Gate

- When all four `worker_task_*` tools are present in the tool list, call
  `worker_context({ view: "capabilities" })` once. `projectWorkers.enabled === false` means handle
  the turn directly. Existing Workers remain manageable. For an enabled project, an MCP error,
  unavailable MCP tools, or a failed dispatch requires recovery through Worker management or
  reporting the blocker and relevant attempts. Do not take over. Enable batch only when
  `capabilities.taskGraph === true`; tool presence alone does not confirm batch support.
- With an old tool list, use the legacy gate and `worker_context({ view: "compact" })` when
  supported, checking `projectWorkers.enabled === false` first. Do not fail the gate because an old
  schema lacks `capabilities`.
- In a normal new session, submit the batch directly after the gate. Query `worker_task_snapshot` or
  the full `worker_context` only for real recovery, a scope change, or missing configuration.

## 2. Plan

- The parent owns planning, architecture, decomposition, plan review, Worker management,
  administrative integration, and acceptance from actual diffs, logs, and artifacts. Read-only
  evidence inspection remains a parent duty.
- Workers own every source or style edit (including small or mechanical changes), build, automated or
  manual test, and browser or render validation. A project verification checklist assigns repository
  verification steps to the assigned Worker. Do not present direct edits or checks as exceptions. If
  integration, conflict resolution, or acceptance requires an edit, assign Worker rework through the
  existing flow, or a scoped Worker task when the work is genuinely new. Authorized integration of
  unchanged accepted artifacts remains a parent duty.
- Split independently acceptable results; use separate read-only `code_review` tasks for independent
  review surfaces and combine only an indivisible cross-item judgment. Do not force roles. For shared
  input, one writer owns the contract; others use the agreed sample or fixture.
- Batch Markdown records only the goal and decisions with reasons (for example a scope change or why
  a task is reworked). The ledger owns versions, status, dependencies, evidence, and run IDs. Do not
  save Markdown after every submit, ack, or update.
- Legacy Markdown is the source of truth for that flow; follow `references/legacy.md`.
- Run `plan_review` before finalizing a medium/large plan, read-only with `writePaths: []`; a small
  plan with clear implementation and acceptance may skip it. User instructions win. Roles and scale
  are in `references/routing.md`.

## 3. Submit

- Submit once with `worker_task_submit`: `planId` plus shared `baseline`, `constraints`, and `checks`;
  tasks carry a stable `taskId`, `taskName`, `prompt`, independent `acceptance`, explicit
  `workspace`, `writePaths`, and optional `dependsOn`, `taskRole`, `configId`, `verificationKey`.
- Keep `taskId` stable across the parent/project scope, not just one plan. `rework` keeps it; a new
  unrelated task gets a new ID. `dependsOn` only for a required accepted artifact or fixed version;
  independent items run in parallel. The server auto-releases downstream after acceptance. Do not
  start the same batch with `worker_start` and do not poll.
- Every child handoff must state: do not recursively delegate; do not commit, merge, or push; do not
  clean worktrees; run long commands in the background and keep one synchronous wait at or below 60
  seconds; report changes, commands, results, and artifact paths.
- Keep `writePaths` disjoint. A dirty source needs authorization, must not depend on uncommitted
  changes, and needs a recorded baseline before `allowDirtySource: true`. Do not clean the user's or
  another task's worktree.

## 4. Accept

- A notification may carry `taskId`, `version`, `reason`, and `evidence`. If evidence is sufficient,
  verify the actual diffs/logs/artifacts, make a CAS `worker_task_update`, and `ack`. Routine
  completion does not require `worker_task_result`, `worker_task_snapshot`, or `worker_logs`.
- When the schema supports views, use `worker_task_result({ view: "compact" })` for one selected
  attempt's actual cwd/artifacts and outcome without the plan or attempt history. Use
  `view: "report"` only when you need that exact attempt's verbatim final text. Use `full: true`
  only for intentional history; when combined with `view`, `full: true` wins and returns the
  full-history result. Use `worker_logs` only for narrow raw-log pages when the compact evidence is
  insufficient.
- Where supported, pass `view: "compact"` and the matching terminal notification's `eventId` to the
  same CAS `worker_task_update` to decide and acknowledge in one call; read `ack.acknowledged` to
  confirm. A successful update has already applied the decision even when `ack.acknowledged` is
  `false`; do not retry the decision. Use standalone `worker_ack` only for the verified event you
  actually handled if it still requires a receipt (for example an old or invalidated terminal
  record, or a reminder with no matching CAS). The compact receipt is just the post-CAS
  `taskId`/`version`/`status`/`runId`/`workerId`, `affected`, and the actual ack. Only a matching
  task/version/run terminal event is acknowledged (never a stale, mismatched, or `running` reminder
  event). If an older schema lacks `view` or `eventId`, use the default result and the standalone
  `worker_ack`; notifications, reminders, and acceptance behavior are otherwise unchanged.
- `accept`: `review`, successful attempt, accepted dependencies; idempotent.
- `rework`: `review` or `accepted`; same `taskId`, new attempt, version + 1; invalidates downstream.
- `handoff`: an existing result (`running`/`review`/`accepted`); same `taskId`/`version`/`runId`,
  add artifacts (path plus optional commit, the evidence reference) and notes; no separate evidence
  input. No new attempt or run and no downstream invalidation.
- `abandon`: terminate the task, abandon the active attempt, invalidate downstream.
- `reuse`: `waiting`/`ready`/`review` with a prior success after upstream invalidation; starts no run
  and re-accepts downstream after the new version is reviewed.
- If upstream changes after downstream B has started, let B finish. The old receipt must not release
  downstream. B becomes `review` with a bumped version; after the new upstream version is reviewed,
  explicitly `reuse` or `rework` B's prior result under the same `taskId`; never create a new ID for
  the same task.
- On a CAS mismatch, refetch the result or snapshot and decide; never accept an old attempt. An
  invalidated current version may have no run yet: use the returned `version` with `runId: null`.
  An accepted version may be reworked in place; new unrelated work uses a new `taskId`.
- `worker_task_snapshot` defaults to unresolved tasks and is paged with `nextCursor`.
  `worker_task_result` returns a summary by default; prefer `view: "compact"` for review and
  `full: true` only for intentional history.

## 5. Waiting, Stop, and budget

- A soft reminder first fires at 600 seconds or 20 steps, then every 600 seconds while delivered; it
  never auto-stops. Check for new valid output; running, step count, and a live process are not
  progress. On drift while a run is active, `worker_cancel` the actual `workerIds` with
  `pause: false` and confirm the run stopped before deciding: `rework` creates the next attempt,
  while `abandon` closes that side branch (stops its run and invalidates downstream) and is not a
  rework. A terminal `review` result goes straight to `rework`/`abandon`; `handoff` only adds
  artifacts/notes to the same attempt. Never start a second run beside an unconfirmed stop. Legacy
  uses `worker_cancel` then `worker_resume`.
- Use `worker_wait` only when the user explicitly asks to wait this turn, as a single call at or below
  25 seconds. Do not sleep or poll.
- When only waiting remains, record status/reminders and make `worker_yield` the last call. If
  accepted, end the turn and wake on the notification. On `YIELD_DEFERRED`, handle the user's input,
  then retry. If the host does not support it or gives no handoff, end with a short status.
- After a Stop, wait for explicit continuation; do not resume an `unknown` run or an unconfirmed
  cancellation.

## 6. Finish

- Verify the real changes/evidence/dependencies; reconcile old Markdown against the ledger or actual
  run state, not self-reports. Merge only within authorization. Clean only a plugin-created, stopped,
  clean, unoccupied worktree; keep branches, sessions, and logs. Report in the user's language.
