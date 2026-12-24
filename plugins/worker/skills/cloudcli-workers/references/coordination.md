# Coordination: gates, follow-ups, groups, and recovery

Read on demand: pre-launch decisions, independent follow-ups, grouped messages, the
start-failure breaker, local cross-project workspaces, or automatic worktree setup. Normal
submission, acceptance, and waiting are in [SKILL.md](../SKILL.md) and
[workflows.md](workflows.md).

All fields below are optional extensions. On a host that does not accept one of them, follow the
existing gate/compatibility path for that host; do not switch a running batch to legacy, retry the
same rejected payload, or imitate a gate with notes.

## Decision gates

A gate pauses a task before any run starts. Put it on the submitted task:

~~~json
{
  "taskId": "W3",
  "taskName": "Migrate the API",
  "prompt": "Implement the migration and self-test.",
  "acceptance": "Contract tests pass; v1 behavior is documented.",
  "workspace": {"mode": "existing", "cwd": "/abs/project"},
  "writePaths": ["src/api"],
  "gate": {"question": "Keep a v1 compatibility layer?", "options": ["keep one layer", "remove v1"]}
}
~~~

An unresolved gate never launches. Dispatch records `TASK_GATE_PENDING`, emits a blocking
notification, and holds dependents. Resolve it with the task's current version and `runId: null`
(no attempt exists yet):

~~~json
{"taskId": "W3", "version": 1, "runId": null, "action": "resolve", "notes": "keep one layer"}
~~~

- `notes` is the answer. When `options` is present it must match one option exactly; anything else
  is rejected with `TASK_INVALID_INPUT`.
- Repeating the same answer for the same task/version is idempotent. A different answer returns a
  conflict and never rewrites the stored `gate.resolution`.
- After resolution the decision is persisted and injected into the launch prompt, so a restart or
  `retry` keeps it. `launchDecision` still rejects a task whose gate has no resolution.
- A resolved gate cannot be bypassed by resubmitting the same `taskId` or by a follow-up.

## WORKER_ASK and answer

A running child asks the parent in its final reply. The safest form is to make the whole final
reply exactly one directive, with no report or body after it. The legacy plain form still works:

    WORKER_ASK Should the old field stay?

The structured form adds selectable options; it is a single `WORKER_ASK` line whose remainder is
JSON:

    WORKER_ASK {"question": "Which field name?", "options": ["displayName", "name"]}

- The reply must be that one directive; do not put `WORKER_ASK` after a report or append body text.
  Fenced or inline code examples do not count.
- The task stays in `review` with `WAITING_INPUT: <question>` and `attention=waiting_input`.
  `summary.question` and the notification expose the question and options.
- Reply with `action: "answer"` and the choice in `notes`:

~~~json
{"taskId": "W1", "version": 1, "runId": "r-1", "action": "answer", "notes": "displayName"}
~~~

`answer` continues the same session/workspace and drains queued messages. If options were given, a
value outside them is rejected with `TASK_INVALID_INPUT`. `answer` handles a runtime question;
`resolve` handles a pre-launch gate.

## Independent follow-ups

A follow-up reads an already successful task's frozen report in a new, independent task. It is not
a dependency and never reopens or changes the source task.

Submit form (same plan and scope as the source):

~~~json
{
  "taskId": "W4",
  "taskName": "Explain W1 cache invalidation",
  "prompt": "Using the frozen report, list the invalidation triggers.",
  "acceptance": "Triggers are traced to the report; no code changes.",
  "workspace": {"mode": "existing", "cwd": "/abs/project"},
  "writePaths": [],
  "followUp": {"taskId": "W1", "version": 2, "runId": "r-7"}
}
~~~

The ledger verifies that exact successful version in the same plan/scope, freezes its title,
conclusion, verification, evidence, and the needed report excerpt into the new task's prompt or
notes, and gives it a fresh `taskId`. `followUp` records the source and does not appear in
`dependsOn`. Write scope stays explicit and must be `[]`. Do not combine `verificationKey` with
`gate` or `followUp`.

Terminal tasks can also be asked through `worker_send`, but only with an idempotency key:

~~~json
{"planId": "checkout-1", "to": ["W1"], "text": "Explain the cache triggers.", "followUpId": "fu-cache-1"}
~~~

- `followUpId` is required when the target is a terminal task or `@idle`. The same key with the
  same request returns the same new identity; reusing a key with different text conflicts instead
  of silently reusing it. A missing key starts nothing.
- Each result reports the new task identity or a skip reason.
- `@idle` selects successful `review`/`accepted` tasks in the same plan with no active native run,
  excluding queued tasks and tasks that were themselves created by an automatic follow-up
  dispatch. Each match gets its own independent read-only follow-up.
- The follow-up runs in the source task's execution project with `writePaths: []` and receives the
  frozen report as context. It does not auto-resume a writable native session.
- If the source worktree was cleaned or is gone, the follow-up falls back to the same execution
  project's current root as read-only context; it never creates a new worktree or re-runs setup.
- Child workers use `mail.mjs send '<target>' '<message>'` with one target string (a task id or a
  group selector) only for guidance to active tasks; they cannot pass an array, start follow-ups,
  or target `@idle`.

## Grouped messages

`worker_send.to` is a string array of task ids and selectors. The child `mail.mjs send` accepts one
target string with the same selector syntax (except `@idle`). All recipients must be in the same
parent session, project, and plan.

| Selector | Recipients |
| --- | --- |
| `W1` | that task |
| `@all` | every active task in the plan |
| `@idle` | successful `review`/`accepted` tasks with no active native run; never queued or auto-follow-up tasks |
| `@pi`, `@codex`, `@agy`, `@codex-magpie`, `@geminidock` | tasks whose active run uses that engine |
| `@worktree:<workerId>` | tasks in the same actual directory as that worker; `<workerId>` is the Worker record id, not a task id |

The sender is always excluded. Overlapping selectors are deduplicated. Group selectors address
active tasks only; the response lists each delivery (`queued`/`delivery`) or skip reason per
recipient, and one failure does not cancel the others. Ordinary running tasks keep the original
steering/queue behavior. A terminal task is only reachable through `followUpId`, never as a plain
message.

~~~json
{"planId": "checkout-1",
 "to": ["@codex", "@worktree:6f1d2c3a-9b7e-4d21-8a55-0c3e5f7a91bd", "W3"],
 "text": "Use contract v2."}
~~~

## Start-failure breaker and recovery

A real start failure is a native launch that fails before the run produces output or takes a step.
It is recorded as a real attempt: the task stays in `review` with that attempt's non-null `runId`,
so the failure and its configuration remain in history. The breaker counts consecutive such
failures for one task (`startFailures`). Configuration errors, workspace preparation failures,
repeated pump, queueing, quota, and execution failures do not count.

After three consecutive real start failures the task keeps its id and the persistent breaker blocks
recovery until `reopen: true`. Recover with `rework`, the current `version`, and the failed
attempt's non-null `runId`. `reopen` is a field on `retry`/`rework`, not a separate action:

~~~json
{"taskId": "W2", "version": 3, "runId": "r-9", "action": "rework",
 "mode": "fresh", "reopen": true, "notes": "third native start failure; retry explicitly"}
~~~

`rework` bumps the version, preserving prior attempts. If the attempt never actually started,
prefer `mode: "fresh"`. Without `reopen: true` the third-failure rework stays blocked. Do not
auto-retry after the limit.

`retry` with `runId: null` is only for an undispatched/blocked task that has no attempt yet, such
as an unresolved scheduling block. To change engines/config after a failure, pass `configId` on the
recovery action; it keeps the original submission identity and records the configuration in
attempt history. `rework` with `configId` forces `mode: "fresh"`:

~~~json
{"taskId": "W2", "version": 1, "runId": "r-9", "action": "rework",
 "mode": "fresh", "configId": "codex-2",
 "notes": "execution failed; redo on another config"}
~~~

`retry` is for a not-started/blocked task; `rework` is for a failed attempt. `summary.next` and the
failure notification give the concrete next step. Unresolved gates and the breaker cannot be
bypassed by resubmitting the task or by a follow-up.

Use the `runId` the task actually reports. A real start failure leaves the task in `review` with a
non-null `runId`; recovery uses `rework` with that id. `retry` with `runId: null` only applies when
no attempt was dispatched yet.

## Automatic cross-session worktree fallback

After owner availability, concurrency, profile, and quota checks pass, dispatch may promote a
queued `existing` writer at a primary Git project root into a plugin-created worktree. It does this
only when the request has non-empty,
in-root relative `writePaths`, no native resume identity, and an actually occupying run from another
parent session in the same logical target project holds an overlapping path. The promotion reuses
the Worker and run identities, pins the source checkout's current `HEAD`, keeps `setup` off, and
records the actual workspace/cwd before launch. Dirty source files are allowed as input but are
excluded from the new worktree; the Worker prompt states the actual cwd, base commit, and that
exclusion. In the task graph only independent tasks are eligible: no upstream `dependsOn`, no
downstream consumers in the shared parent/project scope across plans, no `verificationKey`, and
no `followUp` source. Tasks with upstream or downstream links stay on the existing lock/handoff
path so verified artifacts are not discarded. Before creating or mutating an auto worktree,
dispatch rechecks the live target project mapping, write-path containment, and task preflight;
after creation it persists the actual workspace and re-enters selection so AGY quota/model
decisions, FIFO admission, and pre-launch validation run again without a promotion loop. A
source-detectable escape, including one through a symlink, keeps the run queued on the ordinary
lock path. If only the newly created checkout exposes a committed symlink escape, promotion fails
with `WORKTREE_WRITE_ESCAPE`; dispatch removes the unstarted worktree when possible, or records the
actual workspace on the Worker and task attempt so normal `worker_cleanup` can manage it.
Cancellation while creation is in flight follows the same remove-or-record handling without
launching.

Same-session occupancy, mixed conflicts with a same-session or different-project holder, concurrency
or AGY quota gates, a paused owner, Magpie profile mismatch, read-only/disjoint paths, earlier FIFO
reservations alone, already-worktree runs, non-Git or linked-worktree targets, subdirectory cwd,
and source-detectable absolute, escaping, or symlink-escaping write paths stay on the ordinary
queue/lock path. Explicit GeminiDock OS-lock acquisition happens after an automatic promotion, not
before it, and an already accepted queued run is not discarded because its config was later
disabled. Continue rework keeps the promoted worktree; fresh rework starts from the original task
request and re-evaluates promotion.

## Worktree setup and ports

Automatic setup is opt-in per task with `setup: true`, and only for a newly created `worktree`:

~~~json
{"mode": "worktree", "projectId": "proj-b", "baseRef": "main", "setup": true}
~~~

The target source repository may carry a local, untracked preset at
`<git-common-dir>/info/cloudcli-worker.json` (read from the source repo, never executed from the
checked-out content):

~~~json
{
  "copy": ["config/local.json"],
  "setup": "scripts/worker-setup.sh",
  "cleanup": "scripts/worker-cleanup.sh",
  "port": true,
  "env": {"NODE_ENV": "test"}
}
~~~

- `copy` paths are relative to the source root and are copied after the worktree exists. A source
  must be a regular file (no symlink), the target must not already exist, and both source and
  target must be gitignored; otherwise preparation fails.
- `setup` runs in the worktree after creation; `cleanup` runs before the plugin removes it.
- `env` is injected only into the setup/cleanup scripts and is never written to the ledger.
- Scripts receive `CLOUDCLI_WORKTREE`, `CLOUDCLI_PROJECT_ROOT`, and `CLOUDCLI_WORKER_ID`.
- With `port: true` the plugin allocates a free `PORT`, exports it to the scripts, and exposes it as
  `workspace.port` so the task can use it.
- Without `setup: true` the previous behavior is unchanged. With `setup: true`, a missing or invalid
  preset is an error, and a failed copy/setup/cleanup is reported in the run reason; there is no
  silent fallback.

## Local cross-project workspaces

`CLOUDCLI_PROJECTS_FILE` lists local project directories. When supported,
`worker_context({view: "projects"})` returns only the enabled targets; use the returned id as
`workspace.projectId`.

~~~json
{"mode": "existing", "projectId": "proj-b"}
~~~

The target directory comes from the local project registry. `owner.projectId` and
`parentSessionId` still identify the source project/session, so the task, notifications, and
acceptance stay with the parent. A blocked target id is rejected with a `WorkerFailure`.

- The caller resolves the target project path before workspace resolution; the owner scope never
  changes.
- Two tasks whose actual target paths collide serialize on overlapping `writePaths` unless the
  automatic cross-session fallback above gives an eligible writer its own worktree.
- A read-only report may cross projects. For a write task, the commit and content must be
  verifiable in the target repository; a commit from a completely unrelated repository cannot be
  used directly as the target baseline. Cross-project dependencies need an explicit accepted
  artifact (path plus commit).
- Context is isolated: only the frozen accepted report crosses projects. Verification caches are
  keyed per target project and are not shared.
- A read-only report may cross projects. Write-artifact verification rules are unchanged.

## Old-host compatibility

- Use `view: "projects"` only when the tool accepts it; otherwise keep an explicit existing `cwd`.
- If `gate`, `followUp`, a group selector, or `followUpId` is rejected, do not retry the same
  payload and do not fake the feature. Ask in the parent turn, dispatch a normal read-only task, or
  send to one task id according to the existing host rules.
- The legacy plain `WORKER_ASK` line remains valid for old hosts.

## Waiting, drift, and stop

- A soft reminder first fires at 600 seconds or 20 steps, then every 600 seconds while delivered; it
  never auto-stops. Check for new valid output; running status, step count, and a live process are
  not progress.
- On drift during an active run, `worker_cancel` the actual `workerIds` with `pause: false` and
  confirm the run stopped before deciding: `rework` creates the next attempt, while `abandon` closes
  that side branch (stops its run, invalidates downstream) and is not a rework. A terminal `review`
  result goes straight to `rework`/`abandon`; `handoff` only adds artifacts/notes to the same
  attempt. Never start a second run beside an unconfirmed stop. Legacy uses `worker_cancel` then
  `worker_resume`.
- Use `worker_wait` only when the user explicitly asks to wait this turn, as a single call at or
  below 25 seconds. Do not sleep or poll.
- When only waiting remains, record status/reminders and make `worker_yield` the last call. If
  accepted, end the turn and wake on the notification. On `YIELD_DEFERRED`, handle the user's input,
  then retry. If the host does not support it or gives no handoff, end with a short status.
- After a Stop, wait for explicit continuation; do not resume an `unknown` run or an unconfirmed
  cancellation.
