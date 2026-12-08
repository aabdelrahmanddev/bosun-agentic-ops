"""Plane-level diagrams: control vs application plane, agent execution, workflow execution, integration execution,
data and context flow, and the ownership-boundary map."""
from __future__ import annotations

from awsdiag import Diagram, PLANE

PREVIEW = ('PREVIEW', '#DD344C')
GATED = ('GATED PREVIEW', '#DD344C')
GA_OTHER = ('GA · NOT IN eu-central-1', '#ED7100')


def d07_control_application() -> Diagram:
    d = Diagram('07-control-and-application-plane',
                'Control plane and application plane',
                'AWS SaaS architecture terms: the control plane manages tenants and configuration; the application plane executes tenant work. '
                'In the MVP both are modules of one deployable; in Phase 3 the application plane is replicated per cell.',
                1700, 1070)
    d.node('admin', 'user', 70, 200, 'Tenant admin\n& builders', size=44)
    d.node('ops', 'user', 70, 420, 'Platform\noperators', size=44)
    d.node('trig', 'office', 70, 700, 'Triggers\nwebhooks · e-mail · schedules · users', size=44, label_width=130)
    d.plane('cp', 'control', 150, 100, 520, 760, 'Control plane (platform-owned, shared by all tenants)')
    cp = [('Tenant onboarding & provisioning', 'tenant, owner, default workspace, baseline policies'),
          ('Tenant management & tiering', 'plan · isolation_tier · data_region · cell · suspension'),
          ('Identity & membership', 'Cognito / tenant IdP · memberships · workspace roles'),
          ('Agent registry', 'drafts, immutable versions, publish, rollback, deprecate'),
          ('Workflow registry & compiler', 'validate → compile → publish pinned plans'),
          ('Connector registry & connections', 'definitions, versions, schemas; tenant secret refs'),
          ('Policy management', 'Cedar rules: platform baseline + tenant access/approval sets'),
          ('Quotas, limits & budgets', 'runs/min · concurrency · model budget · node types'),
          ('Metering & cost attribution', 'usage_events per tenant/workspace/user/agent/workflow/model'),
          ('Audit & admin APIs', 'append-only audit · members · usage · policies simulate')]
    for i, (t, sub) in enumerate(cp):
        d.chip(f'cp{i}', 166, 138 + i * 70, 488, t, 'control', h=26, size=12, sub=sub)
    d.edge('admin', 'cp', 'r', 'l', doff=-280)
    d.edge('ops', 'cp', 'r', 'l', doff=-60)

    d.group('cell', 'genericsolid', 760, 100, 900, 760, 'Application plane: one cell (pool) · same code, ROLE=worker / ROLE=api', bold=True)
    d.plane('wf', 'workflow', 780, 140, 420, 230, 'Workflow orchestration')
    for i, t in enumerate(['Admission: rate, concurrency, budget', 'Durable runs pinned to a version', 'Fair claim, leases, heartbeats, retries',
                           'Timers, approvals, sub-workflows']):
        d.chip(f'wf{i}', 794, 176 + i * 44, 300, t, 'workflow', h=32)
    d.node('wffg', 'fargate', 1150, 255, 'Worker\ntasks', size=40)
    d.plane('ag', 'agent', 1220, 140, 420, 230, 'Agent execution')
    for i, t in enumerate(['Bounded reasoning loop per version', 'Context construction (untrusted data)', 'Model gateway: routing, budget, fallback',
                           'Traces and usage per step']):
        d.chip(f'ag{i}', 1234, 176 + i * 44, 300, t, 'agent', h=32)
    d.node('agbr', 'bedrock', 1590, 255, 'Amazon\nBedrock', size=40)
    d.plane('in', 'integration', 780, 400, 420, 230, 'Integration & tool execution')
    for i, t in enumerate(['Tool gateway = policy enforcement point', 'Cedar decision · approval binding', 'Idempotency ledger · retries · timeouts',
                           'Connector calls with call-time credentials']):
        d.chip(f'in{i}', 794, 436 + i * 44, 300, t, 'integration', h=32)
    d.node('insm', 'secrets', 1150, 515, 'Secrets\nManager', size=40)
    d.plane('dp', 'data', 1220, 400, 420, 230, 'Data plane: tenant data')
    d.node('dpa', 'aurora', 1290, 480, 'Aurora\nrun state · knowledge · audit', size=44, label_width=130)
    d.node('dps', 's3', 1450, 480, 'Amazon S3\ndocuments', size=44)
    d.node('dpk', 'kms', 1580, 480, 'AWS KMS', size=40)
    d.note(1236, 590, 390, 'Every row and object key carries tenant_id; RLS and prefixes enforce it.', size=11)
    d.edge('trig', 'cell', 'b', 'l', doff=270, via=[(70, 880), (720, 880), (720, 750)], label='events, requests', label_at=0.35)
    d.edge('wf', 'ag', 'r', 'l', label='ai.agent node')
    d.edge('ag', 'in', 'b', 't', via=[(1430, 385), (990, 385)], label='tool proposals', label_at=0.5)
    d.edge('wf', 'in', 'b', 't', soff=-100, doff=-100, label='integration nodes', label_at=0.5)

    d.card(780, 660, 860, 150, 'Contract between the planes (what crosses the boundary)',
           ['Control → application: immutable published version ids + hashes, tenant limits, policy rule sets, connection references (never secret values)',
            'Application → control: run status, usage_events (tokens, cost), audit events, approval requests',
            'The application plane never edits definitions; the control plane never executes tenant work',
            'MVP: both planes are modules in one image and share one Aurora cluster (ROLE=api / ROLE=worker)',
            'Phase 3: control plane becomes a global service; cells are identical application-plane stacks; placement by tenants.cell'])
    d.edge('cp', 'cell', 'r', 'l', soff=-260, doff=-260, label='published versions,\nlimits, policies')
    d.edge('cell', 'cp', 'l', 'r', soff=60, doff=60, label='usage, audit,\nrun status')
    for n, (x, y) in enumerate([(120, 180), (705, 198), (95, 865), (1212, 395), (705, 518)], start=1):
        d.badge(n, x, y)
    d.steps(150, 920, 1500, [
        'Admins onboard the tenant, invite members, set policies; builders draft, test and publish agents and workflows (control plane).',
        'Publishing produces immutable versions; the application plane only ever executes a pinned version.',
        'Triggers enter the application plane; admission control applies the tenant’s limits before any work is queued.',
        'Workflow steps call agents; agents propose tools; the tool gateway decides and executes; data stays tenant-scoped.',
        'Usage, audit and status flow back to the control plane for quotas, billing and tenant-visible history.',
    ])
    return d


def d08_agent_execution() -> Diagram:
    d = Diagram('08-agent-execution',
                'Agent execution: our harness owns the loop; AWS provides models and, later, isolation',
                'A bounded reasoning loop over an immutable agent version · every tool call leaves the harness through the policy enforcement point',
                1700, 960)
    d.chip('e1', 40, 160, 210, 'Workflow node ai.agent', 'workflow', h=30, size=11.5)
    d.chip('e2', 40, 210, 210, 'Interactive test (API)', 'control', h=30, size=11.5)
    d.chip('e3', 40, 260, 210, 'Sub-agent / agent as tool', 'agent', h=30, size=11.5)
    d.group('cloud', 'cloud', 280, 90, 1390, 840, 'AWS Cloud')
    d.group('fg', 'ecs', 300, 130, 760, 560, 'Worker (or API) task on AWS Fargate: one shared runtime for thousands of tenant agents')
    d.plane('h', 'agent', 320, 170, 720, 500, 'Agent harness (platform-owned)')
    loop = ['Load agent version (instructions, model, tools, limits) by id + hash',
            'Build context: task + instructions + retrieved knowledge marked as data',
            'Ask the model gateway (tenant, agent, run attribution)',
            'Parse: final answer or tool proposals',
            'Validate tool arguments against the tool JSON schema',
            'Send each call to the tool gateway; never call connectors directly',
            'Append redacted observation; enforce limits (iterations, tokens, cost, time)',
            'Validate the final output against the output schema',
            'Persist trace, usage and status (agent_runs, usage_events)']
    for i, t in enumerate(loop):
        d.chip(f'h{i}', 340, 206 + i * 49, 470, t, 'agent', h=36, size=11)
        d.badge(i + 1, 340, 206 + i * 49)
    d.edge((330, 518), (330, 322), 'l', 'l', via=[(326, 518), (326, 322)])
    d.note(830, 220, 200, 'In the definition (tenant data): instructions, model choice, tools allow-list, knowledge sources, memory mode, limits, output schema.',
           size=11, color='#232F3E')
    d.note(830, 340, 200, 'In the harness (platform code): the loop, context assembly, budgets, schema validation, tracing, recovery and the rule that tools go through the PEP.',
           size=11, color='#232F3E')
    d.note(830, 590, 200, 'Run memory only in the MVP (memory.mode = run); cross-run memory is opt-in per agent in Phase 2.', size=11)
    d.edge('e1', 'h', 'r', 'l', doff=-235)
    d.edge('e2', 'h', 'r', 'l', doff=-185)
    d.edge('e3', 'h', 'r', 'l', doff=-135)

    d.plane('mg', 'model', 1100, 130, 550, 250, 'Model gateway (platform-owned)')
    for i, t in enumerate(['Route by task class → model alias', 'Budget pre-check (tenant · workspace · run)', 'Fallback chain · circuit breaker (3 fails / 30 s)',
                           'Usage + cost per call']):
        d.chip(f'mg{i}', 1116, 166 + i * 40, 300, t, 'model', h=30)
    d.node('br', 'bedrock', 1500, 200, 'Amazon Bedrock\nConverse API', size=44)
    d.node('bgw', 'bedrock', 1500, 320, 'Bedrock Gateway\nprovider adapter later', size=40, placeholder=('ai', 'BG'),
           tag=GATED)
    d.edge('mg2', 'br', 'r', 'l', via=[(1440, 261), (1440, 200)])
    d.edge('h2', 'mg', 'r', 'l', doff=-60, via=[(1070, 322), (1070, 195)])

    d.plane('tg', 'policy', 1100, 410, 550, 280, 'Tool gateway = policy enforcement point')
    for i, t in enumerate(['Cedar PDP: permit / forbid / needs approval', 'Approval bound to actionHash', 'Ledger: idempotency key per call',
                           'Connector or workflow-as-tool (child run)', 'Recursion guard: call chain + depth limit']):
        d.chip(f'tg{i}', 1116, 446 + i * 40, 330, t, 'policy', h=30)
    d.node('sm', 'secrets', 1560, 470, 'Secrets Manager\ncall-time credential', size=40, label_width=120)
    d.node('ext', 'server', 1560, 600, 'External system', size=36)
    d.edge('h5', 'tg', 'r', 'l', via=[(1070, 469), (1070, 550)])

    d.plane('cx', 'context', 300, 720, 760, 190, 'Context retrieval (ContextService port)')
    d.node('kn', 'aurora', 400, 810, 'Aurora full-text\nRLS + workspace filter (MVP)', size=44, label_width=150)
    d.node('kb', 'bedrock', 590, 810, 'Bedrock Knowledge Bases\nor pgvector (Phase 2)', size=40, label_width=160)
    d.node('ctx', 'athena', 790, 810, 'AWS Context graph\none per tenant (Phase 3)', size=40, label_width=150,
           placeholder=('analytics', 'CTX'), tag=GA_OTHER)
    d.node('docs', 's3', 970, 810, 'S3 originals\ntenants/<id>/', size=40)
    d.edge('h', 'cx', 'b', 't', soff=-190, doff=-190, label='retrieve', label_at=0.5)
    d.card(1100, 720, 550, 190, 'Bedrock AgentCore: where it fits (adopt per component)',
           ['Runtime: microVM isolation for agents that execute code or browse (Phase 3); our harness still owns budgets and trace',
            'Gateway: MCP transport for tools, placed behind our PEP, never instead of it',
            'Memory: adapter for opt-in cross-run memory; not the store of record for runs',
            'Observability: OpenTelemetry export alongside our run traces',
            'Identity / token vault: candidate for per-user OAuth delegation',
            'Strands Agents SDK: optional loop implementation behind the same harness interface'], dash='5 4')
    return d


def d09_workflow_execution() -> Diagram:
    d = Diagram('09-workflow-execution',
                'Workflow execution: author in the visual editor, execute pinned versions durably',
                'Definitions are product data (JSON graph); the engine is infrastructure that interprets a compiled plan with checkpoints in Aurora',
                1700, 990)
    d.plane('auth', 'control', 40, 95, 1620, 150, 'Authoring and publishing (control plane, product data)')
    steps = [('Visual editor', 'React Flow canvas, node palette, config forms'), ('Draft definition', 'JSON graph: nodes, edges, config, schemas'),
             ('Validate', 'graph, schemas, expressions, plan limits'), ('Compile', 'execution plan: ports, joins, retry policies'),
             ('Publish version N', 'immutable, content hash, audit'), ('Rollback', 'republish N-1 as N+1; runs keep theirs')]
    for i, (t, sub) in enumerate(steps):
        d.chip(f'a{i}', 60 + i * 268, 150, 240, t, 'control', h=28, size=12.5, sub=sub)
        if i:
            d.edge(f'a{i - 1}', f'a{i}', 'r', 'l')
    d.group('cloud', 'cloud', 40, 270, 1620, 685, 'AWS Cloud · cell')
    d.group('trg', 'genericsolid', 60, 350, 250, 420, 'Triggers')
    for i, (ic, lab) in enumerate([('user', 'Manual / test run'), ('office', 'Webhook (token + HMAC)'), ('ses', 'Inbound e-mail'),
                                   ('eb-scheduler', 'Schedule (timer items)')]):
        d.node(f't{i}', ic, 110, 410 + i * 90, lab, size=36, label_side='r', label_width=140)
    d.group('api', 'ecs', 340, 350, 330, 420, 'API service')
    d.chip('adm', 356, 400, 300, 'Admission control', 'workflow', h=30, size=12)
    d.note(362, 450, 290, 'Per-tenant runs/min, max concurrent runs and monthly model budget. Over the limit → HTTP 429 + Retry-After; '
           'nothing is queued, other tenants are unaffected.', size=11, color='#232F3E')
    d.chip('tx', 356, 560, 300, 'One transaction', 'data', h=30, size=12)
    d.note(362, 610, 290, 'insert workflow_runs (pinned version, trigger payload) + work_items (outbox). A response of 202 means the run is durable.',
           size=11, color='#232F3E')
    d.edge('trg', 'api', 'r', 'l')
    d.node('db', 'aurora', 790, 560, 'Aurora PostgreSQL\nworkflow_runs · node_runs ·\nwork_items · approvals', size=52, label_width=170)
    d.edge('tx', 'db', 'r', 'l')

    d.group('wrk', 'ecs', 900, 350, 740, 590, 'Worker service (N tasks, scales on CPU)')
    d.edge('a4', 'wrk', 'b', 't', doff=-18, label='pinned plan by version id', label_at=0.55)
    claim = ['Claim: one item per tenant per round (DISTINCT ON tenant_id), FOR UPDATE SKIP LOCKED',
             'Lease the run (compare-and-set) and heartbeat every lease/3',
             'Load plan by version; compute ready nodes from persisted node states',
             'Execute node by type; checkpoint state + outputs in the same transaction',
             'Schedule next items: successors, retries (backoff + jitter), timers']
    for i, t in enumerate(claim):
        d.chip(f'w{i}', 920, 390 + i * 42, 700, t, 'workflow', h=32)
        d.badge(i + 1, 920, 390 + i * 42)
    d.edge('db', 'w0', 'r', 'l', via=[(870, 560), (870, 405)], label='claim', label_at=0.6)
    cats = [('Logic', 'condition, switch, transform, merge, loop', 'workflow'),
            ('AI', 'agent · llm · extract · classify', 'agent'),
            ('Integration', 'action · http (via tool gateway)', 'integration'),
            ('Human', 'approval (pause until decision or expiry)', 'policy'),
            ('Flow', 'sub-workflow · wait · stop · error route', 'workflow'),
            ('Documents', 'store (S3, tenant prefix)', 'context')]
    for i, (h, t, p) in enumerate(cats):
        x = 920 + (i % 3) * 237
        y = 615 + (i // 3) * 58
        d.chip(f'c{i}', x, y, 228, h, p, h=24, size=11.5, sub=t)
    d.card(920, 745, 700, 170, 'Durability and failure semantics',
           ['Crash or deploy mid-step: the lease expires and another worker resumes from the last checkpoint',
            'Side effects run once: (tenant, runId:nodeId) idempotency key in the tool ledger',
            'Retries are future work items, so waiting costs no worker; approvals and timers too',
            'onError per node: fail · continue · route to an error branch (compensation path)',
            'Terminal failure: run marked failed with node + error; operators re-run (our dead-letter equivalent)',
            'Cancel releases waiting approvals; recursion bounded by call chain and depth',
            'Old runs keep their version; new runs use the newest published version'])
    d.card(60, 800, 610, 120, 'Why our own engine (ADR-0004) and how we keep the exit',
           ['Tenant-authored graphs need per-tenant fairness, quotas and policy-bound approvals rendered in our UI',
            'Step Functions: per-tenant state machines and IAM per tenant; per-transition pricing; good for platform jobs',
            'Temporal: strong durability, but a second stateful system to operate in the MVP',
            'The engine sits behind the WorkflowEngine port; a compiled plan can target Step Functions or Temporal later'],
           dash='5 4')
    return d


def d10_integration() -> Diagram:
    d = Diagram('10-integration-execution',
                'Integration and tool execution: the registry is separate from the execution path',
                'Connector definitions and tenant connections live in the control plane; every call runs through one gateway pipeline in the worker',
                1700, 900)
    d.plane('reg', 'control', 40, 95, 420, 560, 'Registry (control plane)')
    for i, (t, sub) in enumerate([('Connector definition', 'id · version · auth type · rate limits'),
                                  ('Tool schemas', 'input / output JSON Schema per action'),
                                  ('Tenant connection', 'config + secret reference, workspace scope'),
                                  ('Webhook endpoints', 'unguessable token + HMAC secret, rotatable'),
                                  ('Agent tool allow-list', 'per published agent version'),
                                  ('Policy rules', 'Cedar access / approval sets per tenant')]):
        d.chip(f'r{i}', 56, 133 + i * 66, 388, t, 'control', h=26, size=12, sub=sub)
    d.node('regdb', 'aurora', 250, 560, 'Aurora (RLS)', size=40)
    d.node('sm', 'secrets', 380, 560, 'Secrets Manager\nKMS CMK', size=40)

    d.group('cloud', 'cloud', 490, 95, 1170, 780, 'AWS Cloud · worker task')
    d.plane('gw', 'integration', 510, 135, 760, 520, 'Tool gateway pipeline (one path for agents and workflow nodes)')
    pipe = ['Resolve connection inside the caller’s tenant (RLS); mismatch → deny',
            'Validate input against the tool schema',
            'Policy decision (Cedar): permit / forbid / approval required; error → deny',
            'Egress rules: run-time recipient · channel · host must be allow-listed; error → deny',
            'Approval check: decision bound to the exact actionHash',
            'Reserve idempotency key in the ledger (unique per tenant)',
            'Fetch credential at call time (tenant path); never into prompt or logs',
            'Rate limit · timeout · retry with backoff · per-host circuit breaker',
            'Execute connector (HTTP, SaaS API, MCP, workflow-as-tool)',
            'Validate and redact output; complete ledger; write audit']
    for i, t in enumerate(pipe):
        d.chip(f'p{i}', 530, 170 + i * 48, 720, t, 'integration', h=36, size=11.5)
        d.badge(i + 1, 530, 170 + i * 48)
    d.edge('r2', 'p0', 'r', 'l')
    d.edge('sm', 'p6', 'r', 'l', via=[(470, 560), (470, 476)])

    d.group('egress', 'genericsolid', 1300, 135, 340, 520, 'Egress')
    d.node('nat', 'nat', 1360, 210, 'NAT gateway', size=40)
    d.node('saas', 'internet', 1550, 210, 'SaaS APIs\nSlack · Teams · M365 · Google ·\nSalesforce · SAP', size=40, label_width=160)
    d.node('pl', 'privatelink', 1360, 380, 'AWS PrivateLink\ncustomer private API (Phase 2)', size=40, label_width=150)
    d.node('cust', 'office', 1550, 380, 'Customer VPC\nor data centre', size=40)
    d.node('mcp', 'sdk', 1360, 540, 'MCP servers\n(Phase 2)', size=40)
    d.node('acg', 'endpoint', 1550, 540, 'AgentCore Gateway\nas MCP transport, behind PEP', size=40, label_width=150,
           placeholder=('ai', 'ACG'))
    d.edge('p8', 'egress', 'r', 'l', doff=-120)
    d.edge('nat', 'saas', 'r', 'l')
    d.edge('pl', 'cust', 'r', 'l')

    d.plane('inb', 'workflow', 510, 690, 760, 165, 'Inbound (triggers)')
    d.node('ext', 'office', 590, 770, 'Partner system', size=40)
    d.node('cf', 'cloudfront', 760, 770, 'CloudFront → ALB\n/hooks/:token', size=40)
    d.chip('hv', 880, 727, 370, 'Verify HMAC over "<ts>.<raw body>" (300 s window)', 'integration', h=28)
    d.chip('hr', 880, 767, 370, 'Resolve endpoint → tenant + workflow (never from body)', 'integration', h=28)
    d.chip('hs', 880, 807, 370, 'Start run idempotently (delivery id) · 202', 'workflow', h=28)
    d.edge('ext', 'cf', 'r', 'l')
    d.edge('cf', 'hr', 'r', 'l')

    d.card(1300, 690, 340, 165, 'Third-party connectors (Phase 3)',
           ['Connector SDK: manifest + schemas + handler', 'Contract tests in CI against recorded fixtures', 'Security review; signed, versioned package',
            'Runs in an isolated runtime (AgentCore Runtime or Lambda)', 'Tenant admin enables a version; rollback per tenant'], dash='5 4')
    d.card(40, 690, 420, 165, 'What never happens',
           ['A model or workflow definition holding a credential', 'A connector called without a policy decision',
            'A retried step repeating a side effect', 'A tenant resolving another tenant’s connection',
            'Data sent to a recipient, channel or host the tenant never allowed',
            'Raw secrets in logs, traces, audit or API responses (tested)'])
    return d


def d11_data_context() -> Diagram:
    d = Diagram('11-data-and-context-flow',
                'Data and context: six kinds of data, six sources of truth',
                'Business context, agent memory, conversation history, workflow state, application entities and documents are stored and governed separately',
                1700, 900)
    cols = [('Business context', 'context', 'knowledge docs, glossary, SOPs, rules', 'aurora', 'Aurora knowledge_docs (FTS, RLS); originals in S3',
             'Phase 2 pgvector / Bedrock KB · Phase 3 AWS Context graph per tenant'),
            ('Agent memory', 'agent', 'facts useful across interactions', 'aurora', 'MVP: run-scoped only (memory.mode = run)',
             'Phase 2: opt-in per agent, per tenant/user scope; AgentCore Memory as adapter'),
            ('Conversation history', 'agent', 'user ↔ agent exchanges and steps', 'aurora', 'agent_runs: messages, tool calls, trace',
             'retention per plan; export and delete with the tenant'),
            ('Workflow state', 'workflow', 'what a run needs to resume', 'aurora', 'workflow_runs · node_runs · work_items · approvals',
             'pinned version id; never edited after completion'),
            ('Application entities', 'control', 'tenants, users, agents, workflows, versions, policies', 'aurora',
             'Aurora PostgreSQL: the authoritative system of record', 'managed services hold copies or caches, never the master'),
            ('Documents', 'data', 'manifests, invoices, attachments', 's3', 'S3 tenants/<id>/… with KMS; metadata in documents',
             'lifecycle rules; legal hold for regulated tenants')]
    for i, (name, plane, what, ic, sot, later) in enumerate(cols):
        x = 40 + i * 272
        c, bg, _ = PLANE[plane]
        d.plane(f'col{i}', plane, x, 95, 260, 275, name)
        d.note(x + 12, 138, 236, what, size=11, color='#232F3E', italic=True)
        d.node(f'ic{i}', ic, x + 130, 190, '', size=40)
        d.note(x + 12, 240, 236, 'Source of truth: ' + sot, size=11, color='#232F3E', bold=False)
        d.note(x + 12, 310, 236, later, size=10.5)

    d.group('cloud', 'cloud', 40, 395, 1620, 470, 'AWS Cloud · how context reaches an agent (every hop carries tenant, workspace and principal)')
    d.node('src', 'office', 120, 520, 'Upload, connector sync\nor workflow node', size=40, label_width=140)
    d.node('s3', 's3', 300, 520, 'Amazon S3\ntenants/<id>/docs', size=44)
    d.node('ext', 'textract', 480, 520, 'Extraction\nai.extract via model gateway', size=44, label_width=150)
    d.node('idx', 'aurora', 660, 520, 'Index\nknowledge_docs (RLS)', size=44)
    d.edge('src', 's3', 'r', 'l', label='store original')
    d.edge('s3', 'ext', 'r', 'l')
    d.edge('ext', 'idx', 'r', 'l', label='chunks + metadata')
    d.plane('ret', 'context', 780, 440, 600, 210, 'ContextService.retrieve(tenant, workspace, principal, query)')
    for i, t in enumerate(['1. tenant from the run, not from the model or the request body', '2. db.tenant(): RLS limits rows to the tenant',
                           '3. workspace + knowledge-source filter from the agent version', '4. top-k results wrapped as <untrusted-data>, never instructions']):
        d.chip(f'r{i}', 796, 476 + i * 42, 568, t, 'context', h=32)
    d.node('agent', 'ecs-task', 1520, 545, 'Agent harness\nadds results as data', size=44, label_width=150)
    d.edge('idx', 'ret', 'r', 'l', doff=-25)
    d.edge('ret', 'agent', 'r', 'l')
    d.card(60, 690, 760, 150, 'Rules',
           ['Business context informs; it never authorizes. Authority comes from policy, roles and approvals',
            'Workflow state is not agent memory: a run resumes from node states, not from a conversation',
            'Memory writes are explicit and scoped; nothing is shared across tenants or used for training',
            'Retrieval failure degrades the agent visibly; a knowledge-required agent fails closed (tested)',
            'Export and deletion walk all six stores by tenant_id and prefix'])
    d.card(850, 690, 790, 150, 'AWS Context in a multi-tenant SaaS (verified 2026-12-07)',
           ['GA in us-east-1, us-west-2, eu-west-1; not in eu-central-1 · identity-scoped retrieval for the customer’s own users',
            'Multi-tenant isolation model for SaaS providers: not stated → one graph per tenant (or per silo account), never one shared graph',
            'Customer-managed KMS keys: “coming soon” → not for regulated tenants yet',
            'Adopt behind the ContextService port; Aurora stays the source of truth for entities and run state'], dash='5 4')
    return d


def d12_ownership() -> Diagram:
    d = Diagram('12-ownership-boundaries',
                'Ownership boundaries: who owns which responsibility',
                'Seven components, each with one job, one interface and one replacement path · managed services sit behind ports and never own product semantics',
                1720, 830)
    comps = [
        ('control', 'Control plane', ['tenants, members, roles, workspaces', 'agent + workflow definitions and versions', 'connector registry, policies, limits', 'metering, billing, audit API'],
         ['execution', 'credential values'], 'REST API · published version ids', 'Aurora PostgreSQL · Cognito', 'Source of truth for configuration'),
        ('workflow', 'Workflow orchestration', ['durable runs pinned to versions', 'retries, timers, approvals waits', 'fair claim, leases, recursion bounds', 'run history'],
         ['agent config', 'reasoning', 'authorization'], 'WorkflowEngine port · work_items', 'Aurora (work_items) · ECS Fargate', 'Step Functions or Temporal behind the port'),
        ('agent', 'Agent harness & runtime', ['bounded loop per agent version', 'context assembly, schema checks', 'iteration, token, cost, time budgets', 'agent traces'],
         ['durable workflow state', 'deciding permissions'], 'runAgent(version, input) · AgentRuntime port', 'ECS Fargate · AgentCore Runtime (P3)', 'Strands or AgentCore behind the port'),
        ('policy', 'Policy enforcement', ['tool gateway = PEP', 'Cedar decisions, default deny', 'approvals bound to actionHash', 'fail closed on error'],
         ['what the agent wants', 'business data'], 'PolicyDecisionPoint · ToolGateway', 'in-process Cedar · AVP option · Greenlight advisory', 'Verified Permissions / AgentCore Policy'),
        ('context', 'Context & memory', ['retrieval with tenant + workspace filter', 'untrusted-data wrapping', 'document storage keys', 'memory scopes (P2)'],
         ['authorization', 'workflow state'], 'ContextService port', 'Aurora FTS · S3 · Bedrock KB / AWS Context (later)', 'swap retriever per tenant or tier'),
        ('model', 'Model gateway', ['provider abstraction, routing', 'per-tenant budgets before the call', 'fallback, circuit breakers', 'usage and cost attribution'],
         ['prompts content', 'tool execution'], 'ModelProvider · ModelGateway', 'Amazon Bedrock · Bedrock Gateway (P3)', 'add providers as adapters'),
        ('integration', 'Integration & tools', ['connector execution, retries, timeouts', 'call-time credentials', 'idempotency ledger', 'inbound webhook verification'],
         ['deciding if a call is allowed', 'storing secrets in definitions'], 'Connector · SecretStore ports', 'Secrets Manager · NAT · PrivateLink', 'AgentCore Gateway as transport'),
    ]
    icons = [[('aurora', None), ('cognito', None)], [('aurora', None), ('fargate', None)],
             [('fargate', None), ('x', ('ai', 'AC'))], [('x', ('security', 'GL'))],
             [('aurora', None), ('s3', None), ('x', ('analytics', 'CTX'))], [('bedrock', None), ('x', ('ai', 'BG'))],
             [('secrets', None), ('nat', None), ('privatelink', None)]]
    w = 232
    for i, (p, name, owns, never, iface, backed, repl) in enumerate(comps):
        x = 40 + i * (w + 9)
        c, bg, _ = PLANE[p]
        d.plane(f'k{i}', p, x, 170, w, 510, name)
        y = 215
        d.note(x + 10, y, w - 20, 'OWNS', size=10, bold=True, color=c)
        y += 16
        for o in owns:
            y = d.note(x + 10, y, w - 20, '✓ ' + o, size=11, color='#232F3E') + 2
        y += 8
        d.note(x + 10, y, w - 20, 'NEVER OWNS', size=10, bold=True, color='#879196')
        y += 16
        for n in never:
            y = d.note(x + 10, y, w - 20, '✕ ' + n, size=11, color='#545B64') + 2
        d.note(x + 10, 425, w - 20, 'INTERFACE', size=10, bold=True, color=c)
        d.note(x + 10, 441, w - 20, iface, size=11, color='#232F3E')
        d.note(x + 10, 490, w - 20, 'BACKED BY', size=10, bold=True, color=c)
        d.note(x + 10, 506, w - 20, backed, size=11, color='#232F3E')
        for j, (ic, ph) in enumerate(icons[i]):
            d.node(f'bi{i}_{j}', ic if ic != 'x' else 'aws-logo', x + 28 + j * 46, 562, '', size=34, placeholder=ph)
        d.note(x + 10, 612, w - 20, 'REPLACEMENT', size=10, bold=True, color=c)
        d.note(x + 10, 628, w - 20, repl, size=11, color='#232F3E')
    flows = [(0, 1, 'published version id'), (1, 2, 'agent node: version + input'), (2, 3, 'tool proposal'), (3, 6, 'approved call')]
    top = 150
    for a, b, lab in flows:
        xa = 40 + a * (w + 9) + w / 2
        xb = 40 + b * (w + 9) + w / 2
        y = top - (14 if b - a > 1 else 0)
        d.edge((xa, 170), (xb, 170), 't', 't', via=[(xa, y), (xb, y)], label=lab, label_at=0.5)
    for a, b, lab in [(2, 4, 'context query'), (2, 5, 'model request')]:
        xa = 40 + a * (w + 9) + w / 2 + (0 if b == 4 else 20)
        xb = 40 + b * (w + 9) + w / 2
        y = 680 + (22 if b == 4 else 44)
        d.edge((xa, 680), (xb, 680), 'b', 'b', via=[(xa, y), (xb, y)], label=lab, label_at=0.5)
    d.note(40, 765, 1640, 'Rule of thumb: the control plane owns configuration, the workflow engine owns durable process state, the harness owns the reasoning loop, '
           'policy owns the yes/no, context provides knowledge, integrations execute approved calls. A model is never the final authority on a side effect.',
           size=11.5, color='#232F3E')
    return d


ALL = [d07_control_application, d08_agent_execution, d09_workflow_execution, d10_integration, d11_data_context, d12_ownership]
