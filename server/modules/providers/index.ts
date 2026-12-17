import type { CodexWorkerBridge, StageLogBridge } from '@/shared/index.js';

import { codexAuthCoordinator } from './list/codex/codex-auth-coordinator.js';
import { codexAppServer } from './list/codex/codex-app-server.client.js';
import { codexAppServerRuntime } from './list/codex/codex-app-server.runtime.js';
import { codexAppServerTransport } from './list/codex/codex-app-server.transport.js';
import { codexRuntime } from './list/codex/codex-runtime.provider.js';
import { sessionHistoryCache } from './services/session-history-cache.service.js';

export { sessionSynchronizerService } from './services/session-synchronizer.service.js';
export { providerSkillsService } from './services/skills.service.js';
export { providerMcpService } from './services/mcp.service.js';
export { providerCapabilitiesService } from './services/provider-capabilities.service.js';
export { providerRuntimeService } from './services/provider-runtime.service.js';

// codexAppServerRuntime: used by the workers composition root to capture the exact native
// Codex turn an explicit `worker_yield` may end. The host proxy never guesses a turn id.
export { codexAppServerRuntime };

// deleteCodexNativeThread: used by the resident host's rotation history cleanup
// so Codex owns the native thread/delete and its on-disk JSONL never gets unlinked
// directly by the scheduler.
export async function deleteCodexNativeThread(threadId: string): Promise<void> {
  await codexAppServer.deleteThread(threadId);
}

// invalidateSessionHistoryCache: used after a retired rotation session's index
// row is removed so no cached history survives the cleanup.
export function invalidateSessionHistoryCache(sessionId: string): void {
  sessionHistoryCache.invalidate(sessionId);
}

// sessionRetentionService: server bootstrap owns daily cleanup and shutdown ordering.
export { sessionRetentionService } from './services/session-retention.service.js';

// providerModelsService: used by Commands to list models and resolve the active session model.
export { providerModelsService } from './services/provider-models.service.js';

// sessionsService: used by the websocket module's chat gateway to initialize
// pending titles and resolve edited messages' provider-owned resume points.
export { sessionsService } from './services/sessions.service.js';

// codexRateLimitsService: used by the Codex rate-limit routes (cache + manual
// refresh) and by the server bootstrap, which broadcasts its updates on the
// existing authenticated chat websocket.
export { codexRateLimitsService } from './list/codex/codex-rate-limits.service.js';

// reapOrphanedOpenCodeServers: used by the server entrypoint at startup to stop
// OpenCode turn servers a killed CloudCLI process left running.
export { reapOrphanedOpenCodeServers } from './list/opencode/opencode-runtime.provider.js';

// resolveCodexCommandLine: used by the websocket module's Shell tab to start
// the same Codex install that chats run.
export { resolveCodexCommandLine } from './list/codex/codex-cli.js';

export { initializeSessionsWatcher } from './services/sessions-watcher.service.js';
export { closeSessionsWatcher } from './services/sessions-watcher.service.js';

// closeCodexAuthCoordination: shutdown calls this after provider runtimes have
// closed, so managed writers have exited before the SQLite lock is released.
export async function closeCodexAuthCoordination(): Promise<void> {
  await codexAuthCoordinator.close();
}

// quiesceCodexAuthCoordination: shutdown calls this before provider runtimes
// close, so the cadence starts no new election or renewal during teardown.
export async function quiesceCodexAuthCoordination(): Promise<void> {
  await codexAuthCoordinator.quiesce();
}


// setCodexWorkerBridge: used by the server composition root to inject Worker
// lifecycle callbacks without providers importing the workers module.
export function setCodexWorkerBridge(bridge: CodexWorkerBridge | null, mcpUrl?: string): void {
  codexAppServerRuntime.setWorkerBridge(bridge);
  codexAppServerTransport.setWorkerMcpUrl(mcpUrl ?? null);
}

/** Server bootstrap injects the host's stage-log capability into every
 * adapter that can carry a temporary MCP server: Codex app-server threads and
 * Codex exec constructor config. It is independent of the Worker bridges, so
 * logging works while Workers are off.
 */
export function setStageLogBridge(bridge: StageLogBridge | null): void {
  codexAppServerRuntime.setStageLogBridge(bridge);
  codexRuntime.setStageLogBridge(bridge);
}

// sideQuestionsService: used by the websocket module's `chat.side_question` handler and
// the provider routes' side-question endpoints. State is in memory; a new
// service instance starts empty, as after a CloudCLI restart.
export {
  createSideQuestionsService,
  MAX_CONCURRENT_SIDE_QUESTIONS_PER_SESSION,
  MAX_SIDE_QUESTIONS_PER_SESSION,
  sideQuestionsService,
} from './services/side-questions.service.js';
