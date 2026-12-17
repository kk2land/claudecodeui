export { initializeDatabase } from '@/modules/database/init-db.js';
export { closeConnection, getConnection, getDatabasePath } from '@/modules/database/connection.js';
export { apiKeysDb } from '@/modules/database/repositories/api-keys.js';
export { appConfigDb } from '@/modules/database/repositories/app-config.js';
export { credentialsDb } from '@/modules/database/repositories/credentials.js';
export { githubTokensDb } from '@/modules/database/repositories/github-tokens.js';
export { notificationChannelEndpointsDb } from '@/modules/database/repositories/notification-channel-endpoints.js';
export { notificationPreferencesDb } from '@/modules/database/repositories/notification-preferences.js';
// projectTodosDb: used by the Todos module for private per-user project todo rows.
export { projectTodosDb } from './repositories/project-todos.db.js';
export type { ProjectTodoAttachmentRecord, ProjectTodoRecord, ProjectTodosRepository } from './repositories/project-todos.db.js';
// providerModelsDb: used by Providers to persist user-managed custom model rows.
export { providerModelsDb } from '@/modules/database/repositories/provider-models.js';
// projectsDb: used by Projects, Worktrees, Git, WebSocket, and notification modules to persist and resolve project records.
export { projectsDb } from '@/modules/database/repositories/projects.db.js';
export { pushSubscriptionsDb } from '@/modules/database/repositories/push-subscriptions.js';
export { scanStateDb } from '@/modules/database/repositories/scan-state.db.js';
// sessionDraftsDb: used by User for drafts and Scheduled Messages for server-owned queued turns.
export { sessionDraftsDb } from '@/modules/database/repositories/session-drafts.db.js';
export type {
  QueuedSessionMessageRecord,
  SessionDraftRecord,
} from '@/shared/types.js';
export { sessionsDb } from '@/modules/database/repositories/sessions.db.js';
// CODEX_MAGPIE_WORKER_SESSION_SOURCE: the Providers Codex synchronizer persists this marker from session_meta.payload.thread_source.
export { CODEX_MAGPIE_WORKER_SESSION_SOURCE } from '@/modules/database/repositories/sessions.db.js';
// isRetiredSessionProvider: the Providers sessions service refuses to pin a retired provider's stored row.
export { isRetiredSessionProvider } from '@/modules/database/repositories/sessions.db.js';
// residentBindingsDb: the project-scheduler host module owns resident binding
// rows; the sessions repository reads the same table for deletion protection
// and list visibility.
export { residentBindingsDb } from '@/modules/database/repositories/resident-bindings.db.js';
// residentRotationDb: used by the project-scheduler host for persisted rotation
// handoffs/history and by the sessions repository for protection and visibility.
export { residentRotationDb } from '@/modules/database/repositories/resident-rotation.db.js';
export type {
  ResidentRotationHandoffRecord,
  ResidentRotationHandoffStatus,
  ResidentRotationHistoryRecord,
} from '@/modules/database/repositories/resident-rotation.db.js';
// stageLogsDb: used only by the project-scheduler host module's stage log service.
export { stageLogsDb } from '@/modules/database/repositories/stage-logs.db.js';
// scheduledTaskSessionsDb: the project-scheduler host module binds scheduled prompt-task
// sessions; the sessions repository reads the same table for deletion protection.
export { scheduledTaskSessionsDb } from '@/modules/database/repositories/scheduled-task-sessions.db.js';
export type { ResidentBindingRecord } from '@/modules/database/repositories/resident-bindings.db.js';
export { sessionRuntimeDb } from '@/modules/database/repositories/session-runtime.db.js';
// sessionPinsDb: used by the Providers sessions service to persist per-user pins.
export { sessionPinsDb } from '@/modules/database/repositories/session-pins.db.js';
export { userDb } from '@/modules/database/repositories/users.js';
// userPreferencesDb: used by the User module to persist the settings that used to live in browser localStorage.
export { userPreferencesDb } from '@/modules/database/repositories/user-preferences.db.js';
export { vapidKeysDb } from '@/modules/database/repositories/vapid-keys.js';
export { scheduledMessagesDb } from './repositories/scheduled-messages.db.js';
export type { ScheduledMessageRow, ScheduledMessageStatus } from './repositories/scheduled-messages.db.js';
