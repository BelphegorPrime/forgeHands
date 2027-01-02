import { readFileSync } from 'node:fs';
import { decodeConfigDocument, parseConfigDocument } from '../src/runtime/config-file.ts';
import { parseRoutes } from '../src/runtime/config/routes.ts';
import { parseWorkflows } from '../src/runtime/config/workflows.ts';
import { createCheckRegistry } from '../src/runtime/extensions.ts';

// Prints the compiled plans of the workflows section of a config file, with the revision of each. It reads that one file, asks no server
// and starts nothing. The routes and the allowed repositories come from the file, as they do when ForgeHands starts.
function main(args: string[]): number {
  if (args.length !== 1) {
    process.stderr.write('Usage: node tools/explain-workflows.ts CONFIG_FILE\n');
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
  if (document.workflows === undefined) {
    process.stdout.write(JSON.stringify({ version: 1, definitions: [] }, null, 2) + '\n');
    return 0;
  }
  // The file wins over the environment, as it does when ForgeHands starts.
  const routes = document.settings.LABEL_ROUTES ?? process.env.LABEL_ROUTES ?? '';
  const repositories = document.settings.ALLOWED_REPOS ?? process.env.ALLOWED_REPOS ?? '';
  try {
    const plans = parseWorkflows(document.workflows, {
      routes: parseRoutes(routes),
      allowedRepos: new Set(
        repositories
          .split(',')
          .map((value) => value.trim().toLowerCase())
          .filter(Boolean),
      ),
      checks: createCheckRegistry(),
    });
    process.stdout.write(JSON.stringify(plans, null, 2) + '\n');
    return 0;
  } catch (error) {
    // These messages name the entry at fault and never a value from the file.
    process.stderr.write((error as Error).message + '\n');
    return 1;
  }
}

process.exitCode = main(process.argv.slice(2));
