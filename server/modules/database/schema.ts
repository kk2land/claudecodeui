const USER_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT UNIQUE NOT NULL,
    password_hash TEXT NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    last_login DATETIME,
    is_active BOOLEAN DEFAULT 1,
    git_name TEXT,
    git_email TEXT,
    has_completed_onboarding BOOLEAN DEFAULT 0
);
`;

export const API_KEYS_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS api_keys (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    key_name TEXT NOT NULL,
    api_key TEXT UNIQUE NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    last_used DATETIME,
    is_active BOOLEAN DEFAULT 1,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
`;

export const USER_CREDENTIALS_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS user_credentials (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    credential_name TEXT NOT NULL,
    credential_type TEXT NOT NULL, -- 'github_token', 'gitlab_token', 'bitbucket_token', etc.
    credential_value TEXT NOT NULL,
    description TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    is_active BOOLEAN DEFAULT 1,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
`;

export const USER_NOTIFICATION_PREFERENCES_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS user_notification_preferences (
    user_id INTEGER PRIMARY KEY,
    preferences_json TEXT NOT NULL,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
`;

export const VAPID_KEYS_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS vapid_keys (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    public_key TEXT NOT NULL,
    private_key TEXT NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
`;

export const PUSH_SUBSCRIPTIONS_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS push_subscriptions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    endpoint TEXT NOT NULL UNIQUE,
    keys_p256dh TEXT NOT NULL,
    keys_auth TEXT NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
`;

export const NOTIFICATION_CHANNEL_ENDPOINTS_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS notification_channel_endpoints (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    channel TEXT NOT NULL,
    endpoint_id TEXT NOT NULL,
    label TEXT,
    metadata_json TEXT,
    enabled BOOLEAN DEFAULT 1,
    last_seen_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(user_id, channel, endpoint_id),
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
`;

export const PROJECTS_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS projects (
    project_id TEXT PRIMARY KEY NOT NULL,
    project_path TEXT NOT NULL UNIQUE,
    custom_project_name TEXT DEFAULT NULL,
    isStarred BOOLEAN DEFAULT 0,
    isArchived BOOLEAN DEFAULT 0
);
`;

export const SCHEDULED_MESSAGES_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS scheduled_messages (
    id TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL,
    session_id TEXT NOT NULL,
    content TEXT NOT NULL,
    -- Composer preferences (model, effort, permission mode, attachments) as
    -- they were when the message was scheduled, so it runs the way the user
    -- set it up rather than however the session is configured hours later.
    options TEXT NOT NULL DEFAULT '{}',
    -- UTC. The client sends an absolute instant so the schedule does not move
    -- when the user changes time zone between scheduling and firing.
    scheduled_for DATETIME NOT NULL,
    -- pending | sent | failed | cancelled
    status TEXT NOT NULL DEFAULT 'pending',
    -- Why a failed one failed, shown next to it in the composer.
    failure_reason TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
    FOREIGN KEY (session_id) REFERENCES sessions(session_id) ON DELETE CASCADE
);
`;

export const SESSIONS_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS sessions (
    session_id TEXT NOT NULL,
    provider TEXT NOT NULL DEFAULT 'claude',
    -- The session id used by the provider CLI/SDK on disk (JSONL file name,
    -- store.db folder, sqlite row id, ...). \`session_id\` is the stable
    -- app-facing id that the frontend uses for the whole session lifetime;
    -- \`provider_session_id\` is filled in once the provider announces its own
    -- id mid-run, or equals \`session_id\` for sessions discovered on disk.
    provider_session_id TEXT,
    custom_name TEXT,
    project_path TEXT,
    jsonl_path TEXT,
    -- Provider-native origin recorded from the transcript's metadata (Codex
    -- session_meta.payload.source: exec/vscode/cli, or unknown for transcripts
    -- that never declared one). NULL means the origin has not been read yet.
    session_source TEXT,
    -- Model and reasoning effort this session runs with. Written when the user
    -- changes either selection and on every send, so reopening a session
    -- restores its exact runtime configuration instead of provider defaults.
    model TEXT,
    effort TEXT,
    -- Permission mode this session runs with, recorded the same way so it
    -- follows the session to every browser instead of living in one.
    permission_mode TEXT,
    -- The app session this one was branched from, NULL for sessions created
    -- normally. Informational only: a fork is a fully independent provider
    -- session, and deleting the source does not affect it.
    forked_from_session_id TEXT,
    isArchived BOOLEAN DEFAULT 0,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    -- Recorded by chat reads independently of provider transcript timestamps.
    last_opened_at TEXT,
    PRIMARY KEY (session_id),
    FOREIGN KEY (project_path) REFERENCES projects(project_path)
    ON DELETE SET NULL
    ON UPDATE CASCADE
);
`;

export const LAST_SCANNED_AT_SQL = `
CREATE TABLE IF NOT EXISTS scan_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  last_scanned_at TIMESTAMP NULL
);
`;

export const APP_CONFIG_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS app_config (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
`;

/**
 * Persistent custom-model library used by the Providers module.
 *
 * Only user-created models are stored here. Predefined models remain source-
 * controlled in each provider's `-models.provider.ts` adapter so they can be
 * updated without migrating application data. `model_id` is unique only within
 * a provider because different CLIs can accept the same identifier.
 * The retired `gptweb` id remains valid here to preserve existing library rows;
 * active provider APIs reject it through the provider registry.
 *
 * `effort_values` (JSON array of level ids) and `effort_default` hold the
 * reasoning-effort levels the user declared for the model; both stay NULL when
 * none were declared. They sit after the timestamps so fresh installs match the
 * column order that `runMigrations` produces on upgraded databases.
 */
export const PROVIDER_MODELS_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS provider_models (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    provider TEXT NOT NULL CHECK (provider IN ('claude', 'cursor', 'codex', 'opencode', 'dsh', 'gptweb')),
    model_id TEXT NOT NULL,
    model_name TEXT NOT NULL,
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    effort_values TEXT DEFAULT NULL,
    effort_default TEXT DEFAULT NULL,
    UNIQUE(provider, model_id)
);
`;

/**
 * Per-user application preferences that used to live in browser localStorage.
 *
 * One row per (user, key); `preference_value` is always a JSON document so a
 * key can hold a scalar (`"dark"`), a flag (`false`) or a whole settings blob
 * without the schema having to know which. Keeping them server-side is what
 * makes a preference follow the user from one device to another.
 */
export const USER_PREFERENCES_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS user_preferences (
    user_id INTEGER NOT NULL,
    preference_key TEXT NOT NULL,
    preference_value TEXT NOT NULL,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (user_id, preference_key),
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
`;

/**
 * Unsent composer text and queued messages, per user and per chat scope.
 *
 * `draft_scope` is a session id, or `project:<projectId>` for a chat that has
 * not been sent yet and therefore has no session. Storing this server-side is
 * what lets a message typed on a laptop be finished on a phone. `draft_meta`
 * holds the JSON todo sources and attachments that travel with the draft.
 */
export const SESSION_DRAFTS_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS session_drafts (
    user_id INTEGER NOT NULL,
    draft_scope TEXT NOT NULL,
    draft_text TEXT NOT NULL DEFAULT '',
    queued_message TEXT,
    queue_status TEXT NOT NULL DEFAULT 'queued',
    queue_request_id TEXT,
    queue_error TEXT,
    draft_meta TEXT,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (user_id, draft_scope),
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
`;

/**
 * Per-user, per-project todo rows with their private attachment descriptors.
 *
 * `attachments_json` keeps each attachment's private id plus the stored file
 * name inside that todo's own folder. `state_changed_at` drives the seven-day
 * retention window for submitted/deleted rows; pending rows never expire.
 */
export const PROJECT_TODOS_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS project_todos (
    id TEXT PRIMARY KEY NOT NULL,
    user_id INTEGER NOT NULL,
    project_id TEXT NOT NULL,
    content TEXT NOT NULL DEFAULT '',
    attachments_json TEXT NOT NULL DEFAULT '[]',
    status TEXT NOT NULL DEFAULT 'pending',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    state_changed_at TEXT NOT NULL,
    submitted_session_id TEXT,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_project_todos_user_project
ON project_todos(user_id, project_id, status);
`;


/**
 * Foreground sessions converted into resident ("常驻") tasks.
 *
 * One row per binding, unique by task and by session, owned exclusively by the
 * project-scheduler host module: the plugin keeps only task metadata and its
 * terminal cursor. `provider_session_id`, `model`, `effort`, `runtime` and the
 * permission snapshot are captured from the real dispatch boundary so a host
 * restart can resume the same native session exactly. `terminal_json` survives
 * a new admission (only `stop_cause` is cleared), so the plugin can still
 * process an unread terminal episode. The row's existence is the session's
 * physical-deletion protection, independent of `enabled`, `visible` or whether
 * the plugin process is running.
 */
export const RESIDENT_BINDINGS_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS resident_bindings (
    task_id TEXT PRIMARY KEY NOT NULL,
    session_id TEXT NOT NULL UNIQUE,
    project_id TEXT NOT NULL,
    name TEXT NOT NULL,
    provider TEXT NOT NULL,
    provider_session_id TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    visible INTEGER NOT NULL DEFAULT 1,
    status TEXT NOT NULL DEFAULT 'idle',
    execution_id TEXT,
    stop_cause TEXT,
    terminal_json TEXT,
    permission_mode TEXT,
    sandbox_mode TEXT,
    model TEXT,
    effort TEXT,
    runtime TEXT,
    rotation_enabled INTEGER NOT NULL DEFAULT 0,
    rotation_count INTEGER NOT NULL DEFAULT 0,
    rotation_error TEXT,
    rotation_memory TEXT,
    rotation_memory_at TEXT,
    generation_started_at TEXT,
    cwd TEXT,
    mode TEXT,
    model_provider TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_resident_bindings_provider_session
ON resident_bindings(provider, provider_session_id);
CREATE INDEX IF NOT EXISTS idx_resident_bindings_status
ON resident_bindings(status);
`;

/**
 * One in-flight resident rotation handoff.
 *
 * The row is keyed by task so a task can never request two competing
 * generations. `generation` and `execution_id` pin the handoff to the exact
 * run that produced the memory; a newer run invalidates it. Candidate ids
 * stay on the row until the atomic binding switch, which is also what hides
 * the candidate from foreground lists while its native session is starting.
 */
export const RESIDENT_ROTATION_HANDOFFS_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS resident_rotation_handoffs (
    task_id TEXT PRIMARY KEY NOT NULL,
    generation INTEGER NOT NULL,
    session_id TEXT NOT NULL,
    provider_session_id TEXT NOT NULL,
    execution_id TEXT NOT NULL,
    status TEXT NOT NULL,
    requested_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    memory TEXT,
    candidate_session_id TEXT,
    candidate_execution_id TEXT,
    error TEXT
);
CREATE INDEX IF NOT EXISTS idx_resident_rotation_handoffs_session
ON resident_rotation_handoffs(session_id);
CREATE INDEX IF NOT EXISTS idx_resident_rotation_handoffs_candidate
ON resident_rotation_handoffs(candidate_session_id);
`;

/**
 * Retired resident generations, including the original foreground session.
 *
 * Rows are created only after a successful rotation switch. `original` is
 * permanent protection for the foreground session the user adopted, and
 * `retired` keeps old generations out of foreground lists until they are
 * explicitly reused. History cleanup deletes only rotation-generated,
 * retired, non-reused rows that are no longer bound or active.
 */
export const RESIDENT_ROTATION_HISTORY_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS resident_rotation_history (
    session_id TEXT PRIMARY KEY NOT NULL,
    task_id TEXT NOT NULL,
    provider_session_id TEXT NOT NULL,
    rotated_at TEXT NOT NULL,
    size_bytes INTEGER NOT NULL DEFAULT 0,
    original INTEGER NOT NULL DEFAULT 0,
    retired INTEGER NOT NULL DEFAULT 1,
    reused INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_resident_rotation_history_task
ON resident_rotation_history(task_id, rotated_at DESC);
CREATE INDEX IF NOT EXISTS idx_resident_rotation_history_provider
ON resident_rotation_history(provider_session_id);
`;

/**
 * Sessions a scheduled prompt task reused across runs (its `reuseSession` binding).
 *
 * One row per project/task/session reference: a task may keep several historical
 * bindings, and each stays physically protected until the task itself is removed.
 * `cwd` is the effective run directory the session was used from, so editing a
 * task's cwd or provider stops matching its old binding without unlocking it.
 * Provider and provider-native id are read from `sessions` at query time, so a
 * native re-point is reflected without duplicating that mapping here. Rows are
 * written and removed only by the project-scheduler host module.
 */
export const SCHEDULED_TASK_SESSIONS_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS scheduled_task_sessions (
    project_id TEXT NOT NULL,
    task_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    cwd TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (project_id, task_id, session_id)
);
CREATE INDEX IF NOT EXISTS idx_scheduled_task_sessions_task_cwd
ON scheduled_task_sessions(project_id, task_id, cwd, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_scheduled_task_sessions_session
ON scheduled_task_sessions(session_id);
`;


/**
 * Stage logs an agent reports for one resident task, kept for seven days by `created_at`.
 *
 * Independent of scheduler terminal runs and of the plugin's own tables: the host derives
 * task/session/execution ids at write time, `created_at` is always server-issued, and
 * `occurred_at` is what the agent reported. `data_json` is the reported JSON object verbatim.
 */
export const STAGE_LOGS_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS stage_logs (
    id TEXT PRIMARY KEY NOT NULL,
    task_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    execution_id TEXT,
    source TEXT NOT NULL,
    occurred_at TEXT NOT NULL,
    created_at TEXT NOT NULL,
    content TEXT NOT NULL,
    status TEXT NOT NULL,
    phase TEXT,
    data_json TEXT
);
CREATE INDEX IF NOT EXISTS idx_stage_logs_task_created
ON stage_logs(task_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_stage_logs_created ON stage_logs(created_at);
`;

/** Database initialization and migrations persist session runtimes and queue holds, plus Codex's native mode. */
export const SESSION_RUNTIME_SETTINGS_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS session_runtime_settings (
    session_id TEXT PRIMARY KEY,
    runtime TEXT NOT NULL DEFAULT 'app-server',
    mode TEXT NOT NULL DEFAULT 'default',
    model_provider TEXT,
    queue_held INTEGER NOT NULL DEFAULT 0
);
`;

/** Database initialization and migrations retain steer outcomes to prevent duplicate queue delivery. */
export const QUEUED_STEER_RECEIPTS_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS queued_steer_receipts (
    request_id TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL,
    session_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    status TEXT NOT NULL,
    error TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_steer_message ON queued_steer_receipts(user_id, session_id, message_id);
`;

/**
 * Provider sessions an app session has moved off, and must never move back to.
 *
 * Editing a message on a provider that cannot resume a transcript partway
 * (Codex) is done by branching: the conversation is copied up to the edited
 * turn and the app session follows the copy. The original transcript is left
 * on disk untouched — nothing is deleted — but it is no longer the session's,
 * and the indexer would otherwise rediscover it on its next full scan and hand
 * the session back to the version the user edited away from.
 *
 * Clearing a session's context leaves a provider session behind the same way,
 * with one difference recorded in \`reason\`: that transcript is still part of
 * the conversation the user sees, only no longer part of what the model reads.
 */
export const SUPERSEDED_PROVIDER_SESSIONS_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS superseded_provider_sessions (
    provider_session_id TEXT NOT NULL,
    provider TEXT NOT NULL,
    session_id TEXT NOT NULL,
    -- The transcript the session left behind. Recorded because the session row
    -- stops pointing at it, and "delete this conversation from disk" has to
    -- reach every file the conversation ever lived in.
    jsonl_path TEXT,
    -- Why the session left it. 'edit' transcripts are a discarded version of
    -- the conversation and are never shown again; 'context_cleared' ones are
    -- earlier parts of the same conversation, still read back as its history.
    reason TEXT NOT NULL DEFAULT 'edit',
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (provider_session_id, provider)
);
`;

/** Database initialization and migrations create the per-user session bookmarks. */
export const SESSION_PINS_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS session_pins (
    pin_id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE ON UPDATE CASCADE,
    UNIQUE(user_id, session_id)
);
CREATE INDEX IF NOT EXISTS idx_session_pins_user_order ON session_pins(user_id, pin_id DESC);
`;

/**
 * Native Codex turns that ended via a confirmed Worker handoff (`worker_yield`).
 *
 * Codex rollouts record an interrupted handoff turn identically to a user Stop
 * (`turn_aborted` with `reason: "interrupted"`). Recording only confirmed
 * handoffs here lets history rendering distinguish them authoritatively without
 * modifying Codex's native rollout files or guessing from transcript strings.
 */
export const CODEX_WORKER_HANDOFF_TURNS_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS codex_worker_handoff_turns (
    session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE ON UPDATE CASCADE,
    turn_id TEXT NOT NULL,
    PRIMARY KEY (session_id, turn_id)
);
`;

export const INIT_SCHEMA_SQL = `
-- Initialize authentication database
PRAGMA foreign_keys = ON;

${USER_TABLE_SCHEMA_SQL}
-- Indexes for performance for user lookups
CREATE INDEX IF NOT EXISTS idx_users_username ON users(username);
CREATE INDEX IF NOT EXISTS idx_users_active ON users(is_active);

${API_KEYS_TABLE_SCHEMA_SQL}
CREATE INDEX IF NOT EXISTS idx_api_keys_key ON api_keys(api_key);
CREATE INDEX IF NOT EXISTS idx_api_keys_user_id ON api_keys(user_id);
CREATE INDEX IF NOT EXISTS idx_api_keys_active ON api_keys(is_active);

${USER_CREDENTIALS_TABLE_SCHEMA_SQL}
CREATE INDEX IF NOT EXISTS idx_user_credentials_user_id ON user_credentials(user_id);
CREATE INDEX IF NOT EXISTS idx_user_credentials_type ON user_credentials(credential_type);
CREATE INDEX IF NOT EXISTS idx_user_credentials_active ON user_credentials(is_active);

${USER_NOTIFICATION_PREFERENCES_TABLE_SCHEMA_SQL}
CREATE INDEX IF NOT EXISTS idx_user_notification_preferences_user_id ON user_notification_preferences(user_id);

${VAPID_KEYS_TABLE_SCHEMA_SQL}

${PUSH_SUBSCRIPTIONS_TABLE_SCHEMA_SQL}
CREATE INDEX IF NOT EXISTS idx_push_subscriptions_user_id ON push_subscriptions(user_id);

${NOTIFICATION_CHANNEL_ENDPOINTS_TABLE_SCHEMA_SQL}
CREATE INDEX IF NOT EXISTS idx_notification_channel_endpoints_user_channel ON notification_channel_endpoints(user_id, channel);
CREATE INDEX IF NOT EXISTS idx_notification_channel_endpoints_enabled ON notification_channel_endpoints(enabled);

${PROJECTS_TABLE_SCHEMA_SQL}
-- NOTE: These indexes are created in migrations after legacy table-shape repairs.
-- Creating them here can fail on upgraded installs where projects lacks those columns.

${SESSIONS_TABLE_SCHEMA_SQL}
CREATE INDEX IF NOT EXISTS idx_session_ids_lookup ON sessions(session_id);
-- NOTE: This index is created in migrations after sessions is rebuilt to include project_path.
-- Creating it here can fail on upgraded installs where the legacy sessions table has no project_path.

${LAST_SCANNED_AT_SQL}

${APP_CONFIG_TABLE_SCHEMA_SQL}

${PROVIDER_MODELS_TABLE_SCHEMA_SQL}
CREATE INDEX IF NOT EXISTS idx_provider_models_provider_order
ON provider_models(provider, sort_order, id);

${USER_PREFERENCES_TABLE_SCHEMA_SQL}

${SESSION_DRAFTS_TABLE_SCHEMA_SQL}

${PROJECT_TODOS_TABLE_SCHEMA_SQL}

${SESSION_RUNTIME_SETTINGS_TABLE_SCHEMA_SQL}

${QUEUED_STEER_RECEIPTS_TABLE_SCHEMA_SQL}

${SUPERSEDED_PROVIDER_SESSIONS_TABLE_SCHEMA_SQL}

${RESIDENT_BINDINGS_TABLE_SCHEMA_SQL}

${SCHEDULED_TASK_SESSIONS_TABLE_SCHEMA_SQL}

${STAGE_LOGS_TABLE_SCHEMA_SQL}
`;
