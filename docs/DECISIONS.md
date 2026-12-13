# Decisions made during the rebuild

Decisions taken on the product owner's behalf while they were away, in the order they were taken. Architecture
decisions that came from the design are in `SYSTEM_DESIGN.md` §12 (TD-01 to TD-25) and are not repeated here.
Each entry: the decision, the alternatives, and why. Entries marked **Review** are the ones most worth a second look.

## D-001 The POC is preserved at `poc-final`; the design is the first commit of the rebuild (2026-12-13)

- **Decision.** Tag `poc-final` and branch `archive/poc` point at commit `63000f6`, the last POC commit. The only
  uncommitted file, `SYSTEM_DESIGN.md`, was committed as the first commit on `rebuild/workflow-os`.
- **Alternatives.** Commit the design first and tag after it.
- **Why.** The tag should mark the POC as it was, without the document that replaces it.

## D-002 Budget is $100 a month, not the brief's default of $200 (2026-12-13)

- **Decision.** The AWS budget is $100 with alerts at 60 % and 85 %.
- **Alternatives.** The brief's default of $200.
- **Why.** The brief says the design wins where it sets a figure, and `SYSTEM_DESIGN.md` §13.2 sets $100 with an
  alarm at $60 and a stop at $85.

## D-003 No AWS access: build everything that needs none, and simulate nothing (2026-12-13) — Review

- **Decision.** With no AWS credentials on the machine (`docs/BLOCKED.md`), the build covers code, IaC that
  synthesises, and every test that needs no AWS. Integration tests, the end-to-end test and the demo exist and are
  skipped with a message until a stage and credentials are present. No stand-in for a model, a gateway or a policy
  engine was written to make them pass.
- **Alternatives.** A local simulator of the AWS services, so that the demo "runs".
- **Why.** The brief forbids a simulator in the demo path, and a simulator would produce evidence that proves
  nothing about AWS. The cost is that nothing AWS-facing has been exercised; `docs/HANDOFF.md` says so.

## D-004 Scope is Phase A of the design's roadmap (2026-12-13)

- **Decision.** Build what `SYSTEM_DESIGN.md` §14.2 lists for Phase A: one cell, one pool account baseline, tenant
  slices applied by the deployer, sign-up without billing, the manifest-discrepancy workflow end to end, the
  governed tool path, approvals, the first cut of the freight pack, the custom-policy path, context graphs per
  tenant, a smoke evaluation suite, trace and audit views, and conformance tests.
- **Not built, by the design's own list.** The placement service and account creation on demand, billing, the free
  trial, abuse controls, staging and weighted rollout, the general pack, Amazon Quick, disaster recovery.
- **Why.** The design defines Phase A as the demo on production foundations, which is what the brief asks for.

## D-005 Repository shape: the brief's folders, plus `libs/` for shared code (2026-12-13)

- **Decision.** npm workspaces. `libs/contracts` (schemas and types), `libs/core` (pure logic), `libs/policy-kit`
  (Cedar and Dogwood evaluation); `services/control-plane`, `services/executor`, `services/interceptor`,
  `services/sandbox-tms`; `agents/host`; `policies`; `evals`; `demo`; `infra`; `web`. `workflows/` and `context/`
  hold data. Package scope `@bosun`.
- **Alternatives.** Put shared code inside `services/`; one package for everything.
- **Why.** Pure logic with no I/O is the part that can be tested hard without AWS, and three runtimes (the API,
  Lambda functions, the agent container) share it. Keeping it apart stops I/O leaking into it.

## D-006 Infrastructure as code: AWS CDK in TypeScript (2026-12-13)

- **Decision.** CDK v2 in TypeScript, using the L1 constructs in `aws-cdk-lib/aws-bedrockagentcore` for the
  gateway, targets, policy engine, policies, runtime and workload identity.
- **Alternatives.** CDK in Python; Terraform; the alpha L2 AgentCore module.
- **Why.** One language across the repository lets infrastructure import the same stage config and names as the
  code. The L1 constructs come from the CloudFormation specification, so they are the stable surface; the alpha
  module can change between releases.

## D-007 TypeScript 7 with Biome for lint and format (2026-12-13)

- **Decision.** TypeScript 7.0 strict. Biome 2.6 does linting and formatting, including the floating-promise rule.
- **Alternatives.** ESLint with typescript-eslint and Prettier.
- **Why.** typescript-eslint 8.75 declares `typescript <6.1`, so it does not support the compiler in use.

## D-008 The `dev` stage puts all three account roles in one account (2026-12-13) — Review

- **Decision.** The stage config maps the cell, pool and sandbox roles to accounts. `dev` maps them to one.
- **Alternatives.** Require AWS Organizations and three accounts for `dev`.
- **Why.** There is one account and a $100 budget. Stacks, roles and IAM boundaries are identical; only the account
  boundary is absent in `dev`. The `demo` stage can use three accounts without code changes.

## D-009 Policies are tested with the official Cedar and Dogwood evaluators (2026-12-13)

- **Decision.** `libs/policy-kit` wraps `@cedar-policy/cedar-wasm` and `@aws/dogwood-wasm`. Every policy in
  `policies/` has allow and deny tests that run on these, including sequence rules.
- **Alternatives.** Test policies only against a deployed policy engine.
- **Why.** `@aws/dogwood-wasm` (Apache-2.0) provides `validate`, `replay` and an authorizer. This also settles the
  design's assumption A-34 (offline replay of Dogwood rules) in the affirmative, pending a comparison with a live
  engine.

## D-010 Custom policies are labelled "analysed"; the proof job is not built (2026-12-13) — Review

- **Decision.** The custom-policy path drafts, validates, replays and asks for confirmation. The proof step is an
  interface with no implementation. Policies that pass are labelled "analysed", never "proven".
- **Alternatives.** Write the Rust proof job without being able to compile or test it.
- **Why.** The proof job needs Rust and cvc5 and rests on assumption A-33, which needs a deployed gateway to test.
  The design names "analysed" as the fallback for exactly this case (§6.6, §13.6).

## D-011 Agent Contexts are created by the deployer through the SDK (2026-12-13)

- **Decision.** The tenant slice's Agent Contexts are created and deleted with `@aws-sdk/client-context` from the
  deployer, not by CloudFormation.
- **Alternatives.** A CloudFormation custom resource.
- **Why.** No `AWS::Context::*` resource type exists in the installed CDK. The deployer already owns per-tenant
  changes, and a custom resource would add a Lambda function whose only job is to call the same API.

## D-012 Frontend: React 19, Vite, and a small component set of our own (2026-12-13)

- **Decision.** React 19 with TypeScript and Vite. Styling with CSS custom properties and plain CSS modules. No UI
  kit, no graph library, no canvas library: the ontology neighbourhood and the workflow view are small SVG
  components. Sign-in through Amazon Cognito with `oidc-client-ts`.
- **Alternatives.** A component library (MUI, Ant); Tailwind; React Flow for the workflow.
- **Why.** The brief asks for restraint and a distinctive identity, which a template kit works against. The two
  visualisations show a handful of nodes each, and a general canvas brings controls the product does not want.

## D-013 Claude Code project config: hooks kept and repointed, POC skills removed (2026-12-13)

- **Decision.** `.claude/settings.json` and both hooks stay. Their paths were updated to the new folders, with the
  same protections (lockfile, env files, build output, applied migrations). The POC-specific skills, rules and
  reviewer memories were removed; they described folders that no longer exist.
- **Alternatives.** Leave them untouched.
- **Why.** A hook that matches no path protects nothing.

## D-014 The sandbox TMS is a Lambda function on Aurora through the Data API (2026-12-13)

- **Decision.** The sandbox transport-management system is one Lambda function behind an HTTP API, storing data in
  Aurora PostgreSQL Serverless v2 through the RDS Data API.
- **Alternatives.** A container on Fargate with a direct database connection.
- **Why.** The design asks for a real REST service on Aurora PostgreSQL. This form has no idle compute cost and
  needs no VPC attachment, which matters with a $100 budget. Its tests run the same SQL on PGlite.

## D-015 A fixture preview exists for visual checks of the web app only (2026-12-13) — Review

- **Decision.** `web/preview` serves the web app against recorded fixture responses so that every screen can be
  rendered and checked without AWS. It is not reachable from the demo scripts, and every preview screen carries a
  "Preview data" marker.
- **Alternatives.** No visual check until the platform is deployed.
- **Why.** The brief asks for every screen to be checked by screenshot. The fixtures are test data for the UI, not
  a model or platform simulator, and they are never used as demo evidence.

## D-016 Container images are built in AWS CodeBuild, not on the developer's machine (2026-12-13) — Review

- **Decision.** The two container images (`control-plane` for ECS on Fargate, `agent-host` for AgentCore Runtime)
  are built by a CodeBuild project on an ARM64 build host and pushed to ECR. `make deploy` uploads the source,
  starts the build, waits for it, and passes the image digest to the stacks.
- **Alternatives.** CDK `DockerImageAsset`, which builds with a local Docker daemon.
- **Why.** Docker is not installed on this machine, and AgentCore Runtime requires ARM64 images, which an Intel
  laptop can only produce through emulation. A cloud build needs neither, gives the same image from any machine
  and from CI, and deploying by digest makes a rollback exact. Cost: a few cents per build.

## D-017 Official AWS icons are vendored unmodified; the web font is self-hosted (2026-12-13)

- **Decision.** The architecture page uses SVG files copied unchanged from the AWS Architecture Icons package of
  31 July 2026, kept in `demo/architecture/icons/` with a notice of their source. AWS Context and AWS Greenlight
  have no icon in that release and are drawn with the official "Artificial Intelligence" category icon and a
  label. The web app's one type family, Source Sans 3 (SIL Open Font License), is bundled from
  `@fontsource-variable/source-sans-3`.
- **Alternatives.** Hot-linking icons or fonts from a CDN; drawing our own service marks.
- **Why.** Both the page and the app must work offline in a presentation. The package ships no licence file, so
  the notice records the source page and its terms of use instead. A hook blocks edits to the icon folder.

## D-018 Choices made while writing the shared contracts (2026-12-13)

The design left these open; `libs/contracts` settles them, and every package follows.

- **A sixth risk class, `write`.** The design lists read, low, monetary, destructive and external. A change to
  the system of record that is none of these (a weight correction, a void) needs a class that is not
  agent-callable; calling it `low` would have let an agent do it.
- **Step idempotency.** `mode` says how the target makes a retry safe (`native` key, `lookup` by reference,
  `none`); an optional `key` list scopes the key to business fields instead of run and step.
- **`onDeny` is a tagged object** (`approval`, `escalate`, `fail`) so a malformed one reports an exact path.
- **Agent definitions live inside the Workflow Spec** and are referenced as `name@version`.
- **The connection is part of the action hash**, carried in the signed run context, so an approval cannot be
  replayed against another connection.
- **The executor signs run contexts itself** with a KMS key, so running executions survive a control-plane
  outage (§5.3). The interceptor and the agent host hold only the public key.
- **One interceptor function per tenant environment**, with tenant and environment set by the deployer as
  function configuration, never read from a request.
- **Lane scopes** are `bosun-gateway/lane.agent`, `.step` and `.approved` on a resource server; a token must
  carry exactly one.
- **Approval requests reach the control plane on a queue**, carrying references and hashes, not the payload.
- **Length limits** (tenant id 20, workflow name 40, persona 24) keep derived AWS names inside their limits.
- **Unverified:** the name alphabets of AgentCore gateways, policy engines and runtimes are from memory. The
  first `cdk deploy` confirms them.

## D-019 What the policy pack settles, and what only AgentCore can confirm (2026-12-13) — Review

- **Decision.** The freight pack (25 policies) is plain Cedar for per-call rules and Dogwood for the cumulative
  fee limit, tested with the official evaluators. The cumulative rule is the design's exact rule: the sum of
  `amountMinor` over the step lane's `postCharge` calls of the session, including the current call, may not
  exceed the selected limit. It needed no arithmetic, because `formerly` includes the current request. The
  default variant is the tightest (EUR 250 per run); the demo selects EUR 500. The bounded ceiling check runs on
  the tenant's own policies only: with the baseline `forbid` policies included it would hide a violation.
- **Alternatives.** A count limit (equivalent only while the fee is fixed); keeping every durable limit in the
  interceptor and none in policy.
- **Why.** The sum is what the written procedure says, and it evaluates locally. The interceptor's durable
  counter still enforces the same limit across sessions (TD-07), so a difference in AgentCore's behaviour
  degrades to one layer, not to none.
- **Not confirmed until it runs on AgentCore.** The two example policies in the AWS documentation do not
  validate against the Dogwood package's default event schema, so the pack is validated against an override that
  declares `eventResource`. Whether AgentCore's response events carry the request input, whether history is kept
  per principal or per session, whether denied requests stay in history, and how the limit of three temporal
  operators is counted are all undocumented. `docs/VERIFICATION.md` lists them as the first checks after deploy.

## D-020 Infrastructure as built: where it differs from the design, and why (2026-12-13) — Review

- **No NAT gateway.** The control plane's Fargate tasks have public IP addresses in public subnets; the load
  balancer is internal and reached from CloudFront through a VPC origin. *Alternative:* private subnets with a
  NAT gateway (about $33 a month) or interface endpoints (about $7 each a month). *Why:* the $100 budget
  (§13.2). The task's security group admits only the load balancer. Production (Phase B) moves to private
  subnets with endpoints; `docs/BACKLOG.md` BL-02.
- **The audit bucket is in the pool account**, with the release bundles and payloads, under Object Lock in
  compliance mode. *Why:* TD-16 keeps audit data with the tenant data, and one bucket per pool account is what
  the tenant-session role is scoped to.
- **One AgentCore Runtime per tenant environment**, from one image, in the tenant stack. *Alternative:* one
  runtime per pool. *Why:* the host's tenant and environment then come from deployer-set configuration, like the
  interceptor's (D-018). Its network mode is PUBLIC, not VPC as §6.8 wants, because the stage has no private
  subnets with endpoints; same backlog item.
- **`slack` and `mail` targets are optional.** The Slack target is created when the owner has stored a bot token
  in Secrets Manager; the mail target (a small Lambda function calling Amazon SES) when a verified sender is
  configured. *Why:* both need something only the owner can supply, and the stacks must deploy without it.
- **Deploy order.** Guardrails, Build, Cell, Web, Pool, Sandbox, then the tenant stacks; the cell stack is
  deployed a second time on the first run, because the sign-in callback needs the web address.
- **Secret rotation is off** for the registry secret and the lane client secrets in `dev` and `demo`.
  *Why:* rotation needs a network path from a rotation function to the database and to Secrets Manager, which
  these stages do not have. BL-03.
- **No AWS WAF on CloudFront** in `dev` and `demo`. *Why:* its fixed monthly price is a noticeable share of the
  budget; the API authenticates every call and rate-limits per tenant. BL-04.
- **The CDK command-line tool's telemetry is switched off** in `infra/cdk.json`. It was on by default, so the
  first `cdk synth` runs of this build sent the tool's usage metrics to AWS before this was noticed.
- **Checked on 2026-12-13 (Amazon Cognito pricing page):** machine-to-machine app clients carry no charge per
  client; the charge is $0.00225 per successful token response, with no free tier. The lane clients are
  therefore not a fixed cost, and tokens are cached until shortly before they expire.

## D-021 Weight decisions read the system of record's weighbridge reading; corrections are not undone (2026-12-13) — Review

- **Decision.** `tms___getShipment` returns each container's verified gross mass (`vgmKg`, the latest
  weighbridge reading, null until weighed) and the consignee's `contactEmail`. The workflow's `measured` and `fee`
  rules compare the booking's declared weight with that `vgmKg`, so the weight a correction writes and the fee a run
  charges come from the system of record. The investigator still proposes weights, each citing an event; they are
  evaluated offline and shown to people, and no write takes a value from them.
- **Alternatives.** (a) Feed the investigator's `proposedWeightKg` into the rules, as the first version did: a
  model's number would reach the booking with only an offline check behind it. (b) Add a core rule that compares each
  proposal with the event it cites: the same assurance with more moving parts, since the reading is already in the
  system of record.
- **Corrections carry `compensate: none` and run after the fees.** A weight corrected to the weighbridge reading is
  a fact (procedure OPS-PR-014 §6.1, SOLAS VGM); restoring the declared weight when a later step fails would make the
  booking wrong again, and the TMS cannot reset a correction to "none" anyway. Fees are commercial and are voided by
  the saga. Running fees first keeps the validator's rule (no irreversible write before a reversible one) and gives
  the live run the order the demo brief asks for: allowed calls, a denial, an approval, a recovered failure,
  completion. *Alternative:* a TMS operation that removes a correction, so the saga restores the exact prior state;
  rejected for the domain reason above.
- **The demo coordinator's address is the SES success simulator** (`success@simulator.amazonses.com`). *Why:* the
  SES developer guide (read 2026-12-13) says the mailbox simulator may be used while the account is in the SES
  sandbox; such sends do not count against the quota or the bounce rate, but are billed. The `notify-customer` step
  therefore really sends. The sender must still be a verified identity. *Alternative:* verify a real inbox per
  presenter, which needs a person to click a link before every new deploy.

## D-022 The control plane accepts Cognito access tokens, not ID tokens (2026-12-13)

- **Decision.** The API verifies the Cognito access token of the web client: RS256, issuer, `token_use: access`,
  `client_id` equal to the web client, `exp` and `iat`. The tenant still comes from the user's membership in the
  registry, so no custom claim is needed.
- **Alternative.** The ID token, which the first control-plane build checked. *Why not:* the ID token is an
  assertion for the client, not a credential for a resource server; Cognito's revocation (`GlobalSignOut`,
  `RevokeToken`) applies to access tokens; ID tokens carry the e-mail address into every request. The web app
  already sent the access token, so the two halves disagreed until this decision.

## D-023 Selecting a policy variant takes effect with the next workflow version (2026-12-13) — Review

- **Decision.** The durable limits a run enforces (for example EUR 500 of fees per run) are compiled into the
  release bundle from the tenant's selected variants and signed into each step's run context. Selecting another
  variant therefore applies to versions compiled afterwards. Demo stages 6 and 7 save the same spec as the next
  version, compile and promote it, and say so on screen.
- **Alternative.** Read the selection at run time, so a running version picks up a new limit. *Why not:* a run's
  limits would then depend on when it started rather than on the version it runs, approvals bound to an action would
  be judged against limits nobody reviewed with that version, and replay of a recorded run could not reproduce its
  decisions. The policy engine's own policies (Cedar and Dogwood) are tenant law and do apply at once; only the
  interceptor's durable limits are pinned.

## D-024 Agent traces: ADOT preloaded in the agent host image; Transaction Search as two API calls (2026-12-13)

- **Decision.** The agent host image installs AWS Distro for OpenTelemetry (Node, 0.15.0, pinned with its own
  lockfile in `agents/host/otel`) and starts with `node --require …/register server.mjs`. The pool stack turns on
  CloudWatch Transaction Search with two idempotent API calls (`logs:PutResourcePolicy` for X-Ray, then
  `xray:UpdateTraceSegmentDestination`), run on create and update and left in place when the stack is deleted.
- **Why.** The AgentCore developer guide (read 2026-12-13) shows runtime, gateway and agent spans in AgentCore
  Observability only once Transaction Search is on and the agent exports through ADOT. ADOT is preloaded rather than
  bundled because it patches `require()`; its library auto-instrumentation therefore does not see the ESM bundle, but
  it registers the global tracer provider that the host's own spans and the Strands SDK's spans use.
- **Alternative.** `AWS::XRay::TransactionSearchConfig`. *Why not:* it is a setting of the account and Region, and
  `dev` and `demo` may share one account (D-020); the second stack would fail to create it, and deleting either
  would turn it off for the other. The two calls are safe to repeat and leave the setting on.
- **Not verified.** Nothing has run on AWS: that the ADOT preload exports from AgentCore Runtime, and that the
  custom resource's calls succeed with the permissions given. Transaction Search stays on after `make destroy`; it
  costs nothing until spans are written, beyond the default 1 % indexing.

## D-025 An open write waits out the ledger's in-flight window before the state machine retries it (2026-12-13)

- **Decision.** `reconcile_required` maps to a new step error, `Bosun.ReconcilePending`, which the compiled state
  machine retries after `DEFAULT_IN_FLIGHT_SECONDS + 15` s (135 s), with no jitter and as many retries as the step's
  plan, so the plan's last attempt still parks the write for a person. A native write parked as `UNKNOWN` is resent
  under its key once the window has passed, like a reserved one.
- **Why.** The ledger decides nothing about a reserved entry for 120 s after the attempt that reserved it. The step
  retries were 2, 4 and 8 s with full jitter, so every retry of a lost response fell inside the window, the last
  attempt parked the write, and a lost response always needed an operator even where a lookup or a resend could
  settle it. With the wait, a lookup or resend settles it on the first retry; the executor tests now read the
  interval from the compiled definition.
- **Alternative.** Shorten the in-flight window. *Why not:* the window must outlast the invocation that reserved
  the entry plus the target's own time-out, or a read could miss a write that lands a moment later. A `Wait` state
  in the definition was also possible; a retrier keeps the step's single-state shape and its retry counter.
- **Cost.** A run with a lost response takes at least 135 s longer. A parked native write no longer needs a person.

## D-026 The control plane may switch a gateway's enforcement mode; a redeploy can only reset it to ENFORCE (2026-12-13) — Review

- **Decision.** The pool's `deployer` role may call `UpdateGateway` on the stage's gateways (passing each gateway's own
  role back unchanged), so the owner can switch a tenant environment between `LOG_ONLY` and `ENFORCE` from the Govern
  screen (§6.6, demo stage 6). The tenant stacks keep declaring `ENFORCE`.
- **Consequence.** CloudFormation owns the gateway too. A later deploy that changes the gateway resource sends the
  template's mode, which is `ENFORCE`, so the drift can only go towards enforcement, never away from it. The control
  plane reads the mode back from `GetGateway` rather than trusting its own record.
- **Alternative.** Make the mode a stack parameter that only a deploy can change. *Why not:* turning enforcement on
  would then need an engineer and a deploy, which is the step the design gives to the business owner, with approval
  and audit. Switching to `LOG_ONLY` is an owner-only action in the control plane and is audited.
- **Also in this change.** The context explorer assumes the tenant's persona roles from the control plane (each
  persona role's trust policy names the control-plane task role), and the `reader` role reads the step lane secret
  of the session's tenant for the connection test. Both stay inside the tenant the control plane resolved for the
  signed-in user; the isolation tests check that no other tenant's role is named.

## D-027 The starter role reaches only the tenant environment named in its session tags (2026-12-13)

- **Decision.** The pool's `starter` role grants `StartExecution`, `DescribeStateMachine`, `StopExecution`,
  `DescribeExecution` and `RedriveExecution` only on `bosun-<stage>-${aws:PrincipalTag/bosun:tenant}-${aws:PrincipalTag/bosun:environment}-*`,
  and its trust policy refuses a session without both tags. Only `SendTaskSuccess`, `SendTaskFailure` and
  `SendTaskHeartbeat` keep `Resource "*"`, because AWS offers no resource-level permission for them.
- **Why.** An internal review found the starter granted on every state machine and execution of the stage, while only
  its payload write followed the tag. A control-plane bug acting for tenant A (for example a run id taken from another
  tenant) could then stop or redrive tenant B's runs, and a redrive would resend B's non-idempotent notifications.
  The isolation tests now check the starter against other tenants and against the other environment of its own tenant.
- **Alternative.** Keep the stage-wide grant and rely on the control plane's tenant checks. *Why not:* the design puts
  authorisation at the point that executes the effect (§9.2); the control plane's checks stay, but are no longer the
  only barrier. Tenant ids that continue one another after a hyphen are refused at synthesis, so the name pattern
  ends at a boundary no other tenant can cross.

## D-028 Webhook signing secrets live only in Secrets Manager (2026-12-13)

- **Decision.** One secret per webhook endpoint in the cell account, named `bosun/<stage>/<tenant>/webhooks/<hookId>`
  and tagged `project`, `env` and `bosun:tenant`. The registry keeps the name, never the value. The value is shown once
  at creation and cached in the control plane's memory for at most five minutes. A delivery is refused when the name is
  missing, does not match the tenant and hook, or has no secret behind it. The secret is created before the registry
  row, so a row never lacks its secret; an orphan from a failed insert carries the stage tags and `make destroy`
  removes it, with every other run-time secret of the stage. Migration 0003 drops the plaintext column and revokes any
  hook that had no secret.
- **Why.** The first build stored the signing secret in plain text in the registry, which broke the rule that app
  secrets live only in Secrets Manager and put a credential in every database backup.
- **Alternatives.** A KMS-encrypted column: leaves a second secret store to audit and rotate. Creating the secret inside
  the database transaction: holds the transaction open during an AWS call.
- **Cost.** $0.40 a month per endpoint.

## D-029 The compiler enforces the Rule of Two by tracking untrusted text; an agent's write is bounded to one call per run (2026-12-13) — Review

- **Decision.** The compiler refuses (`rule_of_two_violation`) an agent step whose input may carry untrusted text while
  its agent holds any non-read tool. Untrusted: the trigger payload; the output of an agent step that read untrusted
  text; a rule output that copies text from an untrusted input (each rule declares its `textSources`; a rule that does
  not counts as copying everything). Trusted: tool results from the system of record, approval decisions, and the
  results of `length`, `sum` and `formatMinor`. An agent's own tool call cannot be approval-gated (an approval binds
  to an action hash that does not exist when the step starts), so a write that must be gated becomes a tool step.
  Every non-read tool an agent holds also gets a durable limit of one call per run, merged with any variant limit by
  taking the stricter value.
- **Why.** An internal review found the reference workflow passing the extractor's whole output, carrier remarks and
  planted passages included, to an agent holding `tms___createException`, and nothing checked it. The reference
  investigator now receives only typed fields, and its `shipmentRef` comes from the booking read, not the trigger.
- **Stricter than §6.4.** The design's rule needs untrusted content *and* private data; this one drops the second
  condition, because the attack above needs no private read.
- **Alternative.** Treat trigger fields with strict schemas as trusted. *Why not:* whether a pattern is restrictive
  enough cannot be decided reliably, and the validator does not see the trigger schema.
- **Known gap.** Tool results count as trusted, although some carry third-party text (event notes, goods
  descriptions). The one-call bound limits what a planted note can do to one exception per run, but that one call can
  still name another shipment of the tenant; a result-trust field and subject binding are `docs/BACKLOG.md` BL-21.
- **How the bound behaves.** The ledger counts per run and tool, keyed on the call, so a word-for-word repeat replays
  the first result and a reworded second call is denied. A retried agent step that rewords its call therefore stops
  with a policy denial and the first record stands. The count is run-wide: the compiler warns
  (`agent_write_count_shared`) when a foreach agent step or another step shares it. Raising the bound needs a spec
  field and a new record.
- **Alternative to the bound.** Leave it to the SOP and the host's `maxToolCalls`. *Why not:* both run inside the
  agent's process and depend on the model obeying, and `maxToolCalls` also counts reads.

## D-030 A fee's idempotency key carries its generation; key-only fields (2026-12-13) — Review

- **Decision.** The fee rule outputs `priorVoidedCharges` per fee container (charges of the fee's type with
  `voidedAt` set), and the `post-fee` step keys on reference, container, charge type and that count. A key field that
  the tool does not declare is *key-only*: accepted only on a write, used for the idempotency key, never sent to the
  tool. The action hash still covers the key, so an approval still binds to it.
- **Why.** A voided fee is due again, but the old key made the ledger replay the voided charge, so no new fee was ever
  posted. The sandbox reset now voids rehearsal charges instead of deleting them, so every rehearsal after the first
  would have posted nothing. Two runs before any void still derive one key, so a duplicate trigger still charges once.
- **Alternative.** A generation argument on `tms___postCharge`. *Why not:* it puts a platform concern into the system
  of record's API.
- **Residual.** A run that read the booking before a concurrent void reuses the old key and replays the voided charge;
  the next run corrects it. The count assumes charges are voided, never deleted.
- **Also.** The customer e-mail runs on `fee.discrepancy`, not on any manifest mismatch, so an irreversible message is
  sent only when something was charged and corrected. The team message still goes on every mismatch and states the
  counts.

## D-031 A sandbox reset voids posted charges and keeps them; rehearsals are told apart by the change log (2026-12-13)

- **Decision.** `POST /admin/reset` voids every charge a caller posted that is still POSTED, writing one
  `charge.voided` change-log entry per charge (before and after, the admin client as actor) before the `admin.reset`
  entry, and reports `voidedCharges`. The rest of the dataset goes back to the seed; rows a kept charge depends on are
  overwritten, not deleted. With D-030 the next rehearsal's fees derive keys no earlier rehearsal used, so they post.
  The demo counts as posted only charges still POSTED and created by a `postCharge` since the last reset.
- **Why.** A system of record never deletes a posted charge, and business-scoped keys survive a reset by design (the
  ledger keeps them 400 days). With deleted charges every rehearsal after the first replayed the first one's fees and
  posted nothing.
- **Alternatives.** (a) Purge the ledger and the TMS change log on reset: both are audit records, the change log is
  append-only by trigger, and a demo tool must not be able to rewrite idempotency history. (b) A run-scoped fee key:
  gives up "one fee per container per shipment" across runs. (c) A deferrable foreign key so the reset can delete and
  re-insert: needs a migration and fails if the seed drops a container that has charges.
- **Consequences.** Each rehearsal leaves its fees on HF-SEA-10023 as VOID. Void counts span `voidCharge` and
  `charge.voided`. The deployed sandbox keeps deleting charges until it is redeployed.

## D-032 A run renews its policy session after a gateway 409, at most five times; error code `policy_session_invalidated` (2026-12-13)

- **Context.** Changing a temporal policy invalidates active policy sessions and the gateway answers HTTP 409 (§6.6,
  §10.3). The signed run context carries a generation `gen`; the session id is derived from run and generation, and
  the interceptor refuses a session header that does not match the signed `gen`.
- **Decision.** On a 409 the executor moves the run's generation from `g` to `g+1` with one conditional write, so
  concurrent steps converge on one move and none is skipped, then sends again on the new session: a tool call renews
  once per call; an agent step renews once per host invocation and invokes the host again with a run context signed
  for the new generation. A run renews at most five times; at the cap a read or an agent step fails, and a write is
  parked for a person. The response interceptor passes the engine's 409 through and closes a write's ledger entry as
  not dispatched. The new platform error code `policy_session_invalidated` (HTTP 409, step error `Bosun.Retryable`)
  means "the gateway refused the policy session; nothing was sent".
- **Why it is safe.** No limit depends on the generation: durable counters are keyed by run; idempotency keys and the
  action hash exclude `gen`, so a resend meets its own ledger entry and approvals stay bound; only the executor sets
  `gen`. Dogwood's own session history does reset, which is acceptable only while every temporal policy has a durable
  twin in the ledger; the control plane refuses to load or select a pack that breaks this.
- **Alternatives.** Fail closed on every 409: every in-flight run would be stranded at each policy activation, writes
  piling up for people. Renew inside the agent host: its headers are fixed when the session opens and it cannot sign
  a run context.
- **Unconfirmed until it runs on AgentCore.** Whether the 409 arrives as an HTTP status or inside a JSON-RPC result;
  where the engine runs relative to the interceptors; whether the response interceptor sees the 409; whether the
  gateway accepts the renewed session id form. Each is listed in `docs/VERIFICATION.md`.

## D-033 A policy variant applies to test at once and to prod at the next promotion (2026-12-13) — Review

- **Decision.** Selecting a variant syncs the test policy engine immediately; prod takes the selection when a version
  is next promoted there, because the deployer syncs before going live. The compiled ledger limit and the engine's
  temporal limit therefore change together in each environment (D-023).
- **Why.** §6.6 puts every prod change behind a soak; applying a selection to all environments at once would skip it,
  and prod would enforce a limit its running version was not approved with.
- **Alternative.** Apply to every environment at once, which the first build did while its summary said "test".
- **Not built.** The prod soak itself: running the new variant in log-only beside the old one before it enforces.
  Promotion replaces the old variant in enforce mode (`docs/BACKLOG.md` BL-20).

## D-034 Model calls go through an application inference profile per tenant environment and model (2026-12-13)

- **Decision.** Each tenant stack creates one Amazon Bedrock application inference profile per environment for each
  model of the stage (primary and fallback), copying the model's cross-Region system profile and tagged with tenant
  and environment. The map from model id to profile ARN is the tenant parameter `model-profiles`; the agent host also
  receives it as `MODEL_PROFILES`. The executor and the agent host call Converse with the profile ARN; prices, usage
  records, run events and traces keep the model id. A model without a profile is a deployment fault: the step fails
  with `internal` before any model call or budget reservation, and the fallback's profile is checked up front too.
- **Why.** §5.3 cross-checks the platform's own usage records against Bedrock's usage per tenant. The first build
  created two pool-level profiles per role that nothing invoked and that could not attribute anything to a tenant.
- **IAM.** The agent host role may invoke exactly its own environment's profiles. The executor serves every tenant of
  the pool and cannot name profiles, whose ids AWS generates, so it holds `application-inference-profile/*` in its own
  account and Region; a stacks test allows that pattern for the executors only. The grant on the system profile stays
  until it is confirmed whether a call through a copied profile needs it, so a role could still call the system
  profile directly and skip attribution (same model, no isolation gap).
- **Alternatives.** Pool-level profiles per role (attribute nothing per tenant). Invoking under the tenant session with
  an `aws:ResourceTag/bosun:tenant` condition (tag conditions on InvokeModel are not confirmed).
- **Capacity.** Four profiles per tenant against a quota of 1,000 per account and Region (design table, from a
  summarised page): about 250 tenants per pool account, far above the pool size of 8.
- **Also.** The executor re-reads its cached deployment record once when a bundle or target is missing from it before
  refusing, so a promotion is usable at once instead of after the 60 s cache expires.
- **Unconfirmed until it runs on AWS.** Converse accepting an application profile ARN for these models, with prompt
  caching and the guardrail; the profile name alphabet and length; the shape of the generated profile id.

## D-035 Replays run on the tenant's own recorded calls; recording is evidence, not a control (2026-12-13)

- **Decision.** The request interceptor writes each call it lets through, create-only, to
  `<tenant>/<env>/payloads/<run>/calls/<requestTag>.json`: tool, lane, input as sent, time, policy session and step,
  never a header (so no lane token, run context, approval token or credential). The response interceptor writes the
  gateway's answer beside it, and the call too when the request interceptor never saw it. When a run ends, the
  control plane indexes keys and the time range in `recorded_sessions` and reads the objects with the tenant's
  `reader` session only at replay time, so no call content enters the shared registry. A replay uses the newest 50
  recorded runs of the tenant's own environment (at most 2,000 calls), grouped by policy session, and reports
  `source: tenant_recordings`; with none it uses the pack's sample sessions and reports `pack_fixtures`.
- **Failure behaviour.** Recording never changes a decision or holds a call: each write gets at most 400 ms and never
  more than the interceptor's deadline allows, and a failure logs `CallRecordingFailed` and the call proceeds. An
  index row that points outside the tenant's folder is refused as an isolation violation before any read.
- **Why.** TD-24 replays a tenant's candidate policy against the tenant's own traffic. Until now nothing recorded tool
  inputs, so every replay fell back to the pack's samples while the screen implied otherwise.
- **Alternatives.** Copying inputs into the registry: puts business data in the pool database, outside the bucket's
  retention and Object Lock. Fail-closed recording: a slow bucket would deny every tool call. Recording only from the
  response interceptor: it has no request time and misses calls the policy engine refuses outright.
- **Cost.** Up to three S3 PUTs per tool call, kept under the bucket's retention; one more PUT on the request path,
  normally tens of milliseconds.
- **Unconfirmed until it runs on AWS.** Create-only writes with a checksum into the Object Lock bucket; whether the
  response interceptor runs for a policy denial (if it does not and the engine runs first, those denials go
  unrecorded).
