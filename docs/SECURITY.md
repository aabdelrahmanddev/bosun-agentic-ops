# Security

The threat model of Bosun **as built**, not as designed. For each threat: what stops it in the code and
infrastructure today, where that control lives, and which test proves it. Controls that the design calls for but
that are not built yet are listed separately at the end, each with its backlog item.

Last updated: 2026-12-14. Nothing here has been exercised against AWS yet (`docs/BLOCKED.md`, B-01): every
"proven by" below is a local test or a `cdk synth` assertion, not a probe against a deployed stage.

The design's threat model is `SYSTEM_DESIGN.md` §9.5; decisions that changed it are in `docs/DECISIONS.md`.

## Trust boundaries

| Boundary | Who is on each side | What crosses it | What checks it |
|---|---|---|---|
| Browser → control plane | A signed-in user; the cell account | HTTPS through CloudFront to an internal load balancer | Cognito access token, verified on every request |
| Control plane → pool account | Cell task role; the pool's `deployer`, `starter`, `reader` roles | `sts:AssumeRole` with session tags | Trust policy: source account, exact task role ARN, required tags |
| Step Functions → executor → agent host | Pool account; the tenant's agent runtime | A run context signed with KMS, naming tenant, environment, run and lane | Signature, expiry, lane and tenant checked before anything loads |
| Agent or executor → gateway | Agent host or executor; AgentCore Gateway of one tenant environment | MCP tool calls with a lane token | Gateway inbound auth, Policy in AgentCore, request interceptor |
| Gateway → company system | The tenant's gateway; the sandbox TMS, Slack, mail | The tool call, with an idempotency key | Credential from AgentCore Identity's vault; ledger entry first |
| Webhook sender → control plane | An external system | A trigger request | HMAC over timestamp and raw body, replay window, per-endpoint secret |

## Threats and controls

### Spoofing

| Threat | Control as built | Where | Proven by |
|---|---|---|---|
| A request claims another user or tenant | Cognito **access** token verified with `jose`: RS256 only, issuer, expiry, `token_use=access`, `client_id`. The tenant comes from the user's membership in the registry, reloaded on every request; nothing in a body names a tenant | `services/control-plane/src/http/auth.ts` | `services/control-plane/test/auth*.test.ts` |
| A forged webhook starts a run | HMAC-SHA256 over `timestamp.` plus the raw body, constant-time compare, replay window, a secret per endpoint kept only in Secrets Manager (the registry holds its name; a missing or mismatched secret refuses the delivery, D-028); the tenant comes from the endpoint id | `services/control-plane/src/modules/runs/webhook.ts`, `services/control-plane/src/adapters/aws/webhook-secrets.ts` | `services/control-plane/test/webhook*.test.ts` |
| A forged or replayed run context drives an agent | Run contexts are signed with a KMS key that only the executor can use for signing; the agent host verifies signature, expiry, the `agent` lane and the tenant of its own deployment before loading the bundle | `libs/core/src/run-context.ts`, `agents/host/src/handler.ts` | `libs/core/test/tokens.test.ts`, `agents/host/test/*` |
| A forged approval releases a held action | Approval tokens are signed with a KMS key, bound to the action hash (tool, input, idempotency key, connection), single-use through a nonce burned in the tenant's ledger | `libs/core/src/approvals.ts`, `services/interceptor/src/request.ts` | `libs/core/test/approvals*.test.ts`, `services/interceptor/test/*` |
| The control plane is tricked into acting in another account (confused deputy) | Every cross-account trust names the source account and the exact control-plane task role ARN; `starter` and `reader` refuse a session without their tenant tags | `infra/lib/pool-stack.ts`, `infra/lib/tenant-stack.ts` | `infra/test/isolation.test.ts` |

### Tampering

| Threat | Control as built | Where | Proven by |
|---|---|---|---|
| An approved action is changed before it runs | The approval binds to the action hash; the interceptor recomputes it from the call it sees and refuses a mismatch | `libs/core/src/action.ts`, `services/interceptor/src/request.ts` | interceptor and core tests |
| A delayed delivery replaces an escalated approval callback | The registry orders callbacks by stage and retry count under the decision lock. A role change requires the designated role and matching action. Decisions wait for the corresponding callback (D-041). | `services/control-plane/src/modules/approvals/service.ts` | `services/control-plane/test/approvals.test.ts` |
| A workflow bundle is altered after it was compiled | Bundles are content-addressed (SHA-256 of the canonical JSON) and the agent host refuses a bundle whose hash differs from the signed run context | `libs/core/src/hashing.ts`, `agents/host/src/bundle-store.ts` | agent host tests |
| An audit record is altered or removed | Records are written to an S3 bucket with **Object Lock in compliance mode**; each record carries the hash of the previous one in its run | `infra/lib/pool-stack.ts`, `libs/core/src/audit.ts` | `infra/test/pool.test.ts`, `libs/core/test/audit*.test.ts` |
| The gateway's policy engine is switched to log-only | Only the `deployer` role may call `UpdateGateway`, and only on this stage's gateways; a redeploy resets every engine to `ENFORCE` (D-026). The control plane reads the mode back after a switch | `infra/lib/pool-stack.ts` | `infra/test/isolation.test.ts`, control-plane tests |
| A poisoned document changes what agents believe | Ontology changes are proposals that a person approves; new sources and ontology versions go to the test graph first and are promoted to prod by the owner; run inputs are never ingested into the graph | `services/control-plane/src/modules/ontology/` | control-plane ontology tests |

### Repudiation

| Threat | Control as built | Where |
|---|---|---|
| An approver or author disputes an action | The decision is taken in the web inbox under the approver's signed-in session; the approval record carries user, time, reason and token id, and the ledger entry and audit record follow it. The run's own timeline also names the decider: the control plane passes the verified token's user id to the state machine with the decision, and the executor records it in `approval.decided` (D-038) | `services/control-plane/src/modules/approvals/`, `services/executor/src/waits.ts`, `libs/core/src/audit.ts` |

### Information disclosure

| Threat | Control as built | Where | Proven by |
|---|---|---|---|
| Tenant A reads tenant B's registry rows | PostgreSQL **forced row-level security** on every tenant table; the tenant is set per transaction from the verified membership; foreign ids answer 404 | `services/control-plane/src/db/` | `services/control-plane/test/boundaries.test.ts`, `db.test.ts` |
| Tenant A's components reach tenant B's resources in the shared pool account | One gateway, policy engine, interceptor pair, agent runtime, lane secret set and IAM role set per tenant environment; every role is checked against every other tenant's resources at synthesis, including a tenant whose id is a prefix of another's | `infra/lib/tenant-stack.ts`, `infra/lib/app.ts` (`assertUnambiguousTenantIds`) | `infra/test/isolation.test.ts` |
| The control plane, acting for one tenant, reads or starts another's runs | `reader` and `starter` sessions carry `bosun:tenant` (and `bosun:environment` for `starter`); every object prefix, ledger partition (`dynamodb:LeadingKeys`), state machine and execution they may touch follows those tags (D-027) | `infra/lib/pool-stack.ts`, `services/control-plane/src/adapters/aws/sessions.ts` | `infra/test/isolation.test.ts` |
| A user sees context they are not cleared for | Context queries are signed with the persona role a workflow runs as; persona roles are per tenant and can be assumed only by that tenant's agent hosts and the control plane's context explorer | `infra/lib/tenant-stack.ts`, `agents/host/src/adapters/context-mcp.ts` | `infra/test/isolation.test.ts` |
| Credentials for company systems leak through an agent | No component holds them: they live in AgentCore Identity's token vault and the gateway attaches them; the agent host and executor hold only short-lived lane tokens. The document and table sources have no credential at all: the platform reaches them with its own role (`aws_iam`), and the registry records `hasCredential: false` for them | `infra/lib/tenant-stack.ts`, `services/control-plane/src/modules/connections/service.ts` | `infra/test/isolation.test.ts`, `infra/test/stacks.test.ts`, `services/control-plane/test/connections.test.ts` |
| Secrets in logs | Control-plane logs redact authorization headers, cookies and webhook signatures; app secrets are only in Secrets Manager; the repository is scanned on every commit and in CI | `services/control-plane/src/main.ts`, `scripts/secret-scan.sh` | lefthook and CI gate |

### Denial of service

| Threat | Control as built | Where |
|---|---|---|
| One tenant floods the API | Rate limit per tenant (600 requests a minute by default) with `retry-after` | `services/control-plane/src/app.ts` |
| A runaway agent loop or cost | Turn, tool-call and token limits in the agent host; a step time-out kept by the executor and, 30 s later, by Step Functions (D-040); a call counter in the interceptor; the monthly AWS budget with alerts, deployed before anything else | `agents/host/src/agent-run.ts`, `libs/core/src/asl.ts`, `infra/lib/guardrails-stack.ts` |
| A blind retry repeats a side effect | Every side-effecting call has a platform-derived idempotency key and a ledger entry; an outcome that is unknown waits out the in-flight window and is reconciled by lookup or resend, never retried blind (D-025) | `libs/core/src/ledger.ts`, `services/interceptor/` |

### Elevation of privilege

| Threat | Control as built | Where | Proven by |
|---|---|---|---|
| A prompt injection in a document leads to a privileged action | Every tool call is decided at the gateway by Policy in AgentCore with default deny; the agent's tools are only those its step declares; Bedrock Guardrails screen model input and output in the executor and the agent host; monetary and outbound writes need a bound approval | `policies/freight/`, `infra/lib/tenant-stack.ts`, `services/executor/src/adapters/bedrock-model.ts`, `agents/host/src/model.ts` | `policies/test/*`, executor and host tests |
| An agent that reads untrusted content also holds a write tool (Rule of Two) | The compiler refuses a workflow in which an agent step reads untrusted input while its agent holds any tool that changes state (`rule_of_two_violation`). Approval is no exemption: an agent's own call cannot be approval-gated, so a write that must be gated becomes a tool step (D-029) | `libs/core/src/validate.ts` | `libs/core/test/*` |
| An agent resets its own limits by changing session | The policy session id is derived from the run id and a generation carried in the signed run context; the interceptor refuses a request whose session header does not match, and durable counters are keyed by run in the ledger | `libs/core/src/run-context.ts`, `services/interceptor/` | interceptor tests |
| A tenant writes a policy that permits too much | Platform `forbid` policies cap every tool and win over any permit; a custom policy is validated and replayed before it reaches prod, and is labelled "analysed", not "proven", until the proof job exists (BL-01) | `policies/freight/`, `services/control-plane/src/modules/policies/` | policy pack tests |
| Text a tenant or a model wrote runs in the shell of someone who follows the app's advice, which may hold AWS credentials | A value a tenant or a model wrote never goes verbatim into a command the platform tells people to run. The one such command, in the evaluation 409, carries the spec's suite only when it is a plain name: lower-case letters and digits joined by single hyphens, bare or as `evals/suites/<name>`. Any other value is printed as the placeholder `<suite>`, like `<stage>` (D-037) | `services/control-plane/src/adapters/aws/evaluations.ts` | `services/control-plane/test/evaluation-runner.test.ts` |

## Least privilege

Every role is defined in CDK and tested. Wildcards remain only where AWS offers no resource-level permission, each
with a comment and a cdk-nag acknowledgment that says why:

- `states:SendTaskSuccess`, `SendTaskFailure`, `SendTaskHeartbeat` (the `starter` role).
- `xray:PutTraceSegments` and the Transaction Search calls (D-024).
- `ecr:GetAuthorizationToken`, `cloudwatch:PutMetricData`.

Every other wildcard is a name pattern under the stage prefix, and for tenant-facing roles the pattern follows the
session's tenant tag. `infra/test/stacks.test.ts` fails if a new `Resource "*"` appears for any other action.

## Supply chain

- Dependencies are pinned by the lockfile; `npm audit` reported **0 advisories** on 2026-12-13.
- Container images are built from the lockfile with `npm ci --ignore-scripts` on `node:24-slim`, run as a non-root
  user, and copy only bundles and the files read at run time.
- The official AWS Architecture Icons are vendored unmodified with their notice (`demo/architecture/icons/`).

## Designed, not built

| Control in the design | Status | Backlog |
|---|---|---|
| Organization CloudTrail delivered to a separate log-archive account, and SCPs denying changes to the trail, Object Lock and key policies | Not built: one account today (D-008) | BL-15 |
| A must-deny canary call every minute and an alarm on any `UpdateGateway` or policy change | Not built | BL-16 |
| Egress allow-list for outbound messages and redaction in the response interceptor | Not built; outbound writes need approval instead | BL-17 |
| Lake Formation filtering and a restricted Agent Context for sensitive documents | Not built; sensitive documents stay out of the graph (TD-21) | BL-18 |
| Private networking and secret rotation | Not built (D-020) | BL-02, BL-03 |
| AWS WAF in front of CloudFront | Not built | BL-04 |
| Greenlight verification of the policy pack | Blocked on preview access | BL-08, `docs/BLOCKED.md` B-03 |
