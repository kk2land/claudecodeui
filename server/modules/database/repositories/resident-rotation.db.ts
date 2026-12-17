import { getConnection } from '@/modules/database/connection.js';

export type ResidentRotationHandoffStatus =
  | 'requested'
  | 'memory_received'
  | 'candidate_starting'
  | 'timed_out'
  | 'unknown';

export type ResidentRotationHandoffRecord = {
  taskId: string;
  generation: number;
  sessionId: string;
  providerSessionId: string;
  executionId: string;
  status: ResidentRotationHandoffStatus;
  requestedAt: string;
  updatedAt: string;
  memory: string | null;
  candidateSessionId: string | null;
  candidateExecutionId: string | null;
  error: string | null;
};

export type ResidentRotationHistoryRecord = {
  taskId: string;
  sessionId: string;
  providerSessionId: string;
  rotatedAt: string;
  sizeBytes: number;
  original: boolean;
  retired: boolean;
  reused: boolean;
};

type HandoffRow = {
  task_id: string;
  generation: number;
  session_id: string;
  provider_session_id: string;
  execution_id: string;
  status: ResidentRotationHandoffStatus;
  requested_at: string;
  updated_at: string;
  memory: string | null;
  candidate_session_id: string | null;
  candidate_execution_id: string | null;
  error: string | null;
};

type HistoryRow = {
  task_id: string;
  session_id: string;
  provider_session_id: string;
  rotated_at: string;
  size_bytes: number;
  original: number;
  retired: number;
  reused: number;
};

const HANDOFF_COLUMNS = `task_id, generation, session_id, provider_session_id,
  execution_id, status, requested_at, updated_at, memory, candidate_session_id,
  candidate_execution_id, error`;

const HISTORY_COLUMNS = `task_id, session_id, provider_session_id, rotated_at,
  size_bytes, original, retired, reused`;

function nowIso(): string {
  return new Date().toISOString();
}

function toHandoff(row: HandoffRow): ResidentRotationHandoffRecord {
  return {
    taskId: row.task_id,
    generation: Number(row.generation),
    sessionId: row.session_id,
    providerSessionId: row.provider_session_id,
    executionId: row.execution_id,
    status: row.status,
    requestedAt: row.requested_at,
    updatedAt: row.updated_at,
    memory: row.memory,
    candidateSessionId: row.candidate_session_id,
    candidateExecutionId: row.candidate_execution_id,
    error: row.error,
  };
}

function toHistory(row: HistoryRow): ResidentRotationHistoryRecord {
  return {
    taskId: row.task_id,
    sessionId: row.session_id,
    providerSessionId: row.provider_session_id,
    rotatedAt: row.rotated_at,
    sizeBytes: Number(row.size_bytes),
    original: Boolean(row.original),
    retired: Boolean(row.retired),
    reused: Boolean(row.reused),
  };
}

/**
 * Rotation state owned by the resident host: synchronized policy copy,
 * in-flight handoffs, retired history and the read-side protection predicates
 * used by session listing and global provider retention.
 */
export const residentRotationDb = {
  getHandoff(taskId: string): ResidentRotationHandoffRecord | null {
    const row = getConnection()
      .prepare(`SELECT ${HANDOFF_COLUMNS} FROM resident_rotation_handoffs WHERE task_id = ?`)
      .get(taskId) as HandoffRow | undefined;
    return row ? toHandoff(row) : null;
  },

  getHandoffByCandidateSession(sessionId: string): ResidentRotationHandoffRecord | null {
    const row = getConnection()
      .prepare(`SELECT ${HANDOFF_COLUMNS} FROM resident_rotation_handoffs WHERE candidate_session_id = ? LIMIT 1`)
      .get(sessionId) as HandoffRow | undefined;
    return row ? toHandoff(row) : null;
  },

  listHandoffs(): ResidentRotationHandoffRecord[] {
    const rows = getConnection()
      .prepare(`SELECT ${HANDOFF_COLUMNS} FROM resident_rotation_handoffs ORDER BY requested_at ASC, task_id ASC`)
      .all() as HandoffRow[];
    return rows.map(toHandoff);
  },

  createHandoff(input: {
    taskId: string;
    generation: number;
    sessionId: string;
    providerSessionId: string;
    executionId: string;
    requestedAt: string;
  }): ResidentRotationHandoffRecord {
    const timestamp = nowIso();
    getConnection()
      .prepare(
        `INSERT INTO resident_rotation_handoffs (${HANDOFF_COLUMNS})
         VALUES (?, ?, ?, ?, ?, 'requested', ?, ?, NULL, NULL, NULL, NULL)
         ON CONFLICT(task_id) DO UPDATE SET
           generation = excluded.generation,
           session_id = excluded.session_id,
           provider_session_id = excluded.provider_session_id,
           execution_id = excluded.execution_id,
           status = 'requested',
           requested_at = excluded.requested_at,
           updated_at = excluded.updated_at,
           memory = NULL,
           candidate_session_id = NULL,
           candidate_execution_id = NULL,
           error = NULL`,
      )
      .run(
        input.taskId,
        input.generation,
        input.sessionId,
        input.providerSessionId,
        input.executionId,
        input.requestedAt,
        timestamp,
      );
    return this.getHandoff(input.taskId)!;
  },

  updateHandoff(
    taskId: string,
    patch: Partial<Pick<
      ResidentRotationHandoffRecord,
      | 'status'
      | 'memory'
      | 'candidateSessionId'
      | 'candidateExecutionId'
      | 'error'
    >>,
  ): ResidentRotationHandoffRecord | null {
    const assignments: string[] = [];
    const values: unknown[] = [];
    const columns: Array<[keyof typeof patch, string]> = [
      ['status', 'status'],
      ['memory', 'memory'],
      ['candidateSessionId', 'candidate_session_id'],
      ['candidateExecutionId', 'candidate_execution_id'],
      ['error', 'error'],
    ];
    for (const [key, column] of columns) {
      if (!(key in patch)) continue;
      assignments.push(`${column} = ?`);
      values.push(patch[key] ?? null);
    }
    if (assignments.length === 0) return this.getHandoff(taskId);
    assignments.push('updated_at = ?');
    values.push(nowIso(), taskId);
    getConnection()
      .prepare(`UPDATE resident_rotation_handoffs SET ${assignments.join(', ')} WHERE task_id = ?`)
      .run(...values);
    return this.getHandoff(taskId);
  },

  deleteHandoff(taskId: string): boolean {
    return getConnection()
      .prepare('DELETE FROM resident_rotation_handoffs WHERE task_id = ?')
      .run(taskId).changes > 0;
  },

  listHistoryForTask(taskId: string): ResidentRotationHistoryRecord[] {
    const rows = getConnection()
      .prepare(
        `SELECT ${HISTORY_COLUMNS} FROM resident_rotation_history
         WHERE task_id = ?
         ORDER BY rotated_at DESC, session_id DESC`,
      )
      .all(taskId) as HistoryRow[];
    return rows.map(toHistory);
  },

  listAllHistory(): ResidentRotationHistoryRecord[] {
    const rows = getConnection()
      .prepare(
        `SELECT ${HISTORY_COLUMNS} FROM resident_rotation_history
         ORDER BY task_id ASC, rotated_at ASC, session_id ASC`,
      )
      .all() as HistoryRow[];
    return rows.map(toHistory);
  },

  getHistoryBySession(sessionId: string): ResidentRotationHistoryRecord | null {
    const row = getConnection()
      .prepare(`SELECT ${HISTORY_COLUMNS} FROM resident_rotation_history WHERE session_id = ?`)
      .get(sessionId) as HistoryRow | undefined;
    return row ? toHistory(row) : null;
  },

  markHistoryReused(sessionId: string): boolean {
    return getConnection()
      .prepare(
        `UPDATE resident_rotation_history
         SET reused = 1, retired = 0, updated_at = ?
         WHERE session_id = ?`,
      )
      .run(nowIso(), sessionId).changes > 0;
  },

  removeHistory(sessionId: string): void {
    getConnection()
      .prepare('DELETE FROM resident_rotation_history WHERE session_id = ?')
      .run(sessionId);
  },

  removeHistoryByTask(taskId: string): void {
    getConnection()
      .prepare('DELETE FROM resident_rotation_history WHERE task_id = ?')
      .run(taskId);
  },

  /** Candidate sessions and retired generations stay out of foreground lists. */
  isSessionHidden(sessionId: string): boolean {
    const db = getConnection();
    if (db.prepare('SELECT 1 FROM resident_rotation_handoffs WHERE candidate_session_id = ? LIMIT 1').get(sessionId)) {
      return true;
    }
    const row = db
      .prepare('SELECT provider_session_id FROM sessions WHERE session_id = ?')
      .get(sessionId) as { provider_session_id: string | null } | undefined;
    if (
      row?.provider_session_id
      && db.prepare(
        `SELECT 1 FROM resident_rotation_handoffs handoff
         JOIN sessions candidate ON candidate.session_id = handoff.candidate_session_id
         WHERE candidate.provider_session_id = ?
         LIMIT 1`,
      ).get(row.provider_session_id)
    ) {
      return true;
    }
    return Boolean(
      db.prepare(
        `SELECT 1 FROM resident_rotation_history
         WHERE session_id = ? AND retired = 1 LIMIT 1`,
      ).get(sessionId),
    );
  },

  /** Physical-deletion protection for rotation-managed history and candidates. */
  isSessionProtected(sessionId: string): boolean {
    return Boolean(
      getConnection()
        .prepare(
          `SELECT 1 FROM resident_rotation_history WHERE session_id = ?
           UNION ALL
           SELECT 1 FROM resident_rotation_handoffs
           WHERE session_id = ? OR candidate_session_id = ?
           LIMIT 1`,
        )
        .get(sessionId, sessionId, sessionId),
    );
  },

  /** Native-id protection used by provider retention walking transcript files. */
  isProviderSessionProtected(provider: string, providerSessionId: string): boolean {
    return Boolean(
      getConnection()
        .prepare(
          `SELECT 1 FROM resident_rotation_history
           WHERE provider_session_id = ?
           UNION ALL
           SELECT 1 FROM resident_rotation_handoffs
           WHERE provider_session_id = ?
              OR candidate_session_id IN (
                SELECT session_id FROM sessions
                WHERE provider = ? AND provider_session_id = ?
              )
           LIMIT 1`,
        )
        .get(providerSessionId, providerSessionId, provider, providerSessionId),
    );
  },
};
