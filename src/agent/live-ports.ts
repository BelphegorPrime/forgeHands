/**
 * A port object whose named fields read the owner's current value at call time, so a collaborator built before the owner's fields are set
 * still sees them. The other members come from `extras`, copied with their descriptors (a getter in them is not run here). The port's type
 * is the collaborator's own, taken from the constructor it is passed to.
 */
export function livePorts<H extends object, K extends keyof H>(
  owner: object,
  keys: readonly K[],
  extras: NoInfer<Omit<H, K>>,
): H {
  const port = {} as H;
  for (const key of keys) {
    Object.defineProperty(port, key, {
      enumerable: true,
      get: () => (owner as Record<K, H[K]>)[key],
    });
  }
  return Object.defineProperties(port, Object.getOwnPropertyDescriptors(extras));
}
