import './Graph.css';

export type GraphNodeKind = 'entity' | 'relationship' | 'rule';

export interface GraphNode {
  id: string;
  label: string;
  kind: GraphNodeKind;
  /** One or two words under the kind: "core, locked", "needs review". */
  note: string;
}

export interface GraphLink {
  node: GraphNode;
  /** How the neighbour relates to the centre: "belongs to", "applies to". Empty for the two ends of a relationship. */
  relation: string;
  /** `out`: from the centre to the neighbour. `in`: from the neighbour to the centre. */
  direction: 'out' | 'in';
  /** When the relation is itself an element, its id: the label on the line then opens it. */
  relationId?: string;
}

export interface GraphProps {
  center: GraphNode;
  links: readonly GraphLink[];
  onSelect: (id: string) => void;
}

/** More neighbours than this are listed under the graph instead of drawn: the point is focus, not coverage. */
export const MAX_DRAWN = 8;

const KIND_WORD: Record<GraphNodeKind, string> = {
  entity: 'Entity',
  relationship: 'Relationship',
  rule: 'Rule',
};

/**
 * Position of neighbour `index` of `count` on an ellipse around the centre, in percent of the frame. Two
 * neighbours sit left and right, the first on the left, so that a relationship reads from its start to its end.
 */
function place(index: number, count: number): { x: number; y: number } {
  // One or two neighbours sit on one row with the centre, so the frame can be one row tall.
  const angle = count <= 2 ? Math.PI * (1 + index) : -Math.PI / 2 + (index * 2 * Math.PI) / count;
  return { x: 50 + 34 * Math.cos(angle), y: 50 + 34 * Math.sin(angle) };
}

/** The words on a line, with an arrow that points the way the relation runs on the drawing. */
function relationText(link: GraphLink, x: number, y: number): string {
  const awayFromCentre = link.direction === 'out';
  if (Math.abs(x - 50) < 1) {
    return `${(y < 50) === awayFromCentre ? '↑' : '↓'} ${link.relation}`.trim();
  }
  return x > 50 === awayFromCentre ? `${link.relation} →`.trim() : `← ${link.relation}`.trim();
}

/** The frame is as tall as its drawing needs: one row for up to two neighbours, a ring for more. */
function frameSize(count: number): 'row' | 'ring' | 'wide-ring' {
  return count <= 2 ? 'row' : count <= 4 ? 'ring' : 'wide-ring';
}

const linkKey = (link: GraphLink) => `${link.node.id}:${link.relation}:${link.direction}`;

/** How a neighbour relates to the centre, as a sentence for a screen reader. */
function spokenLink(center: GraphNode, link: GraphLink): string {
  if (link.relation === '') {
    return link.direction === 'in' ? `${center.label} starts here` : `${center.label} ends here`;
  }
  return link.direction === 'out'
    ? `${center.label} ${link.relation} this`
    : `this ${link.relation} ${center.label}`;
}

function NodeFace({ node }: { node: GraphNode }) {
  return (
    <>
      <span className="graph__kind">
        {KIND_WORD[node.kind]} · {node.note}
      </span>
      <span className="graph__label">{node.label}</span>
    </>
  );
}

/**
 * The neighbourhood of one ontology element: the element in the middle and what it touches around it.
 * Clicking a neighbour makes it the centre. Kinds differ in outline as well as in word.
 */
export function Graph({ center, links, onSelect }: GraphProps) {
  const drawn = links.slice(0, MAX_DRAWN);
  const rest = links.slice(MAX_DRAWN);
  return (
    <figure className="graph">
      <figcaption className="sr-only">
        {center.label} and the {links.length} elements it is connected to. Choose one to move to it.
      </figcaption>
      <div className={`graph__frame graph__frame--${frameSize(drawn.length)}`}>
        <svg className="graph__edges" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
          {drawn.map((link, index) => {
            const { x, y } = place(index, drawn.length);
            return <line key={linkKey(link)} x1="50" y1="50" x2={x} y2={y} />;
          })}
        </svg>
        {drawn.map((link, index) => {
          const { x, y } = place(index, drawn.length);
          const style = { left: `${(50 + x) / 2}%`, top: `${(50 + y) / 2}%` };
          const text = relationText(link, x, y);
          const { relationId } = link;
          return relationId === undefined ? (
            <span key={linkKey(link)} className="graph__relation" style={style} aria-hidden="true">
              {text}
            </span>
          ) : (
            <button
              key={linkKey(link)}
              type="button"
              className="graph__relation graph__relation--element"
              style={style}
              onClick={() => onSelect(relationId)}
            >
              {text}
              <span className="sr-only">, relationship</span>
            </button>
          );
        })}
        <div className={`graph__node graph__node--center graph__node--${center.kind}`} aria-current="true">
          <NodeFace node={center} />
        </div>
        {drawn.map((link, index) => {
          const { x, y } = place(index, drawn.length);
          return (
            <button
              key={linkKey(link)}
              type="button"
              className={`graph__node graph__node--${link.node.kind}`}
              style={{ left: `${x}%`, top: `${y}%` }}
              onClick={() => onSelect(link.node.id)}
            >
              <NodeFace node={link.node} />
              <span className="sr-only">, {spokenLink(center, link)}</span>
            </button>
          );
        })}
        {links.length === 0 ? (
          <p className="graph__alone">Nothing is connected to this element yet.</p>
        ) : null}
      </div>
      {rest.length === 0 ? null : (
        <ul className="graph__rest" aria-label="More connected elements">
          {rest.map((link) => (
            <li key={linkKey(link)}>
              <button type="button" className="btn btn--link" onClick={() => onSelect(link.node.id)}>
                {link.node.label}
              </button>
            </li>
          ))}
        </ul>
      )}
    </figure>
  );
}
