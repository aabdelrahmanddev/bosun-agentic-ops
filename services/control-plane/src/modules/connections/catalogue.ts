import {
  type Connector,
  ConnectorSchema,
  DEMO_TOOL_CATALOGUE,
  type McpToolName,
  type ToolDescriptor,
} from '@bosun/contracts';

/**
 * The connector catalogue: the systems the platform knows how to connect. A tenant picks from it and cannot add
 * an endpoint of its own (a tenant-supplied endpoint in a shared account is a path to other networks). The tool
 * targets' tools are the platform's tool catalogue; Phase A has the sandbox system of record, Slack and mail.
 */

function toolsOf(target: string): McpToolName[] {
  return DEMO_TOOL_CATALOGUE.filter((tool) => tool.target === target).map((tool) => tool.mcpName);
}

export const CONNECTORS: readonly Connector[] = [
  {
    connector: 'tms',
    displayName: 'Transport management system',
    description:
      'The system of record for shipments, containers, charges and exceptions, through its OpenAPI definition. ' +
      'The gateway holds the OAuth client credential; the platform never sees it.',
    type: 'tool_target',
    auth: 'oauth_client_credentials',
    target: 'tms',
    tools: toolsOf('tms'),
  },
  {
    connector: 'slack',
    displayName: 'Slack',
    description:
      "Posts messages to the channels the workflow names. Connected with the workspace admin's consent.",
    type: 'tool_target',
    auth: 'oauth_consent',
    target: 'slack',
    tools: toolsOf('slack'),
  },
  {
    connector: 'mail',
    displayName: 'E-mail',
    description: "Sends e-mail to the addresses a workflow step names, from the tenant's sending domain.",
    type: 'tool_target',
    auth: 'oauth_client_credentials',
    target: 'mail',
    tools: toolsOf('mail'),
  },
  {
    connector: 's3-documents',
    displayName: 'Documents in the tenant bucket',
    description:
      'Procedures, policies and schedules the tenant uploads to its prefix of the platform bucket. They feed the ' +
      'context graph and the ontology drafts.',
    type: 'document_source',
    auth: 'aws_iam',
    tools: [],
  },
  {
    connector: 'glue-tms',
    displayName: 'System-of-record tables',
    description:
      "Tables synced from the system of record into the tenant's Glue database, filtered per persona.",
    type: 'structured_source',
    auth: 'aws_iam',
    tools: [],
  },
].map((connector) => ConnectorSchema.parse(connector));

export function connectorById(id: string): Connector | undefined {
  return CONNECTORS.find((connector) => connector.connector === id);
}

export function toolDescriptor(name: string): ToolDescriptor | undefined {
  return DEMO_TOOL_CATALOGUE.find((tool) => tool.mcpName === name);
}
