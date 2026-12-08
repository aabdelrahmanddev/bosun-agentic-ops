"""Platform-level AWS diagrams: complete architecture, account & network, deployment, tenant isolation,
identity & authorization, observability."""
from __future__ import annotations

from awsdiag import Diagram, PLANE

PREVIEW = ('PREVIEW', '#DD344C')
GATED = ('GATED PREVIEW', '#DD344C')
GA_OTHER = ('GA · NOT IN eu-central-1', '#ED7100')
PHASE = lambda n: (f'PHASE {n}', '#545B64')  # noqa: E731


def d01_platform() -> Diagram:
    d = Diagram('01-platform-architecture',
                'Enterprise agent platform on AWS: reference architecture (one cell)',
                'Modular monolith on Amazon ECS (AWS Fargate) with two process roles · Aurora PostgreSQL as system of record · '
                'Amazon Bedrock behind our model gateway · no preview service on the critical path',
                1680, 1070)
    # outside
    d.node('users', 'users', 85, 300, 'Business users\nbuilders · operators · approvers', label_width=130)
    d.node('partners', 'office', 85, 600, 'Partner & customer systems\nTMS, carrier portals, mailboxes', label_width=130)
    d.node('ext', 'server', 1300, 180, 'Business & carrier systems\nTMS · ERP · CRM · e-mail · HTTP APIs', label_width=170)

    d.group('cloud', 'cloud', 170, 90, 1045, 920, 'AWS Cloud')
    d.node('waf', 'waf', 262, 172, 'AWS WAF\nweb ACL', size=40)
    d.node('cf', 'cloudfront', 262, 300, 'Amazon CloudFront\nTLS · SPA · /api · /hooks', label_width=120)
    d.edge('waf', 'cf', 'b', 't', dashed=True, arrow=False)

    d.group('region', 'region', 345, 146, 855, 846, 'Region eu-central-1 (Frankfurt)', sub='one pool cell')
    d.node('s3web', 's3', 440, 198, 'Amazon S3\nweb app (OAC)', size=40)
    d.node('cognito', 'cognito', 580, 198, 'Amazon Cognito\nOIDC · MFA · federation', size=40, label_width=170)
    d.node('ecr', 'ecr', 730, 198, 'Amazon ECR\nplatform image', size=40)

    d.group('vpc', 'vpc', 365, 258, 610, 610, 'VPC', sub='2 Availability Zones (detail: diagram 02)')
    d.group('pub', 'public', 380, 293, 580, 118, 'Public subnets')
    d.node('alb', 'alb', 472, 342, 'Application Load Balancer\naccepts CloudFront origin secret only', size=44, label_side='r',
           label_width=190)
    d.node('nat', 'nat', 860, 342, 'NAT gateway', size=40)
    d.group('priv', 'private', 380, 424, 580, 300, 'Private subnets (application)')
    d.group('ecs', 'ecs', 392, 456, 556, 260, 'Amazon ECS on AWS Fargate (ARM64): one image, two roles')
    d.plane('api', 'control', 404, 492, 262, 214, 'API service · ROLE=api')
    api_chips = [('AuthN: OIDC JWT → principal from DB', 'control'), ('RBAC + ABAC · workspace scope', 'control'),
                 ('Tenants · members · workspaces', 'control'), ('Agent & workflow definitions, versions', 'control'),
                 ('Approvals · policies · audit · usage', 'control'), ('Interactive agent test runs', 'agent')]
    for i, (t, p) in enumerate(api_chips):
        d.chip(f'api{i}', 414, 524 + i * 29, 242, t, p)
    d.plane('wrk', 'workflow', 676, 492, 262, 214, 'Worker service · ROLE=worker')
    wrk_chips = [('Workflow engine: leases, fair claim', 'workflow'), ('Agent harness: bounded loop', 'agent'),
                 ('Model gateway: budgets, fallback', 'model'), ('Tool gateway (PEP) + Cedar PDP', 'policy'),
                 ('Connectors + side-effect ledger', 'integration'), ('Context retrieval (RLS-scoped)', 'context')]
    for i, (t, p) in enumerate(wrk_chips):
        d.chip(f'wrk{i}', 686, 524 + i * 29, 242, t, p)
    d.group('iso', 'private', 380, 737, 580, 118, 'Isolated subnets (data)', fill='#EEF0F8', stroke='#2E27AD',
            label_color='#2E27AD')
    d.node('aurora', 'aurora', 670, 785, 'Amazon Aurora PostgreSQL Serverless v2\nwriter + reader · RLS · outbox · audit',
           size=44, label_width=280)
    d.node('vpce', 'endpoint', 975, 605, 'VPC endpoints', size=36, label_bg=True)

    d.node('bedrock', 'bedrock', 1095, 300, 'Amazon Bedrock\nConverse API · EU inference profiles', label_width=150)
    d.node('secrets', 'secrets', 1095, 432, 'AWS Secrets Manager\nper-tenant secret paths', label_width=150)
    d.node('kms', 'kms', 1095, 564, 'AWS KMS\ncustomer managed keys', label_width=150)
    d.node('s3docs', 's3', 1095, 696, 'Amazon S3\ndocuments tenants/<id>/', label_width=150)

    d.node('cw', 'cloudwatch', 430, 915, 'Amazon CloudWatch\nlogs · metrics · alarms', size=40, label_width=120)
    d.node('trail', 'cloudtrail', 565, 915, 'AWS CloudTrail', size=40)
    d.node('sns', 'sns', 690, 915, 'Amazon SNS\non-call alerts', size=40)
    d.card(805, 878, 380, 104, 'Phase 2–3 adapters (behind ports, off the critical path)',
           ['Amazon SQS / EventBridge: queue, domain events', 'Bedrock AgentCore: Runtime, Gateway, Identity',
            'AWS Context per tenant (GA, not in eu-central-1)', 'Greenlight (preview, advisory) · Bedrock Gateway (gated)'],
           dash='5 4')

    # connectors
    d.edge('users', 'cf', 'r', 'l', label='HTTPS')
    d.edge('users', 'cognito', 't', 't', via=[(85, 132), (580, 132)], dashed=True, label='OIDC + PKCE sign-in',
           label_at=0.3)
    d.edge('cf', 's3web', 'r', 'l', soff=-12, via=[(360, 288), (360, 198)])
    d.edge('cf', 'alb', 'r', 'l', soff=10, via=[(372, 310), (372, 342)])
    d.edge('partners', 'cf', 'r', 'b', via=[(262, 600)], label='HMAC-signed webhooks', label_at=0.25)
    d.edge('alb', 'api', 'b', 't', doff=-63)
    d.edge('api', 'aurora', 'b', 'l', soff=-60, via=[(475, 785)], label='same-tx enqueue', label_at=0.35)
    d.edge('wrk', 'aurora', 'b', 'r', soff=0, via=[(807, 785)], label='claim · lease · checkpoint', label_at=0.4)
    d.edge('wrk', 'vpce', 'r', 'l', soff=6)
    for n in ('bedrock', 'secrets', 'kms', 's3docs'):
        d.edge('vpce', n, 'r', 'l', via=[(1030, 605), (1030, d.boxes[n].y + 24)])
    d.edge('wrk', 'nat', 't', 'b', soff=53)
    d.edge('nat', 'ext', 't', 'l', via=[(860, 180)], label='policy-approved connector calls', label_at=0.62)

    # step badges next to components
    for n, (x, y) in enumerate([(150, 284), (330, 132), (392, 184), (430, 322), (180, 584), (404, 600),
                                (636, 760), (938, 545), (1040, 580), (885, 318), (395, 890)], start=1):
        d.badge(n, x, y)

    d.steps(1262, 300, 400, [
        'Everyone reaches one domain on Amazon CloudFront; AWS WAF filters at the edge.',
        'Sign-in uses OIDC with PKCE against Amazon Cognito (or the tenant’s own IdP through federation).',
        'CloudFront serves the single-page app from a private S3 bucket (origin access control).',
        '/api and /hooks go to the ALB, which rejects any request without the CloudFront origin secret.',
        'Partner systems post HMAC-signed webhooks; the API answers 202 after one database transaction.',
        'API service = control plane: re-loads the principal, applies RBAC/ABAC, writes versioned definitions, enqueues work.',
        'Aurora PostgreSQL is the system of record: row-level security per tenant; work_items is the transactional outbox.',
        'Worker service claims work fairly per tenant and runs workflow steps, agents, policy checks and connectors.',
        'AWS APIs are reached privately through VPC endpoints: Bedrock, Secrets Manager, KMS, S3.',
        'External calls leave through the NAT gateway only after a policy decision and a ledger entry.',
        'CloudWatch logs, metrics and alarms; CloudTrail for AWS API activity; SNS pages on-call.',
    ], title='How it works')
    d.legend(1262, 905, [('plane:control', 'Control plane'), ('plane:workflow', 'Workflow orchestration'),
                         ('plane:agent', 'Agent harness'), ('plane:policy', 'Policy enforcement'),
                         ('plane:model', 'Model gateway'), ('plane:integration', 'Integration / tools'),
                         ('plane:context', 'Context & memory'), ('dashed', 'Sign-in / later phase')],
             cols=2, colw=200)
    return d



def d02_accounts_network() -> Diagram:
    d = Diagram('02-accounts-and-network',
                'AWS account and network architecture',
                'Multi-account landing zone (AWS Organizations) · one account per stage and per cell · '
                'a pool cell VPC across two Availability Zones with three subnet tiers',
                1700, 1150)
    d.group('org', 'genericsolid', 30, 90, 565, 960, 'AWS Organizations: multi-account landing zone', icon='organizations',
            bold=True)
    d.group('mgmt', 'account', 50, 132, 525, 118, 'Management account')
    d.node('orgs', 'organizations', 130, 190, 'AWS Organizations\nSCPs: EU Regions only', size=40, label_width=150)
    d.node('idc', 'identity-center', 300, 190, 'IAM Identity Center\nengineer SSO, no IAM users', size=40, label_width=160)
    d.node('ct', 'control-tower', 470, 190, 'AWS Control Tower\nlanding zone', size=40, label_width=140)

    d.group('secou', 'generic', 50, 268, 525, 162, 'Security OU', icon='org-ou')
    d.group('logacct', 'account', 62, 304, 245, 116, 'Log archive account')
    d.node('trail', 'cloudtrail', 125, 357, 'Organization trail', size=36)
    d.node('logs3', 's3', 240, 357, 'Log buckets\nObject Lock', size=36)
    d.group('secacct', 'account', 318, 304, 245, 116, 'Security tooling account')
    d.node('sechub', 'security-hub', 360, 357, 'Security Hub', size=36)
    d.node('gd', 'guardduty', 440, 357, 'GuardDuty', size=36)
    d.node('config', 'config', 518, 357, 'AWS Config', size=36)

    d.group('infou', 'generic', 50, 448, 525, 150, 'Infrastructure OU', icon='org-ou')
    d.group('shared', 'account', 62, 484, 501, 104, 'Shared services account (CI/CD)')
    d.node('ecr', 'ecr', 120, 535, 'Amazon ECR', size=36)
    d.node('cp', 'codepipeline', 240, 535, 'AWS CodePipeline', size=36)
    d.node('cb', 'codebuild', 365, 535, 'AWS CodeBuild', size=36)
    d.node('cdk', 'cdk', 485, 535, 'AWS CDK app', size=36)

    d.group('wlou', 'generic', 50, 616, 525, 250, 'Workloads OU', icon='org-ou')
    for i, (name, sub) in enumerate([('Dev', '1 NAT · 0.5 ACU min'), ('Staging', 'prod-shaped'), ('Prod: pool cell 1', 'detail →')]):
        x = 62 + i * 170
        d.group(f'acc{i}', 'account', x, 652, 160, 98, name)
        d.node(f'cfn{i}', 'cloudformation', x + 40, 705, '', size=32)
        d.note(x + 64, 700, 90, sub, size=10.5)
    d.group('acc3', 'account', 62, 760, 330, 96, 'Prod: pool cells 2…n', dash='5 4')
    d.node('cfn3', 'cloudformation', 102, 812, '', size=32)
    d.note(126, 800, 250, 'Phase 3: identical stacks; tenant placement is a control-plane decision (tenants.cell)', size=10.5)
    d.tag('PHASE 3', 340, 778, '#545B64')

    d.group('silou', 'generic', 50, 884, 525, 150, 'Silo tenants OU (regulated plan)', icon='org-ou')
    for i, name in enumerate(['Tenant X (dedicated)', 'Tenant Y (dedicated)']):
        x = 62 + i * 255
        d.group(f'silo{i}', 'account', x, 920, 245, 104, name)
        d.node(f'scfn{i}', 'cloudformation', x + 50, 975, 'same CDK app', size=32)
        d.node(f'skms{i}', 'kms', x + 160, 975, 'customer key', size=32)

    # network detail
    d.group('prod', 'account', 620, 90, 1055, 770, 'Prod: pool cell 1 account')
    d.node('waf', 'waf', 690, 220, 'AWS WAF', size=36)
    d.node('cf', 'cloudfront', 690, 330, 'Amazon CloudFront', size=40, label_width=100)
    d.edge('waf', 'cf', 'b', 't', dashed=True, arrow=False)
    d.group('region', 'region', 760, 128, 900, 718, 'Region eu-central-1')
    d.group('vpc', 'vpc', 795, 170, 845, 650, 'VPC 10.0.0.0/16')
    d.node('igw', 'igw', 1000, 170, 'Internet gateway', size=36, label_side='t', label_bg=True)
    for k, (x, az) in enumerate([(812, 'Availability Zone a'), (1228, 'Availability Zone b')]):
        d.group(f'az{k}', 'az', x, 208, 400, 595, az)
        d.group(f'pub{k}', 'public', x + 12, 242, 376, 128, 'Public subnet')
        d.node(f'nat{k}', 'nat', x + 300, 305, 'NAT gateway' if k == 0 else 'NAT gateway (prod)', size=38)
        d.group(f'priv{k}', 'private', x + 12, 384, 376, 222, 'Private subnet (app)')
        d.node(f'api{k}', 'ecs-task', x + 70, 455, 'API task\nFargate ARM64', size=40)
        d.node(f'wrk{k}', 'ecs-task', x + 190, 455, 'Worker task\nFargate ARM64', size=40)
        d.node(f'eni{k}', 'endpoint', x + 310, 455, 'Interface\nendpoints', size=36)
        d.group(f'iso{k}', 'private', x + 12, 620, 376, 170, 'Isolated subnet (data, no route out)', fill='#EEF0F8',
                stroke='#2E27AD', label_color='#2E27AD')
        d.node(f'db{k}', 'aurora-instance', x + 190, 700, 'Aurora writer' if k == 0 else 'Aurora reader (failover target)',
               size=44, label_width=200)
    d.node('alb', 'alb', 1220, 305, 'Application\nLoad Balancer', size=44, label_bg=True)
    d.node('s3gw', 'endpoint', 1000, 820, 'S3 gateway endpoint', size=32, label_side='r', label_bg=True)
    d.node('flow', 'flowlogs', 1600, 189, 'VPC Flow Logs', size=26, label_side='l', label_bg=True)
    d.edge('cf', 'alb', 'r', 'l', via=[(760, 330), (760, 274), (1150, 274), (1150, 305)], label='443 · origin secret',
           label_at=0.45)
    d.edge('alb', 'api0', 'b', 't', via=[(1220, 377), (882, 377)])
    d.edge('alb', 'api1', 'b', 't', via=[(1220, 377), (1298, 377)])
    d.edge('db0', 'db1', 'r', 'l', dashed=True, both=True, label='storage replicated across AZs', label_at=0.5)
    d.edge('wrk0', 'db0', 'b', 't', label='5432 TLS', label_at=0.45)
    d.edge('wrk1', 'db0', 'b', 'r', via=[(1418, 575), (1110, 575), (1110, 700)], label='', dashed=False)
    d.edge('nat0', 'igw', 't', 'b', via=[(1112, 225), (1000, 225)])

    d.card(620, 880, 520, 168, 'Security groups and network controls',
           ['ALB SG: 443 only from the CloudFront origin-facing prefix list; listener also requires X-Origin-Verify',
            'App SG: 8080 only from ALB SG; egress 443 (NAT, endpoints)',
            'DB SG: 5432 only from App SG and the ops task; rds.force_ssl = 1; KMS CMK',
            'Endpoint SG: 443 from App SG · interface endpoints in prod: Secrets Manager, KMS, Bedrock Runtime, ECR, Logs',
            'Egress allow-listing per connector host: Phase 2 (AWS Network Firewall)'])
    d.steps(1165, 895, 510, [
        'SCPs keep every account in EU Regions and stop CloudTrail from being disabled; engineers sign in through Identity Center.',
        'Organization trail and flow logs land in the log archive account; Security Hub, GuardDuty and Config are delegated to security tooling.',
        'One CDK app deploys every stage and cell; a silo tenant is the same app in its own account with its own KMS key.',
    ], title='Account strategy')
    return d


def d03_deployment() -> Diagram:
    d = Diagram('03-deployment-pipeline',
                'Deployment architecture: one CDK app, many stages and cells',
                'Today the POC deploys with `cdk deploy` (image built from the repo Dockerfile). The pipeline below is the Phase 2 target in the shared services account.',
                1700, 900)
    d.node('dev', 'user', 70, 235, 'Engineer\npull request', size=44)
    d.group('shared', 'account', 140, 100, 1530, 240, 'Shared services account: AWS CodePipeline (Phase 2 target)')
    stages = [
        ('Source', 'codepipeline', 'Git main branch\nsigned commits'),
        ('Build & test', 'codebuild', 'typecheck · 107 tests incl. RLS isolation · web build'),
        ('Package', 'ecr', 'ARM64 image to ECR\nimmutable tag = commit'),
        ('Synthesize', 'cdk', 'cdk synth + assertion tests\ncloud assembly'),
        ('Deploy dev', 'cloudformation', 'change set · smoke demos'),
        ('Deploy staging', 'cloudformation', 'expand migrations · e2e'),
        ('Approve', 'user', 'manual approval\nrelease notes'),
        ('Prod waves', 'cloudformation', 'cell 1, then cells 2…n\nalarm-gated'),
    ]
    for i, (name, icon, sub) in enumerate(stages):
        cx = 215 + i * 185
        d.group(f'st{i}', 'generic', cx - 78, 145, 156, 180, name)
        d.node(f'si{i}', icon, cx, 215, sub, size=44, label_width=145, bold_first=False)
        if i:
            d.edge(f'st{i - 1}', f'st{i}', 'r', 'l')
    d.edge('dev', 'st0', 'r', 'l')

    d.group('target', 'account', 140, 380, 1530, 480, 'Target account (dev, staging, prod cell N): what one deployment changes')
    d.node('cfn', 'cloudformation', 230, 520, 'AWS CloudFormation\nstack per stage / cell', size=48, label_width=150)
    d.edge('st7', 'cfn', 'b', 'l', via=[(1510, 360), (115, 360), (115, 520)], label='deploy (CDK)', label_at=0.45)
    d.group('ecsg', 'ecs', 360, 420, 420, 290, 'Amazon ECS services')
    d.node('ops', 'ecs-task', 440, 500, '① ops task: migrate\n(expand, advisory lock)', size=40, label_width=150)
    d.node('svc', 'ecs-service', 640, 500, '② api + worker services\nrolling, 100% min healthy', size=40, label_width=170)
    d.edge('ops', 'svc', 'r', 'l')
    d.node('cb', 'cw-alarm', 640, 630, '③ deployment circuit breaker\nauto-rollback on failed health', size=40,
           label_width=180)
    d.edge('svc', 'cb', 'b', 't', dashed=True)
    d.group('webg', 'genericsolid', 830, 420, 330, 290, 'Web app')
    d.node('s3', 's3', 910, 500, 'S3 bucket\nBucketDeployment', size=40)
    d.node('cf', 'cloudfront', 1070, 500, 'CloudFront\ninvalidation', size=40)
    d.edge('s3', 'cf', 'r', 'l')
    d.group('datag', 'genericsolid', 1210, 420, 420, 290, 'Stateful resources (retained)')
    d.node('aurora', 'aurora', 1290, 500, 'Aurora PostgreSQL\nPITR · snapshots', size=40)
    d.node('sm', 'secrets', 1420, 500, 'Secrets Manager', size=40)
    d.node('kms', 'kms', 1550, 500, 'KMS keys', size=40)
    d.edge('cfn', 'ecsg', 'r', 'l', doff=-45)
    d.edge('cfn', 'webg', 'b', 'b', via=[(230, 730), (995, 730)])
    d.edge('cfn', 'datag', 'b', 'b', via=[(230, 730), (1420, 730)])
    d.card(160, 750, 1490, 100, 'Release rules',
           ['Expand → deploy → contract: schema changes are backward compatible for one release; contract migrations ship later',
            'Migrations are idempotent and advisory-locked (pg_advisory_xact_lock), so several tasks can start at once',
            'Running workflows are unaffected by a deploy: each run is pinned to an immutable workflow version and resumes from its checkpoint',
            'Prod is deployed cell by cell; a cell whose alarms fire stops the wave (Phase 2 pipeline)'])
    return d


def d04_tenant_isolation() -> Diagram:
    d = Diagram('04-tenant-isolation',
                'Tenant isolation: pool by default, bridge and silo as tiers',
                'AWS SaaS Lens isolation models applied per resource · every pooled request passes seven independent isolation layers',
                1700, 1060)
    d.plane('cp', 'control', 40, 90, 1620, 92, 'Control plane: tenant onboarding, tiering and placement (platform-owned)')
    for i, t in enumerate(['Tenant record: plan · isolation_tier · data_region · cell', 'Limits by plan: runs/min · concurrency · model budget · nodes',
                           'Provisioning: owner, default workspace, baseline policies, audit', 'Placement: pool cell, bridge database or silo account']):
        d.chip(f'cpc{i}', 56 + i * 400, 130, 385, t, 'control', h=34, size=11.5)

    cols = [('Pool (default)', 'Standard & Enterprise plans · implemented', 40),
            ('Bridge', 'Large enterprise · modelled, Phase 3', 590),
            ('Silo', 'Regulated plan · same CDK app, own account', 1120)]
    for k, (name, sub, x) in enumerate(cols):
        g = d.group(f'col{k}', 'account' if k == 2 else 'generic', x, 205, 540, 560, name, sub=sub, bold=True)
    # pool
    for i, t in enumerate('ABC'):
        d.node(f'pu{i}', 'users', 130 + i * 180, 275, f'Tenant {t}', size=40)
    d.group('pshared', 'genericsolid', 60, 335, 500, 415, 'Shared cell resources')
    d.node('pecs', 'fargate', 140, 405, 'ECS services\nshared tasks', size=40)
    d.node('paur', 'aurora', 310, 405, 'Aurora PostgreSQL\nrow-level security', size=40)
    d.node('ps3', 's3', 470, 405, 'Amazon S3\ntenants/<id>/ prefix', size=40)
    d.node('psm', 'secrets', 140, 535, 'Secrets Manager\n…/tenants/<id>/…', size=40)
    d.node('pkms', 'kms', 310, 535, 'AWS KMS\nshared CMK', size=40)
    d.node('pbr', 'bedrock', 470, 535, 'Amazon Bedrock\nper-tenant budget', size=40)
    d.note(76, 640, 470, 'Isolation is logical but enforced in depth: membership re-loaded per request, RBAC/ABAC, RLS on all 20 tenant tables, '
           'Cedar tenant-boundary rule, tenant-scoped secret paths with IAM tag conditions, object-key prefixes, per-tenant quotas and fair queue claim.',
           size=11, color='#232F3E')
    for i in range(3):
        d.edge(f'pu{i}', 'pshared', 'b', 't', doff=(-180 + i * 180) + 0)
    # bridge
    for i, t in enumerate('DE'):
        d.node(f'bu{i}', 'users', 720 + i * 260, 275, f'Tenant {t}', size=40)
    d.group('bshared', 'genericsolid', 610, 335, 500, 150, 'Shared compute')
    d.node('becs', 'fargate', 860, 405, 'ECS services (same as pool)', size=40, label_width=200)
    for i, t in enumerate('DE'):
        d.group(f'bded{i}', 'genericsolid', 610 + i * 255, 505, 245, 245, f'Dedicated to tenant {t}')
        d.node(f'bdb{i}', 'aurora', 670 + i * 255, 575, 'Aurora cluster\nor database', size=40)
        d.node(f'bs3{i}', 's3', 790 + i * 255, 575, 'S3 bucket', size=40)
        d.node(f'bkms{i}', 'kms', 730 + i * 255, 680, 'tenant key', size=34)
        d.edge('becs', f'bded{i}', 'b', 't', soff=-30 + i * 60, doff=0)
    for i in range(2):
        d.edge(f'bu{i}', 'bshared', 'b', 't', doff=-140 + i * 260)
    # silo
    d.node('su', 'users', 1390, 275, 'Tenant F (regulated)', size=40, label_width=160)
    d.group('sreg', 'region', 1140, 335, 500, 415, 'Region of the tenant’s choice')
    d.node('scf', 'cloudfront', 1220, 405, 'own edge\nand domain', size=40)
    d.node('secs', 'fargate', 1390, 405, 'own ECS services', size=40)
    d.node('saur', 'aurora', 1550, 405, 'own Aurora', size=40)
    d.node('ss3', 's3', 1220, 535, 'own buckets', size=40)
    d.node('skms', 'kms', 1390, 535, 'customer managed\nkey (BYOK)', size=40)
    d.node('ssm', 'secrets', 1550, 535, 'own secrets', size=40)
    d.note(1156, 640, 470, 'Same CDK app and image, deployed to a dedicated account; control plane keeps the tenant record and rolls out versions. '
           'The regulated plan defaults to silo and disables the generic HTTP node.', size=11, color='#232F3E')
    d.edge('su', 'sreg', 'b', 't')

    # seven layers
    d.group('layers', 'genericsolid', 40, 790, 1620, 230, 'Seven isolation layers on every pooled request (each one alone stops a cross-tenant read; tests: isolation.test.ts)',
            bold=True)
    layers = [('1 AuthN', 'OIDC token → user; membership re-loaded from DB (suspension is immediate)', 'control'),
              ('2 AuthZ', 'RBAC permission + workspace scope; ABAC limits (assertCan)', 'control'),
              ('3 Database', 'SET LOCAL ROLE app_user + app.tenant_id; RLS: no tenant ⇒ zero rows', 'data'),
              ('4 Policy', 'Cedar baseline forbids principal/resource tenant mismatch', 'policy'),
              ('5 Secrets', 'path …/tenants/<id>/… checked in code; IAM requires TenantId tag', 'integration'),
              ('6 Objects', 'keys must start with tenants/<id>/; “..” rejected', 'context'),
              ('7 Fairness', 'per-tenant rate, concurrency, model budget; one claim per tenant per round', 'workflow')]
    for i, (h, t, p) in enumerate(layers):
        x = 56 + i * 229
        d.chip(f'L{i}', x, 832, 220, h, p, h=26, size=12)
        d.note(x + 6, 880, 205, t, size=10.5, color='#232F3E')
        if i:
            d.edge(f'L{i - 1}', f'L{i}', 'r', 'l')
    d.note(56, 985, 1590, 'Isolation per resource type: application services pool · workflow and agent execution pool (per-tenant fairness) · '
           'database pool with RLS → bridge/silo · objects pool with prefixes → bucket per tenant · secrets per-tenant paths · '
           'knowledge pool with tenant filter → AWS Context graph per tenant · models pool with per-tenant budgets · observability pool with tenant-tagged records.',
           size=10.5)
    return d


def d05_identity_authz() -> Diagram:
    d = Diagram('05-identity-and-authorization',
                'Identity and authorization: four checkpoints, none of them the model',
                'Who the caller is (authentication) is separate from what it may do (RBAC/ABAC), what an agent may do (tool allow-list + Cedar), '
                'and whether a side effect may happen now (approval + ledger)',
                1700, 1000)
    d.node('user', 'users', 70, 250, 'Employee\n(browser)', size=44)
    d.node('idp', 'saml-token', 70, 430, 'Tenant IdP\nEntra ID · Okta (optional)', size=40, label_width=130)
    d.group('cloud', 'cloud', 150, 90, 1520, 880, 'AWS Cloud')
    d.node('cognito', 'cognito', 250, 250, 'Amazon Cognito\nuser pool · PKCE client · MFA', size=44, label_width=150)
    d.edge('user', 'cognito', 'r', 'l', label='OIDC + PKCE', dashed=True)
    d.edge('idp', 'cognito', 'r', 'b', via=[(250, 430)], dashed=True, label='federation', label_at=0.3)
    d.node('cf', 'cloudfront', 420, 250, 'CloudFront → ALB\nbearer ID token', size=44, label_width=130)
    d.edge('cognito', 'cf', 'r', 'l', label='ID token')

    d.plane('A', 'control', 520, 130, 330, 300, 'A · Before execution (API)')
    for i, t in enumerate(['Verify JWT: JWKS, iss, aud, exp', 'email_verified · token_use = id',
                           'Tenant from x-tenant-id; membership re-loaded', 'RBAC: 8 roles × 27 permissions',
                           'Workspace scope · canGrantRole (no escalation)', 'Admission: quota, rate, concurrency, budget']):
        d.chip(f'a{i}', 534, 166 + i * 42, 302, t, 'control', h=32)
    d.edge('cf', 'A', 'r', 'l', soff=-20, doff=-30)

    d.plane('B', 'agent', 880, 130, 330, 300, 'B · Tool selection (agent harness)')
    for i, t in enumerate(['Agent principal = published version', 'acts on behalf of the user or run that started it',
                           'Model sees only allowedTools of that version', 'Tool arguments are proposals, validated by schema',
                           'Retrieved text is data, never instructions', 'Limits: iterations, tokens, cost, wall time']):
        d.chip(f'b{i}', 894, 166 + i * 42, 302, t, 'agent', h=32)
    d.edge('A', 'B', 'r', 'l', label='start run')

    d.plane('C', 'policy', 1240, 130, 410, 300, 'C · At the tool gateway (policy enforcement point)')
    for i, t in enumerate(['Resolve connection inside the tenant (RLS)', 'Cedar PDP: platform baseline + tenant rules',
                           'Access set → permit / forbid (default deny)', 'Approval set → requires human approval',
                           'Policy service error ⇒ deny (fail closed)', 'Decision + inputs written to audit']):
        d.chip(f'c{i}', 1254, 166 + i * 42, 382, t, 'policy', h=32)
    d.edge('B', 'C', 'r', 'l', label='tool request')

    d.plane('D', 'integration', 880, 480, 770, 260, 'D · Immediately before the external action')
    for i, t in enumerate(['Approval bound to actionHash(tenant, tool, connection, input, idempotency key)',
                           'Approver ≠ requester (separation of duties) · ABAC approvalLimitCents (e.g. refund ≤ €650)',
                           'Ledger: unique (tenant, idempotency key) → a retried step never repeats the side effect',
                           'Credential fetched at call time from the tenant path; never in prompt, definition, log or trace',
                           'Output validated against the tool schema and redacted before it returns to the model']):
        d.chip(f'd{i}', 896, 518 + i * 42, 600, t, 'integration', h=32)
    d.node('sm', 'secrets', 1585, 560, 'Secrets Manager\nTenantId tag condition', size=40, label_width=120)
    d.node('ext', 'server', 1585, 690, 'Connector call', size=36)
    d.edge('C', 'D', 'b', 't', soff=0, doff=345, label='permit / approval required', label_at=0.4)

    d.group('iam', 'genericsolid', 180, 480, 660, 260, 'AWS-level identity (infrastructure, not tenant semantics)')
    d.node('role1', 'iam-role', 260, 560, 'API task role\nsecrets under tenants/ with TenantId tag', size=40, label_width=160)
    d.node('role2', 'iam-role', 450, 560, 'Worker task role\nread secrets · Bedrock invoke · S3 tenants/*', size=40,
           label_width=160)
    d.node('trail', 'cloudtrail', 640, 560, 'AWS CloudTrail\nwhich role called which AWS API', size=40, label_width=150)
    d.node('agentid', 'iam-role', 770, 680, 'IAM agent identity\nper workload, Phase 3', size=34, label_width=130,
           placeholder=('security', 'AID'), tag=PREVIEW)
    d.note(196, 680, 470, 'Tenant-defined agents are rows, not AWS principals: thousands of them share one runtime, so their '
           'permissions are platform policy (Cedar), and AWS IAM scopes what the platform processes can reach.', size=11)

    d.group('audit', 'genericsolid', 180, 780, 1470, 170, 'Evidence: every decision is attributable')
    d.node('aurora', 'aurora', 260, 860, 'audit_events\nappend-only for app role', size=40, label_width=150)
    d.node('aurora2', 'aurora', 460, 860, 'tool_invocations\nledger + decision', size=40, label_width=150)
    d.node('aurora3', 'aurora', 660, 860, 'approvals\nwho · when · why', size=40, label_width=150)
    d.node('gl', 'iam', 900, 860, 'AWS Greenlight\nadvisory analysis of exported Cedar + tool schemas', size=40,
           label_width=200, placeholder=('security', 'GL'), tag=PREVIEW)
    d.note(1020, 845, 610, 'Greenlight enforces only at AgentCore Gateway or Strands Box. Our tool gateway is the enforcement point, so Greenlight '
           'can review our policies but is never the only authorization layer (ADR-0011).', size=11)
    return d


def d06_observability() -> Diagram:
    d = Diagram('06-observability',
                'Observability: platform operators and tenant administrators see different things',
                'Correlation ids on every log line, run, node, agent step, tool call and model call · tenant views are served by the API under RLS',
                1700, 830)
    d.group('cloud', 'cloud', 30, 90, 1640, 710, 'AWS Cloud · cell account')
    d.group('src', 'genericsolid', 60, 140, 330, 630, 'Sources')
    d.node('cf', 'cloudfront', 140, 215, 'CloudFront\naccess logs', size=40)
    d.node('alb', 'alb', 300, 215, 'ALB metrics\n5xx · p99 · hosts', size=40)
    d.node('api', 'ecs-service', 140, 360, 'API service\nJSON logs', size=40)
    d.node('wrk', 'ecs-service', 300, 360, 'Worker service\nJSON logs', size=40)
    d.node('db', 'aurora', 140, 505, 'Aurora\nCPU · ACU · logs', size=40)
    d.node('br', 'bedrock', 300, 505, 'Bedrock calls\nvia model gateway', size=40)
    d.card(76, 600, 298, 152, 'Fields on every record',
           ['tenantId · workspaceId · userId', 'runId · nodeId · attempt', 'agentRunId · step · toolRef', 'traceId / correlation id',
            'model · tokens in/out · cost', 'policy decision · approval id', 'never: secrets, raw tokens'])

    d.plane('ops', 'data', 440, 140, 560, 410, 'Platform operators (AWS-native)')
    d.node('cwl', 'cw-logs', 530, 230, 'CloudWatch Logs\nretention by stage', size=44)
    d.node('cwm', 'cloudwatch', 700, 230, 'CloudWatch metrics\nContainer Insights', size=44)
    d.node('dash', 'cloudwatch', 870, 230, 'Dashboard\nper cell', size=44)
    d.node('alarm', 'cw-alarm', 530, 400, 'Alarms\n5xx · p99 · DB · CPU', size=44)
    d.node('sns', 'sns', 700, 400, 'Amazon SNS\non-call', size=44)
    d.node('trail', 'cloudtrail', 870, 400, 'CloudTrail\nAWS API activity', size=44)
    d.edge('alarm', 'sns', 'r', 'l')
    d.edge('cwm', 'alarm', 'b', 't', via=[(700, 330), (530, 330)])

    d.plane('ten', 'control', 1040, 140, 600, 410, 'Tenant administrators (product, via the API)')
    d.node('runs', 'aurora', 1130, 235, 'Run history\nnode states · retries', size=44)
    d.node('trace', 'aurora', 1290, 235, 'Agent traces\nsteps · tool calls', size=44)
    d.node('usage', 'aurora', 1450, 235, 'Usage & cost\nper agent · workflow · model', size=44, label_width=150)
    d.node('audit', 'aurora', 1130, 400, 'Audit log\nappend-only', size=44)
    d.node('pol', 'aurora', 1290, 400, 'Policy decisions\nand approvals', size=44)
    d.node('ui', 'client', 1450, 400, 'Run detail UI\nown tenant only (RLS)', size=44, label_width=150)
    d.edge('src', 'cwl', 'r', 'l', soff=-255, label='logs · metrics', label_at=0.4)
    d.edge('src', 'ten', 'r', 'b', soff=90, via=[(1340, 575)],
           label='run state, traces, usage and audit are written in the same transaction as the step', label_at=0.45)

    d.plane('p2', 'model', 440, 600, 1200, 170, 'Phase 2–3: open standards and analytics (keeps Datadog/Grafana an option)', fill=False)
    d.node('adot', 'xray', 540, 685, 'OpenTelemetry (ADOT)\ntraces → AWS X-Ray', size=40, label_width=150)
    d.node('graf', 'grafana', 740, 685, 'Amazon Managed\nGrafana', size=40)
    d.node('fh', 'firehose', 940, 685, 'Usage export\nFirehose → S3', size=40)
    d.node('ath', 'athena', 1140, 685, 'Amazon Athena\n(DuckDB engine: preview)', size=40, label_width=150)
    d.node('bill', 'generic-db', 1340, 685, 'Billing system\nusage-based invoices', size=40, label_width=150)
    d.edge('adot', 'graf', 'r', 'l')
    d.edge('fh', 'ath', 'r', 'l')
    d.edge('ath', 'bill', 'r', 'l')
    d.note(1440, 675, 190, 'Tenant-level alarms and SLOs per cell are Phase 2.', size=11)
    return d


ALL = [d01_platform, d02_accounts_network, d03_deployment, d04_tenant_isolation, d05_identity_authz, d06_observability]
