# ADR-0037: Rule of Two capability profile, checked when an agent is published

- **Status:** Accepted (2026-12-08)
- **Horizon:** MVP: profile computed from the definition and the tenant's current policies at publish; tenant setting off / warn / enforce (default warn); shown in the agent editor and the review. Long-term: re-evaluate published versions when policies change, include egress rules and connection sensitivity labels in the profile, and per-run (session) tracking of which legs actually occurred.

## Context
Meta's "Agents Rule of Two" says an agent session should hold at most two of [A] untrustworthy input, [B] access to
sensitive data or systems, [C] the ability to change state or communicate externally. If it needs all three, a person
approves the [C] actions. Our controls checked each grant separately: a tool allow-list per version, Cedar per call,
approvals for destructive actions. None of them looked at the *combination* a definition creates. A builder could add
an e-mail tool to a read-only investigator and publish it without anyone being told that the agent now holds all three.

## Requirements
- the combination is visible to the builder before publishing, and to administrators afterwards
- the assessment uses the same policies that will decide at run time, so it is not a second rule language
- tenants choose whether a violation warns or blocks
- no false sense of safety: conditional policies must not hide an ungated action

## Options considered
- documentation and training only
- a static rule per tool ("e-mail tools need approval for agents"): too blunt, and duplicates Cedar
- run-time tracking only (block the third leg when it happens in a session): stronger, but needs taint tracking across steps; later
- **profile at publish, from the definition and Cedar evaluated with no input (chosen)**

## Decision
At publish the platform computes a profile. [A] is always true for agents. [B] holds when knowledge retrieval is
enabled or any granted tool is a read. [C] holds for any write or destructive tool, any workflow tool, and any sub-agent
whose own published profile has [C]. Each granted connector tool is evaluated with the tenant's policies for this agent
with **empty input**. `allow` counts as ungated, `require_approval` as gated, and `deny` as a blocked grant (reported,
adds no capability). An empty input makes conditional rules (for example "refunds above EUR 100 need approval") count
as ungated, so the check errs towards warning. The profile passes when A+B+C do not all hold, or when every [C] action
is gated. The tenant setting decides the outcome: `warn` publishes and records `agent.published` with outcome
`warning`; `enforce` refuses with `POLICY_DENIED` and records `agent.publish_refused`; `off` skips the check.

## Consequences
+ builders see the risk of a definition while editing it, in the language of a published framework
+ administrators can require that any agent with all three properties has a person in the loop for its actions
+ dead grants (tools the policy never permits) surface as clean-up items
− it assesses potential, not behaviour: a profile can warn about an action the agent never takes (the review report shows actual use)
− a policy change after publish can change a version's profile; MVP shows the current profile on the review page, not an automatic re-check

## Risks
- builders treat "warn" as noise; mitigation: the review page lists warnings next to actual usage, and tenants can switch to enforce

## Reconsider when
- we add per-session taint tracking (then [A] and [B] can be measured per run instead of assumed)
- connections get data-sensitivity labels (then [B] can depend on which data a tool returns)
