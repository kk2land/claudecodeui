import {
  residentBindingsDb,
  residentRotationDb,
  scheduledMessagesDb,
  scheduledTaskSessionsDb,
  sessionDraftsDb,
  sessionsDb,
} from '@/modules/database/index.js';
import type {
  ResidentBindingRecord,
  ResidentRotationHistoryRecord,
} from '@/modules/database/index.js';
import { chatRunRegistry } from '@/modules/websocket/index.js';
import { DEFAULT_RESIDENT_ROTATION } from '@/shared/index.js';
import type {
  ProviderRuntimeGateway,
  ResidentRotationSettings,
  StageLogInput,
} from '@/shared/index.js';
import { AppError } from '@/shared/utils.js';

/** Timing defaults consumed by the resident host's scan and candidate proof waits. */
export const DEFAULT_ROTATION_SCAN_INTERVAL_MS = 600_000;
export const DEFAULT_ROTATION_HANDOFF_TIMEOUT_MS = 10 * 60_000;
export const DEFAULT_ROTATION_PROOF_TIMEOUT_MS = 30_000;
export const ROTATION_PROOF_POLL_MS = 25;

const DAY_MS = 86_400_000;

const ROTATION_LIMITS: Record<
  Exclude<keyof ResidentRotationSettings, 'enabled'>,
  number
> = {
  maxSizeMB: 102_400,
  maxAgeHours: 8_760,
  historyDays: 3_650,
  historyMaxMB: 1_048_576,
  memoryKB: 128,
};

type RotationMemoryFields = {
  goal: string;
  rules: string;
  progress: string;
  processedCursor: string;
  nextStep: string;
};

/** Parses one `configureRotation` request; consumed by the resident host IPC boundary. */
export function readRotationSettings(payload: Record<string, unknown>): ResidentRotationSettings {
  const raw = payload.settings;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new AppError('"settings" must be a rotation settings object.', {
      code: 'invalid_request',
      statusCode: 400,
    });
  }
  const input = raw as Record<string, unknown>;
  if (typeof input.enabled !== 'boolean') {
    throw new AppError('"settings.enabled" must be a boolean.', {
      code: 'invalid_request',
      statusCode: 400,
    });
  }
  const settings: ResidentRotationSettings = { ...DEFAULT_RESIDENT_ROTATION, enabled: input.enabled };
  for (const key of Object.keys(ROTATION_LIMITS) as Array<keyof typeof ROTATION_LIMITS>) {
    const value = input[key];
    const minimum = key === 'maxAgeHours' ? 0 : 1;
    if (!Number.isInteger(value) || (value as number) < minimum || (value as number) > ROTATION_LIMITS[key]) {
      throw new AppError(
        key === 'maxAgeHours'
          ? `"settings.maxAgeHours" must be an integer from 0 to ${ROTATION_LIMITS.maxAgeHours}.`
          : `"settings.${key}" must be a positive integer no greater than ${ROTATION_LIMITS[key]}.`,
        { code: 'invalid_request', statusCode: 400 },
      );
    }
    settings[key] = value as number;
  }
  return settings;
}

/**
 * Reads only the explicit `rotation_handoff` protocol. Ordinary stage logs and
 * alternate encodings are never treated as handoff memory.
 */
export function readRotationMemory(input: StageLogInput): RotationMemoryFields | null {
  if (input.status !== 'rotation_handoff') return null;
  const candidate = input.data;
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return null;
  const goal = typeof candidate.goal === 'string' ? candidate.goal.trim() : '';
  const progress = typeof candidate.progress === 'string' ? candidate.progress.trim() : '';
  const nextStep = typeof candidate.nextStep === 'string' ? candidate.nextStep.trim() : '';
  if (!goal || !progress || !nextStep) return null;
  if (typeof candidate.rules !== 'string' || typeof candidate.processedCursor !== 'string') return null;
  return {
    goal,
    rules: candidate.rules.trim(),
    progress,
    processedCursor: candidate.processedCursor.trim(),
    nextStep,
  };
}

/** Instruction carried by stage_log and app-server steer; consumed by the resident host. */
export function rotationInstruction(maxMemoryKB: number): string {
  return [
    '宿主请求轮换当前常驻会话。请不要开始新工作，在当前命令或步骤的安全点收尾。',
    `调用 stage_log，status 必须设为 rotation_handoff，data 传入 {goal, progress, nextStep, rules, processedCursor}；goal、progress、nextStep 必须非空，rules 与 processedCursor 可以是空字符串，总大小不超过 ${maxMemoryKB} KB。`,
    '提交记忆后立即结束当前轮次；不要中断正在执行的命令，也不要重复已完成的工作。',
  ].join('\n');
}

/** First-turn prompt for a fresh resident generation; consumed by the resident host. */
export function rotationContinuationPrompt(memory: string): string {
  return [
    '常驻任务已切换到新会话。以下是上一代独立保存的交接记忆：',
    memory,
    '请先核对目标、规则、进度和已处理游标，从下一步继续；不要自动重跑已完成的工作。',
  ].join('\n\n');
}

/**
 * Cleans withdrawn generation history for the resident host. Only retired,
 * non-reused rows are eligible (the original generation included), and
 * capacity counts only those rows.
 */
export async function cleanupRotationHistory(input: {
  settings: ResidentRotationSettings;
  now: () => number;
  runtime: ProviderRuntimeGateway;
  deleteCodexThread?: (threadId: string) => Promise<void>;
  invalidateSessionHistory?: (sessionId: string) => void;
}): Promise<{ deleted: number; failed: number; skipped: number }> {
  const summary = { deleted: 0, failed: 0, skipped: 0 };
  const history = residentRotationDb.listAllHistory();
  if (history.length === 0) return summary;
  const byTask = new Map<string, ResidentRotationHistoryRecord[]>();
  for (const row of history) {
    const rows = byTask.get(row.taskId) ?? [];
    rows.push(row);
    byTask.set(row.taskId, rows);
  }
  const cutoff = input.now() - input.settings.historyDays * DAY_MS;
  const maxBytes = input.settings.historyMaxMB * 1024 * 1024;

  const classify = (
    row: ResidentRotationHistoryRecord,
    binding: ResidentBindingRecord | null,
  ) => {
    if (
      row.reused
      || !row.retired
      || (binding && (
        binding.sessionId === row.sessionId
        || binding.providerSessionId === row.providerSessionId
      ))
      || residentBindingsDb.isSessionProtected(row.sessionId)
      || residentBindingsDb.isProviderSessionProtected('codex', row.providerSessionId)
      || scheduledTaskSessionsDb.isSessionProtected(row.sessionId)
      || scheduledTaskSessionsDb.isProviderSessionProtected('codex', row.providerSessionId)
    ) {
      return 'protected' as const;
    }
    const nativeState = input.runtime.getState?.('codex', row.sessionId);
    if (
      chatRunRegistry.isProcessing(row.sessionId)
      || sessionDraftsDb.hasQueuedMessages(row.sessionId)
      || scheduledMessagesDb.hasPendingForSession(row.sessionId)
      || input.runtime.hasBackgroundWork(row.sessionId)
      || nativeState?.goal?.status === 'active'
      || ['starting', 'running', 'stopping', 'stopFailed'].includes(
        nativeState?.phase ?? '',
      )
    ) {
      return 'protected' as const;
    }
    const session = sessionsDb.getSessionById(row.sessionId);
    if (!session) return 'missing' as const;
    if (!session.provider_session_id) return 'no-native' as const;
    if (session.provider_session_id !== row.providerSessionId) return 'reused' as const;
    return 'eligible' as const;
  };

  for (const [taskId, rows] of byTask) {
    const binding = residentBindingsDb.getByTaskId(taskId);
    const entries = rows.map((row) => ({ row, action: classify(row, binding) }));
    let totalBytes = entries.reduce(
      (sum, entry) => sum + (
        entry.action === 'eligible' ? Math.max(0, entry.row.sizeBytes) : 0
      ),
      0,
    );
    for (const entry of entries) {
      const { row, action } = entry;
      const expired = Date.parse(row.rotatedAt) < cutoff;
      if (!expired && totalBytes <= maxBytes) break;

      const release = chatRunRegistry.beginHistoryCleanup(row.sessionId);
      try {
        // The entries snapshot predates any awaits of earlier rows. Re-read
        // the actual history row so a message that already started (even a
        // short turn that finished) or a new owner is never deleted from the
        // stale snapshot.
        const latest = residentRotationDb.getHistoryBySession(row.sessionId);
        if (
          !latest
          || latest.taskId !== taskId
          || latest.providerSessionId !== row.providerSessionId
        ) {
          if (action === 'eligible') totalBytes -= Math.max(0, row.sizeBytes);
          summary.skipped += 1;
          continue;
        }
        const currentAction = classify(latest, residentBindingsDb.getByTaskId(taskId));
        if (currentAction === 'protected' || currentAction === 'no-native') {
          if (action === 'eligible') totalBytes -= Math.max(0, row.sizeBytes);
          summary.skipped += 1;
          continue;
        }
        if (currentAction === 'reused') {
          residentRotationDb.markHistoryReused(latest.sessionId);
          if (action === 'eligible') totalBytes -= Math.max(0, row.sizeBytes);
          summary.skipped += 1;
          continue;
        }
        if (currentAction === 'missing') {
          residentRotationDb.removeHistory(latest.sessionId);
          if (action === 'eligible') totalBytes -= Math.max(0, row.sizeBytes);
          summary.deleted += 1;
          continue;
        }
        if (!input.deleteCodexThread) {
          summary.skipped += 1;
          continue;
        }
        await input.deleteCodexThread(latest.providerSessionId);
        const removed = sessionsDb.deleteRetiredRotationSession(
          latest.sessionId,
          latest.providerSessionId,
        );
        if (!removed) {
          summary.skipped += 1;
          continue;
        }
        input.invalidateSessionHistory?.(latest.sessionId);
        if (action === 'eligible') totalBytes -= Math.max(0, row.sizeBytes);
        summary.deleted += 1;
      } catch (error) {
        summary.failed += 1;
        console.error('[ProjectScheduler] Rotation history cleanup failed', {
          sessionId: row.sessionId,
          error: error instanceof Error ? error.message : String(error),
        });
      } finally {
        release();
      }
    }
  }
  return summary;
}
