import type { OntologyElement, RouteResponse } from '@bosun/contracts';
import { useMemo, useState } from 'react';
import { useSearchParams } from 'react-router';
import { useMutation, useRoute } from '../../api/hooks.ts';
import { usePersonName } from '../../app/people.ts';
import { Button } from '../../ui/Button.tsx';
import { Card } from '../../ui/Card.tsx';
import { Field, TextArea } from '../../ui/Field.tsx';
import { formatDateTime, shortHash } from '../../ui/format.ts';
import { Graph } from '../../ui/Graph.tsx';
import { Stamp } from '../../ui/Stamp.tsx';
import { Async, EmptyState, ErrorNote, Skeleton } from '../../ui/States.tsx';
import { Table } from '../../ui/Table.tsx';
import { useToast } from '../../ui/Toast.tsx';
import { neighbourhood } from './neighbourhood.ts';
import './Understand.css';

type Elements = RouteResponse<'listOntologyElements'>['elements'];
type Versions = RouteResponse<'listOntologyVersions'>['versions'];

const KIND_WORD = { entity: 'Entity', relationship: 'Relationship', rule: 'Rule' } as const;

const needsReview = (element: OntologyElement) =>
  element.layer === 'extension' && element.review.state === 'proposed';

/** The element to open first: something waiting for the expert, else a rule, else anything. */
function firstElement(elements: Elements): OntologyElement | undefined {
  return elements.find(needsReview) ?? elements.find((element) => element.kind === 'rule') ?? elements[0];
}

function ElementList({
  elements,
  selected,
  onSelect,
}: {
  elements: Elements;
  selected: string | undefined;
  onSelect: (iri: string) => void;
}) {
  const [filter, setFilter] = useState('');
  const groups = useMemo(() => {
    const wanted = filter.trim().toLowerCase();
    const shown = elements.filter((element) => wanted === '' || element.label.toLowerCase().includes(wanted));
    return [
      { title: 'Needs your review', items: shown.filter(needsReview) },
      {
        title: 'Your additions',
        items: shown.filter((element) => element.layer === 'extension' && !needsReview(element)),
      },
      { title: 'Core, from the pack (locked)', items: shown.filter((element) => element.layer === 'core') },
    ].filter((group) => group.items.length > 0);
  }, [elements, filter]);

  return (
    <nav className="onto__list" aria-label="Ontology elements">
      <Field
        label="Find an element"
        type="search"
        value={filter}
        onChange={(event) => setFilter(event.target.value)}
      />
      <div className="onto__groups">
        {groups.length === 0 ? <p className="soft small">No element has that name.</p> : null}
        {groups.map((group) => (
          <section key={group.title} className="stack-tight">
            <h3 className="caption">{group.title}</h3>
            <ul>
              {group.items.map((element) => (
                <li key={element.iri}>
                  <button
                    type="button"
                    className="onto__item"
                    aria-current={element.iri === selected ? 'true' : undefined}
                    onClick={() => onSelect(element.iri)}
                  >
                    <span>{element.label}</span>
                    <span className="small soft">{KIND_WORD[element.kind]}</span>
                  </button>
                </li>
              ))}
            </ul>
          </section>
        ))}
      </div>
    </nav>
  );
}

function ReviewStamp({ element }: { element: OntologyElement }) {
  if (element.layer === 'core') {
    return (
      <Stamp
        kind="neutral"
        label="Core · locked"
        title="Part of the pack. Reviewed by the pack's domain expert."
      />
    );
  }
  if (element.review.state === 'approved') {
    return <Stamp kind="allowed" label={element.review.edited === true ? 'Approved, edited' : 'Approved'} />;
  }
  return element.review.state === 'rejected' ? (
    <Stamp kind="blocked" label="Rejected" />
  ) : (
    <Stamp kind="waiting" label="Needs review" />
  );
}

interface Edit {
  label: string;
  description: string;
  statement: string;
}

interface ElementDetailProps {
  element: OntologyElement;
  /** The label of another element, for the two ends of a relationship. */
  labelOf: (iri: string) => string;
  onSelect: (iri: string) => void;
}

function ElementDetail({ element, labelOf, onSelect }: ElementDetailProps) {
  const notify = useToast();
  const personName = usePersonName();
  const review = useMutation('reviewOntologyElement', ['listOntologyElements']);
  const original: Edit = {
    label: element.label,
    description: element.description ?? '',
    statement: element.kind === 'rule' ? element.statement : '',
  };
  const [edit, setEdit] = useState<Edit>();
  const reviewable = needsReview(element);

  const decide = async (verdict: 'approve' | 'reject') => {
    const changes =
      edit === undefined || verdict === 'reject'
        ? {}
        : {
            ...(edit.label !== original.label ? { label: edit.label } : {}),
            ...(edit.description !== original.description ? { description: edit.description } : {}),
            ...(element.kind === 'rule' && edit.statement !== original.statement
              ? { statement: edit.statement }
              : {}),
          };
    const done = await review.run({
      body: { iri: element.iri, verdict, ...(Object.keys(changes).length > 0 ? { edit: changes } : {}) },
    });
    if (done !== undefined) {
      setEdit(undefined);
      notify(
        verdict === 'approve' ? `${done.element.label} is approved.` : `${done.element.label} is rejected.`,
      );
    }
  };

  return (
    <Card title={element.label} aside={<ReviewStamp element={element} />}>
      <p className="caption">
        {KIND_WORD[element.kind]} · {element.iri}
      </p>
      {edit === undefined ? (
        <>
          {element.kind === 'rule' ? <p className="statement">{element.statement}</p> : null}
          {element.description === undefined ? null : <p className="soft">{element.description}</p>}
        </>
      ) : (
        <div className="stack">
          <Field
            label="Name"
            value={edit.label}
            maxLength={120}
            onChange={(event) => setEdit({ ...edit, label: event.target.value })}
          />
          {element.kind === 'rule' ? (
            <TextArea
              label="The rule, in plain language"
              hint="Agents read this sentence; a rule step evaluates its parameters."
              value={edit.statement}
              maxLength={2000}
              onChange={(event) => setEdit({ ...edit, statement: event.target.value })}
            />
          ) : null}
          <TextArea
            label="Description"
            value={edit.description}
            maxLength={2000}
            onChange={(event) => setEdit({ ...edit, description: event.target.value })}
          />
        </div>
      )}

      {element.kind === 'relationship' ? (
        <p>
          <button type="button" className="btn btn--link" onClick={() => onSelect(element.from)}>
            {labelOf(element.from)}
          </button>{' '}
          → {element.label} →{' '}
          <button type="button" className="btn btn--link" onClick={() => onSelect(element.to)}>
            {labelOf(element.to)}
          </button>
        </p>
      ) : null}

      {element.kind === 'rule' && element.parameters !== undefined ? (
        <dl className="facts">
          {Object.entries(element.parameters).map(([name, value]) => (
            <div key={name}>
              <dt>{name}</dt>
              <dd>{typeof value === 'string' ? value : JSON.stringify(value)}</dd>
            </div>
          ))}
        </dl>
      ) : null}

      <blockquote className="quote">
        “{element.provenance.sentence}”<cite>Source: {element.provenance.document}</cite>
      </blockquote>

      {element.review.reviewedBy === undefined ? null : (
        <p className="small soft">
          Reviewed by {personName(element.review.reviewedBy)}
          {element.review.reviewedAt === undefined ? '' : ` on ${formatDateTime(element.review.reviewedAt)}`}.
        </p>
      )}

      {element.layer === 'core' ? (
        <p className="note">
          Part of the pack's core, reviewed by the pack's domain expert. Policies and templates rely on it, so
          it cannot be changed here.
        </p>
      ) : null}

      {review.error === undefined ? null : (
        <ErrorNote what="The review could not be recorded." error={review.error} />
      )}

      {reviewable ? (
        <div className="row">
          <Button variant="primary" busy={review.pending} onClick={() => void decide('approve')}>
            {edit === undefined ? 'Approve' : 'Approve with your edit'}
          </Button>
          {edit === undefined ? (
            <Button onClick={() => setEdit(original)}>Edit</Button>
          ) : (
            <Button onClick={() => setEdit(undefined)}>Discard edit</Button>
          )}
          <Button variant="danger" disabled={review.pending} onClick={() => void decide('reject')}>
            Reject
          </Button>
        </div>
      ) : null}
    </Card>
  );
}

function VersionHistory({ versions }: { versions: Versions }) {
  const notify = useToast();
  const personName = usePersonName();
  const publish = useMutation('publishOntologyVersion', ['listOntologyVersions']);
  const promote = useMutation('promoteOntologyVersion', ['listOntologyVersions']);

  return (
    <section className="section" aria-labelledby="versions-title">
      <div className="section__head">
        <h2 className="section-title" id="versions-title">
          Versions
        </h2>
        <Button
          busy={publish.pending}
          onClick={() =>
            void publish
              .run({})
              .then((done) =>
                done === undefined
                  ? undefined
                  : notify(`${done.version.ref} is frozen and uploading to the test graph.`),
              )
          }
        >
          Freeze approved elements as a new version
        </Button>
      </div>
      {publish.error === undefined ? null : (
        <ErrorNote what="The version could not be frozen." error={publish.error} />
      )}
      {promote.error === undefined ? null : (
        <ErrorNote what="The version could not be promoted." error={promote.error} />
      )}
      {versions.length === 0 ? (
        <EmptyState title="No version yet">
          Approve the elements that need your review, then freeze them as the first version. Workflows pin a
          version, so later edits never change a workflow that is already running.
        </EmptyState>
      ) : (
        <Table
          caption="Ontology versions, newest first"
          rows={versions}
          rowKey={(version) => version.ref}
          columns={[
            { header: 'Version', cell: (version) => <strong>{version.ref}</strong> },
            { header: 'Elements', cell: (version) => version.elementCount, numeric: true },
            {
              header: 'Approved',
              cell: (version) => `${formatDateTime(version.approvedAt)} by ${personName(version.approvedBy)}`,
            },
            {
              header: 'Hash',
              cell: (version) => (
                <span className="mono" title={version.turtleHash}>
                  {shortHash(version.turtleHash)}
                </span>
              ),
            },
            {
              header: 'Test graph',
              cell: (version) =>
                version.uploadedAt.test === undefined
                  ? 'Not uploaded'
                  : formatDateTime(version.uploadedAt.test),
            },
            {
              header: 'Prod graph',
              cell: (version) =>
                version.uploadedAt.prod !== undefined ? (
                  formatDateTime(version.uploadedAt.prod)
                ) : version.uploadedAt.test === undefined ? (
                  'Not uploaded'
                ) : (
                  <Button
                    busy={promote.pending}
                    onClick={() =>
                      void promote
                        .run({ params: { version: version.version } })
                        .then((done) =>
                          done === undefined
                            ? undefined
                            : notify(`${done.version.ref} is uploading to the prod graph.`),
                        )
                    }
                  >
                    Promote to prod
                  </Button>
                ),
            },
          ]}
        />
      )}
    </section>
  );
}

export function OntologyTab() {
  const elements = useRoute('listOntologyElements', {});
  const versions = useRoute('listOntologyVersions', {});
  const [search, setSearch] = useSearchParams();
  const wanted = search.get('element') ?? undefined;
  const select = (iri: string) =>
    setSearch((current) => {
      const next = new URLSearchParams(current);
      next.set('element', iri);
      return next;
    });

  return (
    <div className="stack-loose">
      <Async query={elements} what="The ontology" skeleton={<Skeleton block />}>
        {({ elements: list }) => {
          const selected = list.find((element) => element.iri === wanted) ?? firstElement(list);
          const around = selected === undefined ? undefined : neighbourhood(list, selected.iri);
          if (selected === undefined || around === undefined) {
            return (
              <EmptyState title="The ontology is empty">
                Connect a document source or a table source on the Connect stage. Bosun drafts the entities
                and rules it finds, and you review them here.
              </EmptyState>
            );
          }
          return (
            <div className="onto">
              <ElementList elements={list} selected={selected.iri} onSelect={select} />
              <div className="stack">
                <Graph center={around.center} links={around.links} onSelect={select} />
                <ElementDetail
                  key={selected.iri}
                  element={selected}
                  labelOf={(iri) => list.find((element) => element.iri === iri)?.label ?? iri}
                  onSelect={select}
                />
              </div>
            </div>
          );
        }}
      </Async>
      <Async query={versions} what="The versions" skeleton={<Skeleton lines={2} />}>
        {(data) => <VersionHistory versions={data.versions} />}
      </Async>
    </div>
  );
}
