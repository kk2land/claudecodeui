import fs from "node:fs";
import express from "express";
import { SchedulerStore } from "./store.js";
import { ProjectScheduler } from "./scheduler.js";
import { ResidentTasks } from "./resident.js";
import { ResidentHost, ResidentHostError, processResidentTransport } from "./resident-ipc.js";
import { updateSettings } from "./configuration.js";
import { TelegramNotifier, sendTelegram } from "./telegram.js";
import type { PublicSchedulerSettings } from "../shared/contracts.js";

const token = process.env.CLOUDCLI_PLUGIN_TOKEN;
const directory = process.env.CLOUDCLI_PLUGIN_DATA_DIR;
const catalog = process.env.CLOUDCLI_PROJECTS_FILE;
if (!token || !directory || !catalog)
  throw new Error("定时任务插件必须通过宿主启动");
const store = new SchedulerStore(directory);
const notifier = new TelegramNotifier(store);
// One host channel serves resident tasks and scheduled prompt runs; no second transport.
const residentHost = new ResidentHost(processResidentTransport());
const scheduler = new ProjectScheduler(
  store,
  catalog,
  () => {
    void notifier.flush().catch((error) => console.error(String(error)));
  },
  // Prompt tasks reserve their app session, attach the verified native id, and finish here.
  residentHost,
);
// Resident runtime state always comes from the host; the plugin only stores task metadata.
const resident = new ResidentTasks(
  store,
  residentHost,
  () => {
    void notifier.flush().catch((error) => console.error(String(error)));
  },
  (projectId) => {
    try {
      return scheduler.projects().find((project) => project.id === projectId)?.name ?? null;
    } catch {
      return null;
    }
  },
);
// Recover local state before the ready line; production host sync waits until resident.ready()
// has proved the host has registered this plugin's IPC channel.
scheduler.recover({ syncHost: false });
const app = express();
app.use((req, res, next) => {
  if (req.headers.authorization !== "Bearer " + token) {
    res.sendStatus(401);
    return;
  }
  next();
});
app.use(express.json({ limit: "3mb" }));
const route =
  (
    handler: (req: express.Request) => unknown | Promise<unknown>,
  ): express.RequestHandler =>
  async (req, res, next) => {
    try {
      res.json(await handler(req));
    } catch (error) {
      next(error);
    }
  };
const publicSettings = (): PublicSchedulerSettings => {
  const settings = store.settings();
  const { botToken, ...telegram } = settings.telegram;
  return {
    ...settings,
    telegram: { ...telegram, botTokenConfigured: Boolean(botToken) },
  };
};
app.get(
  "/projects",
  route(() => ({ projects: scheduler.projects() })),
);
app.get(
  "/configuration",
  route((req) => {
    const projectId =
      typeof req.query.projectId === "string" ? req.query.projectId : "";
    const document = scheduler.readConfiguration(projectId);
    if (!document) throw new Error("项目不存在或已归档");
    return document;
  }),
);
app.post(
  "/configuration/preview",
  route((req) => {
    const { projectId, text } = req.body ?? {};
    if (typeof projectId !== "string" || !projectId.trim())
      throw new Error("需要项目 ID");
    if (typeof text !== "string") throw new Error("需要配置文本");
    const preview = scheduler.previewConfiguration(projectId, text);
    if (!preview) throw new Error("项目不存在或已归档");
    return preview;
  }),
);
app.post(
  "/configuration/save",
  route((req) => {
    const { projectId, text, revision } = req.body ?? {};
    if (typeof projectId !== "string" || !projectId.trim())
      throw new Error("需要项目 ID");
    if (typeof text !== "string") throw new Error("需要配置文本");
    // The version must be sent explicitly; an omitted revision must never imply "create".
    if (revision !== null && typeof revision !== "string")
      throw new Error("revision 必须是字符串或 null");
    const result = scheduler.saveConfiguration(projectId, text, revision);
    if (!result) throw new Error("项目不存在或已归档");
    return result;
  }),
);
app.get(
  "/tasks",
  route(() => ({ tasks: scheduler.inventory() })),
);
app.post(
  "/load",
  route((req) => {
    const {
      projectIds,
      removeMissing = false,
      apply = false,
    } = req.body as Record<string, unknown>;
    if (
      projectIds !== undefined &&
      (!Array.isArray(projectIds) ||
        !projectIds.every((id) => typeof id === "string"))
    )
      throw new Error("projectIds 必须是字符串数组");
    if (typeof removeMissing !== "boolean" || typeof apply !== "boolean")
      throw new Error("装载选项必须是布尔值");
    return {
      results: scheduler.load(
        projectIds as string[] | undefined,
        removeMissing,
        apply,
      ),
    };
  }),
);
app.put(
  "/tasks/enabled",
  route((req) => {
    const { projectId, taskId, enabled } = req.body ?? {};
    if (typeof projectId !== "string" || !projectId.trim() ||
        typeof taskId !== "string" || !taskId.trim() || typeof enabled !== "boolean")
      throw new Error("需要项目、任务 ID 和布尔类型的 enabled");
    scheduler.setTaskEnabled(projectId, taskId, enabled);
    return { success: true, enabled };
  }),
);
app.post(
  "/run",
  route((req) => {
    if (
      typeof req.body?.projectId !== "string" ||
      typeof req.body?.taskId !== "string"
    )
      throw new Error("缺少项目或任务 ID");
    return {
      run: scheduler.start(req.body.projectId, req.body.taskId, "manual"),
    };
  }),
);
app.post(
  "/runs/:id/stop",
  route((req) => {
    scheduler.stop(String(req.params.id));
    return { success: true };
  }),
);
app.get(
  "/runs",
  route((req) => ({
    runs: store.runs(
      typeof req.query.projectId === "string" ? req.query.projectId : undefined,
      typeof req.query.taskId === "string" ? req.query.taskId : undefined,
    ),
  })),
);
app.get(
  "/runs/:id/log",
  route((req) =>
    scheduler.log(
      String(req.params.id),
      String(req.query.stream ?? "stdout"),
      Number(req.query.offset ?? 0),
    ),
  ),
);
app.get(
  "/runs/:id",
  route((req) => scheduler.snapshot(String(req.params.id))),
);
app.get("/settings", route(publicSettings));
app.put(
  "/settings",
  route(async (req) => {
    const rotationRequested =
      typeof req.body === "object" &&
      req.body !== null &&
      !Array.isArray(req.body) &&
      req.body.residentRotation !== undefined;
    store.saveSettings(updateSettings(req.body, store.settings()));
    scheduler.cleanup();
    if (rotationRequested) {
      try {
        await resident.syncRotationSettings();
      } catch (error) {
        const message =
          "轮换策略已保存，但宿主未确认，请重试：" +
          (error instanceof Error ? error.message : String(error));
        throw error instanceof ResidentHostError
          ? new ResidentHostError(error.code, message)
          : new Error(message);
      }
    } else {
      // Old clients and non-rotation saves never wait on the host.
      void resident.syncRotationSettings().catch((error) =>
        console.error("[Resident] 轮换设置同步失败：" + String(error)),
      );
    }
    return publicSettings();
  }),
);
app.post(
  "/settings/telegram/test",
  route(async () => {
    await sendTelegram(
      store.settings().telegram,
      "CloudCLI 定时任务：测试告警，渠道配置成功。",
    );
    return { success: true };
  }),
);
app.get(
  "/resident-tasks",
  route(() => resident.list()),
);
app.post(
  "/resident-tasks",
  route((req) => {
    const { sessionId } = req.body ?? {};
    if (typeof sessionId !== "string" || !sessionId.trim())
      throw new Error("需要会话 ID");
    // Wrapped so the session menu can confirm the generated task id; controls return the row.
    return resident.create(sessionId).then((task) => ({ task }));
  }),
);
app.get(
  "/resident-tasks/:id",
  route((req) => resident.detail(String(req.params.id))),
);
app.get(
  "/resident-tasks/:id/logs",
  route((req) => {
    // Transport parsing only; page size bounds and the opaque cursor semantics stay in the host.
    const cursor = req.query.cursor;
    if (cursor !== undefined && typeof cursor !== "string")
      throw new Error("cursor 必须是字符串");
    const rawLimit = req.query.limit;
    let limit: number | undefined;
    if (rawLimit !== undefined) {
      if (typeof rawLimit !== "string" || !/^[0-9]+$/.test(rawLimit))
        throw new Error("limit 必须是正整数");
      limit = Number(rawLimit);
      if (!Number.isSafeInteger(limit) || limit < 1)
        throw new Error("limit 必须是正整数");
    }
    return resident.logs(String(req.params.id), { cursor, limit });
  }),
);
app.get(
  "/resident-tasks/:id/rotation",
  route((req) => resident.rotationDetail(String(req.params.id))),
);
app.patch(
  "/resident-tasks/:id",
  route((req) => {
    const { enabled, visible, rotationEnabled } = req.body ?? {};
    if (
      enabled === undefined &&
      visible === undefined &&
      rotationEnabled === undefined
    )
      throw new Error("需要布尔类型的 enabled、visible 或 rotationEnabled");
    if (enabled !== undefined && typeof enabled !== "boolean")
      throw new Error("enabled 必须是布尔值");
    if (visible !== undefined && typeof visible !== "boolean")
      throw new Error("visible 必须是布尔值");
    if (rotationEnabled !== undefined && typeof rotationEnabled !== "boolean")
      throw new Error("rotationEnabled 必须是布尔值");
    return resident.update(String(req.params.id), {
      enabled,
      visible,
      rotationEnabled,
    });
  }),
);
app.delete(
  "/resident-tasks/:id",
  route((req) => resident.remove(String(req.params.id))),
);
app.post(
  "/resident-tasks/:id/stop",
  route((req) => resident.stop(String(req.params.id))),
);
app.post(
  "/resident-tasks/:id/continue",
  route((req) => resident.resume(String(req.params.id))),
);
app.use(
  (
    error: Error,
    _req: express.Request,
    res: express.Response,
    _next: express.NextFunction,
  ) => {
    const secret = store.settings().telegram.botToken;
    const message = secret
      ? error.message.replaceAll(secret, "[redacted]")
      : error.message;
    if (!(error instanceof ResidentHostError)) {
      res.status(400).json({ error: message });
      return;
    }
    // A host answer must stay distinguishable from a transport failure.
    const status =
      error.code === "not_found"
        ? 404
        : error.code === "invalid_request"
          ? 400
          : error.code === "host_unavailable" || error.code === "timeout"
            ? 503
            : 409;
    res.status(status).json({ error: message, code: error.code });
  },
);
const server = app.listen(0, "127.0.0.1", () => {
  const address = server.address();
  if (address && typeof address !== "string")
    process.stdout.write(
      JSON.stringify({ ready: true, port: address.port }) + "\n",
    );
  // Reconcile already stored tasks and session bindings with the host; plugin restarts never
  // resume a run, and a failed reconciliation is reported rather than treated as a deletion.
  void resident
    .ready()
    .then(() => scheduler.syncHost())
    .catch((error) => console.error("[Resident] 对账失败：" + String(error)));
});
const maintenance = setInterval(() => {
  try {
    scheduler.maintenance();
  } catch (error) {
    console.error(String(error));
  }
  void notifier.flush().catch((error) => console.error(String(error)));
}, 1000);
const cleanup = setInterval(() => {
  try {
    scheduler.cleanup();
  } catch (error) {
    console.error(String(error));
  }
}, 60000);
let closing = false;
async function close(): Promise<void> {
  if (closing) return;
  closing = true;
  clearInterval(maintenance);
  clearInterval(cleanup);
  notifier.stop();
  server.close();
  server.closeAllConnections();
  // Stop runs and release their host slots before the IPC channel is closed.
  await scheduler.close();
  residentHost.close();
  // Notification transport may still be unwinding. It cannot access a closed database.
  process.exit(0);
}
process.on("SIGTERM", () => {
  void close();
});
process.on("SIGINT", () => {
  void close();
});
process.on("disconnect", () => {
  void close();
});
if (!process.connected) throw new Error("宿主 IPC 通道未建立");
// Ensure a data directory exists even before the first imported job produces logs.
fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
