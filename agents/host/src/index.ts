/**
 * `@bosun/agent-host`: the generic agent host on AgentCore Runtime. The container runs `main.ts`; these
 * exports are for tests and for tooling that checks the invocation contract.
 */
export { type HostDeps, handleInvocation } from './handler.ts';
export {
  type AgentInvocationError,
  AgentInvocationErrorSchema,
  type HostInvocationResult,
  HostInvocationResultSchema,
} from './invocation.ts';
export { createHostServer, type HostServer } from './server.ts';
