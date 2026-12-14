import assert from 'node:assert/strict';
import { test } from 'node:test';
import { globToRegExp } from '../src/utils/glob.ts';

// The expectations are what the hand-written matcher answered before picomatch replaced it, so a protected path keeps its meaning.
const cases: [glob: string, path: string, matches: boolean][] = [
  ['src/*.ts', 'src/a.ts', true],
  ['src/*.ts', 'src/d/x.ts', false],
  ['src/**', 'src/d/x.ts', true],
  ['src/**/x.ts', 'src/x.ts', true],
  ['src/**/x.ts', 'src/d/e/x.ts', true],
  ['**/*.md', 'docs/a.md', true],
  ['**/.env', 'a/b/.env', true],
  ['.github/**', '.github/w.yml', true],
  ['*', '.hidden', true],
  ['*', 'dir/', false],
  ['a?c', 'abc', true],
  ['a?c', 'a/c', false],
  ['x[1].ts', 'x[1].ts', true],
  ['x[1].ts', 'x1.ts', false],
  ['a{b,c}', 'a{b,c}', true],
  ['a{b,c}', 'ab', false],
  ['docs/a+b.md', 'docs/a+b.md', true],
  ['!x', '!x', true],
  ['!x', 'x', false],
  ['a**b', 'aXb', true],
  ['package-lock.json', 'package-lock.json', true],
  ['package-lock.json', 'package-lockXjson', false],
];

test('globs: * stays in a folder, ** crosses folders, dotfiles match, brackets and braces are plain characters', () => {
  for (const [glob, path, matches] of cases) {
    assert.equal(globToRegExp(glob).test(path), matches, `${glob} against ${path}`);
  }
});

test('a glob is anchored: a longer path or a prefix never matches', () => {
  assert.equal(globToRegExp('src/a.ts').test('xsrc/a.ts'), false);
  assert.equal(globToRegExp('src/a.ts').test('src/a.tsx'), false);
});
