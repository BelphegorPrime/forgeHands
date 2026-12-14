import { FAIL_REASONS } from './tiers.ts';
import type { Status, Summary, TierStats } from './types.ts';

export const escape = (value: unknown): string =>
  String(value ?? '').replace(
    /[&<>"']/g,
    (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char] as string,
  );

export const duration = (seconds: number | null): string =>
  seconds === null
    ? '-'
    : seconds < 5400
      ? Math.round(seconds / 60) + ' min'
      : seconds < 172800
        ? Math.round(seconds / 360) / 10 + ' h'
        : Math.round(seconds / 8640) / 10 + ' d';

// Per repository and window: tickets merged (without a human), reverted merges, blocked, split; median and p90 time to merge; rounds, retries, cost.
function renderSummary(status: Status): string {
  const rows = Object.entries(status.summary).flatMap(([repo, windows]) =>
    [
      ['last 7 days', windows.last_7_days],
      ['last 30 days', windows.last_30_days],
    ].map(([name, s]) => {
      const sum = s as Summary;
      const reverted =
        sum.revert_rate.ratio === null
          ? '-'
          : sum.revert_rate.reverted +
            ' of ' +
            sum.revert_rate.merges +
            ' (' +
            Math.round(sum.revert_rate.ratio * 1000) / 10 +
            ' %)' +
            (sum.revert_rate.needed_human ? ', ' + sum.revert_rate.needed_human + ' needed a human' : '');
      return (
        '<tr><td>' +
        escape(repo) +
        '</td><td>' +
        name +
        '</td><td>' +
        sum.merged +
        ' (' +
        sum.merged_without_human +
        ')</td><td>' +
        reverted +
        '</td><td>' +
        sum.blocked +
        '</td><td>' +
        sum.split +
        '</td><td>' +
        duration(sum.merge_seconds.median) +
        ' / ' +
        duration(sum.merge_seconds.p90) +
        '</td><td>' +
        (sum.rounds_per_merged ?? '-') +
        '</td><td>' +
        sum.rounds_without_commit +
        '</td><td>' +
        sum.review_retries +
        ' / ' +
        sum.error_retries +
        '</td><td>' +
        sum.infra_failures +
        '</td><td>$' +
        sum.cost.toFixed(2) +
        '</td></tr>'
      );
    }),
  );
  return (
    '<table><tr><th>Repository</th><th>Window</th><th>Merged (no human)</th><th>Reverted merges</th><th>Blocked</th><th>Split</th><th>Median / p90 to merge</th><th>Rounds per merged</th><th>Rounds without commit</th><th>Review / error retries</th><th>Infrastructure failures</th><th>Cost</th></tr>\n' +
    rows.join('\n') +
    '</table>'
  );
}

// Per repository, tier and window: runs started and finished, the failed ones by reason, split tickets, fallback and escalated runs, and the share
// of finished worker runs that led to a merged pull request.
function renderTiers(status: Status): string {
  const rows = Object.entries(status.summary).flatMap(([repo, entry]) =>
    Object.entries(entry.tiers || {}).flatMap(([tier, windows]) =>
      [
        ['last 7 days', windows.last_7_days],
        ['last 30 days', windows.last_30_days],
      ].map(([name, s]) => {
        const t = s as TierStats;
        return (
          '<tr><td>' +
          escape(repo) +
          '</td><td>' +
          escape(tier) +
          '</td><td>' +
          name +
          '</td><td>' +
          t.started +
          '</td><td>' +
          t.finished +
          '</td>' +
          FAIL_REASONS.map((reason) => '<td>' + t.failed[reason] + '</td>').join('') +
          '<td>' +
          t.split +
          '</td><td>' +
          t.fell_back +
          '</td><td>' +
          t.escalated +
          '</td><td>' +
          (t.merged_share === null
            ? '-'
            : Math.round(t.merged_share * 100) + '% (' + t.worker_runs_merged + '/' + t.worker_runs_finished + ')') +
          '</td></tr>'
        );
      }),
    ),
  );
  if (!rows.length) return '';
  return (
    '<h2>Runs per tier</h2><table><tr><th>Repository</th><th>Tier</th><th>Window</th><th>Started</th><th>Finished</th>' +
    FAIL_REASONS.map((reason) => '<th>' + reason + '</th>').join('') +
    '<th>Split</th><th>Fallback</th><th>Escalated</th><th>Workers merged</th></tr>\n' +
    rows.join('\n') +
    '</table>'
  );
}

// The end-to-end suite, only when it is on: what it runs against, whether it runs now, and the result of each scenario in the last run.
function renderE2e(status: Status): string {
  const e = status.e2e;
  if (!e) return '';
  const running = e.running
    ? ' A run (' + escape(e.running.trigger) + ') is going since ' + escape(e.running.since) + '.'
    : '';
  const last = e.last
    ? '<ul>' +
      (e.last.error ? '<li>' + escape(e.last.error) + '</li>' : '') +
      e.last.results
        .map(
          (result) =>
            '<li>' +
            (result.ok === null ? '<strong>inconclusive</strong>' : result.ok ? 'ok' : '<strong>failed</strong>') +
            ': ' +
            escape(result.scenario) +
            (result.reason ? ' (' + escape(result.reason) + ')' : '') +
            (result.cleanup === 'failed' ? ' <strong>cleanup failed</strong>: ' + escape(result.cleanup_reason) : '') +
            '</li>',
        )
        .join('') +
      '</ul>'
    : '<p>No run yet.</p>';
  return (
    '<h2>End-to-end</h2><p>Test repository ' +
    escape(e.repository) +
    ', version ' +
    escape(e.version) +
    ', scenarios ' +
    escape(e.scenarios.join(', ')) +
    '.' +
    running +
    '</p>' +
    (e.interrupted
      ? '<p>Interrupted suite: version ' +
        escape(e.interrupted.version) +
        ', trigger ' +
        escape(e.interrupted.trigger) +
        ', scenario ' +
        escape(e.interrupted.scenario ?? 'not started') +
        ', recovered at ' +
        escape(e.interrupted.at) +
        '.</p>'
      : '') +
    last
  );
}

// One line on the workspace cleanup, only when it is on: the last pass, what it cleaned, the disk and a hold for low disk space.
function renderWorkspace(status: Status): string {
  const w = status.workspace;
  if (!w) return '';
  const disk = w.used_percent === null ? 'disk usage unknown' : w.used_percent + ' % used, ' + w.free_gb + ' GB free';
  return (
    '<p>Workspace' +
    (w.dry ? ' (cleanup dry run)' : '') +
    ': last cleanup ' +
    escape(w.last_pass || 'not yet') +
    ', ' +
    w.cleaned_last_pass +
    ' directories cleaned in it, ' +
    escape(disk) +
    (w.hold ? '. <strong>' + escape(w.hold) + ': no new run starts</strong>' : '') +
    '.</p>'
  );
}

// A link to a forge item (same window and rel as the dashboard's), or the escaped text without an address.
const linkTo = (url: string | null | undefined, text: string): string =>
  url
    ? '<a href="' + escape(url) + '" target="_blank" rel="noopener noreferrer">' + escape(text) + '</a>'
    : escape(text);

// Escaped text whose '#n' numbers become links when `links` has their address (keyed by the number, see forge-links.ts).
const linkedText = (text: string, links: Record<string, string> = {}): string =>
  text
    .split(/(#\d+\b)/)
    .map((part) => {
      const match = /^#(\d+)$/.exec(part);
      return match && links[match[1] as string] ? linkTo(links[match[1] as string], part) : escape(part);
    })
    .join('');

// The clone breaker for people: what it holds, when the trial may start or runs out, and that only a checkout closes it.
function renderCloneBreaker(status: Status): string {
  const breaker = status.clone_breaker;
  const head = '<h2>Clone breaker</h2>';
  if (breaker.state === 'closed')
    return (
      head +
      '<p><strong>Recovered.</strong> New starts run normally. Only positive checkout evidence from a half-open trial closes the breaker; a timeout never resets it.</p>'
    );
  if (breaker.state === 'open')
    return (
      head +
      '<p><strong>Held since ' +
      escape(breaker.since) +
      '.</strong> New starts wait until ' +
      escape(breaker.retry_at) +
      '; then one half-open trial may start. A failed or inconclusive trial holds them again for ten minutes, and only a successful checkout closes the breaker.</p>'
    );
  return (
    head +
    '<p><strong>Half-open.</strong> ' +
    (breaker.trial_until
      ? 'One trial is running; it may still show a checkout until ' +
        escape(breaker.trial_until) +
        '. Without that evidence the breaker reopens for ten minutes.'
      : 'The hold has passed, so the next start claims the single trial. Only a successful checkout closes the breaker; time alone does not.') +
    '</p>'
  );
}

// The configured and effective scheduler limits: global and hourly values, the effective ceiling of each known tier, and the UTC expiry of an
// active override. Only the snapshot is shown; control reasons and credentials never reach this table.
function renderLimits(status: Status): string {
  const { configured, effective, expires_at } = status.control.limits;
  const tiers = [
    ...new Set([...Object.keys(configured.max_concurrent_per_tier), ...Object.keys(effective.max_concurrent_per_tier)]),
  ].sort();
  const row = (label: string, configuredValue: unknown, effectiveValue: unknown) =>
    '<tr><td>' +
    escape(label) +
    '</td><td>' +
    escape(configuredValue) +
    '</td><td>' +
    escape(effectiveValue) +
    '</td></tr>';
  return (
    '<h2>Runtime limits</h2><table><tr><th>Limit</th><th>Configured</th><th>Effective</th></tr>' +
    row('Global concurrent runs', configured.max_concurrent, effective.max_concurrent) +
    row('Starts per hour', configured.max_runs_per_hour, effective.max_runs_per_hour) +
    tiers
      .map((tier) =>
        row(
          'Concurrent runs in tier ' + tier,
          configured.max_concurrent_per_tier[tier] ?? '-',
          effective.max_concurrent_per_tier[tier] ?? '-',
        ),
      )
      .join('') +
    '<tr><td>Override expires (UTC)</td><td colspan="2">' +
    escape(expires_at ?? 'no override') +
    '</td></tr></table>' +
    '<p>Effective limits govern new starts only; explicit route caps still apply. Running work is not stopped.</p>'
  );
}

function renderReleases(status: Status): string {
  const snapshot = status.releases;
  if (!snapshot) return '';
  const title = '<h2>Releases</h2>';
  if (!snapshot.available) return title + '<p>Release evidence unavailable.</p>';
  if (!snapshot.rows.length) return title + '<p>No recent release evidence.</p>';
  return (
    title +
    '<p>Read-only evidence from Forgejo; not a release approval.</p>' +
    '<table><tr><th>Version</th><th>Stage</th><th>Commit</th><th>Release PR</th><th>Deployment PR</th><th>Rollout confirmation</th></tr>' +
    snapshot.rows
      .map(
        (r) =>
          '<tr><td>' +
          escape(r.version) +
          '</td><td>' +
          escape(r.state.replaceAll('_', ' ')) +
          '</td><td>' +
          escape(r.commit) +
          '</td><td>' +
          escape(r.pull_request ? '#' + r.pull_request : '') +
          '</td><td>' +
          escape(r.deployment ? r.deployment.repository + '#' + r.deployment.pull_request : '') +
          '</td><td>' +
          escape(
            r.rollout ? r.rollout.result.replaceAll('_', ' ') + ' (run #' + r.rollout.run + ')' : 'not confirmed',
          ) +
          '</td></tr>',
      )
      .join('') +
    '</table>'
  );
}

export function renderStatus(status: Status): string {
  const line = (issue: Status['issues'][number]) =>
    '<tr><td>' +
    linkTo(issue.issue_url, issue.issue) +
    '</td><td>' +
    escape(issue.title) +
    '</td><td>' +
    (issue.pr ? linkTo(issue.pr_url, '#' + issue.pr) : '') +
    '</td><td>' +
    linkedText(issue.state, issue.state_links) +
    (issue.merge_decision ? ' (not merged: ' + escape(issue.merge_decision.reason) + ')' : '') +
    '</td><td>' +
    issue.rounds +
    '/' +
    status.limits.max_rounds +
    '</td><td>' +
    escape(issue.runs.map((run) => run.label + ':' + run.status).join(', ')) +
    '</td></tr>';
  const head = '<table><tr><th>Issue</th><th>Title</th><th>PR</th><th>State</th><th>Rounds</th><th>Runs</th></tr>\n';
  const closedIssues = status.issues.filter((issue) => issue.closed);
  const closedSection = closedIssues.length
    ? '<details><summary>Closed (' +
      closedIssues.length +
      ')</summary>' +
      head +
      closedIssues.map(line).join('\n') +
      '</table></details>'
    : '';
  const rows = status.issues
    .filter((issue) => !issue.closed)
    .map(line)
    .join('\n');
  const hiddenNote = status.hidden
    ? '<p><a href="?all=1">' + status.hidden + ' older closed ticket(s) hidden: show all</a></p>'
    : '';
  const waiting = status.waiting_for_human.length
    ? '<h2>Waiting for a human</h2><ul>' +
      status.waiting_for_human
        .map(
          (entry) =>
            '<li>' +
            escape(entry.repository) +
            (entry.pr ? ' ' + linkTo(entry.pr_url, '#' + entry.pr) : '') +
            ' (' +
            linkTo(entry.issue_url, 'issue #' + entry.issue) +
            '): waiting for a human since ' +
            escape(entry.since) +
            (entry.reason === 'operator_question'
              ? ' (' +
                Math.max(0, Math.round((Date.parse(status.generated) - Date.parse(entry.since)) / 60000)) +
                ' min)'
              : '') +
            ', ' +
            linkedText(
              entry.reason === 'plan_question'
                ? 'Planner is waiting for your answer'
                : entry.reason === 'operator_question'
                  ? 'Agent is waiting for your answer'
                  : entry.reason,
              entry.reason_links,
            ) +
            '</li>',
        )
        .join('') +
      '</ul>'
    : '';
  const banner = status.dry_run
    ? '<p style="background:#fd0;color:#000;padding:.6rem;font-weight:bold">DRY RUN (' +
      (status.dry_run.repositories === 'all' ? 'all repositories' : escape(status.dry_run.repositories.join(', '))) +
      '): nothing is written to Forgejo or OpenHands, runs are only judged. Would-be writes: <a href="/status.json">JSON</a>.</p>'
    : '';
  return (
    '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="refresh" content="30"><title>ForgeHands status</title>' +
    '<style>body{font:14px system-ui;margin:1.5rem}table{border-collapse:collapse;width:100%}td,th{border-bottom:1px solid #8884;padding:.4rem .6rem;text-align:left;vertical-align:top}</style>' +
    '<h1>ForgeHands</h1>' +
    banner +
    renderCloneBreaker(status) +
    '<p>' +
    status.limits.running +
    ' of ' +
    status.limits.max_concurrent +
    ' runs active, generated ' +
    escape(status.generated) +
    '. <a href="/status.json">JSON</a></p>' +
    '<h2>Dispatch control</h2><table><tr><th>Scope</th><th>State</th><th>Active runs</th><th>Since</th><th>Actor</th><th>Reason</th></tr>' +
    status.control.scopes
      .map(
        ({ scope, state, active_runs, since, actor, reason }) =>
          '<tr>' +
          [scope, state, active_runs, since, actor, reason].map((cell) => '<td>' + escape(cell) + '</td>').join('') +
          '</tr>',
      )
      .join('') +
    '</table>' +
    renderLimits(status) +
    renderWorkspace(status) +
    waiting +
    renderE2e(status) +
    renderReleases(status) +
    (status.npm_artifacts
      ? '<h2>npm artifact verification</h2><p>' +
        (status.npm_artifacts.state === 'unavailable'
          ? 'Status journal unavailable.'
          : status.npm_artifacts.verified +
            ' verified, ' +
            status.npm_artifacts.blocked +
            ' blocked. ' +
            (status.npm_artifacts.latest
              ? 'Latest observation: ' +
                escape(status.npm_artifacts.latest.status) +
                ' at ' +
                escape(status.npm_artifacts.latest.observed_at) +
                '.'
              : 'No observations.')) +
        '</p>'
      : '') +
    renderSummary(status) +
    renderTiers(status) +
    '<h2>Tickets</h2>' +
    head +
    rows +
    '</table>' +
    closedSection +
    hiddenNote
  );
}
