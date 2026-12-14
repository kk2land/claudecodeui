import fs from "node:fs";
import path from "node:path";
import type {
  WorkerOwner,
  WorkerProjectOption,
  WorkerStartWorkspace,
} from "../shared/contracts.js";
import { WorkerFailure } from "./shared/index.js";

/**
 * Reads the host-published local project catalog from `CLOUDCLI_PROJECTS_FILE`. Missing,
 * unreadable, or malformed files yield an empty list instead of failing unrelated flows.
 */
export function workerProjects(): WorkerProjectOption[] {
  const file = process.env.CLOUDCLI_PROJECTS_FILE;
  if (!file?.trim()) return [];
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch {
    return [];
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  const items = (parsed as { projects?: unknown } | null)?.projects;
  if (!Array.isArray(items)) return [];
  const projects: WorkerProjectOption[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    const id = typeof record.id === "string" ? record.id.trim() : "";
    const projectPath = typeof record.path === "string" ? record.path.trim() : "";
    if (!id || !projectPath || seen.has(id)) continue;
    const name =
      typeof record.name === "string" && record.name.trim()
        ? record.name.trim()
        : path.basename(projectPath) || id;
    seen.add(id);
    projects.push({ id, name, path: projectPath });
  }
  return projects;
}

/**
 * Resolves the target local project root for a Worker workspace without changing the owner's
 * project identity. Enforces the persisted project blacklist on both source and target projects.
 */
export function resolveTaskProject(
  owner: Pick<WorkerOwner, "projectId" | "projectPath">,
  workspace: WorkerStartWorkspace,
  blockedProjectIds: readonly string[],
): string {
  if (blockedProjectIds.includes(owner.projectId))
    throw new WorkerFailure(
      "PROJECT_WORKERS_BLOCKED",
      "该项目已在 CloudCLI Worker 设置中关闭 Worker，请主代理自行完成本次任务，不要重试 worker_start 或 worker_resume。",
    );
  const rawProjectId = workspace.projectId;
  if (rawProjectId !== undefined) {
    if (typeof rawProjectId !== "string" || !rawProjectId.trim())
      throw new WorkerFailure("INVALID_INPUT", "workspace.projectId 必须是非空字符串");
  }
  const targetId = rawProjectId?.trim();
  if (!targetId || targetId === owner.projectId) return owner.projectPath;
  if (blockedProjectIds.includes(targetId))
    throw new WorkerFailure(
      "PROJECT_WORKERS_BLOCKED",
      `目标项目 ${targetId} 已在 CloudCLI Worker 设置中关闭 Worker`,
    );
  const project = workerProjects().find((item) => item.id === targetId);
  if (!project)
    throw new WorkerFailure("PROJECT_NOT_FOUND", `未找到本机目标项目: ${targetId}`);
  try {
    if (!fs.statSync(project.path).isDirectory())
      throw new WorkerFailure(
        "PATH_INVALID",
        `目标项目目录不是有效目录: ${project.path}`,
      );
  } catch (error) {
    if (error instanceof WorkerFailure) throw error;
    throw new WorkerFailure(
      "PATH_INVALID",
      `目标项目目录不存在或不可访问: ${project.path}`,
    );
  }
  return project.path;
}
