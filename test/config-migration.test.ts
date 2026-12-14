import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createEnvironmentService } from '../src/runtime/environment.ts';
import { createFileService } from '../src/runtime/files.ts';
import { createMigrationService, planConfigMigration } from '../src/runtime/migrations.ts';
import { ConfigFilesV1 } from '../src/runtime/migrations/1-to-config-files.ts';
import { MigrationStep } from '../src/runtime/migrations/step.ts';
import type { ConfigDocument } from '../src/runtime/config-file.ts';

class FixtureStep extends MigrationStep {
  readonly date = '2026-12-14';
  readonly id: string;
  readonly fromVersion: number;
  readonly toVersion: number;
  private readonly effect: (doc: ConfigDocument | null) => ConfigDocument;
  constructor(from: number, effect: (doc: ConfigDocument | null) => ConfigDocument) {
    super();
    this.fromVersion = from;
    this.toVersion = from + 1;
    this.id = 'fixture-' + this.toVersion;
    this.effect = effect;
  }

  apply(doc: ConfigDocument | null) {
    return this.effect(doc);
  }
}

test('migrations run only missing versions in order, and do not mutate the source', () => {
  const calls: number[] = [];
  const step = (from: number) =>
    new FixtureStep(from, (doc) => {
      assert(doc);
      calls.push(from + 1);
      (doc.nested as { current: number }).current = from + 1;
      return { ...doc, version: from + 1 };
    });
  const steps = [step(2), new ConfigFilesV1(), step(1)];
  const env = createEnvironmentService({});
  const original = { version: 1, nested: { current: 1 } };
  const migrated = planConfigMigration(original, env, steps, 3);
  assert.deepEqual(calls, [2, 3]);
  assert.deepEqual(migrated.applied, ['fixture-2', 'fixture-3']);
  assert.deepEqual(original, { version: 1, nested: { current: 1 } });
  assert.deepEqual(migrated.document, { version: 3, nested: { current: 3 } });
  assert.deepEqual(planConfigMigration(migrated.document, env, steps, 3).applied, []);
  assert.deepEqual(calls, [2, 3]);
});

test('missing, duplicate, wrong-output and downgrade steps fail closed', () => {
  const env = createEnvironmentService({});
  const step = new ConfigFilesV1();
  assert.throws(() => planConfigMigration({ version: 1 }, env, [step], 3), /missing.*version 1/);
  assert.throws(() => planConfigMigration(null, env, [step, step], 1), /duplicate/);
  assert.throws(() => planConfigMigration({ version: 2 }, env, [step], 1), /cannot be downgraded/);
  assert.throws(
    () => planConfigMigration({ version: 1 }, env, [new FixtureStep(1, () => ({ version: 3 }))], 2),
    /wrong version/,
  );
});

test('the first migration seeds defaults without Env and imports only safe ForgeHands values when set', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'forgehands-migration-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const files = createFileService();
  const path = join(dir, 'config.yaml');
  const first = createMigrationService(createEnvironmentService({ NODE_ENV: 'production' }), files).load(path);
  const original = await readFile(path, 'utf8');
  assert.equal(first.file.settings.PORT, '8080');
  assert.equal(first.file.settings.ALLOWED_REPOS, undefined);
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  createMigrationService(createEnvironmentService({ PORT: '9091' }), files)
    .load(path)
    .commit();
  assert.equal(await readFile(path, 'utf8'), original);
  assert.deepEqual(await readdir(dir), ['config.yaml']);

  const imported = createMigrationService(
    createEnvironmentService({ ALLOWED_REPOS: 'owner/test', FORGE_TOKEN: 'test-secret', RUN_HISTORY: '1' }),
    files,
  ).load(join(dir, 'another.yaml'));
  assert.equal(imported.file.settings.RUN_HISTORY, '1');
  assert.equal(imported.file.settings.ALLOWED_REPOS, 'owner/test');
  assert.equal(imported.file.settings.FORGE_TOKEN, undefined);

  const mixed = createMigrationService(
    createEnvironmentService({ PORT: '9091', AGENT_SECRETS: 'PORT', ALLOWED_REPOS: 'owner/test' }),
    files,
  ).load(join(dir, 'third.yaml'));
  assert.equal(mixed.file.settings.PORT, undefined);
  assert.equal(mixed.file.settings.ALLOWED_REPOS, 'owner/test');
});

test('replacing a migrated file backs up the old bytes and refuses a changed source', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'forgehands-migration-replace-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'config.yaml');
  const files = createFileService();
  await writeFile(path, '# previous\nversion: 1\n');
  assert.throws(() => files.replaceMigratedConfig(path, 'wrong source', 'version: 2\n'), /changed during migration/);
  assert.deepEqual(await readdir(dir), ['config.yaml']);
  files.replaceMigratedConfig(path, '# previous\nversion: 1\n', 'version: 2\n');
  assert.equal(await readFile(path, 'utf8'), 'version: 2\n');
  const backup = (await readdir(dir)).find((p) => p.endsWith('.bak'));
  assert(backup);
  assert.equal(await readFile(join(dir, backup), 'utf8'), '# previous\nversion: 1\n');
  assert.equal((await stat(join(dir, backup))).mode & 0o777, 0o600);
});
