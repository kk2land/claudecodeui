import assert from "node:assert/strict";
import test from "node:test";
import { fork, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseTasks } from "../server/configuration.js";
import { SchedulerStore } from "../server/store.js";
import { DEFAULT_RESIDENT_ROTATION } from "../shared/contracts.js";
import type {
  ResidentIpcRequest,
  ResidentRotationSettings,
} from "../shared/contracts.js";

const CHANNEL = "cloudcli-scheduler-resident";

async function waitFor(read: () => boolean, timeout = 3000): Promise<void> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (read()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("Timed out waiting for startup sync");
}

test(
  "production startup syncs host bindings and rotation only after the host channel is ready",
  { timeout: 15000 },
  async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "scheduler-startup-sync-"));
    const project = path.join(root, "project");
    const data = path.join(root, "data");
    fs.mkdirSync(project, { recursive: true });
    const catalog = path.join(root, "projects.json");
    fs.writeFileSync(
      catalog,
      JSON.stringify({
        generatedAt: Date.now(),
        projects: [{ id: "p", name: "project", path: project }],
      }),
    );
    const policy: ResidentRotationSettings = {
      ...DEFAULT_RESIDENT_ROTATION,
      maxSizeMB: 80,
      memoryKB: 32,
    };
    const store = new SchedulerStore(data);
    store.importProject(
      "p",
      parseTasks(
        {
          version: 1,
          tasks: [
            {
              id: "agent",
              type: "prompt",
              cron: "0 0 0 1 1 *",
              prompt: "run",
              agent: { provider: "codex", model: "default" },
            },
          ],
        },
        project,
        store.settings(),
      ),
      true,
    );
    store.saveSettings({ ...store.settings(), residentRotation: policy });
    store.close();

    let child: ChildProcess | undefined;
    t.after(async () => {
      if (child && child.exitCode === null && child.signalCode === null) {
        child.kill("SIGTERM");
        await once(child, "close").catch(() => {});
      }
      fs.rmSync(root, { recursive: true, force: true });
    });
    child = fork(
      fileURLToPath(new URL("../dist/server.mjs", import.meta.url)),
      [],
      {
        execArgv: [],
        env: {
          ...process.env,
          CLOUDCLI_PLUGIN_TOKEN: "startup-sync-token",
          CLOUDCLI_PLUGIN_DATA_DIR: data,
          CLOUDCLI_PROJECTS_FILE: catalog,
        },
        stdio: ["ignore", "pipe", "pipe", "ipc"],
      },
    );

    let ready = false;
    let requestsBeforeReady = 0;
    let stderr = "";
    const requests: ResidentIpcRequest[] = [];
    child.stderr?.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.on("message", (raw: unknown) => {
      const message = raw as ResidentIpcRequest;
      if (!message || message.channel !== CHANNEL || message.kind !== "request") return;
      requests.push(message);
      if (!ready) {
        requestsBeforeReady++;
        return;
      }
      const reply = (value: unknown) =>
        child!.send({
          channel: CHANNEL,
          id: message.id,
          kind: "response",
          ok: true,
          value,
        });
      if (message.action === "status") reply({ bindings: [] });
      else if (message.action === "configureRotation") reply({ configured: true });
      else if (message.action === "scheduledSyncTasks") reply({ released: 0 });
    });

    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("plugin did not start")), 5000);
      let buffer = "";
      child!.once("exit", () => {
        clearTimeout(timeout);
        reject(new Error(stderr));
      });
      child!.stdout?.on("data", (chunk) => {
        buffer += String(chunk);
        for (const line of buffer.split("\n")) {
          try {
            const value = JSON.parse(line) as { ready?: boolean; port: number };
            if (ready || !value.ready) continue;
            ready = true;
            clearTimeout(timeout);
            resolve();
          } catch {
            /* wait for the readiness line */
          }
        }
      });
    });

    assert.equal(
      requestsBeforeReady,
      0,
      "the plugin must not send IPC requests before the host registers the channel",
    );
    await waitFor(
      () =>
        requests.some((message) => message.action === "configureRotation") &&
        requests.some((message) => message.action === "scheduledSyncTasks"),
    );
    await new Promise((resolve) => setTimeout(resolve, 100));

    const rotations = requests.filter(
      (message) => message.action === "configureRotation",
    );
    const statuses = requests.filter((message) => message.action === "status");
    const taskSyncs = requests.filter(
      (message) => message.action === "scheduledSyncTasks",
    );
    assert.equal(statuses.length, 1);
    assert.equal(rotations.length, 1);
    assert.deepEqual(rotations[0]!.payload, { settings: policy });
    assert.equal(taskSyncs.length, 1);
    assert.deepEqual(taskSyncs[0]!.payload, { projectId: "p", taskIds: ["agent"] });
    assert.doesNotMatch(stderr, /宿主常驻任务通道超时|宿主任务同步失败/);
  },
);
