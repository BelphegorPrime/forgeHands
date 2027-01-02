import type { Dispatcher } from './agent/dispatch.ts';
import { configuredLabels, syncConfiguredLabels } from './agent/label-sync.ts';
import { createConfiguredForge } from './forge/index.ts';
import { notifyChannels } from './notify/config.ts';
import { requireHotfixStageWorkflows } from './release/hotfix/stage-workflows.ts';
import { registerDispatcher } from './runtime/dispatcher.ts';
import { createForgeHandsServices } from './runtime/services.ts';
import { agentsMdCheckService, auditAnchorService, tracingService } from './runtime/tokens.ts';
import { createApp } from './server/app.ts';
import { createTracing } from './trace.ts';

const { config, deliveries: store, jobs, watchConfig, logger, closeLog, scope, send } = createForgeHandsServices();
const tracing = await createTracing(config.tracing, logger);
scope.value(tracingService, tracing);
// Lines written inside a span carry its trace_id and span_id; with tracing off they carry none.
logger.bindTracing(tracing);
if (config.dryRun)
  logger.error(
    'WARNING: DRY RUN. Events are judged as usual, but nothing is written to Forgejo or OpenHands (' +
      (config.dryRunRepos.size ? 'only for ' + [...config.dryRunRepos].join(', ') : 'all repositories') +
      ').',
  );
await store.load();
let dispatcher: Dispatcher | null = null;
if (jobs) {
  await jobs.load();
  if (config.statusPublic)
    logger.error(
      'warning: STATUS_PUBLIC=1, /status, /status.json and /metrics are open to everybody who can reach this port',
    );
  else if (!config.statusToken)
    logger.error(
      '/status, /status.json and /metrics are closed: set STATUS_TOKEN to use them, or STATUS_PUBLIC=1 to open them',
    );
  const channels = notifyChannels(config.notify);
  logger.info(
    'notifications: ' +
      (channels.length
        ? channels.join(', ') +
          '; immediate: ' +
          (config.notify.immediate.join(', ') || 'none') +
          '; digest: ' +
          (config.notify.digest ? config.notify.digest + ' ' + config.timezone : 'off')
        : 'no channel configured'),
  );
  logger.info(
    config.workspaceCleanupDir
      ? 'workspace cleanup: ' +
          config.workspaceCleanupDir +
          (config.workspaceCleanupDry || config.dryRun ? ' (dry run, nothing is deleted)' : '') +
          ', keep ' +
          config.workspaceKeepHours +
          ' h (failed ' +
          config.workspaceKeepFailedHours +
          ' h), orphans after ' +
          config.workspaceOrphanHours +
          ' h; disk warning ' +
          (config.diskWarnPercent || 'off') +
          ' %, hold below ' +
          (config.diskMinFreeGb || 'off') +
          ' GB'
      : 'workspace cleanup: off (WORKSPACE_CLEANUP_DIR is not set)',
  );
  // Hotfix staging starts its workflow in every release repository; a repository without it refuses the start here, not at dispatch.
  if (config.hotfixStageRoute)
    await requireHotfixStageWorkflows(config.releaseRepos.keys(), createConfiguredForge(config, send));
  // The labels the configuration names exist on every allowed repository before the first run. Best effort: the start does not wait for it.
  void syncConfiguredLabels(createConfiguredForge(config, send), config.allowedRepos, configuredLabels(config)).then(
    (result) => {
      logger.info('labels: ' + result.ensured + ' ensured on ' + config.allowedRepos.size + ' repositories');
      for (const failure of result.failed) logger.error('label sync failed: ' + failure);
    },
  );
  // The scope builds the dispatcher with its injected services and disposes it at shutdown.
  dispatcher = registerDispatcher(scope);
  dispatcher.start().catch((error) => logger.error('dispatcher start failed:', error.message));
  scope.resolve(agentsMdCheckService).start();
  scope.resolve(auditAnchorService).start();
}
const server = createApp(config, store, send, logger, dispatcher);

const stopConfigWatch = watchConfig();
server.listen(config.port, config.host, () => {
  logger.info('ForgeHands (direct mode) listening on ' + config.host + ':' + config.port);
});
const shutdown = () => {
  stopConfigWatch();
  void scope.dispose(logger);
  server.close();
  void tracing.shutdown();
  void closeLog();
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
