import assert from 'node:assert/strict';

import type { ComponentProps } from 'react';
import { act, render } from '@testing-library/react';
import { beforeEach, test, vi } from 'vitest';

import '@/modules/i18n';
import type ChatComposer from '@/modules/chat/composer/ChatComposer';
import type CommandResultModal from '@/modules/chat/modals/CommandResultModal';
import { api } from '@/shared/api';
import type { LLMProvider, Project, ProjectSession, ServerEvent, SessionEstablishedContext } from '@/shared/types';

/**
 * The scheduled-message banner follows the server's `scheduled_messages_changed`
 * frames only because ChatInterface hands the websocket context's `subscribe`
 * to useScheduledMessages (#1546). The hook takes it as an optional second
 * argument, so a call that drops it still type-checks and the hook's own tests
 * still pass, while the banner silently goes back to stale-until-reload. This
 * renders ChatInterface with everything else stubbed to catch exactly that.
 */

const harness = vi.hoisted(() => ({
  sessionId: 'session-a' as string | null,
  provider: 'claude' as LLMProvider,
  runtime: 'app-server' as 'app-server' | 'sdk',
  servicesAvailable: true,
  hasModelSelection: true,
  selectedModel: 'openai/gpt-5.6-sol' as string | null,
  permissionMode: 'default',
  effortOptions: [{ value: 'low' }, { value: 'high' }],
  // A loaded native catalog is authoritative; null keeps the static fallback.
  nativeCatalogLoaded: true,
  nativeEffortValues: null as Array<{ value: string }> | null,
  nativeEffortDefault: 'high' as string | undefined,
  composerInput: '',
  composerStateArgs: null as { currentProviderEffort?: string; currentProviderModel?: string } | null,
  schedule: vi.fn(async (_args: { content: string; scheduledFor: Date; options: Record<string, unknown> }) => null),
  selectCodexModel: vi.fn(async (_provider: string, _model: string) => {}),
  selectProviderModel: vi.fn(async (_provider: LLMProvider, model: string, _sessionId?: string | null) => ({
    scope: 'default' as const,
    model,
  })),
  selectProviderEffort: vi.fn(async () => {}),
  seedSessionSelection: vi.fn(),
  composer: vi.fn((_props: ComponentProps<typeof ChatComposer>) => null),
  commandModal: vi.fn((_props: ComponentProps<typeof CommandResultModal>) => null),
  // The websocket context's own function; ChatInterface must pass this one on, not a stand-in.
  subscribe: (_listener: (event: ServerEvent) => void) => () => {},
  useCodexControls: vi.fn((_args: unknown) => ({ state: { runtime: harness.runtime, questions: [] } })),
  useScheduledMessages: vi.fn((_sessionId: string | null, _subscribe?: unknown) => ({
    scheduledMessages: [],
    schedule: harness.schedule,
    cancel: async () => false,
  })),
}));

vi.mock('@/modules/chat/composer/useScheduledMessages', () => ({
  useScheduledMessages: harness.useScheduledMessages,
}));
vi.mock('@/shared/context/WebSocketContext', () => ({
  useWebSocket: () => ({ subscribe: harness.subscribe }),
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
vi.mock('@/modules/task-master', () => ({
  useTasksSettings: () => ({ tasksEnabled: false, isTaskMasterInstalled: false }),
}));
vi.mock('@/modules/command-palette', () => ({ usePaletteOpsRegister: () => {} }));
vi.mock('@/modules/chat/hooks/useChatProviderState', () => ({
  useChatProviderState: () => ({ provider: harness.provider, pendingPermissionRequests: [], providerModelCatalog: {}, currentProviderModelOptions: [],
    currentProviderModel: 'openai/gpt-5.6-sol', currentProviderEffort: 'high', currentProviderEffortOptions: harness.effortOptions,
    permissionMode: harness.permissionMode,
    selectProviderEffort: harness.selectProviderEffort, selectProviderModel: harness.selectProviderModel,
    isSessionSettingsLoaded: () => true,
    seedSessionSelection: harness.seedSessionSelection, savesPickOnSession: () => false, hiddenModelProviders: [] }),
}));
vi.mock('@/modules/chat/hooks/useCodexControls', () => ({
  useCodexControls: harness.useCodexControls,
}));
vi.mock('@/modules/chat/hooks/useCodexModelProviders', () => ({
  useCodexModelProviders: () => ({ available: harness.provider === 'codex' && harness.servicesAvailable, model: harness.selectedModel ?? '',
    selection: harness.provider === 'codex' && harness.hasModelSelection ? { modelProvider: 'gateway', model: harness.selectedModel } : undefined,
    modelProvider: 'gateway', select: harness.selectCodexModel,
    modelOptions: harness.nativeCatalogLoaded ? [{
      value: 'openai/gpt-5.6-sol',
      label: 'openai/gpt-5.6-sol',
      ...(harness.nativeEffortValues
        ? { effort: { default: harness.nativeEffortDefault, values: harness.nativeEffortValues } }
        : {}),
    }] : null }),
}));
vi.mock('@/modules/chat/hooks/useChatSessionState', () => ({
  useChatSessionState: () => ({
    chatMessages: [],
    currentSessionId: harness.sessionId,
    setCurrentSessionId: () => {},
    requestLatestMessages: async () => {},
  }),
}));
vi.mock('@/modules/chat/hooks/useChatRealtimeHandlers', () => ({ useChatRealtimeHandlers: () => {} }));
vi.mock('@/modules/chat/hooks/useChatComposerState', () => ({
  useChatComposerState: (args: { currentProviderEffort?: string; currentProviderModel?: string }) => {
    harness.composerStateArgs = args;
    return {
      input: harness.composerInput, setInput: () => {}, textareaRef: { current: null },
      submitDraftAction: (action: (text: string) => Promise<boolean>) => action(harness.composerInput),
    };
  },
}));
vi.mock('@/shared/hooks/useProviderCapabilities', () => ({ useProviderCapabilities: () => ({}) }));
vi.mock('@/modules/chat/hooks/useSessionStore', () => ({ useSessionStore: () => ({}) }));
vi.mock('@/modules/chat/transcript/ChatMessagesPane', () => ({ default: () => null }));
vi.mock('@/modules/chat/composer/ChatComposer', () => ({ default: harness.composer }));
vi.mock('@/modules/chat/modals/CommandResultModal', () => ({ default: harness.commandModal }));

const { default: ChatInterface } = await import('@/modules/chat/ChatInterface');

const project: Project = { projectId: 'p1', displayName: 'repo', fullPath: '/work/repo', path: '/work/repo' };
const session: ProjectSession = { id: 'session-a', provider: 'claude' };

beforeEach(() => {
  vi.spyOn(api.todos, 'list').mockImplementation(async () => Response.json({ todos: [] }));
  harness.provider = 'claude';
  harness.runtime = 'app-server';
  harness.sessionId = 'session-a';
  harness.servicesAvailable = true;
  harness.hasModelSelection = true;
  harness.selectedModel = 'openai/gpt-5.6-sol';
  harness.permissionMode = 'default';
  harness.effortOptions = [{ value: 'low' }, { value: 'high' }];
  harness.nativeCatalogLoaded = true;
  harness.nativeEffortValues = null;
  harness.nativeEffortDefault = 'high';
  harness.composerInput = '';
  harness.composerStateArgs = null;
  vi.clearAllMocks();
});

test('ChatInterface gives useScheduledMessages the websocket subscribe, so the banner stays live', () => {
  render(
    <ChatInterface
      isActive
      selectedProject={project}
      selectedSession={session}
      ws={null}
      sendMessage={() => {}}
    />,
  );

  const calls = harness.useScheduledMessages.mock.calls;
  assert.ok(calls.length > 0, 'ChatInterface no longer reads the scheduled list through useScheduledMessages');
  for (const [sessionId, subscribe] of calls) {
    assert.equal(sessionId, harness.sessionId);
    assert.equal(
      subscribe,
      harness.subscribe,
      'useScheduledMessages must get the websocket context\'s subscribe, or scheduled_messages_changed is never heard',
    );
  }
});

test('forwards the Chat tab active state to the Codex controller without disabling Codex', () => {
  harness.provider = 'codex';
  const view = render(<ChatInterface isActive={false} selectedProject={project}
    selectedSession={{ ...session, provider: 'codex' }} ws={null} sendMessage={() => {}} />);
  let args = harness.useCodexControls.mock.calls.at(-1)![0] as { enabled: boolean; chatActive: boolean };
  assert.equal(args.enabled, true);
  assert.equal(args.chatActive, false);

  view.rerender(<ChatInterface isActive selectedProject={project}
    selectedSession={{ ...session, provider: 'codex' }} ws={null} sendMessage={() => {}} />);
  args = harness.useCodexControls.mock.calls.at(-1)![0] as { enabled: boolean; chatActive: boolean };
  assert.equal(args.enabled, true);
  assert.equal(args.chatActive, true);
});

test('forwards newSessionTrigger, selection options and selection seeding to useCodexControls', () => {
  harness.provider = 'codex';
  harness.sessionId = null;
  harness.permissionMode = 'acceptEdits';
  const view = render(<ChatInterface isActive selectedProject={project}
    selectedSession={null} newSessionTrigger={4} ws={null} sendMessage={() => {}} />);
  let args = harness.useCodexControls.mock.calls.at(-1)![0] as {
    newSessionTrigger?: number;
    options: Record<string, unknown>;
    onSessionEstablished(sessionId: string, context: SessionEstablishedContext): void;
  };
  assert.equal(args.newSessionTrigger, 4);
  assert.deepEqual(args.options, {
    model: 'openai/gpt-5.6-sol',
    effort: 'high',
    permissionMode: 'acceptEdits',
  });

  act(() => {
    args.onSessionEstablished('codex-new-1', {
      provider: 'codex',
      project,
      summary: 'Codex',
      selection: { model: 'openai/gpt-5.6-sol', effort: 'high', permissionMode: 'acceptEdits' },
      newSessionTrigger: 4,
    });
  });
  assert.deepEqual(harness.seedSessionSelection.mock.calls, [[{
    provider: 'codex',
    sessionId: 'codex-new-1',
    selection: { model: 'openai/gpt-5.6-sol', effort: 'high', permissionMode: 'acceptEdits' },
    projectPath: project.fullPath,
    newSessionTrigger: 4,
  }]]);

  view.rerender(<ChatInterface isActive selectedProject={project}
    selectedSession={null} newSessionTrigger={5} ws={null} sendMessage={() => {}} />);
  args = harness.useCodexControls.mock.calls.at(-1)![0] as typeof args;
  assert.equal(args.newSessionTrigger, 5);
});


test('a native model that declares reasoning choices shows them and saves the chosen effort', async () => {
  harness.provider = 'codex';
  harness.nativeEffortValues = [{ value: 'low' }, { value: 'high' }];
  render(<ChatInterface isActive selectedProject={project} selectedSession={{ ...session, provider: 'codex' }} ws={null} sendMessage={() => {}} />);
  const props = harness.composer.mock.calls.at(-1)![0];
  assert.equal(props.model, 'openai/gpt-5.6-sol');
  assert.deepEqual(props.availableEffortOptions, [{ value: 'low' }, { value: 'high' }]);
  assert.equal(props.effort, 'high');
  await act(async () => { await props.onSelectEffort('low'); });
  assert.deepEqual(harness.selectProviderEffort.mock.calls, [['codex', 'low']]);
});

test('a native model without effort metadata hides the choices and sends the default effort', async () => {
  harness.provider = 'codex';
  harness.composerInput = 'schedule this turn';
  render(<ChatInterface isActive selectedProject={project} selectedSession={{ ...session, provider: 'codex' }} ws={null} sendMessage={() => {}} />);
  const props = harness.composer.mock.calls.at(-1)![0];
  assert.deepEqual(props.availableEffortOptions, []);
  assert.equal(props.effort, 'default');
  // The ordinary send path receives the same default, not the static 'high'.
  assert.equal(harness.composerStateArgs?.currentProviderEffort, 'default');

  await act(async () => { await props.onScheduleMessage(new Date('2030-01-01T00:00:00Z')); });
  assert.equal(harness.schedule.mock.calls[0][0].options.effort, 'default');
});

test('an unloaded native catalog may keep the static reasoning choices', () => {
  harness.provider = 'codex';
  harness.nativeCatalogLoaded = false;
  render(<ChatInterface isActive selectedProject={project} selectedSession={{ ...session, provider: 'codex' }} ws={null} sendMessage={() => {}} />);
  const props = harness.composer.mock.calls.at(-1)![0];
  assert.deepEqual(props.availableEffortOptions, [{ value: 'low' }, { value: 'high' }]);
  assert.equal(props.effort, 'high');
});

test('an empty service model hides reasoning choices until a model is selected', () => {
  harness.provider = 'codex';
  harness.selectedModel = null;
  render(<ChatInterface isActive selectedProject={project} selectedSession={{ ...session, provider: 'codex' }} ws={null} sendMessage={() => {}} />);
  const props = harness.composer.mock.calls.at(-1)![0];
  assert.equal(props.model, '');
  assert.deepEqual(props.availableEffortOptions, []);
});

test('models with no declared reasoning levels keep their reasoning choices hidden', () => {
  harness.provider = 'codex';
  harness.effortOptions = [];
  render(<ChatInterface isActive selectedProject={project} selectedSession={{ ...session, provider: 'codex' }} ws={null} sendMessage={() => {}} />);
  assert.deepEqual(harness.composer.mock.calls.at(-1)![0].availableEffortOptions, []);
});

test.each([null, 'session-a'])('the first remote model pick uses session controls with session %s', async (sessionId) => {
  harness.provider = 'codex';
  harness.sessionId = sessionId;
  harness.hasModelSelection = false;
  render(<ChatInterface isActive selectedProject={project}
    selectedSession={sessionId ? { id: sessionId, provider: 'codex' } : null} ws={null} sendMessage={() => {}} />);

  await act(async () => { await harness.composer.mock.calls.at(-1)![0].onSelectModel('gateway/new-model'); });

  assert.deepEqual(harness.selectCodexModel.mock.calls, [['gateway', 'gateway/new-model']]);
  assert.equal(harness.selectProviderModel.mock.calls.length, 0, 'a remote id must not be reconciled against the built-in global catalog');
});

test.each(['codex', 'claude'] as const)('%s without service choices keeps the existing model selector', async (provider) => {
  harness.provider = provider;
  harness.sessionId = null;
  harness.servicesAvailable = false;
  harness.hasModelSelection = false;
  render(<ChatInterface isActive selectedProject={project} selectedSession={null} ws={null} sendMessage={() => {}} />);

  await act(async () => { await harness.composer.mock.calls.at(-1)![0].onSelectModel('builtin-model'); });

  assert.equal(harness.selectCodexModel.mock.calls.length, 0);
  assert.deepEqual(harness.selectProviderModel.mock.calls, [[provider, 'builtin-model']]);
});

test.each([
  { label: 'existing Codex session', sessionId: 'session-a', hasModelSelection: true },
  { label: 'first native Codex pick', sessionId: null, hasModelSelection: false },
])('/model uses native Codex controls for $label via its two-argument callback', async ({ sessionId, hasModelSelection }) => {
  harness.provider = 'codex';
  harness.sessionId = sessionId;
  harness.hasModelSelection = hasModelSelection;
  render(<ChatInterface isActive selectedProject={project}
    selectedSession={sessionId ? { id: sessionId, provider: 'codex' } : null} ws={null} sendMessage={() => {}} />);

  const modalProps = harness.commandModal.mock.calls.at(-1)![0];
  assert.equal(modalProps.currentSessionId, sessionId);
  let result: { scope: 'default' | 'session'; model: string } | undefined;
  await act(async () => { result = await modalProps.onSelectProviderModel('codex', 'gateway/new-model'); });

  assert.deepEqual(result, { scope: 'session', model: 'gateway/new-model' });
  assert.deepEqual(harness.selectCodexModel.mock.calls, [['gateway', 'gateway/new-model']]);
  assert.equal(harness.selectProviderModel.mock.calls.length, 0);
});

test.each([
  { label: 'Codex without service choices', provider: 'codex' as const, targetProvider: 'codex' as const, runtime: 'app-server' as const, servicesAvailable: false, hasModelSelection: false },
  { label: 'Codex SDK session', provider: 'codex' as const, targetProvider: 'codex' as const, runtime: 'sdk' as const, servicesAvailable: true, hasModelSelection: true },
  { label: 'non-Codex provider', provider: 'claude' as const, targetProvider: 'claude' as const, runtime: 'app-server' as const, servicesAvailable: true, hasModelSelection: true },
  { label: 'stale Codex modal on non-Codex chat', provider: 'claude' as const, targetProvider: 'codex' as const, runtime: 'app-server' as const, servicesAvailable: true, hasModelSelection: true },
])('/model keeps selectProviderModel for $label', async ({ provider, targetProvider, runtime, servicesAvailable, hasModelSelection }) => {
  harness.provider = provider;
  harness.runtime = runtime;
  harness.sessionId = 'stale-session';
  harness.servicesAvailable = servicesAvailable;
  harness.hasModelSelection = hasModelSelection;
  render(<ChatInterface isActive selectedProject={project}
    selectedSession={{ id: 'session-b', provider }} ws={null} sendMessage={() => {}} />);

  const modalProps = harness.commandModal.mock.calls.at(-1)![0];
  assert.equal(modalProps.currentSessionId, 'session-b');
  await act(async () => { await modalProps.onSelectProviderModel(targetProvider, 'builtin-model'); });

  assert.equal(harness.selectCodexModel.mock.calls.length, 0);
  assert.deepEqual(harness.selectProviderModel.mock.calls, [[targetProvider, 'builtin-model']]);
});

test('scheduling during a route switch cannot use the previous chat', async () => {
  harness.composerInput = 'for the routed chat';
  const { rerender } = render(<ChatInterface isActive selectedProject={project}
    selectedSession={session} routeSessionId="session-b" ws={null} sendMessage={() => {}} />);
  assert.equal(harness.useScheduledMessages.mock.calls.at(-1)?.[0], null);
  await act(async () => { await harness.composer.mock.calls.at(-1)![0].onScheduleMessage(new Date('2030-01-01')); });
  assert.equal(harness.schedule.mock.calls.length, 0);
  rerender(<ChatInterface isActive selectedProject={project}
    selectedSession={{ ...session, id: 'session-b' }} routeSessionId="session-b" ws={null} sendMessage={() => {}} />);
  await act(async () => { await harness.composer.mock.calls.at(-1)![0].onScheduleMessage(new Date('2030-01-01')); });
  assert.equal(harness.schedule.mock.calls.length, 1);
  assert.equal(harness.useScheduledMessages.mock.calls.at(-1)?.[0], 'session-b');
});
