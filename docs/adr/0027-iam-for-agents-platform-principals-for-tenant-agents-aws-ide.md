# ADR-0027: IAM for agents: platform principals for tenant agents, AWS identities for workloads

- **Status:** Accepted (2026-12-08)
- **Horizon:** MVP: ECS task roles; every tenant agent version is a principal in our authorization model. Long-term: IAM agent and workload identity (preview today) for platform workloads and silo tenants; delegated user credentials through a credential broker.

## Context
AWS announced IAM agent and workload identity (preview, Dec 2026): attested, short-lived credentials per workload with CloudTrail attribution. Our tenant agents are rows interpreted by a shared harness; thousands of them run in the same worker tasks.

## Requirements
- every agent action attributable to tenant, agent version, run and on-behalf-of user
- agents receive only the credentials for the current call
- no dependency on preview features in production

## Options considered
- one IAM identity per tenant-defined agent
- task roles only, agent identity in our model (chosen for MVP)
- IAM agent identity per platform workload and per silo tenant (chosen for Phase 3)

## Decision
Tenant agents are principals in *our* model (`Agent::"<agentId>"` with version, allowed tools, workspace, on-behalf-of user), evaluated by our Cedar PDP at the tool gateway. AWS IAM identities stay per workload (API, worker, and later runtime hosts). When IAM agent identity is GA, platform workloads and silo tenants adopt it for attestation and attribution; tenant-agent semantics remain ours.

## Consequences
+ enforcement where the business context is (tool gateway)
+ no explosion of IAM principals
+ CloudTrail attribution per workload later without redesign
− AWS-level logs show the worker role, not the tenant agent (our audit carries that)

## Risks
- a code defect in the worker could request any tenant secret its role allows (mitigated by path + tag conditions; STS session tags per tenant in Phase 2)

## Reconsider when
- IAM agent identity is GA and supports on-behalf-of-user delegation and tenant attributes we can map
- customers require AWS-level attribution per agent
