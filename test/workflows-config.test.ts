import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { decodeConfigDocument, parseConfigDocument } from '#src/runtime/config-file.js';
import { loadConfig } from '#src/runtime/config/load.js';
import { CheckRegistry, createCheckRegistry } from '#src/runtime/extensions.js';

const PLANNER = '22222222-2222-4222-8222-222222222222';
const WORKER = '33333333-3333-4333-8333-333333333333';

const env = {
  FORGE_URL: 'https://forge.example',
  FORGE_TOKEN: 'forge-token-value-long-enough',
  FORGE_WEBHOOK_SECRET: 'forgejo-test-secret-long-enough',
  OPENHANDS_API_URL: 'http://openhands:8000/',
  OPENHANDS_API_KEY: 'openhands-key-value-long-enough',
  ALLOWED_REPOS: 'owner/project',
  LABEL_ROUTES: JSON.stringify({
    'ai:plan': { profile: PLANNER, tier: 'strong' },
    'ai:ready': { profile: WORKER, tier: 'default' },
  }),
};

const workflows = {
  version: 1,
  definitions: [
    {
      id: 'bugfix',
      version: 1,
      trigger: { label: 'ai:bugfix' },
      repositories: ['owner/project'],
      on_failure: 'human',
      stages: [
        { id: 'plan', route: 'ai:plan', timeout_minutes: 60 },
        { id: 'fix', route: 'ai:ready', depends_on: ['plan'], timeout_minutes: 120 },
      ],
    },
  ],
};

test('an install without a workflows section loads with no workflows, as before', () => {
  const config = loadConfig(env);
  assert.equal('workflows' in config, false);
  assert.deepEqual(loadConfig(env, undefined, env, {}), config);
});

test('a trusted workflows section is compiled into the loaded config with the routes of the start', () => {
  const config = loadConfig(env, undefined, env, { workflows: { raw: workflows, checks: createCheckRegistry() } });
  assert.equal(config.workflows?.definitions.length, 1);
  assert.equal(config.workflows?.definitions[0]?.stages[1]?.route?.tier, 'default');
  assert.deepEqual(
    config.workflows?.definitions[0]?.stages.map((stage) => stage.id),
    ['plan', 'fix'],
  );
});

test('a workflow that names a route missing from LABEL_ROUTES stops the load, and the message names the stage', () => {
  const raw = structuredClone(workflows);
  raw.definitions[0].stages[1].route = 'ai:missing';
  assert.throws(
    () => loadConfig(env, undefined, env, { workflows: { raw, checks: createCheckRegistry() } }),
    /workflows definition 1 \(bugfix\), stage fix: route must name a LABEL_ROUTES entry/,
  );
});

test('a workflow cannot use a check that the operator registry does not hold', () => {
  const [definition] = workflows.definitions;
  const raw = {
    ...workflows,
    definitions: [
      {
        ...definition,
        stages: [
          definition.stages[0],
          { id: 'gate', check: { id: 'documentation-drift', version: 1 }, timeout_minutes: 5 },
        ],
      },
    ],
  };
  assert.throws(
    () => loadConfig(env, undefined, env, { workflows: { raw, checks: new CheckRegistry() } }),
    /registered workflow check/,
  );
});

test('a workflows section is read as one trusted section and adds no environment setting', () => {
  const text = `version: 1
forge:
  allowedRepos:
    - owner/project
openHands:
  routes:
    ai:ready:
      profile: ${WORKER}
workflows:
  version: 1
  definitions: []
`;
  const document = decodeConfigDocument(parseConfigDocument(text));
  assert.equal(document.workflows !== undefined, true);
  assert.equal(
    Object.keys(document.settings).some((name) => /WORKFLOW/.test(name)),
    false,
  );
  assert.equal(document.settings.ALLOWED_REPOS, 'owner/project');
});

test('the example config file compiles with its own routes, checks and repositories', () => {
  const text = readFileSync(new URL('../docs/examples/workflows.yaml', import.meta.url), 'utf8');
  const document = decodeConfigDocument(parseConfigDocument(text));
  const config = loadConfig(
    {
      ...document.settings,
      FORGE_URL: env.FORGE_URL,
      FORGE_TOKEN: env.FORGE_TOKEN,
      FORGE_WEBHOOK_SECRET: env.FORGE_WEBHOOK_SECRET,
      OPENHANDS_API_KEY: env.OPENHANDS_API_KEY,
    },
    undefined,
    {},
    { workflows: { raw: document.workflows, checks: createCheckRegistry() } },
  );
  assert.deepEqual(
    config.workflows?.definitions.map((definition) => definition.id),
    ['bugfix', 'feature', 'migration'],
  );
  const revisions = config.workflows?.definitions.map((definition) => definition.revision) ?? [];
  assert.equal(new Set(revisions).size, 3);
});
