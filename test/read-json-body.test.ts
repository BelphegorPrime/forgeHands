import assert from 'node:assert/strict';
import test from 'node:test';
import { readJsonBody } from '../src/forge/knowledge.ts';

const fail = (): never => {
  throw new Error('unavailable');
};
const reply = (body: string | Uint8Array, init: ResponseInit = {}) => new Response(body, init);

test('a JSON body under the cap is parsed, and any other body ends in the caller error', async () => {
  assert.deepEqual(await readJsonBody(reply('{"ok":true}'), 64, fail), { ok: true });
  await assert.rejects(readJsonBody(reply('{"ok":true}', { status: 500 }), 64, fail), /unavailable/);
  await assert.rejects(readJsonBody(reply('x'.repeat(65)), 64, fail), /unavailable/);
  await assert.rejects(readJsonBody(reply('not json'), 64, fail), /unavailable/);
  await assert.rejects(readJsonBody(reply(new Uint8Array([0xff, 0x22])), 64, fail), /unavailable/);
});

test('a response without a body ends in the caller error instead of an empty value', async () => {
  const empty = new Response(null);
  Object.defineProperty(empty, 'body', { value: null });
  await assert.rejects(readJsonBody(empty, 64, fail), /unavailable/);
});
