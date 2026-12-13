import {
  type ContextAnswer,
  ContextAnswerSchema,
  type Environment,
  JsonValueSchema,
  type PersonaInfo,
  PersonaInfoSchema,
  PLATFORM_ROLES,
  PlatformError,
} from '@bosun/contracts';
import { hashJson } from '@bosun/core';
import { z } from 'zod';
import { textArray } from '../../db/db.ts';
import type { Deps } from '../../deps.ts';
import type { AuthContext } from '../../http/auth.ts';
import { conflict, invalid, notFound } from '../common.ts';
import { currentOntologyRef } from '../ontology/service.ts';

const PersonaRow = z.object({
  persona: z.string(),
  kind: z.string(),
  description: z.string(),
  tables: textArray,
  document_sensitivities: textArray,
  column_sensitivities: textArray,
});

/** Roles that may ask as any persona of the tenant, to see what each one is shown. Others ask as their own. */
const PERSONA_CHOOSERS: readonly string[] = [
  PLATFORM_ROLES.owner,
  PLATFORM_ROLES.admin,
  PLATFORM_ROLES.expert,
  PLATFORM_ROLES.security,
];

export class ContextService {
  readonly #deps: Deps;

  constructor(deps: Deps) {
    this.#deps = deps;
  }

  async personas(auth: AuthContext): Promise<PersonaInfo[]> {
    const rows = await this.#deps.db.tenant(auth.tenant.tenantId, (sql) =>
      sql.many(
        PersonaRow,
        'SELECT persona, kind, description, tables, document_sensitivities, column_sensitivities FROM personas ORDER BY persona',
      ),
    );
    return rows.map((row) =>
      PersonaInfoSchema.parse({
        persona: row.persona,
        kind: row.kind,
        description: row.description,
        tables: row.tables,
        documentSensitivities: row.document_sensitivities,
        columnSensitivities: row.column_sensitivities,
      }),
    );
  }

  /**
   * Asks the environment's Agent Context as a persona. The question is signed with the persona's role, so what
   * the answer may contain is decided by the data layer's filters, not by this service.
   */
  async query(
    auth: AuthContext,
    request: { environment: Environment; question: string; persona?: string | undefined },
    signal: AbortSignal,
  ): Promise<ContextAnswer> {
    const tenantId = auth.tenant.tenantId;
    const persona = request.persona ?? auth.membership.persona;
    if (persona === undefined) throw invalid('Choose a persona to ask as.');
    const mayChoose = auth.membership.roles.some((role) => PERSONA_CHOOSERS.includes(role));
    if (persona !== auth.membership.persona && !mayChoose) {
      throw new PlatformError('forbidden', 'You may ask only as your own persona.');
    }
    const ontologyRef = await this.#deps.db.tenant(tenantId, async (sql) => {
      const known = await sql.maybe(
        z.object({ persona: z.string() }),
        'SELECT persona FROM personas WHERE persona = $1',
        [persona],
      );
      if (known === undefined) throw notFound('The persona');
      return currentOntologyRef(sql, request.environment);
    });
    if (ontologyRef === undefined) throw conflict('The environment has no ontology version yet.');
    const result = await this.#deps.ports.context.query({
      tenantId,
      environment: request.environment,
      persona,
      question: request.question,
      signal,
    });
    return ContextAnswerSchema.parse({
      answer: result.answer,
      citations: result.citations,
      withheld: result.withheld,
      ref: {
        query: request.question,
        resultHash: hashJson(JsonValueSchema.parse({ answer: result.answer, citations: result.citations })),
        ontologyVersion: ontologyRef,
        asOf: result.asOf,
        persona,
      },
    });
  }
}
