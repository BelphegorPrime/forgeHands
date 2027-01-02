import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import type { IncomingHttpHeaders, IncomingMessage, Server, ServerResponse } from 'node:http';
import { createServer } from 'node:http';
import { TLSSocket } from 'node:tls';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { CONTROL_ACTOR, controlKey, controlSnapshot } from '../agent/control.ts';
import {
  type LimitOverrides,
  limitsSnapshot,
  readLimitOverrides,
  runtimeLimitSnapshot,
} from '../agent/control-limits.ts';
import { createQueuePriorityOperator } from '../agent/control-priority.ts';
import { buildQueue } from '../agent/queue.ts';
import { isDry } from '../dry.ts';
import { createConfiguredForge, createForge, createTransport } from '../forge/index.ts';
import { ForgeRegistry } from '../forge/instances.ts';
import { decodePositiveForgeNumber } from '../forge/payload-format.ts';
import { gaugeSamples, known, metrics, WEBHOOK_EVENTS } from '../metrics.ts';
import { ArtifactWatch } from '../release/artifact-watch.ts';
import { freshHeldComment, holdHotfixIntent, holdReleaseIntent } from '../release/held-intent.ts';
import { withHotfixStageEvidence } from '../release/hotfix/stage-evidence.ts';
import { releaseRouteOf } from '../release/instance-routing.ts';
import { cacheNpmArtifactStatus } from '../release/npm-status.ts';
import { publishedReleasePlan } from '../release/plan-generator.ts';
import { proposeReleasePlan, recordReleasePlanRequest } from '../release/plan-intake.ts';
import { materializeReleasePlan } from '../release/plan-materialize.ts';
import { readReleasePlanProposal } from '../release/plan-proposal-store.ts';
import { parseReleasePlanRequest } from '../release/plan-request.ts';
import { TicketJournal } from '../release/ticket-journal.ts';
import { handleTicketMerge, ticketForgeOf, unroutedTicketMerge } from '../release/ticket-release.ts';
import type { DeliveryStore } from '../store/deliveries.ts';
import { noTracing } from '../trace.ts';
import type { ForgeEndpoint } from '../types/forge.ts';
import type { Config, DirectConfig, Fetch, ForgeEvent, Logger } from '../types.ts';
import { isBodyEdit, isBranchPush, isPushEvent, isReleasePush } from '../types.ts';
import { type Decoder, decodeRecord, decodeWith } from '../utils/decoder.ts';
import { decodeJsonText } from '../utils/json-decoder.ts';
import { normalizeMergedPull } from '../webhook/merged-pull.ts';
import { answerAudit } from './audit.ts';
import { hasBearerToken, hasStatusSession, hasToken, StatusSessions } from './auth.ts';
import { browserRequest, decodeResolveBody, RESOLVE_BODY_LIMIT, resolveResponse } from './decision-api.ts';
import { decisionPage, humanBlockerItems, parseDecisionQuery } from './decision-inbox.ts';
import type { ServerDispatcher } from './dispatcher-port.ts';
import { DASHBOARD_PAGE_HEADERS, statusPageHeaders } from './html-security-headers.ts';
import { decodeControlAction, decodeLimits } from './request-bodies.ts';
import { createRouteTable, matchRoute, type RouteEntry } from './router.ts';
import { STATUS_STYLE } from './status/render.ts';
import { buildStatus, renderStatus, statusInputsOf } from './status.ts';
import { decideStatusAccess } from './status-auth.ts';
import { attachWebSocket } from './websocket.ts';
import { AuthThrottle } from './throttle.ts';

const json = (res: ServerResponse, status: number, body: unknown): void => {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(JSON.stringify(body));
};

const releaseCommand = '/forgehands release';

function recordFields(value: unknown): Record<string, unknown> {
  const decoded = decodeRecord(value);
  return decoded.ok ? decoded.value : {};
}

type LimitsMutation =
  { overrides: LimitOverrides; minutes: number; reason: string } | { error: Record<string, unknown> };

// The body is the limits schema (request-bodies.ts): only the documented fields, a reason and the minutes. The override values
// are read by readLimitOverrides, which names the allowed range; policy values and environment spellings never reach the scheduler.
function readLimitsMutation(input: unknown, config: DirectConfig): LimitsMutation {
  const decoded = decodeLimits(config.controlToken)(input);
  if (!decoded.ok) return { error: { error: 'invalid_body' } };
  const body = decoded.value;
  try {
    return {
      overrides: readLimitOverrides(body, config),
      minutes: body.expires_in_minutes,
      reason: body.reason,
    };
  } catch (error) {
    // readLimitOverrides names the allowed range and never includes the submitted value.
    return { error: { error: 'invalid_body', message: (error as Error).message } };
  }
}

const dashboardDirectory = fileURLToPath(new URL('../../dashboard/', import.meta.url));
const assetTypes: Record<string, string> = {
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
  '.png': 'image/png',
};

// A prefix match let application/jsonp through, so the media type must end at ';' or the end of the value. A non-string is invalid_type; any other media type is unexpected_value.
const JSON_MEDIA_TYPE = /^application\/json(?:;|$)/i;

export const decodeJsonContentType: Decoder<string> = decodeWith(
  z.string().superRefine((type, ctx) => {
    if (!JSON_MEDIA_TYPE.test(type))
      ctx.addIssue({ code: 'custom', message: 'unexpected_value', params: { decode: 'unexpected_value' } });
  }),
);

// One path segment of word characters, dots and hyphens. A name made only of dots is refused, because "." and ".." name the asset folder or its parent, not a file in it.
const DASHBOARD_ASSET = /^\/assets\/([\w.-]+)$/;

export const decodeDashboardAssetPath: Decoder<string> = decodeWith(
  z.string().transform((path, ctx) => {
    if (path === '/') return 'index.html';
    const asset = DASHBOARD_ASSET.exec(path)?.[1];
    if (asset !== undefined && !/^\.+$/.test(asset)) return asset;
    ctx.addIssue({ code: 'custom', message: 'invalid_format', params: { decode: 'invalid_format' } });
    return z.NEVER;
  }),
);

const openapiPath = fileURLToPath(new URL('../../../openapi.yaml', import.meta.url));

class HttpError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

// Secure on a status cookie comes from the socket only: a client's X-Forwarded-Proto header is not trusted.
function isTlsRequest(req: IncomingMessage): boolean {
  return req.socket instanceof TLSSocket && req.socket.encrypted === true;
}

async function readBody(req: IncomingMessage, limit: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > limit) {
      req.resume();
      throw new HttpError('Payload too large', 413);
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

// Every request route of the server, by name. A route is a method and a path (rou3 matching, see router.ts); the handler checks
// the rest (the token, the body, the switches). The webhook path is added per forge, in createApp.
export type ServerRoute =
  | 'healthz'
  | 'audit'
  | 'decisions'
  | 'decisionsResolve'
  | 'priority'
  | 'controlRead'
  | 'drain'
  | 'pause'
  | 'resume'
  | 'limits'
  | 'statusRevoke'
  | 'openapi'
  | 'page'
  | 'dashboard'
  | 'asset'
  | 'queue'
  | 'status'
  | 'statusJson'
  | 'metrics'
  | 'webhook';

// The audit answers any method itself (405 for the others), so its paths have no method.
const SERVER_ROUTES: readonly RouteEntry<ServerRoute>[] = [
  { method: 'GET', path: '/healthz', data: 'healthz' },
  { method: undefined, path: '/api/audit', data: 'audit' },
  { method: undefined, path: '/api/audit/export', data: 'audit' },
  { method: undefined, path: '/api/audit/replay', data: 'audit' },
  { method: 'GET', path: '/api/decisions', data: 'decisions' },
  { method: 'POST', path: '/api/decisions/resolve', data: 'decisionsResolve' },
  { method: 'GET', path: '/api/control/priority', data: 'priority' },
  { method: 'POST', path: '/api/control/priority', data: 'priority' },
  { method: 'GET', path: '/api/control', data: 'controlRead' },
  { method: 'POST', path: '/api/control/drain', data: 'drain' },
  { method: 'POST', path: '/api/control/pause', data: 'pause' },
  { method: 'POST', path: '/api/control/resume', data: 'resume' },
  { method: 'POST', path: '/api/control/limits', data: 'limits' },
  { method: 'DELETE', path: '/api/control/limits', data: 'limits' },
  { method: 'POST', path: '/api/control/status-sessions/revoke', data: 'statusRevoke' },
  { method: 'GET', path: '/openapi.yaml', data: 'openapi' },
  { method: 'GET', path: '/', data: 'page' },
  { method: 'GET', path: '/api/dashboard', data: 'dashboard' },
  { method: 'GET', path: '/assets/**', data: 'asset' },
  { method: 'GET', path: '/api/queue', data: 'queue' },
  { method: 'GET', path: '/status', data: 'status' },
  { method: 'GET', path: '/status.json', data: 'statusJson' },
  { method: 'GET', path: '/metrics', data: 'metrics' },
];

export function createApp(
  config: Config,
  store: DeliveryStore,
  send: Fetch,
  logger: Logger = console,
  dispatcher: ServerDispatcher | null = null,
  readHotfixStageEvidence = withHotfixStageEvidence,
  controlAuthClock: () => number = Date.now,
): Server {
  const stagingHotfixes = new Set<string>();
  if (!dispatcher) throw new Error('ForgeHands needs its dispatcher');
  // The API description holds no data, so it is served without a token; reading it once here makes a missing file fail at start, not per request.
  let openapi: string;
  try {
    openapi = readFileSync(openapiPath, 'utf8');
  } catch (error) {
    throw new Error(`cannot read ${openapiPath}: ${(error as Error).message}`);
  }
  // Only the webhook half of the forge is used here: the signature check and the event normalization.
  const transport = createTransport(config, send);
  const forge = createForge(config, transport);
  // Each configured server gets its own client with its own token; with one server that is the flat forge, as before. Release and hotfix
  // tickets write through the server that hosts the repository (releaseRouteOf).
  const endpoints = releaseEndpointsOf(config);
  const several = endpoints.length > 1;
  const endpointForges = new ForgeRegistry(endpoints, (instance) =>
    createConfiguredForge(
      { ...config, forge: instance.kind, forgeAccess: { url: instance.url, token: instance.token } },
      send,
    ),
  );
  const ticketForges = new Map(
    endpoints.map((instance) => [instance.name, ticketForgeOf(endpointForges.get(instance.name))] as const),
  );
  // The release ticket state lives in the job ledger; the old `.release-tickets` directory is imported once (docs/UPGRADING.md).
  const ticketJournal = config.releaseTickets
    ? new TicketJournal(dispatcher.jobs, config.dataFile + '.release-tickets')
    : null;
  // The wait for a release's artifact and its deployment proposal (docs/decisions.md): one watch per forge instance, each reading the
  // waits its own instance wrote. Only with release tickets and a dispatcher, whose hand-over it uses.
  const artifactWatches =
    config.releaseTickets && ticketJournal && dispatcher
      ? endpoints.map(
          (instance) =>
            new ArtifactWatch({
              journal: ticketJournal,
              instance: instance.name,
              settingsOf: (repository) => config.releaseRepos.get(repository),
              forge: endpointForges.get(instance.name),
              forgeUrl: instance.url,
              send,
              dry: (repository) => isDry(config, repository),
              // The hand-over is written through the server of this watch, so the human hears of it on the right forge.
              handover: (repository, number, text, reason) => {
                const target = { repository, number, pullRequest: true };
                if (!several) return dispatcher!.handOverTarget(target, text, { reason });
                return dispatcher!.handOverTargetVia(
                  { url: instance.url, token: instance.token },
                  endpointForges.get(instance.name),
                  target,
                  text,
                  { reason },
                );
              },
              logger,
            }),
        )
      : [];
  for (const watch of artifactWatches) watch.start();
  // all: closed tickets older than STATUS_HIDE_DAYS are listed too (the query ?all=1 of the status page and /status.json).
  const status = (all = false) => buildStatus(statusInputsOf(dispatcher!, config as DirectConfig, all));
  const readNpmArtifacts =
    config.forge === 'forgejo' && config.statusToken && config.npmArtifactStatusDirectory
      ? cacheNpmArtifactStatus(config.npmArtifactStatusDirectory)
      : undefined;
  // The status sessions of this process: revoked by the control token (POST /api/control/status-sessions/revoke).
  const sessions = new StatusSessions();
  const authenticateStatus = (req: IncomingMessage, res: ServerResponse): boolean => {
    const decision = decideStatusAccess(
      config,
      { authorization: req.headers.authorization, cookie: req.headers.cookie, tls: isTlsRequest(req) },
      sessions,
    );
    if (!decision.allowed) {
      res.writeHead(decision.status, decision.headers);
      res.end(JSON.stringify(decision.body));
      return false;
    }
    if (decision.setCookie) res.setHeader('set-cookie', decision.setCookie);
    return true;
  };
  // The control bearer is guessable only as slowly as this gate lets it be: failed attempts are counted per socket address (throttle.ts).
  // The throttle is checked before the token, so a refused address gets the same answer whether its token was right or not.
  const authThrottle = new AuthThrottle(controlAuthClock);
  const authenticateControl = (req: IncomingMessage, res: ServerResponse, token: string): boolean => {
    const address = req.socket.remoteAddress ?? '';
    const wait = authThrottle.refusal(address);
    if (wait !== null) {
      res.setHeader('Retry-After', String(wait));
      json(res, 429, { error: 'too_many_attempts' });
      return false;
    }
    if (!hasBearerToken(req.headers.authorization, token)) {
      authThrottle.recordFailure(address);
      res.setHeader('WWW-Authenticate', 'Bearer');
      json(res, 401, { error: 'unauthorized' });
      return false;
    }
    authThrottle.recordSuccess(address);
    return true;
  };
  const priorityOperator = dispatcher ? createQueuePriorityOperator(config, dispatcher, send) : null;
  const routes = createRouteTable<ServerRoute>([
    ...SERVER_ROUTES,
    { method: 'POST', path: forge.webhookPath, data: 'webhook' },
  ]);
  const server = createServer(async (req, res) => {
    const pathname = req.url?.split('?')[0] ?? '';
    // rou3 reads an empty path as `/`, so a request without a path matches no route.
    const route = pathname ? matchRoute(routes, req.method, pathname) : undefined;
    if (route === 'healthz') {
      return json(res, 200, { status: 'ok' });
    }
    if (route === 'audit') {
      // The private audit timeline has its own gate (see audit.ts): it is never served by public status.
      if (!dispatcher) return json(res, 404, { error: 'not_found' });
      const search = req.url?.includes('?') ? req.url.slice(req.url.indexOf('?') + 1) : '';
      const answer = answerAudit(
        { config, sessions, snapshot: () => dispatcher.jobs.auditSnapshot(), now: () => dispatcher.now() },
        {
          method: req.method ?? '',
          pathname,
          search,
          authorization: req.headers.authorization,
          cookie: req.headers.cookie,
          tls: isTlsRequest(req),
        },
      );
      if (answer) {
        res.writeHead(answer.status, answer.headers);
        return res.end(answer.body);
      }
    }
    // The decision inbox list: the status token or session reads it, never a control token (decision-inbox.ts). Off, the route does not exist.
    if (route === 'decisions') {
      if (!dispatcher || !config.decisionInbox) return json(res, 404, { error: 'not_found' });
      if (!authenticateStatus(req, res)) return;
      const search = req.url?.includes('?') ? req.url.slice(req.url.indexOf('?') + 1) : '';
      const query = parseDecisionQuery(search);
      if (!query.ok) return json(res, 400, { error: query.error });
      const records = dispatcher.jobs.listDecisions();
      const now = dispatcher.now();
      const blockers = humanBlockerItems(config, dispatcher.jobs, records, now);
      return json(res, 200, decisionPage(config, records, query.query, now, blockers));
    }
    // The operator's answer to a decision: the control bearer only, never the status token or a browser session (decision-api.ts).
    if (route === 'decisionsResolve') {
      if (!dispatcher || !config.decisionInbox || !config.controlToken || config.forge !== 'forgejo')
        return json(res, 404, { error: 'not_found' });
      if (!authenticateControl(req, res, config.controlToken)) return;
      if (browserRequest({ origin: req.headers.origin, 'sec-fetch-site': req.headers['sec-fetch-site'] as string }))
        return json(res, 403, { error: 'forbidden_origin' });
      if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json')
        return json(res, 400, { error: 'expected_json' });
      if (Number(req.headers['content-length']) > RESOLVE_BODY_LIMIT) {
        req.resume();
        return json(res, 413, { error: 'invalid_body' });
      }
      let raw: Buffer;
      try {
        raw = await readBody(req, RESOLVE_BODY_LIMIT);
      } catch (error) {
        return json(res, error instanceof HttpError ? error.status : 400, { error: 'invalid_body' });
      }
      // A reason that names a credential of this server is refused: the forge token and the status and control tokens are the ones it knows.
      const secrets = [
        config.controlToken,
        config.statusToken,
        config.forgeAccess?.token,
        ...endpoints.flatMap((instance) => [instance.token, instance.webhookSecret]),
      ].filter((value): value is string => typeof value === 'string' && value.length > 0);
      const body = decodeResolveBody(raw.toString('utf8'), secrets);
      if (!body.ok) return json(res, 400, { error: body.error });
      const outcome = await dispatcher.resolveDecision(body.input, { type: 'control_token' });
      const answer = resolveResponse(config, outcome, dispatcher.now());
      return json(res, answer.status, answer.body);
    }
    if (route === 'priority') {
      if (!priorityOperator || !config.controlToken) return json(res, 404, { error: 'not_found' });
      if (!authenticateControl(req, res, config.controlToken)) return;
      if (req.method === 'GET') return json(res, 200, priorityOperator.capability);
      if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json')
        return json(res, 400, { error: 'expected_json' });
      let raw: Buffer;
      const limit = 8192;
      if (Number(req.headers['content-length']) > limit) {
        req.resume();
        return json(res, 413, { error: 'invalid_body' });
      }
      try {
        raw = await readBody(req, limit);
      } catch (error) {
        return json(res, error instanceof HttpError ? error.status : 400, { error: 'invalid_body' });
      }
      const input = decodeJsonText(raw.toString('utf8'));
      if (!input.ok) return json(res, 400, { error: 'invalid_priority_request' });
      const result = await priorityOperator.change(input.value);
      return json(res, result.status, result.body);
    }

    // Ends every status session. The control bearer only: a status token or a session cookie is refused, so a viewer cannot end the others.
    if (route === 'statusRevoke') {
      if (!config.controlToken) return json(res, 404, { error: 'not_found' });
      if (!hasBearerToken(req.headers.authorization, config.controlToken)) {
        res.setHeader('WWW-Authenticate', 'Bearer');
        return json(res, 401, { error: 'unauthorized' });
      }
      // The route takes no body; drain one from a caller that sent it anyway.
      req.resume();
      sessions.revoke();
      logger.log?.('Status sessions revoked by the control token');
      return json(res, 200, { status_sessions: 'revoked' });
    }

    const controlRead = route === 'controlRead';
    const controlAction =
      route === 'drain' ? 'drain' : route === 'pause' ? 'pause' : route === 'resume' ? 'resume' : null;
    const limitsAction = route === 'limits';
    if (controlRead || controlAction || limitsAction) {
      if (!config.controlToken || !dispatcher) return json(res, 404, { error: 'not_found' });
      if (!authenticateControl(req, res, config.controlToken)) return;
      if (limitsAction && req.method === 'DELETE') {
        // Clearing takes no request body; drain one from a caller that sent it anyway before answering.
        req.resume();
        try {
          await dispatcher.changeLimits(null, 0, 'Cleared by control API');
          return json(res, 200, limitsSnapshot(config, dispatcher.jobs, dispatcher.now()));
        } catch {
          logger.error('Control limits could not be saved');
          return json(res, 500, { error: 'control_write_failed' });
        }
      }
      if (controlAction || limitsAction) {
        if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json')
          return json(res, 400, { error: 'expected_json' });
        let raw: Buffer;
        if (Number(req.headers['content-length']) > config.maxBodyBytes) {
          req.resume();
          return json(res, 413, { error: 'invalid_body' });
        }
        try {
          raw = await readBody(req, config.maxBodyBytes);
        } catch (error) {
          return json(res, error instanceof HttpError ? error.status : 400, { error: 'invalid_body' });
        }
        const decoded = decodeJsonText(raw.toString('utf8'));
        if (limitsAction) {
          const mutation = readLimitsMutation(decoded.ok ? decoded.value : null, config);
          if ('error' in mutation) {
            await dispatcher.recordControlRefusal('limits_set');
            return json(res, 400, mutation.error);
          }
          try {
            await dispatcher.changeLimits(mutation.overrides, mutation.minutes, mutation.reason);
            return json(res, 200, limitsSnapshot(config, dispatcher.jobs, dispatcher.now()));
          } catch {
            logger.error('Control limits could not be saved');
            return json(res, 500, { error: 'control_write_failed' });
          }
        }
        if (!controlAction) return json(res, 404, { error: 'not_found' });
        const action = decodeControlAction(config.controlToken)(decoded.ok ? decoded.value : null);
        if (!action.ok) {
          await dispatcher.recordControlRefusal(controlAction);
          return json(res, 400, { error: 'invalid_body' });
        }
        const { reason, repository, route } = action.value;
        const repo = repository?.trim().toLowerCase() ?? '';
        const label = route ?? '';
        if (
          (repository !== undefined && !config.allowedRepos.has(repo)) ||
          (route !== undefined && !config.routes.has(label))
        ) {
          await dispatcher.recordControlRefusal(controlAction);
          return json(res, 400, { error: 'invalid_scope' });
        }
        const scope = repo ? { repository: repo } : label ? { route: label } : {};
        try {
          await dispatcher.changeControl(controlAction, scope, reason);
        } catch {
          logger.error('Control action could not be saved');
          return json(res, 500, { error: 'control_write_failed' });
        }
        logger.log?.('Control action saved', {
          time: new Date().toISOString(),
          action: controlAction,
          scope: controlKey(scope),
          actor: CONTROL_ACTOR,
          reason,
        });
      }
      return json(res, 200, {
        scopes: controlSnapshot(dispatcher.jobs),
        runtime_limits: runtimeLimitSnapshot(config, dispatcher.jobs, dispatcher.now()),
      });
    }
    if (route === 'openapi') {
      res.writeHead(200, {
        'content-type': 'application/yaml; charset=utf-8',
        'cache-control': 'no-store',
      });
      res.end(openapi);
      return;
    }
    // rou3 reads an empty path as `/`, so a request without a path is not matched.
    if (dispatcher && (route === 'page' || route === 'dashboard' || route === 'asset')) {
      if (!authenticateStatus(req, res)) return;
      if (route === 'dashboard') return json(res, 200, status());
      const decodedAsset = decodeDashboardAssetPath(pathname);
      if (!decodedAsset.ok) return json(res, 404, { error: 'not_found' });
      const asset = decodedAsset.value;
      try {
        const body = await readFile(
          asset === 'index.html' ? join(dashboardDirectory, asset) : join(dashboardDirectory, 'assets', asset),
        );
        res.writeHead(200, {
          'content-type':
            asset === 'index.html'
              ? 'text/html; charset=utf-8'
              : assetTypes[asset.slice(asset.lastIndexOf('.'))] || 'application/octet-stream',
          'cache-control': asset === 'index.html' ? 'no-store' : 'public, max-age=31536000, immutable',
          ...(asset === 'index.html' ? DASHBOARD_PAGE_HEADERS : {}),
        });
        return res.end(body);
      } catch {
        return json(res, 404, { error: 'not_found' });
      }
    }
    // Read only views of the work in flight (direct mode): /status for people, /status.json for tools, /metrics for Prometheus.
    const showAll = /(?:^|&)all=1(?:&|$)/.test(req.url?.split('?')[1] || '');
    if (route === 'queue' && dispatcher) {
      if (!authenticateStatus(req, res)) return;
      const selection = new URLSearchParams(req.url?.split('?').slice(1).join('?')).getAll('repository');
      if (selection.length !== 1 || !selection[0]) return json(res, 400, { error: 'repository_required' });
      const repository = selection[0].toLowerCase();
      if (!config.allowedRepos.has(repository)) return json(res, 404, { error: 'unknown_repository' });
      return json(res, 200, buildQueue(dispatcher, repository, dispatcher.now()));
    }

    if ((route === 'status' || route === 'statusJson' || route === 'metrics') && dispatcher) {
      // With STATUS_TOKEN: `Authorization: Bearer <token>`, or basic auth with the token as password (so that a browser can open it).
      if (!authenticateStatus(req, res)) return;
      const npmArtifacts = await readNpmArtifacts?.();
      if (route === 'metrics') {
        res.writeHead(200, {
          'content-type': 'text/plain; version=0.0.4; charset=utf-8',
          'cache-control': 'no-store',
        });
        return res.end(
          metrics.render([
            ...gaugeSamples(
              config as DirectConfig,
              dispatcher.jobs,
              dispatcher.scheduler.cooldowns,
              dispatcher.now(),
              dispatcher.workspace.enabled ? dispatcher.workspace : null,
              dispatcher.idleReporter.idleState(),
            ),
            ...(npmArtifacts
              ? [
                  {
                    name: 'forgehands_npm_artifact_journal_available',
                    labels: {},
                    value: npmArtifacts.state === 'observed' ? 1 : 0,
                  },
                ]
              : []),
            ...(npmArtifacts?.state === 'observed'
              ? [
                  {
                    name: 'forgehands_npm_artifact_releases',
                    labels: { result: 'verified' },
                    value: npmArtifacts.verified,
                  },
                  {
                    name: 'forgehands_npm_artifact_releases',
                    labels: { result: 'blocked' },
                    value: npmArtifacts.blocked,
                  },
                ]
              : []),
          ]),
        );
      }
      const snapshot = { ...status(showAll), ...(npmArtifacts ? { npm_artifacts: npmArtifacts } : {}) };
      if (route === 'statusJson') return json(res, 200, snapshot);
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        ...statusPageHeaders(STATUS_STYLE),
      });
      return res.end(renderStatus(snapshot));
    }
    if (route !== 'webhook') {
      return json(res, 404, { error: 'not_found' });
    }
    if (!decodeJsonContentType(String(req.headers['content-type'] || '')).ok) {
      return json(res, 415, { error: 'expected_json' });
    }
    const delivered = (result: string) =>
      metrics.inc('forgehands_webhook_deliveries_total', {
        event: known(forge.eventName(req.headers), WEBHOOK_EVENTS),
        result,
      });
    let raw;
    try {
      raw = await readBody(req, config.maxBodyBytes);
    } catch (error) {
      return json(res, error.status || 400, { error: 'invalid_body' });
    }
    // The flat secret is always accepted, as with one server. With several, the server whose own secret verifies the delivery is its origin.
    const flatSigned = forge.verifyWebhook(config.forgejoSecret, raw, req.headers);
    const origin = several ? signingServer(endpointForges, endpoints, raw, req.headers) : null;
    if (!flatSigned && origin === null) {
      delivered('rejected_signature');
      return json(res, 401, { error: 'invalid_signature' });
    }
    // Only the flat server reaches the ordinary path, which writes through the flat forge. It is known by its secret and address, not by
    // its name in the list; a listed server at another address that shares the flat secret is not the flat server.
    const flatOrigin = flatSigned && (origin === null || isFlatServer(origin, config));
    const eventForge = origin && !flatOrigin ? endpointForges.get(origin.name) : forge;
    const decodedBody = decodeJsonText(raw.toString('utf8'));
    if (!decodedBody.ok) return json(res, 400, { error: 'invalid_json' });
    const body = decodedBody.value;
    const event = eventForge.eventName(req.headers);
    // Any other server gets its release merges and nothing else, so an event of it starts nothing.
    if (!flatOrigin) {
      const releaseMerge =
        event === 'pull_request' && config.releaseTickets && ticketJournal
          ? normalizeMergedPull(body, config.allowedRepos)
          : null;
      if (!releaseMerge) {
        delivered('ignored');
        return json(res, 202, { status: 'ignored' });
      }
    }
    // After HMAC verification, drop label and audit-comment echoes from the dedicated control identity before
    // normal trigger discovery and label attribution. Its capability is not general event admission.
    if (config.priorityControl && (event === 'issues' || event === 'issue_comment')) {
      const row = recordFields(body);
      const actor = recordFields(row.sender).login;
      if (
        typeof actor === 'string' &&
        actor.toLowerCase() === config.priorityControl.login &&
        (event === 'issue_comment' ||
          ['label_updated', 'labeled', 'unlabeled', 'label_cleared'].includes(String(row.action)))
      ) {
        delivered('ignored');
        return json(res, 202, { status: 'ignored' });
      }
    }

    // Reserve this command before ordinary comment routing so it cannot restart an issue while the feature is off.
    // The release and hotfix flow is Forgejo-only (FORGEJO_RELEASE_*): it reads Forgejo's own statuses and reviews, so it checks the forge by name.
    const releasePayload = config.forge === 'forgejo' && event === 'issue_comment' ? recordFields(body) : {};
    const commentFields = recordFields(releasePayload.comment);
    const commandBody = commentFields.body;
    const planCommand = typeof commandBody === 'string' && /^\/forgehands[ \t]+plan(?:\s|$)/.test(commandBody.trim());
    const planSelection =
      typeof commandBody === 'string' &&
      /^\/forgehands plan select [a-f0-9]{64} f[1-9]\d?(?:,f[1-9]\d?)*$/.test(commandBody) &&
      !/[\r\n]/.test(commandBody) &&
      commandBody.length <= 200;
    if (typeof commandBody === 'string' && (planCommand || commandBody.trim() === releaseCommand)) {
      const repositoryName = recordFields(releasePayload.repository).full_name;
      const repository = typeof repositoryName === 'string' ? repositoryName.toLowerCase() : '';
      const issueFields = recordFields(releasePayload.issue);
      const issue = decodePositiveForgeNumber(issueFields.number);
      const commentId = decodePositiveForgeNumber(commentFields.id);
      const authorLogin = recordFields(commentFields.user).login;
      const senderLogin = recordFields(releasePayload.sender).login;
      const author = typeof authorLogin === 'string' ? authorLogin.toLowerCase() : '';
      const sender = typeof senderLogin === 'string' ? senderLogin.toLowerCase() : '';
      if (
        (planCommand ? config.releasePlanFrom == null : !config.releaseCommandRecord) ||
        releasePayload.action !== 'created' ||
        (planCommand ? commandBody !== proposeReleasePlan && !planSelection : commandBody !== releaseCommand) ||
        issueFields.state !== 'open' ||
        issueFields.pull_request != null ||
        releasePayload.pull_request != null ||
        (releasePayload.is_pull !== undefined && releasePayload.is_pull !== false) ||
        !issue.ok ||
        !commentId.ok ||
        !config.allowedRepos.has(repository) ||
        ![...config.releaseRepos.keys()].some((name) => name.toLowerCase() === repository) ||
        !author ||
        author !== sender ||
        !config.releaseAllowedSenders.has(author) ||
        (config.allowedSenders !== null && !config.allowedSenders.has(author))
      ) {
        delivered('ignored');
        return json(res, 202, { status: 'ignored' });
      }

      const id = forge.deliveryId(req.headers, raw, event);
      if (isDry(config, repository)) {
        delivered('accepted');
        return json(res, 202, { status: 'dry_run', delivery_id: id });
      }

      if (planCommand) {
        const createdAt = freshHeldComment(commentFields.created_at, config.releasePlanFrom!, Date.now());
        if (createdAt === null) {
          delivered('ignored');
          return json(res, 202, { status: 'ignored' });
        }
        try {
          const directory = config.dataFile + '.release-plans';
          if (planSelection) {
            const parent = await forge.getIssue(repository, issue.value);
            if (
              parent?.number !== issue.value ||
              parent.state !== 'open' ||
              parent.pull_request != null ||
              !parent.body
            ) {
              delivered('ignored');
              return json(res, 409, { status: 'release_plan_parent_unverified' });
            }
            const request = parseReleasePlanRequest(parent.body);
            if (request.status !== 'parsed') {
              delivered('ignored');
              return json(res, 409, request);
            }
            const proposal = await readReleasePlanProposal(directory, repository, issue.value, request.request);
            if (proposal.status !== 'proposed') {
              delivered('ignored');
              return json(res, 409, proposal);
            }
            if (
              config.releasePlanProfile &&
              !(await publishedReleasePlan(directory, repository, issue.value, proposal.digest))
            ) {
              delivered('ignored');
              return json(res, 409, { status: 'release_plan_proposal_not_published' });
            }
            // A forge without milestones cannot hold a release plan; refuse before any write.
            if (!forge.ensureMilestone || !forge.createMilestonedIssue)
              return json(res, 409, { status: 'release_plan_forge_unsupported' });
            // Bound once, so the calls keep the forge as `this`.
            const ensureMilestone = forge.ensureMilestone.bind(forge);
            const createMilestonedIssue = forge.createMilestonedIssue.bind(forge);
            const result = await materializeReleasePlan({
              directory,
              enabled: true,
              dryRun: false,
              bound: proposal,
              signedSelection: { repository, issue: issue.value, body: commandBody },
              proposeNextMajor: config.releaseBreakingMajorProposal === true,
              forge: {
                ensureMilestone,
                createMilestonedIssue,
                async readParent(repo, number) {
                  const value = await forge.getIssue(repo, number);
                  const fresh = typeof value?.body === 'string' && parseReleasePlanRequest(value.body);
                  const unchanged =
                    fresh &&
                    fresh.status === 'parsed' &&
                    JSON.stringify(fresh.request) === JSON.stringify(request.request);
                  return {
                    number: value?.number,
                    state: unchanged && value?.state === 'open' ? 'open' : 'closed',
                    pull_request: value?.pull_request,
                  };
                },
                async dependencies(repo, number) {
                  return (await forge.dependencies(repo, number))
                    .filter((entry) => entry?.dependencyRepository === repo)
                    .map((entry) => entry.number);
                },
                addDependency: (repo, number, dependency) => forge.addDependency(repo, number, dependency),
              },
            });
            delivered(result.status === 'materialized' ? 'accepted' : 'ignored');
            return json(res, result.status === 'materialized' ? 200 : 409, result);
          }
          const outcome = await recordReleasePlanRequest(
            directory,
            { repository, issue: issue.value, commentId: commentId.value, author, createdAt },
            (repo, number) => forge.getIssue(repo, number),
          );
          if (
            config.releasePlanProfile &&
            dispatcher &&
            (outcome.status === 'recorded' || outcome.status === 'duplicate')
          ) {
            const queued = await dispatcher.enqueueReleasePlanAgent(repository, issue.value);
            delivered(queued === 'queued' ? 'accepted' : 'duplicate');
            return json(res, queued === 'queued' ? 202 : 200, {
              status: queued === 'queued' ? 'proposal_requested' : queued,
            });
          }
          delivered(
            outcome.status === 'duplicate' ? 'duplicate' : outcome.status === 'recorded' ? 'accepted' : 'ignored',
          );
          return json(res, outcome.status === 'recorded' ? 202 : outcome.status === 'duplicate' ? 200 : 409, outcome);
        } catch {
          delivered('failed');
          logger.error('Forgejo release plan request could not be verified and saved');
          return json(res, 503, { error: 'release_plan_request_unavailable' });
        }
      }

      // The signed comment identity, not a mutable delivery header, is the receipt key. No job consumes this marker.
      const key = 'forgejo-release-comment:' + repository + ':' + issue.value + ':' + commentId.value;
      if (store.inflight.has(key)) {
        delivered('failed');
        return json(res, 503, { error: 'delivery_in_progress' });
      }
      if (store.acquire(key) === 'completed') {
        delivered('duplicate');
        return json(res, 200, { status: 'duplicate', delivery_id: id });
      }
      if (config.releaseProposalFrom != null) {
        try {
          const createdAt = freshHeldComment(commentFields.created_at, config.releaseProposalFrom, Date.now());
          if (createdAt === null) {
            delivered('ignored');
            return json(res, 202, { status: 'ignored' });
          }
          const branch = (await forge.getRepository?.(repository))?.default_branch;
          if (!branch || !/^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,127}$/.test(branch) || !forge.dispatchReleaseProposal) {
            delivered('failed');
            return json(res, 503, { error: 'release_proposal_unavailable' });
          }
          // Keep the reservation even on an uncertain dispatch. Do not send a second external intent
          // after a timeout or restart; the operator can inspect Forgejo before making a new request.
          try {
            await store.mark(key);
          } catch {
            store.records.delete(key);
            delivered('failed');
            return json(res, 503, { error: 'release_proposal_unavailable' });
          }
          try {
            await forge.dispatchReleaseProposal(repository, branch, {
              issue: issue.value,
              commentId: commentId.value,
              author,
              createdAt,
            });
          } catch {
            delivered('failed');
            logger.error('Forgejo RC proposal dispatch was not confirmed');
            return json(res, 503, { error: 'release_proposal_dispatch_unconfirmed' });
          }
          delivered('accepted');
          return json(res, 202, { status: 'proposal_dispatched', delivery_id: id });
        } catch {
          delivered('failed');
          return json(res, 503, { error: 'release_proposal_unavailable' });
        } finally {
          store.release(key);
        }
      }
      if (config.releaseHoldFrom != null) {
        try {
          const createdAt = freshHeldComment(commentFields.created_at, config.releaseHoldFrom, Date.now());
          if (createdAt === null) {
            delivered('ignored');
            return json(res, 202, { status: 'ignored' });
          }
          const held = await holdReleaseIntent(config.dataFile + '.release-holds', {
            repository,
            issue: issue.value,
            commentId: commentId.value,
            author,
            createdAt,
          });
          delivered(held === 'already_held' ? 'duplicate' : 'accepted');
          return json(res, held === 'repository_has_hold' ? 409 : held === 'already_held' ? 200 : 202, {
            status: held,
            delivery_id: id,
          });
        } catch {
          delivered('failed');
          logger.error('Forgejo release hold could not be saved');
          return json(res, 503, { error: 'release_hold_unavailable' });
        } finally {
          store.release(key);
        }
      }
      try {
        await store.mark(key);
        delivered('accepted');
        return json(res, 202, { status: 'recorded', delivery_id: id });
      } catch {
        store.records.delete(key);
        delivered('failed');
        logger.error('Forgejo release command receipt could not be saved');
        return json(res, 500, { error: 'enqueue_failed' });
      } finally {
        store.release(key);
      }
    }
    // A hotfix command must never fall through to ordinary issue restart, even when disabled or malformed.
    if (typeof commandBody === 'string' && /^\/forgehands\s+hotfix\b/i.test(commandBody.trim())) {
      const base = /^\/forgehands hotfix ((?:release\/\d+\.\d+|v\d+\.\d+\.\d+))$/.exec(commandBody)?.[1];
      const repositoryName = recordFields(releasePayload.repository).full_name;
      const repository = typeof repositoryName === 'string' ? repositoryName.toLowerCase() : '';
      const issueFields = recordFields(releasePayload.issue);
      const issue = decodePositiveForgeNumber(issueFields.number);
      const commentId = decodePositiveForgeNumber(commentFields.id);
      const authorLogin = recordFields(commentFields.user).login;
      const senderLogin = recordFields(releasePayload.sender).login;
      const human = config.humanLogin?.toLowerCase();
      const createdAt =
        config.hotfixHoldFrom == null
          ? null
          : freshHeldComment(commentFields.created_at, config.hotfixHoldFrom, Date.now());
      if (
        !base ||
        base.length > 64 ||
        /(?:^|[/.v])0\d/.test(base) ||
        createdAt === null ||
        releasePayload.action !== 'created' ||
        issueFields.state !== 'open' ||
        issueFields.pull_request != null ||
        releasePayload.pull_request != null ||
        (releasePayload.is_pull !== undefined && releasePayload.is_pull !== false) ||
        !issue.ok ||
        !commentId.ok ||
        !config.allowedRepos.has(repository) ||
        ![...config.releaseRepos.keys()].some((name) => name.toLowerCase() === repository) ||
        !human ||
        typeof authorLogin !== 'string' ||
        authorLogin.toLowerCase() !== human ||
        typeof senderLogin !== 'string' ||
        senderLogin.toLowerCase() !== human ||
        (config.allowedSenders !== null && !config.allowedSenders.has(human))
      ) {
        delivered('ignored');
        return json(res, 202, { status: 'ignored' });
      }

      const id = forge.deliveryId(req.headers, raw, event);
      if (isDry(config, repository)) {
        delivered('accepted');
        return json(res, 202, { status: 'dry_run', delivery_id: id });
      }

      try {
        const held = await holdHotfixIntent(
          config.dataFile + '.hotfix-holds',
          { repository, issue: issue.value, commentId: commentId.value, author: human, createdAt },
          base,
        );
        let staging: string | undefined;
        if (
          dispatcher &&
          config.forgeAccess &&
          held !== 'repository_has_hold' &&
          config.hotfixStageRoute &&
          config.hotfixStageFrom != null &&
          createdAt > config.hotfixStageFrom &&
          forge.releaseByTag
        ) {
          const label = config.hotfixStageRoute;
          // Bound concurrent Git reads across repos; another delivery can only reconcile the same hold.
          if (stagingHotfixes.has(repository) || stagingHotfixes.size >= 2) {
            staging = 'busy';
          } else {
            stagingHotfixes.add(repository);
            try {
              const result = await readHotfixStageEvidence(
                {
                  origin: config.forgeAccess.url,
                  token: config.forgeAccess.token,
                  repository,
                  base,
                  forge: { releaseByTag: forge.releaseByTag.bind(forge) },
                },
                (evidence) =>
                  dispatcher.stageHeldHotfix(
                    { repository, issue: issue.value, commentId: commentId.value, evidence },
                    label,
                  ),
              );
              staging = result.status;
            } catch {
              staging = 'unverified';
            } finally {
              stagingHotfixes.delete(repository);
            }
          }
        }
        delivered(held === 'already_held' ? 'duplicate' : 'accepted');
        return json(res, held === 'repository_has_hold' ? 409 : held === 'already_held' ? 200 : 202, {
          status: held,
          delivery_id: id,
          ...(staging ? { staging } : {}),
        });
      } catch {
        delivered('failed');
        logger.error('Forgejo hotfix hold could not be saved');
        return json(res, 503, { error: 'release_hold_unavailable' });
      }
    }
    // A comment is no label event: the label memory of the issue is left alone (a comment on a pull request carries the pull request's labels).
    const isComment = event === 'issue_comment';
    const previousLabels = !isComment ? dispatcher!.labelsBefore(body, config.allowedRepos) : null;
    const remember = () => {
      if (!isComment) dispatcher!.recordLabels(body, config.allowedRepos);
    };
    const routeLabels = (kind: string) =>
      [...config.routes].filter(([, route]) => (route.kind || 'issue') === kind).map(([label]) => label);
    // Release authorization must come from the adapter's exact native addition evidence, not from
    // the generic label cache. Keep its discovery separate so a snapshot cannot mask an ordinary trigger.
    const releaseLabels = routeLabels('release');
    if (
      releaseLabels.length &&
      (event === 'issues' || event === 'issue_label' || event === 'Issue Hook' || event === 'Confidential Issue Hook')
    ) {
      const candidate = forge.normalizeEvent(event, body, config.allowedRepos, releaseLabels, { labelEvents: true });
      if (candidate?.type === 'issues.labeled' && candidate.label && candidate.native_label_added === candidate.label) {
        const repository = candidate.repository.full_name;
        const id = forge.deliveryId(req.headers, raw, event);
        const key = repository.toLowerCase() + ':' + id;
        const state = store.acquire(key);
        if (state === 'completed') {
          delivered('duplicate');
          return json(res, 200, { status: 'duplicate', delivery_id: id });
        }
        if (state === 'inflight') {
          delivered('failed');
          return json(res, 503, { error: 'delivery_in_progress' });
        }
        try {
          const login = candidate.sender.login;
          const status = isDry(config, repository)
            ? 'dry_run'
            : (
                await dispatcher!.enqueueRelease(
                  candidate,
                  {
                    repository,
                    issue: candidate.issue.number,
                    label: candidate.label,
                    login: typeof login === 'string' ? login.toLowerCase() : '',
                    deliveryId: id,
                  },
                  // The denial path marks the receipt before it can make either best-effort write.
                  () => store.mark(key),
                )
              ).status;
          remember();
          if (status !== 'release_denied') await store.mark(key);
          delivered(status === 'release_ignored' || status === 'release_not_confirmed' ? 'ignored' : 'accepted');
          return json(res, 202, { status, delivery_id: id });
        } catch {
          delivered('failed');
          logger.error('Release label admission could not be saved');
          return json(res, 500, { error: 'enqueue_failed' });
        } finally {
          store.release(key);
        }
      }
    }
    // A merged pull request with a release or hotfix label is a ticket trigger. Other merges take the ordinary path below, which ignores them.
    if (config.releaseTickets && ticketJournal && event === 'pull_request') {
      const merged = normalizeMergedPull(body, config.allowedRepos);
      if (merged) {
        const id = eventForge.deliveryId(req.headers, raw, event);
        // Deliveries of several servers are kept apart: the same delivery id on two servers is two deliveries.
        const key = (origin && !flatOrigin ? origin.name + ':' : '') + merged.repository + ':' + id;
        const state = store.acquire(key);
        if (state === 'completed') {
          delivered('duplicate');
          return json(res, 200, { status: 'duplicate', delivery_id: id });
        }
        if (state === 'inflight') {
          delivered('failed');
          return json(res, 503, { error: 'delivery_in_progress' });
        }
        try {
          const labels = {
            releaseLabel: config.releaseTickets.releaseLabel,
            hotfixLabel: config.releaseTickets.hotfixLabel,
          };
          let route = releaseRouteOf(
            merged.repository,
            ticketForges,
            config.repositoryInstanceRouting?.bindings ?? new Map(),
          );
          // A delivery signed by one server may release only on the server that hosts the repository.
          if (route.ok && several && route.instance !== origin?.name)
            route = { ok: false, reason: 'webhook_origin_mismatch' };
          const outcome = route.ok
            ? await handleTicketMerge({
                merge: merged,
                settings: config.releaseRepos.get(merged.repository),
                labels,
                releaseAllowedSenders: config.releaseAllowedSenders,
                allowedSenders: config.allowedSenders,
                forge: route.forge,
                journal: ticketJournal,
                instance: route.instance,
                dry: isDry(config, merged.repository),
                logger,
              })
            : unroutedTicketMerge(merged, labels, route.reason);
          if (!route.ok && outcome.status === 'blocked') logger.error('Release ticket refused: ' + route.reason);
          remember();
          await store.mark(key);
          delivered(outcome.status === 'released' || outcome.status === 'already_released' ? 'accepted' : 'ignored');
          return json(res, 202, { status: outcome.status, reason: outcome.reason, delivery_id: id });
        } catch {
          delivered('failed');
          logger.error('Release ticket merge failed');
          return json(res, 500, { error: 'ticket_failed' });
        } finally {
          store.release(key);
        }
      }
    }
    const normalized = forge.normalizeEvent(
      event,
      body,
      config.allowedRepos,
      // The operator label is a trigger too, so that an operator ticket is seen (and told about) once; no run starts on it (agent/operator.ts).
      [...routeLabels('issue'), config.operatorLabel],
      {
        labelEvents: true,
        prLabels: routeLabels('pull_request'),
        ci: {
          failure: routeLabels('ci_failure')[0],
          success: routeLabels('ci_success')[0],
          mainRed: routeLabels('main_red')[0],
          revertOnRed: config.revertOnRed,
        },
        // A trusted OK from either comment-capable source ends a streak even when merging is disabled.
        approved: config.mergePolicy.size > 0 || config.verdictSource !== 'review' ? config.approvedLabel : '',
        pushes: config.updateBranches,
        branchPushes:
          config.reviewWithoutCi &&
          !!config.forgeAccess &&
          [...config.routes.values()].some((route) => route.kind === 'ci_success'),
        reviews: config.verdictSource !== 'comment',
        humanReviews:
          config.verdictSource === 'comment' && config.humanLogin ? { human: config.humanLogin } : undefined,
        bots: {
          authors: config.botAuthors,
          prefixes: config.botBranchPrefixes,
          repos: config.botRepos,
          fixRounds: config.botFixRounds,
        },
        comments:
          config.humanLogin && (config.commentRestarts || config.planAnswerRestarts)
            ? { human: config.humanLogin }
            : undefined,
        reviewEpicComments: [...config.routes.values()].some((route) => route.kind === 'epic_done'),
        previousLabels: !isComment ? previousLabels : undefined,
      },
    );
    // Body edits have no route yet in either mode.
    if (!normalized) {
      remember();
      delivered('ignored');
      return json(res, 202, { status: 'ignored' });
    }
    normalized.previous_labels = previousLabels;
    // A standalone Epic review command must be authorized by its comment author, never the webhook sender.
    const manualEpic = (normalized as ForgeEvent).comment?.review_epic === true;
    if (manualEpic) {
      const author = (normalized as ForgeEvent).comment?.login?.toLowerCase();
      const reason =
        !author || author !== config.humanLogin?.toLowerCase()
          ? 'epic_review_not_human'
          : config.allowedSenders && !config.allowedSenders.has(author)
            ? 'epic_review_sender_not_allowed'
            : null;
      if (reason) {
        metrics.inc('forgehands_comment_ignored_total', { reason });
        remember();
        delivered('ignored');
        return json(res, 202, { status: 'ignored' });
      }
    }
    // The CI outcome of a bot's pull request is let in by BOT_AUTHORS (the operator's own list), not by who triggered the run. Labels still need an allowed sender.
    // An approval needs no sender check: it only asks the merger to read the reviews, which decide. A rejection starts a round, so its author must be allowed.
    if (
      config.allowedSenders &&
      !manualEpic &&
      normalized.type !== 'pull_request.review_approved' &&
      !((normalized as ForgeEvent).bot && normalized.type.startsWith('ci.')) &&
      // A failed default branch is judged by the ledger of ForgeHands' own merges, not by who triggered the run.
      normalized.type !== 'ci.main_failure' &&
      // A closed issue starts nothing a sender could steer: the dependents that wait for it and the epic review (see Dispatcher.onClosed).
      // Whoever closed it (HUMAN_LOGIN, or the account that merged a pull request with "Closes #n") must not keep the review from starting.
      normalized.type !== 'issues.closed' &&
      !isBranchPush(normalized) &&
      !isBodyEdit(normalized) &&
      !config.allowedSenders.has(String(normalized.sender.login || '').toLowerCase())
    ) {
      // An approval label of a sender that ALLOWED_SENDERS does not list never reaches the merger: said once (the reviewer's login belongs there).
      if (normalized.type === 'pull_request.approved')
        dispatcher?.merger.report(
          normalized.repository.full_name,
          (normalized as ForgeEvent).pull_request?.number ?? 0,
          'sender_not_allowed',
          null,
        );
      remember();
      delivered('ignored');
      return json(res, 202, { status: 'ignored' });
    }
    const id = forge.deliveryId(req.headers, raw, event);
    const key = normalized.repository.full_name.toLowerCase() + ':' + id;
    const state = store.acquire(key);
    if (state === 'completed') {
      delivered('duplicate');
      return json(res, 200, { status: 'duplicate', delivery_id: id });
    }
    if (state === 'inflight') {
      delivered('failed');
      return json(res, 503, { error: 'delivery_in_progress' });
    }
    normalized.delivery_id = id;
    // Only the Forgejo Direct Mode delivery that just claimed the key is traced; rejected and duplicate requests never reach this point.
    const tracing = config.forge === 'forgejo' ? dispatcher!.tracing : noTracing;
    const webhookSpan = tracing.start('forgejo.webhook');
    let failed = false;
    try {
      return await tracing.run(webhookSpan, async () => {
        try {
          if (manualEpic) {
            const status = await dispatcher!.onEpicReviewRequest(normalized as ForgeEvent);
            remember();
            if (status === 'queued') await store.mark(key);
            delivered(status === 'ignored' ? 'ignored' : 'accepted');
            return json(res, 202, { status, delivery_id: id });
          }
          const result =
            normalized.type === 'pull_request.review_approved' ||
            normalized.type === 'pull_request.review_rejected' ||
            normalized.type === 'pull_request.review_comment'
              ? {
                  status: await dispatcher!.onReview(
                    normalized as ForgeEvent,
                    normalized.type === 'pull_request.review_approved',
                  ),
                }
              : normalized.type === 'pull_request.approved'
                ? { status: await dispatcher!.approve(normalized as ForgeEvent) }
                : normalized.type === 'issues.closed'
                  ? {
                      status: await dispatcher!.onClosed(normalized as ForgeEvent),
                    }
                  : normalized.type === 'issues.commented'
                    ? {
                        status: await dispatcher!.onComment(normalized as ForgeEvent),
                      }
                    : isBranchPush(normalized) || isBodyEdit(normalized)
                      ? {
                          status: isBranchPush(normalized)
                            ? await dispatcher!.onBranchPush(normalized)
                            : await dispatcher!.onBodyEdit(normalized),
                        }
                      : isReleasePush(normalized)
                        ? {
                            // Only the reverts merged into this release branch are read here (see MergedTickets); no branch is refreshed.
                            status:
                              (dispatcher!
                                .closeMergedTickets(normalized)
                                .catch((error) => logger.error('closing merged tickets failed:', error.message)),
                              'release_branch'),
                          }
                        : isPushEvent(normalized)
                          ? {
                              status:
                                (dispatcher!
                                  .closeMergedTickets(normalized)
                                  .catch((error) => logger.error('closing merged tickets failed:', error.message)),
                                dispatcher!.branchRefresher.onMainMoved(normalized)),
                            }
                          : await dispatcher!.enqueue(normalized);
          remember();
          await store.mark(key);
          delivered('accepted');
          return json(res, 202, { status: result.status, delivery_id: id });
        } catch (error) {
          failed = true;
          delivered('failed');
          logger.error('Enqueue failed:', error.message);
          return json(res, 500, { error: 'enqueue_failed' });
        } finally {
          store.release(key);
        }
      });
    } finally {
      webhookSpan.end(failed ? 'failed' : 'accepted');
    }
  });
  if (dispatcher)
    attachWebSocket(
      server,
      '/dashboard/ws',
      // The same rule as authenticateStatus: closed without STATUS_TOKEN unless STATUS_PUBLIC=1.
      (req) =>
        config.statusToken
          ? hasToken(req.headers.authorization, config.statusToken) ||
            hasStatusSession(req.headers.cookie, config.statusToken, sessions.generation)
          : config.statusPublic,
      () => JSON.stringify(status()),
      {
        maxClients: config.dashboardMaxClients,
        // The snapshot's generated time is new on every call, so it is left out when a client's snapshot is compared.
        comparable: (text) => {
          const body = JSON.parse(text) as Record<string, unknown>;
          delete body.generated;
          return JSON.stringify(body);
        },
      },
    );
  // The release watch's timer ends with the server (index.ts closes the server on SIGTERM and SIGINT).
  server.on('close', () => {
    for (const watch of artifactWatches) watch.stop();
  });
  return server;
}

// Whether a listed server is the one the flat forge settings name.
function isFlatServer(server: ForgeEndpoint, config: DirectConfig): boolean {
  const address = (url: string | undefined) => url?.replace(/\/+$/, '');
  return server.kind === config.forge && address(server.url) === address(config.forgeAccess?.url);
}

// The servers of the trusted file's forges list when it names several. One server is always the flat settings under the name `default`,
// whatever the list calls it, so the release state that an install already has in its ledger keeps its keys.
function releaseEndpointsOf(config: DirectConfig): ForgeEndpoint[] {
  if (config.forgeInstances && config.forgeInstances.length > 1) return [...config.forgeInstances];
  if (!config.forgeAccess) return [];
  return [
    {
      name: 'default',
      kind: config.forge,
      url: config.forgeAccess.url,
      token: config.forgeAccess.token,
      webhookSecret: config.forgejoSecret,
    },
  ];
}

// The server whose own webhook secret verifies the delivery, each compared by its kind's check. Secrets are distinct at start, so at
// most one matches; none, or more than one, leaves the delivery without an origin.
function signingServer(
  forges: ForgeRegistry,
  servers: readonly ForgeEndpoint[],
  raw: Buffer,
  headers: IncomingHttpHeaders,
): ForgeEndpoint | null {
  const signers = servers.filter((server) => forges.get(server.name).verifyWebhook(server.webhookSecret, raw, headers));
  return signers.length === 1 ? signers[0] : null;
}
