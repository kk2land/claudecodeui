import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { WorkerStore } from "../server/store.js";
import { WorkerService } from "../server/service.js";
import type { WorkerConfig, WorkerNotification } from "../shared/contracts.js";
import { createService, startInput, temporaryRoot, waitStatus } from "./helpers.js";

function notification(
  id: string,
  ownerId = "owner-1",
): WorkerNotification {
  return {
    id,
    ownerId,
    workerId: "worker-" + id,
    runId: "run-" + id,
    summary: id,
    status: "completed",
    createdAt: new Date().toISOString(),
    delivery: "pending",
    batchId: null,
  };
}

test("settling pending releases the batch for the next claim", (t) => {
  const directory = temporaryRoot("worker-outbox-settle-");
  const store = new WorkerStore(directory);
  t.after(() => store.close());
  const item = notification("a");
  store.saveNotification(item);
  assert.equal(
    store.claimNotifications("owner-1", [item.id], "batch-old").length,
    1,
  );
  store.settleBatch("batch-old", "pending");
  const released = store.notification(item.id)!;
  assert.equal(released.delivery, "pending");
  assert.equal(released.batchId, null);
  assert.equal(
    store.claimNotifications("owner-1", [item.id], "batch-next").length,
    1,
  );
  assert.equal(store.notification(item.id)?.batchId, "batch-next");
});

test("notification owner rebinding remains claimable by the new owner", (t) => {
  const directory = temporaryRoot("worker-outbox-owner-");
  const store = new WorkerStore(directory);
  t.after(() => store.close());
  const item = notification("b");
  store.saveNotification(item);
  item.ownerId = "owner-2";
  store.updateNotification(item);
  assert.equal(store.claimNotifications("owner-1", [], "old-owner").length, 0);
  assert.equal(store.claimNotifications("owner-2", [item.id], "new-owner").length, 1);
});

test("settle pending does not undo ACK, held, or unknown", (t) => {
  const directory = temporaryRoot("worker-outbox-preserve-");
  const store = new WorkerStore(directory);
  t.after(() => store.close());
  const acked = notification("acked");
  const paused = notification("paused");
  const unknown = notification("unknown");
  store.saveNotification(acked);
  store.saveNotification(paused);
  store.saveNotification(unknown);
  store.claimNotifications("owner-1", [acked.id, paused.id, unknown.id], "batch");
  acked.delivery = "delivered";
  paused.delivery = "held";
  unknown.delivery = "unknown";
  store.updateNotification(acked);
  store.updateNotification(paused);
  store.updateNotification(unknown);
  store.settleBatch("batch", "pending");
  assert.equal(store.notification(acked.id)?.delivery, "delivered");
  assert.equal(store.notification(paused.id)?.delivery, "held");
  assert.equal(store.notification(unknown.id)?.delivery, "unknown");
});

test("startup holds pending notifications for a persisted paused owner", (t) => {
  const directory = temporaryRoot("worker-outbox-startup-");
  const store = new WorkerStore(directory);
  store.saveOwner({
    id: "owner-1",
    parentSessionId: "parent-1",
    projectId: "project-1",
    projectPath: directory,
    userId: null,
    appServerInstanceId: "app-1",
    paused: true,
  });
  store.saveNotification(notification("c"));
  store.close();
  const service = new WorkerService({
    dataDirectory: directory,
    environment: { HOME: path.join(directory, "home") },
  });
  t.after(() => service.close());
  service.recoverFromDisk();
  assert.equal(service.notifications()[0]?.delivery, "held");
  service.registerOwner(
    {
      id: "owner-1",
      parentSessionId: "parent-1",
      projectId: "project-1",
      projectPath: directory,
      userId: null,
      appServerInstanceId: "app-1",
      paused: true,
    },
    "owner-token",
  );
  assert.equal(service.notifications()[0]?.delivery, "held");
  assert.throws(
    () => service.claimNotifications("owner-1", [], "paused"),
    /暂停/,
  );
});

test("outbox terminal notifications read only the first non-blank line, keep short relative evidence intact, degrade unstructured results, and keep failure summary", async (t) => {
  const root = temporaryRoot("worker-outbox-summary-");
  const { service, env } = createService(t, root);

  const shortLine =
    "结论 已新增 status 视图 | 验证 node --test plugins/worker/tests/mcp.test.ts 通过 | 证据 plugins/worker/server/mcp.ts:295";
  const decoyLine =
    "结论 诱饵行 | 验证 不应选中 | 证据 不应选中";
  // Blank prefix is ignored; a later structured-looking body line must not replace the report.
  env.TEST_FINAL_TEXT = ["", "   ", shortLine, "", decoyLine, "补充细节：" + "正文内容".repeat(80)].join("\n");
  assert.ok(Array.from(env.TEST_FINAL_TEXT).length > 240);
  const structured = await service.start(
    "owner-1",
    startInput({ taskName: "structured", taskRole: "development", requestId: "sum-1" }),
  );
  await waitStatus(service, structured.worker.id, ["completed"]);
  assert.equal(
    service.notifications().find((item) => item.runId === structured.run.id)?.summary,
    shortLine,
  );
  // The full reply stays readable from the run record even though the notice is one line.
  assert.equal(
    service.get(structured.worker.id).runs.find((item) => item.id === structured.run.id)?.finalText,
    env.TEST_FINAL_TEXT,
  );

  const shortEvidence = "plugins/worker/server/mcp.ts:295, plugins/worker/server/service.ts:3989";
  env.TEST_FINAL_TEXT = `结论 ${"长结论".repeat(50)} | 验证 ${"长验证".repeat(50)} | 证据 ${shortEvidence}`;
  const overlong = await service.start(
    "owner-1",
    startInput({ taskName: "overlong", requestId: "sum-2" }),
  );
  await waitStatus(service, overlong.worker.id, ["completed"]);
  const overlongSummary =
    service.notifications().find((item) => item.runId === overlong.run.id)?.summary ?? "";
  assert.ok(Array.from(overlongSummary).length <= 240);
  assert.match(overlongSummary, /^结论 .+ \| 验证 .+ \| 证据 .+$/);
  assert.ok(overlongSummary.endsWith(`| 证据 ${shortEvidence}`), "short relative evidence must not be clipped");

  // ACP agent_message_chunk progress concatenated directly before the structured line without a newline.
  env.TEST_FINAL_TEXT =
    "Targeted regressions finished; waiting for typecheck...All checks passed." + shortLine;
  const glued = await service.start(
    "owner-1",
    startInput({ taskName: "acp glued", taskRole: "development", requestId: "sum-glued" }),
  );
  await waitStatus(service, glued.worker.id, ["completed"]);
  assert.equal(
    service.notifications().find((item) => item.runId === glued.run.id)?.summary,
    shortLine,
  );

  env.TEST_FINAL_TEXT =
    `Waiting for checks without newline...结论 ${"长结论".repeat(50)} | 验证 ${"长验证".repeat(50)} | 证据 ${shortEvidence}`;
  const gluedOverlong = await service.start(
    "owner-1",
    startInput({ taskName: "acp glued overlong", requestId: "sum-glued-overlong" }),
  );
  await waitStatus(service, gluedOverlong.worker.id, ["completed"]);
  const gluedOverlongSummary =
    service.notifications().find((item) => item.runId === gluedOverlong.run.id)?.summary ?? "";
  assert.ok(Array.from(gluedOverlongSummary).length <= 240);
  assert.match(gluedOverlongSummary, /^结论 .+ \| 验证 .+ \| 证据 .+$/);
  assert.doesNotMatch(gluedOverlongSummary, /Waiting for checks/);
  assert.ok(gluedOverlongSummary.endsWith(`| 证据 ${shortEvidence}`));

  // An unstructured first line degrades instead of borrowing a structured line from the body.
  env.TEST_FINAL_TEXT = ["Waiting for checks; details below.", decoyLine, "补充细节"].join("\n");
  const decoy = await service.start(
    "owner-1",
    startInput({ taskName: "decoy", taskRole: "development", requestId: "sum-decoy" }),
  );
  await waitStatus(service, decoy.worker.id, ["completed"]);
  assert.equal(
    service.notifications().find((item) => item.runId === decoy.run.id)?.summary,
    "结论 Waiting for checks; details below. | 验证 未提供 | 证据 未提供",
  );

  env.TEST_FINAL_TEXT = "";
  const empty = await service.start(
    "owner-1",
    startInput({ taskName: "empty", requestId: "sum-empty" }),
  );
  await waitStatus(service, empty.worker.id, ["completed"]);
  assert.equal(
    service.notifications().find((item) => item.runId === empty.run.id)?.summary,
    "结论 无最终回复（仅运行结束） | 验证 未提供 | 证据 未提供",
  );

  delete env.TEST_FINAL_TEXT;
  const resumed = await service.resume("owner-1", {
    workerId: structured.worker.id,
    prompt: "无结构化输出",
    requestId: "sum-3",
  });
  await waitStatus(service, structured.worker.id, ["completed"]);
  assert.equal(
    service.notifications().find((item) => item.runId === resumed.run.id)?.summary,
    "结论 pi answer session-fixture-1 | 验证 未提供 | 证据 未提供",
  );

  env.TEST_SCENARIO = "fail";
  const failed = await service.start(
    "owner-1",
    startInput({ taskName: "failed task", requestId: "sum-4" }),
  );
  await waitStatus(service, failed.worker.id, ["failed"]);
  assert.equal(
    service.notifications().find((item) => item.runId === failed.run.id)?.summary,
    "failed task failed: fixture pi failure",
  );
});

function summaryConfig(id: string, type: "pi" | "agy"): WorkerConfig {
  return {
    id,
    name: id,
    type,
    enabled: true,
    roles: [],
    concurrency: 2,
    hardTimeoutSeconds: 600,
    model: null,
    effort: null,
  };
}

test("AGY ACP terminal notification picks the first structured report line", async (t) => {
  const root = temporaryRoot("worker-outbox-agy-report-");
  const { service, env } = createService(t, root);
  service.updateSettings({
    configs: [summaryConfig("pi-summary", "pi"), summaryConfig("agy-summary", "agy")],
    defaultConfigId: "pi-summary",
  });

  const report =
    "结论 修复 AGY 通知摘要 | 验证 node --test plugins/worker/tests/outbox.test.ts 通过 | 证据 plugins/worker/server/service.ts:4081";
  const decoy = "结论 后续模仿报告 | 验证 不应选中 | 证据 不应选中";
  const agySummary = async (chunks: string[], requestId: string): Promise<string> => {
    // Real ACP fixture streams this run as separate agent_message_chunk frames.
    env.TEST_AGY_REPORT_CHUNKS = JSON.stringify(chunks);
    const started = await service.start(
      "owner-1",
      startInput({
        type: "agy",
        configId: "agy-summary",
        prompt: "[scenario:report-lines] do the fixture work",
        requestId,
      }),
    );
    await waitStatus(service, started.worker.id, ["completed"]);
    return service.notifications().find((item) => item.runId === started.run.id)?.summary ?? "";
  };

  // Progress line, formal report, then a format example: only the report is chosen.
  assert.equal(
    await agySummary(["正在运行定向验证…\n", report + "\n", decoy], "agy-lines"),
    report,
  );
  // A progress chunk glued to the report without a newline keeps the same-line behavior.
  assert.equal(
    await agySummary(["Targeted checks finished." + report], "agy-glued"),
    report,
  );
  // A second complete report glued to the first without a newline must neither replace the
  // report nor leak into its evidence.
  assert.equal(await agySummary([report + decoy], "agy-glued-report"), report);
  // A bare 结论 inside ordinary evidence is text, not the start of another report.
  const evidenceWord = "结论：见 plugins/worker/server/service.ts:4081";
  const worded = `结论 修复 AGY 通知摘要 | 验证 未验证 | 证据 ${evidenceWord}`;
  assert.equal(await agySummary([worded + decoy], "agy-evidence-word"), worded);
  // Without any structured line the concise first-line preview remains.
  assert.equal(
    await agySummary(["正在等待类型检查\n", "补充细节"], "agy-plain"),
    "结论 正在等待类型检查 | 验证 未提供 | 证据 未提供",
  );
});
