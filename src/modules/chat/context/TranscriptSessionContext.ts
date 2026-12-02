import { createContext, useContext } from 'react';

/**
 * The app session id of the transcript being rendered.
 *
 * A workflow card fetches an agent's timeline on demand, and that request is
 * addressed by session. The card is rendered several components deep — a
 * message row, or a tool group inside one — and none of those know which
 * session they draw; ChatInterface provides it once, beside the markdown
 * workspace. Null outside a session (an exported document, a bare render),
 * where there is nothing to fetch from.
 */
type TranscriptSessionContextValue = {
  /** The app session id the transcript belongs to, or null outside a session. */
  sessionId: string | null;
  /**
   * True for a read-only projection of a transcript (a session output viewer, a Worker
   * conversation) rather than the interactive chat. Tool rows then keep the host's own
   * rendering: a plugin renderer reads the route's session and exposes session and project
   * change actions, none of which belong to an embedded, read-only view.
   */
  readOnly?: boolean;
};

export const TranscriptSessionContext = createContext<TranscriptSessionContextValue>({
  sessionId: null,
});

/**
 * The value SessionOutput and ConversationOutput install around their whole subtree. It is one
 * module-level object so a streaming transcript does not hand its rows a new context value on
 * every event; both viewers render outside a session, so the id stays null as before.
 */
export const READ_ONLY_TRANSCRIPT_SESSION: TranscriptSessionContextValue = {
  sessionId: null,
  readOnly: true,
};

/** The app session id the transcript belongs to, or null outside a session. */
export function useTranscriptSessionId(): string | null {
  return useContext(TranscriptSessionContext).sessionId;
}

/** True when the transcript is a read-only projection instead of the interactive chat. */
export function useIsTranscriptReadOnly(): boolean {
  return useContext(TranscriptSessionContext).readOnly === true;
}
