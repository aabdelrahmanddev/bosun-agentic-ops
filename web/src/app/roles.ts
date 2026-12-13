import { PLATFORM_ROLES } from '@bosun/contracts';
import { useRoute } from '../api/hooks.ts';

/** The roles that see and answer operator requests, as the control plane checks them. */
export const OPERATOR_ROLES: readonly string[] = [PLATFORM_ROLES.owner, PLATFORM_ROLES.operator];

/**
 * Whether the signed-in person handles operator requests: an owner or an operator. `undefined` until their
 * membership is known. The control plane refuses everyone else, so the app does not ask for them either.
 */
export function useHandlesOperatorRequests(): boolean | undefined {
  const me = useRoute('me', {});
  return me.data?.membership.roles.some((role) => OPERATOR_ROLES.includes(role));
}
