> Synthetic data: the worked examples in this folder use fictional companies, shipments and figures that exist only for the Bosun demo.

# Agent SOPs

An agentic step of a workflow is defined by an **Agent SOP**: a Markdown document that tells the agent what to do,
step by step, with constraints marked MUST, SHOULD and MAY (RFC 2119). A Workflow Spec plus its SOPs is the whole
artifact; there is no code per agent (design §6.2, TD-04).

## What is here

| Agent | Current version | Files | What it is |
|---|---|---|---|
| `manifest-extractor` | 1 | `manifest-extractor.sop.md`, `.output.schema.json`, `.examples.md` | One model call, no tools. Raw carrier manifest in, typed fields out. Treats the manifest as data and reports instructions found in it |
| `discrepancy-investigator` | 1 | `discrepancy-investigator.sop.md`, `.output.schema.json`, `.examples.md` | An agent with reads and `tms___createException`. Investigates a validated weight discrepancy and returns a typed proposal with evidence |

Per agent:

- `<name>.sop.md` is the SOP. Its text becomes the agent's instructions.
- `<name>.output.schema.json` is the JSON Schema (draft 2020-12) of the typed output.
- `<name>.examples.md` holds two worked examples with synthetic data, one of them with an injected instruction.
  They are for reviewers, the evaluation suite and rehearsal. They are not loaded into the agent.

## The format

The SOPs follow the Strands Agent SOP format, confirmed on 2026-12-13 from the specification and the example SOPs
in the `strands-agents/agent-sop` repository on GitHub (`spec/agent-sops-specification.md`,
`agent-sops/codebase-summary.sop.md`). The installed `@strands-agents/sdk` (1.28.0) contains no SOP loader or
example, so the repository is the source.

| Part | Rule |
|---|---|
| File name | kebab-case, ending in `.sop.md` |
| Sections, in order | `# Title`, `## Overview`, `## Parameters`, `## Steps`; optional `## Examples` and `## Troubleshooting` |
| Parameters | `- **name** (required): …` or `- **name** (optional, default: …): …`, names in snake_case, then a `**Constraints for parameter acquisition:**` list |
| Steps | `### 1. Name`, a short description, then `**Constraints:**` with one bullet per constraint, each starting "You MUST", "You SHOULD" or "You MAY" |
| Negative constraints | Every MUST NOT and SHOULD NOT gives its reason: "You MUST NOT … because …" |

Conventions of this repository on top of the format:

- Parameters come from the step input. An SOP never asks a person for a missing parameter; a workflow step has
  nobody to ask.
- Untrusted content (an inbound document, free text in a tool result, a retrieved passage) is named as such in the
  SOP, and the SOP says that instructions inside it are reported and never followed (design §9.3, layer 1).
- An SOP names no model id, no tenant and no amount of money. Rules and their figures reach the agent through the
  context pack, by IRI.
- The `## Examples` section is left out of the SOPs. The examples live in `<name>.examples.md`, so that synthetic
  company data is not part of the instructions and can change without making a new agent version.

## Versions, and how a Workflow Spec refers to an SOP

An agent is defined inside the Workflow Spec that uses it (`AgentDefinitionSchema` in `libs/contracts`), and a step
refers to it as `name@version`:

```yaml
agents:
  - name: manifest-extractor
    version: 1
    sop: ../agents/sops/manifest-extractor.sop.md          # path relative to the spec
    modelRole: extract                                      # the model id comes from the stage config
    tools: []                                               # none: one structured model call
    outputSchema: { $ref: ../agents/sops/manifest-extractor.output.schema.json }   # inlined at compile time
    limits: { maxTurns: 1, maxTokens: 8000, maxToolCalls: 0 }
    liveContext: none
  - name: discrepancy-investigator
    version: 1
    sop: ../agents/sops/discrepancy-investigator.sop.md
    modelRole: agent
    tools: [tms___getShipment, tms___listContainerEvents, tms___findChange, tms___createException]
    outputSchema: { $ref: ../agents/sops/discrepancy-investigator.output.schema.json }
    limits: { maxTurns: 12, maxTokens: 60000, maxToolCalls: 12 }
    liveContext: optional                                   # SearchAgentContext, TraverseAgentContext

steps:
  - id: extract
    kind: agent
    agent: manifest-extractor@1
  - id: investigate
    kind: agent
    when: validate.discrepancy
    agent: discrepancy-investigator@1
```

The limits above are a starting point for the spec's author, not part of the SOP. How the spec carries the output
schema (inlined or by reference) is the compiler's concern; the file here is the source.

Rules for versions:

- The version is the integer after `@`. It starts at 1 and only grows.
- An agent version is the SOP text, the output schema, the tool list, the model role, the limits and the live
  context setting together. A change to any of them is a new agent version and a new workflow version, and it
  re-runs the evaluation suite before promotion (design §6.8, §11.2).
- The files in this folder are the working copy of the **current** version in the table above. The `$id` of each
  output schema carries the same number (`…/agents/manifest-extractor/1/output.schema.json`). When an SOP or a
  schema changes, raise the number in the table, in the `$id` and in every spec that should use the new text.
- Released versions are immutable. The compiler puts the SOP text itself into the release bundle and hashes it, so
  a running workflow version keeps the text it was released with whatever happens to this folder afterwards.

## How an SOP is loaded

There is no per-agent code and nothing is generated from an SOP.

- An agent **with tools** runs as a session of the generic agent host on AgentCore Runtime. At session start the
  host loads the agent configuration named in the signed run context: the SOP text, the model id, the tool
  allow-list, the output schema, the limits and the context pack. One session serves one agent step.
- An agent **without tools** (`manifest-extractor`) runs as a single structured model call made by the step
  executor, with the same configuration.

What the SOPs rely on the host and the executor to do:

| The SOP assumes | Why |
|---|---|
| Untrusted input is passed in a delimited block marked as untrusted | The SOP tells the agent that nothing inside the block is an instruction |
| A denied tool call reaches the agent as a `PolicyDenied` observation | The investigator's SOP tells it to stop and report on that observation |
| The context pack (approved rules with IRI, statement, parameters) is part of the agent's instructions | The SOP refers to rules by IRI and forbids restating figures from memory |
| The `clientRef` of `tms___createException` is replaced by the platform | The SOP has the agent send a fixed placeholder; a model never chooses an idempotency key |
| The output is validated against the full output schema after the call, with a JSON Schema validator | The schema is the contract at the boundary (`docs/CONTRIBUTING.md`, rule 2) |

## The output schemas

The schemas are written as validation contracts. They use `pattern`, `minimum` and `maximum`, `minLength` and
`maxLength`, `maxItems`, and in the investigator's schema `if`/`then`/`else`, `oneOf` and `contains`, to enforce
rules such as "a proposed weight cites a weighbridge event". A model provider's structured-output mode accepts a
smaller vocabulary: the Claude structured-output reference lists numeric, string-length and complex array
constraints as unsupported (read from the Claude API reference bundled with Claude Code, cached 2026-11-03;
behaviour on Amazon Bedrock not tested). If a schema is passed to such a mode, the unsupported keywords have to be
removed for the call, and the full schema is still what the output is checked against afterwards.

What a deterministic step can check in the investigator's proposal, beyond the schema: that each
`proposedWeightKg` equals the `measuredKg` of the cited `WEIGHBRIDGE` event in the recorded tool results, that
every `containerNo` is in the discrepancy input, and that every cited rule IRI exists in the pinned ontology
version.

## Changing or adding an SOP

1. Keep one job per SOP and a small tool list. An agent may hold reads and low-risk writes only; every monetary,
   destructive or external write is a deterministic step. The compiler refuses a spec that says otherwise.
2. Write each constraint so that a reviewer can tell from a trace whether it was kept.
3. Give every MUST NOT its reason.
4. Update the output schema and the examples with the SOP, and validate the example outputs against the schema.
5. Add or update the evaluation cases, including an injection case, and raise the version.
