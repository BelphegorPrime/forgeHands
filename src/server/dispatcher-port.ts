import type { BranchRefresher } from '../agent/branch-refresh.ts';
import type { Dispatcher } from '../agent/dispatch.ts';
import type { IdleReporter } from '../agent/idle.ts';
import type { Scheduler } from '../agent/scheduler.ts';

// What the HTTP server uses of the dispatcher, in three groups. The server takes this port, not the dispatcher, so a route cannot reach
// the scheduler, the queue or the tick by accident. A member added here widens what the server can reach, and says so in review.
export type ServerDispatcher = Pick<
  Dispatcher,
  // Controls and operator actions
  | 'changeControl'
  | 'changeLimits'
  | 'enqueueReleasePlanAgent'
  | 'handOverTarget'
  | 'handOverTargetVia'
  | 'stageHeldHotfix'
  // Webhook entries: the forge events the server routes to the dispatcher
  | 'approve'
  | 'closeMergedTickets'
  | 'enqueue'
  | 'enqueueRelease'
  | 'labelsBefore'
  | 'onBodyEdit'
  | 'onBranchPush'
  | 'onClosed'
  | 'onComment'
  | 'onEpicReviewRequest'
  | 'onReview'
  | 'recordLabels'
  // The operator's decision answers (POST /api/decisions/resolve) and the audit of a refused control action
  | 'resolveDecision'
  | 'recordControlRefusal'
  // Read views: the status pages and the queue
  | 'applyQueuePriority'
  | 'config'
  | 'dry'
  | 'jobs'
  | 'logger'
  | 'merger'
  | 'now'
  | 'operatorInboxWaiting'
  | 'operatorWaiting'
  | 'preflight'
  | 'reminder'
  | 'tracing'
  | 'workspace'
> & {
  // The members the server calls on the owning service, each narrowed to the methods the server uses.
  branchRefresher: Pick<BranchRefresher, 'onMainMoved'>;
  idleReporter: Pick<IdleReporter, 'idleState'>;
  scheduler: Pick<Scheduler, 'cooldowns' | 'holdOf' | 'orderQueued'>;
};
