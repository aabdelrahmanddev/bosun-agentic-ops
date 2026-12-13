import {
  type EnforcementMode,
  type EnforcementState,
  EnforcementStateSchema,
  type Environment,
  type McpToolName,
  type PolicyDecisionRecord,
  PolicyDecisionRecordSchema,
  type PolicyKind,
  type PolicyRecord,
  type PolicyVariant,
  type TenantId,
  type VariantReport,
  VariantReportSchema,
  type VariantSelection,
  VariantSelectionSchema,
} from '@bosun/contracts';
import { loadSessions, toSessionCalls } from '@bosun/policies';
import {
  type PolicyDoc,
  type RecordedSession,
  RecordedSessionSchema,
  renderTemplate,
  replaySession,
} from '@bosun/policy-kit';
import { z } from 'zod';
import { intColumnOrNull, isoColumn, isoColumnOrNull, type Sql, stripNulls, textArray } from '../../db/db.ts';
import type { Deps } from '../../deps.ts';
import type { AuthContext } from '../../http/auth.ts';
import { recordAudit } from '../../lib/audit.ts';
import { conflict, decodeCursor, encodeCursor, environmentsOf, invalid, notFound } from '../common.ts';
import type { Pack } from './pack.ts';
import { ensurePolicy, loadPolicies, upsertActivation } from './repository.ts';

const SelectionRow = z.object({
  tenant_id: z.string(),
  tool: z.string(),
  variant_id: z.string(),
  pack_name: z.string(),
  pack_version: z.coerce.number(),
  selected_by: z.string(),
  selected_at: isoColumn,
  report_shown_ref: z.string(),
});

const DecisionRow = z.object({
  decision_id: z.string(),
  tenant_id: z.string(),
  environment: z.string(),
  run_id: z.string(),
  step_id: z.string(),
  tool: z.string(),
  lane: z.string(),
  effect: z.string(),
  source: z.string(),
  policy_ids: textArray,
  reason: z.string().nullable(),
  session_id: z.string(),
  seq: intColumnOrNull,
  decided_at: isoColumn,
});

export interface ReplaySessions {
  readonly synthetic: boolean;
  readonly sessions: readonly RecordedSession[];
}

export class PoliciesService {
  readonly #deps: Deps;
  readonly #pack: Pack;

  constructor(deps: Deps, pack: Pack) {
    this.#deps = deps;
    this.#pack = pack;
  }

  get pack(): Pack {
    return this.#pack;
  }

  async list(auth: AuthContext, kind: PolicyKind | undefined): Promise<PolicyRecord[]> {
    return this.#deps.db.tenant(auth.tenant.tenantId, (sql) =>
      loadPolicies(sql, kind === undefined ? {} : { kind }),
    );
  }

  async selections(sql: Sql): Promise<VariantSelection[]> {
    const rows = await sql.many(
      SelectionRow,
      `SELECT tenant_id, tool, variant_id, pack_name, pack_version, selected_by, selected_at, report_shown_ref
         FROM variant_selections ORDER BY tool`,
    );
    return rows.map((row) =>
      VariantSelectionSchema.parse({
        tenantId: row.tenant_id,
        tool: row.tool,
        variantId: row.variant_id,
        pack: { name: row.pack_name, version: row.pack_version },
        selectedBy: row.selected_by,
        selectedAt: row.selected_at,
        reportShownRef: row.report_shown_ref,
      }),
    );
  }

  /** The chosen option of every variant group, the pack default where the tenant chose nothing. */
  async effectiveVariants(sql: Sql): Promise<PolicyVariant[]> {
    const selections = await this.selections(sql);
    const ids = this.#pack.effectiveVariants(
      Object.fromEntries(selections.map((s) => [s.tool, s.variantId])),
    );
    return this.#pack.variants().filter((variant) => ids.includes(variant.variantId));
  }

  async variants(auth: AuthContext): Promise<{ variants: PolicyVariant[]; selections: VariantSelection[] }> {
    const selections = await this.#deps.db.tenant(auth.tenant.tenantId, (sql) => this.selections(sql));
    return { variants: this.#pack.variants(), selections };
  }

  /**
   * The gateway call sessions replays run on: the tenant's recorded sessions of the environment, or, while it
   * has none, the pack's synthetic sessions, labelled as such.
   */
  async replaySessions(tenantId: TenantId, environment: Environment): Promise<ReplaySessions> {
    const rows = await this.#deps.db.tenant(tenantId, (sql) =>
      sql.many(
        z.object({ session: RecordedSessionSchema }),
        'SELECT session FROM recorded_sessions WHERE environment = $1 ORDER BY recorded_at, session_id LIMIT 50',
        [environment],
      ),
    );
    if (rows.length > 0) return { synthetic: false, sessions: rows.map((row) => row.session) };
    return { synthetic: true, sessions: loadSessions(this.#pack.sessionsDir) };
  }

  /**
   * The policy set the engine of an environment enforces, as documents for the evaluators: the baseline, the
   * pack's permits, the effective variants and the tenant's custom policies that are active there.
   */
  async enforcedSet(
    tenantId: TenantId,
    environment: Environment,
    gatewayArn: string,
    options: { includeBaseline: boolean; variantOverride?: string } = { includeBaseline: true },
  ): Promise<PolicyDoc[]> {
    const rendered = this.#pack.render(gatewayArn);
    const { variants, customs } = await this.#deps.db.tenant(tenantId, async (sql) => ({
      variants: await this.effectiveVariants(sql),
      customs: (await loadPolicies(sql, { kind: 'custom' })).filter((policy) =>
        policy.activations.some((activation) => activation.environment === environment),
      ),
    }));
    const variantIds = variants.map((variant) => variant.variantId);
    if (options.variantOverride !== undefined) {
      const group = this.#pack.groupOf(options.variantOverride);
      const replaced = variants.find((variant) => group?.options.includes(variant.variantId));
      if (replaced !== undefined)
        variantIds.splice(variantIds.indexOf(replaced.variantId), 1, options.variantOverride);
    }
    return [
      ...(options.includeBaseline ? rendered.baseline : []),
      ...rendered.permits,
      ...rendered.variants.filter((variant) => variantIds.includes(variant.id)),
      ...customs.map(
        (policy): PolicyDoc => ({
          // A custom policy's name in the engine is its registry id.
          id: policy.policyId,
          language: policy.language,
          text: renderTemplate(policy.text, { gatewayArn }),
          kind: 'custom',
          label: policy.assurance,
        }),
      ),
    ];
  }

  async variantReport(auth: AuthContext, variantId: string, signal: AbortSignal): Promise<VariantReport> {
    const variant = this.#pack.variants().find((candidate) => candidate.variantId === variantId);
    if (variant === undefined) throw notFound('The variant');
    const tenantId = auth.tenant.tenantId;
    const gatewayArn = await this.#deps.ports.policyAdmin.gatewayArn({
      tenantId,
      environment: 'test',
      signal,
    });
    const policies = await this.enforcedSet(tenantId, 'test', gatewayArn, {
      includeBaseline: true,
      variantOverride: variantId,
    });
    const replay = await this.replaySessions(tenantId, 'test');
    const { manifest } = this.#pack.loaded;
    return VariantReportSchema.parse({
      variant,
      verification: {
        status: this.#pack.verificationStatus,
        tool: manifest.verification.tool,
        note: manifest.verification.note,
        ...(this.#pack.loaded.verificationReportExists ? { reportRef: variant.verificationReportRef } : {}),
      },
      replay: {
        synthetic: replay.synthetic,
        sessions: replay.sessions.map((session) => {
          const result = replaySession(toSessionCalls(session, gatewayArn), policies, this.#pack.schema);
          return {
            sessionId: session.id,
            title: session.title,
            synthetic: session.synthetic,
            calls: session.calls.length,
            firstDenial: result.firstDenial,
            outcomes: result.outcomes.map((outcome) => ({
              index: outcome.index,
              tool: session.calls[outcome.index]?.tool ?? 'unknown',
              decision: outcome.decision,
              determiningPolicies: [...outcome.determiningPolicies],
            })),
          };
        }),
      },
      generatedAt: this.#deps.clock.now().toISOString(),
    });
  }

  /**
   * Records the tenant's choice for a tool and applies it to the engines of the tenant's environments: the chosen
   * variant goes in, the variant it replaces comes out (two run-fee permits side by side would allow the larger).
   */
  async select(
    auth: AuthContext,
    request: { tool: McpToolName; variantId: string; reportShownRef: string },
    signal: AbortSignal,
  ): Promise<{ selection: VariantSelection; policy: PolicyRecord }> {
    const group = this.#pack.groupOf(request.variantId);
    if (group === undefined || group.tool !== request.tool) {
      throw invalid(`"${request.variantId}" is not a variant for ${request.tool}.`);
    }
    const tenantId = auth.tenant.tenantId;
    const now = this.#deps.clock.now();
    const environments = await this.#deps.db.tenant(tenantId, async (sql) => {
      await sql.exec(
        `INSERT INTO variant_selections (tenant_id, tool, variant_id, pack_name, pack_version, selected_by, selected_at, report_shown_ref)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT (tenant_id, tool) DO UPDATE
           SET variant_id = EXCLUDED.variant_id, pack_name = EXCLUDED.pack_name, pack_version = EXCLUDED.pack_version,
               selected_by = EXCLUDED.selected_by, selected_at = EXCLUDED.selected_at,
               report_shown_ref = EXCLUDED.report_shown_ref`,
        [
          tenantId,
          request.tool,
          request.variantId,
          this.#pack.ref.name,
          this.#pack.ref.version,
          auth.userId,
          now.toISOString(),
          request.reportShownRef,
        ],
      );
      await recordAudit(sql, {
        tenantId,
        actor: auth.userId,
        action: 'policy.variant.selected',
        subject: request.variantId,
        details: { tool: request.tool, reportShownRef: request.reportShownRef },
        at: now,
      });
      return environmentsOf(sql);
    });
    for (const environment of environments)
      await this.syncEnvironment(tenantId, environment, auth.userId, signal);
    return this.#deps.db.tenant(tenantId, async (sql) => {
      const selection = (await this.selections(sql)).find((candidate) => candidate.tool === request.tool);
      const [policy] = await loadPolicies(sql, { sourceId: request.variantId });
      if (selection === undefined || policy === undefined)
        throw conflict('The selection could not be read back.');
      return { selection, policy };
    });
  }

  /**
   * Brings an environment's engine in line with the registry for the pack variants: every effective variant is
   * in the engine and recorded as active there; any other variant is removed. Called when a variant is
   * selected and by the deployer before a workflow version goes live.
   */
  async syncEnvironment(
    tenantId: TenantId,
    environment: Environment,
    actor: string,
    signal: AbortSignal,
  ): Promise<void> {
    const admin = this.#deps.ports.policyAdmin;
    const gatewayArn = await admin.gatewayArn({ tenantId, environment, signal });
    const now = this.#deps.clock.now();
    const { effective, records } = await this.#deps.db.tenant(tenantId, async (sql) => ({
      effective: await this.effectiveVariants(sql),
      records: await loadPolicies(sql, { kind: 'variant' }),
    }));
    for (const variant of effective) {
      const record = records.find((candidate) => candidate.provenance.variantId === variant.variantId);
      const active = record?.activations.find((activation) => activation.environment === environment);
      if (record !== undefined && active !== undefined && record.status === 'active') continue;
      const { enginePolicyId } = await admin.putPolicy({
        tenantId,
        environment,
        name: variant.variantId,
        description: variant.title.slice(0, 200),
        language: variant.language,
        text: renderTemplate(variant.text, { gatewayArn }),
        mode: 'ENFORCE',
        signal,
      });
      await this.#deps.db.tenant(tenantId, async (sql) => {
        const policy = await ensurePolicy(
          sql,
          {
            tenantId,
            sourceId: variant.variantId,
            title: variant.title,
            kind: 'variant',
            assurance: variant.assurance,
            language: variant.language,
            text: variant.text,
            tools: [variant.tool],
            reading: variant.summary,
            provenance: {
              source: 'pack',
              pack: variant.pack,
              variantId: variant.variantId,
              verificationReportRef: variant.verificationReportRef,
              replayReportRef: variant.replayReportRef,
            },
            status: 'active',
          },
          now,
        );
        await upsertActivation(sql, {
          tenantId,
          policyId: policy.policyId,
          environment,
          mode: 'ENFORCE',
          enginePolicyId,
          actor,
        });
      });
    }
    const effectiveIds = effective.map((variant) => variant.variantId);
    for (const record of records) {
      if (record.provenance.variantId === undefined || effectiveIds.includes(record.provenance.variantId))
        continue;
      const active = record.activations.find((activation) => activation.environment === environment);
      if (active === undefined) continue;
      await admin.deletePolicy({ tenantId, environment, enginePolicyId: active.enginePolicyId, signal });
      await this.#deps.db.tenant(tenantId, async (sql) => {
        await sql.exec('DELETE FROM policy_activations WHERE policy_id = $1 AND environment = $2', [
          record.policyId,
          environment,
        ]);
        const remaining = record.activations.filter((activation) => activation.environment !== environment);
        if (remaining.length === 0) {
          await sql.exec(`UPDATE policies SET status = 'retired', updated_at = now() WHERE policy_id = $1`, [
            record.policyId,
          ]);
        }
      });
    }
  }

  async enforcement(auth: AuthContext): Promise<EnforcementState[]> {
    const rows = await this.#deps.db.tenant(auth.tenant.tenantId, (sql) =>
      sql.many(
        z.object({
          environment: z.string(),
          enforcement_mode: z.string(),
          enforcement_updated_at: isoColumnOrNull,
          enforcement_updated_by: z.string().nullable(),
        }),
        `SELECT environment, enforcement_mode, enforcement_updated_at, enforcement_updated_by FROM tenant_environments
          ORDER BY CASE environment WHEN 'test' THEN 0 ELSE 1 END`,
      ),
    );
    return rows.map((row) =>
      EnforcementStateSchema.parse(
        stripNulls({
          environment: row.environment,
          mode: row.enforcement_mode,
          updatedAt: row.enforcement_updated_at,
          updatedBy: row.enforcement_updated_by,
        }),
      ),
    );
  }

  /** Switches an environment's engine between logging and enforcing. Recorded with who and when. */
  async setEnforcement(
    auth: AuthContext,
    request: { environment: Environment; mode: EnforcementMode },
    signal: AbortSignal,
  ): Promise<EnforcementState> {
    const tenantId = auth.tenant.tenantId;
    const known = await this.#deps.db.tenant(tenantId, environmentsOf);
    if (!known.includes(request.environment)) throw notFound(`Environment ${request.environment}`);
    await this.#deps.ports.policyAdmin.setEnforcementMode({
      tenantId,
      environment: request.environment,
      mode: request.mode,
      signal,
    });
    const now = this.#deps.clock.now();
    await this.#deps.db.tenant(tenantId, async (sql) => {
      await sql.exec(
        `UPDATE tenant_environments SET enforcement_mode = $2, enforcement_updated_at = $3, enforcement_updated_by = $4
          WHERE environment = $1`,
        [request.environment, request.mode, now.toISOString(), auth.userId],
      );
      await recordAudit(sql, {
        tenantId,
        actor: auth.userId,
        action: 'policy.enforcement.set',
        subject: request.environment,
        details: { mode: request.mode },
        at: now,
      });
    });
    const state = (await this.enforcement(auth)).find(
      (candidate) => candidate.environment === request.environment,
    );
    if (state === undefined) throw notFound(`Environment ${request.environment}`);
    return state;
  }

  async decisions(
    auth: AuthContext,
    query: {
      environment: Environment;
      runId?: string | undefined;
      tool?: string | undefined;
      effect?: 'allow' | 'deny' | undefined;
      limit: number;
      cursor?: string | undefined;
    },
  ): Promise<{ decisions: PolicyDecisionRecord[]; nextCursor?: string }> {
    const after = decodeCursor(query.cursor);
    const rows = await this.#deps.db.tenant(auth.tenant.tenantId, (sql) =>
      sql.many(
        DecisionRow,
        `SELECT decision_id, tenant_id, environment, run_id, step_id, tool, lane, effect, source, policy_ids, reason,
                session_id, seq, decided_at
           FROM policy_decisions
          WHERE environment = $1 AND ($2::text IS NULL OR run_id = $2) AND ($3::text IS NULL OR tool = $3)
            AND ($4::text IS NULL OR effect = $4)
            AND ($5::timestamptz IS NULL OR (decided_at, decision_id) < ($5::timestamptz, $6::text))
          ORDER BY decided_at DESC, decision_id DESC
          LIMIT $7`,
        [
          query.environment,
          query.runId ?? null,
          query.tool ?? null,
          query.effect ?? null,
          after?.at ?? null,
          after?.id ?? '',
          query.limit + 1,
        ],
      ),
    );
    const page = rows.slice(0, query.limit);
    const last = page.at(-1);
    return {
      decisions: page.map((row) =>
        PolicyDecisionRecordSchema.parse(
          stripNulls({
            decisionId: row.decision_id,
            tenantId: row.tenant_id,
            environment: row.environment,
            runId: row.run_id,
            stepId: row.step_id,
            tool: row.tool,
            lane: row.lane,
            effect: row.effect,
            source: row.source,
            policyIds: row.policy_ids,
            reason: row.reason,
            sessionId: row.session_id,
            decidedAt: row.decided_at,
            seq: row.seq,
          }),
        ),
      ),
      ...(rows.length > query.limit && last !== undefined
        ? { nextCursor: encodeCursor(last.decided_at, last.decision_id) }
        : {}),
    };
  }
}
