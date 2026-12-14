import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const heading = '### Deploying without interrupting runs';

function deploySection(): string {
  const readme = readFileSync('README.md', 'utf8');
  const start = readme.indexOf(heading);
  assert.notEqual(start, -1, `README.md is missing "${heading}"`);
  const body = readme.slice(start + heading.length);
  const next = body.search(/\n### /);
  return next === -1 ? body : body.slice(0, next);
}

test('deploy section documents drain, poll and resume with expected states', () => {
  const section = deploySection();
  for (const needle of [
    '/api/control/drain',
    'GET',
    '/api/control"',
    '/api/control/resume',
    '"state":"drained"',
    'scripts/drain-and-wait.sh',
  ]) {
    assert.ok(section.includes(needle), `deploy section is missing ${JSON.stringify(needle)}`);
  }
  assert.ok(!section.includes('?token='), 'deploy section must not put the token in the URL');
});
