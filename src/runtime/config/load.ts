import { FORGES } from '../../forge/index.ts';
import type { ForgeInstance } from '../../forge/instances.ts';
import type { ForgeKind } from '../../types/forge.ts';
import type { Config, Logger } from '../../types.ts';
import { parseAuditAnchor } from './audit-anchor.ts';
import { parseDirectConfig } from './direct.ts';
import type { FactoryProfiles } from '../../types/factory.ts';
import type { CheckRegistry } from '../extensions.ts';
import { assertFactoryReviews } from './factory-profiles.ts';
import { parseEpicCloseHoldRepos, parseEpicManagedRepos, parseEpicReviewers } from './epics.ts';
import { assertLogicalFactories } from './logical-factories.ts';
import { parseHumanLogin } from './identity.ts';
import { parseLogging } from './logging.ts';
import { statusCookieSecureOf, statusPublicOf } from './operations.ts';
import { REPO, wholeOf } from './primitives.ts';
import { parseReleaseIntake } from './release.ts';
import { parsePriorityLabels, priorityAgingHours, priorityInherit } from './routes.ts';
import { parseScheduleTimezone } from './schedule.ts';
import { parseRepositoryCredentials } from './repository-credentials.ts';
import { assertAgentSecretsNameNoServerSecret, SERVER_SECRET_NAMES } from './server-secrets.ts';
import { parseWorkflows } from './workflows.ts';

/** Settings that only the trusted mounted file can supply. The environment never fills them, so a leftover variable has no effect. */
export type TrustedFileSettings = {
  /** openHands.repositoryCredentials as written in the file, before it is decoded. */
  repositoryCredentials?: unknown;
  /** The forge servers of the file's forges list, as resolveForgeInstances returned them. */
  forgeInstances?: readonly ForgeInstance[];
  /** The factory profiles of the file, checked by parseFactoryProfiles. They narrow the routes of their repositories (agent/factory-routes.ts). */
  factoryProfiles?: FactoryProfiles;
  /** The workflows section as written, with the registry its check stages select from. Checked against the routes of this start. */
  workflows?: { raw: unknown; checks: CheckRegistry };
};

// Fixed secrets of the process: no repository role may use their names or their values.
const FIXED_SECRET_NAMES = [
  'FORGE_TOKEN',
  'FORGE_WEBHOOK_SECRET',
  'FORGEJO_TOKEN',
  'FORGEJO_WEBHOOK_SECRET',
  'OPENHANDS_API_KEY',
  'OPENHANDS_WEBHOOK_SECRET',
  'CONTROL_TOKEN',
  'STATUS_TOKEN',
  'PRIORITY_CONTROL_FORGE_TOKEN',
  'EPIC_REVIEWER_METADATA_TOKEN',
  'AUDIT_ANCHOR_TOKEN',
] as const;

// Builds the map that parseRepositoryCredentials refuses: each reserved binding name with every value it resolves to. The lists come from
// the parsed structures (forge instances, Epic reviewer key secrets and the resolved AGENT_SECRETS), so nothing is parsed twice.
function reservedBindings(
  env: NodeJS.ProcessEnv,
  secretEnv: NodeJS.ProcessEnv,
  instances: readonly ForgeInstance[],
  reviewers: ReadonlyMap<string, { keySecret: string }>,
  agentSecrets: Readonly<Record<string, string>>,
): Map<string, string[]> {
  const reserved = new Map<string, string[]>();
  const reserve = (name: string, ...values: (string | undefined)[]) => {
    const list = reserved.get(name) ?? [];
    for (const value of values) if (value) list.push(value);
    reserved.set(name, list);
  };
  for (const name of FIXED_SECRET_NAMES) reserve(name, env[name], secretEnv[name]);
  for (const instance of instances) {
    reserve(instance.tokenEnv, instance.token);
    reserve(instance.webhookSecretEnv, instance.webhookSecret);
  }
  for (const reviewer of reviewers.values()) reserve(reviewer.keySecret, secretEnv[reviewer.keySecret]);
  // AGENT_SECRETS are stored under their FORGEJO_ alias; both spellings are reserved, so a forge alias cannot be bound either.
  for (const [name, value] of Object.entries(agentSecrets)) {
    reserve(name, value);
    reserve(name.replace(/^FORGEJO_/, 'FORGE_'), value);
  }
  return reserved;
}

// Settings removed in 1.0.0, with what to set instead. One that is still set stops the start: ignoring it would leave the forge unconfigured
// (an old name of the URL, token or secret) or change behaviour unnoticed (a switch that was set to 0).
export const REMOVED: Record<string, string> = {
  FORGEJO_URL: 'set FORGE_URL instead (and FORGE_URL in AGENT_SECRETS: the agent still gets it as FORGEJO_URL)',
  FORGEJO_TOKEN: 'set FORGE_TOKEN instead (and FORGE_TOKEN in AGENT_SECRETS: the agent still gets it as FORGEJO_TOKEN)',
  FORGEJO_WEBHOOK_SECRET: 'set FORGE_WEBHOOK_SECRET instead',
  NOTIFY_TIMEZONE: 'set TZ instead: it is the time zone of the digest and of every other schedule',
  HUMAN_REVIEW_ROUNDS: 'a request for changes of HUMAN_LOGIN always starts a round; remove the variable',
  HANDBACK_HANDLING:
    'a run that hands its ticket back by a comment is always handled as a hand-back; remove the variable',
};

export function loadConfig(
  env: NodeJS.ProcessEnv = process.env,
  _logger: Logger = console,
  secretEnv: NodeJS.ProcessEnv = env,
  trusted: TrustedFileSettings = {},
): Config {
  for (const [name, instead] of Object.entries(REMOVED)) {
    if (env[name] !== undefined && env[name] !== '')
      throw new Error(name + ' was removed in 1.0.0: ' + instead + ' (see docs/UPGRADING.md)');
  }
  const forge = (env.FORGE || 'forgejo').trim().toLowerCase();
  if (!(FORGES as readonly string[]).includes(forge))
    throw new Error('FORGE must be ' + FORGES.slice(0, -1).join(', ') + ' or ' + FORGES.at(-1) + ', not ' + forge);
  const forgeUrl = env.FORGE_URL || undefined;
  const forgeToken = env.FORGE_TOKEN || undefined;
  const forgejoSecret = env.FORGE_WEBHOOK_SECRET || '';
  // The webhook mode (a signed relay to an OpenHands automation) was removed. Its settings stop the start, so an old file is not run quietly
  // in another mode; the loop needs the OpenHands API.
  if (env.OPENHANDS_WEBHOOK_URL || env.OPENHANDS_WEBHOOK_SECRET)
    throw new Error(
      'OPENHANDS_WEBHOOK_URL and OPENHANDS_WEBHOOK_SECRET belong to the webhook mode, which was removed: set OPENHANDS_API_URL and OPENHANDS_API_KEY instead (see docs/UPGRADING.md)',
    );
  if (!env.OPENHANDS_API_URL)
    throw new Error(
      'OPENHANDS_API_URL is required: ForgeHands runs the loop through the OpenHands API (see docs/UPGRADING.md)',
    );
  const allowedRepos = new Set(
    (env.ALLOWED_REPOS || '')
      .split(',')
      .map((value) => value.trim().toLowerCase())
      .filter(Boolean),
  );
  const epicCloseHoldRepos = parseEpicCloseHoldRepos(env.EPIC_CLOSE_HOLD_REPOS, allowedRepos, forge);
  const epicManagedRepos = parseEpicManagedRepos(env.EPIC_MANAGED_REPOS, allowedRepos, forge);
  const { reviewers: epicReviewers, metadataToken: epicReviewerMetadataToken } = parseEpicReviewers(
    env,
    epicManagedRepos,
    forge,
    forgeToken,
    (env.AGENT_SECRETS || '')
      .split(',')
      .map((name) => name.trim())
      .filter(Boolean),
    secretEnv,
  );

  const secretName = 'FORGE_WEBHOOK_SECRET';
  if (forgejoSecret.length < 16) throw new Error(secretName + ' must be at least 16 characters');
  // A GitLab signing token (whsec_<base64>) carries a key of its own: one that does not decode to at least 24 bytes is a copy mistake.
  if (forgejoSecret.startsWith('whsec_')) {
    if (forge !== 'gitlab')
      throw new Error(secretName + ' is a GitLab signing token (whsec_...), but FORGE is ' + forge);
    const body = forgejoSecret.slice('whsec_'.length);
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(body) || Buffer.from(body, 'base64').length < 24)
      throw new Error(
        secretName +
          ' looks like a GitLab signing token but whsec_ is not followed by the base64 of a key of at least 24 bytes',
      );
  }
  if (allowedRepos.size === 0) throw new Error('ALLOWED_REPOS must contain at least one owner/repository');
  for (const repo of allowedRepos) {
    if (!REPO.test(repo)) throw new Error('Invalid ALLOWED_REPOS entry: ' + repo);
  }
  const port = Number(env.PORT || 8080);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('PORT must be a valid TCP port');

  const allowedSenders = env.ALLOWED_SENDERS
    ? new Set(
        env.ALLOWED_SENDERS.split(',')
          .map((value) => value.trim().toLowerCase())
          .filter(Boolean),
      )
    : null;
  // Release admission has its own sender list: HUMAN_LOGIN plus RELEASE_ALLOWED_SENDERS, never ALLOWED_SENDERS.
  const humanLogin = parseHumanLogin(env.HUMAN_LOGIN);
  const release = parseReleaseIntake(env, { humanLogin, forge, allowedRepos, forgeUrl, forgeToken });
  // DRY_RUN=1: events are received and judged as usual, every write (Forgejo and OpenHands) is only logged.
  // DRY_RUN_REPOS narrows it to some repositories; on its own it would silently run live, so it is an error.
  const dryRun = env.DRY_RUN === '1';
  const dryRunRepos = new Set(
    (env.DRY_RUN_REPOS || '')
      .split(',')
      .map((value) => value.trim().toLowerCase())
      .filter(Boolean),
  );
  if (env.DRY_RUN !== undefined && env.DRY_RUN !== '' && env.DRY_RUN !== '0' && !dryRun)
    throw new Error('DRY_RUN must be 1 or 0');
  if (dryRunRepos.size && !dryRun) throw new Error('DRY_RUN_REPOS needs DRY_RUN=1');
  for (const repo of dryRunRepos) {
    if (!allowedRepos.has(repo)) throw new Error('DRY_RUN_REPOS entry ' + repo + ' is not in ALLOWED_REPOS');
  }
  // STATUS_TOKEN protects /status, /status.json and /metrics; without it they are open, as before.
  const statusToken = env.STATUS_TOKEN || null;
  if (statusToken !== null && statusToken.length < 16) throw new Error('STATUS_TOKEN must be at least 16 characters');
  const controlToken = env.CONTROL_TOKEN || null;
  if (controlToken !== null && (controlToken.length < 16 || /\s/.test(controlToken)))
    throw new Error('CONTROL_TOKEN must be at least 16 characters and contain no whitespace');
  if (controlToken !== null && controlToken === statusToken)
    throw new Error('CONTROL_TOKEN must differ from STATUS_TOKEN');
  // Every server secret is refused in AGENT_SECRETS, not only CONTROL_TOKEN: the agents would otherwise hold ForgeHands' own credentials.
  assertAgentSecretsNameNoServerSecret(
    (env.AGENT_SECRETS ?? '')
      .split(',')
      .map((name) => name.trim())
      .filter(Boolean),
  );
  const priorityLoginRaw = env.PRIORITY_CONTROL_LOGIN || '';
  const priorityToken = env.PRIORITY_CONTROL_FORGE_TOKEN || '';
  const priorityLabels = parsePriorityLabels(env.PRIORITY_LABELS);
  const priorityControl =
    priorityLoginRaw || priorityToken
      ? { login: parseHumanLogin(priorityLoginRaw)?.toLowerCase() ?? '', token: priorityToken }
      : null;
  if (
    priorityControl &&
    (forge !== 'forgejo' ||
      !controlToken ||
      !forgeUrl ||
      !forgeToken ||
      !priorityControl.login ||
      priorityControl.login === humanLogin?.toLowerCase() ||
      !allowedSenders ||
      allowedSenders.has(priorityControl.login) ||
      release.releaseAllowedSenders.has(priorityControl.login) ||
      !/^[\x21-\x7e]{16,512}$/.test(priorityControl.token) ||
      [statusToken, controlToken, forgeToken, forgejoSecret, env.OPENHANDS_API_KEY].includes(priorityControl.token) ||
      env.AGENT_SECRETS?.split(',').some((name) => {
        const key = name.trim();
        return key === 'PRIORITY_CONTROL_FORGE_TOKEN' || env[key] === priorityControl.token;
      }) ||
      !priorityLabels.size)
  )
    throw new Error(
      'Queue priority writes need a dedicated Forgejo identity excluded from allowed senders, priority labels, and CONTROL_TOKEN',
    );
  const auditAnchor = parseAuditAnchor(env, {
    forge,
    connected: Boolean(forgeUrl && forgeToken),
    allowedRepos,
    otherSecrets: [
      ...SERVER_SECRET_NAMES.filter((name) => name !== 'AUDIT_ANCHOR_TOKEN').map((name) => env[name]),
      forgeToken,
      ...(env.AGENT_SECRETS ?? '').split(',').map((name) => env[name.trim()]),
      ...[...epicReviewers.values()].map(({ keySecret }) => secretEnv[keySecret]),
      ...(trusted.forgeInstances ?? []).map((instance) => instance.token),
    ],
  });
  const statusPublic = statusPublicOf(env.STATUS_PUBLIC);
  if (statusPublic && statusToken !== null)
    throw new Error(
      'STATUS_PUBLIC=1 opens the status page to everybody, STATUS_TOKEN protects it: set one of them, not both',
    );
  // The status session cookie is Secure on a TLS socket; behind a TLS-terminating proxy the operator sets STATUS_COOKIE_SECURE=1.
  const statusCookieSecure = statusCookieSecureOf(env.STATUS_COOKIE_SECURE);
  const dataFile = env.DATA_FILE || './data/deliveries.json';
  const common = {
    log: parseLogging(env),
    timezone: parseScheduleTimezone(env),
    forge: forge as ForgeKind,
    forgejoSecret,
    allowedRepos,
    allowedSenders,
    statusToken,
    controlToken,
    statusPublic,
    statusCookieSecure,
    dataFile,
    port,
    host: env.HOST || '0.0.0.0',
    timeoutMs: 10000,
    maxBodyBytes: 1024 * 1024,
    dryRun,
    dryRunRepos,
    ...release,
    priorityLabels: parsePriorityLabels(env.PRIORITY_LABELS),
    priorityAgingHours: priorityAgingHours(env.PRIORITY_AGING_HOURS),
    priorityInherit: priorityInherit(env.PRIORITY_INHERIT),
    priorityControl,
    auditAnchor,
    splitDepth: wholeOf(env.SPLIT_DEPTH, 0, 'SPLIT_DEPTH', 10),
  };

  const parsed = parseDirectConfig(env, secretEnv, common, {
    forgeUrl,
    forgeToken,
    humanLogin,
    epicCloseHoldRepos,
    epicManagedRepos,
    epicReviewers,
    epicReviewerMetadataToken,
  });
  if (trusted.factoryProfiles) assertFactoryReviews(trusted.factoryProfiles, parsed);
  if (trusted.factoryProfiles)
    assertLogicalFactories(trusted.factoryProfiles.logicalFactories, {
      allowedRepos: parsed.allowedRepos,
      maxConcurrent: parsed.maxConcurrent,
      maxRunsPerHour: parsed.maxRunsPerHour,
    });
  // A definition that names a missing route, or a route that is not a work route, stops the start here, so it can never reach a run.
  const workflows = trusted.workflows
    ? parseWorkflows(trusted.workflows.raw, { routes: parsed.routes, allowedRepos, checks: trusted.workflows.checks })
    : undefined;
  const direct = {
    ...parsed,
    ...(trusted.factoryProfiles ? { factoryProfiles: trusted.factoryProfiles } : {}),
    ...(workflows ? { workflows } : {}),
  };
  // Absent unless the trusted file sets it: the policy is restart-only and no environment variable can enable it.
  if (trusted.repositoryCredentials === undefined) return direct;
  const reserved = reservedBindings(env, secretEnv, trusted.forgeInstances ?? [], epicReviewers, direct.agentSecrets);
  const repositoryCredentials = parseRepositoryCredentials(trusted.repositoryCredentials, secretEnv, reserved);
  return repositoryCredentials ? { ...direct, repositoryCredentials } : direct;
}
