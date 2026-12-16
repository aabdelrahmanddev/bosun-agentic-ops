import {
  type Environment,
  isPlatformError,
  type JsonObject,
  PlatformError,
  type ReleaseBundle,
  type TenantId,
  versionedRef,
  type Workflow,
  WorkflowSpecSchema,
  type WorkflowVersion,
} from '@bosun/contracts';
import { checkBundleIntegrity, substituteAslPlaceholders } from '@bosun/core';
import { z } from 'zod';
import { intColumn, intColumnOrNull, type Sql } from '../../db/db.ts';
import type { Deps } from '../../deps.ts';
import type { AuthContext } from '../../http/auth.ts';
import { recordAudit } from '../../lib/audit.ts';
import { newId } from '../../lib/ids.ts';
import { conflict, notFound } from '../common.ts';
import { connectedTools } from '../connections/service.ts';
import type { PoliciesService } from '../policies/service.ts';
import { lockEnvironment, writeDeploymentRecord } from './deployment-record.ts';
import { findVersion, findWorkflow, stateMachineArnOf, toVersion, type VersionRow } from './repository.ts';
import { bundleOf } from './service.ts';

/** A promotion gate that is not met: what is missing, in words a person can act on. */
function gate(message: string, details: JsonObject = {}): PlatformError {
  return new PlatformError('conflict', message, { details: { gate: true, ...details } });
}

/**
 * Takes a workflow version live in an environment (SYSTEM_DESIGN.md section 6.2): checks the gates, deploys the
 * state machine version in the pool account, brings the environment's policy engine in line for the variant groups
 * whose tools the version binds, writes the environment's deployment record, and moves the registry's pointer of
 * the environment. Rollback moves the pointer back to the version that was live before; the state machine versions
 * stay as they are, so a rollback is immediate. Both write the deployment record in the transaction that moves the
 * pointer (see `deployment-record.ts` for why there).
 *
 * Policy variants (D-033): a version's durable limits are fixed when it is compiled, from the variants selected
 * then, while the engine's temporal limit is per environment.
 * - Test follows the selection, which applies there at once. A test promotion has no variant gate: it leaves the
 *   test engine on the option in force for every group the version binds, so a version compiled under another
 *   option runs under the engine's limit with its own durable limit, and is listed as stale.
 * - Prod takes a selection only with a version compiled under it. A prod promotion requires the version to have
 *   been compiled under the option now selected for every group whose tool it binds, and installs exactly those
 *   options, for those groups only. A prod rollback requires the target to have been compiled under the option the
 *   prod engine enforces. Either way the prod engine never claims a limit the version going live was not compiled
 *   with.
 */
export class Deployer {
  readonly #deps: Deps;
  readonly #policies: PoliciesService;

  constructor(deps: Deps, policies: PoliciesService) {
    this.#deps = deps;
    this.#policies = policies;
  }

  async promote(
    auth: AuthContext,
    name: string,
    version: number,
    to: Environment,
    signal: AbortSignal,
  ): Promise<WorkflowVersion> {
    const tenantId = auth.tenant.tenantId;
    const checked = await this.#deps.db.tenant(tenantId, async (sql) => {
      const row = await findVersion(sql, name, version);
      if (row === undefined) throw notFound('The workflow version');
      return { row, bundle: await this.#checkGates(sql, auth, row, to) };
    });
    const { row, bundle } = checked;
    const now = this.#deps.clock.now();
    const promotionId = newId('prm', now);
    const stateMachines = this.#deps.ports.stateMachines;
    const definition = substituteAslPlaceholders(bundle.stateMachine, {
      executorFunctionArn: stateMachines.executorAliasArn(to),
      bundleHash: bundle.bundleHash,
    });
    let deployed: { stateMachineArn: string; versionArn: string };
    try {
      deployed = await stateMachines.deploy({
        tenantId,
        environment: to,
        workflow: WorkflowSpecSchema.parse(row.spec).metadata.name,
        definition,
        bundleHash: bundle.bundleHash,
        description: `${versionedRef(name, version)} ${bundle.bundleHash.slice(0, 12)}`,
        signal,
      });
    } catch (error) {
      if (isPlatformError(error) && error.code === 'isolation_violation') {
        await this.#auditRefusal(tenantId, auth.userId, versionedRef(name, version), to, error.message);
      }
      throw error;
    }
    const bound = this.#policies.pack.boundGroups(bundle);
    const cause = { promotion: { promotionId, workflow: name, version, bundleHash: bundle.bundleHash } };
    if (to === 'test') {
      // Test stays on the option in force, not the one the bundle was compiled under where that differs: a
      // selection applies to test at once, also one committed while this promotion is in flight, which is why
      // `applySelection` reads the selection again after writing.
      await this.#policies.applySelection(tenantId, to, auth.userId, signal, {
        groups: bound.map((group) => group.groupId),
        cause,
      });
    } else {
      // Exactly the options the bundle was compiled under, which the gate checked against the selection (it refused
      // a bundle that carries no option of a group it binds): the selection is not read again, so one committed
      // while the state machine deployed cannot reach the prod engine.
      await this.#policies.syncEnvironment(tenantId, to, auth.userId, signal, {
        variants: bound.flatMap((group) => (group.compiled === undefined ? [] : [group.compiled])),
        cause,
      });
    }
    return this.#deps.db.tenant(tenantId, async (sql) => {
      await lockEnvironment(sql, to);
      const workflow = await findWorkflow(sql, name, true);
      const previous = workflow?.live[to] ?? null;
      await sql.exec(
        `UPDATE workflow_versions SET stage = $3, state_machine_version_arn_${to} = $4, promoted_by = $5, promoted_at = $6
          WHERE name = $1 AND version = $2`,
        [name, version, to, deployed.versionArn, auth.userId, now.toISOString()],
      );
      await sql.exec(`UPDATE workflows SET live_${to} = $2, updated_at = now() WHERE name = $1`, [
        name,
        version,
      ]);
      await sql.exec(
        `INSERT INTO workflow_promotions (tenant_id, promotion_id, name, version, environment, action, previous_version, actor, at)
         VALUES ($1, $2, $3, $4, $5, 'promote', $6, $7, $8)`,
        [tenantId, promotionId, name, version, to, previous, auth.userId, now.toISOString()],
      );
      // Before the commit: a run can start on this version only once the pointer above is visible.
      const deploymentRecord = await writeDeploymentRecord(sql, this.#deps, tenantId, to, signal);
      await recordAudit(sql, {
        tenantId,
        actor: auth.userId,
        action: 'workflow.promoted',
        subject: versionedRef(name, version),
        details: {
          environment: to,
          bundleHash: bundle.bundleHash,
          stateMachineVersionArn: deployed.versionArn,
          deploymentRecord,
        },
        at: now,
      });
      const saved = await findVersion(sql, name, version);
      if (saved === undefined) throw notFound('The workflow version');
      return toVersion(saved);
    });
  }

  /**
   * Records a promotion the state machine adapter refused because the machine found by name is tagged for
   * another tenant environment. In its own transaction: the refusal is the evidence, and nothing else changed.
   */
  async #auditRefusal(
    tenantId: TenantId,
    actor: string,
    subject: string,
    environment: Environment,
    reason: string,
  ): Promise<void> {
    await this.#deps.db.tenant(tenantId, (sql) =>
      recordAudit(sql, {
        tenantId,
        actor,
        action: 'workflow.promotion_refused',
        subject,
        details: { environment, code: 'isolation_violation', reason },
        at: this.#deps.clock.now(),
      }),
    );
  }

  /** The gates of a promotion. Each failure names what is missing. */
  async #checkGates(sql: Sql, auth: AuthContext, row: VersionRow, to: Environment) {
    const expected = to === 'test' ? 'draft' : 'test';
    if (row.stage !== expected) {
      throw conflict(
        `Version ${row.version} is in ${row.stage}; a promotion to ${to} starts from ${expected}.`,
      );
    }
    if (row.bundle_hash === null) throw gate('The version has not compiled cleanly: compile it first.');
    const bundle = await bundleOf(sql, row.bundle_hash);
    const integrity = checkBundleIntegrity(bundle);
    if (!integrity.intact) throw gate(`The stored bundle does not match its manifest (${integrity.part}).`);
    if (bundle.signature === undefined) throw gate('The bundle manifest is not signed.');
    const ontology = await sql.maybe(
      z.object({ uploaded_test_at: z.unknown(), uploaded_prod_at: z.unknown() }),
      'SELECT uploaded_test_at, uploaded_prod_at FROM ontology_versions WHERE ref = $1',
      [row.ontology_ref],
    );
    const uploaded = to === 'test' ? ontology?.uploaded_test_at : ontology?.uploaded_prod_at;
    if (uploaded === null || uploaded === undefined) {
      throw gate(
        `The ontology version ${row.ontology_ref} is not in the ${to} graph yet; promote it there first.`,
      );
    }
    const available = new Set((await connectedTools(sql, to)).map((tool) => tool.mcpName));
    const missing = [...new Set(bundle.toolBindings.flatMap((binding) => binding.tools))].filter(
      (tool) => !available.has(tool),
    );
    if (missing.length > 0)
      throw gate(`The ${to} gateway lacks tools the version uses: ${missing.join(', ')}.`);
    if (to === 'prod') {
      // Separation of duties: the person who wrote a version does not also release it to production.
      if (row.created_by === auth.userId) {
        throw new PlatformError('forbidden', 'The author of a version cannot promote it to prod.');
      }
      const evaluation = await sql.maybe(
        z.object({ status: z.string() }),
        'SELECT status FROM evaluations WHERE workflow = $1 AND version = $2 ORDER BY started_at DESC, eval_run_id DESC LIMIT 1',
        [row.name, row.version],
      );
      if (evaluation?.status !== 'passed') {
        throw gate('The version has no passed evaluation in test; run the evaluation suite first.');
      }
      // The version's durable limits were derived from the variants selected when it was compiled; prod takes
      // the selection now in force. Both must be the same, or prod would enforce a limit the version was not
      // approved with (D-033).
      const selected = await this.#policies.effectiveByGroup(sql);
      for (const bound of this.#policies.pack.boundGroups(bundle)) {
        const inForce = selected.get(bound.groupId);
        if (bound.compiled === inForce) continue;
        throw gate(
          `Version ${row.version} was compiled under ${bound.compiled ?? 'no variant'} for ${bound.tool}; the ` +
            `selection is now ${inForce ?? 'none'}. Compile a new version first.`,
          {
            reason: 'variant_mismatch',
            tool: bound.tool,
            ...(bound.compiled === undefined ? {} : { compiledVariant: bound.compiled }),
            ...(inForce === undefined ? {} : { selectedVariant: inForce }),
          },
        );
      }
    }
    return bundle;
  }

  /**
   * A prod rollback does not touch the engine, so the target must have been compiled under the option the prod
   * engine enforces for every variant group whose tool it binds (D-033).
   */
  async #checkRollbackVariants(sql: Sql, target: number, bundle: ReleaseBundle): Promise<void> {
    const enforced = await this.#policies.enforcedByGroup(sql, 'prod');
    for (const bound of this.#policies.pack.boundGroups(bundle)) {
      const inEngine = enforced.get(bound.groupId);
      if (bound.compiled === inEngine) continue;
      throw gate(
        `Version ${target} was compiled under ${bound.compiled ?? 'no variant'} for ${bound.tool}; the prod ` +
          `engine enforces ${inEngine ?? 'none'}. Promote a version compiled under ${inEngine ?? 'the current selection'} instead.`,
        {
          reason: 'variant_mismatch',
          tool: bound.tool,
          ...(bound.compiled === undefined ? {} : { compiledVariant: bound.compiled }),
          ...(inEngine === undefined ? {} : { enforcedVariant: inEngine }),
        },
      );
    }
  }

  /** Points an environment back at the version that was live before the current one. */
  async rollback(
    auth: AuthContext,
    name: string,
    environment: Environment,
    signal?: AbortSignal,
  ): Promise<Workflow> {
    const tenantId = auth.tenant.tenantId;
    const now = this.#deps.clock.now();
    return this.#deps.db.tenant(tenantId, async (sql) => {
      await lockEnvironment(sql, environment);
      const workflow = await findWorkflow(sql, name, true);
      if (workflow === undefined) throw notFound('The workflow');
      const current = workflow.live[environment];
      if (current === undefined) throw conflict(`Nothing is live in ${environment}.`);
      const history = await sql.many(
        z.object({ version: intColumn, previous_version: intColumnOrNull, action: z.string() }),
        `SELECT version, previous_version, action FROM workflow_promotions WHERE name = $1 AND environment = $2
          ORDER BY at DESC, promotion_id DESC`,
        [name, environment],
      );
      // The latest event that made `current` live says what was live before it.
      const event = history.find((entry) => entry.version === current && entry.action === 'promote');
      const target = event?.previous_version;
      if (target === undefined || target === null)
        throw conflict(`No earlier version was live in ${environment}.`);
      const row = await findVersion(sql, name, target);
      if (row === undefined || stateMachineArnOf(row, environment) === null) {
        throw conflict(`Version ${target} has no state machine in ${environment}.`);
      }
      if (environment === 'prod') {
        if (row.bundle_hash === null) throw conflict(`Version ${target} has no bundle.`);
        await this.#checkRollbackVariants(sql, target, await bundleOf(sql, row.bundle_hash));
      }
      const before = history.find((entry) => entry.version === target && entry.action === 'promote');
      await sql.exec(`UPDATE workflows SET live_${environment} = $2, updated_at = now() WHERE name = $1`, [
        name,
        target,
      ]);
      await sql.exec(
        `INSERT INTO workflow_promotions (tenant_id, promotion_id, name, version, environment, action, previous_version, actor, at)
         VALUES ($1, $2, $3, $4, $5, 'promote', $6, $7, $8)`,
        [
          tenantId,
          newId('prm', now),
          name,
          target,
          environment,
          before?.previous_version ?? null,
          auth.userId,
          now.toISOString(),
        ],
      );
      await sql.exec(
        `INSERT INTO workflow_promotions (tenant_id, promotion_id, name, version, environment, action, previous_version, actor, at)
         VALUES ($1, $2, $3, $4, $5, 'rollback', $6, $7, $8)`,
        [tenantId, newId('prm', now), name, current, environment, target, auth.userId, now.toISOString()],
      );
      // The target was deployed here before, so the record lists it already; writing it again keeps the record
      // what the registry says even if an earlier write was lost.
      const deploymentRecord = await writeDeploymentRecord(sql, this.#deps, tenantId, environment, signal);
      await recordAudit(sql, {
        tenantId,
        actor: auth.userId,
        action: 'workflow.rolled_back',
        subject: versionedRef(name, current),
        details: { environment, to: target, deploymentRecord },
        at: now,
      });
      const updated = await findWorkflow(sql, name);
      if (updated === undefined) throw notFound('The workflow');
      return updated;
    });
  }
}
