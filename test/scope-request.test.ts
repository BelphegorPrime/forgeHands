import assert from 'node:assert/strict';
import test from 'node:test';
import { extendScopeFiles, parseScopeRequest } from '../src/agent/scope-request.ts';

const report = 'Needs files: src/a.ts, .forgejo/workflows/ci.yaml, src/a.ts — Update the checks';

test('parses one standalone CRLF report, deduplicating without excluding protected files', () => {
  assert.deepEqual(parseScopeRequest(`Summary\r\n${report}\r\n`), {
    paths: ['src/a.ts', '.forgejo/workflows/ci.yaml'],
    reason: 'Update the checks',
  });
});

test('ignores fenced and quoted reports and rejects multiple standalone reports', () => {
  const examples = `\`\`\`text\n${report}\n\`\`\`\n~~~~\n~~~\n${report}\n~~~~\n> ${report}\n"${report}"\n    ${report}`;
  assert.equal(parseScopeRequest(examples), null);
  assert.equal(parseScopeRequest(`${examples}\n${report}`)?.reason, 'Update the checks');
  assert.equal(parseScopeRequest(`${report}\n${report}`), null);
  assert.equal(parseScopeRequest(`${report}\nNeeds files: invalid`), null);
  assert.equal(parseScopeRequest('- ```\n  Needs files: a — reason\n  ```'), null);
});

test('keeps top-level fence contents from changing list state', () => {
  assert.equal(parseScopeRequest('```\n- example\n    ```\nNeeds files: a — reason'), null);
});
test('closes ordered-list fences at the actual content column', () => {
  for (const marker of ['10.', '123456.']) {
    const indent = ' '.repeat(marker.length + 1);
    assert.deepEqual(parseScopeRequest(`${marker} \`\`\`\n${indent}code\n${indent}\`\`\`\n\nNeeds files: a — reason`), {
      paths: ['a'],
      reason: 'reason',
    });
  }
});
test('ignores report lines continuing a list item', () => {
  assert.equal(parseScopeRequest('- example\n  Needs files: a — reason'), null);
});
test('enforces report length, path count and nonempty reason', () => {
  const prefix = 'Needs files: src/a.ts — ';
  assert.ok(parseScopeRequest(prefix + 'x'.repeat(2048 - prefix.length)));
  assert.equal(parseScopeRequest(prefix + 'x'.repeat(2049 - prefix.length)), null);
  assert.equal(parseScopeRequest(prefix), null);
  assert.ok(parseScopeRequest(`Needs files: ${Array.from({ length: 20 }, (_, i) => `f${i}`).join(', ')} — reason`));
  assert.equal(parseScopeRequest(`Needs files: ${Array(21).fill('a').join(', ')} — reason`), null);
});

test('rejects invalid literal paths when parsing and extending', () => {
  for (const path of [
    '/a',
    'C:a',
    'C:/a',
    'a\\b',
    'a//b',
    './a',
    'a/../b',
    'a/.GiT/b',
    'a/',
    'a\t/b',
    'a\x7fb',
    'a`b',
    'a*b',
    'a?b',
    'a[b',
    'a]b',
    'a{b',
    'a}b',
    '',
  ]) {
    assert.equal(parseScopeRequest(`Needs files: ${path} — reason`), null, JSON.stringify(path));
    assert.equal(extendScopeFiles('## Files\n', [path]), null, JSON.stringify(path));
  }
  assert.equal(extendScopeFiles('## Files\n', ['a,b']), null);
  assert.equal(parseScopeRequest('Needs files: a,,b — reason'), null);
});

test('extends a single section without disturbing CRLF or other content', () => {
  const body = 'Intro\r\n## Exact files\r\n- `src/a.ts` (new)\r\n\r\n## Steps\r\nKeep this';
  const expected = body.replace('\r\n\r\n## Steps', '\r\n- `.forgejo/workflows/ci.yaml`\r\n\r\n## Steps');
  const paths = ['src/a.ts', '.forgejo/workflows/ci.yaml', '.forgejo/workflows/ci.yaml'];
  assert.equal(extendScopeFiles(body, paths), expected);
  assert.equal(extendScopeFiles(expected, paths), expected);
  const lf = '## Files\n- `a`\n```\nexample';
  const lfExpected = '## Files\n- `a`\n- `b`\n```\nexample';
  assert.equal(extendScopeFiles(lf, ['b']), lfExpected);
  assert.equal(extendScopeFiles(lfExpected, ['b']), lfExpected);
  const crlf = '## Files\r\n- ```\r\n  example';
  const crlfExpected = '## Files\r\n- `b`\r\n- ```\r\n  example';
  assert.equal(extendScopeFiles(crlf, ['b']), crlfExpected);
  assert.equal(extendScopeFiles(crlfExpected, ['b']), crlfExpected);
  const closedThenOpen = '## Files\n```\nclosed\n```\n~~~\nopen\n';
  assert.equal(extendScopeFiles(closedThenOpen, ['b']), '## Files\n```\nclosed\n```\n- `b`\n~~~\nopen\n');
  assert.equal(extendScopeFiles('## File list', ['a']), '## File list\n- `a`');
  assert.equal(extendScopeFiles('## Files\n- src/a.ts (new)\n', ['src/a.ts']), '## Files\n- src/a.ts (new)\n');
});

test('recognizes file-list heading aliases with mixed casing and trailing colons', () => {
  for (const heading of ['fIlEs:', 'eXaCt FiLeS:', 'fIlE LiSt:']) {
    const body = `## ${heading}\n\n## Steps\nKeep this text.`;
    assert.equal(
      extendScopeFiles(body, ['src/a.ts']),
      `## ${heading}\n- ` + '`src/a.ts`' + `\n\n## Steps\nKeep this text.`,
    );
  }
});
test('rejects quoted file headings and inserts only under the real heading', () => {
  assert.equal(extendScopeFiles('> ## Files\n', ['src/a.ts']), null);
  const body = '> ## Files\n```md\n## Exact files\n```\n## File list\n\n## Steps\nKeep this text.';
  assert.equal(
    extendScopeFiles(body, ['src/a.ts']),
    '> ## Files\n```md\n## Exact files\n```\n## File list\n- `src/a.ts`\n\n## Steps\nKeep this text.',
  );
});
test('rejects missing and ambiguous file sections, ignoring fenced headings', () => {
  assert.equal(extendScopeFiles('```md\n## Files\n```', ['a']), null);
  assert.equal(extendScopeFiles('## Files\n## Exact files\n', ['a']), null);
  assert.equal(
    extendScopeFiles('```md\n## Files\n```\n## File list\n', ['a']),
    '```md\n## Files\n```\n## File list\n- `a`\n',
  );
});
test('adds literal compose.yaml and only missing paths in request order', () => {
  const body = '## Files\r\n- `src/a.ts` (existing note)';
  const request = ['compose.yaml', 'src/a.ts', 'src/b.ts', 'compose.yaml'];
  const expected = `${body}\r\n- \`compose.yaml\`\r\n- \`src/b.ts\``;
  assert.equal(extendScopeFiles(body, request), expected);
  assert.equal(extendScopeFiles(expected, request), expected);
  assert.equal(extendScopeFiles(body, ['compose.yaml', '../outside.ts']), null);
});
