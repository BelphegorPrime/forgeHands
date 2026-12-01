import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';

export const OPENAPI_PATH = fileURLToPath(new URL('../../openapi.yaml', import.meta.url));

export function parseOpenapi(text: string): unknown {
  return parse(text);
}

export async function loadOpenapi(): Promise<Record<string, any>> {
  return parseOpenapi(await readFile(OPENAPI_PATH, 'utf8')) as Record<string, any>;
}
