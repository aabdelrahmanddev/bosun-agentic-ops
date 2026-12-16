import {
  type AuthorizationRequest,
  buildSchema,
  type GatewaySchema,
  type PolicyDoc,
  type PolicyLanguage,
  type Principal,
  type SessionCall,
  type ToolInput,
} from '../src/index.ts';

/**
 * A small gateway of its own, so that the kit's tests do not depend on any pack: one read and one payment
 * tool with an integer amount, an enumeration, an optional argument and an idempotency key.
 */
export const GATEWAY = 'arn:aws:bedrock-agentcore:eu-west-1:111122223333:gateway/kit-test-gw';

export const TOOLS = [
  {
    name: 'ledger___read',
    description: 'Read an account.',
    inputSchema: { type: 'object', properties: { account: { type: 'string' } }, required: ['account'] },
  },
  {
    name: 'ledger___pay',
    description: 'Pay from an account, in integer minor units.',
    inputSchema: {
      type: 'object',
      properties: {
        account: { type: 'string' },
        amountMinor: { type: 'integer' },
        currency: { type: 'string', enum: ['EUR', 'USD'] },
        idempotencyKey: { type: 'string' },
        memo: { type: 'string' },
      },
      required: ['account', 'amountMinor', 'currency', 'idempotencyKey'],
    },
  },
];

export function schema(): GatewaySchema {
  return buildSchema(TOOLS);
}

export const STEP: Principal = { id: 'step-client', tags: { scope: 'lane.step', client_id: 'step-client' } };
export const AGENT: Principal = { id: 'agent-client', tags: { scope: 'lane.agent' } };
export const NO_SCOPE: Principal = { id: 'other-client', tags: {} };

const RESOURCE = `AgentCore::Gateway::"${GATEWAY}"`;
const PAY = 'AgentCore::Action::"ledger___pay"';
const READ = 'AgentCore::Action::"ledger___read"';
const IS_STEP = 'principal.hasTag("scope") && principal.getTag("scope") like "*lane.step*"';

export function doc(id: string, text: string, language: PolicyLanguage = 'cedar'): PolicyDoc {
  return { id, language, text, kind: language === 'cedar' ? 'permit' : 'variant', label: 'tested' };
}

export const policies = {
  permitRead: doc('permit_read', `permit (principal, action == ${READ}, resource == ${RESOURCE});`),
  permitPayStep: doc(
    'permit_pay_step',
    `permit (principal is AgentCore::OAuthUser, action == ${PAY}, resource == ${RESOURCE})
     when { ${IS_STEP} && context.input.amountMinor > 0 && context.input.amountMinor <= 25000 };`,
  ),
  permitPayAnyone: doc('permit_pay_anyone', `permit (principal, action == ${PAY}, resource == ${RESOURCE});`),
  forbidUsd: doc(
    'forbid_usd',
    `forbid (principal, action == ${PAY}, resource == ${RESOURCE}) when { context.input.currency == "USD" };`,
  ),
  /** Errors for every amount: the product does not fit a 64-bit integer. */
  forbidOverflowing: doc(
    'forbid_overflowing',
    `forbid (principal, action == ${PAY}, resource == ${RESOURCE})
     when { context.input.amountMinor * 9223372036854775807 > 5 };`,
  ),
  /** The count form of the AWS temporal example: at most two pay requests per session, this one included. */
  forbidThirdPay: doc(
    'forbid_third_pay',
    `forbid (principal, action == ${PAY}, resource == ${RESOURCE})
     when temporal {
       exists (n: Long).
         (count for (t: Timepoint).
           where (formerly within 1h (${PAY}::request{ eventResource: resource } && tp(t)))) == n
         && n > 2
     };`,
    'dogwood',
  ),
  /** The sum form: completed payments of the session plus this one may not exceed 50000. */
  forbidSumOver50000: doc(
    'forbid_sum_over_50000',
    `forbid (principal is AgentCore::OAuthUser, action == ${PAY}, resource == ${RESOURCE})
     when { ${IS_STEP} }
     when temporal {
       exists (total: Long).
         (sum amount for (amount: Long), (key: String), (t: Timepoint).
           where (
             formerly within 24h (
               ${PAY}::request{ eventResource: resource, input.amountMinor: amount, input.idempotencyKey: key }
               && tp(t)
             )
             && !(!tp(t) && !(formerly within 24h ${PAY}::response{ eventResource: resource, input.idempotencyKey: key }))
           )) == total
         && total > 50000
     };`,
    'dogwood',
  ),
  /** A temporal permit: paying is allowed only after the account was read in the last hour. */
  permitPayAfterRead: doc(
    'permit_pay_after_read',
    `permit (principal, action == ${PAY}, resource == ${RESOURCE})
     when temporal { formerly within 1h ${READ}::response{ eventResource: resource } };`,
    'dogwood',
  ),
};

let keys = 0;

export function payInput(amountMinor: number, overrides: ToolInput = {}): ToolInput {
  keys += 1;
  return { account: 'acc-1', amountMinor, currency: 'EUR', idempotencyKey: `key-${keys}`, ...overrides };
}

export function pay(
  principal: Principal,
  amountMinor: number,
  overrides: ToolInput = {},
): AuthorizationRequest {
  return { principal, action: 'ledger___pay', resource: GATEWAY, input: payInput(amountMinor, overrides) };
}

export function read(principal: Principal): AuthorizationRequest {
  return { principal, action: 'ledger___read', resource: GATEWAY, input: { account: 'acc-1' } };
}

/** Puts requests on a timeline, three seconds apart; each is answered one second after it was made. */
export function session(
  requests: readonly AuthorizationRequest[],
  answered: (index: number) => boolean = () => true,
): SessionCall[] {
  return requests.map((request, index) => {
    const at = 1_000 + index * 3;
    return answered(index) ? { ...request, at, respondedAt: at + 1 } : { ...request, at };
  });
}
