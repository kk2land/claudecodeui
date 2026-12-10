#!/usr/bin/env node
// Load environment variables before other imports execute.
import './load-env.js';
import fs, { promises as fsPromises } from 'fs';
import path from 'path';
import os from 'os';
import http from 'http';

import express, { type NextFunction, type Request, type Response } from 'express';
import cors from 'cors';

import { AppError, findApplicationRoot, getModuleDirectory, IS_PLATFORM, terminalTextStyles } from '@/shared/utils.js';
import {
    closeCodexAuthCoordination,
    closeSessionsWatcher,
    codexRateLimitsService,
    initializeSessionsWatcher,
    providerRuntimeService,
    quiesceCodexAuthCoordination,
    reapOrphanedOpenCodeServers,
    sessionRetentionService,
    setCodexWorkerBridge,
    setStageLogBridge,
    startCodexAuthCoordination,
} from '@/modules/providers/index.js';
import { broadcastCodexRateLimits, broadcastToConnectedClients, chatRunRegistry, createWebSocketServer, onChatRunCompleted } from '@/modules/websocket/index.js';

import { getConnectableHost } from '../shared/networkHosts.js';

import { createGitModule } from './modules/git/index.js';
import {
    authenticateToken,
    authenticateWebSocket,
    authRoutes,
    validateApiKey,
} from './modules/auth/index.js';
import { taskmasterRoutes } from './modules/taskmaster/index.js';
import { commandsRoutes } from './modules/commands/index.js';
import { settingsRoutes } from './modules/settings/index.js';
import { createSystemModule } from './modules/system/index.js';
import { createAgentModule } from './modules/agent/index.js';
import projectModuleRoutes from './modules/projects/projects.routes.js';
import { setTodosBroadcastSink, todoRetentionService, todosRoutes } from './modules/todos/index.js';
import notificationRoutes from './modules/notifications/notifications.routes.js';
import { userRoutes } from './modules/user/index.js';
import {
    getPluginPort,
    pluginsRoutes,
    startEnabledPluginServers,
    stopAllPlugins,
} from './modules/plugins/index.js';
import { createWorkerModule } from './modules/workers/index.js';
import { createProjectSchedulerModule } from './modules/project-scheduler/index.js';
import { applyStaticAssetCacheHeaders, createStaticAssetsMiddleware } from './modules/static-assets/index.js';
import providerRoutes from './modules/providers/provider.routes.js';
import { voiceRoutes } from './modules/voice/index.js';
import {
    closeScheduledMessageDispatcher,
    initializeScheduledMessageDispatcher,
    requestQueuedMessageDispatch,
    scheduledMessagesRoutes,
} from './modules/scheduled-messages/index.js';
import browserUseRoutes from './modules/browser-use/browser-use.routes.js';
import { assetsRoutes } from './modules/assets/index.js';
import { fileTreeRoutes } from './modules/file-tree/index.js';
import { worktreesRoutes } from './modules/worktrees/index.js';
import browserUseMcpRoutes from './modules/browser-use/browser-use-mcp.routes.js';
import { browserUseService } from './modules/browser-use/browser-use.service.js';
import { initializeDatabase, sessionsDb } from './modules/database/index.js';
import { configureWebPush } from './modules/notifications/index.js';

setTodosBroadcastSink((payload) => broadcastToConnectedClients(payload));

const __dirname = getModuleDirectory(import.meta.url);
// The server source runs from /server, while the compiled output runs from /dist-server/server.
// Resolving the app root once keeps every repo-level lookup below aligned across both layouts.
const APP_ROOT = findApplicationRoot(__dirname);
const installMode = fs.existsSync(path.join(APP_ROOT, '.git')) ? 'git' : 'npm';
// Version of the code that is actually running, captured once at process
// startup. This intentionally does NOT re-read package.json per request: after
// an update replaces the files on disk, package.json reflects the NEW version
// while this long-lived process still runs the OLD code. The frontend bundle is
// rebuilt on update, so a mismatch between this value and the frontend's
// build-time version means the server was updated but not restarted.
const RUNNING_VERSION = (() => {
    try {
        return JSON.parse(fs.readFileSync(path.join(APP_ROOT, 'package.json'), 'utf8')).version || null;
    } catch {
        return null;
    }
})();
const systemRoutes = createSystemModule({
    appRoot: APP_ROOT,
    installMode,
    isPlatform: IS_PLATFORM,
});
console.log('SERVER_PORT from env:', process.env.SERVER_PORT);

const app = express();
const server = http.createServer(app);
const SERVER_PORT = Number.parseInt(process.env.SERVER_PORT || '3001', 10);
const HOST = process.env.HOST || '0.0.0.0';
const DISPLAY_HOST = getConnectableHost(HOST);
const VITE_PORT = process.env.VITE_PORT || 5173;
const LOCAL_SERVER_MARKER_PATH = path.join(os.homedir(), '.cloudcli', 'local-server.json');
const workerModule = createWorkerModule({ serverPort: SERVER_PORT });
// Resident ("常驻") tasks: host-owned binding lifecycle and the scheduler
// plugin's IPC channel. Created here so bootstrap can identify leftover running
// bindings before any queue is released.
const projectSchedulerModule = createProjectSchedulerModule({
    runtime: providerRuntimeService,
    // Stable, independent of the Worker plugin: adapters inject this endpoint.
    mcpUrl: `http://127.0.0.1:${SERVER_PORT}/api/scheduler-mcp`,
});
// Providers receive the stage-log bridge through composition; every adapter keeps working without it.
setStageLogBridge(projectSchedulerModule.logBridge);
// Providers receive Worker lifecycle callbacks through composition only; they
// never runtime-import the workers module.
setCodexWorkerBridge(workerModule.host.bridge, workerModule.mcpUrl);
const queryClaude = providerRuntimeService.getRunner('claude');
const queryCursor = providerRuntimeService.getRunner('cursor');
const queryCodex = providerRuntimeService.getRunner('codex');
const queryOpenCode = providerRuntimeService.getRunner('opencode');
const gitRoutes = createGitModule({
    queryClaude,
    queryCursor,
});
const agentRoutes = createAgentModule({
    queryClaude,
    queryCursor,
    queryCodex,
    queryOpenCode,
});

// Single WebSocket server that handles chat, shell, and plugin proxy paths.
// A completed run stays subscribable while its session's background work
// (agents, workflows, backgrounded commands) is still reporting through it.
chatRunRegistry.setRetentionGuard((sessionId) => providerRuntimeService.hasBackgroundWork(sessionId) || providerRuntimeService.hasActiveController(sessionId));

createWebSocketServer(server, {
    verifyClient: {
        isPlatform: IS_PLATFORM,
        authenticateWebSocket,
    },
    chat: {
        runtime: providerRuntimeService,
        // A busy `chat.send` fallback and a resumed Codex queue both ask the
        // scheduled-messages dispatcher to try the new head immediately.
        notifyQueueChanged: requestQueuedMessageDispatch,
        // A confirmed Codex app-server stop is process-wide: the resident host
        // settles the Worker handoff waits it left without a native turn.
        onAppServerStopped: () => projectSchedulerModule.host.onAppServerStopped(),
        // A foreground Stop of a resident session is bound to the execution it
        // was aimed at before the abort round trip, then settled once confirmed.
        captureResidentStop: (sessionId) => projectSchedulerModule.host.captureStopTarget(sessionId),
        settleResidentStop: (target) => projectSchedulerModule.host.settleStopTarget(target),
    },
    shell: {
        resolveProviderSessionId: (sessionId, provider) => {
            const dbSession = sessionsDb.getSessionById(sessionId);
            if (dbSession) {
                return dbSession.provider_session_id ?? null;
            }

            return null;
        },
    },
    getPluginPort,
});

// Codex quota changes are published on the existing authenticated chat sockets,
// so the settings account card never opens a second transport or polls.
codexRateLimitsService.subscribe((event) => {
    broadcastCodexRateLimits({ enabled: event.enabled, snapshot: event.snapshot });
});

app.use(cors({ exposedHeaders: ['X-Refreshed-Token', 'X-Auth-Error'] }));

function createBodyParsers(limit: string) {
    return [
        express.json({
            limit,
            type: (req) => {
                // Skip multipart/form-data requests (for file uploads like images)
                const contentType = req.headers['content-type'] || '';
                if (contentType.includes('multipart/form-data')) {
                    return false;
                }
                return contentType.includes('json');
            }
        }),
        express.urlencoded({ limit, extended: true }),
    ];
}

// Bodies are parsed only after a route's auth check, so an unauthenticated
// client cannot make the server buffer and parse a 50 MB payload. Routes that
// check credentials themselves get a small cap instead.
const parseAuthenticatedBody = createBodyParsers('50mb');
const parsePublicBody = createBodyParsers('1mb');

// Public health check endpoint (no authentication required)
app.get('/health', (req, res) => {
    res.json({
        status: 'ok',
        timestamp: new Date().toISOString(),
        installMode,
        version: RUNNING_VERSION,
        // Only the `super` deployment may be told about upstream releases; every
        // other role (and an unset role) reports no capability, so the UI never
        // asks GitHub for a latest release. The raw role itself is never sent.
        canCheckUpdates: process.env.CLOUDCLI_ROLE === 'super'
    });
});

// Worker MCP bridge: mounted before JWT/API-key auth because the plugin verifies
// the owner bearer token itself. Never starts the plugin for an anonymous call.
app.use('/api/worker-mcp', workerModule.mcpRouter);
// Stage logs: independent bearer token, mounted before general API auth.
app.use('/api/scheduler-mcp', projectSchedulerModule.mcpRouter);

// Optional API key validation (if configured)
app.use('/api', validateApiKey);

// Authentication routes (public)
app.use('/api/auth', parsePublicBody, authRoutes);

// File Tree API Routes (protected)
app.use('/api/file-tree', authenticateToken, parseAuthenticatedBody, fileTreeRoutes);

// Project todo routes share the /api/projects prefix; their paths are disjoint
// from the project routes mounted alongside them, so one authenticated,
// body-parsed mount serves both. Auth still runs before the body is read.
app.use('/api/projects', authenticateToken, parseAuthenticatedBody, todosRoutes, projectModuleRoutes);

// Chat attachment upload/serving (global ~/.cloudcli/assets store, protected)
app.use('/api/assets', authenticateToken, parseAuthenticatedBody, assetsRoutes);

// Git API Routes (protected)
app.use('/api/git', authenticateToken, parseAuthenticatedBody, gitRoutes);

// Git worktree management (protected)
app.use('/api/worktrees', authenticateToken, parseAuthenticatedBody, worktreesRoutes);

// TaskMaster API Routes (protected)
app.use('/api/taskmaster', authenticateToken, parseAuthenticatedBody, taskmasterRoutes);

// Commands API Routes (protected)
app.use('/api/commands', authenticateToken, parseAuthenticatedBody, commandsRoutes);

// Settings API Routes (protected)
app.use('/api/settings', authenticateToken, parseAuthenticatedBody, settingsRoutes);

app.use('/api/system', authenticateToken, parseAuthenticatedBody, systemRoutes);

app.use('/api/notifications', authenticateToken, parseAuthenticatedBody, notificationRoutes);

// User API Routes (protected)
app.use('/api/user', authenticateToken, parseAuthenticatedBody, userRoutes);

// Worker control fence: synchronously pauses the real host owner before the
// generic plugin RPC proxy forwards the same UI cancel to the child service.
// The control calls carry owner/pause/parent-session fields in the body, which
// is read only after the auth check above it.
app.use('/api/plugins/worker/rpc', authenticateToken, parseAuthenticatedBody, workerModule.controlRouter);

// Plugins API Routes (protected)
app.use('/api/plugins', authenticateToken, parseAuthenticatedBody, pluginsRoutes);

// Browser MCP bridge API (local token protected)
app.use('/api/browser-use-mcp', parsePublicBody, browserUseMcpRoutes);

// Browser API Routes (protected)
app.use('/api/browser-use', authenticateToken, parseAuthenticatedBody, browserUseRoutes);

// Unified provider MCP routes (protected)
app.use('/api/providers', authenticateToken, parseAuthenticatedBody, providerRoutes);
app.use('/api/scheduled-messages', authenticateToken, parseAuthenticatedBody, scheduledMessagesRoutes);

// Agent API Routes (uses API key authentication)
app.use('/api/agent', parsePublicBody, agentRoutes);

app.use('/api/voice', authenticateToken, parseAuthenticatedBody, voiceRoutes);

// Serve public files (like api-docs.html) and the Vite build with one cache policy:
// HTML is never stored, the service worker is always revalidated, content-hashed
// assets are immutable, and everything else revalidates via ETag. See
// docs/android-cache-strategy.md for the Android WebView update path.
app.use(createStaticAssetsMiddleware({
    publicDirectory: path.join(APP_ROOT, 'public'),
    distDirectory: path.join(APP_ROOT, 'dist'),
}));

// API Routes (protected)
// /api/config endpoint removed - no longer needed
// Frontend now uses window.location for WebSocket URLs

// Chat uploads live under /api/assets (server/modules/assets), which stores
// images and general files in the global ~/.cloudcli/assets folder.

// Serve React app for all other routes (excluding static files)
app.get('*', (req, res) => {
    // Skip requests for static assets (files with extensions)
    if (path.extname(req.path)) {
        return res.status(404).send('Not found');
    }

    // Only serve index.html for HTML routes, not for static assets
    // Static assets should already be handled by express.static middleware above
    const indexPath = path.join(APP_ROOT, 'dist', 'index.html');

    // Check if dist/index.html exists (production build available)
    if (fs.existsSync(indexPath)) {
        // The document must never come from cache: it names the current build's assets.
        applyStaticAssetCacheHeaders(res, indexPath);
        res.sendFile(indexPath);
    } else {
        // In development, redirect to Vite dev server only if dist doesn't exist
        const redirectHost = getConnectableHost(req.hostname);
        res.redirect(`${req.protocol}://${redirectHost}:${VITE_PORT}`);
    }
});

// global error middleware must be last
app.use((err: unknown, req: Request, res: Response, next: NextFunction) => {
  if (err instanceof AppError) {
    return res.status(err.statusCode).json({
      success: false,
      error: {
        code: err.code,
        message: err.message,
        details: err.details,
      },
    });
  }

  // body-parser rejects oversized or malformed bodies with a client-safe http-error.
  if (
    typeof err === 'object' && err !== null
    && 'expose' in err && err.expose === true
    && 'status' in err && typeof err.status === 'number' && err.status >= 400 && err.status < 500
    && 'type' in err && typeof err.type === 'string'
  ) {
    return res.status(err.status).json({
      success: false,
      error: {
        code: err.type === 'entity.too.large' ? 'PAYLOAD_TOO_LARGE' : 'INVALID_REQUEST_BODY',
        message: err.type === 'entity.too.large' ? 'Request body is too large' : 'Request body could not be parsed',
      },
    });
  }

  console.error(err);

  return res.status(500).json({
    success: false,
    error: {
      code: 'INTERNAL_ERROR',
      message: 'Internal server error',
    },
  });
});

function getErrorCode(error: unknown): string | undefined {
    if (typeof error !== 'object' || error === null || !('code' in error)) {
        return undefined;
    }
    return String(error.code);
}

function getErrorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

async function writeLocalServerMarker() {
    const marker = {
        pid: process.pid,
        host: HOST,
        port: Number.parseInt(String(SERVER_PORT), 10),
        url: `http://${DISPLAY_HOST}:${SERVER_PORT}`,
        installMode,
        appRoot: APP_ROOT,
        updatedAt: new Date().toISOString(),
    };

    await fsPromises.mkdir(path.dirname(LOCAL_SERVER_MARKER_PATH), { recursive: true });
    await fsPromises.writeFile(LOCAL_SERVER_MARKER_PATH, JSON.stringify(marker, null, 2), 'utf8');
}

async function removeLocalServerMarker() {
    try {
        const raw = await fsPromises.readFile(LOCAL_SERVER_MARKER_PATH, 'utf8');
        const marker = JSON.parse(raw);
        if (marker.pid && marker.pid !== process.pid) return;
    } catch (error) {
        if (getErrorCode(error) === 'ENOENT') return;
    }

    try {
        await fsPromises.unlink(LOCAL_SERVER_MARKER_PATH);
    } catch (error) {
        if (getErrorCode(error) !== 'ENOENT') {
            console.warn('[WARN] Could not remove local server marker:', getErrorMessage(error));
        }
    }
}

// Initialize database and start server
async function startServer() {
    try {
        // Initialize authentication database
        await initializeDatabase();

        // Browser Use is retired. Remove any MCP server injected by an older
        // enabled setting so provider runtimes do not launch the closed tool.
        await browserUseService.unregisterAgentMcp().catch((error) => {
            console.warn('[WARN] Could not remove the retired Browser MCP server:', getErrorMessage(error));
        });

        // Configure Web Push (VAPID keys)
        configureWebPush();

        // Check if running in production mode (dist folder exists)
        const distIndexPath = path.join(APP_ROOT, 'dist', 'index.html');
        const isProduction = fs.existsSync(distIndexPath);

        // Log Claude implementation mode
        console.log(`${terminalTextStyles.info('[INFO]')} Using Claude Agents SDK for Claude integration`);
        console.log('');

        if (isProduction) {
            console.log(`${terminalTextStyles.info('[INFO]')} To run in production mode, go to http://${DISPLAY_HOST}:${SERVER_PORT}`);
        }

        console.log(`${terminalTextStyles.info('[INFO]')} To run in development mode with hot-module replacement, go to http://${DISPLAY_HOST}:${VITE_PORT}`);
   
        server.listen(SERVER_PORT, HOST, async () => {
            // One small hook ahead of the first await: shared Codex auth election
            // starts with the real listen, while a lazy chat request can start or
            // join the same coordination if it arrives earlier.
            startCodexAuthCoordination();
            const appInstallPath = APP_ROOT;
            await writeLocalServerMarker().catch((error) => {
                console.warn('[WARN] Could not write local server marker:', error.message);
            });

            console.log('');
            console.log(terminalTextStyles.dim('═'.repeat(63)));
            console.log(`  ${terminalTextStyles.bright('CloudCLI Server - Ready')}`);
            console.log(terminalTextStyles.dim('═'.repeat(63)));
            console.log('');
            console.log(`${terminalTextStyles.info('[INFO]')} Server URL:  ${terminalTextStyles.bright('http://' + DISPLAY_HOST + ':' + SERVER_PORT)}`);
            console.log(`${terminalTextStyles.info('[INFO]')} Installed at: ${terminalTextStyles.dim(appInstallPath)}`);
            console.log(`${terminalTextStyles.tip('[TIP]')}  Run "cloudcli status" for full configuration details`);
            console.log('');

            // OpenCode turn servers a killed CloudCLI process left behind keep
            // running until stopped; this is the first chance to do so.
            void reapOrphanedOpenCodeServers()
                .then((count) => {
                    if (count > 0) {
                        console.log(`${terminalTextStyles.info('[INFO]')} Stopped ${count} OpenCode server(s) left running by an earlier CloudCLI process`);
                    }
                })
                .catch((error) => {
                    console.warn('[WARN] Could not check for leftover OpenCode servers:', getErrorMessage(error));
                });

            // Start watching the projects folder for changes
            await initializeSessionsWatcher();
            // The on-demand Worker query lets the immediate sweep protect native
            // ids referenced by short-retention Worker runs even though plugins
            // become ready after this startup point.
            sessionRetentionService.start(workerModule.readRetainedCodexWorkerSessionIds);
            todoRetentionService.start();
            // Resident recovery runs before the queue dispatcher releases any
            // held turn: only bindings that were running and enabled when the
            // host stopped are resumed, in their original native session.
            projectSchedulerModule.initialize();
            await projectSchedulerModule.recover().catch((error) => {
                console.error('[ProjectScheduler] Recovery failed', getErrorMessage(error));
            });

            // Sends anything that came due while the server was not running,
            // then keeps polling.
            initializeScheduledMessageDispatcher(providerRuntimeService, {
                // Turn completion is injected from the websocket module's
                // barrel so a finished run starts the next queued prompt at
                // once instead of waiting for the 15s supplemental check.
                subscribeTurnCompleted: onChatRunCompleted,
                // A resident episode stops only once the dispatcher proves the
                // session settled: no run, no owed queue, no goal/stop transition.
                onSessionSettled: (sessionId) => projectSchedulerModule.host.onSessionSettled(sessionId),
            });

            // Start server-side plugin processes for enabled plugins
            workerModule.initialize();
            startEnabledPluginServers().catch(err => {
                console.error('[Plugins] Error during startup:', err.message);
            });
        });

        await closeSessionsWatcher();
        // Clean up plugin processes on shutdown
        const shutdownRuntimeServices = async () => {
            // Stop shared-auth elections first: no new managed chat or renewal
            // may start while the existing processes drain.
            await quiesceCodexAuthCoordination().catch((error) => console.error('[Codex auth] Quiesce failed', error));
            // Order matters: stop the dispatcher (and its settled chain) first,
            // then suspend resident tracking before providers close. A shutdown
            // is not a terminal episode: bindings that were running stay
            // `running` in the database so the next start resumes them.
            closeScheduledMessageDispatcher();
            await projectSchedulerModule.shutdown().catch((error) => console.error('[ProjectScheduler] Shutdown failed', error));
            await sessionRetentionService.close().catch((error) => console.error('[SessionRetention] Shutdown failed', error));
            todoRetentionService.close();
            // Seal Worker delivery and let the plugin confirm child cleanup before
            // the provider process and the plugin server are stopped.
            await workerModule.shutdown().catch((error) => console.error('[Workers] Shutdown failed', error));
            await providerRuntimeService.close().catch((error) => console.error("[Providers] Shutdown failed", error));
            await closeCodexAuthCoordination().catch((error) => console.error('[Codex auth] Shutdown failed', error));
            try {
                await browserUseService.stopAllSessions();
            } catch (err) {
                console.error('[Browser] Error stopping sessions during shutdown:', getErrorMessage(err));
            }
            try {
                await stopAllPlugins();
            } catch (err) {
                console.error('[Plugins] Error stopping plugins during shutdown:', getErrorMessage(err));
            }
            try {
                await removeLocalServerMarker();
            } catch (err) {
                console.error('[Local Server] Error removing server marker during shutdown:', getErrorMessage(err));
            }
            process.exit(0);
        };
        process.on('SIGTERM', () => void shutdownRuntimeServices());
        process.on('SIGINT', () => void shutdownRuntimeServices());
    } catch (error) {
        console.error('[ERROR] Failed to start server:', error);
        process.exit(1);
    }
}

startServer();
