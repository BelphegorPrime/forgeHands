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
