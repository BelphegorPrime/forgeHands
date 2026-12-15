// Compatibility entry for standalone callers. The implementation receives its dependencies.

export { StandaloneJobStore as JobStore } from '../runtime/services.ts';
export * from './job-store.ts';
