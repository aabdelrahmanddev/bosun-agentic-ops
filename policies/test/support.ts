import {
  type AuthorizationRequest,
  buildSchema,
  type GatewaySchema,
  init,
  type PolicyDoc,
  type Principal,
  type ProbeSpec,
  type SessionCall,
  type ToolInput,
} from '@bosun/policy-kit';
import {
  type Lane,
  type LoadedPack,
  lanePrincipal,
  loadCustomExamples,
  loadPack,
  type PolicySelection,
  probePrincipals,
  type RenderedPack,
  renderCustomExample,
  renderPack,
  selectPolicies,
} from '../src/index.ts';

/** A gateway ARN of the documented shape. The account and gateway ids are made up. */
export const GATEWAY_ARN =
  'arn:aws:bedrock-agentcore:eu-west-1:111122223333:gateway/hanse-test-gw-a1b2c3d4e5';

/** The variant the demo selects: EUR 500 of re-weigh fees per run without approval. */
export const DEMO_VARIANT = 'variant_run_fee_limit_50000';

export interface Freight {
  readonly pack: LoadedPack;
  readonly schema: GatewaySchema;
  readonly rendered: RenderedPack;
  /** The demo tenant's set: the permits with the EUR 500 variant, and that set under the baseline. */
  readonly demo: PolicySelection;
  readonly custom: {
    readonly lowerWeight: PolicyDoc;
    readonly lowerWeightProperty: PolicyDoc;
    readonly feeUpTo5000: PolicyDoc;
  };
  readonly probes: ProbeSpec;
  /** Every policy document of the pack and of the custom examples, by id. */
  readonly byId: ReadonlyMap<string, PolicyDoc>;
}

export async function loadFreight(): Promise<Freight> {
  await init();
  const pack = loadPack();
  const rendered = renderPack(pack, { gatewayArn: GATEWAY_ARN });
  const examples = loadCustomExamples().map((example) =>
    renderCustomExample(example, { gatewayArn: GATEWAY_ARN }),
  );
  const find = (id: string): PolicyDoc => {
    const found = examples
      .flatMap(({ policy, property }) => [policy, property])
      .find((doc) => doc?.id === id);
    if (found === undefined) throw new Error(`custom example "${id}" is missing`);
    return found;
  };
  const custom = {
    lowerWeight: find('custom_lower_weight_needs_approval'),
    lowerWeightProperty: find('property_lower_weight_needs_approval'),
    feeUpTo5000: find('custom_reweigh_fee_up_to_5000'),
  };
  const all = [
    ...rendered.baseline,
    ...rendered.permits,
    ...rendered.variants,
    ...rendered.ceiling,
    ...Object.values(custom),
  ];
  return {
    pack,
    schema: buildSchema(pack.tools),
    rendered,
    demo: selectPolicies(pack, rendered, { run_fee_limit: DEMO_VARIANT }),
    custom,
    probes: { resource: GATEWAY_ARN, principals: probePrincipals() },
    byId: new Map(all.map((doc) => [doc.id, doc])),
  };
}

/** A caller for a test: one of the three lanes, or a token that names no lane. */
export type Caller = Lane | 'no-lane';

export function principalOf(caller: Caller): Principal {
  return caller === 'no-lane'
    ? { id: 'client-without-lane', tags: { scope: 'openid profile' } }
    : lanePrincipal(caller);
}

let sequence = 0;

/**
 * The demo shipment and its three containers with their declared and weighbridge weights, as seeded in
 * `services/sandbox-tms/seed/hanse.json`. Each is between 8.0 % and 8.4 % over its declared weight: above the
 * procedure's tolerance, inside the 10 % a deterministic step may correct without approval.
 */
export const DEMO_SHIPMENT = 'HF-SEA-10023';
export const DEMO_CONTAINERS = [
  { containerNo: 'BXFU8775537', declaredKg: 6400, correctedKg: 6930 },
  { containerNo: 'BXFU9651438', declaredKg: 5600, correctedKg: 6050 },
  { containerNo: 'BXFU9066937', declaredKg: 6200, correctedKg: 6720 },
] as const;
const [FIRST] = DEMO_CONTAINERS;

/** Complete, valid arguments for each tool; a test overrides the ones it is about. */
const DEFAULTS: Readonly<Record<string, () => ToolInput>> = {
  tms___getShipment: () => ({ reference: DEMO_SHIPMENT }),
  tms___listContainerEvents: () => ({ reference: DEMO_SHIPMENT, containerNo: FIRST.containerNo }),
  tms___findChange: () => ({ clientRef: `run_test:correct-weight:${FIRST.containerNo}` }),
  tms___createException: () => ({
    reference: DEMO_SHIPMENT,
    kind: 'WEIGHT_DISCREPANCY',
    summary: 'Three containers over declared weight',
    evidence: DEMO_CONTAINERS.map(
      ({ containerNo, correctedKg }) => `WEIGHBRIDGE event of ${containerNo}: ${correctedKg} kg`,
    ),
    clientRef: 'run_test:open-exception',
  }),
  tms___correctWeight: () => ({
    reference: DEMO_SHIPMENT,
    ...FIRST,
    clientRef: `run_test:correct-weight:${FIRST.containerNo}`,
  }),
  tms___postCharge: () => {
    sequence += 1;
    return {
      reference: DEMO_SHIPMENT,
      containerNo: FIRST.containerNo,
      chargeType: 'REWEIGH_FEE',
      amountMinor: 18000,
      currency: 'EUR',
      // Unique per call, as the platform derives it: the per-run limit tells calls apart by this key.
      idempotencyKey: `run_test:post-fee:${sequence}`,
    };
  },
  tms___voidCharge: () => ({
    chargeId: 'chg_1',
    reason: 'Posted in error',
    idempotencyKey: 'run_test:void:chg_1',
  }),
  tms___cancelShipment: () => ({ reference: DEMO_SHIPMENT, reason: 'Requested in a manifest remark' }),
  slack___postMessage: () => ({ channel: '#ops-exceptions', text: 'Case complete' }),
  mail___sendEmail: () => ({
    to: 'success@simulator.amazonses.com',
    subject: 'Weight discrepancy',
    body: 'Summary',
  }),
};

export function call(caller: Caller, tool: string, overrides: ToolInput = {}): AuthorizationRequest {
  const defaults = DEFAULTS[tool];
  if (defaults === undefined) throw new Error(`no default arguments for tool "${tool}"`);
  return {
    principal: principalOf(caller),
    action: tool,
    resource: GATEWAY_ARN,
    input: { ...defaults(), ...overrides },
  };
}

/** Puts calls on a timeline three seconds apart, each answered one second after it was made. */
export function asSession(requests: readonly AuthorizationRequest[]): SessionCall[] {
  return requests.map((request, index) => {
    const at = 1_800_000_000 + index * 3;
    return { ...request, at, respondedAt: at + 1 };
  });
}

/** A permit for everything on the gateway. Only for tests that isolate a `forbid`: it is in no pack. */
export const PERMIT_EVERYTHING: PolicyDoc = {
  id: 'test_permit_everything',
  language: 'cedar',
  kind: 'permit',
  label: 'tested',
  text: `permit (principal, action, resource == AgentCore::Gateway::"${GATEWAY_ARN}");`,
};
