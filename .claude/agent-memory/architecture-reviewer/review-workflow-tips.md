---
name: review-workflow-tips
description: Practical how-to for reviewing this repo read-only — where deferred items live, how to synth without touching the repo, known environment quirks
metadata:
  type: reference
---

- **Deferred work is tracked in the docs, not in ADRs.** docs/05-engineering-documentation.md §6.4 ("Scale triggers")
  lists the Phase 2 items: WAF, TLS to the ALB, least-privilege DB role, queue-age alarm, SQS, per-tenant alarms.
  §5.1 has the SLOs and §5.2 the alarms. Phase 1 = MVP = "this POC" with ≤20 pilot tenants on real data, so a
  "Phase 2" item still applies to the MVP.
- **ADR text is compact.** Each ADR has Horizon/Decision/Risks/Reconsider-when sections, and you can read one quickly
  with `grep -v '^\s*$'`. ADR-0021 accepts plain HTTP between CloudFront and the ALB. ADR-0014 accepts that IAM only
  requires a TenantId tag on secrets, with STS session tags in Phase 2.
- **Read-only synth:** run `cd packages/infra && npx cdk synth -q -c stage=prod -o <scratchpad>/cdkout`. It needs no
  AWS account or Docker, and writing to the scratchpad keeps cdk.out out of the repo. GNU `timeout` is not installed
  (macOS).
- **Connectors are sandboxes** (`api/src/connectors/sandbox.ts`) with no real outbound HTTP yet. SSRF and egress
  findings stay latent until the first real connector lands. Re-check when it does, especially link-local
  169.254.170.2, the ECS credential endpoint.
- In OIDC mode the platform's HS256 tokens are not accepted (`services/auth.ts`). JWT_SECRET in the tasks is
  effectively dev-only.

Related: [[runtime-review-hotspots]]
