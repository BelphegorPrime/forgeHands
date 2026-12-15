import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadConfig } from '../src/config.ts';
import { env } from './helpers/direct.ts';

test('the provider block defaults keep the release on, a sweep of 5, 120 quiet minutes and 2 releases per block', () => {
  const config = loadConfig(env()).providerBlocks;
  assert.deepEqual(config, { release: true, sweepLimit: 5, quietMs: 120 * 60000, maxReleases: 2 });
});

test('PROVIDER_BLOCK_RELEASE is a 0/1 switch: 0 turns the release off, and another value stops the start', () => {
  assert.equal(loadConfig(env({ PROVIDER_BLOCK_RELEASE: '0' })).providerBlocks.release, false);
  assert.equal(loadConfig(env({ PROVIDER_BLOCK_RELEASE: '1' })).providerBlocks.release, true);
  assert.throws(() => loadConfig(env({ PROVIDER_BLOCK_RELEASE: 'off' })), /PROVIDER_BLOCK_RELEASE must be 0 or 1/);
});

test('PROVIDER_BLOCK_SWEEP_LIMIT accepts whole numbers from 1 to 20 and names the variable otherwise', () => {
  assert.equal(loadConfig(env({ PROVIDER_BLOCK_SWEEP_LIMIT: '1' })).providerBlocks.sweepLimit, 1);
  assert.equal(loadConfig(env({ PROVIDER_BLOCK_SWEEP_LIMIT: '20' })).providerBlocks.sweepLimit, 20);
  for (const value of ['0', '21', '2.5', 'many'])
    assert.throws(
      () => loadConfig(env({ PROVIDER_BLOCK_SWEEP_LIMIT: value })),
      /PROVIDER_BLOCK_SWEEP_LIMIT must be an integer between 1 and 20/,
      value,
    );
});

test('PROVIDER_BLOCK_QUIET_MINUTES accepts whole minutes from 0 to 10080 and is stored as milliseconds', () => {
  assert.equal(loadConfig(env({ PROVIDER_BLOCK_QUIET_MINUTES: '0' })).providerBlocks.quietMs, 0);
  assert.equal(loadConfig(env({ PROVIDER_BLOCK_QUIET_MINUTES: '10080' })).providerBlocks.quietMs, 10080 * 60000);
  for (const value of ['-1', '10081', '1.5', 'soon'])
    assert.throws(
      () => loadConfig(env({ PROVIDER_BLOCK_QUIET_MINUTES: value })),
      /PROVIDER_BLOCK_QUIET_MINUTES must be an integer between 0 and 10080/,
      value,
    );
});

test('PROVIDER_BLOCK_MAX_RELEASES accepts whole numbers from 1 to 5 and names the variable otherwise', () => {
  assert.equal(loadConfig(env({ PROVIDER_BLOCK_MAX_RELEASES: '1' })).providerBlocks.maxReleases, 1);
  assert.equal(loadConfig(env({ PROVIDER_BLOCK_MAX_RELEASES: '5' })).providerBlocks.maxReleases, 5);
  for (const value of ['0', '6', '1.5', 'twice'])
    assert.throws(
      () => loadConfig(env({ PROVIDER_BLOCK_MAX_RELEASES: value })),
      /PROVIDER_BLOCK_MAX_RELEASES must be an integer between 1 and 5/,
      value,
    );
});
