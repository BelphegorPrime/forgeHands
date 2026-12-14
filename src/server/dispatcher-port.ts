import type { Dispatcher } from '../agent/dispatch.ts';

// What the HTTP server uses of the dispatcher, in three groups. The server takes this port, not the dispatcher, so a route cannot reach
// the scheduler, the queue or the tick by accident. A member added here widens what the server can reach, and says so in review.
export type ServerDispatcher = Pick<
  Dispatcher,
  // Controls and operator actions
  | 'changeControl'
  | 'changeLimits'
  | 'enqueueReleasePlanAgent'
  | 'stageHeldHotfix'
  // Webhook entries: the forge events the server routes to the dispatcher
  | 'approve'
  | 'closeMergedTickets'
  | 'enqueue'
  | 'onMainMoved'
  | 'labelsBefore'
  | 'onBodyEdit'
  | 'onBranchPush'
  | 'onClosed'
  | 'onComment'
  | 'onEpicReviewRequest'
  | 'onReview'
  | 'recordLabels'
  // Read views: the status pages and the queue
  | 'applyQueuePriority'
  | 'config'
  | 'cooldowns'
  | 'dry'
  | 'holdOf'
  | 'idleState'
  | 'jobs'
  | 'logger'
  | 'merger'
  | 'now'
  | 'operatorInboxWaiting'
  | 'operatorWaiting'
  | 'orderQueued'
  | 'preflight'
  | 'reminder'
  | 'tracing'
  | 'workspace'
>;
