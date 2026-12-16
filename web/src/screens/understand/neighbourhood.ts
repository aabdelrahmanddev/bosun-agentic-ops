import type { OntologyElement } from '@bosun/contracts';
import type { GraphLink, GraphNode } from '../../ui/Graph.tsx';

/** `ont:ReweighFee` reads "ReweighFee" when the element behind the IRI is not in the list. */
function localName(iri: string): string {
  const at = Math.max(iri.lastIndexOf(':'), iri.lastIndexOf('#'), iri.lastIndexOf('/'));
  return iri.slice(at + 1);
}

/** The two or three words under a node's kind: where the element comes from and whether it needs a person. */
export function elementNote(element: OntologyElement): string {
  if (element.layer === 'core') {
    return 'core, locked';
  }
  return element.review.state === 'proposed' ? 'needs review' : `yours, ${element.review.state}`;
}

function nodeOf(element: OntologyElement): GraphNode {
  return { id: element.iri, label: element.label, kind: element.kind, note: elementNote(element) };
}

export interface Neighbourhood {
  center: GraphNode;
  links: GraphLink[];
}

/**
 * What one element touches, and nothing further: an entity's relationships and the rules about it, a
 * relationship's two ends, a rule's entities. This is the whole graph the screen ever draws.
 */
export function neighbourhood(elements: readonly OntologyElement[], iri: string): Neighbourhood | undefined {
  const byIri = new Map(elements.map((element) => [element.iri, element]));
  const center = byIri.get(iri);
  if (center === undefined) {
    return undefined;
  }
  const node = (target: string): GraphNode => {
    const element = byIri.get(target);
    return element === undefined
      ? { id: target, label: localName(target), kind: 'entity', note: 'not in this version' }
      : nodeOf(element);
  };

  const links: GraphLink[] = [];
  if (center.kind === 'relationship') {
    // Drawn left to right: where it starts, the relationship, where it ends. The arrows say the rest.
    links.push({ node: node(center.from), relation: '', direction: 'in' });
    links.push({ node: node(center.to), relation: '', direction: 'out' });
  } else if (center.kind === 'rule') {
    for (const target of center.appliesTo) {
      links.push({ node: node(target), relation: 'applies to', direction: 'out' });
    }
  } else {
    for (const element of elements) {
      if (element.kind === 'relationship' && element.from === iri) {
        links.push({
          node: node(element.to),
          relation: element.label,
          direction: 'out',
          relationId: element.iri,
        });
      } else if (element.kind === 'relationship' && element.to === iri) {
        links.push({
          node: node(element.from),
          relation: element.label,
          direction: 'in',
          relationId: element.iri,
        });
      } else if (element.kind === 'rule' && element.appliesTo.includes(iri)) {
        links.push({ node: nodeOf(element), relation: 'applies to', direction: 'in' });
      }
    }
  }
  return { center: nodeOf(center), links };
}
