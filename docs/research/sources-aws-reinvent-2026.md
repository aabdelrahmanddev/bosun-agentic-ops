# Research notes: AWS re:Invent 2026 agent-related services (verified 2026-12-07)

These are working notes. They separate **verified** facts (read on an AWS or Amazon primary page) from **third-party** reports and **not stated** gaps. The deliverables cite this file.

Legend: **[AWS]** primary AWS or Amazon page read on 2026-12-07 · **[3P]** third-party coverage · **NS** = not stated on any page read.

## Maturity matrix as of 2026-12-07

| Service | Status | Regions | Pricing | Source |
|---|---|---|---|---|
| AWS Context | **GA** (Dec 1, 2026) | us-east-1, us-west-2, eu-west-1 | Free graph creation and storage for eligible first-party AWS data sources; $0.04 per agent-unit; $5 per GB-month in-memory graph storage for other sources; 3,750 agent-unit 30-day trial | [AWS] whats-new/2026/12/aws-context-is-now-generally-available, aws.amazon.com/data/context/pricing |
| AWS Greenlight | **Preview** (Dec 1, 2026) | us-east-1, us-east-2, us-west-2, eu-central-1, eu-west-1, eu-north-1, ap-southeast-2 | NS | [AWS] whats-new/2026/12/aws-greenlight-preview, aws.amazon.com/greenlight, /greenlight/faqs |
| IAM agent and workload identity ("IAM for agents") | **Preview** (Dec 1, 2026) | Region list for the feature NS; works with EKS, AgentCore Runtime, AgentCore Gateway "in all commercial AWS Regions" | NS | [AWS] whats-new/2026/12/aws-iam-agent-workload-identity |
| AWS IAM Credential Broker | Preview (per link on the IAM page; page itself not read) | NS | NS | [AWS link] whats-new/2026/11/aws-iam-credential-broker-preview |
| Amazon Bedrock Gateway + smart routing | **Gated preview** ("available in preview for select customers") | NS | NS | [AWS] whats-new/2026/12/amazon-bedrock-gateway-smart-routing-gated-preview, aws.amazon.com/bedrock/gateway |
| AWS Assurance | **GA** (Dec 1, 2026) | us-east-1, us-west-2, ap-southeast-2, ap-northeast-1, eu-west-1 | 60-day free trial; paid pricing NS | [AWS] whats-new/2026/12/aws-assurance-ga |
| AWS Continuum for agents | **Gated preview** (Dec 1, 2026) | us-east-1, us-west-2, eu-central-1, eu-west-1 | NS for this capability | [AWS] whats-new/2026/12/aws-continuum-for-agents-gated-preview, aws.amazon.com/continuum |
| Amazon Ergo | Open weights "introduced" Dec 1, 2026; GA/preview label NS on the page read | Runs on Bedrock (AWS page); Bedrock AgentCore, Kiro, Hugging Face [3P] | $1 / $3 per million input/output tokens on Bedrock [3P only] | [AWS] aboutamazon.com/amazon-ergo (partial read) |
| Trainium3SR | Announced; "limited preview" [3P only] | NS | NS | [AWS] aboutamazon roundup mentions it; no product page found |
| Amazon Athena powered by DuckDB | **Preview** | us-east-1, us-east-2, us-west-2, eu-west-1, ap-northeast-1 | No new price; "up to 2x faster and cost up to 50% less" vs Athena v3 (AWS claim) | [AWS] whats-new/2026/12/amazon-athena-now-powered-by-duckdb |
| Amazon Bedrock AgentCore | Pre-existing (GA Oct 2025). The 2026 product page lists Gateway, Evaluations, a harness and policies "verified by automated reasoning"; per-component status NS on that page | — | — | [AWS] aws.amazon.com/bedrock/agentcore |
| Strands Agents SDK | Python, TypeScript, Rust SDKs published; status labels NS | — | Open source | strandsagents.com |
| Strands Box | Open-source agent sandbox; Cedar-style policy; posts dated Nov 5 and Nov 23, 2026 (not a re:Invent launch) | macOS 15+ (Apple silicon), Linux ARM64/x86-64 | Open source | strandsagents.com/box |
| Aurora PostgreSQL data groups | Announced; status NS in source read | NS | NS | [3P] InfoQ; [AWS link] whats-new/2026/12/amazon-aurora-data-groups |
| Aurora PostgreSQL branching | Preview [3P] | NS | NS | [3P] InfoQ |
| Claude Managed Agents for Amazon Bedrock | Preview (slug) | NS | NS | [AWS] aboutamazon roundup |

## AWS Context: details that matter for a multi-tenant platform

- Builds a **context graph**: business terms, metric definitions, rules, glossary, ontologies, reusable "Skills" [AWS context page + features page].
- Structured sources (GA): S3 general purpose and table buckets, Redshift, Athena, Aurora PostgreSQL, RDS for Oracle, DynamoDB, Glue Data Catalog. Preview: other RDS engines, SageMaker AI, Kinesis, MSK, Firehose. Third-party catalogs (Databricks Unity, Snowflake Horizon): preview.
- Unstructured via "multimodal knowledge base connection": SharePoint, OneDrive, Google Drive, S3, Confluence, web crawler, ServiceNow, Zendesk, Box, Salesforce; ACLs supported.
- **Identity-scoped retrieval**: propagates a verified user identity (IdP/SAML, IAM Identity Center, third-party OIDC); answers are filtered at query time to what the caller may see.
- **MCP tools**: graph search/traverse (Neptune-backed), agentic retrieval, data query (DuckDB engine with cross-source joins), curation proposal/review, feedback. Also reachable as an AgentCore Gateway target.
- Curation policies with human review; evaluation tests; change sets evaluated before approval. Feedback loop from agent traces and ontologies (OWL/RDF "bring your own"): preview.
- Cross-account via resource-based policy on Glue Data Catalog or managed knowledge base. PrivateLink supported. CloudTrail and CloudWatch. **Customer-managed KMS keys: "coming soon".** Budget controls in agent-units: "coming soon".
- **Multi-tenant SaaS isolation model: not stated anywhere.** Treat Context as an organization-scoped (single-customer) service unless docs prove otherwise. For a SaaS provider this means: one graph per tenant (or per tenant account in the silo tier), never one shared graph filtered only by user identity.

## AWS Greenlight: details

- LLM drafts rules from procedures, standards, AWS Context graphs and past agent traces; the customer chooses sources and approves each policy change.
- Automated reasoning validates rule combinations, checks how an agent could use its tools, permissions and network paths, and flags conflicts and unapproved reachable access; shows which recorded tool calls a change would block.
- **Enforcement targets: Amazon Bedrock AgentCore Gateway or Strands Box.** Enforcement is outside the agent harness; a violating call is blocked before it runs. Without a target it can export policies checked against a tool schema.
- Policy language NS. Pricing NS. Quotas NS. Surfaces requirements the target cannot enforce.
- **Architectural consequence:** Greenlight only enforces where traffic passes through AgentCore Gateway or Strands Box. A custom tool gateway, a workflow-engine connector call, or a direct SDK call is outside its enforcement scope. It cannot be the platform's only authorization layer.

## IAM agent and workload identity

- Each agent or workload gets its own identity built on IAM roles; the role defines permissions, the identity attributes each request. Identities are referenced in IAM policies; SPIFFE-compliant.
- Issued only after the hosting service attests the workload; short-lived JWT and X.509 credentials, auto-renewed, usable with AWS, your own APIs and third parties.
- CloudTrail attribution of which agent made each call.
- **Not stated:** on-behalf-of-user delegation, agent-to-agent authorization, token lifetimes, relation to AgentCore Identity.
- **Architectural consequence:** gives *AWS-level* identity per deployed agent workload. For a SaaS platform with thousands of tenant-defined agents running in one shared runtime, one IAM identity per tenant-defined agent is not obviously appropriate (scale is claimed "millions", but tenant semantics are ours). Use it for *platform workloads* and for silo-tier tenants; keep tenant-level agent principals in our own authorization model.

## Amazon Bedrock Gateway

- Central governance for model calls: identity (IAM, Okta, Entra ID), per-user/group dollar limits (daily/weekly/monthly) enforced before the model call, model allow-lists per user/group, aliases such as "latest", fallback models, per-request cost logs to S3, CloudWatch/OpenTelemetry/CloudTrail.
- Works with Anthropic and OpenAI SDKs pointed at the gateway endpoint; routes to Bedrock models or "supported external providers" (list NS).
- Smart routing chooses within a model family; shadow mode. "40 to 50% lower inference cost" is an AWS early-results claim.
- Regions and pricing NS. Gated preview.
- **Architectural consequence:** its budget principals are users/groups/IAM roles of the *AWS customer*. Our tenants are not AWS principals. Our own model gateway must still own tenant budgets and attribution; Bedrock Gateway can sit *behind* it as a provider adapter once it is GA.

## AWS Assurance

- AI-powered continuous compliance: discovers resources, collects evidence, maps to 15+ frameworks (SOC 2, PCI DSS, NIST 800-53, FedRAMP named), 4,000+ controls, custom frameworks, scans 600+ AWS resource types including AgentCore agents, non-technical evidence upload, MCP server. Works with AWS Organizations.
- **Architectural consequence:** fits the *platform's own* compliance programme (SOC 2 / ISO 27001 evidence across the platform's accounts). It does not produce per-tenant compliance views for our customers.

## AWS Continuum for agents

- Discovers agents across AWS, Azure and Google Cloud, including unregistered "shadow agents"; shows identity, permissions, models, tools; flags access broader than the agent's job; publishes EKS agents to AWS Agent Registry (an AgentCore capability).
- Gated preview, four Regions, pricing NS.
- **Architectural consequence:** useful to the platform's security team to watch *platform* accounts. It does not see tenant-defined agents that exist only as rows in our database executed by a shared runtime, so it cannot replace our own agent inventory.

## Bedrock AgentCore (pre-existing; status as known)

- AgentCore went GA in October 2025 with Runtime (session-isolated microVMs), Gateway (tools/MCP), Identity (inbound/outbound auth, token vault), Memory, Observability, Code Interpreter and Browser. Policy (Cedar-based, enforced at Gateway) and Evaluations were announced in preview at re:Invent 2025. The 2026 product page mentions Gateway, Evaluations, a harness and automated-reasoning-verified access policies; it does not give per-component status. **Before production adoption, confirm each component's current status in the AgentCore developer guide.**

## Sources (read 2026-12-07)

- https://www.aboutamazon.com/news/aws/aws-re-invent-2026-ai-news-updates
- https://aws.amazon.com/data/context , /features/ , /pricing/
- https://aws.amazon.com/about-aws/whats-new/2026/12/aws-context-is-now-generally-available/
- https://aws.amazon.com/greenlight/ , https://aws.amazon.com/greenlight/faqs/
- https://aws.amazon.com/about-aws/whats-new/2026/12/aws-greenlight-preview/
- https://aws.amazon.com/about-aws/whats-new/2026/12/aws-iam-agent-workload-identity/
- https://aws.amazon.com/about-aws/whats-new/2026/12/aws-assurance-ga/
- https://aws.amazon.com/about-aws/whats-new/2026/12/aws-continuum-for-agents-gated-preview/ , https://aws.amazon.com/continuum/ , /faqs/ , /features/
- https://aws.amazon.com/about-aws/whats-new/2026/12/amazon-bedrock-gateway-smart-routing-gated-preview/ , https://aws.amazon.com/bedrock/gateway/
- https://aws.amazon.com/about-aws/whats-new/2026/12/amazon-athena-now-powered-by-duckdb/
- https://aws.amazon.com/bedrock/agentcore/
- https://www.aboutamazon.com/amazon-ergo (partial)
- https://strandsagents.com/ , https://strandsagents.com/box/
- [3P] https://www.infoq.com/news/2026/12/aws-reinvent-2026-highlights/
- [3P] https://jamesm.blog/news/aws-reinvent-2026-announcements/
