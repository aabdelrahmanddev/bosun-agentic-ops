# Alignment + AWS-style diagrams task (started 2026-12-08)

STATUS: DONE

Resume cron job id: afa73143 (hourly at :17). Delete it when done.

## Steps
- [x] 1. Auto-resume schedule created
- [x] 2. Audit docs and code against the brief (gap list below)
- [x] 3. AWS-style diagram generator (docs/diagrams/build.py, icons, SVG + PNG)
- [x] 4. Draw diagrams (12 done, docs/diagrams/*.svg|png): platform, account/network, tenant isolation, control/data plane, agent exec, workflow exec, integration exec, identity/authz, data/context flow, observability, deployment, ownership boundaries
- [x] 5. Embed diagrams in docs/03-system-design.md (README/D6 refs pending in step 6) + docs/diagrams/README.md
- [x] 6. Fix audit gaps
- [x] 7. Re-verify (typecheck, vitest, build, cdk synth), rebuild zip, SendUserFile, set STATUS: DONE, CronDelete

## Gap list (from step 2 audit, 2026-12-08)
D1: [x] G1 per-platform deep comparison (LangGraph, CrewAI, LlamaIndex, OpenAI, Anthropic, Copilot Studio, AutoGen, Zapier, Make, Workato, Dify, Relevance AI, Dust, Sierra, Decagon) w/ adopt/avoid
    [x] G2 big-tech engineering lessons (Uber, Google Vertex/ADK, Amazon/AWS, Microsoft, OpenAI, Anthropic, Netflix, LinkedIn, Stripe, Airbnb)
    [x] G3 manifest domain research (structure, lifecycle, validation, related docs) check
D2: [x] G5 per-service deep dives A-H with 10 research steps (state sessions not reviewed)
    [x] G6 AgentCore + Strands component placement
    [x] G7 full stack evaluation catalogue (9 questions) incl Lambda/EKS/APIGW/PrivateLink/Kinesis/ElastiCache/DynamoDB/OpenSearch/IdC/SecHub/GuardDuty/Orgs/X-Ray/Grafana
    [x] G8 IaC comparison CDK/Terraform/CFN
    [x] G9 SaaS Factory control/application plane terms + refs; G10 WA pillar risks incl sustainability
D3: [x] G11 AWS-style diagrams (11 + boundary)
    [x] G12 component catalogue (service, resp, I/O, comms, boundary, scaling, failure, ops, cost)
    [x] G13 sequence diagrams: create agent, agent calls tool, long-running resume, quota exceeded + mapping to required 10
    [x] G14 tenant context propagation table (16 channels)
    [x] G15 noisy neighbour incl thousands of concurrent executions
    [x] G16 tenant lifecycle (suspend, export, delete, retention)
    [x] G17 isolation per resource type x tier
    [x] G18 engine capability matrix (compensation, DLQ, parallel, pause/resume, replay...)
    [x] G19 engine options comparison + who-owns Q&A; definition-change while running
    [x] G20 node catalogue full list w/ status; G21 (done)
    [x] G22 agent builder 16 steps, definition fields, lifecycle incl Evaluate/Deprecate
    [x] G23 harness vs definition table (planning, reflection, delegation, guardrails, eval, recovery)
    [x] G24 integrations (OAuth refresh, MCP, A2A, PrivateLink, DB conns, 3rd-party SDK)
    [x] G25 context & memory responsibilities; G26 policy checkpoints; G27 model gateway ownership
    [x] G28 security/reliability/scalability/observability/cost sections; G29 (done) DB indexing/partitioning/retention
D4: [x] G32 tool-gateway failure test (secret store down); [x] G33 NL agent drafting (API+UI), node test (dry run), agent deprecate status
D5: [x] G34 ADRs 0027-0035 + Requirements/Risks/Reconsider on all; index topic mapping; [x] G35 B6 boundary Q&A; [x] G36 roadmap 6.1 brief phases, 6.2 ownership evolution, 6.3 exit criteria (k6)
D6: [x] G37 2.1 diagram map, demo extras, component reasons, boundaries, cost, alternatives, §7 2-3 year evolution, weaknesses

## Notes (session 2)
- D3 got sections 2.1, 3.1-3.5, 4.1-4.2, 5.1-5.5, 6.1-6.5, 7 table, 8.1-8.2, 9 indexing/retention, 10.13-10.16 + mapping, 13.1, 14.1, 15 diagrams, 17-22.
- Code: tenant suspension now blocks webhooks (resolveEndpoint joins tenants active) and work claims; test in isolation.test.ts (passes).
- D3 PROMISES (must implement in G33): POST /api/agents/draft (NL drafting, validated, not saved) + UI "Draft with AI"; POST /api/agents/:id/deprecate (blocks new runs + new references, pinned uses keep working); ADR-0027 IAM for agents; roadmap Phase 2 exit includes load test (k6).
- Code done (session 2): POST /api/agents/draft + UI Draft with AI; POST /api/agents/:id/deprecate + UI; POST /api/workflows/:id/nodes/:nodeId/test (dry run via ToolGateway.preview) + UI Test step; secret store outage fail-closed retryable. Full suite: 15 files / 107 tests passing (2026-12-08 02:34).
- Remaining: update 04 doc (features + test counts 107), D1 G1-G3, D2 G5-G10, D5 G34-G36 (incl ADR-0027 IAM for agents, load test exit criterion), D6 G37, README diagrams link, then step 7.
- D1 done (2.1 manifest, 6.1 platform table, 6.2 big-tech lessons, [S] sources in research/sources-platforms.md). D2 done (2.4 ten steps, 2.5 AgentCore/Strands, WA risks, SaaS Factory terms, 6.1 nine-question catalogue, 6.2 IaC).

- Session 2 final (2026-12-08): ADRs 0027-0035 + B6, index topic mapping, D5 roadmap 6.1-6.4, D6 additions; typecheck/107 tests/build/synth green; fresh unzip npm ci + typecheck + 107 tests green; zip sent.
