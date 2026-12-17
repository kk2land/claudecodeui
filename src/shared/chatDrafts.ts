import { api } from '@/shared/api';
import { MAX_QUEUED_MESSAGES } from '@/shared/constants';
import type { ChatAttachment, PendingChatSend, QueuedDelivery, QueuedSendOptions, TodoDraftMeta } from '@/shared/types';

/**
 * Unsent composer text and queued messages, stored in `auth.db` rather than in
 * the browser.
 *
 * This is what lets a message half-typed on a laptop be finished on a phone —
 * the case the composer previously could not serve at all, because a draft only
 * existed on the machine it was typed on. As with the preference store, a
 * localStorage mirror restores the draft on the first paint and retains
 * unsaved edits across reloads until the server confirms their persistence.
 *
 * A scope is a session id, or `project:<projectId>` for a chat that has not
 * been sent yet and so has no session. Drafts used to be keyed by project
 * alone, which meant every session in a project shared one draft.
 */

/** A queued message as it is stored: text plus the send options it was composed under. */
type StoredQueuedMessage = {
  id?: string;
  content: string;
  options?: QueuedSendOptions;
  /** Legacy image-only descriptors retained for queued draft compatibility. */
  images?: unknown[];
  /**
   * JSON-safe descriptors returned by POST /api/assets/files. Unlike browser
   * File objects, they can follow a queued message across session switches.
   */
  attachments?: unknown[];
};

type DraftRecord = {
  text: string;
  /**
   * Todo ids and copied attachments saved alongside the draft. Absent when the
   * draft has no todo sources; a cleared draft drops the field entirely.
   */
  meta?: TodoDraftMeta;
  /** The pending queue in send order. Empty when nothing is queued. */
  queuedMessages: StoredQueuedMessage[];
  queuedDelivery?: QueuedDelivery;
};

/** Fired after any draft changes, from a local write or from a hydrate. */
export const CHAT_DRAFTS_CHANGED_EVENT = 'chat-drafts:changed';

const MIRROR_STORAGE_KEY = 'chat-drafts';

/**
 * Longer than the preference debounce: this fires on every keystroke, and a
 * draft is only ever read back on a reload or a device switch, so trading a
 * little latency for far fewer requests is the right side of the trade.
 */
const SERVER_WRITE_DEBOUNCE_MS = 1_000;
/** Bound automatic retry traffic during a prolonged outage. */
const SERVER_WRITE_RETRY_MAX_MS = 30_000;

const EMPTY_DRAFT: DraftRecord = { text: '', queuedMessages: [] };

/** Thrown when a write would exceed the per-chat queue cap; the caller keeps the message. */
export class QueueLimitError extends Error {
  constructor() {
    super(`At most ${MAX_QUEUED_MESSAGES} messages can be queued for one chat.`);
    this.name = 'QueueLimitError';
  }
}

/** An HTTP rejection of a draft write, carrying the server's code and scope. */
export class DraftSaveError extends Error {
  readonly scope: string;
  readonly status: number;
  readonly code?: string;

  constructor(scope: string, message: string, status: number, code?: string) {
    super(message);
    this.name = 'DraftSaveError';
    this.scope = scope;
    this.status = status;
    this.code = code;
  }
}

const listeners = new Set<() => void>();

let drafts = new Map<string, DraftRecord>();
// Sends awaiting a server receipt, keyed by the client message id the server
// echoes back. An acknowledgement turns one into the queue ticket it created;
// a refusal returns it to the composer instead of losing the prompt.
const pendingChatSends = new Map<string, PendingChatSend>();
// Full snapshots for sends that a history-cleaning check can refuse before any
// receipt arrives; cleared on echo, refusal, or the session's terminal event.
const cleaningSendSnapshots = new Map<string, PendingChatSend>();
// Refused sends are handed back to their own composer on its next draft
// notification, never to whichever session happens to be open.
const rejectedChatSends = new Map<string, PendingChatSend[]>();
const pendingScopes = new Set<string>();
// Browser files for acknowledged queue tickets, kept only for this page's
// lifetime so editing a hydrated card can resend the original attachments.
const queuedMessageFiles = new Map<string, Map<string, File[]>>();
// Queue tickets this page has seen per scope. An explicit queue PUT names the
// tickets its snapshot knew so the backend preserves later server entries.
const knownQueuedTickets = new Map<string, Set<string>>();
// Debounced text edits remain local until their own save completes.
const pendingTextScopes = new Set<string>();
// Only explicit queue mutations may send a queue snapshot to the server.
const pendingQueueScopes = new Set<string>();
// Todo sources follow the draft through its own debounced save.
const pendingMetaScopes = new Set<string>();
// Hydration must not replace queue changes newer than the snapshot it requested.
const queueRevisions = new Map<string, number>();
// Composer edits and completed text saves invalidate older hydration snapshots.
const textRevisions = new Map<string, number>();
// Todo sources are revised independently of text so neither save overwrites the other.
const metaRevisions = new Map<string, number>();
let serverWriteTimer: ReturnType<typeof setTimeout> | null = null;
// A transient failure retries even when the user has stopped typing.
let serverRetryTimer: ReturnType<typeof setTimeout> | null = null;
// Consecutive failures back off; a fully saved batch or sign-out resets the delay.
let serverRetryDelayMs = SERVER_WRITE_DEBOUNCE_MS;

const isRecord = (value: unknown): value is Record<string, unknown> => (
  Boolean(value) && typeof value === 'object' && !Array.isArray(value)
);

/** Keeps only the JSON-safe attachment fields a draft may carry across a mirror or the API. */
const normalizeChatAttachment = (value: unknown): ChatAttachment | null => {
  if (!isRecord(value)) return null;
  const attachment: ChatAttachment = {};
  if (typeof value.path === 'string' && value.path) attachment.path = value.path;
  if (typeof value.name === 'string' && value.name) attachment.name = value.name;
  if (typeof value.mimeType === 'string' && value.mimeType) attachment.mimeType = value.mimeType;
  if (typeof value.size === 'number' && Number.isFinite(value.size)) attachment.size = value.size;
  return Object.keys(attachment).length > 0 ? attachment : null;
};

/** Reads todo sources from a mirror or server payload, dropping malformed entries. */
const normalizeDraftMeta = (value: unknown): TodoDraftMeta | undefined => {
  if (!isRecord(value)) return undefined;
  const todoIds = Array.isArray(value.todoIds)
    ? value.todoIds.filter((id): id is string => typeof id === 'string' && id.length > 0)
    : [];
  const attachments = Array.isArray(value.attachments)
    ? value.attachments.map(normalizeChatAttachment).filter((item): item is ChatAttachment => item !== null)
    : [];
  return todoIds.length > 0 || attachments.length > 0 ? { todoIds, attachments } : undefined;
};

/**
 * A draft is empty only when it carries no text, no queue and no todo sources.
 * A todo with copied attachments can be a whole draft on its own.
 */
const isEmptyDraft = (draft: DraftRecord): boolean => (
  draft.text === '' && !draft.meta && draft.queuedMessages.length === 0
);

const sameDraftMeta = (a: TodoDraftMeta | undefined, b: TodoDraftMeta | undefined): boolean => (
  a === b || JSON.stringify(a ?? null) === JSON.stringify(b ?? null)
);

const readQueuedMessageId = (message: StoredQueuedMessage): string | null => (
  typeof message.id === 'string' && message.id ? message.id : null
);

const readQueuedTicketIds = (messages: StoredQueuedMessage[] | undefined): string[] => (
  (messages ?? [])
    .map(readQueuedMessageId)
    .filter((id): id is string => id !== null)
);

/** Captures the union of tickets already seen and the snapshot's own tickets. */
function captureKnownQueuedTickets(scope: string, messages: StoredQueuedMessage[] | undefined): string[] {
  const ids = [...(knownQueuedTickets.get(scope) ?? [])];
  for (const id of readQueuedTicketIds(messages)) {
    if (!ids.includes(id)) ids.push(id);
  }
  return ids;
}

/**
 * Drops tickets this snapshot successfully deleted, but leaves dirty newer
 * edits their own chance to settle. Current queue tickets always stay known.
 */
function settleKnownQueuedTickets(scope: string, savedTicketIds: string[]): void {
  const known = knownQueuedTickets.get(scope) ?? new Set<string>();
  const currentIds = new Set(readQueuedTicketIds(readQueuedMessages(scope)));
  for (const id of currentIds) known.add(id);
  const hasNewerQueueWrite = pendingQueueScopes.has(scope)
    || (writingQueueScopes.get(scope) ?? 0) > 1;
  if (!hasNewerQueueWrite) {
    for (const id of savedTicketIds) {
      if (!currentIds.has(id)) known.delete(id);
    }
  }
  if (known.size > 0) knownQueuedTickets.set(scope, known);
  else knownQueuedTickets.delete(scope);
}

function forgetQueuedMessageFiles(scope: string, ticketIds: string[]): void {
  const files = queuedMessageFiles.get(scope);
  if (!files || ticketIds.length === 0) return;
  for (const id of ticketIds) files.delete(id);
  if (files.size === 0) queuedMessageFiles.delete(scope);
}

/** The browser files retained for one acknowledged queue ticket on this page. */
export function readQueuedMessageFiles(scope: string, ticketId: string): File[] {
  return queuedMessageFiles.get(scope)?.get(ticketId) ?? [];
}

/**
 * Turns one stored entry into a usable queued message, or null when it has
 * nothing to send. Mirror and server payloads are untyped at runtime, and
 * older attachment-only queues can omit `content`, which must never reach the
 * composer as undefined.
 */
const normalizeQueuedMessage = (value: unknown): StoredQueuedMessage | null => {
  if (!isRecord(value)) {
    return null;
  }
  const queued = value as StoredQueuedMessage;
  const attachments = Array.isArray(queued.attachments)
    ? queued.attachments
    : Array.isArray(queued.images)
      ? queued.images
      : [];
  const content = typeof queued.content === 'string' ? queued.content : '';
  return content.trim() || attachments.length > 0
    ? { ...queued, content, attachments }
    : null;
};

/**
 * Reads a stored queue from any shape this app has ever persisted: the current
 * array, or the legacy single object under `queuedMessage`. The cap is applied
 * on read so a hand-edited mirror can never render more cards than the server
 * would accept.
 */
const normalizeQueuedMessages = (value: unknown): StoredQueuedMessage[] => {
  const raw = Array.isArray(value) ? value : value ? [value] : [];
  return raw
    .map(normalizeQueuedMessage)
    .filter((message): message is StoredQueuedMessage => message !== null)
    .slice(0, MAX_QUEUED_MESSAGES);
};

function readMirror(): Map<string, DraftRecord> {
  try {
    const raw = localStorage.getItem(MIRROR_STORAGE_KEY);
    if (!raw) {
      return new Map();
    }

    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) {
      return new Map();
    }

    const restored = new Map<string, DraftRecord>();
    for (const [scope, value] of Object.entries(parsed)) {
      if (!isRecord(value)) {
        continue;
      }
      const meta = normalizeDraftMeta(value.meta);
      restored.set(scope, {
        text: typeof value.text === 'string' ? value.text : '',
        ...(meta ? { meta } : {}),
        // A mirror written before the queue existed holds the legacy singleton.
        queuedMessages: normalizeQueuedMessages(value.queuedMessages ?? value.queuedMessage),
      });
      // Persist intent as well as content: distinguish an unsaved edit from
      // a cached queue the server may already have dispatched after a reload.
      if (value.unsavedText === true) pendingTextScopes.add(scope);
      if (value.unsavedQueue === true) pendingQueueScopes.add(scope);
      if (value.unsavedMeta === true) pendingMetaScopes.add(scope);
      if (Array.isArray(value.knownQueuedMessageIds)) {
        const known = value.knownQueuedMessageIds.filter((id): id is string => typeof id === 'string' && id.length > 0);
        if (known.length > 0) knownQueuedTickets.set(scope, new Set(known));
      }
      if (value.unsavedText === true || value.unsavedQueue === true || value.unsavedMeta === true) pendingScopes.add(scope);
    }
    return restored;
  } catch {
    return new Map();
  }
}

function writeMirror(): void {
  try {
    const scopes = new Set([
      ...drafts.keys(), ...pendingScopes, ...pendingTextScopes, ...pendingQueueScopes, ...pendingMetaScopes,
      ...writingScopes.keys(),
    ]);
    const mirror = new Map<string, DraftRecord & {
      unsavedText?: boolean;
      unsavedQueue?: boolean;
      unsavedMeta?: boolean;
      knownQueuedMessageIds?: string[];
    }>();
    for (const scope of scopes) {
      const draft = drafts.get(scope) ?? EMPTY_DRAFT;
      const unsavedText = pendingTextScopes.has(scope) || writingTextScopes.has(scope);
      const unsavedQueue = pendingQueueScopes.has(scope) || writingQueueScopes.has(scope);
      const unsavedMeta = pendingMetaScopes.has(scope) || writingMetaScopes.has(scope);
      const known = unsavedQueue ? [...(knownQueuedTickets.get(scope) ?? [])] : [];
      // An empty record carries an unsaved cancellation across reloads.
      if (isEmptyDraft(draft) && !unsavedText && !unsavedQueue && !unsavedMeta) continue;
      mirror.set(scope, {
        ...draft,
        ...(unsavedText ? { unsavedText: true } : {}),
        ...(unsavedQueue ? { unsavedQueue: true } : {}),
        ...(unsavedMeta ? { unsavedMeta: true } : {}),
        ...(known.length > 0 ? { knownQueuedMessageIds: known } : {}),
      });
    }
    localStorage.setItem(MIRROR_STORAGE_KEY, JSON.stringify(Object.fromEntries(mirror)));
  } catch {
    // Storage failures must not prevent in-memory edits or their server saves.
  }
}

function notifyListeners(): void {
  for (const listener of listeners) {
    listener();
  }
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new Event(CHAT_DRAFTS_CHANGED_EVENT));
  }
}

// Serial writes prevent an old draft PUT arriving after the queue has been consumed.
let writeChain: Promise<void> = Promise.resolve();
// Logout invalidates asynchronous work before another account's credentials can be used.
let draftGeneration = 0;
// Counts only writes belonging to the current signed-in account.
const writingScopes = new Map<string, number>();
// Concurrent saves protect unsent text independently from the server's queue.
const writingTextScopes = new Map<string, number>();
// Queue edits stay protected until every outstanding snapshot has settled.
const writingQueueScopes = new Map<string, number>();
// Todo sources stay protected until their own save settles.
const writingMetaScopes = new Map<string, number>();
function flushServerWrites(): Promise<void> {
  if (serverWriteTimer !== null) clearTimeout(serverWriteTimer);
  serverWriteTimer = null;
  if (serverRetryTimer !== null) clearTimeout(serverRetryTimer);
  serverRetryTimer = null;
  const generation = draftGeneration;
  const entries = [...pendingScopes].map((scope) => {
    const draft = drafts.get(scope);
    const queueChanged = pendingQueueScopes.has(scope);
    return {
      scope,
      draft,
      textChanged: pendingTextScopes.has(scope),
      queueChanged,
      metaChanged: pendingMetaScopes.has(scope),
      knownQueuedMessageIds: queueChanged ? captureKnownQueuedTickets(scope, draft?.queuedMessages) : undefined,
    };
  });
  pendingScopes.clear();
  pendingTextScopes.clear();
  pendingQueueScopes.clear();
  pendingMetaScopes.clear();
  for (const { scope, textChanged, queueChanged, metaChanged } of entries) {
    writingScopes.set(scope, (writingScopes.get(scope) ?? 0) + 1);
    if (textChanged) writingTextScopes.set(scope, (writingTextScopes.get(scope) ?? 0) + 1);
    if (queueChanged) writingQueueScopes.set(scope, (writingQueueScopes.get(scope) ?? 0) + 1);
    if (metaChanged) writingMetaScopes.set(scope, (writingMetaScopes.get(scope) ?? 0) + 1);
  }
  const result = writeChain.catch(() => {}).then(async () => {
    let failure: unknown;
    let retryableFailure = false;
    for (const { scope, draft, textChanged, queueChanged, metaChanged, knownQueuedMessageIds } of entries) {
      if (generation !== draftGeneration) throw new Error('Draft save cancelled after sign-out.');
      let response: Response | undefined;
      try {
        // An empty text-only save must also leave another tab's queue alone.
        response = await api.user.saveDraft(scope, {
          text: draft?.text ?? '',
          ...(queueChanged ? {
            queuedMessages: draft?.queuedMessages ?? [],
            knownQueuedMessageIds: knownQueuedMessageIds ?? [],
          } : {}),
          // Omitting `meta` keeps the server copy; null clears it.
          ...(metaChanged ? { meta: draft?.meta ?? null } : {}),
        });
        if (response && !response.ok) {
          const body = await response.json().catch(() => null);
          const envelope = body && typeof body === 'object' && 'error' in body
            ? (body as { error?: unknown }).error
            : undefined;
          const payload = envelope && typeof envelope === 'object'
            ? envelope as { code?: unknown; message?: unknown }
            : null;
          const envelopeMessage = typeof envelope === 'string'
            ? envelope
            : typeof payload?.message === 'string' ? payload.message : null;
          const message = envelopeMessage ?? `Draft save failed (${response.status})`;
          throw new DraftSaveError(
            scope,
            message,
            response.status,
            typeof payload?.code === 'string' ? payload.code : undefined,
          );
        }
        if (generation === draftGeneration) {
          // A hydrate may have read before this write but answer after it.
          if (queueChanged) {
            queueRevisions.set(scope, (queueRevisions.get(scope) ?? 0) + 1);
            settleKnownQueuedTickets(scope, knownQueuedMessageIds ?? []);
          }
          if (textChanged) textRevisions.set(scope, (textRevisions.get(scope) ?? 0) + 1);
          if (metaChanged) metaRevisions.set(scope, (metaRevisions.get(scope) ?? 0) + 1);
        }
      } catch (error) {
        failure ??= error;
        if (generation === draftGeneration) {
          // Restore dirty markers, never the failed snapshot: a newer edit or
          // cancellation may have replaced it while this request was running.
          // Later serialized writes supersede this failure and own recovery if
          // they fail too, so they must not be replayed after they succeed.
          if (textChanged && (writingTextScopes.get(scope) ?? 0) === 1) pendingTextScopes.add(scope);
          if (queueChanged && (writingQueueScopes.get(scope) ?? 0) === 1) pendingQueueScopes.add(scope);
          if (metaChanged && (writingMetaScopes.get(scope) ?? 0) === 1) pendingMetaScopes.add(scope);
          if (pendingTextScopes.has(scope) || pendingQueueScopes.has(scope) || pendingMetaScopes.has(scope)) {
            pendingScopes.add(scope);
          }
          // Only transient errors schedule retries; validation and conflict
          // responses remain pending for a later edit or explicit save.
          retryableFailure ||= !response || response.status === 408 || response.status === 429 || response.status >= 500;
        }
      } finally {
        if (generation === draftGeneration) {
          const remaining = (writingScopes.get(scope) ?? 1) - 1;
          if (remaining) writingScopes.set(scope, remaining);
          else writingScopes.delete(scope);
          for (const [changed, scopes] of [[textChanged, writingTextScopes], [queueChanged, writingQueueScopes], [metaChanged, writingMetaScopes]] as const) {
            if (!changed) continue;
            const remainingWrites = (scopes.get(scope) ?? 1) - 1;
            if (remainingWrites) scopes.set(scope, remainingWrites);
            else scopes.delete(scope);
          }
          writeMirror();
        }
      }
    }
    if (generation !== draftGeneration) throw new Error('Draft save cancelled after sign-out.');
    if (failure) {
      if (retryableFailure && pendingScopes.size > 0) scheduleServerRetry();
      throw failure;
    }
    if (pendingScopes.size === 0 && writingScopes.size === 0) serverRetryDelayMs = SERVER_WRITE_DEBOUNCE_MS;
  });
  writeChain = result;
  void result.catch((error) => { if (generation === draftGeneration) console.error('Failed to save chat draft:', error); });
  return result;
}

/** Coalesces retries across scopes while flush reads their latest local state. */
function scheduleServerRetry(): void {
  if (serverRetryTimer !== null) return;
  serverRetryTimer = setTimeout(() => {
    serverRetryTimer = null;
    void flushServerWrites();
  }, serverRetryDelayMs);
  serverRetryDelayMs = Math.min(serverRetryDelayMs * 2, SERVER_WRITE_RETRY_MAX_MS);
}

/** Chat's steer control awaits persistence before referring to a queued message id. */
export async function persistQueuedMessage(scope: string): Promise<void> {
  pendingScopes.add(scope);
  pendingQueueScopes.add(scope);
  await flushServerWrites();
}

/** Remembers one chat.send until its queue receipt, native echo, refusal or reset clears it. */
export function rememberPendingChatSend(send: PendingChatSend): void {
  pendingChatSends.set(send.clientMessageId, send);
}

/** Remembers a send snapshot for a possible cleaning refusal before any receipt arrives. */
export function rememberChatSendSnapshot(send: PendingChatSend): void {
  cleaningSendSnapshots.set(send.clientMessageId, send);
}

/** Drops receipt tracking for a send that no longer needs recovery. */
export function forgetPendingChatSend(clientMessageId: string): void {
  pendingChatSends.delete(clientMessageId);
  cleaningSendSnapshots.delete(clientMessageId);
}

/** Drops cleaning snapshots for a session once its send was refused or its run ended. */
export function forgetChatSendSnapshotsForSession(sessionId: string): void {
  for (const [clientMessageId, snapshot] of cleaningSendSnapshots) {
    if (snapshot.sessionId === sessionId) cleaningSendSnapshots.delete(clientMessageId);
  }
}

/**
 * Adopts a server-accepted queue entry from a `chat_queued` receipt.
 *
 * The server's `messageId` becomes the durable ticket, while the original
 * send's content/options fill anything the receipt omits. This write is local
 * only: the backend already persisted the entry, and a whole-queue snapshot
 * from this composer could be stale. `hydrateChatDrafts` remains the authority
 * for the rest of the queue and its delivery receipt.
 */
export function adoptQueuedChatMessage(args: {
  scope: string;
  clientMessageId: string;
  messageId: string;
  queuedMessage: {
    content?: unknown;
    options?: unknown;
    attachments?: unknown[];
  };
}): void {
  const pending = pendingChatSends.get(args.clientMessageId);
  forgetPendingChatSend(args.clientMessageId);
  const receiptOptions = isRecord(args.queuedMessage.options)
    ? args.queuedMessage.options as QueuedSendOptions
    : undefined;
  // Todo sources are canonical under `options.todoIds`; a send that only kept
  // them on `PendingChatSend` still hands them to the adopted queue ticket.
  const todoIds = Array.isArray(receiptOptions?.todoIds)
    ? receiptOptions.todoIds.filter((id): id is string => typeof id === 'string' && id.length > 0)
    : pending?.todoIds;
  const normalized = normalizeQueuedMessage({
    id: args.messageId,
    content: typeof args.queuedMessage.content === 'string'
      ? args.queuedMessage.content
      : pending?.content ?? '',
    options: {
      ...(pending?.options ?? {}),
      ...(receiptOptions ?? {}),
      ...(todoIds && todoIds.length > 0 ? { todoIds } : {}),
      clientMessageId: args.clientMessageId,
    },
    attachments: Array.isArray(args.queuedMessage.attachments)
      ? args.queuedMessage.attachments
      : pending?.attachments ?? [],
  });
  if (!normalized) {
    return;
  }
  if (pending && pending.files.length > 0) {
    const files = queuedMessageFiles.get(args.scope) ?? new Map<string, File[]>();
    files.set(args.messageId, pending.files);
    queuedMessageFiles.set(args.scope, files);
  }
  const queue = readQueuedMessages(args.scope);
  const index = queue.findIndex((entry) => entry.id === args.messageId);
  const next = index >= 0
    ? queue.map((entry, position) => (position === index ? normalized : entry))
    : [...queue, normalized];
  updateDraft(args.scope, { queuedMessages: next.slice(-MAX_QUEUED_MESSAGES) }, false);
}

/**
 * Keeps a refused send for its own composer so only that draft restores it.
 */
export function rejectChatSend(send: PendingChatSend): void {
  forgetPendingChatSend(send.clientMessageId);
  const rejected = rejectedChatSends.get(send.sessionId) ?? [];
  rejectedChatSends.set(send.sessionId, [...rejected, send]);
  notifyListeners();
}

/**
 * Keeps a tracked send that the server refused. Returns the entry so the
 * caller can remove its optimistic row without triggering a resend.
 */
export function rejectPendingChatSend(clientMessageId: string): PendingChatSend | null {
  const pending = pendingChatSends.get(clientMessageId);
  if (!pending) {
    return null;
  }
  rejectChatSend(pending);
  return pending;
}

/** Restores a send that a history-cleaning refusal stopped before any receipt. */
export function rejectCleaningChatSend(clientMessageId: string): PendingChatSend | null {
  const snapshot = cleaningSendSnapshots.get(clientMessageId);
  if (!snapshot) {
    return null;
  }
  rejectChatSend(snapshot);
  return snapshot;
}

/** Takes the refusals belonging to one scope so only that composer restores them. */
export function takeRejectedChatSends(scope: string): PendingChatSend[] {
  const rejected = rejectedChatSends.get(scope) ?? [];
  rejectedChatSends.delete(scope);
  return rejected;
}

/**
 * Removes the queued card a started turn now owns. Matching uses the server's
 * queue ticket and the original client id because a dispatched echo may carry
 * either identity. Returns true when the card was present.
 */
export function removeStartedQueuedMessage(
  scope: string,
  identity: { id?: string; clientMessageId?: string },
): boolean {
  const queue = readQueuedMessages(scope);
  const next = queue.filter((entry) => (
    entry.id !== identity.id
    && !(identity.clientMessageId && entry.options?.clientMessageId === identity.clientMessageId)
  ));
  if (next.length === queue.length) {
    return false;
  }
  const removedIds = queue.filter((entry) => !next.includes(entry)).map(readQueuedMessageId).filter((id): id is string => id !== null);
  forgetQueuedMessageFiles(scope, removedIds);
  // The server removed the entry when it dispatched the turn; a local snapshot
  // write here would race that acknowledgement.
  updateDraft(scope, { queuedMessages: next }, false);
  for (const id of removedIds) knownQueuedTickets.get(scope)?.delete(id);
  return true;
}

/** Chat's queue card reads the server-owned delivery state after hydrate/reconnect. */
export function readQueuedDelivery(scope: string): QueuedDelivery | null {
  return drafts.get(scope)?.queuedDelivery ?? null;
}

function scheduleServerWrite(scope: string): void {
  pendingScopes.add(scope);

  if (serverWriteTimer !== null) {
    clearTimeout(serverWriteTimer);
  }
  serverWriteTimer = setTimeout(flushServerWrites, SERVER_WRITE_DEBOUNCE_MS);
}

function flushServerWritesNow(): Promise<void> {
  if (serverWriteTimer !== null) {
    clearTimeout(serverWriteTimer);
    serverWriteTimer = null;
  }
  return flushServerWrites();
}

/**
 * Applies a local draft change. A queue change normally schedules its server
 * snapshot; server-owned acknowledgements pass `persistQueue: false` because
 * the backend already stored them and a composer snapshot must not overwrite
 * the authoritative queue. `meta` follows the same rule: omitting the key
 * keeps the current sources, `null` explicitly clears them.
 */
function updateDraft(
  scope: string,
  update: Partial<Pick<DraftRecord, 'text' | 'queuedMessages'>> & { meta?: TodoDraftMeta | null },
  persistQueue = true,
): void {
  const current = drafts.get(scope) ?? EMPTY_DRAFT;
  const metaProvided = 'meta' in update;
  // Callers pass a typed value already; only an empty source list collapses to
  // "no meta". Shape filtering belongs to the mirror and server boundaries.
  const nextMeta = metaProvided
    ? (update.meta && (update.meta.todoIds.length > 0 || update.meta.attachments.length > 0) ? update.meta : undefined)
    : current.meta;
  const next: DraftRecord = {
    ...current,
    ...(update.text !== undefined ? { text: update.text } : {}),
    ...(update.queuedMessages !== undefined ? { queuedMessages: update.queuedMessages } : {}),
    ...(nextMeta ? { meta: nextMeta } : {}),
  };
  if (!nextMeta) delete next.meta;
  const metaChanged = metaProvided && !sameDraftMeta(nextMeta, current.meta);

  if (next.text === current.text && next.queuedMessages === current.queuedMessages && !metaChanged) {
    return;
  }

  const nextDrafts = new Map(drafts);
  if (isEmptyDraft(next)) {
    nextDrafts.delete(scope);
  } else {
    nextDrafts.set(scope, next);
  }
  drafts = nextDrafts;

  if (update.text !== undefined) {
    pendingTextScopes.add(scope);
    textRevisions.set(scope, (textRevisions.get(scope) ?? 0) + 1);
  }
  if (update.queuedMessages !== undefined) {
    const known = knownQueuedTickets.get(scope) ?? new Set<string>();
    for (const id of [...readQueuedTicketIds(current.queuedMessages), ...readQueuedTicketIds(next.queuedMessages)]) {
      known.add(id);
    }
    if (known.size > 0) knownQueuedTickets.set(scope, known);
    if (persistQueue) pendingQueueScopes.add(scope);
    queueRevisions.set(scope, (queueRevisions.get(scope) ?? 0) + 1);
  }
  if (metaChanged) {
    pendingMetaScopes.add(scope);
    metaRevisions.set(scope, (metaRevisions.get(scope) ?? 0) + 1);
  }
  writeMirror();
  if (persistQueue) scheduleServerWrite(scope);
  notifyListeners();
}

/** Reads one scope's composer text, synchronously, for the first render. */
export function readDraftText(scope: string): string {
  return drafts.get(scope)?.text ?? '';
}

export function writeDraftText(scope: string, text: string): void {
  updateDraft(scope, { text });
}

/**
 * Reads the todo sources saved with one scope's draft, or null when it has
 * none. Returned arrays are copies so callers can consume them freely.
 */
export function readDraftMeta(scope: string): TodoDraftMeta | null {
  const meta = drafts.get(scope)?.meta;
  return meta ? { todoIds: [...meta.todoIds], attachments: meta.attachments.map((item) => ({ ...item })) } : null;
}

/**
 * Saves the todo sources for one scope's draft and persists them with the next
 * debounced write; `null` clears them. The echo or send that consumes a draft
 * is expected to call this with null through {@link clearDraftInput}.
 */
export function writeDraftMeta(scope: string, meta: TodoDraftMeta | null): void {
  updateDraft(scope, { meta });
}

/**
 * Clears the current input — text and todo sources — while leaving the pending
 * queue untouched. Used after a send consumes the draft and by an in-place
 * todo source removal once its text is gone.
 */
export function clearDraftInput(scope: string): void {
  updateDraft(scope, { text: '', meta: null });
}

/**
 * Moves a chat draft's text and todo sources from one scope to another, for a
 * new session that adopts the `project:<id>` draft. Both pending queues stay
 * where they are: the new session must not inherit another composer's FIFO,
 * and the project scope may still own unsent queued turns.
 */
export function migrateDraftScope(fromScope: string, toScope: string): void {
  if (fromScope === toScope) return;
  const source = drafts.get(fromScope) ?? EMPTY_DRAFT;
  updateDraft(toScope, { text: source.text, meta: source.meta ?? null });
  updateDraft(fromScope, { text: '', meta: null });
}

/**
 * The whole pending queue for a scope in send order.
 *
 * Entries are normalized on every read so payloads stored by older clients
 * (legacy `images`, missing `content`) are safe to render and send.
 */
export function readQueuedMessages(scope: string): StoredQueuedMessage[] {
  return (drafts.get(scope)?.queuedMessages ?? [])
    .map(normalizeQueuedMessage)
    .filter((message): message is StoredQueuedMessage => message !== null);
}

/** Head-of-queue compatibility helper for single-message callers. */
export function readQueuedMessage(scope: string): StoredQueuedMessage | null {
  return readQueuedMessages(scope)[0] ?? null;
}

/**
 * Appends a queued message, or updates an entry that already has the same
 * ticket. Throws {@link QueueLimitError} when the queue is full so the caller
 * can keep the user's text and attachments in the composer.
 */
export function writeQueuedMessage(scope: string, message: StoredQueuedMessage): Promise<void> {
  const queue = readQueuedMessages(scope);
  const index = message.id ? queue.findIndex((entry) => entry.id === message.id) : -1;
  if (index >= 0) {
    const next = [...queue];
    next[index] = message;
    updateDraft(scope, { queuedMessages: next });
  } else {
    if (queue.length >= MAX_QUEUED_MESSAGES) {
      throw new QueueLimitError();
    }
    updateDraft(scope, { queuedMessages: [...queue, message] });
  }
  // Queueing is a send-like action, so persist it before the tab can close.
  return flushServerWritesNow();
}

/** Removes a locally queued entry rejected by the server without re-sending its snapshot. */
export function discardQueuedMessage(scope: string, messageId: string): void {
  const queue = readQueuedMessages(scope);
  const next = queue.filter((entry) => entry.id !== messageId);
  if (next.length === queue.length) {
    return;
  }
  pendingQueueScopes.delete(scope);
  if (!pendingTextScopes.has(scope) && !pendingMetaScopes.has(scope)) {
    pendingScopes.delete(scope);
  }
  forgetQueuedMessageFiles(scope, [messageId]);
  updateDraft(scope, { queuedMessages: next }, false);
  knownQueuedTickets.get(scope)?.delete(messageId);
}

/**
 * Replaces the whole pending queue, used by the composer to reconcile its
 * rendered list (including moves, edits and deletions) with the durable store. The tail
 * is never inferred: the caller passes every entry it still wants queued.
 */
export function writeQueuedMessages(scope: string, messages: StoredQueuedMessage[]): void {
  if (messages.length > MAX_QUEUED_MESSAGES) {
    throw new QueueLimitError();
  }
  const current = readQueuedMessages(scope);
  if (JSON.stringify(current) === JSON.stringify(messages)) {
    return;
  }
  const nextIds = new Set(readQueuedTicketIds(messages));
  forgetQueuedMessageFiles(scope, readQueuedTicketIds(current).filter((id) => !nextIds.has(id)));
  updateDraft(scope, { queuedMessages: messages });
  flushServerWritesNow();
}

/**
 * Removes one queued entry. Without an id the head is removed, matching the
 * single-slot helper this replaces; with an id only that entry is removed, so
 * editing or deleting a later card cannot dispatch an earlier one.
 */
export function clearQueuedMessage(scope: string, messageId?: string): void {
  const queue = readQueuedMessages(scope);
  if (queue.length === 0) {
    return;
  }
  const next = messageId
    ? queue.filter((entry) => entry.id !== messageId)
    : queue.slice(1);
  if (next.length === queue.length) {
    return;
  }
  const nextIds = new Set(readQueuedTicketIds(next));
  forgetQueuedMessageFiles(scope, readQueuedTicketIds(queue).filter((id) => !nextIds.has(id)));
  updateDraft(scope, { queuedMessages: next });
  // Editing or cancelling must beat the server's next dispatcher poll.
  flushServerWritesNow();
}

/** Subscribes to any draft change; returns the unsubscribe function. */
export function subscribeToChatDrafts(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Loads the server's drafts and adopts them as the source of truth.
 *
 * A scope the client has typed into since this page loaded is left alone: the
 * user is looking at that composer right now, and replacing its contents with a
 * staler server copy would delete what they are in the middle of writing.
 */
export async function hydrateChatDrafts(): Promise<void> {
  const generation = draftGeneration;
  const queueRevisionsAtRequest = new Map(queueRevisions);
  const textRevisionsAtRequest = new Map(textRevisions);
  const metaRevisionsAtRequest = new Map(metaRevisions);
  let serverDrafts: Array<{
    scope?: unknown;
    text?: unknown;
    queuedMessage?: unknown;
    queuedMessages?: unknown;
    queuedDelivery?: QueuedDelivery;
    meta?: unknown;
  }> = [];

  try {
    const response = await api.user.drafts();
    if (!response.ok) {
      return;
    }

    const payload = (await response.json()) as { drafts?: unknown };
    if (!Array.isArray(payload.drafts)) {
      return;
    }
    serverDrafts = payload.drafts as typeof serverDrafts;
  } catch (error) {
    // Keep the mirror: an offline load must still show what was typed here.
    console.error('Failed to load chat drafts:', error);
    return;
  }

  if (generation !== draftGeneration) return;
  const merged = new Map<string, DraftRecord>();
  for (const draft of serverDrafts) {
    const scope = typeof draft.scope === 'string' ? draft.scope : '';
    if (!scope) {
      continue;
    }

    const meta = normalizeDraftMeta(draft.meta);
    merged.set(scope, {
      queuedDelivery: draft.queuedDelivery,
      text: typeof draft.text === 'string' ? draft.text : '',
      ...(meta ? { meta } : {}),
      // `queuedMessages` is authoritative when present; the head field is the
      // fallback for a server that has not been upgraded yet.
      queuedMessages: normalizeQueuedMessages(draft.queuedMessages ?? draft.queuedMessage),
    });
  }

  // Preserve only fields edited locally. Typing must not resurrect a turn the
  // server dispatched, and an in-flight hydrate must not undo a queue edit.
  const queueChangedDuringRequest = (scope: string) => (
    (queueRevisions.get(scope) ?? 0) !== (queueRevisionsAtRequest.get(scope) ?? 0)
  );
  const textChangedDuringRequest = (scope: string) => (
    (textRevisions.get(scope) ?? 0) !== (textRevisionsAtRequest.get(scope) ?? 0)
  );
  const metaChangedDuringRequest = (scope: string) => (
    (metaRevisions.get(scope) ?? 0) !== (metaRevisionsAtRequest.get(scope) ?? 0)
  );
  const localScopes = new Set([
    ...pendingScopes,
    ...writingScopes.keys(),
    ...[...queueRevisions.keys()].filter(queueChangedDuringRequest),
    ...[...textRevisions.keys()].filter(textChangedDuringRequest),
    ...[...metaRevisions.keys()].filter(metaChangedDuringRequest),
  ]);
  for (const scope of localScopes) {
    const local = drafts.get(scope) ?? EMPTY_DRAFT;
    const server = merged.get(scope) ?? EMPTY_DRAFT;
    const meta = pendingMetaScopes.has(scope) || writingMetaScopes.has(scope) || metaChangedDuringRequest(scope)
      ? local.meta : server.meta;
    const next: DraftRecord = {
      text: pendingTextScopes.has(scope) || writingTextScopes.has(scope) || textChangedDuringRequest(scope)
        ? local.text : server.text,
      ...(meta ? { meta } : {}),
      queuedMessages: pendingQueueScopes.has(scope) || writingQueueScopes.has(scope) || queueChangedDuringRequest(scope)
        ? local.queuedMessages : server.queuedMessages,
      queuedDelivery: server.queuedDelivery,
    };
    if (isEmptyDraft(next)) merged.delete(scope);
    else merged.set(scope, next);
  }

  drafts = merged;
  const retainedScopes = new Set([...merged.keys(), ...localScopes]);
  for (const scope of retainedScopes) {
    const queuePreserved = pendingQueueScopes.has(scope)
      || writingQueueScopes.has(scope)
      || queueChangedDuringRequest(scope);
    const tickets = readQueuedTicketIds(merged.get(scope)?.queuedMessages);
    if (queuePreserved) {
      const known = knownQueuedTickets.get(scope) ?? new Set<string>();
      for (const id of tickets) known.add(id);
      if (known.size > 0) knownQueuedTickets.set(scope, known);
      else knownQueuedTickets.delete(scope);
    } else if (tickets.length > 0) {
      knownQueuedTickets.set(scope, new Set(tickets));
    } else {
      knownQueuedTickets.delete(scope);
    }
  }
  for (const scope of [...knownQueuedTickets.keys()]) {
    if (!retainedScopes.has(scope)) knownQueuedTickets.delete(scope);
  }
  for (const [scope, files] of queuedMessageFiles) {
    const tickets = new Set(readQueuedTicketIds(merged.get(scope)?.queuedMessages));
    for (const id of [...files.keys()]) {
      if (!tickets.has(id)) files.delete(id);
    }
    if (files.size === 0) queuedMessageFiles.delete(scope);
  }
  writeMirror();
  notifyListeners();
}

/** Drops every cached draft on sign-out, so the next user sees none of them. */
export function resetChatDrafts(): void {
  draftGeneration++;
  writeChain = Promise.resolve();
  writingScopes.clear();
  writingTextScopes.clear();
  writingQueueScopes.clear();
  writingMetaScopes.clear();
  drafts = new Map();
  queuedMessageFiles.clear();
  knownQueuedTickets.clear();
  pendingChatSends.clear();
  cleaningSendSnapshots.clear();
  rejectedChatSends.clear();
  pendingScopes.clear();
  pendingTextScopes.clear();
  pendingQueueScopes.clear();
  pendingMetaScopes.clear();
  queueRevisions.clear();
  textRevisions.clear();
  metaRevisions.clear();
  if (serverWriteTimer !== null) {
    clearTimeout(serverWriteTimer);
    serverWriteTimer = null;
  }
  if (serverRetryTimer !== null) {
    clearTimeout(serverRetryTimer);
    serverRetryTimer = null;
  }
  serverRetryDelayMs = SERVER_WRITE_DEBOUNCE_MS;
  try {
    localStorage.removeItem(MIRROR_STORAGE_KEY);
  } catch {
    // The in-memory copy is already cleared, which is what readers use.
  }
  notifyListeners();
}

// Read at module load rather than on first use, because the composer's initial
// input value is a `useState` initializer that runs before any effect.
if (typeof localStorage !== 'undefined') {
  drafts = readMirror();
  if (pendingScopes.size > 0) scheduleServerRetry();
}
