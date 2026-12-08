# ADR-0017: Prompt-injection containment by construction, not by detection

- **Status:** Accepted (2026-12-07)
- **Horizon:** Long-term: Bedrock Guardrails as an additional input/output filter; red-team evaluation suites.

## Context
Manifests, emails and documents are attacker-controllable. Detection classifiers are probabilistic.

## Decision
Untrusted content is passed as delimited data, never instructions; agents only see tools granted in their published
spec; every call passes the PDP; destructive actions need approval; outputs are schema-validated before workflows use
them; denials are returned to the model as observations. Detection (guardrails) can be added as defence in depth.

## Alternatives considered
Rely on a guardrail model to detect injections (bypassable); strip suspicious text (lossy, bypassable).

## Consequences
+ An injected instruction can at most cause a *permitted* action, and destructive ones still need a human.
− Over-permissive tenant policies remain a risk: baseline approval and simulator mitigate.

## Requirements
- untrusted documents and e-mails never authorize actions

## Risks
- exfiltration through allowed tools (e.g. e-mail)
- subtle manipulation of an agent's recommendation

## Reconsider when
- detection (e.g. Bedrock Guardrails) reaches an acceptable false-positive rate as an additional layer
- outbound content policies on e-mail and chat connectors are needed
