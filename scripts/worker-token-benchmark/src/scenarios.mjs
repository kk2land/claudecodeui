/**
 * Canonical traces for the six paths. Each request is one main-model round trip. One request may
 * emit several tool calls (batched); all their receipts return in the next request. Worker runs
 * are scripted so the same content is tokenized on every run. MCP tool receipts are deliberately
 * not scripted: their true shapes were never verified, so those turns append nothing and the
 * (small) receipt cost is excluded from the estimate and measured by the live run instead.
 *
 * The texts mirror the real contracts: role prompts and the report line come from
 * plugins/worker/server/service.ts:158-175, the auto-wake envelope from
 * server/modules/workers/worker-host.service.ts:283-347, and the notification Summary from
 * completedSummary() (service.ts:4633-4667).
 */
import { completedSummary, tokens } from "./lib.mjs";

export const TASK_ROLE_PROMPTS = {
  development: "角色：开发。职责：实现改动并自测。证据：改动文件、关键行、测试命令和结果。",
  testing: "角色：测试。职责：编写并运行验证。覆盖验收条件。证据：测试命令、结果和覆盖项。",
  ui_design: "角色：UI 设计。职责：完成界面布局、视觉样式和交互设计。证据：改动文件、界面位置和验证方式。",
  plan_research: "角色：方案调研。职责：调研现状和可选方案。比较取舍。证据：事实来源、选项对比和建议。",
  plan_review: "角色：方案审核。职责：只读审核主代理已有的整体方案。证据：问题位置、原因和可执行建议。",
  code_review: "角色：代码审核。职责：审查已完成代码和测试。先报高风险问题。证据：文件和行号、风险及依据。",
};

export const TASK_ROLE_REPORT =
  "最终回复首个非空行不加 Markdown，严格按“结论 … | 验证 … | 证据 …”短写（未实测写未验证，证据写短相对路径或无）；正文按需补充验收所需信息。";

export function workerPrompt(role, prompt) {
  return `${TASK_ROLE_PROMPTS[role]}\n${TASK_ROLE_REPORT}\n\n${prompt}`;
}

// Historical sample recorded with the frozen harness snapshot (2026-12-02). This literal is only
// tokenized as part of the scripted fixture text; the same path is recorded in
// fixtures/baseline-bf808b79.json texts.entryPointer/projectAgents. It is never used to locate a
// live checkout, so changing the runtime cwd cannot change these historical bytes.
const HISTORICAL_PROJECT_DIR = "/Users/agent/workspaces/tap/claudecodeui";

let seq = 0;
const nextId = (prefix) => `${prefix}-${++seq}`;

function userItem(text) {
  return { component: "user", api: { role: "user", content: [{ type: "input_text", text }] }, text };
}

function assistantText(text) {
  return { component: "assistantText", api: { role: "assistant", content: [{ type: "input_text", text }] }, text };
}

function toolCall(name, args, component) {
  const callId = nextId("call");
  return {
    component: component ?? "toolArgs",
    kind: "tool_call",
    name,
    callId,
    api: { type: "function_call", name, arguments: JSON.stringify(args), call_id: callId },
    text: JSON.stringify(args),
  };
}

function toolOutput(call, output, component = "receipts") {
  return {
    component,
    kind: "tool_output",
    callId: call.callId,
    api: { type: "function_call_output", call_id: call.callId, output },
    text: output,
  };
}

/** Auto-wake user message, byte-identical in shape to worker-host.service.ts:283-347. */
function notification(batchId, results) {
  const header = `Automatic Worker execution result (batch ${batchId}).`;
  const warning = "This is not user acceptance. Review the result before continuing.";
  const envelope = [header, warning].join("\n");
  const blocks = results.map(
    (r) => `Worker: ${r.workerId}\nRun: ${r.runId}\nStatus: ${r.status}\nSummary: ${completedSummary(r.finalText)}`,
  );
  const text = `${envelope}\n\n${blocks.join("\n")}`;
  const resultText = blocks.map((b) => `Summary: ${b.split("Summary: ")[1]}`).join("\n");
  return {
    component: "notification",
    resultComponent: "workerResult",
    api: { role: "user", content: [{ type: "input_text", text }] },
    text,
    envelope,
    resultText,
  };
}

function request(id, trigger, append, output) {
  return { id, trigger, append, output };
}

/* ------------------------------------------------------------------ P1 direct */

const p1Task = "统计 plugins/worker/server/mcp.ts 中 server.registerTool( 的调用次数，并按注册顺序列出工具名。";
const p1Lines = [144, 169, 192, 246, 294, 312, 343, 374, 395, 410, 435, 455]
  .map((line) => `plugins/worker/server/mcp.ts:${line}:  server.registerTool(`)
  .join("\n");
const p1Exec = toolCall("exec_command", {
  cmd: 'rg -n "registerTool\\(" plugins/worker/server/mcp.ts',
  workdir: HISTORICAL_PROJECT_DIR,
  yield_time_ms: 10000,
});
const p1Answer =
  "结论 共 12 处 server.registerTool( 调用，工具名为 worker_yield、worker_context、worker_plan_save、worker_list、worker_start、worker_resume、worker_logs、worker_wait、worker_ack、worker_cancel、worker_recover、worker_cleanup。 | 验证 rg -n \"registerTool\\(\" plugins/worker/server/mcp.ts 返回 12 行，与文件一致。 | 证据 plugins/worker/server/mcp.ts";

const direct = {
  id: "direct",
  label: "直接处理（不派 Worker）",
  labelEn: "direct, no dispatch",
  task: p1Task,
  skillLoaded: false,
  workers: [],
  requests: [
    request("P1.r1", "user", [userItem(p1Task)], [p1Exec]),
    request("P1.r2", "tool_result", [toolOutput(p1Exec, p1Lines, "commandOutput")], [assistantText(p1Answer)]),
  ],
};

/* ------------------------------------------------------------- P2 single Worker */

const p2Task = "在 docs/worker-token-benchmark.md 末尾追加一行 “baseline sample”，并用 rg 确认。";
const p2Plan = "- W1 development：追加一行 “baseline sample” 到 docs/worker-token-benchmark.md；验收 rg 命中 1 行；writePaths 仅该文件。";
const p2WorkerPrompt = `目标：在 docs/worker-token-benchmark.md 末尾追加一行 “baseline sample”。\n基线：文件当前末尾内容，不改其他行。\n验收：rg -n "baseline sample" docs/worker-token-benchmark.md 命中 1 行。\n限制：writePaths 仅 docs/worker-token-benchmark.md；局部验证；不 commit。`;
const p2WorkerText =
  "结论 已在 docs/worker-token-benchmark.md 末尾追加 “baseline sample”。 | 验证 rg -n \"baseline sample\" docs/worker-token-benchmark.md 命中 1 行。 | 证据 docs/worker-token-benchmark.md";

const p2PlanSave = toolCall("worker_plan_save", { content: `# Worker 执行计划\n${p2Plan}`, view: "compact" }, "plan");
const p2Start = toolCall(
  "worker_start",
  {
    taskName: "追加 baseline sample",
    taskRole: "development",
    prompt: p2WorkerPrompt,
    workspace: { mode: "existing", cwd: HISTORICAL_PROJECT_DIR },
    writePaths: ["docs/worker-token-benchmark.md"],
    requestId: "req-single-1",
    view: "compact",
  },
  "dispatch",
);
const p2Yield = toolCall("worker_yield", {}, "toolArgs");
const p2Ack = toolCall("worker_ack", { ids: ["ntf-single-1"] }, "toolArgs");
const p2Final =
  "结论 W1 已完成追加并通过 rg 验证。 | 验证 通知摘要与 rg 命中 1 行一致，未发现越界写入。 | 证据 docs/worker-token-benchmark.md";

const single = {
  id: "single",
  label: "单 Worker",
  labelEn: "single Worker",
  task: p2Task,
  workers: [
    { id: "wrk-single-1", runId: "run-single-1", role: "development", prompt: p2WorkerPrompt, finalText: p2WorkerText, status: "completed" },
  ],
  requests: [
    request("P2.r1", "user", [userItem(p2Task)], [p2PlanSave]),
    request("P2.r2", "tool_result", [], [p2Start, p2Yield]),
    request(
      "P2.r3",
      "notification",
      [notification("batch-single-1", [{ workerId: "wrk-single-1", runId: "run-single-1", status: "completed", finalText: p2WorkerText }])],
      [p2Ack, assistantText(p2Final)],
    ),
  ],
};

/* -------------------------------------------------------------- P3 three parallel */

const p3Task =
  "并行统计 plugins/worker/server/mcp.ts、plugins/worker/server/native.ts、plugins/worker/server/store.ts 各自的 export 数量，并汇总。";
const p3Plan =
  "- W1 plan_research：统计 mcp.ts export；writePaths []。\n- W2 plan_research：统计 entry.ts export；writePaths []。\n- W3 plan_research：统计 tasks.ts export；writePaths []。\n- 三项互不依赖，同批派发；主代理汇总。";
const p3Workers = [
  {
    id: "wrk-par-1",
    runId: "run-par-1",
    file: "plugins/worker/server/mcp.ts",
    role: "plan_research",
    prompt: "目标：统计 plugins/worker/server/mcp.ts 中 `export ` 行数。\n验收：给出 rg -c 结果与 export 名称。\n限制：只读，writePaths []；不 commit。",
    finalText: "结论 mcp.ts 共 2 个 export：createWorkerMcpServer、uiError。 | 验证 rg -n \"^export \" plugins/worker/server/mcp.ts 命中 2 行。 | 证据 plugins/worker/server/mcp.ts",
  },
  {
    id: "wrk-par-2",
    runId: "run-par-2",
    file: "plugins/worker/server/native.ts",
    role: "plan_research",
    prompt: "目标：统计 plugins/worker/server/native.ts 中 `export ` 行数。\n验收：给出 rg -c 结果与 export 名称。\n限制：只读，writePaths []；不 commit。",
    finalText: "结论 native.ts 共 17 个 export：PI_THINKING_LEVELS、ModelSelection、resolveExecutable、codexEnvironment、nativeHome、prepareLaunch、zeroCodexCounters、codexBaseline、findCodexSessionFile、parseDsh、parsePi、parseAgy、CodexUsageContext、parseCodex、ProgressTracker、newProgress、trackProgress。 | 验证 rg -c \"export \" plugins/worker/server/native.ts 命中 17。 | 证据 plugins/worker/server/native.ts",
  },
  {
    id: "wrk-par-3",
    runId: "run-par-3",
    file: "plugins/worker/server/store.ts",
    role: "plan_research",
    prompt: "目标：统计 plugins/worker/server/store.ts 中 `export ` 行数。\n验收：给出 rg -c 结果与 export 名称。\n限制：只读，writePaths []；不 commit。",
    finalText: "结论 store.ts 共 4 个 export：DEFAULT_SETTINGS、WorkerHistoryCursor、WorkerHistoryPageResult、WorkerStore。 | 验证 rg -c \"export \" plugins/worker/server/store.ts 命中 4。 | 证据 plugins/worker/server/store.ts",
  },
];
const p3PlanSave = toolCall("worker_plan_save", { content: `# Worker 执行计划\n${p3Plan}`, view: "compact" }, "plan");
const p3Starts = p3Workers.map((w, index) =>
  toolCall(
    "worker_start",
    {
      taskName: `统计 ${w.file.split("/").pop()} export`,
      taskRole: w.role,
      prompt: w.prompt,
      workspace: { mode: "existing", cwd: HISTORICAL_PROJECT_DIR },
      writePaths: [],
      requestId: `req-par-${index + 1}`,
      view: "compact",
    },
    "dispatch",
  ),
);
const p3Yield = toolCall("worker_yield", {}, "toolArgs");
const p3Ack = toolCall("worker_ack", { ids: ["ntf-par-1"] }, "toolArgs");
const p3Final =
  "结论 三个文件共 23 个 export：mcp.ts 2、native.ts 17、store.ts 4。 | 验证 三份 rg 结果均命中，和通知摘要一致。 | 证据 plugins/worker/server/mcp.ts、native.ts、store.ts";

const parallel = {
  id: "parallel",
  label: "并行 3 Worker",
  labelEn: "three parallel Workers",
  task: p3Task,
  workers: p3Workers.map((w) => ({ id: w.id, runId: w.runId, role: w.role, prompt: w.prompt, finalText: w.finalText, status: "completed" })),
  requests: [
    request("P3.r1", "user", [userItem(p3Task)], [p3PlanSave]),
    request("P3.r2", "tool_result", [], [...p3Starts, p3Yield]),
    request(
      "P3.r3",
      "notification",
      [
        notification(
          "batch-par-1",
          p3Workers.map((w) => ({ workerId: w.id, runId: w.runId, status: "completed", finalText: w.finalText })),
        ),
      ],
      [p3Ack, assistantText(p3Final)],
    ),
  ],
};

/* ---------------------------------------------------------- P4 dependency release */

const p4Task = "先让 W1 查清 worker_start 的必填参数，再让 W2 依据结论写一个最小调用示例到 docs/worker-token-benchmark.md。";
const p4Plan =
  "- W1 plan_research：读 plugins/worker/server/mcp.ts 的 worker_start inputSchema，列出必填参数；writePaths []。\n- W2 development：依据 W1 结论在 docs/worker-token-benchmark.md 写最小调用示例；dependsOn W1；writePaths 仅该文件。";
const p4W1Prompt = "目标：列出 worker_start 的必填参数与类型。\n来源：plugins/worker/server/mcp.ts 的 startShape。\n验收：每个必填参数给出来源行号。\n限制：只读；不 commit。";
const p4W1Text =
  "结论 worker_start 必填 taskName、prompt、workspace；可选 taskRole、writePaths、requestId。 | 验证 对照 mcp.ts:32-77 的 startShape 逐项核对。 | 证据 plugins/worker/server/mcp.ts";
const p4W2Prompt = `目标：在 docs/worker-token-benchmark.md 写一个 worker_start 最小调用示例。\n前置结论：必填 taskName、prompt、workspace；可选 taskRole、writePaths、requestId。\n验收：示例 JSON 可解析，字段与结论一致。\n限制：writePaths 仅 docs/worker-token-benchmark.md；不 commit。`;
const p4W2Text =
  "结论 已写入最小调用示例，含 taskName、prompt、workspace 与 requestId。 | 验证 node -e JSON.parse 通过，字段与 W1 结论一致。 | 证据 docs/worker-token-benchmark.md";

const p4PlanSave = toolCall("worker_plan_save", { content: `# Worker 执行计划\n${p4Plan}`, view: "compact" }, "plan");
const p4Start1 = toolCall(
  "worker_start",
  {
    taskName: "查 worker_start 参数",
    taskRole: "plan_research",
    prompt: p4W1Prompt,
    workspace: { mode: "existing", cwd: HISTORICAL_PROJECT_DIR },
    writePaths: [],
    requestId: "req-dep-1",
    view: "compact",
  },
  "dispatch",
);
const p4Yield1 = toolCall("worker_yield", {}, "toolArgs");
const p4Ack1 = toolCall("worker_ack", { ids: ["ntf-dep-1"] }, "toolArgs");
const p4Start2 = toolCall(
  "worker_start",
  {
    taskName: "写最小调用示例",
    taskRole: "development",
    prompt: p4W2Prompt,
    workspace: { mode: "existing", cwd: HISTORICAL_PROJECT_DIR },
    writePaths: ["docs/worker-token-benchmark.md"],
    requestId: "req-dep-2",
    view: "compact",
  },
  "dispatch",
);
const p4Yield2 = toolCall("worker_yield", {}, "toolArgs");
const p4Ack2 = toolCall("worker_ack", { ids: ["ntf-dep-2"] }, "toolArgs");
const p4Final =
  "结论 W1 结论已释放 W2，示例已写入并校验。 | 验证 JSON.parse 通过，字段与 W1 逐项一致。 | 证据 docs/worker-token-benchmark.md";

const dependency = {
  id: "dependency",
  label: "依赖放行（W1 → W2）",
  labelEn: "dependency release (W1 → W2)",
  task: p4Task,
  workers: [
    { id: "wrk-dep-1", runId: "run-dep-1", role: "plan_research", prompt: p4W1Prompt, finalText: p4W1Text, status: "completed" },
    { id: "wrk-dep-2", runId: "run-dep-2", role: "development", prompt: p4W2Prompt, finalText: p4W2Text, status: "completed" },
  ],
  requests: [
    request("P4.r1", "user", [userItem(p4Task)], [p4PlanSave]),
    request("P4.r2", "tool_result", [], [p4Start1, p4Yield1]),
    request(
      "P4.r3",
      "notification",
      [notification("batch-dep-1", [{ workerId: "wrk-dep-1", runId: "run-dep-1", status: "completed", finalText: p4W1Text }])],
      [p4Ack1, p4Start2, p4Yield2],
    ),
    request(
      "P4.r4",
      "notification",
      [notification("batch-dep-2", [{ workerId: "wrk-dep-2", runId: "run-dep-2", status: "completed", finalText: p4W2Text }])],
      [p4Ack2, assistantText(p4Final)],
    ),
  ],
};

/* ------------------------------------------------------------- P5 upstream rework */

const p5Task = "让 W1 编写 scripts/worker-token-benchmark/src/bytes-to-tokens.mjs 并运行自测；测试通过才算完成。";
const p5Plan =
  "- W1 development：实现 bytes-to-tokens.mjs（UTF-8 字节数转 token 估算），运行自测；writePaths 仅 scripts/worker-token-benchmark/src/bytes-to-tokens.mjs。\n- 验收：node --test 输出通过；主代理核对证据。";
const p5W1Prompt = `目标：实现 scripts/worker-token-benchmark/src/bytes-to-tokens.mjs，把 UTF-8 字节数换算为估算 token 数。\n验收：写出 node --test 命令与输出，测试必须通过。\n限制：writePaths 仅该文件；不 commit。`;
const p5W1First =
  "结论 已创建 bytes-to-tokens.mjs 并导出 estimateTokens(bytes)。 | 验证 未运行测试。 | 证据 scripts/worker-token-benchmark/src/bytes-to-tokens.mjs";
const p5W1Second =
  "结论 bytes-to-tokens.mjs 自测通过，4 字节/3 字节/ASCII 三组断言全绿。 | 验证 node --test scripts/worker-token-benchmark/tests/bytes-to-tokens.test.mjs 通过 3 项。 | 证据 scripts/worker-token-benchmark/src/bytes-to-tokens.mjs";
const p5ResumePrompt = "补充：必须运行 node --test 并贴出输出；未实测不算完成。其余范围不变。";

const p5PlanSave = toolCall("worker_plan_save", { content: `# Worker 执行计划\n${p5Plan}`, view: "compact" }, "plan");
const p5Start = toolCall(
  "worker_start",
  {
    taskName: "实现 bytes-to-tokens",
    taskRole: "development",
    prompt: p5W1Prompt,
    workspace: { mode: "existing", cwd: HISTORICAL_PROJECT_DIR },
    writePaths: ["scripts/worker-token-benchmark/src/bytes-to-tokens.mjs"],
    requestId: "req-rework-1",
    view: "compact",
  },
  "dispatch",
);
const p5Yield1 = toolCall("worker_yield", {}, "toolArgs");
const p5Ack1 = toolCall("worker_ack", { ids: ["ntf-rework-1"] }, "toolArgs");
const p5Resume = toolCall(
  "worker_resume",
  {
    workerId: "wrk-rework-1",
    prompt: p5ResumePrompt,
    writePaths: ["scripts/worker-token-benchmark/src/bytes-to-tokens.mjs"],
    requestId: "req-rework-2",
    view: "compact",
  },
  "dispatch",
);
const p5Yield2 = toolCall("worker_yield", {}, "toolArgs");
const p5Ack2 = toolCall("worker_ack", { ids: ["ntf-rework-2"] }, "toolArgs");
const p5Final =
  "结论 返工后自测通过，验收完成。 | 验证 第二次通知含 node --test 通过 3 项，与本地复核一致。 | 证据 scripts/worker-token-benchmark/src/bytes-to-tokens.mjs";

const rework = {
  id: "rework",
  label: "上游返工（resume）",
  labelEn: "upstream rework (resume)",
  task: p5Task,
  workers: [
    { id: "wrk-rework-1", runId: "run-rework-1", role: "development", prompt: p5W1Prompt, finalText: p5W1First, status: "completed" },
    { id: "wrk-rework-1", runId: "run-rework-2", role: "development", prompt: p5ResumePrompt, finalText: p5W1Second, status: "completed" },
  ],
  requests: [
    request("P5.r1", "user", [userItem(p5Task)], [p5PlanSave]),
    request("P5.r2", "tool_result", [], [p5Start, p5Yield1]),
    request(
      "P5.r3",
      "notification",
      [notification("batch-rework-1", [{ workerId: "wrk-rework-1", runId: "run-rework-1", status: "completed", finalText: p5W1First }])],
      [p5Ack1, p5Resume, p5Yield2],
    ),
    request(
      "P5.r4",
      "notification",
      [notification("batch-rework-2", [{ workerId: "wrk-rework-1", runId: "run-rework-2", status: "completed", finalText: p5W1Second }])],
      [p5Ack2, assistantText(p5Final)],
    ),
  ],
};

/* --------------------------------------------------------- P6 interrupted + resume */

const p6Task = "让 W1 运行 scripts/worker-token-benchmark 的测试并修复失败；如果被用户停止，等我确认后恢复。";
const p6Plan =
  "- W1 testing：运行 scripts/worker-token-benchmark/tests 并修复失败；writePaths 仅 scripts/worker-token-benchmark/**。\n- 若被停止，保留日志；用户明确继续后 recover + resume。";
const p6W1Prompt = `目标：运行 scripts/worker-token-benchmark/tests 下的测试，修复失败。\n验收：node --test 全绿，贴出结果。\n限制：writePaths 仅 scripts/worker-token-benchmark/**；不 commit。`;
const p6InterruptSummary = "运行被用户停止：已完成 2 项测试，第 3 项断言失败未修复。";
const p6W1Final =
  "结论 修复后 3 项测试全部通过。 | 验证 node --test scripts/worker-token-benchmark/tests 通过 3 项。 | 证据 scripts/worker-token-benchmark/tests";
const p6ResumePrompt = "用户已确认继续：完成剩余失败修复并重跑全部测试；范围不变。";

const p6PlanSave = toolCall("worker_plan_save", { content: `# Worker 执行计划\n${p6Plan}`, view: "compact" }, "plan");
const p6Start = toolCall(
  "worker_start",
  {
    taskName: "跑测试并修复",
    taskRole: "testing",
    prompt: p6W1Prompt,
    workspace: { mode: "existing", cwd: HISTORICAL_PROJECT_DIR },
    writePaths: ["scripts/worker-token-benchmark"],
    requestId: "req-resume-1",
    view: "compact",
  },
  "dispatch",
);
const p6Yield1 = toolCall("worker_yield", {}, "toolArgs");
const p6Ack1 = toolCall("worker_ack", { ids: ["ntf-resume-1"] }, "toolArgs");
const p6StatusText = "W1 已被停止，保留日志与现有改动；需要你明确回复“继续”后我再 recover 并续接。";
const p6Recover = toolCall("worker_recover", { workerId: "wrk-resume-1" }, "dispatch");
const p6Resume = toolCall(
  "worker_resume",
  {
    workerId: "wrk-resume-1",
    prompt: p6ResumePrompt,
    writePaths: ["scripts/worker-token-benchmark"],
    requestId: "req-resume-2",
    view: "compact",
  },
  "dispatch",
);
const p6Yield2 = toolCall("worker_yield", {}, "toolArgs");
const p6Ack2 = toolCall("worker_ack", { ids: ["ntf-resume-2"] }, "toolArgs");
const p6Final = "结论 恢复后续接完成，3 项测试全绿。 | 验证 通知含 node --test 通过 3 项，与本地复核一致。 | 证据 scripts/worker-token-benchmark/tests";

const interrupted = {
  id: "interrupt",
  label: "中断恢复",
  labelEn: "interrupt + resume",
  task: p6Task,
  workers: [
    { id: "wrk-resume-1", runId: "run-resume-1", role: "testing", prompt: p6W1Prompt, finalText: p6InterruptSummary, status: "interrupted" },
    { id: "wrk-resume-1", runId: "run-resume-2", role: "testing", prompt: p6ResumePrompt, finalText: p6W1Final, status: "completed" },
  ],
  requests: [
    request("P6.r1", "user", [userItem(p6Task)], [p6PlanSave]),
    request("P6.r2", "tool_result", [], [p6Start, p6Yield1]),
    request(
      "P6.r3",
      "notification",
      [notification("batch-resume-1", [{ workerId: "wrk-resume-1", runId: "run-resume-1", status: "interrupted", finalText: p6InterruptSummary }])],
      [p6Ack1, assistantText(p6StatusText)],
    ),
    request("P6.r4", "user_continue", [userItem("继续")], [p6Recover, p6Resume, p6Yield2]),
    request(
      "P6.r5",
      "notification",
      [notification("batch-resume-2", [{ workerId: "wrk-resume-1", runId: "run-resume-2", status: "completed", finalText: p6W1Final }])],
      [p6Ack2, assistantText(p6Final)],
    ),
  ],
};

export const SCENARIOS = [direct, single, parallel, dependency, rework, interrupted];

/** Static check: every scenario must cover the six paths and use the frozen role prompts. */
export function validateScenarios() {
  for (const scenario of SCENARIOS) {
    if (!scenario.requests.length) throw new Error(`${scenario.id}: empty trace`);
    for (const req of scenario.requests) {
      if (!req.append.length && req.trigger !== "tool_result") {
        throw new Error(`${req.id}: empty append`);
      }
      if (!req.output.length) throw new Error(`${req.id}: empty output`);
      for (const item of [...req.append, ...req.output]) {
        if (!item.api) throw new Error(`${req.id}: item without api shape`);
        if (typeof item.text !== "string") throw new Error(`${req.id}: item without text`);
      }
    }
    for (const worker of scenario.workers) {
      if (!TASK_ROLE_PROMPTS[worker.role]) throw new Error(`${worker.id}: unknown role ${worker.role}`);
      if (tokens(workerPrompt(worker.role, worker.prompt)) === 0) throw new Error(`${worker.id}: empty prompt`);
    }
  }
  return true;
}
