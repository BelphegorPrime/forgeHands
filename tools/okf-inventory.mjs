import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const mode = process.argv[2];
if (!['--write', '--staged', '--check'].includes(mode) || process.argv.length !== 3) {
  console.error('Usage: node tools/okf-inventory.mjs --write|--staged|--check');
  process.exit(2);
}

const root = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trimEnd();
const git = (...args) => execFileSync('git', args, { cwd: root });
const inventory = 'knowledge/inventory.json';
const staged = mode === '--staged';

try {
  const paths = [
    ...new Set(
      git(
        'ls-files',
        '-z',
        ...(mode === '--write' ? ['--cached', '--others', '--exclude-standard'] : []),
        '--',
        'knowledge/',
      )
        .toString('utf8')
        .split('\0')
        .filter((name) => name && name !== inventory),
    ),
  ].sort();
  if (!paths.includes('knowledge/index.md')) throw new Error('Missing knowledge/index.md.');

  const entries = paths.map((name) => ({
    path: name.slice('knowledge/'.length),
    sha256: createHash('sha256')
      .update(staged ? git('show', `:${name}`) : readFileSync(join(root, name)))
      .digest('hex'),
  }));
  const expected = `${JSON.stringify({ algorithm: 'sha256', files: entries }, null, 2)}\n`;
  const target = join(root, inventory);

  if (mode === '--check') {
    if (readFileSync(target, 'utf8') !== expected) {
      throw new Error('Stale OKF inventory. Run node tools/okf-inventory.mjs --write and commit the result.');
    }
  } else {
    if (staged) {
      const current = git('status', '--porcelain=v1', '--', inventory).toString('utf8');
      if (current.split('\n').some((line) => line && line[1] !== ' ')) {
        throw new Error('OKF inventory has unstaged changes; stage or stash them before committing.');
      }
    }
    writeFileSync(target, expected);
    if (staged) git('add', '--', inventory);
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
