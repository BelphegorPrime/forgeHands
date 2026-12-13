import type { ForgeTraits } from '../../types/forge.ts';

export const gitlabTraits: ForgeTraits = {
  kind: 'gitlab',
  webSegment: (type) => (type === 'issue' ? '/-/issues/' : '/-/merge_requests/'),
  cloneUrl: (baseUrl, repository) => baseUrl.replace(/\/$/, '') + '/' + repository + '.git',
  tokenSecret: 'FORGEJO_TOKEN',
  linkFromNumber: false,
  scopeBaseline: false,
  scopeHandback: false,
  plannerCompletion: false,
};
