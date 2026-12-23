import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import { WorkerService } from "../server/service.js";
import { migrateLegacySettings } from "../server/settings.js";
import { createService, owner, temporaryRoot } from "./helpers.js";

test("plans preserve Markdown and isolate parent/project scopes without execution side effects", (t) => {
  let now = Date.parse("2026-11-02T00:00:00.000Z");
  const events: unknown[] = [];
  const { service, project } = createService(t, temporaryRoot("worker-plans-"), {}, {
    now: () => now,
    onEvent: (event) => events.push(event),
  });
  const before = service.state();
  assert.equal(service.context("owner-1").plan, null);

  const content = "# 当前目标\n\n- W1: 接口待验收\n- W2: 依赖 W1，产物尚未进入工作区\n\n    保留缩进与末尾换行\n";
  const saved = service.savePlan("owner-1", content);
  assert.deepEqual(saved, { content, updatedAt: new Date(now).toISOString() });
  assert.deepEqual(service.context("owner-1").plan, saved);

  now += 1000;
  const revised = service.savePlan("owner-1", content.replace("接口待验收", "接口已验收"));
  assert.deepEqual(service.context("owner-1").plan, revised);
  assert.notEqual(revised.updatedAt, saved.updatedAt);
  assert.equal(revised.content, content.replace("接口待验收", "接口已验收"));

  service.registerOwner({ ...owner(project), id: "other-parent", parentSessionId: "parent-2" }, "parent-token");
  service.registerOwner({ ...owner(project), id: "other-project", projectId: "project-2" }, "project-token");
  for (const id of ["other-parent", "other-project"]) {
    assert.equal(service.context(id).plan, null);
    const isolated = service.savePlan(id, "# " + id);
    assert.deepEqual(service.context(id).plan, isolated);
    assert.deepEqual(service.context("owner-1").plan, revised);
  }

  assert.deepEqual(service.state(), before);
  assert.deepEqual(events, []);
  assert.deepEqual(fs.readdirSync(project), []);
});

test("existing databases gain plan storage and retain it across restart and owner replacement", async (t) => {
  const root = temporaryRoot("worker-plan-restart-");
  const options = {
    dataDirectory: path.join(root, "data"),
    environment: { HOME: path.join(root, "home") },
  };
  let service = new WorkerService(options);
  t.after(async () => {
    await service.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const originalOwner = owner(root);
  service.registerOwner(originalOwner, "first-token");
  service.updateSettings(migrateLegacySettings({}));
  service.updateSettings({ concurrency: { pi: 1 } });
  await service.close();

  // An existing installation has all its previous tables, but no plans table yet.
  const legacy = new Database(path.join(options.dataDirectory, "worker.db"));
  legacy.exec("DROP TABLE plans");
  legacy.close();
  service = new WorkerService(options);
  service.recoverFromDisk();
  service.registerOwner(originalOwner, "second-token");
  assert.deepEqual(service.settings().concurrency, {
    dsh: 1,
    pi: 1,
    codex: 3,
    "codex-magpie": 1,
    agy: 1,
    geminidock: 1,
  });
  assert.equal(service.context(originalOwner.id).plan, null);
  const saved = service.savePlan(originalOwner.id, "# 已验收\n\nW1 的验证通过；W2 仍需确认产物位置。\n");
  await service.close();

  service = new WorkerService(options);
  service.recoverFromDisk();
  service.registerOwner({ ...originalOwner, id: "new-owner", appServerInstanceId: "new-app" }, "new-token");
  assert.deepEqual(service.context("new-owner").plan, saved);
  const revised = service.savePlan("new-owner", saved.content + "\nW2 产物已进入工作区。\n");
  assert.deepEqual(service.context("new-owner").plan, revised);
  assert.deepEqual(service.settings().concurrency, {
    dsh: 1,
    pi: 1,
    codex: 3,
    "codex-magpie": 1,
    agy: 1,
    geminidock: 1,
  });
  assert.deepEqual(service.state().workers, []);
});

test("incremental task plan save updates only the matched section and preserves other Markdown and fences", (t) => {
  let now = Date.parse("2026-11-03T00:00:00.000Z");
  const { service, project } = createService(t, temporaryRoot("worker-plan-inc-"), {}, {
    now: () => now,
  });

  // Missing plan rejects without writing.
  assert.throws(
    () => service.savePlan("owner-1", "- 进度：执行中", "W1"),
    /尚无已保存计划/,
  );
  assert.equal(service.context("owner-1").plan, null);

  const initial = [
    "# 当前目标：长计划增量更新",
    "",
    "## 计划阶段",
    "- 方案规模：小。",
    "```markdown",
    "## W1：示例伪标题",
    "- 不应参与定位或冲突",
    "```",
    "",
    "## W1：后端增量替换",
    "- 依赖：无",
    "### 备注",
    "- 旧细节",
    "~~~markdown",
    "## W2：正文示例伪标题",
    "~~~",
    "- 进度：执行中",
    "",
    "## W10：不应被 W1 前缀误匹配",
    "- 进度：待派发",
    "",
    "## W2：技能与测试",
    "- 依赖：W1",
    "- 进度：待派发",
    "",
    "# 已完成目标",
    "- W0：历史记录保留原样",
    "",
  ].join("\n");
  const saved = service.savePlan("owner-1", initial);

  now += 1000;
  const updatedW1 = service.savePlan(
    "owner-1",
    "- 依赖：无\n- 关联与进度：w-1 / r-1，已验收\n- 证据：plans.test.ts 通过\n",
    "W1",
  );
  assert.notEqual(updatedW1.updatedAt, saved.updatedAt);
  const expectedAfterW1 = [
    "# 当前目标：长计划增量更新",
    "",
    "## 计划阶段",
    "- 方案规模：小。",
    "```markdown",
    "## W1：示例伪标题",
    "- 不应参与定位或冲突",
    "```",
    "",
    "## W1：后端增量替换",
    "- 依赖：无",
    "- 关联与进度：w-1 / r-1，已验收",
    "- 证据：plans.test.ts 通过",
    "",
    "## W10：不应被 W1 前缀误匹配",
    "- 进度：待派发",
    "",
    "## W2：技能与测试",
    "- 依赖：W1",
    "- 进度：待派发",
    "",
    "# 已完成目标",
    "- W0：历史记录保留原样",
    "",
  ].join("\n");
  assert.equal(updatedW1.content, expectedAfterW1);

  // Updating W2 stops at parent heading `# 已完成目标` and allows `###` subheadings + fenced examples.
  now += 1000;
  const updatedW2 = service.savePlan(
    "owner-1",
    "- 依赖：W1\n### 验证\n```markdown\n## W9：示例\n```\n- 进度：执行中",
    "W2",
  );
  assert.ok(
    updatedW2.content.includes(
      "## W2：技能与测试\n- 依赖：W1\n### 验证\n```markdown\n## W9：示例\n```\n- 进度：执行中\n\n# 已完成目标\n- W0：历史记录保留原样\n",
    ),
  );
  assert.ok(updatedW2.content.includes("## W10：不应被 W1 前缀误匹配\n- 进度：待派发\n"));

  // Unknown taskId and sibling/parent headings in body fail and preserve original plan.
  const beforeErrors = service.context("owner-1").plan;
  assert.throws(() => service.savePlan("owner-1", "- 进度：完成", "W99"), /未找到任务标题：W99/);
  assert.throws(() => service.savePlan("owner-1", "- 进度：完成\n## W3：越界标题", "W1"), /同级或上级标题/);
  assert.throws(() => service.savePlan("owner-1", "# 顶层标题\n- 进度：完成", "W1"), /同级或上级标题/);
  assert.deepEqual(service.context("owner-1").plan, beforeErrors);

  // CRLF line endings and inter-section blank lines are preserved verbatim.
  const crlf = "# 目标\r\n\r\n## W1：第一项\r\n- 旧内容\r\n\r\n## W2：第二项\r\n- 保持不变\r\n";
  service.savePlan("owner-1", crlf);
  const crlfUpdated = service.savePlan("owner-1", "- 新内容\n- 第二行", "W1");
  assert.equal(
    crlfUpdated.content,
    "# 目标\r\n\r\n## W1：第一项\r\n- 新内容\r\n- 第二行\r\n\r\n## W2：第二项\r\n- 保持不变\r\n",
  );

  // Duplicate task headings fail explicitly and preserve original plan.
  const duplicated = "# 目标\n\n## W1：第一处\n- a\n\n## W1: 第二处\n- b\n";
  const dupSaved = service.savePlan("owner-1", duplicated);
  assert.throws(() => service.savePlan("owner-1", "- 新内容", "W1"), /重复的任务标题（2 处）：W1/);
  assert.deepEqual(service.context("owner-1").plan, dupSaved);

  // Scope isolation across parentSessionId and projectId.
  service.registerOwner({ ...owner(project), id: "other-parent", parentSessionId: "parent-2" }, "p-token");
  service.registerOwner({ ...owner(project), id: "other-project", projectId: "project-2" }, "proj-token");
  assert.throws(() => service.savePlan("other-parent", "- 越权更新", "W1"), /尚无已保存计划/);
  service.savePlan("other-project", "# 另一个项目\n\n## W1：独立任务\n- 旧内容\n");
  const otherUpdated = service.savePlan("other-project", "- 仅更新该项目", "W1");
  assert.equal(otherUpdated.content, "# 另一个项目\n\n## W1：独立任务\n- 仅更新该项目\n");
  assert.deepEqual(service.context("owner-1").plan, dupSaved);
});

test("incremental task plan save strictly matches ## headings and rejects unclosed fences that could swallow following tasks", (t) => {
  let now = Date.parse("2026-11-04T00:00:00.000Z");
  const { service } = createService(t, temporaryRoot("worker-plan-fence-"), {}, {
    now: () => now,
  });

  // `### W2` handoff subheading inside W1 must not conflict with `## W2`, and `#`/`##` remain boundaries.
  const withSubheading = [
    "# W2：顶层总目标（不应与二级任务冲突）",
    "",
    "## W1：后端",
    "- 进度：已完成",
    "### W2：交接给下游",
    "- 产物：server/service.ts",
    "### W3：仅三级子节",
    "- 不应作为二级任务被定位",
    "",
    "## W2：测试",
    "- 依赖：W1",
    "- 进度：待派发",
    "",
    "# 已完成目标",
    "- W0：归档",
    "",
  ].join("\n");
  service.savePlan("owner-1", withSubheading);

  now += 1000;
  const updatedW2 = service.savePlan("owner-1", "- 依赖：W1\n- 进度：执行中", "W2");
  assert.ok(updatedW2.content.includes("### W2：交接给下游\n- 产物：server/service.ts\n"));
  assert.ok(updatedW2.content.includes("## W2：测试\n- 依赖：W1\n- 进度：执行中\n\n# 已完成目标\n- W0：归档\n"));
  assert.throws(() => service.savePlan("owner-1", "- 进度：更新", "W3"), /未找到任务标题：W3/);

  // Incremental body with an unclosed fenced block on W1 must be rejected so W2 is not swallowed.
  const beforeBodyFence = service.context("owner-1").plan;
  assert.throws(
    () => service.savePlan("owner-1", "- 进度：完成\n```markdown\n未闭合示例", "W1"),
    /未闭合的代码围栏/,
  );
  assert.throws(
    () => service.savePlan("owner-1", "- 进度：完成\n~~~text\n未闭合波浪围栏", "W1"),
    /未闭合的代码围栏/,
  );
  assert.deepEqual(service.context("owner-1").plan, beforeBodyFence);
  assert.ok(service.context("owner-1").plan!.content.includes("## W2：测试\n- 依赖：W1\n- 进度：执行中"));

  // Existing full plan with an unclosed fence inside W1 remains saveable in full, rejects ambiguous W1 update,
  // and still allows unambiguous incremental updates to earlier tasks before the open fence.
  const legacyOpenFence = [
    "# 当前目标",
    "",
    "## W0：前置正常任务",
    "- 进度：待验收",
    "",
    "## W1：历史未闭合围栏",
    "- 进度：执行中",
    "```markdown",
    "忘记闭合的示例",
    "",
    "## W2：被未闭合围栏吞入的后续任务",
    "- 进度：必须保留",
    "",
  ].join("\n");
  const savedLegacy = service.savePlan("owner-1", legacyOpenFence);
  assert.equal(savedLegacy.content, legacyOpenFence);
  assert.throws(() => service.savePlan("owner-1", "- 进度：已修复", "W1"), /未闭合的代码围栏/);
  assert.deepEqual(service.context("owner-1").plan, savedLegacy);

  now += 1000;
  const updatedW0 = service.savePlan("owner-1", "- 进度：已验收", "W0");
  assert.equal(
    updatedW0.content,
    legacyOpenFence.replace("- 进度：待验收", "- 进度：已验收"),
  );
});
