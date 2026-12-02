import { CODEX_MAGPIE_WORKER_SESSION_SOURCE, sessionsDb } from '@/modules/database/index.js';
import { codexAppServer } from '@/modules/providers/list/codex/codex-app-server.client.js';
import { sessionHistoryCache } from '@/modules/providers/services/session-history-cache.service.js';
import { extractFirstValidJsonlData, type SessionRetentionSummary } from '@/shared/index.js';

/**
 * Reads only the first session metadata row. Retention calls this only for an
 * unindexed thread that would otherwise be deleted, when `thread/list` cannot
 * expose the persisted `threadSource`; it matches the field the synchronizer
 * indexes without loading the full native thread.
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

/** The daily maintenance service supplies known active native ids, including SDK runs. */
export async function cleanupExpiredCodexSessions(now: number, activeSessionIds: ReadonlySet<string>) {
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

  for (const thread of threads) {
    const summary = thread.isExec ? summaries.exec : summaries.other;
    const cutoff = now - (thread.isExec ? 7 : 30) * 86_400_000;
    const indexed = sessionsDb.getSessionByProviderSessionId(thread.id, 'codex');
    const effectiveSource = thread.threadSource ?? indexed?.session_source ?? null;
    const isMagpieWorker = effectiveSource === CODEX_MAGPIE_WORKER_SESSION_SOURCE;
    // Native recency does not change when the app reads or resumes a thread.
    const lastUsedAt = Math.max(thread.lastUsedAt, indexed?.last_opened_at ? Date.parse(indexed.last_opened_at) : 0);
    // A resident task keeps the native thread and its transcript: retention
    // must not delete a thread the user still sees in the plugin. The Magpie
    // Worker owns its rollout retention, so the host's 30-day policy must not
    // remove that exact marker; ordinary sessions keep the original policy.
    if (
      isMagpieWorker
      || thread.active
      || activeSessionIds.has(thread.id)
      || lastUsedAt >= cutoff
      || sessionsDb.isProviderSessionResidentProtected('codex', thread.id)
    ) {
      summary.skipped++;
      continue;
    }
    // Read the native header only for a thread this sweep would delete. Active,
    // recent, resident, and already-marked threads never pay that startup I/O.
    if (effectiveSource === null && await rolloutHasMagpieWorkerSource(thread.path)) {
      summary.skipped++;
      continue;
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
