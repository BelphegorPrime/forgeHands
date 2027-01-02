import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { loadOpenapi } from './helpers/openapi.ts';

function interfaceMembers(source: string) {
  const interfaces = new Map<string, Map<string, boolean>>();
  const text = source.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, '');
  for (const match of text.matchAll(/\bexport interface (\w+)\s*\{/g)) {
    const members = new Map<string, boolean>();
    const tokens = /\s+|"[^"\n]*"|'[^'\n]*'|\w+|[^\s]/gy;
    tokens.lastIndex = match.index + match[0].length;
    let depth = 0;
    let start = true;
    for (let token; (token = tokens.exec(text)); ) {
      const value = token[0];
      if (value === '}' && depth === 0) break;
      if (depth === 0 && start && !/^\s/.test(value)) {
        const member = /^\s*(\?)?\s*:/.exec(text.slice(tokens.lastIndex));
        assert.ok(member && /^\w+$/.test(value), `Unsupported member in ${match[1]}: ${value}`);
        members.set(value, !member[1]);
        start = false;
      }
      if ('{<(['.includes(value)) depth++;
      if ('}>)]'.includes(value)) depth--;
      if (depth === 0 && value === ';') start = true;
    }
    interfaces.set(match[1], members);
  }
  return interfaces;
}

const { schemas } = (await loadOpenapi()).components;
for (const [file, names] of [
  ['src/server/status/types.ts', ['Status', 'Summary', 'TierStats', 'TierTokens', 'CloneBreakerStatus']],
  [
    'ui/src/types.ts',
    ['DashboardStatus', 'Summary', 'RevertRate', 'TierStats', 'Run', 'Issue', 'FactoryStatus', 'CloneBreakerStatus'],
  ],
] as const) {
  const interfaces = interfaceMembers(await readFile(new URL(`../${file}`, import.meta.url), 'utf8'));
  for (const name of new Set([...names, ...[...interfaces.keys()].filter((key) => Object.hasOwn(schemas, key))])) {
    const schema = name === 'Status' ? 'StatusSnapshot' : name;
    test(`schema ${schema} lists the same properties and required members as ${name} in ${file}`, () => {
      const members = interfaces.get(name);
      assert.ok(members, `Missing interface ${name}`);
      assert.ok(schemas[schema]?.properties, `Missing properties for ${schema}`);
      assert.deepEqual(Object.keys(schemas[schema].properties).sort(), [...members.keys()].sort(), 'properties');
      assert.deepEqual(
        [...schemas[schema].required].sort(),
        [...members]
          .filter(([, required]) => required)
          .map(([key]) => key)
          .sort(),
        'required',
      );
    });
  }
}

test('StatusRun documents optional roles and sparse non-null tokens, and the ticket totals use the same counters', () => {
  const keys = ['prompt', 'completion', 'cache_read', 'cache_write', 'reasoning'];
  const statusRun = schemas.StatusRun;
  assert.equal(statusRun.$ref, '#/components/schemas/Run');
  const required = [...(schemas.Run.required ?? []), ...(statusRun.required ?? [])];
  assert.ok(!required.includes('tokens'), 'a run can omit all token counters');
  assert.ok(!required.includes('role'));
  assert.equal(statusRun.properties.role.type, 'string');
  assert.deepEqual(statusRun.properties.role.enum, ['planner', 'worker', 'reviewer', 'security_review']);
  const tokens = statusRun.properties.tokens;
  assert.equal(tokens.type, 'object');
  assert.equal(tokens.additionalProperties, false);
  assert.deepEqual(tokens.required ?? [], []);
  assert.deepEqual(tokens.properties, Object.fromEntries(keys.map((key) => [key, { type: 'number' }])));
  assert.equal(tokens.properties.prompt.minimum ?? 0, 0, 'a reported zero is valid');
  assert.equal(schemas.UsageBreakdown.properties.tokens.$ref, '#/components/schemas/RunTokens');
  assert.deepEqual(
    schemas.UsageBreakdown.required,
    ['runs', 'reported'],
    'a ticket without reported tokens omits them',
  );
});

test('only a single run has a cost in the status schemas, and both token rankings require tokens', () => {
  assert.ok(schemas.Run.required.includes('cost'));
  assert.deepEqual(schemas.Run.properties.cost.type, ['number', 'null']);
  for (const name of ['Summary', 'RunUsage', 'UsageBreakdown', 'IssueRunUsage', 'ExpensiveIssue']) {
    assert.ok(!Object.hasOwn(schemas[name].properties, 'cost'), name + ' has no cost');
    assert.ok(!(schemas[name].required ?? []).includes('cost'), name + ' requires no cost');
  }
  assert.ok(!Object.hasOwn(schemas.AttemptAnalytics.properties, 'currencies'));
  for (const name of ['StatusSnapshot', 'DashboardStatus']) {
    const row = schemas[name].properties.most_expensive_open_issues.items;
    assert.deepEqual(row.required, ['issue', 'issue_url', 'title', 'tokens']);
    assert.deepEqual(Object.keys(row.properties), row.required);
  }
});

test('StatusIssue lists role totals under the four fixed roles, each with sparse tokens and no cost', () => {
  const roles = ['planner', 'worker', 'reviewer', 'security_review'];
  const byRole = schemas.StatusIssue.properties.usage_by_role;
  assert.equal(byRole.type, 'object');
  assert.equal(byRole.additionalProperties, false);
  assert.deepEqual(Object.keys(byRole.properties), roles);
  assert.ok(!(schemas.StatusIssue.required ?? []).includes('usage_by_role'), 'a ticket without a role has no totals');
  for (const role of roles) assert.equal(byRole.properties[role].$ref, '#/components/schemas/RunUsage');
  const usage = schemas.RunUsage;
  assert.deepEqual(usage.required ?? [], []);
  assert.equal(usage.additionalProperties, false);
  assert.deepEqual(Object.keys(usage.properties), ['tokens']);
  assert.equal(schemas.RunTokens.$ref, undefined);
  assert.deepEqual(schemas.RunTokens.required ?? [], [], 'a role can omit every token counter');
  assert.deepEqual(Object.keys(schemas.RunTokens.properties), [
    'prompt',
    'completion',
    'cache_read',
    'cache_write',
    'reasoning',
  ]);
});
