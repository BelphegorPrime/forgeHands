import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { decodeRcPlan } from '../src/release/plan-decoder.ts';
import { renderTag } from '../src/release/semver.ts';
import { resolveReleaseVersion } from '../src/release/version.ts';
import { LEDGER_VERSION } from '../src/store/jobs.ts';
import { type Decoder, decodeIssue, decodeRecord } from '../src/utils/decoder.ts';

import { checkJournal } from './rc-plan-journal-reader.ts';

const record = (value: unknown) => {
  const decoded = decodeRecord(value);
  return decoded.ok ? decoded.value : null;
};
const present = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value === value.trim();
const sha = (value: unknown): value is string =>
  typeof value === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value) && /[1-9a-f]/.test(value);
const digest = (value: unknown): value is string => typeof value === 'string' && /^sha256:[0-9a-f]{64}$/.test(value);
const reject = (reason: string) => ({ status: 'blocked', reason }) as const;
const checkKey = (publisher: string, name: string) => JSON.stringify([publisher, name]);

type CheckName = { publisher: string; name: string };
type Policy = {
  repository: string;
  defaultBranch: string;
  revision: string;
  tagPattern: string;
  prereleaseIdentifier: string;
  requiredChecks: CheckName[];
};
type Check = CheckName & { headSha: string; conclusion: unknown };
type Artifact = { headSha: string; digest: string };

const decodePolicy: Decoder<Policy> = (value) => {
  const input = decodeRecord(value);
  if (!input.ok) return input;
  const { repository, defaultBranch, revision, tagPattern, prereleaseIdentifier, requiredChecks } = input.value;
  if (!present(repository) || !/^[^/\s]+\/[^/\s]+$/.test(repository))
    return decodeIssue('invalid_format', ['repository']);
  if (!present(defaultBranch)) return decodeIssue('invalid_format', ['defaultBranch']);
  if (!present(revision)) return decodeIssue('invalid_format', ['revision']);
  if (!present(tagPattern)) return decodeIssue('invalid_format', ['tagPattern']);
  if (!present(prereleaseIdentifier)) return decodeIssue('invalid_format', ['prereleaseIdentifier']);
  if (!Array.isArray(requiredChecks) || requiredChecks.length === 0)
    return decodeIssue('invalid_format', ['requiredChecks']);
  const checkNames: CheckName[] = [];
  for (const [index, raw] of requiredChecks.entries()) {
    const row = record(raw);
    if (!present(row?.publisher) || !present(row.name)) return decodeIssue('invalid_format', ['requiredChecks', index]);
    checkNames.push({ publisher: row.publisher, name: row.name });
  }
  return {
    ok: true,
    value: { repository, defaultBranch, revision, tagPattern, prereleaseIdentifier, requiredChecks: checkNames },
  };
};

const decodeCheck: Decoder<Check> = (value) => {
  const input = decodeRecord(value);
  if (!input.ok) return input;
  const { publisher, name, headSha, conclusion } = input.value;
  if (!present(publisher)) return decodeIssue('invalid_format', ['publisher']);
  if (!present(name)) return decodeIssue('invalid_format', ['name']);
  if (!sha(headSha)) return decodeIssue('invalid_format', ['headSha']);
  return { ok: true, value: { publisher, name, headSha, conclusion } };
};

const decodeArtifact: Decoder<Artifact> = (value) => {
  const input = decodeRecord(value);
  if (!input.ok) return input;
  const { headSha, digest: hash } = input.value;
  if (!sha(headSha)) return decodeIssue('invalid_format', ['headSha']);
  if (!digest(hash)) return decodeIssue('invalid_format', ['digest']);
  return { ok: true, value: { headSha, digest: hash } };
};

const decodeStrings: Decoder<string[]> = (value) =>
  Array.isArray(value) && value.every(present) ? { ok: true, value } : decodeIssue('invalid_format');

const decodeLedgerJobs: Decoder<unknown[]> = (value) => {
  const snapshot = record(value);
  if (snapshot?.version !== LEDGER_VERSION) return decodeIssue('unexpected_value', ['version']);
  if (!Array.isArray(snapshot.jobs)) return decodeIssue('invalid_type', ['jobs']);
  return { ok: true, value: snapshot.jobs };
};

type LedgerJob = { id: string; live: boolean; releaseAuthorization: unknown; event: unknown; label: unknown };
const decodeLedgerJob: Decoder<LedgerJob> = (value) => {
  const job = record(value);
  if (!job) return decodeIssue('invalid_type');
  const { id, status, releaseAuthorization, event, label } = job;
  if (!present(id)) return decodeIssue('invalid_format', ['id']);
  // Waiting and queued admissions count as active too; a second intent must not leapfrog them.
  const live = status === 'waiting' || status === 'queued' || status === 'running';
  if (!live && status !== 'done' && status !== 'failed' && status !== 'dry' && status !== 'deleted')
    return decodeIssue('unexpected_value', ['status']);
  return { ok: true, value: { id, live, releaseAuthorization, event, label } };
};

type LedgerAdmission = { repository: string; label: string; issue: number };
const decodeLedgerAdmission: Decoder<LedgerAdmission> = (value) => {
  const auth = record(value);
  if (!auth) return decodeIssue('invalid_type');
  if (!present(auth.repository)) return decodeIssue('invalid_format', ['repository']);
  if (!present(auth.label)) return decodeIssue('invalid_format', ['label']);
  if (!present(auth.login)) return decodeIssue('invalid_format', ['login']);
  if (!present(auth.deliveryId)) return decodeIssue('invalid_format', ['deliveryId']);
  const issue = auth.issue;
  if (typeof issue !== 'number' || !Number.isSafeInteger(issue) || issue <= 0)
    return decodeIssue('invalid_format', ['issue']);
  return { ok: true, value: { repository: auth.repository, label: auth.label, issue } };
};

// Read the atomic store copy directly: JobStore.load normalizes away bad rows and a missing file can mean an empty store.
function ledgerHistory(file: string, repository: string) {
  let snapshot: unknown;
  try {
    snapshot = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return reject('unreadable_job_ledger');
  }
  const jobs = decodeLedgerJobs(snapshot);
  if (!jobs.ok) return reject('invalid_job_ledger');

  const ids = new Set<string>();
  let active = false;
  for (const raw of jobs.value) {
    const job = decodeLedgerJob(raw);
    if (!job.ok || ids.has(job.value.id)) return reject('invalid_job_ledger');
    const { id, live, releaseAuthorization, event: rawEvent, label } = job.value;
    ids.add(id);
    if (!live || releaseAuthorization === undefined) continue;
    const decoded = decodeLedgerAdmission(releaseAuthorization);
    if (!decoded.ok) return reject('invalid_job_ledger');
    const auth = decoded.value;
    const event = record(rawEvent);
    const eventRepo = record(event?.repository)?.full_name;
    if (
      !present(eventRepo) ||
      eventRepo.toLowerCase() !== auth.repository.toLowerCase() ||
      record(event?.issue)?.number !== auth.issue ||
      label !== auth.label ||
      event?.label !== auth.label
    )
      return reject('invalid_job_ledger');
    active ||= auth.repository.toLowerCase() === repository.toLowerCase();
  }
  // Existing jobs persist release admission, not durable RC plan keys. Absence of an active job does not prove a new plan.
  return active ? reject('release_active') : ({ status: 'idle' } as const);
}

// This evaluator has no runtime admission capability. The operator supplies snapshots independently of the candidate.
function evaluate(input: unknown, { jobLedger, planJournal }: { jobLedger?: string; planJournal?: string }) {
  const request = record(input);
  const policy = record(request?.policy);
  const candidate = record(request?.candidate);
  const observed = record(request?.observed);
  if (!policy || !candidate || !observed) return reject('invalid_input');

  const decodedPolicy = decodePolicy(policy);
  if (!decodedPolicy.ok) return reject('invalid_policy');
  const { repository, defaultBranch, revision, tagPattern, prereleaseIdentifier, requiredChecks } = decodedPolicy.value;
  const required = new Set(requiredChecks.map((check) => checkKey(check.publisher, check.name)));
  if (required.size !== requiredChecks.length) return reject('invalid_policy');

  if (candidate.repository !== repository || observed.repository !== repository)
    return reject('repository_not_opted_in');
  if (observed.defaultBranch !== defaultBranch || candidate.policyRevision !== revision)
    return reject('policy_changed');

  const source = candidate.sourceSha;
  if (!sha(source) || !sha(observed.headSha) || source !== observed.headSha) return reject('stale_head');

  if (observed.checksComplete !== true || !Array.isArray(observed.checks)) return reject('incomplete_checks');
  const green = new Set<string>();
  for (const raw of observed.checks) {
    const decoded = decodeCheck(raw);
    if (!decoded.ok) return reject('incomplete_checks');
    const check = decoded.value;
    const key = checkKey(check.publisher, check.name);
    if (!required.has(key) || check.headSha !== source) continue;
    if (check.conclusion !== 'success') return reject('checks_not_green');
    green.add(key);
  }
  if (green.size !== required.size) return reject('checks_not_green');

  const decodedArtifact = decodeArtifact(observed.artifact);
  if (!decodedArtifact.ok || decodedArtifact.value.headSha !== source) return reject('unverified_artifact');
  const artifact = decodedArtifact.value;

  const tags = decodeStrings(observed.tags);
  if (observed.tagsComplete !== true || !tags.ok) return reject('incomplete_tags');
  const result = resolveReleaseVersion({
    title: 'release rc',
    body: '',
    tags: tags.value,
    tagPattern,
    prereleaseIdentifier,
  });
  if (!result.ok) return reject('version_unavailable');
  const previousTag = result.previous === null ? null : renderTag(tagPattern, result.previous);
  if (candidate.previousTag !== previousTag) return reject('stale_tags');

  // The key describes the candidate, not an attempt or a clock time. Read-only retries can compare it after restarts.
  const key = createHash('sha256')
    .update(JSON.stringify([repository, defaultBranch, revision, source, previousTag, result.tag, artifact.digest]))
    .digest('hex');
  const proposal = {
    status: 'planned',
    key,
    repository,
    sourceSha: source,
    policyRevision: revision,
    previousTag,
    version: result.version,
    tag: result.tag,
    artifactDigest: artifact.digest,
  } as const;
  // A proposal must be safe to pass to the existing journal CLI without changing its identity.
  const journalPlan = decodeRcPlan(proposal);
  if (!journalPlan.ok) return reject('unrecordable_plan');

  if (jobLedger !== undefined) {
    const ledger = ledgerHistory(jobLedger, repository);
    if (ledger.status === 'blocked') return ledger;
    if (planJournal === undefined) return reject('incomplete_history');
    const journal = checkJournal(planJournal, journalPlan.value);
    if (journal.status === 'blocked') return journal;
    return journal.status === 'already_recorded'
      ? ({ status: 'already_planned', key } as const)
      : reject('incomplete_history');
  }

  const planKeys = decodeStrings(observed.recordedPlanKeys);
  const activeRepos = decodeStrings(observed.activeReleaseRepos);
  if (!planKeys.ok || !activeRepos.ok) return reject('incomplete_history');
  if (planKeys.value.includes(key)) return { status: 'already_planned', key } as const;
  if (activeRepos.value.some((value) => value.toLowerCase() === repository.toLowerCase()))
    return reject('release_active');

  return proposal;
}

// The caller supplies already observed signals. This optional gate neither watches Forgejo nor grants admission.
function proposalDue(file: string, proposal: { repository: string; sourceSha: string }) {
  let signals: Record<string, unknown> | null;
  try {
    signals = record(JSON.parse(readFileSync(file, 'utf8')));
  } catch {
    return reject('invalid_proposal_trigger');
  }
  if (!signals) return reject('invalid_proposal_trigger');
  const { repository, headSha, manualRequest, releaseRelevantChanges, releaseEpicClosed, openRc, asOf, nextWindowAt } =
    signals;
  if (
    !present(repository) ||
    !sha(headSha) ||
    typeof manualRequest !== 'boolean' ||
    typeof releaseRelevantChanges !== 'boolean' ||
    typeof releaseEpicClosed !== 'boolean' ||
    typeof openRc !== 'boolean' ||
    typeof asOf !== 'number' ||
    !Number.isSafeInteger(asOf) ||
    asOf < 0 ||
    typeof nextWindowAt !== 'number' ||
    !Number.isSafeInteger(nextWindowAt) ||
    nextWindowAt < 0
  )
    return reject('invalid_proposal_trigger');
  if (repository !== proposal.repository || headSha !== proposal.sourceSha) return reject('proposal_trigger_mismatch');
  if (openRc) return reject('open_rc');
  if (manualRequest || (releaseRelevantChanges && (releaseEpicClosed || asOf >= nextWindowAt))) return null;
  return {
    status: 'not_due',
    reason: releaseRelevantChanges ? 'waiting_for_window' : 'no_release_relevant_changes',
  } as const;
}

function parseArgs(args: string[]): { jobLedger?: string; planJournal?: string; proposalTrigger?: string } | null {
  let jobLedger: string | undefined;
  let planJournal: string | undefined;
  let proposalTrigger: string | undefined;
  for (let i = 0; i < args.length; i += 2) {
    const value = args[i + 1];
    if (!present(value)) return null;
    if (args[i] === '--job-ledger' && jobLedger === undefined) jobLedger = value;
    else if (args[i] === '--plan-journal' && planJournal === undefined) planJournal = value;
    else if (args[i] === '--proposal-trigger' && proposalTrigger === undefined) proposalTrigger = value;
    else return null;
  }
  if (planJournal !== undefined && jobLedger === undefined) return null;
  return { jobLedger, planJournal, proposalTrigger };
}

let result: ReturnType<typeof evaluate> | ReturnType<typeof proposalDue>;
try {
  const options = parseArgs(process.argv.slice(2));
  result = options ? evaluate(JSON.parse(readFileSync(0, 'utf8')), options) : reject('invalid_arguments');
  if (result.status === 'planned' && options?.proposalTrigger)
    result = proposalDue(options.proposalTrigger, result) ?? result;
} catch {
  result = reject('invalid_input');
}
process.stdout.write(JSON.stringify(result) + '\n');
if (result.status === 'blocked') process.exitCode = 1;
