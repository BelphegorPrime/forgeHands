import './ai/reflect.ts';
import { readFileSync } from 'node:fs';
import { createForgeHandsServices } from './runtime/services.ts';
import { DeliveryStore } from './store/deliveries.ts';
import { JobStore } from './store/jobs.ts';
import { Dispatcher } from './agent/dispatch.ts';
import { notifyChannels } from './notify/config.ts';
import { createApp } from './server/app.ts';
import { createForge, createTransport } from './forge/index.ts';
import { E2eController } from './e2e/controller.ts';
import { createTracing } from './trace.ts';

// Keep the version with the result of a deliberate live E2E run.
const version = String(JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version);

const { config, files, watchConfig } = createForgeHandsServices();
const tracing = await createTracing(config.mode === 'direct' ? config.tracing : null, console);
if (config.dryRun)
  console.error(
    'WARNING: DRY RUN. Events are judged as usual, but nothing is written to Forgejo or OpenHands (' +
      (config.dryRunRepos.size ? 'only for ' + [...config.dryRunRepos].join(', ') : 'all repositories') +
      ').',
  );
const store = new DeliveryStore(config.dataFile, files);
await store.load();
let dispatcher: Dispatcher | null = null;
let e2e: E2eController | null = null;
if (config.mode === 'direct') {
  const jobs = new JobStore(config.jobsFile, console, files);
  await jobs.load();
  if (config.statusPublic)
    console.error(
      'warning: STATUS_PUBLIC=1, /status, /status.json and /metrics are open to everybody who can reach this port',
    );
  else if (!config.statusToken)
    console.error(
      '/status, /status.json and /metrics are closed: set STATUS_TOKEN to use them, or STATUS_PUBLIC=1 to open them',
    );
  const channels = notifyChannels(config.notify);
  console.log(
    'notifications: ' +
      (channels.length
        ? channels.join(', ') +
          '; immediate: ' +
          (config.notify.immediate.join(', ') || 'none') +
          '; digest: ' +
          (config.notify.digest ? config.notify.digest + ' ' + config.notify.timezone : 'off')
        : 'no channel configured'),
  );
  console.log(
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
  dispatcher = new Dispatcher(config, jobs, fetch, console, Date.now, undefined, tracing);
  // The end-to-end suite (E2E_REPO): off unless a test repository is named. It drives the test repository through the same forge client.
  if (config.e2e.repository || jobs.meta.e2e?.running)
    e2e = new E2eController({
      config,
      forge: createForge(config, createTransport(config, fetch)),
      jobs,
      notifier: dispatcher.notifier,
      version,
      logger: console,
      dropQueued: (repository, number) =>
        dispatcher ? dispatcher.dropQueuedOf(repository, number) : Promise.resolve(0),
      providerHoldOf: (job, now) => dispatcher?.providerHoldOf(job, now),
      quiesce: (repository, tickets, pulls) => dispatcher!.quiesceE2eJobs(repository, tickets, pulls),
      exempt: (repository, number) => dispatcher?.exemptE2eTicket(repository, number),
    });
  await e2e?.recoverInterrupted();
  dispatcher.start().catch((error) => console.error('dispatcher start failed:', error.message));
  e2e?.replaceInterrupted();
}
const server = createApp(config, store, fetch, console, dispatcher, e2e);

const stopConfigWatch = watchConfig();
server.listen(config.port, config.host, () => {
  console.log('ForgeHands (' + config.mode + ' mode) listening on ' + config.host + ':' + config.port);
});
const shutdown = () => {
  stopConfigWatch();
  dispatcher?.stop();
  server.close();
  void tracing.shutdown();
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
