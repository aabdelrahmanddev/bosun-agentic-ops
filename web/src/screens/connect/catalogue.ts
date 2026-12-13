import type { ConnectionAuth, ConnectionType } from '@bosun/contracts';

/**
 * The systems a workspace can connect in this release. The API takes the connector's id on create but has
 * no route that lists the catalogue yet, so the list is kept here; a tenant cannot add an endpoint of its own.
 */
export interface Connector {
  id: string;
  name: string;
  /** What flows once it is connected, in a sentence. */
  flows: string;
  /** Where the person is sent to grant access. */
  consentAt: string;
}

export const CONNECTORS: readonly Connector[] = [
  {
    id: 'slack',
    name: 'Slack',
    flows: 'Workflow steps post summaries to your channels.',
    consentAt: 'Slack',
  },
  {
    id: 'tms',
    name: 'Transport management system',
    flows: 'Agents read shipments; workflow steps correct weights and post charges.',
    consentAt: 'your TMS',
  },
  {
    id: 'documents',
    name: 'Document library',
    flows: 'Procedures, fee schedules and contracts for the context graph.',
    consentAt: 'your document library',
  },
  {
    id: 'mail',
    name: 'E-mail',
    flows: 'Workflow steps send messages from your own mail account.',
    consentAt: 'your mail provider',
  },
];

export const TYPE_FLOWS: Record<ConnectionType, string> = {
  tool_target: 'Actions and reads, through the gateway',
  document_source: 'Documents, into the context graph',
  structured_source: 'Tables, into the context graph',
};

export const AUTH_WORDS: Record<ConnectionAuth, string> = {
  oauth_consent: 'You approved access at the provider',
  oauth_client_credentials: 'A service credential, held in the vault',
  aws_iam: 'An AWS role; no stored secret',
};
