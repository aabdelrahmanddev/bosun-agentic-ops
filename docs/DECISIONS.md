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
