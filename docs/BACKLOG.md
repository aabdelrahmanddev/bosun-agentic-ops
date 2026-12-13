# Backlog

Work that is known and deliberately not done in Phase A. Each item says what is missing, why it was left, and
what would trigger doing it. Code that refers to a gap names its item here; there are no `TODO` comments without
one.

Last updated: 2026-12-13.

| Id | Item | Why it was left | Do it when |
|---|---|---|---|
| BL-01 | **Proof job for custom per-call rules.** The design's "proven per call" label needs a job that compiles a tenant's Cedar rule and its property with the Cedar symbolic compiler and an SMT solver (cvc5) and proves the property for every input. Today custom rules get the bounded ceiling check and the label "analysed" (D-010). | Needs Rust and cvc5 in a build image, and A-33 (the symbolic compiler on AgentCore's entity model) is untested. | A tenant needs a custom rule labelled "proven". |
| BL-02 | **Private networking.** Fargate tasks run in public subnets behind an internal load balancer, and the agent host runtime uses PUBLIC network mode (D-020). Production needs private subnets with VPC endpoints (or a NAT gateway) and the runtime in VPC mode. | Fixed monthly cost against the $100 budget. | Phase B, before any real tenant data. |
| BL-03 | **Secret rotation** for the registry secret and the lane client secrets. | Rotation functions need a network path to the database and to Secrets Manager that the dev and demo stages do not have. | With BL-02. |
| BL-04 | **AWS WAF** on the CloudFront distribution. | Its fixed monthly price is a noticeable share of the budget; the API authenticates and rate-limits. | Public sign-up (Phase C), or earlier if abuse appears. |
| BL-05 | **Compensation when Step Functions times a parked run out.** A run that hits its top-level deadline while waiting for an approval ends without running its compensation chain; the top-level `TimeoutSeconds` is only a backstop. | The approval wait has its own timeout that runs compensation; the backstop fires only if that fails. | Before production, or if a run is ever seen ending this way. |
| BL-06 | **Default fee amount across tenants.** The core rule `ont:ReweighFeeRule` carries EUR 180 as its default amount. Northwind bills in USD, so a tenant without its own extension would inherit a EUR amount. | One demo tenant; the amount is a tenant parameter in practice. | A second freight tenant goes live. |
| BL-07 | **Meaning of `ont:refines`.** A tenant rule that refines a core rule can today only restate the core parameters. Whether it may tighten them, and how the difference is shown to the reviewer, is not defined. | No tenant needs it in the demo. | A tenant asks to tighten a core rule. |
| BL-08 | **Greenlight verification of the pack.** Every policy is labelled "tested", none "verified" (D-019). | Preview access unconfirmed (`docs/BLOCKED.md` B-03). | Access is granted. |
| BL-09 | **Code splitting of the web app.** The production bundle is one 576 kB chunk (170 kB compressed). | Fine for a laptop demo; no slow-network requirement yet. | Users on slow connections, or the bundle grows past 800 kB. |
| BL-10 | **Phase B and C scope of the design** (§14.2): billing, free trial placement, automated pool-account creation, the placement service, Amazon Quick, Region failover. | Out of Phase A scope (D-004). | The roadmap reaches them. |
| BL-11 | **Model prices reconciled against the bill.** `MODEL_PRICES` in `infra/lib/config.ts` uses Anthropic's API list prices and takes the higher figure wherever there is a choice; Amazon Bedrock's own prices for these models were not readable here. | No AWS account access during the build. | After the first real runs: compare a day's Cost Explorer total for Bedrock with the sum of the run events' model costs, and correct the table. |
| BL-12 | **Clean-up routes** for ontology proposals, custom policies and workflow versions. The demo's `reset` removes them through the database instead of the API. | No product need in Phase A; a deletion needs its own audit and approval story. | A tenant asks to withdraw a proposal or a version. |
| BL-13 | **Container list in the customer e-mail.** The e-mail names the shipment and the number of corrected containers, not each container, because the step expression language has no `join`. | Adding a function to the expression language is a compiler change with its own tests. | A design partner asks for the list. |
| BL-14 | **Shared helper for one-off ECS tasks.** `scripts/deploy.ts` (migrations) and `demo/src/lib/registry-seed.ts` (registry seed) each start a one-off Fargate task with their own wrapper around `aws ecs run-task`. | Two call sites. | A third caller appears. |
