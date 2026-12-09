import { useCallback, useState } from 'react';
import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { useChatComposerState } from '@/modules/chat/hooks/useChatComposerState';
import { useChatProviderState } from '@/modules/chat/hooks/useChatProviderState';
import { useCodexControls } from '@/modules/chat/hooks/useCodexControls';
import { api } from '@/shared/api';
import { readDraftMeta, readDraftText, resetChatDrafts, writeDraftMeta, writeDraftText } from '@/shared/chatDrafts';
import { writeSelectedProvider } from '@/shared/selectedProvider';
import { resetUserPreferences } from '@/shared/userSettings';
import type { CodexSessionState, Project, ProjectSession, ServerEvent, SessionEstablishedContext } from '@/shared/types';

const { listeners, subscribe, nativeControls } = vi.hoisted(() => ({
  listeners: new Set<(event: ServerEvent) => void>(),
  subscribe: vi.fn(),
  nativeControls: { goal: false, predictions: false, defaultRuntime: 'app-server' as CodexSessionState['runtime'] | undefined },
}));
vi.mock('@/shared/context/WebSocketContext', () => ({ useWebSocket: () => ({ subscribe }) }));
vi.mock('@/shared/hooks/useProviderCapabilities', () => ({
  useProviderCapabilities: () => ({ codex: { nativeControls } }),
}));
// The Worker activity hook reads the public plugin context; no Worker is installed here.
vi.mock('@/modules/plugins', () => ({ usePlugins: () => ({ plugins: [] }) }));

const PROJECT: Project = { projectId: 'project-1', displayName: 'Test', fullPath: '/tmp/project' };
const STATE: CodexSessionState = {
  runtime: 'app-server', mode: 'plan', phase: 'idle', turnId: null, goal: null, questions: [],
};
const createdSession = (id = 'created') => Response.json({
  success: true, data: { sessionId: id, sessionName: 'New session' },
});

function deferredResponse() {
  let resolve!: (value: Response) => void;
  const promise = new Promise<Response>((done) => { resolve = done; });
  return { promise, resolve };
}

function renderComposer(
  initialSession: string | null = null,
  initialTrigger?: number,
  initialOptions: Record<string, unknown> = {},
) {
  const established = vi.fn();
  // Every control request is acknowledged so the calling control promise settles.
  const send = vi.fn((payload: unknown) => {
    const message = payload as { type: string; sessionId?: string; requestId?: string };
    if (message.type !== 'chat.control') return;
    queueMicrotask(() => {
      for (const listener of listeners) listener({
        kind: 'control_result', sessionId: message.sessionId, requestId: message.requestId,
        ok: true, codexState: STATE,
      } as ServerEvent);
    });
  });
  const hook = renderHook(({ project, newSessionTrigger, options }: {
    project: Project;
    newSessionTrigger?: number;
    options: Record<string, unknown>;
  }) => {
    // Match ChatInterface: both hooks receive the same established session.
    const [sessionId, setSessionId] = useState(initialSession);
    const onSessionEstablished = useCallback((id: string, context: SessionEstablishedContext) => {
      established(id, context);
      setSessionId(id);
    }, []);
    const controls = useCodexControls({
      enabled: true, sessionId, project, newSessionTrigger, options, sendMessage: send,
      onSessionEstablished,
    });
    const composer = useChatComposerState({
      selectedProject: project, selectedSession: null, currentSessionId: sessionId,
      newSessionTrigger,
      provider: 'codex', permissionMode: 'default', cyclePermissionMode() {},
      resolvePermissionModeForProvider: () => 'default',
      currentProviderModel: 'gpt-5.4', currentProviderEffort: 'high', isLoading: false,
      canAbortSession: false, tokenBudget: null, codexControls: controls,
      sendMessage: send, onSessionEstablished, scrollToBottom() {}, addMessage() {},
      setIsUserScrolledUp() {}, setPendingPermissionRequests() {},
    });
    return { sessionId, controls, composer };
  }, { initialProps: { project: PROJECT, newSessionTrigger: initialTrigger, options: initialOptions } });
  return { ...hook, send, established };
}

// The draft store hydrates from the server after every control acknowledgement,
// so the stub keeps a real server-side copy instead of always returning none.
const serverDrafts = new Map<string, string>();

beforeEach(() => {
  localStorage.clear();
  resetChatDrafts();
  serverDrafts.clear();
  listeners.clear();
  nativeControls.defaultRuntime = 'app-server';
  subscribe.mockImplementation((listener: (event: ServerEvent) => void) => {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  });
  // Model HTTP access: randomUUID is absent, but getRandomValues remains available.
  vi.stubGlobal('crypto', { getRandomValues: globalThis.crypto.getRandomValues.bind(globalThis.crypto) });
  vi.stubGlobal('fetch', vi.fn(async (url: RequestInfo | URL) => (String(url).includes('/files')
    ? Response.json([])
    : Response.json({ success: true, commands: [], drafts: [], preferences: {} }))));
  vi.spyOn(api.user, 'saveDraft').mockImplementation(async (scope, draft) => {
    serverDrafts.set(scope, draft.text);
    return Response.json({ success: true });
  });
  vi.spyOn(api.user, 'deleteDraft').mockImplementation(async (scope) => {
    serverDrafts.delete(scope);
    return Response.json({ success: true });
  });
  vi.spyOn(api.user, 'drafts').mockImplementation(async () => Response.json({
    drafts: [...serverDrafts].map(([scope, text]) => ({ scope, text })),
  }));
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  resetChatDrafts();
});

test('switching a new chat to Plan mode moves its draft into the allocated session', async () => {
  const creation = deferredResponse();
  const create = vi.spyOn(api.providers, 'createSession').mockReturnValue(creation.promise);
  const hook = renderComposer();
  const todoMeta = { todoIds: ['todo-1'], attachments: [{ path: '/store/notes.md', name: 'notes.md' }] };
  await act(async () => { hook.result.current.composer.setInput('write the handler'); });
  await act(async () => { writeDraftMeta('project:project-1', todoMeta); });
  expect(readDraftText('project:project-1')).toBe('write the handler');

  let changing!: Promise<CodexSessionState | null>;
  act(() => { changing = hook.result.current.controls.control({ action: 'mode', mode: 'plan' }); });
  await waitFor(() => expect(create).toHaveBeenCalledTimes(1));
  // Typing while the session is being created must survive the handoff.
  await act(async () => { hook.result.current.composer.setInput('write the handler and tests'); });
  await act(async () => { creation.resolve(createdSession()); await changing; });

  expect(hook.result.current.sessionId).toBe('created');
  expect(hook.result.current.composer.input).toBe('write the handler and tests');
  expect(readDraftText('created')).toBe('write the handler and tests');
  expect(readDraftMeta('created')).toEqual(todoMeta);
  expect(readDraftText('project:project-1')).toBe('');
  expect(readDraftMeta('project:project-1')).toBeNull();
  expect(hook.established).toHaveBeenCalledTimes(1);
  expect(hook.send).toHaveBeenCalledWith(expect.objectContaining({
    type: 'chat.control', sessionId: 'created', control: { action: 'mode', mode: 'plan' },
  }));
  expect(hook.send.mock.calls.filter(([payload]) => (payload as { type: string }).type === 'chat.send')).toHaveLength(0);
});

test('fresh voice allocation moves the selected project draft and establishes the returned ID once', async () => {
  const creation = deferredResponse();
  const create = vi.spyOn(api.providers, 'createSession').mockReturnValue(creation.promise);
  const hook = renderComposer();
  expect(create).not.toHaveBeenCalled();
  await act(async () => { hook.result.current.composer.setInput('keep the voice draft'); });

  let allocations!: Promise<string[]>;
  act(() => {
    const createVoiceSession = hook.result.current.controls.createVoiceSession!;
    allocations = Promise.all([createVoiceSession(), createVoiceSession()]);
  });
  expect(hook.result.current.controls.pending).toBe(true);
  expect(create).toHaveBeenCalledExactlyOnceWith({ provider: 'codex', projectPath: PROJECT.fullPath, initialMessage: '' });
  expect(hook.established).not.toHaveBeenCalled();
  expect(hook.send).not.toHaveBeenCalled();

  await act(async () => {
    creation.resolve(createdSession('new-voice-session'));
    expect(await allocations).toEqual(['new-voice-session', 'new-voice-session']);
  });
  expect(hook.established).toHaveBeenCalledExactlyOnceWith('new-voice-session', expect.objectContaining({
    provider: 'codex', project: PROJECT, selection: {}, newSessionTrigger: undefined,
  }));
  expect(hook.result.current.sessionId).toBe('new-voice-session');
  expect(hook.result.current.controls.createVoiceSession).toBeUndefined();
  expect(hook.result.current.composer.input).toBe('keep the voice draft');
  expect(readDraftText('new-voice-session')).toBe('keep the voice draft');
  expect(readDraftText('project:project-1')).toBe('');
  expect(hook.send.mock.calls.filter(([payload]) => (payload as { type: string }).type === 'chat.send')).toHaveLength(0);
});

test.each([
  { reason: 'with SDK as the default', defaultRuntime: 'sdk', enabled: true, project: PROJECT },
  { reason: 'before the default is known', defaultRuntime: undefined, enabled: true, project: PROJECT },
  { reason: 'when Codex is disabled', defaultRuntime: 'app-server', enabled: false, project: PROJECT },
  { reason: 'without a selected project', defaultRuntime: 'app-server', enabled: true, project: null },
] as const)('fresh voice allocation is unavailable $reason', ({ defaultRuntime, enabled, project }) => {
  nativeControls.defaultRuntime = defaultRuntime;
  const { result } = renderHook(() => useCodexControls({
    enabled, sessionId: null, project, options: {}, sendMessage: vi.fn(), onSessionEstablished: vi.fn(),
  }));
  expect(result.current.createVoiceSession).toBeUndefined();
});

test('a failed session allocation leaves the project draft in place', async () => {
  vi.spyOn(api.providers, 'createSession').mockResolvedValue(
    new Response(JSON.stringify({ error: { message: 'Session creation failed.' } }), { status: 500 }),
  );
  const hook = renderComposer();
  await act(async () => { hook.result.current.composer.setInput('keep this prompt'); });
  await act(async () => {
    await expect(hook.result.current.controls.control({ action: 'mode', mode: 'plan' })).rejects.toThrow();
  });

  expect(hook.result.current.sessionId).toBeNull();
  expect(hook.established).not.toHaveBeenCalled();
  expect(hook.result.current.composer.input).toBe('keep this prompt');
  expect(readDraftText('project:project-1')).toBe('keep this prompt');
  expect(readDraftText('created')).toBe('');
});

test('navigating to another project during allocation moves neither draft', async () => {
  const creation = deferredResponse();
  vi.spyOn(api.providers, 'createSession').mockReturnValue(creation.promise);
  const hook = renderComposer();
  writeDraftText('project:project-2', 'other project draft');
  await act(async () => { hook.result.current.composer.setInput('original project draft'); });

  let changing!: Promise<unknown>;
  act(() => {
    changing = hook.result.current.controls.control({ action: 'mode', mode: 'plan' }).catch((error) => error);
  });
  await waitFor(() => expect(api.providers.createSession).toHaveBeenCalledTimes(1));
  hook.rerender({ project: { ...PROJECT, projectId: 'project-2', fullPath: '/tmp/other' }, newSessionTrigger: undefined, options: {} });
  await act(async () => {
    creation.resolve(createdSession());
    await changing;
  });

  expect(await changing).toBeInstanceOf(Error);
  expect(hook.established).not.toHaveBeenCalled();
  expect(hook.send).not.toHaveBeenCalled();
  expect(readDraftText('project:project-1')).toBe('original project draft');
  expect(readDraftText('project:project-2')).toBe('other project draft');
  expect(readDraftText('created')).toBe('');
  expect(hook.result.current.sessionId).toBeNull();
  expect(hook.result.current.composer.input).toBe('other project draft');
});

test('an existing session switches mode without touching any draft', async () => {
  const create = vi.spyOn(api.providers, 'createSession');
  writeDraftText('project:project-1', 'stale project draft');
  writeDraftText('other-session', 'another session draft');
  const hook = renderComposer('existing');
  await act(async () => { hook.result.current.composer.setInput('next message'); });

  await act(async () => { await hook.result.current.controls.control({ action: 'mode', mode: 'plan' }); });

  expect(create).not.toHaveBeenCalled();
  expect(hook.established).not.toHaveBeenCalled();
  expect(readDraftText('existing')).toBe('next message');
  expect(readDraftText('project:project-1')).toBe('stale project draft');
  expect(readDraftText('other-session')).toBe('another session draft');
  expect(hook.send).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'existing' }));
});

test('fresh voice allocation snapshots selection and newSessionTrigger even if options change in flight', async () => {
  const creation = deferredResponse();
  const create = vi.spyOn(api.providers, 'createSession').mockReturnValue(creation.promise);
  const hook = renderComposer(null, 4, {
    model: 'gpt-5.4', effort: 'high', permissionMode: 'acceptEdits', unrelated: 'ignored',
  });
  await act(async () => { hook.result.current.composer.setInput('voice draft'); });

  let allocation!: Promise<string>;
  act(() => { allocation = hook.result.current.controls.createVoiceSession!(); });
  expect(create).toHaveBeenCalledExactlyOnceWith({
    provider: 'codex', projectPath: PROJECT.fullPath, initialMessage: '',
    model: 'gpt-5.4', effort: 'high', permissionMode: 'acceptEdits',
  });

  // Changing options mid-flight must not alter the callback snapshot for this voice session.
  hook.rerender({
    project: PROJECT,
    newSessionTrigger: 4,
    options: { model: 'gpt-5.2', effort: 'low', permissionMode: 'default' },
  });

  await act(async () => {
    creation.resolve(createdSession('voice-snapshot-session'));
    expect(await allocation).toBe('voice-snapshot-session');
  });

  expect(hook.established).toHaveBeenCalledExactlyOnceWith('voice-snapshot-session', {
    provider: 'codex',
    project: PROJECT,
    summary: 'New session',
    selection: { model: 'gpt-5.4', effort: 'high', permissionMode: 'acceptEdits' },
    newSessionTrigger: 4,
  });
  expect(readDraftText('voice-snapshot-session')).toBe('voice draft');
  expect(readDraftText('project:project-1')).toBe('');
});

test('starting a New Session during allocation leaves the project draft untouched and ignores the stale response', async () => {
  const creation = deferredResponse();
  vi.spyOn(api.providers, 'createSession').mockReturnValue(creation.promise);
  const hook = renderComposer(null, 0, { model: 'gpt-5.4', effort: 'high', permissionMode: 'acceptEdits' });
  await act(async () => { hook.result.current.composer.setInput('draft before new session'); });

  let changing!: Promise<unknown>;
  act(() => {
    changing = hook.result.current.controls.control({ action: 'mode', mode: 'plan' }).catch((error) => error);
  });
  await waitFor(() => expect(api.providers.createSession).toHaveBeenCalledTimes(1));
  hook.rerender({ project: PROJECT, newSessionTrigger: 1, options: { model: 'gpt-5.2', effort: 'low', permissionMode: 'default' } });
  await act(async () => {
    creation.resolve(createdSession('stale-session'));
    await changing;
  });

  expect(await changing).toBeInstanceOf(Error);
  expect(hook.established).not.toHaveBeenCalled();
  expect(hook.send).not.toHaveBeenCalled();
  expect(readDraftText('project:project-1')).toBe('draft before new session');
  expect(readDraftText('stale-session')).toBe('');
  expect(hook.result.current.sessionId).toBeNull();
});

test('switching a new Codex chat to Plan mode seeds its selection while migrating the draft', async () => {
  resetUserPreferences();
  writeSelectedProvider('codex');
  vi.spyOn(api.providers, 'models').mockImplementation(async (provider) => Response.json({
    success: true,
    data: provider === 'codex'
      ? {
        models: {
          OPTIONS: [
            { value: 'gpt-5.2', label: 'GPT-5.2', effort: { values: [{ value: 'low' }, { value: 'high' }] } },
            { value: 'gpt-5.4', label: 'GPT-5.4', effort: { values: [{ value: 'low' }, { value: 'high' }] } },
          ],
          DEFAULT: 'gpt-5.2',
        },
      }
      : null,
  }));
  vi.spyOn(api.providers, 'projectSelection').mockResolvedValue(Response.json({
    success: true,
    data: { model: 'gpt-5.4', effort: 'high', permissionMode: 'acceptEdits' },
  }));
  const sessionSelectionGate = deferredResponse();
  const readSessionSelection = vi.spyOn(api.providers, 'sessionActiveModel').mockReturnValue(sessionSelectionGate.promise);
  const create = vi.spyOn(api.providers, 'createSession').mockResolvedValue(createdSession('seeded-plan-session'));
  const send = vi.fn((payload: unknown) => {
    const message = payload as { type: string; sessionId?: string; requestId?: string };
    if (message.type !== 'chat.control') return;
    queueMicrotask(() => {
      for (const listener of listeners) listener({
        kind: 'control_result', sessionId: message.sessionId, requestId: message.requestId,
        ok: true, codexState: STATE,
      } as ServerEvent);
    });
  });

  const hook = renderHook(() => {
    const [selectedSession, setSelectedSession] = useState<ProjectSession | null>(null);
    const sessionId = selectedSession?.id ?? null;
    const providerState = useChatProviderState({
      selectedSession,
      selectedProject: PROJECT,
      newSessionTrigger: 2,
      currentSessionId: sessionId,
    });
    const { seedSessionSelection } = providerState;
    const onSessionEstablished = useCallback((id: string, context: SessionEstablishedContext) => {
      seedSessionSelection({
        provider: context.provider,
        sessionId: id,
        selection: context.selection,
        projectPath: context.project.fullPath,
        newSessionTrigger: context.newSessionTrigger,
      });
      // Match real navigation: selecting the established Codex session ends project inheritance.
      setSelectedSession({ id, provider: context.provider, __provider: context.provider });
    }, [seedSessionSelection]);
    const controls = useCodexControls({
      enabled: providerState.provider === 'codex',
      sessionId,
      project: PROJECT,
      newSessionTrigger: 2,
      options: {
        model: providerState.currentProviderModel,
        effort: providerState.currentProviderEffort,
        permissionMode: providerState.permissionMode,
      },
      sendMessage: send,
      onSessionEstablished,
    });
    return { sessionId, providerState, controls };
  });

  await waitFor(() => {
    // The draft uses the browser's remembered pair (its catalog default here),
    // while the permission still comes from the project.
    expect(hook.result.current.providerState.currentProviderModel).toBe('gpt-5.2');
    expect(hook.result.current.providerState.currentProviderEffort).toBe('default');
    expect(hook.result.current.providerState.permissionMode).toBe('acceptEdits');
  });

  writeDraftText('project:project-1', 'plan this feature');
  await act(async () => {
    await hook.result.current.controls.control({ action: 'mode', mode: 'plan' });
  });

  expect(create).toHaveBeenCalledExactlyOnceWith({
    provider: 'codex',
    projectPath: PROJECT.fullPath,
    initialMessage: '',
    model: 'gpt-5.2',
    effort: 'default',
    permissionMode: 'acceptEdits',
  });
  expect(send).toHaveBeenCalledWith(expect.objectContaining({
    type: 'chat.control',
    sessionId: 'seeded-plan-session',
    control: { action: 'mode', mode: 'plan' },
  }));
  expect(hook.result.current.sessionId).toBe('seeded-plan-session');
  // While the session row GET is still in flight, the seed must hold the selection.
  await waitFor(() => {
    expect(readSessionSelection).toHaveBeenCalledExactlyOnceWith(
      'codex',
      'seeded-plan-session',
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
  });
  expect(hook.result.current.providerState.currentProviderModel).toBe('gpt-5.2');
  expect(hook.result.current.providerState.currentProviderEffort).toBe('default');
  expect(hook.result.current.providerState.permissionMode).toBe('acceptEdits');
  expect(readDraftText('seeded-plan-session')).toBe('plan this feature');
  expect(readDraftText('project:project-1')).toBe('');

  await act(async () => {
    sessionSelectionGate.resolve(Response.json({
      success: true,
      data: { model: 'gpt-5.4', effort: 'high', permissionMode: 'acceptEdits', source: 'session' },
    }));
    await sessionSelectionGate.promise;
    await Promise.resolve();
  });

  expect(hook.result.current.providerState.currentProviderModel).toBe('gpt-5.4');
  expect(hook.result.current.providerState.currentProviderEffort).toBe('high');
  expect(hook.result.current.providerState.permissionMode).toBe('acceptEdits');
});
