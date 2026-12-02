import test from 'node:test';
import assert from 'node:assert/strict';
import { parseScopeRequest } from '../src/agent/scope-request.ts';

test('parses LF and CRLF reports and deduplicates literal paths', () => {
  for (const newline of ['\n', '\r\n']) {
    assert.deepEqual(parseScopeRequest(`before${newline}Needs files: compose.yaml, src/a.ts, compose.yaml — please inspect${newline}after`), {
      paths: ['compose.yaml', 'src/a.ts'], reason: 'please inspect',
    });
  }
});

test('ignores quoted, blockquoted, and fenced lookalikes, including unclosed fences', () => {
  assert.deepEqual(parseScopeRequest('> Needs files: a — no\n"Needs files: b — no"\n```\nNeeds files: c — no\n~~~\nNeeds files: d — no'), null);
});

test('rejects multiple eligible reports even if one is malformed', () => {
  assert.equal(parseScopeRequest('Needs files: a — reason\nNeeds files: bad/path —'), null);
});

test('rejects blank reasons, invalid paths, and line length beyond 2048', () => {
  for (const text of ['Needs files: a —   ', 'Needs files: ../a — reason', `Needs files: a — ${'x'.repeat(2048)}`]) assert.equal(parseScopeRequest(text), null);
});

test('accepts boundaries of 2048 characters and 20 raw entries', () => {
  const reason = 'x'.repeat(2030);
  assert.deepEqual(parseScopeRequest(`Needs files: a — ${reason}`), { paths: ['a'], reason });
  assert.deepEqual(parseScopeRequest(`Needs files: ${Array(20).fill('a').join(', ')} — reason`), { paths: ['a'], reason: 'reason' });
});

test('rejects more than 20 raw entries and protected literal path categories', () => {
  assert.equal(parseScopeRequest(`Needs files: ${Array(21).fill('a').join(', ')} — reason`), null);
  for (const path of ['/abs', 'C:drive', 'a\\b', '', '.', '..', '.GIT/config', 'a\u0001b', 'a`b', 'a*b', 'a?b', 'a[b]', 'a{b}']) {
    assert.equal(parseScopeRequest(`Needs files: ${path} — reason`), null, path);
  }
});
