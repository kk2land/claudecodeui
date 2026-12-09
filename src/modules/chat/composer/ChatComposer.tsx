import { useTranslation } from 'react-i18next';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type {
  ChangeEvent,
  ClipboardEvent,
  FormEvent,
  KeyboardEvent,
  MouseEvent,
  ReactNode,
  RefObject,
  TouchEvent,
} from 'react';
import { EraserIcon, PaperclipIcon, MessageSquareIcon, XIcon, Loader2, ArrowUpIcon, PencilIcon, PlusIcon, SlidersHorizontalIcon, ActivityIcon, MicIcon, ListTodoIcon, AudioLines } from 'lucide-react';

import { getAndroidBridge } from '@/modules/android-bridge';
import { useVoiceInput } from '@/modules/chat/hooks/useVoiceInput';
import { useVoiceAvailable } from '@/modules/chat/hooks/useVoiceAvailable';
import { useDeviceSettings } from '@/shared/hooks/useDeviceSettings';
import { DEFAULT_EFFORT_VALUE, MAX_QUEUED_MESSAGES, MCP_ELICITATION_TOOL_NAME } from '@/shared/constants';
import { Button } from '@/shared/ui';
import { CodexControlPanel } from '@/modules/chat/composer/CodexControlPanel';
import type { AttachmentRejection, BackgroundSendChoice, BackgroundSendPrompt, ToolPermissionDecision, ChatAttachment, CodexControls, CodexModelProviderControls, ComposerPredictionControls, PendingSteer, QueuedDraft, ScheduledMessage, SlashCommand,SessionActivity,PendingPermissionRequest,PermissionMode,ProviderModelOption } from '@/shared/types';
import {
  PromptInput,
  PromptInputHeader,
  PromptInputBody,
  PromptInputTextarea,
  PromptInputFooter,
  PromptInputTools,
  PromptInputButton,
  PromptInputSubmit,
} from '@/modules/chat/composer/PromptInput';
import CommandMenu from '@/modules/chat/composer/CommandMenu';
import ActivityIndicator from '@/modules/chat/composer/ActivityIndicator';
import ComposerAttachment from '@/modules/chat/composer/ComposerAttachment';
import AttachmentRejectionNotice from '@/modules/chat/composer/AttachmentRejectionNotice';
import VoiceInputButton from '@/modules/chat/composer/VoiceInputButton';
import PermissionRequestsBanner from '@/modules/chat/composer/PermissionRequestsBanner';
import TokenUsageSummary from '@/modules/chat/composer/TokenUsageSummary';
import QueuedMessageCard from '@/modules/chat/composer/QueuedMessageCard';
import SteeredMessageCard from '@/modules/chat/composer/SteeredMessageCard';
import BackgroundSendDialog from '@/modules/chat/composer/BackgroundSendDialog';
import { ScheduleMessagePopover } from '@/modules/chat/composer/ScheduleMessagePopover';
import { ScheduledMessageList } from '@/modules/chat/composer/ScheduledMessageList';
import ComposerModelMenu from '@/modules/chat/composer/ComposerModelMenu';
import ComposerPermissionMenu from '@/modules/chat/composer/ComposerPermissionMenu';
import { ComposerPredictionActions, ComposerPredictionStatus } from '@/modules/chat/composer/ComposerPrediction';
import { MobileComposerSheet, MobileSheetAction } from '@/modules/chat/composer/MobileComposerSheet';
import ComposerSendMenu from '@/modules/chat/composer/ComposerSendMenu';

type MentionableFile = {
  name: string;
  path: string;
};

// A stable empty default, so a composer with no steered messages (every
// caller but the chat tab) does not get a new array each render.
const NO_PENDING_STEERS: PendingSteer[] = [];

type ChatComposerProps = {
  pendingPermissionRequests: PendingPermissionRequest[];
  handlePermissionDecision: (
    requestIds: string | string[],
    decision: ToolPermissionDecision,
  ) => void;
  handleGrantToolPermission: (suggestion: { entry: string; toolName: string }) => { success: boolean };
  activity: SessionActivity | null;
  isLoading: boolean;
  onAbortSession: () => void;
  /** Whether the viewed session can currently be interrupted; threaded to the send menu's Stop row, which otherwise looks actionable while `onAbortSession` already no-ops. Defaults to true so existing callers and tests, which never had a non-interruptible turn, keep working. */
  canAbortSession?: boolean;
  permissionMode: PermissionMode;
  availablePermissionModes: PermissionMode[];
  onSelectPermissionMode: (mode: PermissionMode) => void;
  providerLabel: string;
  effort: string;
  availableEffortOptions: NonNullable<ProviderModelOption['effort']>['values'];
  onSelectEffort: (effort: string) => void;
  model: string;
  availableModelOptions: ProviderModelOption[];
  onSelectModel: (model: string) => void;
  modelsLoading: boolean;
  /** Native model catalog failure, shown inside the model menu with a retry. */
  modelOptionsError?: string | null;
  onRetryModelOptions?: () => void;
  /** The open session's own model/effort read failed; retry before saving. */
  sessionSettingsFailed?: boolean;
  onRetrySessionSettings?: () => void;
  tokenBudget: Record<string, unknown> | null;
  onShowTokenUsage: () => void;
  /** Clears the session's context; absent when the session cannot be cleared. */
  onClearContext?: () => void;
  slashCommandsCount: number;
  onToggleCommandMenu: () => void;
  hasInput: boolean;
  onClearInput: () => void;
  onSubmit: (event: FormEvent<HTMLFormElement> | MouseEvent<HTMLButtonElement> | TouchEvent<HTMLButtonElement>) => void;
  isDragActive: boolean;
  /** The whole pending queue for the open session in send order. */
  queuedDrafts?: QueuedDraft[];
  /** Head of `queuedDrafts`; retained for single-message callers and tests. */
  queuedDraft?: QueuedDraft | null;
  codexControls?: CodexControls;
  codexModelProviders?: CodexModelProviderControls;
  onExecutePlan?: () => void;
  backgroundSendPrompt: BackgroundSendPrompt | null;
  onResolveBackgroundSendPrompt: (choice: BackgroundSendChoice) => void;
  /** Set while the composer is replacing an already-sent message. */
  isEditingSentMessage: boolean;
  onCancelEditMessage: () => void;
  /** Messages waiting to be sent to this session later. */
  scheduledMessages: ScheduledMessage[];
  onScheduleMessage: (scheduledFor: Date) => void;
  onCancelScheduledMessage: (id: string) => void;
  onMoveQueuedDraft?: (direction: -1 | 1, id: string | undefined, position: number) => void;
  /** `id` is preferred; `position` keeps unticketed legacy entries addressable. */
  onEditQueuedDraft: (id?: string, position?: number) => void;
  onDeleteQueuedDraft: (id?: string, position?: number) => void;
  /** Handle send menu choices (queue, steer, side question, send). */
  onSendMenuChoice?: (choice: 'queue' | 'steer' | 'sideQuestion' | 'send') => void;
  /** False until the capability matrix has loaded, or for a provider it does not list; passed through to the send menu and the background-send dialog so neither offers a side question that would be refused. */
  supportsSideQuestions?: boolean;
  /** Whether the provider can take a message into a running turn; gates the send menu's Steer row the same way `supportsSideQuestions` gates its row. */
  supportsSteering?: boolean;
  /** Messages sent into the running turn that the agent has not read yet, each shown as a card above the composer until its echo lands in the transcript. */
  pendingSteers?: PendingSteer[];
  attachedFiles: File[];
  onRemoveAttachment: (index: number) => void;
  /** Todo ids linked to this draft; while set, the text is literal todo content. */
  todoSourceIds?: string[];
  /** Attachments already stored with the linked todos, sent without re-upload. */
  storedAttachments?: ChatAttachment[];
  onRemoveStoredAttachment?: (index: number) => void;
  onDetachTodoSource?: () => void;
  /** Short local feedback for a todo save or append; never a chat turn. */
  todoNotice?: string | null;
  /** Pending items in the selected project's live todo list. */
  pendingTodoCount?: number;
  onOpenTodoList?: () => void;
  /** Set by the composer hook when this input runs the local `/todo` command. */
  localTodoCommand?: boolean;
  /** Files the latest attach attempt refused (too large, or past the count limit), listed in a notice above the chips. */
  attachmentRejections: AttachmentRejection[];
  onDismissAttachmentRejections: () => void;
  showFileDropdown: boolean;
  filteredFiles: MentionableFile[];
  selectedFileIndex: number;
  onSelectFile: (file: MentionableFile) => void;
  filteredCommands: SlashCommand[];
  selectedCommandIndex: number;
  onCommandSelect: (command: SlashCommand, index: number, isHover: boolean) => void;
  onCloseCommandMenu: () => void;
  isCommandMenuOpen: boolean;
  frequentCommands: SlashCommand[];
  getRootProps: (...args: unknown[]) => Record<string, unknown>;
  getInputProps: (...args: unknown[]) => Record<string, unknown>;
  openAttachmentPicker: () => void;
  inputHighlightRef: RefObject<HTMLDivElement>;
  renderInputWithMentions: (text: string) => ReactNode;
  textareaRef: RefObject<HTMLTextAreaElement>;
  input: string;
  onVoiceTranscript?: (text: string, send?: boolean) => void;
  onInputChange: (event: ChangeEvent<HTMLTextAreaElement>) => void;
  onTextareaClick: (event: MouseEvent<HTMLTextAreaElement>) => void;
  onTextareaKeyDown: (event: KeyboardEvent<HTMLTextAreaElement>) => void;
  onTextareaPaste: (event: ClipboardEvent<HTMLTextAreaElement>) => void;
  onTextareaScrollSync: (target: HTMLTextAreaElement) => void;
  onTextareaInput: (event: FormEvent<HTMLTextAreaElement>) => void;
  /** Re-runs the composer's own autosize after the mobile/desktop frame changes. */
  onTextareaResize?: (target: HTMLTextAreaElement) => void;
  isInputFocused?: boolean;
  onInputFocusChange?: (focused: boolean) => void;
  placeholder: string;
  isTextareaExpanded: boolean;
  /** False while another workspace tab hides this chat; the autosize effect then waits for the visible commit. */
  isVisible?: boolean;
  sendByCtrlEnter?: boolean;
  /**
   * Codex's native next-message suggestion plus its persisted switch. Optional
   * so existing fixtures and non-Codex composers need no changes.
   */
  composerPrediction?: ComposerPredictionControls;
};

/**
 * Rendered by chat's ChatInterface as the whole input area: textarea, pending
 * attachments, queued message, permission banner, voice input and the
 * model/permission popovers that drive the next turn.
 */
export default function ChatComposer({
  pendingPermissionRequests,
  handlePermissionDecision,
  handleGrantToolPermission,
  activity,
  isLoading,
  onAbortSession,
  canAbortSession = true,
  permissionMode,
  availablePermissionModes,
  onSelectPermissionMode,
  providerLabel,
  effort,
  availableEffortOptions,
  onSelectEffort,
  model,
  availableModelOptions,
  onSelectModel,
  modelsLoading,
  modelOptionsError,
  onRetryModelOptions,
  sessionSettingsFailed = false,
  onRetrySessionSettings,
  tokenBudget,
  onClearContext,
  onShowTokenUsage,
  slashCommandsCount,
  onToggleCommandMenu,
  hasInput,
  onClearInput,
  onSubmit,
  isDragActive,
  queuedDraft,
  queuedDrafts,
  codexControls,
  codexModelProviders,
  onExecutePlan,
  backgroundSendPrompt,
  onResolveBackgroundSendPrompt,
  isEditingSentMessage,
  onCancelEditMessage,
  scheduledMessages,
  onScheduleMessage,
  onCancelScheduledMessage,
  onMoveQueuedDraft,
  onEditQueuedDraft,
  onDeleteQueuedDraft,
  onSendMenuChoice,
  supportsSideQuestions,
  supportsSteering = false,
  pendingSteers = NO_PENDING_STEERS,
  attachedFiles,
  onRemoveAttachment,
  todoSourceIds = [],
  storedAttachments = [],
  onRemoveStoredAttachment,
  onDetachTodoSource,
  todoNotice,
  pendingTodoCount = 0,
  onOpenTodoList,
  localTodoCommand = false,
  attachmentRejections,
  onDismissAttachmentRejections,
  showFileDropdown,
  filteredFiles,
  selectedFileIndex,
  onSelectFile,
  filteredCommands,
  selectedCommandIndex,
  onCommandSelect,
  onCloseCommandMenu,
  isCommandMenuOpen,
  frequentCommands,
  getRootProps,
  getInputProps,
  openAttachmentPicker,
  inputHighlightRef,
  renderInputWithMentions,
  textareaRef,
  input,
  onVoiceTranscript,
  onInputChange,
  onTextareaClick,
  onTextareaKeyDown,
  onTextareaPaste,
  onTextareaScrollSync,
  onTextareaInput,
  onTextareaResize,
  isInputFocused = false,
  onInputFocusChange,
  placeholder,
  isTextareaExpanded,
  isVisible = true,
  sendByCtrlEnter,
  composerPrediction,
}: ChatComposerProps) {
  const { t } = useTranslation('chat');
  const fileDropdownRef = useRef<HTMLDivElement | null>(null);
  const selectedFileRef = useRef<HTMLDivElement | null>(null);
  const commandMenuPosition = useMemo(() => {
    if (!isCommandMenuOpen) {
      return { top: 0, left: 16, bottom: 90 };
    }
    const textareaRect = textareaRef.current?.getBoundingClientRect();
    return {
      top: textareaRect ? Math.max(16, textareaRect.top - 316) : 0,
      left: textareaRect ? textareaRect.left : 16,
      bottom: textareaRect ? window.innerHeight - textareaRect.top + 8 : 90,
    };
  }, [isCommandMenuOpen, textareaRef]);

  useEffect(() => {
    const dropdown = fileDropdownRef.current;
    const selectedFile = selectedFileRef.current;
    if (!showFileDropdown || !dropdown || !selectedFile) {
      return;
    }

    const itemTop = selectedFile.offsetTop;
    const itemBottom = itemTop + selectedFile.offsetHeight;
    const visibleTop = dropdown.scrollTop;
    const visibleBottom = visibleTop + dropdown.clientHeight;

    if (itemTop < visibleTop) {
      dropdown.scrollTop = itemTop;
    } else if (itemBottom > visibleBottom) {
      dropdown.scrollTop = itemBottom - dropdown.clientHeight;
    }
  }, [selectedFileIndex, showFileDropdown]);

  // Voice state is hosted here (not in the mic button) so the main Send button can stop
  // recording and send the transcript in one tap, the way the mic button drops it in the box.
  const voiceAvailable = useVoiceAvailable();
  const [voiceError, setVoiceError] = useState<string | null>(null);
  const voiceErrorTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const handleVoiceError = useCallback((msg: string) => {
    setVoiceError(msg);
    if (voiceErrorTimer.current) clearTimeout(voiceErrorTimer.current);
    voiceErrorTimer.current = setTimeout(() => setVoiceError(null), 4000);
  }, []);
  useEffect(() => () => {
    if (voiceErrorTimer.current) clearTimeout(voiceErrorTimer.current);
  }, []);
  const noopTranscript = useCallback(() => {}, []);
  const { state: voiceState, toggle: voiceToggle, stop: voiceStop } = useVoiceInput(
    onVoiceTranscript ?? noopTranscript,
    handleVoiceError,
  );
  const isRecording = voiceState === 'recording';
  const isTranscribing = voiceState === 'transcribing';

  // The mobile layout is gated by the same 640px breakpoint as the composer's
  // sm: utilities, so CSS and the React branches below cannot disagree.
  const { isMobile } = useDeviceSettings({ mobileBreakpoint: 640, trackPWA: false });
  const nativeVoiceSessionId = codexControls?.state?.runtime === 'app-server'
    ? codexControls.sessionId
    : null;
  const nativeVoiceTarget = nativeVoiceSessionId || codexControls?.createVoiceSession;
  const androidBridge = isMobile && voiceState === 'idle' && nativeVoiceTarget ? getAndroidBridge() : null;
  const openVoiceChat = androidBridge?.openVoiceChat;
  const canOpenNativeVoice = !!nativeVoiceTarget && typeof openVoiceChat === 'function';
  const openNativeVoice = canOpenNativeVoice
    ? async () => {
        try {
          const sessionId = typeof nativeVoiceTarget === 'string' ? nativeVoiceTarget : await nativeVoiceTarget();
          await openVoiceChat.call(androidBridge, sessionId);
        } catch (error) {
          handleVoiceError(error instanceof Error && error.message ? error.message : t('voice.openFailed'));
        }
      }
    : undefined;
  const nativeVoicePending = canOpenNativeVoice && !nativeVoiceSessionId && codexControls?.pending === true;
  // Which bottom sheet is open, if any. Kept here because both the collapsed +
  // and the expanded settings entry open them, and the provider panels portal
  // into the settings sheet.
  const [mobileSheet, setMobileSheet] = useState<'actions' | 'settings' | null>(null);
  // The settings sheet's portal host. A ref callback stores the mounted node; it
  // becomes null when the sheet closes, which hides routine provider settings
  // again while their panels stay mounted for blocking questions.
  const [mobileSettingsHost, setMobileSettingsHost] = useState<HTMLDivElement | null>(null);
  // Stable so React does not detach/reattach the portal host every render.
  const setMobileSettingsNode = useCallback((node: HTMLDivElement | null) => {
    setMobileSettingsHost((previous) => (previous === node ? previous : node));
  }, []);

  // The sheets are phone-only chrome. Leaving the phone closes them through the
  // shared Dialog's own open=false path so its overlay, scroll lock and saved
  // focus are released; returning to the phone keeps them closed. Adjusting
  // during render discards the stale value before it can paint.
  if (!isMobile && mobileSheet !== null) setMobileSheet(null);

  // Detect if an interactive panel that takes the person's answer is active:
  // a question from the agent, or an MCP server's request for input.
  const hasQuestionPanel = pendingPermissionRequests.some(
    (r) => r.toolName === 'AskUserQuestion' || r.toolName === MCP_ELICITATION_TOOL_NAME
  );

  // Hide the thinking/status bar while any permission request is pending
  const hasPendingPermissions = pendingPermissionRequests.length > 0;
  const hasBlockingCodexQuestion = Boolean(codexControls?.state?.questions.some((request) => request.isBlocking));
  // Provider toolbars sit above the input, so their activity belongs inside it.
  const hasControlPanel = Boolean(codexControls);
  // A Worker run can outlive the main turn. On mobile its existing settings
  // spinner lives in the closed sheet, so the always-visible toolbar mirrors it.
  const hasActiveWorkers = codexControls?.hasActiveWorkers === true;
  // Keep status components mounted while idle so their exit animation can finish.
  const showFloatingActivity = !hasPendingPermissions && !hasControlPanel;
  const hasFloatingActivityIndicator = Boolean(activity && showFloatingActivity);

  // Native Codex Plan is owned by its app-server runtime, not the generic
  // permission mode; SDK sessions can carry a stale native mode. Other
  // providers only advertise Plan through their real permission capabilities.
  const isPlanMode = codexControls
    ? codexControls.state?.runtime === 'app-server' && codexControls.state.mode === 'plan'
    : permissionMode === 'plan' && availablePermissionModes.includes('plan');

  // A blank, unfocused mobile composer is the single-line capsule. Any draft,
  // attachment, edit, or live recording keeps it expanded so state is never
  // hidden behind a sheet or collapsed under the user's caret. While a sheet is
  // open the expanded frame stays behind it so its trigger remains mounted for
  // focus restoration and closing does not jump the layout.
  const mobileCompact = isMobile
    && mobileSheet === null
    && !isInputFocused
    && input.trim().length === 0
    && attachedFiles.length === 0
    && !isEditingSentMessage
    && !isRecording
    && !isTranscribing;

  const hasDraft = input.trim().length > 0;

  // Mobile and desktop frames use different rows, font sizes and min heights,
  // but the inline height written by the last autosize overrides those classes.
  // Re-measure with the hook's own routine when only the frame changes; typing
  // keeps its existing onInput autosize, so this is not a per-keystroke layout.
  useLayoutEffect(() => {
    // Nothing is laid out while the chat tab is hidden; measuring here would
    // freeze a zero-height result. Becoming visible re-runs this effect, so the
    // same autosize and mention-overlay sync happen in the commit before paint.
    if (!isVisible) return;
    const textarea = textareaRef.current;
    if (!textarea) return;
    if (!hasDraft) {
      // Blank desktop must keep its native two-row height, never expanded.
      textarea.style.height = 'auto';
      return;
    }
    // The textarea transitions all properties for 150ms; measuring mid-flight
    // would freeze an interpolated padding/font height. Reading scrollHeight
    // forces the final CSS layout, so suppress the transition for this one
    // measurement and restore it before paint.
    const previousTransition = textarea.style.transition;
    textarea.style.transition = 'none';
    try {
      onTextareaResize?.(textarea);
      onTextareaScrollSync(textarea);
    } finally {
      textarea.style.transition = previousTransition;
    }
  }, [isMobile, mobileCompact, isVisible, hasDraft, textareaRef, onTextareaResize, onTextareaScrollSync]);

  // Every card renders in send order; `queuedDraft` alone is still honoured so
  // single-message callers keep working.
  const pendingDrafts = queuedDrafts ?? (queuedDraft ? [queuedDraft] : []);
  const hasQueuedDraft = pendingDrafts.length > 0;
  const queueFull = pendingDrafts.length >= MAX_QUEUED_MESSAGES;
  const modelRequired = codexControls?.state?.runtime === 'app-server' && codexControls.state.modelSelection?.model === null;
  // Only linked todo ids are a "source"; stored attachments without ids are
  // ordinary draft files and keep the normal provider/validation behaviour.
  const hasTodoSource = todoSourceIds.length > 0;
  // A full queue still routes a submit through the queue action: the hook
  // rejects it visibly and keeps the text. Falling through to `onAbortSession`
  // would stop the running turn instead of refusing the extra message.
  const canQueueDraft = !localTodoCommand && !modelRequired && isLoading
    && Boolean(input.trim() || attachedFiles.length > 0 || storedAttachments.length > 0);
  // A draft turns the main Stop button into Queue; retain the inline Stop in that case.
  const showInlineActivity = hasControlPanel && !hasPendingPermissions && (!hasBlockingCodexQuestion || canQueueDraft);
  const submitHint = modelRequired ? t('codex.modelRequired') : queueFull && isLoading
    ? t('input.hintText.queueFull', {
      count: MAX_QUEUED_MESSAGES,
      defaultValue: 'Queue is full ({{count}}). Send or delete one first',
    })
    : canQueueDraft
      ? hasQueuedDraft
        ? t('input.hintText.queueNext', { defaultValue: 'Enter to queue another message' })
        : t('input.hintText.queue', { defaultValue: 'Enter to queue your next message' })
      : sendByCtrlEnter
        ? t('input.hintText.ctrlEnter')
        : t('input.hintText.enter');
  const submitAriaLabel = isTranscribing
    ? t('input.send')
    : canQueueDraft
      ? t('input.queue.sendNext', { defaultValue: 'Queue next message' })
      : isLoading
        ? t('input.stop')
        : t('input.send');
  // The send menu's rows gate on the same "is there anything to send" test.
  const hasAnyInput = Boolean(input.trim() || attachedFiles.length > 0 || storedAttachments.length > 0);

  // A visible native suggestion is painted through the textarea's own
  // placeholder, so its value, draft and mention highlight stay untouched until
  // the user accepts it. `input === ''` mirrors the prediction hook's own
  // condition; any other text falls back to the ordinary placeholder.
  const composerSuggestionHint = input === '' ? composerPrediction?.suggestion ?? null : null;
  // The capsule needs a short hint unless a native suggestion is ready; the
  // full placeholder stays the accessible name and returns as soon as the
  // composer expands.
  const compactPlaceholder = t('mobileComposer.compactPlaceholder', {
    provider: providerLabel,
    defaultValue: 'Ask {{provider}}',
  });
  const textareaPlaceholder = composerSuggestionHint
    ?? (mobileCompact ? compactPlaceholder : placeholder);

  const selectedModelOption = availableModelOptions.find((option) => option.value === model);
  const modelLabel = selectedModelOption?.label || model || t('composer.selectServiceModel');
  const effortLabel = effort === DEFAULT_EFFORT_VALUE
    ? t('mobileComposer.effortDefault', { defaultValue: 'Default' })
    : effort;
  const mobileConfigLabel = modelLabel
    || (availableEffortOptions.length > 0 ? effortLabel : t('mobileComposer.modelSettings', { defaultValue: 'Model & runtime' }));
  const showMobileEffort = availableEffortOptions.length > 0 && effort !== DEFAULT_EFFORT_VALUE;
  const openMobileSettings = () => {
    if (codexModelProviders) {
      void codexModelProviders.refresh().catch(() => {});
      if (codexModelProviders.available) void codexModelProviders.loadModels(codexModelProviders.modelProvider).catch(() => {});
    }
    setMobileSheet('settings');
  };

  const voiceChatLabel = t('voice.chat');
  const primaryAction = canOpenNativeVoice && !hasAnyInput && !isLoading && !activity ? (
    <Button
      type="button"
      size="icon"
      onClick={openNativeVoice}
      // Keep the textarea focused until the tap lands, as with the + button.
      onPointerDown={(event) => event.preventDefault()}
      disabled={nativeVoicePending}
      aria-label={voiceChatLabel}
      title={voiceChatLabel}
      className="h-11 w-11 shrink-0 rounded-full [&_svg]:size-5"
    >
      <AudioLines aria-hidden="true" />
    </Button>
  ) : (
    <PromptInputSubmit
      onClick={
        localTodoCommand
          ? (e: MouseEvent<HTMLButtonElement>) => {
              e.preventDefault();
              onSubmit(e);
            }
          : canQueueDraft
            ? (e: MouseEvent<HTMLButtonElement>) => {
                e.preventDefault();
                onSubmit(e);
              }
            : isLoading
              // A composer that still has content must never turn its submit
              // control into Stop; only an empty composer is one-tap abort.
              ? hasAnyInput
                ? (e: MouseEvent<HTMLButtonElement>) => { e.preventDefault(); }
                : onAbortSession
              : isRecording
                ? (e: MouseEvent<HTMLButtonElement>) => {
                    e.preventDefault();
                    voiceStop({ send: true });
                  }
                : undefined
      }
      disabled={
        isTranscribing
          ? true
          : localTodoCommand
            ? !hasAnyInput
            : !isLoading && modelRequired
              ? true
              : isLoading
                // The empty composer's one-tap Stop follows the same interruption
                // rule as the send menu's Stop row.
                ? !hasAnyInput && !canAbortSession
                : isRecording
                  ? false
                  : !hasAnyInput
      }
      aria-label={submitAriaLabel}
      title={submitAriaLabel}
      className={isMobile ? 'h-11 w-11 shrink-0 rounded-full' : 'h-10 w-10 shrink-0 sm:h-10 sm:w-10'}
    >
      {isTranscribing ? (
        <Loader2 className="h-4 w-4 animate-spin" />
      ) : canQueueDraft ? (
        <ArrowUpIcon className="h-4 w-4" />
      ) : undefined}
    </PromptInputSubmit>
  );

  const todoButton = onOpenTodoList && (
    <button
      type="button"
      onClick={onOpenTodoList}
      aria-haspopup="dialog"
      className="flex h-8 shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-lg border border-border/60 bg-background px-2.5 text-xs font-medium transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      <ListTodoIcon className="h-4 w-4" aria-hidden="true" />
      <span>Todo({pendingTodoCount})</span>
    </button>
  );

  return (
    <div className={`chat-composer-shell relative px-2 pb-[calc(1.5rem+env(safe-area-inset-bottom,0px))] pt-0 sm:px-4 sm:pb-4 md:px-4 md:pb-6 ${codexControls?.state?.questions.length ? 'flex min-h-0 flex-col' : 'flex-shrink-0'}`}>
      {showFloatingActivity && (
        // The outer box is inset by the shell's horizontal padding so it matches the
        // shell's content box. The input below takes its percentage width from that
        // content box, so the tabs line up with the input's edges at every pane width.
        <div className="pointer-events-none absolute inset-x-2 bottom-full z-10 translate-y-px bg-transparent sm:inset-x-4">
          <div className="mx-auto chat-content-width">
            <ActivityIndicator activity={activity} onAbort={onAbortSession} isInputFocused={isInputFocused} />
          </div>
        </div>
      )}

      {pendingPermissionRequests.length > 0 && (
        <div className="mx-auto mb-3 w-full chat-content-width">
          <PermissionRequestsBanner
            pendingPermissionRequests={pendingPermissionRequests}
            providerLabel={providerLabel}
            handlePermissionDecision={handlePermissionDecision}
            handleGrantToolPermission={handleGrantToolPermission}
          />
        </div>
      )}

      <ScheduledMessageList
        scheduledMessages={scheduledMessages}
        onCancel={onCancelScheduledMessage}
      />

      {sessionSettingsFailed && (
        <div className="mx-auto mb-2 flex w-full chat-content-width items-center gap-2 rounded-xl border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-foreground">
          <span role="alert" className="min-w-0 flex-1">
            {t('composer.sessionSettingsFailed', {
              defaultValue: 'Could not load this session’s model settings. Retry before changing them.',
            })}
          </span>
          <Button type="button" variant="outline" size="sm" onClick={onRetrySessionSettings}>
            {t('composer.retrySessionSettings', { defaultValue: 'Retry' })}
          </Button>
        </div>
      )}

      {isEditingSentMessage && (
        <div className="mx-auto mb-2 flex w-full chat-content-width items-center gap-2 rounded-xl border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-foreground">
          <PencilIcon className="h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
          <span className="min-w-0 flex-1">
            {t('composer.editing.title')}
            {' — '}
            <span className="text-muted-foreground">{t('composer.editing.filesNotReverted')}</span>
          </span>
          <button
            type="button"
            onClick={onCancelEditMessage}
            className="shrink-0 rounded-md px-2 py-1 font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
          >
            {t('composer.editing.cancel')}
          </button>
        </div>
      )}

      {codexControls && <CodexControlPanel key={codexControls.sessionId ?? 'new'} controls={codexControls} modelProviders={codexModelProviders} hasQueuedDraft={hasQueuedDraft} hasRunningTasks={isLoading || Boolean(activity)} onExecutePlan={onExecutePlan ?? (() => {})} settingsContainer={isMobile ? mobileSettingsHost : undefined} todoButton={isMobile ? undefined : todoButton} />}
      <BackgroundSendDialog
        prompt={backgroundSendPrompt}
        supportsSideQuestions={supportsSideQuestions && !hasTodoSource}
        hasText={Boolean(input.trim())}
        onResolve={onResolveBackgroundSendPrompt}
      />

      {isMobile && composerPrediction?.available && (composerPrediction.pending || composerPrediction.unavailable) && (
        <div className="mx-auto mb-1 w-full chat-content-width px-3">
          <ComposerPredictionStatus
            enabled={composerPrediction.enabled}
            onChange={composerPrediction.setEnabled}
            showToggle={false}
            pending={composerPrediction.pending}
            unavailable={composerPrediction.unavailable}
            unavailableReason={composerPrediction.unavailableReason}
            className="max-w-full"
          />
        </div>
      )}

      {(hasTodoSource || todoNotice) && (
        <div className="mx-auto mb-2 flex w-full chat-content-width flex-wrap items-center gap-2 rounded-xl border border-primary/25 bg-primary/5 px-3 py-2 text-xs">
          {hasTodoSource && (
            <>
              <span className="font-medium text-foreground">
                {t('projectTodo.sourceLabel', { count: todoSourceIds.length, defaultValue: 'Linked todos: {{count}}' })}
              </span>
              <span className="text-muted-foreground">
                {t('projectTodo.sourceActionsHint', {
                  defaultValue: 'Linked todos support send, queue, or insert into the current task',
                })}
              </span>
              {onDetachTodoSource && (
                <button
                  type="button"
                  onClick={onDetachTodoSource}
                  className="ml-auto shrink-0 rounded-md px-2 py-1 font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                >
                  {t('projectTodo.detachSources', { defaultValue: 'Unlink todos (text and attachments stay)' })}
                </button>
              )}
            </>
          )}
          {todoNotice && <span className="min-w-0 flex-1 truncate text-muted-foreground" role="status">{todoNotice}</span>}
        </div>
      )}

      {pendingSteers.map((steer) => (
        <SteeredMessageCard key={steer.messageId} steer={steer} providerLabel={providerLabel} />
      ))}

      {isMobile && showInlineActivity && (
        <div className="mx-auto w-full chat-content-width">
          <ActivityIndicator activity={activity} onAbort={onAbortSession} variant="inline" />
        </div>
      )}

      <div className={`mx-auto w-full chat-content-width${pendingDrafts.length > 1 ? ' max-h-[40dvh] overflow-y-auto overscroll-contain' : ''}`}>
        {pendingDrafts.map((draft, index) => (
          <QueuedMessageCard
            key={draft.id ?? `${index}-${draft.content.slice(0, 24)}`}
            content={draft.content}
            attachmentCount={draft.uploadedAttachments?.length ?? draft.attachments.length}
            controls={codexControls}
            canSteerMode={draft.options?.collaborationMode !== 'plan'}
            isHead={index === 0}
            position={index + 1}
            total={pendingDrafts.length}
            onMove={onMoveQueuedDraft && ((direction) => onMoveQueuedDraft(direction, draft.id, index))}
            onEdit={() => onEditQueuedDraft(draft.id, index)}
            onDelete={() => onDeleteQueuedDraft(draft.id, index)}
          />
        ))}
      </div>

      {/* The question panel replaces the input, but how to answer often depends on
          how much context is left, so the token usage stays reachable below it. */}
      {hasQuestionPanel && (
        <div className="mx-auto flex w-full chat-content-width justify-end">
          <TokenUsageSummary usage={tokenBudget} onClick={onShowTokenUsage} />
        </div>
      )}

      {!hasQuestionPanel && <div className="relative mx-auto w-full chat-content-width">
        {showFileDropdown && filteredFiles.length > 0 && (
          <div
            ref={fileDropdownRef}
            className="absolute bottom-full left-0 right-0 z-50 mb-2 max-h-48 overflow-y-auto rounded-xl border border-border/50 bg-card/95 shadow-lg backdrop-blur-md"
          >
            {filteredFiles.map((file, index) => (
              <div
                key={file.path}
                ref={index === selectedFileIndex ? selectedFileRef : undefined}
                className={`cursor-pointer touch-manipulation border-b border-border/30 px-4 py-3 last:border-b-0 ${
                  index === selectedFileIndex
                    ? 'bg-primary/8 text-primary'
                    : 'text-foreground hover:bg-accent/50'
                }`}
                onMouseDown={(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                }}
                onClick={(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                  onSelectFile(file);
                }}
              >
                <div className="text-sm font-medium">{file.name}</div>
                <div className="font-mono text-xs text-muted-foreground">{file.path}</div>
              </div>
            ))}
          </div>
        )}

        <CommandMenu
          commands={filteredCommands}
          selectedIndex={selectedCommandIndex}
          onSelect={onCommandSelect}
          onClose={onCloseCommandMenu}
          position={commandMenuPosition}
          isOpen={isCommandMenuOpen}
          frequentCommands={frequentCommands}
        />

        <PromptInput
          onSubmit={onSubmit as (event: FormEvent<HTMLFormElement>) => void}
          status={isLoading ? 'streaming' : 'ready'}
          className={[
            isTextareaExpanded ? 'chat-input-expanded' : '',
            hasFloatingActivityIndicator && !isMobile ? 'rounded-t-none' : '',
            isMobile
              ? mobileCompact
                ? 'flex items-center gap-1 rounded-[1.375rem] px-1.5 py-1'
                : 'rounded-2xl'
              : '',
          ].filter(Boolean).join(' ')}
          {...getRootProps()}
        >
          {showInlineActivity && !isMobile && (
            <ActivityIndicator activity={activity} onAbort={onAbortSession} variant="inline" />
          )}
          {isDragActive && (
            <div className="absolute inset-0 z-50 flex items-center justify-center rounded-2xl border-2 border-dashed border-primary/50 bg-primary/15">
              <div className="rounded-xl border border-border/30 bg-card p-4 shadow-lg">
                <svg className="mx-auto mb-2 h-8 w-8 text-primary" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeWidth={2}
                    d="M7 16a4 4 0 01-.88-7.903A5 5 0 1115.9 6L16 6a5 5 0 011 9.9M15 13l-3-3m0 0l-3 3m3-3v12"
                  />
                </svg>
                <p className="text-sm font-medium">Drop files here</p>
              </div>
            </div>
          )}

          {(attachmentRejections.length > 0 || attachedFiles.length > 0 || storedAttachments.length > 0) && (
            <PromptInputHeader className="flex flex-col gap-2">
              <AttachmentRejectionNotice
                rejections={attachmentRejections}
                onDismiss={onDismissAttachmentRejections}
              />
              {(attachedFiles.length > 0 || storedAttachments.length > 0) && (
                <div className="rounded-xl bg-muted/40 p-2">
                  <div className="flex flex-wrap gap-2">
                    {attachedFiles.map((file, index) => (
                      <ComposerAttachment
                        key={`${file.name}-${file.lastModified}-${index}`}
                        file={file}
                        onRemove={() => onRemoveAttachment(index)}
                      />
                    ))}
                  {storedAttachments.map((attachment, index) => (
                    <div
                      key={`stored-${attachment.path ?? attachment.name ?? index}`}
                      className="flex h-10 max-w-full items-center gap-2 rounded-lg border border-border/50 bg-background/80 px-2 text-xs"
                    >
                      <PaperclipIcon className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden />
                      <span className="min-w-0 truncate" title={attachment.name ?? attachment.path}>
                        {attachment.name ?? attachment.path}
                      </span>
                      {onRemoveStoredAttachment && (
                        <button
                          type="button"
                          onClick={() => onRemoveStoredAttachment(index)}
                          aria-label={t('input.attachments.removeAttachment', {
                            name: attachment.name ?? attachment.path ?? '',
                            defaultValue: 'Remove {{name}}',
                          })}
                          className="shrink-0 rounded-full p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground"
                        >
                          <XIcon className="h-3 w-3" aria-hidden />
                        </button>
                      )}
                    </div>
                  ))}
                  </div>
                </div>
              )}
            </PromptInputHeader>
          )}

          <input {...getInputProps()} />

          <PromptInputBody className={isMobile && mobileCompact ? 'order-2 min-w-0 flex-1' : undefined}>
            <div ref={inputHighlightRef} aria-hidden="true" className="pointer-events-none absolute inset-0 overflow-hidden rounded-xl">
              <div
                className={[
                  'chat-input-placeholder block w-full whitespace-pre-wrap break-words text-transparent',
                  isMobile ? 'px-3 py-2.5 text-base leading-6' : 'px-4 py-2 text-sm leading-6',
                ].join(' ')}
              >
                {renderInputWithMentions(input)}
              </div>
            </div>

            <PromptInputTextarea
              ref={textareaRef}
              dir="auto"
              value={input}
              onChange={onInputChange}
              onClick={onTextareaClick}
              onKeyDown={onTextareaKeyDown}
              onPaste={onTextareaPaste}
              onScroll={(event) => onTextareaScrollSync(event.target as HTMLTextAreaElement)}
              onFocus={() => onInputFocusChange?.(true)}
              onBlur={() => onInputFocusChange?.(false)}
              onInput={onTextareaInput}
              // Keep the accessible name stable: the suggestion replaces the
              // placeholder visually but must not rename the field.
              aria-label={placeholder}
              placeholder={textareaPlaceholder}
              rows={isMobile ? (mobileCompact ? 1 : 3) : undefined}
              className={isMobile
                ? `px-3 py-2.5 text-base leading-6 ${mobileCompact ? '' : 'min-h-24'}`
                : undefined}
            />
            {composerSuggestionHint !== null && !isMobile && (
              <ComposerPredictionActions
                onAccept={() => { composerPrediction?.accept(); }}
                onDismiss={() => { composerPrediction?.dismiss(); }}
              />
            )}
        </PromptInputBody>

        <PromptInputFooter
          className={isMobile
            ? mobileCompact
              ? 'contents'
              : 'flex-wrap gap-y-1 border-t-0 px-2 py-1.5'
            : 'flex-wrap gap-y-1'}
        >
          <PromptInputTools className={isMobile ? `${mobileCompact ? 'order-1' : ''} min-w-0 shrink-0` : 'min-w-0'}>
            {isMobile ? (
              <>
              <PromptInputButton
                tooltip={{ content: t('mobileComposer.actions', { defaultValue: 'Add attachment or action' }) }}
                onClick={() => setMobileSheet('actions')}
                // Keep the textarea focused so tapping an expanded control does
                // not collapse the composer before the click lands.
                onPointerDown={(event) => event.preventDefault()}
                aria-label={t('mobileComposer.actions', { defaultValue: 'Add attachment or action' })}
                aria-haspopup="dialog"
                className={`${mobileCompact ? 'h-11 w-11' : 'h-9 w-9'} shrink-0 rounded-full border border-border/60 bg-muted/40 [&_svg]:size-5`}
              >
                <PlusIcon />
              </PromptInputButton>
              {hasActiveWorkers && (
                <span
                  role="status"
                  aria-label={t('codex.workersActive')}
                  title={t('codex.workersActive')}
                  data-testid="mobile-worker-indicator"
                  className="inline-flex shrink-0 items-center justify-center text-muted-foreground"
                >
                  <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                </span>
              )}
              {isPlanMode && (
                <span className="shrink-0 whitespace-nowrap px-1 text-xs font-medium text-primary">
                  {t('mobileComposer.plan', { defaultValue: 'Plan' })}
                </span>
              )}
              {composerSuggestionHint !== null && !mobileCompact && (
                <ComposerPredictionActions
                  inline
                  onAccept={() => { composerPrediction?.accept(); }}
                  onDismiss={() => { composerPrediction?.dismiss(); }}
                />
              )}
              {(isRecording || isTranscribing) && (
                <VoiceInputButton state={voiceState} onToggle={voiceToggle} />
              )}
              </>
            ) : (
              <>
                <PromptInputButton
                  tooltip={{ content: t('input.attachFiles') }}
                  onClick={openAttachmentPicker}
                  aria-label={t('input.attachFiles')}
                >
                  <PaperclipIcon />
                </PromptInputButton>

                {onVoiceTranscript && voiceAvailable && (
                  <VoiceInputButton state={voiceState} onToggle={voiceToggle} errorMsg={voiceError} />
                )}

                <TokenUsageSummary provider={providerLabel.toLowerCase()} usage={tokenBudget} onClick={onShowTokenUsage} />

                {onClearContext && (
                  <PromptInputButton
                    tooltip={{ content: t('misc.clearContext') }}
                    onClick={onClearContext}
                    // A running turn is still writing to the context being cleared.
                    disabled={isLoading}
                    aria-label={t('misc.clearContext')}
                  >
                    <EraserIcon />
                  </PromptInputButton>
                )}

                {composerPrediction?.available && (
                  <ComposerPredictionStatus
                    unsupported={composerPrediction.unsupported}
                    enabled={composerPrediction.enabled}
                    onChange={composerPrediction.setEnabled}
                    pending={composerPrediction.pending}
                    unavailable={composerPrediction.unavailable}
                    unavailableReason={composerPrediction.unavailableReason}
                  />
                )}

                <PromptInputButton
                  tooltip={{ content: t('input.showAllCommands') }}
                  onClick={onToggleCommandMenu}
                  className="relative"
                >
                  <MessageSquareIcon />
                  {slashCommandsCount > 0 && (
                    <span
                      className="absolute -right-1 -top-1 flex h-4 w-4 items-center justify-center rounded-full bg-primary text-[10px] font-bold text-primary-foreground"
                    >
                      {slashCommandsCount}
                    </span>
                  )}
                </PromptInputButton>

                {hasInput && (
                  <PromptInputButton
                    tooltip={{ content: t('input.clearInput', { defaultValue: 'Clear input' }) }}
                    onClick={onClearInput}
                    className="hidden sm:flex"
                  >
                    <XIcon />
                  </PromptInputButton>
                )}
              </>
            )}
          </PromptInputTools>

          <div className={
            isMobile
              ? mobileCompact
                ? 'order-3 flex shrink-0 items-center gap-1.5 sm:gap-2'
                : 'ml-auto flex min-w-0 flex-1 items-center justify-end gap-1.5 sm:gap-2'
              : 'ml-auto flex shrink-0 items-center gap-1.5 sm:gap-2'
          }>
            {!isMobile && (
              <>
                <ScheduleMessagePopover
                  disabled={!input.trim() || modelRequired || hasTodoSource}
                  onSchedule={onScheduleMessage}
                />

                <ComposerModelMenu
                  key={codexControls?.sessionId ?? 'new'}
                  effort={effort}
                  effortOptions={availableEffortOptions}
                  onSelectEffort={onSelectEffort}
                  model={model}
                  modelOptions={availableModelOptions}
                  onSelectModel={onSelectModel}
                  modelsLoading={modelsLoading}
                  modelOptionsError={modelOptionsError}
                  onRetryModelOptions={onRetryModelOptions}
                  onOpen={codexModelProviders?.available
                    ? () => { void codexModelProviders.loadModels(codexModelProviders.modelProvider).catch(() => {}); }
                    : undefined}
                />

                <ComposerPermissionMenu
                  permissionMode={permissionMode}
                  permissionModes={availablePermissionModes}
                  onSelectPermissionMode={onSelectPermissionMode}
                  providerLabel={providerLabel}
                />
                {!codexControls && todoButton}
              </>
            )}

            {isMobile && !mobileCompact && (
              <button
                type="button"
                onClick={openMobileSettings}
                // Same focus-preserving rule as +, since this button only exists
                // while the expanded composer is mounted.
                onPointerDown={(event) => event.preventDefault()}
                aria-haspopup="dialog"
                aria-label={t('mobileComposer.settings', { defaultValue: 'Chat settings' })}
                className="flex h-9 min-w-0 max-w-[9.5rem] items-center gap-1.5 rounded-full border border-border/60 bg-muted/40 px-2.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
              >
                <SlidersHorizontalIcon className="h-4 w-4 shrink-0" />
                <span className="min-w-0 truncate text-foreground">{mobileConfigLabel}</span>
                {showMobileEffort && (
                  <span className="hidden shrink-0 truncate text-muted-foreground min-[380px]:inline">· {effortLabel}</span>
                )}
              </button>
            )}

            {!localTodoCommand && (isLoading || activity?.background) && hasAnyInput && !isRecording && !isTranscribing ? (
              // The caret menu replaces the plain button only when there is
              // something to send: an empty composer during a turn keeps the
              // one-tap Stop, and during background work the plain disabled ↑.
              <ComposerSendMenu
                state={isLoading ? 'responding' : 'background'}
                hasInput={hasAnyInput}
                hasText={Boolean(input.trim())}
                canAbortSession={canAbortSession}
                supportsSideQuestions={supportsSideQuestions && !hasTodoSource}
                supportsSteering={supportsSteering}
                sendByCtrlEnter={sendByCtrlEnter}
                onSelect={(choice) => {
                  if (choice === 'stop') {
                    onAbortSession();
                    return;
                  }
                  onSendMenuChoice?.(choice);
                }}
              />
            ) : primaryAction}
          </div>

          {!hasBlockingCodexQuestion && <div
            className={`order-last hidden basis-full px-2 text-center text-xs leading-4 text-muted-foreground/50 transition-opacity duration-200 lg:block ${
              input.trim() && !canQueueDraft ? 'opacity-0' : 'opacity-100'
            }`}
          >
            {submitHint}
          </div>}
        </PromptInputFooter>
        </PromptInput>

        <MobileComposerSheet
          open={isMobile && mobileSheet === 'actions'}
          onOpenChange={(open) => setMobileSheet(open ? 'actions' : null)}
          title={t('mobileComposer.actionsTitle', { defaultValue: 'Add to message' })}
          doneLabel={t('mobileComposer.done', { defaultValue: 'Done' })}
        >
          {(close) => (
            <div className="space-y-1">
              <MobileSheetAction
                icon={<SlidersHorizontalIcon />}
                label={t('mobileComposer.settings', { defaultValue: 'Chat settings' })}
                onClick={openMobileSettings}
              />
              {onOpenTodoList && (
                <MobileSheetAction
                  icon={<ListTodoIcon />}
                  label={`Todo(${pendingTodoCount})`}
                  onClick={() => { close(); onOpenTodoList(); }}
                />
              )}
              <MobileSheetAction
                icon={<PaperclipIcon />}
                label={t('input.attachFiles')}
                onClick={() => { close(); openAttachmentPicker(); }}
              />
              {(canOpenNativeVoice || (onVoiceTranscript && voiceAvailable)) && (
                <MobileSheetAction
                  icon={<MicIcon />}
                  label={isRecording ? t('voice.stopRecording') : t('voice.input')}
                  disabled={nativeVoicePending}
                  onClick={() => { close(); void (openNativeVoice ?? voiceToggle)(); }}
                />
              )}
              <MobileSheetAction
                icon={<ActivityIcon />}
                label={t('mobileComposer.tokenUsage', { defaultValue: 'Token usage' })}
                onClick={() => { close(); onShowTokenUsage(); }}
              />
              {onClearContext && (
                <MobileSheetAction
                  icon={<EraserIcon />}
                  label={t('misc.clearContext')}
                  // A running turn is still writing to the context being cleared.
                  disabled={isLoading}
                  onClick={() => { close(); onClearContext(); }}
                />
              )}
              <MobileSheetAction
                icon={<MessageSquareIcon />}
                label={t('input.showAllCommands')}
                badge={slashCommandsCount || undefined}
                onClick={() => { close(); requestAnimationFrame(onToggleCommandMenu); }}
              />
              {hasInput && (
                <MobileSheetAction
                  icon={<XIcon />}
                  label={t('input.clearInput', { defaultValue: 'Clear input' })}
                  onClick={() => { close(); onClearInput(); }}
                />
              )}
              {composerPrediction?.available && (
                <div className="flex items-center justify-between gap-3 rounded-xl px-3 py-2.5">
                  <span className="text-sm text-muted-foreground">
                    {t('mobileComposer.prediction', { defaultValue: 'Next-message suggestions' })}
                  </span>
                  <ComposerPredictionStatus
                    unsupported={composerPrediction.unsupported}
                    enabled={composerPrediction.enabled}
                    onChange={composerPrediction.setEnabled}
                    pending={composerPrediction.pending}
                    unavailable={composerPrediction.unavailable}
                    unavailableReason={composerPrediction.unavailableReason}
                  />
                </div>
              )}
              <div className="flex flex-wrap items-center gap-3 rounded-xl px-3 py-2.5">
                <span className="min-w-0 flex-1 text-sm text-muted-foreground">
                  {t('schedule.trigger')}
                </span>
                <ScheduleMessagePopover
                  disabled={!input.trim() || modelRequired || hasTodoSource}
                  onSchedule={(scheduledFor) => { close(); onScheduleMessage(scheduledFor); }}
                  inline
                />
              </div>
            </div>
          )}
        </MobileComposerSheet>

        <MobileComposerSheet
          open={isMobile && mobileSheet === 'settings'}
          onOpenChange={(open) => setMobileSheet(open ? 'settings' : null)}
          title={t('mobileComposer.settingsTitle', { defaultValue: 'Chat settings' })}
          doneLabel={t('mobileComposer.done', { defaultValue: 'Done' })}
        >
          {() => (
            <div className="space-y-4">
              <label className="flex min-w-0 flex-col gap-1.5 text-xs font-medium">
                <span>{t('mobileComposer.model', { defaultValue: 'Model' })}</span>
                <select
                  value={model}
                  onChange={(event) => onSelectModel(event.target.value)}
                  disabled={modelsLoading && availableModelOptions.length === 0}
                  className="h-10 w-full min-w-0 rounded-lg border border-input bg-background px-3 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
                >
                  {availableModelOptions.length === 0 && (
                    <option value={model}>
                      {modelsLoading
                        ? t('mobileComposer.loadingModels', { defaultValue: 'Loading models…' })
                        : model || t('mobileComposer.noModels', { defaultValue: 'No models available' })}
                    </option>
                  )}
                  {availableModelOptions.length > 0
                    && !availableModelOptions.some((option) => option.value === model) && (
                      <option value={model} disabled={!model}>{modelLabel}</option>
                    )}
                  {availableModelOptions.map((option) => (
                    <option key={option.value} value={option.value}>{option.label || option.value}</option>
                  ))}
                </select>
              </label>

              {availableEffortOptions.length > 0 && (
                <label className="flex min-w-0 flex-col gap-1.5 text-xs font-medium">
                  <span>{t('mobileComposer.reasoning', { defaultValue: 'Reasoning' })}</span>
                  <select
                    value={effort}
                    onChange={(event) => onSelectEffort(event.target.value)}
                    className="h-10 w-full min-w-0 rounded-lg border border-input bg-background px-3 text-sm capitalize focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <option value={DEFAULT_EFFORT_VALUE}>{t('mobileComposer.effortDefault', { defaultValue: 'Default' })}</option>
                    {availableEffortOptions.map((option) => (
                      <option key={option.value} value={option.value}>{option.value}</option>
                    ))}
                  </select>
                </label>
              )}

              {availablePermissionModes.length > 0 && (
                <label className="flex min-w-0 flex-col gap-1.5 text-xs font-medium">
                  <span>{t('mobileComposer.permissions', { defaultValue: 'Permissions' })}</span>
                  <select
                    value={permissionMode}
                    onChange={(event) => onSelectPermissionMode(event.target.value as PermissionMode)}
                    className="h-10 w-full min-w-0 rounded-lg border border-input bg-background px-3 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    {availablePermissionModes.map((mode) => (
                      <option key={mode} value={mode}>
                        {t(`codex.modes.${mode}`, { defaultValue: mode })}
                      </option>
                    ))}
                  </select>
                </label>
              )}

              {codexControls && (
                <div className="min-w-0 space-y-2 border-t border-border/50 pt-3">
                  <p className="text-xs font-medium text-muted-foreground">
                    {t('mobileComposer.runtime', { defaultValue: 'Runtime settings' })}
                  </p>
                  <div ref={setMobileSettingsNode} />
                </div>
              )}
            </div>
          )}
        </MobileComposerSheet>
      </div>}

      {isMobile && voiceError && (
        <p role="alert" className="mx-auto mt-1 w-full chat-content-width px-2 text-center text-xs text-destructive">
          {voiceError}
        </p>
      )}
    </div>
  );
}
