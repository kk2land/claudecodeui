#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
const option = (name) => {
  const direct = args.find((arg) => arg.startsWith(name + "="));
  if (direct) return direct.slice(name.length + 1);
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] ?? null : null;
};

const dir = option("--dir");
const brief = option("--brief");
const model = option("--model");
const timeout = option("--timeout");
const requestedConvId = option("--conv-id");
const scenario = process.env.TEST_GEMINIDOCK_SCENARIO || "ok";
const stateDir = path.resolve(
  process.env.GEMINI_APP_RUN_STATE_DIR || "/tmp/gemini-app-run-state",
);
const tasksDir = path.join(stateDir, "tasks");
const delayMs = Number(process.env.TEST_GEMINIDOCK_DELAY_MS || 0);

const fail = (message, code = 2) => {
  process.stderr.write(message + "\n");
  process.exit(code);
};

if (!dir || !path.isAbsolute(dir) || !fs.existsSync(dir) || !fs.statSync(dir).isDirectory())
  fail("错误：--dir 必须是已存在的绝对目录");
if (!brief || !fs.existsSync(brief) || !fs.statSync(brief).isFile())
  fail("错误：--brief 必须是已存在的任务书文件");
if (!timeout || !(Number(timeout) > 0))
  fail("错误：--timeout 必须是正数分钟");

const prompt = fs.readFileSync(brief, "utf8");
const captureDir = process.env.TEST_GEMINIDOCK_CAPTURE_DIR;
const captureFile = process.env.TEST_GEMINIDOCK_CAPTURE_FILE;
const eventLog = process.env.TEST_GEMINIDOCK_EVENT_LOG;
const lockFdOpen = (() => {
  try {
    fs.fstatSync(3);
    return true;
  } catch {
    return false;
  }
})();
const capture = {
  pid: process.pid,
  argv: args,
  cwd: process.cwd(),
  dir,
  brief,
  prompt,
  model,
  timeout: Number(timeout),
  convId: requestedConvId,
  lockFdOpen,
  env: {
    HOME: process.env.HOME ?? null,
    GEMINI_APP_RUN_STATE_DIR: process.env.GEMINI_APP_RUN_STATE_DIR ?? null,
    GEMINI_APP_DEFAULT_MODEL: process.env.GEMINI_APP_DEFAULT_MODEL ?? null,
    DARWIN_USER_TEMP_DIR: process.env.DARWIN_USER_TEMP_DIR ?? null,
  },
};
if (captureDir) {
  fs.mkdirSync(captureDir, { recursive: true });
  fs.writeFileSync(
    path.join(captureDir, `capture-${process.pid}.json`),
    JSON.stringify(capture),
  );
} else if (captureFile) {
  fs.writeFileSync(captureFile, JSON.stringify(capture));
}

const event = (name, extra = {}) => {
  if (!eventLog) return;
  fs.appendFileSync(
    eventLog,
    JSON.stringify({
      event: name,
      at: new Date().toISOString(),
      pid: process.pid,
      ...extra,
    }) + "\n",
  );
};
event("start", { scenario });

const base = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
const taskRoot = path.join(dir, ".gemini-task");
fs.mkdirSync(taskRoot, { recursive: true });
let taskId = base;
for (let suffix = 1; ; suffix++) {
  const candidate = suffix === 1 ? base : `${base}-${String(suffix).padStart(2, "0")}`;
  try {
    fs.mkdirSync(path.join(taskRoot, candidate));
    taskId = candidate;
    break;
  } catch (error) {
    if (error?.code !== "EEXIST") throw error;
  }
}

const taskDir = path.join(taskRoot, taskId);
const briefCopy = path.join(taskDir, "brief.md");
const resultPath = path.join(taskDir, "result.md");
fs.copyFileSync(brief, briefCopy);
fs.mkdirSync(tasksDir, { recursive: true });
const statePath = path.join(tasksDir, `${taskId}-${process.pid}.json`);
let convId =
  requestedConvId ||
  process.env.TEST_GEMINIDOCK_CONV_ID ||
  `conv-fixture-${process.pid}`;
if (scenario === "conv-mismatch") convId = `conv-mismatch-${process.pid}`;
if (scenario === "missing-conv") convId = "";
const state = {
  task_id: taskId,
  pid: process.pid,
  dir,
  brief_src: brief,
  brief_copy: briefCopy,
  result_path: resultPath,
  conv_id: "",
  status: "queued",
  app_state: "queued",
  started_ts: Date.now() / 1000,
  queued_at: Date.now() / 1000,
  timeout_min: Number(timeout),
};
const saveState = () => {
  const temporary = statePath + ".tmp";
  fs.writeFileSync(temporary, JSON.stringify(state, null, 2));
  fs.renameSync(temporary, statePath);
};
saveState();
state.conv_id = convId;

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const finish = (code, result, options = {}) => {
  const targetResultPath = options.resultPath || resultPath;
  state.status = code === 0 ? "done" : "failed";
  state.app_state = state.status;
  state.exit_code = code;
  state.finished_at = new Date().toISOString();
  state.elapsed_sec = Number(
    (Date.now() / 1000 - state.started_ts).toFixed(2),
  );
  if (result !== undefined) {
    fs.mkdirSync(path.dirname(targetResultPath), { recursive: true });
    fs.writeFileSync(targetResultPath, result);
    state.result_path = targetResultPath;
  }
  saveState();
  event("end", { taskId, convId, exitCode: code });
  if (code === 0) process.stdout.write(targetResultPath + "\n");
  process.exit(code);
};

if (scenario === "fail") {
  const code = Number(process.env.TEST_GEMINIDOCK_EXIT_CODE || 13);
  state.status = "failed";
  state.app_state = "failed";
  state.exit_code = code;
  state.error = `fixture geminidock failure ${code}`;
  saveState();
  process.stderr.write(state.error + "\n");
  event("end", { taskId, convId, exitCode: code });
  process.exit(code);
}

if (scenario === "timeout-124") {
  fs.writeFileSync(
    resultPath,
    "状态: partial\n结果: fixture geminidock timed out before DONE\n",
  );
  state.conv_id = convId;
  state.status = "failed";
  state.app_state = "failed";
  state.exit_code = 124;
  state.error = "fixture geminidock timeout";
  saveState();
  process.stderr.write("错误（退出码 124）：fixture geminidock timeout\n");
  event("end", { taskId, convId, exitCode: 124 });
  process.exit(124);
}

if (scenario === "result-outside") {
  const outside = path.join(dir, "outside-result.md");
  finish(0, "状态: ok\n结果: outside\nDONE\n", { resultPath: outside });
}

if (scenario === "result-symlink") {
  const outside = path.join(dir, "outside-result.md");
  fs.writeFileSync(outside, "状态: ok\n结果: symlink\nDONE\n");
  fs.rmSync(resultPath, { force: true });
  fs.symlinkSync(outside, resultPath);
  state.result_path = resultPath;
  state.status = "done";
  state.app_state = "done";
  state.exit_code = 0;
  saveState();
  event("end", { taskId, convId, exitCode: 0 });
  process.stdout.write(resultPath + "\n");
  process.exit(0);
}

if (scenario === "no-done") {
  finish(0, "状态: ok\n结果: missing done marker\n");
}

state.status = "running";
state.app_state = "working";
state.dispatched_at = Date.now() / 1000;
saveState();

const stop = (signal) => {
  state.status = "cancelled";
  state.app_state = "cancelled";
  state.exit_code = 130;
  state.error = `fixture geminidock received ${signal}`;
  saveState();
  event("end", { taskId, convId, exitCode: 130 });
  process.exit(130);
};
process.on("SIGTERM", () => stop("SIGTERM"));
process.on("SIGINT", () => stop("SIGINT"));

if (scenario === "hang") {
  setInterval(() => {}, 1000);
} else {
  if (delayMs > 0) await wait(delayMs);
  const compactPrompt = prompt.trim().replace(/\s+/g, " ").slice(0, 200);
  const body =
    process.env.TEST_GEMINIDOCK_RESULT ||
    `状态: ok\n结果: fake geminidock ${convId} ${compactPrompt}\nDONE\n`;
  finish(0, body);
}
