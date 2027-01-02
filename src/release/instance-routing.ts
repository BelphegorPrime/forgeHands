/** The forge a release of one repository is written through, or the fixed reason no forge may write it. */
export type ReleaseRoute<F> = { ok: true; instance: string; forge: F } | { ok: false; reason: string };

/**
 * Picks the forge instance that hosts a repository for the release path. One configured instance is the whole setup, so it is used as
 * it is. With several, only an explicit binding routes a repository; a missing, ambiguous or unknown binding is refused and never falls
 * back to another instance (in particular not to `default`). An instance whose client cannot release has a null forge and is refused too.
 */
export function releaseRouteOf<F>(
  repository: string,
  forges: ReadonlyMap<string, F | null>,
  bindings: ReadonlyMap<string, string | null>,
): ReleaseRoute<F> {
  if (forges.size === 0) return { ok: false, reason: 'no_forge_instance' };
  if (forges.size === 1) {
    const [[name, forge]] = [...forges];
    return forge ? { ok: true, instance: name, forge } : { ok: false, reason: 'instance_cannot_release' };
  }
  // Bindings are keyed by canonical lowercase owner/repo, as the trusted config file writes them.
  const binding = bindings.get(repository.toLowerCase());
  if (binding === undefined) return { ok: false, reason: 'repository_instance_missing' };
  if (binding === null) return { ok: false, reason: 'repository_instance_ambiguous' };
  if (!forges.has(binding)) return { ok: false, reason: 'repository_instance_unknown' };
  const forge = forges.get(binding) ?? null;
  return forge ? { ok: true, instance: binding, forge } : { ok: false, reason: 'instance_cannot_release' };
}
