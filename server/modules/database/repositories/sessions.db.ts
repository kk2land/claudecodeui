import { randomUUID } from 'node:crypto';

import { getConnection } from '@/modules/database/connection.js';
import { projectsDb } from '@/modules/database/repositories/projects.db.js';
import { residentBindingsDb } from '@/modules/database/repositories/resident-bindings.db.js';
import { residentRotationDb } from '@/modules/database/repositories/resident-rotation.db.js';
import { scheduledTaskSessionsDb } from '@/modules/database/repositories/scheduled-task-sessions.db.js';
import { sessionRuntimeDb } from '@/modules/database/repositories/session-runtime.db.js';
import { normalizeProjectPath } from '@/shared/index.js';
import type { ClearedContextSegment, SessionForkAncestor } from '@/shared/index.js';

type SessionRow = {
  session_id: string;
  provider: string;
  provider_session_id: string | null;
  project_path: string | null;
  jsonl_path: string | null;
  /** Provider-native transcript origin; NULL until it has been read from disk. */
  session_source: string | null;
  custom_name: string | null;
  /** Model this session runs with; NULL until the app records one for it. */
  model: string | null;
  /** Reasoning effort this session runs with; NULL until the app records one. */
  effort: string | null;
  /** Permission mode this session runs with; NULL until the app records one. */
  permission_mode: string | null;
  /** The app session this one was branched from; NULL unless it is a fork. */
  forked_from_session_id: string | null;
  isArchived: number;
  created_at: string;
  updated_at: string;
  /** Last chat open recorded by the app as ISO UTC; NULL until the first read. */
  last_opened_at: string | null;
};

type RecentSessionsPage = {
  sessions: SessionRow[];
  total: number;
};

// The caller's transaction replaces a duplicate row; preserve pin ordering and
// collapse per-user duplicates after the canonical target exists.
function preservePinsOnReplacement(sourceId: string, targetId: string, replace: () => void): void {
  const db = getConnection();
  const pins = sourceId === targetId ? [] : db.prepare(
    'SELECT pin_id, user_id FROM session_pins WHERE session_id = ?'
  ).all(sourceId) as Array<{ pin_id: number; user_id: number }>;
  replace();
  // A source owned by a resident binding or scheduled task survives `replace`:
  // its pins belong to the session that still exists, so they are not copied.
  if (db.prepare('SELECT 1 FROM sessions WHERE session_id = ?').get(sourceId)) {
    return;
  }
  const restore = db.prepare('INSERT OR IGNORE INTO session_pins (pin_id, user_id, session_id) VALUES (?, ?, ?)');
  for (const pin of pins) restore.run(pin.pin_id, pin.user_id, targetId);
}

const SESSION_ROW_COLUMNS =
  'session_id, provider, provider_session_id, project_path, jsonl_path, session_source, custom_name, model, effort, permission_mode, forked_from_session_id, isArchived, created_at, updated_at, last_opened_at';

/**
 * Provider ids this build no longer registers. Their rows stay available by id
 * and for explicit project deletion, but they never enter UI pages, search,
 * transcript pruning, draft dispatch, or a realtime sidebar broadcast.
 */
const RETIRED_SESSION_PROVIDERS: readonly string[] = ['gptweb', 'dsh'];

/** SQL form of `RETIRED_SESSION_PROVIDERS`, optionally qualified by a table alias. Used by `session-pins.db.ts`. */
export function retiredProviderSql(alias?: string): string {
  const column = alias ? `${alias}.provider` : 'provider';
  const list = RETIRED_SESSION_PROVIDERS.map((provider) => `'${provider}'`).join(', ');
  return `${column} NOT IN (${list})`;
}

/** True for a provider id this build retired: its stored rows are never listed, pinned or dispatched. Used by Providers. */
export function isRetiredSessionProvider(provider: string): boolean {
  return RETIRED_SESSION_PROVIDERS.includes(provider);
}

/** Unaliased predicate for the single-table maintenance queries. */
const VISIBLE_SESSION_PROVIDER_SQL = retiredProviderSql();

/** Codex's SDK runtime writes `session_meta.payload.source`, and SDK runs stamp it "exec". */
const CODEX_EXEC_SESSION_SOURCE = 'exec';

/**
 * Native `thread_source` marker written by CloudCLI's Codex Magpie Worker
 * (`thread/start` `threadSource`). Exported via the Database barrel so the
 * Providers Codex synchronizer persists the exact same value into
 * `session_source` without a schema migration.
 */
export const CODEX_MAGPIE_WORKER_SESSION_SOURCE = 'cloudcli_worker_codex_magpie';

/**
 * Codex `session_source` values hidden from user-facing lists in the current
 * runtime mode. Magpie Worker threads are always excluded; `exec` threads stay
 * hidden unless `CLOUDCLI_CODEX_RUNTIME_MODE=sdk` is active.
 */
function hiddenCodexSessionSources(): readonly string[] {
  return process.env.CLOUDCLI_CODEX_RUNTIME_MODE === 'sdk'
    ? [CODEX_MAGPIE_WORKER_SESSION_SOURCE]
    : [CODEX_EXEC_SESSION_SOURCE, CODEX_MAGPIE_WORKER_SESSION_SOURCE];
}

/**
 * SQL predicate for the rows a user may see in any conversation list.
 *
 * Codex transcripts whose source is `cloudcli_worker_codex_magpie` belong to
 * CloudCLI Worker runs and stay hidden in every runtime mode. Codex transcripts
 * whose source is "exec" — whether from the SDK or a manual `codex exec` —
 * belong to a runtime the default app-server mode does not expose, so they are
 * hidden unless the process runs with `CLOUDCLI_CODEX_RUNTIME_MODE=sdk`.
 * Unknown or other sources — including regular Magpie main conversations and
 * rows not yet backfilled (NULL) — stay visible, as do all non-Codex providers.
 * Kept next to the list queries so every page, count, and search candidate
 * applies it before paging.
 */
function visibleSessionsSql(alias: string = 'sessions'): string {
  const hiddenSources = hiddenCodexSessionSources()
    .map((source) => `'${source}'`)
    .join(', ');
  const codexSourceVisibility = ` AND NOT (${alias}.provider = 'codex'
        AND COALESCE(${alias}.session_source, '') IN (${hiddenSources})
        AND NOT (
          ${alias}.session_source = '${CODEX_EXEC_SESSION_SOURCE}'
          AND EXISTS (
            SELECT 1 FROM resident_bindings resident_sdk
            WHERE resident_sdk.session_id = ${alias}.session_id
              AND resident_sdk.provider = 'codex'
              AND resident_sdk.visible = 1
              AND resident_sdk.runtime = 'sdk'
          )
        ))`;

  return `${retiredProviderSql(alias)}${codexSourceVisibility}${residentVisibilitySql(alias)}`;
}

/**
 * SQL predicate for sessions hidden by resident bindings or rotation state.
 * Exported for `session-pins.db.ts`, which reuses the resident rules while
 * preserving its existing Codex exec pin behavior.
 */
export function residentVisibilitySql(alias: string = 'sessions'): string {
  // A resident task may be hidden from the foreground lists without being
  // archived: the binding's own `visible` flag is the only source of that
  // state, and it applies to every list, count and search candidate. Looking a
  // hidden session up by id still works, because that path never filters.
  const residentVisibility = ` AND NOT EXISTS (
      SELECT 1 FROM resident_bindings resident
      WHERE resident.session_id = ${alias}.session_id AND resident.visible = 0
    )`;

  // A rotation candidate is not user-facing until its switch commits, and a
  // retired generation is reachable through task history instead of the
  // sidebar. Reusing a retired session clears `retired`, restoring visibility.
  const rotationVisibility = ` AND NOT EXISTS (
      SELECT 1 FROM resident_rotation_handoffs handoff
      WHERE handoff.candidate_session_id = ${alias}.session_id
    ) AND NOT EXISTS (
      SELECT 1 FROM resident_rotation_handoffs handoff
      JOIN sessions candidate ON candidate.session_id = handoff.candidate_session_id
      WHERE candidate.provider_session_id IS NOT NULL
        AND candidate.provider_session_id = ${alias}.provider_session_id
    ) AND NOT EXISTS (
      SELECT 1 FROM resident_rotation_history history
      WHERE history.session_id = ${alias}.session_id AND history.retired = 1
    )`;

  return `${residentVisibility}${rotationVisibility}`;
}

const SQLITE_UTC_TIMESTAMP_REGEX = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;

function normalizeTimestamp(value?: string): string | null {
  if (!value) return null;

  // SQLite CURRENT_TIMESTAMP is stored as UTC without a timezone suffix.
  // Normalize it here so every session reader returns canonical ISO strings
  // and the sidebar never interprets fresh rows as local-time "hours old".
  const normalizedValue = SQLITE_UTC_TIMESTAMP_REGEX.test(value)
    ? `${value.replace(' ', 'T')}Z`
    : value;

  const parsed = new Date(normalizedValue);
  if (Number.isNaN(parsed.getTime())) {
    return null;
  }

  return parsed.toISOString();
}

function normalizeSessionRow<T extends SessionRow | null | undefined>(row: T): T {
  if (!row) {
    return row;
  }

  return {
    ...row,
    created_at: normalizeTimestamp(row.created_at) ?? row.created_at,
    updated_at: normalizeTimestamp(row.updated_at) ?? row.updated_at,
  };
}

function normalizeSessionRows(rows: SessionRow[]): SessionRow[] {
  return rows.map((row) => normalizeSessionRow(row) as SessionRow);
}

function normalizeProjectPathForProvider(provider: string, projectPath: string): string {
  void provider;
  return normalizeProjectPath(projectPath);
}

/**
 * True when a persisted owner forbids physically deleting this app session.
 *
 * Resident bindings and scheduled prompt-task bindings share this single guard,
 * so every physical deletion path — user force delete, project/worktree delete,
 * provider retention, orphan pruning and native transcript removal — asks one
 * place. Disabling a task, hiding a binding, or clearing `reuseSession` keeps
 * the session protected; only deleting the task unbinds it.
 */
function isSessionOwned(sessionId: string): boolean {
  return residentBindingsDb.isSessionProtected(sessionId)
    || residentRotationDb.isSessionProtected(sessionId)
    || scheduledTaskSessionsDb.isSessionProtected(sessionId);
}

/** Native-id form of `isSessionOwned`, for retention walking provider ids. */
function isProviderSessionOwned(provider: string, providerSessionId: string): boolean {
  return residentBindingsDb.isProviderSessionProtected(provider, providerSessionId)
    || residentRotationDb.isProviderSessionProtected(provider, providerSessionId)
    || scheduledTaskSessionsDb.isProviderSessionProtected(provider, providerSessionId);
}

export const sessionsDb = {
  /**
   * Upserts one session row discovered on disk by a provider synchronizer.
   *
   * The given id is the provider-native session id. Rows are keyed by
   * `provider_session_id` so a session that was first created by the app
   * (with an app-allocated `session_id`) is updated in place once its
   * transcript shows up on disk, instead of producing a duplicate row. An
   * app-created row keeps its existing name; synchronizer names only update
   * rows that were themselves created by indexing provider storage.
   */
  createSession(
    providerSessionId: string,
    provider: string,
    projectPath: string,
    customName?: string,
    createdAt?: string,
    updatedAt?: string,
    jsonlPath?: string | null,
    sessionSource?: string | null
  ): string {
    const db = getConnection();
    const createdAtValue = normalizeTimestamp(createdAt);
    const updatedAtValue = normalizeTimestamp(updatedAt);
    const normalizedProjectPath = normalizeProjectPathForProvider(provider, projectPath);

    // First, ensure the project path is recorded in the projects table,
    // since it's a foreign key in the sessions table.
    projectsDb.createProjectPath(normalizedProjectPath);

    const existing = db
      .prepare(
        `SELECT session_id FROM sessions
         WHERE provider_session_id = ? AND provider = ?
         LIMIT 1`
      )
      .get(providerSessionId, provider) as { session_id: string } | undefined;

    if (existing) {
      db.prepare(
        `UPDATE sessions SET
           provider = ?,
           updated_at = COALESCE(?, CURRENT_TIMESTAMP),
           project_path = ?,
           jsonl_path = ?,
           session_source = COALESCE(?, session_source),
           isArchived = CASE WHEN ? IS NULL OR julianday(?) > julianday(updated_at) THEN 0 ELSE isArchived END,
           custom_name = CASE
             WHEN session_id <> provider_session_id AND custom_name IS NOT NULL THEN custom_name
             ELSE COALESCE(?, custom_name)
           END
         WHERE session_id = ?`
      ).run(
        provider,
        updatedAtValue,
        normalizedProjectPath,
        jsonlPath ?? null,
        sessionSource ?? null,
        updatedAtValue,
        updatedAtValue,
        customName ?? null,
        existing.session_id
      );

      return existing.session_id;
    }

    // A copied native thread can exist in independent homes. Keep both rows
    // instead of changing the provider of the first indexed conversation.
    const conflictingId = db.prepare('SELECT 1 FROM sessions WHERE session_id = ? AND provider <> ?')
      .get(providerSessionId, provider);
    const appSessionId = conflictingId ? randomUUID() : providerSessionId;

    // Sessions created outside the app (directly via the provider CLI) are
    // keyed by the provider-native id for both columns. The ON CONFLICT path
    // covers legacy rows that predate the provider_session_id mapping.
    db.prepare(
      `INSERT INTO sessions (session_id, provider, provider_session_id, custom_name, project_path, jsonl_path, session_source, isArchived, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 0, COALESCE(?, CURRENT_TIMESTAMP), COALESCE(?, CURRENT_TIMESTAMP))
       ON CONFLICT(session_id) DO UPDATE SET
         provider = excluded.provider,
         provider_session_id = excluded.provider_session_id,
         updated_at = excluded.updated_at,
         project_path = excluded.project_path,
         jsonl_path = excluded.jsonl_path,
         session_source = COALESCE(excluded.session_source, sessions.session_source),
         isArchived = CASE WHEN ? IS NULL OR julianday(excluded.updated_at) > julianday(sessions.updated_at) THEN 0 ELSE sessions.isArchived END,
         custom_name = CASE
           WHEN sessions.session_id <> sessions.provider_session_id AND sessions.custom_name IS NOT NULL
             THEN sessions.custom_name
           ELSE COALESCE(excluded.custom_name, sessions.custom_name)
         END`
    ).run(
      appSessionId,
      provider,
      providerSessionId,
      customName ?? null,
      normalizedProjectPath,
      jsonlPath ?? null,
      sessionSource ?? null,
      createdAtValue,
      updatedAtValue,
      updatedAtValue
    );

    return appSessionId;
  },

  /**
   * Inserts one app-allocated session row before any provider run happens.
   *
   * The session gateway uses this when the frontend starts a brand-new chat:
   * `session_id` is the stable app-facing id, while `provider_session_id`
   * stays NULL until the provider runtime announces its own id and
   * `assignProviderSessionId` records the mapping. `customName` is derived
   * from the first visible CloudCLI message by the sessions service.
   */
  createAppSession(
    sessionId: string,
    provider: string,
    projectPath: string,
    customName?: string,
  ): string {
    const db = getConnection();
    const normalizedProjectPath = normalizeProjectPathForProvider(provider, projectPath);

    projectsDb.createProjectPath(normalizedProjectPath);

    db.prepare(
      `INSERT INTO sessions (session_id, provider, provider_session_id, custom_name, project_path, jsonl_path, isArchived, created_at, updated_at)
       VALUES (?, ?, NULL, ?, ?, NULL, 0, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`
    ).run(sessionId, provider, customName ?? null, normalizedProjectPath);

    return sessionId;
  },

  /**
   * Inserts a session that already has its provider artifact on disk.
   *
   * Unlike `createAppSession` this writes `provider_session_id` and
   * `jsonl_path` immediately, because a fork's transcript file exists before
   * the row does — and the filesystem watcher would otherwise index it as an
   * unrelated session under its own id.
   *
   * Confirmed Worker handoff turns of the fork chain are copied onto the new
   * row, so its history keeps rendering after Codex's native archive and the
   * synchronizer prune the source row and cascade its markers away.
   */
  createForkedSession(input: {
    sessionId: string;
    provider: string;
    projectPath: string;
    customName: string | null;
    providerSessionId: string;
    jsonlPath: string;
    forkedFromSessionId: string;
    model: string | null;
    effort: string | null;
    permissionMode?: string | null;
  }): string {
    const db = getConnection();
    const normalizedProjectPath = normalizeProjectPathForProvider(input.provider, input.projectPath);

    projectsDb.createProjectPath(normalizedProjectPath);

    // The watcher may already have created a row for the new transcript. Its
    // id is the provider-native one, which is what this row claims, so replace
    // it rather than leaving two sidebar entries for one conversation.
    db.transaction(() => preservePinsOnReplacement(input.providerSessionId, input.sessionId, () => {
      db.prepare(`DELETE FROM sessions WHERE (session_id = ? OR provider_session_id = ?) AND session_id <> ? AND provider = ?
        AND session_id NOT IN (SELECT session_id FROM resident_bindings)
        AND session_id NOT IN (SELECT session_id FROM scheduled_task_sessions)
        AND session_id NOT IN (SELECT session_id FROM resident_rotation_history)`)
        .run(input.providerSessionId, input.providerSessionId, input.sessionId, input.provider);
      db.prepare(
        `INSERT INTO sessions (session_id, provider, provider_session_id, custom_name, project_path, jsonl_path, model, effort, permission_mode, forked_from_session_id, isArchived, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`
      ).run(
        input.sessionId,
        input.provider,
        input.providerSessionId,
        input.customName,
        normalizedProjectPath,
        input.jsonlPath,
        input.model,
        input.effort,
        input.permissionMode ?? null,
        input.forkedFromSessionId,
      );
      // The fork now owns the markers it inherited: pruning the source row must
      // not change how this fork renders its frozen prefix. Reading the chain
      // from the fork keeps the same project/provider boundary as later lookups.
      for (const turnId of sessionRuntimeDb.getWorkerHandoffTurnIds(input.sessionId)) {
        sessionRuntimeDb.recordWorkerHandoffTurn(input.sessionId, turnId);
      }
    }))();

    return input.sessionId;
  },

  /**
   * Records the provider-native session id for one app-allocated session.
   *
   * If the filesystem watcher indexed the provider transcript before this
   * mapping was recorded (a duplicate row keyed by the provider id exists),
   * the duplicate is merged into the app row: its transcript path and name
   * are adopted and the duplicate row is removed. Runs in a transaction so
   * the sidebar can never observe both rows at once.
   */
  assignProviderSessionId(sessionId: string, providerSessionId: string): void {
    const db = getConnection();

    const merge = db.transaction(() => {
      const duplicate = db
        .prepare(
          `SELECT ${SESSION_ROW_COLUMNS} FROM sessions
           WHERE (session_id = ? OR provider_session_id = ?)
             AND session_id <> ?
             AND provider = (SELECT provider FROM sessions WHERE session_id = ?)
           LIMIT 1`
        )
        .get(providerSessionId, providerSessionId, sessionId, sessionId) as SessionRow | undefined;

      if (duplicate) {
        preservePinsOnReplacement(duplicate.session_id, sessionId, () => {
          if (!isSessionOwned(duplicate.session_id)) {
            db.prepare('DELETE FROM sessions WHERE session_id = ?').run(duplicate.session_id);
          }
          db.prepare(
            `UPDATE sessions SET
               provider_session_id = ?,
               jsonl_path = COALESCE(jsonl_path, ?),
               session_source = COALESCE(?, session_source),
               custom_name = COALESCE(custom_name, ?),
               updated_at = CURRENT_TIMESTAMP
             WHERE session_id = ?`
          ).run(providerSessionId, duplicate.jsonl_path, duplicate.session_source, duplicate.custom_name, sessionId);
        });
        return;
      }

      db.prepare(
        `UPDATE sessions SET
           provider_session_id = ?,
           updated_at = CURRENT_TIMESTAMP
         WHERE session_id = ?`
      ).run(providerSessionId, sessionId);
    });

    merge();
  },

  /**
   * Moves one session onto a different provider session and transcript.
   *
   * Only editing a message on a provider that has to branch to rewind (Codex)
   * does this — an ordinary run keeps the same provider session for its whole
   * life. `assignProviderSessionId` cannot be used for it: that one keeps the
   * existing `jsonl_path` on purpose, so a session repointed with it would
   * claim the new thread while still reading the old transcript.
   *
   * The watcher may already have indexed the new transcript under its own id.
   * That row is the same conversation this one is about to become, so it is
   * replaced rather than left behind as a second sidebar entry.
   */
  repointSessionToProviderSession(
    sessionId: string,
    input: { providerSessionId: string; jsonlPath: string },
  ): void {
    const db = getConnection();

    db.transaction(() => preservePinsOnReplacement(input.providerSessionId, sessionId, () => {
      db.prepare(`DELETE FROM sessions WHERE (session_id = ? OR provider_session_id = ?) AND session_id <> ?
        AND provider = (SELECT provider FROM sessions WHERE session_id = ?)
        AND session_id NOT IN (SELECT session_id FROM resident_bindings)
        AND session_id NOT IN (SELECT session_id FROM scheduled_task_sessions)
        AND session_id NOT IN (SELECT session_id FROM resident_rotation_history)`)
        .run(input.providerSessionId, input.providerSessionId, sessionId, sessionId);
      db.prepare(
        `UPDATE sessions SET
           provider_session_id = ?,
           jsonl_path = ?,
           session_source = NULL,
           updated_at = CURRENT_TIMESTAMP
         WHERE session_id = ?`
      ).run(input.providerSessionId, input.jsonlPath, sessionId);
    }))();
  },

  /**
   * Detaches a session from its provider session so the next run starts a new
   * one.
   *
   * Used when an edit replaces the very first prompt: there is no conversation
   * left to branch from, so the session starts over instead.
   */
  detachProviderSession(sessionId: string): void {
    const db = getConnection();
    db.prepare(
      `UPDATE sessions SET
         provider_session_id = NULL,
         jsonl_path = NULL,
         session_source = NULL,
         updated_at = CURRENT_TIMESTAMP
       WHERE session_id = ?`
    ).run(sessionId);
  },

  /**
   * Moves a session onto the provider session that replaced its conversation.
   *
   * The one it leaves is recorded as superseded so the indexer does not offer
   * it back. The transcript path is cleared unless the indexer already saw the
   * new file, in which case its row is merged here; otherwise the indexer
   * fills the path in, as it does for a brand-new chat.
   *
   * Used by the chat run registry when an edit of the first prompt announces
   * its new provider session.
   */
  replaceProviderSession(sessionId: string, providerSessionId: string): void {
    const db = getConnection();

    db.transaction(() => {
      const session = db
        .prepare('SELECT provider, provider_session_id, jsonl_path FROM sessions WHERE session_id = ?')
        .get(sessionId) as Pick<SessionRow, 'provider' | 'provider_session_id' | 'jsonl_path'> | undefined;

      if (session?.provider_session_id && session.provider_session_id !== providerSessionId) {
        sessionsDb.markProviderSessionSuperseded({
          providerSessionId: session.provider_session_id,
          provider: session.provider,
          sessionId,
          jsonlPath: session.jsonl_path,
        });
        sessionsDb.detachProviderSession(sessionId);
      }

      sessionsDb.assignProviderSessionId(sessionId, providerSessionId);
    })();
  },

  /**
   * Clears a session's context: retires its provider session as an earlier
   * part of the conversation and detaches the session, so the next run starts
   * a new provider session that knows nothing of what came before.
   *
   * One transaction, so the session is never seen detached from a transcript
   * that is not yet recorded as its history — a reader in between would show
   * an empty conversation, and the indexer would take the transcript for a
   * session of its own. Returns false, changing nothing, when the session has
   * no provider session to retire.
   */
  clearProviderSessionContext(sessionId: string): boolean {
    const db = getConnection();

    return db.transaction(() => {
      const session = db
        .prepare('SELECT provider, provider_session_id, jsonl_path FROM sessions WHERE session_id = ?')
        .get(sessionId) as Pick<SessionRow, 'provider' | 'provider_session_id' | 'jsonl_path'> | undefined;
      if (!session?.provider_session_id) {
        return false;
      }

      sessionsDb.markProviderSessionSuperseded({
        providerSessionId: session.provider_session_id,
        provider: session.provider,
        sessionId,
        jsonlPath: session.jsonl_path,
        reason: 'context_cleared',
      });
      sessionsDb.detachProviderSession(sessionId);
      return true;
    })();
  },

  /**
   * The provider sessions a session's context was cleared off, oldest first:
   * the earlier parts of its conversation, in the order they happened.
   */
  getClearedContextSegments(sessionId: string): ClearedContextSegment[] {
    const db = getConnection();
    const rows = db
      .prepare(
        `SELECT provider_session_id, jsonl_path, created_at FROM superseded_provider_sessions
         WHERE session_id = ? AND reason = 'context_cleared'
         ORDER BY created_at ASC, rowid ASC`
      )
      .all(sessionId) as Array<{ provider_session_id: string; jsonl_path: string | null; created_at: string }>;

    return rows.map((row) => ({
      providerSessionId: row.provider_session_id,
      jsonlPath: row.jsonl_path,
      clearedAt: normalizeTimestamp(row.created_at) ?? row.created_at,
    }));
  },

  /**
   * Records that a session has left a provider session behind for good.
   *
   * The transcript stays on disk, which is deliberate — the abandoned attempt
   * is recoverable — but the indexer must not offer it back, and on a session
   * discovered from disk (whose app id *is* the provider id) rediscovering it
   * would repoint the row at the conversation the user edited away from.
   */
  markProviderSessionSuperseded(input: {
    providerSessionId: string;
    provider: string;
    sessionId: string;
    jsonlPath: string | null;
    /** Defaults to 'edit': a discarded version, never read back as history. */
    reason?: 'edit' | 'context_cleared';
  }): void {
    const db = getConnection();
    db.prepare(
      `INSERT INTO superseded_provider_sessions (provider_session_id, provider, session_id, jsonl_path, reason)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(provider_session_id, provider) DO UPDATE SET
         session_id = excluded.session_id,
         jsonl_path = excluded.jsonl_path,
         reason = excluded.reason,
         created_at = CURRENT_TIMESTAMP`
    ).run(input.providerSessionId, input.provider, input.sessionId, input.jsonlPath, input.reason ?? 'edit');
  },

  /**
   * Fills in the transcript path of a provider session a session has left,
   * when it was left before the indexer had seen its file.
   *
   * A session can be cleared seconds after its first turn, while its row
   * still has no \`jsonl_path\`; the record of what it left behind then has
   * none either, and that path is the only way the earlier conversation is
   * read back and, later, deleted from disk. A path already recorded is kept.
   */
  recordSupersededTranscriptPath(providerSessionId: string, provider: string, jsonlPath: string): void {
    const db = getConnection();
    db.prepare(
      `UPDATE superseded_provider_sessions SET jsonl_path = ?
       WHERE provider_session_id = ? AND provider = ? AND jsonl_path IS NULL`
    ).run(jsonlPath, providerSessionId, provider);
  },

  isProviderSessionSuperseded(providerSessionId: string, provider: string): boolean {
    const db = getConnection();
    const row = db
      .prepare(
        `SELECT 1 AS found FROM superseded_provider_sessions
         WHERE provider_session_id = ? AND provider = ?
         LIMIT 1`
      )
      .get(providerSessionId, provider) as { found: number } | undefined;

    return Boolean(row);
  },

  /**
   * Transcripts one session has left behind, for the caller that deletes a
   * conversation from disk.
   *
   * A conversation edited more than once has lived in more than one file, and
   * the session row only ever points at the newest.
   */
  getSupersededTranscriptPaths(sessionId: string): string[] {
    const db = getConnection();
    const rows = db
      .prepare(
        `SELECT jsonl_path FROM superseded_provider_sessions
         WHERE session_id = ? AND jsonl_path IS NOT NULL`
      )
      .all(sessionId) as Array<{ jsonl_path: string }>;

    return rows.map((row) => row.jsonl_path);
  },

  /**
   * Forgets what a session left behind, once the session itself is gone.
   *
   * Without this the record outlives the row it was written for and keeps the
   * indexer refusing a transcript that no longer belongs to anything — a
   * conversation invisible to the app and impossible to delete through it.
   */
  clearSupersededProviderSessions(sessionId: string): void {
    const db = getConnection();
    db.prepare('DELETE FROM superseded_provider_sessions WHERE session_id = ?').run(sessionId);
  },

  /**
   * Records the model one session runs with.
   *
   * Called both when the user picks a model for the session and on every send,
   * so the row always reflects what the session last ran with and reopening it
   * restores that model instead of a catalog default.
   */
  setSessionModel(sessionId: string, model: string): void {
    const db = getConnection();
    db.prepare(
      `UPDATE sessions
       SET model = ?
       WHERE session_id = ?`
    ).run(model, sessionId);
  },

  /**
   * Records the reasoning effort one session runs with.
   *
   * `default` is stored as an explicit choice rather than NULL so reopening
   * the session does not inherit a later per-provider effort preference.
   */
  setSessionEffort(sessionId: string, effort: string): void {
    const db = getConnection();
    db.prepare(
      `UPDATE sessions
       SET effort = ?
       WHERE session_id = ?`
    ).run(effort, sessionId);
  },

  /** Records the permission mode one session runs with, like `setSessionEffort`. */
  setSessionPermissionMode(sessionId: string, permissionMode: string): void {
    const db = getConnection();
    db.prepare(
      `UPDATE sessions
       SET permission_mode = ?
       WHERE session_id = ?`
    ).run(permissionMode, sessionId);
  },

  /**
   * The selection of the provider's most recently active session in a project,
   * which a new chat in that project starts from.
   */
  getLatestProjectSelection(
    projectPath: string,
    provider: string,
  ): Pick<SessionRow, 'model' | 'effort' | 'permission_mode'> | null {
    const db = getConnection();
    const normalizedProjectPath = normalizeProjectPathForProvider(provider, projectPath);
    const row = db
      .prepare(
        `SELECT model, effort, permission_mode
         FROM sessions
         WHERE project_path = ?
           AND provider = ?
           AND isArchived = 0
           AND ${visibleSessionsSql()}
           AND (model IS NOT NULL OR permission_mode IS NOT NULL)
         ORDER BY julianday(COALESCE(updated_at, created_at)) DESC, session_id DESC
         LIMIT 1`
      )
      .get(normalizedProjectPath, provider) as
      Pick<SessionRow, 'model' | 'effort' | 'permission_mode'> | undefined;

    return row ?? null;
  },

  updateSessionCustomName(sessionId: string, customName: string): void {
    const db = getConnection();
    db.prepare(
      `UPDATE sessions
       SET custom_name = ?
       WHERE session_id = ?`
    ).run(customName, sessionId);
  },

  /** Chat history and Codex state reads record opens for retention independently of transcript activity. */
  recordSessionOpened(sessionId: string, openedAt = Date.now()): void {
    getConnection().prepare('UPDATE sessions SET last_opened_at = ? WHERE session_id = ?')
      .run(new Date(openedAt).toISOString(), sessionId);
  },

  /**
   * Records the provider-native origin read from a transcript's first
   * metadata row. The synchronizer writes `unknown` when a transcript never
   * declared one, so the row is not re-read on every scan.
   */
  setSessionSource(sessionId: string, sessionSource: string): void {
    const db = getConnection();
    db.prepare(
      `UPDATE sessions
       SET session_source = ?
       WHERE session_id = ?`
    ).run(sessionSource, sessionId);
  },

  /**
   * Lists Codex rows whose transcript origin has never been read.
   *
   * Used by the synchronizer to backfill rows indexed before the source
   * column existed. The scan cursor cannot find them — the files are older
   * than the cursor — so this deliberately ignores it and the synchronizer
   * reads each file's metadata only once.
   */
  getCodexSessionsMissingSource(): Array<{ session_id: string; jsonl_path: string }> {
    const db = getConnection();
    return db
      .prepare(
        `SELECT session_id, jsonl_path
         FROM sessions
         WHERE provider = 'codex'
           AND session_source IS NULL
           AND jsonl_path IS NOT NULL AND jsonl_path <> ''`
      )
      .all() as Array<{ session_id: string; jsonl_path: string }>;
  },

  /**
   * True when a session row belongs in user-facing lists.
   *
   * Mirrors `visibleSessionsSql` for callers that already hold a row — the
   * realtime upsert broadcaster — so a watcher-rediscovered SDK or Magpie
   * Worker transcript can never enter the sidebar or realtime feed. Archived
   * state and retaining access by id are separate concerns.
   */
  isSessionVisibleToUser(
    row: Pick<SessionRow, 'session_id' | 'provider' | 'session_source'>
  ): boolean {
    if (RETIRED_SESSION_PROVIDERS.includes(row.provider)) {
      return false;
    }
    const resident = residentBindingsDb.getBySessionId(row.session_id);
    if (resident && !resident.visible) {
      return false;
    }
    if (residentRotationDb.isSessionHidden(row.session_id)) {
      return false;
    }
    const hiddenCodexSource = row.provider === 'codex'
      && row.session_source !== null
      && hiddenCodexSessionSources().includes(row.session_source);
    if (!hiddenCodexSource) {
      return true;
    }
    return row.provider === 'codex'
      && row.session_source === CODEX_EXEC_SESSION_SOURCE
      && resident?.provider === 'codex'
      && resident.visible
      && resident.runtime === 'sdk';
  },

  /**
   * True when a resident binding or rotation state hides the session.
   * Providers uses this to extend pin rules without changing ordinary exec
   * visibility.
   */
  isSessionResidentHidden(sessionId: string): boolean {
    return residentBindingsDb.isSessionHidden(sessionId)
      || residentRotationDb.isSessionHidden(sessionId);
  },

  /**
   * True while a resident binding or a scheduled prompt-task binding owns this
   * app session. Every physical deletion path — user force delete, project and
   * worktree delete, provider retention, orphan pruning and native transcript
   * removal — consults this before touching rows or files. Disabled, hidden and
   * plugin-off bindings stay protected, as does a task whose `reuseSession` was
   * cleared; only removing the task unbinds.
   */
  isSessionResidentProtected(sessionId: string): boolean {
    return isSessionOwned(sessionId);
  },

  /** Native-id form of the guard above, for transcript retention walking provider ids. */
  isProviderSessionResidentProtected(provider: string, providerSessionId: string): boolean {
    return isProviderSessionOwned(provider, providerSessionId);
  },

  getSessionById(sessionId: string): SessionRow | null {
    const db = getConnection();
    const row = db
      .prepare(
        `SELECT ${SESSION_ROW_COLUMNS}
         FROM sessions
         WHERE session_id = ?
         ORDER BY updated_at DESC
         LIMIT 1`
      )
      .get(sessionId) as SessionRow | undefined;

    return normalizeSessionRow(row) ?? null;
  },

  /**
   * Projects and WebSocket summaries use this context to connect a paginated
   * fork to its parents without adding those parents to the page itself.
   * UNION deduplicates rows even if damaged metadata contains a cycle. Stop
   * at archived, missing, cross-project or cross-provider parents, and at rows
   * the app hides (resident `visible` off, Codex exec origin), so ancestry
   * exposes only sessions the sidebar itself would show.
   */
  getForkAncestors(sessionId: string): SessionForkAncestor[] {
    const rows = getConnection().prepare(
      `WITH RECURSIVE fork_ancestors AS (
         SELECT * FROM sessions
         WHERE session_id = ? AND isArchived = 0 AND ${visibleSessionsSql()}
         UNION
         SELECT parent.* FROM sessions AS parent
         JOIN fork_ancestors AS child
           ON parent.session_id = child.forked_from_session_id
          AND parent.project_path = child.project_path
          AND parent.provider = child.provider
         WHERE parent.isArchived = 0 AND ${visibleSessionsSql('parent')}
       )
       SELECT ${SESSION_ROW_COLUMNS} FROM fork_ancestors WHERE session_id <> ?`
    ).all(sessionId, sessionId) as SessionRow[];

    return normalizeSessionRows(rows).map((row) => ({
      id: row.session_id,
      provider: row.provider as SessionForkAncestor['provider'],
      summary: row.custom_name || '',
      lastActivity: row.updated_at ?? row.created_at,
      forkedFromSessionId: row.forked_from_session_id,
    }));
  },

  /**
   * Resolves one session row through the provider-native id.
   *
   * The filesystem watcher only knows provider ids (they come from transcript
   * file names), so it uses this lookup to translate disk artifacts back to
   * the app-facing session row before broadcasting sidebar updates.
   */
  getSessionByProviderSessionId(providerSessionId: string, provider?: string): SessionRow | null {
    const db = getConnection();
    const row = db
      .prepare(
        `SELECT ${SESSION_ROW_COLUMNS}
         FROM sessions
         WHERE provider_session_id = ? AND (? IS NULL OR provider = ?)
         ORDER BY updated_at DESC
         LIMIT 1`
      )
      .get(providerSessionId, provider ?? null, provider ?? null) as SessionRow | undefined;

    return normalizeSessionRow(row) ?? null;
  },

  /**
   * Finds the newest app-created session for a project that is still waiting
   * for its provider-native id to be recorded.
   *
   * Primary intention: OpenCode can expose a new session in its shared
   * `opencode.db` before the websocket runtime reports that same provider id
   * back to our app. At that moment the sidebar already has an optimistic
   * app-owned session row, but the watcher only knows the provider-native id.
   *
   * Without this lookup, the synchronizer would insert a second row keyed by
   * the provider id, then `assignProviderSessionId()` would merge it a moment
   * later. That eventually self-heals, but on slow networks the user can still
   * briefly see two sidebar sessions for the same conversation.
   *
   * This helper lets the synchronizer claim the pending app row first, so the
   * provider id is attached before any watcher-created row exists. The result
   * is simpler than frontend dedupe and keeps the race resolved at the source.
   */
  findLatestPendingAppSession(provider: string, projectPath: string): SessionRow | null {
    const db = getConnection();
    const normalizedProjectPath = normalizeProjectPathForProvider(provider, projectPath);
    const row = db
      .prepare(
        `SELECT ${SESSION_ROW_COLUMNS}
         FROM sessions
         WHERE provider = ?
           AND project_path = ?
           AND provider_session_id IS NULL
           AND isArchived = 0
         ORDER BY datetime(COALESCE(updated_at, created_at)) DESC, session_id DESC
         LIMIT 1`
      )
      .get(provider, normalizedProjectPath) as SessionRow | undefined;

    return normalizeSessionRow(row) ?? null;
  },

  getAllSessions(): SessionRow[] {
    const db = getConnection();
    const rows = db
      .prepare(
        `SELECT ${SESSION_ROW_COLUMNS}
         FROM sessions
         WHERE isArchived = 0 AND ${visibleSessionsSql()}`
      )
      .all() as SessionRow[];

    return normalizeSessionRows(rows);
  },

  /**
   * Returns one globally ordered page of visible conversations.
   *
   * Pagination happens after archived sessions and sessions belonging to an
   * archived project have been excluded. This keeps the sidebar feed complete
   * and correctly ordered across projects instead of flattening only the
   * per-project slices already loaded by the client.
   */
  getRecentSessionsPage(limit: number, offset: number): RecentSessionsPage {
    const db = getConnection();
    const visibilityClause = `
      sessions.isArchived = 0
      AND ${visibleSessionsSql()}
      AND (projects.isArchived IS NULL OR projects.isArchived = 0)
    `;
    const rows = db
      .prepare(
        `SELECT sessions.*
         FROM sessions
         LEFT JOIN projects ON projects.project_path = sessions.project_path
         WHERE ${visibilityClause}
         ORDER BY julianday(COALESCE(sessions.updated_at, sessions.created_at)) DESC,
                  sessions.session_id DESC
         LIMIT ? OFFSET ?`
      )
      .all(limit, offset) as SessionRow[];
    const countRow = db
      .prepare(
        `SELECT COUNT(*) AS count
         FROM sessions
         LEFT JOIN projects ON projects.project_path = sessions.project_path
         WHERE ${visibilityClause}`
      )
      .get() as { count: number } | undefined;

    return {
      sessions: normalizeSessionRows(rows),
      total: Number(countRow?.count ?? 0),
    };
  },

  /**
   * Archived rows are intentionally queried separately so the caller can render
   * them in a dedicated view without reintroducing them into active session lists.
   */
  getArchivedSessions(): SessionRow[] {
    const db = getConnection();
    const rows = db
      .prepare(
        `SELECT ${SESSION_ROW_COLUMNS}
         FROM sessions
         WHERE isArchived = 1 AND ${visibleSessionsSql()}
         ORDER BY datetime(COALESCE(updated_at, created_at)) DESC, session_id DESC`
      )
      .all() as SessionRow[];

    return normalizeSessionRows(rows);
  },

  getSessionsByProjectPath(projectPath: string): SessionRow[] {
    const db = getConnection();
    const normalizedProjectPath = normalizeProjectPath(projectPath);
    const rows = db
      .prepare(
        `SELECT ${SESSION_ROW_COLUMNS}
         FROM sessions
         WHERE project_path = ?
           AND isArchived = 0 AND ${visibleSessionsSql()}`
      )
      .all(normalizedProjectPath) as SessionRow[];

    return normalizeSessionRows(rows);
  },

  /**
   * Reads every session row for a path, archived or not.
   *
   * Permanent project deletion calls this without options because it must
   * clean up transcripts for hidden rows too. The archived-project view passes
   * `visibleOnly` so exec-origin Codex rows stay out of that list without
   * weakening the deletion path's complete read.
   */
  getSessionsByProjectPathIncludingArchived(
    projectPath: string,
    options: { visibleOnly?: boolean } = {}
  ): SessionRow[] {
    const db = getConnection();
    const normalizedProjectPath = normalizeProjectPath(projectPath);
    const visibilityFilter = options.visibleOnly ? ` AND ${visibleSessionsSql()}` : '';
    const rows = db
      .prepare(
        `SELECT ${SESSION_ROW_COLUMNS}
         FROM sessions
         WHERE project_path = ?${visibilityFilter}`
      )
      .all(normalizedProjectPath) as SessionRow[];

    return normalizeSessionRows(rows);
  },

  getSessionsByProjectPathPage(projectPath: string, limit: number, offset: number): SessionRow[] {
    const db = getConnection();
    const normalizedProjectPath = normalizeProjectPath(projectPath);
    const rows = db
      .prepare(
        `SELECT ${SESSION_ROW_COLUMNS}
         FROM sessions
         WHERE project_path = ?
           AND isArchived = 0 AND ${visibleSessionsSql()}
         ORDER BY datetime(COALESCE(updated_at, created_at)) DESC, session_id DESC
         LIMIT ? OFFSET ?`
      )
      .all(normalizedProjectPath, limit, offset) as SessionRow[];

    return normalizeSessionRows(rows);
  },

  countSessionsByProjectPath(projectPath: string): number {
    const db = getConnection();
    const normalizedProjectPath = normalizeProjectPath(projectPath);
    const row = db
      .prepare(
        `SELECT COUNT(*) AS count
         FROM sessions
         WHERE project_path = ?
           AND isArchived = 0 AND ${visibleSessionsSql()}`
      )
      .get(normalizedProjectPath) as { count: number } | undefined;

    return Number(row?.count ?? 0);
  },

  deleteSessionsByProjectPath(projectPath: string): void {
    const db = getConnection();
    const normalizedProjectPath = normalizeProjectPath(projectPath);
    // Task bindings survive a project purge exactly like resident bindings:
    // their sessions are unbound only through the task, never as a side effect
    // of a path delete.
    db.prepare(
      `DELETE FROM sessions WHERE project_path = ?
         AND session_id NOT IN (SELECT session_id FROM resident_bindings)
         AND session_id NOT IN (SELECT session_id FROM scheduled_task_sessions)
         AND session_id NOT IN (SELECT session_id FROM resident_rotation_history)`
    ).run(normalizedProjectPath);
  },

  getSessionName(sessionId: string, provider: string): string | null {
    const db = getConnection();
    const row = db
      .prepare(
        `SELECT custom_name
         FROM sessions
         WHERE session_id = ? AND provider = ?`
      )
      .get(sessionId, provider) as { custom_name: string | null } | undefined;

    return row?.custom_name ?? null;
  },

  /**
   * Soft-delete and restore both use the same flag update so callers keep the
   * row, metadata, and file path intact while toggling visibility.
   */
  updateSessionIsArchived(sessionId: string, isArchived: boolean): void {
    const db = getConnection();
    db.prepare(
      `UPDATE sessions
       SET isArchived = ?
       WHERE session_id = ?`
    ).run(isArchived ? 1 : 0, sessionId);
  },

  deleteSessionById(sessionId: string): boolean {
    if (isSessionOwned(sessionId)) {
      return false;
    }
    const db = getConnection();
    return db.prepare('DELETE FROM sessions WHERE session_id = ?').run(sessionId).changes > 0;
  },

  /**
   * Removes the index row of one rotation-generated generation after the host
   * already deleted its native Codex thread. The rotation history row must
   * still prove it is retired and non-reused, and no binding may have claimed
   * the session meanwhile. `original` is only a historical label. The history
   * row is removed in the same transaction so global retention only resumes
   * once the cleanup succeeded.
   */
  deleteRetiredRotationSession(sessionId: string, providerSessionId: string): boolean {
    const db = getConnection();
    return db.transaction(() => {
      const history = residentRotationDb.getHistoryBySession(sessionId);
      if (
        !history
        || history.reused
        || !history.retired
        || history.providerSessionId !== providerSessionId
      ) {
        return false;
      }
      if (
        residentBindingsDb.isSessionProtected(sessionId)
        || residentBindingsDb.isProviderSessionProtected('codex', providerSessionId)
        || scheduledTaskSessionsDb.isSessionProtected(sessionId)
        || scheduledTaskSessionsDb.isProviderSessionProtected('codex', providerSessionId)
      ) {
        return false;
      }
      const row = db
        .prepare('SELECT provider_session_id FROM sessions WHERE session_id = ?')
        .get(sessionId) as { provider_session_id: string | null } | undefined;
      if (row && row.provider_session_id !== providerSessionId) {
        return false;
      }
      if (row) db.prepare('DELETE FROM sessions WHERE session_id = ?').run(sessionId);
      db.prepare('DELETE FROM resident_rotation_history WHERE session_id = ?').run(sessionId);
      return true;
    })();
  },

  /** Used by the OpenCode synchronizer to remove indexed child sessions by their native id. */
  deleteSessionByProviderSessionId(providerSessionId: string, provider: string): boolean {
    if (isProviderSessionOwned(provider, providerSessionId)) {
      return false;
    }
    const db = getConnection();
    return db
      .prepare('DELETE FROM sessions WHERE provider_session_id = ? AND provider = ?')
      .run(providerSessionId, provider).changes > 0;
  },

  /**
   * Lists indexed sessions of active providers that claim a transcript file on disk.
   *
   * Only rows with a `jsonl_path` are returned, which deliberately excludes
   * app-created sessions still waiting for their first provider write and
   * OpenCode rows (whose transcripts all live inside one shared sqlite file).
   * Used by the session synchronizer to find rows whose transcript has been
   * deleted underneath the index, and by DSH retention to remove only the
   * rows whose files it successfully deletes. An optional provider restricts
   * maintenance without applying user-facing visibility filters.
   */
  getSessionsWithTranscriptPath(provider?: string): Array<{ session_id: string; jsonl_path: string }> {
    const db = getConnection();
    return db
      .prepare(
        `SELECT session_id, jsonl_path
         FROM sessions
         WHERE jsonl_path IS NOT NULL AND jsonl_path <> ''
           AND (? IS NULL OR provider = ?)
           AND ${VISIBLE_SESSION_PROVIDER_SQL}`
      )
      .all(provider ?? null, provider ?? null) as Array<{ session_id: string; jsonl_path: string }>;
  },
};
