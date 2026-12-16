import {
  type EnforcementMode,
  EnforcementModeSchema,
  type EnforcementState,
  EnforcementStateSchema,
  type Environment,
  EnvironmentSchema,
  type JsonObject,
  type McpToolName,
  PlatformError,
  type PolicyDecisionRecord,
  PolicyDecisionRecordSchema,
  type PolicyKind,
  type PolicyRecord,
  type PolicyVariant,
  ReleaseBundleSchema,
  type ReplaySource,
  type StaleCompiledVersion,
  StaleCompiledVersionSchema,
  type TenantId,
  type VariantReport,
  VariantReportSchema,
  type VariantSelection,
  VariantSelectionSchema,
} from '@bosun/contracts';
import { loadSessions, toSessionCalls } from '@bosun/policies';
import { type PolicyDoc, type RecordedSession, renderTemplate, replaySession } from '@bosun/policy-kit';
import { z } from 'zod';
import { intColumnOrNull, isoColumn, isoColumnOrNull, type Sql, stripNulls, textArray } from '../../db/db.ts';
import type { Deps } from '../../deps.ts';
import type { AuthContext } from '../../http/auth.ts';
import { recordAudit } from '../../lib/audit.ts';
import { conflict, decodeCursor, encodeCursor, environmentsOf, invalid, notFound } from '../common.ts';
import type { Pack } from './pack.ts';
import { loadRecordedSessions } from './recordings.ts';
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
  readonly source: ReplaySource;
  readonly sessions: readonly RecordedSession[];
}

/**
 * The passes `applySelection` makes over an engine before it gives up. A pass after the first means the selection
 * changed while the previous pass was writing, which takes someone selecting again within seconds.
 */
const SELECTION_PASSES = 3;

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

  async variants(auth: AuthContext): Promise<{
    variants: PolicyVariant[];
    selections: VariantSelection[];
    staleVersions: StaleCompiledVersion[];
  }> {
    return this.#deps.db.tenant(auth.tenant.tenantId, async (sql) => ({
      variants: this.#pack.variants(),
      selections: await this.selections(sql),
      staleVersions: await this.staleVersions(sql),
    }));
  }

  /** The option in force for each variant group: the tenant's selection, or the group's default. */
  async effectiveByGroup(sql: Sql): Promise<Map<string, string>> {
    const selections = await this.selections(sql);
    const ids = this.#pack.effectiveVariants(
      Object.fromEntries(selections.map((s) => [s.tool, s.variantId])),
    );
    const groups = this.#pack.loaded.manifest.variantGroups;
    return new Map(groups.map((group, index) => [group.id, ids[index] ?? group.default]));
  }

  /**
   * The option of each variant group that an environment's engine enforces, as the registry recorded it when it
   * put the policy there (`syncEnvironment` and `applySelection` are the only writers). A group with no option
   * active there is absent.
   */
  async enforcedByGroup(sql: Sql, environment: Environment): Promise<Map<string, string>> {
    const records = await loadPolicies(sql, { kind: 'variant' });
    const enforced = new Map<string, string>();
    for (const record of records) {
      const variantId = record.provenance.variantId;
      if (variantId === undefined || record.status !== 'active') continue;
      if (!record.activations.some((activation) => activation.environment === environment)) continue;
      const group = this.#pack.groupOf(variantId);
      if (group !== undefined) enforced.set(group.id, variantId);
    }
    return enforced;
  }

  /**
   * The live versions, in either environment, compiled under another option than the one now in force for a
   * variant group whose tool they bind (D-033). They are not blocked: each keeps the durable limit it was approved
   * with, and the engine's temporal limit applies on top once that environment's engine has the new option. The
   * owner recompiles them to take the selection.
   */
  async staleVersions(sql: Sql): Promise<StaleCompiledVersion[]> {
    const selected = await this.effectiveByGroup(sql);
    const live = await sql.many(
      z.object({
        name: z.string(),
        version: z.coerce.number(),
        environment: z.string(),
        content: z.unknown(),
      }),
      `SELECT w.name, v.version, e.environment, b.content
         FROM workflows w
         CROSS JOIN (VALUES ('test'), ('prod')) AS e (environment)
         JOIN workflow_versions v
           ON v.name = w.name AND v.version = CASE e.environment WHEN 'test' THEN w.live_test ELSE w.live_prod END
         JOIN bundles b ON b.bundle_hash = v.bundle_hash
        ORDER BY w.name, CASE e.environment WHEN 'test' THEN 0 ELSE 1 END`,
    );
    const Parts = ReleaseBundleSchema.pick({ toolBindings: true, policyCandidates: true });
    return live.flatMap((row) =>
      this.#pack.boundGroups(Parts.parse(row.content)).flatMap((bound) => {
        const now = selected.get(bound.groupId);
        if (now === undefined || bound.compiled === now) return [];
        return [
          StaleCompiledVersionSchema.parse({
            workflow: row.name,
            version: row.version,
            environment: row.environment,
            tool: bound.tool,
            ...(bound.compiled === undefined ? {} : { compiledVariant: bound.compiled }),
            selectedVariant: now,
          }),
        ];
      }),
    );
  }

  /**
   * The gateway call sessions replays run on: the tenant's own recorded calls of the environment, from its 50
   * most recent recorded runs (`recordings.ts`), or, while it has none, the pack's synthetic sessions, labelled
   * as such. The index is read in the tenant's transaction, so row-level security alone decides which recordings
   * exist, and the calls are read from the tenant's own prefix with its `reader` session: never another tenant's.
   */
  async replaySessions(
    tenantId: TenantId,
    environment: Environment,
    signal?: AbortSignal,
  ): Promise<ReplaySessions> {
    const recorded = await loadRecordedSessions(this.#deps, {
      tenantId,
      environment,
      ...(signal === undefined ? {} : { signal }),
    });
    if (recorded.length > 0) return { synthetic: false, source: 'tenant_recordings', sessions: recorded };
    return { synthetic: true, source: 'pack_fixtures', sessions: loadSessions(this.#pack.sessionsDir) };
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
    const replay = await this.replaySessions(tenantId, 'test', signal);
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
        source: replay.source,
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
   * Records the tenant's choice for a tool and applies it to the test engine at once: the chosen variant goes in,
   * the variant it replaces comes out (two run-fee permits side by side would allow the larger).
   *
   * Prod is not touched here (D-033). It takes the choice when a version compiled under it is promoted there: the
   * prod gate refuses a version compiled under another option, and the deployer then syncs only the groups whose
   * tools that version binds. Other live versions binding the tool keep the durable limit they were compiled
   * with; the answer lists them (`staleVersions`) so the owner can recompile them.
   *
   * The report the person had open must be this variant's own: its verification report once one exists, or, for
   * a variant labelled `tested`, its replay report. Any other value would record a confirmation nobody gave.
   */
  async select(
    auth: AuthContext,
    request: { tool: McpToolName; variantId: string; reportShownRef: string },
    signal: AbortSignal,
  ): Promise<{ selection: VariantSelection; policy: PolicyRecord }> {
    const group = this.#pack.groupOf(request.variantId);
    const variant = this.#pack.variants().find((candidate) => candidate.variantId === request.variantId);
    if (group === undefined || group.tool !== request.tool || variant === undefined) {
      throw invalid(`"${request.variantId}" is not a variant for ${request.tool}.`);
    }
    const shownRefs = [
      ...(this.#pack.loaded.verificationReportExists ? [variant.verificationReportRef] : []),
      ...(variant.assurance === 'tested' ? [variant.replayReportRef] : []),
    ];
    if (!shownRefs.includes(request.reportShownRef)) {
      throw invalid(`The report shown must be one of ${request.variantId}'s own reports.`, {
        reportShownRef: request.reportShownRef,
        accepted: shownRefs,
      });
    }
    // The pack was checked on load; checked again for the variant chosen, because this is where it starts to bind.
    this.#pack.assertDurableTwin(request.variantId);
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
        details: { tool: request.tool, reportShownRef: request.reportShownRef, appliedTo: ['test'] },
        at: now,
      });
      return environmentsOf(sql);
    });
    for (const environment of environments.filter((candidate) => candidate === 'test')) {
      // Every group of the tool: a selection is kept per tool, so it decides what is in force for each of them.
      await this.applySelection(tenantId, environment, auth.userId, signal, {
        groups: this.#pack.loaded.manifest.variantGroups
          .filter((candidate) => candidate.tool === request.tool)
          .map((candidate) => candidate.id),
        cause: { selection: { tool: request.tool, variantId: request.variantId } },
      });
    }
    return this.#deps.db.tenant(tenantId, async (sql) => {
      const selection = (await this.selections(sql)).find((candidate) => candidate.tool === request.tool);
      const [policy] = await loadPolicies(sql, { sourceId: request.variantId });
      if (selection === undefined || policy === undefined)
        throw conflict('The selection could not be read back.');
      return { selection, policy, staleVersions: await this.staleVersions(sql) };
    });
  }

  /**
   * Puts an environment's engine on the option in force, the selection or the group's default, for each of the
   * given variant groups, and removes the other options of those groups; other groups are left as they are. This
   * is how a selection applies to test at once (D-033): `select` calls it for the groups of the tool it changed,
   * and a test promotion for the groups its version binds, whatever that version was compiled under.
   *
   * No lock spans a sync: each engine call is followed by its own registry write, so that a failure part-way leaves
   * the registry saying what the engine holds. Two syncs can therefore interleave, and one that read the selection
   * just before another selection committed could write the older option after that selection's own sync ended.
   * So each pass reads the selection again once it has written, and another pass follows while it has moved: when
   * the syncs in flight have ended without an error, the engine holds the last selection.
   */
  async applySelection(
    tenantId: TenantId,
    environment: Environment,
    actor: string,
    signal: AbortSignal,
    scope: { groups: readonly string[]; cause: JsonObject },
  ): Promise<void> {
    const inForce = async (sql: Sql): Promise<string[]> => {
      const selected = await this.effectiveByGroup(sql);
      return scope.groups.flatMap((groupId) => {
        const variantId = selected.get(groupId);
        return variantId === undefined ? [] : [variantId];
      });
    };
    for (let pass = 1; pass <= SELECTION_PASSES; pass += 1) {
      const { variants } = await this.#sync(tenantId, environment, actor, signal, inForce, scope.cause);
      const now = await this.#deps.db.tenant(tenantId, inForce);
      if (now.length === variants.length && now.every((variantId, index) => variantId === variants[index]))
        return;
    }
    throw conflict(
      `The variant selection kept changing while the ${environment} policy engine was being brought in line with ` +
        'it. Try again.',
    );
  }

  /**
   * Installs exactly the given variants in an environment's engine, one per variant group, and removes the other
   * options of those groups; groups not named are left as they are, so promoting a workflow never changes the limit
   * of a tool it does not bind (D-033). It does not read the selection: a prod promotion passes the options its
   * bundle was compiled under, which its gate checked against the selection, so a selection committed while the
   * promotion is in flight cannot slip into prod. Test follows the selection instead (`applySelection`).
   */
  async syncEnvironment(
    tenantId: TenantId,
    environment: Environment,
    actor: string,
    signal: AbortSignal,
    scope: { variants: readonly string[]; cause: JsonObject },
  ): Promise<{ added: string[]; removed: string[] }> {
    const { added, removed } = await this.#sync(
      tenantId,
      environment,
      actor,
      signal,
      async () => scope.variants,
      scope.cause,
    );
    return { added, removed };
  }

  /**
   * One pass over an environment's engine: installs the variants `target` names, read in the transaction that reads
   * the registry's record of what the engine holds, and removes the other options of their groups. A change of the
   * engine is audited as `policy.variant.applied`, with what caused it.
   */
  async #sync(
    tenantId: TenantId,
    environment: Environment,
    actor: string,
    signal: AbortSignal,
    target: (sql: Sql) => Promise<readonly string[]>,
    cause: JsonObject,
  ): Promise<{ variants: readonly string[]; added: string[]; removed: string[] }> {
    const admin = this.#deps.ports.policyAdmin;
    const gatewayArn = await admin.gatewayArn({ tenantId, environment, signal });
    const now = this.#deps.clock.now();
    const { variants, records } = await this.#deps.db.tenant(tenantId, async (sql) => ({
      variants: await target(sql),
      records: await loadPolicies(sql, { kind: 'variant' }),
    }));
    const offered = this.#pack.variants();
    const effective = variants.map((variantId) => {
      const variant = offered.find((candidate) => candidate.variantId === variantId);
      if (variant === undefined)
        throw new PlatformError('internal', `"${variantId}" is not a variant of the pack.`);
      return variant;
    });
    // Every offered variant belongs to a group (`Pack.variants` lists the groups' options).
    const groups = effective.map((variant) => this.#pack.groupOf(variant.variantId)?.id ?? variant.variantId);
    if (new Set(groups).size !== groups.length) {
      throw new PlatformError('internal', 'At most one option of a variant group can be installed.');
    }
    const inScope = (variantId: string): boolean => {
      const group = this.#pack.groupOf(variantId);
      return group !== undefined && groups.includes(group.id);
    };
    const added: string[] = [];
    const removed: string[] = [];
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
      added.push(variant.variantId);
    }
    const effectiveIds = effective.map((variant) => variant.variantId);
    for (const record of records) {
      const variantId = record.provenance.variantId;
      if (variantId === undefined || effectiveIds.includes(variantId) || !inScope(variantId)) continue;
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
      removed.push(variantId);
    }
    if (added.length > 0 || removed.length > 0) {
      await this.#deps.db.tenant(tenantId, (sql) =>
        recordAudit(sql, {
          tenantId,
          actor,
          action: 'policy.variant.applied',
          subject: environment,
          details: { environment, added, removed, cause },
          at: now,
        }),
      );
    }
    return { variants, added, removed };
  }

  /**
   * Each environment's mode as its gateway reports it now (D-026), not as the registry recorded it: a stack
   * deploy that touches the gateway sends the template's `ENFORCE` and the registry never hears of it. The
   * registry's who and when are shown only while they describe the mode the gateway has; after a reset they
   * would credit a person with a mode they did not set. A gateway that cannot be read fails the request rather
   * than falling back to the record, which is exactly the value that may be wrong.
   */
  async enforcement(auth: AuthContext, signal?: AbortSignal): Promise<EnforcementState[]> {
    const tenantId = auth.tenant.tenantId;
    const rows = await this.#deps.db.tenant(tenantId, (sql) =>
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
    return Promise.all(
      rows.map(async (row) => {
        const environment = EnvironmentSchema.parse(row.environment);
        const mode = await this.#deps.ports.policyAdmin.getEnforcementMode({
          tenantId,
          environment,
          ...(signal === undefined ? {} : { signal }),
        });
        const recorded = EnforcementModeSchema.safeParse(row.enforcement_mode);
        const attributed = recorded.success && mode === recorded.data;
        return EnforcementStateSchema.parse(
          stripNulls({
            environment,
            mode,
            // Shown beside the gateway's mode so that a reset by a stack deploy is visible as drift.
            recordedMode: recorded.success ? recorded.data : null,
            // Who set the recorded mode and when, whether or not the gateway still has it.
            recordedAt: recorded.success ? row.enforcement_updated_at : null,
            recordedBy: recorded.success ? row.enforcement_updated_by : null,
            updatedAt: attributed ? row.enforcement_updated_at : null,
            updatedBy: attributed ? row.enforcement_updated_by : null,
          }),
        );
      }),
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
    // Read back from the gateway: the answer says what the gateway does now, not what was asked of it.
    const state = (await this.enforcement(auth, signal)).find(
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
