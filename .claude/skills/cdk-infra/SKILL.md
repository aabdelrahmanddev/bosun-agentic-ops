---
name: cdk-infra
description: Change or review the AWS CDK infrastructure in packages/infra (VPC, ECS Fargate API/worker, Aurora Serverless v2, ALB, CloudFront, S3, KMS, Secrets Manager, Cognito, CloudWatch alarms) following CDK and Well-Architected best practices, with assertion tests and synth. Use for any infra/IaC change, new AWS resource, IAM permission, alarm, stage config, or "is the infra production-ready".
---

# CDK infrastructure

Stack: `packages/infra/lib/platform-stack.ts`; stages in `lib/config.ts` (`STAGES.dev|prod`); entry `bin/app.ts`;
tests `test/platform-stack.test.ts` (synth both stages, `Template` assertions). ADRs 0021 (runtime), 0022
(eu-central-1), 0027 (IAM for agents), 0031 (Aurora). Deploy guide: `docs/DEPLOYMENT.md`.

## Rules
- **Never run `cdk deploy`/`npm run deploy` or anything against a real AWS account unless the user explicitly asks
  in this session.** `npm run synth` and tests need no credentials.
- Every behavioural infra change gets an assertion in `platform-stack.test.ts` (for both stages if they differ).
- Stage differences live in `config.ts`, not `if (stage === 'prod')` scattered through the stack.
- Least privilege: grant via construct methods (`bucket.grantRead(role)`, `secret.grantRead`) scoped to prefixes /
  tenant paths; Bedrock invoke limited by model ARN pattern. No `*` actions on `*` resources.
- Stateful resources (Aurora, S3, KMS): `RemovalPolicy.RETAIN` (or SNAPSHOT) in prod; deletion protection; never
  change a logical id of a stateful resource (renaming a construct id replaces the database).
- Encryption with the CMK, TLS enforced (`enforceSSL`, `rds.force_ssl`), public access blocked, ALB only reachable
  from CloudFront (prefix list) and with WAF where configured.
- Observability: alarms on symptoms (5xx rate, p99 latency, queue/oldest work item age, Aurora ACU at max, task
  restarts) → SNS. Log retention set explicitly (cost).
- ARM64 Fargate, right-sized tasks, ECS deployment circuit breaker with rollback.

## Recommended additions (not yet in repo — propose before adding deps)
- `cdk-nag` with `AwsSolutionsChecks` applied in `bin/app.ts` and a test that fails on unsuppressed errors;
  suppressions need a written reason.
- Separate stateful and stateless stacks so app redeploys can never touch the database.

## Known gaps (review 2026-12-08)
- CloudFront → ALB is HTTP:80 guarded by an origin header secret; with real pilot data prefer VPC origins (internal
  ALB) or HTTPS to the ALB. Verify VPC-origin support in eu-central-1 before proposing it.
- (fixed 2026-12) Worker has a container health check (loopback `/healthz` fed by claim liveness), emits
  `AgenticPlatform/QueueAgeSeconds` (EMF), alarms on it and scales out on it; `/healthz` is shallow, `/readyz` checks
  the DB. Remaining: worker concurrency is still a fixed batch per tick, not slots.

## Gotchas
- Inspect the synthesized template, not just the TS: `npx cdk synth -c stage=prod -o <scratch dir>` keeps the repo
  clean and shows rendered health checks, listeners and secret references.
- `cdk synth` output goes to `cdk.out/` (gitignored); diff with `npx cdk diff` only when credentials exist.
- Aurora engine versions are Region-specific — check availability before bumping `auroraPostgresVersion`.
- CloudFront-scope WAF ACLs must be in us-east-1 (passed in by ARN).
- Changing a security group description or a VPC CIDR forces replacement.
