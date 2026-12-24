import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const pluginDirectory = fileURLToPath(new URL('..', import.meta.url));
const repositoryRoot = path.resolve(pluginDirectory, '../..');

function read(relativePath: string): string {
    return readFileSync(path.join(repositoryRoot, relativePath), 'utf8');
}

const entry = read('plugins/worker/CLOUDCLI-WORKERS.md');
const skill = read('plugins/worker/skills/cloudcli-workers/SKILL.md');
const routing = read('plugins/worker/skills/cloudcli-workers/references/routing.md');
const workflows = read('plugins/worker/skills/cloudcli-workers/references/workflows.md');
const coordination = read('plugins/worker/skills/cloudcli-workers/references/coordination.md');
const legacy = read('plugins/worker/skills/cloudcli-workers/references/legacy.md');
const references = [routing, workflows, coordination, legacy];
const pluginDocs = read('docs/worker-plugin.md');
const taskTools = [
    'worker_task_submit',
    'worker_task_update',
    'worker_task_snapshot',
    'worker_task_result',
];

// Coverage layers: semantic tests pin each behavior to the file that owns it (resident entry ->
// compact core skill -> on-demand references -> legacy). The byte ceiling always runs; token
// measurement runs only when the benchmark tokenizer is installed.

test('entry: enforced delegation, disabled, and MCP fallback', () => {
    assert.match(entry, /parent only plans, decomposes, dispatches, manages, and accepts/i);
    assert.match(entry, /Every coding or style edit[\s\S]*belongs to Workers/i);
    assert.match(entry, /assign Worker rework[\s\S]*scoped Worker task/i);
    assert.match(entry, /Never load a disabled skill/i);
    assert.match(entry, /skills\/cloudcli-workers\/SKILL\.md/);
    assert.match(entry, /MCP tools are available/i);
    assert.match(entry, /project Workers are explicitly disabled/i);
    assert.match(entry, /Existing Workers remain manageable/i);
    assert.ok(!entry.includes('capabilities'), 'graph probing belongs in the core');
    assert.ok(!entry.includes('worker_task_'), 'schema details belong in the core');
    assert.ok(!entry.includes('compact'), 'legacy probing belongs in the core');
    assert.ok(!/standalone/i.test(entry), 'install fallback belongs in the core');
});

test('core: one gate, worker_list views, and a direct batch submit', () => {
    for (const tool of taskTools) {
        assert.ok([skill, ...references].join('\n').includes(tool), `missing ${tool} in skill docs`);
    }
    const capabilityChecks = skill.match(/view:\s*["']capabilities["']/gi) ?? [];
    assert.equal(capabilityChecks.length, 1, 'probe capabilities exactly once after choosing delegation');
    assert.match(skill, /All four `worker_task_\*` tools present/i);
    assert.match(skill, /projectWorkers\.enabled === false/);
    assert.match(skill, /capabilities\.taskGraph === true/);
    assert.match(skill, /MCP\/dispatch failure[\s\S]*Worker management[\s\S]*never take over/i);
    assert.match(skill, /worker_list[\s\S]*view:\s*["']counts["'][\s\S]*totals/i);
    assert.match(skill, /view:\s*["']compact["'][\s\S]*items/i);
    assert.match(skill, /never poll/i);
    assert.match(
        skill,
        /`gate`\/`followUp`,\s+terminal `worker_send`,\s+cross-project → `references\/coordination\.md`/,
    );
    assert.match(skill, /`verificationKey` \(not with\s+`gate`\/`followUp`\)/);
    assert.match(skill, /`worker_send`[^\n]*terminal needs `followUpId`/);
    assert.doesNotMatch(skill, /After the gate, call/);

    // Old tool list and schema fallbacks stay in the on-demand legacy reference.
    assert.match(legacy, /old tool list/i);
    assert.match(legacy, /projectWorkers\.enabled === false/);
    assert.match(
        legacy,
        /call\s+`worker_context` first \(`view: "compact"` when supported\), then[\s\S]*`projectWorkers\.enabled === false`/i,
    );
    assert.match(legacy, /old schema lacks `capabilities`/i);
    assert.match(legacy, /tool presence alone[\s\S]*batch support/i);
    assert.match(skill, /old tool list[\s\S]*references\/legacy\.md/i);
    assert.match(skill, /existing Markdown plan/i);
    assert.match(skill, /old host/i);

    // Normal sessions submit once after the gate; snapshot/full context is recovery-only.
    assert.match(workflows, /submit the batch directly after the gate/i);
    assert.match(workflows, /worker_task_snapshot[\s\S]*full `worker_context`[\s\S]*recovery/i);
    assert.match(skill, /worker_task_submit/);
    assert.match(skill, /plan_review/);
    assert.match(skill, /worker_yield/);
    assert.match(skill, /artifacts/);
    assert.match(workflows, /allowDirtySource/);
    for (const field of [
        'planId',
        'baseline',
        'constraints',
        'checks',
        'taskId',
        'taskName',
        'prompt',
        'acceptance',
        'workspace',
        'writePaths',
        'dependsOn',
        'taskRole',
        'configId',
        'verificationKey',
    ]) {
        assert.ok(skill.includes(field), `routine submit brief on the homepage is missing ${field}`);
    }
    assert.ok(!/task fields:\s*`?references/i.test(skill), 'routine brief fields must not require a reference read');
});

test('task identity: stable across plans, rework accepts accepted and keeps the ID', () => {
    assert.match(routing, /Task IDs are stable across the parent\/project scope for all plans/i);
    assert.match(workflows, /Task IDs are stable across the parent\/project scope, not just one plan/i);
    assert.match(workflows, /`rework`: `review` or `accepted`/i);
    assert.match(workflows, /same `taskId`/i);
    assert.match(workflows, /increments the version/i);
    assert.match(workflows, /unrelated task gets a new ID/i);
    assert.match(workflows, /accepted version may still be reworked in place/i);
    assert.match(skill, /`rework` \(`review`\/`accepted`; same `taskId`, version \+ 1, invalidates\s+downstream\)/i);
    assert.ok(!skill.includes('later changes need a new `taskId`'));
});

test('handoff and upstream invalidation keep one task and review the new version', () => {
    assert.match(skill, /`handoff` \(same task\/version\/run; adds artifacts\/notes; no new run\)/i);
    assert.match(workflows, /old receipt must not release/i);
    assert.match(workflows, /B becomes `review` with a bumped version/i);
    assert.match(workflows, /explicitly `reuse` B's prior result or `rework` it under the same `taskId`/i);
    assert.match(workflows, /same `taskId`; do not create a new ID/i);
    assert.match(workflows, /`reuse`: `waiting`\/`ready`\/`review`/i);
    assert.match(workflows, /`handoff`[\s\S]*same\s+`taskId`\/`version`\/`runId`/i);
    assert.match(workflows, /new attempt\s+or run/i);
});

test('child handoff limits and main-agent ownership stay in the core', () => {
    assert.match(skill, /do not recursively delegate/i);
    assert.match(skill, /do not commit, merge, or push/i);
    assert.match(skill, /do not clean\s+worktrees/i);
    assert.match(skill, /run long commands in the background/i);
    assert.match(skill, /keep one synchronous wait at or below 60\s+seconds/i);
    assert.match(skill, /report changes, commands, results, and artifact paths/i);
    assert.match(workflows, /one synchronous\s+wait at or below 60\s+seconds/i);
    assert.match(
        skill,
        /Parent: planning, architecture, decomposition, plan review, Worker management,[\s\S]*integration,[\s\S]*acceptance from actual diffs\/logs\/artifacts/i,
    );
    assert.match(skill, /Workers: all source\/style edits, builds, tests,\s+browser\/render checks/i);
    assert.match(skill, /no exceptions/i);
    assert.match(skill, /integration\/conflict edits → rework or scoped task/i);
    assert.match(skill, /Split\s+independently acceptable results/i);
    assert.match(skill, /don't force roles/i);
    assert.match(skill, /one writer per shared\s+contract/i);
    assert.match(skill, /read-only `code_review`/i);
    assert.match(skill, /clean only\s+plugin-created, stopped, clean, unoccupied worktrees/i);
});

test('drift, abandon, handoff, and invalidated CAS stay explicit', () => {
    assert.match(
        coordination,
        /worker_cancel` the actual `workerIds`[\s\S]*pause: false`[\s\S]*confirm the run stopped/i,
    );
    assert.match(skill, /drift → cancel, confirm stop, then rework\/abandon/i);
    assert.match(skill, /after a Stop, wait for\s+explicit continuation/i);
    assert.match(skill, /never resume `unknown`\/unconfirmed runs/i);
    assert.match(workflows, /`abandon`[\s\S]*closes that side branch/i);
    assert.match(workflows, /invalidated current version may have no run[\s\S]*runId: null`/i);
    assert.match(workflows, /path plus the commit that contains\s+it/i);
    assert.match(workflows, /actual cwd[\s\S]*repository subdirectory[\s\S]*target repo/i);
    assert.match(workflows, /full commit OID for that attempt/i);
    assert.match(workflows, /runId: null`/i);
});

test('decision ack failure and full/view precedence stay unambiguous', () => {
    assert.match(workflows, /successful update[\s\S]*ack\.acknowledged[\s\S]*false[\s\S]*do not retry the\s+decision/i);
    assert.match(workflows, /standalone `worker_ack`[\s\S]*verified event[\s\S]*actually handled/i);
    assert.match(workflows, /full: true[\s\S]*wins/i);
    assert.match(skill, /Evidence\s+sufficient: skip `worker_task_result`/i);
    assert.match(skill, /insufficient: `worker_task_result` `view: "compact"`/i);
    assert.match(skill, /worker_task_update` carries `view: "compact"` \+ matching terminal `eventId`/i);
    assert.match(skill, /successful update still applied the decision[\s\S]*don't redo/i);
    assert.match(skill, /standalone `worker_ack`[\s\S]*verified event still needs a receipt/i);
    assert.match(pluginDocs, /成功后即使该值为 `false`，决策也已生效，[\s\S]*不要重试/i);
    assert.match(pluginDocs, /full: true`[\s\S]*与 `view` 同传时优先/i);
});

test('approved task-panel design is linked by a repository-relative image', () => {
    const images = [...pluginDocs.matchAll(/!\[[^\]]*\]\(([^)]+)\)/g)].map((match) => match[1]);
    assert.ok(images.includes('design/worker-task-list.png'), 'missing the approved panel image link');
    assert.ok(
        existsSync(path.join(repositoryRoot, 'docs', 'design', 'worker-task-list.png')),
        'the linked design asset must exist',
    );
});

test('batch Markdown is minimal while the old protocol stays on demand', () => {
    assert.match(workflows, /write only the goal and\s+decisions with reasons/i);
    assert.match(workflows, /do not copy versions, status, dependencies, evidence, or run IDs/i);
    assert.match(workflows, /do not\s+save after every submit\/ack\/update/i);
    assert.doesNotMatch(workflows, /Status\/version:/);
    assert.match(legacy, /worker_plan_save/);
    assert.match(legacy, /worker_start/);
    assert.match(legacy, /worker_resume/);
    assert.match(legacy, /requestId/);
    assert.match(legacy, /timeoutSeconds/);
    assert.match(legacy, /Status\/version:/);
    assert.match(legacy, /old host without the batch tools or when continuing a plan/i);
});

test('layering: core skill indexes rare flows instead of carrying them', () => {
    for (const reference of [
        'references/routing.md',
        'references/workflows.md',
        'references/coordination.md',
        'references/legacy.md',
    ]) {
        assert.ok(skill.includes(reference), `core skill must index ${reference}`);
    }
    for (const rare of [
        'WORKER_ASK',
        'TASK_GATE_PENDING',
        'startFailures',
        '@worktree:',
        'info/cloudcli-worker.json',
        'reopen',
    ]) {
        assert.ok(!skill.includes(rare), `${rare} belongs in an on-demand reference`);
        assert.ok(references.some((doc) => doc.includes(rare)), `${rare} must stay documented`);
    }
    assert.match(coordination, /## Waiting, drift, and stop/);
    assert.match(legacy, /## Old tool list gate/);
    assert.match(workflows, /worker_list\(\{ view: "counts" \}\)/);
});

test('auto-worktree fallback distinguishes source and committed symlink escapes', () => {
    assert.match(
        coordination,
        /source-detectable escape, including one through a symlink, keeps the run queued[\s\S]*committed symlink escape,[\s\S]*WORKTREE_WRITE_ESCAPE/i,
    );
    assert.match(
        coordination,
        /removes the unstarted worktree when\s+possible,[\s\S]*worker_cleanup/i,
    );
    assert.match(
        coordination,
        /source-detectable absolute, escaping, or symlink-escaping write paths stay on the ordinary\s+queue\/lock path/i,
    );
});

test('auto-worktree docs require independent tasks and revalidation before launch', () => {
    for (const reference of references) {
        assert.match(reference, /upstream/i, 'worktree guidance must exclude upstream links');
        assert.match(reference, /downstream/i, 'worktree guidance must exclude downstream links');
        assert.match(reference, /independent/i, 'worktree guidance must qualify eligibility');
    }
    assert.match(coordination, /no upstream `dependsOn`/i);
    assert.match(coordination, /downstream consumers/i);
    assert.match(coordination, /re-enters selection/i);
    assert.match(coordination, /AGY quota\/model/i);
    assert.match(pluginDocs, /`dependsOn`/);
    assert.match(pluginDocs, /下游消费者/);
    assert.match(pluginDocs, /`verificationKey`/);
    assert.match(pluginDocs, /`followUp`/);
    assert.match(pluginDocs, /复核目标项目映射/);
    assert.match(pluginDocs, /preflight/);
    assert.match(pluginDocs, /重新\s*进入调度选择/);
    assert.match(pluginDocs, /含已排队任务）继续/);
});

test('GeminiDock docs cover capability, global lock, CLI, routing, and silent reminders', () => {
    assert.match(pluginDocs, /CLOUDCLI_ENABLE_GEMINIDOCK_WORKER/);
    assert.match(pluginDocs, /CLOUDCLI_GEMINIDOCK_PATH/);
    assert.match(pluginDocs, /geminidockEnabled/);
    assert.match(pluginDocs, /cloudcli-geminidock-worker\.lock/);
    assert.match(pluginDocs, /提升之后、实际派发前获取 OS 锁/);
    assert.match(pluginDocs, /`@geminidock`/);
    assert.match(pluginDocs, /geminidock --dir/);
    assert.match(pluginDocs, /--brief/);
    assert.match(pluginDocs, /--allow-folder-menu/);
    assert.match(pluginDocs, /--conv-id/);
    assert.match(pluginDocs, /--model/);
    assert.match(pluginDocs, /--timeout/);
    assert.match(pluginDocs, /GEMINI_APP_RUN_STATE_DIR/);
    assert.match(pluginDocs, /\.gemini-task/);
    assert.match(pluginDocs, /result\.md/);
    assert.match(pluginDocs, /`DONE`/);
    assert.match(pluginDocs, /conv_id/);
    assert.match(pluginDocs, /CLI 不输出 JSON 事件流/);
    assert.match(pluginDocs, /`softReminderSeconds`/);
    assert.match(pluginDocs, /墙钟时间提醒/);
    assert.match(pluginDocs, /仅将 GeminiDock 配置/);
    assert.match(pluginDocs, /历史运行仍可查看/);
    assert.match(pluginDocs, /`concurrency` 是可在设置页编辑的正整数/);
    assert.match(pluginDocs, /新增或切换为 GeminiDock 时默认为 1/);
    assert.match(pluginDocs, /各实例[\s\S]*建议设置一致/);
    assert.match(pluginDocs, /降低上限不会[\s\S]*打断已运行任务/);
    assert.doesNotMatch(pluginDocs, /`concurrency` 固定为 1/);
    assert.doesNotMatch(pluginDocs, /GeminiDock 固定 1/);
    assert.doesNotMatch(pluginDocs, /全局单槽/);
    const pluginReadme = read('plugins/worker/README.md');
    assert.match(pluginReadme, /defaults to \*\*1\*\* when added or switched/);
    assert.doesNotMatch(pluginReadme, /concurrency is fixed at/i);
});

test('budget: core skill stays within the 850 o200k_base token ceiling', (t) => {
    const tokenizer = path.join(repositoryRoot, 'scripts/worker-token-benchmark/node_modules/js-tiktoken');
    if (!existsSync(tokenizer)) {
        t.skip('js-tiktoken not installed in scripts/worker-token-benchmark; run npm install there to measure');
        return;
    }
    const cli = path.join(repositoryRoot, 'scripts/worker-token-benchmark/src/cli.mjs');
    const relative = 'plugins/worker/skills/cloudcli-workers/SKILL.md';
    const measured = JSON.parse(
        execFileSync(process.execPath, [cli, 'tokenize', '--json', relative], {
            cwd: repositoryRoot,
            encoding: 'utf8',
        }),
    ) as { encoding: string; files: Array<{ path: string; tokens: number; bytes: number }> };
    assert.equal(measured.encoding, 'o200k_base');
    const file = measured.files.find((item) => item.path === relative);
    assert.ok(file, 'tokenizer did not report the core skill file');
    t.diagnostic(`core skill o200k_base tokens=${file.tokens} bytes=${file.bytes} budget=<=850`);
    assert.ok(file.tokens <= 850, `core skill exceeds the 850-token budget (${file.tokens} tokens)`);
});

test('size: core skill stays within the 3600-byte cap (not a token count)', (t) => {
    const bytes = Buffer.byteLength(skill, 'utf8');
    t.diagnostic(`core skill bytes=${bytes} cap=<=3600`);
    assert.ok(bytes <= 3600, `core skill exceeds the 3600-byte size cap (${bytes} bytes)`);
});
