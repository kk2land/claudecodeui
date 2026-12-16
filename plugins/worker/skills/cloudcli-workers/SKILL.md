---
name: cloudcli-workers
description: Delegate CloudCLI Worker tasks via MCP or manage existing Workers for research, implementation, tests, and acceptance.
---

# CloudCLI Worker checklist

No entry loaded: disabled skills → normal tools; project Workers enabled → delegate all
implementation/validation; direct only if explicitly disabled or no workflow.

## Gate

- All four `worker_task_*` tools present → `worker_context({ view: "capabilities" })` once;
  `projectWorkers.enabled === false` → direct (existing Workers manageable);
  MCP/dispatch failure → Worker management/report blocker, never take over; batch needs
  `capabilities.taskGraph === true`.
- Old tool list/existing Markdown plan/old host → `references/legacy.md`; `gate`/`followUp`,
  terminal `worker_send`, cross-project → `references/coordination.md`.
- Status: `worker_list` `view: "counts"` totals, `view: "compact"` items when supported;
  never poll.

## Plan and submit

- Parent: planning, architecture, decomposition, plan review, Worker management, integration,
  acceptance from actual diffs/logs/artifacts. Workers: all source/style edits, builds, tests,
  browser/render checks; no exceptions; integration/conflict edits → rework or scoped task. Split
  independently acceptable results; don't force roles; one writer per shared
  contract; independent reviews: read-only `code_review`; `plan_review` before medium/large
  (`references/routing.md`).
- `worker_task_submit` once per batch: `planId` + shared `baseline`, `constraints`, `checks`; tasks:
  stable `taskId`, `taskName`, `prompt`, independent `acceptance`, explicit `workspace`,
  `writePaths` (disjoint), optional `dependsOn`, `taskRole`, `configId`, `verificationKey` (not with
  `gate`/`followUp`); `dependsOn` only required accepted artifacts;
  auto-releases downstream.
- Child handoff: do not recursively delegate; do not commit, merge, or push; do not clean
  worktrees; run long commands in the background and keep one synchronous wait at or below 60
  seconds; report changes, commands, results, and artifact paths.

## Accept, coordinate, wait

- Notification → verify actual diffs/logs/artifacts → CAS `worker_task_update` + `ack`. Evidence
  sufficient: skip `worker_task_result`; insufficient: `worker_task_result` `view: "compact"`. If
  supported, `worker_task_update` carries `view: "compact"` + matching terminal `eventId`;
  `ack.acknowledged: false` on a successful update still applied the decision—don't redo it; use
  standalone `worker_ack` only if verified event still needs a receipt.
- `accept`, `rework` (`review`/`accepted`; same `taskId`, version + 1, invalidates
  downstream), `handoff` (same task/version/run; adds artifacts/notes; no new run), `abandon`.
  Details, upstream invalidation, CAS mismatch, `answer`/`resolve`/`retry`/`reuse`, breaker/ack:
  `references/workflows.md`, `references/coordination.md`.
- `worker_send` steers/groups/follows up; terminal needs `followUpId`; children `mail.mjs send`
  guidance only.
  No sleep/poll; only waiting → record state/reminders, `worker_yield` last; `worker_wait` only if
  user asks (≤25s); drift → cancel, confirm stop, then rework/abandon; after a Stop, wait for
  explicit continuation; never resume `unknown`/unconfirmed runs (`references/coordination.md`).
- Finish: reconcile ledger/actual state (not self-reports); merge only if authorized; clean only
  plugin-created, stopped, clean, unoccupied worktrees; keep branches/sessions/logs; report in user
  language.
