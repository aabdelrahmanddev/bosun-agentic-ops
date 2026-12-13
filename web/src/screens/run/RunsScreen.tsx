import { JsonObjectSchema, type RouteResponse } from '@bosun/contracts';
import { type FormEvent, useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { useMutation, useRoute } from '../../api/hooks.ts';
import { usePersonName } from '../../app/people.ts';
import { useServices } from '../../app/services.ts';
import { Button } from '../../ui/Button.tsx';
import { Drawer } from '../../ui/Drawer.tsx';
import { Select, TextArea } from '../../ui/Field.tsx';
import { formatCost, formatDateTime } from '../../ui/format.ts';
import { Page } from '../../ui/Page.tsx';
import { Stamp } from '../../ui/Stamp.tsx';
import { Async, EmptyState, ErrorNote, Skeleton } from '../../ui/States.tsx';
import { Table } from '../../ui/Table.tsx';
import { STATUS_STAMP } from './RunLogScreen.tsx';

/** Runs started by a trigger appear by themselves: the list is asked for again this often. */
const LIST_REFRESH_MS = 5000;

type Workflows = RouteResponse<'listWorkflows'>['workflows'];

function StartDrawer({ workflows, onClose }: { workflows: Workflows; onClose: () => void }) {
  const { environment, sampleRunInput } = useServices();
  const navigate = useNavigate();
  const [workflow, setWorkflow] = useState(workflows[0]?.name ?? '');
  const sampleOf = (name: string) => {
    const sample = sampleRunInput?.(name);
    return sample === undefined ? '' : JSON.stringify(sample, null, 2);
  };
  const [input, setInput] = useState(() => sampleOf(workflow));
  const [inputError, setInputError] = useState<string>();
  const start = useMutation('startRun', ['listRuns']);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    let parsed: unknown;
    try {
      parsed = JSON.parse(input);
    } catch {
      setInputError('This is not valid JSON.');
      return;
    }
    const object = JsonObjectSchema.safeParse(parsed);
    if (!object.success) {
      setInputError('The data must be a JSON object: { … }.');
      return;
    }
    setInputError(undefined);
    const started = await start.run({ body: { environment, workflow, input: object.data } });
    if (started !== undefined) {
      void navigate(`/run/${started.run.runId}`);
    }
  };

  return (
    <Drawer
      open
      title="Start a run"
      onClose={onClose}
      footer={
        <Button variant="primary" type="submit" form="start-form" busy={start.pending}>
          Start the run
        </Button>
      }
    >
      <form id="start-form" className="stack-loose" onSubmit={(event) => void submit(event)}>
        <Select
          label="Workflow"
          hint={`The version live in ${environment} runs.`}
          value={workflow}
          onChange={(event) => {
            setWorkflow(event.target.value);
            setInput(sampleOf(event.target.value));
          }}
        >
          {workflows.map((candidate) => (
            <option key={candidate.name} value={candidate.name}>
              {candidate.name}
            </option>
          ))}
        </Select>
        <TextArea
          label="What the trigger would send"
          hint="The same data the workflow's trigger receives, as JSON. It is checked against the trigger's schema."
          rows={14}
          code
          value={input}
          error={inputError}
          required
          spellCheck={false}
          onChange={(event) => setInput(event.target.value)}
        />
        {start.error === undefined ? null : (
          <ErrorNote what="The run could not be started." error={start.error} />
        )}
      </form>
    </Drawer>
  );
}

export function RunsScreen() {
  const { environment } = useServices();
  const personName = usePersonName();
  const [starting, setStarting] = useState(false);
  const runs = useRoute('listRuns', { query: { environment, limit: 20 } }, { refetchMs: LIST_REFRESH_MS });
  const workflows = useRoute('listWorkflows', {});
  const runnable = (workflows.data?.workflows ?? []).filter(
    (workflow) => workflow.live[environment] !== undefined,
  );

  return (
    <Page
      title="Run"
      lead="Watch a workflow work: each step, each decision and each approval appears as it happens."
      action={
        <Button variant="primary" disabled={runnable.length === 0} onClick={() => setStarting(true)}>
          Start a run
        </Button>
      }
    >
      {workflows.data !== undefined && runnable.length === 0 ? (
        <EmptyState
          title={`No workflow is live in ${environment}`}
          action={<Link to="/describe">Go to Describe</Link>}
        >
          Promote a workflow to {environment} on the Describe stage; then it can be started here or by its
          trigger.
        </EmptyState>
      ) : null}

      <Async query={runs} what="The runs" skeleton={<Skeleton lines={5} />}>
        {(data) =>
          data.runs.length === 0 ? (
            runnable.length === 0 ? null : (
              <EmptyState title="No run yet">
                Start one with sample data, or let the workflow's trigger start it. The run opens as a live
                log.
              </EmptyState>
            )
          ) : (
            <Table
              caption="Runs, newest first"
              rows={data.runs}
              rowKey={(run) => run.runId}
              columns={[
                {
                  header: 'Run',
                  cell: (run) => (
                    <Link to={`/run/${run.runId}`}>
                      <strong>{run.workflow}</strong>
                    </Link>
                  ),
                },
                {
                  header: 'Status',
                  cell: (run) => (
                    <Stamp kind={STATUS_STAMP[run.status].kind} label={STATUS_STAMP[run.status].word} />
                  ),
                },
                { header: 'Started', cell: (run) => formatDateTime(run.startedAt) },
                { header: 'Started by', cell: (run) => personName(run.initiator) },
                { header: 'Cost', cell: (run) => formatCost(run.costMicroUsd), numeric: true },
              ]}
            />
          )
        }
      </Async>

      {starting ? <StartDrawer workflows={runnable} onClose={() => setStarting(false)} /> : null}
    </Page>
  );
}
