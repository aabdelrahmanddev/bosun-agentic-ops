import type { Connection, RouteResponse, ToolDescriptor } from '@bosun/contracts';
import { type FormEvent, useState } from 'react';
import { useMutation, useRoute } from '../../api/hooks.ts';
import { useServices } from '../../app/services.ts';
import { Button } from '../../ui/Button.tsx';
import { Card } from '../../ui/Card.tsx';
import { CodeBlock } from '../../ui/CodeBlock.tsx';
import { Drawer } from '../../ui/Drawer.tsx';
import { Field, Select } from '../../ui/Field.tsx';
import { formatDateTime, formatDurationMs, toolLabel } from '../../ui/format.ts';
import { Page } from '../../ui/Page.tsx';
import { Stamp } from '../../ui/Stamp.tsx';
import { Async, EmptyState, ErrorNote, Skeleton } from '../../ui/States.tsx';
import { AUTH_WORDS, CONNECTORS, TYPE_FLOWS } from './catalogue.ts';

/** While a connection waits for consent or its first sync, the list is refreshed this often. */
const PENDING_REFRESH_MS = 3000;

function StatusStamp({ status }: { status: Connection['status'] }) {
  if (status === 'connected') {
    return <Stamp kind="allowed" label="Connected" />;
  }
  return status === 'pending' ? (
    <Stamp kind="waiting" label="Waiting for access" />
  ) : (
    <Stamp kind="blocked" label="Failing" />
  );
}

function ConnectionCard({
  connection,
  onTest,
}: {
  connection: Connection;
  onTest: (() => void) | undefined;
}) {
  return (
    <Card title={connection.displayName} aside={<StatusStamp status={connection.status} />}>
      <dl className="facts">
        <div>
          <dt>What flows</dt>
          <dd>{TYPE_FLOWS[connection.type]}</dd>
        </div>
        <div>
          <dt>Credential stored</dt>
          <dd>{connection.hasCredential ? 'Yes, in the vault. It is never shown.' : 'No'}</dd>
        </div>
        <div>
          <dt>Access</dt>
          <dd>{AUTH_WORDS[connection.auth]}</dd>
        </div>
        {connection.type === 'tool_target' ? (
          <div>
            <dt>Tools listed</dt>
            <dd>{connection.tools.length}</dd>
          </div>
        ) : (
          <div>
            <dt>Last sync</dt>
            <dd>
              {connection.lastSyncAt === undefined ? 'Not synced yet' : formatDateTime(connection.lastSyncAt)}
            </dd>
          </div>
        )}
      </dl>
      {onTest === undefined ? null : (
        <div>
          <Button onClick={onTest}>Test with a read</Button>
        </div>
      )}
    </Card>
  );
}

function ConnectDrawer({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { environment } = useServices();
  const [connectorId, setConnectorId] = useState(CONNECTORS[0]?.id ?? '');
  const [name, setName] = useState('');
  const create = useMutation('createConnection', ['listConnections', 'listTools']);
  const connector = CONNECTORS.find((candidate) => candidate.id === connectorId);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (connector === undefined) {
      return;
    }
    const created = await create.run({
      body: {
        environment,
        connector: connector.id,
        displayName: name.trim() === '' ? connector.name : name.trim(),
      },
    });
    if (created === undefined) {
      return;
    }
    onClose();
    if (created.consentUrl !== undefined) {
      // The provider asks for the credential and hands it to the vault. This app never has a field for it.
      window.location.assign(created.consentUrl);
    }
  };

  return (
    <Drawer
      open={open}
      title="Connect a system"
      onClose={onClose}
      footer={
        <Button variant="primary" type="submit" form="connect-form" busy={create.pending}>
          Continue to {connector?.consentAt ?? 'the provider'}
        </Button>
      }
    >
      <form id="connect-form" className="stack-loose" onSubmit={(event) => void submit(event)}>
        <fieldset className="fieldset">
          <legend>1. Which system?</legend>
          <div className="choice">
            {CONNECTORS.map((candidate) => (
              <label key={candidate.id} className="choice__option">
                <input
                  type="radio"
                  name="connector"
                  value={candidate.id}
                  checked={candidate.id === connectorId}
                  onChange={() => setConnectorId(candidate.id)}
                />
                <span className="choice__text">
                  <strong>{candidate.name}</strong>
                  <span className="small soft">{candidate.flows}</span>
                </span>
              </label>
            ))}
          </div>
        </fieldset>
        <Field
          label="2. What do you call it?"
          hint="Shown on the card and in the run log."
          value={name}
          placeholder={connector?.name}
          maxLength={120}
          onChange={(event) => setName(event.target.value)}
        />
        <div className="stack-tight">
          <p className="field__label">3. Approve access at {connector?.consentAt ?? 'the provider'}</p>
          <p className="soft">
            You will leave Bosun for a moment. The credential goes from the provider straight to the vault: it
            is never typed here, and no agent or workflow can read it.
          </p>
        </div>
        {create.error === undefined ? null : (
          <ErrorNote what="The connection could not be created." error={create.error} />
        )}
      </form>
    </Drawer>
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The arguments of a tool, from its JSON Schema: name, description, and whether it is a number. */
function argumentsOf(tool: ToolDescriptor): { name: string; hint: string | undefined; numeric: boolean }[] {
  const properties = tool.inputSchema.properties;
  if (!isRecord(properties)) {
    return [];
  }
  return Object.entries(properties).map(([name, schema]) => ({
    name,
    hint: isRecord(schema) && typeof schema.description === 'string' ? schema.description : undefined,
    numeric: isRecord(schema) && (schema.type === 'integer' || schema.type === 'number'),
  }));
}

function TestDrawer({
  connection,
  tools,
  onClose,
}: {
  connection: Connection;
  tools: readonly ToolDescriptor[];
  onClose: () => void;
}) {
  const reads = tools.filter((tool) => tool.risk === 'read' && connection.tools.includes(tool.mcpName));
  const [toolName, setToolName] = useState<string>(reads[0]?.mcpName ?? '');
  const [values, setValues] = useState<Record<string, string>>({});
  const [result, setResult] = useState<RouteResponse<'testConnection'>>();
  const test = useMutation('testConnection');
  const tool = reads.find((candidate) => candidate.mcpName === toolName);
  const fields = tool === undefined ? [] : argumentsOf(tool);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (tool === undefined) {
      return;
    }
    setResult(undefined);
    const input = Object.fromEntries(
      fields.flatMap((field) => {
        const raw = values[field.name]?.trim() ?? '';
        return raw === '' ? [] : [[field.name, field.numeric ? Number(raw) : raw]];
      }),
    );
    setResult(
      await test.run({
        params: { connectionId: connection.connectionId },
        body: { tool: tool.mcpName, input },
      }),
    );
  };

  return (
    <Drawer
      open
      title={`Test ${connection.displayName}`}
      onClose={onClose}
      footer={
        <Button
          variant="primary"
          type="submit"
          form="test-form"
          busy={test.pending}
          disabled={tool === undefined}
        >
          Run the read
        </Button>
      }
    >
      {reads.length === 0 ? (
        <EmptyState title="No read to test with">
          This connection lists no read tool. Writes cannot be tested from here.
        </EmptyState>
      ) : (
        <form id="test-form" className="stack" onSubmit={(event) => void submit(event)}>
          <p className="soft">
            One read goes through the gateway, exactly as an agent's would: with policy, and with the
            credential from the vault.
          </p>
          <Select
            label="Read"
            value={toolName}
            onChange={(event) => {
              setToolName(event.target.value);
              setValues({});
              setResult(undefined);
            }}
          >
            {reads.map((candidate) => (
              <option key={candidate.mcpName} value={candidate.mcpName}>
                {toolLabel(candidate.mcpName)}
              </option>
            ))}
          </Select>
          {tool === undefined ? null : <p className="small soft">{tool.description}</p>}
          {fields.map((field) => (
            <Field
              key={field.name}
              label={field.name}
              hint={field.hint}
              inputMode={field.numeric ? 'numeric' : undefined}
              value={values[field.name] ?? ''}
              onChange={(event) => setValues((current) => ({ ...current, [field.name]: event.target.value }))}
            />
          ))}
        </form>
      )}
      {test.error === undefined ? null : <ErrorNote what="The test could not be run." error={test.error} />}
      {result === undefined ? null : (
        <Card
          tone={result.ok ? 'allow' : 'deny'}
          level={3}
          title={result.ok ? 'The system answered' : 'The read failed'}
          aside={<span className="small">{formatDurationMs(result.latencyMs)}</span>}
        >
          {result.error === undefined ? null : <p>{result.error.message}</p>}
          {result.result === undefined ? null : (
            <CodeBlock
              label="Result, shown once and not stored"
              code={JSON.stringify(result.result, null, 2)}
            />
          )}
        </Card>
      )}
    </Drawer>
  );
}

export function ConnectScreen() {
  const { environment } = useServices();
  const [connecting, setConnecting] = useState(false);
  const [testing, setTesting] = useState<Connection>();
  const connections = useRoute('listConnections', { query: { environment } });
  const hasPending =
    connections.data?.connections.some((connection) => connection.status === 'pending') === true;
  // Asked again while something is pending, so "Waiting for access" turns into "Connected" by itself.
  useRoute(
    'listConnections',
    { query: { environment } },
    hasPending ? { refetchMs: PENDING_REFRESH_MS } : {},
  );
  const tools = useRoute('listTools', { query: { environment } });

  return (
    <Page
      title="Connect"
      lead="The systems your workflows read from and act on. Access is granted at each system; no secret is ever typed here."
      action={
        <Button variant="primary" onClick={() => setConnecting(true)}>
          Connect a system
        </Button>
      }
    >
      <Async query={connections} what="The connections" skeleton={<Skeleton block />}>
        {({ connections: list }) =>
          list.length === 0 ? (
            <EmptyState title="Nothing is connected yet">
              Start with the system your team works in every day. Connecting takes a minute and ends at that
              system's own consent page.
            </EmptyState>
          ) : (
            <div className="grid-cards">
              {list.map((connection) => (
                <ConnectionCard
                  key={connection.connectionId}
                  connection={connection}
                  onTest={
                    connection.type === 'tool_target' && connection.status === 'connected'
                      ? () => setTesting(connection)
                      : undefined
                  }
                />
              ))}
            </div>
          )
        }
      </Async>

      {tools.data === undefined || tools.data.tools.length === 0 ? null : (
        <p className="soft">
          The gateway lists {tools.data.tools.length} tools in {environment}. Every call an agent or a step
          makes goes through it.
        </p>
      )}

      <ConnectDrawer open={connecting} onClose={() => setConnecting(false)} />
      {testing === undefined ? null : (
        <TestDrawer
          connection={testing}
          tools={tools.data?.tools ?? []}
          onClose={() => setTesting(undefined)}
        />
      )}
    </Page>
  );
}
