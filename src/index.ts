import { readFileSync } from 'node:fs';
import { createForgeHandsServices } from './runtime/services.ts';
import { Dispatcher } from './agent/dispatch.ts';
import { notifyChannels } from './notify/config.ts';
import { createApp } from './server/app.ts';
import { createConfiguredForge, createForge, createTransport } from './forge/index.ts';
import { requireHotfixStageWorkflows } from './release/hotfix/stage-workflows.ts';
import { E2eController } from './e2e/controller.ts';
import { createTracing } from './trace.ts';

// Keep the version with the result of a deliberate live E2E run.
const version = String(JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version);

const { config, deliveries: store, jobs, watchConfig, logger, closeLog } = createForgeHandsServices();
const tracing = await createTracing(config.mode === 'direct' ? config.tracing : null, logger);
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
let e2e: E2eController | null = null;
if (config.mode === 'direct' && jobs) {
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
    await requireHotfixStageWorkflows(config.releaseRepos.keys(), createConfiguredForge(config, fetch));
  dispatcher = new Dispatcher(config, jobs, fetch, logger, Date.now, undefined, tracing);
  // The end-to-end suite (E2E_REPO): off unless a test repository is named. It drives the test repository through the same forge client.
  if (config.e2e.repository || jobs.meta.e2e?.running)
    e2e = new E2eController({
      config,
      forge: createForge(config, createTransport(config, fetch)),
      jobs,
      notifier: dispatcher.notifier,
      version,
      logger,
      dropQueued: (repository, number) =>
        dispatcher ? dispatcher.ticketCleanup.dropQueuedOf(repository, number) : Promise.resolve(0),
      providerHoldOf: (job, now) => dispatcher?.scheduler.providerHoldOf(job, now),
      quiesce: (repository, tickets, pulls) => dispatcher!.quiesceE2eJobs(repository, tickets, pulls),
      exempt: (repository, number) => dispatcher?.exemptE2eTicket(repository, number),
    });
  await e2e?.recoverInterrupted();
  dispatcher.start().catch((error) => logger.error('dispatcher start failed:', error.message));
  e2e?.replaceInterrupted();
}
const server = createApp(config, store, fetch, logger, dispatcher, e2e);

const stopConfigWatch = watchConfig();
server.listen(config.port, config.host, () => {
  logger.info('ForgeHands (' + config.mode + ' mode) listening on ' + config.host + ':' + config.port);
});
const shutdown = () => {
  stopConfigWatch();
  dispatcher?.stop();
  server.close();
  void tracing.shutdown();
  void closeLog();
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
