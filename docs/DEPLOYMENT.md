# Deployment guide

> Status: the local and docker-compose paths are exercised. The AWS path below matches the CDK app in
> `packages/infra` (synthesized and assertion-tested), but **was not deployed to a real AWS account during this
> work**: treat the first deployment as a validation exercise and expect to adjust Region-specific values (Aurora engine
> version, Bedrock model ids).

## 1. Local development (no AWS, no Docker)

For a demo or a recording, `npm run demo` (fully offline) or `npm run demo:aws` (local AWS emulator) does everything
below in one command; see [DEMO.md](DEMO.md).

```bash
npm install
```

```bash
npm run build -w @platform/web
```

```bash
npm run dev:api
```

Open http://localhost:8080 and choose a demo identity. Embedded PGlite (in memory; set `PGLITE_DATA_DIR` to persist),
demo model, sandboxed connectors, two seeded tenants. Tests:

```bash
npm test
```

```bash
npm run typecheck
```

## 2. docker-compose (real PostgreSQL, separate API and worker processes)

```bash
docker compose up --build
```

http://localhost:8080. Services: `postgres` (17), `api` (`ROLE=api`, migrates and seeds), `worker` (`ROLE=worker`).
Set `MODEL_PROVIDER=bedrock` plus AWS credentials and `BEDROCK_*` model ids in `docker-compose.yml` to use Bedrock.

To send Secrets Manager and S3 calls to a local emulator (moto server) instead of the database and local disk:

```bash
docker compose -f docker-compose.yml -f docker-compose.aws.yml up --build
```

This override was not run while preparing the demo (Docker isn't installed on the machine used); the equivalent
no-Docker path, `npm run demo:aws`, was run and rehearsed.

## 3. AWS

### 3.1 Prerequisites

- AWS account and credentials for the target account (admin for the first bootstrap).
- Docker with ARM64 build support (native on Apple silicon/Graviton; on x86 enable buildx/QEMU), because tasks run on
  Fargate ARM64. Alternatively build and push the image yourself and pass `-c imageUri=…`.
- **Bedrock model access** in the Region for the models you will use (Bedrock console → model access). In EU Regions
  some models are invoked through cross-Region inference profiles (ids prefixed `eu.`); set
  `-c bedrockSmallModelId=…` / `-c bedrockLargeModelId=…` accordingly. The task role allows
  `foundation-model/<bedrockModelPattern>` (default `amazon.nova-*`) and the account's inference profiles.
- Check the Aurora PostgreSQL version available in the Region and pass it if it differs from the default (16.13):

```bash
aws rds describe-db-engine-versions --engine aurora-postgresql --region eu-central-1 --query "DBEngineVersions[].EngineVersion"
```

### 3.2 Build and deploy (dev stage)

```bash
npm ci
```

```bash
npm run build -w @platform/web
```

```bash
cd packages/infra && npx cdk bootstrap aws://<ACCOUNT_ID>/eu-central-1
```

```bash
cd packages/infra && npx cdk deploy -c stage=dev
```

The deploy builds the container image from the repository `Dockerfile`, pushes it to the CDK asset repository, uploads
the SPA to S3 and creates the stack `AgenticPlatform-dev`. Outputs: `Url`, `UserPoolId`, `ClusterName`,
`OpsTaskDefinition`, `AppSubnets`, `AppSecurityGroup`, `DocumentsBucket`, `AlarmTopic`.

Database migrations run automatically when API/worker tasks start (advisory-locked; safe with several tasks). The ops
task runs them explicitly, for example before a release with an expand step:

```bash
aws ecs run-task --cluster <ClusterName> --task-definition <OpsTaskDefinition> --launch-type FARGATE --network-configuration "awsvpcConfiguration={subnets=[<subnet-a>,<subnet-b>],securityGroups=[<AppSecurityGroup>],assignPublicIp=DISABLED}"
```

### 3.3 Create the first organization and owner

Run the `provision` CLI as a one-off task (command override on the ops task):

```bash
aws ecs run-task --cluster <ClusterName> --task-definition <OpsTaskDefinition> --launch-type FARGATE --network-configuration "awsvpcConfiguration={subnets=[<subnet-a>,<subnet-b>],securityGroups=[<AppSecurityGroup>],assignPublicIp=DISABLED}" --overrides '{"containerOverrides":[{"name":"ops","command":["node","packages/api/dist/provision.js","--name","Hanse Freight Forwarding GmbH","--slug","hanse-freight","--plan","enterprise","--owner-email","owner@example.com","--owner-name","Owner Name"]}]}'
```

Create the same person in Cognito (self sign-up is disabled; the email must be verified because it is the join key):

```bash
aws cognito-idp admin-create-user --user-pool-id <UserPoolId> --username owner@example.com --user-attributes Name=email,Value=owner@example.com Name=email_verified,Value=true
```

Open the `Url` output, choose *Sign in*, complete the Cognito hosted UI (temporary password → new password, optional
TOTP MFA). The owner can then invite members in the UI (each invitee also needs a Cognito user or a federated IdP).

### 3.4 Production stage

```bash
cd packages/infra && npx cdk deploy -c stage=prod -c imageUri=<account>.dkr.ecr.eu-central-1.amazonaws.com/agentic-platform:<git-sha> -c alarmEmail=ops@example.com -c cloudFrontPrefixListId=<pl-id> -c domainName=app.example.com -c certificateArn=<acm-arn-in-us-east-1> -c webAclArn=<waf-acl-arn-in-us-east-1>
```

| Context key | Purpose |
|---|---|
| `stage` | `dev` or `prod` sizing (see `lib/config.ts`) |
| `region` | default `eu-central-1` |
| `imageUri` | prebuilt image (recommended for prod: immutable tag = git SHA) |
| `alarmEmail` | subscribe to the alarm topic |
| `cloudFrontPrefixListId` | restrict the ALB security group to CloudFront origin-facing IPs (find it with `aws ec2 describe-managed-prefix-lists --filters Name=prefix-list-name,Values=com.amazonaws.global.cloudfront.origin-facing`) |
| `domainName`, `certificateArn` | custom domain with TLS 1.2+ (ACM certificate in us-east-1); add a DNS alias to the distribution |
| `webAclArn` | AWS WAF web ACL (CLOUDFRONT scope, us-east-1) |
| `auroraPostgresVersion` | engine version available in the Region |
| `bedrockModelPattern`, `bedrockSmallModelId`, `bedrockLargeModelId` | model access and routing |
| `extraCallbackUrls` | e.g. `http://localhost:5173/auth/callback` to develop the SPA against Cognito |

`prod` sets deletion protection, retains data on stack deletion (Aurora snapshot), two NAT gateways, interface
endpoints, a reader instance, 14-day backups and 365-day log retention.

### 3.5 Updating

Build a new image, run expand migrations (ops task), deploy (`cdk deploy`; ECS rolling deploy with circuit breaker and
automatic rollback), then ship contract migrations in a later release.

### 3.6 Tear down

```bash
cd packages/infra && npx cdk destroy -c stage=dev
```

`dev` deletes data with the stack. `prod` retains buckets, keys and a final Aurora snapshot by design.

## 4. Troubleshooting

| Symptom | Likely cause | Fix |
|---|---|---|
| Tasks restart, health check fails | DB unreachable or migration error | CloudWatch log group `ApiLogs`/`WorkerLogs`; check security group and the Aurora endpoint secret |
| `self-signed certificate in certificate chain` to Aurora | CA bundle missing | Image sets `NODE_EXTRA_CA_CERTS` to the RDS bundle; rebuild the image if you changed the Dockerfile |
| `AccessDeniedException` from Bedrock | model access not granted, model id not covered by `bedrockModelPattern`, or an inference-profile id is required in the Region | grant model access; adjust context values |
| Cognito "redirect_mismatch" | callback URL differs from `https://<domain>/auth/callback` | use the `Url` output or add `extraCallbackUrls` |
| 403 "Forbidden" when calling the ALB directly | expected: only requests via CloudFront carry the origin secret | use the CloudFront URL |
| 401 "email not verified" | Cognito user without `email_verified=true` | set the attribute or verify the email |
| 429 `QUOTA_EXCEEDED` | tenant limits | raise `tenant_limits` for the tenant (audited control-plane change) |
