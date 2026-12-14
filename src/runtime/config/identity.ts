import { decodeConfigLogin } from '../../config-decoders.ts';

export function parseBotRepos(value: string | undefined, allowed: Set<string>): Set<string> {
  const repos = new Set(
    (value || '')
      .split(',')
      .map((entry) => entry.trim().toLowerCase())
      .filter(Boolean),
  );
  for (const repo of repos) if (!allowed.has(repo)) throw new Error('BOT_REPOS: ' + repo + ' is not in ALLOWED_REPOS');
  return repos;
}

export function parseLogins(value: string | undefined): Set<string> | null {
  const logins = (value || '')
    .split(',')
    .map((login) => login.trim().replace(/^@/, '').toLowerCase())
    .filter(Boolean);
  return logins.length ? new Set(logins) : null;
}

export function parseHumanLogin(value: string | undefined): string | null {
  const login = String(value || '')
    .trim()
    .replace(/^@/, '');
  if (!login) return null;
  const decoded = decodeConfigLogin(login);
  if (!decoded.ok) throw new Error('HUMAN_LOGIN must be a Forgejo login');
  return decoded.value;
}

// RELEASE_ALLOWED_SENDERS: only these logins, plus HUMAN_LOGIN, may authorize a release route; never echo a rejected value.
export function parseLoginList(value: string | undefined, name: string): string[] {
  if (!value) return [];
  const logins: string[] = [];
  for (const entry of value.split(',')) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    const login = trimmed.replace(/^@/, '');
    const decoded = decodeConfigLogin(login);
    if (!decoded.ok) throw new Error(name + ' has an invalid login');
    logins.push(decoded.value.toLowerCase());
  }
  return logins;
}
