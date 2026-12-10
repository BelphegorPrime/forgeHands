import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { loadOpenapi } from './helpers/openapi.ts';

function findStructuralIssues(document: Record<string, any>): string[] {
  const issues: string[] = [];
  const resolveNode = (ref: string, root: any): any => {
    if (!ref.startsWith('#/')) return undefined;
    let current: any = root;
    for (const token of ref
      .slice(2)
      .split('/')
      .map((part) => part.replace(/~1/g, '/').replace(/~0/g, '~'))) {
      if (current === null || typeof current !== 'object' || !(token in current)) return undefined;
      current = current[token];
    }
    return current;
  };
  const walk = (value: any): void => {
    if (Array.isArray(value)) {
      value.forEach(walk);
    } else if (value && typeof value === 'object') {
      if ('$ref' in value && (typeof value.$ref !== 'string' || resolveNode(value.$ref, document) === undefined))
        issues.push(`unresolved $ref: ${value.$ref}`);
      for (const child of Object.values(value)) walk(child);
    }
  };
  const checkSecurity = (security: any, where: string): void => {
    if (!Array.isArray(security)) return;
    for (const requirement of security) {
      if (!requirement || typeof requirement !== 'object') continue;
      for (const name of Object.keys(requirement)) {
        if (!(name in (document.components?.securitySchemes ?? {})))
          issues.push(`${where} uses undefined security scheme ${name}`);
      }
    }
  };

  walk(document);
  checkSecurity(document.security, 'top-level security');
  const ids = new Set<string>();
  for (const [path, pathItem] of Object.entries(document.paths ?? {})) {
    for (const [method, operation] of Object.entries(pathItem as Record<string, any>)) {
      if (!['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace'].includes(method)) continue;
      const op = operation as Record<string, any>;
      if (!op.operationId) issues.push(`${method.toUpperCase()} ${path} has no operationId`);
      else if (ids.has(op.operationId)) issues.push(`duplicate operationId ${op.operationId}`);
      else ids.add(op.operationId);
      if (!op.summary) issues.push(`${method.toUpperCase()} ${path} has no summary`);
      if (!op.responses || typeof op.responses !== 'object' || !Object.keys(op.responses).length)
        issues.push(`${method.toUpperCase()} ${path} has no responses`);
      for (const [status, response] of Object.entries(op.responses ?? {})) {
        const resolved = (response as Record<string, any>)?.$ref
          ? resolveNode((response as Record<string, any>).$ref, document)
          : response;
        if (!(resolved as Record<string, any>)?.description)
          issues.push(`${method.toUpperCase()} ${path} response ${status} has no description`);
      }
      if (op.security !== undefined) checkSecurity(op.security, `${method.toUpperCase()} ${path}`);
    }
  }
  return issues;
}

test('declares openapi 3.2.x', async () => {
  const document = await loadOpenapi();
  assert.match(document.openapi, /^3\.2\.\d+$/);
});

test('has the required top-level fields', async () => {
  const document = await loadOpenapi();
  const packageJson = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  assert.ok(document.info?.title);
  assert.equal(document.info?.version, packageJson.version);
  assert.ok(Object.keys(document.paths ?? {}).length > 0);
});

test('every operation has an operationId, a summary and responses, and every operationId is unique', async () => {
  const issues = findStructuralIssues(await loadOpenapi()).filter((issue) =>
    /operationId|summary|responses/.test(issue),
  );
  assert.deepEqual(issues, [], issues.join('\n'));
});

test('every response has a description', async () => {
  const issues = findStructuralIssues(await loadOpenapi()).filter((issue) =>
    /response .* has no description/.test(issue),
  );
  assert.deepEqual(issues, [], issues.join('\n'));
});

test('every $ref resolves', async () => {
  const issues = findStructuralIssues(await loadOpenapi()).filter((issue) => issue.includes('$ref'));
  assert.deepEqual(issues, [], issues.join('\n'));
});

test('every security requirement names a defined security scheme', async () => {
  const issues = findStructuralIssues(await loadOpenapi()).filter((issue) =>
    issue.includes('undefined security scheme'),
  );
  assert.deepEqual(issues, [], issues.join('\n'));
});

test('checker finds a dangling $ref', () => {
  assert.ok(findStructuralIssues({ broken: { $ref: '#/missing' } }).some((issue) => issue.includes('$ref')));
});

test('checker finds an operation without responses', () => {
  assert.ok(
    findStructuralIssues({ paths: { '/broken': { get: { operationId: 'broken', summary: 'Broken' } } } }).some(
      (issue) => issue.includes('no responses'),
    ),
  );
});
