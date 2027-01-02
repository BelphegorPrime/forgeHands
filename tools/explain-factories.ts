import { readFileSync } from 'node:fs';
import { explainFactories } from '../src/agent/factory-routes.ts';
import { decodeConfigDocument, parseConfigDocument } from '../src/runtime/config-file.ts';
import { parseFactoryProfiles } from '../src/runtime/config/factory-profiles.ts';
import { parseRoutes } from '../src/runtime/config/routes.ts';
import { createCheckRegistry } from '../src/runtime/extensions.ts';

// Prints what the factory profiles of a config file make of its routes. It reads that one file, asks no server and starts nothing.
function main(args: string[]): number {
  if (args.length !== 1) {
    process.stderr.write('Usage: node tools/explain-factories.ts CONFIG_FILE\n');
    return 2;
  }
  let document: ReturnType<typeof decodeConfigDocument>;
  try {
    document = decodeConfigDocument(parseConfigDocument(readFileSync(args[0], 'utf8')));
  } catch {
    // The parser's own message can quote the file, so it is not printed.
    process.stderr.write('Cannot read this file as a ForgeHands configuration.\n');
    return 2;
  }
  // The file wins over the environment, as it does when ForgeHands starts.
  const routes = document.settings.LABEL_ROUTES ?? process.env.LABEL_ROUTES;
  if (!routes) {
    process.stderr.write('No routes: set openHands.routes in the file, or LABEL_ROUTES in the environment.\n');
    return 2;
  }
  try {
    const profiles = parseFactoryProfiles(document.factoryProfiles, createCheckRegistry());
    process.stdout.write(JSON.stringify(explainFactories(profiles, parseRoutes(routes)), null, 2) + '\n');
    return 0;
  } catch (error) {
    // These messages name the entry at fault, never a secret: profiles and routes hold none.
    process.stderr.write((error as Error).message + '\n');
    return 1;
  }
}

process.exitCode = main(process.argv.slice(2));
