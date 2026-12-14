// Compatibility entry for standalone callers. The implementation receives its dependencies.
export * from './job-store.ts';
export { StandaloneJobStore as JobStore } from '../runtime/services.ts';
