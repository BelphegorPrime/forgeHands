import { readFile } from 'node:fs/promises';
import { verifierPin } from './verifier-pin.ts';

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

// The template carries one marker where the verifier's commit goes. The pin must be a full commit id: a template rendered with the
// placeholder value would fetch nothing the workflow can trust, so rendering refuses it.
export const verifierPinMarker = '__VERIFIER_PIN__';

export function renderInitTemplate(text: string, pin: string = verifierPin): string {
  if (!/^[0-9a-f]{40}$/.test(pin))
    throw new Error(
      'init template verifier pin is not set (' +
        JSON.stringify(pin) +
        '); the release process sets it in verifier-pin.ts',
    );
  return text.split(verifierPinMarker).join(pin);
}
