/**
 * The informational label a planner sets when it suggests a release. It is never a route, and no release decision reads it: the
 * release flow only looks at the release and hotfix ticket labels of a merged pull request.
 */
export const RELEASE_SUGGESTED_LABEL = 'release-suggested';

/**
 * The labels a planner may never set on its ticket: the release and hotfix ticket labels (the names when the release flow is off)
 * and every route that is a release route. Only a human starts a release, so a planner that sets one of these is refused.
 */
export function plannerRefusedLabels(
  tickets: { releaseLabel: string; hotfixLabel: string } | null,
  routes: Map<string, { kind?: string }>,
): Set<string> {
  const refused = new Set([tickets?.releaseLabel ?? 'release', tickets?.hotfixLabel ?? 'hotfix']);
  for (const [label, route] of routes) if (route.kind === 'release') refused.add(label);
  return refused;
}
