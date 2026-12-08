import { PlatformError } from '../errors';
import { parseJsonLoose, withTimeout } from '../util';
import {
  ProviderError,
  type ModelCatalogEntry,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type RoutingPolicy,
} from './types';

/**
 * Platform-owned model gateway. Owns: tenant model allow-lists, tier routing, fallback, circuit breaking,
 * budget enforcement and per-call cost attribution. Providers (Bedrock today; Bedrock Gateway once GA)
 * are adapters behind it, so the agent runtime never couples to a provider SDK.
 */
export interface ModelGatewayDeps {
  providers: ModelProvider[];
  catalog: ModelCatalogEntry[];
  routing: (tenantId: string) => Promise<RoutingPolicy>;
  /** remaining monthly budget in USD for the tenant */
  remainingBudgetUsd: (tenantId: string) => Promise<number>;
  /**
   * Tighter budgets set by the tenant inside its plan budget (ADR-0039): a workspace's monthly budget, a cap on one
   * run. Each entry is checked like the tenant budget: at or below zero, the call is refused before any provider call.
   */
  scopedBudgets?: (req: ModelRequest) => Promise<Array<{ scope: string; remainingUsd: number }>>;
  recordUsage: (req: ModelRequest, res: ModelResponse) => Promise<void>;
  now?: () => number;
  timeoutMs?: number;
  breaker?: { failureThreshold: number; cooldownMs: number };
}

interface BreakerState {
  failures: number;
  openUntil: number;
}

export class ModelGateway {
  private readonly breakers = new Map<string, BreakerState>();
  private readonly now: () => number;
  constructor(private readonly deps: ModelGatewayDeps) {
    this.now = deps.now ?? Date.now;
  }

  /** Ordered candidate chain: explicit model → preferred models of the tier → same-tier catalog → other tier. */
  route(req: ModelRequest, policy: RoutingPolicy): string[] {
    const allowed = (id: string) => !policy.allowedModels || policy.allowedModels.includes(id);
    const known = new Set(this.deps.catalog.map((m) => m.id));
    const chain: string[] = [];
    const push = (id: string | undefined) => {
      if (id && known.has(id) && allowed(id) && !chain.includes(id)) chain.push(id);
    };
    if (req.modelId) {
      if (!allowed(req.modelId)) throw new PlatformError('FORBIDDEN', `Model ${req.modelId} is not allowed for this tenant`);
      push(req.modelId);
    }
    for (const id of policy.preferred?.[req.tier] ?? []) push(id);
    for (const m of this.deps.catalog) if (m.tier === req.tier) push(m.id);
    const other = req.tier === 'small' ? 'large' : 'small';
    for (const id of policy.preferred?.[other] ?? []) push(id);
    for (const m of this.deps.catalog) if (m.tier === other) push(m.id);
    return chain;
  }

  private breakerOpen(modelId: string): boolean {
    const b = this.breakers.get(modelId);
    return Boolean(b && b.openUntil > this.now());
  }

  private recordFailure(modelId: string) {
    const cfg = this.deps.breaker ?? { failureThreshold: 3, cooldownMs: 30_000 };
    const b = this.breakers.get(modelId) ?? { failures: 0, openUntil: 0 };
    b.failures++;
    if (b.failures >= cfg.failureThreshold) {
      b.openUntil = this.now() + cfg.cooldownMs;
      b.failures = 0;
    }
    this.breakers.set(modelId, b);
  }

  private recordSuccess(modelId: string) {
    this.breakers.set(modelId, { failures: 0, openUntil: 0 });
  }

  breakerStatus(): Record<string, { open: boolean; failures: number }> {
    return Object.fromEntries([...this.breakers.entries()].map(([k, v]) => [k, { open: v.openUntil > this.now(), failures: v.failures }]));
  }

  async invoke(req: ModelRequest): Promise<ModelResponse> {
    const policy = await this.deps.routing(req.tenantId);
    const chain = this.route(req, policy);
    if (!chain.length) throw new PlatformError('NOT_CONFIGURED', 'No model available for this tenant and tier');

    // Budget is checked before any provider call: a tenant over budget cannot spend more, even on fallbacks.
    const remaining = await this.deps.remainingBudgetUsd(req.tenantId);
    if (remaining <= 0) {
      throw new PlatformError('BUDGET_EXCEEDED', 'Monthly model budget exhausted for this tenant', { retryable: false });
    }
    for (const b of (await this.deps.scopedBudgets?.(req)) ?? []) {
      if (b.remainingUsd <= 0) {
        throw new PlatformError('BUDGET_EXCEEDED', `Model budget exhausted for ${b.scope}`, { retryable: false, details: { scope: b.scope } });
      }
    }

    const attempts: ModelResponse['attempts'] = [];
    // Throttling is quota back-pressure, not a model fault: it does not trip the breaker, and it does not escalate to
    // the other tier (small → large would multiply cost exactly when the account is at its limit).
    let onlyThrottled = false;
    for (const modelId of chain) {
      const tier = this.deps.catalog.find((m) => m.id === modelId)?.tier;
      if (onlyThrottled && tier !== req.tier) {
        attempts.push({ modelId, skipped: 'not escalating tier after throttling' });
        continue;
      }
      if (this.breakerOpen(modelId)) {
        attempts.push({ modelId, skipped: 'circuit open' });
        continue;
      }
      const entry = this.deps.catalog.find((m) => m.id === modelId)!;
      const provider = this.deps.providers.find((p) => p.id === entry.provider);
      if (!provider) {
        attempts.push({ modelId, skipped: `provider ${entry.provider} not configured` });
        continue;
      }
      const started = this.now();
      const abort = new AbortController();
      try {
        const res = await withTimeout(
          provider.invoke(modelId, req, { signal: abort.signal }),
          this.deps.timeoutMs ?? 60_000,
          () => {
            abort.abort();
            return new ProviderError(`model ${modelId} timed out`, true, 'timeout');
          },
        );
        this.recordSuccess(modelId);
        const costUsd =
          (res.usage.inputTokens / 1_000_000) * entry.inputPerMTok + (res.usage.outputTokens / 1_000_000) * entry.outputPerMTok;
        const response: ModelResponse = {
          ...res,
          modelId,
          provider: provider.id,
          costUsd: Math.round(costUsd * 1e6) / 1e6,
          latencyMs: this.now() - started,
          fallbackUsed: attempts.length > 0,
          attempts: [...attempts, { modelId }],
        };
        if (req.responseSchema && res.toolCalls.length === 0) response.json = parseJsonLoose(res.text);
        await this.deps.recordUsage(req, response);
        return response;
      } catch (e) {
        if (e instanceof ProviderError && !e.retryable) {
          throw new PlatformError('BAD_REQUEST', `Model request rejected by ${modelId}: ${e.message}`);
        }
        const throttled = e instanceof ProviderError && e.kind === 'throttled';
        if (!throttled) this.recordFailure(modelId);
        onlyThrottled = throttled && (attempts.length === 0 || onlyThrottled);
        attempts.push({ modelId, error: (e as Error).message });
      }
    }
    throw new PlatformError('MODEL_UNAVAILABLE', `All candidate models failed (${chain.join(', ')})`, {
      retryable: true,
      details: attempts,
    });
  }
}
