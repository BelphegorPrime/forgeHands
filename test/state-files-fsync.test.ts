import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createStateFiles, type StateFileHandle, type StateFileSystem } from '#src/runtime/files.js';

// A fake filesystem that records every call in order; `failSync` makes the temporary file's fsync fail.
function fakeFs(failSync = false) {
  const calls: string[] = [];
  const fs: StateFileSystem = {
    mkdir: async () => {
      calls.push('mkdir');
    },
    open: async (path, flags, mode) => {
      calls.push(`open ${flags} ${mode.toString(8)} ${path.includes('.tmp') ? 'temp' : 'dir'}`);
      const handle: StateFileHandle = {
        writeFile: async () => {
          calls.push('write');
        },
        sync: async () => {
          calls.push('sync temp');
          if (failSync) throw Object.assign(new Error('EIO'), { code: 'EIO' });
        },
        close: async () => {
          calls.push('close temp');
        },
      };
      return handle;
    },
    openDirectory: async () => {
      calls.push('open dir');
      return {
        writeFile: async () => {},
        sync: async () => {
          calls.push('sync dir');
        },
        close: async () => {
          calls.push('close dir');
        },
      };
    },
    rename: async (from, to) => {
      calls.push(
        'rename ' +
          (from.includes('.tmp') ? 'temp' : 'other') +
          ' to ' +
          (to.endsWith('jobs.json') ? 'ledger' : 'other'),
      );
    },
    rm: async (path) => {
      calls.push('rm ' + (path.includes('.tmp') ? 'temp' : 'other'));
    },
    readText: async () => '',
  };
  return { fs, calls };
}

test('ledger write syncs the temporary file before the rename and the directory after it', async () => {
  const { fs, calls } = fakeFs();
  await createStateFiles(fs).writeText('/data/jobs.json', '{}');
  const sync = calls.indexOf('sync temp');
  const rename = calls.findIndex((call) => call.startsWith('rename temp to ledger'));
  assert.ok(sync > 0 && rename > sync, `temporary file must be synced before the rename: ${calls.join(' | ')}`);
  assert.ok(calls.indexOf('close temp') > sync, 'the temporary file is closed after its sync');
  assert.ok(calls.indexOf('sync dir') > rename, `directory is synced after the rename: ${calls.join(' | ')}`);
  assert.equal(calls[0], 'mkdir');
  assert.equal(calls.includes('rm temp'), false, 'a successful write leaves no temporary file to remove');
});

test('ledger temporary file is created private (mode 0600) and exclusively', async () => {
  const { fs, calls } = fakeFs();
  await createStateFiles(fs).writeText('/data/jobs.json', '{}');
  assert.ok(calls.includes('open wx 600 temp'), calls.join(' | '));
});

test('a failed fsync of the ledger keeps the previous file: no rename and the temporary file is removed', async () => {
  const { fs, calls } = fakeFs(true);
  await assert.rejects(createStateFiles(fs).writeText('/data/jobs.json', '{}'), /EIO/);
  assert.equal(
    calls.some((call) => call.startsWith('rename')),
    false,
    `nothing may be renamed over the ledger: ${calls.join(' | ')}`,
  );
  assert.ok(calls.includes('rm temp'), calls.join(' | '));
});

test('a ledger write on the real filesystem leaves the new content, private mode and no temporary file', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'state-files-'));
  try {
    const file = join(dir, 'jobs.json');
    const files = createStateFiles();
    await files.writeText(file, '{"version":8}');
    await files.writeText(file, '{"version":9}');
    assert.equal(await files.readText(file), '{"version":9}');
    assert.equal((await stat(file)).mode & 0o777, 0o600);
    assert.deepEqual(
      (await readdir(dir)).filter((name) => name.endsWith('.tmp')),
      [],
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a keepPrevious write keeps the replaced ledger as .bak with private mode and no temporary files', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'state-files-bak-'));
  try {
    const file = join(dir, 'jobs.json');
    const files = createStateFiles();
    await files.writeText(file, '{"version":8}', { keepPrevious: true });
    assert.equal(
      await files.readText(file + '.bak').catch(() => null),
      null,
      'the first write has no previous generation',
    );
    await files.writeText(file, '{"version":9}', { keepPrevious: true });
    assert.equal(await files.readText(file), '{"version":9}');
    assert.equal(await files.readText(file + '.bak'), '{"version":8}');
    assert.equal((await stat(file + '.bak')).mode & 0o777, 0o600);
    assert.deepEqual(
      (await readdir(dir)).filter((name) => name.endsWith('.tmp')),
      [],
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
