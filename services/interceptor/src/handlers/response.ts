import { type LambdaClock, runIntercepted } from '../invoke.ts';
import type { InterceptorDeps } from '../ports.ts';
import { interceptResponse, responseFailure } from '../response.ts';
import { createInterceptorDeps, loadInterceptorEnv } from '../runtime.ts';
import type { InterceptorOutput } from '../wire.ts';

// Built on the first invocation and kept while the execution environment is warm.
let deps: InterceptorDeps | undefined;

/** The gateway's RESPONSE interceptor. */
export async function handler(event: unknown, context?: LambdaClock): Promise<InterceptorOutput> {
  return runIntercepted(
    event,
    context,
    () => {
      deps ??= createInterceptorDeps(loadInterceptorEnv(), 'response');
      return deps;
    },
    interceptResponse,
    responseFailure,
  );
}
