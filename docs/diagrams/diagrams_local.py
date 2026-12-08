"""Diagram 13: the local demo topology and what each local stand-in replaces in AWS."""
from __future__ import annotations

from awsdiag import Diagram


def d13_local_demo() -> Diagram:
    d = Diagram('13-local-demo',
                'Local demo: the same code, with AWS swapped for local stand-ins',
                '`npm run demo` runs fully offline. `npm run demo:aws` sends Secrets Manager and S3 calls to a local AWS emulator '
                '(moto server). Each stand-in sits behind the same port as its AWS service and is selected by environment variables.',
                1700, 1060)
    d.node('browser', 'client', 80, 300, 'Browser\nlocalhost:8080', size=48)
    d.node('carrier', 'office', 80, 560, 'Demo tools\nsample manifests\n(stand in for carriers)', size=44, label_width=140)

    d.group('laptop', 'genericsolid', 160, 100, 880, 830, 'Your laptop: no network needed after the first install', bold=True)
    d.group('proc', 'generic', 185, 140, 440, 760, 'One Node.js process · ROLE=all (API + worker)')
    chips = [
        ('control', 'Control plane', 'tenants, members, agents, workflows, versions'),
        ('workflow', 'Workflow engine', 'outbox, fair claim, leases, timers, approvals'),
        ('agent', 'Agent harness', 'bounded loop, context, traces'),
        ('model', 'Model gateway', 'tiers, budgets, fallback, cost per call'),
        ('policy', 'Tool gateway + Cedar PDP', 'grant → schema → policy → approval → ledger'),
        ('integration', 'Connectors', 'TMS, CRM, helpdesk, billing, e-mail, Slack'),
        ('context', 'Context service', 'tenant knowledge (full-text)'),
        ('data', 'Web app (React)', 'built by Vite, served by the API'),
    ]
    for i, (plane, t, sub) in enumerate(chips):
        d.chip(f'pc{i}', 205, 185 + i * 90, 400, t, plane, h=30, size=12.5, sub=sub)
    d.edge('browser', 'proc', 'r', 'l', doff=-220, label='http://\nlocalhost', label_at=0.5, label_dy=-14)
    d.edge('carrier', 'proc', 'r', 'l', doff=40, label='sample\nruns', label_at=0.5, label_dy=-14)

    rows = [
        ('PGlite (PostgreSQL in WebAssembly)', 'same migrations, RLS forced on tenant tables', 'aurora', 'Amazon Aurora PostgreSQL\nServerless v2', 'DATABASE_URL / DB_HOST set'),
        ('moto server :4566 · Secrets Manager API', 'demo:aws · offline mode: AES-256-GCM store', 'secrets', 'AWS Secrets Manager\n+ KMS', 'SECRETS_BACKEND=aws'),
        ('moto server :4566 · S3 API', 'demo:aws · offline mode: local folder', 's3', 'Amazon S3\nSSE-KMS', 'S3_BUCKET set'),
        ('Demo model (deterministic)', 'same answers on every take', 'bedrock', 'Amazon Bedrock\nNova Micro / Pro', 'MODEL_PROVIDER=bedrock'),
        ('Dev login (demo identities)', 'signed JWT, roles reloaded per request', 'cognito', 'Amazon Cognito\nor tenant IdP (OIDC)', 'AUTH_MODE=oidc'),
        ('Sandboxed systems in the API', 'TMS, e-mail, Slack with inspectable state', 'internet', 'Customer systems\nTMS · e-mail · chat', 'real connectors: not built yet'),
        ('Worker loop in the same process', 'polls work_items every 300 ms', 'fargate', 'ECS Fargate\nworker service', 'ROLE=worker'),
        ('stdout (pino JSON)', 'LOG_LEVEL=warn for recording', 'cw-logs', 'Amazon CloudWatch\nLogs', 'awslogs driver'),
    ]
    d.group('aws', 'cloud', 1230, 100, 450, 830, 'AWS (CDK stack, eu-central-1)')
    for i, (local, sub, icon, aws, swap) in enumerate(rows):
        y = 185 + i * 90
        d.chip(f'sb{i}', 660, y, 345, local, None, h=30, size=12, sub=sub)
        d.node(f'aw{i}', icon, 1295, y + 21, aws, size=40, label_side='r', label_width=200)
        d.edge(f'sb{i}', f'aw{i}', 'r', 'l', dashed=True, color='#7D8998', label=swap, label_at=0.5, label_dy=-9)
        d.edge('proc', f'sb{i}', 'r', 'l', soff=(y + 21) - (140 + 760 / 2), color='#7D8998', arrow=False)
    d.tag('LOCAL STAND-IN', 832, 170, '#545B64')
    d.tag('SAME PORT, AWS ADAPTER', 1390, 170, '#232F3E')

    d.steps(160, 975, 1500, [
        'Every start is a fresh in-memory database seeded with two tenants, their users, connections, agents and published workflows.',
        'Only adapters change between laptop and AWS; tenant isolation, approvals, policy and the ledger are the same code in both.',
    ], size=12)
    return d


ALL = [d13_local_demo]
