// The five architecture views, as data.
//
// This file is a model of the infrastructure code, not a drawing. Every node says what it stands for
// (`resource`), and `infra/test/architecture.test.ts` checks that against the synthesized CDK app:
//
// - `aws(...)`: deployed by a stack. `resource.stack` is a key of STACKS and `resource.constructs` lists
//   construct paths relative to that stack, as in `cdk synth`. `<env>` stands for test and prod; a last
//   path segment ending in `*` matches by prefix; `{ path, when }` exists only under a CONDITIONS entry.
// - `runtime(...)`: created while the platform runs, by the control plane's deployer through the pool
//   account's deployer role (D-011), so no stack has it. Drawn with a dotted frame.
// - `ext(...)`: not deployed by this repository: a person, a workstation tool, a third-party service.
//
// Positions are icon centre x and icon top y on an 8 px grid. Connector ends are `id.side` with side l, r,
// t or b; `id.r-8` shifts the end 8 px along that side and `group.t@600` puts it at x = 600 on a group
// border. `step` draws the numbered callout; `steps` only attaches a connector to a step for highlighting.

const S = 'service/Arch_';
const G = 'general/Res_';

const ICON = {
  cloudfront: `${S}Amazon-CloudFront_48`,
  s3: `${S}Amazon-Simple-Storage-Service_48`,
  cognito: `${S}Amazon-Cognito_48`,
  elb: `${S}Elastic-Load-Balancing_48`,
  ecs: `${S}Amazon-Elastic-Container-Service_48`,
  aurora: `${S}Amazon-Aurora_48`,
  eventbridge: `${S}Amazon-EventBridge_48`,
  sqs: `${S}Amazon-Simple-Queue-Service_48`,
  kms: `${S}AWS-Key-Management-Service_48`,
  secrets: `${S}AWS-Secrets-Manager_48`,
  cloudwatch: `${S}Amazon-CloudWatch_48`,
  bedrock: `${S}Amazon-Bedrock_48`,
  lambda: `${S}AWS-Lambda_48`,
  dynamodb: `${S}Amazon-DynamoDB_48`,
  agentcore: `${S}Amazon-Bedrock-AgentCore_48`,
  stepfunctions: `${S}AWS-Step-Functions_48`,
  iam: `${S}AWS-Identity-and-Access-Management_48`,
  apigateway: `${S}Amazon-API-Gateway_48`,
  // AWS Context and AWS Greenlight have no icon in the 31 July 2026 release. Each is shown with the closest
  // official category icon and a text label (see icons/NOTICE.md): Artificial Intelligence for AWS Context,
  // Security, Identity & Compliance for AWS Greenlight, a policy verification service.
  ai: 'category/Arch-Category_Artificial-Intelligence_48',
  security: 'category/Arch-Category_Security-Identity_48',
  user: `${G}User_48_Light`,
  users: `${G}Users_48_Light`,
  client: `${G}Client_48_Light`,
  chat: `${G}Chat_48_Light`,
  document: `${G}Document_48_Light`,
  documents: `${G}Documents_48_Light`,
  sdk: `${G}SDK_48_Light`,
};

/** Stacks of the CDK app (`infra/lib/app.ts`). `<stage>` is dev or demo, `<tenant>` hanse, northwind or studio. */
export const STACKS = {
  Guardrails: 'Bosun-<stage>-Guardrails',
  Build: 'Bosun-<stage>-Build',
  Cell: 'Bosun-<stage>-Cell',
  Web: 'Bosun-<stage>-Web',
  Pool: 'Bosun-<stage>-Pool',
  Tenant: 'Bosun-<stage>-Tenant-<tenant>',
  Sandbox: 'Bosun-<stage>-Sandbox',
};

/**
 * When a Tenant-stack construct exists. `optional` conditions are deploy-time choices of the owner; a node
 * that stands only for optional constructs is drawn with a dashed frame.
 */
export const CONDITIONS = {
  tms: {
    optional: false,
    text: 'tenants with a sandbox TMS dataset (settings.tmsDatasetByTenant: hanse, northwind)',
  },
  slack: { optional: true, text: 'tenants listed in BOSUN_SLACK_TENANTS at deploy time' },
  mail: {
    optional: true,
    text: 'deployments with BOSUN_MAIL_FROM set; the SES identity is verified outside the stacks',
  },
};

const only = (when, path) => ({ path, when });

/** A deployed resource: the stack key and the construct paths, relative to the stack, the box stands for. */
function aws(id, icon, title, sub, x, y, stack, constructs, options = {}) {
  if (!(stack in STACKS)) throw new Error(`Node "${id}": unknown stack "${stack}"`);
  return { id, icon: ICON[icon], title, sub, x, y, ...options, resource: { stack, constructs } };
}

/** A resource the control plane's deployer creates at run time in the pool account; `name` is its contracts name. */
function runtime(id, icon, title, sub, x, y, name) {
  return {
    id,
    icon: ICON[icon],
    title,
    sub,
    x,
    y,
    runtime: true,
    resource: { stack: null, createdBy: 'control plane deployer', account: 'pool', name },
  };
}

/** Not deployed by this repository: a person, a workstation tool, a third-party service. */
function ext(id, icon, title, sub, x, y, what, options = {}) {
  return { id, icon: ICON[icon], title, sub, x, y, ...options, resource: { stack: null, external: what } };
}

function group(id, kind, label, x, y, w, h, sub, options = {}) {
  return { id, kind, label, sub, x, y, w, h, ...options };
}

/**
 * The sandbox account (Sandbox stack, §13.2): an AWS account of its own, deployed to the same Region as the
 * cell and pool (infra/lib/app.ts), whose transport-management system and identity provider stand in for a
 * company's systems. Where the layout has no room for it beside the pool, it is drawn in an AWS Cloud group of
 * its own, with the same Region nested inside. Its first node goes at y + 136 or lower, below the labels.
 */
const SANDBOX_SUB = 'stands in for company systems';

function sandboxCloud(x, y, w, h) {
  return [
    group('sandboxcloud', 'cloud', 'AWS Cloud', x, y, w, h),
    group('sandboxregion', 'region', 'Region', x + 8, y + 40, w - 16, h - 48, 'us-east-1'),
    group('sandbox', 'account', 'Sandbox account', x + 16, y + 80, w - 32, h - 96, SANDBOX_SUB, {
      subBelow: true,
    }),
  ];
}

// Names the deployer gives what it creates (libs/contracts/src/deployment.ts).
const STATE_MACHINE = 'bosun-<stage>-<tenant>-<env>-<workflow>';
const AGENT_CONTEXT = 'bosun-<stage>-<tenant>-<env>';

// Construct lists used by more than one view.
const C = {
  web: ['Distribution', 'WebBucket', 'SecurityHeaders', 'SpaRewrite'],
  controlPlane: ['Cluster', 'ControlPlane', 'TaskDefinition', 'TaskRole'],
  runQueue: ['RunEventQueue', 'RunEventDeadLetters'],
  approvalQueue: ['ApprovalRequestQueue', 'ApprovalRequestDeadLetters'],
  runEvents: ['RunEventBus', 'RunEventsToProjector'],
  models: ['Guardrail', 'GuardrailVersion'],
  // One application inference profile per model and tenant environment, tagged with both (§5.3).
  modelProfiles: ['<env>/ModelProfile-*'],
  executor: ['Executor-<env>', 'ExecutorAlias-<env>', 'ExecutorRole-<env>'],
  interceptors: ['<env>/Interceptor-request', '<env>/Interceptor-response', '<env>/InterceptorRole'],
  agentHost: ['<env>/AgentHost', '<env>/AgentHostEndpoint', '<env>/AgentHostRole'],
  gateway: ['<env>/Gateway', '<env>/GatewayRole'],
  policyEngine: ['<env>/PolicyEngine', '<env>/Policy-*'],
  identity: [only('tms', '<env>/TmsCredentials'), only('slack', '<env>/SlackCredentials')],
  laneSecrets: ['<env>/LaneSecret-agent', '<env>/LaneSecret-step', '<env>/LaneSecret-approved'],
  tmsApi: ['Api', 'ApiStage'],
};

// ---------------------------------------------------------------------------------------------------------
// 1. Overview
// ---------------------------------------------------------------------------------------------------------

function overview() {
  const c = [456, 632, 808, 984, 1160, 1336];
  const r1 = 128;
  const r2 = 264;
  const p1 = 472;
  const p2 = 616;
  const p3 = 760;
  // The line from the interceptors to the ledger and the data bucket: inside the tenant slice, 20 px above
  // its bottom border, so that it does not read as one more boundary.
  const channel = 868;
  const x0 = 152;
  // The gap between the left column and the platform's AWS Cloud, where connectors fork.
  const gap = 320;
  return {
    id: 'overview',
    title: 'Overview',
    subtitle: 'Agents propose; deterministic controls outside the agent decide and execute.',
    desc:
      'The whole platform. Tenant users reach the control plane in the cell account through CloudFront; the ' +
      "load balancer, the control plane's tasks and the registry are in the cell's VPC. Runs execute in a pool " +
      'account: a shared stack holds the executor, ledgers, data bucket and guardrail; each tenant has one ' +
      'stack with its gateway, policy engine, interceptors, agent host and model profiles per environment. ' +
      'Every tool call leaves through Amazon Bedrock AgentCore Gateway, where Policy in AgentCore and the ' +
      "interceptors decide. A sandbox account stands in for the company's systems.",
    size: [1440, 960],
    key: { x: 344, y: 920 },
    groups: [
      group('cloud', 'cloud', 'AWS Cloud', 344, 8, 1088, 904),
      group('region', 'region', 'Region', 352, 48, 1072, 856, 'us-east-1'),
      group(
        'cell',
        'account',
        'Cell account',
        360,
        88,
        1056,
        288,
        'stacks Cell, Web, Build, Guardrails (budget alerts)',
        // On the right, so that the VPC below the left part of the label line does not underline it.
        { align: 'right' },
      ),
      group('vpc', 'vpc', 'VPC', 552, 120, 336, 248),
      group('pool', 'account', 'Pool account', 360, 392, 1056, 504, 'stack Pool, shared by all tenants'),
      group(
        'slice',
        'generic',
        'Tenant slice',
        384,
        432,
        696,
        456,
        'one stack per tenant, with test and prod',
      ),
      group('workstation', 'server', 'Workstation', 8, 264, 288, 144),
      ...sandboxCloud(8, 456, 288, 280),
      group('saas', 'generic', 'External SaaS', 8, 744, 288, 160),
    ],
    nodes: [
      ext('users', 'users', 'Tenant users', 'owner, approver, expert', x0, r1, 'people of the tenant'),
      ext(
        'greenlight',
        'security',
        'AWS Greenlight',
        'plugin (preview)',
        224,
        304,
        'coding-agent plugin, not deployed',
      ),
      ext('engineer', 'user', 'Pack engineer', 'Bosun team', 80, 304, 'person on our side'),

      aws('web', 'cloudfront', 'Amazon CloudFront', 'web app, /api/*', c[0], r1, 'Web', C.web),
      aws('cognito', 'cognito', 'Amazon Cognito', 'users', c[0], r2, 'Cell', ['Users']),
      aws('registry', 'aurora', 'Amazon Aurora', 'registry (RLS)', c[2], r1, 'Cell', ['Registry']),
      aws('keys', 'kms', 'AWS KMS', '3 signing keys, data key', c[3], r1, 'Cell', [
        'RunContextKey',
        'ApprovalKey',
        'ManifestKey',
        'DataKey',
      ]),
      // No construct of its own: the task role holds the grant on the pinned cross-Region profiles.
      aws('drafting', 'bedrock', 'Amazon Bedrock', 'drafting (task role)', c[4], r1, 'Cell', ['TaskRole']),
      aws('cellwatch', 'cloudwatch', 'Amazon CloudWatch', 'logs, alarms', c[5], r1, 'Cell', [
        'ControlPlaneLogs',
        'Alarms',
        'Dashboard',
      ]),
      aws('alb', 'elb', 'Application\nLoad Balancer', undefined, c[1], r2, 'Cell', ['LoadBalancer']),
      aws('control', 'ecs', 'Amazon ECS', 'control-plane (Fargate)', c[2], r2, 'Cell', C.controlPlane),
      aws('queues', 'sqs', 'Amazon SQS', 'run events, approvals', c[4], r2, 'Cell', [
        ...C.runQueue,
        ...C.approvalQueue,
      ]),
      aws('events', 'eventbridge', 'Amazon EventBridge', 'run-events bus', c[5], r2, 'Cell', C.runEvents),

      aws(
        'identity',
        'agentcore',
        'AgentCore Identity',
        'credential providers',
        c[0],
        p1,
        'Tenant',
        C.identity,
      ),
      aws('policy', 'agentcore', 'Policy in AgentCore', 'policy engine', c[1], p1, 'Tenant', C.policyEngine),
      runtime('sfn', 'stepfunctions', 'AWS Step Functions', 'one per workflow', c[2], p1, STATE_MACHINE),
      aws('gateway', 'agentcore', 'AgentCore Gateway', 'MCP endpoint', c[1], p2, 'Tenant', [
        ...C.gateway,
        only('tms', '<env>/TmsTarget'),
        only('slack', '<env>/SlackTarget'),
      ]),
      aws('host', 'agentcore', 'AgentCore Runtime', 'agent-host', c[2], p2, 'Tenant', C.agentHost),
      aws('profiles', 'bedrock', 'Amazon Bedrock', 'inference profiles', c[3], p2, 'Tenant', C.modelProfiles),
      aws(
        'mail',
        'lambda',
        'AWS Lambda',
        'mail target (SES)',
        c[0],
        p3,
        'Tenant',
        [only('mail', 'MailTarget'), only('mail', 'MailTargetRole'), only('mail', '<env>/MailTarget')],
        { optional: true },
      ),
      aws('interceptors', 'lambda', 'AWS Lambda', 'interceptors', c[1], p3, 'Tenant', C.interceptors),
      runtime('context', 'ai', 'AWS Context', 'Agent Contexts', c[2], p3, AGENT_CONTEXT),
      aws('lanes', 'cognito', 'Amazon Cognito', 'lane pool', c[3], p3, 'Tenant', ['LanePool']),

      aws('executor', 'lambda', 'AWS Lambda', 'executor', c[4], p1, 'Pool', C.executor),
      aws('session', 'iam', 'AWS IAM', 'tenant-session role', c[5], p1, 'Pool', ['TenantSessionRole']),
      aws('models', 'bedrock', 'Amazon Bedrock', 'models, guardrail', c[4], p2, 'Pool', C.models),
      aws('logs', 'cloudwatch', 'Amazon CloudWatch', 'logs, X-Ray traces', c[5], p2, 'Pool', [
        'ExecutorLogs',
        'InterceptorLogs',
        'AgentHostLogs',
        'TransactionSearch',
        'TransactionSearchLogs',
      ]),
      aws('ledger', 'dynamodb', 'Amazon DynamoDB', 'ledgers, step stores', c[4], p3, 'Pool', [
        'Ledger-<env>',
        'Steps-<env>',
      ]),
      aws('bucket', 's3', 'Amazon S3', 'data and audit', c[5], p3, 'Pool', ['DataBucket']),

      aws('tms', 'apigateway', 'Amazon API Gateway', 'sandbox-tms', x0, p2, 'Sandbox', C.tmsApi),
      ext(
        'slack',
        'chat',
        'Slack',
        'bot token',
        x0,
        792,
        'third-party SaaS, reached through the slack target',
        { optional: true },
      ),
    ],
    edges: [
      { from: 'users.r', to: 'web.l', step: 1, calloutAt: [248, r1 + 24] },
      { from: 'web.b', to: 'cognito.t', steps: [1] },
      { from: 'web.r+8', to: 'alb.t', via: [[c[1], r1 + 32]], steps: [2] },
      { from: 'alb.r', to: 'control.l', step: 2, calloutAt: [720, r2 + 24] },
      { from: 'control.t', to: 'registry.b', steps: [2] },
      {
        from: 'control.t+16',
        to: 'drafting.b',
        via: [
          [c[2] + 16, 244],
          [c[4], 244],
        ],
        step: 3,
        calloutAt: [944, 244],
      },
      { from: 'control.b', to: 'sfn.t', step: 4, calloutAt: [c[2], 412] },
      { from: 'sfn.r', to: 'executor.l', step: 5, calloutAt: [960, p1 + 24] },
      { from: 'executor.r', to: 'session.l', steps: [5] },
      {
        from: 'executor.b',
        to: 'host.t',
        via: [
          [c[4], 600],
          [c[2], 600],
        ],
        step: 6,
        calloutAt: [896, 600],
      },
      { from: 'host.r', to: 'profiles.l', step: 7 },
      { from: 'profiles.r', to: 'models.l', steps: [7] },
      { from: 'host.b', to: 'context.t', step: 8 },
      { from: 'host.l', to: 'gateway.r', step: 9, calloutAt: [748, p2 + 24] },
      {
        from: 'executor.b-16',
        to: 'gateway.r',
        via: [
          [c[4] - 16, 580],
          [720, 580],
          [720, p2 + 24],
        ],
        steps: [9],
      },
      { from: 'gateway.t', to: 'policy.b', both: true, steps: [9] },
      { from: 'gateway.b', to: 'interceptors.t', step: 10 },
      {
        from: 'interceptors.b',
        to: 'ledger.b',
        via: [
          [c[1], channel],
          [c[4], channel],
        ],
        steps: [10],
      },
      {
        from: 'interceptors.b',
        to: 'bucket.b',
        via: [
          [c[1], channel],
          [c[5], channel],
        ],
        steps: [10],
      },
      // Step 11 leaves the gateway as one line and forks to each target: the system of record straight on,
      // AgentCore Identity for the credential, and the optional mail and Slack targets.
      { from: 'gateway.l', to: 'tms.r', step: 11, calloutAt: [532, p2 + 24] },
      { from: 'gateway.l', to: 'identity.b', via: [[c[0], p2 + 24]], steps: [11] },
      { from: 'gateway.l', to: 'mail.t', via: [[c[0], p2 + 24]], steps: [11] },
      {
        from: 'gateway.l',
        to: 'slack.r',
        via: [
          [gap, p2 + 24],
          [gap, 816],
        ],
        steps: [11],
      },
      { from: 'executor.t', to: 'queues.b', step: 12, calloutAt: [c[4], 412] },
      {
        from: 'executor.t',
        to: 'events.b',
        via: [
          [c[4], 440],
          [c[5], 440],
        ],
        steps: [12],
      },
      { from: 'events.l', to: 'queues.r', steps: [12] },
      { from: 'queues.l', to: 'control.r', steps: [12] },
      { from: 'engineer.r', to: 'greenlight.l', steps: [13] },
      {
        from: 'greenlight.r',
        to: 'web.l',
        via: [
          [gap, 328],
          [gap, r1 + 24],
        ],
        step: 13,
        calloutAt: [gap, 240],
      },
    ],
    steps: [
      { n: 1, text: 'Tenant users load the web app from Amazon CloudFront and sign in with Amazon Cognito.' },
      {
        n: 2,
        text: "CloudFront reaches the internal load balancer in the cell's VPC through a VPC origin. The control plane on Fargate keeps specs, releases, policies and runs in the registry.",
      },
      {
        n: 3,
        text: 'The control plane drafts workflows and rules with Claude on Amazon Bedrock, under its task role.',
      },
      {
        n: 4,
        text: "At run time the control plane's deployer creates a tenant's state machines and Agent Contexts; each run is one Step Functions execution.",
      },
      {
        n: 5,
        text: 'Step Functions hands each step to the shared executor, which reaches tenant data only under the tenant-session role.',
      },
      {
        n: 6,
        text: "An agentic step runs as one session of the tenant environment's agent host on AgentCore Runtime.",
      },
      {
        n: 7,
        text: "The agent reasons with Claude Sonnet 5.5 and extraction uses Claude Haiku 5.5, each called through the tenant environment's application inference profile, so Bedrock's own usage is attributed to the tenant. The pool holds the guardrail for untrusted input.",
      },
      {
        n: 8,
        text: "The agent reads the company's context graph in its tenant's Agent Context under a persona role.",
      },
      {
        n: 9,
        text: "Every tool call, from an agent or a step, goes to the tenant environment's AgentCore Gateway, where Policy in AgentCore decides.",
      },
      {
        n: 10,
        text: 'The interceptors check run context, approval token and limits, record the call in the ledger with its idempotency key, and write the decision record.',
      },
      {
        n: 11,
        text: "With a credential from AgentCore Identity the gateway calls the target: the transport system (the sandbox account's API in the demo) and, if configured, mail through Amazon SES or Slack.",
      },
      {
        n: 12,
        text: 'Run events return through EventBridge and an SQS queue, approval requests through a second queue. Logs, traces and agent spans go to CloudWatch.',
      },
      {
        n: 13,
        text: "The Bosun team's pack engineer verifies policy variants with AWS Greenlight on a workstation and submits them to the control plane through CloudFront.",
      },
    ],
  };
}

// ---------------------------------------------------------------------------------------------------------
// 2. Workflow run
// ---------------------------------------------------------------------------------------------------------

function workflowRun() {
  const c = [456, 632, 808, 984, 1160, 1336];
  const r1 = 128;
  const r2 = 264;
  const p1 = 472;
  const p2 = 616;
  const p3 = 760;
  // The line from the interceptors to the ledger and the data bucket: inside the tenant slice, 20 px above
  // its bottom border, so that it does not read as one more boundary.
  const channel = 868;
  const x0 = 152;
  const gap = 320;
  // Load balancer and registry share a column in the VPC, clear of the VPC's label.
  const vpcCol = 840;
  return {
    id: 'run',
    title: 'Workflow run',
    subtitle: 'One live run: from the trigger to the tool call, the approval and the resume.',
    desc:
      'The path of one run of tenant hanse in its test environment. A signed webhook starts a Step Functions ' +
      'execution. Steps run in the shared executor and the agent host. Every tool call passes the gateway, ' +
      'the policy engine and the interceptors with their ledger before it reaches the system of record in ' +
      'the sandbox account. A blocked call waits for a human approval, and a lost response is resumed from ' +
      'the ledger without repeating the write.',
    size: [1440, 960],
    key: { x: 344, y: 920 },
    groups: [
      group('cloud', 'cloud', 'AWS Cloud', 344, 8, 1088, 904),
      group('region', 'region', 'Region', 352, 48, 1072, 856, 'us-east-1'),
      group('cell', 'account', 'Cell account', 360, 88, 1056, 288, 'control plane'),
      group('vpc', 'vpc', 'VPC', 696, 120, 368, 248),
      group('pool', 'account', 'Pool account', 360, 392, 1056, 504, 'data plane'),
      group('slice', 'generic', 'Tenant slice: hanse, test', 384, 432, 696, 456),
      ...sandboxCloud(8, 352, 288, 528),
    ],
    nodes: [
      ext('carrier', 'client', 'Carrier system', 'signed webhook', x0, r1, 'client outside the platform'),
      ext('approver', 'user', 'Approver', 'Carla, operations lead', x0, 248, 'person of the tenant'),

      aws('web', 'cloudfront', 'Amazon CloudFront', '/hooks/*, web inbox', c[0], r1, 'Web', C.web),
      aws('keys', 'kms', 'AWS KMS', 'signing keys', c[1], r1, 'Cell', ['RunContextKey', 'ApprovalKey']),
      aws('registry', 'aurora', 'Amazon Aurora', 'registry (run index)', vpcCol, r1, 'Cell', ['Registry']),
      aws('runq', 'sqs', 'Amazon SQS', 'run events (+ DLQ)', c[4], r1, 'Cell', C.runQueue),
      aws('alb', 'elb', 'Application\nLoad Balancer', undefined, vpcCol, r2, 'Cell', ['LoadBalancer']),
      aws('control', 'ecs', 'Amazon ECS', 'control-plane', c[3], r2, 'Cell', C.controlPlane),
      aws('approvalq', 'sqs', 'Amazon SQS', 'approval requests (+ DLQ)', c[4], r2, 'Cell', C.approvalQueue),
      aws('events', 'eventbridge', 'Amazon EventBridge', 'run-events bus', c[5], r2, 'Cell', C.runEvents),

      aws('policy', 'agentcore', 'Policy in AgentCore', 'engine, ENFORCE', c[2], p1, 'Tenant', [
        'test/PolicyEngine',
        'test/Policy-*',
      ]),
      runtime('sfn', 'stepfunctions', 'AWS Step Functions', 'state machine', c[3], p1, STATE_MACHINE),
      aws('gateway', 'agentcore', 'AgentCore Gateway', 'MCP endpoint', c[2], p2, 'Tenant', [
        'test/Gateway',
        'test/GatewayRole',
        only('tms', 'test/TmsTarget'),
      ]),
      aws('host', 'agentcore', 'AgentCore Runtime', 'agent-host', c[3], p2, 'Tenant', [
        'test/AgentHost',
        'test/AgentHostEndpoint',
      ]),
      aws('identity', 'agentcore', 'AgentCore Identity', 'OAuth2 credentials', c[0], p3, 'Tenant', [
        only('tms', 'test/TmsCredentials'),
      ]),
      aws('response', 'lambda', 'AWS Lambda', 'interceptor-response', c[1], p3, 'Tenant', [
        'test/Interceptor-response',
      ]),
      aws('request', 'lambda', 'AWS Lambda', 'interceptor-request', c[3], p3, 'Tenant', [
        'test/Interceptor-request',
      ]),

      aws('executor', 'lambda', 'AWS Lambda', 'executor', c[4], p1, 'Pool', [
        'Executor-test',
        'ExecutorAlias-test',
      ]),
      aws('models', 'bedrock', 'Amazon Bedrock', 'Claude models', c[4], p2, 'Pool', C.models),
      aws('ledger', 'dynamodb', 'Amazon DynamoDB', 'ledger', c[4], p3, 'Pool', ['Ledger-test']),
      aws('bucket', 's3', 'Amazon S3', 'decision records', c[5], p3, 'Pool', ['DataBucket']),

      aws('tms', 'apigateway', 'Amazon API Gateway', 'HTTP API', x0, 488, 'Sandbox', C.tmsApi),
      aws('tmsfn', 'lambda', 'AWS Lambda', 'sandbox-tms', x0, 624, 'Sandbox', ['Service']),
      aws('tmsdb', 'aurora', 'Amazon Aurora', 'system of record', x0, p3, 'Sandbox', ['Database']),
    ],
    edges: [
      { from: 'carrier.r', to: 'web.l', step: 1, calloutAt: [248, r1 + 24] },
      { from: 'web.b', to: 'alb.l', via: [[c[0], r2 + 24]], steps: [1, 12] },
      { from: 'alb.r', to: 'control.l', steps: [1, 12] },
      {
        from: 'control.t-16',
        to: 'registry.b',
        via: [
          [c[3] - 16, 240],
          [vpcCol, 240],
        ],
        steps: [1],
      },
      { from: 'control.b', to: 'sfn.t', step: 2, steps: [2, 12], calloutAt: [c[3], 412] },
      { from: 'sfn.r-12', to: 'executor.l-12', step: 3, calloutAt: [1040, p1 + 12] },
      { from: 'sfn.r+12', to: 'executor.l+12', step: 13, dashed: true, calloutAt: [1096, p1 + 36] },
      {
        from: 'executor.b',
        to: 'host.t',
        via: [
          [c[4], 600],
          [c[3], 600],
        ],
        step: 4,
        calloutAt: [1120, 600],
      },
      { from: 'host.r', to: 'models.l', step: 5, calloutAt: [1040, p2 + 24] },
      { from: 'executor.b+16', to: 'models.t+16', steps: [5] },
      { from: 'host.l', to: 'gateway.r', step: 6, calloutAt: [920, p2 + 24] },
      {
        from: 'executor.b-16',
        to: 'gateway.r',
        via: [
          [c[4] - 16, 580],
          [896, 580],
          [896, p2 + 24],
        ],
        steps: [6],
      },
      { from: 'gateway.t', to: 'policy.b', both: true, step: 7 },
      {
        from: 'gateway.b+16',
        to: 'request.t',
        via: [
          [c[2] + 16, 728],
          [c[3], 728],
        ],
        step: 8,
        calloutAt: [904, 728],
      },
      { from: 'request.r', to: 'ledger.l', steps: [8] },
      {
        from: 'gateway.l',
        to: 'tms.r',
        via: [
          [c[0], p2 + 24],
          [c[0], 512],
        ],
        step: 9,
        calloutAt: [620, p2 + 24],
      },
      { from: 'gateway.l', to: 'identity.t', via: [[c[0], p2 + 24]], steps: [9] },
      { from: 'tms.b', to: 'tmsfn.t', steps: [9] },
      { from: 'tmsfn.b', to: 'tmsdb.t', steps: [9] },
      {
        from: 'gateway.b-16',
        to: 'response.t',
        via: [
          [c[2] - 16, 728],
          [c[1], 728],
        ],
        step: 10,
        calloutAt: [712, 728],
      },
      {
        from: 'response.b',
        to: 'ledger.b',
        via: [
          [c[1], channel],
          [c[4], channel],
        ],
        steps: [10],
      },
      {
        from: 'response.b',
        to: 'bucket.b',
        via: [
          [c[1], channel],
          [c[5], channel],
        ],
        steps: [10],
      },
      { from: 'executor.t', to: 'approvalq.b', step: 11, calloutAt: [c[4], 412] },
      { from: 'approvalq.l', to: 'control.r', steps: [11] },
      {
        from: 'approver.r',
        to: 'web.l',
        via: [
          [gap, 272],
          [gap, r1 + 24],
        ],
        step: 12,
        calloutAt: [248, 272],
      },
      {
        from: 'executor.t',
        to: 'events.b',
        via: [
          [c[4], 440],
          [c[5], 440],
        ],
        step: 14,
        calloutAt: [1248, 440],
      },
      { from: 'events.t', to: 'runq.r', via: [[c[5], r1 + 24]], steps: [14] },
      { from: 'runq.l', to: 'control.t+16', via: [[c[3] + 16, r1 + 24]], steps: [14] },
    ],
    steps: [
      {
        n: 1,
        text: 'The carrier posts a signed manifest to /hooks/* on CloudFront; the control plane verifies it, checks rate and budget and records the run.',
      },
      { n: 2, text: 'The control plane starts one Step Functions execution, named after the run id.' },
      {
        n: 3,
        text: 'Step Functions calls the executor with the run and step id only, and checkpoints after every step.',
      },
      {
        n: 4,
        text: 'For an agentic step the executor signs the run context with its KMS key and opens a session of the agent host.',
      },
      {
        n: 5,
        text: 'The agent reasons with Claude Sonnet 5.5; the executor extracts the manifest with Claude Haiku 5.5.',
      },
      {
        n: 6,
        text: 'Each tool call is an MCP call to the gateway with a lane token: agent, step or approved.',
      },
      {
        n: 7,
        text: 'The policy engine decides: default deny, forbid wins. A blocked call returns "denied" and never reaches the tool.',
      },
      {
        n: 8,
        text: 'The request interceptor verifies run context, approval token and limits, and reserves the idempotency key in the ledger.',
      },
      {
        n: 9,
        text: "Allowed: the gateway adds the credential from AgentCore Identity and calls the system of record, here the sandbox account's transport system.",
      },
      {
        n: 10,
        text: 'The response interceptor commits the ledger entry and writes the decision record.',
      },
      {
        n: 11,
        text: 'Blocked: the run waits on a task token, and the executor queues an approval request for this exact action, which the web inbox lists.',
      },
      {
        n: 12,
        text: 'Carla approves in the web inbox; the control plane signs a token bound to the action hash and resumes the run.',
      },
      {
        n: 13,
        text: 'Lost response: the retry finds the key reserved and replays it or reconciles by a read; the write is never repeated blind.',
      },
      {
        n: 14,
        text: "Run events go from the executor through EventBridge and the run-event queue to the control plane's run projector.",
      },
    ],
  };
}

// ---------------------------------------------------------------------------------------------------------
// 3. Governance
// ---------------------------------------------------------------------------------------------------------

function governance() {
  const rowA = 232;
  const rowB = 448;
  const rowP = 696;
  // Column between the workstation and the AWS Cloud: the people who use the web app, and step 8's return.
  const gap = 464;
  const cf = 760;
  const ecs = 968;
  return {
    id: 'governance',
    title: 'Governance',
    subtitle: "The policy lifecycle of a pack (1 to 8) and a tenant's own rule (9 to 14).",
    desc:
      'How a policy reaches enforcement. The pack engineer drafts, verifies and replays policy variants with ' +
      'AWS Greenlight on a workstation; two people approve in the web app, which they reach through ' +
      "CloudFront; the deployer enforces them at the tenant's gateway; the decision records are monitored and " +
      "feed the next round. A tenant's own rule is drafted from a sentence, validated, checked against the " +
      "pack's ceiling, replayed, soaked in log-only mode and enforced.",
    size: [1440, 960],
    groups: [
      group('workstation', 'server', 'Workstation', 8, 400, 384, 416),
      group('cloud', 'cloud', 'AWS Cloud', 536, 96, 896, 800),
      group('region', 'region', 'Region', 544, 136, 880, 752, 'us-east-1'),
      group('cell', 'account', 'Cell account', 552, 176, 864, 384, 'control plane'),
      group('pool', 'account', 'Pool account', 552, 592, 864, 288),
      group('test', 'generic', 'Tenant environment: test', 744, 648, 304, 160),
      group('prod', 'generic', 'Tenant environment: prod', 1088, 648, 320, 160),
    ],
    nodes: [
      ext('engineer', 'user', 'Pack engineer', 'Bosun team', 288, rowA, 'person on our side'),
      ext('reviewer', 'user', 'Second reviewer', 'Bosun team', gap, 216, 'person on our side'),
      ext('owner', 'user', 'Business owner', 'tenant', gap, 328, 'person of the tenant'),
      ext(
        'procedures',
        'documents',
        'Procedures',
        'written rules',
        104,
        rowB,
        'documents in the pack project folder',
      ),
      ext(
        'ontology',
        'document',
        'Ontology',
        'approved, as Turtle',
        104,
        rowB + 128,
        'exported ontology version',
      ),
      ext(
        'sessions',
        'documents',
        'Recorded sessions',
        'pack fixtures',
        104,
        rowP,
        'policies/freight/fixtures/sessions in the pack project folder',
      ),
      ext('agent', 'sdk', 'Coding agent', 'drafts Dogwood', 288, rowB, 'coding agent on the workstation'),
      ext(
        'greenlight',
        'security',
        'AWS Greenlight',
        'plugin (preview)',
        288,
        rowP,
        'coding-agent plugin, not deployed',
      ),

      aws('web', 'cloudfront', 'Amazon CloudFront', 'web app', cf, rowB, 'Web', C.web),
      aws('drafting', 'bedrock', 'Amazon Bedrock', 'drafting (task role)', ecs, rowA, 'Cell', ['TaskRole']),
      aws('control', 'ecs', 'Amazon ECS', 'control-plane', ecs, rowB, 'Cell', C.controlPlane),
      aws('registry', 'aurora', 'Amazon Aurora', 'policy registry', 1264, rowB, 'Cell', ['Registry']),

      aws('calls', 's3', 'Amazon S3', 'decision records', 680, rowP, 'Pool', ['DataBucket']),
      aws('gwtest', 'agentcore', 'AgentCore Gateway', 'test', 824, rowP, 'Tenant', ['test/Gateway']),
      aws('petest', 'agentcore', 'Policy in AgentCore', 'test engine', ecs, rowP, 'Tenant', [
        'test/PolicyEngine',
        'test/Policy-*',
      ]),
      aws('peprod', 'agentcore', 'Policy in AgentCore', 'prod engine', 1176, rowP, 'Tenant', [
        'prod/PolicyEngine',
        'prod/Policy-*',
      ]),
      aws('gwprod', 'agentcore', 'AgentCore Gateway', 'prod', 1328, rowP, 'Tenant', ['prod/Gateway']),
    ],
    edges: [
      { from: 'procedures.r', to: 'agent.l', step: 1, calloutAt: [168, rowB + 24] },
      { from: 'ontology.r', to: 'agent.l+12', mid: 200, steps: [1] },
      { from: 'engineer.b', to: 'agent.t', step: 2, calloutAt: [288, 364] },
      { from: 'agent.b', to: 'greenlight.t', step: 3 },
      { from: 'sessions.r', to: 'greenlight.l', step: 4 },
      // Every way into the control plane passes CloudFront: the agent's submission from the left, the
      // reviewer's approval and the owner's rule from above.
      { from: 'agent.r-16', to: 'web.l-16', step: 5, calloutAt: [672, rowB + 8] },
      { from: 'reviewer.r', to: 'web.t', via: [[cf, 240]], steps: [5] },
      { from: 'owner.r', to: 'web.t', via: [[cf, 352]], step: 9, calloutAt: [648, 352] },
      { from: 'web.r', to: 'control.l', steps: [5, 9] },
      { from: 'control.b-16', to: 'petest.t-16', step: 6, calloutAt: [ecs - 16, 620] },
      { from: 'gwtest.r', to: 'petest.l', both: true, steps: [6] },
      { from: 'peprod.r', to: 'gwprod.l', both: true, steps: [6, 14] },
      { from: 'gwtest.l', to: 'calls.r', steps: [7] },
      {
        from: 'gwprod.b',
        to: 'calls.b',
        via: [
          [1328, 840],
          [680, 840],
        ],
        step: 7,
        calloutAt: [904, 840],
      },
      {
        from: 'calls.l',
        to: 'agent.r+16',
        via: [
          [gap, rowP + 24],
          [gap, rowB + 40],
        ],
        step: 8,
        calloutAt: [gap, 600],
      },
      { from: 'control.t', to: 'drafting.b', step: 10 },
      { from: 'control.b+16', to: 'petest.t+16', step: 11, calloutAt: [ecs + 16, 620] },
      // The ceiling check and the replay run side by side, 32 px apart.
      { from: 'control.r-16', to: 'registry.l-16', step: 12, calloutAt: [1088, rowB + 8] },
      { from: 'registry.l+16', to: 'control.r+16', step: 13, calloutAt: [1144, rowB + 40] },
      { from: 'petest.r', to: 'peprod.l', step: 14, calloutAt: [1068, rowP + 24] },
    ],
    steps: [
      {
        n: 1,
        text: "Sources: the written procedures and the approved ontology are in the pack's project folder.",
      },
      {
        n: 2,
        text: 'Draft: the pack engineer has the coding agent draft Dogwood policies, each with its provenance.',
      },
      {
        n: 3,
        text: 'Verify: Greenlight\'s solver checks every call sequence of a session. "Not verified" blocks.',
      },
      {
        n: 4,
        text: "Replay: Greenlight simulates the drafts against recorded gateway sessions, today the pack's fixture sessions; every new denial is explained.",
      },
      {
        n: 5,
        text: 'Approve: the engineer submits variants with their reports through CloudFront, and a second reviewer approves in the web app.',
      },
      {
        n: 6,
        text: "Enforce: the deployer applies the tenant's selected variants to the policy engine at its gateway.",
      },
      {
        n: 7,
        text: "Monitor: the gateway's interceptors write a decision record for every allow and deny to the pool's data bucket.",
      },
      { n: 8, text: 'Refine: the decision records of new calls start the next draft.' },
      {
        n: 9,
        text: 'Custom rule: the business owner states a rule in one sentence in the web app and picks its tools.',
      },
      {
        n: 10,
        text: 'Draft: Claude Sonnet 5.5 writes the policy and, separately, the property it must have.',
      },
      {
        n: 11,
        text: 'Validate: the candidate is created in the test policy engine, which checks it against the tool schema.',
      },
      {
        n: 12,
        text: 'Bounded ceiling check: over generated inputs the tenant\'s policies with the candidate may allow nothing the pack\'s ceiling denies. The label is "analysed", not "proven".',
      },
      {
        n: 13,
        text: "Replay: the candidate set runs against the tenant's recorded calls (indexed in the registry, read from the data bucket), or the pack's fixture sessions while it has none, and shows what would change.",
      },
      {
        n: 14,
        text: 'Soak and enforce: on prod the rule runs log-only beside the current set, then enforces.',
      },
    ],
  };
}

// ---------------------------------------------------------------------------------------------------------
// 4. Context
// ---------------------------------------------------------------------------------------------------------

function context() {
  const m = [496, 728, 960, 1192];
  const dy = 96;
  const rowC = 144 + dy;
  const rowS = 392 + dy;
  const rowH = 592 + dy;
  return {
    id: 'context',
    title: 'Context',
    subtitle: "From the company's sources to a reviewed context graph that agents query.",
    desc:
      "How company context is built and used. The company's documents and the system of record in the " +
      "sandbox account are connected to the tenant's test Agent Context in AWS Context. A domain expert " +
      'reviews what the models propose. The approved ontology version is uploaded to test, evaluated, and ' +
      'only then promoted to prod. The agent host queries the graph over MCP, signed as a persona role it ' +
      'assumes, as does the control plane for a person in the context explorer, and traces of runs come back ' +
      'as proposals.',
    size: [1440, 960],
    key: { x: 336, y: 872 },
    groups: [
      group('company', 'generic', 'Company', 8, 344, 288, 144, 'outside AWS'),
      ...sandboxCloud(8, 504, 288, 256),
      group('cloud', 'cloud', 'AWS Cloud', 336, 8 + dy, 984, 744),
      group('region', 'region', 'Region', 344, 48 + dy, 968, 696, 'us-east-1'),
      group('cell', 'account', 'Cell account', 352, 88 + dy, 952, 168, 'control plane'),
      group('pool', 'account', 'Pool account', 352, 288 + dy, 952, 448),
      group('slice', 'generic', 'Tenant slice: hanse', 544, 336 + dy, 744, 376),
    ],
    nodes: [
      ext('expert', 'user', 'Domain expert', 'reviews the ontology', 152, rowC, 'person of the tenant'),
      ext(
        'docs',
        'documents',
        'Documents',
        'procedures, contracts',
        152,
        384,
        "the company's own documents, uploaded to the pool's data bucket",
      ),
      aws('tms', 'aurora', 'Amazon Aurora', 'sandbox-tms data', 152, 640, 'Sandbox', ['Database']),

      aws('web', 'cloudfront', 'Amazon CloudFront', 'web: review queue', m[0], rowC, 'Web', C.web),
      aws('control', 'ecs', 'Amazon ECS', 'control-plane', m[1], rowC, 'Cell', C.controlPlane),
      aws('registry', 'aurora', 'Amazon Aurora', 'ontology versions', m[2], rowC, 'Cell', ['Registry']),

      aws('bucket', 's3', 'Amazon S3', 'documents prefix', 464, rowS, 'Pool', ['DataBucket']),
      runtime('ctxtest', 'ai', 'AWS Context', 'Agent Context (test)', m[1], rowS, AGENT_CONTEXT),
      runtime('ctxprod', 'ai', 'AWS Context', 'Agent Context (prod)', m[2], rowS, AGENT_CONTEXT),
      aws('persona', 'iam', 'AWS IAM', 'persona roles', m[3], rowS, 'Tenant', [
        'Persona-svc-ocean-import',
        'Persona-ops-restricted',
      ]),

      aws('executor', 'lambda', 'AWS Lambda', 'executor', 472, rowH, 'Pool', C.executor),
      aws('host', 'agentcore', 'AgentCore Runtime', 'agent-host', m[3], rowH, 'Tenant', C.agentHost),
    ],
    edges: [
      {
        from: 'docs.r',
        to: 'bucket.l',
        via: [
          [316, 408],
          [316, rowS + 24],
        ],
        step: 1,
        calloutAt: [396, rowS + 24],
      },
      { from: 'tms.r', to: 'ctxtest.b', via: [[m[1], 664]], steps: [1] },
      { from: 'bucket.r', to: 'ctxtest.l', step: 2, calloutAt: [616, rowS + 24] },
      { from: 'ctxtest.t-12', to: 'control.b-12', step: 3, calloutAt: [m[1] - 12, 456] },
      { from: 'expert.r', to: 'web.l', step: 4, calloutAt: [248, rowC + 24] },
      { from: 'web.r', to: 'control.l', steps: [4] },
      { from: 'control.r', to: 'registry.l', step: 5 },
      { from: 'control.b+12', to: 'ctxtest.t+12', step: 6, calloutAt: [m[1] + 12, 408] },
      { from: 'ctxtest.r', to: 'ctxprod.l', step: 7 },
      // Step 8: the MCP traffic goes from the agent host straight to AWS Context, signed with the persona
      // role's credentials. The role is not a hop: the host and the control plane assume it.
      {
        from: 'host.t-16',
        to: 'ctxprod.b+16',
        via: [
          [m[3] - 16, 640],
          [m[2] + 16, 640],
        ],
        step: 8,
        calloutAt: [m[3] - 16, 664],
        label: { text: 'MCP, SigV4 as persona role', x: 1076, y: 630 },
      },
      {
        from: 'host.t+16',
        to: 'persona.b+16',
        steps: [8],
        label: { text: 'assumes', x: m[3] + 28, y: 644, anchor: 'start' },
      },
      {
        from: 'control.t',
        to: 'persona.t',
        via: [
          [m[1], rowC - 24],
          [m[3], rowC - 24],
        ],
        steps: [8],
        label: { text: 'assumes', x: 1100, y: rowC - 30 },
      },
      { from: 'executor.r+12', to: 'host.l+12', steps: [8] },
      {
        from: 'executor.r-12',
        to: 'ctxprod.b-16',
        via: [[m[2] - 16, rowH + 12]],
        step: 9,
        calloutAt: [720, rowH + 12],
      },
    ],
    steps: [
      {
        n: 1,
        text: "Connect: the company's documents go to the tenant's prefix in the pool's data bucket, and the system of record (in the sandbox account) is connected as a structured source, to the test graph first.",
      },
      { n: 2, text: "Build: AWS Context builds the tenant's test context graph from the connected sources." },
      {
        n: 3,
        text: 'Hold: facts and rules that a model derived are held as proposals, and the control plane lists them.',
      },
      {
        n: 4,
        text: 'Review: the domain expert accepts, edits or rejects each proposal and each ontology extension in the web app.',
      },
      {
        n: 5,
        text: 'Version: the approved ontology version is stored in the registry as Turtle with its hash and approver.',
      },
      {
        n: 6,
        text: 'Upload and evaluate: the version goes to the test Agent Context, where the evaluation suites and a poisoning canary run against it.',
      },
      {
        n: 7,
        text: 'Promote: only after they pass are the sources and the ontology version promoted to the prod Agent Context.',
      },
      {
        n: 8,
        text: 'Query: the agent host assumes the persona role named in the signed run context and queries the graph over MCP, signed as that role; the control plane assumes a persona role when a person asks in the context explorer. Neither can write to the graph.',
      },
      {
        n: 9,
        text: 'Feedback: after a run the executor sends its trace under the tenant session; AWS Context proposes learnings, which return to the review queue.',
      },
    ],
  };
}

// ---------------------------------------------------------------------------------------------------------
// 5. Security and multi-tenancy
// ---------------------------------------------------------------------------------------------------------

function security() {
  const s = [352, 672, 824, 1016];
  const rowP = 192;
  const rowI = 344;
  const h = [504, 648, 792, 936, 1072];
  const nw = 304;
  const b1 = 560;
  const b2 = 680;
  const rowA = 832;
  const xc = 1280;
  // Where AgentCore Identity's one line forks to the identity provider and to the client secrets.
  const fork = 1184;
  return {
    id: 'security',
    title: 'Security and multi-tenancy',
    subtitle: "Who each hop acts as, and what keeps one tenant out of another's slice.",
    desc:
      'Identity and isolation. Users sign in with Amazon Cognito and the registry enforces row-level security. ' +
      'The load balancer and the registry sit in isolated subnets; the only way in is CloudFront. In the pool ' +
      'account, platform code works under a tenant-scoped session, calls the gateway with a lane token, and ' +
      "only AgentCore Identity holds credentials for the company's systems, played by the sandbox account. " +
      'Signing keys are in AWS KMS, secrets in AWS Secrets Manager in the stack that owns them, and the audit ' +
      'record in an S3 bucket with Object Lock.',
    size: [1440, 960],
    groups: [
      group('cloud', 'cloud', 'AWS Cloud', 184, 8, 1248, 944),
      group('region', 'region', 'Region', 192, 48, 1232, 896, 'us-east-1'),
      group('cell', 'account', 'Cell account', 200, 88, 1216, 376, 'control plane'),
      group('vpc', 'vpc', 'VPC', 440, 120, 472, 336, 'no NAT gateway'),
      group('public', 'public', 'Public subnet', 448, 160, 456, 136),
      group('isolated', 'private', 'Isolated subnet', 448, 304, 456, 144),
      group('pool', 'account', 'Pool account', 200, 480, 928, 456),
      group('northwind', 'generic', 'Tenant slice', 216, 520, 184, 264, 'northwind'),
      group('hanse', 'generic', 'Tenant slice', 416, 520, 592, 264, 'hanse'),
      group('sandbox', 'account', 'Sandbox account', 1144, 480, 272, 456, SANDBOX_SUB, { subBelow: true }),
    ],
    nodes: [
      ext('user', 'user', 'Tenant user', 'Carla', 88, rowP, 'person of the tenant'),

      aws('userpool', 'cognito', 'Amazon Cognito', 'users (MFA)', s[0], rowP, 'Cell', ['Users']),
      aws('web', 'cloudfront', 'Amazon CloudFront', 'VPC origin', s[0], rowI, 'Web', C.web),
      aws('control', 'ecs', 'Amazon ECS', 'control-plane tasks', s[1], rowP, 'Cell', C.controlPlane),
      aws('alb', 'elb', 'Application\nLoad Balancer', undefined, s[1], rowI, 'Cell', ['LoadBalancer']),
      aws('registry', 'aurora', 'Amazon Aurora', 'registry (RLS)', s[2], rowI, 'Cell', ['Registry']),
      aws('keys', 'kms', 'AWS KMS', 'signing keys', s[3], rowP, 'Cell', [
        'RunContextKey',
        'ApprovalKey',
        'ManifestKey',
      ]),
      aws('secrets', 'secrets', 'AWS Secrets Manager', 'registry credentials', s[3], rowI, 'Cell', [
        'Registry/Secret',
      ]),

      aws('nwgateway', 'agentcore', 'AgentCore Gateway', 'own policy engine', nw, b1, 'Tenant', [
        ...C.gateway,
        ...C.policyEngine,
      ]),
      aws('nwlanes', 'cognito', 'Amazon Cognito', 'own lane pool', nw, b2, 'Tenant', ['LanePool']),

      aws(
        'lanesecrets',
        'secrets',
        'AWS Secrets Manager',
        'lane client secrets',
        h[0],
        b1,
        'Tenant',
        C.laneSecrets,
      ),
      aws('lanes', 'cognito', 'Amazon Cognito', 'lane pool', h[1], b1, 'Tenant', ['LanePool']),
      aws('gateway', 'agentcore', 'AgentCore Gateway', 'MCP + Policy', h[2], b1, 'Tenant', [
        ...C.gateway,
        ...C.policyEngine,
      ]),
      aws('interceptor', 'lambda', 'AWS Lambda', 'interceptors', h[2], b2, 'Tenant', C.interceptors),
      aws('identity', 'agentcore', 'AgentCore Identity', 'outbound OAuth', h[3], b2, 'Tenant', [
        only('tms', '<env>/TmsCredentials'),
      ]),

      aws('session', 'iam', 'AWS IAM', 'tenant-session role', nw, rowA, 'Pool', ['TenantSessionRole']),
      aws('executor', 'lambda', 'AWS Lambda', 'executor', h[1], rowA, 'Pool', C.executor),
      aws('ledger', 'dynamodb', 'Amazon DynamoDB', 'ledger', h[2], rowA, 'Pool', ['Ledger-<env>']),
      aws('bucket', 's3', 'Amazon S3', 'audit (Object Lock)', h[3], rowA, 'Pool', ['DataBucket']),
      aws('datakey', 'kms', 'AWS KMS', 'pool data key', h[4], rowA, 'Pool', ['DataKey']),

      aws('tms', 'apigateway', 'Amazon API Gateway', 'sandbox-tms', xc, b1, 'Sandbox', C.tmsApi),
      aws('idp', 'cognito', 'Amazon Cognito', 'sandbox-idp', xc, b2, 'Sandbox', ['IdentityProvider']),
      aws('clientsecrets', 'secrets', 'AWS Secrets Manager', 'client secrets', xc, rowA, 'Sandbox', [
        'ClientSecret-hanse',
        'ClientSecret-northwind',
        'ClientSecret-admin',
      ]),
    ],
    edges: [
      { from: 'user.r', to: 'userpool.l', step: 1, calloutAt: [152, rowP + 24] },
      { from: 'user.b', to: 'web.l', via: [[88, rowI + 24]], step: 2, calloutOn: [0] },
      { from: 'web.r', to: 'alb.l', steps: [2] },
      { from: 'alb.t-16', to: 'control.b-16', steps: [2] },
      {
        from: 'control.b+16',
        to: 'registry.t',
        via: [
          [s[1] + 16, 320],
          [s[2], 320],
        ],
        steps: [2],
      },
      { from: 'control.r', to: 'keys.l', step: 3, calloutAt: [960, rowP + 24] },
      {
        from: 'control.r',
        to: 'secrets.l',
        via: [
          [936, rowP + 24],
          [936, rowI + 24],
        ],
        step: 4,
        calloutOn: [1],
      },
      { from: 'executor.l', to: 'session.r', step: 5 },
      { from: 'executor.t', to: 'lanes.b', steps: [6] },
      {
        from: 'executor.t',
        to: 'lanesecrets.b',
        via: [
          [h[1], 808],
          [h[0], 808],
        ],
        step: 6,
        calloutOn: [1],
      },
      {
        from: 'executor.r',
        to: 'gateway.l',
        via: [
          [h[2] - 80, rowA + 24],
          [h[2] - 80, b1 + 24],
        ],
        step: 7,
      },
      { from: 'gateway.b', to: 'interceptor.t', steps: [8] },
      { from: 'interceptor.b', to: 'ledger.t', step: 8 },
      { from: 'gateway.r', to: 'tms.l', steps: [9] },
      {
        from: 'gateway.r',
        to: 'identity.l',
        via: [
          [h[2] + 96, b1 + 24],
          [h[2] + 96, b2 + 24],
        ],
        steps: [9],
      },
      // One line leaves AgentCore Identity and forks inside the sandbox account.
      { from: 'identity.r', to: 'idp.l', step: 9, calloutAt: [1088, b2 + 24] },
      {
        from: 'identity.r',
        to: 'clientsecrets.l',
        via: [
          [fork, b2 + 24],
          [fork, rowA + 24],
        ],
        steps: [9],
      },
      {
        from: 'interceptor.b+24',
        to: 'bucket.t',
        via: [
          [h[2] + 24, 808],
          [h[3], 808],
        ],
        step: 10,
        calloutOn: [1],
      },
      { from: 'bucket.r', to: 'datakey.l', steps: [10] },
      {
        from: 'session.t',
        to: `northwind.b@${nw}`,
        step: 11,
        dashed: true,
        label: { text: 'denied by IAM', x: nw + 20, y: 812, anchor: 'start' },
      },
    ],
    steps: [
      { n: 1, text: 'Sign-in: a user signs in at the Amazon Cognito user pool, with MFA.' },
      {
        n: 2,
        text: 'Requests reach the internal load balancer in the isolated subnets only through CloudFront. Row-level security in the registry scopes each query to the tenant.',
      },
      {
        n: 3,
        text: 'Signing keys in AWS KMS: the control plane signs approval tokens and release manifests, the executors sign run contexts; interceptors and agent host verify them.',
      },
      {
        n: 4,
        text: 'Each secret is in Secrets Manager in the stack that owns it: registry credentials in the cell, lane client secrets in the tenant stack, identity-provider client secrets in the sandbox account.',
      },
      {
        n: 5,
        text: 'Tenant-scoped session: the executor and interceptors assume the tenant-session role with the tenant tag the deployer set, never one from a request; the agent host has its own role.',
      },
      {
        n: 6,
        text: "Lane token: platform code reads its lane's client secret and gets an OAuth client-credentials token from the tenant's lane pool: agent, step or approved.",
      },
      {
        n: 7,
        text: 'The gateway authenticates the lane token, and its claims become the principal that Policy in AgentCore evaluates.',
      },
      {
        n: 8,
        text: 'The interceptors verify the signed run context and the approval token, which is bound to the action hash and used once, and keep the ledger.',
      },
      {
        n: 9,
        text: "Outbound: AgentCore Identity reads the client secret and gets a token from the company's identity provider, and only the gateway calls the system with it.",
      },
      {
        n: 10,
        text: 'Audit: decision records are written to the data bucket, encrypted with the pool data key, where Object Lock stops any change or deletion.',
      },
      {
        n: 11,
        text: "Isolation: a session of one tenant cannot reach another tenant's gateway, lane pool, graphs or ledger partition.",
      },
    ],
  };
}

export const views = [overview(), workflowRun(), governance(), context(), security()];

/** The stage line of the page footer. */
export const BUILT = {
  stages: 'dev and demo',
  region: 'us-east-1',
  accounts: 'demo: cell, pool and sandbox accounts; dev: one account for all three',
};
