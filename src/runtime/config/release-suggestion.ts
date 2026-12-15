import { RELEASE_SUGGESTED_LABEL } from '../../release/suggestion.ts';

// RELEASE_SUGGESTION=1 lets the planner suggest a release in its comment and with the release-suggested label. Off by default. The label
// must not be a route, or setting it would start a run.
export function parseReleaseSuggestion(env: NodeJS.ProcessEnv, routes: Map<string, unknown>): boolean {
  const value = env.RELEASE_SUGGESTION || '0';
  if (value !== '0' && value !== '1') throw new Error('RELEASE_SUGGESTION must be 1 or 0');
  if (value === '1' && [...routes.keys()].some((label) => label.toLowerCase() === RELEASE_SUGGESTED_LABEL))
    throw new Error(
      'RELEASE_SUGGESTION needs the label ' + RELEASE_SUGGESTED_LABEL + ' to be absent from LABEL_ROUTES',
    );
  return value === '1';
}
