// The weekly look at AGENTS.md (AGENTS_MD_CHECK, #1615): one ticket per repository names the paths, links and npm scripts of the file that the
// default branch no longer has. It starts no agent and changes no file.
import { isDry } from '../dry.ts';
import { decodeBase64, decodeKnowledgeText } from '../forge/knowledge.ts';
import { createScheduleService, type ScheduleService } from '../schedule/service.ts';
import type { JobLedger } from '../store/jobs.ts';
import type { Forge } from '../types/forge.ts';
import type { DirectConfig, Logger } from '../types.ts';
import { isRecord } from '../utils/records.ts';
import { type Signal, signalsOf } from './agents-md-signals.ts';

const FILE = 'AGENTS.md';
const WEEK_MS = 7 * 24 * 60 * 60_000;
const WEEKLY = '0 6 * * 1';
const CHECK_MS = 60_000;
// A look that failed is repeated after this time, not at the next minute.
const RETRY_MS = 60 * 60_000;
const MAX_BYTES = 256 * 1024;
// Forge reads of one look: a longer file is checked as far as this goes.
const MAX_TARGETS = 200;
const MAX_LISTED = 50;
const MAX_PACKAGES = 20;
// Not a reason RecurringFindings can produce: those are lower case.
const REASON = 'AGENTS.md';

export interface AgentsMdHost {
  readonly config: DirectConfig;
  readonly forge: Forge;
  readonly jobs: JobLedger;
  readonly logger: Logger;
  readonly now: () => number;
}

const message = (error: unknown): string => String((error as Error)?.message ?? error).slice(0, 200);
const idOf = ({ kind, target }: Signal): string => (kind === 'script' ? 'script ' : 'path ') + target;

/** The ticket, with the sections the ticket pre-flight asks for. Every target is a plain path or script name (see signalsOf). */
export function agentsMdTicket(commit: string, findings: readonly Signal[]): string {
  const lines = findings
    .slice(0, MAX_LISTED)
    .map(
      ({ kind, target, line }) =>
        '- line ' +
        line +
        ': `' +
        target +
        '` ' +
        (kind === 'script' ? 'is not a script in `package.json`' : 'does not exist'),
    );
  if (findings.length > MAX_LISTED) lines.push('- and ' + (findings.length - MAX_LISTED) + ' more');
  return (
    [
      '`' + FILE + '` at commit ' + commit + ' names things the repository does not have (AGENTS_MD_CHECK).',
      '## Evidence',
      lines.join('\n'),
      '## Files',
      '- `' + FILE + '`',
      '## Steps',
      '1. For each line above, find out what became of the file or script, and correct the name or remove the mention.',
      '2. Change no rule on the way: credentials, security and merge policy stay as they are.',
      '## Acceptance',
      '- Every path, link and npm script listed above exists or is no longer named.',
      'Nothing starts this ticket on its own. Close it when the lines are meant as they are: the same findings are not reported again.',
    ].join('\n\n') + '\n'
  );
}

export class AgentsMdCheck {
  private readonly host: AgentsMdHost;
  private readonly schedule: ScheduleService;
  private timer: NodeJS.Timeout | undefined;
  private running: Promise<void> | null = null;
  private readonly failedAt = new Map<string, number>();
  private unsupported = false;

  constructor(host: AgentsMdHost, schedule?: ScheduleService) {
    this.host = host;
    this.schedule = schedule ?? createScheduleService(host.config.timezone);
  }

  start(): void {
    const { config, forge, logger } = this.host;
    if (!config.agentsMdCheck || !config.forgeAccess || this.timer) return;
    if (!forge.readFile || !forge.fileExists || !forge.getRepository || !forge.createIssue) {
      if (!this.unsupported) logger.error('AGENTS_MD_CHECK: not supported on the ' + forge.kind + ' forge');
      this.unsupported = true;
      return;
    }
    this.timer = setInterval(() => void this.run(), CHECK_MS);
    this.timer.unref?.();
  }

  dispose(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  /** Looks at every repository whose weekly look is due. A look missed while ForgeHands was down is made up once. Never rejects. */
  run(): Promise<void> {
    this.running ??= this.pass().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  private async pass(): Promise<void> {
    const { config, jobs, logger, now } = this.host;
    const due = this.schedule.nextRun(this.schedule.parse(WEEKLY), new Date(now() - WEEK_MS));
    if (!due) return;
    for (const repository of config.allowedRepos) {
      const key = 'agents-md:' + repository.toLowerCase() + '@' + due.getTime();
      if (isDry(config, repository) || jobs.noted(key)) continue;
      if (now() - (this.failedAt.get(repository) ?? -Infinity) < RETRY_MS) continue;
      try {
        await this.look(repository);
        this.failedAt.delete(repository);
        jobs.note(key, now());
        await jobs.persist(now());
      } catch (error) {
        this.failedAt.set(repository, now());
        logger.error('could not check ' + FILE + ' of ' + repository + ':', message(error));
      }
    }
  }

  private async look(repository: string): Promise<void> {
    const { forge, jobs, logger, now } = this.host;
    const branch = (await forge.getRepository!(repository)).default_branch;
    // Everything is read at one commit, so a push in the meantime cannot mix two states.
    const commit = await forge.branchTip(repository, branch);
    if (!commit) throw new Error('the default branch has no commit');
    const text = await this.read(repository, FILE, commit);
    const findings = text === null ? [] : await this.missing(repository, commit, text);
    const key = repository.toLowerCase() + '|' + REASON;
    const filed = jobs.filedFindings.get(key);
    if (!findings.length) {
      // All is well again, so a later break of the same line is news.
      jobs.filedFindings.delete(key);
      return;
    }
    const ids = [...new Set(findings.map(idOf))];
    if (filed) {
      // A human may have closed the ticket on purpose, so only a finding it did not name is worth another one.
      if (ids.every((id) => filed.targets?.includes(id))) return;
      if (String((await forge.getIssue(repository, filed.issue))?.state).toLowerCase() !== 'closed') return;
    }
    const issue = await forge.createIssue!(
      repository,
      'AGENTS.md names files or commands that do not exist',
      agentsMdTicket(commit, findings),
    );
    jobs.filedFindings.set(key, {
      repository: repository.toLowerCase(),
      reason: REASON,
      issue: issue.number,
      filed_at: now(),
      targets: ids,
    });
    logger.error(FILE + ' of ' + repository + ': ' + findings.length + ' findings, filed ticket #' + issue.number);
  }

  private async read(repository: string, path: string, commit: string): Promise<string | null> {
    const entry = await this.host.forge.readFile!(repository, path, commit);
    if (!entry) return null;
    const bytes = decodeBase64(entry.content);
    const text = bytes && decodeKnowledgeText(bytes, MAX_BYTES);
    if (typeof text !== 'string') throw new Error(path + ' is not a text file of at most 256 KiB');
    return text;
  }

  // A read that fails ends the look: a server error must never pass for a missing file.
  private async missing(repository: string, commit: string, text: string): Promise<Signal[]> {
    const known = new Map<string, Promise<boolean>>();
    const exists = (path: string): Promise<boolean> => {
      let answer = known.get(path);
      if (!answer) {
        answer = this.host.forge.fileExists!(repository, path, commit);
        known.set(path, answer);
      }
      return answer;
    };
    const signals = signalsOf(text);
    const scripts = signals.some(({ kind }) => kind === 'script')
      ? await this.scripts(repository, commit, 'package.json')
      : null;
    let nested: Set<string> | undefined;
    const findings: Signal[] = [];
    for (const signal of signals) {
      if (signal.kind === 'script') {
        if (!scripts || scripts.has(signal.target)) continue;
        // The text may speak about the package in a folder it names (`backend/`), so their scripts count as well.
        nested ??= await this.nestedScripts(repository, commit, text, signals);
        if (!nested.has(signal.target)) findings.push(signal);
        continue;
      }
      if (!known.has(signal.target) && known.size >= MAX_TARGETS) continue;
      if (await exists(signal.target)) continue;
      // A build output (`dist/src/index.js`) or another repository's file is not there by design, and neither is its top folder.
      if (signal.kind === 'path' && !(await exists(signal.target.split('/')[0]))) continue;
      findings.push(signal);
    }
    return findings;
  }

  /** The scripts of the packages in the top folders the document names, by a path, a link or a `cd`. */
  private async nestedScripts(repository: string, commit: string, text: string, signals: readonly Signal[]) {
    const folders = new Set([
      ...signals
        .filter(({ kind, target }) => kind !== 'script' && target.includes('/'))
        .map((s) => s.target.split('/')[0]),
      ...[...text.matchAll(/\bcd (?:\.\/)?([\w-][\w.-]*)/g)].map((match) => match[1]),
    ]);
    const names = new Set<string>();
    for (const folder of [...folders].slice(0, MAX_PACKAGES))
      for (const name of (await this.scripts(repository, commit, folder + '/package.json')) ?? []) names.add(name);
    return names;
  }

  /** The scripts of a package, or null when there is no such file. */
  private async scripts(repository: string, commit: string, path: string): Promise<Set<string> | null> {
    const text = await this.read(repository, path, commit);
    if (text === null) return null;
    const manifest: unknown = JSON.parse(text);
    return new Set(isRecord(manifest) && isRecord(manifest.scripts) ? Object.keys(manifest.scripts) : []);
  }
}
