# Legacy Worker flow (read only to restore an old Markdown plan)

Use this reference only for an old host without the batch tools or when continuing a plan that already
records Worker/run IDs. Normal new work uses the batch flow in [SKILL.md](../SKILL.md); do not load
this file for it. Task IDs are stable across the parent/project scope; keep an existing ID on resume.

## Old tool list gate

With an old tool list (the four `worker_task_*` tools are absent), use the legacy gate: call
`worker_context` first (`view: "compact"` when supported), then handle the turn directly when
`projectWorkers.enabled === false` (existing Workers remain manageable); otherwise use
`worker_start`/`worker_resume`. Do not fail the gate because an old schema lacks `capabilities`, and
do not treat tool presence alone as batch support; batch needs `capabilities.taskGraph === true`.
Cross-project targets and old-host field fallbacks are in [coordination.md](coordination.md).

## Plan record

~~~markdown
# Current goal: concrete deliverable

## Plan
- Scale: small/medium/large. Plan review: required/skipped. One-line reason.
- User result → W: (1) <independently acceptable result> → W1 (<write scope>); (2) ...
- Plan review record: reviewed plan location/version, disposition, final conclusion.

## W1: deliverable
- Worker/Run: <workerId/runId, or pending>
- Workspace/scope: existing/worktree, cwd, baseRef, writePaths.
- Depends on: prior tasks/artifacts that must be accepted first.
- Acceptance: observable/verifiable conditions and evidence.
- Status/version: waiting/running/review/accepted/blocked.
- Evidence: commands and results, artifact paths, exact commit/baseRef (or confirmed downstream cwd
  version).

## Open decisions (optional)
- Question; recommendation; impact: W1, W2.
~~~

Use `worker_plan_save` with one complete plan at initialization, adding/removing/reordering tasks,
or changing the overall plan; pass `view: "compact"` and omit the previous plan. For a known task,
pass only `task: { id, content }` (mutually exclusive with top-level `content`, exact level-2
heading; preserve heading and other Markdown; body has no `#`/`##` heading; subheadings start at
`###`); do not add fields or reorder as a side effect. Saving does not execute anything; in plan mode
only plan. The same Markdown is the source of truth for the next dispatch and resume.

## Dispatch

Call `worker_context` once after deciding to delegate and reuse it for the turn. It returns Worker
status, config, concurrency, and plan. Use `view: "compact"` normally; read the full view only for
config/concurrency, other `writePaths`, or the complete plan. Use `worker_start` (or `worker_resume`
for an existing run) rather than inventing a task tool. `worker_start` args: `prompt` (self-contained,
including target files, constraints, acceptance, and reporting), optional `taskRole`,
`workspace: { mode: "existing"|"worktree", cwd?, baseRef?, allowDirtySource? }`, optional `configId`
or `type`/`model`/`provider`/`effort`, optional explicit `timeoutSeconds`, and a unique
`requestId` when the client requires idempotency.

- Split independently acceptable results first; give one Worker one `taskRole`; read-only tasks get
  `writePaths: []`; review is a separate read-only task. Do not force three roles. For a shared
  contract, one writer owns it and others work from the sample/fixture.
- `existing` shares a directory; overlapping write ranges serialize unless dispatch auto-promotes
  an eligible cross-session root writer to a worktree. In a task graph only independent tasks with
  no upstream (`dependsOn`) or downstream links (also no `verificationKey`/`followUp`) are
  eligible; linked work stays on the existing handoff path. `worktree` starts from a baseline
  containing accepted prerequisites; it rejects a dirty source by default. Dirty source requires
  authorization, no dependency on uncommitted changes, a recorded baseline, and
  `allowDirtySource: true`; dirty input versions are untrusted and do not participate in
  `verificationKey` reuse.
- Only when the user explicitly sets a hard timeout for this turn, pass `timeoutSeconds`; otherwise
  omit it and use the config's hard timeout. `approxSeconds` is a duration estimate/budget, not a
  hard timeout.
- Every child prompt must state: do not recursively delegate; do not commit, merge, or push; do not
  clean worktrees; run long commands in the background and keep one synchronous wait at or below 60
  seconds; report changes, commands, results, and artifact paths.
- A failed task may be resumed via `worker_resume` with the original `taskRole`; pass
  `settings.defaultConfigId` as the new `configId` if the original config failed, and use a new
  `requestId`. A read-only task cannot resume as a writer. Reuse a result only when the same plan,
  task, and acceptance target remain valid; never reuse across plans or without a trusted input
  version.

## Waiting and acceptance

- Use `worker_wait` only when the user explicitly asks to wait this turn, as a single call ≤25
  seconds. Do not sleep or poll. A soft reminder first fires at 600 seconds or 20 steps, then every
  600 seconds while delivered; it never auto-stops.
- Check `worker_context` first and read history/logs only as needed to judge completion or failure.
  On success, verify the actual diff and artifacts, then update the plan status/evidence and `ack` the
  notification. A failure gets one bounded read-only diagnosis; on drift or no progress, stop and
  report without unrelated retries.
- On a stop, `worker_cancel` then wait for an explicit continuation; use `worker_resume` only for a
  confirmed stopped/stale run. `unknown` run or unconfirmed cancellation: wait for explicit
  permission; do not start a duplicate.
- Artifacts record path + exact commit/baseRef + verification conclusion. Confirm the artifact is in
  the downstream cwd/baseline; independent worktrees are not auto-synced.
- Reconcile the old Markdown with the actual run status and acceptance records; a stale “accepted”
  line is not proof. Record the final conclusion and handoff in the plan.

## Final acceptance and recovery

The main agent integrates, checks the real changes/evidence/dependencies, and records the conclusion,
unverified parts, and handoff. Merge only within authorization. Clean only a plugin-created, stopped,
clean, unoccupied worktree; keep branches, sessions, and logs. When asked to restore an old plan or
when the batch flow is unavailable, read this file once, reconstruct only missing facts, and do not
add a second copy of the legacy protocol to the resident entry or core skill.
