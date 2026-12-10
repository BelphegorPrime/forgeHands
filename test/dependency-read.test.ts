import assert from 'node:assert/strict';
import test from 'node:test';
import type { Forge, Issue } from '../src/types/forge.ts';
import { readDependencyBlockers } from '../src/agent/dependency-read.ts';

function fake(
  listed: unknown,
  lookup: (repo: string, number: number) => Promise<Issue> = async (repo, number) => ({ number, state: 'closed' }),
  sourceError?: Error,
) {
  const calls: [string, number][] = [];
  const forge = {
    dependencies: async () => {
      if (sourceError) throw sourceError;
      return listed;
    },
    getIssue: async (repo: string, number: number) => {
      calls.push([repo, number]);
      return lookup(repo, number);
    },
  } as unknown as Forge;
  return { forge, calls };
}
const link = (number: unknown, state?: string, dependencyRepository?: unknown) => ({
  number,
  ...(state === undefined ? {} : { state }),
  ...(dependencyRepository === undefined ? {} : { dependencyRepository }),
});
const read = (f: Forge, allowed = new Set<string>(), repository = 'marcel/forgehands') =>
  readDependencyBlockers(f, allowed, repository, 1);

test('local native links: open blocks, closed does not, and no lookup is made', async () => {
  const { forge, calls } = fake([link(1, 'open'), link(2, 'closed')]);
  assert.deepEqual(await read(forge), [{ ref: 'marcel/forgehands#1', reason: 'open' }]);
  assert.deepEqual(calls, []);
});
test('local link with a missing or odd state is unknown but keeps its ref', async () => {
  const { forge } = fake([link(1, 'Closed'), link(2)]);
  assert.deepEqual(await read(forge), [
    { ref: 'marcel/forgehands#1', reason: 'unknown' },
    { ref: 'marcel/forgehands#2', reason: 'unknown' },
  ]);
});
test('allowed foreign open target blocks, allowed foreign closed target does not', async () => {
  const { forge, calls } = fake(
    [link(5, 'closed', 'marcel/other'), link(6, 'open', 'marcel/other')],
    async (_r, number) => ({ number, state: number === 5 ? 'closed' : 'open' }),
  );
  assert.deepEqual(await read(forge, new Set(['marcel/forgehands', 'marcel/other'])), [
    { ref: 'marcel/other#6', reason: 'open' },
  ]);
  assert.deepEqual(calls, [
    ['marcel/other', 5],
    ['marcel/other', 6],
  ]);
});
test('same number in two repositories is two different blockers', async () => {
  const { forge } = fake([link(5, '', 'marcel/a'), link(5, '', 'marcel/b')], async (repo, number) => ({
    number,
    state: repo.endsWith('/a') ? 'closed' : 'open',
  }));
  assert.deepEqual(await read(forge, new Set(['marcel/a', 'marcel/b'])), [{ ref: 'marcel/b#5', reason: 'open' }]);
});
test('listed state of a foreign target is ignored', async () => {
  const { forge } = fake([link(5, 'closed', 'marcel/other')], async (_r, number) => ({ number, state: 'open' }));
  assert.deepEqual(await read(forge, new Set(['marcel/other'])), [{ ref: 'marcel/other#5', reason: 'open' }]);
});
test('unauthorized and malformed targets are never fetched and never named', async () => {
  const { forge, calls } = fake([
    link(1, 'open', 'evil/x'),
    link(2, 'open', ''),
    link(3, 'open', 'a b/c'),
    link(4, 'open', 7),
  ]);
  const result = await read(forge);
  assert.deepEqual(calls, []);
  assert.deepEqual(result, [
    { ref: null, reason: 'unauthorized' },
    { ref: null, reason: 'unknown' },
  ]);
  assert.equal(JSON.stringify(result).includes('evil'), false);
});
test('bad numbers are unknown', async () => {
  const { forge } = fake([link(0), link(-1), link(1.5), link(2 ** 53), link('7'), null]);
  assert.equal((await read(forge)).length, 1);
  assert.deepEqual(await read(forge), [{ ref: null, reason: 'unknown' }]);
});
test('inaccessible or mismatching lookups are unknown', async () => {
  const { forge } = fake([link(5, '', 'marcel/a'), link(5, '', 'marcel/b'), link(5, '', 'marcel/c')], async (repo) => {
    if (repo.endsWith('/a')) throw new Error('HTTP 404');
    return { number: repo.endsWith('/b') ? 6 : 5, state: 'merged' };
  });
  assert.deepEqual(
    await read(forge, new Set(['marcel/a', 'marcel/b', 'marcel/c'])),
    ['marcel/a#5', 'marcel/b#5', 'marcel/c#5'].map((ref) => ({ ref, reason: 'unknown' })),
  );
});
test('case and spaces of the identity are normalised', async () => {
  const { forge } = fake([link(5, '', ' Marcel/Other ')], async (_r, number) => ({ number, state: 'open' }));
  assert.deepEqual(await read(forge, new Set(['marcel/other'])), [{ ref: 'marcel/other#5', reason: 'open' }]);
});
test('duplicates are removed, order is deterministic', async () => {
  const entries = [link(6, '', 'marcel/b'), link(5, '', 'marcel/a'), link(6, '', 'marcel/b')];
  const run = async (items: unknown[]) => {
    const { forge, calls } = fake(items, async (_r, number) => ({ number, state: 'open' }));
    return [await read(forge, new Set(['marcel/a', 'marcel/b'])), calls];
  };
  const [a, calls] = await run(entries);
  const [b] = await run([...entries].reverse());
  assert.deepEqual(a, b);
  assert.equal(calls.length, 2);
});
test('an empty list is an empty result', async () => {
  const { forge } = fake([]);
  assert.deepEqual(await read(forge), []);
});
test('synchronous lookup failures are unknown and duplicate lookups run once', async () => {
  let calls = 0;
  const { forge } = fake([link(5, '', 'marcel/a'), link(5, '', 'marcel/a')], (() => {
    calls++;
    throw new Error('synchronous failure');
  }) as (repo: string, number: number) => Promise<Issue>);
  assert.deepEqual(await read(forge, new Set(['marcel/a'])), [{ ref: 'marcel/a#5', reason: 'unknown' }]);
  assert.equal(calls, 1);
});

test('an error of the source list rejects instead of returning an empty list', async () => {
  const { forge } = fake([], undefined, new Error('HTTP 500'));
  await assert.rejects(read(forge), /HTTP 500/);
  const nonArray = { dependencies: async () => null } as unknown as Forge;
  await assert.rejects(read(nonArray), /dependency list is not an array/);
});
