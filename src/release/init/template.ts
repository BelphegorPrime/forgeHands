import { readFile } from 'node:fs/promises';

// Templates ship inside ForgeHands' own package. Only a name from this directory is accepted, so neither a repository nor ticket text
// can point the loader at another file.
const templateDirectory = new URL('./templates/', import.meta.url);
const templateName = /^[a-z0-9-]+\.yaml$/;

export async function loadInitTemplate(
  name: string,
  read: (url: URL) => Promise<string> = (url) => readFile(url, 'utf8'),
): Promise<string> {
  if (!templateName.test(name)) throw new Error('unknown init template: ' + JSON.stringify(name));
  return read(new URL(name, templateDirectory));
}
