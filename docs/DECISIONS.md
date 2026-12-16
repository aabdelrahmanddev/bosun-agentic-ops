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
  synthesises, and every test that needs no AWS. Integration tests, the end-to-end test and the demo exist. The
  tests are skipped unless asked for (`BOSUN_INTEGRATION=1`, `BOSUN_E2E=1`), even where credentials are present,
  and a skipped test's name says what it needs. No stand-in for a model, a gateway or a policy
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
  `none`); an optional `key` list scopes the key to business fields instead of the run, the step and, in a
  `foreach`, the item.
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

## D-033 A policy variant applies to test at once, and to prod only with a version compiled under it (2026-12-13, revised 2026-12-14) — Review

- **Decision.** A version's durable limit is fixed when it is compiled, from the options selected then, and the
  bundle records each option in its signed policy candidates. The engine's limit is per environment.
  - **Test follows the selection.** Selecting a variant syncs the test engine at once, for every variant group of
    that tool. A test promotion has no variant gate: it keeps the test engine on the option in force (the
    selection, or the pack default when there is none) for every group the version binds, and never installs the
    bundle's own option where that differs. Such a version runs under the engine's limit with its own durable
    limit and is listed in `staleVersions`.
  - **Concurrency on test.** No lock spans a sync: each engine call is followed by its own registry write. Every
    test sync, from a selection or a test promotion, reads the selection in the transaction that reads the
    registry's record of what the engine holds, reads it again after writing, and makes another pass while it has
    moved (`PoliciesService.applySelection`). After three passes it answers 409 `conflict` ("The variant
    selection kept changing while the test policy engine was being brought in line with it. Try again."); a test
    promotion that gets it fails before its live pointer moves. So a selection committed while a test promotion
    or another selection is syncing still ends in the test engine, once the syncs in flight end without an
    error. Under a real race one pass can install the older option for a moment before the next pass corrects it.
    After a 409 the latest selection stands, but the test engine may hold the option the last pass wrote, until
    someone selects again or a test promotion of a workflow that binds the tool brings it in line.
  - **Failure on test.** If a selection's engine call fails, the selection stays recorded and the request fails.
    Selecting again, or the next test promotion of a workflow that binds the tool, brings the test engine in line.
  - **Prod takes a selection only with a version compiled under it,** in three ways:
    - **Promotion gate.** A prod promotion is refused unless, for every variant group whose tool the bundle binds,
      the version was compiled under the option now selected. The refusal names both options.
    - **Scoped, pinned sync.** The deployer then installs in the prod engine exactly the options the version was
      compiled under, for those groups only, and audits `policy.variant.applied` (environment, variants added and
      removed, the promotion). It never re-reads the selection, so a selection made while a promotion is in
      flight cannot slip into prod.
    - **Rollback gate.** A prod rollback does not touch the engine, so it is refused unless the target was
      compiled under the option the prod engine enforces.
- **Why.** The adversarial review found that the first build synced every group on every prod promotion. Selecting
  a variant and then promoting an unrelated workflow, or a version compiled before the selection, changed the prod
  limit for every live version, with no audit row. A rollback could leave the engine and the bundle disagreeing.
  And after a D-032 renewal resets temporal history, a version compiled under a looser variant was bounded only by
  its looser durable twin, while the engine claimed the tighter limit. A second check found the gate and the sync
  read the selection at different times; the sync now takes the options from the bundle. The final review found
  that a test promotion installed the bundle's own option, which undid a selection on test, and that a selection
  and a sync could interleave so that the older option was written last (finding F1).
- **Accepted gap.** Other live versions that bind the same tool and were compiled under an earlier selection are
  not blocked: blocking them would deadlock, since each promotion would be refused because of the others. Each
  stays bounded by the durable limit it was approved with, and the engine's in-session limit applies on top until
  a session renewal. `listPolicyVariants` and the selection's response list them as `staleVersions`, so the owner
  can recompile them.
- **Alternatives.** Apply a selection to every environment at once: this skips the soak. Sync every group on every
  promotion: the defect above. Block promotions while any live version is stale: deadlock. Install the bundle's
  own option on a test promotion, as prod does: it undid the selection on test. Hold a lock across a sync (a row
  lock on the environment, or an advisory lock): in one transaction, a failure part-way would roll back the
  registry's record of engine calls that had succeeded, leaving a policy in the engine the registry does not know
  (for a looser fee permit, a fail-open); held in an outer transaction while the inner ones write, it deadlocks the
  single-connection test registry.
- **In the app.** Govern lists the stale versions. For one live in prod, it says to compile a new version, unless
  the version live in test is in line: no stale entry names that workflow in test for any tool, and its bundle
  carries the selected option. Then it says this limit does not hold that version back from prod, that the
  promotion's other checks still apply, and links to it (`/describe/<workflow>?version=<n>`); Describe shows the
  version the link names, with its actions, and says which version is the latest.
- **Not built.** The prod soak, running the new variant in log-only beside the old one before it enforces (BL-20).
  Test has no gate: a test version compiled before a selection runs under the new engine limit with its old
  durable limit, and is listed in `staleVersions`.
- **Proven by.** `services/control-plane/test/policies.test.ts`, including a selection injected while a prod
  deploy is in flight, and on test: "keeps the test engine on the selection when a version compiled before it is
  promoted to test", "ends a test promotion on a selection committed while it was in flight", "writes the test
  engine again when the selection changes while a test promotion is writing it" and "gives up after three passes
  while the selection keeps changing, and says to try again" (exactly three passes, the engine left on the last
  pass's option, and a new selection that brings it in line).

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

## D-036 A refusal before dispatch does not close an open write (2026-12-14)

- **Decision.** The policy engine's denial, and its 409 for an invalidated policy session, prove only that the
  refused attempt was not sent. A ledger entry now records in `resendOf` (`RESERVED` or `UNKNOWN`) when its latest
  attempt resent a write whose outcome was open; `beginCall` sets it on a native resend claim and clears it on a
  fresh claim after `FAILED_DEFINITE`. The response interceptor settles a refused attempt through core's
  `refusedAttemptClass`:
  - **Without `resendOf`:** the entry closes as `FAILED_DEFINITE` and its share of the durable limit goes back, as
    before.
  - **With `resendOf`:** the entry stays open with its share. The next attempt resends under the same key once the
    in-flight window has passed, or the run parks it with `markUnknown`.
  - **What the caller sees:** a 409 still passes through unchanged. A denial of such a resend reaches the caller as
    `reconcile_required` (`ledger.resend_denied`), not as a denial, so the step does not take the denied path while
    the effect may exist.
- **Why.** Found by the adversarial review and reproduced: closing the entry released the share of a charge that
  had landed. A later charge in the same run then passed the run limit without approval, the renewed resend was
  refused as over the limit and reported as denied, and neither `markUnknown` nor compensation could see the write
  any more.
- **Alternatives.** Inferring a resend from `attempts > 1`: it cannot tell a resend from a fresh attempt after a
  definite failure, and would keep a closed write's share counted, wrongly denying later calls.
- **Consequences.** After a refused resend, the next resend waits one more in-flight window: slower, never unsafe.
  The field is optional, so older entries read unchanged. The DynamoDB adapter's replace now removes every optional
  field the new entry leaves out, so a stale `resendOf` cannot survive a fresh claim. No listed invariant changes:
  the action hash, idempotency keys and the durable counters' keys are untouched.
- **Proven by.** `services/interceptor/test/ledger-flow.test.ts` (a 409 and a denial on a resend, each followed by
  a second charge refused over the limit, parking, and a commit with exactly one effect),
  `services/interceptor/test/dynamo-ledger.test.ts`, `services/executor/test/policy-session.test.ts`,
  `libs/core/test/ledger.test.ts` ("resendOf, and a refusal before dispatch"). The run log's sentences:
  `web/test/runLog.test.tsx` ("says an earlier attempt may have landed only on a denied resend, or after a call
  that may have landed", which includes two refusals of one call around its renewal, and "promises no resend of
  a write refused with the policy session, which on the last attempt waits for an operator", on the executor's
  own events for four attempts and the operator park).
- **The run log agrees with the decision record.** For a denied resend, and for the executor's own 409s, the
  `tool.called` event says `denied` with the policy engine as the determining policy, as the decision record in the
  bucket does. A write's outcome stays `unknown`, and a read refused by a 409 is `not_called`. The event shape is
  unchanged; the reason string is core's `RESEND_DENIED_REASON`, shared by the interceptor and the executor.
- **What the run log says about a refused write** (`web/src/screens/run/logModel.ts`). The outcome stays "unknown",
  and the sentence under it depends on what the log can show:
  - **An earlier attempt may have landed** only when the event's reading is the resend-denied reading, or the log
    already holds an earlier call under the same key that was allowed and succeeded, was replayed or ended unknown.
  - **A refusal of the policy session where nothing of the write may have landed** reads "This attempt was not
    sent. Any later attempt carries the same key, so the write is made at most once." It applies to every such
    refusal: on any attempt, a call refused again after its session was renewed, and the approved lane's first send
    too. It promises no resend: on the step's last attempt, or once the run has renewed its policy session five
    times (`MAX_POLICY_GENERATION`), the write waits for an operator instead (D-025, D-032). The first wording,
    "The run sends it again under the same key on a renewed session", was untrue in both cases; the check of the
    final review's fixes found it.
  - **Any other refusal** gets a neutral sentence that claims nothing about earlier attempts.

  The web matches the two readings by phrase (`denied this resend`, `refused the policy session`): the event
  carries no reason code, since `determiningPolicies` is `['policy_engine']` for both, and the web does not import
  `@bosun/core`. A reason code on `tool.called` would remove that coupling to the executor's wording.

## D-037 The evaluation suite runs from a workstation; a deployed stage does not record its result yet (2026-12-14)

- **Decision.** The harness (`evals/`) runs the workflow's suite on the stage's pinned Bedrock models with frozen
  tools and writes one report per agent and model to `evals/results/`:
  `npm run eval -w @bosun/evals -- --suite manifest-discrepancy --stage <stage>`, or
  `make eval STAGE=<stage>` (its `SUITE` defaults to `manifest-discrepancy`). Without `--stage` the harness takes
  `BOSUN_STAGE`, then `dev`. The control plane's evaluation runner is the `unavailableEvaluations` adapter
  (`services/control-plane/src/adapters/aws/evaluations.ts`): starting an evaluation from the app answers 409
  `conflict` with "A deployed stage cannot run the evaluation suite yet. Run the evaluation harness from a
  workstation: `npm run eval -w @bosun/evals -- --suite <suite> --stage <stage>`. Its result stays in
  evals/results/ and is not recorded, so prod promotion stays closed (D-037, BL-22)." The adapter fills in the
  suite's name from the version's spec only when the spec's value is `evals/suites/<name>` (a trailing slash
  allowed) or a bare `<name>`, and the name is lower-case letters and digits joined by single hyphens
  (`manifest-discrepancy`); any other value is shown as the placeholder `<suite>`, and `<stage>` is always a
  placeholder. The spec's field is free text that a tenant, or a model drafting a spec, writes, and the command is
  meant to be pasted into a shell that holds AWS credentials. Nothing writes a harness result into the registry.
- **What demo stage 5 shows** (`demo/src/lib/harness-results.ts`, `demo/src/stages/5-agents.ts`). The platform's
  record when there is one. Otherwise the harness's reports, chosen like this:
  - **Which reports count.** Complete (not narrowed with `--case`) reports on the primary model, whose suite and
    stage, read inside the report, are the demo's suite and stage. A file that does not parse is skipped.
  - **Which set is shown.** The reports are grouped by the harness's bundle hash: one group is one set of
    workflow sources. Stage 5 shows the newest group that has a report for every agent the version's bundle names,
    matched by `name@version`, with each agent's newest report in it. It never combines reports from two groups.
    Reports of agents the bundle does not name are left out before grouping, so they can neither make a group the
    newest nor decide which agents the warning names as missing. The harness's bundle hash can never equal the
    platform's, because the harness compiles with inputs of its own (a fallback for every role, no pack policies
    or durable limits, the demo's tool catalogue), so it cannot tie a report to the version under evaluation.
  - **When the stage is degraded.** No group covers every agent (stage 5 then names the agents missing from the
    newest group); a shown report failed its gate; or an agent's newest primary report failed its gate, even when
    it belongs to another group and is not shown. A newer passing report from other sources is named in a warning
    but does not degrade the stage. The warnings that call for a new run give the command with `--stage` set to
    the demo's own stage.
  - **Evidence.** Model ids from these files go into the demo's evidence with the source `harness`, never
    `evaluation`, which is kept for the platform's own record (`demo/src/lib/evidence.ts`). The platform never saw
    the files. Stage 5's note names what it used: the platform's record, the harness's files, or none.
- **Why.** A run is many minutes of model calls (by default 78, one after another; not timed yet). It belongs in a
  job under the tenant's test inference profile that
  writes its result through the control plane, not in an HTTP request or on the control plane's task role. An
  endpoint that accepted a result from a workstation would let whoever holds the role mark a version as
  evaluated, and that mark is what the prod gate trusts.
- **Alternatives.** Run the suite inside the control plane task (rejected: it blocks a request for minutes and
  puts the tenants' model profiles on the cell's role). An operator endpoint that records a workstation result
  (rejected for now: a manual attestation where the design wants a measured gate). Remove the prod gate until
  the job exists (rejected: it would weaken a control to get a promotion through).
- **Consequences.** Until BL-22 is built no version can be promoted to prod on a deployed stage, because the gate
  finds no passed evaluation (`deployer.ts`). The demo does not promote to prod, so it is not affected. Phase B
  needs BL-22 before a tenant goes live.
- **Limits of what stage 5 shows.** Matching by `name@version` cannot tell an agent whose SOP, output schema or
  limits changed without a new version, and stage 5 does not compare a shown report's model id with the bundle's.
  A fresh harness run forms a new group and is shown instead. BL-22 removes both limits, since the platform would
  then record its own evaluation of the version.
- **Proven by.** `services/control-plane/test/evaluation-runner.test.ts` (the 409 names a suite the harness has
  and says the result is not recorded; a plain suite name is printed, with or without `evals/suites/`; `<suite>`
  is printed instead of a shell substitution, a backtick, a `;`, a quote, a `./`, `../` or absolute path, a nested
  path, an option and upper case), `demo/test/harness-results.test.ts` (the selection, including reports of an
  agent the version does not have, the degrade conditions, one truthful audience line, the command with
  `--stage`, also for a stage other than `demo`, the `harness` source),
  `demo/test/evidence-users.test.ts` (a harness id and an evaluation id are kept apart).

## D-038 The executor records the end of every wait (2026-12-14)

- **Decision.** The compiler puts one plain Lambda task, `wait_end`, between each wait and the state that acts on
  how it ended: `<step>.answered` between an approval stage and its `.decision` Choice, `<step>.unanswered`
  between the last stage's expiry and its `.expired` failure, and `<park>-answered` between an operator park and
  its `-decision` Choice. Its input is the step envelope plus `ended`: the approval's or the operator's answer,
  read from the wait's `ResultPath`, or `by: 'expiry'` with the request's origin. The executor emits:
  - **After a decision:** `approval.decided` (`approvalId`, `verdict`, `decidedBy`, and `itemKey` for an element
    of a `foreach`), then `run.resumed`. The control plane now puts the decider in the `SendTaskSuccess` output
    (`ApprovalTaskOutputSchema.decidedBy`, the deciding user's id from the verified token).
  - **Naming the wait:** `run.parked` and `run.resumed` carry `stepId` and, for an element of a `foreach`,
    `itemKey`; a `run.resumed` ends the wait of the same step and element. The elements of a `Map` over a read run
    five at a time, and a read whose denial goes to an approver or an operator (`onDeny`) waits, so two of them can
    wait at once, and the run stays parked until both are answered. A write's elements run one at a time, and an
    agent step has no wait.
  - **After an operator's answer:** `run.resumed`, whatever the answer.
  - **After the last expiry:** `approval.expired` without `escalatedTo`, then `run.resumed`. The state machine
    holds no answer then, so the approval id is derived again from the run state, as the escalated stage already
    does. The last stage now also routes the approval service's `Bosun.ApprovalExpired` there, so the expiry is
    recorded whichever clock fires first.
  - **When the request escalates:** the escalated stage's `approval` task emits `approval.expired` with
    `escalatedTo` before its `approval.requested`; the state machine opens that stage only from the first stage's
    time-out.
- **Why.** The contract defines `run.resumed`, `approval.decided` and `approval.expired`, and the run projection,
  the run log, Learn and the demo read them, but nothing in production emitted them: a run showed as parked from
  its first wait until it ended, and no timeline said who decided. Only the executor numbers run events (the step
  store's sequence); the control plane only projects them.
- **The run's path does not depend on the timeline.** The task's result is discarded (`ResultPath: null`) and no
  Choice reads anything it writes. Its events are required: a lost put fails it as `Bosun.Retryable`, and it is
  retried with the closing tasks' fixed plan (`DEFAULT_RETRY`), not the step's, which an author may cut to one
  attempt. Its state times out at the executor function's time-out plus 30 s (360 s), as compensation and the
  closing tasks do, so Step Functions never retries it beside an invocation that still runs: it waits for the
  invocation's answer, or for Lambda to stop the function (`Sandbox.Timedout`, now retried like `Lambda.Unknown`),
  after which Lambda resets the environment and the invocation puts nothing more (Step Functions, "Handling errors
  in Step Functions workflows", and Lambda, "Understanding the Lambda execution environment lifecycle", read
  2026-12-14). The function's start, at most 10 s outside its time-out, fits in the 30 s. The first build gave the
  record 60 s, so a slow record was retried while it still ran and could put its events after later states.
  Once the retries are spent, a `States.ALL` catcher continues to the same next state with the error at
  `$.waitEndError`. That field is read by no state, and the path has the same form as the compensation chain's
  `$.compensationError` and the closing task's `$.finishError`: a new top-level field, valid at the top level and
  inside a `Map`. A catcher with `ResultPath: null` was not used, because nothing in our definitions relies on it.
- **Alternatives.**
  - Emit from the next task. Rejected: a rejection, an expiry and an operator's "continue" or "abandon" each lead
    somewhere else, often to a `Pass` or `Fail` state with no task, so the end of a wait would be recorded on some
    paths only.
  - Let the control plane write run events when it decides. Rejected: a second writer would need its own numbering,
    racing the executor's sequence, and the control plane never sees the state machine's own time-out.
  - Let the web infer the end of a wait from later events. Rejected: the stored run status would stay wrong for
    every reader of the API, Learn and the demo would each infer differently, and a rejection, an expiry or an
    operator's "continue" leaves no later event that says so.
  - Deduplicate retried records with step-store markers. Rejected: marking first loses the events on a failed put,
    and marking after does not stop a partial put from being sent again.
- **Consequences.**
  - Each end of a wait costs one Lambda invocation and one more state transition.
  - The decider's user id now also sits in the state machine's data at the wait's `ResultPath`, and so in the
    execution history, next to the approval id that was already there. It is the platform's user id, not a name
    or an address, and the audit record and the run event carry it anyway.
  - A retried record can put its events twice under new sequence numbers: after a partial put, after a put that
    landed before the function failed or was stopped, or after a Lambda service error. Nothing deduplicates run
    events by content: the projector keys on `(run_id, seq)`, and the run log can show the line twice. The retry
    starts only once the first invocation has ended, so the copy comes after that invocation's events and before
    any event of a later state; the one exception is a Lambda service error returned while the function still
    runs, which nothing on our side can rule out. The folds (`libs/core/src/events.ts`) give the same projection
    with or without such a copy, and also when a copy comes later, as one from a step attempt that Step Functions
    timed out while it still ran (D-040) can:
    - **Run status.** The run is parked while any wait is open. Waits are a set keyed by step and element: a
      repeated `run.parked` opens nothing more, and a `run.resumed` closes its own key only, so a repeated one
      changes nothing. One case remains: a copy of `run.resumed` that came after the same step and element parked
      again would close the new wait. Only a record still running beside its retry could produce it, which is the
      exception above.
    - **Step records.** Once a step completed (its record in the step store is written once, by the first
      completion), a later `step.started`, `step.retried` or `step.failed` of it changes nothing, and a later
      `step.completed` changes only the attempt count, which it can raise. Once an attempt ended (completed,
      failed, rejected or expired), a later `approval.requested`, `approval.decided`, `approval.expired` or denied
      `tool.called` changes nothing; only a new `step.started` opens the step again. A `step.failed` whose attempt
      number is below that of the step's latest `step.started` ends nothing: Step Functions stopped waiting for
      that attempt and started the next one, which goes on. Two cases remain. Wait and denial events carry no attempt number, so one put late by an attempt
      Step Functions stopped waiting for, while the next attempt runs, still sets the step's status until that
      attempt's own events follow. And an operator's retry starts the numbers at 1 again, so a failure put late
      by an attempt from before it still ends the new attempt; it can only come while that invocation runs, at
      most the function's time-out after it started.
    - **Cost.** A record emits no `model.called`, so it adds no cost twice.
  - The expiry's approval id comes from the current run state and deployment record. If the target's connection is
    replaced while the last stage waits, that id names no request: the limit the escalated stage already has.
  - When the approval service's `Bosun.ApprovalExpired` ends the last stage, the run's error cause is now the
    compiled "Nobody decided … in time" text instead of the service's own. The error name and the route are
    unchanged.
  - Compatibility: `decidedBy` is required. An executor without the `wait_end` kind answers `Bosun.Fatal`, and an
    older control plane's output without the decider fails the record's parse. Both go to the catcher, so the run
    takes its path without the events. State machines compiled before this never invoke the task.
  - No IAM change. The workflow role's only statement (`InvokeExecutor` in `infra/lib/pool-stack.ts`) allows the
    executor's alias whatever the task, and the record makes only calls the executor already makes.
  - A record whose retries are spent leaves its events out. Only the `run.resumed` of the last open wait returns a
    run to `running`, so the stored status then stays `parked` until the run ends, and the run screen keeps naming
    the old park.
- **What the readers show.**
  - **Run log** (`web/src/screens/run/logModel.ts`). It follows the waits by the projector's rule (`openWaits`),
    and each park and resume line names its wait: "At step <step> · <item>", the step alone outside a `foreach`.
    The end of the last open wait reads "The run resumes", a rejection and an expiry too, with "The wait at step
    <step> · <item> has ended."; a wait that ends while another is still open reads "The run is still waiting"
    and counts the others ("… has ended; 1 more is still open."). The decision line comes from
    `approval.decided`: "A person approved" or "A person rejected", and "Decided by" the decider's name. An
    operator park is called "asked again" only when no event for that step and element came since its previous
    operator park, which is what a Step Functions re-delivery looks like; an answered park is followed by
    `run.resumed`, and a step that runs again shows its own events first, so the rule gives the same answer even
    when a record's events are missing. Another element's events and parks say nothing about this one. A park
    that names no element (a step outside a `foreach`, or an event from before the executor named elements) ends
    with any event of its step, and an event that names no step ends every park. Lines repeated by a retried
    record are not collapsed.
  - **Run screen** (`web/src/screens/run/RunLogScreen.tsx`). Its stamp follows the run's stored status, so it says
    "Running" only once the last open wait has ended. While the run is parked, the stamp names what the open waits
    wait for when they all agree ("Waiting for approval", "Waiting for an operator") and says "Waiting" when they
    differ. The "Review and decide" link to the open operator request shows while any open wait is for an operator.
  - **Demo runner** (`demo/src/lib/print.ts`). Stage 7 prints the `approval.decided` line (verdict and the
    decider's user id), and each wait's `run parked: waiting for <reason> at <step>` and `run resumed at <step>`
    lines, `<step>[<item key>]` for an element of a `foreach`, as the element's own step lines name it. Stage 8's
    trace lists the approval's verdict under the step and item it gated.
  - **Learn** (`describeTrace`, `services/control-plane/src/modules/learn/service.ts`). The trace given to the
    model that proposes improvements reads "approval not decided in time; the request moved to <role>" for an
    `approval.expired` with `escalatedTo`, and "approval not decided in time; the request ended" without it.
- **Unconfirmed until it runs on AWS.** Step Functions accepting the new states, the nested `ended.result.$` path
  in the task's payload, and the `$.waitEndError` catcher. They are standard ASL and pass the local checker
  (`checkAsl`), but no state machine with them has been created yet.
- **Proven by.** `libs/core/test/compile.test.ts` (every wait is followed by its record, which goes to the same
  Choice or failure whether it succeeds or fails; a record retries a lost put even when its step has one attempt;
  "times a task out only after the executor would have answered, and never beside a running one"),
  `libs/contracts/test/execution.test.ts` (the `wait_end` shapes and refusals, a required decider),
  `libs/contracts/test/records.test.ts` (`itemKey` on `run.parked` and `run.resumed`),
  `libs/core/test/events.test.ts` ("copies of events from a task that ran again", "waits of the elements of a
  foreach"), `infra/test/pool.test.ts` (the function's time-out is the shared constant),
  `services/executor/test/waits.test.ts` (events and their order for approved, rejected, escalated and expired
  requests, for an element and for a gate; every operator answer; two elements waiting at once; a failed put
  fails as retryable and changes no step record), `services/control-plane/test/approvals.test.ts` (the task
  output carries the decider),
  `web/test/runLog.test.tsx` (when a park is "asked again", with and without `run.resumed`; "names each wait by
  its step and element, so two elements waiting at once are two waits"; "follows the waits as the projector
  does, and names what they wait for only when they agree"; "says the run resumes at the end of every wait, a
  rejection and an expiry too"), `web/test/operator.test.tsx` (the stamp says "Running" once the answer resumes
  the run; "keeps naming what the run waits for while one of two elements waiting at once is answered"),
  `web/test/fixtures.test.ts` ("folds the status as the projector does: parked while the wait of any element is
  open"), `demo/test/print.test.ts` (each park and resume names its element) and
  `services/control-plane/test/learn.test.ts` ("tells an approval that moved to the next role from one that ended
  without a decision").

## D-039 A control-plane task takes traffic only once it is ready (2026-12-14)

- **Decision.** The load balancer's target group checks `/readyz`, not `/health`. `/readyz` answers 503 until
  `main.ts` has applied the registry migrations and started the workers, then 200 for the life of the process. The
  container's own health check stays on `/health` (liveness), which answers as soon as the server listens, so a
  task that is still migrating is not stopped by its own check. The ECS service keeps `minHealthyPercent` 100 with
  the deployment circuit breaker and rollback on, and ignores the load balancer's verdict for 180 s after a task
  starts, time for a paused registry to wake and the migration to run (`infra/lib/cell-stack.ts`). Registry
  migrations expand, then contract (`docs/CONTRIBUTING.md`, rule 14), so the tasks still running the previous image
  keep working on the new schema. What that gives:
  - **While at least one task is ready,** the load balancer sends traffic only to ready tasks. On an update the
    old tasks keep serving until a new one is ready. A migration that never succeeds keeps the new task unready;
    ECS replaces it after the grace period, and after three such tasks the circuit breaker rolls back to the
    previous deployment and the deploy fails.
  - **When no task is ready,** the load balancer fails open: a target group whose targets are all unhealthy sends
    requests to all of them (Elastic Load Balancing documentation, health checks for target groups, read
    2026-12-14). So on a first deployment whose migration keeps failing, the only task receives requests once it
    has failed its health checks. On a first deployment nothing outside the VPC can reach the load balancer yet:
    it is internal, and CloudFront's VPC origin, the only way in, belongs to the Web stack, which is deployed after
    the Cell stack and references its load balancer. After three replaced tasks the circuit breaker marks the
    deployment failed and starts no more tasks, because there is no completed deployment to roll back to (Amazon
    ECS documentation, deployment circuit breaker, read 2026-12-14). The same fail-open applies when the only task
    of `dev` or `demo` (one task each) stops and its replacement cannot get ready, for example while the registry
    is unavailable; the requests it then receives fail on the registry, as they would on any task.
- **Why.** NFR-23: a platform deploy must not fail or repeat an in-flight step. The first build's target group
  checked `/health`, so a task whose migrations had not finished took traffic, served new code against the old
  schema with no queue consumers, and a deploy that could not migrate still succeeded. The final review (finding
  F7) found that the first wording of this fix, "a task whose migrations never succeed never takes traffic", does
  not hold when no task is ready.
- **Alternatives.** Keep the target group on `/health`: the defect above. Make `/readyz` a deep check that queries
  the registry on every call: a registry blip would mark every task unhealthy at once, and ECS would replace them
  all in the middle of the outage, which is why `/readyz` stays 200 once ready. Close the fail-open on a first
  deployment: no client outside the VPC can reach the task then, so it would add a mechanism for no exposure.
  Revisit if a cell is ever first deployed where clients can already reach its load balancer.
- **Consequences.** A registry outage after start-up does not fail `/readyz`; the 5xx-rate alarm reports it
  instead (`docs/OPERATIONS.md`). A migration that fails is corrected in place, never followed by a new one, because
  the runner stops at the first failure and never reaches a later file (`docs/OPERATIONS.md`, "Roll back").
- **Not confirmed on AWS.** The timings (wake, migrate, two passing checks within the 180 s grace period) and the
  circuit breaker's behaviour on this service have not been observed; nothing has been deployed (B-01).
- **Proven by.** `services/control-plane/test/health.test.ts` ("answers /health without a database; /readyz is 503
  until marked ready, then 200 with no deep check" and "is ready once the registry is migrated, and sets security
  headers"), `infra/test/cell.test.ts` (the target group checks `/readyz`; "keeps the container check on liveness
  and gives a new task time to wake the registry and migrate"), `services/control-plane/test/migration-rules.test.ts`
  (expand, then contract), `services/control-plane/test/db.test.ts` ("refuses a migration that changed after it
  was applied").

## D-040 A step lasts at most the executor's time-out less a report margin, 300 s; its state 30 s more (2026-12-14)

- **Decision.** One constant, `EXECUTOR_FUNCTION_TIMEOUT_SECONDS` (330, `libs/contracts/src/execution.ts`), is the
  executor function's time-out in the pool stack and what the compiler sizes the state machine by:
  - **The longest step.** The validator refuses a step time-out above `MAX_STEP_TIMEOUT_SECONDS`, which is that
    time-out less `TASK_REPORT_MARGIN_SECONDS` (30, `libs/core/src/defaults.ts`): 300 s, with `timeout_too_long`
    ("One attempt of a step lasts at most 300 seconds."). It accepted 900 s before. An agent session's default,
    300 s, is exactly the ceiling.
  - **The state of a step task** (and of a `foreach` step's items task) times out at the step's time-out plus the
    margin, at most the function's time-out. It timed out at the step's time-out before.
  - **One attempt, one time-out.** The executor keeps a whole attempt within the step's time-out: the passes of a
    governed call, its reconcile read and replay or resend included, share it (`governedCall`), and so do the tries
    of a structured model call and its corrective re-ask (`converseWithFallback`); a model try that would have less
    than 1 s is not made, and the attempt fails as retryable (`Bosun.Retryable`, or `Bosun.Throttled` when its last
    try was throttled). A governed call's pass is still sent, with `send`'s floor of 1 s; a write cut off that way
    stays open for the ledger (see below). Each call or try had the whole time-out again before: a 60 s agent step
    whose model did not answer took 116 s, and a 60 s write whose reconcile read and replay each took their whole
    time took 165 s (measured by `services/executor/test/timeouts.test.ts` before the change).
  - **Tasks without a time-out of their own** (the record of a wait's end, compensation, the closing tasks) time out
    after the function, at 360 s (D-038), and Lambda stopping the function (`Sandbox.Timedout`) is retried like
    `Lambda.Unknown`.
- **Why.** The ceiling of 900 s, "a Lambda invocation, which AWS ends after 15 minutes", ignored the function's own
  330 s, and Lambda's maximum is now 1,800 s anyway (Lambda, "Configure Lambda Event Function timeout", read
  2026-12-14). A step time-out between about 330 and 900 s passed validation and was then cut off by Lambda, so
  the task could not report its own time-out. And the executor starts a step's clock only once it has read the run
  state, then reports after the clock ran out, while the state timed out at the step's time-out exactly (an agent
  step left itself 2 s for both): Step Functions could time an attempt out just before it reported, retry it beside
  the invocation that still ran, and that invocation's events came late. On a write's last attempt,
  `States.Timeout` is not `Bosun.OutcomeUnknown`, so the run went to compensation instead of parking the write for
  a person.
- **Alternatives.**
  - A longer function time-out, to keep 900 s. Rejected: no step needs it (NFR-12: an agent step's hard time-out is
    300 s), and a hung invocation would hold its run that much longer.
  - A step task's state timing out after the function, as the records do. Rejected: the step's time-out would then
    be enforced only by the executor, and §6.8 keeps one outside the host ("the step timeout in Step Functions").
  - Starting the executor's clock earlier. Rejected: the function's start and the report still fall outside it.
- **Consequences.**
  - It narrows what authors may write: a spec with a step time-out above 300 s that validated before now fails
    with `timeout_too_long`. No spec in the repository has one; the manifest-discrepancy workflow's longest is
    300 s.
  - An attempt can still outlast its state if something outside the call budgets hangs, a store read or the event
    put. Step Functions then retries beside it, as before: the ledger keeps its writes safe (D-025, D-036), and the
    folds keep a completed step completed and let the attempt's late failure end nothing (D-038). A late wait or
    denial event of it can still show on the step until the next attempt's own events follow.
  - A retry after a state time-out starts up to 30 s later than before. A record, compensation or closing task
    that hangs holds its run for up to 360 s an attempt: the closing tasks' state timed out at 60 s and
    compensation's at 900 s before. Compensation stays above the function's time-out, as it was, and no longer
    follows the step ceiling it was tied to.
  - When a governed call's first pass used most of the attempt, its reconcile read and its replay get what is left,
    at least 1 s each. One cut off that way leaves the write open, and the next attempt reconciles it again.
  - The function's time-out is one edit, and the pool stack's test checks the deployed value against the constant.
  - Not observed on AWS: `Sandbox.Timedout` for a stopped Node.js 24 function, and the start of an execution
    environment taking at most 10 s outside the function's time-out, are from the Step Functions and Lambda
    documentation (read 2026-12-14); nothing has been deployed (B-01).
- **Proven by.** `libs/core/test/validate.test.ts` ("takes a step of up to the executor function’s time-out less
  the report margin, and none longer"), `libs/core/test/helpers.test.ts` (every default time-out fits),
  `libs/core/test/compile.test.ts` ("times a task out only after the executor would have answered, and never
  beside a running one"), `services/executor/test/timeouts.test.ts` (a read whose target never answers, a write
  whose response is lost on its first and last attempt, a reconcile read and replay, a model call and an agent
  session: each answers within the step's time-out with the error its state routes), `infra/test/pool.test.ts`
  (the function's time-out is the constant).

## D-041 Keep the callback of the current approval stage (2026-12-16)

- **Decision.** A request keeps its id across escalation. The executor sends the stage and the state's retry count
  with each callback token. Under the approval row lock, intake accepts a higher attempt of the same stage or the
  transition to the designated escalation role. It preserves the original action, author and requester. A message
  arriving after a decision cannot reopen it. The API never returns the callback token or retry count.
- **Why.** Queue order and the registry's expiry sweep can disagree. A delayed first-stage delivery used to
  overwrite the new token. The next approver could then decide successfully in the inbox while the workflow
  continued to wait. If the sweep moves first, a null `task_attempt` keeps decisions closed until the callback
  arrives. If the callback moves first, intake also records the escalation in the audit trail.
- **Alternatives.** Last delivery wins loses the new token. A new approval id for each role would split a single
  decision across records and require changing the link, decision uniqueness and callback contract.
- **Consequences.** Apply migration 0005 and roll out the control plane before the executor. Older queue messages
  default to the first stage, attempt zero. Drain any old waits before an upgrade because their messages cannot
  identify a later stage. A missing escalation message can leave a role unable to decide until expiry. Check
  queue delivery and the dead-letter queue. Revisit the ordering key if workflows gain manual state redrive.
- **Trace.** An explicit gate starts one approval step and exits through the approved or rejected port. Expiry
  ends it as failed. A denial on a tool keeps its existing tool step. The log shows only the current role waiting.
- **Proven by.** `services/control-plane/test/approvals.test.ts` covers both orders, a delayed first stage, stale
  retries, mismatched actions and roles, and terminal decisions. `services/executor/test/waits.test.ts` and
  `web/test/runLog.test.tsx` cover the trace and role change. Queue delivery on AWS remains to be exercised.
