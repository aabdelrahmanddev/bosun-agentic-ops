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
  // AWS Context and AWS Greenlight have no icon in the 31 July 2026 release: the official category icon
  // with a text label stands in for both (see icons/NOTICE.md).
  ai: 'category/Arch-Category_Artificial-Intelligence_48',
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
  const c = [336, 512, 688, 864, 1040, 1216];
  const r1 = 128;
  const r2 = 264;
  const p1 = 464;
  const p2 = 608;
  const p3 = 752;
  const x0 = 104;
  return {
    id: 'overview',
    title: 'Overview',
    subtitle: 'Agents propose; deterministic controls outside the agent decide and execute.',
    desc:
      'The whole platform. Tenant users reach the control plane in the cell account through CloudFront. ' +
      'Runs execute in a pool account: a shared stack holds the executor, ledgers, data bucket and guardrail; ' +
      "each tenant's stack holds its slice: gateway, policy engine, interceptors, agent host and model " +
      'profiles per environment. Every tool call leaves through Amazon Bedrock AgentCore Gateway, where Policy in ' +
      'AgentCore and the interceptors decide.',
    size: [1440, 960],
    key: { x: 224, y: 916 },
    groups: [
      group('cloud', 'cloud', 'AWS Cloud', 224, 8, 1088, 896),
      group('region', 'region', 'Region', 232, 48, 1072, 848, 'us-east-1'),
      group('cell', 'account', 'Cell account', 240, 88, 1056, 280, 'stacks Cell, Web, Build, Guardrails'),
      group('pool', 'account', 'Pool account', 240, 384, 1056, 504, 'stack Pool, shared by all tenants'),
      group('slice', 'generic', 'Tenant slice', 264, 424, 696, 432, 'stack Tenant-<tenant>: test and prod'),
      group('workstation', 'server', 'Workstation', 8, 240, 200, 264),
      group('company', 'corporate', 'Company systems', 8, 552, 200, 160, 'Sandbox stack', { subBelow: true }),
      group('saas', 'generic', 'External SaaS', 8, 728, 200, 152),
    ],
    nodes: [
      ext('users', 'users', 'Tenant users', 'owner, approver, expert', x0, r1, 'people of the tenant'),
      ext(
        'greenlight',
        'ai',
        'AWS Greenlight',
        'plugin (preview)',
        x0,
        280,
        'coding-agent plugin, not deployed',
      ),
      ext('engineer', 'user', 'Pack engineer', 'ours', x0, 400, 'person on our side'),

      aws('web', 'cloudfront', 'Amazon CloudFront', 'web app, /api/*', c[0], r1, 'Web', C.web),
      aws('cognito', 'cognito', 'Amazon Cognito', 'users', c[1], r1, 'Cell', ['Users']),
      aws('keys', 'kms', 'AWS KMS', '3 signing keys, data key', c[2], r1, 'Cell', [
        'RunContextKey',
        'ApprovalKey',
        'ManifestKey',
        'DataKey',
      ]),
      aws('registry', 'aurora', 'Amazon Aurora', 'registry (RLS)', c[3], r1, 'Cell', ['Registry']),
      // No construct of its own: the task role holds the grant on the pinned cross-Region profiles.
      aws('drafting', 'bedrock', 'Amazon Bedrock', 'drafting (task role)', c[4], r1, 'Cell', ['TaskRole']),
      aws('cellwatch', 'cloudwatch', 'Amazon CloudWatch', 'logs, alarms', c[5], r1, 'Cell', [
        'ControlPlaneLogs',
        'Alarms',
        'Dashboard',
      ]),
      aws('alb', 'elb', 'Application\nLoad Balancer', undefined, c[0], r2, 'Cell', ['LoadBalancer']),
      aws('control', 'ecs', 'Amazon ECS', 'control-plane (Fargate)', c[3], r2, 'Cell', C.controlPlane),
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
      aws('lanes', 'cognito', 'Amazon Cognito', 'lane pool', c[2], p1, 'Tenant', ['LanePool']),
      runtime('sfn', 'stepfunctions', 'AWS Step Functions', 'one per workflow', c[3], p1, STATE_MACHINE),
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
        p2,
        'Tenant',
        [only('mail', 'MailTarget'), only('mail', 'MailTargetRole'), only('mail', '<env>/MailTarget')],
        { optional: true },
      ),
      aws('interceptors', 'lambda', 'AWS Lambda', 'interceptors', c[1], p3, 'Tenant', C.interceptors),
      runtime('context', 'ai', 'AWS Context', 'Agent Contexts', c[2], p3, AGENT_CONTEXT),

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
        776,
        'third-party SaaS, reached through the slack target',
        {
          optional: true,
        },
      ),
    ],
    edges: [
      { from: 'users.r', to: 'web.l', step: 1 },
      { from: 'web.r', to: 'cognito.l', steps: [1] },
      { from: 'web.b', to: 'alb.t', steps: [2] },
      { from: 'alb.r', to: 'control.l', step: 2 },
      { from: 'control.t', to: 'registry.b', steps: [2] },
      {
        from: 'control.t+16',
        to: 'drafting.b',
        via: [
          [880, 244],
          [c[4], 244],
        ],
        step: 3,
      },
      { from: 'control.b', to: 'sfn.t', step: 4 },
      { from: 'sfn.r', to: 'executor.l', step: 5 },
      { from: 'executor.r', to: 'session.l', steps: [5] },
      {
        from: 'executor.b',
        to: 'host.t',
        via: [
          [c[4], 592],
          [c[2], 592],
        ],
        step: 6,
      },
      { from: 'host.r', to: 'profiles.l', step: 7 },
      { from: 'profiles.r', to: 'models.l', steps: [7] },
      { from: 'host.b', to: 'context.t', step: 8 },
      { from: 'host.l', to: 'gateway.r', step: 9 },
      {
        from: 'executor.b-16',
        to: 'gateway.r',
        via: [
          [1024, 572],
          [600, 572],
          [600, p2 + 24],
        ],
        steps: [9],
      },
      { from: 'gateway.t', to: 'policy.b', both: true, steps: [9] },
      { from: 'gateway.b', to: 'interceptors.t', step: 10 },
      {
        from: 'interceptors.b',
        to: 'ledger.b',
        via: [
          [c[1], 872],
          [c[4], 872],
        ],
        steps: [10],
      },
      {
        from: 'interceptors.b',
        to: 'bucket.b',
        via: [
          [c[1], 872],
          [c[5], 872],
        ],
        steps: [10],
      },
      {
        from: 'gateway.l',
        to: 'tms.r',
        via: [
          [424, p2 + 24],
          [424, 580],
          [220, 580],
          [220, p2 + 24],
        ],
        step: 11,
      },
      {
        from: 'gateway.l',
        to: 'identity.b',
        via: [
          [424, p2 + 24],
          [424, 580],
          [c[0], 580],
        ],
        steps: [11],
      },
      { from: 'gateway.l', to: 'mail.r', steps: [11] },
      {
        from: 'gateway.l',
        to: 'slack.r',
        via: [
          [424, p2 + 24],
          [424, 800],
        ],
        steps: [11],
      },
      { from: 'executor.t', to: 'queues.b', step: 12, calloutAt: [c[4], 408] },
      {
        from: 'executor.t',
        to: 'events.b',
        via: [
          [c[4], 432],
          [c[5], 432],
        ],
        steps: [12],
      },
      { from: 'events.l', to: 'queues.r', steps: [12] },
      { from: 'queues.l', to: 'control.r', steps: [12] },
      { from: 'engineer.t', to: 'greenlight.b', steps: [13] },
      {
        from: 'greenlight.r',
        to: 'web.l',
        via: [
          [256, 304],
          [256, r1 + 24],
        ],
        step: 13,
        calloutAt: [256, 264],
      },
    ],
    steps: [
      { n: 1, text: 'Tenant users load the web app from Amazon CloudFront and sign in with Amazon Cognito.' },
      {
        n: 2,
        text: 'CloudFront reaches the internal load balancer through a VPC origin. The control plane on Fargate keeps specs, releases, policies and runs in the registry.',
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
        text: 'With a credential from AgentCore Identity the gateway calls the target: the transport system and, if configured, mail through Amazon SES or Slack.',
      },
      {
        n: 12,
        text: 'Run events return through EventBridge and an SQS queue, approval requests through a second queue. Logs, traces and agent spans go to CloudWatch.',
      },
      {
        n: 13,
        text: 'Our pack engineer verifies policy variants with AWS Greenlight on a workstation and submits them to the control plane through CloudFront.',
      },
    ],
  };
}

// ---------------------------------------------------------------------------------------------------------
// 2. Workflow run
// ---------------------------------------------------------------------------------------------------------

function workflowRun() {
  const c = [336, 512, 688, 864, 1040, 1216];
  const r1 = 128;
  const r2 = 264;
  const p1 = 464;
  const p2 = 608;
  const p3 = 752;
  const x0 = 104;
  return {
    id: 'run',
    title: 'Workflow run',
    subtitle: 'One live run: from the trigger to the tool call, the approval and the resume.',
    desc:
      'The path of one run of tenant hanse in its test environment. A signed webhook starts a Step Functions ' +
      'execution. Steps run in the shared executor and the agent host. Every tool call passes the gateway, ' +
      'the policy engine and the interceptors with their ledger before it reaches the system of record. A ' +
      'blocked call waits for a human approval, and a lost response is resumed from the ledger without ' +
      'repeating the write.',
    size: [1440, 960],
    key: { x: 224, y: 916 },
    groups: [
      group('cloud', 'cloud', 'AWS Cloud', 224, 8, 1088, 896),
      group('region', 'region', 'Region', 232, 48, 1072, 848, 'us-east-1'),
      group('cell', 'account', 'Cell account', 240, 88, 1056, 280, 'control plane'),
      group('pool', 'account', 'Pool account', 240, 384, 1056, 504, 'data plane'),
      group('slice', 'generic', 'Tenant slice: hanse, test', 264, 424, 696, 432),
      group('company', 'corporate', 'Company systems', 8, 368, 200, 488, 'Sandbox stack', { subBelow: true }),
    ],
    nodes: [
      ext('carrier', 'client', 'Carrier system', 'signed webhook', x0, r1, 'client outside the platform'),
      ext('approver', 'user', 'Approver', 'Carla, operations lead', x0, 248, 'person of the tenant'),

      aws('web', 'cloudfront', 'Amazon CloudFront', '/hooks/*, web inbox', c[0], r1, 'Web', C.web),
      aws('keys', 'kms', 'AWS KMS', 'signing keys', c[1], r1, 'Cell', ['RunContextKey', 'ApprovalKey']),
      aws('registry', 'aurora', 'Amazon Aurora', 'registry (run index)', c[2], r1, 'Cell', ['Registry']),
      aws('runq', 'sqs', 'Amazon SQS', 'run events (+ DLQ)', c[4], r1, 'Cell', C.runQueue),
      aws('alb', 'elb', 'Application\nLoad Balancer', undefined, c[0], r2, 'Cell', ['LoadBalancer']),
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

      aws('tms', 'apigateway', 'Amazon API Gateway', 'HTTP API', x0, p1, 'Sandbox', C.tmsApi),
      aws('tmsfn', 'lambda', 'AWS Lambda', 'sandbox-tms', x0, p2, 'Sandbox', ['Service']),
      aws('tmsdb', 'aurora', 'Amazon Aurora', 'system of record', x0, p3, 'Sandbox', ['Database']),
    ],
    edges: [
      { from: 'carrier.r', to: 'web.l', step: 1 },
      { from: 'web.b', to: 'alb.t', steps: [1, 12] },
      { from: 'alb.r', to: 'control.l', steps: [1, 12] },
      {
        from: 'control.t-16',
        to: 'registry.b',
        via: [
          [848, 240],
          [c[2], 240],
        ],
        steps: [1],
      },
      { from: 'control.b', to: 'sfn.t', step: 2, steps: [2, 12] },
      { from: 'sfn.r-12', to: 'executor.l-12', step: 3, calloutOn: [0, 0.3] },
      { from: 'sfn.r+12', to: 'executor.l+12', step: 13, dashed: true, calloutOn: [0, 0.7] },
      {
        from: 'executor.b',
        to: 'host.t',
        via: [
          [c[4], 592],
          [c[3], 592],
        ],
        step: 4,
      },
      { from: 'host.r', to: 'models.l', step: 5 },
      { from: 'executor.b+16', to: 'models.t+16', steps: [5] },
      { from: 'host.l', to: 'gateway.r', step: 6 },
      {
        from: 'executor.b-16',
        to: 'gateway.r',
        via: [
          [1024, 572],
          [776, 572],
          [776, p2 + 24],
        ],
        steps: [6],
      },
      { from: 'gateway.t', to: 'policy.b', both: true, step: 7 },
      {
        from: 'gateway.b+16',
        to: 'request.t',
        via: [
          [704, 728],
          [c[3], 728],
        ],
        step: 8,
      },
      { from: 'request.r', to: 'ledger.l', steps: [8] },
      {
        from: 'gateway.l',
        to: 'tms.r',
        via: [
          [c[0], p2 + 24],
          [c[0], p1 + 24],
        ],
        step: 9,
      },
      { from: 'gateway.l', to: 'identity.t', via: [[c[0], p2 + 24]], steps: [9] },
      { from: 'tms.b', to: 'tmsfn.t', steps: [9] },
      { from: 'tmsfn.b', to: 'tmsdb.t', steps: [9] },
      {
        from: 'gateway.b-16',
        to: 'response.t',
        via: [
          [672, 728],
          [c[1], 728],
        ],
        step: 10,
      },
      {
        from: 'response.b',
        to: 'ledger.b',
        via: [
          [c[1], 872],
          [c[4], 872],
        ],
        steps: [10],
      },
      {
        from: 'response.b',
        to: 'bucket.b',
        via: [
          [c[1], 872],
          [c[5], 872],
        ],
        steps: [10],
      },
      { from: 'executor.t', to: 'approvalq.b', step: 11, calloutAt: [c[4], 408] },
      { from: 'approvalq.l', to: 'control.r', steps: [11] },
      {
        from: 'approver.r',
        to: 'web.l',
        via: [
          [256, 272],
          [256, r1 + 24],
        ],
        step: 12,
      },
      {
        from: 'executor.t',
        to: 'events.b',
        via: [
          [c[4], 432],
          [c[5], 432],
        ],
        step: 14,
      },
      { from: 'events.t', to: 'runq.r', via: [[c[5], r1 + 24]], steps: [14] },
      { from: 'runq.l', to: 'control.t+16', via: [[880, r1 + 24]], steps: [14] },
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
        text: 'Allowed: the gateway adds the credential from AgentCore Identity and calls the system of record.',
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
  const k = [584, 744, 896, 1048, 1200];
  const dy = 88;
  const rowA = 144 + dy;
  const rowB = 328 + dy;
  const rowP = 576 + dy;
  return {
    id: 'governance',
    title: 'Governance',
    subtitle: "The policy lifecycle of a pack (1 to 8) and a tenant's own rule (9 to 14).",
    desc:
      'How a policy reaches enforcement. Our pack engineer drafts, verifies and replays policy variants with ' +
      "AWS Greenlight on a workstation; two people approve; the deployer enforces them at the tenant's " +
      "gateway; the decision records are monitored and feed the next round. A tenant's own rule is drafted " +
      "from a sentence, validated, checked against the pack's ceiling, replayed, soaked in log-only mode and " +
      'enforced.',
    size: [1440, 960],
    groups: [
      group('workstation', 'server', 'Workstation', 8, 280 + dy, 384, 416),
      group('cloud', 'cloud', 'AWS Cloud', 408, 8 + dy, 896, 768),
      group('region', 'region', 'Region', 416, 48 + dy, 880, 720, 'us-east-1'),
      group('cell', 'account', 'Cell account', 424, 88 + dy, 864, 352, 'control plane'),
      group('pool', 'account', 'Pool account', 424, 472 + dy, 864, 280),
      group('test', 'generic', 'Tenant slice: test', 664, 528 + dy, 304, 160),
      group('prod', 'generic', 'Tenant slice: prod', 976, 528 + dy, 304, 160),
    ],
    nodes: [
      ext('engineer', 'user', 'Pack engineer', 'ours', 288, rowA, 'person on our side'),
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
        'ai',
        'AWS Greenlight',
        'plugin (preview)',
        288,
        rowP,
        'coding-agent plugin, not deployed',
      ),
      ext('reviewer', 'user', 'Second reviewer', 'ours', 1376, rowA + 72, 'person on our side'),
      ext('owner', 'user', 'Business owner', 'tenant', 1376, rowB + 104, 'person of the tenant'),

      aws('drafting', 'bedrock', 'Amazon Bedrock', 'drafting (task role)', k[1], rowA, 'Cell', ['TaskRole']),
      aws('registry', 'aurora', 'Amazon Aurora', 'policy registry', k[2], rowA, 'Cell', ['Registry']),
      aws('control', 'ecs', 'Amazon ECS', 'control-plane', k[2], rowB, 'Cell', C.controlPlane),

      aws('calls', 's3', 'Amazon S3', 'decision records', k[0], rowP, 'Pool', ['DataBucket']),
      aws('gwtest', 'agentcore', 'AgentCore Gateway', 'test', k[1], rowP, 'Tenant', ['test/Gateway']),
      aws('petest', 'agentcore', 'Policy engine', 'test: ENFORCE', k[2], rowP, 'Tenant', [
        'test/PolicyEngine',
        'test/Policy-*',
      ]),
      aws('peprod', 'agentcore', 'Policy engine', 'prod: ENFORCE', k[3], rowP, 'Tenant', [
        'prod/PolicyEngine',
        'prod/Policy-*',
      ]),
      aws('gwprod', 'agentcore', 'AgentCore Gateway', 'prod', k[4], rowP, 'Tenant', ['prod/Gateway']),
    ],
    edges: [
      { from: 'procedures.r', to: 'agent.l', step: 1 },
      { from: 'ontology.r', to: 'agent.l+12', mid: 200, steps: [1] },
      { from: 'engineer.b', to: 'agent.t', step: 2 },
      { from: 'agent.b', to: 'greenlight.t', step: 3 },
      { from: 'sessions.r', to: 'greenlight.l', step: 4 },
      { from: 'agent.r-12', to: 'control.l-12', step: 5, calloutAt: [488, rowB + 12] },
      {
        from: 'reviewer.l',
        to: 'control.r-12',
        via: [
          [1000, rowA + 96],
          [1000, rowB + 12],
        ],
        steps: [5],
      },
      { from: 'control.b', to: 'petest.t', step: 6, calloutOn: [0, 0.36] },
      { from: 'gwtest.r', to: 'petest.l', both: true, steps: [6] },
      { from: 'peprod.r', to: 'gwprod.l', both: true, steps: [6, 14] },
      { from: 'gwtest.l', to: 'calls.r', step: 7 },
      {
        from: 'gwprod.b',
        to: 'calls.b',
        via: [
          [k[4], rowP + 144],
          [k[0], rowP + 144],
        ],
        steps: [7],
      },
      { from: 'calls.t', to: 'agent.r+12', via: [[k[0], rowB + 36]], step: 8, calloutAt: [k[0], rowB + 132] },
      {
        from: 'owner.l',
        to: 'control.r+12',
        via: [
          [1040, rowB + 128],
          [1040, rowB + 36],
        ],
        step: 9,
        calloutOn: [0],
      },
      { from: 'control.t-16', to: 'drafting.b', step: 10, calloutOn: [1] },
      { from: 'control.b+20', to: 'petest.t+20', step: 11, calloutOn: [0, 0.7] },
      { from: 'control.t', to: 'registry.b', step: 12, calloutAt: [k[2], rowA + 158] },
      { from: 'registry.b+16', to: 'control.t+16', step: 13, calloutAt: [k[2] + 16, rowA + 118] },
      { from: 'petest.r', to: 'peprod.l', step: 14 },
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
        text: 'Approve: the engineer submits variants with their reports, and a second reviewer approves in the platform.',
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
      { n: 9, text: 'Custom rule: the business owner states a rule in one sentence and picks its tools.' },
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
        text: "Replay: the candidate set runs against the tenant's recorded sessions in the registry, or the pack's fixture sessions while it has none, and shows what would change.",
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
      'How company context is built and used. Documents and the system of record are connected to the ' +
      "tenant's test Agent Context in AWS Context. A domain expert reviews what the models propose. The " +
      'approved ontology version is uploaded to test, evaluated, and only then promoted to prod. Agents query ' +
      'the graph over MCP under a persona role, as does a person in the context explorer, and traces of runs ' +
      'come back as proposals.',
    size: [1440, 960],
    key: { x: 336, y: 872 },
    groups: [
      group('company', 'corporate', 'Company systems', 8, 336 + dy, 288, 296, 'Sandbox stack'),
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
        rowS,
        'document source of the company',
      ),
      aws('tms', 'aurora', 'Amazon Aurora', 'sandbox-tms data', 152, rowS + 136, 'Sandbox', ['Database']),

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
      { from: 'docs.r', to: 'bucket.l', step: 1 },
      { from: 'tms.r', to: 'ctxtest.b', steps: [1] },
      { from: 'bucket.r', to: 'ctxtest.l', step: 2 },
      { from: 'ctxtest.t-12', to: 'control.b-12', step: 3, calloutAt: [m[1] - 12, 408] },
      { from: 'expert.r', to: 'web.l', step: 4 },
      { from: 'web.r', to: 'control.l', steps: [4] },
      { from: 'control.r', to: 'registry.l', step: 5 },
      { from: 'control.b+12', to: 'ctxtest.t+12', step: 6, calloutAt: [m[1] + 12, 368] },
      { from: 'ctxtest.r', to: 'ctxprod.l', step: 7 },
      { from: 'host.t', to: 'persona.b', step: 8 },
      {
        from: 'control.t',
        to: 'persona.t',
        via: [
          [m[1], rowC - 24],
          [m[3], rowC - 24],
        ],
        steps: [8],
      },
      {
        from: 'persona.l',
        to: 'ctxprod.r',
        steps: [8],
        label: { text: 'MCP, SigV4', x: 1076, y: rowS + 14 },
      },
      { from: 'executor.r+12', to: 'host.l+12', steps: [8] },
      { from: 'executor.r-12', to: 'ctxprod.b', via: [[m[2], rowH + 12]], step: 9 },
    ],
    steps: [
      {
        n: 1,
        text: "Connect: documents go to the tenant's prefix in the pool's data bucket, and the system of record is connected as a structured source, to the test graph first.",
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
        text: 'Query: the agent host assumes the persona role named in the signed run context and queries the graph over MCP; the control plane assumes a persona role when a person asks in the context explorer. Neither can write to the graph.',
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
  const h = [520, 680, 840, 1000, 1160];
  const nw = 312;
  const b1 = 560;
  const b2 = 680;
  const rowA = 832;
  const xc = 1344;
  return {
    id: 'security',
    title: 'Security and multi-tenancy',
    subtitle: "Who each hop acts as, and what keeps one tenant out of another's slice.",
    desc:
      'Identity and isolation. Users sign in with Amazon Cognito and the registry enforces row-level security. ' +
      'The load balancer and the registry sit in isolated subnets; the only way in is CloudFront. In the pool ' +
      'account, platform code works under a tenant-scoped session, calls the gateway with a lane token, and ' +
      'only AgentCore Identity holds credentials for company systems. Signing keys are in AWS KMS, secrets in ' +
      'AWS Secrets Manager in the stack that owns them, and the audit record in an S3 bucket with Object Lock.',
    size: [1440, 960],
    groups: [
      group('cloud', 'cloud', 'AWS Cloud', 184, 8, 1056, 944),
      group('region', 'region', 'Region', 192, 48, 1040, 896, 'us-east-1'),
      group('cell', 'account', 'Cell account', 200, 88, 1024, 376, 'control plane'),
      group('vpc', 'vpc', 'VPC', 440, 120, 472, 336, 'no NAT gateway'),
      group('public', 'public', 'Public subnet', 448, 160, 456, 136),
      group('isolated', 'private', 'Isolated subnet', 448, 304, 456, 144),
      group('pool', 'account', 'Pool account', 200, 480, 1024, 456),
      group('northwind', 'generic', 'Tenant slice', 216, 520, 200, 264, 'northwind'),
      group('hanse', 'generic', 'Tenant slice', 432, 520, 648, 264, 'hanse'),
      group('company', 'corporate', 'Company systems', 1248, 496, 184, 440, 'Sandbox stack', {
        subBelow: true,
      }),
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
      { from: 'identity.r', to: 'idp.l', step: 9 },
      {
        from: 'identity.r+12',
        to: 'clientsecrets.l',
        via: [
          [1208, b2 + 36],
          [1208, rowA + 24],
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
        text: 'Each secret is in Secrets Manager in the stack that owns it: registry credentials in the cell, lane client secrets in the tenant stack, identity-provider client secrets in the sandbox.',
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
  stages: 'dev/demo',
  region: 'us-east-1',
  accounts: 'demo: cell, pool and sandbox accounts; dev: one account plays all three roles',
};
