import type { IncomingMessage } from 'node:http';
import type { Readable } from 'node:stream';

import type {
  ResidentProvider,
  ResidentSessionInfo,
  ResidentStopCause,
  ResidentTaskStatus,
  ResidentTerminal,
} from '../../plugins/project-scheduler/shared/contracts.js';
import type { CodexWorkerBridge, WorkerIpcRequest } from '../../plugins/worker/shared/contracts.js';

import type { ChatAttachmentDescriptor } from './image-attachments.js';

//----------------- HTTP RESPONSE SHAPES ------------
/**
 * Canonical success envelope used by backend APIs that return a structured payload.
 *
 * Use this for route handlers that need a stable `success/data` shape so frontend
 * consumers can parse responses consistently across endpoints.
 */
export type ApiSuccessShape<TData = unknown> = {
  success: true;
  data: TData;
};

/**
 * Generic plain-object record used when parsing loosely typed JSON payloads.
 *
 * Use this only after runtime shape checks, not as a replacement for validated
 * domain models.
 */
export type AnyRecord = Record<string, any>;

// ---------------------------
//----------------- WEBSOCKET TRANSPORT TYPES ------------
/**
 * Minimal websocket client contract used by backend broadcaster services.
 *
 * Any transport object added to `connectedClients` must implement these two
 * members so shared services can safely send JSON strings and check whether the
 * socket is still open before broadcasting.
 */
export type RealtimeClientConnection = {
  readyState: number;
  send(data: string): void;
};

/**
 * Authenticated user payload attached to websocket upgrade requests.
 *
 * Platform and OSS auth flows currently use either `id` or `userId`; both are
 * represented here so websocket handlers can resolve a stable writer user id.
 */
export type AuthenticatedWebSocketUser = {
  id?: string | number;
  userId?: string | number;
  username?: string;
  [key: string]: unknown;
};

/**
 * HTTP upgrade request shape after websocket authentication succeeds.
 *
 * `verifyClient` populates `request.user` with the authenticated payload, and
 * downstream websocket handlers rely on this extended request type.
 */
export type AuthenticatedWebSocketRequest = IncomingMessage & {
  user?: AuthenticatedWebSocketUser;
};

// ---------------------------
//----------------- PROVIDER MESSAGE MODEL ------------
/**
 * Providers supported by the unified server runtime.
 *
 * Use this as the source of truth whenever a function or payload needs to identify
 * a specific LLM integration.
 */
export type LLMProvider = 'claude' | 'codex' | 'cursor' | 'opencode';

// ---------------------------
//----------------- SESSION RETENTION ------------
/**
 * One provider retention sweep's counts, consumed by the daily maintenance service.
 * Deleted counts successful native removals; skipped includes recent or active
 * sessions, and failed counts individual removals or directory reads that failed.
 */
export type SessionRetentionSummary = {
  deleted: number;
  skipped: number;
  failed: number;
};

// ---------------------------
// ---------------------------

/**
 * One selectable model row in a provider model catalog.
 */
export type ProviderModelOption = {
  value: string;
  label: string;
  description?: string;
  /** Stable SQLite row id used only by model-management actions. */
  recordId?: number;
  /** True for user-created rows; false for immutable CloudCLI defaults. */
  isCustom?: boolean;
  effort?: {
    default?: string;
    values: {
      value: string;
      description?: string;
    }[];
  };
};

/**
 * Where a provider CLI that runs on Amazon Bedrock sends its requests, as far
 * as the CLI's own configuration says. A provider's auth adapter reads it, its
 * models adapter hands it to the Bedrock models service, and the service fills
 * a missing field the way the AWS SDK does: `AWS_PROFILE`, `AWS_REGION`, then
 * the Region of the profile.
 */
export type BedrockTarget = {
  /**
   * `runtime` lists inference profiles, the ids Bedrock Runtime takes. `mantle`
   * lists the models of the Mantle endpoint, which Codex's `amazon-bedrock`
   * provider calls.
   */
  endpoint: 'runtime' | 'mantle';
  /** AWS profile the CLI configuration names, when it names one. */
  profile?: string;
  /** AWS Region the CLI configuration names, when it names one. */
  region?: string;
  /**
   * AWS variables the CLI takes from its own configuration over the server
   * environment, such as the `env` block of Claude's `settings.json`: access
   * keys, `AWS_PROFILE`, `AWS_REGION`, or `AWS_BEARER_TOKEN_BEDROCK`. The
   * Bedrock models service applies them over its environment for one listing.
   * They may hold secrets: nothing stores them, and no API response carries them.
   */
  environment?: Record<string, string>;
  /**
   * `bearer` when the CLI authenticates with the Bedrock API key in
   * `AWS_BEARER_TOKEN_BEDROCK`, by its own precedence over the AWS profile.
   * The list calls then send the key as a bearer token.
   */
  authentication?: 'bearer';
};

/**
 * One active inference profile of a Region, as the Bedrock models service
 * lists it for the Claude and Codex model adapters.
 */
export type BedrockInferenceProfile = {
  /** The id a Bedrock Runtime request names as its model, such as `us.anthropic.claude-fable-5-2`. */
  id: string;
  /** AWS's own sentence on the Regions the profile routes to. */
  description: string;
  /** The foundation model the profile routes to, such as `anthropic.claude-fable-5-2`. */
  modelId: string;
  /** ISO 8601 time AWS created the profile. */
  createdAt: string;
};

/**
 * One foundation model of a vendor in a Region, as the Bedrock models service
 * lists it for the Claude model adapter.
 */
export type BedrockFoundationModel = {
  id: string;
  /** AWS's display name, such as `Claude Fable 5.2`. */
  name: string;
  /** True once AWS has announced the model's end of life. It still answers until then. */
  legacy: boolean;
};

/**
 * State of a model catalog that an adapter builds from Amazon Bedrock. Present
 * on a catalog only while the provider's CLI runs on Bedrock. The model library
 * shows it next to its Refresh button.
 */
export type ProviderModelsBedrockSource = {
  /** AWS Region whose models were listed. */
  region: string;
  /** ISO 8601 time of the last listing that succeeded; null before the first. */
  refreshedAt: string | null;
  /**
   * Why the last attempt failed: Bedrock could not be asked, or the catalog
   * could not be stored. It describes the listing attempt alone. Which options
   * a merged catalog shows depends on the adapter's fallback and on "use only
   * my models" as well.
   */
  error?: string;
};

/**
 * Provider model catalog returned by `GET /api/providers/:provider/models`.
 */
export type ProviderModelsDefinition = {
  OPTIONS: ProviderModelOption[];
  DEFAULT: string;
  /**
   * Set by the Claude and Codex adapters while their CLI runs on Amazon
   * Bedrock. It describes the last Bedrock listing: its Region, its time, and
   * why it failed. It says nothing about which options `OPTIONS` holds: a
   * failed listing leaves the adapter's fallback there, and "use only my
   * models" leaves the custom rows alone. The Providers service passes it
   * through to merged catalogs. Absent everywhere else.
   */
  BEDROCK?: ProviderModelsBedrockSource;
  /**
   * Reasoning-effort levels a custom entry of this catalog may declare, weakest
   * first; empty for providers without effort support. The Providers service
   * sets it on merged catalogs from the capability matrix, so the model
   * library offers the same levels on every machine. Adapter catalogs omit it.
   */
  EFFORT_LEVELS?: string[];
  /**
   * The user's "use only my models" flag for this provider, set by the
   * Providers service on merged catalogs. While it is true and at least one
   * custom model exists, `OPTIONS` holds only custom models and `DEFAULT` is
   * the first of them; with no custom models the built-ins are listed anyway.
   * Adapter catalogs omit it.
   */
  CUSTOM_MODELS_ONLY?: boolean;
};

/**
 * One persisted custom-model row in the provider model library.
 *
 * Provider modules use this shape at the database boundary. Predefined models
 * never use this type because they remain source-controlled in provider
 * adapters. `modelId` is sent to the provider runtime, while `model` is the
 * user-supplied display name shown in pickers.
 */
export type CustomProviderModelRecord = {
  recordId: number;
  provider: LLMProvider;
  modelId: string;
  model: string;
  sortOrder: number;
  /** NULL for rows that never declared effort levels, including pre-existing rows. */
  effort: CustomProviderModelEffort | null;
};

/**
 * Reasoning-effort levels a user declared for one custom model.
 *
 * `values` holds unique, non-empty level ids drawn from the levels the
 * provider's predefined models declare, and is never empty (an empty
 * declaration is stored as NULL). `default`, when present, is one of `values`
 * and documents the level the provider applies when the composer sends
 * `Default`, mirroring `ProviderModelOption['effort'].default`.
 */
export type CustomProviderModelEffort = {
  values: string[];
  default?: string;
};

/**
 * User-editable values accepted when creating or changing a custom model.
 *
 * `id` must be the exact provider-facing model identifier and cannot contain
 * whitespace. `model` is a concise display name. The provider is supplied by
 * the route path so a row can never be moved across providers accidentally.
 */
export type CustomProviderModelInput = {
  id: string;
  model: string;
  /**
   * Optional reasoning-effort declaration. `undefined` leaves stored metadata
   * untouched on update (and stores none on create) so clients that predate
   * effort metadata keep working; `null` clears it.
   */
  effort?: CustomProviderModelEffort | null;
};

// ---------------------------
//----------------- PROVIDER ACTIVE MODEL TYPES ------------
/**
 * Provider-neutral result for the model that is actively driving a session or
 * provider runtime at the time of lookup.
 *
 * `model` must always be populated. Provider adapters should use the
 * provider-specific lookup method requested by the caller, and only fall back
 * to the provider catalog `DEFAULT` value when the active model cannot be read.
 * `isFallback` marks that case, so a session really running on the catalog
 * default can be told apart from a lookup that found nothing.
 */
export type ProviderCurrentActiveModel = {
  model: string;
  isFallback?: boolean;
};

/**
 * Where a resolved session model came from.
 *
 * `session` means the app has recorded a model for this session (the user
 * picked one, or the session has been sent on at least once) and that value is
 * authoritative. `provider` means the session predates any app-recorded model
 * and the value was read back from the provider's own session state — the case
 * for sessions started directly in a provider CLI. `default` means neither was
 * available and the catalog default is standing in.
 *
 * Routes surface this so the frontend can tell a real selection apart from a
 * placeholder without re-deriving the precedence chain.
 */
export type ProviderSessionModelSource = 'session' | 'provider' | 'default';

/**
 * The model one session runs with, its persisted reasoning effort when one has
 * been recorded, and where the model answer came from.
 *
 * Returned by `providerModelsService.resolveSessionModel` and used by the
 * `/models`, `/cost` and `/status` commands, the active-model route, and the
 * composer's model picker so every surface agrees on one answer.
 */
export type ProviderSessionModel = {
  provider: LLMProvider;
  sessionId: string | null;
  model: string;
  /** NULL means this session has not recorded an effort choice yet. */
  effort: string | null;
  source: ProviderSessionModelSource;
};

/**
 * Message/event variants emitted by provider adapters and normalized transports.
 *
 * Keep this union in sync with event kinds produced by provider session adapters.
 */
export type MessageKind =
  | 'text'
  | 'tool_use'
  | 'tool_result'
  | 'thinking'
  | 'stream_delta'
  | 'stream_end'
  | 'error'
  | 'complete'
  | 'status'
  | 'permission_request'
  | 'permission_resolved'
  | 'permission_cancelled'
  | 'session_created'
  | 'history_truncated'
  | 'task_notification'
  | 'task_status';

/**
 * Event kinds added by the chat gateway layer on top of provider message kinds.
 *
 * These are app-level realtime events (subscription acks, sidebar deltas,
 * project loading progress, protocol failures, scheduled-message changes) that
 * are not produced by any provider adapter. Together with `MessageKind` they
 * form the complete set of `kind` values a websocket client can receive, so
 * the frontend only ever needs one kind-based switch.
 */
export type GatewayEventKind =
  | 'chat_subscribed'
  | 'session_upserted'
  | 'loading_progress'
  | 'protocol_error'
  | 'side_question'
  | 'scheduled_messages_changed';

/**
 * Complete set of `kind` values emitted to websocket clients.
 *
 * Every server-to-client websocket frame carries a `kind` from this union.
 * Provider runtimes emit `MessageKind` values; gateway services emit
 * `GatewayEventKind` values.
 */
export type ServerEventKind = MessageKind | GatewayEventKind;

// ---------------------------
//----------------- SIDE QUESTION TYPES ------------
/**
 * Status of a side question being answered on the side in parallel.
 */
export type SideQuestionStatus = 'running' | 'done' | 'error';

/**
 * A question asked while a session runs, with its answer accumulated as it streams.
 *
 * Side questions run independently on the provider's runtime and are never
 * part of the main conversation history. The client can inspect their state
 * in real time and dismiss them if needed.
 */
export type SideQuestion = {
  id: string;
  sessionId: string;        // app session id
  question: string;
  answer: string;           // '' until text arrives; partial while running
  status: SideQuestionStatus;
  error: string | null;
  model: string | null;
  createdAt: string;        // ISO
  finishedAt: string | null;
};

/**
 * Real-time event for side question state changes, broadcast to all chat clients.
 *
 * `started` and `done` include the whole row; `delta` carries incremental text;
 * `error` marks failure and may carry the existing row on a duplicate id or null
 * on other refusals. `dismissed` is sent when a side question is dismissed,
 * running or not, so every tab drops the id instead of leaving it pending
 * until a full reload. Every event is broadcast to every connected chat client
 * so side-by-side tabs stay in sync.
 */
export type SideQuestionEvent = {
  kind: 'side_question';
  sessionId: string;            // app session id
  sideQuestionId: string;
  phase: 'started' | 'delta' | 'done' | 'error' | 'dismissed';
  text?: string;                // delta only: the next piece of the answer
  error?: string;               // error only
  code?: string;                // error only, when the server has a typed refusal
  sideQuestion?: SideQuestion;  // started, done, and error when a row exists: the whole row
  timestamp: string;            // ISO, when the server sent it
};

/**
 * Request payload for asking a side question on the provider runtime.
 *
 * `appSessionId` is the user-facing session being asked about; `providerSessionId`
 * is the provider's own native session id needed for context (or null). `projectPath`
 * is the working directory for read-only tools. `model` is what the client asked for.
 */
export type SideQuestionRequest = {
  appSessionId: string;
  providerSessionId: string | null;
  projectPath: string | null;
  question: string;
  model: string | null;     // what the client asked for
  signal: AbortSignal;
};

/**
 * Output callback for receiving streamed text of a side question answer.
 *
 * Implementations call `delta(text)` each time a piece of the answer arrives.
 */
export type SideQuestionSink = { delta(text: string): void };

/**
 * Result of asking a side question on the provider runtime.
 *
 * `status: 'done'` carries the complete final answer; `status: 'error'` carries
 * what text was delivered before failure plus the error message.
 */
export type SideQuestionOutcome =
  | { status: 'done'; answer: string }
  | { status: 'error'; error: string; answer: string };

/**
 * Side-question capability of a provider runtime.
 *
 * The service layer calls this method on the runtime to ask a question on the
 * side while a session is active, using whatever path the provider's own
 * runtime implements. It never rejects: all failures are returned as error
 * outcomes.
 */
export type SideQuestionRuntime = {
  askSideQuestion(provider: LLMProvider, request: SideQuestionRequest, sink: SideQuestionSink): Promise<SideQuestionOutcome>;
};

/**
 * The one place a side question's mutable state lives.
 *
 * It holds `SideQuestion` objects directly, so the service, the history
 * route and the websocket handler all read and write the same object and no
 * row-to-wire mapping is needed. Side questions are deliberately in memory
 * only: a CloudCLI restart is a clean slate, and `createdAt`/`finishedAt` are
 * ISO strings, not database timestamps. Used by
 * `server/modules/providers/services/side-questions.store.ts` (the only
 * implementation) and `side-questions.service.ts` (the only consumer).
 */
export type InMemorySideQuestionsStore = {
  /** Inserts a fresh question as `running` and returns it. */
  create(input: {
    id: string;
    sessionId: string;
    question: string;
    model: string | null;
  }): SideQuestion;
  /** The whole question, whatever its status, or null once deleted. */
  getById(id: string): SideQuestion | null;
  /** Appends streamed text to the answer; a no-op once deleted. */
  appendAnswer(id: string, text: string): void;
  /** Settles a running question; a no-op once deleted. */
  finish(id: string, outcome: SideQuestionOutcome): void;
  /** The session's questions, oldest first. */
  listForSession(sessionId: string): SideQuestion[];
  /** Deletes one question of one session. Reports whether anything went. */
  delete(sessionId: string, id: string): boolean;
};

/** The owning project as it appears inside a `session_upserted` delta. */
export type SessionUpsertedProject = {
  projectId: string;
  path: string;
  fullPath: string;
  displayName: string;
  isStarred: boolean;
};

/**
 * The `session_upserted` sidebar delta, built only by
 * `modules/websocket/services/session-upsert-broadcast.service.ts`.
 *
 * Typed rather than assembled as an untyped object literal because the payload
 * used to be built in two places and silently drifted apart: one copy set
 * `providerSessionId` and the other did not, and nothing could detect it.
 *
 * `providerSessionId` is how a client recognises that a row it is currently
 * showing has been merged into its canonical app-session row, so it is always
 * present — `null` only while the provider has not reported an id yet.
 */
export type SessionUpsertedEvent = {
  kind: 'session_upserted';
  sessionId: string;
  providerSessionId: string | null;
  provider: LLMProvider;
  session: {
    id: string;
    summary: string;
    messageCount: number;
    lastActivity: string;
    /** Present only when the resident projection reader is registered. */
    resident?: ResidentSessionInfo | null;
    /** App-facing parent id; null for a session without a recorded fork source. */
    forkedFromSessionId?: string | null;
    /** Active ancestors outside the current page, for the Projects tree only. */
    forkAncestors?: SessionForkAncestor[];
  };
  project: SessionUpsertedProject | null;
  timestamp: string;
};

/**
 * Removal delta for a session that must leave every foreground list without
 * being archived: a resident task hidden by its own `visible` switch. Carried on
 * the existing authenticated chat sockets next to `session_upserted`, so the
 * sidebar and its counts drop the row immediately. The session stays reachable
 * by id and stays protected.
 */
export type SessionRemovedEvent = {
  kind: 'session_removed';
  sessionId: string;
  /** Owning project id when known, so the loaded page drops its counts without a full refresh. */
  projectId?: string;
  timestamp: string;
};

/**
 * Minimal ancestor context for the Projects sidebar, shared by the database,
 * projects and WebSocket modules. IDs are canonical app IDs. Only active
 * ancestors in the same project and provider are included. These rows do not
 * belong to the paginated session slice and must not advance its offset.
 */
export type SessionForkAncestor = {
  id: string;
  provider: LLMProvider;
  summary: string;
  lastActivity: string;
  forkedFromSessionId: string | null;
};

//----------------- SESSION PINS ------------

/**
 * A visible pinned session joined to its owning project by the Database module.
 * Providers converts it to a sidebar summary without reading transcripts or
 * depending on project pagination. IDs are stable app IDs. The database returns
 * these records in newest-pin-first order, independently of session activity.
 * Nullable project fields support sessions whose project was removed.
 */
export type SessionPinRecord = {
  session_id: string;
  /** Canonical app parent id, used with bounded active ancestry in pin summaries. */
  forked_from_session_id: string | null;
  provider: LLMProvider;
  project_id: string | null;
  project_path: string | null;
  custom_project_name: string | null;
  custom_name: string | null;
  last_activity: string | null;
};

// ---------------------------

/**
 * One earlier part of a conversation whose context was cleared, shared by the
 * database module (which records it) and the providers module (which reads it
 * back as history). `providerSessionId` and `jsonlPath` address the provider
 * transcript the session ran on before the clear; `jsonlPath` is null when the
 * provider keeps no per-session file. `clearedAt` is an ISO timestamp and is
 * where the "context cleared" marker sits in the stitched history. Segments
 * are read-only: nothing resumes, edits or forks from them.
 */
export type ClearedContextSegment = {
  providerSessionId: string;
  jsonlPath: string | null;
  clearedAt: string;
};

/**
 * Provider-neutral message envelope used in REST responses and realtime channels.
 *
 * Every provider-specific message must be converted into this shape before being
 * emitted outside provider-specific modules.
 */
/**
 * A compaction, as the transcript records it.
 *
 * `running` is the status the CLI sends when it starts compacting, `done` the
 * boundary it sends when it has, `failed` a compaction that did not finish.
 * The token counts and duration only come with a boundary.
 */
export type CompactionInfo = {
  phase: 'running' | 'done' | 'failed';
  /** Whether the user asked for it or the context window did. */
  trigger?: 'manual' | 'auto';
  /** Tokens the conversation held before and after, when the boundary reports them. */
  preTokens?: number;
  postTokens?: number;
  durationMs?: number;
  error?: string | null;
};

export type NormalizedMessage = {
  id: string;
  /**
   * The provider's own identifier for the transcript row this message came
   * from, when the provider has stable per-row identity (today: Claude's
   * `uuid`). It is what "edit this message" and "fork from here" address, so it
   * has to survive a reload — never a value this app synthesized.
   */
  transcriptAnchorId?: string;
  sessionId: string;
  timestamp: string;
  provider: LLMProvider;
  kind: MessageKind;
  /**
   * Monotonic per-run sequence number assigned by the chat run registry when a
   * live event is forwarded to the websocket. History messages loaded over
   * REST do not carry it. Clients use it with `chat.subscribe` to replay only
   * the live events they missed across websocket reconnects.
   */
  seq?: number;
  role?: 'user' | 'assistant';
  content?: string;
  /**
   * The model that produced this assistant message, as the provider reported
   * it on the transcript row (today: Claude's `message.model`, e.g.
   * `claude-opus-5`). Absent on user turns — no provider records which model a
   * request went out with — and absent when the provider named a placeholder
   * such as `<synthetic>`, so a locally-fabricated notice is never labelled
   * with a model it did not run on.
   */
  model?: string;
  /**
   * Optional display-oriented metadata used by providers that need to expose
   * richer transcript artifacts without introducing a brand-new message kind.
   *
   * Current Claude usage:
   * - local slash commands expose parsed command fields
   * - compact summaries are flagged so the UI can treat them differently later
   */
  displayText?: string;
  commandName?: string;
  commandMessage?: string;
  commandArgs?: string;
  isLocalCommand?: boolean;
  isLocalCommandStdout?: boolean;
  isCompactSummary?: boolean;
  /** Set on the row that stands in for a compaction, so the UI can draw it as one. */
  compact?: CompactionInfo;
  /**
   * Set on the row marking where the session's context was cleared: the model
   * remembers nothing above it. Synthesized by the sessions service between
   * two parts of a conversation, never read from a provider transcript.
   */
  contextCleared?: boolean;
  images?: unknown;
  /** Non-image files attached to a user turn after provider history normalization. */
  files?: unknown;
  toolName?: string;
  toolInput?: unknown;
  toolId?: string;
  toolResult?: {
    content?: string;
    isError?: boolean;
    toolUseResult?: unknown;
  };
  isError?: boolean;
  text?: string;
  tokens?: number;
  canInterrupt?: boolean;
  requestId?: string;
  input?: unknown;
  context?: unknown;
  reason?: string;
  newSessionId?: string;
  status?: string;
  summary?: string;
  tokenBudget?: unknown;
  /**
   * Timeline of everything a subagent did, attached to the `tool_use` that
   * spawned it. Present for Claude `Agent`/`Task` calls and Codex
   * `spawn_agent` calls; absent for every other tool.
   */
  subagentTools?: SubagentActivity[];
  /** Identity and lifecycle of the subagent this `tool_use` spawned. */
  subagent?: SubagentInfo;
  /** The workflow run this `tool_use` launched, read from its journal on disk. */
  workflow?: WorkflowInfo;
  /** Stored memory the reply drew on, when the provider reports it. */
  memoryCitations?: MemoryCitation[];
  toolUseResult?: unknown;
  sequence?: number;
  rowid?: number;
  /**
   * `task_status` fields: one lifecycle event of a background task the live
   * run is tracking. `taskId` is the provider's task handle; `toolUseId` names
   * the call that launched it and is absent on `updated`, which the SDK keys by
   * task id alone. `status` and `summary` above carry the event's own.
   */
  event?: 'started' | 'progress' | 'updated' | 'notification';
  taskId?: string;
  toolUseId?: string;
  taskType?: string;
  workflowName?: string;
  description?: string;
  usage?: TaskUsage;
  outputFile?: string;
  /** A workflow's `progress` only: where each agent the run spawned stands. */
  agents?: WorkflowAgentProgress[];
  /**
   * Set on the terminal `complete` when the turn ended for an explicit Worker handoff rather
   * than a success or a user Stop. `success`/`aborted` keep their existing meaning; resident
   * settlement uses this flag to keep the episode open until the Worker's next turn.
   */
  workerHandoff?: boolean;
  [key: string]: unknown;
};

/**
 * What a background task has spent so far, as the CLI reports it on
 * `task_progress` and `task_notification`.
 */
export type TaskUsage = {
  totalTokens: number;
  toolUses: number;
  durationMs: number;
};

/**
 * One background task a live session still has outstanding — a spawned
 * agent, a workflow run or a backgrounded command — as the runtime tracks it
 * from the stream's `task_started` until the event that settles it.
 *
 * `taskId` is the handle a stop request names; `toolUseId` is the call that
 * launched it, which is how the client pairs the task with its card.
 * `startedAt` is the server clock at `task_started`, so a session whose turn
 * has ended can still report how long its work has been going.
 */
export type BackgroundTaskSummary = {
  taskId: string;
  toolUseId: string;
  taskType: string;
  description: string;
  workflowName?: string;
  startedAt: number;
  /**
   * The task was launched by a subagent or workflow agent, not by the
   * session's own turn: its `toolUseId` names a call in that agent's
   * transcript, so no card in this session's transcript matches it. Listed so
   * it can still be stopped; not counted as the session's own work.
   */
  nested?: boolean;
};

/**
 * Where one agent of a running workflow stands, as the SDK reports it on the
 * run's `task_progress` events.
 *
 * An entry the script has queued but not yet started has no `agentId` and is
 * identified by `index` alone; once the agent runs, `agentId` names the
 * transcript it writes. `lastToolName` and `lastToolSummary` are the agent's
 * own latest tool call — unlike the event's task-level `last_tool_name`, which
 * for a workflow is the current agent's label.
 */
export type WorkflowAgentProgress = {
  index: number;
  label?: string;
  /** The title of the script phase the agent runs under, when it has one. */
  phase?: string;
  agentId?: string;
  model?: string;
  state: 'queued' | 'running' | 'done' | 'failed';
  startedAt?: number;
  lastToolName?: string;
  lastToolSummary?: string;
  promptPreview?: string;
  tokens?: number;
  toolCalls?: number;
  durationMs?: number;
  resultPreview?: string;
};

/**
 * One workflow agent's recorded timeline, read from its transcript on demand
 * when the card is opened — the SDK never streams an agent's own rows to the
 * parent session, so this is the only way to see what it did.
 *
 * `activityCount` is the full length of the timeline; `activity` is capped
 * for transport like a subagent's `subagentTools`.
 */
export type WorkflowAgentActivity = {
  agent: {
    id: string;
    label?: string;
    model?: string;
    status: 'running' | 'completed' | 'failed' | 'stopped';
  };
  activity: SubagentActivity[];
  activityCount: number;
};

/**
 * One agent a workflow run spawned, as its journal records it.
 *
 * `label` and `phase` are whatever the script passed when it spawned the
 * agent; older scripts passed neither. An agent with a `started` record and no
 * `result` or `failed` one is still running as far as the journal knows.
 */
export type WorkflowAgentInfo = {
  id: string;
  label?: string;
  phase?: string;
  /** `stopped` is an agent the journal never settled although the run itself has — abandoned by a stop or a resume that re-ran the step. */
  status: 'running' | 'completed' | 'failed' | 'stopped';
};

/**
 * A `Workflow` tool call's run, attached to the `tool_use` that launched it.
 *
 * `status` follows the same rule as a background agent's: the task
 * notification's word when one exists, else `running` only while the process
 * that launched it is still up, else `stopped`. The agent list and counts come
 * from `<transcriptDir>/journal.jsonl`; both are empty when the run left no
 * journal behind (a fork copies only the parent's transcript).
 */
export type WorkflowInfo = {
  runId: string;
  name: string;
  description?: string;
  status: 'running' | 'completed' | 'failed' | 'stopped';
  agents: WorkflowAgentInfo[];
  agentCounts: { total: number; completed: number; failed: number; running: number; stopped: number };
  scriptPath?: string;
};

/**
 * One stored memory an assistant reply drew on.
 *
 * Codex appends these to a reply that used its memory files, naming the file
 * and line range it read plus a short note on what it took from there. The
 * transcript shows them as a footnote so a memory-derived claim is traceable
 * rather than arriving as an unattributed assertion.
 */
export type MemoryCitation = {
  /** File and line range that was read, e.g. `MEMORY.md:137-142`. */
  source: string;
  /** What the reply took from that range, when the provider states it. */
  note?: string;
};

/**
 * One entry in a subagent's recorded timeline.
 *
 * Providers store a subagent's work in a separate transcript (Claude:
 * `<session>/subagents/agent-<id>.jsonl`; Codex: a sibling rollout keyed by
 * `agent_thread_id`). Both are flattened into this shape so the transcript can
 * replay a subagent's run with the same renderers the main thread uses.
 *
 * `kind` decides which fields matter: `tool` uses the tool fields, `text` and
 * `thinking` use `content`. Consumers must not assume tool fields exist on the
 * text kinds.
 */
export type SubagentActivity = {
  kind: 'tool' | 'text' | 'thinking';
  timestamp?: string;
  /** Tool-call identity; only set when `kind` is `tool`. */
  toolId?: string;
  toolName?: string;
  toolInput?: unknown;
  toolResult?: { content?: string; isError?: boolean } | null;
  /** Message body; only set when `kind` is `text` or `thinking`. */
  content?: string;
};

/**
 * Identity and lifecycle of one spawned subagent, normalized across providers.
 *
 * `status` is `running` until the call that spawned the agent resolves. After
 * that it is whatever the provider reported — Claude's task notification
 * carries one — and `completed` when the provider reported nothing. A failed
 * tool call *inside* the agent is not a failed agent, so it is never inferred
 * from the transcript. A background agent whose session process ended before
 * it reported is `stopped`: no outcome exists and none is coming.
 */
export type SubagentInfo = {
  /** Provider-native agent id — Claude `agentId`, Codex `agent_thread_id`. */
  id: string;
  /** Human-facing label: Claude's agent type, or Codex's assigned nickname. */
  name?: string;
  /** Agent type/preset when the provider records one (Claude `agentType`). */
  type?: string;
  /** One-line task summary shown in the collapsed header. */
  description?: string;
  status: 'running' | 'completed' | 'failed' | 'stopped';
  /** Model the subagent ran on, when the provider records it. */
  model?: string;
  /**
   * How many activities the agent actually recorded. It exceeds
   * `subagentTools.length` when a long run was truncated for transport, which
   * lets the UI say so instead of silently showing a partial timeline.
   */
  activityCount?: number;
};

/**
 * Output gateway shared by WebSocket and SSE provider runs.
 *
 * Runtime adapters only depend on this structural surface, which keeps them
 * independent from the transport that ultimately delivers normalized events.
 */
export type ProviderRuntimeWriter = {
  send(data: unknown): void;
  setSessionId?(sessionId: string): void;
  userId?: string | number | null;
  isWebSocketWriter?: boolean;
  /** Gateway supplies a fresh run writer for a native, automatically started turn. */
  nextTurn?(): ProviderRuntimeWriter;
};

//----------------- CODEX APP SERVER CONTROL ------------
/** Selected Codex transport. A live thread retains its transport until it is idle. */
export type CodexRuntimeMode = 'app-server' | 'sdk';

/** Native collaboration mode, independent of sandbox and approval permissions. */
export type CodexCollaborationMode = 'default' | 'plan';

/** Persisted native goal returned by app-server; never infer its status from assistant text. */
export type CodexGoal = {
  threadId: string;
  objective: string;
  status: 'active' | 'paused' | 'blocked' | 'usageLimited' | 'budgetLimited' | 'complete';
  tokenBudget: number | null;
  tokensUsed: number;
  timeUsedSeconds: number;
};

/** One native request_user_input prompt, retained until app-server resolves its RPC. */
export type CodexUserInputRequest = {
  requestId: string;
  turnId: string;
  isBlocking: boolean;
  questions: Array<{
    id: string;
    header: string;
    question: string;
    isOther: boolean;
    isSecret: boolean;
    options: Array<{ label: string; description: string }> | null;
  }>;
};

/**
 * Stable, non-sensitive reason a native composer prediction produced no text.
 *
 * The adapter never guarantees a suggestion: the signed-in credential may be
 * unusable (`ineligible`), the signed-in account may not receive the remote
 * configuration (`config_unavailable`), the installed CLI may lack the fork
 * semantics the adapter needs (`unsupported`), the account/model may be excluded
 * by the remote configuration (`ineligible`), the result may be empty
 * (`empty`), malformed or failed (`failed`), rejected by app-server
 * (`rejected`), lost to a transport error (`request_failed`), or late
 * (`timeout`). It exists only so the composer can explain the absence in the
 * user's language — it is never rendered as raw provider text.
 */
export type CodexComposerPredictionReason =
  | 'empty'
  | 'failed'
  | 'rejected'
  | 'request_failed'
  | 'timeout'
  | 'unsupported'
  | 'worker_mcp'
  | 'ineligible'
  | 'config_unavailable';

/**
 * Validated remote composer-prediction configuration.
 *
 * Mirrors the fields the desktop client requires before it will fork a thread:
 * an enable switch, an optional model exclusion list, sampling rates, the prompt
 * and its version, and an optional reasoning effort. The prompt is remote data
 * owned by the service; this app neither authors nor substitutes one.
 */
export type CodexPredictionConfiguration = {
  isEnabled: boolean;
  unsupportedModels: string[];
  sampleRate: number;
  liveSampleRate?: number;
  prompt: string;
  promptVersion: string;
  predictionReasoningEffort: string | null;
};

/**
 * Result of loading that configuration for the current credential.
 *
 * `ready` never implies the account is eligible beyond the remote switch; every
 * other status is a stable, non-sensitive classification the runtime publishes.
 */
export type CodexPredictionConfigResult =
  | { status: 'ready'; config: CodexPredictionConfiguration }
  | { status: 'unavailable'; reason: Extract<CodexComposerPredictionReason, 'ineligible' | 'config_unavailable'> };

/**
 * Next-message suggestion produced by Codex's composer prediction.
 *
 * The adapter forks the parent thread into an ephemeral prediction thread and
 * runs one ordinary model turn there with the remotely configured prompt; the
 * parent conversation never receives that turn. Only `ready` carries
 * displayable text. `pending` means the prediction is outstanding and is
 * published before any fork or turn acknowledgement. `unavailable` covers every
 * refusal or failure and names the class in `reason`. A prediction problem is
 * diagnostic only: it never becomes `CodexSessionState.error`, never changes the
 * chat phase, and never surfaces a run-failure notification.
 */
export type CodexComposerPrediction = {
  /** Parent turn whose successful completion produced this prediction. */
  sourceTurnId: string;
  status: 'pending' | 'ready' | 'unavailable';
  /** Suggested next user message; present only when `status` is `ready`. */
  text?: string;
  /** Why no suggestion is available; present only when `status` is `unavailable`. */
  reason?: CodexComposerPredictionReason;
  /** Low-priority diagnostic detail; never a chat error and never shown raw. */
  error?: string;
};

/**
 * One session's Codex inference route. The provider is a Codex config id, not
 * an application provider. Persisted selections apply to the next turn;
 * active selections describe the thread that is currently loaded. A null
 * selected model requires an explicit choice before any new prompt can run.
 */
export type CodexModelSelection = { modelProvider: string; model: string | null };

/**
 * Inference route a fork must adopt, unlike the nullable `CodexModelSelection`
 * a session persists. `model` is non-empty because a fork that asks for a
 * provider must also name the model it should run; callers that only want to
 * branch the transcript omit the whole target instead.
 */
export type CodexForkModelSelection = { modelProvider: string; model: string };

/**
 * Authentication a custom-gateway Codex model provider uses.
 *
 * `none` sends no key, `environmentVariable` names the variable the app-server
 * host reads, and `externallyConfigured` means the credential lives outside the
 * gateway form: configuration edits must preserve it, and `envKey`, when known,
 * is only a display hint. The secret value itself is never part of this
 * contract, so it can cross the WS/routes boundary safely.
 */
export type CodexGatewayAuth =
  | { mode: 'none' }
  | { mode: 'environmentVariable'; envKey: string }
  | { mode: 'externallyConfigured'; envKey?: string | null };

/**
 * Safe settings of one Codex model provider, mirroring app-server's
 * `ProviderSettings`. Only non-secret configuration is represented: endpoint
 * credentials appear as environment-variable names or app-server-host file
 * paths, never as values. Provider name and endpoint stay on the summary, so a
 * variant here only says which kind of service this is and what it needs.
 */
export type CodexModelProviderSettings =
  | { type: 'openai' }
  | { type: 'customGateway'; auth: CodexGatewayAuth }
  | { type: 'bedrock'; region?: string | null; profile?: string | null }
  | { type: 'gcp'; location?: string | null; projectId?: string | null; credentialFile?: string | null };

/**
 * One credential-free entry of the Codex model-provider directory.
 *
 * `id` is the Codex config id (also used by `CodexModelSelection` and thread
 * routes), `baseUrl` is null when the endpoint is absent or unsafe to display,
 * and `canEdit` reflects the active user layer rather than this app's
 * permissions.
 */
export type CodexModelProviderSummary = {
  id: string;
  name: string;
  baseUrl: string | null;
  canEdit: boolean;
  settings: CodexModelProviderSettings;
};

/**
 * Safe model-provider directory returned by the Codex model-provider routes and
 * read by the settings card.
 *
 * `defaultProvider` is app-server's default provider id, `canChangeDefault` is
 * forwarded from app-server, and `hasCustomProviders` is derived from the listed
 * settings (any non-built-in provider) because app-server's list response does
 * not carry it. The directory never contains endpoint credentials.
 */
export type CodexModelProviders = {
  defaultProvider: string;
  hasCustomProviders: boolean;
  canChangeDefault: boolean;
  providers: CodexModelProviderSummary[];
};

/**
 * Provider edit accepted by app-server's model-provider write request.
 *
 * Omitted fields preserve their stored value; an explicit `null` clears a
 * nullable field. `providerId` differs per variant: a custom gateway omits it
 * or sends `null` to allocate a new id, while bedrock and gcp must name one of
 * their built-in ids. Codex's built-in `openai` provider has no patch variant,
 * so it cannot be written through this contract.
 */
export type CodexModelProviderPatch =
  | {
      type: 'customGateway';
      providerId?: string | null;
      name?: string;
      baseUrl?: string | null;
      envKey?: string | null;
    }
  | {
      type: 'bedrock';
      providerId: 'amazon-bedrock' | 'amazon-bedrock-runtime';
      region?: string | null;
      profile?: string | null;
    }
  | {
      type: 'gcp';
      providerId: 'gcp';
      location?: string | null;
      projectId?: string | null;
      credentialFile?: string | null;
    };

/**
 * Complete model catalog of one Codex model provider, aggregated by the backend
 * across app-server pages.
 *
 * `models` is the ordered id list a model picker submits, while `items` keeps the
 * metadata those same rows render — label, description, reasoning-effort choices,
 * and the provider's own default/hidden marks. `hidden` rows stay in the catalog
 * so a saved selection can still be displayed and explained. This is the public
 * catalog; cache expiry stays inside the provider service.
 */
export type CodexModelCatalog = {
  modelProvider: string;
  models: string[];
  items: Array<ProviderModelOption & { isDefault: boolean; hidden: boolean }>;
};

/**
 * Plan the user approved in the composer, handed to the turn that executes it.
 *
 * `markdown` is the plan text exactly as presented for approval; the runtime
 * must not rewrite it. `modelSelection` copies the source thread's actual native
 * route to its new target, so it names the provider and model that are really
 * running — never a pending selection that has not been applied yet.
 */
export type CodexApprovedPlan = {
  markdown: string;
  modelSelection?: CodexForkModelSelection;
};

/** Authoritative control snapshot sent to every subscriber, including between goal turns. */
export type CodexSessionState = {
  /** Resolved launcher and CLI identity; reading this never starts a process. */
  diagnostics?: {
    running: boolean;
    /** PID of the managed Codex launcher process; null until started or after exit. */
    pid: number | null;
    /** Server-recorded launcher spawn time in Unix milliseconds; null when no process is running. */
    startedAt: number | null;
    pendingRequests: number;
    launcherPath: string | null;
    cliVersion: string | null;
  };
  runtime: CodexRuntimeMode;
  mode: CodexCollaborationMode;
  /**
   * Whether the last successful thread setup installed the Worker MCP config.
   *
   * Only an app-server thread whose native start/resume accepted the temporary
   * `mcp_servers.cloudcli_workers` override reports true. A missing/disabled
   * plugin, a failed registration, or another provider leaves it false/absent,
   * so the chat gateway never offers Worker-specific busy queueing to sessions
   * that have no Worker tools.
   */
  workerEnabled?: boolean;
  /**
   * Whether the loaded app-server thread accepted the temporary
   * `cloudcli_scheduler` MCP config that exposes `stage_log`.
   */
  stageLogEnabled?: boolean;
  /** Explicit selection for this session's next turn, including already queued input. */
  modelSelection?: CodexModelSelection;
  /** Actual loaded thread configuration; absent until start/resume succeeds. */
  activeModelSelection?: CodexModelSelection;
  queueHeld?: boolean;
  turnId: string | null;
  phase: 'idle' | 'starting' | 'running' | 'stopping' | 'stopFailed' | 'failed';
  goal: CodexGoal | null;
  questions: CodexUserInputRequest[];
  /** Native next-message suggestion; absent when none was requested for this turn. */
  prediction?: CodexComposerPrediction;
  /**
   * Whether this session's installed CLI can run the prediction fork protocol.
   * False for older/unknown builds, whose UI must not offer suggestions at all.
   */
  predictionSupported?: boolean;
  /**
   * Whether this session's installed app-server CLI actually implements the
   * experimental approved-plan handoff (`thread/prepareApprovedPlan`), which only
   * exists from 0.169.1 on. False for the SDK runtime, unknown builds and older
   * CLIs, so the composer must require both this snapshot flag and the adapter's
   * `nativeControls.planHandoff` before offering the handoff.
   */
  planHandoffSupported?: boolean;
  error?: string;
};

/** Validated user control action; provider-native thread ids are resolved on the server. */
export type CodexControlAction =
  | { action: 'state' }
  | { action: 'stop-app-server' }
  | { action: 'compact' }
  | { action: 'mode'; mode: CodexCollaborationMode }
  | { action: 'runtime'; runtime: CodexRuntimeMode }
  | { action: 'model-provider'; modelProvider: string; model: string | null }
  | { action: 'goal'; operation: 'get' | 'set' | 'pause' | 'resume' | 'clear'; objective?: string; tokenBudget?: number }
  | { action: 'steer'; expectedTurnId: string; requestId: string; content: string; attachments: unknown[]; inputSource?: 'voice' }
  | { action: 'answer'; requestId: string; answers: Record<string, { answers: string[] }> };

/** Application session settings, stored separately from the native goal's source of truth. */
export type SessionRuntimeSettings = {
  runtime: CodexRuntimeMode;
  mode: CodexCollaborationMode;
  queueHeld: boolean;
  /** Optional per-session override; absence preserves Codex's configured default. */
  modelSelection?: CodexModelSelection;
};

//----------------- SESSION FORK CONTRACT ------------

/** One provider-native fork's outcome: the new session id and the transcript it wrote. */
export type ProviderForkResult = { providerSessionId: string; jsonlPath: string };

/**
 * Typed input shared by `IProviderFork#forkSession` and its adapters.
 *
 * `codexModelSelection` is a Codex app-server-only target. Omitted, the fork
 * keeps whatever the source thread runs with, so every other provider and
 * every plain fork ignores it.
 */
export type ProviderForkInput = {
  providerSessionId: string;
  jsonlPath: string;
  /** The session's working directory — how providers scope a session lookup. */
  projectPath: string;
  upToAnchorId?: string;
  title?: string;
  codexModelSelection?: CodexForkModelSelection;
};

/**
 * Validated body/options for POST /api/providers/sessions/:sessionId/fork.
 *
 * A request without `codexModelSelection` is the historical fork and behaves
 * exactly as before; the target is only accepted for Codex app-server
 * sources and only when its model is non-empty.
 */
export type SessionForkOptions = {
  upToAnchorId?: string;
  title?: string;
  codexModelSelection?: CodexForkModelSelection;
};

/** Bidirectional app-server frame after JSON parsing. RPC ids are strings or numbers. */
export type CodexRpcFrame = {
  id?: string | number;
  method?: string;
  params?: AnyRecord;
  result?: unknown;
  error?: { code?: number; message: string; data?: unknown };
};

/** Injectable transport contract used by the native runtime and scripted protocol tests. */
export type CodexRpcClient = {
  readonly status?: NonNullable<CodexSessionState['diagnostics']>;
  /** Provider-scoped transports report the process that owns this native thread. */
  statusForThread?(threadId: string | null): NonNullable<CodexSessionState['diagnostics']>;
  /**
   * Identity of the current physical app-server connection generation. Exit
   * listeners can identify that process; Worker ownership uses a separate
   * runtime identity and survives idle proxy exits.
   */
  readonly instanceId?: string | null;
  /** Physical connection owning a native thread; null means it has exited or is unknown. */
  instanceIdForThread?(threadId: string): string | null;
  /** Reserves or returns the instance id before the lazy child is spawned. */
  ensureInstanceId?(): string;
  request<T = AnyRecord>(method: string, params?: unknown): Promise<T>;
  onNotification(listener: (frame: CodexRpcFrame) => void): () => void;
  onRequest(listener: (frame: CodexRpcFrame) => Promise<unknown>): () => void;
  /** A scoped exit affects only the supplied native threads; omission means the whole client exited. */
  onExit(listener: (error: Error, appServerInstanceId?: string, threadIds?: ReadonlySet<string>) => void): () => void;
};
// ---------------------------

//----------------- CODEX ACCOUNT RATE LIMITS ------------
/**
 * One Codex account quota window, normalized from the app-server's
 * `account/rateLimits` buckets. `remainingPercent` is already inverted from
 * `usedPercent` and clamped to 0..100 with at most two decimals. `resetsAt` is
 * the protocol's Unix-seconds reset instant, or null when Codex omitted it.
 */
export type CodexRateLimitWindow = {
  remainingPercent: number;
  resetsAt: number | null;
};

/**
 * Cached Codex account quota as the providers routes and the settings card see
 * it. Windows are identified by duration, not by the protocol's
 * primary/secondary names, and either may be null: a missing weekly window is
 * shown as unavailable, a missing five-hour window is hidden. `updatedAt` is
 * the server clock in Unix milliseconds. `stale` means the app-server exited or
 * a refresh failed, so the values may no longer be current; an expired window is
 * never restored to a full quota.
 */
export type CodexRateLimitSnapshot = {
  weekly: CodexRateLimitWindow | null;
  fiveHour: CodexRateLimitWindow | null;
  updatedAt: number;
  stale: boolean;
};

/**
 * Cached Codex account quota payload returned by the providers routes and
 * broadcast as `codex_rate_limits_updated`. `enabled` mirrors the deployment
 * flag; `snapshot` is null until the account has reported quota, and after an
 * account change clears it. Contains no credentials.
 */
export type CodexRateLimitsState = {
  enabled: boolean;
  snapshot: CodexRateLimitSnapshot | null;
};
// ---------------------------

export type ProviderPermissionDecision = {
  allow: boolean;
  /** Explicit native approval scope; absent for providers using a boolean decision. */
  nativeDecision?: 'accept' | 'acceptForSession' | 'decline' | 'cancel';
  updatedInput?: unknown;
  message?: string;
  rememberEntry?: unknown;
};

export type ProviderRuntimePermissionGateway = {
  resolve(requestId: string, decision: ProviderPermissionDecision): void;
  listPending(sessionId: string): unknown[];
};

/**
 * Provider-scoped application capabilities supplied to a runtime for one run.
 *
 * Keeping these lookups outside concrete SDK/CLI adapters prevents the
 * adapters from importing services that resolve back through providerRegistry.
 */
export type ProviderRuntimeContext = {
  resolveProviderSessionId(sessionId: string | null | undefined): string | null;
  resolveResumeModel(
    sessionId: string | undefined,
    requestedModel?: string | null,
  ): Promise<string | undefined>;
  getProviderModels(): Promise<ProviderModelsDefinition>;
  normalizeMessage(raw: unknown, sessionId: string | null): NormalizedMessage[];
  isProviderInstalled(): Promise<boolean>;
  /**
   * Builds the SDK query for a run. Production leaves this unset and the
   * runtime uses the SDK's own; tests supply a scripted stream so the hold
   * and background-work paths can be driven without a CLI process.
   */
  // `interrupt()`'s return type is `unknown` rather than the SDK's own
  // `SDKControlInterruptResponse | undefined` (@anthropic-ai/claude-agent-sdk
  // 0.3.311): no caller here reads the resolved value, and widening it keeps
  // this structural type assignable from both the real `query()` (whose
  // return type is the SDK's own `Query`) and a test's scripted stand-in.
  createQuery?: (input: { prompt: AsyncIterable<unknown>; options: AnyRecord }) => AsyncIterable<unknown> & {
    interrupt(): Promise<unknown>;
    stopTask?(taskId: string): Promise<void>;
  };
};

export type ProviderRunFunction = (
  command: string,
  options: AnyRecord,
  writer: ProviderRuntimeWriter,
) => Promise<unknown>;

/**
 * Shared options used to fetch historical provider messages.
 *
 * Consumers should pass provider-specific lookup hints (`projectPath`) only
 * when the selected provider requires them.
 *
 * `providerSessionId` is the provider-native session id from the sessions
 * index (transcript file name / provider database key). Provider adapters
 * must use it — never the app-facing session id they were called with — when
 * matching transcript rows on disk, because app-created sessions use an
 * app-allocated id that the provider has never seen.
 *
 * `transcriptPath` reads that transcript file instead of the one the session
 * row points at. It is how an earlier part of a conversation — one its context
 * was cleared off — is read back, and must be paired with that part's own
 * `providerSessionId`. Only readers that parse a per-session file honour it.
 */
export type FetchHistoryOptions = {
  projectPath?: string;
  limit?: number | null;
  offset?: number;
  providerSessionId?: string;
  transcriptPath?: string;
};

/**
 * Standardized response payload returned from provider history readers.
 *
 * Use this as the contract for APIs that return paginated conversation history.
 */
export type FetchHistoryResult = {
  messages: NormalizedMessage[];
  total: number;
  hasMore: boolean;
  offset: number;
  limit: number | null;
  tokenUsage?: unknown;
};

// ---------------------------
//----------------- PROVIDER SKILL TYPES ------------
/**
 * Scope where a provider skill definition was discovered.
 *
 * Provider skill adapters should use this to describe the origin of each
 * skill markdown file without leaking provider-specific folder names into route
 * contracts. `repo` is used for Codex repository lookup locations, while
 * `project` is used for providers that treat workspace-local skills as project
 * scoped.
 */
export type ProviderSkillScope = 'user' | 'project' | 'plugin' | 'repo' | 'admin' | 'system';

/**
 * Shared input accepted by provider skill listing operations.
 *
 * Routes pass `workspacePath` when a caller wants project/repository skills for
 * a specific folder. Providers should fall back to the backend process cwd when
 * this option is omitted.
 */
export type ProviderSkillListOptions = {
  workspacePath?: string;
};

/**
 * One supporting file bundled with an uploaded provider skill.
 *
 * `relativePath` is resolved below the installed skill directory and must never
 * be absolute or contain traversal segments. Text files may use `utf8`; binary
 * scripts and assets should use `base64` so JSON transport does not corrupt
 * their bytes.
 */
export type ProviderSkillCreateFile = {
  relativePath: string;
  content: string;
  encoding: 'utf8' | 'base64';
};

/**
 * One skill markdown payload submitted for provider-managed installation.
 *
 * `content` is the raw markdown body that will be written to `SKILL.md`.
 * `directoryName` lets callers control the target folder name explicitly when
 * they want stable filesystem paths that differ from the markdown front matter
 * `name` field. `fileName` is optional upload metadata used only as a final
 * fallback when no directory name or front matter name is present. `files`
 * carries scripts, references, and other files from a complete skill folder.
 */
export type ProviderSkillCreateEntry = {
  content: string;
  directoryName?: string;
  fileName?: string;
  files?: ProviderSkillCreateFile[];
};

/**
 * Shared input accepted by provider skill creation operations.
 *
 * The service layer batches multiple skill definitions in one request. Each
 * entry can contain only markdown or a complete skill folder.
 */
export type ProviderSkillCreateInput = {
  entries: ProviderSkillCreateEntry[];
};

export type ProviderSkillRemoveInput = {
  directoryName: string;
};

/**
 * Input for toggling one discovered provider skill on or off.
 *
 * `sourcePath` must be the `SKILL.md` file path returned by the provider's own
 * skill listing, never an arbitrary file: adapters use it to update only the
 * enablement entry for that skill. `enabled` is a boolean because the Codex
 * config format rejects a missing or non-boolean value.
 */
export type ProviderSkillSetEnabledInput = {
  sourcePath: string;
  enabled: boolean;
};

/**
 * Result of persisting one provider skill enablement change.
 *
 * `sourcePath` echoes the normalized skill file path the adapter wrote, so the
 * caller can update exactly that row without refetching the whole list.
 */
export type ProviderSkillSetEnabledResult = {
  provider: LLMProvider;
  sourcePath: string;
  enabled: boolean;
};

/**
 * Normalized skill record returned by provider skill adapters.
 *
 * The `command` value is the exact invocation text the selected provider expects
 * for this skill. Claude plugin skills use a namespaced command such as
 * `/plugin-name:skill-name`, while Codex skills use the `$skill-name` form.
 * `sourcePath` points to the skill markdown file that produced the record so
 * callers can distinguish duplicate skill names across scopes. `enabled` is
 * present only for providers that persist per-skill enablement (Codex today):
 * the UI shows a switch only when it is a boolean, and an unconfigured skill
 * reports `true`.
 */
export type ProviderSkill = {
  provider: LLMProvider;
  name: string;
  description: string;
  command: string;
  scope: ProviderSkillScope;
  sourcePath: string;
  pluginName?: string;
  pluginId?: string;
  enabled?: boolean;
};

/**
 * Internal source descriptor consumed by shared provider skill discovery logic.
 *
 * Concrete provider adapters build these records from their native lookup rules.
 * The shared skills provider then scans `rootDir` for child skill markdown files
 * and uses `commandForSkill` or `commandPrefix` to produce the provider-specific
 * invocation command. Set `recursive` only when a provider stores skills under
 * arbitrary nested folders below the source root.
 */
export type ProviderSkillSource = {
  scope: ProviderSkillScope;
  rootDir: string;
  recursive?: boolean;
  commandPrefix?: '/' | '$';
  commandForSkill?: (skillName: string) => string;
  pluginName?: string;
  pluginId?: string;
};

// ---------------------------
//----------------- SHARED ERROR TYPES ------------
/**
 * Optional metadata used when constructing application-level errors.
 *
 * `statusCode` should reflect the HTTP response status, while `code` identifies
 * the stable machine-readable error category.
 */
export type AppErrorOptions = {
  code?: string;
  statusCode?: number;
  details?: unknown;
};

// ---------------------------
//----------------- MCP TYPES ------------
/**
 * Scope where an MCP server definition is stored and resolved.
 *
 * `user` is global for a user account, `local` is provider-local, and `project`
 * is tied to a specific project path.
 */
export type McpScope = 'user' | 'local' | 'project';

/**
 * Transport protocol used by an MCP server definition.
 */
export type McpTransport = 'stdio' | 'http' | 'sse';

/**
 * Normalized MCP server model exposed to frontend and route handlers.
 *
 * Provider adapters should map provider-native config to this structure before
 * returning results.
 */
export type ProviderMcpServer = {
  provider: LLMProvider;
  name: string;
  scope: McpScope;
  transport: McpTransport;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  url?: string;
  headers?: Record<string, string>;
  envVars?: string[];
  bearerTokenEnvVar?: string;
  envHttpHeaders?: Record<string, string>;
};

/**
 * Payload for create/update MCP server operations.
 *
 * Routes and services should accept this type, validate it, and then persist it
 * through provider-specific MCP repositories.
 */
export type UpsertProviderMcpServerInput = {
  name: string;
  scope?: McpScope;
  transport: McpTransport;
  workspacePath?: string;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  url?: string;
  headers?: Record<string, string>;
  envVars?: string[];
  bearerTokenEnvVar?: string;
  envHttpHeaders?: Record<string, string>;
};

// ---------------------------
//----------------- PROVIDER AUTH TYPES ------------
/**
 * Records that an API-key style credential is taking precedence over a
 * still-valid subscription login in `~/.claude/.credentials.json`.
 *
 * Claude Code always prefers `ANTHROPIC_AUTH_TOKEN` / `ANTHROPIC_API_KEY` over
 * the OAuth login written by `claude /login`, so when both exist every request
 * is billed to the key (pay-as-you-go) rather than the subscription — usually
 * without the user realising it. The Claude auth provider fills this in so the
 * settings UI can say which variable won and where it was found; the fix
 * differs per source (unset the variable and restart the server for
 * `process_env`, edit the `env` block of `~/.claude/settings.json` for
 * `settings_file`). It is never set when the login in the credentials file is
 * missing or expired, because then nothing is being bypassed.
 */
export type ProviderAuthSubscriptionOverride = {
  /** The environment variable Claude Code is using instead of the login. */
  variable: 'ANTHROPIC_API_KEY' | 'ANTHROPIC_AUTH_TOKEN';
  /** Where that variable was found: the server process env or the settings.json env block. */
  source: 'process_env' | 'settings_file';
  /** Email recorded in the credentials file for the bypassed login, when known. */
  subscriptionEmail: string | null;
};

/**
 * Authentication status result returned by provider health checks.
 *
 * This shape is consumed by settings/status endpoints to report installation and
 * credential state for each provider.
 */
export type ProviderAuthStatus = {
  installed: boolean;
  provider: LLMProvider;
  /**
   * Version of the CLI the provider runs, as its `--version` printed it
   * (`2.1.295`, `2026.07.20-8cc9c0b`), or null when it is not installed or
   * printed no version.
   */
  installedVersion: string | null;
  authenticated: boolean;
  email: string | null;
  method: string | null;
  error?: string;
  /**
   * Present only when `method` is `api_key` and a valid subscription login is
   * being bypassed; see ProviderAuthSubscriptionOverride. Omitted otherwise so
   * existing consumers that never look for it are unaffected.
   */
  subscriptionOverride?: ProviderAuthSubscriptionOverride;
};

/**
 * What running a CLI's `--version` revealed, as returned by `probeCliVersion`.
 *
 * `installed` says only that the command could be started (or started and was
 * too slow to answer); it ignores the exit code, which is reported separately
 * for callers that also require a clean exit. `version` is null whenever the
 * command did not exit 0 or printed nothing that looks like a version.
 */
export type CliVersionProbe = {
  installed: boolean;
  exitCode: number | null;
  version: string | null;
};

// ---------------------------
//----------------- SHARED DATABASE CREDENTIAL TYPES ------------
/**
 * Safe credential view returned by credential listing APIs.
 *
 * This intentionally excludes the raw credential secret while still exposing
 * metadata needed for UI rendering and management operations.
 */
export type CredentialPublicRow = {
  id: number;
  credential_name: string;
  credential_type: string;
  description: string | null;
  created_at: string;
  is_active: number;
};

/**
 * Result returned after creating a credential record.
 *
 * Use this return shape when callers need the created id and display metadata,
 * but must never receive the stored secret value.
 */
export type CreateCredentialResult = {
  id: number | bigint;
  credentialName: string;
  credentialType: string;
};

// ---------------------------
//----------------- CHAT DRAFT QUEUE TYPES ------------
/**
 * A chat message queued to be sent when its session is next idle, in the shape
 * the composer submits it and `session_drafts.queued_message` stores it.
 *
 * `content` is the message text, `attachments` the JSON-safe descriptors
 * returned by POST /api/assets/files, and `options` the composer's send options
 * (model, effort, permission mode, ...) captured when it was queued. The User
 * module accepts it and the Database module appends it as an independent FIFO
 * turn, keeping slash commands and each turn's settings separate. The
 * Scheduled Messages dispatcher sends the head of that queue (read
 * through `readQueuedChatMessage`).
 */
export type QueuedChatMessage = {
  content: string;
  options?: Record<string, unknown>;
  attachments: unknown[];
  /** Todo ids this turn came from, preserved so a real send can submit them. */
  todoIds?: string[];
};

// ---------------------------
//----------------- PROJECT PERSISTENCE TYPES ------------
/**
 * Canonical project row shape returned by the projects repository.
 *
 * Use this type whenever backend services need to pass around one database
 * project record without leaking raw SQL row typing across modules.
 */
export type ProjectRepositoryRow = {
  project_id: string;
  project_path: string;
  custom_project_name: string | null;
  isStarred: number;
  isArchived: number;
};

/**
 * Result category returned by `projectsDb.createProjectPath`.
 *
 * `created` means a fresh row was inserted, `reactivated_archived` means an
 * existing archived path was accepted and updated, and `active_conflict` means
 * an already-active path blocked project creation.
 */
export type CreateProjectPathOutcome =
  | 'created'
  | 'reactivated_archived'
  | 'active_conflict';

/**
 * Structured result returned by project-path upsert operations.
 *
 * Services should use this result to decide whether a request succeeded,
 * should return a conflict, or needs follow-up retrieval of row metadata.
 */
export type CreateProjectPathResult = {
  outcome: CreateProjectPathOutcome;
  project: ProjectRepositoryRow | null;
};

/**
 * Validation result for user-supplied workspace/project paths.
 *
 * `resolvedPath` is present only when validation succeeds. `error` is present
 * only when validation fails and is suitable for user-facing diagnostics.
 */
export type WorkspacePathValidationResult = {
  valid: boolean;
  resolvedPath?: string;
  error?: string;
};

// ---------------------------
//----------------- GIT COMMAND EXECUTION AND WORKTREE MANAGEMENT ------------
/**
 * Captured output of one completed `git` invocation.
 *
 * Returned by `GitCommandRunner` and `GitProcessRunner` implementations so the
 * git and worktree services can read both streams without caring about
 * process plumbing.
 */
export type GitCommandResult = {
  stdout: string;
  stderr: string;
};

/**
 * Executes `git <args>` inside `cwd` and resolves with the captured output.
 *
 * All worktree services receive their git access through this contract so
 * tests can inject a fake runner instead of spawning real processes. The
 * promise must reject (with `stderr` attached when available) on a non-zero
 * exit code.
 */
export type GitCommandRunner = (args: string[], cwd: string) => Promise<GitCommandResult>;

/**
 * Executes `command args...` inside `options.cwd` and resolves with the captured output.
 *
 * This is the `spawnAsync` shape the Git routes module injects into its typed
 * services (branch deletion, branch compare) so their tests can substitute a
 * fake runner. Like `GitCommandRunner`, the promise must reject on a non-zero
 * exit code, with `stderr` attached to the error when available.
 */
export type GitProcessRunner = (
  command: string,
  args: string[],
  options: { cwd: string },
) => Promise<GitCommandResult>;

/**
 * One entry parsed from `git worktree list --porcelain`.
 *
 * This is the raw repository-level view (path/HEAD/branch/flags) before any
 * enrichment with project links or ahead/behind counts. `branch` is null for
 * detached-HEAD worktrees.
 */
export type WorktreePorcelainEntry = {
  path: string;
  headSha: string | null;
  branch: string | null;
  isDetached: boolean;
  isLocked: boolean;
  isPrunable: boolean;
};

/**
 * Fully enriched worktree row served to the UI.
 *
 * Extends the porcelain entry with everything the Worktrees panel renders:
 * dirty-file count, ahead/behind relative to the base branch (the branch
 * checked out in the main worktree), last-commit metadata, and the CloudCLI
 * project row linked to the worktree directory (if one was registered).
 */
export type WorktreeDescriptor = {
  path: string;
  branch: string | null;
  headSha: string | null;
  isMain: boolean;
  isCurrent: boolean;
  isLocked: boolean;
  isDetached: boolean;
  changedFileCount: number;
  ahead: number;
  behind: number;
  lastCommitSubject: string | null;
  lastCommitDate: string | null;
  linkedProjectId: string | null;
  linkedProjectArchived: boolean;
};

/**
 * Response payload of `GET /api/worktrees`.
 *
 * `baseBranch` is the branch checked out in the main worktree — the merge
 * target offered by the UI. `worktrees` always lists the main worktree first.
 */
export type WorktreeListResult = {
  repositoryRoot: string;
  baseBranch: string | null;
  worktrees: WorktreeDescriptor[];
};

// ---------------------------
//----------------- WORKTREE SERVICE INPUTS AND RESULTS ------------
/**
 * Input accepted by the worktree-listing workflow.
 *
 * `projectPath` may point at the main checkout or any linked worktree. The
 * service uses Git to resolve the complete repository-level worktree list.
 */
export type ListWorktreesInput = {
  projectPath: string;
};

/**
 * Input accepted when creating a linked Git worktree.
 *
 * `branch` is checked out when it already exists, otherwise it is created from
 * `baseBranch`. When `baseBranch` is omitted, the main worktree branch is used.
 */
export type CreateWorktreeInput = {
  projectPath: string;
  branch: string;
  baseBranch?: string | null;
};

/**
 * Result of successfully creating a linked Git worktree.
 *
 * `createdBranch` distinguishes a new branch from an existing branch checkout,
 * allowing API clients to accurately describe what Git changed.
 */
export type CreateWorktreeResult = {
  worktreePath: string;
  branch: string;
  createdBranch: boolean;
};

/**
 * Result of atomically creating and registering a worktree for project use.
 *
 * The Worktrees application service compensates the Git creation if project
 * registration fails, so routes only receive this shape after both steps pass.
 */
export type CreateAndOpenWorktreeResult = CreateWorktreeResult & {
  project: WorktreeProjectView;
};

/**
 * Input accepted when registering an existing worktree as a CloudCLI project.
 *
 * The service verifies that `worktreePath` belongs to the repository containing
 * `projectPath` before it creates or restores any project record.
 */
export type OpenWorktreeInput = {
  projectPath: string;
  worktreePath: string;
};

/**
 * Project view returned after a worktree is opened in CloudCLI.
 *
 * This deliberately mirrors the project-selection payload used by the Projects
 * module so the frontend can switch to the worktree without another lookup.
 */
export type WorktreeProjectView = {
  projectId: string;
  path: string;
  fullPath: string;
  displayName: string;
  isStarred: boolean;
  sessions: [];
  sessionMeta: { hasMore: false; total: 0 };
};

/**
 * Input accepted when removing a linked Git worktree.
 *
 * `force` permits removal with local changes. `deleteBranch` requests
 * best-effort branch cleanup after the worktree directory is removed.
 */
export type RemoveWorktreeInput = {
  projectPath: string;
  worktreePath: string;
  force?: boolean;
  deleteBranch?: boolean;
};

/**
 * Result of removing a linked Git worktree.
 *
 * `archivalError` reports best-effort project archival failure after Git has
 * already removed the worktree, allowing callers to represent partial success.
 */
export type RemoveWorktreeResult = {
  removedPath: string;
  branch: string | null;
  branchDeleted: boolean;
  archivedProjectId: string | null;
  archivalError: string | null;
};

/**
 * Input accepted when merging a linked worktree into the main worktree branch.
 *
 * The service verifies both worktrees are clean, supports squash and regular
 * merges, and may remove the source worktree after a successful merge.
 */
export type MergeWorktreeInput = {
  projectPath: string;
  worktreePath: string;
  squash?: boolean;
  message?: string | null;
  removeAfterMerge?: boolean;
};

/**
 * Result of a completed worktree merge.
 *
 * `removedWorktree` is populated only when post-merge removal succeeds.
 * `cleanupError` reports failed optional removal without misrepresenting the
 * already-completed merge as a failure.
 */
export type MergeWorktreeResult = {
  mergedBranch: string;
  targetBranch: string;
  squash: boolean;
  removedWorktree: RemoveWorktreeResult | null;
  cleanupError: string | null;
};

// ---------------------------
//----------------- WORKTREE MODULE DEPENDENCY CONTRACTS ------------
/**
 * Filesystem capability required by the Worktrees module.
 *
 * Production wiring checks the real filesystem; unit tests provide a small
 * deterministic fake so worktree creation never touches developer directories.
 */
export type WorktreeFileSystem = {
  pathExists(candidatePath: string): Promise<boolean>;
};

/**
 * Project-management boundary consumed by Worktrees workflows.
 *
 * The Worktrees module uses this contract instead of importing Database or
 * Projects internals. Production adapters delegate through those modules'
 * `index.ts` barrels, while unit tests supply in-memory functions.
 */
export type WorktreeProjectGateway = {
  getProjectPathById(projectId: string): string | null;
  getProjectByPath(projectPath: string): ProjectRepositoryRow | null;
  createProject(input: {
    projectPath: string;
    customName: string;
  }): Promise<{
    outcome: 'created' | 'reactivated_archived';
    project: { projectId: string };
  }>;
  restoreProject(projectId: string): void | Promise<void>;
  archiveProject(projectId: string): void | Promise<void>;
};

/**
 * Complete application-service surface used by the Worktrees HTTP router.
 *
 * Routes parse transport values and call these functions; they do not import
 * repositories, filesystem adapters, Git runners, or individual service files.
 */
export type WorktreeServices = {
  resolveProjectPath(projectId: string): string;
  list(input: ListWorktreesInput): Promise<WorktreeListResult>;
  create(input: CreateWorktreeInput): Promise<CreateWorktreeResult>;
  createAndOpen(input: CreateWorktreeInput): Promise<CreateAndOpenWorktreeResult>;
  open(input: OpenWorktreeInput): Promise<WorktreeProjectView>;
  merge(input: MergeWorktreeInput): Promise<MergeWorktreeResult>;
  remove(input: RemoveWorktreeInput): Promise<RemoveWorktreeResult>;
};

// ---------------------------
//----------------- FILE TREE MODULE CONTRACTS ------------
/**
 * One filesystem item returned by the File Tree API.
 *
 * The service populates metadata without following symlinks and recursively
 * attaches `children` only while the requested depth permits traversal. The
 * frontend uses the absolute `path` as the stable identifier for editor and
 * file-operation requests.
 */
export type FileTreeNode = {
  name: string;
  path: string;
  type: 'file' | 'directory';
  size: number;
  modified: string | null;
  permissions: string;
  permissionsRwx: string;
  isSymlink?: boolean;
  children?: FileTreeNode[];
};

/**
 * Minimal directory-entry shape required during File Tree traversal.
 *
 * Production adapts Node `Dirent` objects to this structural contract. Tests
 * provide small handwritten entries and therefore never read real directories.
 */
export type FileTreeDirectoryEntry = {
  name: string;
  isDirectory(): boolean;
};

/**
 * Minimal file-stat shape used for tree metadata and delete decisions.
 *
 * The numeric mode is converted to octal and rwx strings for the UI. `lstat`
 * supplies symlink state while `stat` is used when deciding file versus folder
 * deletion behavior.
 */
export type FileTreeStats = {
  size: number;
  mtime: Date;
  mode: number;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
};

/**
 * Complete filesystem capability injected into File Tree services.
 *
 * The production composition root delegates these operations to Node's fs
 * APIs. Unit tests provide deterministic path-keyed fakes so service tests
 * cannot inspect, write, rename, or delete developer files.
 */
export type FileTreeFileSystem = {
  access(candidatePath: string): Promise<void>;
  stat(candidatePath: string): Promise<FileTreeStats>;
  lstat(candidatePath: string): Promise<FileTreeStats>;
  // Streamed rather than returned as an array so a directory with millions of
  // children is abandoned at the entry limit instead of being materialized.
  openDirectory(directoryPath: string): AsyncIterable<FileTreeDirectoryEntry>;
  realpath(candidatePath: string): Promise<string>;
  readTextFile(filePath: string): Promise<string>;
  writeTextFile(filePath: string, content: string): Promise<void>;
  makeDirectory(directoryPath: string, recursive: boolean): Promise<void>;
  rename(oldPath: string, newPath: string): Promise<void>;
  removeDirectory(directoryPath: string): Promise<void>;
  unlink(filePath: string): Promise<void>;
  copyFile(sourcePath: string, destinationPath: string): Promise<void>;
  createReadStream(filePath: string): Readable;
};

/**
 * Project lookup boundary consumed by File Tree workflows.
 *
 * File Tree services resolve DB-assigned project ids through this contract and
 * never import the Database module or its repositories directly.
 */
export type FileTreeProjectGateway = {
  getProjectPathById(projectId: string): string | null | Promise<string | null>;
};

/**
 * Workspace validation boundary used by filesystem browsing and folder creation.
 *
 * The injected validator enforces the configured workspace root and resolves
 * symlinks before the File Tree service exposes or mutates paths.
 */
export type FileTreeWorkspaceGateway = {
  rootPath: string;
  validatePath(candidatePath: string): Promise<WorkspacePathValidationResult>;
  /**
   * Resolves a path readable outside the workspace root — the system temp
   * directory and the Claude projects directory — or `null` when it is not
   * one. Read-only: the write policy is `validatePath` and it does not consult
   * this.
   */
  resolveReadOnlyRootPath(candidatePath: string): Promise<string | null>;
};

/**
 * Uploaded-file record passed from the Multer transport adapter into the File
 * Tree service.
 *
 * Transport-specific field names are normalized so upload workflows do not
 * depend on Express or Multer types.
 */
export type FileTreeUploadedFile = {
  originalName: string;
  temporaryPath: string;
  size: number;
  mimeType: string;
};

/**
 * Logger boundary for expected File Tree diagnostics.
 *
 * Production delegates to the server console. Unit tests use no-op or captured
 * loggers and never patch the global console singleton.
 */
export type FileTreeLogger = {
  error(message: string, error?: unknown): void;
};

/**
 * Required production dependencies for the File Tree application service.
 *
 * Filesystem, project lookup, workspace policy, MIME detection, concurrency,
 * and logging are all explicit so service construction has no hidden process,
 * repository, or machine-wide defaults.
 */
export type FileTreeServiceDependencies = {
  fileSystem: FileTreeFileSystem;
  projects: FileTreeProjectGateway;
  workspace: FileTreeWorkspaceGateway;
  resolveMimeType(filePath: string): string;
  fileSystemConcurrency: number;
  logger: FileTreeLogger;
};

/**
 * Complete File Tree application-service surface consumed by HTTP routes.
 *
 * Routes parse transport inputs and call these methods; they never resolve
 * project repositories, validate filesystem ownership, or perform filesystem
 * mutations themselves.
 */
export type FileTreeServices = {
  browseWorkspace(inputPath: string | null): Promise<{
    path: string;
    suggestions: Array<{ path: string; name: string; type: 'directory' }>;
  }>;
  createWorkspaceFolder(folderPath: string): Promise<{ success: true; path: string }>;
  readTextFile(projectId: string, filePath: string): Promise<{ content: string; path: string }>;
  openFile(projectId: string, filePath: string): Promise<{ contentType: string; stream: Readable }>;
  saveTextFile(projectId: string, filePath: string, content: string): Promise<{
    success: true;
    path: string;
    message: string;
  }>;
  listProjectFiles(
    projectId: string,
    options?: { respectGitignore: boolean },
  ): Promise<FileTreeNode[]>;
  createEntry(input: {
    projectId: string;
    parentPath: string;
    type: 'file' | 'directory';
    name: string;
  }): Promise<{ success: true; path: string; name: string; type: 'file' | 'directory'; message: string }>;
  renameEntry(input: { projectId: string; oldPath: string; newName: string }): Promise<{
    success: true;
    oldPath: string;
    newPath: string;
    newName: string;
    message: string;
  }>;
  deleteEntry(input: { projectId: string; targetPath: string }): Promise<{
    success: true;
    path: string;
    type: 'file' | 'directory';
    message: string;
  }>;
  storeUploadedFiles(input: {
    projectId: string;
    targetPath: string;
    relativePaths: string[];
    requestedFileCount: number;
    files: FileTreeUploadedFile[];
  }): Promise<{
    success: true;
    files: Array<{ name: string; path: string; size: number; mimeType: string }>;
    uploadedCount: number;
    requestedFileCount: number;
    targetPath: string;
    message: string;
  }>;
};

// ---------------------------
//----------------- VOICE MODULE CONTRACTS ------------
/**
 * Per-request voice settings parsed from authenticated HTTP headers.
 *
 * The Voice routes create this value from the optional `x-voice-*` headers and
 * pass it to the Voice service. Empty values mean "use the server-configured
 * default"; the backend base URL is intentionally absent because clients must
 * never control the server's outbound destination.
 */
export type VoiceRequestOverrides = {
  apiKey?: string;
  sttModel?: string;
  ttsModel?: string;
  ttsVoice?: string;
  ttsFormat?: string;
};

/**
 * Uploaded audio accepted by the Voice transcription service.
 *
 * Routes translate Multer's transport-specific file object into this minimal
 * shape so the service does not depend on Express or Multer types.
 */
export type VoiceAudioUpload = {
  bytes: Buffer;
  mimeType: string;
  fileName: string;
};

/**
 * Successful speech payload returned by the Voice service.
 *
 * The route copies `contentType` to the client response and pipes `body`
 * without buffering the complete synthesized audio in application memory.
 */
export type VoiceSpeechPayload = {
  contentType: string;
  body: ReadableStream<Uint8Array> | null;
};

/**
 * Explicit service result used by Voice routes instead of transport-aware
 * exceptions.
 *
 * Services return `ok: false` with the exact client status/message for expected
 * backend, validation, and timeout failures. Routes only translate the result
 * into HTTP output, while unexpected programming errors still reject normally.
 */
export type VoiceServiceResult<TValue> =
  | { ok: true; value: TValue }
  | { ok: false; status: number; error: string };

/**
 * Complete application-service surface consumed by the Voice HTTP router.
 *
 * The composition root supplies a concrete implementation with environment
 * configuration and an injected outbound HTTP adapter. Unit tests use the same
 * contract with handwritten fetch fakes and never patch global state.
 */
export type VoiceService = {
  getHealth(): { configured: boolean };
  transcribe(input: {
    audio: VoiceAudioUpload;
    overrides: VoiceRequestOverrides;
  }): Promise<VoiceServiceResult<{ text: string }>>;
  synthesizeSpeech(input: {
    text: string;
    overrides: VoiceRequestOverrides;
  }): Promise<VoiceServiceResult<VoiceSpeechPayload>>;
};

// ---------------------------
//----------------- CLI MODULE CONTRACTS ------------
/**
 * Output boundary used by the CLI and Sandbox services.
 *
 * Production wiring delegates to the real console. Unit tests collect these
 * calls in arrays, which keeps command assertions deterministic and avoids
 * monkey-patching the global console singleton.
 */
export type CliOutput = {
  log(message?: string): void;
  error(message?: string): void;
};

/**
 * Minimal synchronous filesystem surface shared by CLI status reporting and
 * sandbox workspace validation.
 *
 * The production composition root adapts Node's filesystem module. Tests supply
 * path-keyed fakes, so service tests never inspect or modify the real machine.
 */
export type CliFileSystem = {
  pathExists(filePath: string): boolean;
  getFileStats(filePath: string): { size: number; modifiedAt: Date };
};

/**
 * Mutable environment view owned by the CLI application.
 *
 * CLI options update this object before the server starts. Production passes
 * `process.env`; tests pass a plain record to verify option precedence without
 * changing process-wide environment state.
 */
export type CliEnvironment = Record<string, string | undefined>;

/**
 * Package metadata displayed by CLI help, status, version, and update commands.
 *
 * The composition root reads this once from the application package file and
 * injects only the fields the service needs.
 */
export type CliPackageMetadata = {
  version: string;
  homepage?: string;
  bugsUrl?: string;
};

/**
 * Executable CLI application returned by the CLI composition root.
 *
 * The thin executable entrypoint passes `process.argv` arguments to `run` and
 * copies the returned code to `process.exitCode`. Tests invoke the same method
 * directly with isolated dependencies.
 */
export type CliApplication = {
  run(argumentsList: string[]): Promise<number>;
};

/**
 * Sandbox command service consumed by the top-level CLI command dispatcher.
 *
 * Keeping this behind one required dependency lets CLI tests use a tiny fake,
 * while focused Sandbox tests exercise subprocess and filesystem behavior with
 * their own handwritten adapters.
 */
export type SandboxCommandService = {
  execute(argumentsList: string[]): Promise<number>;
};

//----------------- CHAT RUNTIME GATEWAY ------------
/**
 * Application boundary for dispatching provider runs, approvals and side
 * questions. The websocket gateway, the provider runtime service and the
 * providers composition implement it; `askSideQuestion` is the side-question
 * entry point a provider runtime exposes (see `SideQuestionRuntime`).
 */
export type ProviderRuntimeGateway = SideQuestionRuntime & {
  /** Scheduling asks providers whether a session must keep its automatic queue on hold. */
  isQueueBlocked?(sessionId: string): boolean;
  getState?(provider: LLMProvider, sessionId: string): CodexSessionState | undefined;
  control?(provider: LLMProvider, sessionId: string, action: CodexControlAction, options: AnyRecord, writer: ProviderRuntimeWriter): Promise<CodexSessionState>;
  hasRuntime(provider: string): boolean;
  run(
    provider: LLMProvider,
    command: string,
    options: AnyRecord,
    writer: ProviderRuntimeWriter,
  ): Promise<unknown>;
  abort(provider: LLMProvider, sessionId: string): Promise<boolean>;
  stopBackgroundTask(provider: LLMProvider, sessionId: string, taskId: string): Promise<boolean>;
  /** Delivers a message into the session's running turn; false when no turn can take it. */
  steer(provider: LLMProvider, sessionId: string, command: string, options: AnyRecord): Promise<boolean>;
  /** Whether a provider runtime still holds background work for the session after its turn ended. */
  hasBackgroundWork(sessionId: string): boolean;
  resolveToolApproval(requestId: string, payload: ProviderPermissionDecision): void;
  getPendingApprovalsForSession(sessionId: string): unknown[];
};

// ---------------------------

//----------------- CHAT RUN DISPATCH SNAPSHOT ------------
/**
 * Snapshot of the dispatch boundary for one chat run: what the turn actually
 * ran with and who asked for it. Used by the websocket registry (producer) and
 * the resident host (consumer) so a binding records real permissions/model/
 * runtime and can distinguish a resident-admitted turn from a foreground one.
 */
export type ChatRunDispatch = {
  /** A native control such as compaction takes the session slot without starting a resumable prompt run. */
  origin: 'foreground' | 'resident' | 'detached' | 'control';
  permissionMode: string | null;
  sandboxMode: string | null;
  model: string | null;
  effort: string | null;
  runtimeMode: string | null;
  /** Effective dispatch directory when it differs from the session's project path. */
  cwd?: string | null;
};

/**
 * Read-only view of one chat run, including its provider terminal outcome.
 * `success`/`exitCode` are null until the terminal `complete` arrives; `aborted`
 * marks a user stop and `errorText` keeps the provider's failure detail.
 */
export type ChatRunSnapshot = {
  executionId: string;
  appSessionId: string;
  provider: LLMProvider;
  providerSessionId: string | null;
  status: 'running' | 'completed';
  hadError: boolean;
  aborted: boolean;
  success: boolean | null;
  exitCode: number | null;
  errorText: string | null;
  /**
   * Terminal-boundary flags the provider reported on `complete`: a native Codex
   * goal was still active, or a Stop was still in progress. They describe the
   * run at the instant it ended, so a resident monitor can avoid calling a
   * goal-owned continuation a finished episode.
   */
  goalActive: boolean;
  stopping: boolean;
  /**
   * True only when this terminal was an explicit Worker handoff: the native turn was
   * interrupted on purpose, so the run is neither a success nor a user Stop. Resident
   * settlement keeps the episode open and waits for the Worker's next ordinary turn.
   */
  workerHandoff: boolean;
  /**
   * True when this terminal only released a reservation whose native turn never
   * started: a Worker wake-up yielded to a user message that won the gate. It is
   * neither a Stop nor a failure, so resident settlement keeps the episode and
   * its handoff wait open instead of ending them.
   */
  deferred: boolean;
  startedAt: number;
  completedAt: number | null;
  dispatch: ChatRunDispatch;
};

/**
 * Admission of one trusted resident continue turn. `accepted` reports that the
 * host admitted a turn in the binding's original native session; `settled` is
 * the still-running dispatch promise the caller keeps (never awaited to answer).
 */
export type ResidentContinueAdmission =
  | {
      accepted: true;
      executionId: string;
      settled: Promise<{ started: boolean; error: string | null }>;
    }
  | { accepted: false; reason: 'already_running' | 'unavailable'; error: string };

/**
 * Admission of one trusted rotation turn in a freshly allocated app session.
 * The run slot is reserved before the first await; the host observes native
 * input acceptance through its callback and never waits for `settled` before
 * switching the binding.
 */
export type ResidentRotationAdmission =
  | {
      accepted: true;
      executionId: string;
      settled: Promise<{ started: boolean; error: string | null; deliveryUnknown?: boolean }>;
    }
  | { accepted: false; reason: 'unavailable'; error: string };

/**
 * Fixed rejection code for sending new input to a session whose rotation
 * history cleanup owns the delete window. Shared by the WebSocket protocol,
 * Codex controls and the User queue endpoints so clients can key on one code.
 */
export const RESIDENT_HISTORY_CLEANING_CODE = 'RESIDENT_HISTORY_CLEANING';

/**
 * Fixed user-facing refusal for a message sent while its history session is
 * being cleaned. The history cleanup and every send entry use this exact text
 * so the UI never has to guess whether a draft should be kept.
 */
export const RESIDENT_HISTORY_CLEANING_MESSAGE = '这条历史会话正在清理，消息未发送。请切换到当前会话，或稍后重试。';

// ---------------------------

//----------------- PROJECT TODO ------------
/**
 * Lifecycle state of a per-user, per-project todo item.
 *
 * `pending` is permanent until submitted or deleted. `submitted` and `deleted`
 * are retained for seven days after `stateChangedAt`, then hidden and removed
 * with their private files; during that window they can be restored to
 * `pending`. The Projects Todo module owns every transition.
 */
export type ProjectTodoStatus = 'pending' | 'submitted' | 'deleted';

/**
 * One file attached to a project todo, identified by its private todo-store id.
 *
 * The Todo module copies this file into the chat asset store when a prepared
 * todo is sent, so this descriptor never points at a chat asset path.
 */
export type ProjectTodoAttachment = {
  id: string;
  name: string;
  mimeType: string;
  size: number;
};

/**
 * One project todo as returned by the Todo API and stored by the Todo module.
 *
 * `content` may be empty when the todo carries attachments only. Every
 * timestamp is an ISO-8601 string. `submittedSessionId` is the stable app
 * session id, never a provider-native id, and is null while pending.
 */
export type ProjectTodo = {
  id: string;
  projectId: string;
  content: string;
  attachments: ProjectTodoAttachment[];
  status: ProjectTodoStatus;
  createdAt: string;
  updatedAt: string;
  stateChangedAt: string;
  submittedSessionId: string | null;
};

/**
 * Todo references and their current attachments saved beside a chat draft.
 *
 * The User module persists this as `session_drafts.draft_meta`; it rides along
 * with the draft and each queued/steered message so a sent turn can mark its
 * source todos submitted. Attachments are the same descriptors the composer
 * already holds for the chat send.
 */
export type TodoDraftMeta = {
  todoIds: string[];
  attachments: ChatAttachmentDescriptor[];
};

/**
 * One multipart file the Todo routes accepted and the service must archive.
 *
 * The route keeps only transport metadata; the service owns copying the temp
 * file into the todo folder and removing it afterwards.
 */
export type TodoUploadFile = {
  tempPath: string;
  name: string;
  mimeType: string;
  size: number;
};

/**
 * A todo turned into sendable chat input by the Todo prepare endpoint.
 *
 * `text` is the literal content the composer will send, and the meta carries
 * the source todo ids plus copied chat attachments. Sending is what submits
 * the todos; preparing never changes their state.
 */
export type PreparedProjectTodo = TodoDraftMeta & { text: string };

// ---------------------------
//----------------- DURABLE CHAT DRAFTS ------------
/**
 * One chat scope's unsent state: the text still in the composer, plus the FIFO
 * queue of messages waiting behind an in-flight turn. Both are optional — a
 * scope can hold only a draft, only queued messages, or both.
 *
 * `queuedMessage` mirrors the queue head for clients and helpers that still
 * understand a single pending turn. New code reads `queuedMessages`, the whole
 * ordered queue, so a second or third entry is never lost.
 */
export type SessionDraftRecord = {
  scope: string;
  text: string;
  /** Head of the queue, retained for single-message compatibility. */
  queuedMessage: unknown | null;
  /** The pending queue in send order (never more than MAX_QUEUED_MESSAGES). */
  queuedMessages: unknown[];
  /** Todo sources and attachments saved with this draft; null when the draft has none. */
  meta: TodoDraftMeta | null;
  updatedAt: string;
  queuedDelivery: { status: string; requestId: string | null; error: string | null };
};

/**
 * A server-owned queued turn together with the exact stored value used to
 * claim its head once. `queuedMessage` is that head; `claimToken` is the raw
 * JSON previously read from the row, so a concurrent edit invalidates the
 * claim and the claimer cannot remove a message it never inspected.
 */
export type QueuedSessionMessageRecord = {
  userId: number;
  sessionId: string;
  queuedMessage: unknown;
  claimToken: string;
  /**
   * Receipt id reserved by `claimQueuedMessage` for the popped head. It keeps
   * a stale browser PUT from resurrecting the in-flight turn, and is deleted
   * (restoring the head) when the run could not be admitted.
   */
  dispatchRequestId?: string;
};

// ---------------------------

//----------------- WORKER PLUGIN CONTRACTS ------------
/**
 * Host-facing contracts shared with the bundled Worker plugin: the Codex bridge, owner and
 * notification records used by the IPC/outbox adapters, and the IPC request/response/event
 * envelopes. UI-only DTOs stay in the plugin contract until a host consumer needs them. No
 * Worker runtime code is imported here; the source of truth remains
 * `plugins/worker/shared/contracts.ts`.
 */
/**
 * Closure returned by a provider runtime after it captured the exact native turn that an
 * explicit `worker_yield` may end. The host calls it only after the plugin confirmed that
 * handoff; `interrupt` refuses when that turn already ended, when the user stopped the
 * session, when new input was accepted for the turn since the capture, or while input the turn
 * accepted from the user is still waiting for its native user item. `true` means the native
 * interrupt RPC was acknowledged, not that the turn reached idle: the real native terminal still
 * owns that transition. An unconfirmed outcome rejects with `WORKER_HANDOFF_UNCONFIRMED` while
 * keeping the no-new-input fence, because the request may still be applied; a deterministic
 * rejection releases it.
 */
export type WorkerYieldHandoff = {
  interrupt(): Promise<boolean>;
};

export type {
  CodexWorkerBridge,
  CodexWorkerPrepareSessionInput,
  WorkerChangedEventValue,
  WorkerError,
  WorkerIpcAction,
  WorkerIpcChannel,
  WorkerIpcErrorResponse,
  WorkerIpcEvent,
  WorkerIpcRequest,
  WorkerIpcRequestPayloads,
  WorkerIpcResponse,
  WorkerIpcResponseValues,
  WorkerIpcSuccessResponse,
  WorkerNotification,
  WorkerNotificationDelivery,
  WorkerOwner,
} from '../../plugins/worker/shared/contracts.js';

// ---------------------------

//----------------- PROJECT SCHEDULER RESIDENT CONTRACTS ------------
/**
 * The resident execution a foreground Stop is about to abort, captured before the
 * provider round trip. The chat handler captures it synchronously and hands it back
 * only once the provider confirmed the stop, so the host can settle the episode the
 * Stop was aimed at — never a turn that started meanwhile. `executionId` is the
 * binding's execution at capture time; a different one means a newer turn owns the
 * session and the target no longer applies.
 */
export type ResidentStopTarget = {
  taskId: string;
  executionId: string;
};

/**
 * Stored resident binding, exactly as `resident_bindings` holds it. The
 * repository maps rows to this shape and the host module maps it to
 * `ResidentBindingView`; no other module reads the columns.
 */
export type ResidentBindingRecord = {
  taskId: string;
  sessionId: string;
  projectId: string;
  name: string;
  provider: string;
  providerSessionId: string;
  enabled: boolean;
  visible: boolean;
  status: ResidentTaskStatus;
  executionId: string | null;
  stopCause: ResidentStopCause | null;
  terminal: ResidentTerminal | null;
  permissionMode: string | null;
  sandboxMode: string | null;
  model: string | null;
  effort: string | null;
  runtime: string | null;
  createdAt: string;
  updatedAt: string;
};

/**
 * One scheduled prompt-task session binding. `cwd` is the effective run directory and
 * `createdAt` is host-issued; provider and provider-native id are joined from `sessions`.
 */
export type ScheduledTaskSessionRecord = {
  projectId: string;
  taskId: string;
  sessionId: string;
  cwd: string;
  createdAt: string;
};

/** A scheduled task session binding resolved with the route needed to resume it. */
export type ScheduledTaskSessionLookup = ScheduledTaskSessionRecord & {
  provider: string;
  providerSessionId: string;
};

/**
 * Host-facing subset of the bundled project-scheduler plugin's resident protocol: the single
 * typed IPC channel, the binding/terminal views the host module owns, and the session projection
 * metadata it attaches. The source of truth remains
 * `plugins/project-scheduler/shared/contracts.ts`; importing it here only re-exports types, so no
 * plugin runtime code enters the server graph. Plugin-only HTTP DTOs stay out of this subset.
 */
export type {
  ResidentAdoptBlockedReason,
  ResidentBindingView,
  StageLogEntry,
  StageLogInput,
  StageLogPage,
  StageLogQuery,
  StageLogRecorded,
  StageLogSource,
  ResidentContinueBlockReason,
  ResidentContinueResult,
  ResidentError,
  ResidentIpcAction,
  ResidentIpcChannel,
  ResidentIpcErrorResponse,
  ResidentIpcEvent,
  ResidentIpcRequest,
  ResidentIpcRequestPayloads,
  ResidentIpcResponse,
  ResidentIpcResponseValues,
  ResidentIpcSuccessResponse,
  ResidentProvider,
  ResidentRemoveResult,
  ResidentRotationDetail,
  ResidentRotationSettings,
  ResidentRuntimeSnapshot,
  ResidentSessionInfo,
  ResidentStopCause,
  ResidentTaskStatus,
  ResidentTerminal,
  SchedulerAgent,
} from '../../plugins/project-scheduler/shared/contracts.js';

export {
  DEFAULT_RESIDENT_ROTATION,
  STAGE_LOG_DEFAULT_LIMIT,
  STAGE_LOG_MAX_LIMIT,
} from '../../plugins/project-scheduler/shared/contracts.js';

//----------------- STAGE LOG MCP BRIDGE ------------
/**
 * Temporary HTTP MCP connection the stage logger injects into a provider session. It carries
 * only a URL and headers (the host issues the bearer token); business rules — which task, session
 * or execution a report belongs to — stay on the server and are never decided by the adapter.
 */
export type StageLogMcpConfig = {
  url: string;
  headers: Record<string, string>;
};

/**
 * Host-owned stage logging capability, consumed by the Codex app-server and Codex exec
 * adapters. `prepareSession` is idempotent per runtime instance + application session and returns
 * the temporary MCP connection the adapter must inject through its own existing seam (an
 * app-server thread `config` or the exec client `config`). It never
 * edits a native profile and never decides logging eligibility; a null result simply means the
 * adapter keeps working without the tool.
 *
 * The contract is deliberately minimal: no lease, cache, retry or per-model parameters. The
 * optional `closeRuntime` releases the token/owner of one adapter runtime instance; adapters that
 * already own process lifecycle may omit it.
 */
export type StageLogBridge = {
  prepareSession(input: {
    sessionId: string;
    projectPath: string;
    provider: ResidentProvider;
    userId?: string | number | null;
    runtimeInstanceId?: string;
  }): Promise<StageLogMcpConfig | null>;
  closeRuntime?(runtimeInstanceId: string): Promise<void> | void;
};

// ---------------------------

//----------------- WORKER HOST BRIDGE ------------
/**
 * One claimed Worker reminder or result merged into the parent wake-up turn; `running` denotes a
 * soft-budget reminder. The optional fields mirror the plugin notification that produced the
 * entry: they are present only when that notification recorded them and are absent for legacy
 * events, so consumers must not invent fallbacks for them. `eventId` is the outbox id accepted by
 * `worker_ack`; acknowledging it confirms receipt only, never acceptance.
 */
export type WorkerWakeResult = {
  workerId: string;
  runId: string;
  status: string;
  summary: string;
  /** Plugin outbox event id for a batch ack; absent on sources built before event ids were exposed. */
  eventId?: string;
  /** Ledger task this event reports on; absent when the notification predates the task ledger. */
  taskId?: string;
  /** Ledger task revision that produced the result; absent for legacy events. */
  version?: number;
  /** Short cause-oriented change note supplied by the ledger; absent for legacy events. */
  reason?: string;
  /** Short verification evidence lines; absent for legacy events and never a full log excerpt. */
  evidence?: string[];
};

/**
 * Trusted metadata attached to an automatic parent-session wake-up. `batchId`
 * is the plugin outbox batch that produced the turn; `results` preserves every
 * claimed result so the prompt and runtime metadata cannot disagree.
 */
export type WorkerWakeSource = {
  batchId: string;
  results: WorkerWakeResult[];
};

/**
 * Input of the detached turn dispatcher used by the Worker host bridge. Owner
 * fields are server-assigned; `finalGuard` is consulted immediately before the
 * native `turn/start`, after all asynchronous model preparation.
 */
export type WorkerWakeTurnInput = {
  sessionId: string;
  userId: string | number | null;
  content: string;
  workerSource: WorkerWakeSource;
  finalGuard(): boolean;
};

/** Protected UI stop filters that synchronously fence Worker delivery. */
export type WorkerCancelFenceInput = {
  all?: boolean;
  parentSessionId?: string;
  projectId?: string;
  pause?: boolean;
};

/**
 * Transport surface between the Worker host bridge and the bundled plugin
 * subprocess. Tests inject a fixture with the same shape; production composes
 * it with the plugins module's child IPC adapters.
 */
export type WorkerIpcTransport = {
  isRunning(): boolean;
  /** Starts the enabled bundled plugin when necessary and resolves false when unavailable. */
  ensureReady(): Promise<boolean>;
  send(message: WorkerIpcRequest): boolean;
  onMessage(listener: (message: unknown) => void): () => void;
  onExit(listener: () => void): () => void;
  onReady(listener: () => void): () => void;
};

/**
 * Public host service consumed by the Worker MCP proxy, the UI cancel fence and
 * the server composition root. Execution and persistence stay in the plugin;
 * only owner fencing, notification scheduling and lifecycle forwarding live here.
 */
export type WorkerHostService = {
  bridge: CodexWorkerBridge;
  fenceCancel(input: WorkerCancelFenceInput): number;
  /**
   * One trusted lookup for an MCP request: the returned handoff was captured synchronously,
   * before the skill check awaits, so a turn started meanwhile is not mistaken for this one.
   * Null means an unknown token; the request is forwarded so the plugin owns its own answer.
   * A known, authorized owner always returns an object: a null `handoff` means this turn cannot
   * be handed off right now, which the proxy reports as `WORKER_YIELD_DEFERRED` rather than as
   * a host without yield support.
   */
  prepareMcpRequest(authorization: string | undefined): Promise<{ handoff: WorkerYieldHandoff | null } | null>;
  initialize(): void;
  restoreOwners(): Promise<void>;
  shutdown(): Promise<void>;
  isReady(): boolean;
};
