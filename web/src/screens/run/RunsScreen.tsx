import { type AnyRouteResponse, JsonObjectSchema, type ParkReason } from '@bosun/contracts';
import { type FormEvent, useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { type QueryState, useMutation, useRoute } from '../../api/hooks.ts';
import { usePersonName } from '../../app/people.ts';
import { useHandlesOperatorRequests } from '../../app/roles.ts';
import { useServices } from '../../app/services.ts';
import { Button } from '../../ui/Button.tsx';
import { Drawer } from '../../ui/Drawer.tsx';
import { Select, TextArea } from '../../ui/Field.tsx';
import { formatCost, formatDateTime, shortRunId } from '../../ui/format.ts';
import { Page } from '../../ui/Page.tsx';
import { Stamp } from '../../ui/Stamp.tsx';
import { Async, EmptyState, ErrorNote, Skeleton } from '../../ui/States.tsx';
import { Table } from '../../ui/Table.tsx';
import { OperatorRequests } from './OperatorRequests.tsx';
import { runStamp } from './RunLogScreen.tsx';

/** Runs started by a trigger appear by themselves: the list is asked for again this often. */
const LIST_REFRESH_MS = 5000;

type Workflows = AnyRouteResponse<'listWorkflows'>['workflows'];

/** What the hint under the input says, from what the trigger offers. */
function inputHint(trigger: QueryState<AnyRouteResponse<'getWorkflowTrigger'>>, edited: boolean): string {
  const checked = "It is checked against the trigger's schema.";
  if (trigger.status === 'error') {
    return `The trigger's sample could not be loaded: paste the data the trigger receives, as JSON. ${checked}`;
  }
  if (trigger.data === undefined) {
    return "Reading the trigger's sample…";
  }
  if (trigger.data.samplePayload === undefined) {
    return `The data the workflow's trigger receives, as JSON. ${checked}`;
  }
  return edited
    ? `Your data, as JSON. ${checked}`
    : `A sample built from the trigger's schema. Change it as you like: ${checked.charAt(0).toLowerCase()}${checked.slice(1)}`;
}

function StartDrawer({ workflows, onClose }: { workflows: Workflows; onClose: () => void }) {
  const { environment } = useServices();
  const navigate = useNavigate();
  const [workflow, setWorkflow] = useState(workflows[0]?.name ?? '');
  const trigger = useRoute(
    'getWorkflowTrigger',
    workflow === '' ? null : { params: { name: workflow }, query: { environment } },
  );
  const payload = trigger.data?.workflow === workflow ? trigger.data.samplePayload : undefined;
  // The sample stands in the field until the person types; then what they typed is kept.
  const [typed, setTyped] = useState<string>();
  const input = typed ?? (payload === undefined ? '' : JSON.stringify(payload, null, 2));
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
            setTyped(undefined);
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
          hint={inputHint(trigger, typed !== undefined)}
          rows={14}
          code
          value={input}
          error={inputError}
          required
          spellCheck={false}
          onChange={(event) => setTyped(event.target.value)}
        />
        {start.error === undefined ? null : (
          <ErrorNote what="The run could not be started." error={start.error} />
        )}
      </form>
    </Drawer>
  );
}

/**
 * What a parked run waits for, from the open requests the screen already knows: an approval (the same call as
 * the inbox badge) or an operator request (the list above the table, for the people who answer them).
 */
function useParkedFor(): (runId: string) => ParkReason | undefined {
  const handles = useHandlesOperatorRequests();
  const approvals = useRoute('listApprovals', { query: { state: 'pending' } });
  const operator = useRoute('listOperatorRequests', handles === true ? {} : null);
  return (runId) => {
    if (operator.data?.requests.some((request) => request.runId === runId && request.state === 'open')) {
      return 'operator';
    }
    if (approvals.data?.approvals.some((approval) => approval.runId === runId)) {
      return 'approval';
    }
    return undefined;
  };
}

export function RunsScreen() {
  const { environment } = useServices();
  const [starting, setStarting] = useState(false);
  const runs = useRoute('listRuns', { query: { environment, limit: 20 } }, { refetchMs: LIST_REFRESH_MS });
  const personName = usePersonName(runs.data?.runs.map((run) => run.initiator) ?? []);
  const workflows = useRoute('listWorkflows', {});
  const runnable = (workflows.data?.workflows ?? []).filter(
    (workflow) => workflow.live[environment] !== undefined,
  );
  const parkedFor = useParkedFor();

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

      <OperatorRequests />

      <section className="section" aria-labelledby="runs-title">
        <h2 className="section-title" id="runs-title">
          Runs
        </h2>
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
                      <Link
                        to={`/run/${run.runId}`}
                        aria-label={`${run.workflow}, run ${shortRunId(run.runId)}`}
                      >
                        <strong>{run.workflow}</strong>{' '}
                        <span className="soft mono">· {shortRunId(run.runId)}</span>
                      </Link>
                    ),
                  },
                  {
                    header: 'Status',
                    cell: (run) => {
                      const stamp = runStamp(run.status, parkedFor(run.runId));
                      return <Stamp kind={stamp.kind} label={stamp.word} />;
                    },
                  },
                  { header: 'Started', cell: (run) => formatDateTime(run.startedAt) },
                  { header: 'Started by', cell: (run) => personName(run.initiator) },
                  { header: 'Cost', cell: (run) => formatCost(run.costMicroUsd), numeric: true },
                ]}
              />
            )
          }
        </Async>
      </section>

      {starting ? <StartDrawer workflows={runnable} onClose={() => setStarting(false)} /> : null}
    </Page>
  );
}
