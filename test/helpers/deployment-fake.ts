// @ts-nocheck -- fakes implement only the forge calls the deployment proposal and its watch use.
const infra = 'team/infra';
export const b64 = (text) => Buffer.from(text).toString('base64');
export const text = (content) => Buffer.from(content, 'base64').toString('utf8');

// A fake deployment repository: commits hold whole file maps, branches name commits, pull requests are rows the forge lists.
export function infraForge(
  base,
  { loseBranchAnswer = false, loseCreatePullAnswer = false, branches = {}, pulls = [] } = {},
) {
  const commits = new Map();
  let counter = 0;
  const commit = (parents, files) => {
    const sha = (++counter).toString(16).padStart(40, '0');
    commits.set(sha, { parents, files: new Map(files) });
    return sha;
  };
  const baseSha = commit([], [[base.path, b64(base.content)]]);
  const state = {
    branches: new Map([['master', baseSha]]),
    commits,
    pulls: pulls.map((pull) => ({ ...pull })),
    writes: [],
    merged: [],
    comments: [],
  };
  for (const [name, content] of Object.entries(branches)) {
    state.branches.set(name, commit([baseSha], [[base.path, b64(content)]]));
  }
  const forge = {
    getRepository: async (repo) => (repo === infra ? { full_name: infra, default_branch: 'master' } : null),
    branchTip: async (repo, branch) => (repo === infra ? (state.branches.get(branch) ?? null) : null),
    readFile: async (repo, path, ref) => {
      const files = commits.get(ref)?.files;
      const content = files?.get(path);
      return content === undefined ? null : { sha: 'blob-' + ref.slice(-6), content };
    },
    commitParents: async (repo, sha) => commits.get(sha).parents,
    compare: async (repo, from, to) => {
      const before = commits.get(from).files;
      const after = commits.get(to).files;
      const files = [...new Set([...before.keys(), ...after.keys()])]
        .filter((path) => before.get(path) !== after.get(path))
        .map((filename) => ({ filename }));
      return { total_commits: commits.get(to).parents.includes(from) ? 1 : 2, files };
    },
    writeFile: async (repo, path, change) => {
      state.writes.push(['writeFile', path, change.branch, change.newBranch ?? null]);
      if (state.branches.has(change.newBranch)) throw new Error('branch exists');
      const tip = state.branches.get(change.branch);
      const files = new Map(commits.get(tip).files);
      files.set(path, change.content);
      state.branches.set(change.newBranch, commit([tip], files));
      if (loseBranchAnswer) throw new Error('connection reset after the write');
      return state.branches.get(change.newBranch);
    },
    pullsByHead: async (repo, head) =>
      state.pulls
        .filter((pull) => pull.head.ref === head)
        .map((pull) => ({ ...pull, head: { ...pull.head, sha: state.branches.get(head) ?? pull.head.sha } })),
    createPull: async (repo, input) => {
      state.writes.push(['createPull', input.head, input.base]);
      state.pulls.push({
        number: 40 + state.pulls.length,
        state: 'open',
        title: input.title,
        body: input.body,
        head: { ref: input.head },
        base: { ref: input.base },
      });
      if (loseCreatePullAnswer) throw new Error('connection reset after the create');
    },
  };
  forge.addComment = async (repo, number, body) => {
    state.writes.push(['addComment', number]);
    state.comments.push([repo, number, body]);
  };
  return { forge, state, baseSha };
}
