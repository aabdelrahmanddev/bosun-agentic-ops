import { z } from 'zod';
import {
  EnvironmentSchema,
  McpToolNameSchema,
  PersonaSchema,
  TenantIdSchema,
  UserIdSchema,
  VersionedRefSchema,
  VersionNumberSchema,
} from './ids.ts';
import { IsoDateTimeSchema, JsonObjectSchema, Sha256HexSchema } from './primitives.ts';

/**
 * The IRI of an ontology element, as a compact IRI (`ont:ReweighFeeRule`) or an absolute one. Workflow
 * Specs name entities and rules by IRI; the element behind an IRI is fixed within an ontology version.
 */
export const OntologyIriSchema = z
  .string()
  .max(200)
  .regex(
    /^(?:[a-z][a-z0-9-]*:[A-Za-z][A-Za-z0-9_.-]*|https?:\/\/\S+)$/,
    'expected an IRI such as "ont:Shipment"',
  );
export type OntologyIri = z.infer<typeof OntologyIriSchema>;

/**
 * - `core`: from the vertical pack, reviewed by the pack's domain expert and locked for tenants.
 * - `extension`: drafted from the tenant's own sources and reviewed by the tenant.
 */
export const OntologyLayerSchema = z.enum(['core', 'extension']);
export type OntologyLayer = z.infer<typeof OntologyLayerSchema>;

/** Only `approved` elements enter an ontology version and a context pack. */
export const ReviewStateSchema = z.enum(['proposed', 'approved', 'rejected']);
export type ReviewState = z.infer<typeof ReviewStateSchema>;

/** Where an element came from, so that every rule an agent uses can be traced to a sentence. */
export const ProvenanceSchema = z.object({
  /** The source document or table: a title or object key, never its content. */
  document: z.string().min(1),
  /** The sentence the element was drafted from, quoted. */
  sentence: z.string().min(1),
});
export type Provenance = z.infer<typeof ProvenanceSchema>;

const elementBase = {
  iri: OntologyIriSchema,
  label: z.string().min(1).max(120),
  description: z.string().max(2000).optional(),
  layer: OntologyLayerSchema,
  provenance: ProvenanceSchema,
  review: z.object({
    state: ReviewStateSchema,
    /** Who decided, and when. Absent while `proposed`. */
    reviewedBy: UserIdSchema.optional(),
    reviewedAt: IsoDateTimeSchema.optional(),
    /** True when the reviewer changed the drafted text before approving. */
    edited: z.boolean().optional(),
  }),
};

/** A kind of thing the company deals with: `Shipment`, `Container`, `ReweighFee`. */
export const OntologyEntitySchema = z.object({ ...elementBase, kind: z.literal('entity') });

/** A link between two entities: `Container` belongs to `Shipment`. */
export const OntologyRelationshipSchema = z.object({
  ...elementBase,
  kind: z.literal('relationship'),
  from: OntologyIriSchema,
  to: OntologyIriSchema,
});

/** A business rule. A `rule` step evaluates it deterministically; an agent reads its statement. */
export const OntologyRuleSchema = z.object({
  ...elementBase,
  kind: z.literal('rule'),
  /** The rule in plain language, as the expert approved it. */
  statement: z.string().min(1).max(2000),
  /** The entities the rule is about. */
  appliesTo: z.array(OntologyIriSchema).min(1),
  /** Typed values the deterministic evaluation uses, for example `{ "tolerancePct": 5 }`. */
  parameters: JsonObjectSchema.optional(),
});

export const OntologyElementSchema = z.discriminatedUnion('kind', [
  OntologyEntitySchema,
  OntologyRelationshipSchema,
  OntologyRuleSchema,
]);
export type OntologyElement = z.infer<typeof OntologyElementSchema>;
export type OntologyRule = z.infer<typeof OntologyRuleSchema>;

/** An immutable, approved version of a tenant's ontology: the pack's core plus the tenant's extensions. */
export const OntologyVersionSchema = z.object({
  tenantId: TenantIdSchema,
  /** `hf-ontology@12`: what a Workflow Spec pins. */
  ref: VersionedRefSchema,
  version: VersionNumberSchema,
  /** Version of the pack's core ontology this version was built on. */
  coreVersion: VersionNumberSchema,
  /** Hash of the Turtle export stored in the registry. */
  turtleHash: Sha256HexSchema,
  approvedBy: UserIdSchema,
  approvedAt: IsoDateTimeSchema,
  /** When the version was uploaded to each environment's context graph. Prod only by promotion from test. */
  uploadedAt: z.object({ test: IsoDateTimeSchema.optional(), prod: IsoDateTimeSchema.optional() }),
  elementCount: z.int().nonnegative(),
});
export type OntologyVersion = z.infer<typeof OntologyVersionSchema>;

/**
 * The record of one context answer used in a run (§6.7). It lets a poisoned or stale element be traced to
 * the runs that used it, without storing the answer itself in the pooled registry.
 */
export const ContextRefSchema = z.object({
  /** The question or the graph query, as sent. */
  query: z.string().min(1),
  /** Hash of the answer payload, which stays in the tenant's bucket. */
  resultHash: Sha256HexSchema,
  ontologyVersion: VersionedRefSchema,
  /** The freshness of the sources the answer was built from. */
  asOf: IsoDateTimeSchema,
  /** The persona whose role signed the query. The data layer filtered the answer for it. */
  persona: PersonaSchema,
});
export type ContextRef = z.infer<typeof ContextRefSchema>;

/** A question to the tenant's context graph, from the context console or from an agent host. */
export const ContextQueryRequestSchema = z.object({
  environment: EnvironmentSchema,
  question: z.string().min(1).max(2000),
  /** Ask as this persona. Defaults to the persona mapped from the signed-in user. */
  persona: PersonaSchema.optional(),
});
export type ContextQueryRequest = z.infer<typeof ContextQueryRequestSchema>;

/** One source behind an answer. */
export const ContextCitationSchema = z.object({
  /** The ontology element, when the source is one. */
  iri: OntologyIriSchema.optional(),
  /** The document or table the statement came from. */
  source: z.string().min(1),
  /** A short quotation, already filtered for the persona. */
  excerpt: z.string().max(1000).optional(),
});
export type ContextCitation = z.infer<typeof ContextCitationSchema>;

export const ContextAnswerSchema = z.object({
  answer: z.string(),
  citations: z.array(ContextCitationSchema),
  ref: ContextRefSchema,
  /** Names of columns the data layer withheld from this persona. Shown so that the filtering is visible. */
  withheld: z.array(z.string()),
});
export type ContextAnswer = z.infer<typeof ContextAnswerSchema>;

/**
 * The part of an approved ontology version that one agent needs, built at compile time and placed in the
 * agent's system prompt (TD-09). It makes agent behaviour reproducible per version and removes a run-time
 * dependency for everything that changes slowly.
 */
export const ContextPackSchema = z.object({
  ontologyVersion: VersionedRefSchema,
  /** The approved elements the workflow references. */
  elements: z.array(OntologyElementSchema),
  glossary: z.array(z.object({ term: z.string().min(1), definition: z.string().min(1) })),
  /** Which entities each tool reads or changes, so the agent can connect a rule to a tool. */
  toolMappings: z.array(z.object({ tool: McpToolNameSchema, entities: z.array(OntologyIriSchema) })),
});
export type ContextPack = z.infer<typeof ContextPackSchema>;
