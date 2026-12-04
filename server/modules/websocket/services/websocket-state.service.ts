import type { RealtimeClientConnection } from '@/shared/types.js';

/**
 * Numeric readyState for an open WebSocket connection.
 *
 * We keep this in module state so services that broadcast updates do not need
 * to import `ws` directly just to compare open/closed state.
 */
export const WS_OPEN_STATE = 1;

/**
 * Pending bytes a chat socket may have before the gateway stops enqueueing
 * live or replayed events. Healthy sockets stay far below this; a stalled tab
 * catches up through `chat.subscribe` once it reconnects instead of growing the
 * server process with an unbounded WebSocket send buffer.
 */
export const MAX_CHAT_SOCKET_PENDING_BYTES = 1024 * 1024;

/** WebSocket "try again later" close code for a congested Codex subscriber. */
export const WS_CLOSE_TRY_AGAIN_LATER = 1013;

/**
 * Ordered, Codex-only backpressure guard.
 *
 * Once a Codex subscriber has at least {@link MAX_CHAT_SOCKET_PENDING_BYTES}
 * queued, close it gracefully instead of dropping individual frames. `ws`
 * enqueues the close frame after everything already accepted, so the client
 * sees a contiguous prefix and no later `seq` overtakes a skipped one. The
 * existing browser `onclose` reconnect then refreshes history and replays from
 * its real `lastSeq`. Returns true when the socket was asked to close.
 */
export function closeCongestedChatSocket(connection: RealtimeClientConnection): boolean {
  const closable = connection as RealtimeClientConnection & {
    close?: (code?: number, reason?: string) => void;
    bufferedAmount?: unknown;
  };
  if (typeof closable.close !== 'function'
    || typeof closable.bufferedAmount !== 'number'
    || !(closable.bufferedAmount >= MAX_CHAT_SOCKET_PENDING_BYTES)) {
    return false;
  }
  closable.close(WS_CLOSE_TRY_AGAIN_LATER, 'chat backlog');
  return true;
}

/**
 * Shared registry of active chat WebSocket connections.
 *
 * Project/session services publish realtime updates by iterating this set.
 */
export const connectedClients = new Set<RealtimeClientConnection>();

/**
 * Sends one or more already-serialized payloads to every connected chat
 * client, walking `connectedClients` exactly once regardless of how many
 * payloads are given (a batch of session-upsert deltas sends all of them to
 * a client before moving to the next, rather than re-walking the set per
 * payload).
 *
 * The single producer of fan-out broadcasts in this module: the session
 * upsert broadcaster, the `chat.side_question` socket handler and the side-questions
 * dismiss route all used to walk `connectedClients` themselves with the same
 * loop. Consumed through `@/modules/websocket/index.js` by
 * `session-upsert-broadcast.service.ts` and by the providers module's
 * `side-questions.service.ts` (as the default `notify` for `ask`/`dismiss`).
 */
export function broadcastToConnectedClients(payload: string | string[]): void {
  const payloads = Array.isArray(payload) ? payload : [payload];
  if (payloads.length === 0) {
    return;
  }

  connectedClients.forEach((client) => {
    if (client.readyState === WS_OPEN_STATE) {
      for (const item of payloads) {
        client.send(item);
      }
    }
  });
}
