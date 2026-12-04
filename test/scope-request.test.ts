import assert from 'node:assert/strict';
import test from 'node:test';
import { extendScopeFiles, parseScopeRequest } from '../src/agent/scope-request.ts';

const report = 'Needs files: src/a.ts, .forgejo/workflows/ci.yaml, src/a.ts — Update the checks';

test('parses one standalone CRLF report, deduplicating without excluding protected files', () => {
  assert.deepEqual(parseScopeRequest(`Summary\r\n${report}\r\n`), {
    paths: ['src/a.ts', '.forgejo/workflows/ci.yaml'], reason: 'Update the checks',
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
      paths: ['a'], reason: 'reason',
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
  for (const path of ['/a', 'C:a', 'C:/a', 'a\\b', 'a//b', './a', 'a/../b', 'a/.GiT/b', 'a/', 'a\t/b', 'a\x7fb', 'a`b', 'a*b', 'a?b', 'a[b', 'a]b', 'a{b', 'a}b', '']) {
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
  assert.equal(extendScopeFiles('## Files\n- `a`\n```\nexample', ['b']), null);
  assert.equal(extendScopeFiles('## Files\r\n- ```\r\n  example', ['b']), null);
  assert.equal(extendScopeFiles('## File list', ['a']), '## File list\n- `a`');
  assert.equal(extendScopeFiles('## Files\n- src/a.ts (new)\n', ['src/a.ts']), '## Files\n- src/a.ts (new)\n');
});

test('rejects missing and ambiguous file sections, ignoring fenced headings', () => {
  assert.equal(extendScopeFiles('```md\n## Files\n```', ['a']), null);
  assert.equal(extendScopeFiles('## Files\n## Exact files\n', ['a']), null);
  assert.equal(extendScopeFiles('```md\n## Files\n```\n## File list\n', ['a']), '```md\n## Files\n```\n## File list\n- `a`\n');
});

test('extends every file-list heading alias case-insensitively with a trailing colon', () => {
  for (const heading of ['## fIlEs:', '### EXACT FILES:', '#### File List:']) {
    const body = heading + '\n\n## Next\nKeep this\n';
    const expected = heading + '\n- `compose.yaml`\n\n## Next\nKeep this\n';
    assert.equal(extendScopeFiles(body, ['compose.yaml']), expected);
  }
});

test('ignores blockquoted file-list headings without editing the quote', () => {
  const quoted = '> ## Files:\n> - `quoted.md`\n';
  assert.equal(extendScopeFiles(quoted, ['quoted.md']), null);
  const body = quoted + '\n## Files\n\n## Next\nKeep this';
  const expected = quoted + '\n## Files\n- `quoted.md`\n\n## Next\nKeep this';
  assert.equal(extendScopeFiles(body, ['quoted.md']), expected);
});
