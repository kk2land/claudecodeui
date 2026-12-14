import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { WorkerFailure } from "./shared/index.js";
import type { WorkerRecord, WorkerStartWorkspace } from "./shared/index.js";
import { resolveTaskWritePaths } from "./task-workspace.js";

const run = promisify(execFile);
const SETUP_TIMEOUT_MS = 5 * 60 * 1000;
const CLEANUP_TIMEOUT_MS = 2 * 60 * 1000;

const configSchema = z
  .object({
    copy: z.array(z.string()).optional(),
    setup: z.string().optional(),
    cleanup: z.string().optional(),
    port: z.boolean().optional(),
    env: z.record(z.string(), z.string()).optional(),
  })
  .strict();

type WorktreeConfig = z.infer<typeof configSchema>;

function inside(parent: string, child: string): boolean {
  const prefix = parent.endsWith(path.sep) ? parent : parent + path.sep;
  return child.startsWith(prefix);
}

async function git(cwd: string, args: string[]): Promise<string> {
  try {
    const result = await run("git", ["-C", cwd, ...args], {
      encoding: "utf8",
      maxBuffer: 4 * 1024 * 1024,
    });
    return result.stdout;
  } catch (error) {
    const failure = error as { stderr?: string; message?: string };
    throw new WorkerFailure(
      "GIT_FAILED",
      (failure.stderr || failure.message || "git 执行失败").trim(),
    );
  }
}

async function gitSucceeds(cwd: string, args: string[]): Promise<boolean> {
  try {
    await run("git", ["-C", cwd, ...args], { encoding: "utf8" });
    return true;
  } catch {
    return false;
  }
}

/** Reserves a free localhost port and releases it for the setup script. */
async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  if (!port) throw new WorkerFailure("PORT_UNAVAILABLE", "无法分配本机可用端口");
  return port;
}

async function real(pathname: string): Promise<string> {
  try {
    return await fs.promises.realpath(pathname);
  } catch {
    throw new WorkerFailure("PATH_INVALID", "目录不存在或无法访问: " + pathname);
  }
}

/** Kills only the process group this script created; background services keep their own group. */
function killGroup(pid: number): void {
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      /* the timer's close event still reports the timeout */
    }
  }
}

/** Git worktree creation/validation and the narrow cleanup path required by the contract. */
export class WorkspaceManager {
  constructor(readonly dataDirectory: string) {}

  /** Resolves the declared workspace once at admission; existing directories are never created. */
  async resolve(
    workerId: string,
    projectPath: string,
    input: WorkerStartWorkspace,
  ): Promise<WorkerRecord["workspace"]> {
    if (input.mode === "existing")
      return {
        mode: "existing",
        path: await this.existingPath(projectPath, input.cwd),
      };
    const source = (await git(projectPath, ["rev-parse", "--show-toplevel"])).trim();
    if (!source)
      throw new WorkerFailure("NOT_A_REPOSITORY", "项目目录不是 Git 仓库");
    const sourceRoot = await real(source);
    const status = await git(sourceRoot, [
      "status",
      "--porcelain=v1",
      "--untracked-files=normal",
    ]);
    if (status.trim() && !input.allowDirtySource)
      throw new WorkerFailure(
        "DIRTY_SOURCE",
        "源仓库存在未提交改动；确认后使用 allowDirtySource=true",
      );
    const baseRef = input.baseRef?.trim() || "HEAD";
    const baseCommit = (
      await git(sourceRoot, ["rev-parse", "--verify", baseRef + "^{commit}"])
    ).trim();
    if (!baseCommit)
      throw new WorkerFailure("BASE_REF_INVALID", "无法解析 worktree 基线: " + baseRef);
    const target = path.join(this.dataDirectory, "worktrees", workerId);
    const branch = "cloudcli-worker/" + workerId;
    if (fs.existsSync(target))
      throw new WorkerFailure("WORKTREE_EXISTS", "worktree 目录已存在: " + target);
    await fs.promises.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
    try {
      await git(sourceRoot, ["worktree", "add", "-b", branch, target, baseCommit]);
    } catch (error) {
      // A failed add must not leave a partial worktree reported as a usable worker.
      try {
        await git(sourceRoot, ["worktree", "remove", "--force", target]);
      } catch {
        /* a partial directory may remain for the operator; the run is still failed */
      }
      throw error;
    }
    const workspace: WorkerRecord["workspace"] = {
      mode: "worktree",
      path: await real(target),
      sourcePath: sourceRoot,
      baseCommit,
      createdByPlugin: true,
      branch,
    };
    if (input.setup) {
      workspace.setup = true;
      let config: WorktreeConfig | undefined;
      let setupStarted = false;
      try {
        config = await this.config(sourceRoot);
        await this.prepare(sourceRoot, workspace, config);
        if (config.setup) {
          setupStarted = true;
          await this.script(
            "setup",
            config.setup,
            workspace,
            this.scriptEnv(workerId, sourceRoot, workspace, config),
          );
        }
      } catch (error) {
        // Only a started setup script can have created resources worth cleaning. Copy/port
        // failures must not run cleanup against things that were never created.
        if (setupStarted && config?.cleanup)
          await this.script(
            "cleanup",
            config.cleanup,
            workspace,
            this.scriptEnv(workerId, sourceRoot, workspace, config),
          ).catch(() => undefined);
        await git(sourceRoot, ["worktree", "remove", "--force", target]).catch(
          () => undefined,
        );
        throw error;
      }
    }
    return workspace;
  }

  /** Reads the source repository's local preset; never anything from the checkout itself. */
  private async config(sourceRoot: string): Promise<WorktreeConfig> {
    const commonDir = (
      await git(sourceRoot, ["rev-parse", "--git-common-dir"])
    ).trim();
    const root =
      commonDir && !path.isAbsolute(commonDir)
        ? path.resolve(sourceRoot, commonDir)
        : commonDir;
    const file = path.join(root, "info", "cloudcli-worker.json");
    let raw: string;
    try {
      raw = await fs.promises.readFile(file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT")
        throw new WorkerFailure(
          "WORKTREE_CONFIG_MISSING",
          "已启用 worktree 初始化但缺少本地配置: " + file,
        );
      throw new WorkerFailure(
        "WORKTREE_CONFIG_INVALID",
        "无法读取 worktree 初始化配置: " + file,
      );
    }
    let value: unknown;
    try {
      value = JSON.parse(raw);
    } catch {
      throw new WorkerFailure(
        "WORKTREE_CONFIG_INVALID",
        "worktree 初始化配置不是合法 JSON: " + file,
      );
    }
    const parsed = configSchema.safeParse(value);
    if (!parsed.success)
      throw new WorkerFailure(
        "WORKTREE_CONFIG_INVALID",
        "worktree 初始化配置字段类型不正确: " + file,
      );
    return parsed.data;
  }

  private async prepare(
    sourceRoot: string,
    workspace: WorkerRecord["workspace"],
    config: WorktreeConfig,
  ): Promise<void> {
    for (const entry of config.copy ?? [])
      await this.copy(sourceRoot, workspace.path, entry);
    if (config.port) workspace.port = await freePort();
  }

  /**
   * Copies one explicitly declared, ignored regular file. Absolute or escaping paths, symlinks,
   * tracked files, existing targets and targets that would stop being ignored are rejected.
   */
  private async copy(
    sourceRoot: string,
    targetRoot: string,
    declared: string,
  ): Promise<void> {
    const entry = declared.trim();
    const relative = path.normalize(entry);
    if (
      !entry ||
      path.isAbsolute(entry) ||
      relative === "." ||
      relative === ".." ||
      relative.startsWith(".." + path.sep)
    )
      throw new WorkerFailure(
        "COPY_INVALID",
        "copy 只允许仓库内明确相对路径: " + entry,
      );
    const from = path.join(sourceRoot, relative);
    let stat: fs.Stats;
    let realFrom: string;
    try {
      stat = await fs.promises.lstat(from);
      realFrom = await fs.promises.realpath(from);
    } catch {
      throw new WorkerFailure("COPY_INVALID", "copy 源文件不存在或无法解析: " + entry);
    }
    if (stat.isSymbolicLink() || !stat.isFile())
      throw new WorkerFailure(
        "COPY_INVALID",
        "copy 只允许普通文件且不允许符号链接: " + entry,
      );
    if (!inside(sourceRoot, realFrom))
      throw new WorkerFailure("COPY_INVALID", "copy 源文件越出仓库: " + entry);
    if (!(await gitSucceeds(sourceRoot, ["check-ignore", "-q", "--", relative])))
      throw new WorkerFailure(
        "COPY_NOT_IGNORED",
        "copy 只允许 gitignored 文件: " + entry,
      );
    const to = path.join(targetRoot, relative);
    const realTo = resolveTaskWritePaths(targetRoot, [relative])[0];
    if (realTo === targetRoot || !inside(targetRoot, realTo))
      throw new WorkerFailure("COPY_INVALID", "copy 目标越出 worktree: " + entry);
    if (fs.lstatSync(to, { throwIfNoEntry: false }))
      throw new WorkerFailure("COPY_OVERWRITE", "copy 目标已存在，拒绝覆盖: " + entry);
    if (!(await gitSucceeds(targetRoot, ["check-ignore", "-q", "--", relative])))
      throw new WorkerFailure(
        "COPY_NOT_IGNORED",
        "copy 目标在 worktree 中不再被忽略: " + entry,
      );
    await fs.promises.mkdir(path.dirname(to), { recursive: true });
    await fs.promises.copyFile(from, to);
  }

  private scriptEnv(
    workerId: string,
    sourceRoot: string,
    workspace: WorkerRecord["workspace"],
    config: WorktreeConfig,
  ): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ...config.env,
    };
    for (const key of Object.keys(env))
      if (key.startsWith("CLOUDCLI_PLUGIN_")) delete env[key];
    env.CLOUDCLI_WORKTREE = workspace.path;
    env.CLOUDCLI_PROJECT_ROOT = sourceRoot;
    env.CLOUDCLI_WORKER_ID = workerId;
    if (workspace.port) env.PORT = String(workspace.port);
    return env;
  }

  /** Runs a preset script with a hard timeout; output is ignored so it cannot leak or overflow. */
  private script(
    phase: "setup" | "cleanup",
    script: string,
    workspace: WorkerRecord["workspace"],
    env: NodeJS.ProcessEnv,
  ): Promise<void> {
    const limit = phase === "setup" ? SETUP_TIMEOUT_MS : CLEANUP_TIMEOUT_MS;
    return new Promise((resolve, reject) => {
      let timedOut = false;
      const child = spawn("/bin/sh", ["-c", script], {
        cwd: workspace.path,
        env,
        stdio: "ignore",
        detached: process.platform !== "win32",
      });
      const timer = setTimeout(() => {
        timedOut = true;
        if (child.pid) killGroup(child.pid);
      }, limit);
      child.once("error", () => {
        clearTimeout(timer);
        reject(this.scriptFailure(phase, "无法启动"));
      });
      child.once("close", (code) => {
        clearTimeout(timer);
        if (code === 0) resolve();
        else reject(this.scriptFailure(phase, timedOut ? "超时" : "退出码 " + code));
      });
    });
  }

  private scriptFailure(phase: "setup" | "cleanup", detail: string): WorkerFailure {
    return new WorkerFailure(
      phase === "setup" ? "SETUP_FAILED" : "CLEANUP_FAILED",
      (phase === "setup" ? "初始化" : "清理") +
        "脚本失败（" +
        detail +
        "）: " +
        path.join("info", "cloudcli-worker.json"),
    );
  }

  private async existingPath(projectPath: string, cwd?: string): Promise<string> {
    const requested = await real(path.resolve(projectPath, cwd?.trim() || "."));
    const stat = await fs.promises.stat(requested);
    if (!stat.isDirectory())
      throw new WorkerFailure("PATH_INVALID", "existing 工作目录不是目录");
    const root = await real(projectPath);
    if (requested === root || inside(root, requested)) return requested;
    let worktrees = "";
    try {
      worktrees = await git(root, ["worktree", "list", "--porcelain"]);
    } catch {
      worktrees = "";
    }
    const allowed = worktrees
      .split("\n")
      .filter((line) => line.startsWith("worktree "))
      .map((line) => line.slice("worktree ".length));
    for (const candidate of allowed) {
      try {
        const worktree = await fs.promises.realpath(candidate);
        if (worktree === requested || inside(worktree, requested)) return requested;
      } catch {
        /* deleted worktree entries cannot authorize a directory */
      }
    }
    throw new WorkerFailure(
      "PATH_NOT_ALLOWED",
      "existing 目录不属于项目或其 Git worktree",
    );
  }

  /** Removes only a plugin-created, clean, stopped worktree; branch, sessions and logs stay. */
  async cleanup(worker: WorkerRecord): Promise<void> {
    const workspace = worker.workspace;
    if (
      workspace.mode !== "worktree" ||
      !workspace.createdByPlugin ||
      !workspace.sourcePath
    )
      throw new WorkerFailure(
        "CLEANUP_NOT_ALLOWED",
        "只能清理插件创建且未清理的 worktree",
      );
    const managed = path.join(this.dataDirectory, "worktrees", worker.id);
    let managedStat: fs.Stats;
    try {
      managedStat = fs.lstatSync(managed);
    } catch {
      throw new WorkerFailure("WORKTREE_MISSING", "worktree 记录目录已不存在");
    }
    if (!managedStat.isDirectory() || managedStat.isSymbolicLink())
      throw new WorkerFailure(
        "CLEANUP_NOT_ALLOWED",
        "worktree 路径不是插件创建的普通目录",
      );
    let target: string;
    let expected: string;
    try {
      target = await fs.promises.realpath(workspace.path);
      expected = await fs.promises.realpath(managed);
    } catch {
      throw new WorkerFailure("WORKTREE_MISSING", "worktree 记录目录已不存在");
    }
    if (target !== expected)
      throw new WorkerFailure(
        "CLEANUP_NOT_ALLOWED",
        "worktree 路径不属于插件数据目录",
      );
    const status = await git(target, [
      "status",
      "--porcelain=v1",
      "--untracked-files=normal",
    ]);
    if (status.trim())
      throw new WorkerFailure("WORKTREE_DIRTY", "worktree 有未提交改动，拒绝清理");
    const listed = await git(workspace.sourcePath, [
      "worktree",
      "list",
      "--porcelain",
    ]);
    const registered = listed
      .split("\n")
      .filter((line) => line.startsWith("worktree "))
      .some((line) => path.resolve(line.slice("worktree ".length)) === target);
    if (!registered)
      throw new WorkerFailure("WORKTREE_MISSING", "worktree 未注册在源仓库");
    if (workspace.setup) {
      const config = await this.config(workspace.sourcePath);
      if (config.cleanup)
        await this.script(
          "cleanup",
          config.cleanup,
          workspace,
          this.scriptEnv(worker.id, workspace.sourcePath, workspace, config),
        );
    }
    await git(workspace.sourcePath, ["worktree", "remove", target]);
  }
}
