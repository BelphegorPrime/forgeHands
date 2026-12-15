import assert from 'node:assert/strict';
import test from 'node:test';
import { GitlabForge } from '../../src/forge/gitlab/index.ts';
import { validateLegacyReleaseStart } from '../../src/release/legacy-start-preflight.ts';
import type { DirectConfig, Job } from '../../src/types.ts';

const repo = 'group/project';
const label = 'ai:release';

const policy = () =>
  ({
    forge: 'gitlab',
    forgeAccess: { url: 'https://forge.invalid', token: 'fixture' },
    allowedRepos: new Set([repo]),
    allowedSenders: new Set(['operator']),
    releaseAllowedSenders: new Set(['operator']),
    releaseRepos: new Map([[repo, { tagPattern: 'rel-{version}', prereleaseIdentifier: 'rc' }]]),
    routes: new Map([[label, { kind: 'release' }]]),
    holdLabel: 'ai:hold',
    blockedLabel: 'ai:blocked',
    operatorLabel: 'ai:operator',
  }) as Pick<
    DirectConfig,
    | 'forge'
    | 'forgeAccess'
    | 'allowedRepos'
    | 'allowedSenders'
    | 'releaseAllowedSenders'
    | 'releaseRepos'
    | 'routes'
    | 'holdLabel'
    | 'blockedLabel'
    | 'operatorLabel'
  >;

const job = () =>
  ({
    status: 'queued',
    label,
    heldRelease: true,
    releaseAuthorization: { repository: repo, issue: 42, label, login: 'operator', deliveryId: 'native-delivery' },
    event: {
      source: 'gitlab',
      type: 'issues.labeled',
      label,
      sender: { login: 'Operator' },
      repository: { full_name: repo },
      issue: { number: 42, labels: [label], title: 'Release patch', body: 'Old draft' },
    },
  }) as Job;

function fixture(
  options: {
    issue?: Record<string, unknown> | Error;
    issueLater?: Record<string, unknown>;
    links?: unknown | Error;
    tags?: unknown | Error;
  } = {},
) {
  const calls: string[] = [];
  let reads = 0;
  const forge = new GitlabForge(async (target, method, path) => {
    assert.equal(target, repo);
    assert.equal(method, 'GET');
    calls.push(path);
    if (path === '/issues/42') {
      reads++;
      if (options.issue instanceof Error) throw options.issue;
      return {
        iid: 42,
        state: 'opened',
        issue_type: 'issue',
        labels: [label],
        title: 'Release patch',
        description: 'Current text; no different release request.',
        ...options.issue,
        ...(reads > 1 ? options.issueLater : {}),
      };
    }
    if (path === '/issues/42/links?per_page=50&page=1') {
      if (options.links instanceof Error) throw options.links;
      return options.links === undefined ? [] : options.links;
    }
    if (path === '/issues/42/links?per_page=50&page=2') return [];
    if (path === '/repository/tags?per_page=50&page=1') {
      if (options.tags instanceof Error) throw options.tags;
      return options.tags === undefined ? [{ name: 'rel-1.6.1' }] : options.tags;
    }
    if (path === '/repository/tags?per_page=50&page=2') return [];
    throw new Error('unexpected path');
  });
  return { forge, calls };
}

test('trusted GitLab launch preflight binds fresh issue, exact dependencies and tag version without any writes', async () => {
  const { forge, calls } = fixture({
    links: [{ iid: 42, project_id: 132, link_type: 'is_blocked_by', state: 'closed' }],
  });
  assert.deepEqual(await validateLegacyReleaseStart(job(), policy(), forge), {
    status: 'ready',
    plan: {
      repository: repo,
      issue: 42,
      label,
      actor: 'operator',
      deliveryId: 'native-delivery',
      version: '1.6.2',
      tag: 'rel-1.6.2',
      previous: '1.6.1',
      baselineTag: 'rel-1.6.1',
    },
  });
  assert.deepEqual(calls, [
    '/issues/42',
    '/issues/42/links?per_page=50&page=1',
    '/issues/42/links?per_page=50&page=2',
    '/repository/tags?per_page=50&page=1',
    '/repository/tags?per_page=50&page=2',
    '/issues/42',
  ]);
});

test('unsupported sources, tampered proof, generic jobs and revoked actors never reach the forge', async () => {
  const { forge, calls } = fixture();
  for (const [candidate, config, reason] of [
    [{ ...job(), event: { ...job().event, source: 'forgejo' } }, policy(), 'unsupported_source'],
    [{ ...job(), heldRelease: undefined }, policy(), 'unverified_admission'],
    [{ ...job(), releaseAuthorization: undefined }, policy(), 'unverified_admission'],
    [{ ...job(), event: { ...job().event, sender: { login: 'stranger' } } }, policy(), 'unverified_admission'],
    [job(), { ...policy(), releaseAllowedSenders: new Set() }, 'authorization_changed'],
    [job(), { ...policy(), allowedRepos: new Set() }, 'authorization_changed'],
  ] as const) {
    assert.deepEqual(await validateLegacyReleaseStart(candidate as Job, config as ReturnType<typeof policy>, forge), {
      status: 'blocked',
      reason,
    });
  }
  assert.deepEqual(calls, []);
});

test('closed, malformed, relabelled and concurrently edited issues do not provide preparation authority', async () => {
  for (const [options, reason] of [
    [{ issue: { state: 'closed' } }, 'issue_not_eligible'],
    [{ issue: { state: 'unknown' } }, 'issue_unavailable'],
    [{ issue: { labels: ['ai:ready'] } }, 'issue_not_eligible'],
    [{ issue: { labels: [label, 'ai:hold'] } }, 'issue_not_eligible'],
    [{ issueLater: { title: 'New content' } }, 'issue_not_eligible'],
    [{ issue: { title: 'Release major' } }, 'request_changed'],
  ] as const) {
    assert.deepEqual(await validateLegacyReleaseStart(job(), policy(), fixture(options).forge), {
      status: 'blocked',
      reason,
    });
  }
});

test('a cross-project blocker and inaccessible/malformed dependencies fail closed, not as empty', async () => {
  for (const [options, reason] of [
    [{ links: [{ iid: 42, project_id: 99, link_type: 'is_blocked_by', state: 'opened' }] }, 'dependencies_open'],
    [{ links: new Error('HTTP 403') }, 'dependencies_unavailable'],
    [{ links: {} }, 'dependencies_unavailable'],
  ] as const) {
    const { forge, calls } = fixture(options);
    assert.deepEqual(await validateLegacyReleaseStart(job(), policy(), forge), { status: 'blocked', reason });
    assert.ok(!calls.some((path) => path.includes('/repository/tags')));
  }
});

test('a successful empty tag list initializes a version; malformed or failed reads never do', async () => {
  const result = await validateLegacyReleaseStart(job(), policy(), fixture({ tags: [] }).forge);
  assert.equal(result.status, 'ready');
  if (result.status === 'ready') assert.equal(result.plan.tag, 'rel-0.0.1');
  for (const tags of [{}, [{ name: null }], new Error('HTTP 502')]) {
    assert.deepEqual(await validateLegacyReleaseStart(job(), policy(), fixture({ tags }).forge), {
      status: 'blocked',
      reason: 'tags_unavailable',
    });
  }
});
