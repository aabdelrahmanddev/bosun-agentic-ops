// The five architecture views, as data.
//
// This file is a model of the infrastructure code, not a drawing: every node carries the stack and the
// construct it stands for (`resource`), so the model can be reconciled with `infra/` and must be changed
// whenever the infrastructure changes. Positions are icon centre x and icon top y on an 8 px grid.
//
// Connector ends are `id.side` with side l, r, t or b; `id.r-8` shifts the end 8 px along that side and
// `group.t@600` puts it at x = 600 on a group border. `step` draws the numbered callout; `steps` only
// attaches a connector to a step for highlighting.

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
  budgets: `${S}AWS-Budgets_48`,
  lambda: `${S}AWS-Lambda_48`,
  dynamodb: `${S}Amazon-DynamoDB_48`,
  agentcore: `${S}Amazon-Bedrock-AgentCore_48`,
  stepfunctions: `${S}AWS-Step-Functions_48`,
  iam: `${S}AWS-Identity-and-Access-Management_48`,
  apigateway: `${S}Amazon-API-Gateway_48`,
  ses: `${S}Amazon-Simple-Email-Service_48`,
  // AWS Context and AWS Greenlight have no icon in the 31 July 2026 release: the official category icon
  // with a text label stands in for both (see icons/NOTICE.md).
  ai: 'category/Arch-Category_Artificial-Intelligence_48',
  user: `${G}User_48_Light`,
  users: `${G}Users_48_Light`,
  client: `${G}Client_48_Light`,
  chat: `${G}Chat_48_Light`,
  document: `${G}Document_48_Light`,
  documents: `${G}Documents_48_Light`,
  database: `${G}Database_48_Light`,
  sdk: `${G}SDK_48_Light`,
};

/** Stacks of the CDK app. `<stage>` is dev or demo, `<tenant>` is hanse, northwind or studio. */
export const STACKS = {
  Guardrails: 'Bosun-<stage>-Guardrails',
  Cell: 'Bosun-<stage>-Cell',
  Web: 'Bosun-<stage>-Web',
  Pool: 'Bosun-<stage>-Pool',
  Tenant: 'Bosun-<stage>-Tenant-<tenant>',
  Sandbox: 'Bosun-<stage>-Sandbox',
};

/** A node that is a deployed resource: stack key and construct name. */
function aws(id, icon, title, sub, x, y, stack, construct) {
  return { id, icon: ICON[icon], title, sub, x, y, resource: { stack: STACKS[stack], construct } };
}

/** A node that is not deployed by this repository: a person, a workstation tool, a third-party service. */
function ext(id, icon, title, sub, x, y, what) {
  return { id, icon: ICON[icon], title, sub, x, y, resource: { stack: null, external: what } };
}

function group(id, kind, label, x, y, w, h, sub, options = {}) {
  return { id, kind, label, sub, x, y, w, h, ...options };
}

// ---------------------------------------------------------------------------------------------------------
// 1. Overview
// ---------------------------------------------------------------------------------------------------------

function overview() {
  const c = [288, 440, 592, 744, 896, 1048];
  const row1 = 144;
  const row2 = 320;
  const rowB = 568;
  const rowA = 760;
  return {
    id: 'overview',
    title: 'Overview',
    subtitle: 'Agents propose; deterministic controls outside the agent decide and execute.',
    desc:
      'The whole platform. Tenant users reach the control plane in the cell account. Runs execute in a pool ' +
      'account that holds one slice per tenant and environment next to a shared stack. Every tool call leaves ' +
      'through Amazon Bedrock AgentCore Gateway, where Policy in AgentCore and the interceptors decide.',
    size: [1440, 960],
    groups: [
      group('cloud', 'cloud', 'AWS Cloud', 184, 8, 984, 920),
      group('region', 'region', 'Region', 192, 48, 968, 872, 'us-east-1'),
      group(
        'cell',
        'account',
        'Cell account',
        200,
        88,
        952,
        336,
        'control plane: stacks Cell, Web, Guardrails',
      ),
      group('pool', 'account', 'Pool account', 200, 456, 952, 456, 'data plane: stack Pool'),
      group('slice', 'generic', 'Tenant slice', 368, 512, 768, 160, 'one per tenant and environment', {
        subBelow: true,
      }),
      group('workstation', 'server', 'Workstation', 8, 272, 160, 280),
      group('company', 'corporate', 'Company systems', 1184, 424, 248, 288, 'Sandbox'),
      group('saas', 'generic', 'External SaaS', 1184, 728, 248, 152, undefined, { align: 'right' }),
    ],
    nodes: [
      ext('users', 'users', 'Tenant users', 'owner, approver, expert', 88, row1, 'people of the tenant'),
      ext(
        'greenlight',
        'ai',
        'AWS Greenlight',
        'plugin (preview)',
        88,
        row2,
        'coding-agent plugin, not deployed',
      ),
      ext('engineer', 'user', 'Pack engineer', 'ours', 88, 448, 'person on our side'),

      aws('web', 'cloudfront', 'Amazon CloudFront', 'web (S3 origin)', c[0], row1, 'Web', 'web'),
      aws('cognito', 'cognito', 'Amazon Cognito', 'users', c[1], row1, 'Cell', 'users'),
      aws('registry', 'aurora', 'Amazon Aurora', 'registry (RLS)', c[2], row1, 'Cell', 'registry'),
      aws('drafting', 'bedrock', 'Amazon Bedrock', 'drafting', c[3], row1, 'Cell', 'drafting model access'),
      aws('keys', 'kms', 'AWS KMS', 'signing keys', c[4], row1, 'Cell', 'run-context, approval-token'),
      aws('audit', 's3', 'Amazon S3', 'audit (Object Lock)', c[5], row1, 'Cell', 'audit'),
      aws(
        'alb',
        'elb',
        'Application\nLoad Balancer',
        undefined,
        c[0],
        row2,
        'Cell',
        'control-plane load balancer',
      ),
      aws('control', 'ecs', 'Amazon ECS', 'control-plane (Fargate)', c[2], row2, 'Cell', 'control-plane'),
      aws('projector', 'sqs', 'Amazon SQS', 'projector (+ DLQ)', c[3], row2, 'Cell', 'projector'),
      aws('events', 'eventbridge', 'Amazon EventBridge', 'run-events', c[4], row2, 'Cell', 'run-events'),
      aws(
        'cellwatch',
        'cloudwatch',
        'Amazon CloudWatch',
        'logs, alarms',
        c[5],
        row2,
        'Cell',
        'log groups and alarms',
      ),

      aws(
        'observability',
        'cloudwatch',
        'Amazon CloudWatch',
        'Observability',
        c[0],
        rowB,
        'Pool',
        'AgentCore Observability',
      ),
      aws(
        'context',
        'ai',
        'AWS Context',
        'Agent Contexts',
        c[1],
        rowB,
        'Tenant',
        'Agent Contexts test and prod',
      ),
      aws(
        'sfn',
        'stepfunctions',
        'AWS Step Functions',
        'one per workflow',
        c[2],
        rowB,
        'Tenant',
        'workflow state machines',
      ),
      aws(
        'gateway',
        'agentcore',
        'AgentCore Gateway',
        'MCP + Policy',
        c[4],
        rowB,
        'Tenant',
        'gateway and policy engine',
      ),
      aws(
        'identity',
        'agentcore',
        'AgentCore Identity',
        'credentials',
        c[5],
        rowB,
        'Tenant',
        'credential providers',
      ),

      aws(
        'models',
        'bedrock',
        'Amazon Bedrock',
        'Claude + Guardrails',
        c[0],
        rowA,
        'Pool',
        'inference profiles, guardrail',
      ),
      aws('host', 'agentcore', 'AgentCore Runtime', 'agent-host (Strands)', c[1], rowA, 'Pool', 'agent-host'),
      aws('executor', 'lambda', 'AWS Lambda', 'executor', c[2], rowA, 'Pool', 'executor'),
      aws(
        'interceptors',
        'lambda',
        'AWS Lambda',
        'interceptors',
        c[4],
        rowA,
        'Pool',
        'interceptor-request, interceptor-response',
      ),
      aws('ledger', 'dynamodb', 'Amazon DynamoDB', 'ledger', c[5], rowA, 'Pool', 'ledger'),

      aws('tms', 'apigateway', 'Amazon API Gateway', 'sandbox-tms', 1320, 472, 'Sandbox', 'sandbox-tms API'),
      aws('mail', 'ses', 'Amazon SES', 'mail (sandbox mode)', 1320, 608, 'Sandbox', 'mail identity'),
      ext('slack', 'chat', 'Slack', 'developer workspace', 1320, 776, 'third-party SaaS'),
    ],
    edges: [
      { from: 'users.r', to: 'web.l', step: 1 },
      { from: 'web.r', to: 'cognito.l', steps: [1] },
      { from: 'web.b', to: 'alb.t', step: 2 },
      { from: 'alb.r', to: 'control.l', steps: [2] },
      { from: 'control.t', to: 'registry.b', steps: [2] },
      { from: 'control.t+16', to: 'drafting.b', step: 3, calloutOn: [1] },
      { from: 'control.b', to: 'sfn.t', step: 4, calloutAt: [592, 472] },
      { from: 'sfn.b', to: 'executor.t', step: 5 },
      { from: 'executor.l', to: 'host.r', step: 6 },
      { from: 'host.l', to: 'models.r', step: 7 },
      { from: 'host.t', to: 'context.b', step: 8 },
      {
        from: 'host.b',
        to: 'gateway.l+8',
        via: [
          [440, 876],
          [704, 876],
          [704, 600],
        ],
        step: 9,
        calloutOn: [1],
      },
      {
        from: 'executor.r',
        to: 'gateway.l-8',
        via: [
          [688, 784],
          [688, 584],
        ],
        steps: [9],
      },
      { from: 'gateway.b', to: 'interceptors.t', step: 10 },
      { from: 'interceptors.r', to: 'ledger.l', steps: [10] },
      { from: 'gateway.r', to: 'identity.l', steps: [11] },
      { from: 'gateway.t', to: 'tms.l', via: [[896, 496]], step: 11, calloutAt: [1056, 496] },
      {
        from: 'gateway.t',
        to: 'mail.l',
        via: [
          [896, 496],
          [1216, 496],
          [1216, 632],
        ],
        steps: [11],
      },
      {
        from: 'gateway.t',
        to: 'slack.l',
        via: [
          [896, 496],
          [1216, 496],
          [1216, 800],
        ],
        steps: [11],
      },
      { from: 'sfn.t+16', to: 'events.b-16', mid: 440, step: 12, calloutOn: [1] },
      { from: 'events.l', to: 'projector.r', steps: [12] },
      { from: 'projector.l', to: 'control.r', steps: [12] },
      { from: 'engineer.t', to: 'greenlight.b', steps: [13] },
      { from: 'greenlight.r', to: 'alb.l', step: 13 },
    ],
    steps: [
      { n: 1, text: 'Tenant users sign in with Amazon Cognito and load the web app from Amazon CloudFront.' },
      {
        n: 2,
        text: 'The web app calls the control-plane service on Fargate, which keeps specs, releases, policies and the run index in the registry.',
      },
      { n: 3, text: 'The control plane drafts workflows and rules with a Claude model on Amazon Bedrock.' },
      {
        n: 4,
        text: 'The deployer applies a signed release to the tenant slice, and a trigger starts one Step Functions execution per run.',
      },
      {
        n: 5,
        text: 'Step Functions hands each step to the executor function and keeps the state of the run.',
      },
      { n: 6, text: 'An agentic step runs as one session of the Strands agent host on AgentCore Runtime.' },
      {
        n: 7,
        text: "The agent reasons with Claude Sonnet 5.5; extraction uses Claude Haiku 5.5. Each is the other's fallback.",
      },
      { n: 8, text: "The agent reads the company's context graph in AWS Context under a persona role." },
      {
        n: 9,
        text: 'Every tool call, from an agent or a step, goes to AgentCore Gateway, where Policy in AgentCore decides. No component holds a credential for a company system.',
      },
      {
        n: 10,
        text: 'The interceptors check the run context, approval token and limits, and record the call in the ledger under a platform-derived idempotency key.',
      },
      {
        n: 11,
        text: 'The gateway takes the outbound credential from AgentCore Identity and calls the target: the transport system, mail or Slack.',
      },
      {
        n: 12,
        text: 'Run events return through EventBridge and the projector queue; traces go to AgentCore Observability and the audit record to S3 with Object Lock.',
      },
      {
        n: 13,
        text: 'Our pack engineer verifies policy variants with AWS Greenlight on a workstation and submits them to the control plane.',
      },
    ],
  };
}

// ---------------------------------------------------------------------------------------------------------
// 2. Workflow run
// ---------------------------------------------------------------------------------------------------------

function workflowRun() {
  const c = [304, 456, 608, 760, 912, 1064];
  const r0 = 136;
  const r1 = 424;
  const r2 = 600;
  const r3 = 768;
  return {
    id: 'run',
    title: 'Workflow run',
    subtitle: 'One live run: from the trigger to the tool call, the approval and the resume.',
    desc:
      'The path of one run. A signed webhook starts a Step Functions execution. Steps run in the executor ' +
      'and the agent host. Every tool call passes the gateway, the policy engine and the interceptors with ' +
      'their ledger before it reaches the system of record. A blocked call waits for a human approval, and a ' +
      'lost response is resumed from the ledger without repeating the write.',
    size: [1440, 960],
    groups: [
      group('cloud', 'cloud', 'AWS Cloud', 184, 8, 992, 896),
      group('region', 'region', 'Region', 192, 48, 976, 848, 'us-east-1'),
      group('cell', 'account', 'Cell account', 200, 88, 960, 160, 'control plane'),
      group('pool', 'account', 'Pool account', 200, 296, 960, 592),
      group('slice', 'generic', 'Tenant slice', 376, 360, 768, 168, 'hanse, test', { align: 'right' }),
      group('company', 'corporate', 'Company systems', 1192, 272, 240, 448, 'Sandbox'),
    ],
    nodes: [
      ext('carrier', 'client', 'Carrier system', 'signed webhook', 88, r0, 'client outside the platform'),
      ext('approver', 'user', 'Approver', 'Carla, operations lead', 88, 248, 'person of the tenant'),

      aws(
        'alb',
        'elb',
        'Application\nLoad Balancer',
        undefined,
        c[0],
        r0,
        'Cell',
        'control-plane load balancer',
      ),
      aws('control', 'ecs', 'Amazon ECS', 'control-plane', c[1], r0, 'Cell', 'control-plane'),
      aws('projector', 'sqs', 'Amazon SQS', 'projector', c[2], r0, 'Cell', 'projector'),
      aws('events', 'eventbridge', 'Amazon EventBridge', 'run-events', c[3], r0, 'Cell', 'run-events'),
      aws('registry', 'aurora', 'Amazon Aurora', 'registry (run index)', c[4], r0, 'Cell', 'registry'),
      aws('keys', 'kms', 'AWS KMS', 'signing keys', c[5], r0, 'Cell', 'run-context, approval-token'),

      aws(
        'sfn',
        'stepfunctions',
        'AWS Step Functions',
        'state machine',
        c[1],
        r1,
        'Tenant',
        'workflow state machine',
      ),
      aws('gateway', 'agentcore', 'AgentCore Gateway', 'MCP endpoint', c[3], r1, 'Tenant', 'gateway'),
      aws(
        'policy',
        'agentcore',
        'Policy in AgentCore',
        'engine, ENFORCE',
        c[4],
        r1,
        'Tenant',
        'policy engine',
      ),
      aws(
        'identity',
        'agentcore',
        'AgentCore Identity',
        'credentials',
        c[5],
        r1,
        'Tenant',
        'credential providers',
      ),

      aws('executor', 'lambda', 'AWS Lambda', 'executor', c[1], r2, 'Pool', 'executor'),
      aws('request', 'lambda', 'AWS Lambda', 'interceptor-request', c[3], r2, 'Pool', 'interceptor-request'),
      aws('ledger', 'dynamodb', 'Amazon DynamoDB', 'ledger', c[4], r2, 'Pool', 'ledger'),
      aws(
        'response',
        'lambda',
        'AWS Lambda',
        'interceptor-response',
        c[5],
        r2,
        'Pool',
        'interceptor-response',
      ),

      aws(
        'models',
        'bedrock',
        'Amazon Bedrock',
        'Claude Haiku, Sonnet',
        c[0],
        r3,
        'Pool',
        'inference profiles, guardrail',
      ),
      aws('host', 'agentcore', 'AgentCore Runtime', 'agent-host', c[1], r3, 'Pool', 'agent-host'),

      aws('tms', 'apigateway', 'Amazon API Gateway', 'HTTP API', 1312, 320, 'Sandbox', 'sandbox-tms API'),
      aws('tmsfn', 'lambda', 'AWS Lambda', 'sandbox-tms', 1312, 464, 'Sandbox', 'sandbox-tms'),
      aws('tmsdb', 'aurora', 'Amazon Aurora', 'system of record', 1312, 608, 'Sandbox', 'sandbox database'),
    ],
    edges: [
      { from: 'carrier.r', to: 'alb.l', step: 1 },
      { from: 'alb.r', to: 'control.l', steps: [1, 12] },
      { from: 'control.b', to: 'sfn.t', steps: [2, 12], step: 2, calloutAt: [456, 328] },
      { from: 'sfn.b-12', to: 'executor.t-12', step: 3, calloutOn: [0, 0.3] },
      { from: 'sfn.b+12', to: 'executor.t+12', step: 13, dashed: true, calloutOn: [0, 0.72] },
      { from: 'executor.b', to: 'host.t', step: 4 },
      { from: 'host.l', to: 'models.r', step: 5 },
      { from: 'executor.l+12', to: 'models.t', steps: [5] },
      {
        from: 'host.r',
        to: 'gateway.l+8',
        via: [
          [616, 792],
          [616, 456],
        ],
        step: 6,
        calloutOn: [1, 0.3],
      },
      {
        from: 'executor.r-8',
        to: 'gateway.l-8',
        via: [
          [600, 616],
          [600, 440],
        ],
        steps: [6],
      },
      { from: 'gateway.r', to: 'policy.l', both: true, step: 7 },
      { from: 'gateway.b', to: 'request.t', step: 8 },
      { from: 'request.r', to: 'ledger.l', steps: [8] },
      { from: 'gateway.t', to: 'tms.l', via: [[760, 344]], step: 9, calloutAt: [1000, 344] },
      {
        from: 'gateway.t+16',
        to: 'identity.t',
        via: [
          [776, 400],
          [1064, 400],
        ],
        steps: [9],
      },
      { from: 'tms.b', to: 'tmsfn.t', steps: [9] },
      { from: 'tmsfn.b', to: 'tmsdb.t', steps: [9] },
      { from: 'gateway.b+16', to: 'response.t', mid: 564, step: 10, calloutOn: [1, 0.6] },
      { from: 'response.l', to: 'ledger.r', steps: [10] },
      {
        from: 'executor.l-12',
        to: 'control.b-20',
        via: [
          [352, 612],
          [352, 272],
          [436, 272],
        ],
        step: 11,
        calloutOn: [1, 0.55],
      },
      {
        from: 'approver.r',
        to: 'alb.b',
        step: 12,
        calloutAt: [156, 272],
        label: { text: 'web inbox', x: 252, y: 264 },
      },
      { from: 'sfn.t+20', to: 'events.b', mid: 272, step: 14, calloutOn: [1] },
      { from: 'events.l', to: 'projector.r', steps: [14] },
      { from: 'projector.l', to: 'control.r', steps: [14] },
    ],
    steps: [
      {
        n: 1,
        text: 'The carrier system posts a signed manifest. The control plane verifies it, checks rate and budget and records the run.',
      },
      { n: 2, text: 'The control plane starts one Step Functions execution, named after the run id.' },
      {
        n: 3,
        text: 'Step Functions calls the executor with the run and step id only, and checkpoints after every step.',
      },
      {
        n: 4,
        text: 'For an agentic step the executor opens a session of the agent host with the signed run context.',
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
        text: 'Allowed: the gateway adds the credential from AgentCore Identity and calls the tool in the system of record.',
      },
      { n: 10, text: 'The response interceptor commits the ledger entry and writes the decision record.' },
      {
        n: 11,
        text: 'Blocked: the run waits on a task token while the executor asks the control plane for an approval of this exact action.',
      },
      {
        n: 12,
        text: 'Carla approves in the web inbox. The control plane signs a token bound to the action hash and resumes the run in the approved lane.',
      },
      {
        n: 13,
        text: 'Lost response: the retry finds the key reserved and replays with the same idempotency key or reconciles by a read. The write is never repeated blind.',
      },
      { n: 14, text: 'Run events reach the run projector through EventBridge and the projector queue.' },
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
      "gateway; decisions are monitored and feed the next round. A tenant's own rule is drafted from a " +
      "sentence, validated, checked against the pack's ceiling, replayed, soaked in log-only mode and enforced.",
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
        rowB + 152,
        'exported ontology version',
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

      aws('drafting', 'bedrock', 'Amazon Bedrock', 'drafting', k[1], rowA, 'Cell', 'drafting model access'),
      aws('registry', 'aurora', 'Amazon Aurora', 'policy registry', k[2], rowA, 'Cell', 'registry'),
      aws('control', 'ecs', 'Amazon ECS', 'control-plane', k[2], rowB, 'Cell', 'control-plane'),

      aws(
        'calls',
        'cloudwatch',
        'Amazon CloudWatch',
        'recorded calls',
        k[0],
        rowP,
        'Pool',
        'gateway and policy log groups',
      ),
      aws('gwtest', 'agentcore', 'AgentCore Gateway', 'test', k[1], rowP, 'Tenant', 'gateway (test)'),
      aws(
        'petest',
        'agentcore',
        'Policy engine',
        'test: ENFORCE',
        k[2],
        rowP,
        'Tenant',
        'policy engine (test)',
      ),
      aws(
        'peprod',
        'agentcore',
        'Policy engine',
        'prod: soak first',
        k[3],
        rowP,
        'Tenant',
        'policy engine (prod)',
      ),
      aws('gwprod', 'agentcore', 'AgentCore Gateway', 'prod', k[4], rowP, 'Tenant', 'gateway (prod)'),
    ],
    edges: [
      { from: 'procedures.r', to: 'agent.l', step: 1 },
      { from: 'ontology.r', to: 'agent.l+12', mid: 200, steps: [1] },
      { from: 'engineer.b', to: 'agent.t', step: 2 },
      { from: 'agent.b', to: 'greenlight.t', step: 3 },
      { from: 'calls.l', to: 'greenlight.r', step: 4, calloutAt: [488, rowP + 24] },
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
      { from: 'control.t', to: 'registry.b', step: 12 },
      {
        from: 'calls.t+16',
        to: 'control.b-20',
        via: [
          [k[0] + 16, rowB + 128],
          [k[2] - 20, rowB + 128],
        ],
        step: 13,
        calloutOn: [1],
      },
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
        text: 'Replay: Greenlight simulates the drafts against recorded gateway calls; every new denial is explained.',
      },
      {
        n: 5,
        text: 'Approve: the engineer submits variants with their reports, and a second reviewer approves in the platform.',
      },
      {
        n: 6,
        text: "Enforce: the deployer applies the tenant's selected variants to the policy engine at its gateway.",
      },
      { n: 7, text: 'Monitor: allow, deny and log-only decisions and the recorded calls go to CloudWatch.' },
      { n: 8, text: 'Refine: new recorded calls and decision metadata start the next draft.' },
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
        text: 'Bounded ceiling check: over generated inputs the candidate may allow nothing the pack\'s ceiling set denies. The label is "analysed", not "proven".',
      },
      {
        n: 13,
        text: "Replay: the candidate set runs against the tenant's recorded calls and shows what would change.",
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
      'the graph over MCP under a persona role, and traces of runs come back as proposals.',
    size: [1440, 960],
    groups: [
      group('company', 'corporate', 'Company systems', 8, 336 + dy, 288, 296, 'Sandbox'),
      group('cloud', 'cloud', 'AWS Cloud', 336, 8 + dy, 984, 712),
      group('region', 'region', 'Region', 344, 48 + dy, 968, 664, 'us-east-1'),
      group('cell', 'account', 'Cell account', 352, 88 + dy, 952, 168, 'control plane'),
      group('pool', 'account', 'Pool account', 352, 288 + dy, 952, 416),
      group(
        'slice',
        'generic',
        'Tenant slice: hanse',
        400,
        336 + dy,
        888,
        168,
        'two graphs per tenant: test, prod',
        {
          subBelow: true,
        },
      ),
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
      aws(
        'tms',
        'aurora',
        'Amazon Aurora',
        'sandbox-tms data',
        152,
        rowS + 136,
        'Sandbox',
        'sandbox database',
      ),

      aws('web', 'cloudfront', 'Amazon CloudFront', 'web: review queue', m[0], rowC, 'Web', 'web'),
      aws('control', 'ecs', 'Amazon ECS', 'control-plane', m[1], rowC, 'Cell', 'control-plane'),
      aws('registry', 'aurora', 'Amazon Aurora', 'ontology versions', m[2], rowC, 'Cell', 'registry'),

      aws('bucket', 's3', 'Amazon S3', 'documents prefix', m[0], rowS, 'Tenant', 'documents prefix'),
      aws('ctxtest', 'ai', 'AWS Context', 'Agent Context (test)', m[1], rowS, 'Tenant', 'Agent Context test'),
      aws('ctxprod', 'ai', 'AWS Context', 'Agent Context (prod)', m[2], rowS, 'Tenant', 'Agent Context prod'),
      aws('persona', 'iam', 'AWS IAM', 'persona role', m[3], rowS, 'Tenant', 'persona roles'),

      aws('executor', 'lambda', 'AWS Lambda', 'executor', m[2], rowH, 'Pool', 'executor'),
      aws('host', 'agentcore', 'AgentCore Runtime', 'agent-host', m[3], rowH, 'Pool', 'agent-host'),
    ],
    edges: [
      { from: 'docs.r', to: 'bucket.l', step: 1 },
      { from: 'tms.r', to: 'ctxtest.b', steps: [1] },
      { from: 'bucket.r', to: 'ctxtest.l', step: 2 },
      { from: 'ctxtest.t-12', to: 'control.b-12', step: 3, calloutOn: [0, 0.3] },
      { from: 'expert.r', to: 'web.l', step: 4 },
      { from: 'web.r', to: 'control.l', steps: [4] },
      { from: 'control.r', to: 'registry.l', step: 5 },
      { from: 'control.b+12', to: 'ctxtest.t+12', step: 6, calloutOn: [0, 0.3] },
      { from: 'ctxtest.r', to: 'ctxprod.l', step: 7 },
      { from: 'host.t', to: 'persona.b', step: 8 },
      {
        from: 'persona.l',
        to: 'ctxprod.r',
        steps: [8],
        label: { text: 'MCP, SigV4', x: 1076, y: rowS + 14 },
      },
      { from: 'executor.r', to: 'host.l', steps: [8] },
      { from: 'executor.t', to: 'ctxprod.b', step: 9 },
    ],
    steps: [
      {
        n: 1,
        text: "Connect: documents go to the tenant's S3 prefix and the system of record is connected as a structured source, to the test graph first.",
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
        text: 'Query: the agent host assumes the persona role named in the signed run context and queries the graph over MCP. Agents cannot write to it.',
      },
      {
        n: 9,
        text: 'Feedback: after a run the executor sends its trace; AWS Context proposes learnings, which return to the review queue.',
      },
    ],
  };
}

// ---------------------------------------------------------------------------------------------------------
// 5. Security and multi-tenancy
// ---------------------------------------------------------------------------------------------------------

function security() {
  const s = [368, 520, 672, 824, 984, 1128];
  const row1 = 208;
  const row2 = 376;
  const rowB = 592;
  const rowA = 768;
  return {
    id: 'security',
    title: 'Security and multi-tenancy',
    subtitle: "Who each hop acts as, and what keeps one tenant out of another's slice.",
    desc:
      'Identity and isolation. Users sign in with Amazon Cognito and the registry enforces row-level security. ' +
      'In the pool account, platform code works under a tenant-scoped session, calls the gateway with a lane ' +
      'token, and only AgentCore Identity holds credentials for company systems. Signing keys are in AWS KMS, ' +
      'secrets in AWS Secrets Manager, and the audit log is in an S3 bucket with Object Lock.',
    size: [1440, 960],
    groups: [
      group('cloud', 'cloud', 'AWS Cloud', 184, 8, 1056, 912),
      group('region', 'region', 'Region', 192, 48, 1040, 864, 'us-east-1'),
      group('cell', 'account', 'Cell account', 200, 88, 1024, 392, 'control plane'),
      group('vpc', 'vpc', 'VPC', 432, 128, 480, 192),
      group('public', 'public', 'Public subnet', 440, 168, 160, 144),
      group('private', 'private', 'Private subnet', 608, 168, 296, 144),
      group('pool', 'account', 'Pool account', 200, 512, 1024, 392),
      group('hanse', 'generic', 'Tenant slice: hanse', 440, 552, 456, 144),
      group('northwind', 'generic', 'Tenant slice: northwind', 904, 552, 304, 144),
      group('company', 'corporate', 'Company systems', 1256, 328, 176, 384),
    ],
    nodes: [
      ext('user', 'user', 'Tenant user', 'Carla', 88, row1, 'person of the tenant'),

      aws('userpool', 'cognito', 'Amazon Cognito', 'users (MFA)', s[0], row1, 'Cell', 'users'),
      aws(
        'alb',
        'elb',
        'Application\nLoad Balancer',
        undefined,
        s[1],
        row1,
        'Cell',
        'control-plane load balancer',
      ),
      aws('control', 'ecs', 'Amazon ECS', 'control-plane', s[2], row1, 'Cell', 'control-plane'),
      aws('registry', 'aurora', 'Amazon Aurora', 'registry (RLS)', s[3], row1, 'Cell', 'registry'),
      aws('audit', 's3', 'Amazon S3', 'audit (Object Lock)', s[0], row2, 'Cell', 'audit'),
      aws(
        'keys',
        'kms',
        'AWS KMS',
        'run-context, approval-token',
        s[2],
        row2,
        'Cell',
        'run-context, approval-token',
      ),
      aws('secrets', 'secrets', 'AWS Secrets Manager', 'platform secrets', s[4], row2, 'Cell', 'secrets'),

      aws(
        'lanes',
        'cognito',
        'Amazon Cognito',
        'lane clients',
        s[1],
        rowB,
        'Tenant',
        'lane OAuth clients agent, step, approved',
      ),
      aws(
        'gateway',
        'agentcore',
        'AgentCore Gateway',
        'MCP + Policy',
        s[2],
        rowB,
        'Tenant',
        'gateway and policy engine',
      ),
      aws(
        'identity',
        'agentcore',
        'AgentCore Identity',
        'outbound OAuth',
        s[3],
        rowB,
        'Tenant',
        'credential providers',
      ),
      aws(
        'nwgateway',
        'agentcore',
        'AgentCore Gateway',
        'own policy engine',
        s[4],
        rowB,
        'Tenant',
        'gateway and policy engine (northwind)',
      ),
      aws('nwcontext', 'ai', 'AWS Context', 'own graphs', s[5], rowB, 'Tenant', 'Agent Contexts (northwind)'),

      aws('session', 'iam', 'AWS IAM', 'tenant-scoped session', s[0], rowA, 'Pool', 'tenant data role'),
      aws('executor', 'lambda', 'AWS Lambda', 'executor', s[1], rowA, 'Pool', 'executor'),
      aws(
        'interceptor',
        'lambda',
        'AWS Lambda',
        'interceptors',
        s[2],
        rowA,
        'Pool',
        'interceptor-request, interceptor-response',
      ),
      aws('ledger', 'dynamodb', 'Amazon DynamoDB', 'ledger', s[3], rowA, 'Pool', 'ledger'),

      aws('tms', 'apigateway', 'Amazon API Gateway', 'sandbox-tms', 1344, 376, 'Sandbox', 'sandbox-tms API'),
      aws('idp', 'cognito', 'Amazon Cognito', 'sandbox-idp', 1344, 592, 'Sandbox', 'sandbox-idp'),
    ],
    edges: [
      { from: 'user.r', to: 'userpool.l', step: 1 },
      {
        from: 'user.b',
        to: 'alb.b',
        via: [
          [88, 344],
          [520, 344],
        ],
        step: 2,
        calloutOn: [1, 0.4],
      },
      { from: 'alb.r', to: 'control.l', steps: [2] },
      { from: 'control.r', to: 'registry.l', steps: [2] },
      { from: 'control.b', to: 'keys.t', step: 3, calloutOn: [0, 0.62] },
      { from: 'control.b+16', to: 'secrets.t', mid: 344, step: 4, calloutOn: [1] },
      { from: 'executor.l', to: 'session.r', step: 5 },
      { from: 'executor.t', to: 'lanes.b', step: 6 },
      {
        from: 'executor.t+16',
        to: 'gateway.b-12',
        via: [
          [536, 728],
          [660, 728],
        ],
        step: 7,
        calloutOn: [1],
      },
      { from: 'gateway.b+12', to: 'interceptor.t+12', step: 8 },
      { from: 'interceptor.r', to: 'ledger.l', steps: [8] },
      { from: 'gateway.r', to: 'identity.l', steps: [9] },
      {
        from: 'identity.t',
        to: 'idp.l',
        via: [
          [824, 528],
          [1276, 528],
          [1276, 616],
        ],
        step: 9,
        calloutOn: [1],
      },
      {
        from: 'gateway.t',
        to: 'tms.b',
        via: [
          [672, 496],
          [1344, 496],
        ],
        steps: [9],
      },
      { from: 'session.t', to: 'audit.b', step: 10 },
      {
        from: 'executor.b',
        to: 'northwind.b@1056',
        via: [
          [520, 884],
          [1056, 884],
        ],
        step: 11,
        dashed: true,
        calloutOn: [1],
        label: { text: 'denied by IAM', x: 1068, y: 800, anchor: 'start' },
      },
    ],
    steps: [
      { n: 1, text: 'Sign-in: a user signs in at the Amazon Cognito user pool, with MFA.' },
      {
        n: 2,
        text: 'Every request carries the token. The control plane reloads the membership, and row-level security in the registry scopes each query to the tenant.',
      },
      {
        n: 3,
        text: 'Signing keys: the control plane signs run contexts and approval tokens with asymmetric AWS KMS keys; the interceptors verify with the public keys.',
      },
      {
        n: 4,
        text: 'Secrets of the platform are in AWS Secrets Manager, never in code, configuration or logs.',
      },
      {
        n: 5,
        text: 'Tenant-scoped session: the executor, the interceptors and the agent host assume a role with the tenant tag that the deployer set, never one from a request.',
      },
      {
        n: 6,
        text: 'Lane token: the caller gets an OAuth client-credentials token for its lane: agent, step or approved.',
      },
      {
        n: 7,
        text: 'The gateway authenticates the lane token, and its claims become the principal that Policy in AgentCore evaluates.',
      },
      {
        n: 8,
        text: 'The interceptors verify the signed run context and the approval token, which is bound to the action hash and used once.',
      },
      {
        n: 9,
        text: "Outbound: AgentCore Identity gets a token from the company's identity provider, and only the gateway calls the system with it.",
      },
      {
        n: 10,
        text: 'Audit: hash-chained records are appended to the audit bucket, where Object Lock stops any change or deletion.',
      },
      {
        n: 11,
        text: "Isolation: a session of one tenant cannot reach another tenant's gateway, policy engine, graphs or ledger partition.",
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
