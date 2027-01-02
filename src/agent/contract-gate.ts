// The merge gate of the repository engineering contract (REPO_CONTRACT_GATE, #1616). It runs after every existing guard and can only make a
// merge wait or hand it to a human. What it cannot prove counts as not fulfilled.
import type { Forge } from '../types/forge.ts';
import { readRiskChecks } from './checks.ts';
import { composeRepoContract, readRepoContract, REPO_CONTRACT_PATH, weakeningReasons } from './repo-contract.ts';

// The only review role ForgeHands can show evidence for; the ordinary review is already required for every merge.
const SECURITY_ROLE = 'security';
const MAX_NAMED = 5;

export type ContractGate =
  | { action: 'pass' }
  | { action: 'wait'; outcome: 'contract_checks_missing' | 'awaiting_security_review' }
  | { action: 'human'; reasons: string[] };

export interface ContractGateInput {
  forge: Forge;
  repository: string;
  head: string;
  /** The commit the base branch points at now: a rule added there also governs a branch that was cut before it. */
  baseSha: string;
  /** Does the pull request change the contract file, or is its file list too long to tell? */
  contractTouched: boolean;
  /** The operator's `trusted_check_publishers`: anyone with a token can report a status, so only these logins prove a check. */
  publishers: readonly string[];
  /** The verdict of a trusted security review of this head, or null when there is none. */
  securityVerdict: () => Promise<string | null>;
  securityPending: () => boolean;
}

// The names passed the contract's own name check, so they are safe to quote in a comment.
function named(values: string[]): string {
  const shown = values.slice(0, MAX_NAMED).map((value) => '`' + value + '`');
  return shown.join(', ') + (values.length > MAX_NAMED ? ' and ' + (values.length - MAX_NAMED) + ' more' : '');
}

export async function contractGate(input: ContractGateInput): Promise<ContractGate> {
  const { forge, repository, head } = input;
  // A forge that cannot read files keeps the behaviour without a contract, whatever it says about its base commit.
  if (typeof forge.readFile !== 'function') return { action: 'pass' };
  const governing = await readRepoContract(forge, repository, input.baseSha);
  // The operator's own floor (CI, review, protected paths, risk policy) is enforced by the guards before this one, so nothing is added here.
  const effective = composeRepoContract({ requiredChecks: [], reviewRoles: [] }, governing);
  if (effective.hold !== null)
    return { action: 'human', reasons: ['the contract on the base branch cannot be used (`' + effective.hold + '`)'] };

  const reasons: string[] = [];
  // Only a pull request that changes the file can weaken it. An older branch merely lacks a newer rule, and its merge keeps that rule.
  if (input.contractTouched) {
    const weaker = weakeningReasons(governing, await readRepoContract(forge, repository, head));
    if (weaker.length) reasons.push('this pull request weakens the contract (' + named(weaker) + ')');
  }
  const unknownRoles = effective.reviewRoles.filter((role) => role !== SECURITY_ROLE);
  if (unknownRoles.length)
    reasons.push('ForgeHands cannot show a review by the required roles ' + named(unknownRoles) + ' itself');
  if (effective.requiredChecks.length && !input.publishers.length)
    reasons.push('required checks are named, but the operator has set no `trusted_check_publishers`');
  const needsSecurity = effective.reviewRoles.includes(SECURITY_ROLE);
  const verdict = needsSecurity ? await input.securityVerdict() : null;
  if (verdict === 'CONCERNS') reasons.push('the security review of this commit has CONCERNS');
  const securityMissing = needsSecurity && verdict === null;
  if (securityMissing && !input.securityPending()) reasons.push('there is no trusted security review of this commit');
  // A human reason goes first: waiting for a check cannot resolve it.
  if (reasons.length) return { action: 'human', reasons };

  if (effective.requiredChecks.length) {
    const { missing } = await readRiskChecks(
      forge,
      repository,
      head,
      effective.requiredChecks,
      new Set(input.publishers),
    );
    if (missing.length) return { action: 'wait', outcome: 'contract_checks_missing' };
  }
  return securityMissing ? { action: 'wait', outcome: 'awaiting_security_review' } : { action: 'pass' };
}

/** Is the contract among the changed files? `limit` is where the file list is cut off; a list that long may hide the file. */
export function touchesContract(changed: string[], limit: number): boolean {
  return changed.length >= limit || changed.includes(REPO_CONTRACT_PATH);
}
