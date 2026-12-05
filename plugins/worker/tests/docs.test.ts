import assert from 'node:assert/strict';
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
const legacy = read('plugins/worker/skills/cloudcli-workers/references/legacy.md');
const pluginDocs = read('docs/worker-plugin.md');
const taskTools = [
    'worker_task_submit',
    'worker_task_update',
    'worker_task_snapshot',
    'worker_task_result',
];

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

test('core: one graph/legacy gate and a direct batch submit', () => {
    for (const tool of taskTools) assert.ok(skill.includes(tool), `missing ${tool}`);
    const capabilityChecks = skill.match(/view:\s*["']capabilities["']/gi) ?? [];
    assert.equal(capabilityChecks.length, 1, 'probe capabilities exactly once after choosing delegation');
    assert.match(skill, /When all four `worker_task_\*` tools are present in the tool list/i);
    assert.match(skill, /projectWorkers\.enabled === false/);
    assert.match(skill, /capabilities\.taskGraph === true/);
    assert.match(skill, /tool presence alone does not confirm batch support/i);
    assert.match(skill, /old tool list[\s\S]*view:\s*["']compact["'][\s\S]*when\s+supported/i);
    assert.match(skill, /Do not fail the gate because an old\s+schema lacks `capabilities`/i);
    assert.match(skill, /submit the batch directly after the gate/i);
    assert.doesNotMatch(skill, /After the gate, call/);
    assert.match(skill, /old host or an existing Markdown plan/i);
    assert.match(skill, /references\/legacy\.md/);
    assert.match(skill, /plan_review/);
    assert.match(skill, /worker_yield/);
    assert.match(skill, /allowDirtySource/);
    assert.match(skill, /artifacts/);
});

test('task identity: stable across plans, rework accepts accepted and keeps the ID', () => {
    assert.match(routing, /Task IDs are stable across the parent\/project scope for all plans/i);
    assert.match(workflows, /Task IDs are stable across the parent\/project scope, not just one plan/i);
    assert.match(workflows, /`rework`: `review` or `accepted`/i);
    assert.match(workflows, /same `taskId`/i);
    assert.match(workflows, /increments the version/i);
    assert.match(workflows, /unrelated task gets a new ID/i);
    assert.match(skill, /`rework`: `review` or `accepted`/i);
    assert.match(skill, /accepted version may be reworked in place/i);
    assert.ok(!skill.includes('later changes need a new `taskId`'));
});

test('handoff and upstream invalidation keep one task and review the new version', () => {
    assert.match(skill, /`handoff`[\s\S]*same `taskId`\/`version`\/`runId`/i);
    assert.match(skill, /no new attempt or run/i);
    assert.match(skill, /old receipt must not release/i);
    assert.match(skill, /B becomes `review` with a bumped version/i);
    assert.match(skill, /explicitly `reuse` or `rework` B's prior result under the same `taskId`/i);
    assert.match(workflows, /B becomes `review` with a bumped version/i);
    assert.match(workflows, /same `taskId`; do not create a new ID/i);
    assert.match(workflows, /`reuse`: `waiting`\/`ready`\/`review`/i);
});

test('child handoff limits and main-agent ownership stay in the core', () => {
    assert.match(skill, /do not recursively delegate/i);
    assert.match(skill, /do not commit, merge, or push/i);
    assert.match(skill, /do not\s+clean worktrees/i);
    assert.match(skill, /long commands in the background/i);
    assert.match(skill, /one synchronous wait at or below 60\s+seconds/i);
    assert.match(
        skill,
        /parent owns planning, architecture, decomposition, plan review,[\s\S]*Worker management/i,
    );
    assert.match(skill, /Workers own every source or style edit[\s\S]*tests?/i);
});

test('drift, abandon, handoff, and invalidated CAS stay explicit', () => {
    assert.match(
        skill,
        /worker_cancel` the actual `workerIds`[\s\S]*pause: false`[\s\S]*confirm the run stopped/i,
    );
    assert.match(skill, /`abandon` closes that side branch/i);
    assert.match(
        skill,
        /invalidated current version may have no run[\s\S]*runId: null`/i,
    );
    assert.match(workflows, /path plus the commit that contains\s+it/i);
    assert.match(workflows, /actual cwd[\s\S]*repository subdirectory[\s\S]*target repo/i);
    assert.match(workflows, /full commit OID for that attempt/i);
    assert.match(workflows, /`abandon`[\s\S]*closes that side branch/i);
    assert.match(workflows, /runId: null`/i);
});

test('decision ack failure and full/view precedence stay unambiguous', () => {
    for (const doc of [skill, workflows]) {
        assert.match(doc, /successful update[\s\S]*ack\.acknowledged[\s\S]*false[\s\S]*do not retry the\s+decision/i);
        assert.match(doc, /standalone `worker_ack`[\s\S]*verified event[\s\S]*actually handled/i);
        assert.match(doc, /full: true[\s\S]*wins/i);
    }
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
