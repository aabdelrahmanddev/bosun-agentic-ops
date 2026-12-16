import {
  type CompileIssue,
  CompileIssueSchema,
  type ContextPack,
  type Environment,
  type EvaluationResult,
  EvaluationResultSchema,
  JsonSchemaSchema,
  JsonValueSchema,
  type ManifestSignature,
  ManifestSignatureSchema,
  type ReleaseBundle,
  ReleaseBundleSchema,
  type ToolDescriptor,
  versionedRef,
  type Webhook,
  WebhookSchema,
  type Workflow,
  type WorkflowDraft,
  WorkflowDraftSchema,
  type WorkflowSpec,
  WorkflowSpecSchema,
  type WorkflowVersion,
} from '@bosun/contracts';
import {
  compileWorkflow,
  durableLimitsFromVariants,
  hashJson,
  utf8Bytes,
  validateWorkflow,
} from '@bosun/core';
import { z } from 'zod';
import { isoColumn, type Sql } from '../../db/db.ts';
import type { Deps } from '../../deps.ts';
import type { AuthContext } from '../../http/auth.ts';
import { recordAudit } from '../../lib/audit.ts';
import { newId, newSecret } from '../../lib/ids.ts';
import { generateFor, parseModelOutput } from '../../lib/model-usage.ts';
import { conflict, invalid, notFound } from '../common.ts';
import { connectedTools } from '../connections/service.ts';
import { contextPackOf, currentOntologyRef } from '../ontology/service.ts';
import type { PoliciesService } from '../policies/service.ts';
import {
  findVersion,
  findWorkflow,
  listVersions,
  listWorkflows,
  liveVersion,
  toDraft,
  toVersion,
} from './repository.ts';
import { samplePayload } from './sample.ts';
import type { SopLibrary } from './sops.ts';

const WebhookRow = z.object({
  hook_id: z.string(),
  workflow: z.string(),
  environment: z.string(),
  created_by: z.string(),
  created_at: isoColumn,
});

function toWebhook(row: z.infer<typeof WebhookRow>): Webhook {
  return WebhookSchema.parse({
    hookId: row.hook_id,
    workflow: row.workflow,
    environment: row.environment,
    path: `/hooks/${row.hook_id}`,
    createdBy: row.created_by,
    createdAt: row.created_at,
  });
}

/** What drafting asks the model to return: a spec and the SOPs its agents name. */
const DRAFT_OUTPUT = JsonSchemaSchema.parse(
  z.toJSONSchema(z.object({ spec: WorkflowSpecSchema, sops: z.record(z.string(), z.string()) }), {
    io: 'input',
    unrepresentable: 'any',
  }),
);

const DRAFT_SYSTEM = [
  'You draft a Workflow Spec (apiVersion "bosun/v1") for a task a person describes.',
  'Use only the tools listed, cite business rules by the ontology IRIs listed, and pin the ontology version given.',
  'Deterministic work (lookups, rule checks, writes whose values a rule fixes) is a tool or rule step; an agent',
  'step is for reading unstructured text or judgement, and its output is typed. Money is in minor units.',
  // The validator's Rule of Two gate (D-029) refuses a draft that breaks this; the model is told so up front.
  'An agent step that holds a write tool receives only typed fields from rule steps and tool reads, never the',
  "trigger payload or another agent's output; an agent step that reads untrusted text holds only read tools.",
  'Writes of money or deletions need an approval point. Give each agent step an SOP path under',
  '"../../agents/sops/" and the SOP text in "sops". The trigger is a webhook whose schema is "trigger.schema.json".',
  'The person will review and edit your draft; nothing you write runs before that.',
].join(' ');

export interface ValidationInputs {
  readonly tools: readonly ToolDescriptor[];
  readonly sops: Readonly<Record<string, string>>;
  readonly contextPack: ContextPack | undefined;
}

export class WorkflowsService {
  readonly #deps: Deps;
  readonly #sops: SopLibrary;
  readonly #policies: PoliciesService;

  constructor(deps: Deps, sops: SopLibrary, policies: PoliciesService) {
    this.#deps = deps;
    this.#sops = sops;
    this.#policies = policies;
  }

  // --- Inputs of validation and compilation ----------------------------------------------------------------

  async #inputs(
    sql: Sql,
    spec: WorkflowSpec,
    own: Readonly<Record<string, string>>,
  ): Promise<ValidationInputs> {
    return {
      // A bundle is compiled once and promoted unchanged, so it is checked against the test gateway; promotion
      // to prod checks that prod has the same tools.
      tools: await connectedTools(sql, 'test'),
      sops: this.#sops.resolve(
        spec.agents.map((agent) => agent.sop),
        own,
      ),
      contextPack: await contextPackOf(sql, spec.ontology),
    };
  }

  /** Validation issues of a draft: schema faults, then what the validator finds against the tenant's state. */
  async #validate(
    sql: Sql,
    draft: {
      spec: unknown;
      sops: Readonly<Record<string, string>>;
      schemas?: Readonly<Record<string, unknown>> | undefined;
    },
  ): Promise<CompileIssue[]> {
    const parsed = WorkflowSpecSchema.safeParse(draft.spec);
    if (!parsed.success) {
      return parsed.error.issues.slice(0, 50).map((issue) =>
        CompileIssueSchema.parse({
          severity: 'error',
          code: 'schema',
          message: issue.message,
          path: issue.path.filter((part) => typeof part === 'string' || typeof part === 'number'),
        }),
      );
    }
    const spec = parsed.data;
    const inputs = await this.#inputs(sql, spec, draft.sops);
    const issues: CompileIssue[] = [];
    if (inputs.contextPack === undefined) {
      issues.push({
        severity: 'error',
        code: 'ontology_unknown',
        message: `The ontology version ${spec.ontology} is not published.`,
        path: ['ontology'],
      });
    } else {
      issues.push(
        ...validateWorkflow(spec, {
          tools: inputs.tools,
          sops: inputs.sops,
          contextPack: inputs.contextPack,
          models: this.#deps.settings.models,
        }),
      );
    }
    if (draft.schemas?.[spec.trigger.schema] === undefined) {
      issues.push({
        severity: 'warning',
        code: 'trigger_schema_missing',
        message: `The trigger schema "${spec.trigger.schema}" is not part of the version; payloads are not checked.`,
        path: ['trigger', 'schema'],
      });
    }
    return issues;
  }

  // --- Drafting ------------------------------------------------------------------------------------------

  /**
   * Drafts a spec from the author's description with a model call grounded in the tenant's ontology, tools and
   * personas. The draft is returned for editing and is not saved: nothing drafted runs without a person.
   */
  async draft(
    auth: AuthContext,
    description: string,
    signal: AbortSignal,
  ): Promise<{ draft: WorkflowDraft; issues: CompileIssue[]; modelId: string }> {
    const tenantId = auth.tenant.tenantId;
    const grounding = await this.#deps.db.tenant(tenantId, async (sql) => {
      const ref = await currentOntologyRef(sql, 'test');
      return {
        ref,
        pack: ref === undefined ? undefined : await contextPackOf(sql, ref),
        tools: await connectedTools(sql, 'test'),
        personas: await sql.many(
          z.object({ persona: z.string(), kind: z.string(), description: z.string() }),
          'SELECT persona, kind, description FROM personas ORDER BY persona',
        ),
      };
    });
    if (grounding.ref === undefined || grounding.pack === undefined) {
      throw conflict('Publish an ontology version before drafting a workflow.');
    }
    const prompt = [
      `Task: ${description}`,
      `Ontology version: ${grounding.ref}`,
      `Ontology elements:\n${grounding.pack.elements
        .map((element) =>
          element.kind === 'rule'
            ? `${element.iri} (rule): ${element.statement}`
            : `${element.iri} (${element.kind}): ${element.label}`,
        )
        .join('\n')}`,
      `Tools:\n${grounding.tools
        .map(
          (tool) =>
            `${tool.mcpName} [${tool.risk}]: ${tool.description} Input: ${JSON.stringify(tool.inputSchema)}`,
        )
        .join('\n')}`,
      `Personas:\n${grounding.personas.map((persona) => `${persona.persona} (${persona.kind}): ${persona.description}`).join('\n')}`,
      `Shipped SOPs: ${this.#sops.names().join(', ')}`,
    ].join('\n\n');
    const response = await generateFor(
      this.#deps.db,
      this.#deps.ports.model,
      tenantId,
      () => this.#deps.clock.now(),
      {
        role: 'agent',
        purpose: 'draft-workflow',
        system: DRAFT_SYSTEM,
        prompt,
        output: {
          name: 'write_workflow',
          description: 'The Workflow Spec and the SOP texts.',
          schema: DRAFT_OUTPUT,
        },
        maxTokens: 8000,
        signal,
      },
    );
    const draft = parseModelOutput(WorkflowDraftSchema, response);
    const issues = await this.#deps.db.tenant(tenantId, (sql) => this.#validate(sql, draft));
    return { draft, issues, modelId: response.modelId };
  }

  // --- Versions --------------------------------------------------------------------------------------------

  async list(auth: AuthContext): Promise<Workflow[]> {
    return this.#deps.db.tenant(auth.tenant.tenantId, listWorkflows);
  }

  async get(auth: AuthContext, name: string): Promise<{ workflow: Workflow; versions: WorkflowVersion[] }> {
    return this.#deps.db.tenant(auth.tenant.tenantId, async (sql) => {
      const workflow = await findWorkflow(sql, name);
      if (workflow === undefined) throw notFound('The workflow');
      return { workflow, versions: (await listVersions(sql, name)).map(toVersion) };
    });
  }

  async getVersion(
    auth: AuthContext,
    name: string,
    version: number,
  ): Promise<{ version: WorkflowVersion; draft: WorkflowDraft }> {
    const row = await this.#deps.db.tenant(auth.tenant.tenantId, (sql) => findVersion(sql, name, version));
    if (row === undefined) throw notFound('The workflow version');
    return { version: toVersion(row), draft: toDraft(row) };
  }

  async issues(auth: AuthContext, name: string, version: number): Promise<CompileIssue[]> {
    return this.#deps.db.tenant(auth.tenant.tenantId, async (sql) => {
      const row = await findVersion(sql, name, version);
      if (row === undefined) throw notFound('The workflow version');
      return this.#validate(sql, { spec: row.spec, sops: row.sops, schemas: row.schemas });
    });
  }

  /** Saves a draft as the next version of its workflow (the first one creates the workflow). */
  async create(
    auth: AuthContext,
    draft: WorkflowDraft,
  ): Promise<{ version: WorkflowVersion; issues: CompileIssue[] }> {
    const tenantId = auth.tenant.tenantId;
    const name = draft.spec.metadata.name;
    return this.#deps.db.tenant(tenantId, async (sql) => {
      const workflow = await findWorkflow(sql, name, true);
      const version = (workflow?.latestVersion ?? 0) + 1;
      const spec = this.#withVersion(draft.spec, version);
      if (workflow === undefined) {
        await sql.exec(
          'INSERT INTO workflows (tenant_id, name, description, latest_version) VALUES ($1, $2, $3, $4)',
          [tenantId, name, spec.metadata.description ?? null, version],
        );
      } else {
        await sql.exec(
          'UPDATE workflows SET latest_version = $2, description = $3, updated_at = now() WHERE name = $1',
          [name, version, spec.metadata.description ?? null],
        );
      }
      await sql.exec(
        `INSERT INTO workflow_versions (tenant_id, name, version, stage, spec, sops, schemas, spec_hash, ontology_ref, created_by)
         VALUES ($1, $2, $3, 'draft', $4, $5, $6, $7, $8, $9)`,
        [
          tenantId,
          name,
          version,
          JSON.stringify(spec),
          JSON.stringify(draft.sops),
          JSON.stringify(draft.schemas ?? {}),
          hashJson(JsonValueSchema.parse(spec)),
          spec.ontology,
          auth.userId,
        ],
      );
      const row = await findVersion(sql, name, version);
      if (row === undefined) throw conflict('The version could not be read back.');
      return { version: toVersion(row), issues: await this.#validate(sql, draft) };
    });
  }

  /** Replaces a draft version. Versions in test or prod are immutable: edit a new version instead. */
  async update(
    auth: AuthContext,
    name: string,
    version: number,
    draft: WorkflowDraft,
  ): Promise<{ version: WorkflowVersion; issues: CompileIssue[] }> {
    if (draft.spec.metadata.name !== name) throw invalid('The spec names another workflow than the path.');
    return this.#deps.db.tenant(auth.tenant.tenantId, async (sql) => {
      const row = await findVersion(sql, name, version, true);
      if (row === undefined) throw notFound('The workflow version');
      if (row.stage !== 'draft')
        throw conflict(`Version ${version} is in ${row.stage} and cannot change; save a new version.`);
      const spec = this.#withVersion(draft.spec, version);
      await sql.exec(
        `UPDATE workflow_versions SET spec = $3, sops = $4, schemas = $5, spec_hash = $6, ontology_ref = $7, bundle_hash = NULL
          WHERE name = $1 AND version = $2`,
        [
          name,
          version,
          JSON.stringify(spec),
          JSON.stringify(draft.sops),
          JSON.stringify(draft.schemas ?? {}),
          hashJson(JsonValueSchema.parse(spec)),
          spec.ontology,
        ],
      );
      await sql.exec('UPDATE workflows SET updated_at = now() WHERE name = $1', [name]);
      const saved = await findVersion(sql, name, version);
      if (saved === undefined) throw notFound('The workflow version');
      return { version: toVersion(saved), issues: await this.#validate(sql, draft) };
    });
  }

  /** The registry numbers versions; the spec carries the same number, so the bundle's ref matches the record. */
  #withVersion(spec: WorkflowSpec, version: number): WorkflowSpec {
    return WorkflowSpecSchema.parse({ ...spec, metadata: { ...spec.metadata, version } });
  }

  // --- Compilation ----------------------------------------------------------------------------------------

  /**
   * Compiles a version into its release bundle, stores it content-addressed and signs the manifest. The same
   * version with the same inputs (tools, SOPs, model ids, ontology, selected variants) gives the same hash.
   */
  async compile(
    auth: AuthContext,
    name: string,
    version: number,
    signal: AbortSignal,
  ): Promise<{ ok: boolean; issues: CompileIssue[]; bundleHash?: string }> {
    const tenantId = auth.tenant.tenantId;
    const prepared = await this.#deps.db.tenant(tenantId, async (sql) => {
      const row = await findVersion(sql, name, version);
      if (row === undefined) throw notFound('The workflow version');
      const parsed = WorkflowSpecSchema.safeParse(row.spec);
      if (!parsed.success) return { row, issues: await this.#validate(sql, row) };
      const inputs = await this.#inputs(sql, parsed.data, row.sops);
      const variants = await this.#policies.effectiveVariants(sql);
      return { row, spec: parsed.data, inputs, variants };
    });
    if (prepared.spec === undefined || prepared.inputs === undefined || prepared.variants === undefined) {
      return { ok: false, issues: prepared.issues ?? [] };
    }
    if (prepared.inputs.contextPack === undefined) {
      return {
        ok: false,
        issues: [
          {
            severity: 'error',
            code: 'ontology_unknown',
            message: `The ontology version ${prepared.spec.ontology} is not published.`,
            path: ['ontology'],
          },
        ],
      };
    }
    const result = compileWorkflow({
      spec: prepared.row.spec,
      tools: prepared.inputs.tools,
      sops: prepared.inputs.sops,
      models: this.#deps.settings.models,
      contextPack: prepared.inputs.contextPack,
      packPolicies: this.#policies.pack.compilerPolicies(
        prepared.variants.map((variant) => variant.variantId),
      ),
      durableLimits: durableLimitsFromVariants(prepared.variants),
    });
    if (!result.ok) return { ok: false, issues: [...result.issues] };
    const bundle = result.bundle;
    if (
      prepared.row.bundle_hash !== null &&
      prepared.row.bundle_hash !== bundle.bundleHash &&
      prepared.row.stage !== 'draft'
    ) {
      throw conflict(
        `Version ${version} is in ${prepared.row.stage} with another bundle; its inputs changed. Save a new version.`,
      );
    }
    const signature = await this.#sign(bundle, signal);
    const signed = ReleaseBundleSchema.parse({ ...bundle, signature });
    await this.#deps.ports.objects.putBundle({ tenantId, bundle: signed, signal });
    await this.#deps.db.tenant(tenantId, async (sql) => {
      await sql.exec(
        `INSERT INTO bundles (tenant_id, bundle_hash, workflow, version, content, signature) VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (tenant_id, bundle_hash) DO NOTHING`,
        [tenantId, bundle.bundleHash, name, version, JSON.stringify(bundle), JSON.stringify(signature)],
      );
      await sql.exec('UPDATE workflow_versions SET bundle_hash = $3 WHERE name = $1 AND version = $2', [
        name,
        version,
        bundle.bundleHash,
      ]);
      await recordAudit(sql, {
        tenantId,
        actor: auth.userId,
        action: 'workflow.compiled',
        subject: versionedRef(name, version),
        details: { bundleHash: bundle.bundleHash },
        at: this.#deps.clock.now(),
      });
    });
    return { ok: true, issues: [...result.issues], bundleHash: bundle.bundleHash };
  }

  /** Signs the bundle hash with the manifest key: the executor accepts only bundles this key signed. */
  async #sign(bundle: ReleaseBundle, signal: AbortSignal): Promise<ManifestSignature> {
    const signer = this.#deps.ports.manifestSigner;
    const signature = await signer.sign(utf8Bytes(bundle.bundleHash), signal);
    return ManifestSignatureSchema.parse({
      keyId: signer.keyId,
      signature: Buffer.from(signature).toString('base64'),
      signedAt: this.#deps.clock.now().toISOString(),
    });
  }

  async bundle(auth: AuthContext, name: string, version: number): Promise<ReleaseBundle> {
    return this.#deps.db.tenant(auth.tenant.tenantId, async (sql) => {
      const row = await findVersion(sql, name, version);
      if (row === undefined) throw notFound('The workflow version');
      if (row.bundle_hash === null) throw notFound('The bundle of this version (compile it first)');
      return bundleOf(sql, row.bundle_hash);
    });
  }

  // --- Evaluations ------------------------------------------------------------------------------------------

  async evaluations(auth: AuthContext, name: string, version: number): Promise<EvaluationResult[]> {
    return this.#deps.db.tenant(auth.tenant.tenantId, async (sql) => {
      const row = await findVersion(sql, name, version);
      if (row === undefined) throw notFound('The workflow version');
      const rows = await sql.many(
        z.object({ result: EvaluationResultSchema }),
        'SELECT result FROM evaluations WHERE workflow = $1 AND version = $2 ORDER BY started_at DESC',
        [name, version],
      );
      return rows.map((evaluation) => evaluation.result);
    });
  }

  /** Runs the version's evaluation suite through the harness and records what it reports. */
  async evaluate(
    auth: AuthContext,
    name: string,
    version: number,
    signal: AbortSignal,
  ): Promise<EvaluationResult> {
    const tenantId = auth.tenant.tenantId;
    const row = await this.#deps.db.tenant(tenantId, (sql) => findVersion(sql, name, version));
    if (row === undefined) throw notFound('The workflow version');
    if (row.bundle_hash === null) throw conflict('Compile the version before evaluating it.');
    const spec = WorkflowSpecSchema.parse(row.spec);
    if (spec.evaluation === undefined) throw conflict('The version names no evaluation suite.');
    const startedAt = this.#deps.clock.now();
    const report = await this.#deps.ports.evaluations.run({
      tenantId,
      workflow: spec.metadata.name,
      version,
      bundleHash: row.bundle_hash,
      suite: spec.evaluation.suite,
      signal,
    });
    const result = EvaluationResultSchema.parse({
      ...report,
      evalRunId: newId('evl', startedAt),
      tenantId,
      workflow: versionedRef(name, version),
      startedAt: startedAt.toISOString(),
    });
    await this.#deps.db.tenant(tenantId, (sql) =>
      sql.exec(
        `INSERT INTO evaluations (tenant_id, eval_run_id, workflow, version, status, result, started_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [tenantId, result.evalRunId, name, version, result.status, JSON.stringify(result), result.startedAt],
      ),
    );
    return result;
  }

  // --- Triggers ----------------------------------------------------------------------------------------------

  async trigger(auth: AuthContext, name: string, environment: Environment | undefined) {
    return this.#deps.db.tenant(auth.tenant.tenantId, async (sql) => {
      const row = (await liveVersion(sql, name, environment)) ?? (await liveVersion(sql, name, undefined));
      if (row === undefined) throw notFound('The workflow');
      const spec = WorkflowSpecSchema.parse(row.spec);
      const schema = row.schemas[spec.trigger.schema];
      const sample = schema === undefined ? undefined : samplePayload(schema, this.#deps.clock.now());
      const hooks = await sql.many(
        WebhookRow,
        `SELECT hook_id, workflow, environment, created_by, created_at FROM webhooks
          WHERE workflow = $1 AND revoked_at IS NULL AND ($2::text IS NULL OR environment = $2) ORDER BY created_at`,
        [name, environment ?? null],
      );
      return {
        workflow: spec.metadata.name,
        version: row.version,
        trigger: spec.trigger,
        ...(schema === undefined ? {} : { schema }),
        ...(sample === undefined ? {} : { samplePayload: sample }),
        hooks: hooks.map(toWebhook),
      };
    });
  }

  /**
   * Creates a signed trigger endpoint. The secret is shown once, here, and never again: it is stored only in
   * Secrets Manager (D-028), and the registry keeps its name.
   *
   * The secret is created before the row, so a row never exists without its secret. If the insert then fails, the
   * secret names a hook that does not exist and nobody can call; it carries the stage's tags, so `make destroy`
   * removes it.
   */
  async createHook(
    auth: AuthContext,
    name: string,
    environment: Environment,
    signal?: AbortSignal,
  ): Promise<{ hook: Webhook; secret: string }> {
    const tenantId = auth.tenant.tenantId;
    const now = this.#deps.clock.now();
    await this.#deps.db.tenant(tenantId, async (sql) => {
      if ((await findWorkflow(sql, name)) === undefined) throw notFound('The workflow');
    });
    const hookId = newId('hk', now);
    const secret = newSecret();
    const secretName = await this.#deps.ports.webhookSecrets.create({
      tenantId,
      hookId,
      secret,
      ...(signal === undefined ? {} : { signal }),
    });
    return this.#deps.db.tenant(tenantId, async (sql) => {
      const row = await sql.one(
        WebhookRow,
        `INSERT INTO webhooks (tenant_id, hook_id, workflow, environment, secret_name, created_by, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING hook_id, workflow, environment, created_by, created_at`,
        [tenantId, hookId, name, environment, secretName, auth.userId, now.toISOString()],
      );
      await recordAudit(sql, {
        tenantId,
        actor: auth.userId,
        action: 'workflow.hook.created',
        subject: hookId,
        details: { workflow: name, environment, secretName },
        at: now,
      });
      return { hook: toWebhook(row), secret };
    });
  }
}

export async function bundleOf(sql: Sql, bundleHash: string): Promise<ReleaseBundle> {
  const row = await sql.maybe(
    z.object({ content: z.unknown(), signature: z.unknown() }),
    'SELECT content, signature FROM bundles WHERE bundle_hash = $1',
    [bundleHash],
  );
  if (row === undefined) throw notFound('The bundle');
  const signature = ManifestSignatureSchema.safeParse(row.signature);
  return ReleaseBundleSchema.parse({
    ...ReleaseBundleSchema.parse(row.content),
    ...(signature.success ? { signature: signature.data } : {}),
  });
}
