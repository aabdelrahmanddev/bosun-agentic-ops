import {
  ApprovalIdSchema,
  ConnectionIdSchema,
  MembershipSchema,
  OperatorRequestIdSchema,
  PolicyIdSchema,
  RunIdSchema,
  TenantSchema,
  UserIdSchema,
} from '@bosun/contracts';

/**
 * Fixture data for the preview (D-015): the demo's fictional company, Hanse Freight. Every record is built
 * through the contracts' schemas, so a fixture that drifts from the API's shape fails to load.
 *
 * Nothing here is a model, a platform or evidence of anything: it is test data for looking at screens.
 */

/** A syntactically valid ULID from a small number, so ids stay readable in the fixtures. */
const ulid = (n: number) => `01JF5${String(n).padStart(21, '0')}`;

export const runId = (n: number) => RunIdSchema.parse(`run_${ulid(n)}`);
export const approvalId = (n: number) => ApprovalIdSchema.parse(`apr_${ulid(n)}`);
export const policyId = (n: number) => PolicyIdSchema.parse(`pol_${ulid(n)}`);
export const connectionId = (n: number) => ConnectionIdSchema.parse(`con_${ulid(n)}`);
export const operatorRequestId = (n: number) => OperatorRequestIdSchema.parse(`opr_${ulid(n)}`);

const SHA256_K = Uint32Array.from([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98,
  0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
  0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8,
  0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819,
  0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
  0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
  0xc67178f2,
]);

const rotr = (value: number, bits: number) => (value >>> bits) | (value << (32 - bits));

/**
 * The SHA-256 of a seed, as 64 hex characters, computed synchronously so fixtures can be built without
 * awaiting. Two seeds share no visible prefix, so two versions never show the same short hash; the value can
 * be checked with any SHA-256 tool (`printf %s 'ontology-12' | shasum -a 256`).
 */
export function hash(seed: string): string {
  const bytes = new TextEncoder().encode(seed);
  const blocks = Math.ceil((bytes.length + 9) / 64);
  const padded = new Uint8Array(blocks * 64);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(padded.length - 8, Math.floor((bytes.length * 8) / 2 ** 32));
  view.setUint32(padded.length - 4, (bytes.length * 8) >>> 0);
  const state = Uint32Array.from([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);
  const words = new Uint32Array(64);
  for (let block = 0; block < blocks; block += 1) {
    for (let index = 0; index < 64; index += 1) {
      if (index < 16) {
        words[index] = view.getUint32(block * 64 + index * 4);
      } else {
        const w15 = words[index - 15] ?? 0;
        const w2 = words[index - 2] ?? 0;
        const s0 = rotr(w15, 7) ^ rotr(w15, 18) ^ (w15 >>> 3);
        const s1 = rotr(w2, 17) ^ rotr(w2, 19) ^ (w2 >>> 10);
        words[index] = ((words[index - 16] ?? 0) + s0 + (words[index - 7] ?? 0) + s1) >>> 0;
      }
    }
    let [a, b, c, d, e, f, g, h] = state as unknown as [
      number,
      number,
      number,
      number,
      number,
      number,
      number,
      number,
    ];
    for (let index = 0; index < 64; index += 1) {
      const t1 =
        (h +
          (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) +
          ((e & f) ^ (~e & g)) +
          (SHA256_K[index] ?? 0) +
          (words[index] ?? 0)) >>>
        0;
      const t2 = ((rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + t1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) >>> 0;
    }
    [a, b, c, d, e, f, g, h].forEach((value, index) => {
      state[index] = ((state[index] ?? 0) + value) >>> 0;
    });
  }
  return [...state].map((word) => word.toString(16).padStart(8, '0')).join('');
}

export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

export const iso = (ms: number) => new Date(ms).toISOString();

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;

/**
 * When each seeded record happened, as a time before the preview starts. Every screen takes its dates from this
 * one ordering, so nothing is used before it exists: the workspace; its connections; hf-ontology@11 (approved,
 * then uploaded to the test graph and to prod); both policy engines enforcing; manifest-discrepancy@1 (created,
 * then signed when promoted to prod); the €500 selection; hf-ontology@12; manifest-discrepancy@2 (created, then
 * signed when promoted to test); the runs of @2, each followed by its approval and operator requests; and last
 * the suggestions drawn from those runs.
 */
export const AGO = {
  /** The workspace, with its pack and the pack's baseline policies. */
  workspace: 6 * DAY,
  /** The connections, the TMS first; each of the others a few minutes later (see `connections`). */
  connected: 6 * DAY - HOUR,
  /** hf-ontology@11 approved; it reaches the test graph an hour later and prod five hours later. */
  ontology11: 5 * DAY,
  /** Sam sets both policy engines to enforce. */
  enforcing: 4 * DAY + 12 * HOUR,
  /** manifest-discrepancy@1 created against hf-ontology@11, compiled under the €1,000 limit. */
  version1: 4 * DAY,
  /** Sam selects the €500 limit: after @1 was compiled, before @2 (D-033). */
  selection: 3 * DAY + 12 * HOUR,
  /** The Baltic Timber terms reviewed, two hours before hf-ontology@12 is approved from them. */
  reviewed: 3 * DAY + 2 * HOUR,
  ontology12: 3 * DAY,
  /** manifest-discrepancy@2 created against hf-ontology@12, compiled under the €500 limit. */
  version2: 2 * DAY,
  /** The seeded runs of @2 on test: the abandoned one, yesterday's completed one, the one still parked. */
  abandonedRun: 2 * DAY - 3 * HOUR,
  completedRun: 26 * HOUR,
  parkedRun: 3 * HOUR,
  /** The suggestions the Learn stage drew from those runs. */
  suggestions: HOUR,
} as const;

/** A version is promoted, and its bundle signed, this long after it was created: @1 to prod, @2 to test. */
export const PROMOTED_AFTER = { version1: 3 * HOUR, version2: HOUR } as const;

/** People, as the identity provider names them: an opaque subject id. The API returns ids, not names. */
export const USERS = {
  carla: UserIdSchema.parse('7c9e6679-7425-40de-944b-e07fc1f90ae7'),
  ben: UserIdSchema.parse('3f2b1c9a-5d44-4e0b-9c1e-2a6f0b7d8e15'),
  sam: UserIdSchema.parse('a1d0c6e8-3f0b-4d0c-8c49-b6c1b1c1d2e3'),
};

/** What `resolveUsers` answers for the ids above. */
export const DISPLAY_NAMES: Readonly<Record<string, string>> = {
  [USERS.carla]: 'Carla Jensen',
  [USERS.ben]: 'Ben Larsen',
  [USERS.sam]: 'Sam Whitaker',
};

export const SHIPMENT = 'HF-SEA-10023';
export const CONTAINERS = ['BXFU8775537', 'BXFU9651438', 'BXFU9066937'] as const;

/** One container of a manifest: its number and the weights on paper and on the weighbridge. */
export interface Weighing {
  containerNo: string;
  declaredKg: number;
  measuredKg: number;
}

/**
 * The manifest one scripted run works on. Every run has its own shipment and containers (so idempotency keys,
 * approvals and evidence differ from run to run) and its own amount of reading for the models.
 */
export interface Cargo {
  shipment: string;
  /** Three containers, each over its declared weight by more than the 5 % tolerance: three fees. */
  weighings: readonly [Weighing, Weighing, Weighing];
  /** Tokens, and so model cost, relative to the demo manifest: a longer manifest makes the models read more. */
  modelLoad: number;
}

const weighing = (containerNo: string, declaredKg: number, measuredKg: number): Weighing => ({
  containerNo,
  declaredKg,
  measuredKg,
});

/** The demo's manifest: what the trigger's sample sends, and what a run started in the preview works on. */
export const DEMO_CARGO: Cargo = {
  shipment: SHIPMENT,
  weighings: [
    weighing(CONTAINERS[0], 6400, 7020),
    weighing(CONTAINERS[1], 5600, 6110),
    weighing(CONTAINERS[2], 6200, 6730),
  ],
  modelLoad: 1,
};

/** The manifests of the runs the preview starts with, one shipment each. */
export const SEEDED_CARGO = {
  completed: {
    shipment: 'HF-SEA-10017',
    weighings: [
      weighing('MSKU4417209', 7100, 7810),
      weighing('MSKU5530919', 6900, 7420),
      weighing('TCLU8812040', 5300, 5790),
    ],
    modelLoad: 1.14,
  },
  abandoned: {
    shipment: 'HF-SEA-10009',
    weighings: [
      weighing('CAIU7310458', 4800, 5260),
      weighing('CAIU2208762', 5100, 5490),
      weighing('TGHU6649123', 6000, 6470),
    ],
    modelLoad: 0.78,
  },
  parked: {
    shipment: 'HF-SEA-10021',
    weighings: [
      weighing('SEGU3304177', 6650, 7240),
      weighing('SEGU9921561', 5900, 6400),
      weighing('BXFU5170882', 6300, 6880),
    ],
    modelLoad: 0.93,
  },
} as const satisfies Record<string, Cargo>;

export const containersOf = (cargo: Cargo) =>
  cargo.weighings.map((entry) => entry.containerNo) as [string, string, string];

export const FEE_MINOR = 18_000;
export const RUN_LIMIT_MINOR = 50_000;

/**
 * The model behind each role in the fixtures, as a compiled bundle and a run event would name it. Drafting
 * calls (workflow, custom policy, ontology increment, improvements) answer with the `agent` role's model.
 */
export const MODELS = {
  extract: 'us.anthropic.claude-haiku-5-5',
  agent: 'us.anthropic.claude-sonnet-5-5',
} as const;

export const TMS_CONNECTION = connectionId(1);

export function tenant(now: number) {
  return TenantSchema.parse({
    tenantId: 'hanse',
    name: 'Hanse Freight',
    status: 'active',
    pack: { name: 'freight-forwarding', version: 1 },
    createdAt: iso(now - AGO.workspace),
  });
}

/** The signed-in person of the preview: Carla, operations lead, who may approve up to €1,000. */
export const membership = MembershipSchema.parse({
  tenantId: 'hanse',
  userId: USERS.carla,
  email: 'carla@hanse-freight.example',
  displayName: 'Carla Jensen',
  roles: ['expert', 'operator', 'ops-approver'],
  attributes: { approvalLimitMinor: 100_000 },
  persona: 'ops-lead',
});
