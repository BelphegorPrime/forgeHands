import assert from 'node:assert/strict';
import test from 'node:test';
import { parseFactoryProfiles } from '#src/runtime/config/factory-profiles.js';
import { CheckRegistry } from '#src/runtime/extensions.js';
import { decodeConfigDocument, parseConfigDocument } from '#src/runtime/config-file.js';

const legacy = `version: 1
server:
  port: 8080
`;

test('a legacy single-factory config file without factory_profiles keeps its settings and has no factory profiles', () => {
  const file = decodeConfigDocument(parseConfigDocument(legacy));
  assert.equal(file.factoryProfiles, undefined);
  assert.equal(parseFactoryProfiles(file.factoryProfiles, new CheckRegistry()), undefined);
  assert.deepEqual(file.settings, decodeConfigDocument(parseConfigDocument(legacy)).settings);
});

test('a factory_profiles section is read as one operator section and adds no environment setting', () => {
  const withProfiles = `${legacy}factory_profiles:
  profiles:
    - id: standard
      version: 1
      max_budget: 1.5
`;
  const file = decodeConfigDocument(parseConfigDocument(withProfiles));
  assert.deepEqual(file.settings, decodeConfigDocument(parseConfigDocument(legacy)).settings);
  assert.deepEqual(file.factoryProfiles, { profiles: [{ id: 'standard', version: 1, max_budget: 1.5 }] });
});

test('a factory_profiles section that is not a mapping is refused when it is parsed', () => {
  const file = decodeConfigDocument(parseConfigDocument('version: 1\nfactory_profiles: []\n'));
  assert.throws(
    () => parseFactoryProfiles(file.factoryProfiles, new CheckRegistry()),
    /factory_profiles must be a mapping/,
  );
});
