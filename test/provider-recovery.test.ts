import assert from 'node:assert/strict';
import test from 'node:test';
import {
  type OwnedProviderBlock,
  ProviderRecovery,
  type ProviderRecoveryObservation,
} from '../src/agent/provider-recovery.ts';

const block: OwnedProviderBlock = {
  repository: 'owner/repo',
  subject: 'pull',
  number: 31,
  job: 'job-1',
  route: 'ci:review',
  tier: 'free',
  head: 'a'.repeat(40),
  label: 'ai:blocked',
  actor: 'forgehands',
  addId: 11,
  addedAt: 100,
};
function observation(): ProviderRecoveryObservation {
  return {
    current: true,
    revision: 'r1',
    authenticatedActor: block.actor,
    recovery: { tier: block.tier, state: 'closed', closedAt: 200 },
    subject: { ...block, providerHandoverJob: block.job, open: true, held: false, routeEligible: true },
    latest: { id: block.addId, actor: block.actor, at: block.addedAt, label: block.label, action: 'add' },
  };
}

test('releasing provider-owned labels is off by default, dry-run safe, and has no ordinary DELETE fallback', async () => {
  const never = async () => {
    assert.fail('must not inspect or write');
  };
  assert.equal(
    await new ProviderRecovery({
      isDry: () => false,
      quietMs: 0,
      maxReleases: 2,
      now: () => 300,
      port: { observe: never, releaseReceipt: never, commitOwnedRelease: never },
    }).release(block),
    'disabled',
  );
  assert.equal(
    await new ProviderRecovery({
      enabled: true,
      isDry: () => true,
      quietMs: 0,
      maxReleases: 2,
      now: () => 300,
      port: { observe: never, releaseReceipt: never, commitOwnedRelease: never },
    }).release(block),
    'disabled',
  );
  assert.equal(
    await new ProviderRecovery({
      enabled: true,
      isDry: () => false,
      now: () => 300,
      quietMs: 0,
      maxReleases: 2,
      port: { observe: never },
    }).release(block),
    'unsupported',
  );
});

const retained: Array<[string, (o: ProviderRecoveryObservation) => void]> = [
  [
    'initial closed state',
    (o) => {
      o.recovery.closedAt = null;
    },
  ],
  [
    'half-open trial',
    (o) => {
      o.recovery.state = 'half_open';
    },
  ],
  [
    'close before block',
    (o) => {
      o.recovery.closedAt = 90;
    },
  ],
  [
    'close in the future',
    (o) => {
      o.recovery.closedAt = 400;
    },
  ],
  [
    'wrong tier',
    (o) => {
      o.recovery.tier = 'other';
    },
  ],
  [
    'manual re-add',
    (o) => {
      o.latest = { ...o.latest!, id: 21, actor: 'operator' };
    },
  ],
  [
    'same service re-added it for another cause',
    (o) => {
      o.latest = { ...o.latest!, id: 21 };
    },
  ],
  [
    'removed label',
    (o) => {
      o.latest = { ...o.latest!, action: 'remove' };
    },
  ],
  [
    'new ordinary handover',
    (o) => {
      o.subject.providerHandoverJob = null;
    },
  ],
  [
    'changed PR head',
    (o) => {
      o.subject.head = 'b'.repeat(40);
    },
  ],
  [
    'closed PR',
    (o) => {
      o.subject.open = false;
    },
  ],
  [
    'manual hold',
    (o) => {
      o.subject.held = true;
    },
  ],
  [
    'ineligible route',
    (o) => {
      o.subject.routeEligible = false;
    },
  ],
  [
    'wrong forge identity',
    (o) => {
      o.authenticatedActor = 'operator';
    },
  ],
  [
    'cross-repository subject',
    (o) => {
      o.subject.repository = 'other/repo';
    },
  ],
  [
    'missing compare token',
    (o) => {
      o.revision = null;
    },
  ],
];
for (const [name, change] of retained) {
  test('retains the block with ' + name, async () => {
    const o = observation();
    change(o);
    const recovery = new ProviderRecovery({
      enabled: true,
      isDry: () => false,
      quietMs: 0,
      maxReleases: 2,
      now: () => 300,
      port: {
        releaseReceipt: async () => 'missing',
        observe: async () => o,
        commitOwnedRelease: async () => {
          assert.fail('must not write');
        },
      },
    });
    assert.equal(await recovery.release(block), 'retained');
  });
}

test('unreadable audit evidence and a concurrent manual re-assertion never authorize unconditional removal', async () => {
  let available = false;
  let commits = 0;
  const recovery = new ProviderRecovery({
    enabled: true,
    isDry: () => false,
    quietMs: 0,
    maxReleases: 2,
    now: () => 300,
    port: {
      releaseReceipt: async () => 'missing',
      observe: async () => (available ? observation() : null),
      commitOwnedRelease: async ({ block: candidate, revision }) => {
        assert.deepEqual(candidate, block);
        assert.equal(revision, 'r1');
        commits++;
        return 'precondition_changed';
      },
    },
  });
  assert.equal(await recovery.release(block), 'retry');
  assert.equal(commits, 0);
  available = true;
  assert.equal(await recovery.release(block), 'retained');
  assert.equal(commits, 1);
});

test('retry submits the same owned-release identity after an ambiguous response and a coordinator restart', async () => {
  const committed = new Set<string>();
  let queueAdds = 0;
  const port = {
    releaseReceipt: async (idempotencyKey: string) =>
      committed.has(idempotencyKey) ? ('released' as const) : ('missing' as const),
    observe: async () => {
      assert.equal(queueAdds, 0, 'after release there is no label left to inspect');
      return observation();
    },
    commitOwnedRelease: async ({ idempotencyKey }: { idempotencyKey: string }) => {
      if (committed.has(idempotencyKey)) return 'already_released' as const;
      committed.add(idempotencyKey);
      queueAdds++;
      throw new Error('response lost after commit');
    },
  };
  const make = () =>
    new ProviderRecovery({ enabled: true, isDry: () => false, now: () => 300, quietMs: 0, maxReleases: 2, port });
  assert.equal(await make().release(block), 'retry');
  assert.equal(await make().release(block), 'already_released');
  assert.equal(queueAdds, 1);
});
