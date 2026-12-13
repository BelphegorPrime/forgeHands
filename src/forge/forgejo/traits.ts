import type { ForgeTraits } from '../../types/forge.ts';

export const forgejoTraits: ForgeTraits = {
  kind: 'forgejo',
  webSegment: (type) => (type === 'issue' ? '/issues/' : '/pulls/'),
  cloneUrl: (baseUrl, repository) => baseUrl.replace(/\/$/, '') + '/' + repository + '.git',
  tokenSecret: 'FORGEJO_TOKEN',
  linkFromNumber: true,
  scopeBaseline: true,
  scopeHandback: true,
  plannerCompletion: true,
};
