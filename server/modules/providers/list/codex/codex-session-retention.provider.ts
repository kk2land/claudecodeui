import { CODEX_MAGPIE_WORKER_SESSION_SOURCE, sessionsDb } from '@/modules/database/index.js';
import { codexAppServer } from '@/modules/providers/list/codex/codex-app-server.client.js';
import { sessionHistoryCache } from '@/modules/providers/services/session-history-cache.service.js';
import {
  WORKER_NATIVE_SESSION_RETENTION_MS,
  extractFirstValidJsonlData,
  type SessionRetentionSummary,
} from '@/shared/index.js';

/** Interactive Codex sessions that no Worker owns keep the original 30-day window. */
const INTERACTIVE_SESSION_RETENTION_MS = 30 * 86_400_000;

/**
 * Reads only the first session metadata row. Retention calls this only when
 * neither `thread/list` nor the app index exposes a source; it matches the field
 * the synchronizer indexes without loading the full native thread.
 */
async function rolloutHasMagpieWorkerSource(filePath: string | null): Promise<boolean> {
  if (!filePath) return false;
  const meta = await extractFirstValidJsonlData(filePath, (rawData) => {
    const row = rawData as { type?: unknown; payload?: { thread_source?: unknown } };
    if (row.type !== 'session_meta') return null;
    return {
      threadSource: typeof row.payload?.thread_source === 'string' ? row.payload.thread_source : null,
    };
  });
  return meta?.threadSource === CODEX_MAGPIE_WORKER_SESSION_SOURCE;
}

/**
 * The daily maintenance service supplies known active native ids, including SDK runs.
 *
 * `readRetainedCodexWorkerSessionIds` reports the native sessions still referenced
 * by Worker run records. It is consulted at most once per sweep, and only when an
 * expired `exec` or exact Magpie marker candidate could actually be deleted. A
 * missing callback, a null result, or a lookup failure protects the Magpie thread
 * (the Worker owns that rollout) while ordinary Codex scanning continues; an
 * `exec` thread keeps the previous non-Worker deadline, now the same 3 days.
 */
export async function cleanupExpiredCodexSessions(
  now: number,
  activeSessionIds: ReadonlySet<string>,
  readRetainedCodexWorkerSessionIds?: () => Promise<ReadonlySet<string> | null>,
) {
  const summaries = {
    exec: { deleted: 0, skipped: 0, failed: 0 } satisfies SessionRetentionSummary,
    other: { deleted: 0, skipped: 0, failed: 0 } satisfies SessionRetentionSummary,
  };
  const threads: Awaited<ReturnType<typeof codexAppServer.listThreads>>['threads'] = [];
  // Finish pagination before deleting: removing rows while following cursors
  // can otherwise change which threads the later pages contain.
  for (const archived of [false, true]) {
    let cursor: string | undefined;
    do {
      const page = await codexAppServer.listThreads(archived, cursor);
      threads.push(...page.threads);
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
  }

  // undefined means not read yet; null means the lookup is unavailable for this
  // sweep; a Set is authoritative.
  let retainedIds: ReadonlySet<string> | null | undefined;

  for (const thread of threads) {
    const summary = thread.isExec ? summaries.exec : summaries.other;
    const indexed = sessionsDb.getSessionByProviderSessionId(thread.id, 'codex');
    // Native recency does not change when the app reads or resumes a thread.
    const lastUsedAt = Math.max(thread.lastUsedAt, indexed?.last_opened_at ? Date.parse(indexed.last_opened_at) : 0);
    // Running threads, active SDK runs, resident tasks, and anything younger
    // than the shortest window keep their transcript without extra reads. The
    // resident lookup is short-circuited after the cheap in-memory checks.
    if (
      thread.active
      || activeSessionIds.has(thread.id)
      || lastUsedAt >= now - WORKER_NATIVE_SESSION_RETENTION_MS
      || sessionsDb.isProviderSessionResidentProtected('codex', thread.id)
    ) {
      summary.skipped++;
      continue;
    }

    // Either the native list or the app index may carry the exact marker; a
    // known non-marker source wins over an unknown one. Only a candidate with no
    // source at all falls back to the first session_meta row (0.169.1 cold lists).
    const nativeSource = thread.threadSource ?? null;
    const indexedSource = indexed?.session_source ?? null;
    let isMagpieWorker = false;
    if (!thread.isExec) {
      if (nativeSource === CODEX_MAGPIE_WORKER_SESSION_SOURCE || indexedSource === CODEX_MAGPIE_WORKER_SESSION_SOURCE) {
        isMagpieWorker = true;
      } else if (nativeSource === null && indexedSource === null) {
        isMagpieWorker = await rolloutHasMagpieWorkerSource(thread.path);
      }
    }
    const retentionMs = thread.isExec || isMagpieWorker
      ? WORKER_NATIVE_SESSION_RETENTION_MS
      : INTERACTIVE_SESSION_RETENTION_MS;
    if (lastUsedAt >= now - retentionMs) {
      summary.skipped++;
      continue;
    }

    // A Worker run still references this native thread: keep it even though it
    // is old enough to expire. Without a usable lookup, only the exact Magpie
    // marker is protected; `exec` retains its previous non-Worker behavior.
    if (thread.isExec || isMagpieWorker) {
      if (retainedIds === undefined) {
        try {
          retainedIds = readRetainedCodexWorkerSessionIds
            ? await readRetainedCodexWorkerSessionIds()
            : null;
        } catch (error) {
          retainedIds = null;
          console.error('[SessionRetention] Codex worker session lookup failed', { error: String(error) });
        }
      }
      if (retainedIds === null ? isMagpieWorker : retainedIds.has(thread.id)) {
        summary.skipped++;
        continue;
      }
    }

    try {
      await codexAppServer.deleteThread(thread.id);
      if (indexed) {
        sessionsDb.deleteSessionById(indexed.session_id);
        sessionHistoryCache.invalidate(indexed.session_id);
      }
      summary.deleted++;
    } catch (error) {
      summary.failed++;
      console.error('[SessionRetention] Codex cleanup failed', { threadId: thread.id, error: String(error) });
    }
  }
  return summaries;
}
