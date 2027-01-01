// @ts-nocheck -- fixtures and fakes are deliberately loose; typing them is a follow-up (src/ is checked strictly).
// A tiny world for the replay tests: one repository on a fake Forgejo with a few issues, the agent pull requests of those issues (branch
// ai/issue-<n>, head commit, commit status, labels, comments), the default branch, and a fake OpenHands whose conversations end when the test
// says so. Forgejo's side is modelled as far as the dispatcher reads and writes it; anything else answers 404, as a forge would. The world also
// builds the webhooks Forgejo would send, so that they can go through the real app.
import { createHmac } from 'node:crypto';

export const REPO = 'owner/hello';
const API = '/api/v1/repos/' + REPO;
const iso = (at) => new Date(at).toISOString();
const answer = (value, status = 200) =>
  status >= 400
    ? { ok: false, status, json: async () => ({ message: 'HTTP ' + status }), text: async () => 'HTTP ' + status }
    : { ok: true, status, json: async () => value, text: async () => JSON.stringify(value) };
const repository = {
  full_name: REPO,
  clone_url: 'https://forge.example/' + REPO + '.git',
  html_url: 'https://forge.example/' + REPO,
  default_branch: 'main',
};

export function createWorld(issueCount, clock) {
  const world = {
    issues: {},
    pulls: {},
    catalog: [],
    conversations: {},
    started: [],
    writes: [],
    unknown: new Set(),
    statuses: {},
    commitTimes: {},
    branches: {},
    outbox: [],
    shas: 0,
    comments: 0,
    // Epics: an issue's dependencies (its sub-issues). Commits: the first parent of a merge commit. Action runs: their state by id.
    deps: {},
    parents: {},
    runs: {},
    // What happened to the pull requests, in order: pushes, labels on and off, merges. The invariants read it.
    history: [],
    // Every request to OpenHands in order, GETs included (world.writes holds only the writes). Pause control by conversation id, off by default:
    // { settle: n } makes n GETs after an accepted pause still say running before the conversation reads paused; { fail: status } refuses the pause.
    openhands: [],
    pauses: {},
    settling: {},
  };
  for (let n = 1; n <= issueCount; n += 1)
    world.issues[n] = { number: n, state: 'open', labels: new Set(), comments: [] };
  const labelId = (name) => {
    let entry = world.catalog.find((label) => label.name === name);
    if (!entry) {
      entry = { id: world.catalog.length + 1, name };
      world.catalog.push(entry);
    }
    return entry.id;
  };

  const labelsOf = (set) => [...set].map((name) => ({ id: labelId(name), name }));
  // A new commit: its time is now, and it has no status until CI reports one.
  const commit = (prefix) => {
    world.shas += 1;
    const sha = (prefix + world.shas.toString(16).padStart(8, '0') + '0'.repeat(40)).slice(0, 40);
    world.commitTimes[sha] = iso(clock());
    return sha;
  };
  world.commit = commit;
  world.branches.main = commit('e');
  // The default branch starts green, so that a red merge after it can be told from a branch that was red before.
  world.statuses[world.branches.main] = 'success';

  const issueView = (issue) => ({
    number: issue.number,
    state: issue.state,
    title: 'Issue ' + issue.number,
    body: issue.body ?? 'B',
    html_url: 'https://forge.example/' + REPO + '/issues/' + issue.number,
    labels: labelsOf(issue.labels),
    user: { login: 'marcel' },
    comments: issue.comments.length,
  });
  const pullView = (pr) => ({
    number: pr.number,
    state: pr.state,
    merged: pr.merged,
    mergeable: pr.state === 'open',
    title: pr.title,
    draft: pr.title.startsWith('WIP: '),
    body: pr.issue ? 'Closes #' + pr.issue : 'Updates a dependency.',
    html_url: 'https://forge.example/' + REPO + '/pulls/' + pr.number,
    user: { login: pr.author ?? 'openhands' },
    labels: labelsOf(pr.labels),
    head: { ref: pr.branch, sha: pr.head, repo: { full_name: REPO } },
    base: { ref: pr.baseRef ?? 'main', sha: pr.base, repo: repository },
    created_at: pr.created_at,
    updated_at: pr.updated_at,
    merged_at: pr.merged_at ?? null,
    merge_commit_sha: pr.merge_sha ?? null,
    comments: pr.comments.length,
  });
  // Forgejo numbers issues and pull requests in one sequence: the pull request of issue n is 100 + n (a later one of the same issue 200 + n, ...).
  const thread = (number) => world.issues[number] ?? world.pulls[number];
  world.pullOf = (issue) => Object.values(world.pulls).find((pr) => pr.issue === issue && pr.state === 'open');

  // The agent of issue n pushes: the open pull request of its branch gets a new head, or a new one is opened.
  const pushIssue = (issue, files, branch, baseRef) => {
    const sha = commit('a');
    world.branches[branch] = sha;
    let pr = world.pullOf(issue);
    if (!pr) {
      let number = 100 + issue;
      while (world.pulls[number]) number += 100;
      pr = world.pulls[number] = {
        number,
        issue,
        branch,
        state: 'open',
        merged: false,
        title: 'WIP: Fix #' + issue,
        labels: new Set(),
        comments: [],
        reviews: [],
        created_at: iso(clock()),
        ...(baseRef === repository.default_branch ? {} : { baseRef }),
        base: world.branches[baseRef],
      };
    }
    pr.head = sha;
    pr.files = files;
    pr.updated_at = iso(clock());
    world.history.push({ at: clock(), pr: pr.number, what: 'push', sha });
    return pr;
  };

  world.push = (issue, files = ['src/issue-' + issue + '.ts']) =>
    pushIssue(issue, files, 'ai/issue-' + issue, repository.default_branch);

  world.openWorkerPull = (id) => {
    const start = world.started.find((entry) => entry.id === id);
    if (!start) throw new Error(`Unknown worker conversation ${id}`);
    const instructions = start.body.initial_message.content[0].text.split('\n<<<UNTRUSTED_ISSUE_TEXT')[0];
    const issue = Number(/^\S+ issue #(\d+) in /m.exec(instructions)?.[1]);
    const baseLine = /^Base branch: .+$/m.exec(instructions)?.[0];
    const [, branch, target] = baseLine
      ? /\. Branch (\S+) from it and open the draft pull request against ("(?:[^"\\]|\\.)*"),/.exec(baseLine) ?? []
      : /whose head branch is (\S+)\.$/m.exec(instructions) ?? [];
    const baseRef = target ? JSON.parse(target) : repository.default_branch;
    if (!world.issues[issue] || !branch || !Object.hasOwn(world.branches, baseRef))
      throw new Error(`Invalid issue, head or base in worker conversation ${id}`);
    return pushIssue(issue, ['src/issue-' + issue + '.ts'], branch, baseRef);
  };

  // The revert agent pushes ai/revert-<n> for the merged pull request n and opens its pull request (on the ticket of n).
  world.pushRevert = (merged) => {
    const branch = 'ai/revert-' + merged.number;
    const sha = commit('d');
    world.branches[branch] = sha;
    let pr = Object.values(world.pulls).find((entry) => entry.branch === branch && entry.state === 'open');
    if (!pr) {
      let number = 300 + merged.issue;
      while (world.pulls[number]) number += 100;
      pr = world.pulls[number] = {
        number,
        issue: merged.issue,
        branch,
        state: 'open',
        merged: false,
        title: 'Revert #' + merged.number,
        labels: new Set(),
        comments: [],
        created_at: iso(clock()),
        base: world.branches.main,
        revertOf: merged.number,
      };
    }
    Object.assign(pr, { head: sha, files: merged.files, updated_at: iso(clock()) });
    world.history.push({ at: clock(), pr: pr.number, what: 'push', sha });
    return pr;
  };

  // A dependency bot (renovate) opens or updates its pull request renovate/dep-<k>: no ticket behind it.
  world.pushBot = (k) => {
    const branch = 'renovate/dep-' + k;
    const sha = commit('f');
    world.branches[branch] = sha;
    let pr = Object.values(world.pulls).find((entry) => entry.branch === branch && entry.state === 'open');
    if (!pr) {
      let number = 500 + k;
      while (world.pulls[number]) number += 10;
      pr = world.pulls[number] = {
        number,
        issue: null,
        branch,
        author: 'renovate',
        state: 'open',
        merged: false,
        title: 'Update dependency dep-' + k,
        labels: new Set(),
        comments: [],
        reviews: [],
        created_at: iso(clock()),
        base: world.branches.main,
      };
    }
    Object.assign(pr, { head: sha, files: ['package-lock.json'], updated_at: iso(clock()) });
    world.history.push({ at: clock(), pr: pr.number, what: 'push', sha });
    return pr;
  };
  // A native review of the head commit by a reviewer user (VERDICT_SOURCE=review): approved or a request for changes.
  world.review = (pr, login, approve, body) => {
    pr.reviews ??= [];
    pr.reviews.push({
      id: pr.reviews.length + 1,
      user: { login },
      state: approve ? 'APPROVED' : 'REQUEST_CHANGES',
      body,
      commit_id: pr.head,
      submitted_at: iso(clock()),
      dismissed: false,
      stale: false,
      official: true,
    });
    return [
      approve ? 'pull_request_review_approved' : 'pull_request_review_rejected',
      {
        action: 'reviewed',
        repository,
        sender: { login },
        number: pr.number,
        pull_request: pullView(pr),
        review: { type: approve ? 'pull_request_review_approved' : 'pull_request_review_rejected', content: body },
      },
    ];
  };

  world.send = async (url, request) => {
    const u = new URL(url);
    const body = request.body ? JSON.parse(request.body) : undefined;
    if (u.host !== 'forge.example') {
      world.openhands.push(request.method + ' ' + u.pathname);
      if (request.method === 'POST' && u.pathname === '/api/conversations') {
        const id = 'conv-' + (world.started.length + 1);
        world.started.push({ id, body, at: clock() });
        world.conversations[id] = 'running';
        return answer({ id }, 201);
      }
      const id = u.pathname.split('/').filter(Boolean)[2];
      if (request.method === 'GET' && world.conversations[id] && u.pathname.endsWith('/' + id)) {
        if (world.settling[id] === 0) {
          delete world.settling[id];
          world.conversations[id] = 'paused';
        } else if (world.settling[id] > 0) {
          world.settling[id] -= 1;
          return answer({ id, execution_status: 'running', metrics: null, tags: {} });
        }
      }
      if (request.method === 'GET' && world.conversations[id] && u.pathname.endsWith('/' + id))
        return answer({ id, execution_status: world.conversations[id], metrics: null, tags: {} });
      if (request.method === 'GET' && world.conversations[id] && u.pathname.includes('/events/count')) return answer(1);
      if (request.method === 'GET' && world.conversations[id] && u.pathname.includes('/events'))
        return answer({ items: [] });
      if (world.conversations[id]) {
        world.writes.push(request.method + ' ' + u.pathname);
        const pause =
          request.method === 'POST' && u.pathname.endsWith('/' + id + '/pause') ? world.pauses[id] : undefined;
        if (pause?.fail) return answer({}, pause.fail);
        if (pause) world.settling[id] = pause.settle ?? 0;
        return answer({});
      }
      world.unknown.add(request.method + ' openhands ' + u.pathname);
      return answer({}, 404);
    }
    const path = u.pathname.replace(API, '');
    const get = request.method === 'GET';
    if (!get) world.writes.push(request.method + ' ' + path + (body?.body ? ' ' + body.body.slice(0, 80) : ''));
    if (u.pathname === '/api/v1/user') return answer({ login: 'forgehands' });
    let m;
    if ((m = /^\/issues\/(\d+)$/.exec(path))) {
      const item = thread(m[1]);
      if (!item) return answer({}, 404);
      // Forgejo refuses to close an issue that still has open dependencies (an epic with an open sub-issue).
      if (
        request.method === 'PATCH' &&
        body?.state === 'closed' &&
        (world.deps[m[1]] ?? []).some((n) => world.issues[n].state === 'open')
      )
        return answer({}, 422);
      // A ticket closed while a bot's pull request is the last merge belongs to that merge, unless its own agent pull request merged:
      // the close of a merged agent pull request's ticket is the default-branch sweep (src/agent/merged-tickets.ts), whichever push
      // triggers it. A bot's pull request belongs to no ticket (see the replay invariants).
      const ownMerged = Object.values(world.pulls).some((pr) => pr.merged && pr.branch === 'ai/issue-' + m[1]);
      if (
        request.method === 'PATCH' &&
        body?.state === 'closed' &&
        world.lastMerge?.author === 'renovate' &&
        !ownMerged
      )
        (world.botClosed ??= []).push(Number(m[1]));
      if (request.method === 'PATCH' && body?.state) item.state = body.state;
      return answer(
        world.issues[m[1]] ? issueView(item) : { ...pullView(item), pull_request: { merged: item.merged } },
      );
    }
    if ((m = /^\/issues\/(\d+)\/comments$/.exec(path))) {
      const item = thread(m[1]);
      if (!item) return answer({}, 404);
      if (request.method === 'POST') {
        world.comments += 1;
        item.comments.push({
          id: 5000 + world.comments,
          created_at: iso(clock()),
          user: { login: 'forgehands' },
          body: body.body,
        });
        return answer({});
      }
      return answer(item.comments);
    }
    if ((m = /^\/issues\/(\d+)\/labels$/.exec(path))) {
      const item = thread(m[1]);
      if (!item) return answer({}, 404);
      if (request.method === 'POST') {
        for (const entry of body.labels)
          item.labels.add(typeof entry === 'number' ? world.catalog.find((label) => label.id === entry).name : entry);
        world.labelled(m[1]);
      }
      return answer(labelsOf(item.labels));
    }
    if ((m = /^\/issues\/(\d+)\/labels\/(\d+)$/.exec(path)) && request.method === 'DELETE') {
      thread(m[1])?.labels.delete(world.catalog.find((label) => label.id === Number(m[2]))?.name);
      world.labelled(m[1]);
      return answer({});
    }
    if (path === '/labels') {
      if (request.method === 'POST') return answer(world.catalog.find((label) => label.id === labelId(body.name)));
      return answer(world.catalog);
    }
    // The dependencies of an issue are its sub-issues (an epic), and it blocks the issues that depend on it (its epic).
    if ((m = /^\/issues\/(\d+)\/dependencies$/.exec(path)))
      return world.issues[m[1]]
        ? answer((world.deps[m[1]] ?? []).map((n) => issueView(world.issues[n])))
        : answer({}, 404);
    if ((m = /^\/issues\/(\d+)\/blocks$/.exec(path)))
      return world.issues[m[1]]
        ? answer(
            Object.keys(world.deps)
              .filter((epic) => world.deps[epic].includes(Number(m[1])))
              .map((epic) => issueView(world.issues[epic])),
          )
        : answer({}, 404);
    // Action runs: a rerun starts the run again; it ends when the test says so (world.endReruns).
    if ((m = /^\/actions\/runs\/(\d+)\/rerun$/.exec(path)) && request.method === 'POST') {
      if (!world.runs[m[1]]) return answer({}, 404);
      world.runs[m[1]].status = 'running';
      return answer({}, 204);
    }
    if ((m = /^\/actions\/runs\/(\d+)$/.exec(path)))
      return world.runs[m[1]]
        ? answer({ id: Number(m[1]), status: world.runs[m[1]].status, head_sha: world.runs[m[1]].sha })
        : answer({}, 404);
    if (path === '/issues')
      return answer(
        Object.values(world.issues)
          .filter((issue) => issue.state === (u.searchParams.get('state') || 'open'))
          .map(issueView),
      );
    if (path === '/pulls') {
      const state = u.searchParams.get('state') || 'open';
      return answer(
        Object.values(world.pulls)
          .filter((pr) => state === 'all' || pr.state === state)
          .map(pullView),
      );
    }
    if ((m = /^\/pulls\/(\d+)$/.exec(path))) {
      const pr = world.pulls[m[1]];
      if (!pr) return answer({}, 404);
      if (request.method === 'PATCH') {
        if (body?.title) pr.title = body.title;
        if (body?.state) pr.state = body.state;
      }
      return answer(pullView(pr));
    }
    if ((m = /^\/pulls\/(\d+)\/files$/.exec(path)))
      return world.pulls[m[1]]
        ? answer(
            Number(u.searchParams.get('page') || 1) > 1
              ? []
              : world.pulls[m[1]].files.map((filename) => ({ filename, status: 'modified' })),
          )
        : answer({}, 404);
    if ((m = /^\/pulls\/(\d+)\/reviews$/.exec(path))) return answer(world.pulls[m[1]]?.reviews ?? []);
    // A merge moves the default branch to a merge commit, and Forgejo sends the push of it.
    if ((m = /^\/pulls\/(\d+)\/merge$/.exec(path)) && request.method === 'POST') {
      const pr = world.pulls[m[1]];
      if (!pr || pr.state !== 'open') return answer({}, 405);
      world.lastMerge = null;
      const sha = commit('b');
      Object.assign(pr, { state: 'closed', merged: true, merged_at: iso(clock()), merge_sha: sha });
      world.history.push({ at: clock(), pr: pr.number, what: 'merge', sha: pr.head, labels: [...pr.labels] });
      world.lastMerge = pr;
      const target = pr.baseRef ?? 'main';
      const before = world.branches[target];
      world.parents[sha] = [before];
      world.branches[target] = sha;
      world.outbox.push(world.mainPush(before, sha, pr));
      return answer({});
    }
    // Updating a branch rebases it on the default branch: a new head without a status.
    if ((m = /^\/pulls\/(\d+)\/update$/.exec(path)) && request.method === 'POST') {
      const pr = world.pulls[m[1]];
      if (!pr || pr.state !== 'open') return answer({}, 404);
      pr.head = commit('c');
      pr.base = world.branches.main;
      pr.updated_at = iso(clock());
      world.branches[pr.branch] = pr.head;
      return answer({});
    }
    if ((m = /^\/commits\/([0-9a-f]+)\/status$/.exec(path))) {
      const state = world.statuses[m[1]];
      return answer(
        state
          ? { state, total_count: 1, statuses: [{ context: 'ci', status: state }] }
          : { state: 'pending', total_count: 0, statuses: [] },
      );
    }
    if ((m = /^\/git\/commits\/([0-9a-f]+)$/.exec(path)))
      return world.commitTimes[m[1]]
        ? answer({
            sha: m[1],
            created: world.commitTimes[m[1]],
            parents: (world.parents[m[1]] ?? []).map((sha) => ({ sha })),
          })
        : answer({}, 404);
    if ((m = /^\/branches\/(.+)$/.exec(path))) {
      const name = decodeURIComponent(m[1]);
      return world.branches[name] ? answer({ name, commit: { id: world.branches[name] } }) : answer({}, 404);
    }
    // The repository has CI: a workflow in .forgejo/workflows, so a commit without a status is waiting for CI, not a commit of a repository without it.
    if (path === '/contents/.forgejo/workflows')
      return answer([{ type: 'file', name: 'ci.yaml', path: '.forgejo/workflows/ci.yaml' }]);
    if (path.startsWith('/contents/')) return answer({}, 404);
    if ((m = /^\/compare\/(.+)$/.exec(path)))
      return answer({ commits: [{ sha: world.branches.main }], files: [{ filename: 'README.md' }], total_commits: 1 });
    world.unknown.add(request.method + ' ' + path.replace(/\d+/g, 'N').replace(/[0-9a-f]{40}/g, 'SHA'));
    return answer({}, 404);
  };

  // The webhooks Forgejo sends, as [event, payload].
  const sender = { login: 'marcel' };
  const issuePayload = (issue) => ({ ...issueView(issue), labels: labelsOf(issue.labels) });
  world.labelHook = (number, by = sender) => [
    'issues',
    { action: 'label_updated', repository, sender: by, issue: issuePayload(world.issues[number]) },
  ];
  // Forgejo sends a label webhook for a label change made through the API too, with ForgeHands' user as the sender.
  world.labelled = (number) => {
    const by = { login: 'forgehands' };
    if (world.issues[number]) world.outbox.push(world.labelHook(number, by));
    else if (world.pulls[number])
      world.outbox.push(['pull_request', { ...world.pullLabelHook(world.pulls[number])[1], sender: by }]);
  };
  world.closeHook = (number) => [
    'issues',
    { action: 'closed', repository, sender, issue: issuePayload(world.issues[number]) },
  ];
  world.commentHook = (number, comment) => [
    'issue_comment',
    { action: 'created', repository, sender, issue: issuePayload(world.issues[number]), comment },
  ];
  world.pullLabelHook = (pr) => [
    'pull_request',
    { action: 'label_updated', repository, sender, number: pr.number, pull_request: pullView(pr) },
  ];
  world.ciHook = (pr, outcome) => [
    'action_run_' + outcome,
    {
      action: outcome,
      prior_status: 'running',
      repository,
      sender,
      run: {
        id: world.shas,
        workflow_id: 'ci.yaml',
        commit_sha: pr.head,
        event: 'pull_request',
        status: outcome,
        html_url: 'https://forge.example/' + REPO + '/actions/runs/' + world.shas,
        repository,
        trigger_user: { login: 'openhands' },
        event_payload: JSON.stringify({
          action: 'synchronized',
          number: pr.number,
          pull_request: {
            number: pr.number,
            state: pr.state,
            merged: pr.merged,
            title: pr.title,
            body: pr.issue ? 'Closes #' + pr.issue : 'Updates a dependency.',
            user: { login: pr.author ?? 'openhands' },
            head: { ref: pr.branch, sha: pr.head, repo: { full_name: REPO } },
          },
        }),
      },
    },
  ];
  // The CI run of a push to the default branch, which REVERT_ON_RED reacts to when it fails.
  world.mainCiHook = (sha, outcome, branch = 'main') => {
    world.shas += 1;
    world.runs[world.shas] = { status: outcome, sha };
    return [
      'action_run_' + outcome,
      {
        action: outcome,
        prior_status: 'running',
        repository,
        sender,
        run: {
          id: world.shas,
          workflow_id: 'ci.yaml',
          commit_sha: sha,
          event: 'push',
          status: outcome,
          html_url: 'https://forge.example/' + REPO + '/actions/runs/' + world.shas,
          repository,
          trigger_user: { login: 'marcel' },
          event_payload: JSON.stringify({ ref: 'refs/heads/' + branch, after: sha }),
        },
      },
    ];
  };
  world.mainPush = (before, after, pr) => [
    'push',
    {
      ref: 'refs/heads/' + (pr.baseRef ?? 'main'),
      before,
      after,
      repository,
      sender,
      commits: [
        {
          id: after,
          message:
            'Merge pull request #' + pr.number + ' from ' + pr.branch + (pr.issue ? '\n\nCloses #' + pr.issue : ''),
        },
      ],
      head_commit: { id: after },
    },
  ];
  return world;
}

// The webhook endpoint of the real app, signed as Forgejo signs it. Delivery ids are the world's: they stay unique across a restart of ForgeHands.
export function poster(world, url, secret) {
  return async ([event, payload]) => {
    world.deliveries = (world.deliveries ?? 0) + 1;
    const deliveries = world.deliveries;
    const raw = JSON.stringify(payload);
    const response = await fetch(url, {
      method: 'POST',
      body: raw,
      headers: {
        'content-type': 'application/json',
        'x-forgejo-event': event,
        'x-forgejo-delivery': 'd' + deliveries,
        'x-forgejo-signature': createHmac('sha256', secret).update(raw).digest('hex'),
      },
    });
    return { code: response.status, status: (await response.json().catch(() => ({}))).status };
  };
}

const b64 = (text) => Buffer.from(text).toString('base64');
const unb64 = (text) => Buffer.from(text, 'base64').toString('utf8');

export class FakeForge {
  progress: (forge: FakeForge, action: string) => void;
  constructor() {
    this.issues = new Map();
    this.pulls = new Map();
    this.branches = new Map();
    this.commits = new Map();
    this.statuses = new Map();
    // issue -> the numbers it depends on (Forgejo: the issue is blocked by them until they close).
    this.blockers = new Map();
    this.calls = [];
    this.number = 100;
    this.commitCount = 0;
    this.progress = () => {};
    this.commit(new Map([['README.md', 'hello']]));
    this.branches.set('main', this.lastCommit);
  }
  tick(name) {
    this.calls.push(name);
    this.progress(this, name);
  }
  commit(snapshot) {
    this.commitCount += 1;
    this.lastCommit = 'c' + this.commitCount;
    this.commits.set(this.lastCommit, snapshot);
    return this.lastCommit;
  }
  snapshotOf(ref) {
    const sha = this.branches.get(ref) ?? ref;
    const snapshot = this.commits.get(sha);
    if (!snapshot) throw new Error('GET ' + ref + ' -> HTTP 404');
    return snapshot;
  }
  // A commit on a new or existing branch made from `base` with some files changed.
  commitOn(branch, from, files) {
    const snapshot = new Map(this.snapshotOf(from));
    for (const [path, text] of Object.entries(files)) snapshot.set(path, text);
    this.branches.set(branch, this.commit(snapshot));
    return this.lastCommit;
  }
  openPull(head, title, issue) {
    const number = this.nextNumber();
    // pull_request is set as Forgejo sets it: its issue endpoint answers for pull requests too.
    const pr = {
      number,
      title,
      body: 'Closes #' + issue,
      state: 'open',
      merged: false,
      merged_at: null,
      merge_commit_sha: null,
      pull_request: {},
      head: { ref: head, sha: this.branches.get(head) },
      labels: [],
      comments: [],
      updated_at: new Date().toISOString(),
    };
    this.pulls.set(number, pr);
    return pr;
  }
  mergePull(number) {
    const pr = this.pulls.get(number);
    const tip = this.branches.get(pr.head.ref);
    this.branches.set('main', tip);
    Object.assign(pr, { state: 'closed', merged: true, merged_at: new Date().toISOString(), merge_commit_sha: tip });
  }
  nextNumber() {
    this.number += 1;
    return this.number;
  }
  // Forgejo refuses to close an issue that has an open dependency (HTTP 412); the dependency is listed by `dependencies`.
  addDependency(issue, on) {
    this.blockers.set(issue, [...(this.blockers.get(issue) ?? []), on]);
  }
  dependencies(_, number) {
    this.tick('dependencies');
    return (this.blockers.get(number) ?? []).map((on) => this.entry(on));
  }
  entry(number) {
    const entry = this.issues.get(number) ?? this.pulls.get(number);
    if (!entry) throw new Error('GET #' + number + ' -> HTTP 404');
    return entry;
  }

  getRepository() {
    this.tick('getRepository');
    return { default_branch: 'main' };
  }
  branchTip(_, branch) {
    this.tick('branchTip');
    return this.branches.get(branch) ?? null;
  }
  commitStatus(_, sha) {
    this.tick('commitStatus');
    return { state: this.statuses.get(sha) ?? 'success', total_count: 1 };
  }
  compare(_, base, head) {
    this.tick('compare');
    const from = this.snapshotOf(base);
    const to = this.snapshotOf(head);
    const paths = new Set([...from.keys(), ...to.keys()]);
    return { files: [...paths].filter((path) => from.get(path) !== to.get(path)).map((filename) => ({ filename })) };
  }
  createIssue(_, title, body) {
    this.tick('createIssue');
    const number = this.nextNumber();
    const issue = {
      number,
      title,
      body,
      state: 'open',
      labels: [],
      comments: [],
      html_url: null,
      created_at: new Date().toISOString(),
      closed_at: null,
    };
    this.issues.set(number, issue);
    return issue;
  }
  getIssue(_, number) {
    this.tick('getIssue');
    return this.entry(number);
  }
  closeIssue(_, number) {
    this.tick('closeIssue');
    const open = (this.blockers.get(number) ?? []).filter((on) => this.entry(on).state === 'open');
    if (open.length) throw new Error('PATCH /issues/' + number + ' -> HTTP 412');
    this.entry(number).state = 'closed';
  }
  reopenIssue(_, number) {
    this.tick('reopenIssue');
    this.entry(number).state = 'open';
  }
  listComments(_, number) {
    this.tick('listComments');
    return this.entry(number).comments.map((body) => ({ body, created_at: '' }));
  }
  addComment(_, number, body) {
    this.tick('addComment');
    this.entry(number).comments.push(body);
  }
  findOrCreateLabel(_, name) {
    this.tick('findOrCreateLabel');
    return { id: name, name };
  }
  addLabels(_, number, labels) {
    this.tick('addLabels');
    const entry = this.entry(number);
    for (const label of labels)
      if (!entry.labels.some((known) => known.name === label.name))
        entry.labels.push({ id: label.id, name: label.name });
  }
  getPull(_, number) {
    this.tick('getPull');
    const pr = this.pulls.get(number);
    if (!pr) throw new Error('GET #' + number + ' -> HTTP 404');
    return pr;
  }
  listIssues(_, { state, limit, page }) {
    return [...this.issues.values()]
      .filter((issue) => state === 'all' || issue.state === state)
      .slice((page - 1) * limit, page * limit);
  }

  listPulls(_, { state, limit, page = 1 }) {
    this.tick('listPulls');
    const all = [...this.pulls.values()]
      .filter((pr) => state === 'all' || pr.state === state)
      .sort((a, b) => b.number - a.number);
    return all.slice((page - 1) * limit, page * limit);
  }
  closePull(_, number) {
    this.tick('closePull');
    this.pulls.get(number).state = 'closed';
  }
  readFile(_, path, ref) {
    this.tick('readFile');
    const text = this.snapshotOf(ref).get(path);
    return text === undefined ? null : { sha: 'blob:' + text, content: b64(text) };
  }
  writeFile(_, path, { branch, content, sha }) {
    this.tick('writeFile');
    const snapshot = new Map(this.snapshotOf(branch));
    const current = snapshot.get(path);
    if (sha && (current === undefined || 'blob:' + current !== sha)) throw new Error('PUT ' + path + ' -> HTTP 409');
    if (!sha && current !== undefined) throw new Error('POST ' + path + ' -> HTTP 422');
    snapshot.set(path, unb64(content));
    this.branches.set(branch, this.commit(snapshot));
    return this.lastCommit;
  }
  deleteFile(_, path, { branch, sha }) {
    this.tick('deleteFile');
    const snapshot = new Map(this.snapshotOf(branch));
    if (!snapshot.has(path) || 'blob:' + snapshot.get(path) !== sha) throw new Error('DELETE ' + path + ' -> HTTP 409');
    snapshot.delete(path);
    this.branches.set(branch, this.commit(snapshot));
    return this.lastCommit;
  }
}
