/**
 * The executor's entry point is `handlers/step.ts`. What is exported here is for wiring and tests: the task
 * dispatcher, the AWS wiring, and the ports the adapters implement.
 */
export { runTask, type TaskResult } from './dispatch.ts';
export type * from './ports.ts';
export { createExecutorDeps } from './runtime.ts';
