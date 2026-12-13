# Migration from the proof of concept

The repository used to hold a proof of concept (POC). On 2026-12-13 it was replaced by an implementation of
`SYSTEM_DESIGN.md`. Nothing was lost: the POC is preserved in git.

## Where the old version lives

| Reference | What it is |
|---|---|
| Tag `poc-final` | The last POC commit (`63000f6`), annotated |
| Branch `archive/poc` | The same commit as a branch, for browsing |

```bash
git checkout poc-final
```

## What was removed, and why

All of it was removed in one commit (`2807348`). The POC code was not read while building the replacement; the
design replaces it.

| Removed | Files | Why |
|---|---|---|
| `packages/core`, `packages/api` | 71 | The POC's own durable engine, agent harness, model gateway and tool gateway. The design retires them for Step Functions, Strands on AgentCore Runtime, direct Bedrock calls and AgentCore Gateway with Policy (TD-03, TD-06, TD-11, TD-13) |
| `packages/web` | 33 | The old UI. The brief asks for a new one built around the lifecycle |
| `packages/infra` | 7 | CDK for the POC's topology (one service, one database). The new stacks follow the cell, pool and tenant-slice model |
| `db/migrations` | 4 | Schema of the POC's engine and registry. The new registry schema is in `services/control-plane/migrations` |
| `docs/01` to `docs/06`, `API.md`, `DEMO.md`, `DEPLOYMENT.md`, `walkthrough.html`, `claude-setup.md` | 11 | Describe the POC: its product research, design, API, demo and deployment. They contradict the new design in tenancy, Region and enforcement |
| `docs/adr` | 47 | The POC's decision records, including ADR-0022 (Frankfurt). Superseded as a set by the TD records in `SYSTEM_DESIGN.md` §12 and by `docs/DECISIONS.md` |
| `docs/diagrams` | 109 | Generated diagrams of the POC architecture and their build script. Replaced by `demo/architecture/` |
| `docs/research` | 4 | AWS research notes from the POC period. The verified service facts now live in `SYSTEM_DESIGN.md` §4 and `docs/reference/aws-interfaces.md` |
| `scripts/demo.mjs`, `scripts/demo-api.mjs` | 2 | Drove the POC demo, which used a deterministic stand-in model. The new demo calls real models only |
| `Dockerfile`, `docker-compose.yml`, `docker-compose.aws.yml`, `.dockerignore`, `.env.example` | 5 | Local stack for the POC services. The new images are built in CodeBuild (D-016); no `.env` file is used |
| `.claude/skills`, `.claude/rules`, `.claude/agent-memory`, two progress files | 29 | Claude Code helpers that described the POC's folders and conventions |
| Root `package.json`, lockfile, `tsconfig.base.json`, `vitest.config.ts`, `README.md`, `CLAUDE.md`, `.nvmrc`, CI workflow | 8 | Rewritten for the new workspace layout |

## What was kept, and why

| Kept | Why |
|---|---|
| `SYSTEM_DESIGN.md` | The approved design and source of truth |
| `.claude/settings.json`, `.claude/hooks/` | The protections still apply. Paths were repointed to the new folders; `make deploy` and `make destroy` now ask first (D-013) |
| `.claude/agents/architecture-reviewer.md`, `security-reviewer.md` | The review roles are still useful. Their references to POC paths were updated |
| `.gitignore` | Extended for the new layout and for credential files |
| Ideas, not code | Row-level security in the registry, approvals bound to the exact action, the idempotency ledger, and the workflow model are carried forward by the design (§14.1), reimplemented from the design |

## AWS resources of the POC

No AWS credentials were available during the rebuild (`docs/BLOCKED.md`, B-01), so no AWS resource was listed,
changed or deleted. The POC's documents said it had not been deployed to a shared account. If any POC resource
exists, it is untouched. After signing in, list anything left over with:

```bash
aws resourcegroupstaggingapi get-resources --tag-filters Key=project --query 'ResourceTagMappingList[].ResourceARN'
```

Resources of the rebuild carry `project=workflow-os`; anything else is not ours to remove without a decision.
