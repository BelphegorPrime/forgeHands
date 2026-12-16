import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFile, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const [rawArg, reportArg] = process.argv.slice(2);
assert.ok(rawArg && reportArg, 'Usage: node test/ci-e2e/coverage.mjs RAW_DIRECTORY REPORT_DIRECTORY');
const raw = resolve(rawArg);
const report = resolve(reportArg);
const root = new URL('../../', import.meta.url);
const normalized = await mkdtemp(join(tmpdir(), 'forgehands-e2e-v8-'));

try {
  const files = (await readdir(raw)).filter((file) => /^coverage-\d+-\d+-\d+\.json$/.test(file));
  assert.ok(files.length >= 2, 'Expected V8 coverage from both ForgeHands processes across the restart');
  for (const file of files) {
    const { result } = JSON.parse(await readFile(join(raw, file), 'utf8'));
    const service = result.filter(({ url }) => url.startsWith('file:///app/dist/src/'));
    assert.ok(
      service.some(({ url }) => url === 'file:///app/dist/src/index.js'),
      'The snapshot must be from the ForgeHands process',
    );
    for (const entry of service) {
      // The image runs the compiled backend. Its JavaScript maps back to src/*.ts through the source maps that the build
      // writes next to dist/src, so the checked-out build is the file to rebase onto. Never count fixture or dependency code.
      const relative = entry.url.slice('file:///app/'.length);
      assert.match(relative, /^dist\/src\/[A-Za-z0-9_./-]+\.js$/);
      assert.ok(!relative.split('/').includes('..'));
      const source = new URL(relative, root);
      assert.ok((await stat(source)).isFile());
      entry.url = source.href;
    }
    await writeFile(join(normalized, file), JSON.stringify({ result: service }));
  }

  execFileSync(
    process.execPath,
    [
      fileURLToPath(new URL('node_modules/c8/bin/c8.js', root)),
      'report',
      '--temp-directory',
      normalized,
      '--reports-dir',
      report,
      '--all',
      '--src',
      'dist/src',
      '--include',
      'dist/src/**/*.js',
      '--extension',
      '.js',
      '--reporter',
      'text-summary',
      '--reporter',
      'json-summary',
      '--reporter',
      'lcov',
    ],
    { cwd: fileURLToPath(root), stdio: 'inherit' },
  );
  const summary = JSON.parse(await readFile(join(report, 'coverage-summary.json'), 'utf8'));
  assert.ok(summary.total.lines.covered > 0, 'No ForgeHands lines were recorded');
  for (const file of ['lcov.info', 'lcov-report/index.html']) {
    assert.ok((await stat(join(report, file))).size > 0, 'Missing coverage output: ' + file);
  }
  if (process.env.GITHUB_STEP_SUMMARY) {
    const rows = ['lines', 'statements', 'functions', 'branches'].map((name) => {
      const { covered, total, pct } = summary.total[name];
      return '| ' + name + ' | ' + covered + ' / ' + total + ' | ' + pct + '% |';
    });
    await appendFile(
      process.env.GITHUB_STEP_SUMMARY,
      [
        '## ForgeHands image E2E coverage',
        '',
        '| Metric | Covered | Coverage |',
        '| --- | ---: | ---: |',
        ...rows,
        '',
      ].join('\n') + '\n',
    );
  }
} finally {
  await rm(normalized, { force: true, recursive: true });
}
