import type { RepositoryCredential, RepositoryCredentialRole, RepositoryCredentials } from '../../types.ts';

// The mapping of openHands.repositoryCredentials. This module only decodes and resolves it: nothing reads the result yet, so dispatch behaves as before.
// Every error names a fixed policy locator and a generic reason, never a repository key, a role name taken from the file, a binding name or a value,
// because the messages end up in the start log.

const LOCATOR = 'openHands.repositoryCredentials';
const ROLES: readonly RepositoryCredentialRole[] = ['worker', 'reviewer', 'managedReviewer', 'reader'];
const BROKER_REQUIRED = 'broker-required';
const REPOSITORY_KEY = /^[a-z0-9_.-]+\/[a-z0-9_.-]+$/;
const BINDING_NAME = /^[A-Z][A-Z0-9_]*$/;

function fail(where: string, reason: string): never {
  throw new Error(`${LOCATOR}${where}: ${reason}`);
}

// Only a plain mapping counts: an array, a scalar or a class instance would hide keys the YAML reader did not check.
function isPlainMapping(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

// Keys must already be canonical: a case variant or a path with "." or ".." segments is refused, not rewritten into a valid key.
function isCanonicalRepositoryKey(key: string): boolean {
  if (!REPOSITORY_KEY.test(key)) return false;
  const [owner, repo] = key.split('/');
  return owner !== '.' && owner !== '..' && repo !== '.' && repo !== '..';
}

// Returns undefined when the file has no repositoryCredentials at all. Otherwise the decoded policy; `reserved` maps each reserved binding
// name to its effective values, so a role may not name one and may not resolve to one of those values.
export function parseRepositoryCredentials(
  raw: unknown,
  secretEnv: Readonly<NodeJS.ProcessEnv>,
  reserved: ReadonlyMap<string, readonly string[]>,
): RepositoryCredentials | undefined {
  if (raw === undefined) return undefined;
  if (!isPlainMapping(raw)) fail('', 'must be a mapping of repository keys to roles');

  const reservedValues = new Set<string>();
  for (const values of reserved.values()) for (const value of values) reservedValues.add(value);

  // A value that is already bound is refused, so two roles never share one static credential, whatever their binding names.
  const boundValues = new Set<string>();
  const decoded = new Map<string, Partial<Record<RepositoryCredentialRole, RepositoryCredential>>>();

  Object.keys(raw).forEach((key, index) => {
    const where = `, entry ${index + 1}`;
    const entry = raw[key];
    if (!isCanonicalRepositoryKey(key)) fail(where, 'the key must be a lowercase owner/repo path');
    if (!isPlainMapping(entry)) fail(where, 'the entry must be a mapping of roles');

    const roles: Partial<Record<RepositoryCredentialRole, RepositoryCredential>> = {};
    for (const role of Object.keys(entry)) {
      if (!ROLES.includes(role as RepositoryCredentialRole))
        fail(where, 'unknown role; the roles are worker, reviewer, managedReviewer and reader');
      // The role name is printed only after the check above, so it is one of the fixed names.
      const roleWhere = `${where}, role ${role}`;
      const binding = entry[role];
      if (typeof binding !== 'string') fail(roleWhere, 'the value must be a binding name or broker-required');
      if (binding === BROKER_REQUIRED) {
        roles[role as RepositoryCredentialRole] = { mode: 'broker-required' };
        continue;
      }
      if (!BINDING_NAME.test(binding))
        fail(roleWhere, 'the binding name must be uppercase letters, digits and underscores');
      if (reserved.has(binding)) fail(roleWhere, 'the binding name is reserved');
      if (!Object.hasOwn(secretEnv, binding)) fail(roleWhere, 'the binding is not set in the environment');

      const value = secretEnv[binding];
      if (typeof value !== 'string' || value === '' || /\s/.test(value))
        fail(roleWhere, 'the credential value is blank or contains whitespace');
      if (reservedValues.has(value)) fail(roleWhere, 'the credential value is reserved');
      if (boundValues.has(value)) fail(roleWhere, 'the credential value is already bound to another role');
      boundValues.add(value);

      roles[role as RepositoryCredentialRole] = { mode: 'static', value };
    }
    decoded.set(key, roles);
  });

  return decoded;
}
