import {
  type AnyRouteResponse,
  type CompileIssue,
  VersionNumberSchema,
  type WorkflowDraft,
  type WorkflowVersion,
} from '@bosun/contracts';
import { type FormEvent, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router';
import { useMutation, useRoute } from '../../api/hooks.ts';
import { useServices } from '../../app/services.ts';
import { Button, buttonClass } from '../../ui/Button.tsx';
import { CodeBlock } from '../../ui/CodeBlock.tsx';
import { Drawer } from '../../ui/Drawer.tsx';
import { TextArea } from '../../ui/Field.tsx';
import { Flow } from '../../ui/Flow.tsx';
import { Page } from '../../ui/Page.tsx';
import { Stamp } from '../../ui/Stamp.tsx';
import { Async, EmptyState, ErrorNote, Skeleton } from '../../ui/States.tsx';
import { useToast } from '../../ui/Toast.tsx';
import { variantMismatch, variantMismatchWords } from '../govern/plain.ts';
import { CompileResult } from './CompileResult.tsx';
import { stepsOfIssue, toFlowSteps, withStep } from './flowModel.ts';
import { StepDrawer, type StepEdit } from './StepDrawer.tsx';
import './Describe.css';

const LEAD = 'Say what the task is. Bosun drafts the workflow; you review it, change it and promote it.';

interface EditorStart {
  draft: WorkflowDraft;
  issues: readonly CompileIssue[];
  /** The saved version the draft came from. `undefined` for a draft that was never saved. */
  version: WorkflowVersion | undefined;
  /** The model that drafted it, for a fresh draft. */
  draftedBy?: string | undefined;
}

function IssueList({
  draft,
  issues,
  onSelect,
}: {
  draft: WorkflowDraft;
  issues: readonly CompileIssue[];
  onSelect: (stepId: string) => void;
}) {
  if (issues.length === 0) {
    return null;
  }
  return (
    <ul className="plain-list" aria-label="What the validator found">
      {issues.map((issue) => {
        const steps = stepsOfIssue(draft.spec, issue);
        return (
          <li
            key={`${issue.code}-${issue.path.join('.')}`}
            className={`note ${issue.severity === 'error' ? 'note--deny' : 'note--warn'}`}
          >
            <strong>{issue.severity === 'error' ? 'Error' : 'Warning'}:</strong> {issue.message}{' '}
            {steps.map((id) => (
              <button key={id} type="button" className="btn btn--link" onClick={() => onSelect(id)}>
                Open {id}
              </button>
            ))}
          </li>
        );
      })}
    </ul>
  );
}

const STAGE_WORDS = { draft: 'Draft', test: 'Live in test', prod: 'Live in prod' } as const;

/** One workflow version: the drawing, the findings, and the one next action. */
/** Called when a version was saved and compiled, with what the compiler said about it. */
type OnSaved = (version: WorkflowVersion, issues: readonly CompileIssue[]) => void;

function Editor({ start, onSaved }: { start: EditorStart; onSaved: OnSaved }) {
  const { environment } = useServices();
  const notify = useToast();
  const [draft, setDraft] = useState(start.draft);
  const [issues, setIssues] = useState(start.issues);
  const [version, setVersion] = useState(start.version);
  const [dirty, setDirty] = useState(start.version === undefined);
  const [selected, setSelected] = useState<string>();
  const [showJson, setShowJson] = useState(false);
  const tools = useRoute('listTools', { query: { environment } });
  const create = useMutation('createWorkflow', ['listWorkflows', 'getWorkflow']);
  const update = useMutation('updateWorkflowVersion', ['getWorkflowVersion']);
  const compile = useMutation('compileWorkflowVersion', ['getWorkflow', 'getWorkflowVersion', 'getBundle']);
  // What is live decides which versions Govern lists as behind the selected limit (D-033).
  const promote = useMutation('promoteWorkflowVersion', [
    'listWorkflows',
    'getWorkflow',
    'getWorkflowVersion',
    'listPolicyVariants',
  ]);

  const step = draft.spec.steps.find((candidate) => candidate.id === selected);
  const hasErrors = issues.some((issue) => issue.severity === 'error');
  const compiled = !dirty && version?.bundleHash !== undefined;
  const busy = create.pending || update.pending || compile.pending || promote.pending;
  const failure = create.error ?? update.error ?? compile.error;
  // A prod promotion refused because the version was compiled under another limit (D-033) names the limits by
  // id; the variants give their titles.
  const mismatch = variantMismatch(promote.error);
  const variants = useRoute('listPolicyVariants', mismatch === undefined ? null : {});

  const apply = (edit: StepEdit) => {
    const spec = withStep(draft.spec, edit.step);
    const agent = edit.agent;
    setDraft({
      ...draft,
      spec:
        agent === undefined
          ? spec
          : {
              ...spec,
              agents: spec.agents.map((current) =>
                current.name === agent.name && current.version === agent.version ? agent : current,
              ),
            },
    });
    setDirty(true);
    setSelected(undefined);
  };

  const saveAndCompile = async () => {
    // Only a draft can be replaced; an edit to a promoted version becomes the next draft version.
    const saved =
      version !== undefined && version.stage === 'draft'
        ? await update.run({ params: { name: version.name, version: version.version }, body: draft })
        : await create.run({ body: draft });
    if (saved === undefined) {
      return;
    }
    setIssues(saved.issues);
    setVersion(saved.version);
    if (saved.issues.some((issue) => issue.severity === 'error')) {
      return;
    }
    const result = await compile.run({
      params: { name: saved.version.name, version: saved.version.version },
    });
    if (result === undefined) {
      return;
    }
    setIssues(result.issues);
    if (result.ok && result.bundleHash !== undefined) {
      setVersion({ ...saved.version, bundleHash: result.bundleHash });
      setDirty(false);
      onSaved(saved.version, result.issues);
    }
  };

  const promoteTo = async (to: 'test' | 'prod') => {
    if (version === undefined) {
      return;
    }
    const done = await promote.run({
      params: { name: version.name, version: version.version },
      body: { to },
    });
    if (done !== undefined) {
      setVersion(done.version);
      notify(`${done.version.ref} is live in ${to}.`, 'allow');
    }
  };

  return (
    <div className="stack-loose">
      <div className="row-spread">
        <div className="row">
          <h2 className="section-title">{draft.spec.metadata.name}</h2>
          {version === undefined ? (
            <Stamp kind="neutral" label="Not saved" />
          ) : (
            <Stamp
              kind={version.stage === 'draft' ? 'neutral' : 'allowed'}
              label={`Version ${version.version} · ${STAGE_WORDS[version.stage]}`}
            />
          )}
          {dirty && version !== undefined ? <span className="small soft">Edited, not saved</span> : null}
        </div>
        <div className="row">
          <Button onClick={() => setShowJson(true)}>Show JSON</Button>
          {compiled && version?.stage === 'draft' ? (
            <Button variant="primary" busy={busy} onClick={() => void promoteTo('test')}>
              Promote to test
            </Button>
          ) : compiled && version?.stage === 'test' ? (
            <>
              <Button busy={busy} onClick={() => void promoteTo('prod')}>
                Promote to prod
              </Button>
              <Link to="/run" className={buttonClass('primary')}>
                Start a run
              </Link>
            </>
          ) : compiled ? null : (
            <Button variant="primary" busy={busy} onClick={() => void saveAndCompile()}>
              Save and compile
            </Button>
          )}
        </div>
      </div>

      {draft.spec.metadata.description === undefined ? null : (
        <p className="soft reading">{draft.spec.metadata.description}</p>
      )}
      {start.draftedBy === undefined || version !== undefined ? null : (
        <p className="small soft">
          Drafted by the model <span className="mono">{start.draftedBy}</span>. Nothing drafted runs until you
          review it, save it and promote it.
        </p>
      )}

      <Flow
        label={`Workflow ${draft.spec.metadata.name}, ${draft.spec.steps.length} steps`}
        steps={toFlowSteps(draft.spec, issues)}
        selected={selected}
        onSelect={setSelected}
      />
      <p className="small soft">
        Circle: an agent proposes. Square: a fixed call. Diamond: a rule decides the path. Everything that is
        not a circle is deterministic. Choose a step to change it.
      </p>

      {failure === undefined ? null : (
        <ErrorNote what="The workflow could not be saved or compiled." error={failure} />
      )}
      {promote.error === undefined ? null : (
        <ErrorNote
          what="The version was not promoted."
          error={promote.error}
          message={
            mismatch === undefined ? undefined : variantMismatchWords(mismatch, variants.data?.variants ?? [])
          }
        />
      )}
      {hasErrors ? (
        <p className="note note--deny">
          This version does not compile. Nothing runs until the errors below are fixed.
        </p>
      ) : null}
      <IssueList draft={draft} issues={issues} onSelect={setSelected} />

      {compiled && version !== undefined ? <CompileResult version={version} /> : null}

      {step === undefined ? null : (
        <StepDrawer
          key={step.id}
          draft={draft}
          step={step}
          tools={tools.data?.tools ?? []}
          onApply={apply}
          onClose={() => setSelected(undefined)}
        />
      )}
      <Drawer open={showJson} title="Workflow Spec" onClose={() => setShowJson(false)}>
        <CodeBlock label="Spec (JSON)" code={JSON.stringify(draft.spec, null, 2)} />
        {Object.entries(draft.sops).map(([path, text]) => (
          <CodeBlock key={path} label={path} code={text} />
        ))}
      </Drawer>
    </div>
  );
}

function DescribeBox({ onDrafted }: { onDrafted: (response: AnyRouteResponse<'draftWorkflow'>) => void }) {
  const [description, setDescription] = useState('');
  const draft = useMutation('draftWorkflow');

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const response = await draft.run({ body: { description: description.trim() } });
    if (response !== undefined) {
      onDrafted(response);
    }
  };

  return (
    <form className="narrow" onSubmit={(event) => void submit(event)}>
      <TextArea
        label="Describe the task you repeat"
        hint="Two or three sentences: what arrives, what you check, what you do about it, and who should be told."
        placeholder="When a carrier sends a manifest, compare the container weights with the booking…"
        rows={5}
        value={description}
        maxLength={4000}
        required
        onChange={(event) => setDescription(event.target.value)}
      />
      {draft.error === undefined ? null : (
        <ErrorNote what="The workflow could not be drafted." error={draft.error} />
      )}
      <div>
        <Button variant="primary" type="submit" busy={draft.pending}>
          {draft.pending ? 'Drafting the workflow' : 'Draft the workflow'}
        </Button>
      </div>
      {draft.pending ? <Skeleton lines={3} /> : null}
    </form>
  );
}

interface SavedProps {
  name: string;
  /** The findings of the last compile in this session. The API returns them only when it saves or compiles. */
  findings: { ref: string; issues: readonly CompileIssue[] } | undefined;
  onSaved: OnSaved;
}

/**
 * The workflow at the version the address names (`?version=2`), else at its latest version. Another screen links
 * to a version so that its actions are at hand, even once a newer draft exists: Govern links to the version live
 * in test that the selected limit no longer holds back from prod.
 */
function Saved({ name, findings, onSaved }: SavedProps) {
  const [search] = useSearchParams();
  const asked = VersionNumberSchema.safeParse(Number(search.get('version') ?? undefined));
  const workflow = useRoute('getWorkflow', { params: { name } });
  const latest = workflow.data?.workflow.latestVersion;
  const shown = asked.success ? asked.data : latest;
  const version = useRoute(
    'getWorkflowVersion',
    shown === undefined ? null : { params: { name, version: shown } },
  );
  if (workflow.status === 'error') {
    return (
      <ErrorNote what="The workflow could not be loaded." error={workflow.error} onRetry={workflow.refetch} />
    );
  }
  return (
    <Async query={version} what="The workflow version" skeleton={<Skeleton block />}>
      {(data) => (
        <div className="stack">
          {latest === undefined || data.version.version === latest ? null : (
            <p className="note">
              This is version {data.version.version} of {name}; the latest is version {latest}.{' '}
              {data.version.stage === 'draft'
                ? ''
                : `Saving a change here makes a new version from this one, not from version ${latest}. `}
              <Link to={`/describe/${name}`}>Open the latest version</Link>
            </p>
          )}
          <Editor
            key={data.version.ref}
            start={{
              draft: data.draft,
              issues: findings?.ref === data.version.ref ? findings.issues : [],
              version: data.version,
            }}
            onSaved={onSaved}
          />
        </div>
      )}
    </Async>
  );
}

export function DescribeScreen() {
  const { name } = useParams();
  const navigate = useNavigate();
  const workflows = useRoute('listWorkflows', {});
  const [fresh, setFresh] = useState<AnyRouteResponse<'draftWorkflow'>>();
  const [describing, setDescribing] = useState(false);
  const list = workflows.data?.workflows ?? [];
  const open = name ?? (describing || fresh !== undefined ? undefined : list[0]?.name);
  const [findings, setFindings] = useState<SavedProps['findings']>();
  const onSaved: OnSaved = (version, issues) => {
    setFindings({ ref: version.ref, issues });
    setFresh(undefined);
    setDescribing(false);
    void navigate(`/describe/${version.name}`, { replace: true });
  };

  return (
    <Page title="Describe" lead={LEAD}>
      <Async query={workflows} what="Your workflows" skeleton={<Skeleton block />}>
        {() => (
          <>
            {list.length === 0 ? null : (
              <nav className="describe__picker" aria-label="Your workflows">
                {list.map((workflow) => (
                  <Link
                    key={workflow.name}
                    to={`/describe/${workflow.name}`}
                    className="describe__pick"
                    aria-current={workflow.name === open ? 'page' : undefined}
                    onClick={() => {
                      setFresh(undefined);
                      setDescribing(false);
                    }}
                  >
                    {workflow.name}
                  </Link>
                ))}
                <button
                  type="button"
                  className="describe__pick"
                  aria-current={open === undefined ? 'page' : undefined}
                  onClick={() => {
                    setFresh(undefined);
                    setDescribing(true);
                    void navigate('/describe');
                  }}
                >
                  Describe a new task
                </button>
              </nav>
            )}

            {fresh !== undefined ? (
              <Editor
                key="fresh"
                start={{
                  draft: fresh.draft,
                  issues: fresh.issues,
                  version: undefined,
                  draftedBy: fresh.modelId,
                }}
                onSaved={onSaved}
              />
            ) : open !== undefined ? (
              <Saved name={open} findings={findings} onSaved={onSaved} />
            ) : (
              <>
                <DescribeBox onDrafted={setFresh} />
                {list.length === 0 ? (
                  <EmptyState title="No workflow yet">
                    Describe one task above. The draft appears as a drawing you can change step by step;
                    nothing runs until you promote it.
                  </EmptyState>
                ) : null}
              </>
            )}
          </>
        )}
      </Async>
    </Page>
  );
}
