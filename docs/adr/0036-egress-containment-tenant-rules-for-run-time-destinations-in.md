# ADR-0036: Egress containment: tenant rules for run-time destinations, enforced in the tool gateway

- **Status:** Accepted (2026-12-08)
- **Horizon:** MVP: allow-lists per tenant for e-mail recipients (domain or address), chat channels and HTTP hosts; *enforce* and *monitor* modes; checked in the tool gateway; review of unlisted attempts. Long-term: per-workspace rules, rules scoped to one connection or agent, AWS Network Firewall domain lists as a second layer, data-classification-aware rules (for example "documents tagged confidential only to the customer's own domain").

## Context
An agent that reads untrusted content (a carrier manifest, an inbound e-mail) and can see private data must not be able
to send that data anywhere an attacker chooses. This is Willison's "lethal trifecta" and the first of Coder's five
requirements, "contain the data" ([research](../research/ai-operating-layer.md)). Before this ADR the HTTP connector was
limited to the hosts in its connection config. Nothing limited the recipients of `send_email` or the channel of
`post_message`. Both are filled from templates or from agent output at run time.

## Requirements
- a call to an unapproved destination never leaves, even when the agent, the workflow template or an approver asks for it
- the check cannot be bypassed by any principal (agent, workflow run, user)
- tenants can learn what their automations send where before they block it
- every refusal and every unlisted send is attributable and reviewable
- no change to connector code for each new destination type

## Options considered
- network-level allow-list only (NAT plus AWS Network Firewall domain lists): sees the mail provider, not the recipient
- per-connection allow-lists in connector config (what the HTTP connector had): scattered, unaudited, easy to forget
- a Cedar rule per destination: possible, but destinations are data that changes often; Cedar should hold business rules
- **tenant egress rules checked by the tool gateway from destination fields declared in the action spec (chosen)**

## Decision
Each connector action that sends to a run-time destination declares it in its spec: `egress: { channel, fields }`
(e-mail `to`/`cc`, chat `channel`, HTTP host from `baseUrl` + `path`). The tool gateway extracts the destinations,
normalises them and asks the tenant's rule store which ones no rule admits. In **enforce** mode any such destination
refuses the whole call (`EGRESS_DENIED`, audit `egress.denied` with channel and destinations). In **monitor** mode the
call proceeds and `egress.unlisted` is recorded. The check runs after the policy decision and **before** an approval
is requested, credentials are read or anything is executed. It runs again when an approved call executes. If the rule
store cannot be read, the call is refused (fail closed). Rules are administered with `policy:manage` and audited. New
tenants start in enforce mode. Tenants that existed before the migration start in monitor mode so that nothing they
already rely on breaks without warning.

## Consequences
+ the exfiltration leg of the trifecta is closed for every agent and workflow, independent of prompts or model behaviour
+ approvers are never asked to approve a call that cannot be sent, and cannot widen egress by approving
+ monitor mode turns rollout into a review task instead of an outage
− new customers or partners need a rule before automation can write to them (support desks replying to unknown senders should use monitor mode or reply-to-sender workflows; see risks)
− destinations hidden inside free text (a URL in a message body) are not destinations: the control is about where data is sent, not what the text says

## Risks
- a support workflow that replies to arbitrary senders cannot run in enforce mode without a `*` rule; mitigation: monitor mode plus review, and Phase 2 "reply to the verified sender of the triggering message" as a rule type (SES verdicts for SPF/DKIM)
- a lookalike domain admitted by a careless wildcard; mitigation: suffix rules require `*.` and match whole labels (tested)

## Reconsider when
- connectors gain destinations we cannot express as e-mail, channel or host (for example file shares or S3 buckets of a partner)
- a customer needs per-workspace or per-agent rules
