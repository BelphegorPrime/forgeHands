import assert from 'node:assert/strict';
import test from 'node:test';
import { closesFence, openingFence } from '../src/utils/markdown-fence.ts';

test('a backtick line opens a fence only when its info string has no backtick, as the forges render it', () => {
  assert.deepEqual(openingFence('```sh'), { char: '`', width: 3 });
  assert.deepEqual(openingFence('   ````'), { char: '`', width: 4 });
  assert.deepEqual(openingFence('~~~ any `info`'), { char: '~', width: 3 });
  assert.equal(openingFence('```sh `cmd`'), null);
  assert.equal(openingFence('    ```'), null);
  assert.equal(openingFence('``'), null);
});

test('a fence closes only on a line of its own character, at least as long, with nothing but whitespace after it', () => {
  const backticks = { char: '`' as const, width: 3 };
  assert.equal(closesFence('```', backticks), true);
  assert.equal(closesFence('  ````  ', backticks), true);
  assert.equal(closesFence('~~~', backticks), false);
  assert.equal(closesFence('```~', backticks), false);
  assert.equal(closesFence('``', backticks), false);
  assert.equal(closesFence('```sh', backticks), false);
  assert.equal(closesFence('    ```', backticks), false);
});
