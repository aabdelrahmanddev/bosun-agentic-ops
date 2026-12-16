import {
  type JsonObject,
  type JsonValue,
  type OntologyElement,
  OntologyElementSchema,
  type OntologyLayer,
} from '@bosun/contracts';
import { iriValues, literalOf, parseTurtle, RDF_TYPE, type Subject, type Term } from './turtle.ts';

/**
 * Turns the pack's core ontology and a tenant's extension files into registry elements, and an approved set of
 * elements back into Turtle for an ontology version. Classes and named individuals become entities, object and
 * datatype properties with a named domain and range become relationships, business rules become rules. The
 * bookkeeping vocabulary (provenance, annotations) is not an element.
 */

export interface LoadedElement {
  readonly element: OntologyElement;
  /** `ont:mapsToToolField` values: which tool argument or result field carries the element. */
  readonly toolFields: readonly string[];
}

const BOOKKEEPING = new Set([
  'ont:SourceReference',
  'ont:hasSource',
  'ont:sourceDocument',
  'ont:sourceSection',
  'ont:sourceSentence',
]);
const SKIPPED_TYPES = new Set(['owl:Ontology', 'owl:AnnotationProperty']);
/** Predicates that are not rule parameters. */
const NOT_PARAMETERS = new Set([
  RDF_TYPE,
  'rdfs:label',
  'rdfs:comment',
  'skos:prefLabel',
  'skos:altLabel',
  'skos:notation',
  'ont:statement',
  'ont:appliesTo',
  'ont:hasSource',
  'ont:mapsToToolField',
  'ont:packVersion',
  'ont:reviewedBy',
  'ont:reviewedOn',
]);

function termToJson(term: Term): JsonValue | undefined {
  switch (term.type) {
    case 'iri':
      return term.value;
    case 'literal':
      return term.value;
    case 'number':
      return term.value;
    case 'boolean':
      return term.value;
    case 'list': {
      const items = term.items.map(termToJson).filter((item) => item !== undefined);
      return items;
    }
    default:
      return undefined;
  }
}

function provenanceOf(subject: Subject, file: string, fallbackSentence: string) {
  const [source] = (subject.properties.get('ont:hasSource') ?? []).flatMap((term) =>
    term.type === 'blank' ? [term.properties] : [],
  );
  if (source === undefined) return { document: file, sentence: fallbackSentence };
  const document = literalOf(source, 'ont:sourceDocument') ?? file;
  const section = literalOf(source, 'ont:sourceSection');
  return {
    document: section === undefined ? document : `${document} §${section}`,
    sentence: literalOf(source, 'ont:sourceSentence') ?? fallbackSentence,
  };
}

function localName(iri: string): string {
  return iri.slice(iri.indexOf(':') + 1);
}

/** Reads one Turtle file into elements of one layer, all approved (they are the reviewed state of that file). */
export function elementsFromTurtle(text: string, file: string, layer: OntologyLayer): LoadedElement[] {
  const subjects = parseTurtle(text);
  const declaredClasses = new Set(
    subjects
      .filter((subject) => iriValues(subject.properties, RDF_TYPE).includes('owl:Class'))
      .map((s) => s.iri),
  );
  const elements: LoadedElement[] = [];
  for (const subject of subjects) {
    if (subject.iri.includes('://') || BOOKKEEPING.has(subject.iri)) continue;
    const types = iriValues(subject.properties, RDF_TYPE);
    if (types.length === 0 || types.some((type) => SKIPPED_TYPES.has(type))) continue;
    const label = (literalOf(subject.properties, 'rdfs:label') ?? localName(subject.iri)).slice(0, 120);
    const description = literalOf(subject.properties, 'rdfs:comment')?.slice(0, 2000);
    const statement = literalOf(subject.properties, 'ont:statement');
    const reviewedOn = literalOf(subject.properties, 'ont:reviewedOn');
    const base = {
      iri: subject.iri,
      label,
      ...(description === undefined ? {} : { description }),
      layer,
      provenance: provenanceOf(subject, file, statement ?? description ?? label),
      review: {
        state: 'approved' as const,
        ...(reviewedOn === undefined ? {} : { reviewedAt: `${reviewedOn}T00:00:00.000Z` }),
      },
    };
    let candidate: unknown;
    if (types.includes('ont:BusinessRule')) {
      const parameters: JsonObject = {};
      for (const [predicate, terms] of subject.properties) {
        if (NOT_PARAMETERS.has(predicate)) continue;
        const values = terms.map(termToJson).filter((value) => value !== undefined);
        const [first] = values;
        if (first === undefined) continue;
        parameters[localName(predicate)] = values.length === 1 ? first : values;
      }
      candidate = {
        ...base,
        kind: 'rule',
        statement: (statement ?? description ?? label).slice(0, 2000),
        appliesTo: iriValues(subject.properties, 'ont:appliesTo'),
        ...(Object.keys(parameters).length === 0 ? {} : { parameters }),
      };
    } else if (types.includes('owl:ObjectProperty') || types.includes('owl:DatatypeProperty')) {
      const [from] = iriValues(subject.properties, 'rdfs:domain');
      const [to] = iriValues(subject.properties, 'rdfs:range');
      // A property whose domain is an anonymous union has no single "from"; it stays out of the element list.
      if (from === undefined || to === undefined) continue;
      candidate = { ...base, kind: 'relationship', from, to };
    } else if (
      types.includes('owl:Class') ||
      types.some((type) => declaredClasses.has(type) || type.startsWith('ont:'))
    ) {
      candidate = { ...base, kind: 'entity' };
    } else {
      continue;
    }
    const parsed = OntologyElementSchema.safeParse(candidate);
    if (!parsed.success) {
      throw new Error(
        `${file}: element ${subject.iri} does not fit the ontology element schema: ${parsed.error.message}`,
      );
    }
    const toolFields = (subject.properties.get('ont:mapsToToolField') ?? []).flatMap((term) =>
      term.type === 'literal' ? [term.value] : [],
    );
    elements.push({ element: parsed.data, toolFields });
  }
  return elements;
}

// --- Export ------------------------------------------------------------------------------------------------

const STANDARD_PREFIXES: Readonly<Record<string, string>> = {
  rdf: 'http://www.w3.org/1999/02/22-rdf-syntax-ns#',
  rdfs: 'http://www.w3.org/2000/01/rdf-schema#',
  owl: 'http://www.w3.org/2002/07/owl#',
  skos: 'http://www.w3.org/2004/02/skos/core#',
  xsd: 'http://www.w3.org/2001/XMLSchema#',
  ont: 'https://bosun.example/ontology/freight#',
  hf: 'https://bosun.example/tenants/hanse/ontology#',
};

function quote(text: string): string {
  return `"${text.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('\n', '\\n')}"`;
}

function literal(value: JsonValue): string {
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (typeof value === 'string') return /^[a-z][a-z0-9-]*:[A-Za-z]/.test(value) ? value : quote(value);
  if (Array.isArray(value)) return `( ${value.map(literal).join(' ')} )`;
  return quote(JSON.stringify(value));
}

/**
 * The Turtle of an ontology version: every element in IRI order, with its label, description, provenance and
 * review state, so that the same approved set always gives the same text and the same hash.
 */
export function elementsToTurtle(
  tenantId: string,
  ref: string,
  elements: readonly OntologyElement[],
): string {
  const sorted = [...elements].sort((left, right) =>
    left.iri < right.iri ? -1 : left.iri > right.iri ? 1 : 0,
  );
  const prefixes = new Map<string, string>(Object.entries(STANDARD_PREFIXES));
  for (const element of sorted) {
    const prefix = element.iri.includes('://') ? undefined : element.iri.slice(0, element.iri.indexOf(':'));
    if (prefix !== undefined && !prefixes.has(prefix)) {
      prefixes.set(prefix, `https://bosun.example/tenants/${tenantId}/ontology/${prefix}#`);
    }
  }
  const lines = [...prefixes.entries()]
    .sort(([left], [right]) => (left < right ? -1 : 1))
    .map(([prefix, iri]) => `@prefix ${prefix}: <${iri}> .`);
  lines.push('', `# ${ref}: ${sorted.length} approved elements.`, '');
  for (const element of sorted) {
    const type =
      element.kind === 'rule'
        ? 'ont:BusinessRule'
        : element.kind === 'relationship'
          ? 'owl:ObjectProperty'
          : 'owl:Class';
    const properties = [`a ${type}`, `rdfs:label ${quote(element.label)}@en`];
    if (element.description !== undefined) properties.push(`rdfs:comment ${quote(element.description)}@en`);
    if (element.kind === 'relationship')
      properties.push(`rdfs:domain ${element.from}`, `rdfs:range ${element.to}`);
    if (element.kind === 'rule') {
      properties.push(`ont:statement ${quote(element.statement)}@en`);
      properties.push(`ont:appliesTo ${element.appliesTo.join(' , ')}`);
      for (const [key, value] of Object.entries(element.parameters ?? {}).sort(([a], [b]) =>
        a < b ? -1 : 1,
      )) {
        properties.push(`ont:${key} ${literal(value)}`);
      }
    }
    properties.push(
      `ont:hasSource [ a ont:SourceReference ; ont:sourceDocument ${quote(element.provenance.document)} ; ont:sourceSentence ${quote(element.provenance.sentence)} ]`,
    );
    lines.push(`${element.iri.includes('://') ? `<${element.iri}>` : element.iri}`);
    lines.push(`    ${properties.join(' ;\n    ')} .`, '');
  }
  return lines.join('\n');
}
