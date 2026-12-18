import type { ForgeTraits } from '../../types/forge.ts';

// GitHub's links: /issues/<n> for an issue, /pull/<n> for a pull request. The clone address is the repository's .git on the web host.
export const githubTraits: ForgeTraits = {
  kind: 'github',
  webSegment: (type) => (type === 'issue' ? '/issues/' : '/pull/'),
  cloneUrl: (baseUrl, repository) => baseUrl.replace(/\/$/, '') + '/' + repository + '.git',
  tokenSecret: 'GITHUB_TOKEN',
  scopeBaseline: false,
  scopeHandback: false,
  plannerCompletion: false,
};
