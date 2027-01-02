import {
  Activity,
  ArrowUpRight,
  CircleCheck,
  CircleDashed,
  ClipboardCheck,
  Clock3,
  Coins,
  GitPullRequest,
  HeartPulse,
  Inbox,
  Layers3,
  Search,
  ShieldAlert,
  Sparkles,
  UserRound,
  Wifi,
  WifiOff,
} from 'lucide-react';
import { useEffect, useState } from 'react';
import { decodeJsonText } from '../../src/utils/json-decoder.ts';
import { AuditReplayPanel } from './components/audit-replay.tsx';
import { ControlPanel } from './components/control-panel.tsx';
import { DecisionInboxPanel } from './components/decision-inbox.tsx';
import { FactoryHealth, OperatorCard, WaitingForHuman } from './components/factory-health.tsx';
import { LinkedText } from './components/forge-link.tsx';
import { QueuePanel } from './components/queue-view.tsx';
import { Badge } from './components/ui/badge.tsx';
import { Button } from './components/ui/button.tsx';
import { Card, CardContent, CardHeader, CardTitle } from './components/ui/card.tsx';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from './components/ui/table.tsx';
import { Tabs, TabsList, TabsTrigger } from './components/ui/tabs.tsx';
import { listedIssues, reasonLabel } from './factory-view.ts';
import {
  formatTokenCount,
  modelTokenRows,
  roleLabel,
  spentOf,
  sumSpent,
  tokenRanking,
  tokenRows,
} from './run-usage.ts';
import type { IssueFilter } from './ticket-filter.ts';
import { matchesFilter } from './ticket-filter.ts';
import type {
  CloneBreakerStatus,
  DashboardStatus,
  Issue,
  RiskAssessment,
  RunRole,
  RunTokens,
  RunUsage,
  Summary,
} from './types.ts';

type WindowKey = 'last_7_days' | 'last_30_days';
type Connection = 'connecting' | 'live' | 'reconnecting';
type Page = 'overview' | 'tickets' | 'waiting' | 'decisions' | 'audit' | 'repositories' | 'health' | 'queue';

const pageNames: Record<Page, string> = {
  overview: 'Overview',
  tickets: 'Tickets',
  waiting: 'Waiting for human',
  decisions: 'Decisions',
  audit: 'Audit replay',
  repositories: 'Repositories',
  health: 'Factory health',
  queue: 'Queue',
};

function hashPage(): Page {
  const value = location.hash.replace(/^#\/?/, '').split('?')[0] ?? '';
  return Object.hasOwn(pageNames, value) ? (value as Page) : 'overview';
}

const shortDate = (value: string | null) =>
  value
    ? new Intl.DateTimeFormat(undefined, {
        month: 'short',
        day: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
      }).format(new Date(value))
    : '—';
const timeLabel = (value: string) =>
  new Intl.DateTimeFormat(undefined, {
    hour: 'numeric',
    minute: '2-digit',
    second: '2-digit',
  }).format(new Date(value));

function connectionText(connection: Connection): string {
  return connection === 'live' ? 'Live updates' : connection === 'connecting' ? 'Connecting' : 'Reconnecting';
}

function issueVariant(issue: Issue): 'success' | 'warning' | 'danger' | 'secondary' {
  const state = issue.state.toLowerCase();
  if (state.includes('failed') || state.includes('blocked') || state.includes('used up')) return 'danger';
  if (state.includes('waiting') || state.includes('queued')) return 'warning';
  if (issue.closed || state.includes('done')) return 'secondary';
  return 'success';
}

function Metric({
  icon: Icon,
  label,
  value,
  detail,
  tone,
}: {
  icon: typeof Activity;
  label: string;
  value: string;
  detail: string;
  tone: string;
}) {
  return (
    <Card className="metric-card">
      <CardContent className="metric-content">
        <div className={'metric-icon ' + tone}>
          <Icon size={18} strokeWidth={1.8} />
        </div>
        <div className="metric-copy">
          <p className="metric-label">{label}</p>
          <p className="metric-value">{value}</p>
          <p className="metric-detail">{detail}</p>
        </div>
      </CardContent>
    </Card>
  );
}

function ProviderBreakers({ breakers }: { breakers: Record<string, CloneBreakerStatus> }) {
  const tiers = Object.entries(breakers);
  if (!tiers.length) return null;
  return (
    <Card className="panel" id="provider-breakers">
      <CardHeader className="panel-header">
        <div>
          <CardTitle>Provider breakers</CardTitle>
          <p className="panel-subtitle">
            A held tier can use its configured fallback. One successful trial releases the hold.
          </p>
        </div>
      </CardHeader>
      <CardContent>
        <dl>
          {tiers.map(([tier, breaker]) => (
            <div className="overview-metric" key={tier}>
              <dt>{tier}</dt>
              <dd>
                <Badge
                  variant={breaker.state === 'closed' ? 'success' : breaker.state === 'open' ? 'danger' : 'warning'}
                >
                  {breaker.state.replace('_', ' ')}
                </Badge>
                {breaker.trial_until
                  ? ' Trial expires ' + shortDate(breaker.trial_until)
                  : breaker.state === 'open'
                    ? ' Next trial ' + shortDate(breaker.retry_at)
                    : ''}
              </dd>
            </div>
          ))}
        </dl>
      </CardContent>
    </Card>
  );
}

const missingEvidenceText = (code: string): string => {
  if (code === 'diff_unknown') return 'diff could not be read';
  const check = /^check_missing:(.+)$/.exec(code);
  if (check) return 'check ' + check[1] + ' did not run';
  const migration = /^migration_proof_missing:(.+)$/.exec(code);
  if (migration) return 'migration proof ' + migration[1] + ' did not run';
  return code;
};

const gateText = (assessment: RiskAssessment): string => {
  const gates = [
    ...assessment.required_checks.map((check) => 'check ' + check),
    ...assessment.migration_proof_checks.map((check) => 'migration proof ' + check),
    ...(assessment.security_review ? ['security review'] : []),
    ...(assessment.human ? ['human review'] : []),
  ];
  return gates.length ? gates.join(', ') : 'none';
};

function RiskAssessments({ assessments, project }: { assessments: RiskAssessment[]; project: string }) {
  const visible = assessments.filter((assessment) => project === 'all' || assessment.repository === project);
  return (
    <Card className="panel" id="risk-assessments">
      <CardHeader className="panel-header">
        <div>
          <CardTitle>Risk assessments</CardTitle>
          <p className="panel-subtitle">
            Last assessed snapshots from the merge-decision ledger, not live gate authorization.
          </p>
        </div>
        <span className="panel-icon warm">
          <ShieldAlert size={17} />
        </span>
      </CardHeader>
      <CardContent className="table-content">
        {visible.length ? (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Pull request</TableHead>
                <TableHead>Severity</TableHead>
                <TableHead>Assessed</TableHead>
                <TableHead>Policy</TableHead>
                <TableHead>Required gates</TableHead>
                <TableHead>Missing evidence</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {visible.map((assessment) => (
                <TableRow key={assessment.repository + '#' + assessment.pull_request + '@' + assessment.head}>
                  <TableCell>
                    <span className="repo-name">
                      {assessment.repository} #{assessment.pull_request}
                    </span>
                    <span className="table-muted">
                      {' '}
                      head {assessment.head.slice(0, 12)}
                      {assessment.merge_base ? ' · base ' + assessment.merge_base.slice(0, 12) : ''}
                    </span>
                  </TableCell>
                  <TableCell>
                    <Badge
                      variant={
                        assessment.severity === 'high'
                          ? 'danger'
                          : assessment.severity === 'elevated'
                            ? 'warning'
                            : assessment.severity === 'low'
                              ? 'success'
                              : 'secondary'
                      }
                    >
                      {assessment.severity}
                    </Badge>
                    <span className="table-muted"> {assessment.mode}</span>
                  </TableCell>
                  <TableCell>{shortDate(assessment.assessed_at)}</TableCell>
                  <TableCell>
                    <code>{assessment.policy_revision.slice(0, 12)}</code>
                  </TableCell>
                  <TableCell>{gateText(assessment)}</TableCell>
                  <TableCell>
                    {assessment.missing_evidence.length
                      ? assessment.missing_evidence.map(missingEvidenceText).join(', ')
                      : 'none'}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        ) : (
          <div className="empty-repositories">
            <ShieldAlert size={20} />
            <span>No risk assessments under the current policy revision</span>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

function CloneBreaker({ breaker }: { breaker: CloneBreakerStatus }) {
  const variant = breaker.state === 'closed' ? 'success' : breaker.state === 'open' ? 'danger' : 'warning';
  const detail =
    breaker.state === 'closed'
      ? 'New starts run normally. Only positive checkout evidence from a half-open trial closes it; time alone never does.'
      : breaker.state === 'open'
        ? 'Held since ' +
          shortDate(breaker.since) +
          '. New starts wait until ' +
          shortDate(breaker.retry_at) +
          '; then one half-open trial may start. A failed or inconclusive trial holds them again for ten minutes.'
        : breaker.trial_until
          ? 'One trial is running and may still show a checkout until ' +
            shortDate(breaker.trial_until) +
            '. Without that evidence the breaker reopens for ten minutes.'
          : 'The hold has passed: the next start claims the single trial. Only a positive checkout closes the breaker; time alone never does.';
  return (
    <Card className="panel" id="clone-breaker">
      <CardHeader className="panel-header">
        <div>
          <CardTitle>Clone breaker</CardTitle>
          <p className="panel-subtitle">{detail}</p>
        </div>
        <Badge variant={variant}>{breaker.state.replace('_', ' ')}</Badge>
      </CardHeader>
      {breaker.state !== 'closed' && (
        <CardContent className="capacity-content">
          <div className="capacity-meta">
            <span>{breaker.state === 'open' ? 'Next trial' : 'Trial until'}</span>
            <strong>
              {shortDate(breaker.state === 'open' ? breaker.retry_at : (breaker.trial_until ?? breaker.retry_at))}
            </strong>
          </div>
        </CardContent>
      )}
    </Card>
  );
}

// One block of counters; a dash marks a value no run reported, so an unknown count never reads as zero.
function UsageList({ title, tokens }: { title: string; tokens?: RunTokens | null }) {
  return (
    <div className="usage-block">
      <strong>{title}</strong>
      <dl>
        {tokenRows(tokens).map((row) => (
          <div key={row.label}>
            <dt>{row.label}</dt>
            <dd>{row.value}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

// The usage of one ticket: its total over every job, the totals by role and each run; unclassified runs count in the total only.
function UsageDetail({ issue }: { issue: Issue }) {
  if (!issue.usage) return <p className="table-muted">No usage reported</p>;
  const roles = Object.entries(issue.usage_by_role ?? {}) as [RunRole, RunUsage][];
  return (
    <div className="usage-detail">
      <UsageList title="Ticket total" tokens={issue.usage.tokens} />
      {roles.map(([role, usage]) => (
        <UsageList key={role} title={roleLabel(role)} tokens={usage.tokens} />
      ))}
      {issue.runs.map((run, index) => (
        <UsageList
          key={index}
          title={`${run.label} · ${run.kind}${run.role ? ' · ' + roleLabel(run.role) : ''}`}
          tokens={run.tokens}
        />
      ))}
    </div>
  );
}

function App() {
  const [status, setStatus] = useState<DashboardStatus | null>(null);
  const [error, setError] = useState('');
  const [connection, setConnection] = useState<Connection>('connecting');
  const [windowKey, setWindowKey] = useState<WindowKey>('last_7_days');
  const [filter, setFilter] = useState<IssueFilter>('all');
  const [query, setQuery] = useState('');
  const [project, setProject] = useState('all');
  const [page, setPage] = useState<Page>(hashPage);

  useEffect(() => {
    let stopped = false;
    let retryDelay = 1000;
    let retryTimer = 0;
    let connectTimer = 0;
    let socket: WebSocket | null = null;

    const load = async () => {
      try {
        const response = await fetch('/api/dashboard', {
          credentials: 'same-origin',
          headers: { accept: 'application/json' },
        });
        if (!response.ok)
          throw new Error(
            response.status === 401
              ? 'Authentication required. Open this page again and sign in.'
              : 'Dashboard data is unavailable (' + response.status + ').',
          );
        const data = (await response.json()) as DashboardStatus;
        if (!stopped) {
          setStatus(data);
          setError('');
        }
      } catch (cause) {
        if (!stopped) setError(cause instanceof Error ? cause.message : 'Dashboard data is unavailable.');
      }
    };

    const connect = () => {
      if (stopped) return;
      setConnection((current) => (current === 'live' ? current : 'connecting'));
      const scheme = location.protocol === 'https:' ? 'wss:' : 'ws:';
      socket = new WebSocket(scheme + '//' + location.host + '/dashboard/ws');
      socket.onopen = () => {
        if (stopped) {
          socket?.close();
          return;
        }
        retryDelay = 1000;
        setConnection('live');
      };
      socket.onmessage = (event) => {
        try {
          const message = decodeJsonText(String(event.data));
          if (!message.ok) {
            setError('Received an unreadable dashboard update.');
            return;
          }
          setStatus(message.value as DashboardStatus);
          setError('');
        } catch {
          setError('Received an unreadable dashboard update.');
        }
      };
      socket.onerror = () => socket?.close();
      socket.onclose = () => {
        if (stopped) return;
        setConnection('reconnecting');
        retryTimer = window.setTimeout(connect, retryDelay);
        retryDelay = Math.min(30000, retryDelay * 2);
      };
    };

    void load();
    connectTimer = window.setTimeout(connect, 0);
    return () => {
      stopped = true;
      window.clearTimeout(connectTimer);
      window.clearTimeout(retryTimer);
      if (socket?.readyState === WebSocket.OPEN) socket.close();
    };
  }, []);

  useEffect(() => {
    const onHashChange = () => setPage(hashPage());
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, []);

  const entries = status ? Object.entries(status.summary) : [];
  const projects = entries.map(([repository]) => repository).sort((a, b) => a.localeCompare(b));
  const visibleEntries = entries.filter(([repository]) => project === 'all' || repository === project);
  const issueRepository = (issue: Issue) => {
    const match = /^(.*)#\d+$/.exec(issue.issue);
    return match ? match[1] : '';
  };
  const matchesProject = (issue: Issue) => project === 'all' || issueRepository(issue) === project;
  const expensive = tokenRanking(status?.expensive);
  const modelRows = modelTokenRows(status?.attempt_analytics?.dimensions.requested_model);
  const waitingForProject =
    status?.waiting_for_human.filter((entry) => project === 'all' || entry.repository === project) ?? [];
  const operatorTickets =
    status?.factory.operator_tickets.list.filter(
      (entry) => project === 'all' || entry.issue.startsWith(project + '#'),
    ) ?? [];

  const waitingForHuman = new Set(
    status?.waiting_for_human.map((entry) => entry.repository.toLowerCase() + '#' + entry.issue),
  );
  const tokenSums: NonNullable<Summary['tokens']>[] = [];
  const totals = visibleEntries.reduce(
    (result, [, repository]) => {
      const summary: Summary = repository[windowKey];
      result.merged += summary.merged;
      result.blocked += summary.blocked;
      if (summary.tokens) tokenSums.push(summary.tokens);
      return result;
    },
    { merged: 0, blocked: 0 },
  );
  const spent = sumSpent(tokenSums);
  const visibleIssues =
    listedIssues(status?.issues ?? []).filter(
      (issue) =>
        matchesProject(issue) &&
        matchesFilter(issue, filter, waitingForHuman) &&
        (issue.issue + ' ' + issue.title + ' ' + issue.state + ' ' + issue.runs.map((run) => run.label).join(' '))
          .toLowerCase()
          .includes(query.toLowerCase()),
    ) || [];
  const activeTickets =
    status?.issues.filter((issue) => matchesProject(issue) && matchesFilter(issue, 'active', waitingForHuman)).length ||
    0;
  const updatedAt = status ? timeLabel(status.generated) : '—';
  const filterTabs: { value: IssueFilter; label: string; title?: string }[] = [
    { value: 'all', label: 'Open' },
    { value: 'active', label: 'Active' },
    { value: 'waiting', label: 'Waiting' },
    { value: 'human', label: 'For human', title: 'Waiting for a human' },
    { value: 'closed', label: 'Closed' },
  ];

  return (
    <div className="app-shell">
      <aside className="sidebar">
        <a className="brand" href="/" aria-label="ForgeHands dashboard">
          <span className="brand-mark">
            <Layers3 size={19} />
          </span>
          <span>
            <strong>ForgeHands</strong>
            <small>OPERATIONS</small>
          </span>
        </a>
        <div className="sidebar-label">WORKSPACE</div>
        <a className={'nav-item ' + (page === 'overview' ? 'active' : '')} href="#/overview">
          <Activity size={17} /> Overview
        </a>
        <a className={'nav-item ' + (page === 'tickets' ? 'active' : '')} href="#/tickets">
          <GitPullRequest size={17} /> Tickets{' '}
          <span>{status?.issues.filter((issue) => matchesProject(issue) && !issue.closed).length || 0}</span>
        </a>
        <a className={'nav-item ' + (page === 'queue' ? 'active' : '')} href="#/queue">
          <Clock3 size={17} /> Queue
        </a>
        <a className={'nav-item ' + (page === 'waiting' ? 'active' : '')} href="#/waiting">
          <UserRound size={17} /> Waiting for human <span>{waitingForProject.length}</span>
        </a>
        {status?.decision_inbox?.enabled && (
          <a className={'nav-item ' + (page === 'decisions' ? 'active' : '')} href="#/decisions">
            <Inbox size={17} /> Decisions <span>{status.decision_inbox.pending_count}</span>
          </a>
        )}
        <a className={'nav-item ' + (page === 'audit' ? 'active' : '')} href="#/audit">
          <ClipboardCheck size={17} /> Audit replay
        </a>
        <a className={'nav-item ' + (page === 'repositories' ? 'active' : '')} href="#/repositories">
          <Layers3 size={17} /> Repositories <span>{visibleEntries.length}</span>
        </a>
        <a className={'nav-item ' + (page === 'health' ? 'active' : '')} href="#/health">
          <HeartPulse size={17} /> Factory health
        </a>
        <div className="sidebar-bottom">
          <div className="sidebar-status">
            <span className="live-dot" /> Direct mode
          </div>
        </div>
      </aside>

      <main className="main-area" id="overview">
        <header className="topbar">
          <div className="breadcrumb">
            ForgeHands <span>/</span> {pageNames[page]}
          </div>
          <div className="topbar-right">
            <label className="project-filter">
              <Layers3 size={13} />
              <select
                value={project}
                onChange={(event) => setProject(event.target.value)}
                aria-label="Filter by project"
              >
                <option value="all">All projects</option>
                {projects.map((repository) => (
                  <option key={repository} value={repository}>
                    {repository}
                  </option>
                ))}
              </select>
            </label>
            <Badge variant={connection === 'live' ? 'success' : 'warning'} className="connection-badge">
              {connection === 'live' ? <Wifi size={13} /> : <WifiOff size={13} />} {connectionText(connection)}
            </Badge>
            <span className="updated-at">Updated {updatedAt}</span>
          </div>
        </header>

        <div className="page-content">
          <section className="page-heading">
            <div>
              <p className="eyebrow">{page === 'overview' ? 'OPERATIONS OVERVIEW' : pageNames[page].toUpperCase()}</p>
              <h1>{page === 'overview' ? 'Agent activity' : pageNames[page]}</h1>
              <p className="page-subtitle">
                {page === 'overview'
                  ? 'What needs attention and what is moving now.'
                  : page === 'tickets'
                    ? 'Current work from the job ledger.'
                    : page === 'waiting'
                      ? 'Tickets handed to a human.'
                      : page === 'repositories'
                        ? 'Project outcomes and dispatcher capacity.'
                        : page === 'audit'
                          ? 'Recorded events of one ticket, and the state as it was at a cutoff.'
                          : page === 'queue'
                            ? 'Running, startable and waiting work by repository.'
                            : 'Watchdogs, merge decisions, and hand-backs.'}
              </p>
            </div>
            {(page === 'overview' || page === 'repositories') && (
              <div className="window-control" aria-label="Summary time window">
                <Button
                  variant={windowKey === 'last_7_days' ? 'default' : 'outline'}
                  size="sm"
                  onClick={() => setWindowKey('last_7_days')}
                >
                  7 days
                </Button>
                <Button
                  variant={windowKey === 'last_30_days' ? 'default' : 'outline'}
                  size="sm"
                  onClick={() => setWindowKey('last_30_days')}
                >
                  30 days
                </Button>
              </div>
            )}
          </section>

          {status?.dry_run && (
            <div className="dry-banner">
              <ShieldAlert size={18} />
              <div>
                <strong>Dry run is active</strong>
                <span>
                  Writes are simulated for{' '}
                  {status.dry_run.repositories === 'all' ? 'all repositories' : status.dry_run.repositories.join(', ')}.
                </span>
              </div>
            </div>
          )}
          {error && (
            <div className="error-banner" role="alert">
              {error}
            </div>
          )}

          {(page === 'overview' || page === 'repositories') && (
            <section className="metric-grid" aria-label="Summary metrics">
              <Metric
                icon={Activity}
                label="Running now"
                value={String(status?.limits.running ?? '—')}
                detail={
                  status ? 'of ' + status.limits.max_concurrent + ' concurrent slots' : 'Connecting to the ledger'
                }
                tone="tone-red"
              />
              <Metric
                icon={CircleCheck}
                label="Merged tickets"
                value={String(totals.merged)}
                detail={status ? String(visibleEntries.length) + ' repositories in this window' : 'Last 7 days'}
                tone="tone-green"
              />
              <Metric
                icon={Clock3}
                label="Waiting for a human"
                value={String(waitingForProject.length)}
                detail={String(activeTickets) + ' tickets actively moving'}
                tone="tone-amber"
              />
              <Metric
                icon={Coins}
                label="Tokens spent"
                value={formatTokenCount(spent?.total ?? null)}
                detail={windowKey === 'last_7_days' ? 'Across the last 7 days' : 'Across the last 30 days'}
                tone="tone-rose"
              />
            </section>
          )}

          {page === 'overview' && (
            <div className="overview-grid">
              <Card className="panel attention-panel">
                <CardHeader className="panel-header">
                  <div>
                    <CardTitle>Needs attention</CardTitle>
                    <p className="panel-subtitle">Human hand-offs and operator prerequisites</p>
                  </div>
                  <span className="panel-icon warm">
                    <UserRound size={17} />
                  </span>
                </CardHeader>
                <CardContent className="attention-content">
                  {waitingForProject.length ? (
                    waitingForProject.slice(0, 5).map((entry) => (
                      <a
                        className="attention-row"
                        key={entry.repository + '#' + entry.issue}
                        href={entry.issue_url ?? entry.pr_url ?? '#'}
                      >
                        <strong>
                          {entry.repository} #{entry.issue}
                        </strong>
                        <span>{reasonLabel(entry.reason)}</span>
                      </a>
                    ))
                  ) : (
                    <div className="attention-empty">
                      <CircleCheck size={18} /> Nothing waiting for a human
                    </div>
                  )}
                  {operatorTickets.length > 0 && (
                    <a className="attention-footer" href="#/waiting">
                      {operatorTickets.length} operator prerequisite{operatorTickets.length === 1 ? '' : 's'}{' '}
                      <ArrowUpRight size={13} />
                    </a>
                  )}
                </CardContent>
              </Card>

              <Card className="panel overview-tickets">
                <CardHeader className="panel-header">
                  <div>
                    <CardTitle>Active tickets</CardTitle>
                    <p className="panel-subtitle">Most recent work across selected projects</p>
                  </div>
                  <a className="panel-link" href="#/tickets">
                    View all <ArrowUpRight size={13} />
                  </a>
                </CardHeader>
                <CardContent className="attention-content">
                  {listedIssues(status?.issues ?? [])
                    .filter((issue) => matchesProject(issue) && !issue.closed)
                    .slice(0, 6)
                    .map((issue) => (
                      <a
                        className="ticket-row"
                        key={issue.issue}
                        href={issue.issue_url ?? '#'}
                        target={issue.issue_url ? '_blank' : undefined}
                      >
                        <span>
                          <strong>{issue.issue}</strong>
                          <small>{issue.title || 'Untitled ticket'}</small>
                        </span>
                        <Badge variant={issueVariant(issue)}>{issue.state}</Badge>
                      </a>
                    ))}
                </CardContent>
              </Card>

              <Card className="panel overview-expensive">
                <CardHeader className="panel-header">
                  <div>
                    <CardTitle>Most tokens in open tickets</CardTitle>
                    <p className="panel-subtitle">
                      Tokens spent (prompt, completion, reasoning) by the open tickets, most first
                    </p>
                  </div>
                </CardHeader>
                <CardContent className="attention-content">
                  {expensive.length ? (
                    expensive.map((entry) => (
                      <a
                        className="ticket-row"
                        key={entry.issue}
                        href={entry.issue_url ?? '#'}
                        target={entry.issue_url ? '_blank' : undefined}
                        rel="noopener noreferrer"
                      >
                        <span>
                          <strong>{entry.issue}</strong>
                          <small>{entry.title || 'Untitled ticket'}</small>
                        </span>
                        <Badge variant="secondary">{formatTokenCount(entry.tokens)} tokens</Badge>
                      </a>
                    ))
                  ) : (
                    <div className="attention-empty">No open ticket has reported tokens yet</div>
                  )}
                </CardContent>
              </Card>
            </div>
          )}

          {page === 'overview' && status && (
            <RiskAssessments assessments={status.risk_assessments ?? []} project={project} />
          )}

          {page === 'repositories' && (
            <div className="section-grid">
              <Card className="panel summary-panel" id="tokens-per-model">
                <CardHeader className="panel-header">
                  <div>
                    <CardTitle>Tokens per model</CardTitle>
                    <p className="panel-subtitle">
                      Terminal attempts of the last 30 days by configured model; a model not on the public list is
                      unknown
                    </p>
                  </div>
                </CardHeader>
                <CardContent className="table-content">
                  {modelRows.length ? (
                    <Table>
                      <TableHeader>
                        <TableRow>
                          <TableHead>Model</TableHead>
                          <TableHead className="align-right">Attempts</TableHead>
                          <TableHead className="align-right">Prompt</TableHead>
                          <TableHead className="align-right">Completion</TableHead>
                          <TableHead className="align-right">Reasoning</TableHead>
                          <TableHead className="align-right">Tokens</TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {modelRows.map((row) => (
                          <TableRow key={row.model}>
                            <TableCell>{row.model}</TableCell>
                            <TableCell className="align-right">{row.attempts}</TableCell>
                            <TableCell className="align-right">{row.prompt}</TableCell>
                            <TableCell className="align-right">{row.completion}</TableCell>
                            <TableCell className="align-right">{row.reasoning}</TableCell>
                            <TableCell className="align-right">
                              <strong>{row.total}</strong>
                            </TableCell>
                          </TableRow>
                        ))}
                      </TableBody>
                    </Table>
                  ) : (
                    <div className="empty-repositories">
                      <Layers3 size={20} />
                      <span>No attempt has reported tokens yet</span>
                    </div>
                  )}
                </CardContent>
              </Card>
              <Card className="panel summary-panel" id="repositories">
                <CardHeader className="panel-header">
                  <div>
                    <CardTitle>Repository health</CardTitle>
                    <p className="panel-subtitle">Merge outcomes and retries in the selected window</p>
                  </div>
                  <span className="panel-icon">
                    <Layers3 size={17} />
                  </span>
                </CardHeader>
                <CardContent className="table-content">
                  {visibleEntries.length ? (
                    <Table>
                      <TableHeader>
                        <TableRow>
                          <TableHead>Repository</TableHead>
                          <TableHead>Merged</TableHead>
                          <TableHead>Blocked</TableHead>
                          <TableHead>Rounds without commit</TableHead>
                          <TableHead>Retries</TableHead>
                          <TableHead>Infrastructure failures</TableHead>
                          <TableHead className="align-right">Tokens</TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {visibleEntries.map(([repository, data]) => {
                          const summary = data[windowKey];
                          return (
                            <TableRow key={repository}>
                              <TableCell>
                                <span className="repo-name">
                                  <span className="repo-dot" />
                                  {repository}
                                </span>
                              </TableCell>
                              <TableCell>
                                <strong>{summary.merged}</strong>
                                <span className="table-muted"> ({summary.merged_without_human} automatic)</span>
                              </TableCell>
                              <TableCell>
                                <Badge variant={summary.blocked ? 'danger' : 'secondary'}>{summary.blocked}</Badge>
                              </TableCell>
                              <TableCell>{summary.rounds_without_commit}</TableCell>
                              <TableCell>
                                {summary.review_retries} / {summary.error_retries}
                              </TableCell>
                              <TableCell>{summary.infra_failures}</TableCell>
                              <TableCell className="align-right">
                                {formatTokenCount(summary.tokens?.total ?? null)}
                                <span className="table-muted">
                                  {' '}
                                  ({formatTokenCount(summary.tokens?.prompt ?? null)} prompt)
                                </span>
                              </TableCell>
                            </TableRow>
                          );
                        })}
                      </TableBody>
                    </Table>
                  ) : (
                    <div className="empty-repositories">
                      <Layers3 size={20} />
                      <span>No repository activity yet</span>
                    </div>
                  )}
                </CardContent>
                <div className="panel-footer">
                  <Sparkles size={14} /> Median merge time is shown from ledger history
                </div>
              </Card>

              <Card className="panel capacity-panel">
                <CardHeader className="panel-header">
                  <div>
                    <CardTitle>Capacity</CardTitle>
                    <p className="panel-subtitle">Current dispatcher limits</p>
                  </div>
                  <span className="panel-icon warm">
                    <Activity size={17} />
                  </span>
                </CardHeader>
                <CardContent className="capacity-content">
                  <div className="capacity-number">
                    <strong>{status?.limits.running ?? '—'}</strong>
                    <span>active / {status?.limits.max_concurrent ?? '—'} slots</span>
                  </div>
                  <div className="capacity-track">
                    <span
                      style={{
                        width: status
                          ? Math.min(100, (status.limits.running / Math.max(1, status.limits.max_concurrent)) * 100) +
                            '%'
                          : '0%',
                      }}
                    />
                  </div>
                  <div className="capacity-meta">
                    <span>
                      <CircleDashed size={14} /> Max rounds
                    </span>
                    <strong>{status?.limits.max_rounds ?? '—'}</strong>
                  </div>
                  <div className="capacity-meta">
                    <span>
                      <ArrowUpRight size={14} /> Starts per hour
                    </span>
                    <strong>{status?.limits.max_runs_per_hour ?? '—'}</strong>
                  </div>
                  <div className="capacity-meta">
                    <span>
                      <ShieldAlert size={14} /> Blocked
                    </span>
                    <strong>{totals.blocked}</strong>
                  </div>
                </CardContent>
              </Card>

              {status && <CloneBreaker breaker={status.clone_breaker} />}
              {status?.provider_breakers && <ProviderBreakers breakers={status.provider_breakers} />}
            </div>
          )}

          {page === 'waiting' && status && (
            <>
              <WaitingForHuman status={status} project={project === 'all' ? undefined : project} />
              <OperatorCard status={status} project={project === 'all' ? undefined : project} />
            </>
          )}

          {page === 'health' && status && (
            <>
              {status.control && <ControlPanel control={status.control} />}
              <FactoryHealth status={status} />
            </>
          )}
          {page === 'queue' && <QueuePanel repositories={projects} generated={status?.generated} />}
          {page === 'decisions' && <DecisionInboxPanel snapshot={status?.decision_inbox} repositories={projects} />}
          {page === 'audit' && <AuditReplayPanel />}

          {page === 'tickets' && (
            <Card className="panel tickets-panel" id="tickets">
              <CardHeader className="tickets-header">
                <div>
                  <CardTitle>Ticket activity</CardTitle>
                  <p className="panel-subtitle">Latest known work from the job ledger</p>
                </div>
                <label className="search-box">
                  <Search size={16} />
                  <input
                    value={query}
                    onChange={(event) => setQuery(event.target.value)}
                    placeholder="Search tickets"
                    aria-label="Search tickets"
                  />
                </label>
              </CardHeader>
              <CardContent className="tickets-content">
                <Tabs value={filter} onValueChange={(value) => setFilter(value as IssueFilter)}>
                  <TabsList>
                    {filterTabs.map((tab) => (
                      <TabsTrigger key={tab.value} value={tab.value} title={tab.title}>
                        {tab.label}
                      </TabsTrigger>
                    ))}
                  </TabsList>
                </Tabs>
                {status && status.factory.deleted_in_forge > 0 && (
                  <p className="table-muted deleted-note">
                    {status.factory.deleted_in_forge} deleted in the forge, not listed
                  </p>
                )}
                {visibleIssues.length ? (
                  <Table className="ticket-table">
                    <TableHeader>
                      <TableRow>
                        <TableHead>Ticket</TableHead>
                        <TableHead>State</TableHead>
                        <TableHead>Current runs</TableHead>
                        <TableHead>Rounds</TableHead>
                        <TableHead>Last started</TableHead>
                        <TableHead className="align-right">Tokens</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {visibleIssues.map((issue) => {
                        const run = issue.runs[0];
                        return (
                          <TableRow key={issue.issue}>
                            <TableCell>
                              <div className="ticket-title">
                                <strong>
                                  {issue.issue_url ? (
                                    <a
                                      className="ticket-link"
                                      href={issue.issue_url}
                                      target="_blank"
                                      rel="noopener noreferrer"
                                    >
                                      {issue.issue}
                                    </a>
                                  ) : (
                                    issue.issue
                                  )}
                                </strong>
                                {issue.pr &&
                                  (issue.pr_url ? (
                                    <a className="pr-tag" href={issue.pr_url} target="_blank" rel="noopener noreferrer">
                                      PR #{issue.pr}
                                    </a>
                                  ) : (
                                    <span className="pr-tag">PR #{issue.pr}</span>
                                  ))}
                                <span>{issue.title || 'Untitled ticket'}</span>
                              </div>
                            </TableCell>
                            <TableCell>
                              <Badge variant={issueVariant(issue)}>
                                <LinkedText text={issue.state} links={issue.state_links} />
                              </Badge>
                            </TableCell>
                            <TableCell>
                              <div className="run-labels">
                                {issue.runs.slice(0, 3).map((item) => (
                                  <span key={item.label + item.kind} className={'run-chip run-' + item.status}>
                                    {item.label} · {item.status}
                                  </span>
                                ))}
                                {issue.runs.length > 3 && <span className="table-muted">+{issue.runs.length - 3}</span>}
                              </div>
                            </TableCell>
                            <TableCell>
                              {issue.rounds}/{issue.max_rounds ?? status?.limits.max_rounds ?? '—'}
                            </TableCell>
                            <TableCell className="nowrap">{shortDate(run?.started || null)}</TableCell>
                            <TableCell className="align-right">
                              <details className="usage-details">
                                <summary>
                                  {formatTokenCount(spentOf(issue.usage?.tokens)?.total ?? null)} tokens
                                </summary>
                                <UsageDetail issue={issue} />
                              </details>
                            </TableCell>
                          </TableRow>
                        );
                      })}
                    </TableBody>
                  </Table>
                ) : (
                  <div className="empty-state">
                    <GitPullRequest size={22} />
                    <strong>No tickets in this view</strong>
                    <span>Try another filter or search term.</span>
                  </div>
                )}
              </CardContent>
            </Card>
          )}

          <footer className="page-footer">
            <span>
              <span className="live-dot" /> {connectionText(connection)}
            </span>
            <span>
              <Clock3 size={13} /> Snapshot {status ? timeLabel(status.generated) : 'pending'}
            </span>
            <span>
              {status?.notify.channels.length
                ? 'Notifications: ' + status.notify.channels.join(', ')
                : 'No notification channels configured'}
            </span>
          </footer>
        </div>
      </main>
    </div>
  );
}

export default App;
