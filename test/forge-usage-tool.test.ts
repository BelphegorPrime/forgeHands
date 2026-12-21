import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../tools/check-forge-usage.mjs', import.meta.url));
const { loadTypeScriptAst } = await import('../tools/check-forge-usage.mjs');

function audit(files: Record<string, string>) {
  const temp = mkdtempSync(join(tmpdir(), 'forge-usage-'));
  try {
    const config = JSON.stringify({
      compilerOptions: { strict: true, module: 'nodenext', noEmit: true, allowImportingTsExtensions: true },
      include: ['src', 'test'],
    });
    for (const [file, contents] of Object.entries({ 'tsconfig.json': config, ...files })) {
      const path = join(temp, file);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, contents);
    }
    return spawnSync(process.execPath, [cli, temp], { encoding: 'utf8' });
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

test('Forge audit resolves real member symbols and follows only runtime-reachable modules', () => {
  const result = audit({
    'src/index.ts': `
      import './barrel.ts';
      import type { Example } from './types-only.ts';
      type Alias = Example;
      void import('./lazy.ts');
    `,
    'src/barrel.ts': `export { run } from './run.ts'; export type { Spare } from './spare.ts';`,
    'src/types/forge.ts': `
      export interface Forge { getIssue(): void; getPull(): void; listIssues?(): void; }
      export class Adapter implements Forge { getIssue() {} getPull() {} listIssues() {} }
    `,
    'src/run.ts': `
      import { Adapter, type Forge } from './types/forge.ts';
      export function run(forge: Pick<Forge, 'getIssue' | 'getPull'>) {
        forge.getIssue();
        const { getIssue: runIssue } = forge;
        runIssue();
        forge['getPull']();
        new Adapter().getPull();
        ({ listIssues() {} }).listIssues();
      }
    `,
    'src/spare.ts': `
      import type { Forge } from './types/forge.ts';
      export type Spare = Forge['listIssues'];
      export function onlyTypeImported(input: Forge) { input.getIssue(); }
    `,
    'src/types-only.ts': `
      import type { Forge } from './types/forge.ts';
      export type Example = Forge['listIssues'];
      export function notProduction(input: Forge) { input.getIssue(); }
    `,
    'src/lazy.ts': `
      import type { Forge } from './types/forge.ts';
      export function lazy(input: Forge) { input.getIssue(); }
    `,
    'test/fixture.test.ts': `
      import { Adapter } from '../src/types/forge.ts';
      new Adapter().listIssues();
    `,
  });
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.deepEqual(
    {
      ...report,
      methods: report.methods.map((row: { locations: unknown; [key: string]: unknown }) => {
        const { locations: _, ...method } = row;
        return method;
      }),
    },
    {
      entry: 'src/index.ts',
      methods: [
        { name: 'getIssue', production: 3, test: 0, outsideEntry: 2, directProductionCalls: 2 },
        { name: 'getPull', production: 2, test: 0, outsideEntry: 0, directProductionCalls: 2 },
        { name: 'listIssues', production: 0, test: 1, outsideEntry: 0, directProductionCalls: 0 },
      ],
    },
  );
  const list = report.methods.find(({ name }: { name: string }) => name === 'listIssues');
  assert.deepEqual(list.locations, [{ file: 'test/fixture.test.ts', line: 3, scope: 'test', directCall: true }]);
});

test('Forge audit fails instead of producing a misleading report with an unresolved import', () => {
  const result = audit({
    'src/index.ts': `import './missing.ts';`,
    'src/types/forge.ts': 'export interface Forge { getIssue(): void; }',
  });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /Unresolved runtime import \.\/missing\.ts in src\/index\.ts/);
  assert.equal(result.stdout, '');
});

test('Forge audit names the npm ci fix when the installed typescript has no ./ast export', async () => {
  const missing = Object.assign(new Error("Package subpath './ast' is not defined"), {
    code: 'ERR_PACKAGE_PATH_NOT_EXPORTED',
  });
  await assert.rejects(
    loadTypeScriptAst(() => Promise.reject(missing)),
    (error: Error) => {
      assert.match(
        error.message,
        /the installed typescript does not export \.\/ast; run npm ci so it matches package-lock\.json/,
      );
      assert.equal(error.cause, missing);
      return true;
    },
  );
});
