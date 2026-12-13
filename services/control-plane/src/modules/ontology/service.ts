import {
  type ContextPack,
  ContextPackSchema,
  contextDocumentPrefix,
  type Environment,
  JsonSchemaSchema,
  type OntologyElement,
  OntologyElementSchema,
  type OntologyLayer,
  type OntologyVersion,
  OntologyVersionSchema,
  PlatformError,
  type ReviewState,
  type TenantId,
  versionedRef,
} from '@bosun/contracts';
import { sha256Hex, utf8Text } from '@bosun/core';
import { z } from 'zod';
import { intColumn, isoColumn, isoColumnOrNull, type Sql, stripNulls, textArray } from '../../db/db.ts';
import type { Deps } from '../../deps.ts';
import type { AuthContext } from '../../http/auth.ts';
import { recordAudit } from '../../lib/audit.ts';
import { generateFor, parseModelOutput } from '../../lib/model-usage.ts';
import { conflict, invalid, notFound } from '../common.ts';
import { elementsToTurtle } from './elements.ts';

const ElementRow = z.object({ element: OntologyElementSchema, tool_fields: textArray });

const VersionRow = z.object({
  tenant_id: z.string(),
  version: intColumn,
  ref: z.string(),
  core_version: intColumn,
  turtle_hash: z.string(),
  element_count: intColumn,
  approved_by: z.string(),
  approved_at: isoColumn,
  uploaded_test_at: isoColumnOrNull,
  uploaded_prod_at: isoColumnOrNull,
});
type VersionRow = z.infer<typeof VersionRow>;

const VERSION_COLUMNS =
  'tenant_id, version, ref, core_version, turtle_hash, element_count, approved_by, approved_at, uploaded_test_at, uploaded_prod_at';

function toVersion(row: VersionRow): OntologyVersion {
  return OntologyVersionSchema.parse({
    tenantId: row.tenant_id,
    ref: row.ref,
    version: row.version,
    coreVersion: row.core_version,
    turtleHash: row.turtle_hash,
    approvedBy: row.approved_by,
    approvedAt: row.approved_at,
    uploadedAt: stripNulls({ test: row.uploaded_test_at, prod: row.uploaded_prod_at }),
    elementCount: row.element_count,
  });
}

/** A frozen element of an ontology version, with the tool fields the compiler maps it to. */
const FrozenElementSchema = z.object({ element: OntologyElementSchema, toolFields: z.array(z.string()) });

/**
 * The context pack of an ontology version, as the compiler and the validator read it: the version's approved
 * elements, a glossary from their labels and descriptions, and which tools carry which entities.
 */
export async function contextPackOf(sql: Sql, ref: string): Promise<ContextPack | undefined> {
  const row = await sql.maybe(
    z.object({ elements: z.array(FrozenElementSchema) }),
    'SELECT elements FROM ontology_versions WHERE ref = $1',
    [ref],
  );
  if (row === undefined) return undefined;
  const byTool = new Map<string, Set<string>>();
  for (const { element, toolFields } of row.elements) {
    for (const field of toolFields) {
      const tool = field.split('.')[0];
      if (tool === undefined || element.kind !== 'entity') continue;
      const entities = byTool.get(tool) ?? new Set<string>();
      entities.add(element.iri);
      byTool.set(tool, entities);
    }
  }
  return ContextPackSchema.parse({
    ontologyVersion: ref,
    elements: row.elements.map(({ element }) => element),
    glossary: row.elements.flatMap(({ element }) =>
      element.kind === 'entity' && element.description !== undefined
        ? [{ term: element.label, definition: element.description }]
        : [],
    ),
    toolMappings: [...byTool.entries()]
      .sort(([left], [right]) => (left < right ? -1 : 1))
      .map(([tool, entities]) => ({ tool, entities: [...entities].sort() })),
  });
}

/** The ontology version most recently uploaded to an environment's graph, else the latest version. */
export async function currentOntologyRef(sql: Sql, environment: Environment): Promise<string | undefined> {
  const column = environment === 'test' ? 'uploaded_test_at' : 'uploaded_prod_at';
  const row = await sql.maybe(
    z.object({ ref: z.string() }),
    `SELECT ref FROM ontology_versions ORDER BY (${column} IS NOT NULL) DESC, version DESC LIMIT 1`,
  );
  return row?.ref;
}

// --- Drafting increments from a document -------------------------------------------------------------------

const DraftedElementSchema = z.object({
  kind: z.enum(['entity', 'relationship', 'rule']),
  localName: z.string().regex(/^[A-Z][A-Za-z0-9]{1,60}$/),
  label: z.string().min(1).max(120),
  description: z.string().min(1).max(2000),
  from: z.string().optional(),
  to: z.string().optional(),
  statement: z.string().max(2000).optional(),
  appliesTo: z.array(z.string()).optional(),
  parameters: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
  section: z.string().min(1).max(40),
  sentence: z.string().min(1).max(2000),
});
const DraftOutputSchema = z.object({ elements: z.array(z.unknown()).max(20) });

const DRAFT_OUTPUT_SCHEMA = JsonSchemaSchema.parse({
  type: 'object',
  additionalProperties: false,
  required: ['elements'],
  properties: {
    elements: {
      type: 'array',
      maxItems: 20,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['kind', 'localName', 'label', 'description', 'section', 'sentence'],
        properties: {
          kind: { enum: ['entity', 'relationship', 'rule'] },
          localName: {
            type: 'string',
            description: 'UpperCamelCase name without prefix, e.g. ReweighFeeRuleV2.',
          },
          label: { type: 'string' },
          description: { type: 'string' },
          from: {
            type: 'string',
            description: 'Relationships: IRI of the source class, from the list given.',
          },
          to: { type: 'string', description: 'Relationships: IRI of the target class, from the list given.' },
          statement: { type: 'string', description: 'Rules: the rule in one or two plain sentences.' },
          appliesTo: { type: 'array', items: { type: 'string' }, description: 'Rules: IRIs of the classes.' },
          parameters: {
            type: 'object',
            description: 'Rules: the numbers and codes the rule fixes, amounts in minor units.',
            additionalProperties: { type: ['string', 'number', 'boolean'] },
          },
          section: {
            type: 'string',
            description: 'The section number of the document the element comes from.',
          },
          sentence: { type: 'string', description: 'The sentence of the document, copied exactly.' },
        },
      },
    },
  },
});

const DRAFT_SYSTEM = [
  'You extend the ontology of a company from one of its documents.',
  "The ontology has a core layer that the vertical pack owns and that you must not change, and the company's",
  'extension layer. Propose only elements the document states and the ontology does not already have.',
  'Every proposal names the section it comes from and copies one sentence of the document exactly, as evidence.',
  'Relationships and rules may refer only to the IRIs listed. Amounts are integers in minor units.',
  'Report the elements with the tool given; propose nothing when the document adds nothing.',
].join(' ');

function normalise(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

export class OntologyService {
  readonly #deps: Deps;

  constructor(deps: Deps) {
    this.#deps = deps;
  }

  async list(
    auth: AuthContext,
    filter: { layer?: OntologyLayer; state?: ReviewState },
  ): Promise<OntologyElement[]> {
    const rows = await this.#deps.db.tenant(auth.tenant.tenantId, (sql) =>
      sql.many(
        ElementRow,
        `SELECT element, tool_fields FROM ontology_elements
          WHERE ($1::text IS NULL OR layer = $1) AND ($2::text IS NULL OR review_state = $2)
          ORDER BY CASE layer WHEN 'core' THEN 0 ELSE 1 END, iri`,
        [filter.layer ?? null, filter.state ?? null],
      ),
    );
    return rows.map((row) => row.element);
  }

  /** Approves or rejects an extension element, with the reviewer's edits. Core elements are locked. */
  async review(
    auth: AuthContext,
    request: {
      iri: string;
      verdict: 'approve' | 'reject';
      edit?:
        | { label?: string | undefined; description?: string | undefined; statement?: string | undefined }
        | undefined;
    },
  ): Promise<OntologyElement> {
    const tenantId = auth.tenant.tenantId;
    return this.#deps.db.tenant(tenantId, async (sql) => {
      const row = await sql.maybe(
        ElementRow,
        'SELECT element, tool_fields FROM ontology_elements WHERE iri = $1 FOR UPDATE',
        [request.iri],
      );
      if (row === undefined) throw notFound('The ontology element');
      const current = row.element;
      if (current.layer === 'core') {
        throw new PlatformError('forbidden', 'Core elements belong to the pack and are locked.');
      }
      if (current.review.state === 'rejected') throw conflict('A rejected element cannot be reviewed again.');
      const edit = request.edit ?? {};
      if (edit.statement !== undefined && current.kind !== 'rule')
        throw invalid('Only a rule has a statement.');
      const edited = Object.values(edit).some((value) => value !== undefined);
      const now = this.#deps.clock.now().toISOString();
      const next = OntologyElementSchema.parse({
        ...current,
        ...(edit.label === undefined ? {} : { label: edit.label }),
        ...(edit.description === undefined ? {} : { description: edit.description }),
        ...(edit.statement === undefined ? {} : { statement: edit.statement }),
        review: {
          state: request.verdict === 'approve' ? 'approved' : 'rejected',
          reviewedBy: auth.userId,
          reviewedAt: now,
          ...(edited || current.review.edited === true ? { edited: true } : {}),
        },
      });
      await sql.exec(
        'UPDATE ontology_elements SET element = $2, review_state = $3, updated_at = now() WHERE iri = $1',
        [request.iri, JSON.stringify(next), next.review.state],
      );
      await recordAudit(sql, {
        tenantId,
        actor: auth.userId,
        action: `ontology.element.${request.verdict}`,
        subject: request.iri,
        details: { edited },
        at: this.#deps.clock.now(),
      });
      return next;
    });
  }

  async versions(auth: AuthContext): Promise<OntologyVersion[]> {
    const rows = await this.#deps.db.tenant(auth.tenant.tenantId, (sql) =>
      sql.many(VersionRow, `SELECT ${VERSION_COLUMNS} FROM ontology_versions ORDER BY version DESC`),
    );
    return rows.map(toVersion);
  }

  /**
   * Freezes the approved elements into the next version and uploads it to the test environment's graph. The
   * prod graph is touched only by `promote`. Publishing the same approved set twice gives no new version; it
   * retries the upload of the latest one if that had failed.
   */
  async publish(auth: AuthContext, signal: AbortSignal): Promise<OntologyVersion> {
    const tenantId = auth.tenant.tenantId;
    const now = this.#deps.clock.now();
    const prepared = await this.#deps.db.tenant(tenantId, async (sql) => {
      const tenant = await sql.one(
        z.object({ ontology_name: z.string(), pack_version: intColumn }),
        'SELECT ontology_name, pack_version FROM tenants WHERE tenant_id = $1',
        [tenantId],
      );
      const rows = await sql.many(
        ElementRow,
        `SELECT element, tool_fields FROM ontology_elements WHERE review_state = 'approved' ORDER BY iri`,
      );
      if (rows.length === 0) throw conflict('There is no approved element to publish.');
      const latest = await sql.maybe(
        VersionRow,
        `SELECT ${VERSION_COLUMNS} FROM ontology_versions ORDER BY version DESC LIMIT 1`,
      );
      const version = (latest?.version ?? 0) + 1;
      const ref = versionedRef(tenant.ontology_name, version);
      const turtle = elementsToTurtle(
        tenantId,
        ref,
        rows.map((row) => row.element),
      );
      // The hash ignores the header line, which names the version, so that an unchanged set is recognised.
      const contentHash = sha256Hex(
        turtle
          .split('\n')
          .filter((line) => !line.startsWith('# '))
          .join('\n'),
      );
      if (latest !== undefined) {
        const previous = await sql.one(
          z.object({ turtle: z.string() }),
          'SELECT turtle FROM ontology_versions WHERE version = $1',
          [latest.version],
        );
        const previousHash = sha256Hex(
          previous.turtle
            .split('\n')
            .filter((line) => !line.startsWith('# '))
            .join('\n'),
        );
        if (previousHash === contentHash) {
          if (latest.uploaded_test_at !== null) throw conflict('Nothing changed since the latest version.');
          return { row: latest, turtle: previous.turtle, created: false };
        }
      }
      const row = await sql.one(
        VersionRow,
        `INSERT INTO ontology_versions (tenant_id, version, ref, core_version, turtle_hash, turtle, elements, element_count,
                                        approved_by, approved_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING ${VERSION_COLUMNS}`,
        [
          tenantId,
          version,
          ref,
          tenant.pack_version,
          sha256Hex(turtle),
          turtle,
          JSON.stringify(
            rows.map((element) => ({ element: element.element, toolFields: element.tool_fields })),
          ),
          rows.length,
          auth.userId,
          now.toISOString(),
        ],
      );
      await recordAudit(sql, {
        tenantId,
        actor: auth.userId,
        action: 'ontology.published',
        subject: ref,
        at: now,
      });
      return { row, turtle, created: true };
    });
    return this.#upload(tenantId, prepared.row, prepared.turtle, 'test', signal);
  }

  /** Uploads a version that the test graph already has to the prod graph. */
  async promote(auth: AuthContext, version: number, signal: AbortSignal): Promise<OntologyVersion> {
    const tenantId = auth.tenant.tenantId;
    const found = await this.#deps.db.tenant(tenantId, async (sql) => {
      const row = await sql.maybe(
        VersionRow,
        `SELECT ${VERSION_COLUMNS} FROM ontology_versions WHERE version = $1`,
        [version],
      );
      if (row === undefined) return undefined;
      const { turtle } = await sql.one(
        z.object({ turtle: z.string() }),
        'SELECT turtle FROM ontology_versions WHERE version = $1',
        [version],
      );
      return { row, turtle };
    });
    if (found === undefined) throw notFound('The ontology version');
    if (found.row.uploaded_test_at === null)
      throw conflict('A version reaches prod only after it was uploaded to test.');
    const promoted = await this.#upload(tenantId, found.row, found.turtle, 'prod', signal);
    await this.#deps.db.tenant(tenantId, (sql) =>
      recordAudit(sql, {
        tenantId,
        actor: auth.userId,
        action: 'ontology.promoted',
        subject: found.row.ref,
        at: this.#deps.clock.now(),
      }),
    );
    return promoted;
  }

  async #upload(
    tenantId: TenantId,
    row: VersionRow,
    turtle: string,
    environment: Environment,
    signal: AbortSignal,
  ): Promise<OntologyVersion> {
    const [name] = row.ref.split('@');
    await this.#deps.ports.context.publishOntology({
      tenantId,
      environment,
      name: name ?? row.ref,
      version: row.version,
      turtle,
      signal,
    });
    const column = environment === 'test' ? 'uploaded_test_at' : 'uploaded_prod_at';
    const updated = await this.#deps.db.tenant(tenantId, (sql) =>
      sql.one(
        VersionRow,
        `UPDATE ontology_versions SET ${column} = $2 WHERE version = $1 RETURNING ${VERSION_COLUMNS}`,
        [row.version, this.#deps.clock.now().toISOString()],
      ),
    );
    return toVersion(updated);
  }

  /**
   * Drafts an increment of the tenant's extension layer from one document, with a model call. Each proposal
   * keeps the section and the sentence it came from; a proposal whose sentence is not in the document is
   * dropped, as is one that names an element the ontology already has. Proposals wait for a person's review.
   */
  async draftIncrement(
    auth: AuthContext,
    request: { environment: Environment; document: string },
    signal: AbortSignal,
  ): Promise<{ elements: OntologyElement[]; modelId: string }> {
    const tenantId = auth.tenant.tenantId;
    const context = await this.#deps.db.tenant(tenantId, async (sql) => {
      const document = await sql.maybe(
        z.object({ document_id: z.string(), path: z.string(), title: z.string(), placement: z.string() }),
        'SELECT document_id, path, title, placement FROM context_documents WHERE document_id = $1 OR path = $1',
        [request.document],
      );
      const elements = await sql.many(
        ElementRow,
        `SELECT element, tool_fields FROM ontology_elements WHERE review_state <> 'rejected'`,
      );
      return { document, elements: elements.map((row) => row.element) };
    });
    const prefix = contextDocumentPrefix(tenantId, request.environment);
    if (context.document?.placement === 'withheld') {
      throw new PlatformError(
        'forbidden',
        'This document is above the base sensitivity and is not connected.',
      );
    }
    const key = context.document === undefined ? request.document : `${prefix}${context.document.path}`;
    if (!key.startsWith(prefix))
      throw invalid("The document must be one of the environment's context documents.");
    const object = await this.#deps.ports.objects.getObject({ tenantId, key, signal });
    if (object === undefined) throw notFound('The document');
    const text = utf8Text(object.body).slice(0, 60_000);
    const documentName = context.document?.document_id ?? key.slice(prefix.length);
    const known = new Set(context.elements.map((element) => element.iri));
    const extensionPrefix =
      context.elements.find((element) => element.layer === 'extension')?.iri.split(':')[0] ?? tenantId;
    const classes = context.elements
      .filter((element) => element.kind === 'entity')
      .map((element) => `${element.iri} (${element.label})`);
    const response = await generateFor(
      this.#deps.db,
      this.#deps.ports.model,
      tenantId,
      () => this.#deps.clock.now(),
      {
        role: 'agent',
        purpose: 'draft-ontology-increment',
        system: DRAFT_SYSTEM,
        prompt: [
          `Classes of the ontology:\n${classes.join('\n')}`,
          `Elements that already exist (do not propose them again):\n${[...known].join(', ')}`,
          `Document "${documentName}":\n${text}`,
        ].join('\n\n'),
        output: {
          name: 'propose_elements',
          description: 'The ontology elements the document adds, each with its evidence.',
          schema: DRAFT_OUTPUT_SCHEMA,
        },
        maxTokens: 4000,
        signal,
      },
    );
    const output = parseModelOutput(DraftOutputSchema, response);
    const haystack = normalise(text);
    const now = this.#deps.clock.now().toISOString();
    const proposals: { element: OntologyElement }[] = [];
    for (const candidate of output.elements) {
      const drafted = DraftedElementSchema.safeParse(candidate);
      if (!drafted.success) continue;
      const draft = drafted.data;
      const iri = `${extensionPrefix}:${draft.localName}`;
      if (known.has(iri) || !haystack.includes(normalise(draft.sentence))) continue;
      const parsed = OntologyElementSchema.safeParse({
        iri,
        label: draft.label,
        description: draft.description,
        layer: 'extension',
        provenance: { document: `${documentName} §${draft.section}`, sentence: normalise(draft.sentence) },
        review: { state: 'proposed' },
        kind: draft.kind,
        ...(draft.kind === 'relationship' ? { from: draft.from, to: draft.to } : {}),
        ...(draft.kind === 'rule'
          ? {
              statement: draft.statement ?? draft.description,
              appliesTo: draft.appliesTo,
              parameters: draft.parameters,
            }
          : {}),
      });
      if (!parsed.success) continue;
      const element = parsed.data;
      // References must resolve: a relationship or rule may name only elements the ontology has.
      const references =
        element.kind === 'relationship'
          ? [element.from, element.to]
          : element.kind === 'rule'
            ? element.appliesTo
            : [];
      if (references.some((reference) => !known.has(reference))) continue;
      known.add(iri);
      proposals.push({ element });
    }
    await this.#deps.db.tenant(tenantId, async (sql) => {
      for (const { element } of proposals) {
        await sql.exec(
          `INSERT INTO ontology_elements (tenant_id, iri, layer, kind, element, review_state)
           VALUES ($1, $2, 'extension', $3, $4, 'proposed') ON CONFLICT (tenant_id, iri) DO NOTHING`,
          [tenantId, element.iri, element.kind, JSON.stringify(element)],
        );
      }
      await recordAudit(sql, {
        tenantId,
        actor: auth.userId,
        action: 'ontology.drafted',
        subject: documentName,
        details: { proposals: proposals.length, modelId: response.modelId, at: now },
        at: this.#deps.clock.now(),
      });
    });
    return { elements: proposals.map(({ element }) => element), modelId: response.modelId };
  }
}
