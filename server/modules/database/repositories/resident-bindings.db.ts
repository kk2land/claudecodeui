import { getConnection } from '@/modules/database/connection.js';
import type { ResidentBindingView, ResidentStopCause, ResidentTerminal } from '@/shared/index.js';

/**
 * Stored binding state. The repository speaks the host's persisted shape; the
 * project-scheduler module maps it to `ResidentBindingView`.
 */
export type ResidentBindingRecord = {
  taskId: string;
  sessionId: string;
  projectId: string;
  name: string;
  provider: string;
  providerSessionId: string;
  enabled: boolean;
  visible: boolean;
  status: ResidentBindingView['status'];
  executionId: string | null;
  stopCause: ResidentStopCause | null;
  terminal: ResidentTerminal | null;
  permissionMode: string | null;
  sandboxMode: string | null;
  model: string | null;
  effort: string | null;
  runtime: string | null;
  rotationEnabled?: boolean;
  rotationCount?: number;
  rotationError?: string | null;
  rotationMemory?: string | null;
  rotationMemoryAt?: string | null;
  generationStartedAt?: string | null;
  cwd?: string | null;
  mode?: string | null;
  modelProvider?: string | null;
  createdAt: string;
  updatedAt: string;
};

type ResidentBindingRow = {
  task_id: string;
  session_id: string;
  project_id: string;
  name: string;
  provider: string;
  provider_session_id: string;
  enabled: number;
  visible: number;
  status: ResidentBindingView['status'];
  execution_id: string | null;
  stop_cause: ResidentStopCause | null;
  terminal_json: string | null;
  permission_mode: string | null;
  sandbox_mode: string | null;
  model: string | null;
  effort: string | null;
  runtime: string | null;
  rotation_enabled: number;
  rotation_count: number;
  rotation_error: string | null;
  rotation_memory: string | null;
  rotation_memory_at: string | null;
  generation_started_at: string | null;
  cwd: string | null;
  mode: string | null;
  model_provider: string | null;
  created_at: string;
  updated_at: string;
};

const COLUMNS = `task_id, session_id, project_id, name, provider, provider_session_id,
  enabled, visible, status, execution_id, stop_cause, terminal_json, permission_mode,
  sandbox_mode, model, effort, runtime, rotation_enabled, rotation_count, rotation_error,
  rotation_memory, rotation_memory_at, generation_started_at, cwd, mode, model_provider,
  created_at, updated_at`;

function toRecord(row: ResidentBindingRow): ResidentBindingRecord {
  return {
    taskId: row.task_id,
    sessionId: row.session_id,
    projectId: row.project_id,
    name: row.name,
    provider: row.provider,
    providerSessionId: row.provider_session_id,
    enabled: Boolean(row.enabled),
    visible: Boolean(row.visible),
    status: row.status,
    executionId: row.execution_id,
    stopCause: row.stop_cause,
    terminal: row.terminal_json ? JSON.parse(row.terminal_json) as ResidentTerminal : null,
    permissionMode: row.permission_mode,
    sandboxMode: row.sandbox_mode,
    model: row.model,
    effort: row.effort,
    runtime: row.runtime,
    rotationEnabled: Boolean(row.rotation_enabled),
    rotationCount: Number(row.rotation_count ?? 0),
    rotationError: row.rotation_error,
    rotationMemory: row.rotation_memory,
    rotationMemoryAt: row.rotation_memory_at,
    generationStartedAt: row.generation_started_at ?? row.created_at,
    cwd: row.cwd,
    mode: row.mode,
    modelProvider: row.model_provider,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function nowIso(): string {
  return new Date().toISOString();
}

/**
 * The single persistence surface for resident bindings.
 *
 * Used by the project-scheduler host module (state authority) and by the
 * database module's own deletion guards; every other consumer reads protection
 * through `sessionsDb` helpers. Nothing here runs provider work, so the table
 * never becomes a second run lifecycle.
 */
export const residentBindingsDb = {
  insert(
    record: Omit<
      ResidentBindingRecord,
      | 'createdAt'
      | 'updatedAt'
      | 'rotationEnabled'
      | 'rotationCount'
      | 'rotationError'
      | 'rotationMemory'
      | 'rotationMemoryAt'
      | 'generationStartedAt'
      | 'cwd'
      | 'mode'
      | 'modelProvider'
    > & Partial<Pick<
      ResidentBindingRecord,
      | 'rotationEnabled'
      | 'rotationCount'
      | 'rotationError'
      | 'rotationMemory'
      | 'rotationMemoryAt'
      | 'generationStartedAt'
      | 'cwd'
      | 'mode'
      | 'modelProvider'
    >>,
  ): ResidentBindingRecord {
    const db = getConnection();
    const timestamp = nowIso();
    db.prepare(
      `INSERT INTO resident_bindings (${COLUMNS})
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      record.taskId,
      record.sessionId,
      record.projectId,
      record.name,
      record.provider,
      record.providerSessionId,
      Number(record.enabled),
      Number(record.visible),
      record.status,
      record.executionId,
      record.stopCause,
      record.terminal ? JSON.stringify(record.terminal) : null,
      record.permissionMode,
      record.sandboxMode,
      record.model,
      record.effort,
      record.runtime,
      Number(record.rotationEnabled ?? false),
      record.rotationCount ?? 0,
      record.rotationError ?? null,
      record.rotationMemory ?? null,
      record.rotationMemoryAt ?? null,
      record.generationStartedAt ?? timestamp,
      record.cwd ?? null,
      record.mode ?? null,
      record.modelProvider ?? null,
      timestamp,
      timestamp,
    );
    return residentBindingsDb.getByTaskId(record.taskId)!;
  },

  getByTaskId(taskId: string): ResidentBindingRecord | null {
    const row = getConnection()
      .prepare(`SELECT ${COLUMNS} FROM resident_bindings WHERE task_id = ?`)
      .get(taskId) as ResidentBindingRow | undefined;
    return row ? toRecord(row) : null;
  },

  getBySessionId(sessionId: string): ResidentBindingRecord | null {
    const row = getConnection()
      .prepare(`SELECT ${COLUMNS} FROM resident_bindings WHERE session_id = ?`)
      .get(sessionId) as ResidentBindingRow | undefined;
    return row ? toRecord(row) : null;
  },

  list(): ResidentBindingRecord[] {
    const rows = getConnection()
      .prepare(`SELECT ${COLUMNS} FROM resident_bindings ORDER BY created_at ASC`)
      .all() as ResidentBindingRow[];
    return rows.map(toRecord);
  },

  /**
   * True while the app session is bound, whatever its enabled/visible state or
   * whether the plugin is running. Every physical session deletion consults it.
   */
  isSessionProtected(sessionId: string): boolean {
    return Boolean(
      getConnection()
        .prepare('SELECT 1 FROM resident_bindings WHERE session_id = ? LIMIT 1')
        .get(sessionId),
    );
  },

  /**
   * Protects every generation of a provider-native conversation: a resident
   * binding keeps the native id it was adopted with, so retention that walks
   * native transcript files must ask by native id as well.
   */
  isProviderSessionProtected(provider: string, providerSessionId: string): boolean {
    return Boolean(
      getConnection()
        .prepare(
          'SELECT 1 FROM resident_bindings WHERE provider = ? AND provider_session_id = ? LIMIT 1',
        )
        .get(provider, providerSessionId),
    );
  },

  /** True when the bound session is hidden from the foreground lists. */
  isSessionHidden(sessionId: string): boolean {
    const row = getConnection()
      .prepare('SELECT visible FROM resident_bindings WHERE session_id = ?')
      .get(sessionId) as { visible: number } | undefined;
    return Boolean(row) && Number(row!.visible) === 0;
  },

  /** Applies a partial update and returns the fresh record, or null when the task is gone. */
  update(
    taskId: string,
    patch: Partial<
      Pick<
        ResidentBindingRecord,
        | 'enabled'
        | 'visible'
        | 'status'
        | 'executionId'
        | 'stopCause'
        | 'terminal'
        | 'permissionMode'
        | 'sandboxMode'
        | 'model'
        | 'effort'
        | 'runtime'
        | 'name'
        | 'rotationEnabled'
        | 'rotationCount'
        | 'rotationError'
        | 'rotationMemory'
        | 'rotationMemoryAt'
        | 'generationStartedAt'
        | 'cwd'
        | 'mode'
        | 'modelProvider'
      >
    >,
  ): ResidentBindingRecord | null {
    const assignments: string[] = [];
    const values: unknown[] = [];
    const columns: Array<[keyof typeof patch, string]> = [
      ['enabled', 'enabled'],
      ['visible', 'visible'],
      ['status', 'status'],
      ['executionId', 'execution_id'],
      ['stopCause', 'stop_cause'],
      ['terminal', 'terminal_json'],
      ['permissionMode', 'permission_mode'],
      ['sandboxMode', 'sandbox_mode'],
      ['model', 'model'],
      ['effort', 'effort'],
      ['runtime', 'runtime'],
      ['name', 'name'],
      ['rotationEnabled', 'rotation_enabled'],
      ['rotationCount', 'rotation_count'],
      ['rotationError', 'rotation_error'],
      ['rotationMemory', 'rotation_memory'],
      ['rotationMemoryAt', 'rotation_memory_at'],
      ['generationStartedAt', 'generation_started_at'],
      ['cwd', 'cwd'],
      ['mode', 'mode'],
      ['modelProvider', 'model_provider'],
    ];
    for (const [key, column] of columns) {
      if (!(key in patch)) continue;
      const value = patch[key];
      assignments.push(`${column} = ?`);
      values.push(
        key === 'enabled' || key === 'visible' || key === 'rotationEnabled'
          ? Number(value)
          : key === 'terminal'
            ? value ? JSON.stringify(value) : null
            : value ?? null,
      );
    }
    if (assignments.length === 0) return residentBindingsDb.getByTaskId(taskId);
    assignments.push('updated_at = ?');
    values.push(nowIso(), taskId);
    const db = getConnection();
    db.prepare(`UPDATE resident_bindings SET ${assignments.join(', ')} WHERE task_id = ?`).run(
      ...values,
    );
    return residentBindingsDb.getByTaskId(taskId);
  },

  /**
   * Atomically retires one generation and points the task at the accepted
   * replacement. The expected identity is checked in the same transaction, so
   * a manual stop, disable, or newer execution can never be overwritten by a
   * late candidate acceptance. The handoff row is removed only after the
   * history insert and binding update succeed.
   */
  completeRotation(input: {
    taskId: string;
    expected: {
      sessionId: string;
      providerSessionId: string;
      executionId: string | null;
      generation: number;
    };
    next: {
      sessionId: string;
      providerSessionId: string;
      executionId: string;
    };
    memory: string;
    rotatedAt: string;
    oldSizeBytes: number;
    original: boolean;
    snapshot: {
      permissionMode: string | null;
      model: string | null;
      effort: string | null;
      runtime: string | null;
      mode: string | null;
      modelProvider: string | null;
      cwd: string | null;
    };
  }): ResidentBindingRecord | null {
    const db = getConnection();
    return db.transaction(() => {
      const current = residentBindingsDb.getByTaskId(input.taskId);
      if (
        !current
        || current.sessionId !== input.expected.sessionId
        || current.providerSessionId !== input.expected.providerSessionId
        || current.executionId !== input.expected.executionId
        || (current.rotationCount ?? 0) !== input.expected.generation
        || !current.enabled
        || !current.rotationEnabled
        || current.status !== 'running'
        || current.stopCause
      ) {
        return null;
      }
      const timestamp = nowIso();
      db.prepare(
        `INSERT OR REPLACE INTO resident_rotation_history (
           session_id, task_id, provider_session_id, rotated_at, size_bytes,
           original, retired, reused, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, 1, 0, ?)`,
      ).run(
        current.sessionId,
        input.taskId,
        current.providerSessionId,
        input.rotatedAt,
        Math.max(0, Math.trunc(input.oldSizeBytes)),
        Number(input.original),
        timestamp,
      );
      db.prepare(
        `UPDATE resident_bindings SET
           session_id = ?,
           provider_session_id = ?,
           execution_id = ?,
           status = 'running',
           stop_cause = NULL,
           rotation_count = ?,
           rotation_error = NULL,
           rotation_memory = ?,
           rotation_memory_at = ?,
           generation_started_at = ?,
           permission_mode = ?,
           model = ?,
           effort = ?,
           runtime = ?,
           mode = ?,
           model_provider = ?,
           cwd = ?,
           updated_at = ?
         WHERE task_id = ?`,
      ).run(
        input.next.sessionId,
        input.next.providerSessionId,
        input.next.executionId,
        input.expected.generation + 1,
        input.memory,
        input.rotatedAt,
        timestamp,
        input.snapshot.permissionMode,
        input.snapshot.model,
        input.snapshot.effort,
        input.snapshot.runtime,
        input.snapshot.mode,
        input.snapshot.modelProvider,
        input.snapshot.cwd,
        timestamp,
        input.taskId,
      );
      // The accepted replacement is a fresh hidden candidate, so every user's
      // pin can move in place without conflicts and keeps its pin_id order.
      db.prepare('UPDATE session_pins SET session_id = ? WHERE session_id = ?').run(
        input.next.sessionId,
        current.sessionId,
      );
      db.prepare('DELETE FROM resident_rotation_handoffs WHERE task_id = ?').run(input.taskId);
      return residentBindingsDb.getByTaskId(input.taskId);
    })();
  },

  remove(taskId: string): boolean {
    return (
      getConnection().prepare('DELETE FROM resident_bindings WHERE task_id = ?').run(taskId)
        .changes > 0
    );
  },
};
