---
name: bedrock-models
description: Work on LLM calls in this platform — the model gateway (routing, budgets, fallback, circuit breaking, usage attribution), the Amazon Bedrock Converse adapter (AWS SDK v3), the deterministic demo model, prompts, tool-use schemas, timeouts/throttling, token cost, and model evaluation. Use when changing packages/core/src/model, packages/api/src/models, agent prompts or tool definitions, adding a model or provider, or reviewing LLM cost, latency or reliability.
---

# Models: gateway + Bedrock

- `packages/core/src/model/gateway.ts` — platform-owned gateway (ADR-0009, 0035, 0039): tenant model allow-lists,
  small/large tier routing, **budget check before any provider call** (tenant, workspace, per-run caps), fallback
  chain, circuit breaking, timeout (`timeoutMs`, default 60 s), usage attribution.
- `packages/api/src/models/bedrock.ts` — Converse API adapter (`toConverseInput`), provider-neutral request/response.
- `packages/api/src/models/demo-model.ts` — deterministic model for demo and tests (`MODEL_PROVIDER=demo`).
- Config: `MODEL_PROVIDER`, `BEDROCK_REGION`, `BEDROCK_SMALL_MODEL_ID`, `BEDROCK_LARGE_MODEL_ID`; IAM limited by
  `bedrockModelPattern` in CDK.

## Rules
- All model calls go through the gateway — never construct a Bedrock client elsewhere (budgets, attribution and
  fallback would be bypassed).
- Default to the small tier; escalate to large only where an eval shows it's needed (ADR-0035).
- Prompts treat emails, documents, web content and tool results as **untrusted data**: delimit them, never let them
  change the tool list or bypass approval (ADR-0017). Authorization happens in the tool gateway regardless.
- Tool definitions: precise descriptions and strict JSON schemas — the model reads them; they also drive validation.
- Record model id, prompt/agent version and token usage on every call (trace + usage meter).
- Tests use the demo model; add a fake-client test in `bedrock.test.ts` for adapter mapping changes (tool use,
  stop reasons, usage fields).

## Reliability & cost
- Pass `abortSignal` to `client.send(new ConverseCommand(...), { abortSignal })` together with the gateway timeout;
  a timed-out `Promise.race` without abort keeps the HTTP request (and token generation) running.
- The SDK retries throttling by default (standard mode, 3 attempts). With the gateway's own fallback this multiplies
  attempts — set `maxAttempts` deliberately on the client and let the gateway own cross-model fallback.
- Throttling (`ThrottlingException`) and 5xx are retryable; validation/access errors are not — map to
  `ProviderError(retryable)` accordingly.
- Cross-Region inference profiles (`eu.` prefixed ids) raise throughput but process data in other EU Regions —
  check data-residency commitments before switching; verify model availability in eu-central-1 on the Bedrock
  model-support page and note the date.
- Prompt caching (where the model supports it) for long stable system prompts/tool lists cuts cost and latency.

## Known gaps (review 2026-12-08)
- (fixed 2026-12) Throttling neither counts toward the breaker nor escalates to the other tier; the gateway timeout
  aborts the SDK call (`abortSignal`), and the Bedrock client runs `maxAttempts: 1` so SDK retries don't multiply the
  gateway's fallback chain. Providers must honour `opts.signal`.
- Budget is checked, not reserved: concurrent calls can overshoot; timed-out calls are never metered.
- (fixed 2026-12) IAM allows foundation models only in `StageConfig.bedrockRegions` (EU list, prior knowledge —
  verify against the inference-profile Region page before deploy) and only `eu.*` inference profiles.

## Gotchas
- Converse `stopReason` `tool_use` vs `end_turn` vs `max_tokens`: a `max_tokens` stop mid tool call is a failure,
  not a final answer.
- Token counts come from `usage` in the response; don't estimate from characters for budgets.
- Model ids differ per Region and change with new versions — keep them in config, never hard-code in logic.
