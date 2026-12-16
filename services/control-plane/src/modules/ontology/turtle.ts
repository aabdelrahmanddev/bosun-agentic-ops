/**
 * A reader for the subset of Turtle the pack and tenant ontologies use (no new dependency): `@prefix`, IRIs in
 * angle brackets, prefixed names, `a`, string literals with a language tag or a datatype, integers and decimals,
 * booleans, predicate lists with `;`, object lists with `,`, blank nodes `[ ... ]` and collections `( ... )`.
 * Prefixed names are kept compact (`ont:Shipment`), which is how specs and the registry name elements.
 * Anything outside the subset is an error with a line number, never a silent skip.
 */

export type Term =
  | { readonly type: 'iri'; readonly value: string }
  | { readonly type: 'literal'; readonly value: string; readonly datatype?: string; readonly lang?: string }
  | { readonly type: 'number'; readonly value: number }
  | { readonly type: 'boolean'; readonly value: boolean }
  | { readonly type: 'blank'; readonly properties: ReadonlyMap<string, readonly Term[]> }
  | { readonly type: 'list'; readonly items: readonly Term[] };

export interface Subject {
  readonly iri: string;
  readonly properties: ReadonlyMap<string, readonly Term[]>;
}

export const RDF_TYPE = 'rdf:type';

type Token =
  | { kind: 'iri'; value: string; line: number }
  | { kind: 'name'; value: string; line: number }
  | { kind: 'string'; value: string; line: number }
  | { kind: 'number'; value: number; line: number }
  | { kind: 'punct'; value: string; line: number }
  | { kind: 'directive'; value: string; line: number }
  | { kind: 'lang'; value: string; line: number }
  | { kind: 'datatype'; line: number };

export class TurtleError extends Error {
  constructor(message: string, line: number) {
    super(`Turtle, line ${line}: ${message}`);
    this.name = 'TurtleError';
  }
}

function tokenize(text: string): Token[] {
  const tokens: Token[] = [];
  let index = 0;
  let line = 1;
  const peek = (offset = 0) => text.charAt(index + offset);
  while (index < text.length) {
    const char = peek();
    if (char === '\n') {
      line += 1;
      index += 1;
    } else if (/\s/.test(char)) {
      index += 1;
    } else if (char === '#') {
      while (index < text.length && peek() !== '\n') index += 1;
    } else if (char === '<') {
      const end = text.indexOf('>', index);
      if (end < 0) throw new TurtleError('unterminated IRI', line);
      tokens.push({ kind: 'iri', value: text.slice(index + 1, end), line });
      index = end + 1;
    } else if (char === '"') {
      let value = '';
      index += 1;
      while (peek() !== '"') {
        if (index >= text.length || peek() === '\n') throw new TurtleError('unterminated string', line);
        if (peek() === '\\') {
          const escaped = peek(1);
          value += escaped === 'n' ? '\n' : escaped === 't' ? '\t' : escaped;
          index += 2;
        } else {
          value += peek();
          index += 1;
        }
      }
      index += 1;
      tokens.push({ kind: 'string', value, line });
      if (peek() === '@') {
        const match = /^@([A-Za-z]+(?:-[A-Za-z0-9]+)*)/.exec(text.slice(index));
        if (match?.[1] === undefined) throw new TurtleError('bad language tag', line);
        tokens.push({ kind: 'lang', value: match[1], line });
        index += match[0].length;
      } else if (peek() === '^' && peek(1) === '^') {
        tokens.push({ kind: 'datatype', line });
        index += 2;
      }
    } else if (char === '@') {
      const match = /^@([a-z]+)/.exec(text.slice(index));
      if (match?.[1] === undefined) throw new TurtleError('bad directive', line);
      tokens.push({ kind: 'directive', value: match[1], line });
      index += match[0].length;
    } else if ('.;,[]()'.includes(char)) {
      // A "." directly followed by a digit belongs to a decimal; handled with numbers below.
      tokens.push({ kind: 'punct', value: char, line });
      index += 1;
    } else if (/[-+0-9]/.test(char)) {
      const match = /^[-+]?\d+(?:\.\d+)?/.exec(text.slice(index));
      if (match === null) throw new TurtleError(`unexpected "${char}"`, line);
      tokens.push({ kind: 'number', value: Number(match[0]), line });
      index += match[0].length;
    } else {
      const match =
        /^[A-Za-z_][A-Za-z0-9_-]*:(?:[A-Za-z0-9_](?:[A-Za-z0-9_.-]*[A-Za-z0-9_-])?)?|^[A-Za-z]+/.exec(
          text.slice(index),
        );
      if (match === null) throw new TurtleError(`unexpected "${char}"`, line);
      tokens.push({ kind: 'name', value: match[0], line });
      index += match[0].length;
    }
  }
  return tokens;
}

function isPunct(token: Token | undefined, value: string): boolean {
  return token?.kind === 'punct' && token.value === value;
}

/** Parses a Turtle document into its subjects, in document order. Blank-node subjects are not supported. */
export function parseTurtle(text: string): Subject[] {
  const tokens = tokenize(text);
  const prefixes = new Map<string, string>();
  const subjects: Subject[] = [];
  let position = 0;

  const next = (): Token => {
    const token = tokens[position];
    if (token === undefined) throw new TurtleError('unexpected end of document', tokens.at(-1)?.line ?? 0);
    position += 1;
    return token;
  };
  const peekToken = (): Token | undefined => tokens[position];
  const expect = (value: string) => {
    const token = next();
    if (token.kind !== 'punct' || token.value !== value) {
      throw new TurtleError(`expected "${value}"`, token.line);
    }
  };

  const resource = (token: Token): string => {
    if (token.kind === 'iri') return token.value;
    if (token.kind === 'name') {
      if (token.value === 'a') return RDF_TYPE;
      const colon = token.value.indexOf(':');
      if (colon < 0 || !prefixes.has(token.value.slice(0, colon))) {
        throw new TurtleError(`unknown prefix in "${token.value}"`, token.line);
      }
      return token.value;
    }
    throw new TurtleError('expected an IRI or a prefixed name', token.line);
  };

  const object = (): Term => {
    const token = next();
    if (token.kind === 'string') {
      const after = peekToken();
      if (after?.kind === 'lang') {
        position += 1;
        return { type: 'literal', value: token.value, lang: after.value };
      }
      if (after?.kind === 'datatype') {
        position += 1;
        return { type: 'literal', value: token.value, datatype: resource(next()) };
      }
      return { type: 'literal', value: token.value };
    }
    if (token.kind === 'number') return { type: 'number', value: token.value };
    if (token.kind === 'name' && (token.value === 'true' || token.value === 'false')) {
      return { type: 'boolean', value: token.value === 'true' };
    }
    if (token.kind === 'punct' && token.value === '[') {
      const properties = predicateObjects(']');
      expect(']');
      return { type: 'blank', properties };
    }
    if (token.kind === 'punct' && token.value === '(') {
      const items: Term[] = [];
      while (!isPunct(peekToken(), ')')) items.push(object());
      expect(')');
      return { type: 'list', items };
    }
    return { type: 'iri', value: resource(token) };
  };

  const predicateObjects = (closing: string): Map<string, Term[]> => {
    const properties = new Map<string, Term[]>();
    for (;;) {
      const ahead = peekToken();
      if (ahead?.kind === 'punct' && ahead.value === closing) return properties;
      const predicate = resource(next());
      const objects = properties.get(predicate) ?? [];
      objects.push(object());
      while (isPunct(peekToken(), ',')) {
        position += 1;
        objects.push(object());
      }
      properties.set(predicate, objects);
      const separator = peekToken();
      if (separator?.kind === 'punct' && separator.value === ';') {
        position += 1;
        // A trailing ";" before the end of the list is allowed.
        continue;
      }
      return properties;
    }
  };

  while (position < tokens.length) {
    const token = next();
    if (token.kind === 'directive') {
      if (token.value !== 'prefix')
        throw new TurtleError(`unsupported directive @${token.value}`, token.line);
      const name = next();
      const iri = next();
      if (name.kind !== 'name' || !name.value.endsWith(':') || iri.kind !== 'iri') {
        throw new TurtleError('malformed @prefix', token.line);
      }
      prefixes.set(name.value.slice(0, -1), iri.value);
      expect('.');
      continue;
    }
    const iri = resource(token);
    const properties = predicateObjects('.');
    expect('.');
    subjects.push({ iri, properties });
  }
  return subjects;
}

/** The first literal text of a property, preferring English. */
export function literalOf(
  properties: ReadonlyMap<string, readonly Term[]>,
  predicate: string,
): string | undefined {
  const terms = properties.get(predicate) ?? [];
  const literals = terms.filter((term) => term.type === 'literal');
  const english = literals.find((term) => term.lang === 'en');
  return (english ?? literals[0])?.value;
}

export function iriValues(properties: ReadonlyMap<string, readonly Term[]>, predicate: string): string[] {
  return (properties.get(predicate) ?? []).flatMap((term) => (term.type === 'iri' ? [term.value] : []));
}
