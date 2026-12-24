import fs from "node:fs";
import path from "node:path";
import type {
  NativeExecution,
  NativeLaunch,
  WorkerRun,
} from "./shared/index.js";
import { WorkerFailure } from "./shared/index.js";
import { resolveExecutable } from "./native.js";

const EXECUTABLE_ENV = "CLOUDCLI_GEMINIDOCK_PATH";
// geminidock requires a positive --timeout; an unbounded Worker run gets a ten-year window.
const UNBOUNDED_TIMEOUT_MINUTES = "5256000";

export function resolveGeminiDockExecutable(environment: NodeJS.ProcessEnv): string {
  const override = environment[EXECUTABLE_ENV]?.trim();
  if (!override) return resolveExecutable("geminidock", environment);
  if (!path.isAbsolute(override))
    throw new WorkerFailure(
      "GEMINIDOCK_EXECUTABLE_INVALID",
      "CLOUDCLI_GEMINIDOCK_PATH 必须是绝对路径",
    );
  try {
    if (!fs.statSync(override).isFile()) throw new Error("not a file");
    fs.accessSync(override, fs.constants.X_OK);
  } catch {
    throw new WorkerFailure(
      "GEMINIDOCK_EXECUTABLE_INVALID",
      "CLOUDCLI_GEMINIDOCK_PATH 不是可执行文件: " + override,
    );
  }
  return override;
}

type GeminiDockPrepareInput = {
  run: Pick<WorkerRun, "model" | "timeoutSeconds" | "nativeSessionId">;
  cwd: string;
  prompt: string;
  previous: Pick<WorkerRun, "nativeSessionId"> | null;
  runDirectory: string;
  executable: string;
  baseEnvironment: NodeJS.ProcessEnv;
};

/** Builds the direct-argv GeminiDock launch with an isolated per-run state directory. */
export function prepareGeminiDock(input: GeminiDockPrepareInput): NativeLaunch {
  const projectDirectory = path.resolve(input.cwd);
  const runDirectory = path.resolve(input.runDirectory);
  const briefPath = path.join(runDirectory, "prompt.md");
  const convId = input.previous?.nativeSessionId?.trim();
  if (input.previous && !convId)
    throw new WorkerFailure(
      "NATIVE_SESSION_UNKNOWN",
      "缺少已核实的 geminidock 会话 ID",
    );

  const stateDirectory = path.join(runDirectory, "geminidock-state");
  fs.mkdirSync(stateDirectory, { recursive: true, mode: 0o700 });

  const timeoutSeconds = input.run.timeoutSeconds;
  const timeoutMinutes =
    typeof timeoutSeconds === "number" && timeoutSeconds > 0
      ? String(timeoutSeconds / 60)
      : UNBOUNDED_TIMEOUT_MINUTES;
  const argv = [
    input.executable,
    "--dir",
    projectDirectory,
    "--brief",
    briefPath,
    "--allow-folder-menu",
  ];
  if (convId) argv.push("--conv-id", convId);
  const model = input.run.model?.trim();
  if (model) argv.push("--model", model);
  argv.push("--timeout", timeoutMinutes);

  return {
    argv,
    cwd: projectDirectory,
    env: {
      ...input.baseEnvironment,
      GEMINI_APP_RUN_STATE_DIR: stateDirectory,
    },
    prompt: input.prompt,
    expectedSessionId: convId ?? null,
    sessionFile: null,
  };
}

type GeminiDockState = {
  conv_id?: unknown;
  result_path?: unknown;
  status?: unknown;
  exit_code?: unknown;
  error?: unknown;
};

/**
 * Parses the per-run state file plus the result.md path printed on stdout. The upstream CLI
 * writes one tasks/<task_id>-<pid>.json per run and prints the absolute result path on success.
 */
export function parseGeminiDock(
  eventsFile: string,
  expectedConvId: string | null,
  expectedCwd: string,
  runDirectory = path.dirname(eventsFile),
): NativeExecution {
  const runDir = path.resolve(runDirectory);
  let state: GeminiDockState | null = null;
  try {
    const tasks = path.join(runDir, "geminidock-state", "tasks");
    const name = fs
      .readdirSync(tasks)
      .find((entry) => entry.endsWith(".json"));
    if (name) state = JSON.parse(fs.readFileSync(path.join(tasks, name), "utf8"));
  } catch {
    /* missing or unreadable state leaves the result unconfirmed */
  }

  const exitCode = typeof state?.exit_code === "number" ? state.exit_code : null;
  const status = typeof state?.status === "string" ? state.status : null;
  const stateError =
    typeof state?.error === "string" && state.error.trim()
      ? state.error.trim()
      : null;
  const convId =
    typeof state?.conv_id === "string" && state.conv_id.trim()
      ? state.conv_id.trim()
      : (expectedConvId?.trim() ?? null);
  const timedOut = exitCode === 124 || status === "timeout";

  let error: string | null = null;
  let errorCode: string | null = null;
  if (timedOut) {
    error = stateError || "geminidock 超时（退出码 124）";
    errorCode = "TIMEOUT";
  } else if (exitCode !== null && exitCode !== 0) {
    error = stateError || "geminidock 执行失败（退出码 " + exitCode + "）";
  } else if (status === "failed" || status === "cancelled") {
    error = stateError || "geminidock 执行失败（状态: " + status + "）";
  }

  let candidate: string | null = null;
  try {
    const lines = fs.readFileSync(eventsFile, "utf8").split(/\r\n|\n|\r/);
    for (let index = lines.length - 1; index >= 0; index--) {
      const line = lines[index]!.trim();
      if (line) {
        candidate = line;
        break;
      }
    }
  } catch {
    /* no stdout log */
  }
  if (!candidate && typeof state?.result_path === "string")
    candidate = state.result_path.trim() || null;

  let finalText: string | null = null;
  let done = false;
  try {
    if (!candidate) throw new Error("未输出 result.md 路径");
    if (!path.isAbsolute(candidate)) throw new Error("result.md 路径不是绝对路径");
    if (!fs.lstatSync(candidate).isFile()) throw new Error("result.md 不是普通文件");
    const realCwd = fs.realpathSync(expectedCwd);
    const taskRoot = fs.realpathSync(path.join(expectedCwd, ".gemini-task"));
    const realResult = fs.realpathSync(candidate);
    const contained = (root: string, target: string): boolean => {
      const relative = path.relative(root, target);
      return (
        relative !== "" &&
        relative !== ".." &&
        !relative.startsWith(".." + path.sep) &&
        !path.isAbsolute(relative)
      );
    };
    if (
      !contained(realCwd, taskRoot) ||
      !contained(taskRoot, realResult) ||
      path.basename(realResult) !== "result.md"
    )
      throw new Error("result.md 不在当前项目的 .gemini-task 目录内");

    const lines = fs.readFileSync(realResult, "utf8").split(/\r\n|\n|\r/);
    while (lines.length && !lines[lines.length - 1]!.trim()) lines.pop();
    const last = lines[lines.length - 1]?.trim();
    if (last && last.replace(/^[`*_ \t\r]+|[`*_ \t\r]+$/g, "") === "DONE") {
      done = true;
      lines.pop();
      while (lines.length && !lines[lines.length - 1]!.trim()) lines.pop();
    }
    finalText = lines.join("\n") || null;
  } catch (cause) {
    if (error === null) {
      error =
        "geminidock result.md 无效: " +
        (cause instanceof Error ? cause.message : String(cause));
      errorCode = "PROTOCOL_INVALID";
    }
  }

  if (error === null) {
    if (!done) {
      error = "geminidock result.md 末行不是 DONE";
      errorCode = "PROTOCOL_INVALID";
    } else if (!convId) {
      error = "geminidock 状态文件缺少 conv_id";
      errorCode = "PROTOCOL_INVALID";
    }
  }

  return {
    success: error === null,
    nativeSessionId: convId,
    nativeSessionFile: null,
    finalText,
    usage: null,
    error,
    errorCode: error ? errorCode : null,
  };
}
