import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type {
  ChangeEvent,
  ClipboardEvent,
  Dispatch,
  FormEvent,
  KeyboardEvent,
  MouseEvent,
  MutableRefObject,
  SetStateAction,
  TouchEvent,
} from 'react';
import { useDropzone } from 'react-dropzone';
import { useTranslation } from 'react-i18next';

import { api } from '@/shared/api';
import { createUuid } from '@/shared/utils';
import {
  MAX_CHAT_ATTACHMENT_COUNT,
  MAX_CHAT_ATTACHMENT_SIZE_BYTES,
  MAX_QUEUED_MESSAGES,
  PROVIDER_PERMISSION_PREFERENCE_KEYS,
} from '@/shared/constants';
import { readUserPreference } from '@/shared/userSettings';
import type { AttachmentRejection, BackgroundSendChoice, BackgroundSendPrompt, ToolPermissionDecision, CodexControls, ComposerPredictionControls, CommandModalPayload, CostCommandData, HelpCommandData, MarkSessionProcessing, ModelCommandData, PendingSteer, ProjectTodo, QueuedDraft, SessionActivityMap, StatusCommandData, SteerOutcome,QueuedSendOptions,ChatAttachment,ChatMessage,PendingPermissionRequest,PermissionMode,SessionEstablishedContext,Project,ProjectSession,LLMProvider,SlashCommand,TodoDraftMeta,PreparedProjectTodo } from '@/shared/types';
import { grantClaudeToolPermission } from '@/modules/chat/utils/chatPermissions';
import { uploadAttachmentFiles } from '@/modules/chat/utils/uploadAttachmentFiles';
import {
  getAndroidBridge,
  isAndroidBridgeErrorCode,
  registerAndroidShareInsertionHandler,
} from '@/modules/android-bridge';
import {
  DraftSaveError,
  QueueLimitError,
  clearDraftInput,
  clearQueuedMessage,
  discardQueuedMessage,
  hydrateChatDrafts,
  readDraftMeta,
  readDraftText,
  readQueuedMessageFiles,
  readQueuedMessages,
  rejectChatSend,
  rememberChatSendSnapshot,
  rememberPendingChatSend,
  subscribeToChatDrafts,
  takeRejectedChatSends,
  writeDraftMeta,
  writeDraftText,
  writeQueuedMessage,
  writeQueuedMessages,
} from '@/shared/chatDrafts';
import { escapeRegExp } from '@/modules/chat/utils/chatFormatting';
import { describeBackgroundTask, ownBackgroundTasks } from '@/modules/chat/utils/backgroundTasks';
import { useFileMentions } from '@/modules/chat/hooks/useFileMentions';
import { useInputHistory } from '@/modules/chat/hooks/useInputHistory';
import { useSlashCommands } from '@/modules/chat/hooks/useSlashCommands';
import { useComposerPrediction } from '@/modules/chat/hooks/useComposerPrediction';
import { useComposerPredictionsPreference } from '@/modules/chat/hooks/useComposerPredictionsPreference';
import { useAskSideQuestion } from '@/modules/chat/hooks/useSideQuestions';
import { appendPreparedTodo, parseComposerTodoCommand } from '@/modules/chat/utils/todoCommands';

type UseChatComposerStateArgs = {
  selectedProject: Project | null;
  selectedSession: ProjectSession | null;
  currentSessionId: string | null;
  /** Bumped on every New Session click; a new chat's session records the value its send started under. */
  newSessionTrigger?: number;
  provider: LLMProvider;
  permissionMode: PermissionMode | string;
  cyclePermissionMode: () => void;
  resolvePermissionModeForProvider: (provider: LLMProvider, requestedMode: PermissionMode | string) => PermissionMode;
  /**
   * Model every send and command carries: the open session's model when there
   * is one, otherwise the user's per-provider selection.
   */
  currentProviderModel: string;
  currentProviderEffort: string;
  codexControls?: CodexControls;
  /**
   * Whether the active provider is Codex on the native app-server runtime and
   * the deployment advertises prediction support. `undefined`/false keeps the
   * feature off for every other provider and for SDK compatibility, which has
   * no native prediction.
   */
  composerPredictionsEligible?: boolean;
  /** The selected Codex build lacks the prediction protocol; explain instead of offering a toggle. */
  composerPredictionsUnsupported?: boolean;
  /** Open permission prompts in this chat hide any suggestion and its request. */
  composerPredictionsBlocked?: boolean;
  executionIdsRef?: MutableRefObject<Map<string, string>>;
  isLoading: boolean;
  processingSessions?: SessionActivityMap;
  canAbortSession: boolean;
  tokenBudget: Record<string, unknown> | null;
  sendMessage: (message: unknown) => void;
  /** Whether the chat socket is currently open; a side-question ask while it is not would send nothing and leave the optimistic entry pending forever. */
  isConnected?: boolean;
  sendByCtrlEnter?: boolean;
  /** From the capability matrix, like `supportsSideQuestions`: whether the provider can take a message into a running turn (`chat.steer`). Gates the send menu's Steer choice. */
  supportsSteering?: boolean;
  onSessionProcessing?: MarkSessionProcessing;
  /**
   * Invoked with the freshly allocated session id when the user sends the
   * first message of a brand-new conversation. The backend allocates the id
   * via POST /api/providers/sessions BEFORE the websocket send, so the id is
   * stable for the conversation's whole lifetime — the consumer navigates to
   * /session/:id and records it as the current session.
   */
  onSessionEstablished?: (sessionId: string, context: SessionEstablishedContext) => void;
  /**
   * The session id the route names, when there is one.
   *
   * A `/session/<id>` URL is the user saying which conversation this is. Until
   * that id is resolved into `selectedSession`, the composer has no session to
   * send to, and treating that gap as "brand-new chat" allocated a second
   * session and sent the same message into it, leaving the conversation the
   * user was looking at untouched (two sessions, one task). Sending is refused
   * while the route names a session this view has not bound yet.
   */
  routeSessionId?: string | null;
  onFileOpen?: (filePath: string, diffInfo?: unknown) => void;
  onShowSettings?: () => void;
  /** Runs the `/clear` command: clears the open session's context. */
  onClearContext?: () => void;
  scrollToBottom: () => void;
  addMessage: (msg: ChatMessage, targetSessionId?: string | null) => void;
  setIsUserScrolledUp: (isScrolledUp: boolean) => void;
  setPendingPermissionRequests: Dispatch<SetStateAction<PendingPermissionRequest[]>>;
  /** From the capability matrix, exactly like `supportsSessionForking`; false until it has loaded. Gates the `/btw` branch. */
  supportsSideQuestions?: boolean;
  /**
   * Whether this chat is actually rendered. A hidden chat (another workspace tab
   * is open) restores drafts, but must not autosize against a zero-height layout
   * and cache that measurement; ChatComposer re-measures in a layout effect the
   * commit this becomes true again.
   */
  isVisible?: boolean;
};

type MentionableFile = {
  name: string;
  path: string;
};

type CommandExecutionResult = {
  type: 'builtin' | 'custom';
  action?: string;
  data?: any;
  content?: string;
  hasBashCommands?: boolean;
  hasFileIncludes?: boolean;
};

/** The composer before upload or expansion of a Codex /plan command. */
type SubmittedDraft = {
  scope: string | null;
  revision: number;
  text: string;
  todoIds: string[];
  attachments: ChatAttachment[];
};

type SubmitOptions = {
  /**
   * Send the text as a chat message even when it starts with "/" (or is
   * "help"). Set only for the re-submit of a custom command's expanded body:
   * like the Claude Code CLI, that body is never read as a command again, so a
   * body that opens with its own or another command's name cannot loop or
   * run that command instead of being sent.
   */
  skipCommandInterception?: boolean;
  /**
   * The send menu already answered the background-work question before
   * `submitMessage` runs, so the dialog that would ask it again never opens.
   */
  presetBackgroundChoice?: 'queue' | 'send';
  /**
   * The send menu's Steer row: while a turn runs, send the message into it
   * (read at the agent's next tool call) instead of queueing it for after.
   * Falls through to the ordinary send when no turn is running any more.
   */
  steerIntoTurn?: boolean;
};

const createFakeSubmitEvent = () => {
  return { preventDefault: () => undefined } as unknown as FormEvent<HTMLFormElement>;
};

/**
 * A v4 UUID for a steered message or attachment upload request. The id becomes the message's transcript
 * uuid, so it must be a real one. `crypto.randomUUID` only exists in secure
 * contexts, and the app is often opened over plain http on a LAN address
 * (a phone on the same network), so this falls back to `getRandomValues`.
 */
const createSteerMessageId = (): string => {
  if (typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
};

/** Whether a live user message is the echo of the steered message with this id. */
const isEchoOfSteer = (echoId: string, messageId: string): boolean => (
  // A text-only message is echoed under its own id; one with images is split
  // into parts named `<id>_text_<n>` / `<id>_images`.
  echoId === messageId || echoId.startsWith(`${messageId}_`)
);

const isImageAttachment = (attachment: ChatAttachment) => {
  if (attachment.mimeType?.startsWith('image/')) return true;
  return /\.(gif|jpe?g|png|svg|webp)$/i.test(attachment.path || attachment.name || '');
};

const toQueuedDraft = (saved: {
  id?: string;
  content: string;
  options?: QueuedSendOptions;
  attachments?: unknown[];
  images?: unknown[];
}, files: File[] = []): QueuedDraft => ({
  id: saved.id,
  content: saved.content,
  attachments: files,
  uploadedAttachments: saved.attachments ?? saved.images,
  options: saved.options,
});

const restoreQueuedDrafts = (sessionKey: string): QueuedDraft[] => (
  readQueuedMessages(sessionKey).map((saved) => (
    toQueuedDraft(saved, saved.id ? readQueuedMessageFiles(sessionKey, saved.id) : [])
  ))
);

/** Maps a composer entry to the JSON-safe shape the queue store persists. */
const toStoredQueuedMessage = (draft: QueuedDraft) => ({
  id: draft.id,
  content: draft.content,
  options: draft.options,
  attachments: draft.uploadedAttachments,
});

/** Compares two queues by their durable identity and content, ignoring empty drafts. */
const queuedDraftsEqual = (left: QueuedDraft[], right: QueuedDraft[]): boolean => {
  const comparable = (drafts: QueuedDraft[]) => drafts
    .filter((draft) => draft.content.trim() || (draft.uploadedAttachments?.length ?? 0) > 0)
    .map((draft) => JSON.stringify([draft.id, draft.content, draft.options, draft.uploadedAttachments]));
  return comparable(left).join('\u0000') === comparable(right).join('\u0000');
};

/**
 * Server reconciliation retains browser files for unchanged entries with the
 * same ticket. New files restored from an ACK fill a card that hydrate drew
 * first, while an existing local File[] is never replaced by a receipt.
 */
const reconcileQueuedDrafts = (previous: QueuedDraft[], saved: QueuedDraft[]): QueuedDraft[] => {
  const savedHasFiles = saved.some((draft) => draft.attachments.length > 0);
  if (queuedDraftsEqual(previous, saved) && !savedHasFiles) return previous;
  return saved.map((draft) => {
    const local = previous.find((entry) => entry.id === draft.id && queuedDraftsEqual([entry], [draft]));
    const attachments = local && local.attachments.length > 0 ? local.attachments : draft.attachments;
    return { ...draft, attachments };
  });
};

const getNotificationSessionSummary = (
  selectedSession: ProjectSession | null,
  fallbackInput: string,
): string | null => {
  const sessionSummary = selectedSession?.summary || selectedSession?.name || selectedSession?.title;
  if (typeof sessionSummary === 'string' && sessionSummary.trim()) {
    const normalized = sessionSummary.replace(/\s+/g, ' ').trim();
    return normalized.length > 80 ? `${normalized.slice(0, 77)}...` : normalized;
  }

  const normalizedFallback = fallbackInput.replace(/\s+/g, ' ').trim();
  if (!normalizedFallback) {
    return null;
  }

  return normalizedFallback.length > 80 ? `${normalizedFallback.slice(0, 77)}...` : normalizedFallback;
};

/**
 * Enter that CONFIRMS an IME candidate must not also submit.
 *
 * `event.isComposing` alone is not enough: Safari fires `compositionend` BEFORE the confirming
 * Enter's `keydown`, so the flag is already `false` by the time the handler runs. Chrome and
 * Firefox fire it after, which is why the naive guard looks correct on those two and the bug
 * reads as Safari-only. A tight window after `compositionend` covers it — that sequence is
 * synchronous (microseconds), while a human pressing Enter a second time takes >= 100ms and
 * never lands inside it.
 */
const SAFARI_IME_RACE_WINDOW_MS = 30;

/**
 * A phone or tablet types through an on-screen keyboard: its return key is
 * labelled "new line", and Shift+Enter — the desktop combination for a newline
 * in Enter-to-send mode — cannot be typed on it at all. `(pointer: coarse)`
 * marks exactly those primary inputs; a touch laptop keeps its fine primary
 * pointer and with it the desktop Enter behaviour.
 */
function isSoftKeyboardEnvironment(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false;
  }
  return window.matchMedia('(pointer: coarse)').matches;
}

/** The composer's input state machine — text, drafts, sending, queueing and the keyboard handling around them; used by ChatInterface. */
export function useChatComposerState({
  selectedProject,
  selectedSession,
  currentSessionId,
  newSessionTrigger,
  provider,
  permissionMode,
  cyclePermissionMode,
  resolvePermissionModeForProvider,
  currentProviderModel,
  currentProviderEffort,
  isLoading,
  codexControls,
  composerPredictionsEligible = false,
  composerPredictionsBlocked = false,
  composerPredictionsUnsupported = false,
  executionIdsRef,
  processingSessions,
  canAbortSession,
  tokenBudget,
  sendMessage,
  isConnected = true,
  supportsSideQuestions = false,
  sendByCtrlEnter,
  supportsSteering = false,
  onSessionProcessing,
  onSessionEstablished,
  onFileOpen,
  onShowSettings,
  onClearContext,
  scrollToBottom,
  addMessage,
  setIsUserScrolledUp,
  setPendingPermissionRequests,
  isVisible = true,
  routeSessionId = null,
}: UseChatComposerStateArgs) {
  const { t } = useTranslation('chat');
  const selectedProjectId = selectedProject?.projectId;
  // A newly allocated session can be current before its selectedSession prop arrives.
  const sessionKey = selectedSession?.id || currentSessionId || null;
  // Text and todo sources follow the route even while the previous session is still bound.
  const draftScope = routeSessionId ?? sessionKey ?? (selectedProjectId ? `project:${selectedProjectId}` : null);
  // The composer text together with the chat scope it belongs to. They are one
  // state rather than a value plus a ref because they have to move in lockstep:
  // on a session switch there is one commit where the scope has already changed
  // while the text has not, and anything that persisted the text in that commit
  // would write the previous session's message into the new session's draft.
  // A ref cannot express this — React evaluates a state updater eagerly, so a
  // ref set inside one is already ahead by the time the effects run.
  //
  // Restored synchronously from the draft mirror so a reload shows what was
  // being typed on the first paint rather than after the drafts request lands.
  /**
   * The already-sent message the composer is currently replacing, or null.
   *
   * Holds the anchor rather than the message, because that is all the send
   * needs and it keeps a stale message object from being captured while the
   * transcript refreshes underneath the composer.
   */
  const [editingAnchorId, setEditingAnchorId] = useState<string | null>(null);

  const [inputState, setInputState] = useState<{ scope: string | null; value: string }>(() => {
    if (typeof window === 'undefined') {
      return { scope: null, value: '' };
    }
    return {
      scope: draftScope,
      value: draftScope ? readDraftText(draftScope) : '',
    };
  });
  const input = inputState.value;
  // Todo ids and copied attachments saved with this draft. They belong to the
  // same scope as `inputState`; a source draft keeps them through text edits and
  // restores them on a scope switch, so a send can submit the todo it came from.
  const [draftMetaState, setDraftMetaState] = useState<{ scope: string | null; meta: TodoDraftMeta | null }>(() => {
    if (typeof window === 'undefined') {
      return { scope: null, meta: null };
    }
    return { scope: draftScope, meta: draftScope ? readDraftMeta(draftScope) : null };
  });
  // Read at submit time; a source added or detached must apply to the very next
  // send without waiting for a re-render of the submit callback.
  const draftMetaRef = useRef(draftMetaState.meta);
  draftMetaRef.current = draftMetaState.meta;
  const todoSourceIds = draftMetaState.meta?.todoIds ?? [];
  const storedAttachments = draftMetaState.meta?.attachments ?? [];
  // The project todo list opened by the local `/todo` command.
  const [todoDialogOpen, setTodoDialogOpen] = useState(false);
  // Short local confirmation for saving/appending a todo; never a chat turn.
  const [todoNotice, setTodoNotice] = useState<string | null>(null);
  useEffect(() => {
    if (todoNotice !== t('projectTodo.saved', { defaultValue: 'Todo saved' })) return;
    const timer = window.setTimeout(() => setTodoNotice(null), 3000);
    return () => window.clearTimeout(timer);
  }, [todoNotice, t]);
  const [attachedFiles, setAttachedFiles] = useState<File[]>([]);
  // Mirrors the latest attachment list so a share/picker insertion can reject
  // synchronously when the composer is already full, without racing state.
  const attachedFilesRef = useRef<File[]>([]);
  useEffect(() => {
    attachedFilesRef.current = attachedFiles;
  }, [attachedFiles]);
  // Parsed once here; the composer only consumes the boolean so the UI and the
  // submit path can never disagree about what counts as a local command.
  const localTodoCommand = useMemo(() => (
    !editingAnchorId && Boolean(parseComposerTodoCommand(input, {
      hasSources: todoSourceIds.length > 0,
      hasAttachments: attachedFiles.length > 0 || storedAttachments.length > 0,
    }))
  ), [attachedFiles.length, editingAnchorId, input, storedAttachments.length, todoSourceIds.length]);
  // Files the latest attach attempt refused. They never become attachments, so
  // the composer lists them in their own notice; without it a refused file just
  // vanishes from a multi-file pick.
  const [attachmentRejections, setAttachmentRejections] = useState<AttachmentRejection[]>([]);
  const [isTextareaExpanded, setIsTextareaExpanded] = useState(false);
  const [commandModalPayload, setCommandModalPayload] = useState<CommandModalPayload | null>(null);

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const inputHighlightRef = useRef<HTMLDivElement>(null);
  const textareaLineHeightRef = useRef<number | null>(null);
  const lastAutosizedInputRef = useRef<string | null>(null);
  const handleSubmitRef = useRef<
    ((
      event: FormEvent<HTMLFormElement> | MouseEvent | TouchEvent | KeyboardEvent<HTMLTextAreaElement>,
      queuedSubmission?: QueuedDraft,
      submitOptions?: SubmitOptions,
    ) => Promise<void>) | null
  >(null);
  const inputValueRef = useRef(input);
  // Read when a send starts, so the established session reports that send's
  // New Session trigger even if the user clicks New Session while it is out.
  // Written once committed, never from a render React throws away.
  const newSessionTriggerRef = useRef(newSessionTrigger);
  useLayoutEffect(() => {
    newSessionTriggerRef.current = newSessionTrigger;
  }, [newSessionTrigger]);
  // Always the composer's own `sendMessage`, never `useWebSocket()` directly,
  // which throws outside a provider and would break the composer's tests.
  const askSideQuestion = useAskSideQuestion(sendMessage);
  const draftScopeRef = useRef(draftScope);
  const commandTargetRef = useRef({ routeSessionId, boundSessionId: sessionKey });
  useLayoutEffect(() => {
    draftScopeRef.current = draftScope;
    commandTargetRef.current = { routeSessionId, boundSessionId: sessionKey };
  }, [draftScope, routeSessionId, sessionKey]);
  // Edits made while a submit is in progress are counted per draft scope.
  const inputRevisionRef = useRef(new Map<string | null, number>());
  const readInputRevision = useCallback((scope = draftScopeRef.current) => inputRevisionRef.current.get(scope) ?? 0, []);
  // Composition is tracked on `window` in the capture phase rather than on the textarea, so a
  // composition that starts in one field and ends after focus moves still closes cleanly.
  const isComposingRef = useRef(false);
  const lastCompositionEndAtRef = useRef(0);

  useEffect(() => {
    const onStart = () => {
      isComposingRef.current = true;
    };
    const onEnd = () => {
      isComposingRef.current = false;
      lastCompositionEndAtRef.current = performance.now();
    };
    // `blur` does not bubble, but a capture-phase listener on `window` still sees it on the way
    // down — otherwise a composition abandoned by clicking away would stay open forever.
    const onBlur = () => {
      isComposingRef.current = false;
    };
    window.addEventListener('compositionstart', onStart, true);
    window.addEventListener('compositionend', onEnd, true);
    window.addEventListener('blur', onBlur, true);
    return () => {
      window.removeEventListener('compositionstart', onStart, true);
      window.removeEventListener('compositionend', onEnd, true);
      window.removeEventListener('blur', onBlur, true);
    };
  }, []);

  const setInput = useCallback<Dispatch<SetStateAction<string>>>((next) => {
    const scope = draftScopeRef.current;
    inputRevisionRef.current.set(scope, readInputRevision(scope) + 1);
    if (typeof next === 'string') inputValueRef.current = next;
    setInputState((previous) => ({
      scope,
      value: typeof next === 'function' ? next(previous.value) : next,
    }));
  }, [readInputRevision]);
  const submitDraftAction = useCallback(async (action: (text: string) => Promise<boolean>) => {
    const scope = draftScopeRef.current;
    const revision = readInputRevision();
    const text = inputValueRef.current;
    if (!text.trim() || !(await action(text.trim()))) return;

    if (draftScopeRef.current !== scope) {
      if (scope && readInputRevision(scope) === revision && readDraftText(scope) === text) writeDraftText(scope, '');
      return;
    }
    if (readInputRevision() === revision && inputValueRef.current === text) {
      if (scope) writeDraftText(scope, '');
      setInput('');
    }
  }, [readInputRevision, setInput]);

  // Recall writes go through the same pair of stores a send reads: the state
  // (for the render) and inputValueRef (so an immediate Enter submits the
  // recalled text, not a stale value).
  const setInputFromHistory = useCallback((value: string) => {
    setInput(value);
    inputValueRef.current = value;
  }, [setInput]);
  const { recordSentMessage, handleHistoryKeyDown } = useInputHistory({
    setInput: setInputFromHistory,
    textareaRef,
    scope: draftScope,
  });

  // Every message waiting behind the in-flight turn for the open session, in
  // send order. The server dispatches the head and the composer edits the list.
  const [queuedDrafts, setQueuedDrafts] = useState<QueuedDraft[]>(() => {
    if (typeof window === 'undefined' || !sessionKey) {
      return [];
    }
    return restoreQueuedDrafts(sessionKey);
  });
  // Which session the in-memory `queuedDrafts` belong to. On a session switch
  // there is one commit where `sessionKey` already points at the new session
  // while the list still holds the old session's drafts; the persistence
  // effect must not write across that gap.
  const queuedDraftSessionRef = useRef<string | null>(sessionKey);
  // Head-of-queue compatibility for callers that still ask about "the" queued
  // draft (prediction suppression, hints and the control panels).
  const queuedDraft = queuedDrafts[0] ?? null;

  // Persisted user switch for native suggestions, read through the shared
  // preference store so these hooks stay mountable without app providers.
  const composerPredictionsPreference = useComposerPredictionsPreference();
  // Every condition that makes a suggestion inapplicable is combined here so
  // the overlay cannot render a suggestion the composer would not send from.
  const predictionSuppressed = attachedFiles.length > 0 || queuedDrafts.length > 0 || Boolean(editingAnchorId)
    || composerPredictionsBlocked || Boolean(codexControls?.state?.questions.length);
  const composerPrediction = useComposerPrediction({
    enabled: composerPredictionsEligible && composerPredictionsPreference.enabled,
    sessionId: sessionKey,
    prediction: codexControls?.state?.prediction,
    // Native state can arrive before the shared chat activity catches up,
    // including the idle gap between turns of an active Goal.
    busy: isLoading || Boolean(codexControls?.pending)
      || Boolean(codexControls?.state && codexControls.state.phase !== 'idle')
      || codexControls?.state?.goal?.status === 'active',
    suppressed: predictionSuppressed,
    input,
  });

  // Messages this tab sent into a running turn that the agent has not read
  // yet. Each is a card above the composer until its echo reaches the
  // transcript; the run ending without it puts the text back in the composer,
  // and a refusal (the turn had already ended) queues it as the next turn.
  const [pendingSteers, setPendingSteers] = useState<PendingSteer[]>([]);
  // Read by the outcome handler, which the realtime listener calls between
  // renders: a refusal can follow an acceptance before React re-renders.
  // Written only through `updatePendingSteers` below, with the state.
  const pendingSteersRef = useRef(pendingSteers);

  // The route names a conversation this view has not bound yet, or names one
  // while the view still holds another. Shared by normal submits, `/btw`, the
  // send menu's side-question row, and Alt+Enter so no path can deliver into
  // the wrong conversation or lose what the user typed once the route binds.
  const refuseUnresolvedRouteSession = useCallback(
    (): boolean => {
      const { routeSessionId, boundSessionId } = commandTargetRef.current;
      if (!routeSessionId || boundSessionId === routeSessionId) {
        return false;
      }
      addMessage({
        type: 'error',
        content: t('input.routeSessionUnresolved'),
        timestamp: new Date(),
      });
      return true;
    },
    [addMessage, t],
  );

  const handleBuiltInCommand = useCallback(
    (result: CommandExecutionResult) => {
      const { action, data } = result;
      switch (action) {
        case 'help':
          setCommandModalPayload({
            kind: 'help',
            data: (data || {}) as HelpCommandData,
          });
          break;

        case 'models':
          setCommandModalPayload({
            kind: 'models',
            data: (data || {}) as ModelCommandData,
          });
          break;

        case 'cost': {
          setCommandModalPayload({
            kind: 'cost',
            data: (data || {}) as CostCommandData,
          });
          break;
        }

        case 'status': {
          setCommandModalPayload({
            kind: 'status',
            data: (data || {}) as StatusCommandData,
          });
          break;
        }

        case 'memory':
          if (data.error) {
            addMessage({
              type: 'assistant',
              content: `Warning: ${data.message}`,
              timestamp: Date.now(),
            });
          } else {
            addMessage({
              type: 'assistant',
              content: `${data.message}\n\nPath: \`${data.path}\``,
              timestamp: Date.now(),
            });
            if (data.exists && onFileOpen) {
              onFileOpen(data.path);
            }
          }
          break;

        case 'config':
          onShowSettings?.();
          break;

        case 'clear':
          onClearContext?.();
          break;

        default:
          console.warn('Unknown built-in command action:', action);
      }
    },
    [onClearContext, onFileOpen, onShowSettings, addMessage],
  );

  const closeCommandModal = useCallback(() => {
    setCommandModalPayload(null);
  }, []);

  const handleCustomCommand = useCallback(async (
    result: CommandExecutionResult,
    isCurrentTarget: () => boolean,
  ) => {
    const { content, hasBashCommands } = result;

    if (hasBashCommands) {
      const confirmed = window.confirm(
        'This command contains bash commands that will be executed. Do you want to proceed?',
      );
      if (!confirmed) {
        addMessage({
          type: 'assistant',
          content: 'Command execution cancelled',
          timestamp: Date.now(),
        });
        return;
      }
    }

    const commandContent = content || '';
    setInput(commandContent);
    inputValueRef.current = commandContent;

    // Defer submit to next tick so the command text is reflected in UI before dispatching.
    // The expanded body is the message itself: it skips slash-command interception.
    setTimeout(() => {
      if (isCurrentTarget() && inputValueRef.current === commandContent && handleSubmitRef.current) {
        handleSubmitRef.current(createFakeSubmitEvent(), undefined, { skipCommandInterception: true });
      }
    }, 0);
  }, [addMessage, setInput]);

  const executeCommand = useCallback(
    async (command: SlashCommand, rawInput?: string, options?: { preserveInput?: boolean }) => {
      const effectiveInput = rawInput ?? input;
      if (!command || !selectedProject || refuseUnresolvedRouteSession()) {
        return;
      }
      // A draft linked to project todos keeps its body literal: running any
      // command here would overwrite or clear the todo text while the send
      // still carries its todo ids. Stored attachments alone are not a source.
      if ((draftMetaRef.current?.todoIds.length ?? 0) > 0) {
        setTodoNotice(t('projectTodo.sourceActionsHint', {
          defaultValue: 'Linked todos support send, queue, or insert into the current task',
        }));
        return;
      }
      const scope = draftScopeRef.current;
      const originalInput = inputValueRef.current;
      const route = commandTargetRef.current.routeSessionId;
      const isCurrentTarget = () => draftScopeRef.current === scope
        && commandTargetRef.current.routeSessionId === route;

      try {
        // Everything typed after the command name is its argument text, line
        // breaks included (`[\s\S]`, unlike `.`), trimmed as the Claude Code CLI
        // does. `$ARGUMENTS` gets it verbatim; `$1`, `$2`, … get its tokens.
        // The name must open the input and end at whitespace or the end: a pick
        // from the slash menu passes the whole composer, where the name may
        // appear later or inside a longer word ("see /echo2 …" has no arguments).
        const commandMatch = effectiveInput
          .trimStart()
          .match(new RegExp(`^${escapeRegExp(command.name)}(?=\\s|$)([\\s\\S]*)`));
        const rawArgs = commandMatch ? commandMatch[1].trim() : '';
        const args = rawArgs ? rawArgs.split(/\s+/) : [];

        // The `/api/commands/execute` context sends `projectId` now instead of
        // a folder-derived project name; the path is still included verbatim.
        const context = {
          projectPath: selectedProject.fullPath || selectedProject.path,
          projectId: selectedProject.projectId,
          sessionId: sessionKey,
          provider,
          model: currentProviderModel,
          tokenUsage: tokenBudget,
        };

        const response = await api.commands.execute({
          commandName: command.name,
          commandPath: command.path,
          args,
          rawArgs,
          context,
        });

        if (!response.ok) {
          let errorMessage = `Failed to execute command (${response.status})`;
          try {
            const errorData = await response.json();
            errorMessage = errorData?.message || errorData?.error || errorMessage;
          } catch {
            // Ignore JSON parse failures and use fallback message.
          }
          throw new Error(errorMessage);
        }

        const result = (await response.json()) as CommandExecutionResult;
        if (!isCurrentTarget()) {
          if (scope && result.type === 'custom') {
            const saved = readDraftText(scope);
            if (!saved || saved === originalInput) writeDraftText(scope, result.content || '');
          }
          return;
        }
        if (result.type === 'builtin') {
          handleBuiltInCommand(result);
          if (!options?.preserveInput) {
            setInput('');
            inputValueRef.current = '';
          }
        } else if (result.type === 'custom') {
          await handleCustomCommand(result, isCurrentTarget);
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Unknown error';
        console.error('Error executing command:', error);
        addMessage({
          type: 'assistant',
          content: `Error executing command: ${message}`,
          timestamp: Date.now(),
        });
      }
    },
    [
      currentProviderModel,
      handleBuiltInCommand,
      handleCustomCommand,
      input,
      provider,
      refuseUnresolvedRouteSession,
      selectedProject,
      sessionKey,
      setInput,
      addMessage,
      t,
      tokenBudget,
    ],
  );

  const showCostModal = useCallback(() => {
    executeCommand(
      {
        name: '/cost',
        description: 'Display token usage information',
        namespace: 'builtin',
        metadata: { type: 'builtin' },
      } as SlashCommand,
      '/cost',
      { preserveInput: true },
    );
  }, [executeCommand]);

  const {
    slashCommands,
    slashCommandsCount,
    filteredCommands,
    frequentCommands,
    commandQuery,
    showCommandMenu,
    selectedCommandIndex,
    resetCommandMenuState,
    handleCommandSelect,
    handleToggleCommandMenu,
    handleCommandInputChange,
    handleCommandMenuKeyDown,
  } = useSlashCommands({
    selectedProject,
    provider,
    goalsEnabled: codexControls?.goalsEnabled,
    compactEnabled: codexControls?.state?.runtime !== 'sdk',
    input,
    setInput,
    textareaRef,
    onExecuteCommand: executeCommand,
  });

  /** Applies todo sources for one scope and mirrors them into the draft store. */
  const applyDraftMeta = useCallback((scope: string | null, meta: TodoDraftMeta | null) => {
    draftMetaRef.current = meta;
    setDraftMetaState({ scope, meta });
    if (scope) writeDraftMeta(scope, meta);
  }, []);

  /**
   * Clears the todo source link but keeps the text and every attachment it
   * added. Stored attachments with no todo ids are ordinary draft files, so
   * the meta becomes null only when nothing at all is left.
   */
  const detachTodoSource = useCallback(() => {
    const current = draftMetaRef.current;
    const meta = current && current.attachments.length > 0
      ? { todoIds: [], attachments: current.attachments }
      : null;
    applyDraftMeta(draftScopeRef.current, meta);
    setTodoNotice(null);
  }, [applyDraftMeta]);

  /**
   * Clears the composer's current input — text and todo sources — while leaving
   * its queue untouched. Used after a send, queue or successful todo save.
   */
  const clearComposerDraft = useCallback((scope: string | null) => {
    // Only the composer actually open for this scope owns the ref and the
    // rendered meta; a scope switched away from is cleared in the store alone,
    // so a background send cannot empty the chat opened since.
    if (!scope || scope === draftScopeRef.current) {
      draftMetaRef.current = null;
      setDraftMetaState({ scope, meta: null });
    }
    if (scope) clearDraftInput(scope);
  }, []);

  /** Queue and steer may finish after the route changes but before the bound session changes. */
  const clearSubmittedDraftInput = useCallback(
    (submitted: SubmittedDraft) => {
      const { scope, revision, text } = submitted;
      if (scope === draftScopeRef.current) {
        if (readInputRevision(scope) !== revision || inputValueRef.current !== text) return;
        setInput('');
        setAttachmentRejections([]);
        resetCommandMenuState();
        setIsTextareaExpanded(false);
        if (textareaRef.current) textareaRef.current.style.height = 'auto';
        clearComposerDraft(scope);
        return;
      }
      // Only clear the text and sources this submission took from the previous chat.
      if (!scope) return;
      if (readInputRevision(scope) === revision && readDraftText(scope) === text) {
        writeDraftText(scope, '');
      }
      const meta = readDraftMeta(scope);
      if (!meta) return;
      // Stored descriptors carry no id: the values that identify one are its
      // own fields, so the submitted set is compared as those serialized values.
      const submittedAttachments = new Set(submitted.attachments.map((attachment) => JSON.stringify(attachment)));
      const unchanged = meta.todoIds.every((id) => submitted.todoIds.includes(id))
        && meta.attachments.every((attachment) => submittedAttachments.has(JSON.stringify(attachment)));
      if (unchanged) {
        writeDraftMeta(scope, null);
      }
    },
    [clearComposerDraft, readInputRevision, resetCommandMenuState, setInput],
  );

  /** Removes one copied todo attachment from the draft, dropping the source when nothing is left. */
  const removeStoredTodoAttachment = useCallback((index: number) => {
    const current = draftMetaRef.current;
    if (!current) return;
    const attachments = current.attachments.filter((_, position) => position !== index);
    const meta = current.todoIds.length > 0 || attachments.length > 0
      ? { todoIds: current.todoIds, attachments }
      : null;
    applyDraftMeta(draftScopeRef.current, meta);
  }, [applyDraftMeta]);

  /**
   * Saves the composer text and its current files/stored attachments as a
   * project todo. Nothing is cleared and no session is touched until the
   * server accepts it; a failure keeps every part of the input intact.
   */
  const createProjectTodo = useCallback(async (content: string): Promise<boolean> => {
    const project = selectedProject;
    const scope = draftScopeRef.current;
    if (!project) return false;
    const files = attachedFilesRef.current;
    const stored = draftMetaRef.current?.attachments ?? [];
    const formData = new FormData();
    formData.append('content', content);
    files.forEach((file) => formData.append('files', file));
    if (stored.length > 0) formData.append('storedAttachments', JSON.stringify(stored));
    try {
      const response = await api.todos.create(project.projectId, formData);
      if (!response.ok) throw new Error(`Todo save failed (${response.status})`);
    } catch (error) {
      console.error('Failed to save project todo:', error);
      addMessage({
        type: 'error',
        content: t('projectTodo.saveFailed', { defaultValue: 'Failed to save the todo. Your input is kept.' }),
        timestamp: new Date(),
      });
      return false;
    }
    if (draftScopeRef.current !== scope) return true;
    setInput('');
    inputValueRef.current = '';
    setAttachedFiles([]);
    setAttachmentRejections([]);
    draftMetaRef.current = null;
    setDraftMetaState({ scope, meta: null });
    resetCommandMenuState();
    setIsTextareaExpanded(false);
    if (textareaRef.current) textareaRef.current.style.height = 'auto';
    // A save is a send-like action: clear the draft's text and sources, but
    // leave its pending queue alone.
    if (scope) clearDraftInput(scope);
    setTodoNotice(t('projectTodo.saved', { defaultValue: 'Todo saved' }));
    return true;
  }, [addMessage, resetCommandMenuState, selectedProject, setInput, t]);

  /**
   * Appends one selected todo's prepared text and attachments to the composer.
   * Rejects duplicates and anything that would exceed the attachment cap, so
   * the current input is never partially replaced.
   */
  const selectProjectTodo = useCallback(async (todo: ProjectTodo): Promise<boolean> => {
    const project = selectedProject;
    const scope = draftScopeRef.current;
    if (!project || todo.projectId !== project.projectId) return false;
    const current = draftMetaRef.current;
    if (current?.todoIds.includes(todo.id)) {
      // Idempotent: show the notice, focus what is already there and close the
      // list. Nothing is inserted twice and nothing is marked submitted.
      setTodoNotice(t('projectTodo.alreadyAdded', { defaultValue: 'This todo is already in the current input.' }));
      setTodoDialogOpen(false);
      textareaRef.current?.focus();
      return true;
    }
    try {
      const prepared = await api.todos.prepare(project.projectId, [todo.id]);
      if (!prepared.ok) throw new Error(`Prepare failed (${prepared.status})`);
      const body = await prepared.json() as { draft?: PreparedProjectTodo };
      if (!body.draft) throw new Error('No prepared draft returned.');
      // The project or session may have changed while the request was in flight.
      if (draftScopeRef.current !== scope) return false;
      // One atomic check over the final composer: existing stored descriptors
      // plus the prepared ones plus the browser files already attached.
      const appended = appendPreparedTodo(
        { text: inputValueRef.current, meta: draftMetaRef.current },
        body.draft,
        attachedFilesRef.current.length,
      );
      if (!appended) {
        setTodoNotice(t('projectTodo.attachmentLimit', { defaultValue: 'Up to 10 files, 10 MB each.' }));
        return false;
      }
      setInput(appended.text);
      inputValueRef.current = appended.text;
      // Persist the text before notifying about the sources, so the draft
      // subscription cannot restore the pre-append text over it.
      if (scope) writeDraftText(scope, appended.text);
      applyDraftMeta(scope, appended.meta);
      setTodoDialogOpen(false);
      setTodoNotice(null);
      textareaRef.current?.focus();
      return true;
    } catch (error) {
      console.error('Failed to append project todo:', error);
      addMessage({
        type: 'error',
        content: t('projectTodo.appendFailed', { defaultValue: 'Failed to add the todo. Try again.' }),
        timestamp: new Date(),
      });
      return false;
    }
  }, [addMessage, applyDraftMeta, selectedProject, setInput, t]);

  const {
    showFileDropdown,
    filteredFiles,
    selectedFileIndex,
    renderInputWithMentions,
    selectFile,
    setCursorPosition,
    handleFileMentionsKeyDown,
  } = useFileMentions({
    selectedProject,
    input,
    setInput,
    textareaRef,
  });

  const syncInputOverlayScroll = useCallback((target: HTMLTextAreaElement) => {
    if (!inputHighlightRef.current || !target) {
      return;
    }
    inputHighlightRef.current.scrollTop = target.scrollTop;
    inputHighlightRef.current.scrollLeft = target.scrollLeft;
  }, []);

  const resizeTextarea = useCallback((target: HTMLTextAreaElement) => {
    target.style.height = 'auto';
    const nextHeight = Math.max(22, target.scrollHeight);
    target.style.height = `${nextHeight}px`;

    let lineHeight = textareaLineHeightRef.current;
    if (!lineHeight) {
      lineHeight = parseInt(window.getComputedStyle(target).lineHeight);
      textareaLineHeightRef.current = Number.isFinite(lineHeight) ? lineHeight : 24;
    }

    const expanded = nextHeight > (textareaLineHeightRef.current || 24) * 2;
    setIsTextareaExpanded((previous) => previous === expanded ? previous : expanded);
    lastAutosizedInputRef.current = target.value;
  }, []);

  /** Adds files through the composer's existing size/count rules and returns the ones actually accepted. */
  const handleAttachmentFiles = useCallback((files: File[]): File[] => {
    const accepted: File[] = [];
    const rejections: AttachmentRejection[] = [];
    // Stored todo attachments count toward the same cap as browser files.
    const storedCount = draftMetaRef.current?.attachments.length ?? 0;
    let freeSlots = Math.max(0, MAX_CHAT_ATTACHMENT_COUNT - attachedFilesRef.current.length - storedCount);

    files.forEach((file) => {
      if (!file || typeof file !== 'object') {
        console.warn('Invalid file object:', file);
        return;
      }
      const fileName = file.name || 'Unknown file';
      if (file.size > MAX_CHAT_ATTACHMENT_SIZE_BYTES) {
        rejections.push({ fileName, reason: 'too-large' });
        return;
      }
      if (freeSlots === 0) {
        rejections.push({ fileName, reason: 'too-many' });
        return;
      }
      freeSlots -= 1;
      accepted.push(file);
    });

    setAttachmentRejections(rejections);
    if (accepted.length > 0) {
      attachedFilesRef.current = [...attachedFilesRef.current, ...accepted].slice(0, MAX_CHAT_ATTACHMENT_COUNT);
      setAttachedFiles((previous) => [...previous, ...accepted].slice(0, MAX_CHAT_ATTACHMENT_COUNT));
    }

    return accepted;
  }, []);

  const dismissAttachmentRejections = useCallback(() => {
    setAttachmentRejections([]);
  }, []);

  const handlePaste = useCallback(
    (event: ClipboardEvent<HTMLTextAreaElement>) => {
      const items = Array.from(event.clipboardData.items);

      // One call for the whole paste: the free-slot count is read once per call,
      // so attaching the images one by one would let a paste overfill the composer.
      const pastedImages = items
        .filter((item) => item.type.startsWith('image/'))
        .map((item) => item.getAsFile())
        .filter((file): file is File => file !== null);
      if (pastedImages.length > 0) {
        handleAttachmentFiles(pastedImages);
        return;
      }

      if (items.length === 0 && event.clipboardData.files.length > 0) {
        const files = Array.from(event.clipboardData.files);
        const imageFiles = files.filter((file) => file.type.startsWith('image/'));
        if (imageFiles.length > 0) {
          handleAttachmentFiles(imageFiles);
        }
      }
    },
    [handleAttachmentFiles],
  );

  // No `maxSize` / `maxFiles` here: react-dropzone would set those files aside
  // before `onDrop` (and `maxFiles` refuses the whole drop, not just the extra
  // files), so `handleAttachmentFiles` applies both limits itself and reports them.
  const { getRootProps, getInputProps, isDragActive, open } = useDropzone({
    onDrop: (acceptedFiles) => handleAttachmentFiles(acceptedFiles),
    noClick: true,
    noKeyboard: true,
  });

  // Android sends picked files through the same add-files path as drop, paste
  // and the browser picker; cancelling either picker resolves quietly.
  const openAttachmentPicker = useCallback(() => {
    const bridge = getAndroidBridge();
    if (!bridge) {
      open();
      return;
    }

    void (async () => {
      try {
        const picked = await bridge.pickFiles({
          multiple: true,
          maxBytes: MAX_CHAT_ATTACHMENT_SIZE_BYTES,
          maxFiles: MAX_CHAT_ATTACHMENT_COUNT,
        });
        if (picked.length === 0) {
          return;
        }

        handleAttachmentFiles(picked.map((file) => (
          new File([file.blob], file.name, { type: file.mimeType })
        )));
      } catch (error) {
        if (isAndroidBridgeErrorCode(error, 'CANCELLED')) {
          return;
        }
        console.error('[Composer] Android file picker failed:', error);
      }
    })();
  }, [handleAttachmentFiles, open]);

  // Snapshot of everything `chat.send` needs beyond the text itself. Built at
  // send time for immediate sends and at queue time for queued ones, so a
  // queued message keeps the provider settings it was composed under even if
  // it is later dispatched outside this composer (app-level auto-send).
  const codexMode = codexControls?.state?.mode;
  // A suggestion is requested only for a turn this composer explicitly opts in
  // on: Codex native app-server, advertised support, and the persisted switch.
  // Captured per send so a queued message keeps the choice it was composed with.
  const composerPredictions = composerPredictionsEligible && composerPredictionsPreference.enabled;
  const buildSendOptions = useCallback((currentInput: string, todoIdsOverride?: string[]): QueuedSendOptions => {
    const getToolsSettings = () => readUserPreference(
      PROVIDER_PERMISSION_PREFERENCE_KEYS[provider],
      {
        allowedTools: [],
        disallowedTools: [],
        skipPermissions: false,
      },
    );

    const toolsSettings = getToolsSettings();
    // A caller that already snapshotted the submission's sources passes them in;
    // reading the live draft here would lose them after a scope migration.
    const todoIds = todoIdsOverride ?? draftMetaRef.current?.todoIds ?? [];
    return {
      ...(provider === 'codex' && codexMode ? { collaborationMode: codexMode } : {}),
      // Explicit per-turn opt-in; the backend never requests a prediction for a
      // turn that did not carry it, and other providers ignore it entirely.
      ...(provider === 'codex' ? { composerPredictions } : {}),
      model: currentProviderModel,
      effort: currentProviderEffort,
      permissionMode: resolvePermissionModeForProvider(provider, permissionMode),
      toolsSettings,
      skipPermissions: toolsSettings?.skipPermissions || false,
      sessionSummary: getNotificationSessionSummary(selectedSession, currentInput),
      // Canonical todo sources for the send that consumes this draft; only a
      // server-side acceptance may mark them submitted.
      ...(todoIds.length > 0 ? { todoIds } : {}),
    };
  }, [
    codexMode,
    composerPredictions,
    currentProviderEffort,
    currentProviderModel,
    permissionMode,
    provider,
    resolvePermissionModeForProvider,
    selectedSession,
  ]);

  // Read at send time through a ref: the map changes on every poll, and a
  // submit handler rebuilt that often would re-render the whole composer.
  const processingSessionsRef = useRef(processingSessions);
  useEffect(() => {
    processingSessionsRef.current = processingSessions;
  }, [processingSessions]);

  // Sending over background work asks first. The dialog is rendered by the
  // composer; the submit awaits the user's choice through this resolver.
  const [backgroundSendPrompt, setBackgroundSendPrompt] = useState<BackgroundSendPrompt | null>(null);
  const backgroundSendResolverRef = useRef<((choice: BackgroundSendChoice) => void) | null>(null);

  const askBeforeSendingOverBackgroundWork = useCallback(
    (work: string[], canQueue = true) => new Promise<BackgroundSendChoice>((resolve) => {
      // Only one prompt at a time: a stale one is answered "cancel".
      backgroundSendResolverRef.current?.('cancel');
      backgroundSendResolverRef.current = resolve;
      setBackgroundSendPrompt({ work, ...(canQueue ? {} : { canQueue: false }) });
    }),
    [],
  );

  const resolveBackgroundSendPrompt = useCallback((choice: BackgroundSendChoice) => {
    const resolve = backgroundSendResolverRef.current;
    backgroundSendResolverRef.current = null;
    setBackgroundSendPrompt(null);
    resolve?.(choice);
  }, []);

  // A choice belongs to the conversation that opened it. Leaving that draft
  // scope (or unmounting) cancels the pending send without touching another draft.
  useEffect(() => () => {
    resolveBackgroundSendPrompt('cancel');
  }, [draftScope, resolveBackgroundSendPrompt]);

  // A side question never touches the session: on a successful ask, the
  // typed text is cleared the same way a sent message is, without the parts
  // (queued draft, session processing) that belong only to an actual turn.
  // A side question cannot carry attachments, so they are left untouched — unlike a real
  // send, which takes them. Called only when `askSideQuestion` returned
  // `true`; a refusal (no connection) leaves the text in place too, so the
  // user does not lose what they typed.
  //
  // Also ends edit mode, matching `cancelEditMessage`: a side question asked
  // while editing a sent message must not leave `editingAnchorId` set over
  // the now-empty composer, which previously turned the next plain send into
  // a `chat.edit-send` that replaced the edited turn and everything after it.
  //
  // `scope` is the chat the question was typed in: a send that waited for an
  // upload can be answered from the background-work dialog after a chat
  // switch, and the chat open by then keeps its text. The chat left keeps text edited since, too.
  const clearComposerAfterSideQuestion = useCallback((text: string, scope: string | null = draftScopeRef.current) => {
    if (scope !== draftScopeRef.current) {
      if (scope && readDraftText(scope) === text) {
        writeDraftText(scope, '');
      }
      return;
    }
    if (scope) {
      writeDraftText(scope, '');
    }
    setInput('');
    inputValueRef.current = '';
    setEditingAnchorId(null);
    resetCommandMenuState();
    setIsTextareaExpanded(false);
    if (textareaRef.current) {
      textareaRef.current.style.height = 'auto';
    }
  }, [resetCommandMenuState, setInput]);

  // Shared by the `/btw` command, Option/Alt+Enter, the background-send
  // dialog's side question choice and the send menu's side question row: all
  // ask the same way and clear the composer the same way on success, and
  // refuse the same way when there is nothing to ask it on — no connection,
  // no provider support, or (a brand-new chat) no session yet.
  const askSideQuestionAndClear = useCallback(
    (sessionId: string | null, text: string, scope?: string | null) => {
      if (refuseUnresolvedRouteSession()) {
        return;
      }
      if (!supportsSideQuestions) {
        addMessage({
          type: 'error',
          content: t('sideQuestion.unsupported'),
          timestamp: Date.now(),
        });
        return;
      }
      if (!sessionId) {
        addMessage({
          type: 'error',
          content: t('sideQuestion.noSession'),
          timestamp: Date.now(),
        });
        return;
      }
      if (askSideQuestion(sessionId, text, { model: currentProviderModel }, isConnected)) {
        clearComposerAfterSideQuestion(text, scope);
      }
    },
    [addMessage, askSideQuestion, clearComposerAfterSideQuestion, currentProviderModel, isConnected, refuseUnresolvedRouteSession, supportsSideQuestions, t],
  );

  // Shown in the transcript and reused by the store refusal, so the cap is
  // explained in the user's language.
  const queueFullMessage = t('input.hintText.queueFull', {
    count: MAX_QUEUED_MESSAGES,
    defaultValue: 'Queue is full ({{count}}). Send or delete one first',
  });

  // Persist a message to send "when this finishes" and append it to the
  // ordered queue. Used while a turn is in flight and when the user chooses to
  // queue behind background work. Attachments must already be uploaded.
  const queueMessage = useCallback(
    async (
      draft: QueuedDraft,
      queuedSessionKey: string | null,
      submitted: SubmittedDraft | null,
    ): Promise<boolean> => {
      // Reuse one ticket across the synchronous write, UI state and persistence effect.
      const queueId = draft.id ?? createUuid();
      const durableDraft = { ...draft, id: queueId };
      const queuedTodoIds = Array.isArray(durableDraft.options?.todoIds)
        ? durableDraft.options.todoIds.filter((id): id is string => typeof id === 'string')
        : durableDraft.todoIds;
      let save: Promise<void> | null = null;
      if (queuedSessionKey) {
        try {
          // Write the claim ticket synchronously after upload; this closes the
          // gap before React's persistence effect runs.
          save = writeQueuedMessage(queuedSessionKey, {
            id: queueId,
            content: durableDraft.content,
            options: durableDraft.options,
            attachments: durableDraft.uploadedAttachments,
          });
        } catch (error) {
          // The store enforces the same cap as the server. Keep the message in
          // the composer: nothing was queued, so nothing may be cleared.
          if (error instanceof QueueLimitError) {
            addMessage({ type: 'error', content: queueFullMessage, timestamp: new Date() });
            return false;
          }
          throw error;
        }
      }

      // Attachments are not kept per chat: the queued ones leave even when
      // another chat is open now, or a send from there would take them along.
      // A refused steer already left the composer and has no draft to clear.
      if (submitted) {
        setAttachedFiles((files) => files.filter((file) => !durableDraft.attachments.includes(file)));
        clearSubmittedDraftInput(submitted);
      }

      // Recorded under the session the message was queued FOR, and before
      // the session-switch return below — the queued text must be
      // recallable even when it dispatches without this composer.
      recordSentMessage(durableDraft.content, queuedSessionKey);

      // The server owns dispatch after persistence. If the user changed
      // sessions during upload, the durable record is already enough; do
      // not attach its UI card to the newly opened composer.
      const stillOpen = !queuedSessionKey || draftScopeRef.current === queuedSessionKey;
      if (stillOpen) {
        queuedDraftSessionRef.current = queuedSessionKey;
        setQueuedDrafts((previous) => {
          const index = previous.findIndex((entry) => entry.id === queueId);
          if (index < 0) {
            return [...previous, durableDraft];
          }
          const next = [...previous];
          next[index] = durableDraft;
          return next;
        });
      }

      if (!save) {
        return true;
      }
      try {
        await save;
        return true;
      } catch (error) {
        if (!(error instanceof DraftSaveError
          && error.scope === queuedSessionKey
          && error.code === 'RESIDENT_HISTORY_CLEANING')) {
          return true;
        }
        if (queuedSessionKey) {
          discardQueuedMessage(queuedSessionKey, queueId);
        }
        if (stillOpen) {
          setQueuedDrafts((previous) => previous.filter((entry) => entry.id !== queueId));
        }
        const restoreScope = queuedSessionKey ?? draftScopeRef.current;
        if (restoreScope) {
          rejectChatSend({
            sessionId: restoreScope,
            clientMessageId: queueId,
            content: durableDraft.content,
            options: durableDraft.options ?? {},
            files: durableDraft.attachments,
            attachments: durableDraft.uploadedAttachments ?? [],
            ...(queuedTodoIds?.length ? { todoIds: queuedTodoIds } : {}),
          });
        }
        addMessage({ type: 'error', content: error.message, timestamp: new Date() }, queuedSessionKey);
        return false;
      }
    },
    [addMessage, clearSubmittedDraftInput, queueFullMessage, recordSentMessage],
  );

  // Every change to the pending steers goes through here so the ref the
  // outcome handler reads is never behind the state.
  const updatePendingSteers = useCallback((update: (current: PendingSteer[]) => PendingSteer[]) => {
    const next = update(pendingSteersRef.current);
    pendingSteersRef.current = next;
    setPendingSteers(next);
  }, []);

  // Sends a message into the session's running turn (`chat.steer`): the agent
  // reads it at its next tool call, without the turn stopping. It leaves the
  // composer at once, as a sent message does, and waits as a card until the
  // agent reads it. Attachments must already be uploaded.
  const steerIntoRunningTurn = useCallback(
    (message: { content: string; attachments: File[]; uploadedAttachments: unknown[]; todoIds?: string[] }, steerSessionKey: string, submitted: SubmittedDraft) => {
      const messageId = createSteerMessageId();
      updatePendingSteers((current) => [...current, {
        messageId,
        sessionKey: steerSessionKey,
        content: message.content,
        attachments: message.attachments,
        uploadedAttachments: message.uploadedAttachments,
        ...(message.todoIds?.length ? { todoIds: message.todoIds } : {}),
        status: 'sending',
      }]);
      sendMessage({
        type: 'chat.steer',
        sessionId: steerSessionKey,
        messageId,
        content: message.content,
        options: {
          attachments: message.uploadedAttachments,
          ...(message.todoIds?.length ? { todoIds: message.todoIds } : {}),
        },
      });
      recordSentMessage(message.content, steerSessionKey);
      // Attachments are not kept per chat: the steered ones leave even when another chat is open now.
      setAttachedFiles((files) => files.filter((file) => !message.attachments.includes(file)));

      clearSubmittedDraftInput(submitted);
    },
    [clearSubmittedDraftInput, recordSentMessage, sendMessage, updatePendingSteers],
  );

  /**
   * Settles a steered message as the realtime handler reports on it. Used by
   * ChatInterface, which hands it to the realtime handler.
   */
  const handleSteerOutcome = useCallback(
    (_sessionId: string, messageId: string, outcome: SteerOutcome) => {
      if (outcome === 'delivered') {
        if (pendingSteersRef.current.some((steer) => isEchoOfSteer(messageId, steer.messageId))) {
          updatePendingSteers((current) => current.filter((steer) => !isEchoOfSteer(messageId, steer.messageId)));
        }
        return;
      }

      const steer = pendingSteersRef.current.find((candidate) => candidate.messageId === messageId);
      if (!steer) {
        return;
      }
      if (outcome === 'accepted') {
        updatePendingSteers((current) => current.map((candidate) => (
          candidate.messageId === messageId ? { ...candidate, status: 'accepted' } : candidate
        )));
        return;
      }
      if (outcome === 'rejected') {
        updatePendingSteers((current) => current.filter((candidate) => candidate.messageId !== messageId));
        rejectChatSend({
          sessionId: steer.sessionKey,
          clientMessageId: steer.messageId,
          content: steer.content,
          options: { clientMessageId: steer.messageId },
          files: steer.attachments,
          attachments: steer.uploadedAttachments,
          ...(steer.todoIds?.length ? { todoIds: steer.todoIds } : {}),
        });
        return;
      }

      // Refused: the turn had already ended when it arrived. The user meant it
      // for this conversation now, so it goes out as the next turn — the
      // queue sends it as soon as the session is idle, which it about is.
      updatePendingSteers((current) => current.filter((candidate) => candidate.messageId !== messageId));
      void queueMessage({
        content: steer.content,
        attachments: steer.attachments,
        uploadedAttachments: steer.uploadedAttachments,
        options: {
          // The refused steer carries its own sources; the live draft may
          // already belong to a different message.
          ...buildSendOptions(steer.content, steer.todoIds ?? []),
          ...(steer.todoIds?.length ? { todoIds: steer.todoIds } : {}),
        },
      }, steer.sessionKey, null);
    },
    [buildSendOptions, queueMessage, updatePendingSteers],
  );

  // The run ended with a steered message the server took but the agent never
  // read — the user stopped the run, or it failed. Nothing will send it now,
  // so it goes back into the composer (ahead of anything typed since) rather
  // than vanishing or being sent behind the user's back after a stop.
  const wasLoadingRef = useRef(isLoading);
  useEffect(() => {
    const wasLoading = wasLoadingRef.current;
    wasLoadingRef.current = isLoading;
    if (!wasLoading || isLoading || !sessionKey) {
      return;
    }
    const unread = pendingSteersRef.current.filter(
      (steer) => steer.sessionKey === sessionKey && steer.status === 'accepted',
    );
    if (unread.length === 0) {
      return;
    }
    updatePendingSteers((current) => current.filter((steer) => !unread.includes(steer)));
    const restored = [...unread.map((steer) => steer.content), inputValueRef.current]
      .filter((part) => part.trim())
      .join('\n\n');
    setInput(restored);
    inputValueRef.current = restored;
    setAttachedFiles((current) => [
      // An accepted-but-unread steer restores its descriptors when it has them
      // (see the meta merge below) and only falls back to its browser files
      // when it never uploaded any; restoring both would upload a second copy.
      ...unread.flatMap((steer) => (steer.uploadedAttachments.length > 0 ? [] : steer.attachments)),
      ...current,
    ]);
    writeDraftText(sessionKey, restored);
    // The unread steers still belong to this draft: keep their todo sources and
    // uploaded descriptors so the next send or queue can submit them.
    const unreadTodoIds = [...new Set(unread.flatMap((steer) => steer.todoIds ?? []))];
    const unreadAttachments = unread.flatMap((steer) => steer.uploadedAttachments) as ChatAttachment[];
    if (unreadTodoIds.length > 0 || unreadAttachments.length > 0) {
      const previousMeta = draftMetaRef.current;
      applyDraftMeta(sessionKey, {
        todoIds: [...new Set([...(previousMeta?.todoIds ?? []), ...unreadTodoIds])],
        attachments: [...(previousMeta?.attachments ?? []), ...unreadAttachments],
      });
    }
  }, [applyDraftMeta, isLoading, sessionKey, setInput, updatePendingSteers]);

  // Cards belong to the session they were sent into; switching away drops
  // them (the messages themselves are already the run's, on the server).
  useEffect(() => {
    if (pendingSteersRef.current.some((steer) => steer.sessionKey !== sessionKey)) {
      updatePendingSteers((current) => current.filter((steer) => steer.sessionKey === sessionKey));
    }
  }, [sessionKey, updatePendingSteers]);

  // Only the open session's cards are shown.
  const visiblePendingSteers = useMemo(
    () => pendingSteers.filter((steer) => steer.sessionKey === sessionKey),
    [pendingSteers, sessionKey],
  );

  const submitMessage = useCallback(
    async (
      event: FormEvent<HTMLFormElement> | MouseEvent | TouchEvent | KeyboardEvent<HTMLTextAreaElement>,
      queuedSubmission?: QueuedDraft,
      submitOptions?: SubmitOptions,
    ) => {
      event.preventDefault();
      const sendNewSessionTrigger = newSessionTriggerRef.current;
      let currentInput = queuedSubmission?.content ?? inputValueRef.current;
      const currentAttachments = queuedSubmission?.attachments ?? attachedFiles;
      const previouslyUploadedAttachments = queuedSubmission?.uploadedAttachments ?? [];
      // Snapshot this submission's todo sources before any await or draft-scope
      // migration clears the live meta; reading it again after that would
      // silently drop the sources. A queued entry owns its sources in its own
      // persisted options.
      const queuedTodoIds = queuedSubmission?.options?.todoIds;
      const submissionTodoIds = queuedSubmission
        ? (Array.isArray(queuedTodoIds) ? queuedTodoIds.filter((id): id is string => typeof id === 'string') : [])
        : [...(draftMetaRef.current?.todoIds ?? [])];
      const hasTodoSources = submissionTodoIds.length > 0;
      // Stored descriptors belong to the draft being edited; a queued entry that
      // is merely being re-dispatched must never inherit them.
      const draftStoredAttachments: ChatAttachment[] = queuedSubmission
        ? []
        : (draftMetaRef.current?.attachments ?? []);
      if (
        (
          !currentInput.trim()
          && currentAttachments.length === 0
          && previouslyUploadedAttachments.length === 0
          && (queuedSubmission ? true : (draftMetaRef.current?.attachments.length ?? 0) === 0)
        )
        || !selectedProject
      ) {
        return;
      }
      // The chat this send belongs to: the upload and session allocation below can outlast a
      // chat switch, and the cleanup at the end must not empty whichever chat is open by then.
      const submittedScope = draftScopeRef.current;
      const submitted = {
        scope: submittedScope,
        revision: readInputRevision(submittedScope),
        text: currentInput,
        todoIds: submissionTodoIds,
        attachments: draftStoredAttachments,
      };

      // Check route binding before `/btw`, queue, steer, and normal send so
      // neither side questions nor turn submissions can land in a stale chat
      // or allocate a duplicate session while the routed session resolves.
      if (refuseUnresolvedRouteSession()) {
        return;
      }

      // A draft carrying todo sources treats its text as literal todo content:
      // leading slashes stay literal, and only the explicit final `/todo` line
      // (handled by the parser) opens the list.
      const localTodoCommand = !queuedSubmission && !editingAnchorId && !submitOptions?.skipCommandInterception
        ? parseComposerTodoCommand(currentInput, {
            hasSources: hasTodoSources,
            hasAttachments: currentAttachments.length > 0 || draftStoredAttachments.length > 0,
          })
        : null;
      if (localTodoCommand) {
        if (localTodoCommand.kind === 'open') {
          if (localTodoCommand.text !== currentInput) {
            setInput(localTodoCommand.text);
            inputValueRef.current = localTodoCommand.text;
            if (draftScopeRef.current) writeDraftText(draftScopeRef.current, localTodoCommand.text);
          }
          setTodoDialogOpen(true);
          return;
        }
        if (
          localTodoCommand.text.trim()
          || currentAttachments.length > 0
          || previouslyUploadedAttachments.length > 0
          || draftStoredAttachments.length > 0
        ) {
          await createProjectTodo(localTodoCommand.text);
          return;
        }
        setTodoDialogOpen(true);
        return;
      }

      // Native controls precede the busy queue branch; pause must never wait behind a turn.
      let planTask = false;
      if (!hasTodoSources && !editingAnchorId && provider === 'codex' && codexControls && !queuedSubmission && !submitOptions?.skipCommandInterception) {
        const command = /^(\/plan|\/goal|\/compact)(?:\s+([\s\S]*))?$/.exec(currentInput.trimEnd());
        if (command) {
          const argument = command[2]?.trim() ?? '';
          try {
            if (command[1] === '/goal' && !codexControls.goalsEnabled) throw new Error(t('codex.goalDisabled'));
            if (command[1] === '/plan' && argument) {
              if (codexControls.state?.runtime === 'sdk') throw new Error('Plan requires the app-server runtime.');
              planTask = true;
              currentInput = argument;
              if (codexControls.state?.goal?.status === 'active') await codexControls.control({ action: 'goal', operation: 'pause' });
            } else {
              if (command[1] === '/compact') {
                if (argument) throw new Error(t('codex.compactUsage'));
                if (!sessionKey) throw new Error(t('codex.compactNeedsSession'));
                await codexControls.control({ action: 'compact' });
                if (submittedScope !== draftScopeRef.current) {
                  if (readDraftText(sessionKey) === currentInput) writeDraftText(sessionKey, '');
                  return;
                }
                if (inputValueRef.current !== currentInput) return;
              } else if (command[1] === '/plan') await codexControls.control({ action: 'mode', mode: 'plan' });
              else await codexControls.control({ action: 'goal', operation: !argument ? 'get' : ['pause', 'resume', 'clear'].includes(argument) ? argument as 'pause' | 'resume' | 'clear' : 'set',
                ...(!['', 'pause', 'resume', 'clear'].includes(argument) ? { objective: argument } : {}) });
              setInput('');
              inputValueRef.current = '';
              resetCommandMenuState();
              return;
            }
          } catch (error) {
            addMessage({ type: 'error', content: error instanceof Error ? error.message : String(error), timestamp: new Date() });
            return;
          }
        }
      }

      if (codexControls?.state?.runtime === 'app-server' && codexControls.state.modelSelection?.model === null) {
        addMessage({ type: 'error', content: t('codex.modelRequired'), timestamp: new Date() });
        return;
      }

      // `/btw <question>` never becomes a turn: checked before the in-flight
      // queue below, since that branch runs before slash-command
      // interception ever would. Recognised in every state, including a
      // brand-new chat that has no session yet — there is nothing to ask it
      // on the side of, so `askSideQuestionAndClear` refuses it with an error
      // instead of falling through to the normal send path below, which
      // would otherwise allocate a session and send the raw `/btw ...` text
      // as a turn. A queued re-dispatch never carries this prefix, so it is
      // skipped.
      if (!hasTodoSources && !editingAnchorId && !queuedSubmission && !submitOptions?.skipCommandInterception) {
        const btwMatch = currentInput.trim().match(/^\/btw(?:\s+([\s\S]*))?$/i);
        if (btwMatch) {
          askSideQuestionAndClear(sessionKey, btwMatch[1] ?? '');
          return;
        }
      }

      // A turn is already in flight: stash this message instead of sending it.
      // Upload attached files now so the queued record contains durable image
      // descriptors that can be sent even if another session is open later.
      if (isLoading) {
        // A run can restart in the tiny gap between scheduling and flushing a
        // queued submission. Put the same durable entry back without uploading
        // its files again, and never duplicate it in the queue.
        if (queuedSubmission) {
          queuedDraftSessionRef.current = sessionKey;
          setQueuedDrafts((previous) => previous.some((entry) => entry.id === queuedSubmission.id)
            ? previous
            : [...previous, queuedSubmission]);
          return;
        }

        // Refuse a full queue before uploading so the composer keeps the draft and files.
        if (sessionKey && readQueuedMessages(sessionKey).length >= MAX_QUEUED_MESSAGES) {
          addMessage({ type: 'error', content: queueFullMessage, timestamp: new Date() });
          return;
        }
        // Steering sends the message into the running turn instead of after
        // it, when the send menu asked for that and the provider can take it.
        // A slash command is a turn of its own, so it always waits in the queue.
        const steersIntoTurn = submitOptions?.steerIntoTurn === true
          && supportsSteering
          && Boolean(sessionKey)
          && !currentInput.trimStart().startsWith('/');
        const queuedOptions = { ...buildSendOptions(currentInput, submissionTodoIds), ...(planTask ? { collaborationMode: 'plan' } : {}) };
        const queuedSessionKey = sessionKey;
        let uploadedAttachments: unknown[] = [];
        try {
          uploadedAttachments = await uploadAttachmentFiles(currentAttachments, createSteerMessageId());
        } catch (error) {
          const message = error instanceof Error ? error.message : 'Unknown error';
          console.error('Queued file upload failed:', error);
          addMessage({
            type: 'error',
            content: `Failed to upload files: ${message}`,
            timestamp: new Date(),
          });
          return;
        }

        const mergedAttachments = [...draftStoredAttachments, ...uploadedAttachments];
        if (steersIntoTurn && queuedSessionKey) {
          steerIntoRunningTurn({
            content: currentInput,
            attachments: currentAttachments,
            uploadedAttachments: mergedAttachments,
            ...(submissionTodoIds.length ? { todoIds: submissionTodoIds } : {}),
          }, queuedSessionKey, submitted);
          return;
        }

        await queueMessage({
          content: currentInput,
          attachments: currentAttachments,
          uploadedAttachments: mergedAttachments,
          options: queuedOptions,
        }, queuedSessionKey, submitted);
        return;
      }

      // Intercept slash commands only when "/" is the first input character.
      // Also accept exact "help" as a convenience alias for users who expect CLI-style help.
      const commandInput = currentInput.trimEnd();
      const isHelpAlias = commandInput.trim().toLowerCase() === 'help';
      if (!hasTodoSources && !editingAnchorId && !planTask && !submitOptions?.skipCommandInterception && (commandInput.startsWith('/') || isHelpAlias)) {
        // The name ends at the first whitespace of any kind, so "/cmd" followed
        // by a line break still runs /cmd (the Claude Code CLI splits the same way).
        const firstWhitespace = commandInput.search(/\s/);
        const commandName = isHelpAlias
          ? '/help'
          : firstWhitespace > 0 ? commandInput.slice(0, firstWhitespace) : commandInput;
        const matchedCommand =
          slashCommands.find((cmd: SlashCommand) => cmd.name === commandName) ||
          (commandName === '/help'
            ? ({
                name: '/help',
                description: 'Show help documentation for Claude Code',
                namespace: 'builtin',
                metadata: { type: 'builtin' },
              } as SlashCommand)
            : undefined);
        if (matchedCommand && matchedCommand.type !== 'skill') {
          executeCommand(matchedCommand, isHelpAlias ? '/help' : commandInput);
          recordSentMessage(currentInput);
          setInput('');
          inputValueRef.current = '';
          setAttachedFiles([]);
          setAttachmentRejections([]);
          resetCommandMenuState();
          setIsTextareaExpanded(false);
          if (textareaRef.current) {
            textareaRef.current.style.height = 'auto';
          }
          return;
        }
      }

      const messageContent = currentInput;

      let uploadedAttachments = previouslyUploadedAttachments;
      if (uploadedAttachments.length === 0 && currentAttachments.length > 0) {
        try {
          uploadedAttachments = await uploadAttachmentFiles(currentAttachments, createSteerMessageId());
        } catch (error) {
          const message = error instanceof Error ? error.message : 'Unknown error';
          console.error('File upload failed:', error);
          addMessage({
            type: 'error',
            content: `Failed to upload files: ${message}`,
            timestamp: new Date(),
          });
          return;
        }
      }
      // Only new browser files were uploaded; stored todo attachments already
      // have durable descriptors and are sent alongside them.
      uploadedAttachments = [...draftStoredAttachments, ...uploadedAttachments];

      const resolvedProjectPath = selectedProject.fullPath || selectedProject.path || '';
      const sessionSummary = getNotificationSessionSummary(selectedSession, currentInput);

      // The conversation always has a stable backend-allocated session id
      // BEFORE the first websocket send: brand-new chats allocate one here
      // via the session gateway. There is no client-visible session-id
      // handoff later — this id stays valid for the conversation's lifetime.
      // Built once: the new session row, the queue entry and the send frame all
      // carry the same selection (including a plan turn the user approved).
      const sendOptions: QueuedSendOptions = {
        ...(queuedSubmission?.options ?? buildSendOptions(messageContent, submissionTodoIds)),
        ...(planTask ? { collaborationMode: 'plan' } : {}),
      };
      let targetSessionId = selectedSession?.id || currentSessionId || null;
      if (!targetSessionId) {
        // A blank Codex draft (including /plan or another early allocation)
        // needs a resolved model before the first session row is created.
        if (provider === 'codex' && !currentProviderModel.trim()) {
          addMessage({ type: 'error', content: t('codex.modelRequired'), timestamp: new Date() });
          return;
        }
        let createdSessionName = sessionSummary;
        try {
          const response = await api.providers.createSession({
            provider,
            projectPath: resolvedProjectPath,
            initialMessage: messageContent,
            model: sendOptions.model,
            effort: sendOptions.effort,
            permissionMode: sendOptions.permissionMode,
          });
          if (!response.ok) {
            throw new Error(`Failed to create session (${response.status})`);
          }
          const body = await response.json();
          targetSessionId = body?.data?.sessionId || null;
          // A blank server name would leave the session unlabeled, so the local
          // summary stays the fallback unless a real name comes back.
          const returnedSessionName = typeof body?.data?.sessionName === 'string'
            ? body.data.sessionName.trim()
            : '';
          if (returnedSessionName) {
            createdSessionName = returnedSessionName;
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : 'Unknown error';
          console.error('Session creation failed:', error);
          addMessage({
            type: 'error',
            content: `Failed to start a new session: ${message}`,
            timestamp: new Date(),
          });
          return;
        }

        if (!targetSessionId) {
          addMessage({
            type: 'error',
            content: 'Failed to start a new session: no session id returned.',
            timestamp: new Date(),
          });
          return;
        }

        onSessionEstablished?.(targetSessionId, {
          provider,
          project: selectedProject,
          summary: createdSessionName,
          newSessionTrigger: sendNewSessionTrigger,
          selection: {
            model: sendOptions.model,
            effort: sendOptions.effort,
            permissionMode: sendOptions.permissionMode,
          },
        });
      }

      // A new turn replaces the CLI process a session's background work runs
      // under: the agents, workflows and commands it still has going are
      // stopped, or finish where nothing is listening. Sending is the user's
      // call, but not one to make for them — and queueing behind the work,
      // which the server holds until it finishes, is the safe alternative.
      const backgroundActivity = processingSessionsRef.current?.get(targetSessionId);
      if (backgroundActivity?.background) {
        const work = ownBackgroundTasks(backgroundActivity.tasks ?? [])
          .map((task) => describeBackgroundTask(task, t));
        const choice = submitOptions?.presetBackgroundChoice
          ?? await askBeforeSendingOverBackgroundWork(work, !editingAnchorId);
        if (choice === 'cancel') {
          return;
        }
        // A side question belongs to the chat it was typed in, even one the
        // user left during the upload; it never touches the open chat.
        if (choice === 'sideQuestion') {
          askSideQuestionAndClear(targetSessionId, currentInput, submittedScope);
          return;
        }
        // Sending or queueing into a chat that is no longer open stops here.
        if (commandTargetRef.current.boundSessionId !== targetSessionId) {
          return;
        }
        if (choice === 'queue') {
          // Durable queues append new turns; a replacement must keep its edit frame and anchor.
          if (editingAnchorId) return;
          if (queuedSubmission) {
            queuedDraftSessionRef.current = sessionKey;
            setQueuedDrafts((previous) => previous.some((entry) => entry.id === queuedSubmission.id)
              ? previous
              : [...previous, queuedSubmission]);
            return;
          }
          if (readQueuedMessages(targetSessionId).length >= MAX_QUEUED_MESSAGES) {
            addMessage({ type: 'error', content: queueFullMessage, timestamp: new Date() });
            return;
          }
          // Attachments were uploaded above; queue the same descriptors.
          await queueMessage({
            content: currentInput,
            attachments: currentAttachments,
            // `uploadedAttachments` already merged the draft's stored descriptors.
            uploadedAttachments,
            options: sendOptions,
          }, targetSessionId, submitted);
          return;
        }
      }

      const attachmentRecords = uploadedAttachments as ChatAttachment[];
      const clientMessageId = createUuid();
      const userMessage: ChatMessage = {
        id: clientMessageId,
        type: 'user',
        content: currentInput,
        images: attachmentRecords.filter(isImageAttachment),
        files: attachmentRecords.filter((attachment) => !isImageAttachment(attachment)),
        timestamp: new Date(),
        // Tags this echo as the replacement, so the truncation the server
        // broadcasts a moment later cuts the turns being replaced without
        // taking the message the user just sent with them.
        ...(editingAnchorId ? { replacesAnchorId: editingAnchorId } : {}),
      };

      addMessage(userMessage, targetSessionId);
      // Mark this request as processing in the per-session activity map (the
      // single source of truth the indicator derives from). The id is always
      // concrete at this point — no pending placeholder exists anymore.
      onSessionProcessing?.(targetSessionId, {
        statusText: null,
        canInterrupt: true,
      });

      setIsUserScrolledUp(false);
      setTimeout(() => scrollToBottom(), 100);

      const sendFrameOptions: QueuedSendOptions = {
        ...sendOptions,
        clientMessageId,
        attachments: uploadedAttachments,
      };
      const sendSnapshot = {
        sessionId: targetSessionId,
        clientMessageId,
        content: messageContent,
        options: sendFrameOptions,
        files: currentAttachments,
        attachments: uploadedAttachments,
        ...(submissionTodoIds.length ? { todoIds: submissionTodoIds } : {}),
      };
      // Only a native transport with Worker configured can accept a normal
      // `chat.send` into the server-owned queue while this composer sees no
      // local run. Other providers and edit sends keep their existing
      // receipt-free behavior.
      const tracksWorkerQueueReceipt = !editingAnchorId
        && provider === 'codex'
        && codexControls?.state?.runtime === 'app-server'
        && codexControls.state.workerEnabled === true;
      if (tracksWorkerQueueReceipt) {
        // Remember the exact prompt first so `chat_queued` can adopt the
        // server's ticket and a refusal can restore text and files.
        rememberPendingChatSend(sendSnapshot);
      } else if (provider === 'codex') {
        // Non-Worker Codex sends need a single snapshot for a possible
        // history-cleaning refusal before any receipt arrives.
        rememberChatSendSnapshot(sendSnapshot);
      }
      // One message shape for every provider. The backend resolves the
      // provider, project path, and provider-native resume id from the
      // session row; `options` only carries composer-level preferences.
      sendMessage({
        // Replacing an already-sent message is its own frame: it changes the
        // shape of the conversation, so it gets validated separately and can
        // report why it was refused.
        type: editingAnchorId ? 'chat.edit-send' : 'chat.send',
        sessionId: targetSessionId,
        ...(editingAnchorId ? { anchorId: editingAnchorId } : {}),
        content: messageContent,
        options: sendFrameOptions,
      });
      // Only this send's edit: an edit begun in another chat during the upload stays.
      setEditingAnchorId((current) => (current === editingAnchorId ? null : current));

      // Recorded under the (possibly just-allocated) session id, so the first
      // message of a new chat lands in the history of the session the user is
      // navigated to. Queued drafts were recorded when they were queued; the
      // consecutive-duplicate check keeps this second call a no-op.
      recordSentMessage(currentInput, targetSessionId);
      // Attachments are not kept per chat, so only the ones just sent go.
      setAttachedFiles((files) => files.filter((file) => !currentAttachments.includes(file)));
      // A brand-new chat moves from its project scope to its allocated session id meanwhile.
      const stillOpen = draftScopeRef.current === submittedScope || draftScopeRef.current === targetSessionId;
      if (!stillOpen) {
        // The chat left keeps text the user went back and edited during the
        // upload, and its sources, while they are still the ones sent.
        clearSubmittedDraftInput(submitted);
        return;
      }
      if (submittedScope) {
        writeDraftText(submittedScope, '');
      }
      setInput('');
      inputValueRef.current = '';
      resetCommandMenuState();
      setAttachmentRejections([]);
      setIsTextareaExpanded(false);

      if (textareaRef.current) {
        textareaRef.current.style.height = 'auto';
      }

      clearComposerDraft(draftScopeRef.current);
    },
    [
      selectedSession,
      askBeforeSendingOverBackgroundWork,
      askSideQuestionAndClear,
      attachedFiles,
      buildSendOptions,
      currentProviderModel,
      currentSessionId,
      editingAnchorId,
      executeCommand,
      isLoading,
      codexControls,
      onSessionProcessing,
      onSessionEstablished,
      provider,
      clearComposerDraft,
      clearSubmittedDraftInput,
      createProjectTodo,
      queueFullMessage,
      queueMessage,
      readInputRevision,
      recordSentMessage,
      resetCommandMenuState,
      scrollToBottom,
      selectedProject,
      sendMessage,
      sessionKey,
      addMessage,
      setInput,
      setIsUserScrolledUp,
      slashCommands,
      steerIntoRunningTurn,
      supportsSteering,
      refuseUnresolvedRouteSession,
      t,
    ],
  );

  // Chat scopes with a submit still awaiting its upload or, for a brand-new
  // chat, its session id. The composer does not change until that returns (the
  // text stays, send stays enabled), so on a slow server the user submits
  // again — and each extra submit of a new chat allocated its own session and
  // sent it the same first message.
  const submittingScopesRef = useRef(new Set<string>());

  const handleSubmit = useCallback(
    async (
      event: FormEvent<HTMLFormElement> | MouseEvent | TouchEvent | KeyboardEvent<HTMLTextAreaElement>,
      queuedSubmission?: QueuedDraft,
      submitOptions?: SubmitOptions,
    ) => {
      const scope = draftScopeRef.current ?? '';
      if (submittingScopesRef.current.has(scope)) {
        // Still cancel the event: an ignored form submit must not reload the page.
        event.preventDefault();
        return;
      }
      submittingScopesRef.current.add(scope);
      try {
        await submitMessage(event, queuedSubmission, submitOptions);
      } finally {
        submittingScopesRef.current.delete(scope);
      }
    },
    [submitMessage],
  );

  // The send menu's entry point: side question never becomes a turn, so it never goes
  // through `submitMessage`; Queue and Send anyway answer the background-work
  // question the menu already asked, so the dialog never opens for them; Steer
  // goes through the submit like Queue does (same upload and validation) and
  // only diverges once the message is ready to leave the composer.
  const handleSendMenuChoice = useCallback(
    async (choice: 'queue' | 'steer' | 'sideQuestion' | 'send'): Promise<void> => {
      if (choice === 'sideQuestion') {
        askSideQuestionAndClear(sessionKey, inputValueRef.current);
        return;
      }
      if (choice === 'steer') {
        await handleSubmit(createFakeSubmitEvent(), undefined, { steerIntoTurn: true });
        return;
      }
      await handleSubmit(createFakeSubmitEvent(), undefined, { presetBackgroundChoice: choice });
    },
    [askSideQuestionAndClear, handleSubmit, sessionKey],
  );

  useEffect(() => {
    handleSubmitRef.current = handleSubmit;
  }, [handleSubmit]);

  // The VPS dispatcher owns sending. While cards are visible, periodically
  // reconcile the list so the UI notices which head the server claimed and
  // keeps the untouched tail on screen.
  useEffect(() => {
    if (!sessionKey || queuedDrafts.length === 0) {
      return;
    }
    let cancelled = false;
    const reconcile = async () => {
      await hydrateChatDrafts();
      const saved = restoreQueuedDrafts(sessionKey);
      if (!cancelled) {
        queuedDraftSessionRef.current = sessionKey;
        setQueuedDrafts((previous) => reconcileQueuedDrafts(previous, saved));
      }
    };
    const timer = setInterval(() => void reconcile(), 5_000);
    const refreshOnFocus = () => { void reconcile(); };
    const refreshWhenVisible = () => {
      if (!document.hidden) void reconcile();
    };
    window.addEventListener('focus', refreshOnFocus);
    document.addEventListener('visibilitychange', refreshWhenVisible);
    return () => {
      cancelled = true;
      clearInterval(timer);
      window.removeEventListener('focus', refreshOnFocus);
      document.removeEventListener('visibilitychange', refreshWhenVisible);
    };
  }, [queuedDrafts.length, sessionKey]);

  /** Saves the new send order through the existing draft store. */
  const moveQueuedDraft = useCallback((direction: -1 | 1, id: string | undefined, position: number) => {
    if (!sessionKey || queuedDraftSessionRef.current !== sessionKey) return;
    const queue = readQueuedMessages(sessionKey);
    const index = id ? queue.findIndex((draft) => draft.id === id) : position;
    const nextIndex = index + direction;
    if (index < 0 || index >= queue.length || nextIndex < 0 || nextIndex >= queue.length) return;
    [queue[index], queue[nextIndex]] = [queue[nextIndex], queue[index]];
    writeQueuedMessages(sessionKey, queue);
  }, [sessionKey]);

  /**
   * Loads one queued entry back into the composer and removes exactly that
   * entry, so editing the second card never dispatches the first.
   */
  const editQueuedDraft = useCallback((queuedDraftId?: string, queuedDraftPosition?: number) => {
    const index = queuedDraftId
      ? queuedDrafts.findIndex((draft) => draft.id === queuedDraftId)
      : (queuedDraftPosition ?? (queuedDrafts.length > 0 ? 0 : -1));
    const target = index >= 0 ? queuedDrafts[index] : undefined;
    if (!target) {
      return;
    }
    // Remove by position, so entries without a ticket are not all removed.
    const remaining = queuedDrafts.filter((_, position) => position !== index);
    setQueuedDrafts(remaining);
    if (sessionKey && queuedDraftSessionRef.current === sessionKey) {
      // Persist the removal before setInput notifies the draft store, otherwise
      // the subscription could read the pre-edit queue and restore the card.
      try {
        writeQueuedMessages(sessionKey, remaining.map(toStoredQueuedMessage));
      } catch (error) {
        if (!(error instanceof QueueLimitError)) throw error;
      }
    }
    setInput(target.content);
    inputValueRef.current = target.content;
    // Persist the text before notifying about sources, so the draft
    // subscription cannot restore the previous draft's body over it.
    const scope = draftScopeRef.current;
    if (scope) writeDraftText(scope, target.content);
    // Uploaded descriptors are durable: restore them as the draft's stored
    // attachments and leave the browser files out, so re-sending cannot upload
    // a second copy. A legacy entry without descriptors keeps its File[] to be
    // uploaded again. Sources are canonical in the queued options, and a plain
    // entry clears whatever the pre-edit draft still carried.
    const targetTodoIds = Array.isArray(target.options?.todoIds)
      ? target.options.todoIds.filter((id): id is string => typeof id === 'string')
      : [];
    const targetUploaded = (target.uploadedAttachments ?? []) as ChatAttachment[];
    const restoredFromDescriptors = targetUploaded.length > 0;
    setAttachedFiles(restoredFromDescriptors ? [] : target.attachments);
    applyDraftMeta(scope, restoredFromDescriptors || targetTodoIds.length > 0
      ? { todoIds: targetTodoIds, attachments: targetUploaded }
      : null);
    textareaRef.current?.focus();
  }, [applyDraftMeta, queuedDrafts, sessionKey, setInput]);

  /** Removes one queued entry (the head when no id is given) and its durable record. */
  const deleteQueuedDraft = useCallback((queuedDraftId?: string, queuedDraftPosition?: number) => {
    const index = queuedDraftId
      ? queuedDrafts.findIndex((draft) => draft.id === queuedDraftId)
      : (queuedDraftPosition ?? (queuedDrafts.length > 0 ? 0 : -1));
    if (index < 0) {
      return;
    }
    const target = queuedDrafts[index];
    setQueuedDrafts((previous) => previous.filter((_, position) => position !== index));
    if (sessionKey && target?.id) {
      // Remove only this entry server-side; the rest of the queue must stay.
      clearQueuedMessage(sessionKey, target.id);
    }
  }, [queuedDrafts, sessionKey]);

  // A voice transcript either fills the input (to edit before sending) or, when the
  // user tapped "stop and send", is submitted straight away. Mirror the value into
  // inputValueRef synchronously so handleSubmit reads the new text, not the stale state.
  const handleVoiceTranscript = useCallback((text: string, send?: boolean) => {
    const base = inputValueRef.current.trim();
    const next = base ? `${base} ${text}` : text;
    setInput(next);
    inputValueRef.current = next;
    if (send) handleSubmitRef.current?.(createFakeSubmitEvent());
  }, [setInput]);

  useEffect(() => {
    inputValueRef.current = input;
  }, [input]);

  // Swap in the open scope's draft, and pick up one that arrives from another
  // device with the hydrated drafts.
  useEffect(() => {
    if (!draftScope) {
      return;
    }

    // A send the server refused is handed back only to its own conversation.
    // If the user has typed while waiting, keep both prompts instead of
    // replacing either one.
    const restoreRejectedSends = () => {
      const rejected = takeRejectedChatSends(draftScope);
      if (rejected.length === 0) return;
      const rejectedText = rejected.map((send) => send.content).filter((text) => text.trim()).join('\n\n');
      setInputState((previous) => {
        const value = rejectedText
          ? previous.value.trim() ? `${previous.value}\n\n${rejectedText}` : rejectedText
          : previous.value;
        inputValueRef.current = value;
        // Persist before merging sources below: that write notifies this same
        // subscription, which must read the restored text rather than the
        // cleared draft it replaced.
        if (value) writeDraftText(draftScope, value);
        return { scope: draftScope, value };
      });
      setAttachedFiles((previous) => {
        // A send that already uploaded its files restores the descriptors only,
        // so a retry cannot upload the same files again under new paths. A send
        // without descriptors (the upload never happened) keeps its File[]s.
        const files = rejected.flatMap((send) => (send.attachments.length > 0 ? [] : send.files));
        return files.length === 0 ? previous : [...previous, ...files.filter((file) => !previous.includes(file))];
      });
      // A refused send's todo sources and uploaded descriptors come back with
      // it, so retrying submits the same todos instead of losing them.
      const rejectedTodoIds = [...new Set(rejected.flatMap((send) => send.todoIds ?? []))];
      const rejectedAttachments = rejected.flatMap((send) => send.attachments) as ChatAttachment[];
      if (rejectedTodoIds.length > 0 || rejectedAttachments.length > 0) {
        const previousMeta = draftMetaRef.current;
        applyDraftMeta(draftScope, {
          todoIds: [...new Set([...(previousMeta?.todoIds ?? []), ...rejectedTodoIds])],
          attachments: [...(previousMeta?.attachments ?? []), ...rejectedAttachments],
        });
      }
    };

    const restoreDraft = () => {
      const savedInput = readDraftText(draftScope);
      setInputState((previous) => {
        if (previous.scope === draftScope && previous.value === savedInput) {
          return previous;
        }
        inputValueRef.current = savedInput;
        return { scope: draftScope, value: savedInput };
      });
      // Todo sources travel with the draft scope: refresh them before a
      // rejected send merges its own sources in.
      const savedMeta = readDraftMeta(draftScope);
      draftMetaRef.current = savedMeta;
      setDraftMetaState((previous) => (
        previous.scope === draftScope && JSON.stringify(previous.meta) === JSON.stringify(savedMeta)
          ? previous
          : { scope: draftScope, meta: savedMeta }
      ));
      restoreRejectedSends();
    };

    restoreDraft();
    return subscribeToChatDrafts(restoreDraft);
  }, [applyDraftMeta, draftScope]);

  // Only persist text that was typed for the scope it is about to be written
  // to; see the inputState declaration for why the scope travels with the text.
  useEffect(() => {
    if (!draftScope || inputState.scope !== draftScope) {
      return;
    }
    writeDraftText(draftScope, inputState.value);
  }, [inputState, draftScope]);

  // The native share inbox queues items for a session; this composer drains
  // its own session's queue and only then lets the bridge consume the share.
  useEffect(() => {
    if (!draftScope || inputState.scope !== draftScope || !getAndroidBridge()) {
      return undefined;
    }

    // A file read can finish after this session is no longer the mounted one.
    // The effect owns this flag so unmount or a scope switch invalidates the
    // in-flight handler; no separate cancellation framework is needed.
    let active = true;
    const unregister = registerAndroidShareInsertionHandler(draftScope, async (share) => {
      if (share.kind === 'text' || share.kind === 'link') {
        const text = typeof share.text === 'string' ? share.text : '';
        if (!text.trim()) {
          return {
            ok: false,
            error: t('androidShare.noText', { defaultValue: 'The shared item has no text to insert.' }),
          };
        }

        setInputState((previous) => {
          const separator = previous.value.trim() ? '\n\n' : '';
          const value = `${previous.value.replace(/\s+$/, '')}${separator}${text}`;
          inputValueRef.current = value;
          return { scope: draftScope, value };
        });
        return { ok: true };
      }

      const bridge = getAndroidBridge();
      if (!bridge) {
        return {
          ok: false,
          error: t('androidShare.bridgeUnavailable', { defaultValue: 'Android bridge unavailable.' }),
        };
      }

      try {
        const content = await bridge.getShareContent(share.id);
        if (!active || draftScopeRef.current !== draftScope) {
          return {
            ok: false,
            error: t('androidShare.sessionClosed', { defaultValue: 'The target session is no longer open.' }),
          };
        }

        const file = new File([content.blob], content.name, {
          type: content.mimeType || share.mimeType || 'application/octet-stream',
        });
        const accepted = handleAttachmentFiles([file]);
        if (accepted.length === 0) {
          return {
            ok: false,
            error: t('androidShare.composerFull', {
              defaultValue: 'The composer cannot accept this file because it is full or too large.',
            }),
          };
        }
        return { ok: true };
      } catch (error) {
        // A bridge read failure keeps native's own explanation when it has one.
        return {
          ok: false,
          error: error instanceof Error
            ? error.message
            : t('androidShare.readFailed', { defaultValue: 'Could not read the shared file.' }),
        };
      }
    });

    return () => {
      active = false;
      unregister();
    };
  }, [draftScope, handleAttachmentFiles, inputState.scope, t]);

  // Persist the whole queue under its session's key — never a single slot, or
  // every write would erase the tail. Must be defined BEFORE the swap effect
  // below: on a session switch there is one commit where `sessionKey` already
  // points at the new session while the list (and the owner ref) still describe
  // the old one — the ref mismatch makes this effect skip that commit instead
  // of writing/clearing across sessions.
  useEffect(() => {
    if (!sessionKey || queuedDraftSessionRef.current !== sessionKey) {
      return;
    }
    const sendable = queuedDrafts.filter(
      (draft) => draft.content.trim() || (draft.uploadedAttachments?.length ?? 0) > 0,
    );
    try {
      writeQueuedMessages(sessionKey, sendable.map(toStoredQueuedMessage));
    } catch (error) {
      if (!(error instanceof QueueLimitError)) throw error;
      addMessage({ type: 'error', content: error.message, timestamp: new Date() });
    }
  }, [addMessage, queuedDrafts, sessionKey]);

  // Switching sessions swaps in that session's whole queue. Browser File
  // objects are local to the mounted composer, while their already-uploaded
  // descriptors restore from storage and remain sendable.
  useEffect(() => {
    queuedDraftSessionRef.current = sessionKey;
    if (!sessionKey) {
      setQueuedDrafts([]);
      return;
    }
    const restore = () => {
      const saved = restoreQueuedDrafts(sessionKey);
      setQueuedDrafts((previous) => reconcileQueuedDrafts(previous, saved));
    };
    restore();
    return subscribeToChatDrafts(restore);
  }, [sessionKey]);

  useEffect(() => {
    if (!textareaRef.current || !isVisible) {
      // A hidden chat has no layout: `scrollHeight` would be 0, so measuring now
      // would cache the collapsed height and skip the real measurement later.
      return;
    }
    if (lastAutosizedInputRef.current === input) {
      return;
    }
    // Re-run for restored drafts and programmatic input changes. User typing is
    // already resized in onInput, so this avoids doing the same forced layout twice.
    resizeTextarea(textareaRef.current);
  }, [input, isVisible, resizeTextarea]);

  useEffect(() => {
    if (!textareaRef.current || input.trim()) {
      return;
    }
    textareaRef.current.style.height = 'auto';
    setIsTextareaExpanded(false);
  }, [input]);

  const handleInputChange = useCallback(
    (event: ChangeEvent<HTMLTextAreaElement>) => {
      const newValue = event.target.value;
      const cursorPos = event.target.selectionStart;

      setInput(newValue);
      inputValueRef.current = newValue;
      setTodoNotice(null);
      setCursorPosition(cursorPos);

      if (!newValue.trim()) {
        event.target.style.height = 'auto';
        setIsTextareaExpanded(false);
        resetCommandMenuState();
        return;
      }

      handleCommandInputChange(newValue, cursorPos);
    },
    [handleCommandInputChange, resetCommandMenuState, setCursorPosition],
  );

  /**
   * Places the accepted suggestion in the composer as ordinary editable text.
   *
   * It deliberately does not submit, record history or touch the permission
   * mode: accepting a suggestion is exactly equivalent to the user typing it.
   * The same `setInput`/`inputValueRef` pair a send reads is written, so an
   * immediate Enter sends the accepted text rather than a stale empty value.
   */
  const acceptComposerPrediction = useCallback(() => {
    const accepted = composerPrediction.accept();
    if (!accepted) return false;
    setInput(accepted);
    inputValueRef.current = accepted;
    window.requestAnimationFrame(() => {
      const textarea = textareaRef.current;
      if (!textarea) return;
      textarea.focus();
      resizeTextarea(textarea);
      const caret = accepted.length;
      textarea.setSelectionRange(caret, caret);
    });
    return true;
  }, [composerPrediction, resizeTextarea, setInput]);

  const handleKeyDown = useCallback(
    (event: KeyboardEvent<HTMLTextAreaElement>) => {
      if (event.key === 'Enter') {
        const endedJustNow =
          performance.now() - lastCompositionEndAtRef.current < SAFARI_IME_RACE_WINDOW_MS;
        if (event.nativeEvent.isComposing || isComposingRef.current || endedJustNow) {
          return;
        }

        // Option/Alt+Enter asks a side question in every state (loading,
        // background, idle) and even with the command menu or file-mention
        // dropdown open, so this has to run ahead of
        // `handleCommandMenuKeyDown`/`handleFileMentionsKeyDown` below: both
        // consume a plain Enter to select their highlighted entry and never
        // check altKey, so they would otherwise run the highlighted command
        // or mention instead of asking the side question.
        if (event.altKey && !event.shiftKey && !event.ctrlKey && !event.metaKey) {
          event.preventDefault();
          // Todo source drafts keep every slash/action literal; a side question
          // would consume the todo text instead of sending it.
          if (!draftMetaRef.current) askSideQuestionAndClear(sessionKey, inputValueRef.current);
          return;
        }
      }

      // During a run, Enter must reach submitMessage so the whole draft is
      // queued instead of executing a command suggested by an inline slash.
      if ((event.key !== 'Enter' || !isLoading) && handleCommandMenuKeyDown(event)) {
        return;
      }

      if (handleFileMentionsKeyDown(event)) {
        return;
      }

      if (handleHistoryKeyDown(event)) {
        return;
      }

      // A confirming IME key must never be read as Tab or Esc. `isComposing`
      // misses Safari, which fires compositionend before the confirming key.
      const compositionActive = event.nativeEvent.isComposing || isComposingRef.current
        || performance.now() - lastCompositionEndAtRef.current < SAFARI_IME_RACE_WINDOW_MS;

      // Plain Tab accepts a visible suggestion before it rotates permissions.
      // Modified Tab keeps its own meaning, and open menus were already handled.
      // With no suggestion, the pre-existing permission-mode Tab is untouched.
      if (event.key === 'Tab' && !compositionActive
        && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey
        && !showFileDropdown && !showCommandMenu
        && acceptComposerPrediction()) {
        event.preventDefault();
        return;
      }

      if (event.key === 'Escape' && !compositionActive && composerPrediction.suggestion) {
        event.preventDefault();
        composerPrediction.dismiss();
        return;
      }

      if (event.key === 'Tab' && !showFileDropdown && !showCommandMenu) {
        event.preventDefault();
        cyclePermissionMode();
        return;
      }

      if (event.key === 'Enter') {
        if ((event.ctrlKey || event.metaKey) && !event.shiftKey) {
          event.preventDefault();
          handleSubmit(event);
        } else if (
          !event.shiftKey
          && !event.ctrlKey
          && !event.metaKey
          && !sendByCtrlEnter
          // Submitting on plain Enter strands the newline on a soft keyboard:
          // the return key is the only Enter, and no Shift exists to combine
          // with it. The send button still submits.
          && !isSoftKeyboardEnvironment()
        ) {
          event.preventDefault();
          handleSubmit(event);
        }
      }
    },
    [
      acceptComposerPrediction,
      askSideQuestionAndClear,
      composerPrediction,
      cyclePermissionMode,
      handleCommandMenuKeyDown,
      handleFileMentionsKeyDown,
      handleHistoryKeyDown,
      handleSubmit,
      isLoading,
      sendByCtrlEnter,
      sessionKey,
      showCommandMenu,
      showFileDropdown,
    ],
  );

  const handleTextareaClick = useCallback(
    (event: MouseEvent<HTMLTextAreaElement>) => {
      setCursorPosition(event.currentTarget.selectionStart);
    },
    [setCursorPosition],
  );

  const handleTextareaInput = useCallback(
    (event: FormEvent<HTMLTextAreaElement>) => {
      const target = event.currentTarget;
      resizeTextarea(target);
      setCursorPosition(target.selectionStart);
      syncInputOverlayScroll(target);
    },
    [resizeTextarea, setCursorPosition, syncInputOverlayScroll],
  );

  const handleClearInput = useCallback(() => {
    setInput('');
    inputValueRef.current = '';
    // The clear control only empties typed text and its todo sources; browser
    // files and their errors keep the behavior they had before this feature.
    setTodoNotice(null);
    clearComposerDraft(draftScopeRef.current);
    resetCommandMenuState();
    if (textareaRef.current) {
      textareaRef.current.style.height = 'auto';
      textareaRef.current.focus();
    }
    setIsTextareaExpanded(false);
  }, [clearComposerDraft, resetCommandMenuState]);

  // Removing the last text, file and stored attachment leaves no draft for a
  // todo source to submit; drop the ids so the next unrelated message cannot
  // claim them.
  useEffect(() => {
    if (!draftScope || inputState.scope !== draftScope) return;
    const meta = draftMetaRef.current;
    if (inputState.value !== '' || attachedFiles.length > 0) return;
    if (!meta || meta.todoIds.length === 0 || meta.attachments.length > 0) return;
    applyDraftMeta(draftScope, null);
  }, [applyDraftMeta, attachedFiles.length, draftScope, inputState]);

  const handleAbortSession = useCallback(() => {
    if (!canAbortSession) {
      return;
    }

    const targetSessionId = selectedSession?.id || currentSessionId || null;
    if (!targetSessionId) {
      console.warn('Abort requested but no session ID is available.');
      return;
    }

    // The backend resolves the provider from the session row, so no provider
    // field is needed here.
    sendMessage({
      type: 'chat.abort',
      sessionId: targetSessionId,
      requestId: createUuid(),
      executionId: executionIdsRef?.current.get(targetSessionId),
    });
  }, [canAbortSession, currentSessionId, selectedSession?.id, sendMessage, executionIdsRef]);

  const handleGrantToolPermission = useCallback(
    (suggestion: { entry: string; toolName: string }) => {
      if (!suggestion || provider !== 'claude') {
        return { success: false };
      }
      return grantClaudeToolPermission(suggestion.entry);
    },
    [provider],
  );

  const handlePermissionDecision = useCallback(
    (
      requestIds: string | string[],
      decision: ToolPermissionDecision,
    ) => {
      const ids = Array.isArray(requestIds) ? requestIds : [requestIds];
      const validIds = ids.filter(Boolean);
      if (validIds.length === 0) {
        return;
      }

      validIds.forEach((requestId) => {
        sendMessage({
          type: 'chat.permission-response',
          requestId,
          allow: Boolean(decision?.allow),
          updatedInput: decision?.updatedInput,
          message: decision?.message,
          rememberEntry: decision?.rememberEntry,
          nativeDecision: decision?.nativeDecision,
        });
      });

      setPendingPermissionRequests((previous) =>
        previous.filter((request) => !validIds.includes(request.requestId)),
      );
    },
    [sendMessage, setPendingPermissionRequests],
  );

  const [isInputFocused, setIsInputFocused] = useState(false);

  const handleInputFocusChange = useCallback(
    (focused: boolean) => {
      setIsInputFocused(focused);
    },
    [],
  );

  /** Loads an already-sent message back into the composer to be replaced. */
  const beginEditMessage = useCallback((message: ChatMessage) => {
    if (!message.transcriptAnchorId) return;
    setEditingAnchorId(message.transcriptAnchorId);
    setInput(message.content || '');
    inputValueRef.current = message.content || '';
    textareaRef.current?.focus();
  }, [setInput]);

  const cancelEditMessage = useCallback(() => {
    setEditingAnchorId(null);
    // The stored draft is cleared here as well as through `setInput`: a
    // cancel made on the way out of the session (quoting into a new one)
    // is followed by a scope change before the state write is persisted, and
    // the edited text would otherwise be waiting as a draft on return.
    if (draftScopeRef.current) {
      writeDraftText(draftScopeRef.current, '');
    }
    setInput('');
    inputValueRef.current = '';
  }, [setInput]);

  return {
    input,
    setInput,
    submitDraftAction,
    editingAnchorId,
    beginEditMessage,
    cancelEditMessage,
    textareaRef,
    inputHighlightRef,
    isTextareaExpanded,
    slashCommandsCount,
    filteredCommands,
    frequentCommands,
    commandQuery,
    showCommandMenu,
    selectedCommandIndex,
    resetCommandMenuState,
    handleCommandSelect,
    handleToggleCommandMenu,
    showFileDropdown,
    filteredFiles: filteredFiles as MentionableFile[],
    selectedFileIndex,
    renderInputWithMentions,
    selectFile,
    attachedFiles,
    setAttachedFiles,
    attachmentRejections,
    dismissAttachmentRejections,
    getRootProps,
    getInputProps,
    isDragActive,
    openAttachmentPicker,
    handleSubmit,
    handleSendMenuChoice,
    composerPrediction: {
      // The row is shown for the native integration even when this build is
      // known to be incompatible, so the composer can explain that state.
      available: composerPredictionsEligible || composerPredictionsUnsupported,
      unsupported: composerPredictionsUnsupported,
      suggestion: composerPrediction.suggestion,
      enabled: composerPredictionsPreference.enabled,
      setEnabled: composerPredictionsPreference.setEnabled,
      pending: composerPrediction.pending,
      unavailable: composerPrediction.unavailable,
      unavailableReason: composerPrediction.unavailableReason,
      accept: acceptComposerPrediction,
      dismiss: composerPrediction.dismiss,
    } satisfies ComposerPredictionControls,
    backgroundSendPrompt,
    resolveBackgroundSendPrompt,
    queuedDrafts,
    // Single-slot compatibility for callers that only need the head.
    queuedDraft,
    moveQueuedDraft,
    editQueuedDraft,
    deleteQueuedDraft,
    pendingSteers: visiblePendingSteers,
    handleSteerOutcome,
    handleVoiceTranscript,
    handleInputChange,
    handleKeyDown,
    handlePaste,
    handleTextareaClick,
    handleTextareaInput,
    resizeTextarea,
    syncInputOverlayScroll,
    handleClearInput,
    handleAbortSession,
    handlePermissionDecision,
    handleGrantToolPermission,
    handleInputFocusChange,
    isInputFocused,
    commandModalPayload,
    closeCommandModal,
    showCostModal,
    todoDialogOpen,
    setTodoDialogOpen,
    selectProjectTodo,
    detachTodoSource,
    removeStoredTodoAttachment,
    todoNotice,
    todoSourceIds,
    storedAttachments,
    localTodoCommand,
  };
}
