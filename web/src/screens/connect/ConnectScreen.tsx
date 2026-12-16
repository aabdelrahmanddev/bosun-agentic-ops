import type { AnyRouteResponse, Connection, Connector, ToolDescriptor } from '@bosun/contracts';
import { type FormEvent, useEffect, useState } from 'react';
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
import { useToast } from '../../ui/Toast.tsx';
import {
  ACCESS_STEP,
  AUTH_WORDS,
  type PendingConsent,
  rememberConsent,
  TYPE_FLOWS,
  takePendingConsent,
} from './catalogue.ts';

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

/** The catalogue entry a connection was made from: a tool target by its gateway target, a source by its type. */
function connectorOf(connection: Connection, connectors: readonly Connector[]): Connector | undefined {
  return connectors.find((connector) =>
    connection.type === 'tool_target'
      ? connector.target !== undefined && connector.target === connection.target
      : connector.type === connection.type,
  );
}

/** "14 documents", "1 table"; a count that was not reported is "not measured", never zero. */
function counted(count: number | undefined, one: string, many: string): string {
  if (count === undefined) {
    return 'Not measured';
  }
  return `${count.toLocaleString('en-GB')} ${count === 1 ? one : many}`;
}

/**
 * How the platform reaches the system, in one fact: the access type decides whether a secret exists at all. An
 * AWS role has none, so the card never says one is stored.
 */
function accessWords(connection: Connection): string {
  switch (connection.auth) {
    case 'aws_iam':
      return AUTH_WORDS.aws_iam;
    case 'oauth_client_credentials':
      return connection.hasCredential
        ? `${AUTH_WORDS.oauth_client_credentials}. It is never shown.`
        : 'A service credential, not stored yet';
    case 'oauth_consent':
      return connection.hasCredential
        ? `${AUTH_WORDS.oauth_consent}; the token is in the vault`
        : 'Waiting for you to approve access at the provider';
  }
}
function ConnectionCard({
  connection,
  onTest,
  onResume,
}: {
  connection: Connection;
  onTest: (() => void) | undefined;
  /** Sends the person to the provider again, for a connection still waiting for consent. */
  onResume: (() => void) | undefined;
}) {
  return (
    <Card
      title={connection.displayName}
      aside={<StatusStamp status={connection.status} />}
      actions={onTest === undefined ? undefined : <Button onClick={onTest}>Test with a read</Button>}
    >
      <dl className="facts">
        <div>
          <dt>What flows</dt>
          <dd>{TYPE_FLOWS[connection.type]}</dd>
        </div>
        <div>
          <dt>Access</dt>
          <dd>{accessWords(connection)}</dd>
        </div>
        {connection.type === 'tool_target' ? (
          <div>
            <dt>Tools listed</dt>
            <dd>{connection.tools.length}</dd>
          </div>
        ) : (
          <div>
            <dt>{connection.type === 'document_source' ? 'Documents indexed' : 'Tables catalogued'}</dt>
            <dd>
              {connection.type === 'document_source'
                ? counted(connection.documentCount, 'document', 'documents')
                : counted(connection.objectCount, 'table', 'tables')}
            </dd>
          </div>
        )}
        {connection.type === 'tool_target' ? (
          // A tool target is called through the gateway, not synced into the context graph.
          <div>
            <dt>Connected since</dt>
            <dd>{formatDateTime(connection.createdAt)}</dd>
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
      {onResume === undefined ? null : (
        <p className="small soft">
          Access has not been approved at the provider yet.{' '}
          <button type="button" className="btn btn--link" onClick={onResume}>
            Approve access
          </button>
        </p>
      )}
    </Card>
  );
}

/** Creates (or creates again) a connection and, when the provider must consent, leaves for its page. */
function useConnect() {
  const create = useMutation('createConnection', ['listConnections', 'listTools']);
  const connect = async (body: PendingConsent) => {
    const created = await create.run({ body });
    if (created?.consentUrl !== undefined) {
      // Kept for the way back: creating the connection again is what turns it from pending to connected.
      rememberConsent(window.sessionStorage, body);
      // The provider asks for the credential and hands it to the vault. This app never has a field for it.
      window.location.assign(created.consentUrl);
    }
    return created;
  };
  return { connect, pending: create.pending, error: create.error };
}

function ConnectDrawer({
  open,
  connectors,
  onClose,
}: {
  open: boolean;
  connectors: readonly Connector[];
  onClose: () => void;
}) {
  const { environment } = useServices();
  const notify = useToast();
  const [connectorId, setConnectorId] = useState(connectors[0]?.connector ?? '');
  const [name, setName] = useState('');
  const { connect, pending, error } = useConnect();
  const connector = connectors.find((candidate) => candidate.connector === connectorId) ?? connectors[0];

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (connector === undefined) {
      return;
    }
    const created = await connect({
      environment,
      connector: connector.connector,
      displayName: name.trim() === '' ? connector.displayName : name.trim(),
    });
    if (created === undefined) {
      return;
    }
    onClose();
    if (created.consentUrl === undefined) {
      notify(
        created.connection.status === 'connected'
          ? `${created.connection.displayName} is connected.`
          : `${created.connection.displayName} is waiting for access.`,
        created.connection.status === 'connected' ? 'allow' : 'plain',
      );
    }
  };

  return (
    <Drawer
      open={open}
      title="Connect a system"
      onClose={onClose}
      footer={
        <Button
          variant="primary"
          type="submit"
          form="connect-form"
          busy={pending}
          disabled={connector === undefined}
        >
          {connector?.auth === 'oauth_consent' ? 'Continue to approve access' : 'Connect'}
        </Button>
      }
    >
      {connectors.length === 0 ? (
        <EmptyState title="No system can be connected">
          The connector catalogue of this platform is empty. Ask the platform team which systems are planned.
        </EmptyState>
      ) : (
        <form id="connect-form" className="stack-loose" onSubmit={(event) => void submit(event)}>
          <fieldset className="fieldset">
            <legend>1. Which system?</legend>
            <div className="choice">
              {connectors.map((candidate) => (
                <label key={candidate.connector} className="choice__option">
                  <input
                    type="radio"
                    name="connector"
                    value={candidate.connector}
                    checked={candidate.connector === connector?.connector}
                    onChange={() => setConnectorId(candidate.connector)}
                  />
                  <span className="choice__text">
                    <strong>{candidate.displayName}</strong>
                    <span className="small soft">{candidate.description}</span>
                  </span>
                </label>
              ))}
            </div>
          </fieldset>
          <Field
            label="2. What do you call it?"
            hint="Shown on the card and in the run log."
            value={name}
            placeholder={connector?.displayName}
            maxLength={120}
            onChange={(event) => setName(event.target.value)}
          />
          {connector === undefined ? null : (
            <div className="stack-tight">
              <p className="field__label">3. Access</p>
              <p className="soft">{ACCESS_STEP[connector.auth]}</p>
              {connector.tools.length === 0 ? null : (
                <p className="small soft">
                  Once connected, the gateway lists {connector.tools.length}{' '}
                  {connector.tools.length === 1 ? 'tool' : 'tools'}:{' '}
                  {connector.tools.map(toolLabel).join(', ')}.
                </p>
              )}
            </div>
          )}
          {error === undefined ? null : (
            <ErrorNote what="The connection could not be created." error={error} />
          )}
        </form>
      )}
    </Drawer>
  );
}

/**
 * The way back from the provider's consent page. The connection is created again with what was sent before
 * the redirect; the control plane then finds the credential in the vault and marks the connection connected.
 */
function useConsentReturn() {
  const notify = useToast();
  const create = useMutation('createConnection', ['listConnections', 'listTools']);
  const [finishing, setFinishing] = useState<PendingConsent>();

  const finish = async (pending: PendingConsent) => {
    setFinishing(pending);
    const done = await create.run({ body: pending });
    if (done === undefined) {
      return;
    }
    setFinishing(undefined);
    const { connection } = done;
    notify(
      connection.status === 'connected'
        ? `${connection.displayName} is connected.`
        : `${connection.displayName} is still waiting for access. Approve it at the provider to finish.`,
      connection.status === 'connected' ? 'allow' : 'plain',
    );
  };

  // Runs once per page load: the pending consent is taken out of storage, so it is completed only once.
  // biome-ignore lint/correctness/useExhaustiveDependencies: read once, when the page loads after the redirect.
  useEffect(() => {
    const pending = takePendingConsent(window.sessionStorage);
    if (pending !== undefined) {
      void finish(pending);
    }
  }, []);

  return { finishing, busy: create.pending, error: create.error, finish };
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
  const [result, setResult] = useState<AnyRouteResponse<'testConnection'>>();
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
  const returned = useConsentReturn();
  const resume = useConnect();
  const connectors = useRoute('listConnectors', {});
  const catalogue = connectors.data?.connectors ?? [];
  const connections = useRoute('listConnections', { query: { environment } });
  /** For a connection still waiting for consent: create it again, which leads back to the provider. */
  const resumeFor = (connection: Connection) => {
    const connector = connectorOf(connection, catalogue);
    if (connection.status !== 'pending' || connection.auth !== 'oauth_consent' || connector === undefined) {
      return undefined;
    }
    return () =>
      void resume.connect({
        environment: connection.environment,
        connector: connector.connector,
        displayName: connection.displayName,
      });
  };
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
        <Button
          variant="primary"
          disabled={connectors.data === undefined}
          onClick={() => setConnecting(true)}
        >
          Connect a system
        </Button>
      }
    >
      {returned.finishing === undefined ? null : returned.error === undefined ? (
        <p className="note" aria-live="polite">
          Finishing the connection to {returned.finishing.displayName} after your approval at the provider…
        </p>
      ) : (
        <ErrorNote
          what={`The connection to ${returned.finishing.displayName} could not be finished.`}
          error={returned.error}
          onRetry={() => {
            const pending = returned.finishing;
            if (pending !== undefined) {
              void returned.finish(pending);
            }
          }}
        />
      )}
      {connectors.status === 'error' ? (
        <ErrorNote
          what="The systems you can connect could not be loaded."
          error={connectors.error}
          onRetry={connectors.refetch}
        />
      ) : null}
      {resume.error === undefined ? null : (
        <ErrorNote what="Access could not be requested again." error={resume.error} />
      )}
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
                  onResume={resumeFor(connection)}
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

      {connecting ? <ConnectDrawer open connectors={catalogue} onClose={() => setConnecting(false)} /> : null}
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
