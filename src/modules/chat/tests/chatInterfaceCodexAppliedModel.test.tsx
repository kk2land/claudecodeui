import assert from 'node:assert/strict';

import type { ComponentProps, ContextType } from 'react';
import { act, cleanup, render } from '@testing-library/react';
import { beforeEach, test, vi } from 'vitest';

import '@/modules/i18n';
import type ChatComposer from '@/modules/chat/composer/ChatComposer';
import type PlanHandoffContext from '@/modules/chat/context/PlanHandoffContext';
import type ChatMessagesPane from '@/modules/chat/transcript/ChatMessagesPane';
import type { ChatMessage, CodexModelProviderControls, CodexSessionState, Project, ProjectSession } from '@/shared/types';

type PlanHandoffContextValue = NonNullable<ContextType<typeof PlanHandoffContext>>;

/**
 * A saved selection naming another service than the native thread runs is a
 * branch-form value, never an applied route. The composer must keep showing the
 * route the thread really uses, and the shared model/effort controller must not
 * be synced to the saved target — otherwise editing reasoning later would send
 * a model the source thread never adopted.
 */

const harness = vi.hoisted(() => ({
  composer: vi.fn((_props: ComponentProps<typeof ChatComposer>) => null),
  syncSessionModel: vi.fn(),
  acknowledgeNativeModel: vi.fn(),
  rememberDraftSelection: vi.fn(),
  setProvider: vi.fn(),
  sessionSettingsLoaded: true,
  seedSessionSelection: vi.fn(),
  selectProviderModel: vi.fn(async () => {}),
  selectProviderEffort: vi.fn(async () => {}),
  // The scoped control result a native model pick receives.
  selectAck: null as CodexSessionState | null,
  selectError: null as Error | null,
  nativeSelect: vi.fn(),
  // A blank draft resolves only after its gateway catalog answers.
  controlsState: undefined as undefined | null | {
    runtime: 'app-server' | 'sdk';
    questions: never[];
    planHandoffSupported: boolean | undefined;
    mode: 'default' | 'plan';
  },
  hasSelection: true,
  nativeOptionsPending: false,
  draftStatus: 'session' as NonNullable<CodexModelProviderControls['draftStatus']>,
  draftModel: '',
  draftEffort: 'default',
  draftError: null as string | null,
  currentSessionId: 'source-session' as string | null,
  // The hook's own view: a cross-service saved target, or a same-service pending model.
  sameServiceTarget: false,
  // A native catalog overrides the static provider metadata once loaded.
  nativeOptions: null as ComponentProps<typeof ChatComposer>['availableModelOptions'] | null,
  staticEffortOptions: [] as ComponentProps<typeof ChatComposer>['availableEffortOptions'],
  // A null native route, to prove a nullable saved model is never sent as a choice.
  routeWithoutModel: false,
  // The selected provider, native runtime and advertised control decide whether a plan can be handed off.
  provider: 'codex' as 'codex' | 'claude',
  runtime: 'app-server' as 'app-server' | 'sdk',
  // Adapter capability and the actual CLI version gate the handoff independently.
  planHandoffSupported: true,
  nativePlanHandoffSupported: true as boolean | undefined,
  // The plan handoff card reads this from inside the chat tree.
  planHandoff: null as PlanHandoffContextValue | null,
  capturePlanHandoff: (value: PlanHandoffContextValue | null): void => { harness.planHandoff = value; },
  createSession: vi.fn(),
  sendMessage: vi.fn(),
  // A disconnected socket must not allocate a target it cannot send to.
  connected: true,
  staticModelOptions: [] as ComponentProps<typeof ChatComposer>['availableModelOptions'],
  composerStateArgs: null as { currentProviderEffort?: string; currentProviderModel?: string } | null,
  // The open transcript and the native mode decide whether the latest plan can be handed off.
  mode: 'default' as 'default' | 'plan',
  chatMessages: [] as ChatMessage[],
  isProcessing: false,
  isLoadingSessionMessages: false,
  composerStateSpies: {
    setInput: vi.fn(), setAttachedFiles: vi.fn(), deleteQueuedDraft: vi.fn(), editQueuedDraft: vi.fn(),
    handleSubmit: vi.fn(),
  },
  messagesPane: vi.fn((_props: ComponentProps<typeof ChatMessagesPane>) => null),
}));

vi.mock('@/modules/chat/composer/ChatComposer', async () => {
  const { usePlanHandoff } = await import('@/modules/chat/context/PlanHandoffContext');
  function ComposerProbe(props: ComponentProps<typeof ChatComposer>) {
    harness.capturePlanHandoff(usePlanHandoff());
    harness.composer(props);
    return null;
  }
  return { default: ComposerProbe };
});
vi.mock('@/shared/api', () => ({ api: { providers: { createSession: harness.createSession } } }));
vi.mock('@/shared/hooks/useProviderCapabilities', () => ({
  useProviderCapabilities: () => ({ codex: { nativeControls: {
    defaultRuntime: 'app-server', planHandoff: harness.planHandoffSupported,
  } } }),
}));
vi.mock('@/modules/chat/composer/useScheduledMessages', () => ({
  useScheduledMessages: () => ({ scheduledMessages: [], schedule: async () => null, cancel: async () => false }),
}));
vi.mock('@/shared/context/WebSocketContext', () => ({
  useWebSocket: () => ({ subscribe: () => () => {}, isConnected: harness.connected }),
}));
vi.mock('@/shared/context/SessionProtectionContext', () => ({
  useProcessingSessions: () => new Map(),
  useSessionProtectionActions: () => ({
    markSessionProcessing: () => {},
    markSessionIdle: () => {},
    markSessionBackground: () => {},
    getSessionActivity: () => null,
  }),
}));
vi.mock('@/modules/task-master', () => ({ useTasksSettings: () => ({ tasksEnabled: false, isTaskMasterInstalled: false }) }));
vi.mock('@/modules/command-palette', () => ({ usePaletteOpsRegister: () => {} }));
vi.mock('@/modules/todos', () => ({ ProjectTodoDialog: () => null, useProjectTodos: () => ({ todos: [] }) }));
vi.mock('@/modules/chat/hooks/useChatProviderState', () => ({
  useChatProviderState: () => ({
    provider: harness.provider,
    providerCapabilities: {},
    pendingPermissionRequests: [],
    providerModelCatalog: {},
    currentProviderModelOptions: harness.staticModelOptions, currentProviderModel: 'a-model',
    currentProviderEffort: 'high', currentProviderEffortOptions: harness.staticEffortOptions,
    permissionMode: 'default', availablePermissionModes: ['default'],
    selectPermissionMode: () => {}, cyclePermissionMode: () => {},
    resolvePermissionModeForProvider: () => 'default',
    selectProviderModel: harness.selectProviderModel, syncSessionModel: harness.syncSessionModel,
    acknowledgeNativeModel: harness.acknowledgeNativeModel,
    rememberDraftSelection: harness.rememberDraftSelection,
    setProvider: harness.setProvider,
    rememberedProviderDefaults: {},
    isSessionSettingsLoaded: () => harness.sessionSettingsLoaded,
    sessionSettingsFailed: false,
    retrySessionSettings: () => {},
    seedSessionSelection: harness.seedSessionSelection,
    selectProviderEffort: harness.selectProviderEffort,
    savesPickOnSession: () => false,
    hiddenModelProviders: [],
    supportsMessageEditing: false, supportsSessionForking: false,
    supportsSideQuestions: false, supportsSteering: false, supportsContextClearing: false,
  }),
}));
vi.mock('@/modules/chat/hooks/useCodexControls', () => ({
  useCodexControls: () => ({
    state: harness.controlsState === undefined ? {
      runtime: harness.runtime, questions: [], planHandoffSupported: harness.nativePlanHandoffSupported,
      mode: harness.mode,
    } : harness.controlsState,
  }),
}));
vi.mock('@/modules/chat/hooks/useCodexModelProviders', () => ({
  useCodexModelProviders: () => {
    const activeSelection = { modelProvider: 'alpha', model: harness.routeWithoutModel ? null : 'a-model' };
    const savedTarget = { modelProvider: 'beta', model: 'b-model' };
    const sameServiceTarget = { modelProvider: 'alpha', model: 'next-model' };
    // Same service: the pending model is applied. Other service: only a branch target.
    const appliedSelection = harness.routeWithoutModel
      ? null
      : harness.sameServiceTarget ? sameServiceTarget : activeSelection;
    const shown = appliedSelection ?? activeSelection;
    const shownModel = shown.model ?? 'a-model';
    const defaultOptions = [{ value: shownModel, label: shownModel, effort: { values: [{ value: 'high' }] } }];
    return {
      // OpenAI-only installations still receive the default service's native catalog.
      available: false,
      providers: [
        { id: 'alpha', name: 'Alpha', baseUrl: null, canEdit: false, settings: { type: 'openai' as const } },
        { id: 'beta', name: 'Beta', baseUrl: null, canEdit: true, settings: { type: 'gcp' as const } },
      ],
      modelProvider: shown.modelProvider, model: shownModel,
      selection: harness.hasSelection
        ? harness.sameServiceTarget ? sameServiceTarget : savedTarget
        : undefined,
      appliedSelection: appliedSelection ?? undefined, activeSelection,
      modelOptions: harness.nativeOptionsPending ? null : harness.nativeOptions ?? defaultOptions,
      draftStatus: harness.draftStatus,
      draftModel: harness.draftModel,
      draftEffort: harness.draftEffort,
      draftError: harness.draftError,
      retryDraft: async () => {},
      modelOptionsFor: () => null, loading: false, pending: false, error: null,
      refresh: async () => {}, loadModels: async () => [], select: async (id: string, model: string | null) => {
        harness.nativeSelect(id, model);
        if (harness.selectError) throw harness.selectError;
        return harness.selectAck;
      },
      forkWithHistory: async () => ({ ok: true, sessionId: 'forked-session' }),
    } satisfies CodexModelProviderControls;
  },
}));
vi.mock('@/modules/chat/hooks/useChatSessionState', () => ({
  useChatSessionState: () => ({
    chatMessages: harness.chatMessages, addMessage: () => {}, sessionActivity: null,
    isProcessing: harness.isProcessing, canAbortSession: false,
    currentSessionId: harness.currentSessionId, setCurrentSessionId: () => {},
    isLoadingSessionMessages: harness.isLoadingSessionMessages, isLoadingMoreMessages: false,
    hasMoreMessages: false, totalMessages: harness.chatMessages.length,
    isUserScrolledUp: false, setIsUserScrolledUp: () => {},
    tokenBudget: null, setTokenBudget: () => {},
    visibleMessageCount: harness.chatMessages.length, visibleMessages: harness.chatMessages,
    loadEarlierMessages: () => {}, revealMessage: () => {}, loadAllMessages: () => {},
    loadFullTranscript: () => {}, allMessagesLoaded: true, isLoadingAllMessages: false,
    loadAllJustFinished: false, showLoadAllOverlay: false, createDiff: () => [],
    scrollContainerRef: { current: null }, scrollToBottom: () => {}, scrollToBottomAndReset: () => {},
    handleScroll: () => {}, requestLatestMessages: () => {},
  }),
}));
vi.mock('@/modules/chat/hooks/useChatRealtimeHandlers', () => ({ useChatRealtimeHandlers: () => {} }));
vi.mock('@/modules/chat/hooks/useChatComposerState', () => ({
  useChatComposerState: (args: { currentProviderEffort?: string; currentProviderModel?: string }) => {
    harness.composerStateArgs = args;
    return {
      input: '', setInput: harness.composerStateSpies.setInput, textareaRef: { current: null },
      setAttachedFiles: harness.composerStateSpies.setAttachedFiles,
      deleteQueuedDraft: harness.composerStateSpies.deleteQueuedDraft,
      editQueuedDraft: harness.composerStateSpies.editQueuedDraft,
      handleSubmit: harness.composerStateSpies.handleSubmit,
    };
  },
}));
vi.mock('@/modules/chat/transcript/ChatMessagesPane', () => ({
  default: (props: ComponentProps<typeof ChatMessagesPane>) => {
    harness.messagesPane(props);
    return null;
  },
}));
vi.mock('@/modules/chat/modals/CommandResultModal', () => ({ default: () => null }));

const { default: ChatInterface } = await import('@/modules/chat/ChatInterface');

const project: Project = { projectId: 'p1', displayName: 'repo', fullPath: '/work/repo', path: '/work/repo' };
const session: ProjectSession = { id: 'source-session', provider: 'codex' };

function renderChat(overrides: {
  onNavigateToSession?: (sessionId: string) => void;
  selectedSession?: ProjectSession | null;
} = {}) {
  return render(<ChatInterface isActive selectedProject={project}
    selectedSession={overrides.selectedSession === undefined ? session : overrides.selectedSession} ws={null}
    sendMessage={harness.sendMessage} onNavigateToSession={overrides.onNavigateToSession} />);
}

function createdSessionResponse(sessionId = 'target-session', sessionName = 'Plan') {
  return { ok: true, status: 200, json: async () => ({ data: { sessionId, sessionName } }) };
}

beforeEach(() => {
  harness.sameServiceTarget = false;
  harness.nativeOptions = null;
  harness.staticEffortOptions = [];
  harness.routeWithoutModel = false;
  harness.provider = 'codex';
  harness.runtime = 'app-server';
  harness.planHandoffSupported = true;
  harness.nativePlanHandoffSupported = true;
  harness.connected = true;
  harness.staticModelOptions = [];
  harness.composerStateArgs = null;
  harness.planHandoff = null;
  harness.mode = 'default';
  harness.chatMessages = [];
  harness.isProcessing = false;
  harness.isLoadingSessionMessages = false;
  harness.selectAck = null;
  harness.selectError = null;
  harness.sessionSettingsLoaded = true;
  harness.controlsState = undefined;
  harness.hasSelection = true;
  harness.nativeOptionsPending = false;
  harness.draftStatus = 'session';
  harness.draftModel = '';
  harness.draftEffort = 'default';
  harness.draftError = null;
  harness.currentSessionId = 'source-session';
  vi.clearAllMocks();
});

test('a saved target on another service is displayed as the native route and never synced back', async () => {
  renderChat();
  await act(async () => { await Promise.resolve(); });

  // The composer shows the route the thread really runs, never the saved target.
  const props = harness.composer.mock.calls.at(-1)![0];
  assert.equal(props.model, 'a-model');
  assert.deepEqual(props.availableModelOptions.map((option) => option.value), ['a-model']);
  assert.equal(harness.syncSessionModel.mock.calls.length, 0);
});

test('a same-service pending model still syncs, so the control path is unchanged', async () => {
  harness.sameServiceTarget = true;
  renderChat();
  await act(async () => { await Promise.resolve(); });

  assert.equal(harness.composer.mock.calls.at(-1)![0].model, 'next-model');
  // Ordinary snapshots only repaint the composer; the remembered pair is
  // written by the explicit pick path after its own scoped acknowledgement.
  assert.deepEqual(harness.syncSessionModel.mock.calls, [['codex', 'source-session', 'next-model']]);
});

test('a matching native acknowledgement persists the pair for that session', async () => {
  harness.selectAck = {
    runtime: 'app-server', mode: 'default', phase: 'idle', turnId: null, goal: null, questions: [],
    modelSelection: { modelProvider: 'alpha', model: 'next-model' },
  };
  renderChat();
  await act(async () => { await Promise.resolve(); });

  await act(async () => {
    harness.composer.mock.calls.at(-1)![0].onSelectModel('next-model');
    await Promise.resolve();
  });

  assert.deepEqual(harness.acknowledgeNativeModel.mock.calls,
    [['codex', 'source-session', 'next-model', 'default']]);
});

test('a different-model acknowledgement updates no remembered pair', async () => {
  harness.selectAck = {
    runtime: 'app-server', mode: 'default', phase: 'idle', turnId: null, goal: null, questions: [],
    modelSelection: { modelProvider: 'alpha', model: 'some-other-model' },
  };
  renderChat();
  await act(async () => { await Promise.resolve(); });

  await act(async () => {
    harness.composer.mock.calls.at(-1)![0].onSelectModel('next-model');
    await Promise.resolve();
  });

  assert.equal(harness.acknowledgeNativeModel.mock.calls.length, 0);
});

test('a failed native control result writes no remembered pair', async () => {
  harness.selectError = new Error('Control failed');
  renderChat();
  await act(async () => { await Promise.resolve(); });

  await act(async () => {
    harness.composer.mock.calls.at(-1)![0].onSelectModel('next-model');
    await Promise.resolve();
  });

  assert.equal(harness.acknowledgeNativeModel.mock.calls.length, 0);
});

test('a native model pick waits for the session settings before sending', async () => {
  harness.sessionSettingsLoaded = false;
  harness.selectAck = {
    runtime: 'app-server', mode: 'default', phase: 'idle', turnId: null, goal: null, questions: [],
    modelSelection: { modelProvider: 'alpha', model: 'next-model' },
  };
  renderChat();
  await act(async () => { await Promise.resolve(); });

  await act(async () => {
    harness.composer.mock.calls.at(-1)![0].onSelectModel('next-model');
    await Promise.resolve();
  });

  assert.equal(harness.nativeSelect.mock.calls.length, 0);
  assert.equal(harness.acknowledgeNativeModel.mock.calls.length, 0);
});

test('a blank native draft rejects generic picks until the gateway catalog confirms one', async () => {
  harness.controlsState = null;
  harness.hasSelection = false;
  harness.nativeOptionsPending = true;
  harness.draftStatus = 'loading';
  harness.currentSessionId = null;
  harness.staticModelOptions = [{ value: 'generic-static', label: 'Generic static model' }];
  const view = renderChat({ selectedSession: null });
  await act(async () => { await Promise.resolve(); });

  const pendingProps = harness.composer.mock.calls.at(-1)![0];
  assert.deepEqual(pendingProps.availableModelOptions, []);
  await act(async () => {
    pendingProps.onSelectModel('generic-static');
    await Promise.resolve();
  });
  assert.equal(harness.rememberDraftSelection.mock.calls.length, 0);

  harness.nativeOptionsPending = false;
  harness.nativeOptions = [{
    value: 'gateway-model', label: 'Gateway model', effort: { values: [{ value: 'high' }] },
  }];
  harness.draftStatus = 'ready';
  harness.draftModel = 'gateway-model';
  harness.draftEffort = 'high';
  view.rerender(<ChatInterface isActive selectedProject={project} selectedSession={null} ws={null}
    sendMessage={harness.sendMessage} />);
  await act(async () => { await Promise.resolve(); });

  const readyProps = harness.composer.mock.calls.at(-1)![0];
  assert.deepEqual(readyProps.availableModelOptions.map((option) => option.value), ['gateway-model']);
  await act(async () => {
    readyProps.onSelectModel('gateway-model');
    await Promise.resolve();
  });
  assert.deepEqual(harness.rememberDraftSelection.mock.calls, [['codex', 'gateway-model', 'high']]);
});

test('a Claude blank draft uses the gateway Codex catalog and remembers a pick without allocating', async () => {
  harness.provider = 'claude';
  harness.controlsState = null;
  harness.hasSelection = false;
  harness.nativeOptionsPending = true;
  harness.currentSessionId = null;
  harness.staticModelOptions = [{ value: 'generic-static', label: 'Generic static model' }];
  const view = renderChat({ selectedSession: null });
  await act(async () => { await Promise.resolve(); });

  // Pending: the shared picker receives the native catalog slot as null, so
  // every provider stays on its own list except Codex, which shows no generic
  // fallback while the gateway is unresolved.
  assert.equal(harness.messagesPane.mock.calls.at(-1)![0].codexModelOptions, null);

  harness.nativeOptionsPending = false;
  harness.nativeOptions = [{
    value: 'gateway-model', label: 'Gateway model', effort: { values: [{ value: 'high' }] },
  }];
  harness.draftStatus = 'ready';
  harness.draftModel = 'gateway-model';
  harness.draftEffort = 'high';
  view.rerender(<ChatInterface isActive selectedProject={project} selectedSession={null} ws={null}
    sendMessage={harness.sendMessage} />);
  await act(async () => { await Promise.resolve(); });

  const readyProps = harness.messagesPane.mock.calls.at(-1)![0];
  assert.deepEqual(readyProps.codexModelOptions?.map((option) => option.value), ['gateway-model']);

  await act(async () => {
    readyProps.setProvider('codex');
    readyProps.setProviderModel('codex', 'gateway-model');
    await Promise.resolve();
  });

  // One explicit pick switches the draft provider and stores the gateway pair;
  // it allocates no session and never takes the non-native provider path.
  assert.deepEqual(harness.setProvider.mock.calls, [['codex']]);
  assert.deepEqual(harness.rememberDraftSelection.mock.calls, [['codex', 'gateway-model', 'high']]);
  assert.equal(harness.selectProviderModel.mock.calls.length, 0);
  assert.equal(harness.nativeSelect.mock.calls.length, 0);
  assert.equal(harness.createSession.mock.calls.length, 0);
});

test('a native catalog replaces static metadata even without custom providers', async () => {
  harness.nativeOptions = [{ value: 'a-model', label: 'A Model', effort: { default: 'medium', values: [{ value: 'low' }, { value: 'medium' }] } }];
  harness.staticEffortOptions = [{ value: 'high' }];
  renderChat();
  await act(async () => { await Promise.resolve(); });

  const props = harness.composer.mock.calls.at(-1)![0];
  assert.equal(props.availableModelOptions, harness.nativeOptions);
  assert.deepEqual(props.availableEffortOptions.map((option) => option.value), ['low', 'medium']);
  // The saved 'high' is not offered by this native model; its own default wins.
  assert.equal(props.effort, 'medium');
});

test('a native model without reasoning effort does not borrow static effort values', async () => {
  harness.nativeOptions = [{ value: 'a-model', label: 'A Model', effort: { values: [] } }];
  harness.staticEffortOptions = [{ value: 'high' }];
  renderChat();
  await act(async () => { await Promise.resolve(); });

  const props = harness.composer.mock.calls.at(-1)![0];
  assert.deepEqual(props.availableEffortOptions, []);
  assert.equal(props.effort, 'default');
});

test('an approved plan creates one target and sends the complete plan to the native route', async () => {
  harness.createSession.mockResolvedValue(createdSessionResponse());
  const markdown = '## Plan\n\n1. Keep every word\n2. Run the tests';
  renderChat();
  await act(async () => { await Promise.resolve(); });

  await act(async () => { await harness.planHandoff!.implementInNewSession({ markdown }); });

  assert.equal(harness.createSession.mock.calls.length, 1);
  assert.deepEqual(harness.createSession.mock.calls[0][0], {
    provider: 'codex',
    projectPath: '/work/repo',
    initialMessage: markdown,
    model: 'a-model',
    effort: 'high',
    permissionMode: 'default',
  });
  assert.equal(harness.sendMessage.mock.calls.length, 1);
  const frame = harness.sendMessage.mock.calls[0][0];
  assert.equal(frame.type, 'chat.send');
  assert.equal(frame.sessionId, 'target-session');
  assert.equal(frame.options.collaborationMode, 'default');
  assert.equal(frame.options.model, 'a-model');
  assert.equal(frame.options.effort, 'high');
  assert.equal(frame.options.permissionMode, 'default');
  assert.deepEqual(frame.options.approvedPlan, {
    markdown,
    modelSelection: { modelProvider: 'alpha', model: 'a-model' },
  });
  // The created target is seeded before it opens, so it shows what it runs with
  // instead of the provider defaults while its row loads.
  assert.deepEqual(harness.seedSessionSelection.mock.calls, [[{
    provider: 'codex',
    sessionId: 'target-session',
    selection: undefined,
    projectPath: '/work/repo',
    newSessionTrigger: undefined,
  }]]);
  // The source composer, its submit path, queue and attachments are untouched.
  for (const spy of Object.values(harness.composerStateSpies)) assert.equal(spy.mock.calls.length, 0);
});

test('a same-service pending model never replaces the native route actually running', async () => {
  harness.sameServiceTarget = true;
  harness.createSession.mockResolvedValue(createdSessionResponse());
  renderChat();
  await act(async () => { await Promise.resolve(); });

  await act(async () => { await harness.planHandoff!.implementInNewSession({ markdown: '# Plan' }); });

  assert.deepEqual(harness.sendMessage.mock.calls[0][0].options.approvedPlan.modelSelection,
    { modelProvider: 'alpha', model: 'a-model' });
});

test('a route without a model does not send a nullable model selection', async () => {
  harness.routeWithoutModel = true;
  harness.createSession.mockResolvedValue(createdSessionResponse());
  renderChat();
  await act(async () => { await Promise.resolve(); });

  await act(async () => { await harness.planHandoff!.implementInNewSession({ markdown: '# Plan' }); });

  assert.equal('modelSelection' in harness.sendMessage.mock.calls[0][0].options.approvedPlan, false);
});

test('a failed target creation leaves the source and reports the error', async () => {
  harness.createSession.mockResolvedValue({
    ok: false, status: 500, json: async () => ({ error: { message: 'gateway unavailable' } }),
  });
  renderChat();
  await act(async () => { await Promise.resolve(); });

  await act(async () => {
    await assert.rejects(
      () => harness.planHandoff!.implementInNewSession({ markdown: '# Plan' }),
      /gateway unavailable/,
    );
  });
  assert.equal(harness.sendMessage.mock.calls.length, 0);
});

test('SDK transcripts and unadvertised servers get no native handoff context', async () => {
  harness.runtime = 'sdk';
  renderChat();
  await act(async () => { await Promise.resolve(); });
  assert.equal(harness.planHandoff, null);

  cleanup();
  harness.runtime = 'app-server';
  harness.planHandoffSupported = false;
  renderChat();
  await act(async () => { await Promise.resolve(); });
  assert.equal(harness.planHandoff, null);
});

test('an SDK transcript ignores a stale native catalog', async () => {
  harness.runtime = 'sdk';
  harness.nativeOptions = [{ value: 'a-model', label: 'A Model', effort: { values: [{ value: 'low' }] } }];
  harness.staticModelOptions = [{ value: 'static-model', label: 'Static' }];
  harness.staticEffortOptions = [{ value: 'high' }];
  renderChat();
  await act(async () => { await Promise.resolve(); });

  const props = harness.composer.mock.calls.at(-1)![0];
  assert.equal(props.availableModelOptions, harness.staticModelOptions);
  assert.deepEqual(props.availableEffortOptions.map((option) => option.value), ['high']);
  assert.equal(harness.planHandoff, null);
});

test('a disconnected socket does not offer the handoff', async () => {
  harness.connected = false;
  renderChat();
  await act(async () => { await Promise.resolve(); });
  assert.equal(harness.planHandoff, null);
});

test('an empty native effort set makes the ordinary send use the default effort', async () => {
  harness.nativeOptions = [{ value: 'a-model', label: 'A Model', effort: { values: [] } }];
  renderChat();
  await act(async () => { await Promise.resolve(); });

  assert.equal(harness.composerStateArgs?.currentProviderEffort, 'default');
  assert.equal(harness.composer.mock.calls.at(-1)![0].effort, 'default');
});

test('the plan send uses the actual route model and its effort, not a pending same-service pick', async () => {
  harness.sameServiceTarget = true;
  harness.nativeOptions = [
    { value: 'a-model', label: 'A Model', effort: { values: [{ value: 'low' }, { value: 'high' }] } },
    { value: 'next-model', label: 'Next', effort: { values: [{ value: 'low' }] } },
  ];
  harness.createSession.mockResolvedValue(createdSessionResponse());
  renderChat();
  await act(async () => { await Promise.resolve(); });

  await act(async () => { await harness.planHandoff!.implementInNewSession({ markdown: '# Plan' }); });

  assert.deepEqual(harness.createSession.mock.calls[0][0], {
    provider: 'codex',
    projectPath: '/work/repo',
    initialMessage: '# Plan',
    model: 'a-model',
    effort: 'high',
    permissionMode: 'default',
  });
  const frame = harness.sendMessage.mock.calls[0][0];
  // The native route is still the applied 'a-model'; 'next-model' is only pending.
  assert.equal(frame.options.model, 'a-model');
  assert.equal(frame.options.effort, 'high');
  assert.equal(frame.options.permissionMode, 'default');
  assert.deepEqual(frame.options.approvedPlan.modelSelection, { modelProvider: 'alpha', model: 'a-model' });
});

test('a non-Codex transcript ignores a stale Codex catalog', async () => {
  harness.provider = 'claude';
  harness.nativeOptions = [{ value: 'a-model', label: 'A Model', effort: { values: [{ value: 'low' }] } }];
  harness.staticModelOptions = [{ value: 'static-model', label: 'Static' }];
  harness.staticEffortOptions = [{ value: 'high' }];
  renderChat();
  await act(async () => { await Promise.resolve(); });

  const props = harness.composer.mock.calls.at(-1)![0];
  assert.equal(props.availableModelOptions, harness.staticModelOptions);
  assert.deepEqual(props.availableEffortOptions.map((option) => option.value), ['high']);
  assert.equal(harness.planHandoff, null);
});

test.each([false, undefined])('an old or unknown CLI (%s) hides the native handoff consumer', async (nativeFlag) => {
  harness.nativePlanHandoffSupported = nativeFlag;
  renderChat();
  await act(async () => { await Promise.resolve(); });
  // ChatInterface composes the real context the plan card reads; no context means no button.
  assert.equal(harness.planHandoff, null);
});

test('the current CLI keeps the native handoff consumer available', async () => {
  renderChat();
  await act(async () => { await Promise.resolve(); });
  assert.ok(harness.planHandoff);
});

function planRow(overrides: Partial<ChatMessage> = {}): ChatMessage {
  return {
    type: 'assistant',
    timestamp: '2026-01-01T00:00:00.000Z',
    toolName: 'ExitPlanMode',
    toolInput: JSON.stringify({ plan: '## Plan\n\nDo the work' }),
    toolResult: { content: 'approved' },
    ...overrides,
  };
}

const completePlanRow = () => planRow();
const clearedRow = () => ({ type: 'system', timestamp: '2026-01-01T00:00:00.000Z', contextCleared: true } as ChatMessage);

test('plan mode publishes the newest complete plan with its exact card markdown and source session', async () => {
  const markdown = '## 计划\n\n```ts\nconst answer = 42;\n```\n\n保留尾部空白  ';
  harness.mode = 'plan';
  harness.chatMessages = [planRow({ toolInput: JSON.stringify({ plan: markdown }) })];
  renderChat();
  await act(async () => { await Promise.resolve(); });

  assert.deepEqual(harness.planHandoff?.latestPlan, { sourceSessionId: 'source-session', markdown });
});

test('a plan is unavailable outside plan mode, while processing or while history loads', async () => {
  harness.mode = 'plan';
  harness.chatMessages = [completePlanRow()];
  harness.mode = 'default';
  renderChat();
  await act(async () => { await Promise.resolve(); });
  assert.equal(harness.planHandoff?.latestPlan, null);

  cleanup();
  harness.mode = 'plan';
  harness.isProcessing = true;
  renderChat();
  await act(async () => { await Promise.resolve(); });
  assert.equal(harness.planHandoff?.latestPlan, null);

  cleanup();
  harness.isProcessing = false;
  harness.isLoadingSessionMessages = true;
  renderChat();
  await act(async () => { await Promise.resolve(); });
  assert.equal(harness.planHandoff?.latestPlan, null);
});

test.each([
  ['no messages', []],
  ['only todos', [{
    type: 'assistant', timestamp: '2026-01-01T00:00:00.000Z',
    toolName: 'TodoWrite', toolInput: JSON.stringify({ todos: [{ content: 'Step 1', status: 'pending' }] }),
    toolResult: { content: 'ok' },
  } as ChatMessage]],
  ['only an assistant list', [{
    type: 'assistant', timestamp: '2026-01-01T00:00:00.000Z',
    content: '1. Read the code\n2. Change the code\n3. Run the tests',
  } as ChatMessage]],
])('plan mode with %s publishes no plan', async (_label, messages) => {
  harness.mode = 'plan';
  harness.chatMessages = messages;
  renderChat();
  await act(async () => { await Promise.resolve(); });
  assert.equal(harness.planHandoff?.latestPlan, null);
});

test('two complete plans resolve to the last one with its exact full text', async () => {
  const first = '## First plan\n\n1. Old step';
  const second = '## Second plan\n\n```ts\nconst later = true;\n```\n\nKeep this tail  ';
  harness.mode = 'plan';
  harness.chatMessages = [
    planRow({ toolInput: JSON.stringify({ plan: first }) }),
    planRow({ toolInput: JSON.stringify({ plan: second }) }),
  ];
  renderChat();
  await act(async () => { await Promise.resolve(); });
  assert.deepEqual(harness.planHandoff?.latestPlan, { sourceSessionId: 'source-session', markdown: second });
});

test('loading older history around the same latest plan keeps that plan as the target', async () => {
  const latest = '## Latest plan\n\nDo the current work';
  harness.mode = 'plan';
  harness.chatMessages = [planRow({ toolInput: JSON.stringify({ plan: latest }) })];
  const view = renderChat();
  await act(async () => { await Promise.resolve(); });
  assert.equal(harness.planHandoff?.latestPlan?.markdown, latest);

  harness.chatMessages = [
    planRow({ toolInput: JSON.stringify({ plan: '## Older plan\n\nAlready done' }) }),
    ...harness.chatMessages,
  ];
  view.rerender(<ChatInterface isActive selectedProject={project} selectedSession={session}
    ws={null} sendMessage={harness.sendMessage} />);
  await act(async () => { await Promise.resolve(); });
  assert.deepEqual(harness.planHandoff?.latestPlan, { sourceSessionId: 'source-session', markdown: latest });
});

test.each([
  ['still streaming', { toolResult: null }],
  ['streaming despite a result', { toolResult: { content: 'approved' }, isStreaming: true }],
  ['failed', { toolResult: { content: 'denied', isError: true } }],
  ['reported failed', { toolStatus: 'failed' }],
  ['in progress', { toolStatus: 'in_progress' }],
  ['empty', { toolInput: JSON.stringify({ plan: '   ' }) }],
])('a newest plan that is %s hides the handoff instead of reusing the older complete plan', async (_label, overrides) => {
  harness.mode = 'plan';
  harness.chatMessages = [completePlanRow(), planRow(overrides)];
  renderChat();
  await act(async () => { await Promise.resolve(); });
  assert.equal(harness.planHandoff?.latestPlan, null);
});

test('a context clear ends the plan scope so an earlier plan is never handed off', async () => {
  harness.mode = 'plan';
  harness.chatMessages = [completePlanRow(), clearedRow()];
  renderChat();
  await act(async () => { await Promise.resolve(); });
  assert.equal(harness.planHandoff?.latestPlan, null);
});

test('the same plan after leaving to the target and back only navigates to the target it already created', async () => {
  const markdown = '## Plan\n\nDo the work';
  const targetSession: ProjectSession = { id: 'target-session', provider: 'codex' };
  const sourcePlan = () => [planRow({ toolInput: JSON.stringify({ plan: markdown }) })];
  harness.mode = 'plan';
  harness.chatMessages = sourcePlan();
  harness.createSession.mockResolvedValue(createdSessionResponse('target-session', 'Plan'));
  // Same route, so switching sessions must not remount ChatInterface or its handoff record.
  const onNavigateToSession = vi.fn();
  const chatTree = (selected: ProjectSession) => (
    <ChatInterface isActive selectedProject={project} selectedSession={selected} ws={null}
      sendMessage={harness.sendMessage} onNavigateToSession={onNavigateToSession} />
  );
  const view = render(chatTree(session));
  await act(async () => { await Promise.resolve(); });

  await act(async () => { await harness.planHandoff!.implementInNewSession({ markdown }); });
  assert.equal(harness.createSession.mock.calls.length, 1);
  assert.equal(harness.sendMessage.mock.calls.length, 1);
  // The establishment itself navigates once through the existing callback.
  assert.deepEqual(onNavigateToSession.mock.calls, [['target-session']]);
  assert.equal(harness.planHandoff?.handedOffTargetSessionId, 'target-session');

  // Really open the target: it is no longer in plan mode and knows no plan of its own.
  harness.mode = 'default';
  harness.chatMessages = [];
  view.rerender(chatTree(targetSession));
  await act(async () => { await Promise.resolve(); });
  // The target neither publishes a plan nor owns the source handoff record.
  const onTarget = harness.planHandoff;
  assert.equal(onTarget?.latestPlan, null);
  assert.equal(onTarget?.handedOffTargetSessionId, null);

  // Back on the source with the very same plan: the handoff is re-identified.
  harness.mode = 'plan';
  harness.chatMessages = sourcePlan();
  view.rerender(chatTree(session));
  await act(async () => { await Promise.resolve(); });
  const backOnSource = harness.planHandoff;
  assert.equal(backOnSource?.latestPlan?.markdown, markdown);
  assert.equal(backOnSource?.handedOffTargetSessionId, 'target-session');

  await act(async () => { await harness.planHandoff!.implementInNewSession({ markdown }); });
  assert.equal(harness.createSession.mock.calls.length, 1);
  assert.equal(harness.sendMessage.mock.calls.length, 1);
  assert.deepEqual(onNavigateToSession.mock.calls, [['target-session'], ['target-session']]);
});
