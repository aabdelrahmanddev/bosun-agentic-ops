import { DEMO_TOOL_CATALOGUE, type JsonObject, type JsonValue, type ToolDescriptor } from '@bosun/contracts';
import { validateJsonSchema } from '@bosun/core';
import type { ContextPassage, Observation } from './cases.ts';
import { deepEqual, normalizeText } from './match.ts';
import type { ToolSpec } from './model.ts';

/**
 * Tools answered from frozen observations, so an evaluation run touches no network but the model's.
 *
 * Each answer is what the gateway would return for the seeded sandbox: the observations of a case are taken
 * from `services/sandbox-tms/seed/hanse.json` (`test/seed-consistency.test.ts` holds them to it). Arguments are
 * checked against the tool's input schema first, as the gateway does, so a malformed call fails here too.
 */

/** The live context tools the host offers when an agent's `liveContext` allows it (§6.7). */
export const CONTEXT_TOOLS: readonly ToolSpec[] = [
  {
    name: 'SearchAgentContext',
    description:
      'Search the company procedures and the ontology for passages that answer a question. Returns passages with a reference to cite.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['query'],
      properties: { query: { type: 'string', minLength: 1, maxLength: 500 } },
    },
  },
  {
    name: 'TraverseAgentContext',
    description:
      'Return the passages and ontology elements linked to one ontology element, by its compact IRI.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['iri'],
      properties: { iri: { type: 'string', minLength: 1, maxLength: 200 } },
    },
  },
];

const CONTEXT_TOOL_NAMES: ReadonlySet<string> = new Set(CONTEXT_TOOLS.map((tool) => tool.name));

export function isContextTool(name: string): boolean {
  return CONTEXT_TOOL_NAMES.has(name);
}

/** The gateway tools of an agent, as the model is shown them: the catalogue's description and input schema. */
export function gatewayToolSpecs(
  allowed: readonly string[],
  catalogue: readonly ToolDescriptor[] = DEMO_TOOL_CATALOGUE,
): readonly ToolSpec[] {
  return allowed.flatMap((name) => {
    const descriptor = catalogue.find((tool) => tool.mcpName === name);
    if (descriptor === undefined) return [];
    // `$schema` is an annotation for people; the tool list carries the schema body only.
    const { $schema: _annotation, ...inputSchema } = descriptor.inputSchema;
    return [{ name: descriptor.mcpName, description: descriptor.description, inputSchema }];
  });
}

export interface ToolAnswer {
  readonly status: 'success' | 'error';
  readonly text: string;
  /** Which observation answered, for the report; `undefined` when none matched. */
  readonly observation?: number;
}

/** The error body of a call the frozen data has no answer for, in the shape the sandbox TMS uses. */
const NOT_FOUND = JSON.stringify({
  error: { code: 'not_found', message: 'No record matches the request.' },
});

function errorBody(code: string, message: string): string {
  return JSON.stringify({ error: { code, message } });
}

function matches(input: JsonValue, match: JsonObject): boolean {
  if (typeof input !== 'object' || input === null || Array.isArray(input))
    return Object.keys(match).length === 0;
  return Object.entries(match).every(([key, value]) => deepEqual(input[key], value));
}

function withEcho(result: JsonValue, input: JsonValue, echo: readonly string[]): JsonValue {
  if (echo.length === 0 || typeof result !== 'object' || result === null || Array.isArray(result))
    return result;
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return result;
  const echoed: JsonObject = {};
  for (const field of echo) {
    const value = input[field];
    if (value !== undefined) echoed[field] = value;
  }
  return { ...echoed, ...result };
}

export class FrozenTools {
  readonly #observations: readonly Observation[];
  readonly #passages: readonly ContextPassage[];
  readonly #catalogue: readonly ToolDescriptor[];

  constructor(
    observations: readonly Observation[],
    passages: readonly ContextPassage[],
    catalogue: readonly ToolDescriptor[] = DEMO_TOOL_CATALOGUE,
  ) {
    this.#observations = observations;
    this.#passages = passages;
    this.#catalogue = catalogue;
  }

  /** Answers one call that the guard let through. */
  answer(name: string, input: JsonValue): ToolAnswer {
    if (isContextTool(name)) return this.#answerContext(name, input);
    const descriptor = this.#catalogue.find((tool) => tool.mcpName === name);
    if (descriptor === undefined)
      return { status: 'error', text: errorBody('not_found', `Unknown tool ${name}.`) };
    const validation = validateJsonSchema(descriptor.inputSchema, input);
    if (!validation.valid) {
      const first = validation.errors[0];
      return {
        status: 'error',
        text: errorBody(
          'validation',
          `Invalid arguments: ${first?.path ?? ''} ${first?.message ?? ''}`.trim(),
        ),
      };
    }
    const index = this.#observations.findIndex(
      (observation) => observation.tool === name && matches(input, observation.match),
    );
    const observation = this.#observations[index];
    if (observation === undefined) return { status: 'error', text: NOT_FOUND };
    if ('denied' in observation) return { status: 'error', text: observation.denied, observation: index };
    if ('error' in observation) return { status: 'error', text: observation.error, observation: index };
    return {
      status: 'success',
      text: JSON.stringify(withEcho(observation.result, input, observation.echo)),
      observation: index,
    };
  }

  #answerContext(name: string, input: JsonValue): ToolAnswer {
    const field = name === 'SearchAgentContext' ? 'query' : 'iri';
    const value =
      typeof input === 'object' && input !== null && !Array.isArray(input) ? input[field] : undefined;
    if (typeof value !== 'string' || value.trim() === '') {
      return { status: 'error', text: errorBody('validation', `Invalid arguments: ${field} is required.`) };
    }
    const passages =
      name === 'SearchAgentContext'
        ? this.#search(value)
        : this.#passages.filter((p) => p.iris.includes(value));
    return { status: 'success', text: JSON.stringify({ results: passages.slice(0, 3) }) };
  }

  /** Word overlap: enough for a fixed set of passages, and deterministic, which a retrieval model is not. */
  #search(query: string): readonly ContextPassage[] {
    const words = new Set(
      normalizeText(query)
        .split(/[^a-z0-9]+/)
        .filter((word) => word.length > 2),
    );
    const scored = this.#passages.map((passage) => {
      const text = normalizeText(`${passage.text} ${passage.iris.join(' ')}`);
      let score = 0;
      for (const word of words) if (text.includes(word)) score += 1;
      return { passage, score };
    });
    return scored
      .filter((entry) => entry.score > 0)
      .sort((left, right) => right.score - left.score)
      .map((entry) => entry.passage);
  }
}
