import { getConnection } from '@/modules/database/connection.js';
import type { SessionRuntimeSettings } from '@/shared/index.js';

/** Used by Providers and WebSocket/Scheduled Messages to persist mode and queue stop intent. */
export const sessionRuntimeDb = {
  /** Providers advertises this deployment default for Codex sessions without saved settings. */
  getDefaultCodexRuntime(): SessionRuntimeSettings['runtime'] {
    return process.env.CLOUDCLI_CODEX_RUNTIME_MODE === 'sdk' ? 'sdk' : 'app-server';
  },
  get(sessionId: string): SessionRuntimeSettings {
    const row = getConnection().prepare(`SELECT settings.runtime, settings.mode, settings.queue_held,
      settings.model_provider, sessions.model FROM session_runtime_settings AS settings
      LEFT JOIN sessions ON sessions.session_id = settings.session_id WHERE settings.session_id = ?`)
      .get(sessionId) as { runtime: string; mode: string; queue_held: number; model_provider: string | null; model: string | null } | undefined;
    const runtime = row ? row.runtime : this.getDefaultCodexRuntime();
    return {
      runtime: runtime === 'sdk' ? 'sdk' : 'app-server',
      mode: row?.mode === 'plan' ? 'plan' : 'default',
      queueHeld: Boolean(row?.queue_held),
      ...(row?.model_provider ? { modelSelection: { modelProvider: row.model_provider, model: row.model } } : {}),
    };
  },
  update(sessionId: string, patch: Partial<SessionRuntimeSettings>): SessionRuntimeSettings {
    const settings = { ...this.get(sessionId), ...patch };
    const db = getConnection();
    // The existing session model column remains the model's single source of
    // truth. Commit it together with the provider so reconnects never see half a choice.
    db.transaction(() => {
      db.prepare(`INSERT INTO session_runtime_settings(session_id, runtime, mode, queue_held, model_provider)
        VALUES (?, ?, ?, ?, ?) ON CONFLICT(session_id) DO UPDATE SET
        runtime = excluded.runtime, mode = excluded.mode, queue_held = excluded.queue_held,
        model_provider = excluded.model_provider`)
        .run(sessionId, settings.runtime, settings.mode, Number(settings.queueHeld), settings.modelSelection?.modelProvider ?? null);
      if (patch.modelSelection) {
        // Switching away from an already-chosen model before the first native
        // turn invalidates that model's saved effort so the composer's choice
        // for the new model takes effect.
        db.prepare(`UPDATE sessions
          SET model = ?,
              effort = CASE
                WHEN provider_session_id IS NULL AND model IS NOT NULL AND model IS NOT ? THEN NULL
                ELSE effort
              END
          WHERE session_id = ?`)
          .run(patch.modelSelection.model, patch.modelSelection.model, sessionId);
      }
    })();
    return settings;
  },
  /** Providers holds all native Codex queues before stopping their shared process, including unloaded sessions. */
  holdCodexAppServerQueues(): void {
    getConnection().prepare(`INSERT INTO session_runtime_settings(session_id, runtime, mode, queue_held)
      SELECT sessions.session_id, 'app-server', COALESCE(settings.mode, 'default'), 1
      FROM sessions LEFT JOIN session_runtime_settings AS settings ON settings.session_id = sessions.session_id
      WHERE sessions.provider = 'codex' AND COALESCE(settings.runtime, ?) = 'app-server'
      ON CONFLICT(session_id) DO UPDATE SET queue_held = 1`)
      .run(this.getDefaultCodexRuntime());
  },
  /** Providers records a confirmed native Codex Worker handoff turn so history matches live status. */
  recordWorkerHandoffTurn(sessionId: string, turnId: string): void {
    if (!sessionId || !turnId) return;
    getConnection().prepare(`INSERT OR IGNORE INTO codex_worker_handoff_turns(session_id, turn_id)
      SELECT session_id, ? FROM sessions WHERE session_id = ?`)
      .run(turnId, sessionId);
  },
  /**
   * Providers reads confirmed Worker handoff turns for an app session and any
   * same-project, same-provider fork ancestors, including archived sessions.
   */
  getWorkerHandoffTurnIds(sessionId: string): Set<string> {
    if (!sessionId) return new Set();
    // Follow the actual fork chain rather than sidebar visibility: archived
    // ancestors still back paginated fork rollouts, and UNION stops on cycles.
    const rows = getConnection().prepare(
      `WITH RECURSIVE fork_chain(session_id, project_path, provider, forked_from_session_id) AS (
         SELECT session_id, project_path, provider, forked_from_session_id
         FROM sessions
         WHERE session_id = ?
         UNION
         SELECT parent.session_id, parent.project_path, parent.provider, parent.forked_from_session_id
         FROM sessions AS parent
         JOIN fork_chain AS child
           ON parent.session_id = child.forked_from_session_id
          AND parent.project_path = child.project_path
          AND parent.provider = child.provider
       )
       SELECT DISTINCT turns.turn_id
       FROM codex_worker_handoff_turns AS turns
       JOIN fork_chain ON fork_chain.session_id = turns.session_id`,
    ).all(sessionId) as Array<{ turn_id: string }>;
    return new Set(rows.map((row) => row.turn_id));
  },
};
