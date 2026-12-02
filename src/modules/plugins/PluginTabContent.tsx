import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';

import { OPEN_CHAT_TAB_EVENT } from '@/shared/constants';
import { useTheme } from '@/shared/context/ThemeContext';
import { api } from '@/shared/api';
import { useAuth } from '@/modules/auth';
import { usePlugins } from '@/modules/plugins/context/PluginsContext';
import { usePluginProjectActions, usePluginSessionActions } from '@/modules/plugins/usePluginProjectActions';
import { ConversationOutput, SessionOutput } from '@/modules/chat';
import type { Project, ProjectSession, WorkerConversationMessage } from '@/shared/types';

type PluginTabContentProps = {
  pluginName: string;
  selectedProject: Project | null;
  selectedSession: ProjectSession | null;
  /** Mirrors the app preference so a plugin conversation renders the same rows as the chat. */
  showThinking?: boolean;
  /** Mirrors the app preference so tool rows in a plugin conversation match the chat. */
  showRawParameters?: boolean;
};

/** One conversation view a plugin published, portalled into the plugin's own container. */
type MountedConversationOutput = {
  container: HTMLElement;
  provider: string;
  messages: WorkerConversationMessage[];
  /** Unique per mount, so an older controller can only ever address the view it created. */
  key: number;
};

/** One Worker Magpie gateway listing kept by the host, with the instant its network read succeeded. */
type CachedMagpieGatewayCatalog = {
  data: unknown;
  fetchedAt: number;
};

/**
 * The Worker plugin's Magpie catalog is cached here, in the host module, because a tab switch
 * remounts the plugin: it re-fetches its bundle and builds a new host object, so a cache owned by
 * the plugin cannot outlive the switch. This module does outlive it, which is what preserves the
 * catalog's 60s life across a tab switch. Entries are scoped to the signed-in account, so another
 * account can never read them, and they stay in memory only - never in storage and never on the
 * plugin side.
 */
const MAGPIE_GATEWAY_CATALOG_TTL_MS = 60_000;
const magpieGatewayCatalogs = new Map<string, CachedMagpieGatewayCatalog>();
const magpieGatewayReads = new Map<string, Promise<unknown>>();

/**
 * Cache key for one gateway read, or null when the read must remain an uncached passthrough. Only
 * the Worker plugin's fixed Magpie service is cached; every other plugin, provider, and
 * non-gateway directory read keeps the existing behaviour.
 */
function magpieGatewayCacheKey(
  pluginName: string,
  identity: string | null,
  modelProvider: string,
  source: 'gateway' | undefined,
): string | null {
  if (pluginName !== 'worker' || modelProvider !== 'magpie' || source !== 'gateway') return null;
  if (!identity) return null;
  return `${pluginName}\u0000${identity}\u0000${modelProvider}`;
}

/** Attaches the optional `fetchedAt` the Worker catalog uses as the start of its own UI TTL. */
function withMagpieFetchedAt(data: unknown, fetchedAt: number): unknown {
  return data && typeof data === 'object'
    ? { ...(data as Record<string, unknown>), fetchedAt }
    : data;
}

/**
 * Serves a fresh listing (or joins one already in flight) from the host cache. A stale entry is
 * dropped and a failed read caches nothing, so either one goes straight back to the authenticated
 * endpoint - which is what makes a retry immediate.
 */
async function readMagpieGatewayCatalog(
  key: string,
  read: () => Promise<unknown>,
): Promise<unknown> {
  const cached = magpieGatewayCatalogs.get(key);
  if (cached) {
    if (Date.now() - cached.fetchedAt < MAGPIE_GATEWAY_CATALOG_TTL_MS) {
      // Reuse keeps the original success instant, so reopening the tab never restarts the TTL.
      return withMagpieFetchedAt(cached.data, cached.fetchedAt);
    }
    magpieGatewayCatalogs.delete(key);
  }
  const inFlight = magpieGatewayReads.get(key);
  if (inFlight) return inFlight;

  const request = read()
    .then((data) => {
      const fetchedAt = Date.now();
      magpieGatewayCatalogs.set(key, { data, fetchedAt });
      return withMagpieFetchedAt(data, fetchedAt);
    })
    .catch((error) => {
      magpieGatewayCatalogs.delete(key);
      throw error;
    })
    .finally(() => {
      magpieGatewayReads.delete(key);
    });
  magpieGatewayReads.set(key, request);
  return request;
}

type PluginContext = {
  theme: 'dark' | 'light';
  // Plugin contract historically used `name` for the project identifier; we
  // keep that key and populate it from the DB `projectId` so external plugins
  // continue to receive a stable opaque id.
  project: { name: string; path: string } | null;
  session: { id: string; title: string } | null;
};

function buildContext(
  isDarkMode: boolean,
  selectedProject: Project | null,
  selectedSession: ProjectSession | null,
): PluginContext {
  return {
    theme: isDarkMode ? 'dark' : 'light',
    project: selectedProject
      ? {
        name: selectedProject.projectId,
        path: selectedProject.fullPath || selectedProject.path || '',
      }
      : null,
    session: selectedSession
      ? {
        id: selectedSession.id,
        title: selectedSession.title || selectedSession.name || selectedSession.id,
      }
      : null,
  };
}

/**
 * Validated conversation rows from a plugin, read once here at the host boundary so the view never
 * re-checks them. The contract's required fields are enforced: a row without a non-empty `id`, a
 * string `text` or a supported `role` is rejected instead of being given a made-up value.
 */
function readConversationMessages(value: unknown): WorkerConversationMessage[] {
  if (!Array.isArray(value)) {
    throw new Error('mountConversationOutput requires a messages array');
  }
  return value.map((row, index) => {
    const record = row && typeof row === 'object' ? row as Record<string, unknown> : null;
    if (!record) {
      throw new Error(`mountConversationOutput received an invalid message at index ${index}`);
    }
    if (typeof record.id !== 'string' || !record.id) {
      throw new Error(`mountConversationOutput requires a message id at index ${index}`);
    }
    if (typeof record.text !== 'string') {
      throw new Error(`mountConversationOutput requires message text at index ${index}`);
    }
    const role = record.role;
    if (role !== 'user' && role !== 'assistant' && role !== 'tool' && role !== 'error') {
      throw new Error(`mountConversationOutput received an unsupported message role at index ${index}`);
    }
    const message: WorkerConversationMessage = { id: record.id, role, text: record.text };
    if (record.thinking === true) message.thinking = true;
    if (record.streaming === true) message.streaming = true;
    if (typeof record.toolId === 'string') message.toolId = record.toolId;
    if (typeof record.toolName === 'string') message.toolName = record.toolName;
    if (record.toolInput && typeof record.toolInput === 'object' && !Array.isArray(record.toolInput)) {
      message.toolInput = record.toolInput as Record<string, unknown>;
    }
    if (typeof record.toolOutput === 'string') message.toolOutput = record.toolOutput;
    if (record.isError === true) message.isError = true;
    return message;
  });
}

/** Rendered by the project-workspace module to host a plugin's own UI inside its workspace tab. */
export default function PluginTabContent({
  pluginName,
  selectedProject,
  selectedSession,
  showThinking,
  showRawParameters,
}: PluginTabContentProps) {
  const { t } = useTranslation();
  const containerRef = useRef<HTMLDivElement>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const { isDarkMode } = useTheme();
  const { plugins } = usePlugins();
  const { user } = useAuth();
  // The mounted plugin's host surface outlives re-renders, so its cached gateway reads must read
  // the current account through a ref instead of capturing it when the plugin was mounted.
  const authIdentityRef = useRef<string | null>(null);
  authIdentityRef.current = user ? String(user.id ?? user.username) : null;

  // Stable refs so effects don't need context values in their dep arrays
  const contextRef = useRef<PluginContext>(buildContext(isDarkMode, selectedProject, selectedSession));
  const contextCallbacksRef = useRef<Set<(ctx: PluginContext) => void>>(new Set());

  const moduleRef = useRef<any>(null);
  const navigate = useNavigate();

  /**
   * A mounted read-only session viewer, published by a plugin through `mountSessionOutput`.
   * It is rendered here, as a portal from this host tree, so the viewer keeps the app's React
   * context — router, theme, socket provider — instead of starting a second root that would have
   * none of it.
   */
  const [sessionOutput, setSessionOutput] = useState<{
    container: HTMLElement;
    sessionId: string;
    /** Forwarded verbatim to the viewer; absent keeps the viewer's own no-poll default. */
    pollIntervalMs?: number;
    key: number;
  } | null>(null);
  const sessionOutputKeyRef = useRef(0);
  /**
   * Mounted read-only conversation views, published through `mountConversationOutput`. Each lives
   * in its own plugin container, so Worker panels for different runs can show a transcript at the
   * same time. Like the session viewer they are portalled from this host tree, so they keep the
   * app's context; the plugin owns the container's styling, so its element is the scroll target.
   */
  const [conversationOutputs, setConversationOutputs] = useState<MountedConversationOutput[]>([]);
  const conversationOutputKeyRef = useRef(0);

  const openSession = useCallback((sessionId: string) => {
    const target = typeof sessionId === 'string' ? sessionId.trim() : '';
    if (!target) return;
    navigate(`/session/${encodeURIComponent(target)}`);
    // The caller is a plugin panel, so the workspace is still showing that panel's tab. Ask it to
    // reveal the conversation, which is what "opens the session" means to the user.
    window.dispatchEvent(new CustomEvent(OPEN_CHAT_TAB_EVENT));
  }, [navigate]);

  const plugin = plugins.find(p => p.name === pluginName);
  const projectActions = usePluginProjectActions();
  const projectActionsRef = useRef(projectActions);
  projectActionsRef.current = projectActions;
  const sessionActions = usePluginSessionActions();
  const sessionActionsRef = useRef(sessionActions);
  sessionActionsRef.current = sessionActions;

  // Keep contextRef current and notify the mounted plugin on every context change
  useEffect(() => {
    const ctx = buildContext(isDarkMode, selectedProject, selectedSession);
    contextRef.current = ctx;

    for (const cb of contextCallbacksRef.current) {
      try { cb(ctx); } catch { /* plugin error — ignore */ }
    }
  }, [isDarkMode, selectedProject, selectedSession]);

  useEffect(() => {
    // Drop any previous plugin's error before this load attempt starts, so a
    // stale overlay never covers a different (or successfully loaded) plugin.
    setLoadError(null);
    if (!containerRef.current || !plugin?.enabled) return;

    // Scoped per effect run so StrictMode remounts get a fresh live flag while stale
    // plugin runs and their controller callbacks become no-ops on cleanup.
    let active = true;
    const container = containerRef.current;
    const entryFile = plugin?.entry ?? 'index.js';
    const contextCallbacks = contextCallbacksRef.current;

    (async () => {
      try {
        // Fetch the plugin JS with auth headers (Cloudflare Worker requires auth on all routes).
        // Then import it via a Blob URL so the browser never makes an unauthenticated request.
        const res = await api.plugins.asset(pluginName, entryFile);
        if (!res.ok) throw new Error(`Failed to fetch plugin (HTTP ${res.status})`);
        const jsText = await res.text();
        const blob = new Blob([jsText], { type: 'application/javascript' });
        const blobUrl = URL.createObjectURL(blob);
        // @vite-ignore
        const mod = await import(/* @vite-ignore */ blobUrl).finally(() => URL.revokeObjectURL(blobUrl));
        if (!active || !containerRef.current) return;

        moduleRef.current = mod;

        const runProjectAction = async (projectPath: string, action: 'archive' | 'delete') => {
          const run = projectActionsRef.current;
          return run ? run(projectPath, action) : { ok: false as const, error: 'Project actions are not available here' };
        };

        const runSessionAction = async (sessionId: string, action: 'archive' | 'delete') => {
          const run = sessionActionsRef.current;
          return run ? run(sessionId, action) : { ok: false as const, error: 'Session actions are not available here' };
        };

        // The host surface handed to the plugin module, distinct from the
        // app's own `api` client that backs `rpc` below.
        const pluginHostApi = {
          get context(): PluginContext { return contextRef.current; },

          onContextChange(cb: (ctx: PluginContext) => void): () => void {
            contextCallbacks.add(cb);
            return () => contextCallbacks.delete(cb);
          },

          async rpc(method: string, path: string, body?: unknown): Promise<unknown> {
            const res = await api.plugins.rpc(pluginName, method, path, body);
            if (!res.ok) {
              const detail = await res.json().catch(() => null) as { error?: string | { message?: string } } | null;
              const message = typeof detail?.error === 'string' ? detail.error : detail?.error?.message;
              throw new Error(message || `RPC error ${res.status}`);
            }
            return res.json();
          },

          // Read-only provider model catalog for plugins whose forms let users
          // pick a model. This is an allowlisted host capability rather than a
          // generic passthrough, so a plugin cannot reach arbitrary endpoints.
          async models(provider: 'codex' | 'dsh'): Promise<unknown> {
            if (provider !== 'codex' && provider !== 'dsh') {
              throw new Error(`Unsupported provider: ${String(provider)}`);
            }
            // The DSH provider is no longer registered, so the host serves no
            // catalog for it; a plugin form reports this instead of a fake list.
            if (provider === 'dsh') {
              throw new Error('The DSH provider has been removed.');
            }
            const res = await api.providers.models(provider);
            if (!res.ok) {
              throw new Error(`Failed to load ${provider} models (HTTP ${res.status})`);
            }
            const body = await res.json() as {
              success?: boolean;
              data?: { provider?: string; models?: unknown };
            };
            if (!body.success || !body.data?.models) {
              throw new Error(`Failed to load ${provider} models`);
            }
            return body.data.models;
          },

          // Read-only Codex inference-service directory for plugins whose forms let
          // users pin a service. Both methods are allowlisted host capabilities; the
          // plugin still persists its own config and never changes the global default.
          async codexModelProviders(): Promise<unknown> {
            const res = await api.providers.codexModelProviders();
            if (!res.ok) {
              throw new Error(`Failed to load Codex model providers (HTTP ${res.status})`);
            }
            const body = await res.json() as { success?: boolean; data?: unknown };
            if (!body.success || !body.data) {
              throw new Error('Failed to load Codex model providers');
            }
            return body.data;
          },

          // Read-only session output for a resident task's detail. The plugin decides where the
          // transcript sits inside its own panel, but never imports host chat components or opens
          // its own socket; disposal is always the plugin's responsibility.
          mountSessionOutput(
            container: HTMLElement,
            options: { sessionId: string; pollIntervalMs?: number },
          ): () => void {
            if (!(container instanceof HTMLElement)) {
              throw new Error('mountSessionOutput requires a DOM container');
            }
            const sessionId = typeof options?.sessionId === 'string' ? options.sessionId.trim() : '';
            if (!sessionId) {
              throw new Error('mountSessionOutput requires a sessionId');
            }
            // Validated once here, at the host boundary: plugins pass a refresh cadence only when
            // they need live output, and an omitted value keeps every older plugin unpolled.
            const pollIntervalMs = options?.pollIntervalMs;
            if (
              pollIntervalMs !== undefined
              && (typeof pollIntervalMs !== 'number' || !Number.isFinite(pollIntervalMs) || pollIntervalMs <= 0)
            ) {
              throw new Error('mountSessionOutput requires a positive finite pollIntervalMs');
            }
            const key = ++sessionOutputKeyRef.current;
            setSessionOutput({ container, sessionId, pollIntervalMs, key });
            return () => {
              if (!active) return;
              setSessionOutput(current => (current?.key === key ? null : current));
            };
          },

          // Read-only conversation a plugin parsed from its own run's event log. The host renders
          // it with the real transcript components instead of letting the plugin ship a renderer;
          // `update` replaces the rows in place, and only the disposer of the current mount can
          // clear it, so a stale plugin controller can never remove a newer view.
          mountConversationOutput(
            container: HTMLElement,
            options: { provider: string; messages: WorkerConversationMessage[] },
          ): { update(messages: WorkerConversationMessage[]): void; dispose(): void } {
            if (!(container instanceof HTMLElement)) {
              throw new Error('mountConversationOutput requires a DOM container');
            }
            const provider = typeof options?.provider === 'string' ? options.provider.trim() : '';
            if (!provider) {
              throw new Error('mountConversationOutput requires a provider');
            }
            const messages = readConversationMessages(options?.messages);
            const key = ++conversationOutputKeyRef.current;
            setConversationOutputs(current => [
              // One view per container: a re-mount replaces that container's previous view, while
              // every other container keeps its own portal.
              ...current.filter(item => item.container !== container),
              { container, provider, messages, key },
            ]);
            return {
              update(nextMessages: WorkerConversationMessage[]): void {
                const next = readConversationMessages(nextMessages);
                if (!active) return;
                setConversationOutputs(current => (
                  current.some(item => item.key === key)
                    ? current.map(item => (item.key === key ? { ...item, messages: next } : item))
                    : current
                ));
              },
              dispose(): void {
                if (!active) return;
                setConversationOutputs(current => current.filter(item => item.key !== key));
              },
            };
          },

          /** Opens the writable session in the app; resident details link to it for input. */
          openSession,

          async codexModelProviderModels(modelProvider: string, source?: "gateway"): Promise<unknown> {
            if (typeof modelProvider !== 'string' || !modelProvider.trim()) {
              throw new Error('A model provider id is required');
            }
            const read = async () => {
              const res = await api.providers.codexModelProviderModels(modelProvider, source);
              if (!res.ok) {
                throw new Error(`Failed to load models for "${modelProvider}" (HTTP ${res.status})`);
              }
              const body = await res.json() as { success?: boolean; data?: unknown };
              if (!body.success || !body.data) {
                throw new Error(`Failed to load models for "${modelProvider}"`);
              }
              return body.data;
            };
            const cacheKey = magpieGatewayCacheKey(
              pluginName,
              authIdentityRef.current,
              modelProvider,
              source,
            );
            return cacheKey
              ? readMagpieGatewayCatalog(cacheKey, read)
              : read();
          },

          // Archive (hide, keep sessions) or delete (also sessions and transcripts) a project by its path, as the
          // sidebar does. Plugins feature-detect these; hosts without them simply lack the functions.
          archiveProject: (projectPath: string) => runProjectAction(projectPath, 'archive'),
          deleteProject: (projectPath: string) => runProjectAction(projectPath, 'delete'),
          // Archive or delete a single session (e.g. one that shares its project with others).
          archiveSession: (sessionId: string) => runSessionAction(sessionId, 'archive'),
          deleteSession: (sessionId: string) => runSessionAction(sessionId, 'delete'),
        };

        await mod.mount?.(container, pluginHostApi);
        if (!active) {
          try { mod.unmount?.(container); } catch { /* ignore */ }
          moduleRef.current = null;
          return;
        }
      } catch (err) {
        if (!active) return;
        console.error(`[Plugin:${pluginName}] Failed to load:`, err);
        setLoadError(String(err));
      }
    })();

    return () => {
      active = false;
      try { moduleRef.current?.unmount?.(container); } catch { /* ignore */ }
      contextCallbacks.clear();
      moduleRef.current = null;
      setSessionOutput(null);
      setConversationOutputs([]);
    };
  }, [pluginName, plugin?.entry, plugin?.enabled, openSession]); // re-mount when plugin or enabled state changes

  return (
    <div className="relative h-full w-full overflow-auto">
      <div ref={containerRef} className="h-full w-full overflow-auto" />
      {/* Portals keep the viewer inside this tree, so it shares the app's context. */}
      {sessionOutput && createPortal(
        // Keyed by session: switching the mounted session remounts the viewer, so no
        // pending-permission or replay watermark from the previous session survives it.
        <SessionOutput
          key={sessionOutput.sessionId}
          sessionId={sessionOutput.sessionId}
          pollIntervalMs={sessionOutput.pollIntervalMs}
          onOpenSession={openSession}
        />,
        sessionOutput.container,
      )}
      {conversationOutputs.map(output => createPortal(
        // Keyed by mount, not by provider: a re-mount always starts a fresh transcript with the
        // newest row in view, and an older controller's updates land on a view it no longer owns.
        <ConversationOutput
          key={output.key}
          provider={output.provider}
          messages={output.messages}
          scrollContainer={output.container}
          showThinking={showThinking}
          showRawParameters={showRawParameters}
        />,
        output.container,
        output.key,
      ))}
      {loadError && (
        <div className="absolute inset-0 p-4 text-[13px] text-red-600">
          {t('common:misc.pluginLoadFailed', { error: loadError })}
        </div>
      )}
    </div>
  );
}
