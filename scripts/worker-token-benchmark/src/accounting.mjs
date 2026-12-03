/**
 * Deterministic accounting over a canonical trace.
 *
 * Rule (from the approved plan): a Worker session's main-model cost is the sum over every model
 * request of everything the model re-reads, not the last context window. The fixed prefix is
 * therefore charged once per request, and every prior item is charged again in each later request.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { BENCH_ROOT, tokens } from "./lib.mjs";
import { SCENARIOS, TASK_ROLE_PROMPTS, TASK_ROLE_REPORT, workerPrompt } from "./scenarios.mjs";

export function loadFrozen() {
  return JSON.parse(readFileSync(resolve(BENCH_ROOT, "fixtures/baseline-bf808b79.json"), "utf8"));
}

/**
 * The provider serializes the tool list more compactly than JSON.stringify(tools): the measured
 * delta (instructions vs instructions+tools) is authoritative for native accounting. Only when
 * calibration has not been run do we fall back to the JSON token count.
 */
export function loadCalibration() {
  try {
    return JSON.parse(readFileSync(resolve(BENCH_ROOT, "results/calibration.json"), "utf8"));
  } catch {
    return null;
  }
}

export function fixedPrefix(frozen, calibration = loadCalibration(), options = {}) {
  const skillLoaded = options.skill !== false;
  const { entryPointer, globalEntry } = frozen.texts;
  const skill = skillLoaded ? frozen.texts.skill : "";
  const toolsJson = JSON.stringify(frozen.toolSurface.tools);
  const toolJsonTokens = tokens(toolsJson);
  const toolNativeTokens = calibration?.toolSurface?.nativeToolTokens ?? toolJsonTokens;
  return {
    entryPointer,
    globalEntry,
    skill,
    instructionsText: `${entryPointer}\n\n${globalEntry}\n\n${skill}`,
    tools: frozen.toolSurface.tools,
    tokens: {
      entryPointer: tokens(entryPointer),
      globalEntry: tokens(globalEntry),
      skill: skillLoaded ? tokens(skill) : 0,
      instructions: tokens([entryPointer, globalEntry, skill].filter(Boolean).join("\n\n")),
      toolDefinitions: toolNativeTokens,
      toolDefinitionsJson: toolJsonTokens,
    },
    bytes: {
      entryPointer: Buffer.byteLength(entryPointer),
      globalEntry: Buffer.byteLength(globalEntry),
      skill: skillLoaded ? Buffer.byteLength(skill) : 0,
      toolDefinitions: Buffer.byteLength(toolsJson),
    },
  };
}

const emptyBreakdown = () => ({
  entryPointer: 0,
  globalEntry: 0,
  skill: 0,
  toolDefinitions: 0,
  user: 0,
  plan: 0,
  dispatch: 0,
  notificationEnvelope: 0,
  workerResult: 0,
  receipts: 0,
  commandOutput: 0,
  toolArgs: 0,
  assistantText: 0,
  readEntry: 0,
  readSkill: 0,
});

/**
 * Item cost in content tokens. Function calls carry name + arguments; messages carry their text.
 * Notification messages are split into the fixed envelope and the Worker result text so the plan
 * can separate "notification" from "result" without double counting.
 */
function itemCost(item) {
  if (item.kind === "tool_call") return tokens(item.name) + tokens(item.text);
  return tokens(item.text);
}

function countItem(breakdown, item) {
  if (item.component === "notification") {
    const envelope = tokens(item.envelope);
    breakdown.notificationEnvelope += envelope;
    breakdown.workerResult += Math.max(0, tokens(item.text) - envelope);
    return;
  }
  breakdown[item.component] = (breakdown[item.component] ?? 0) + itemCost(item);
}

export function accountScenario(scenario, frozen, calibration = loadCalibration()) {
  const prefix = fixedPrefix(frozen, calibration, { skill: scenario.skillLoaded !== false });
  const breakdown = emptyBreakdown();
  const outputByKind = { plan: 0, dispatch: 0, toolArgs: 0, assistantText: 0 };
  const calls = [];
  let history = [];
  let toolCalls = 0;
  let dispatches = 0;
  let wakeups = 0;

  for (const req of scenario.requests) {
    const inputItems = [...history, ...req.append];
    const perCall = emptyBreakdown();
    perCall.entryPointer = prefix.tokens.entryPointer;
    perCall.globalEntry = prefix.tokens.globalEntry;
    perCall.skill = prefix.tokens.skill;
    perCall.toolDefinitions = prefix.tokens.toolDefinitions;
    breakdown.entryPointer += prefix.tokens.entryPointer;
    breakdown.globalEntry += prefix.tokens.globalEntry;
    breakdown.skill += prefix.tokens.skill;
    breakdown.toolDefinitions += prefix.tokens.toolDefinitions;
    for (const item of inputItems) {
      countItem(perCall, item);
      countItem(breakdown, item);
    }
    const inputContent = Object.values(perCall).reduce((a, b) => a + b, 0);
    const reqToolCalls = req.output.filter((item) => item.kind === "tool_call");
    toolCalls += reqToolCalls.length;
    dispatches += reqToolCalls.filter((item) => ["worker_start", "worker_resume", "worker_recover"].includes(item.name)).length;
    if (req.trigger === "notification") wakeups += 1;

    for (const item of req.output) {
      const cost = itemCost(item);
      const kind =
        item.component === "dispatch"
          ? "dispatch"
          : item.component === "plan"
            ? "plan"
            : item.component === "assistantText"
              ? "assistantText"
              : "toolArgs";
      outputByKind[kind] += cost;
    }

    calls.push({
      id: req.id,
      trigger: req.trigger,
      inputTokens: inputContent,
      inputBreakdown: perCall,
      outputTokens: req.output.reduce((sum, item) => sum + itemCost(item), 0),
      outputItems: req.output.map((item) => item.kind),
      apiInput: inputItems.map((item) => item.api),
    });

    history = [...inputItems, ...req.output.map((item) => item)];
  }

  const workers = scenario.workers.map((worker) => {
    const prompt = workerPrompt(worker.role, worker.prompt);
    return {
      ...worker,
      rolePromptTokens: tokens(TASK_ROLE_PROMPTS[worker.role]),
      reportLineTokens: tokens(TASK_ROLE_REPORT),
      promptTokens: tokens(prompt),
      outputTokens: tokens(worker.finalText),
    };
  });

  const inputTotal = Object.values(breakdown).reduce((a, b) => a + b, 0);
  const outputTotal = Object.values(outputByKind).reduce((a, b) => a + b, 0);

  return {
    id: scenario.id,
    label: scenario.label,
    labelEn: scenario.labelEn,
    task: scenario.task,
    skillLoaded: scenario.skillLoaded !== false,
    mainCalls: calls.length,
    wakeups,
    toolCalls,
    dispatches,
    workerRuns: workers.length,
    input: { total: inputTotal, breakdown, perCallPrefix: sumPrefix(prefix) },
    output: { total: outputTotal, byKind: outputByKind },
    workerUsage: {
      input: workers.reduce((sum, w) => sum + w.promptTokens, 0),
      output: workers.reduce((sum, w) => sum + w.outputTokens, 0),
      runs: workers,
    },
    calls,
    stablePrefixPerCall: sumPrefix(prefix),
  };
}

function sumPrefix(prefix) {
  return prefix.tokens.entryPointer + prefix.tokens.globalEntry + prefix.tokens.skill + prefix.tokens.toolDefinitions;
}

/**
 * Cold-start sensitivity: instead of preloading entry+skill, the first request asks the model to
 * read both files, and their full text enters history for every later request. That is one extra
 * round trip and a permanently larger context; it is reported separately, never mixed into the
 * warm baseline.
 */
export function coldStartVariant(scenario) {
  const first = scenario.requests[0];
  const userText = first.append[0].text;
  const readEntry = {
    component: "toolArgs",
    kind: "tool_call",
    name: "read_file",
    callId: "cold-entry",
    api: { type: "function_call", name: "read_file", call_id: "cold-entry", arguments: JSON.stringify({ path: "plugins/worker/CLOUDCLI-WORKERS.md" }) },
    text: JSON.stringify({ path: "plugins/worker/CLOUDCLI-WORKERS.md" }),
  };
  const readSkill = {
    component: "toolArgs",
    kind: "tool_call",
    name: "read_file",
    callId: "cold-skill",
    api: { type: "function_call", name: "read_file", call_id: "cold-skill", arguments: JSON.stringify({ path: "plugins/worker/skills/cloudcli-workers/SKILL.md" }) },
    text: JSON.stringify({ path: "plugins/worker/skills/cloudcli-workers/SKILL.md" }),
  };
  const entryReceipt = {
    component: "readEntry",
    kind: "tool_output",
    callId: "cold-entry",
    api: { type: "function_call_output", call_id: "cold-entry", output: scenario.frozenTexts.globalEntry },
    text: scenario.frozenTexts.globalEntry,
  };
  const skillReceipt = {
    component: "readSkill",
    kind: "tool_output",
    callId: "cold-skill",
    api: { type: "function_call_output", call_id: "cold-skill", output: scenario.frozenTexts.skill },
    text: scenario.frozenTexts.skill,
  };
  const coldSkill = scenario.skillLoaded !== false;
  const coldRequests = [
    { id: `${scenario.id}.cold1`, trigger: "user", append: [first.append[0]], output: coldSkill ? [readEntry, readSkill] : [readEntry] },
    { id: `${scenario.id}.cold2`, trigger: "tool_result", append: coldSkill ? [entryReceipt, skillReceipt] : [entryReceipt], output: first.output },
    ...scenario.requests.slice(1),
  ];
  return { ...scenario, requests: coldRequests };
}

export function accountAll(frozen) {
  return SCENARIOS.map((scenario) => {
    const warm = accountScenario(scenario, frozen);
    const coldScenario = coldStartVariant({ ...scenario, frozenTexts: frozen.texts });
    const cold = accountScenario(coldScenario, frozen);
    return {
      ...warm,
      coldStart: {
        mainCalls: cold.mainCalls,
        inputTotal: cold.input.total,
        delta: cold.input.total - warm.input.total,
        deltaPerCall: cold.mainCalls - warm.mainCalls,
      },
    };
  });
}
