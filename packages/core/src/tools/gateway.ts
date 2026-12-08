import { PlatformError } from '../errors';
import { validateJsonSchema } from '../jsonschema';
import type { AuthzRequest, PolicyDecision } from '../policy';
import { hashOf, redactSecrets, scrubKnownSecrets, withTimeout } from '../util';
import { egressTarget, type EgressTarget } from './egress';
import { ConnectorError, type ResolvedTool, type ToolCall, type ToolResult } from './types';

/**
 * Tool gateway: the single policy enforcement point (PEP) between any principal (agent, workflow run, user)
 * and an external system. Order of checks is deliberate:
 *   resolve → principal/tenant guard → agent allow-list → input schema → policy decision (fail closed)
 *   → egress rules (fail closed) → approval binding → idempotency ledger → rate limit → credential broker
 *   → execute (timeout) → output schema → redact → ledger + audit + usage.
 * The model never sees credentials; the gateway never trusts the model's reasoning about permission.
 */

export interface ApprovalLookup {
  id: string;
  status: 'pending' | 'approved' | 'rejected' | 'expired' | 'executed' | 'failed';
}

export interface LedgerEntry {
  tenantId: string;
  idempotencyKey: string;
  toolRef: string;
  connectionId: string;
  inputHash: string;
  /** pending = reserved before execution (another invocation with this key is in flight) */
  status: 'pending' | 'succeeded' | 'failed';
  output?: unknown;
  error?: { code: string; message: string };
  decision?: PolicyDecision;
  principal: { type: string; id: string };
  durationMs: number;
}

/** What the tenant's egress rules say about one call's destinations. */
export interface EgressVerdict {
  /** enforce: unlisted destinations are refused. monitor: they are allowed and recorded (the "discover" phase). */
  mode: 'enforce' | 'monitor';
  /** destinations no rule admits */
  unlisted: string[];
}

export interface ToolGatewayDeps {
  resolve(tenantId: string, toolRef: string): Promise<ResolvedTool | null>;
  /** May throw (policy store down): the gateway treats any failure as deny. */
  decide(req: AuthzRequest): Promise<PolicyDecision>;
  approvals: {
    find(tenantId: string, actionHash: string, approvalId?: string): Promise<ApprovalLookup | null>;
    request(input: {
      tenantId: string;
      actionHash: string;
      call: Omit<ToolCall, 'approvalId'>;
      tool: { connector: string; action: string; risk: string; name: string };
      decision: PolicyDecision;
    }): Promise<{ id: string }>;
    markExecuted(tenantId: string, approvalId: string, result: { ok: boolean; output?: unknown; error?: string }): Promise<void>;
  };
  ledger: {
    get(tenantId: string, idempotencyKey: string): Promise<LedgerEntry | null>;
    /**
     * Atomically reserves the key before anything executes (insert a pending entry). Returns false when another
     * invocation holds it, so concurrent paths (API approval decision + engine resume, retries) never both execute.
     * Implementations may let a stale reservation (crashed executor) be taken over after a timeout.
     */
    reserve(entry: Omit<LedgerEntry, 'status' | 'output' | 'error' | 'durationMs'>): Promise<boolean>;
    /** Completes a reservation (pending → succeeded/failed). */
    put(entry: LedgerEntry): Promise<void>;
    /** Drops a reservation when nothing was executed (credentials unavailable, retryable failure before effect). */
    release(tenantId: string, idempotencyKey: string): Promise<void>;
  };
  /** Credential broker: returns short-lived/decrypted credentials for one call; never persisted by the gateway. */
  credentials(tenantId: string, secretRef: string | null): Promise<Record<string, string>>;
  execute(
    tool: ResolvedTool,
    input: Record<string, unknown>,
    credential: Record<string, string>,
    opts: { idempotencyKey: string; tenantId: string },
  ): Promise<unknown>;
  allowRate?(tenantId: string, toolRef: string): Promise<boolean>;
  /** Tenant egress rules for run-time destinations (ADR-0036). May throw: the gateway then refuses the call. */
  egress?(tenantId: string, target: EgressTarget): Promise<EgressVerdict>;
  audit(e: { tenantId: string; action: string; outcome: string; actor: { type: string; id: string }; resourceId?: string; details: unknown; correlationId?: string }): Promise<void>;
  usage(e: { tenantId: string; toolRef: string; call: ToolCall; durationMs: number; status: string }): Promise<void>;
  now?: () => number;
}

/**
 * Binds an approval to one exact call instance: same tenant, tool, connection, input AND idempotency key.
 * Two identical refunds requested by two different runs are two approvals, never one.
 */
export function actionHash(call: Pick<ToolCall, 'tenantId' | 'toolRef' | 'input' | 'idempotencyKey'>, connectionId: string): string {
  return hashOf({ tenantId: call.tenantId, toolRef: call.toolRef, connectionId, input: call.input, key: call.idempotencyKey });
}

/** Result of a dry run: what would happen if the call were made now. */
export interface ToolPreview {
  toolRef: string;
  outcome: 'would_execute' | 'would_require_approval' | 'denied' | 'invalid';
  risk?: ResolvedTool['action']['risk'];
  decision?: PolicyDecision;
  reason?: string;
  errors?: string[];
}

export class ToolGateway {
  private readonly now: () => number;
  constructor(private readonly deps: ToolGatewayDeps) {
    this.now = deps.now ?? Date.now;
  }

  /** Policy decision for a call; any error in the policy path is a deny (fail closed). */
  private async decide(call: Pick<ToolCall, 'tenantId' | 'principal' | 'input' | 'context'>, tool: ResolvedTool): Promise<PolicyDecision> {
    const authz: AuthzRequest = {
      tenantId: call.tenantId,
      principal: { type: call.principal.type, id: call.principal.id, attrs: { ...call.principal.attrs, tenantId: call.principal.tenantId } },
      action: { id: `${tool.connector.id}.${tool.action.id}`, groups: [tool.connector.id, `risk:${tool.action.risk}`] },
      resource: { type: 'Connection', id: tool.connection.id, attrs: { tenantId: call.tenantId, connector: tool.connector.id, name: tool.connection.name } },
      context: { ...(call.context ?? {}), input: call.input, risk: tool.action.risk },
    };
    try {
      return await this.deps.decide(authz);
    } catch (e) {
      return { effect: 'deny', matched: [], reasons: [`policy service unavailable, failing closed: ${(e as Error).message}`], errors: [String(e)] };
    }
  }

  /**
   * Egress check for actions with a run-time destination. Returns a refusal reason, or null to continue.
   * Approvals do not override it: an approver cannot send data where the tenant's rules do not allow.
   */
  private async egressCheck(
    call: Pick<ToolCall, 'tenantId' | 'input'>,
    tool: ResolvedTool,
    onUnlisted?: (target: EgressTarget, unlisted: string[]) => Promise<void>,
  ): Promise<{ reason: string; channel: string; destinations: string[] } | null> {
    const target = egressTarget(tool, call.input);
    if (!target || !this.deps.egress) return null;
    const refuse = (reason: string, destinations = target.destinations) => ({ reason, channel: target.channel, destinations });
    if (target.invalid) return refuse(`egress refused: ${target.invalid}`);
    if (!target.destinations.length) return refuse(`egress refused: no ${target.channel} destination in the request`);
    let verdict: EgressVerdict;
    try {
      verdict = await this.deps.egress(call.tenantId, target);
    } catch (e) {
      return refuse(`egress rules unavailable, failing closed: ${(e as Error).message}`);
    }
    if (!verdict.unlisted.length) return null;
    if (verdict.mode === 'enforce') {
      return refuse(`egress to ${verdict.unlisted.join(', ')} (${target.channel}) is not allowed by this tenant's egress rules`, verdict.unlisted);
    }
    if (onUnlisted) await onUnlisted(target, verdict.unlisted);
    return null;
  }

  /**
   * Dry run (the editor's "test step"): the same tenant, tool, grant, input-schema and policy checks as invoke(),
   * and nothing after them: no approval is created, no ledger entry is written, no credentials are read and no
   * external call is made.
   */
  async preview(call: Pick<ToolCall, 'tenantId' | 'principal' | 'toolRef' | 'input' | 'context'>): Promise<ToolPreview> {
    const toolRef = call.toolRef;
    if (call.principal.tenantId !== call.tenantId) return { toolRef, outcome: 'denied', reason: 'principal does not belong to this tenant' };
    const tool = await this.deps.resolve(call.tenantId, toolRef);
    if (!tool) return { toolRef, outcome: 'denied', reason: `unknown tool "${toolRef}" for this tenant` };
    const risk = tool.action.risk;
    if (call.principal.type === 'Agent' && !((call.principal.attrs.allowedTools as string[] | undefined) ?? []).includes(toolRef)) {
      return { toolRef, risk, outcome: 'denied', reason: `tool "${toolRef}" is not granted to this agent` };
    }
    const inputCheck = validateJsonSchema(tool.action.inputSchema, call.input);
    if (!inputCheck.ok) return { toolRef, risk, outcome: 'invalid', errors: inputCheck.errors };
    const decision = await this.decide(call, tool);
    if (decision.effect !== 'deny') {
      const egress = await this.egressCheck(call, tool);
      if (egress) return { toolRef, risk, outcome: 'denied', decision, reason: egress.reason };
    }
    const outcome = decision.effect === 'deny' ? 'denied' : decision.effect === 'require_approval' ? 'would_require_approval' : 'would_execute';
    return { toolRef, risk, outcome, decision, reason: decision.reasons.join('; ') || undefined };
  }

  async invoke(call: ToolCall): Promise<ToolResult> {
    const actor = { type: call.principal.type, id: call.principal.id };
    const audit = (action: string, outcome: string, details: unknown, resourceId?: string) =>
      this.deps.audit({ tenantId: call.tenantId, action, outcome, actor, resourceId, details, correlationId: call.correlationId });

    if (call.principal.tenantId !== call.tenantId) {
      await audit('tool.denied', 'denied', { toolRef: call.toolRef, reason: 'principal tenant mismatch' });
      return { status: 'denied', reason: 'principal does not belong to this tenant' };
    }
    const tool = await this.deps.resolve(call.tenantId, call.toolRef);
    if (!tool) {
      await audit('tool.denied', 'denied', { toolRef: call.toolRef, reason: 'unknown tool or connection' });
      return { status: 'denied', reason: `unknown tool "${call.toolRef}" for this tenant` };
    }
    if (call.principal.type === 'Agent') {
      const allowed = (call.principal.attrs.allowedTools as string[] | undefined) ?? [];
      if (!allowed.includes(call.toolRef)) {
        await audit('tool.denied', 'denied', { toolRef: call.toolRef, reason: 'not in agent definition' }, tool.connection.id);
        return { status: 'denied', reason: `tool "${call.toolRef}" is not granted to this agent` };
      }
    }
    const inputCheck = validateJsonSchema(tool.action.inputSchema, call.input);
    if (!inputCheck.ok) {
      return { status: 'error', code: 'VALIDATION_FAILED', message: `input rejected: ${inputCheck.errors.join('; ')}`, retryable: false };
    }

    const hash = actionHash(call, tool.connection.id);
    const policyAction = `${tool.connector.id}.${tool.action.id}`;
    const decision = await this.decide(call, tool);
    if (decision.effect === 'deny') {
      await audit('tool.denied', 'denied', { toolRef: call.toolRef, action: policyAction, decision }, tool.connection.id);
      return { status: 'denied', reason: decision.reasons.join('; '), decision };
    }

    // Egress: checked before an approval is requested (nobody is asked to approve a call that cannot be sent)
    // and again when the approved call executes (rules may have changed while it waited).
    const egressRefusal = await this.egressCheck(call, tool, (target, unlisted) =>
      audit('egress.unlisted', 'success', { toolRef: call.toolRef, channel: target.channel, destinations: unlisted, mode: 'monitor' }, tool.connection.id),
    );
    if (egressRefusal) {
      await audit('egress.denied', 'denied', { toolRef: call.toolRef, ...egressRefusal }, tool.connection.id);
      return { status: 'denied', reason: egressRefusal.reason, decision, code: 'EGRESS_DENIED' };
    }

    let approvalId: string | undefined;
    let idempotencyKey = call.idempotencyKey;
    if (decision.effect === 'require_approval') {
      const existing = await this.deps.approvals.find(call.tenantId, hash, call.approvalId);
      if (!existing) {
        const { approvalId: _ignored, ...frozen } = call;
        const created = await this.deps.approvals.request({
          tenantId: call.tenantId,
          actionHash: hash,
          call: frozen,
          tool: { connector: tool.connector.id, action: tool.action.id, risk: tool.action.risk, name: tool.action.name },
          decision,
        });
        await audit('tool.approval_requested', 'pending', { toolRef: call.toolRef, approvalId: created.id, decision }, tool.connection.id);
        return { status: 'pending_approval', approvalId: created.id, decision };
      }
      if (existing.status === 'pending') return { status: 'pending_approval', approvalId: existing.id, decision };
      if (existing.status === 'approved' || existing.status === 'executed' || existing.status === 'failed') {
        // Execute exactly the frozen action that was approved; the ledger key is bound to the approval.
        approvalId = existing.id;
        idempotencyKey = `approval:${existing.id}`;
        if (existing.status === 'failed') {
          return { status: 'error', code: 'TOOL_FAILED', message: 'approved action previously failed', retryable: false };
        }
      } else {
        await audit('tool.denied', 'denied', { toolRef: call.toolRef, reason: `approval ${existing.status}` }, tool.connection.id);
        return { status: 'denied', reason: `approval ${existing.id} was ${existing.status}`, decision };
      }
    }

    const inFlight = (): ToolResult => ({ status: 'error', code: 'CONFLICT', message: 'the same action is already executing', retryable: true });
    const prior = await this.deps.ledger.get(call.tenantId, idempotencyKey);
    if (prior) {
      if (prior.inputHash !== hash) {
        return { status: 'error', code: 'CONFLICT', message: 'idempotency key reused with a different request', retryable: false };
      }
      if (prior.status === 'pending') return inFlight();
      if (prior.status === 'succeeded') {
        return { status: 'ok', output: prior.output, invocationId: idempotencyKey, replayed: true, decision };
      }
      return { status: 'error', code: prior.error?.code ?? 'TOOL_FAILED', message: prior.error?.message ?? 'previously failed', retryable: false };
    }

    if (this.deps.allowRate && !(await this.deps.allowRate(call.tenantId, call.toolRef))) {
      return { status: 'error', code: 'QUOTA_EXCEEDED', message: `rate limit for ${call.toolRef}`, retryable: true };
    }

    // Reserve before reading credentials or executing: check-then-act on the ledger alone lets two concurrent
    // invocations with the same key both run the side effect.
    const reserved = await this.deps.ledger.reserve({ tenantId: call.tenantId, idempotencyKey, toolRef: call.toolRef, connectionId: tool.connection.id, inputHash: hash, decision, principal: actor });
    if (!reserved) return inFlight();

    // Credentials are fetched for this call only. If the secret store fails, nothing is sent and no ledger entry is
    // written, so the call can still execute on a later retry once the store is back (fail closed, not failed forever).
    let credential: Record<string, string>;
    try {
      credential = await this.deps.credentials(call.tenantId, tool.connection.secretRef);
    } catch (e) {
      const permanent = e instanceof PlatformError && (e.code === 'NOT_FOUND' || e.code === 'FORBIDDEN');
      const message = `credentials unavailable, call not executed: ${(e as Error).message}`;
      await this.deps.ledger.release(call.tenantId, idempotencyKey);
      await audit('tool.failed', 'error', { toolRef: call.toolRef, code: 'CREDENTIALS_UNAVAILABLE', message, retryable: !permanent }, tool.connection.id);
      return { status: 'error', code: 'TOOL_FAILED', message, retryable: !permanent };
    }
    const secretValues = Object.values(credential);

    const started = this.now();
    let output: unknown;
    try {
      output = await withTimeout(
        this.deps.execute(tool, call.input, credential, { idempotencyKey, tenantId: call.tenantId }),
        tool.action.timeoutMs ?? 30_000,
        () => new ConnectorError(`${call.toolRef} timed out`, true, 'TIMEOUT'),
      );
    } catch (e) {
      const retryable = e instanceof ConnectorError ? e.retryable : false;
      const code = e instanceof ConnectorError ? e.code : 'TOOL_FAILED';
      // Connector errors can echo request details; scrub credential values before ledger, audit, traces or the model.
      const message = scrubKnownSecrets((e as Error).message, secretValues);
      const durationMs = this.now() - started;
      if (!retryable) {
        await this.deps.ledger.put({
          tenantId: call.tenantId,
          idempotencyKey,
          toolRef: call.toolRef,
          connectionId: tool.connection.id,
          inputHash: hash,
          status: 'failed',
          error: { code, message },
          decision,
          principal: actor,
          durationMs,
        });
        if (approvalId) await this.deps.approvals.markExecuted(call.tenantId, approvalId, { ok: false, error: message });
      } else {
        // Retryable: treated as not executed, so the next attempt may run it (connectors receive the idempotency key).
        await this.deps.ledger.release(call.tenantId, idempotencyKey);
      }
      await audit('tool.failed', 'error', { toolRef: call.toolRef, code, message, retryable }, tool.connection.id);
      await this.deps.usage({ tenantId: call.tenantId, toolRef: call.toolRef, call, durationMs, status: 'error' });
      return { status: 'error', code, message, retryable };
    }

    const safeOutput = scrubKnownSecrets(redactSecrets(output), secretValues);
    if (tool.action.outputSchema) {
      const outCheck = validateJsonSchema(tool.action.outputSchema, safeOutput);
      if (!outCheck.ok) {
        // The effect happened: record it as failed so a retry can never execute it a second time.
        await this.deps.ledger.put({ tenantId: call.tenantId, idempotencyKey, toolRef: call.toolRef, connectionId: tool.connection.id, inputHash: hash, status: 'failed', error: { code: 'OUTPUT_INVALID', message: outCheck.errors.join('; ') }, decision, principal: actor, durationMs: this.now() - started });
        await audit('tool.failed', 'error', { toolRef: call.toolRef, code: 'OUTPUT_INVALID', errors: outCheck.errors }, tool.connection.id);
        return { status: 'error', code: 'OUTPUT_INVALID', message: `connector returned invalid output: ${outCheck.errors.join('; ')}`, retryable: false };
      }
    }
    const durationMs = this.now() - started;
    await this.deps.ledger.put({
      tenantId: call.tenantId,
      idempotencyKey,
      toolRef: call.toolRef,
      connectionId: tool.connection.id,
      inputHash: hash,
      status: 'succeeded',
      output: safeOutput,
      decision,
      principal: actor,
      durationMs,
    });
    if (approvalId) await this.deps.approvals.markExecuted(call.tenantId, approvalId, { ok: true, output: safeOutput });
    await audit('tool.invoked', 'success', { toolRef: call.toolRef, action: policyAction, approvalId, decision, durationMs }, tool.connection.id);
    await this.deps.usage({ tenantId: call.tenantId, toolRef: call.toolRef, call, durationMs, status: 'ok' });
    return { status: 'ok', output: safeOutput, invocationId: idempotencyKey, replayed: false, decision };
  }
}
