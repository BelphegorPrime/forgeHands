// Compatibility entry point for tools and tests; runtime code composes the services directly.
export { loadConfig, REMOVED } from './runtime/config/load.ts';
export { cleanupDirOf, operatorLabelOf } from './runtime/config/operations.ts';
export { parseReleaseRepos } from './runtime/config/release.ts';
