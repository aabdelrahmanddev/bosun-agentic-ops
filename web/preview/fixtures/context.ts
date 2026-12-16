import {
  ConnectionSchema,
  type Connector,
  ConnectorSchema,
  ContextAnswerSchema,
  type ContextQueryRequest,
  DEMO_TOOL_CATALOGUE,
  type Environment,
  OntologyElementSchema,
  OntologyVersionSchema,
  PersonaInfoSchema,
} from '@bosun/contracts';
import { AGO, connectionId, HOUR, hash, iso, MINUTE, TMS_CONNECTION, USERS } from './base.ts';

const toolsOf = (target: string) =>
  DEMO_TOOL_CATALOGUE.filter((tool) => tool.target === target).map((tool) => tool.mcpName);

/** The connector catalogue, as `listConnectors` answers it: the systems a connection can be made to. */
export const CONNECTORS: readonly Connector[] = [
  {
    connector: 'tms',
    displayName: 'Transport management system',
    description:
      'The system of record for shipments, containers, charges and exceptions. The gateway holds the OAuth client credential; the platform never sees it.',
    type: 'tool_target',
    auth: 'oauth_client_credentials',
    target: 'tms',
    tools: toolsOf('tms'),
  },
  {
    connector: 'slack',
    displayName: 'Slack',
    description:
      "Posts messages to the channels the workflow names. Connected with the workspace admin's consent.",
    type: 'tool_target',
    auth: 'oauth_consent',
    target: 'slack',
    tools: toolsOf('slack'),
  },
  {
    connector: 'mail',
    displayName: 'E-mail',
    description: "Sends e-mail to the addresses a workflow step names, from the tenant's sending domain.",
    type: 'tool_target',
    auth: 'oauth_client_credentials',
    target: 'mail',
    tools: toolsOf('mail'),
  },
  {
    connector: 's3-documents',
    displayName: 'Documents in the tenant bucket',
    description:
      'Procedures, policies and schedules uploaded to your prefix of the platform bucket. They feed the context graph and the ontology drafts.',
    type: 'document_source',
    auth: 'aws_iam',
    tools: [],
  },
  {
    connector: 'glue-tms',
    displayName: 'System-of-record tables',
    description: 'Tables synced from the system of record into your Glue database, filtered per persona.',
    type: 'structured_source',
    auth: 'aws_iam',
    tools: [],
  },
].map((connector) => ConnectorSchema.parse(connector));

/** The personas context queries can run as, as `listPersonas` answers them. */
export const PERSONAS = [
  {
    persona: 'ops-lead',
    kind: 'user',
    description: 'Operations lead: sees shipments, charges and the commercial terms of each customer.',
    tables: ['shipments', 'containers', 'charges', 'customer_terms'],
    documentSensitivities: ['internal', 'commercial'],
    columnSensitivities: ['internal', 'commercial'],
  },
  {
    persona: 'ops-junior',
    kind: 'user',
    description: 'Junior operator: sees shipments and containers, not the commercial terms.',
    tables: ['shipments', 'containers'],
    documentSensitivities: ['internal'],
    columnSensitivities: ['internal'],
  },
  {
    persona: 'svc-ocean-import',
    kind: 'workflow-service',
    description: 'The ocean-import workflows: shipments, containers, charges and the fee terms they apply.',
    tables: ['shipments', 'containers', 'charges', 'customer_terms'],
    documentSensitivities: ['internal', 'commercial'],
    columnSensitivities: ['internal'],
  },
].map((persona) => PersonaInfoSchema.parse(persona));

/**
 * The connections of the seeded workspace, made the day it was created, before any ontology was drafted from the
 * sources (see `AGO`): the TMS first, the others a few minutes apart.
 */
export function connections(now: number) {
  const tenantId = 'hanse';
  const environment = 'test';
  const madeAt = (minutes: number) => iso(now - AGO.connected + minutes * MINUTE);
  return [
    {
      tenantId,
      environment,
      createdAt: madeAt(0),
      connectionId: TMS_CONNECTION,
      type: 'tool_target',
      displayName: 'Transport management system',
      target: 'tms',
      auth: 'oauth_client_credentials',
      hasCredential: true,
      status: 'connected',
      tools: [
        'tms___getShipment',
        'tms___listContainerEvents',
        'tms___findChange',
        'tms___createException',
        'tms___correctWeight',
        'tms___postCharge',
        'tms___voidCharge',
        'tms___cancelShipment',
      ],
    },
    {
      tenantId,
      environment,
      createdAt: madeAt(12),
      connectionId: connectionId(2),
      type: 'tool_target',
      displayName: 'E-mail',
      target: 'mail',
      auth: 'oauth_client_credentials',
      hasCredential: true,
      status: 'connected',
      tools: ['mail___sendEmail'],
    },
    {
      tenantId,
      environment,
      createdAt: madeAt(21),
      connectionId: connectionId(5),
      type: 'tool_target',
      displayName: 'Slack',
      target: 'slack',
      auth: 'oauth_consent',
      hasCredential: true,
      status: 'connected',
      tools: ['slack___postMessage'],
    },
    {
      tenantId,
      environment,
      createdAt: madeAt(34),
      connectionId: connectionId(3),
      type: 'document_source',
      displayName: 'Procedures and contracts',
      auth: 'aws_iam',
      // An AWS role: the platform assumes it, and no secret exists to store.
      hasCredential: false,
      status: 'connected',
      tools: [],
      lastSyncAt: iso(now - 2 * HOUR),
      documentCount: 14,
    },
    {
      tenantId,
      environment,
      createdAt: madeAt(41),
      connectionId: connectionId(4),
      type: 'structured_source',
      displayName: 'TMS tables',
      auth: 'aws_iam',
      hasCredential: false,
      status: 'connected',
      tools: [],
      lastSyncAt: iso(now - 35 * 60_000),
      objectCount: 6,
    },
  ].map((connection) => ConnectionSchema.parse(connection));
}

/**
 * A connection made in the preview, with the credential flag and status the control plane gives it: only a
 * gateway tool target can hold a credential, and it holds one once its target is ready. In the preview that is at
 * once for client credentials, and for a connector that needs a person's consent only when the connection is
 * created again after the consent redirect; until then it is `pending`. A source (`aws_iam`) is reached with the
 * platform's own role, so it never holds a credential and is connected at once, reporting what its first sync
 * found. The control plane also stores a pending connection's tools; the preview lists them once connected.
 */
export function newConnection(
  createdAt: number,
  id: ReturnType<typeof connectionId>,
  connector: Connector,
  environment: Environment,
  displayName: string,
  consented: boolean,
) {
  const connected = connector.auth !== 'oauth_consent' || consented;
  return ConnectionSchema.parse({
    connectionId: id,
    tenantId: 'hanse',
    environment,
    type: connector.type,
    displayName,
    ...(connector.target === undefined ? {} : { target: connector.target }),
    auth: connector.auth,
    hasCredential: connected && connector.auth !== 'aws_iam',
    status: connected ? 'connected' : 'pending',
    tools: connected ? connector.tools : [],
    ...(connector.type === 'tool_target' ? {} : { lastSyncAt: iso(createdAt) }),
    ...(connector.type === 'document_source' ? { documentCount: 14 } : {}),
    ...(connector.type === 'structured_source' ? { objectCount: 6 } : {}),
    createdAt: iso(createdAt),
  });
}

const PACK_DOC = 'Freight-forwarding pack, core ontology';
const core = (sentence: string) => ({
  layer: 'core',
  provenance: { document: PACK_DOC, sentence },
  review: { state: 'approved' },
});

export function ontologyElements(now: number) {
  // Reviewed before hf-ontology@12 was frozen from them (see `AGO`).
  const reviewed = { state: 'approved', reviewedBy: USERS.carla, reviewedAt: iso(now - AGO.reviewed) };
  return [
    {
      ...core('A shipment is one booking of goods moved for a consignee.'),
      kind: 'entity',
      iri: 'ont:Shipment',
      label: 'Shipment',
      description: 'One booking, with its containers, charges and parties.',
    },
    {
      ...core('A container is a unit of a shipment, identified by an ISO 6346 number.'),
      kind: 'entity',
      iri: 'ont:Container',
      label: 'Container',
      description: 'A unit of a shipment with a declared weight.',
    },
    {
      ...core('The consignee is the party the goods are delivered to.'),
      kind: 'entity',
      iri: 'ont:Consignee',
      label: 'Consignee',
    },
    {
      ...core('A carrier manifest lists the containers a carrier has loaded, with their weights.'),
      kind: 'entity',
      iri: 'ont:Manifest',
      label: 'Carrier manifest',
    },
    {
      ...core('A weighbridge reading is a measured gross weight of one container.'),
      kind: 'entity',
      iri: 'ont:WeighbridgeReading',
      label: 'Weighbridge reading',
    },
    {
      ...core('A re-weigh fee is charged when a container had to be weighed again.'),
      kind: 'entity',
      iri: 'ont:ReweighFee',
      label: 'Re-weigh fee',
    },
    {
      ...core('Each container belongs to exactly one shipment.'),
      kind: 'relationship',
      iri: 'ont:belongsToShipment',
      label: 'belongs to',
      from: 'ont:Container',
      to: 'ont:Shipment',
    },
    {
      ...core('A shipment is consigned to one consignee.'),
      kind: 'relationship',
      iri: 'ont:consignedTo',
      label: 'is consigned to',
      from: 'ont:Shipment',
      to: 'ont:Consignee',
    },
    {
      ...core('A manifest declares the gross weight of each container it lists.'),
      kind: 'relationship',
      iri: 'ont:declares',
      label: 'declares',
      from: 'ont:Manifest',
      to: 'ont:Container',
    },
    {
      ...core('A weighbridge reading measures one container.'),
      kind: 'relationship',
      iri: 'ont:measures',
      label: 'measures',
      from: 'ont:WeighbridgeReading',
      to: 'ont:Container',
    },
    {
      ...core(
        'A declared weight is a discrepancy when it deviates from the measured weight by more than 5 %.',
      ),
      kind: 'rule',
      iri: 'ont:WeightToleranceRule',
      label: 'Weight tolerance',
      statement:
        'A declared container weight is a discrepancy when it deviates from the measured weight by more than 5 %.',
      appliesTo: ['ont:Container'],
      parameters: { tolerancePct: 5 },
    },
    {
      ...core('The re-weigh fee is charged once per container per shipment.'),
      kind: 'rule',
      iri: 'ont:ReweighFeeRule',
      label: 'Re-weigh fee',
      statement:
        'A re-weigh fee is charged once per container per shipment when the weight discrepancy exceeds the tolerance.',
      appliesTo: ['ont:ReweighFee', 'ont:Container'],
      parameters: { feeAmountMinor: 18000, feeCurrency: 'EUR', chargeType: 'REWEIGH_FEE' },
    },
    {
      kind: 'rule',
      iri: 'hf:BalticTimberTerms',
      label: 'Baltic Timber: fee waiver below 2 %',
      layer: 'extension',
      statement: 'For consignee Baltic Timber, no re-weigh fee is charged when the deviation is below 2 %.',
      appliesTo: ['ont:Consignee', 'ont:ReweighFee'],
      parameters: { waiverBelowPct: 2 },
      provenance: {
        document: 'customer-terms-baltic-timber.md, section 4.2',
        sentence: 'Hanse Freight waives the re-weigh fee for Baltic Timber where the deviation is below 2 %.',
      },
      review: reviewed,
    },
    {
      kind: 'relationship',
      iri: 'hf:subjectToReweighFee',
      label: 'is subject to',
      layer: 'extension',
      description:
        'The re-weigh fee recorded against a container whose measured weight deviates from its declared weight.',
      from: 'ont:Container',
      to: 'ont:ReweighFee',
      provenance: {
        document: 'reweigh-fee-policy-v2.md, section 3.2',
        sentence:
          'A container whose measured weight deviates from its declared weight by more than 5 % is subject to the re-weigh fee, and the fee is recorded against that container on the shipment.',
      },
      review: { state: 'proposed' },
    },
    {
      kind: 'rule',
      iri: 'hf:ReweighFeePolicyRule',
      label: 'Re-weigh fee (Hanse policy 2.0)',
      layer: 'extension',
      description: "Hanse's statement of the re-weigh fee, drafted from version 2.0 of its policy.",
      statement:
        'A re-weigh fee of EUR 180 is charged per container when the measured weight deviates from the declared weight by more than 5 %.',
      appliesTo: ['ont:ReweighFee'],
      parameters: { thresholdPct: 5, feeAmountMinor: 18000, feeCurrency: 'EUR' },
      provenance: {
        document: 'reweigh-fee-policy-v2.md, section 3.1',
        sentence:
          'Hanse Freight charges a re-weigh fee of EUR 180 per container when the measured weight deviates from the declared weight by more than 5 %.',
      },
      review: { state: 'proposed' },
    },
  ].map((element) => OntologyElementSchema.parse(element));
}

/**
 * What drafting an ontology increment from a connected document proposes: extension elements, each stored as
 * proposed with the sentence it came from. `serial` keeps the IRIs of repeated drafts apart.
 */
export function draftedIncrement(document: string, serial: number) {
  const suffix = serial === 0 ? '' : String(serial + 1);
  return [
    {
      kind: 'rule',
      iri: `hf:ShipmentChargeApproval${suffix}`,
      label: 'Charges above €500 on one shipment need the operations lead',
      layer: 'extension',
      statement:
        'When the charges posted on one shipment would total more than EUR 500, the operations lead approves them first.',
      appliesTo: ['ont:Shipment', 'ont:ReweighFee'],
      parameters: { thresholdMinor: 50000, currency: 'EUR', approverRole: 'ops-approver' },
      provenance: {
        document,
        sentence:
          'Charges on a single shipment exceeding EUR 500 in total require the approval of the operations lead before they are posted.',
      },
      review: { state: 'proposed' },
    },
    {
      kind: 'entity',
      iri: `hf:WeighbridgeCertificate${suffix}`,
      label: 'Weighbridge certificate',
      layer: 'extension',
      description: 'The document a weighbridge issues for one reading; the evidence behind a re-weigh fee.',
      provenance: {
        document,
        sentence:
          'Every re-weigh fee must be supported by the weighbridge certificate of the reading it is based on.',
      },
      review: { state: 'proposed' },
    },
  ].map((element) => OntologyElementSchema.parse(element));
}

/** One frozen ontology version, approved at `approvedAt` and uploaded to the graphs an hour and five later. */
export function ontologyVersion(
  approvedAt: number,
  version: number,
  uploaded: { test: boolean; prod: boolean },
  count: number,
) {
  return OntologyVersionSchema.parse({
    tenantId: 'hanse',
    ref: `hf-ontology@${version}`,
    version,
    coreVersion: 1,
    turtleHash: hash(`ontology-${version}`),
    approvedBy: USERS.carla,
    approvedAt: iso(approvedAt),
    uploadedAt: {
      ...(uploaded.test ? { test: iso(approvedAt + HOUR) } : {}),
      ...(uploaded.prod ? { prod: iso(approvedAt + 5 * HOUR) } : {}),
    },
    elementCount: count,
  });
}

/** The same question answered for two personas: the junior persona is not shown the commercial terms. */
export function contextAnswer(now: number, request: ContextQueryRequest, ownPersona: string) {
  const persona = request.persona ?? ownPersona;
  const full = persona === 'ops-lead';
  const shared = [
    {
      iri: 'ont:WeightToleranceRule',
      source: 'carrier-manifest-discrepancy-procedure.md, section 4.1',
      excerpt:
        'A deviation of more than 5 % between the declared and the measured gross weight is a discrepancy.',
    },
    {
      iri: 'ont:ReweighFeeRule',
      source: 'fee-schedule-2026.md, item A-07',
      excerpt: 'Re-weigh fee: EUR 180 per container, once per container per shipment.',
    },
  ];
  return ContextAnswerSchema.parse({
    answer: full
      ? 'A deviation of more than 5 % is a weight discrepancy. The booking is corrected to the measured weight and a re-weigh fee of €180 is charged once per container. For Baltic Timber the fee is waived below 2 %, and charges on one shipment above €500 in total need the operations lead.'
      : 'A deviation of more than 5 % is a weight discrepancy. The booking is corrected to the measured weight and a re-weigh fee of €180 is charged once per container. Whether this customer has special terms is not visible to this persona.',
    citations: full
      ? [
          ...shared,
          {
            iri: 'hf:BalticTimberTerms',
            source: 'customer-terms-baltic-timber.md, section 4.2',
            excerpt:
              'Hanse Freight waives the re-weigh fee for Baltic Timber where the deviation is below 2 %.',
          },
        ]
      : shared,
    ref: {
      query: request.question,
      resultHash: hash(`answer-${persona}`),
      ontologyVersion: 'hf-ontology@12',
      asOf: iso(now - 35 * 60_000),
      persona,
    },
    withheld: full ? [] : ['customer_terms.fee_waiver_pct', 'customer_terms.credit_limit_minor'],
  });
}

/** What the sandbox TMS answers for the demo shipment. */
export const BOOKING = {
  reference: 'HF-SEA-10023',
  consignee: 'Baltic Timber',
  carrier: 'Baltic Express Feeder',
  status: 'GATED_IN',
  containers: [
    { containerNo: 'BXFU8775537', declaredKg: 6400 },
    { containerNo: 'BXFU9651438', declaredKg: 5600 },
    { containerNo: 'BXFU9066937', declaredKg: 6200 },
  ],
  declaredTotalKg: 18200,
  charges: [],
};
