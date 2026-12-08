import type { ConnectorSpec } from '@platform/core';

const str = { type: 'string', minLength: 1 } as const;
const obj = (properties: Record<string, unknown>, required: string[] = []) => ({ type: 'object', properties, required, additionalProperties: false });

/**
 * Platform connector registry (versioned definitions). Tenants create *connections* (credentials + config)
 * against these. Third-party connectors would be published into the same registry after review (ADR-014).
 */
export const CONNECTORS: ConnectorSpec[] = [
  {
    id: 'tms',
    name: 'Transport Management System',
    version: '1.2.0',
    category: 'logistics',
    description: 'Shipments, bookings, milestones and exceptions in a freight TMS (sandbox modelled on CargoWise-style operations).',
    auth: { type: 'api_key', fields: ['apiKey'] },
    actions: [
      {
        id: 'get_shipment',
        name: 'Get shipment',
        description: 'Look up a shipment booking by reference. Returns declared weight, pieces, containers, parties and status.',
        risk: 'read',
        inputSchema: obj({ shipmentRef: str }, ['shipmentRef']),
      },
      {
        id: 'list_shipments',
        name: 'List shipments',
        description: 'List shipments, optionally filtered by status.',
        risk: 'read',
        inputSchema: obj({ status: { type: 'string' } }),
      },
      {
        id: 'update_shipment',
        name: 'Update shipment',
        description: 'Update booking fields (declared weight, pieces, manifest status, ETA).',
        risk: 'write',
        inputSchema: obj(
          {
            shipmentRef: str,
            declaredWeightKg: { type: 'number', minimum: 0 },
            pieces: { type: 'integer', minimum: 0 },
            manifestStatus: { type: 'string', enum: ['received', 'verified', 'discrepancy', 'corrected'] },
            eta: { type: 'string' },
            note: { type: 'string' },
          },
          ['shipmentRef'],
        ),
      },
      {
        id: 'create_exception',
        name: 'Create exception',
        description: 'Open an operational exception on a shipment.',
        risk: 'write',
        inputSchema: obj(
          {
            shipmentRef: str,
            type: { type: 'string', enum: ['weight_discrepancy', 'piece_count', 'documentation', 'dangerous_goods', 'delay', 'other'] },
            severity: { type: 'string', enum: ['low', 'medium', 'high'] },
            description: str,
            details: { type: 'object' },
          },
          ['shipmentRef', 'type', 'severity', 'description'],
        ),
      },
      {
        id: 'update_exception',
        name: 'Update exception',
        description: 'Change status or add a resolution to an exception.',
        risk: 'write',
        inputSchema: obj({ exceptionId: str, status: { type: 'string', enum: ['open', 'resolved', 'escalated'] }, resolution: { type: 'string' } }, ['exceptionId', 'status']),
      },
      {
        id: 'add_milestone',
        name: 'Add milestone',
        description: 'Record a shipment milestone event.',
        risk: 'write',
        inputSchema: obj({ shipmentRef: str, code: str, description: { type: 'string' } }, ['shipmentRef', 'code']),
      },
      {
        id: 'cancel_shipment',
        name: 'Cancel shipment',
        description: 'Cancel a booking. Irreversible.',
        risk: 'destructive',
        inputSchema: obj({ shipmentRef: str, reason: str }, ['shipmentRef', 'reason']),
      },
    ],
  },
  {
    id: 'crm',
    name: 'CRM',
    version: '1.0.0',
    category: 'sales',
    description: 'Customer records and notes.',
    auth: { type: 'api_key', fields: ['apiKey'] },
    actions: [
      { id: 'find_customer', name: 'Find customer', description: 'Find a customer by email address.', risk: 'read', inputSchema: obj({ email: str }, ['email']) },
      { id: 'create_note', name: 'Create note', description: 'Attach a note to a customer.', risk: 'write', inputSchema: obj({ customerId: str, text: str }, ['customerId', 'text']) },
    ],
  },
  {
    id: 'helpdesk',
    name: 'Helpdesk',
    version: '1.0.0',
    category: 'support',
    description: 'Support tickets.',
    auth: { type: 'api_key', fields: ['apiKey'] },
    actions: [
      {
        id: 'create_ticket',
        name: 'Create ticket',
        description: 'Create a support ticket.',
        risk: 'write',
        inputSchema: obj(
          { subject: str, requester: str, category: { type: 'string' }, priority: { type: 'string', enum: ['low', 'normal', 'high', 'urgent'] }, body: { type: 'string' }, customerId: { type: 'string' } },
          ['subject', 'requester'],
        ),
        outputSchema: { type: 'object', required: ['ticketId'], properties: { ticketId: { type: 'string' } } },
      },
      { id: 'update_ticket', name: 'Update ticket', description: 'Update ticket status.', risk: 'write', inputSchema: obj({ ticketId: str, status: str, comment: { type: 'string' } }, ['ticketId', 'status']) },
    ],
  },
  {
    id: 'billing',
    name: 'Billing',
    version: '1.0.0',
    category: 'finance',
    description: 'Invoices and refunds.',
    auth: { type: 'api_key', fields: ['apiKey'] },
    actions: [
      { id: 'get_invoice', name: 'Get invoice', description: 'Fetch an invoice by order reference.', risk: 'read', inputSchema: obj({ orderRef: str }, ['orderRef']) },
      {
        id: 'issue_refund',
        name: 'Issue refund',
        description: 'Refund money to a customer. Amounts in integer cents.',
        risk: 'destructive',
        inputSchema: obj({ customerId: str, orderRef: str, amountCents: { type: 'integer', minimum: 1 }, reason: str }, ['customerId', 'orderRef', 'amountCents', 'reason']),
      },
    ],
  },
  {
    id: 'email',
    name: 'Email',
    version: '1.0.0',
    category: 'communication',
    description: 'Outbound email (Amazon SES in production).',
    auth: { type: 'api_key', fields: ['apiKey'] },
    actions: [
      {
        id: 'send_email',
        name: 'Send email',
        description: 'Send an email.',
        risk: 'write',
        inputSchema: obj({ to: str, subject: str, body: str, cc: { type: 'string' } }, ['to', 'subject', 'body']),
        egress: { channel: 'email', fields: ['to', 'cc'] },
      },
    ],
  },
  {
    id: 'slack',
    name: 'Slack',
    version: '1.0.0',
    category: 'communication',
    description: 'Post messages to channels.',
    auth: { type: 'oauth2', fields: ['accessToken'] },
    actions: [
      { id: 'post_message', name: 'Post message', description: 'Post to a channel.', risk: 'write', inputSchema: obj({ channel: str, text: str }, ['channel', 'text']), egress: { channel: 'chat', fields: ['channel'] } },
    ],
  },
  {
    id: 'http',
    name: 'HTTP (allow-listed)',
    version: '1.0.0',
    category: 'developer',
    description: 'Call a REST API on hosts allow-listed in the connection config. Egress outside the list is refused.',
    auth: { type: 'api_key', fields: ['apiKey'] },
    actions: [
      {
        id: 'request',
        name: 'HTTP request',
        description: 'Perform an HTTP request.',
        risk: 'write',
        inputSchema: obj({ method: { type: 'string', enum: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] }, path: str, body: {} }, ['method', 'path']),
        egress: { channel: 'http' },
      },
    ],
  },
];

export const CONNECTOR_MAP = Object.fromEntries(CONNECTORS.map((c) => [c.id, c]));
