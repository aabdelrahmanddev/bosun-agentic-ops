# Architecture diagrams

AWS-style architecture diagrams for the platform, drawn with the official **AWS Architecture Icons** and the AWS group
conventions used in AWS reference architectures and re:Invent sessions (AWS Cloud, account, Region, Availability Zone,
VPC, public/private subnet and security-group containers; numbered flow badges; orthogonal connectors).

| # | File | Shows |
|---|---|---|
| 01 | [01-platform-architecture](01-platform-architecture.svg) | complete platform in one cell: edge, VPC, ECS services with the planes inside them, Aurora, Bedrock, Secrets Manager, observability; 11 numbered steps |
| 02 | [02-accounts-and-network](02-accounts-and-network.svg) | AWS Organizations landing zone (management, security, infrastructure, workloads, silo tenants OUs) and the production cell network across two AZs |
| 03 | [03-deployment-pipeline](03-deployment-pipeline.svg) | target CodePipeline (build, test, synth, dev, staging, approval, prod waves) and what CloudFormation changes in a cell |
| 04 | [04-tenant-isolation](04-tenant-isolation.svg) | pool, bridge and silo tiers and the seven isolation layers |
| 05 | [05-identity-and-authorization](05-identity-and-authorization.svg) | sign-in path and the four authorization checkpoints (before execution, tool selection, tool gateway, before the external action) |
| 06 | [06-observability](06-observability.svg) | operator and tenant observability, fields on every record, Phase 2–3 additions |
| 07 | [07-control-and-application-plane](07-control-and-application-plane.svg) | SaaS control plane vs application plane (workflow, agent, integration, data) and their contract |
| 08 | [08-agent-execution](08-agent-execution.svg) | agent harness loop, model gateway, tool gateway, context; where AgentCore fits |
| 09 | [09-workflow-execution](09-workflow-execution.svg) | authoring → publish → pinned plan; admission, outbox, fair claim, durable steps |
| 10 | [10-integration-execution](10-integration-execution.svg) | connector registry vs execution; the ten-step tool gateway pipeline (incl. tenant egress rules); network egress and inbound webhooks |
| 11 | [11-data-and-context-flow](11-data-and-context-flow.svg) | six kinds of data and their sources of truth; ingestion and retrieval through `ContextService` |
| 12 | [12-ownership-boundaries](12-ownership-boundaries.svg) | what each component owns, never owns, its interface, what backs it and how it is replaced |
| 13 | [13-local-demo](13-local-demo.svg) | the local demo: which stand-in replaces each AWS service on a laptop, and the environment variable that swaps it ([DEMO.md](../DEMO.md)) |

Each diagram exists as SVG (scalable, embedded in the docs) and PNG (2×, for slides).

**Conventions.** Plane colours: control `#147EBA`, workflow `#ED7100`, agent `#01A88D`, policy `#DD344C`, context
`#8C4FFF`, model `#C925D1`, integration `#7AA116`, data `#232F3E`. Badges with a status (PREVIEW, GATED PREVIEW,
GA · NOT IN eu-central-1, PHASE n) mark anything that is not in the MVP's production path. Tiles with a folded corner
stand for services whose icon is not in the bundled public icon set (mostly 2025–2026 launches such as AWS Context,
Greenlight, Bedrock Gateway, IAM agent identity, AgentCore); they are drawn as category-coloured tiles, not official
icons.

**Regenerate.**

```bash
python3 docs/diagrams/build.py --png
```

`build.py` writes the SVGs with no dependencies beyond Python 3; `--png` renders PNGs with headless Google Chrome
(path set in `build.py`). Diagram sources: `diagrams_platform.py` (01–06), `diagrams_planes.py` (07–12), renderer
`awsdiag.py`, icons in `icons/`.

**Icon attribution.** The PNG icons in `icons/` are AWS Architecture Icons, provided by AWS for creating architecture
diagrams (AWS Architecture Icons terms apply); they were taken from the icon set bundled with the open-source
`diagrams` Python package and renamed. AWS and the AWS service names are trademarks of Amazon.com, Inc. or its
affiliates.
