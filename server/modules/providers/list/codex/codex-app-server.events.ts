import type { AnyRecord, NormalizedMessage } from '@/shared/index.js';
import { createNormalizedMessage, unifiedDiffToTexts, parseFilesInputTag } from '@/shared/index.js';

const CODEX_WORKER_MCP_SERVER = 'cloudcli_workers';
const CODEX_WORKER_YIELD_TOOL = 'worker_yield';
const CODEX_WORKER_YIELD_QUALIFIED_TOOL = `mcp__${CODEX_WORKER_MCP_SERVER}__${CODEX_WORKER_YIELD_TOOL}`;
const CODEX_WORKER_HANDOFF_SUMMARY = 'Waiting for Worker';
const CODEX_WORKER_HANDOFF_STATUS = 'worker_handoff';

const PURE_YIELD_CALL = '(?:await\\s+)?tools\\.mcp__cloudcli_workers__worker_yield\\s*\\(\\s*(?:\\{\\s*\\})?\\s*\\)';
const PURE_YIELD_OUTPUT = '(?:text|json|print|console\\.(?:log|error|warn))';
const EXEC_HEADER_PATTERN = /^\/\/\s*@exec:\s*\{[^\r\n]*\}\s*\r?\n/;
const PURE_YIELD_BARE_PATTERN = new RegExp(
  `^(?:return\\s+)?(?:${PURE_YIELD_OUTPUT}\\s*\\(\\s*${PURE_YIELD_CALL}\\s*\\)|${PURE_YIELD_CALL})\\s*;?$`,
);
const PURE_YIELD_BOUND_PATTERN = new RegExp(
  `^(?:const|let|var)\\s+([A-Za-z_$][\\w$]*)\\s*=\\s*${PURE_YIELD_CALL}\\s*;?\\s*(?:`
  + `return\\s+\\1`
  + `|${PURE_YIELD_OUTPUT}\\s*\\(\\s*\\1(?:\\?\\.\\w+|\\.\\w+)*\\s*\\)`
  + `|if\\s*\\(\\s*\\1(?:\\?\\.|\\.)isError\\s*\\)\\s*(?:\\{\\s*)?(?:${PURE_YIELD_OUTPUT}\\s*\\(\\s*\\1(?:\\?\\.\\w+|\\.\\w+)*\\s*\\)|return\\s+\\1)\\s*;?(?:\\s*\\})?`
  + `)?\\s*;?$`,
);

/**
 * Builds the canonical quiet status row for a confirmed Codex Worker handoff.
 *
 * Used by both `CodexAppServerRuntime` (live) and `CodexSessionsProvider`
 * (history) so both emit the exact same message identity and status, letting
 * the client store deduplicate the live-to-history handoff without flicker.
 */
export function createCodexWorkerHandoffMessage(
  sessionId: string | null,
  turnId: string,
  timestamp?: string,
): NormalizedMessage {
  return createNormalizedMessage({
    id: `codex:${turnId}:worker_handoff`,
    sessionId,
    ...(timestamp ? { timestamp } : {}),
    provider: 'codex',
    kind: 'task_notification',
    status: CODEX_WORKER_HANDOFF_STATUS,
    summary: CODEX_WORKER_HANDOFF_SUMMARY,
    turnId,
  });
}

/**
 * Whether a direct Codex tool call targets the internal `worker_yield` MCP tool.
 *
 * Used by `CodexAppServerRuntime` and `CodexSessionsProvider` to recognize
 * direct handoff tool calls without suppressing unrelated tools.
 */
export function isCodexWorkerYieldToolName(name: unknown, serverOrNamespace?: unknown): boolean {
  if (typeof name !== 'string' || !name) return false;
  if (name === CODEX_WORKER_YIELD_QUALIFIED_TOOL) return true;
  if (name !== CODEX_WORKER_YIELD_TOOL) return false;
  return serverOrNamespace === CODEX_WORKER_MCP_SERVER
    || serverOrNamespace === `mcp:${CODEX_WORKER_MCP_SERVER}`
    || serverOrNamespace === `mcp__${CODEX_WORKER_MCP_SERVER}`;
}

function readExecScriptSource(input: unknown): string | null {
  if (typeof input === 'string') return input;
  if (!input || typeof input !== 'object') return null;
  const record = input as AnyRecord;
  for (const field of ['input', 'code', 'script']) {
    if (typeof record[field] === 'string') return record[field];
  }
  return null;
}

/**
 * Whether a Codex `exec` script is strictly a thin wrapper around
 * `tools.mcp__cloudcli_workers__worker_yield` (with optional result/error
 * forwarding) and performs no other work.
 *
 * Used by `CodexAppServerRuntime` and `CodexSessionsProvider` so pure yield
 * wrappers (such as `const t=await tools.mcp__cloudcli_workers__worker_yield({});if(t.isError)text(t);`)
 * are suppressed only on confirmed handoffs while mixed or aliased scripts stay visible.
 */
export function isPureCodexWorkerYieldExecScript(input: unknown): boolean {
  const source = readExecScriptSource(input)?.trim().replace(EXEC_HEADER_PATTERN, '').trimStart();
  if (!source || !source.includes(CODEX_WORKER_YIELD_QUALIFIED_TOOL)) return false;
  return PURE_YIELD_BARE_PATTERN.test(source) || PURE_YIELD_BOUND_PATTERN.test(source);
}

/**
 * Whether a live Codex app-server item is an internal pure `worker_yield` call.
 *
 * Used by `CodexAppServerRuntime` to hold that item back while the handoff
 * outcome is undecided, preventing an aborted-tool flash on confirmed handoffs.
 */
export function isPureCodexWorkerYieldAppServerItem(item: AnyRecord): boolean {
  if (item.type === 'mcpToolCall') {
    return isCodexWorkerYieldToolName(item.tool, item.server ?? item.namespace);
  }
  if (item.type === 'dynamicToolCall') {
    if (isCodexWorkerYieldToolName(item.tool, item.server ?? item.namespace)) return true;
    if (item.tool === 'exec') return isPureCodexWorkerYieldExecScript(item.arguments);
  }
  return false;
}

/**
 * Server-owned companion text appended to a spoken turn as another Text part.
 *
 * The Codex runtime attaches it when the turn's `inputSource` is `voice`; live
 * event normalization and history normalization remove it again before a
 * prompt reaches CloudCLI, so the user keeps reading their own words. It is
 * deliberately a user turn's text rather than a developer instruction: both
 * native collaboration presets already carry their own non-empty instructions,
 * which `settings.developer_instructions` would replace.
 */
export const VOICE_INPUT_CUE =
  'Voice input. Brief spoken answer first in user\'s language. Details if needed.';

/**
 * Older builds appended a longer spoken-turn cue. Its transcripts stay in
 * Codex rollouts, so history normalization still recognizes it, but its bubble
 * keeps the plain words it always showed.
 */
const LEGACY_VOICE_INPUT_CUE =
  'This turn is the user speaking and the reply will be read aloud: start with a short, natural conclusion in the user\'s language, then add technical detail only as needed.';

/**
 * Normalizes a prompt assembled by joining Text parts with newlines.
 *
 * The runtime, {@link normalizeAppServerItem} and Codex history normalization
 * share it. Only the last whole line may be the fixed current or legacy cue.
 * The current cue is replaced by the literal `<voice>` tag so the client can
 * tell the turn came from speech without trusting the native echo to keep a
 * marker; the legacy cue is still removed without adding a tag. Any other
 * content, and the raw rollout, is left alone. Both the blank-line and
 * single-newline forms a Text-part join can produce are recognized.
 */
export function normalizeVoiceInput(content: string): string {
  const spoken = stripTrailingVoiceCue(content, VOICE_INPUT_CUE);
  if (spoken !== null) return `<voice>${spoken}`;
  return stripTrailingVoiceCue(content, LEGACY_VOICE_INPUT_CUE) ?? content;
}

/** Returns the prompt without a trailing cue line, or null when that cue is absent. */
function stripTrailingVoiceCue(content: string, cue: string): string | null {
  const blankLineSuffix = `\n\n${cue}`;
  if (content.endsWith(blankLineSuffix)) {
    return content.slice(0, -blankLineSuffix.length);
  }

  const lineSuffix = `\n${cue}`;
  return content.endsWith(lineSuffix) ? content.slice(0, -lineSuffix.length) : null;
}

/** Codex runtime uses this adapter for both progressive items and final item snapshots. */
export function normalizeAppServerItem(item: AnyRecord, sessionId: string, turnId: string): NormalizedMessage[] {
  const id = `codex:${turnId}:${String(item.id)}`;
  const base = { id, provider: 'codex' as const, sessionId, turnId };
  const make = (fields: AnyRecord) => createNormalizedMessage({ ...base, kind: 'text', ...fields });
  const tool = (fields: AnyRecord) => {
    const rows = [make({ kind: 'tool_use', toolId: String(item.id), ...fields })];
    if (item.completed) rows.push(make({ id: `${id}:result`, kind: 'tool_result', toolId: String(item.id), content: '', isError: item.status === 'failed' }));
    return rows;
  };
  const status = item.status === 'inProgress' ? 'in_progress' : item.status;
  switch (item.type) {
    case 'agentMessage':
      return [make({ role: 'assistant', content: item.text ?? '', model: item.model, isStreaming: !item.completed })];
    case 'userMessage': {
      const text = (item.content ?? []).filter((part: AnyRecord) => part.type === 'text').map((part: AnyRecord) => part.text).join('\n');
      const parsed = parseFilesInputTag(normalizeVoiceInput(text));
      return [make({
        id: item.clientId || id,
        clientMessageId: item.clientId,
        role: 'user',
        content: parsed.text,
        files: parsed.attachments.length ? parsed.attachments : undefined,
        images: (item.content ?? []).filter((part: AnyRecord) => part.type === 'localImage').map((part: AnyRecord) => ({ path: part.path })),
      })];
    }
    case 'functionCallOutput':
      return [make({ id: `${id}:result`, kind: 'tool_result', toolId: String(item.id),
        content: typeof item.output === 'string' ? item.output : (item.output ?? []).map((part: AnyRecord) => part.text ?? '').join('\n') })];
    case 'reasoning':
      return [make({ kind: 'thinking', content: [...(item.summary ?? []), ...(item.content ?? [])].join('\n') })];
    case 'plan':
      return tool({ toolName: 'ExitPlanMode', toolInput: { plan: item.text ?? '' }, status });
    case 'commandExecution': {
      const rows = [make({ kind: 'tool_use', toolName: 'Bash', toolId: String(item.id), toolInput: { command: item.command }, status })];
      if (item.aggregatedOutput || item.completed) rows.push(make({
        id: `${id}:result`, kind: 'tool_result', toolId: String(item.id), content: item.aggregatedOutput ?? '',
        isError: status === 'failed' || (typeof item.exitCode === 'number' && item.exitCode !== 0),
      }));
      return rows;
    }
    case 'fileChange':
      return (item.changes ?? []).flatMap((change: AnyRecord, index: number) => {
        const toolId = `${item.id}#${index}`;
        const { oldText, newText } = unifiedDiffToTexts(change.diff ?? '');
        const rows = [make({
          id: `${id}:${index}`, kind: 'tool_use', toolId,
          toolName: change.kind?.type === 'add' ? 'Write' : 'Edit', status,
          toolInput: { file_path: change.path, old_string: oldText, new_string: newText, ...(change.kind?.type === 'delete' ? { deleted: true } : {}) },
        })];
        if (item.completed) rows.push(make({ id: `${id}:${index}:result`, kind: 'tool_result', toolId, content: '', isError: status === 'failed' || status === 'declined' }));
        return rows;
      });
    case 'mcpToolCall':
    case 'dynamicToolCall': {
      const rows = [make({ kind: 'tool_use', toolId: String(item.id), toolName: item.server ? `mcp__${item.server}__${item.tool}` : item.tool, toolInput: item.arguments, status })];
      if (item.completed) rows.push(make({
        id: `${id}:result`, kind: 'tool_result', toolId: String(item.id),
        content: item.error ? String(item.error.message ?? item.error) : JSON.stringify(item.result ?? item.contentItems ?? ''),
        isError: Boolean(item.error) || item.success === false,
      }));
      return rows;
    }
    case 'webSearch':
      return tool({ toolName: 'WebSearch', toolInput: { query: item.query }, status });
    case 'collabAgentToolCall':
      return tool({ toolName: item.tool, toolInput: { prompt: item.prompt, agents: item.agentsStates }, status });
    case 'contextCompaction':
      return [make({ role: 'assistant', content: 'Context compacted', isCompactSummary: true, compact: { phase: item.completed ? 'done' : 'running' } })];
    default:
      return [];
  }
}
