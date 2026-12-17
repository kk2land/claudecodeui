// The HTTP surface for scheduling a message to a session, mounted by the app.
export { default as scheduledMessagesRoutes } from './scheduled-messages.routes.js';

// Server timer lifecycle, plus the immediate dispatch entries consumed by the
// User module, the chat gateway, provider queue and history-cleanup tests.
export {
  dispatchDueScheduledMessages,
  dispatchQueuedMessages,
  requestQueuedMessageDispatch,
  initializeScheduledMessageDispatcher,
  closeScheduledMessageDispatcher,
} from './services/scheduled-message-dispatcher.service.js';
