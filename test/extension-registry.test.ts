import assert from 'node:assert/strict';
import test from 'node:test';
import { CheckRegistry, type WorkflowCheck } from '#src/runtime/extensions.js';

function check(overrides: Partial<WorkflowCheck> = {}): WorkflowCheck {
  return {
    id: 'fixture-check',
    version: 1,
    inputs: ['text'],
    outputs: ['verdict'],
    capabilities: [],
    timeoutMs: 1000,
    run: async (input) => ({ echoed: input }),
    ...overrides,
  };
}

test('a built-in check registers once and an operator selection runs it through fake dependencies', async () => {
  const registry = new CheckRegistry({ checks: [check()] });
  const pinned = registry.select({ id: 'fixture-check', version: 1 }, 'operator');
  assert.equal(pinned.id, 'fixture-check');
  assert.equal(pinned.version, 1);
  assert.match(pinned.revision, /^[0-9a-f]{64}$/);
  assert.deepEqual(await registry.run(pinned, 'hello'), { echoed: 'hello' });
  assert.throws(() => registry.register(check()), /already registered/);
});

test('a duplicate check id is rejected even at another version', () => {
  const registry = new CheckRegistry({ checks: [check()] });
  assert.throws(() => registry.register(check({ version: 2 })), /fixture-check is already registered/);
});

test('an unknown check id or version is rejected at selection', () => {
  const registry = new CheckRegistry({ checks: [check()] });
  assert.throws(() => registry.select({ id: 'other-check', version: 1 }, 'operator'), /not registered/);
  assert.throws(() => registry.select({ id: 'fixture-check', version: 2 }, 'operator'), /version 2 is not registered/);
});

test('a capability the operator did not grant is rejected, and a granted one is accepted', () => {
  const declared = check({ capabilities: ['forge-read'] });
  assert.throws(
    () => new CheckRegistry({ checks: [declared] }).select({ id: 'fixture-check', version: 1 }, 'operator'),
    /did not grant/,
  );
  const granted = new CheckRegistry({ checks: [declared], grantedCapabilities: ['forge-read'] });
  assert.equal(granted.select({ id: 'fixture-check', version: 1 }, 'operator').id, 'fixture-check');
});

test('a selection that does not come from the operator is refused, so a repository cannot pick an extension', () => {
  const registry = new CheckRegistry({ checks: [check()] });
  assert.throws(
    () => registry.select({ id: 'fixture-check', version: 1 }, 'repository'),
    /only operator configuration/,
  );
});

test('a check that declares an unknown capability or a bad timeout is refused at registration', () => {
  const bad = (overrides: Partial<WorkflowCheck>) => () => new CheckRegistry({ checks: [check(overrides)] });
  assert.throws(bad({ capabilities: ['shell' as 'forge-read'] }), /unknown capability/);
  assert.throws(bad({ timeoutMs: 0 }), /timeoutMs between 1 and 600000/);
  assert.throws(bad({ id: 'Bad Id' }), /lowercase letters/);
});

test('a run is bounded by the check timeout and aborts the check at the bound', async () => {
  let aborted = false;
  const slow = check({
    timeoutMs: 20,
    run: (_input, signal) =>
      new Promise((_resolve) => {
        signal.addEventListener('abort', () => {
          aborted = true;
        });
      }),
  });
  const registry = new CheckRegistry({ checks: [slow] });
  const pinned = registry.select({ id: 'fixture-check', version: 1 }, 'operator');
  await assert.rejects(registry.run(pinned, null), /timed out after 20 ms/);
  assert.equal(aborted, true);
});

test('a run whose check fails reports the failure and does not pass the result on', async () => {
  const failing = check({ run: async () => Promise.reject(new Error('boom')) });
  const registry = new CheckRegistry({ checks: [failing] });
  const pinned = registry.select({ id: 'fixture-check', version: 1 }, 'operator');
  await assert.rejects(registry.run(pinned, null), /boom/);
});

test('a pinned check refuses to run after its revision changed, so the caller selects it again', async () => {
  const before = new CheckRegistry({ checks: [check({ timeoutMs: 1000 })] });
  const pinned = before.select({ id: 'fixture-check', version: 1 }, 'operator');
  const after = new CheckRegistry({ checks: [check({ timeoutMs: 2000 })] });
  await assert.rejects(after.run(pinned, null), /changed since it was pinned/);
  assert.deepEqual(await before.run(pinned, 'same'), { echoed: 'same' });
});

test('a selection made before a restart still runs on an unchanged check, and is refused once the check moves to another version', async () => {
  const before = new CheckRegistry({ checks: [check()] });
  const pinned = before.select({ id: 'fixture-check', version: 1 }, 'operator');
  // A restart builds a new registry from the same built-in checks; the pin must still match.
  const afterRestart = new CheckRegistry({ checks: [check()] });
  assert.equal(afterRestart.select({ id: 'fixture-check', version: 1 }, 'operator').revision, pinned.revision);
  assert.deepEqual(await afterRestart.run(pinned, 'again'), { echoed: 'again' });
  const upgraded = new CheckRegistry({ checks: [check({ version: 2 })] });
  assert.throws(
    () => upgraded.select({ id: 'fixture-check', version: 1 }, 'operator'),
    /version 1 is not registered \(registered: 2\)/,
  );
  await assert.rejects(upgraded.run(pinned, null), /changed since it was pinned/);
});

test('a built-in check that reads the forge runs through a fake forge only when the operator granted forge-read', async () => {
  const reads: number[] = [];
  const fakeForge = {
    readIssueTitle: async (number: number) => {
      reads.push(number);
      return { title: 'fixture issue' };
    },
  };
  const reader = check({
    id: 'issue-title',
    capabilities: ['forge-read'],
    run: (input) => fakeForge.readIssueTitle(Number(input)),
  });
  const granted = new CheckRegistry({ checks: [reader], grantedCapabilities: ['forge-read'] });
  const pinned = granted.select({ id: 'issue-title', version: 1 }, 'operator');
  assert.deepEqual(await granted.run(pinned, 7), { title: 'fixture issue' });
  assert.deepEqual(reads, [7]);
  const denied = new CheckRegistry({ checks: [reader] });
  assert.throws(() => denied.select({ id: 'issue-title', version: 1 }, 'operator'), /did not grant/);
  assert.deepEqual(reads, [7], 'a refused selection never reaches the forge');
});

test('a check gets the access behind the capabilities it declares, and nothing else a caller passes', async () => {
  const ports = { 'forge-read': { getPull: () => Promise.reject(new Error('unused')), changedFiles: async () => [] } };
  const given = async (capabilities: WorkflowCheck['capabilities']) => {
    const spy = check({ capabilities, run: async (_input, _signal, access) => Object.keys(access) });
    const registry = new CheckRegistry({ checks: [spy], grantedCapabilities: ['forge-read'] });
    return registry.run(registry.select({ id: 'fixture-check', version: 1 }, 'operator'), null, ports);
  };
  assert.deepEqual(await given(['forge-read']), ['forge-read']);
  assert.deepEqual(await given([]), []);
});
