// DECISION_INBOX: 1 turns on the decision inbox, 0 (the default) leaves every hand-back as it was. The inbox writes and reads decisions only on
// Forgejo, and a decision can only be answered by HUMAN_LOGIN, so both are required when it is on.
export function parseDecisionInbox(env: NodeJS.ProcessEnv, forge: string, humanLogin: string | null): boolean {
  const raw = (env.DECISION_INBOX ?? '').trim();
  if (raw === '' || raw === '0') return false;
  if (raw !== '1') throw new Error('DECISION_INBOX must be 1 or 0, not ' + raw);
  if (forge !== 'forgejo') throw new Error('DECISION_INBOX=1 is supported on FORGE=forgejo only, not ' + forge);
  if (!humanLogin) throw new Error('DECISION_INBOX=1 needs HUMAN_LOGIN: only that login can answer a decision');
  return true;
}

// CONTROL_TOKEN authorizes the decision answers, so it must be a value of its own: the forge token, the webhook secret, the OpenHands key,
// the status token and every agent secret are other credentials (docs/UPGRADING.md). Only the variable name is named in the error.
export function assertControlTokenApart(env: NodeJS.ProcessEnv, secretEnv: NodeJS.ProcessEnv): void {
  const token = env.CONTROL_TOKEN;
  if (!token) return;
  const others = ['FORGE_TOKEN', 'FORGE_WEBHOOK_SECRET', 'OPENHANDS_API_KEY', 'STATUS_TOKEN'];
  for (const name of (env.AGENT_SECRETS ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean))
    others.push(name);
  for (const name of others) {
    if (name !== 'CONTROL_TOKEN' && (env[name] === token || secretEnv[name] === token))
      throw new Error(
        'CONTROL_TOKEN must not equal ' + name + ' while DECISION_INBOX=1: it is a credential of its own',
      );
  }
}
