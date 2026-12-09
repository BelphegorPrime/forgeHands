import assert from 'node:assert/strict';
import test from 'node:test';
import { parseReviewEvidence } from '../src/agent/review-evidence.ts';

test('parses ticket fields and deduplicates normalized findings without losing their first quote', () => {
  const first = 'Blocking finding: ./src/File.ts |  Missing   Step 2  ';
  const evidence = parseReviewEvidence(
    [
      '## Verdict: NOT OK',
      'Ticket fault:  Contradictory criteria  ',
      'Corrected ticket: Require the earlier step.',
      first,
      'Blocking finding: src/File.ts | missing step 2',
      'Blocking finding: src/file.ts | Missing step 2',
      'Blocking finding: src/File.ts | Missing step 3',
    ].join('\r\n'),
  );
  assert.equal(evidence.ticketFault, 'Contradictory criteria');
  assert.equal(evidence.correctedTicket, 'Require the earlier step.');
  assert.deepEqual(
    evidence.findings.map(({ file, title }) => [file, title]),
    [
      ['src/File.ts', 'missing step 2'],
      ['src/file.ts', 'missing step 2'],
      ['src/File.ts', 'missing step 3'],
    ],
  );
  assert.equal(evidence.findings[0]?.quote, first);
  assert.equal(new Set(evidence.findings.map(({ key }) => key)).size, 3);
  assert.equal(
    evidence.findings[0]?.key,
    parseReviewEvidence('Blocking finding: src/File.ts | missing step 2').findings[0]?.key,
  );
});

test('ignores legacy prose, malformed rows, quotes, and fenced examples', () => {
  const evidence = parseReviewEvidence(
    [
      'The Ticket fault: ambiguous wording',
      '> Ticket fault: example',
      'Ticket fault:   ',
      '- Corrected ticket: example',
      'Corrected ticket:',
      'Blocking finding: missing separator',
      'Blocking finding: | no path',
      'Blocking finding: src/file.ts | ',
      'Blocking finding: /absolute.ts | invalid',
      'Blocking finding: ../escape.ts | invalid',
      'Blocking finding: C:\\absolute.ts | invalid',
      'Blocking finding: src//file.ts | invalid',
      '   ````markdown',
      'Ticket fault: example',
      '```',
      'Corrected ticket: example',
      '````',
      '~~~text',
      'Blocking finding: src/example.ts | example',
      '~~~',
      '    Blocking finding: src/example.ts | indented code',
      '```',
      'Ticket fault: unterminated example',
    ].join('\n'),
  );
  assert.deepEqual(evidence, { ticketFault: null, correctedTicket: null, findings: [] });
});

test('ignores lazy blockquote continuations but parses fields after a blank separator', () => {
  const evidence = parseReviewEvidence(
    [
      '> Example from a previous review:',
      'Ticket fault: quoted fault',
      'Blocking finding: src/quoted.ts | quoted finding',
      '',
      'Ticket fault: real fault',
      'Blocking finding: src/real.ts | real finding',
    ].join('\n'),
  );
  assert.equal(evidence.ticketFault, 'real fault');
  assert.deepEqual(
    evidence.findings.map(({ file }) => file),
    ['src/real.ts'],
  );
});

test('keeps fenced blockquotes and quoted headings from swallowing real evidence', () => {
  for (const body of [
    '```text\n> Example\n```\nBlocking finding: src/real.ts | Real finding',
    '> # Example\nBlocking finding: src/real.ts | Real finding',
    '> Example from a previous review:\nBlocking finding: src/quoted.ts | quoted finding\n\nBlocking finding: src/real.ts | Real finding',
  ]) {
    assert.deepEqual(
      parseReviewEvidence(body).findings.map(({ file }) => file),
      ['src/real.ts'],
    );
  }
});

test('splits CR-only line endings', () => {
  const evidence = parseReviewEvidence(
    'Ticket fault: real fault\rCorrected ticket: replacement\rBlocking finding: src/real.ts | real finding',
  );
  assert.equal(evidence.ticketFault, 'real fault');
  assert.equal(evidence.correctedTicket, 'replacement');
  assert.equal(evidence.findings[0]?.file, 'src/real.ts');
  assert.equal(evidence.findings[0]?.quote, 'Blocking finding: src/real.ts | real finding');
});

test('recognizes a fence interrupting a quoted paragraph', () => {
  const body =
    '> Example\n```text\n\nBlocking finding: src/example.ts | fenced\n```\n\nBlocking finding: src/real.ts | Real';
  assert.deepEqual(
    parseReviewEvidence(body).findings.map(({ file }) => file),
    ['src/real.ts'],
  );
});

test('keeps lazy continuations quoted after text resembling a bullet', () => {
  const body = '> -Example\nBlocking finding: src/example.ts | quoted\n\nBlocking finding: src/real.ts | Real';
  assert.deepEqual(
    parseReviewEvidence(body).findings.map(({ file }) => file),
    ['src/real.ts'],
  );
});

test('keeps lazy paragraph continuations inside quoted list items', () => {
  for (const body of [
    '> - Quoted example\nBlocking finding: src/example.ts | Quoted\n\nBlocking finding: src/real.ts | Real',
    '> 1. > Blockquote\nBlocking finding: src/example.ts | Quoted\n\nBlocking finding: src/real.ts | Real',
  ]) {
    assert.deepEqual(
      parseReviewEvidence(body).findings.map(({ file }) => file),
      ['src/real.ts'],
    );
  }
});

test('does not treat a nested quoted heading as a lazy paragraph', () => {
  const body = '> > # Example\nBlocking finding: src/real.ts | Real';
  assert.deepEqual(
    parseReviewEvidence(body).findings.map(({ file }) => file),
    ['src/real.ts'],
  );
});

test('starts a new quoted list paragraph after a quoted introduction', () => {
  for (const item of ['> - Quoted example', '> - > Quoted example']) {
    const body = `> Intro\n${item}\nBlocking finding: src/example.ts | Quoted\n\nBlocking finding: src/real.ts | Real`;
    assert.deepEqual(
      parseReviewEvidence(body).findings.map(({ file }) => file),
      ['src/real.ts'],
    );
  }
});

test('keeps standalone findings after an empty nested ATX heading', () => {
  const body = '> > #\nBlocking finding: src/real.ts | Real';
  assert.deepEqual(
    parseReviewEvidence(body).findings.map(({ file }) => file),
    ['src/real.ts'],
  );
});

test('keeps standalone findings after a quoted thematic break', () => {
  const body = '> ---\nBlocking finding: src/real.ts | Real';
  assert.deepEqual(
    parseReviewEvidence(body).findings.map(({ file }) => file),
    ['src/real.ts'],
  );
});
