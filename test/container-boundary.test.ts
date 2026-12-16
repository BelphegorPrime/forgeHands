// The container is the composition root's tool. Only src/runtime/ and the entry point create a scope, resolve from it or import
// its registration API. Every other module gets its collaborators through the constructor, as the decorators declare them.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

function sources(dir = 'src'): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name).split('\\').join('/');
    return statSync(path).isDirectory() ? sources(path) : path.endsWith('.ts') ? [path] : [];
  });
}

const composition = (file: string) => file.startsWith('src/runtime/') || file === 'src/index.ts';

test('only the composition root creates a scope, resolves from it or imports its registration API', () => {
  const offenders: string[] = [];
  for (const file of sources()) {
    if (composition(file)) continue;
    const text = readFileSync(file, 'utf8');
    if (/from ['"]\.{1,2}\/(?:[^'"]*\/)?runtime\/container\.ts['"]/.test(text))
      offenders.push(`${file}: imports the scope`);
    if (/from ['"]tsyringe['"]/.test(text)) {
      const names = [...text.matchAll(/import\s+(?:type\s+)?\{([^}]*)\}\s+from\s+['"]tsyringe['"]/g)].flatMap((m) =>
        m[1]
          .split(',')
          .map((name) => name.trim().replace(/^type\s+/, ''))
          .filter(Boolean),
      );
      for (const name of names)
        if (name !== 'inject' && name !== 'injectable') offenders.push(`${file}: imports ${name}`);
    }
    if (/\bnew Scope\(|\.scope\.(?:resolve|singleton|value|provide)\(/.test(text))
      offenders.push(`${file}: uses a scope`);
  }
  assert.deepEqual(offenders, []);
});

test('reflect-metadata is loaded exactly by the files that use the container, so its metadata exists before their classes are defined', () => {
  const offenders = sources().filter((file) => {
    const text = readFileSync(file, 'utf8');
    return /['"]reflect-metadata['"]/.test(text) !== /['"]tsyringe['"]/.test(text);
  });
  assert.deepEqual(offenders, []);
});

// The tools under tools/ run from their sources with Node's type stripping (the release workflows run them without a build). A
// decorator cannot be stripped, so no tool may reach a decorated module through its imports.
test('no tool reaches a decorated module, because the tools run without the build', () => {
  const decorated = new Set(sources().filter((file) => /@injectable\(|@inject\(/.test(readFileSync(file, 'utf8'))));
  assert.ok(decorated.size > 0, 'the decorated modules are found');
  const tools = readdirSync('tools')
    .filter((name) => /\.(?:ts|mjs)$/.test(name))
    .map((name) => join('tools', name));
  const offenders: string[] = [];
  for (const tool of tools) {
    const seen = new Set<string>();
    const pending = [tool];
    while (pending.length) {
      const file = pending.pop() as string;
      if (seen.has(file)) continue;
      seen.add(file);
      if (decorated.has(file)) {
        offenders.push(`${tool} reaches ${file}`);
        break;
      }
      const text = readFileSync(file, 'utf8');
      for (const match of text.matchAll(/(?:from|import\()\s*'(\.{1,2}\/[^']+)'/g)) {
        const next = join(file, '..', match[1]).replace(/\.js$/, '.ts').split('\\').join('/');
        try {
          if (statSync(next).isFile()) pending.push(next);
        } catch {
          // Not a source file of this repository (a package, or an asset that is read at run time).
        }
      }
    }
  }
  assert.deepEqual(offenders, []);
});
