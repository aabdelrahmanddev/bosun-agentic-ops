import type { ContextAnswer } from '@bosun/contracts';
import { type FormEvent, useState } from 'react';
import { Link } from 'react-router';
import { useRoute } from '../../api/hooks.ts';
import { useServices } from '../../app/services.ts';
import { Button } from '../../ui/Button.tsx';
import { Card } from '../../ui/Card.tsx';
import { Field, TextArea } from '../../ui/Field.tsx';
import { formatDateTime } from '../../ui/format.ts';
import { EmptyState, ErrorNote, Skeleton } from '../../ui/States.tsx';

interface Asked {
  persona: string;
  status: 'loading' | 'ready' | 'error';
  answer?: ContextAnswer;
  error?: unknown;
}

function AnswerCard({ asked }: { asked: Asked }) {
  const title = `As ${asked.persona}`;
  if (asked.status === 'loading') {
    return (
      <Card title={title}>
        <Skeleton lines={4} />
      </Card>
    );
  }
  if (asked.status === 'error' || asked.answer === undefined) {
    return (
      <Card title={title}>
        <ErrorNote what="The context graph did not answer." error={asked.error} />
      </Card>
    );
  }
  const { answer } = asked;
  return (
    <Card title={title}>
      <p>{answer.answer}</p>
      {answer.withheld.length === 0 ? null : (
        <p className="note note--warn">
          <strong>Withheld from this persona:</strong> {answer.withheld.join(', ')}. The data layer removed
          these before the agent saw them.
        </p>
      )}
      <div className="stack-tight">
        <h3 className="caption">
          {answer.citations.length === 0 ? 'No source' : `Sources (${answer.citations.length})`}
        </h3>
        <ul className="plain-list">
          {answer.citations.map((citation) => (
            <li key={`${citation.source}-${citation.iri ?? ''}-${citation.excerpt ?? ''}`} className="quote">
              {citation.excerpt === undefined ? null : <>“{citation.excerpt}”</>}
              <cite>
                {citation.source}
                {citation.iri === undefined ? null : (
                  <>
                    {' · '}
                    <Link to={`/understand?element=${encodeURIComponent(citation.iri)}`}>{citation.iri}</Link>
                  </>
                )}
              </cite>
            </li>
          ))}
        </ul>
      </div>
      <p className="small soft">
        Ontology {answer.ref.ontologyVersion} · sources as of {formatDateTime(answer.ref.asOf)}
      </p>
    </Card>
  );
}

/** Ask the context graph as one persona, or as two side by side, to see what each is allowed to know. */
export function AskTab() {
  const { api, environment } = useServices();
  const me = useRoute('me', {});
  const own = me.data?.membership.persona ?? '';
  const [question, setQuestion] = useState('');
  const [persona, setPersona] = useState<string>();
  const [other, setOther] = useState('');
  const [asked, setAsked] = useState<readonly Asked[]>([]);
  const first = persona ?? own;
  const busy = asked.some((entry) => entry.status === 'loading');

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const personas = [first.trim(), other.trim()].filter(
      (value, index, all) => value !== '' && all.indexOf(value) === index,
    );
    if (question.trim() === '' || personas.length === 0) {
      return;
    }
    setAsked(personas.map((name) => ({ persona: name, status: 'loading' })));
    for (const name of personas) {
      const settle = (result: Omit<Asked, 'persona'>) =>
        setAsked((current) =>
          current.map((entry) => (entry.persona === name ? { persona: name, ...result } : entry)),
        );
      api.call('queryContext', { body: { environment, question: question.trim(), persona: name } }).then(
        (answer) => settle({ status: 'ready', answer }),
        (error: unknown) => settle({ status: 'error', error }),
      );
    }
  };

  return (
    <div className="stack-loose">
      <form className="narrow" onSubmit={submit}>
        <TextArea
          label="Ask what your company knows"
          hint="The answer comes from your connected sources and the approved ontology, with the sentence behind each statement."
          placeholder="What applies when a carrier's declared container weight differs from the booking?"
          value={question}
          maxLength={2000}
          required
          onChange={(event) => setQuestion(event.target.value)}
        />
        <div className="split-even">
          <Field
            label="Ask as"
            hint="A persona of your workspace."
            value={first}
            maxLength={24}
            required
            onChange={(event) => setPersona(event.target.value)}
          />
          <Field
            label="Compare with (optional)"
            hint="A second persona, to see what it is not shown."
            value={other}
            maxLength={24}
            onChange={(event) => setOther(event.target.value)}
          />
        </div>
        <div>
          <Button variant="primary" type="submit" busy={busy}>
            Ask
          </Button>
        </div>
      </form>

      {asked.length === 0 ? (
        <EmptyState title="No question asked yet">
          Ask the same question as two personas. The answers differ where the data layer withholds something,
          not because the prompt said so.
        </EmptyState>
      ) : (
        <section
          className={asked.length > 1 ? 'split-even' : 'narrow'}
          aria-label="Answers"
          aria-live="polite"
        >
          {asked.map((entry) => (
            <AnswerCard key={entry.persona} asked={entry} />
          ))}
        </section>
      )}
    </div>
  );
}
