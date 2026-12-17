import { useEffect, useRef } from 'react';
import type { Dispatch, MutableRefObject, SetStateAction } from 'react';

import type { CodexSessionState, ServerEvent,MarkSessionIdle,MarkSessionProcessing,PendingPermissionRequest,ProjectSession,LLMProvider,NormalizedMessage,GetSessionActivity,MarkSessionBackground,SideQuestionEvent,SteerOutcome } from '@/shared/types';
import { showCompletionTitleIndicator } from '@/modules/chat/utils/pageTitleNotification';
import { playSessionNotification } from '@/shared/spokenSessionNames';
import type { SessionStore } from '@/modules/chat/hooks/useSessionStore';
import { normalizedToChatMessages } from '@/modules/chat/hooks/useChatMessages';
import { sideQuestionStore } from '@/modules/chat/hooks/useSideQuestions';
import { collectRunningBackgroundTasks, listRunningBackgroundLaunches, readBackgroundTaskId, readBackgroundTaskStatus } from '@/modules/chat/utils/backgroundTasks';
import {
  adoptQueuedChatMessage,
  forgetChatSendSnapshotsForSession,
  forgetPendingChatSend,
  hydrateChatDrafts,
  rejectCleaningChatSend,
  rejectPendingChatSend,
  removeStartedQueuedMessage,
} from '@/shared/chatDrafts';

const isActionablePermissionRequest = (request: { toolName?: unknown } | null | undefined): boolean => {
  return request?.toolName !== 'ExitPlanMode' && request?.toolName !== 'exit_plan_mode';
};

const hasActionablePermissionRequests = (requests: Array<{ toolName?: unknown }> | null | undefined): boolean => {
  return Array.isArray(requests) && requests.some((request) => isActionablePermissionRequest(request));
};

// Global socket broadcasts and lifecycle frames are not transcript rows.
const TRANSCRIPT_MESSAGE_KINDS = new Set([
  'text', 'thinking', 'tool_use', 'tool_result', 'error', 'task_status', 'task_notification',
]);

type UseChatRealtimeHandlersArgs = {
  isActive: boolean;
  subscribe: (listener: (event: ServerEvent) => void) => () => void;
  provider: LLMProvider;
  selectedSession: ProjectSession | null;
  currentSessionId: string | null;
  setTokenBudget: (budget: Record<string, unknown> | null) => void;
  pendingPermissionRequests: PendingPermissionRequest[];
  setPendingPermissionRequests: Dispatch<SetStateAction<PendingPermissionRequest[]>>;
  streamTimerRef: MutableRefObject<number | null>;
  accumulatedStreamRef: MutableRefObject<string>;
  /**
   * Highest live `seq` observed per session. Essential for reconnect catch-up:
   * `chat.subscribe` sends this value as `lastSeq` so the server replays only
   * the events this client actually missed. Written here on every sequenced
   * frame; read wherever a `chat.subscribe` is sent (session open, reconnect).
   */
  lastSeqRef: MutableRefObject<Map<string, number>>;
  executionIdsRef: MutableRefObject<Map<string, string>>;
  /** When each session's `chat.subscribe` was last sent; guards stale idle acks. */
  statusCheckSentAtRef: MutableRefObject<Map<string, number>>;
  /**
   * Sessions whose reconnect subscribe is awaiting its ack. Only these idle
   * acks may settle a run that ended during the socket gap; an ordinary or
   * stale initial ack must not finalize a stream that is actually running.
   */
  reconnectRecoverySessionsRef?: MutableRefObject<Set<string>>;
  onSessionProcessing?: MarkSessionProcessing;
  onSessionIdle?: MarkSessionIdle;
  /** Reports the tasks a session still runs once its turn ends, so it reads as background work rather than idle. */
  onSessionBackground?: MarkSessionBackground;
  getSessionActivity?: GetSessionActivity;
  onWebSocketReconnect?: () => void;
  requestLatestMessages: (sessionId: string, allowNetwork?: boolean) => Promise<void>;
  sessionStore: SessionStore;
  /**
   * Reports what became of a message sent into a running turn, so the
   * composer can settle its card: the server's acceptance or refusal, and —
   * for every live user message, steered or not — `delivered` with its id.
   */
  onSteerOutcome?: (sessionId: string, messageId: string, outcome: SteerOutcome) => void;
};

/* ------------------------------------------------------------------ */
/*  Hook                                                              */
/* ------------------------------------------------------------------ */

/**
 * Routes server events into the session store and processing-state map.
 *
 * This is intentionally a thin reducer over the unified `kind`-based
 * protocol: every frame is keyed by the stable app session id, so there is
 * no session-id handoff, no provider branching, and no navigation here.
 * Sidebar events (`session_upserted`, `loading_progress`) are handled by
 * `useProjectsState`, not in this hook.
 */
export function useChatRealtimeHandlers({
  isActive,
  subscribe,
  provider,
  selectedSession,
  currentSessionId,
  setTokenBudget,
  pendingPermissionRequests,
  setPendingPermissionRequests,
  streamTimerRef,
  accumulatedStreamRef,
  lastSeqRef,
  executionIdsRef,
  statusCheckSentAtRef,
  reconnectRecoverySessionsRef,
  onSessionProcessing,
  onSessionIdle,
  onSessionBackground,
  getSessionActivity,
  onWebSocketReconnect,
  requestLatestMessages,
  sessionStore,
  onSteerOutcome,
}: UseChatRealtimeHandlersArgs) {
  // Session switches can send `chat.subscribe` before this effect has a chance
  // to rebind the websocket listener. Read the visible session id from a ref
  // so a fast `chat_subscribed` ack is matched against the current view, not
  // the previous render's closed-over selection.
  const activeViewSessionIdRef = useRef<string | null>(selectedSession?.id || currentSessionId || null);
  activeViewSessionIdRef.current = selectedSession?.id || currentSessionId || null;
  const isActiveRef = useRef(isActive);
  isActiveRef.current = isActive;
  /**
   * Accumulated `stream_delta` text per session, plus that session's pending flush.
   *
   * A broadcast carries every running session's deltas to this one socket, and the provider
   * sends bare text with no row identity. A single shared buffer therefore spliced one session's
   * words into whichever transcript the timer happened to flush, which is exactly what a
   * background run does to the conversation the user is reading. Each session owns its own text
   * and timer, so a background run can neither leak into the viewed session nor lose its own
   * output: its buffer is flushed to its own slot, ready when the user switches to it.
   */
  const streamTextBySessionRef = useRef(new Map<string, string>());
  const streamTimersBySessionRef = useRef(new Map<string, number>());
  // Fallback when no session-state owner shares its reconnect evidence.
  const localReconnectRecoverySessionsRef = useRef(new Set<string>());
  const recoverySessionsRef = reconnectRecoverySessionsRef ?? localReconnectRecoverySessionsRef;

  // Keep the latest pending-permission snapshot available to the websocket
  // listener so back-to-back permission events can dedupe and re-arm the
  // notification sound before React finishes a rerender.
  const pendingPermissionRequestsRef = useRef(pendingPermissionRequests);

  useEffect(() => {
    pendingPermissionRequestsRef.current = pendingPermissionRequests;
  }, [pendingPermissionRequests]);

  useEffect(() => {
    // What a session that has finished responding is left with: the tasks it
    // launched that are still running, or nothing, which marks it idle. The
    // store's records are what the transcript's cards fold their live status
    // from, so this reads the same answer they draw.
    /**
     * Flushes and finalizes one session's buffered stream text, leaving every other session's
     * buffer untouched. Called by `stream_end` and by the terminal `complete`.
     */
    const finalizeSessionStream = (sid: string | null) => {
      if (!sid) return;
      const buffers = streamTextBySessionRef.current;
      const timers = streamTimersBySessionRef.current;
      const timer = timers.get(sid);
      if (timer !== undefined) {
        clearTimeout(timer);
        timers.delete(sid);
      }
      const accumulated = buffers.get(sid) ?? '';
      if (accumulated) {
        sessionStore.updateStreaming(sid, accumulated, provider);
        sessionStore.finalizeStreaming(sid);
      }
      buffers.delete(sid);
      if (sid === activeViewSessionIdRef.current) {
        accumulatedStreamRef.current = '';
      }
    };

    const reportRemainingBackgroundWork = (sid: string) => {
      onSessionBackground?.(sid, collectRunningBackgroundTasks(normalizedToChatMessages(sessionStore.getMessages(sid))));
    };

    const handleEvent = (msg: ServerEvent) => {
      if (!msg.kind) {
        return;
      }

      // Owned by the settings quota subscription; it has no transcript ID or
      // session and must not inherit the currently viewed conversation.
      if (msg.kind === 'codex_rate_limits_updated') return;

      const activeViewSessionId = activeViewSessionIdRef.current;
      const sid = (typeof msg.sessionId === 'string' && msg.sessionId) || activeViewSessionId;
      // The notification sound may name only the event's own session: the
      // fallback to the viewed session above would name the wrong one.
      const soundSessionId = (typeof msg.sessionId === 'string' && msg.sessionId) || undefined;

      if (sid && typeof msg.executionId === 'string' && executionIdsRef.current.get(sid) !== msg.executionId) {
        executionIdsRef.current.set(sid, msg.executionId);
        lastSeqRef.current.set(sid, 0);
      }
      const nativeState = msg.codexState as CodexSessionState | undefined;
      // Set only when this frame carried an app-server snapshot; an idle ack
      // must not finalize a stream the native state still reports as running.
      let nativeBusy: boolean | null = null;
      const reportNativeState = () => {
        if (!sid || !nativeState || nativeState.runtime !== 'app-server') return false;
        const busy = nativeState.goal?.status === 'active' || ['running', 'starting', 'stopping', 'stopFailed'].includes(nativeState.phase);
        nativeBusy = busy;
        if (busy) onSessionProcessing?.(sid, { statusText: nativeState.phase === 'stopping' ? 'Stopping…' : nativeState.phase === 'stopFailed' ? 'Stop not confirmed' : null, canInterrupt: true });
        else onSessionIdle?.(sid);
        return true;
      };

      // Record replay progress for every sequenced live event, and reject a frame this consumer
      // already applied. A `chat.subscribe` replay overlaps the live broadcast (and every viewer
      // of the run receives the same frames), so without this check a replayed `stream_delta`
      // appends its text a second time and the output the user is already reading grows a
      // duplicate tail. The watermark is per session and per execution, which the reset above
      // establishes, so a new execution never inherits the previous one's position.
      let alreadyConsumed = false;
      if (sid && typeof msg.seq === 'number') {
        const known = lastSeqRef.current.get(sid) ?? 0;
        alreadyConsumed = msg.seq <= known;
        if (msg.seq > known) {
          lastSeqRef.current.set(sid, msg.seq);
        }
      }

      // A duplicate is dropped before it can touch any transcript or processing state. Frames
      // without a `seq` (acks, lifecycle events) are unaffected: they are not replayed.
      if (alreadyConsumed) {
        return;
      }

      // A server-owned queue receipt belongs to the session that sent it, never
      // to whichever conversation is currently visible. It means the backend
      // already persisted the turn, so adopt its ticket locally and let the
      // draft hydrate supply the authoritative queue and delivery receipt.
      if (msg.kind === 'chat_queued') {
        const queuedSessionId = typeof msg.sessionId === 'string' ? msg.sessionId : '';
        const clientMessageId = typeof msg.clientMessageId === 'string' ? msg.clientMessageId : '';
        const queuedRecord = msg.queuedMessage && typeof msg.queuedMessage === 'object'
          ? msg.queuedMessage as Record<string, unknown>
          : null;
        const messageId = typeof msg.messageId === 'string'
          ? msg.messageId
          : typeof queuedRecord?.id === 'string'
            ? queuedRecord.id
            : '';
        if (!queuedSessionId || !clientMessageId || !messageId) return;
        sessionStore.removeOptimisticUserEcho(queuedSessionId, clientMessageId);
        adoptQueuedChatMessage({
          scope: queuedSessionId,
          clientMessageId,
          messageId,
          queuedMessage: {
            content: queuedRecord?.content,
            options: queuedRecord?.options,
            attachments: Array.isArray(queuedRecord?.attachments) ? queuedRecord.attachments : undefined,
          },
        });
        void hydrateChatDrafts();
        return;
      }

      // The dispatched turn now owns the message, so both the pending receipt
      // and its queue card must retire before the user row is appended.
      if (
        msg.kind === 'text'
        && msg.role === 'user'
        && typeof msg.clientMessageId === 'string'
        && msg.clientMessageId
      ) {
        forgetPendingChatSend(msg.clientMessageId);
        if (sid && removeStartedQueuedMessage(sid, {
          id: typeof msg.id === 'string' ? msg.id : undefined,
          clientMessageId: msg.clientMessageId,
        })) {
          void hydrateChatDrafts();
        }
      }

      if (msg.kind === 'control_result') { reportNativeState(); return; }
      if (msg.kind === 'status' && msg.text === 'codex_control') { reportNativeState(); return; }

      switch (msg.kind) {
        case 'websocket_reconnected':
          onWebSocketReconnect?.();
          return;

        case 'history_truncated': {
          // An already-sent message was replaced. Every client watching this
          // session drops the superseded turns before the replacement streams
          // in, so a second tab does not end up showing the question twice.
          if (sid && typeof msg.anchorId === 'string') {
            sessionStore.truncateAt(sid, msg.anchorId);
          }
          return;
        }

        case 'chat_subscribed': {
          // Ack for chat.subscribe: authoritative processing state plus any
          // pending tool-permission prompts for the run.
          if (!sid) return;

          if (reportNativeState()) {
            // Native snapshots include goal gaps and stopping states beyond the current run.
          } else if (msg.isProcessing) {
            onSessionProcessing?.(sid);
          } else {
            // Idle ack: ignore it if a newer request started after the
            // subscribe was sent — the ack describes the older state.
            onSessionIdle?.(sid, {
              ifStartedBefore: statusCheckSentAtRef.current.get(sid),
            });
          }

          const isViewedSession = sid === activeViewSessionId;
          const idleAck = nativeBusy === null ? !msg.isProcessing : !nativeBusy;
          const recovering = recoverySessionsRef.current.delete(sid);
          if (idleAck && recovering) {
            // A run that ended while this socket was gone has no `complete`
            // frame to settle its buffered text. Only a reconnect ack proves
            // that, so an ordinary or stale ack cannot finalize a new stream.
            // The persisted tail closes the gap; a background read stays
            // deferred so a hidden session never forces an eager HTTP fetch.
            finalizeSessionStream(sid);
            void requestLatestMessages(sid, isViewedSession && isActiveRef.current);
          }
          if (isViewedSession && Array.isArray(msg.pendingPermissions)) {
            const nextPendingPermissionRequests = msg.pendingPermissions as PendingPermissionRequest[];
            const hadActionablePermissionRequests = hasActionablePermissionRequests(pendingPermissionRequestsRef.current);
            const hasPendingActionablePermissionRequests = hasActionablePermissionRequests(nextPendingPermissionRequests);

            pendingPermissionRequestsRef.current = nextPendingPermissionRequests;
            setPendingPermissionRequests(nextPendingPermissionRequests);

            if (hasPendingActionablePermissionRequests && !hadActionablePermissionRequests) {
              void playSessionNotification({ event: 'attention', sessionId: soundSessionId });
            }
          }
          return;
        }

        case 'chat_steer_accepted': {
          // Only the tab that sent the message gets this; it is not a
          // transcript row.
          if (sid && typeof msg.messageId === 'string') {
            onSteerOutcome?.(sid, msg.messageId, 'accepted');
          }
          return;
        }

        case 'protocol_error': {
          // A message sent into a turn that had already ended. The run is not
          // failing — it finished — so nothing is shown or idled here; the
          // composer sends the message as the next turn instead.
          if (sid && msg.code === 'STEER_UNAVAILABLE' && typeof msg.messageId === 'string') {
            onSteerOutcome?.(sid, msg.messageId, 'refused');
            return;
          }
          if (sid && msg.code === 'RESIDENT_HISTORY_CLEANING' && typeof msg.messageId === 'string') {
            // Cleaning must restore the steered text without queueing it as a
            // replacement turn, unlike an ordinary STEER_UNAVAILABLE.
            onSteerOutcome?.(sid, msg.messageId, 'rejected');
          }
          console.error('[Chat] Protocol error:', msg.code, msg.error);
          const protocolCode = String(msg.code ?? '');
          const refusedClientMessageId = typeof msg.clientMessageId === 'string' ? msg.clientMessageId : '';
          // Idempotent duplicate: the server already accepted this send. Never
          // restore or resend it; the accepted user row/echo stays in place and
          // the receipt/native state clears the tracking.
          if (protocolCode === 'MESSAGE_ALREADY_SENT') {
            if (refusedClientMessageId) forgetPendingChatSend(refusedClientMessageId);
            reportNativeState();
            return;
          }
          // A refused `chat.send` never started a turn: remove its optimistic
          // echo and hand the prompt and files back to the composer that sent
          // it. The running-turn decision is made below from native state.
          const refusedSend = refusedClientMessageId ? rejectPendingChatSend(refusedClientMessageId) : null;
          if (refusedClientMessageId) {
            const refusedSessionId = refusedSend?.sessionId || sid;
            if (refusedSessionId) {
              if (!refusedSend && protocolCode === 'RESIDENT_HISTORY_CLEANING') {
                // Sends outside the Worker queue path keep their full snapshot
                // so cleaning restores todos/options as well as text and files.
                rejectCleaningChatSend(refusedClientMessageId);
              } else if (!refusedSend) {
                forgetPendingChatSend(refusedClientMessageId);
              }
              sessionStore.removeOptimisticUserEcho(refusedSessionId, refusedClientMessageId);
            }
          }
          if (sid) forgetChatSendSnapshotsForSession(sid);
          // The ✕ on a task whose end never reached this client (its process
          // went away, say): settle its card and chip instead of reporting a
          // failure the user can do nothing about.
          if (sid && msg.code === 'NO_SUCH_TASK' && typeof msg.taskId === 'string') {
            const rows = normalizedToChatMessages(sessionStore.getMessages(sid))
              .filter((message) => readBackgroundTaskId(message) === msg.taskId);
            // A resumed agent can name the task on more than one running row.
            const launches = listRunningBackgroundLaunches(rows);
            for (const launch of launches) {
              handleEvent({
                kind: 'task_status',
                event: 'updated',
                id: `task_gone_${launch.toolId}`,
                sessionId: sid,
                provider,
                timestamp: new Date().toISOString(),
                taskId: msg.taskId,
                toolUseId: launch.toolId,
                status: 'stopped',
              });
            }
            if (launches.length > 0) {
              return;
            }
            // Its end arrived before the refusal: the card has settled already.
            if (rows.some((message) => {
              const status = readBackgroundTaskStatus(message);
              return status !== undefined && status !== 'running';
            })) {
              return;
            }
          }
          if (sid) {
            // Surface the failure in the conversation. A native snapshot is
            // authoritative; otherwise only the queue-full/content fallbacks
            // may describe a genuinely running main turn and keep it busy.
            // Every other refusal ends this send's optimistic processing, as
            // before. A refused stop request is not about the run: the task
            // had already settled or could not be stopped, and idling here
            // would drop a response in flight on that session.
            const fallbackBusy = protocolCode === 'QUEUE_LIMIT_REACHED' || protocolCode === 'CONTENT_REQUIRED';
            if (
              !reportNativeState()
              && !fallbackBusy
              && !['NO_SUCH_TASK', 'TASK_ID_REQUIRED', 'TASK_STOP_FAILED', 'RUN_IN_PROGRESS', 'NO_ACTIVE_RUN'].includes(protocolCode)
            ) {
              onSessionIdle?.(sid);
            }
            sessionStore.appendRealtime(sid, {
              id: `protocol_error_${Date.now()}`,
              sessionId: sid,
              timestamp: new Date().toISOString(),
              provider,
              kind: 'error',
              content: String(msg.error || 'Request failed'),
            } as NormalizedMessage);
          }
          return;
        }

        case 'side_question': {
          // A side question never touches the session's transcript: it goes
          // to the side-question store, for whichever session it names, and
          // never falls through to the message-kind handling below.
          sideQuestionStore.applyEvent(msg as unknown as SideQuestionEvent);
          return;
        }

        // Sidebar/global events — owned by useProjectsState.
        case 'session_upserted':
        case 'loading_progress':
        // Owned by useScheduledMessages, which reads the composer banner's
        // list again. Not a transcript row.
        case 'scheduled_messages_changed':
          return;

        default:
          break;
      }

      /* -------------------------------------------------------------- */
      /*  Provider NormalizedMessage handling                            */
      /* -------------------------------------------------------------- */

      // --- Streaming: buffer for performance, per owning session ---
      if (msg.kind === 'stream_delta') {
        const text = (msg.content as string) || '';
        if (!text || !sid) return;
        const buffers = streamTextBySessionRef.current;
        const timers = streamTimersBySessionRef.current;
        buffers.set(sid, (buffers.get(sid) ?? '') + text);
        // The passed ref still tracks the viewed session's text, which is what a session switch
        // clears; it is a mirror of that one buffer, not the accumulation itself.
        if (sid === activeViewSessionId) {
          accumulatedStreamRef.current = buffers.get(sid) ?? '';
        }
        if (!timers.has(sid)) {
          timers.set(sid, window.setTimeout(() => {
            timers.delete(sid);
            const accumulated = buffers.get(sid);
            if (accumulated) {
              sessionStore.updateStreaming(sid, accumulated, provider);
            }
          }, 100));
        }
        // Only the accumulated text is authoritative. Writing the raw per-frame deltas here as
        // well would leave a background session holding both fragments and the full text, and the
        // fragments differ from the summary row, so the merge cannot collapse them.
        return;
      }

      if (msg.kind === 'stream_end') {
        finalizeSessionStream(sid);
        return;
      }

      // --- All other messages: route to store ---
      const shouldPersist = TRANSCRIPT_MESSAGE_KINDS.has(msg.kind);

      if (sid && shouldPersist) {
        sessionStore.appendRealtime(sid, msg as unknown as NormalizedMessage);
      }

      // A user message on the live stream is a steered message the agent just
      // read (the turn's own prompt is never echoed); the composer drops its
      // card if it is one of its own.
      if (sid && msg.kind === 'text' && msg.role === 'user' && typeof msg.id === 'string') {
        onSteerOutcome?.(sid, msg.id, 'delivered');
      }

      // --- UI side effects for specific kinds ---
      switch (msg.kind) {
        case 'complete': {
          // Flush and finalize this session's remaining streaming state; other sessions keep
          // their own buffers.
          finalizeSessionStream(sid);
          if (sid) forgetChatSendSnapshotsForSession(sid);

          // `complete` is the unified terminal event — every provider run ends
          // with exactly one, regardless of success, failure, or abort. The
          // indicator derives from the processing map, so the entry changes
          // immediately and atomically: a turn that ended with tasks still
          // running leaves the session as background work — the CLI is held
          // open for them — and any other leaves it idle. An abort releases
          // the CLI and takes that work down with it.
          if (sid && (msg.goalActive || msg.stopping)) {
            onSessionProcessing?.(sid, { statusText: msg.stopping ? 'Stopping…' : null, canInterrupt: true });
          } else if (sid && !msg.aborted) {
            reportRemainingBackgroundWork(sid);
          } else {
            onSessionIdle?.(sid);
          }
          if (sid === activeViewSessionId) {
            pendingPermissionRequestsRef.current = [];
            setPendingPermissionRequests([]);
          }

          if (msg.aborted || msg.stopping || msg.goalActive) {
            // Abort was requested — the complete event confirms it. The
            // persisted tail can hold output the last live frame truncated,
            // so a foreground Codex Stop reads it like any other finished
            // turn. The indicator, input and notification branches stay
            // untouched, and peer providers keep their old behavior.
            if (msg.aborted && msg.provider === 'codex' && sid && sid === activeViewSessionId) {
              void requestLatestMessages(sid, isActiveRef.current);
            }
            break;
          }

          // Celebrate only successful runs (failed runs end with success: false).
          if (msg.success !== false) {
            showCompletionTitleIndicator();
            void playSessionNotification({ event: 'finished', sessionId: soundSessionId });
          }

          // The session id is stable for the whole conversation (allocated
          // before the first send), so the only follow-up is syncing the
          // viewed conversation with the now-persisted transcript.
          if (sid && sid === activeViewSessionId) {
            void requestLatestMessages(sid, isActiveRef.current);
          }

          break;
        }

        // 'error' is an informational message row, not a terminal event —
        // providers emit it for mid-run stderr output too. Run teardown is
        // always signalled by the unified 'complete' that follows.

        case 'permission_request': {
          if (!msg.requestId) break;
          if (isActionablePermissionRequest({ toolName: msg.toolName })) {
            void playSessionNotification({ event: 'attention', sessionId: soundSessionId });
          }

          if (sid === activeViewSessionId) {
            const previousPendingPermissionRequests = pendingPermissionRequestsRef.current;
            if (!previousPendingPermissionRequests.some((request) => request.requestId === msg.requestId)) {
              const nextPendingPermissionRequests = [...previousPendingPermissionRequests, {
                requestId: msg.requestId as string,
                toolName: (msg.toolName as string) || 'UnknownTool',
                input: msg.input,
                context: msg.context,
                sessionId: sid || null,
                receivedAt: new Date(),
              }];

              pendingPermissionRequestsRef.current = nextPendingPermissionRequests;
              setPendingPermissionRequests(nextPendingPermissionRequests);
            }
          }
          if (sid) {
            onSessionProcessing?.(sid);
          }
          break;
        }

        // `permission_resolved` arrives when any client answers the prompt: it
        // retracts a replayed `permission_request` after a mid-run refresh and
        // clears the prompt in other tabs watching the same run.
        case 'permission_resolved':
        case 'permission_cancelled': {
          if (msg.requestId && sid === activeViewSessionId) {
            const nextPendingPermissionRequests = pendingPermissionRequestsRef.current.filter(
              (request: PendingPermissionRequest) => request.requestId !== msg.requestId,
            );

            pendingPermissionRequestsRef.current = nextPendingPermissionRequests;
            setPendingPermissionRequests(nextPendingPermissionRequests);
          }
          break;
        }

        case 'status': {
          if (msg.text === 'token_budget' && msg.tokenBudget) {
            // The counter shows the viewed session's context; budgets from
            // other concurrently running sessions must not overwrite it.
            if (sid === activeViewSessionId) {
              setTokenBudget(msg.tokenBudget as Record<string, unknown>);
            }
          } else if (msg.text && sid) {
            onSessionProcessing?.(sid, {
              statusText: msg.text as string,
              canInterrupt: msg.canInterrupt !== false,
            });
          }
          break;
        }

        case 'task_status': {
          // A task's notification, or the patch that killed it, can leave a
          // session that was only doing background work with nothing left
          // to do. A turn in flight is left alone: its `complete` reports.
          if (
            sid
            && (msg.event === 'notification' || msg.event === 'updated')
            && getSessionActivity?.(sid)?.background
          ) {
            reportRemainingBackgroundWork(sid);
          }
          // The notification carries only a summary; the task's actual result
          // is folded onto its card by the history reader, so a card that
          // just settled live shows it only after a sync — the same sync a
          // turn's `complete` triggers. Without it the result waited for a
          // manual reload.
          if (sid && sid === activeViewSessionId && msg.event === 'notification') {
            void requestLatestMessages(sid, isActiveRef.current);
          }
          break;
        }

        // text, tool_use, tool_result, thinking, task_notification
        // → already routed to store above, no UI side effects needed
        default:
          break;
      }
    };

    return subscribe(handleEvent);
  }, [
    subscribe,
    provider,
    selectedSession,
    currentSessionId,
    setTokenBudget,
    pendingPermissionRequests,
    setPendingPermissionRequests,
    streamTimerRef,
    accumulatedStreamRef,
    lastSeqRef,
    executionIdsRef,
    statusCheckSentAtRef,
    recoverySessionsRef,
    onSessionProcessing,
    onSessionIdle,
    onSessionBackground,
    getSessionActivity,
    onWebSocketReconnect,
    requestLatestMessages,
    sessionStore,
    onSteerOutcome,
  ]);
}
