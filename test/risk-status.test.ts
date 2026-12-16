// @ts-nocheck -- fixtures are deliberately loose; src/ is checked strictly.
// Risk snapshots on the status and dashboard views: bounded, newest-first, under the current policy revision, and closed
// to unauthorized callers. The route tests drive the real local HTTP server.
import { createDispatcher } from '#src/runtime/dispatcher.js';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { loadConfig } from '#src/config.js';
import { createApp } from '#src/server/app.js';
import { buildStatus, RISK_ASSESSMENTS_LIMIT, riskAssessments } from '#src/server/status.js';
import { DeliveryStore } from '#src/store/deliveries.js';
import { JobStore } from '#src/store/jobs.js';

const repo = 'owner/hello';
const PR_HEAD = 'a'.repeat(40);
const MERGE_BASE = 'b'.repeat(40);
const STALE_REVISION = '0'.repeat(64);
const STATUS_TOKEN = 'synthetic-status-token-456';
const quiet = { error() {} };

const policy = {
  'owner/hello': {
    deny: ['compose.yaml'],
    risk: {
      mode: 'advisory',
      rules: [
        {
          id: 'migrations',
          severity: 'high',
          paths: ['db/migrations/**'],
          required_checks: ['ci/schema'],
          migration_proof_checks: ['ci/migrate'],
        },
      ],
      trusted_check_publishers: ['ci-bot'],
    },
  },
};

function environment(dir, extra = {}) {
  return {
    FORGE_WEBHOOK_SECRET: 'forgejo-test-secret-long-enough',
    OPENHANDS_API_URL: 'http://openhands:8000/',
    OPENHANDS_API_KEY: 'k'.repeat(24),
    TICKET_PREFLIGHT: '0',
    ALLOWED_REPOS: repo,
    LABEL_ROUTES: JSON.stringify({ 'ai:ready': { profile: '22222222-2222-4222-8222-222222222222' } }),
    MAX_CONCURRENT_PER_TIER: '2',
    ERROR_RETRIES: '0',
    AGENT_SECRETS: 'FORGE_TOKEN,FORGE_URL',
    FORGE_TOKEN: 'tok-secret-value',
    FORGE_URL: 'https://forge.example',
    MERGE_POLICY: JSON.stringify(policy),
    DATA_FILE: join(dir, 'deliveries.json'),
    ...(extra.STATUS_TOKEN ? {} : { STATUS_PUBLIC: '1' }),
    ...extra,
  };
}

async function setup(t, extra = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'risk-status-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const config = loadConfig(environment(dir, extra));
  const jobs = new JobStore(join(dir, 'jobs.json'), quiet);
  await jobs.load();
  const upstream = async () => {
    throw new Error('the status view must not read a forge');
  };
  const dispatcher = createDispatcher(config, jobs, upstream, quiet, () => Date.now());
  return { dir, config, jobs, dispatcher };
}

function revisionOf(config) {
  return config.mergePolicy.get(repo).risk.revision;
}

function record(config, overrides = {}) {
  return {
    repository: repo,
    pullRequest: 34,
    head: PR_HEAD,
    mergeBase: MERGE_BASE,
    assessedAt: 1_700_000_000_000,
    policyRevision: revisionOf(config),
    mode: 'advisory',
    severity: 'high',
    matchedRuleIds: ['migrations'],
    gates: {
      requiredChecks: ['ci/schema'],
      migrationProofChecks: ['ci/migrate'],
      securityReview: true,
      human: true,
    },
    missingEvidence: ['check_missing:ci/schema', 'migration_proof_missing:ci/migrate'],
    ...overrides,
  };
}

const riskKeys = [
  'assessed_at',
  'head',
  'human',
  'matched_rule_ids',
  'merge_base',
  'migration_proof_checks',
  'missing_evidence',
  'mode',
  'policy_revision',
  'pull_request',
  'repository',
  'required_checks',
  'security_review',
  'severity',
];

test('an empty ledger yields an empty risk assessment list', async (t) => {
  const { config, jobs } = await setup(t);
  const status = buildStatus({ config, jobs, now: 1_700_000_100_000 });
  assert.deepEqual(status.risk_assessments, []);
});

test('status projects the newest bounded risk snapshots with every explanatory field', async (t) => {
  const { config, jobs } = await setup(t);
  for (let pullRequest = 1; pullRequest <= RISK_ASSESSMENTS_LIMIT + 5; pullRequest += 1) {
    jobs.setRiskRecord(
      record(config, {
        pullRequest,
        assessedAt: 1_700_000_000_000 + pullRequest * 1000,
      }),
    );
  }

  const status = buildStatus({ config, jobs, now: 1_700_000_100_000 });
  assert.equal(status.risk_assessments.length, RISK_ASSESSMENTS_LIMIT);
  assert.equal(status.risk_assessments[0].pull_request, RISK_ASSESSMENTS_LIMIT + 5);
  assert.equal(status.risk_assessments.at(-1).pull_request, 6);
  const newest = status.risk_assessments[0];
  assert.deepEqual(Object.keys(newest).sort(), riskKeys);
  assert.equal(newest.repository, repo);
  assert.equal(newest.head, PR_HEAD);
  assert.equal(newest.merge_base, MERGE_BASE);
  assert.equal(newest.assessed_at, new Date(1_700_000_000_000 + (RISK_ASSESSMENTS_LIMIT + 5) * 1000).toISOString());
  assert.equal(newest.policy_revision, revisionOf(config));
  assert.equal(newest.mode, 'advisory');
  assert.equal(newest.severity, 'high');
  assert.deepEqual(newest.matched_rule_ids, ['migrations']);
  assert.deepEqual(newest.required_checks, ['ci/schema']);
  assert.deepEqual(newest.migration_proof_checks, ['ci/migrate']);
  assert.equal(newest.security_review, true);
  assert.equal(newest.human, true);
  assert.deepEqual(newest.missing_evidence, [
    'check_missing:ci/schema',
    'migration_proof_missing:ci/migrate',
  ]);
});

test('a record under a no-longer-applicable policy revision is left out', async (t) => {
  const { config, jobs } = await setup(t);
  jobs.setRiskRecord(record(config, { pullRequest: 34 }));
  jobs.setRiskRecord(
    record(config, {
      pullRequest: 35,
      policyRevision: STALE_REVISION,
      severity: 'unknown',
      mergeBase: null,
      matchedRuleIds: [],
      missingEvidence: ['diff_unknown'],
    }),
  );

  const rows = riskAssessments(config, jobs);
  assert.deepEqual(
    rows.map((row) => row.pull_request),
    [34],
  );
  assert.ok(!JSON.stringify(rows).includes('diff_unknown'));
});

test('a restored ledger keeps the same bounded snapshot', async (t) => {
  const { dir, config, jobs } = await setup(t);
  jobs.setRiskRecord(
    record(config, {
      pullRequest: 77,
      assessedAt: 1_700_000_050_000,
      severity: 'elevated',
    }),
  );
  await jobs.persist(1_700_000_100_000);

  const restored = new JobStore(join(dir, 'jobs.json'), quiet);
  await restored.load();
  const status = buildStatus({ config, jobs: restored, now: 1_700_000_100_000 });
  assert.equal(status.risk_assessments.length, 1);
  assert.equal(status.risk_assessments[0].pull_request, 77);
  assert.equal(status.risk_assessments[0].severity, 'elevated');
  assert.equal(status.risk_assessments[0].policy_revision, revisionOf(config));
});

async function serve(t, extra = {}) {
  const built = await setup(t, extra);
  const server = createApp(
    built.config,
    new DeliveryStore(built.config.dataFile),
    undefined,
    quiet,
    built.dispatcher,
  );
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(() => resolve())));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return { ...built, port: address.port, base: 'http://127.0.0.1:' + address.port };
}

function websocketSnapshot(port, token) {
  const key = Buffer.alloc(16, 1).toString('base64');
  return new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1');
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error('WebSocket handshake timed out'));
    }, 2000);
    socket.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    socket.on('connect', () => {
      socket.write(
        'GET /dashboard/ws HTTP/1.1\r\nHost: 127.0.0.1:' +
          port +
          '\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ' +
          key +
          '\r\nSec-WebSocket-Version: 13\r\n' +
          (token ? 'Authorization: Bearer ' + token + '\r\n' : '') +
          '\r\n',
      );
    });
    let buffer = Buffer.alloc(0);
    let upgraded = false;
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (!upgraded) {
        const end = buffer.indexOf('\r\n\r\n');
        if (end < 0) return;
        const statusLine = buffer.subarray(0, end).toString('utf8').split('\r\n')[0];
        if (!statusLine.startsWith('HTTP/1.1 101')) {
          clearTimeout(timer);
          socket.destroy();
          reject(new Error(statusLine));
          return;
        }
        upgraded = true;
        buffer = buffer.subarray(end + 4);
      }
      if (buffer.length < 2) return;
      const opcode = buffer[0] & 0x0f;
      let length = buffer[1] & 0x7f;
      let offset = 2;
      if (length === 126) {
        if (buffer.length < 4) return;
        length = buffer.readUInt16BE(2);
        offset = 4;
      } else if (length === 127) {
        if (buffer.length < 10) return;
        length = Number(buffer.readBigUInt64BE(2));
        offset = 10;
      }
      if (buffer.length < offset + length) return;
      clearTimeout(timer);
      const payload = buffer.subarray(offset, offset + length).toString('utf8');
      socket.destroy();
      if (opcode !== 1) {
        reject(new Error('unexpected WebSocket opcode ' + opcode));
        return;
      }
      resolve(payload);
    });
  });
}

test('authenticated routes and the WebSocket expose the bounded snapshot; unauthorized callers stay closed', async (t) => {
  const { config, jobs, port, base } = await serve(t, { STATUS_TOKEN });
  jobs.setRiskRecord(record(config, { pullRequest: 34 }));
  jobs.setRiskRecord(
    record(config, {
      pullRequest: 99,
      policyRevision: STALE_REVISION,
      severity: 'unknown',
      assessedAt: 1_700_000_090_000,
    }),
  );

  assert.equal((await fetch(base + '/status.json')).status, 401);
  assert.equal((await fetch(base + '/api/dashboard')).status, 401);

  const auth = { authorization: 'Bearer ' + STATUS_TOKEN };
  const statusResponse = await fetch(base + '/status.json', { headers: auth });
  assert.equal(statusResponse.status, 200);
  const status = await statusResponse.json();
  assert.equal(status.risk_assessments.length, 1);
  assert.equal(status.risk_assessments[0].pull_request, 34);
  assert.deepEqual(Object.keys(status.risk_assessments[0]).sort(), riskKeys);

  const dashboardResponse = await fetch(base + '/api/dashboard', { headers: auth });
  assert.equal(dashboardResponse.status, 200);
  const dashboard = await dashboardResponse.json();
  assert.deepEqual(dashboard.risk_assessments, status.risk_assessments);

  await assert.rejects(websocketSnapshot(port), /401 Unauthorized/);
  const message = JSON.parse(await websocketSnapshot(port, STATUS_TOKEN));
  assert.deepEqual(message.risk_assessments, status.risk_assessments);
});
