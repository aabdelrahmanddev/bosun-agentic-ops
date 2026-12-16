import { TmsError } from './errors.ts';

export const SCOPE_ACCESS = 'tms/access';
export const SCOPE_ADMIN = 'tms/admin';
export type RouteScope = typeof SCOPE_ACCESS | typeof SCOPE_ADMIN;

const DATASET_SCOPE = /^tms\/dataset\.([a-z][a-z0-9-]{0,31})$/;

/** Who is calling, taken only from claims the HTTP API's JWT authorizer has already verified. */
export interface Principal {
  /** The OAuth client id of the token. Written to the change log as the actor of every write. */
  readonly actor: string;
  readonly scopes: ReadonlySet<string>;
  /** The one dataset this token may read and write. Every SQL statement is scoped by it. */
  readonly dataset: string;
}

function stringClaim(claims: Readonly<Record<string, unknown>>, name: string): string | undefined {
  const value = claims[name];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function scopesOf(claims: Readonly<Record<string, unknown>>): Set<string> {
  const claim = claims.scope;
  if (typeof claim === 'string') {
    // API Gateway passes a list-valued claim as "[a b]"; a Cognito access token carries a plain "a b".
    return new Set(
      claim
        .replace(/^\[|\]$/g, '')
        .split(/[\s,]+/)
        .filter((scope) => scope.length > 0),
    );
  }
  if (Array.isArray(claim)) {
    return new Set(claim.filter((scope): scope is string => typeof scope === 'string'));
  }
  return new Set();
}

/**
 * Builds the principal or refuses. The dataset comes from the token and from nowhere else: no header, query
 * parameter or body field can select it. A token must name exactly one dataset; none or several is refused,
 * because guessing which one was meant would be the start of a cross-dataset read.
 */
export function authenticate(claims: Readonly<Record<string, unknown>> | undefined): Principal {
  if (claims === undefined) {
    throw new TmsError(401, 'UNAUTHENTICATED', 'The request carries no verified token.');
  }
  const actor = stringClaim(claims, 'client_id') ?? stringClaim(claims, 'azp') ?? stringClaim(claims, 'sub');
  if (actor === undefined) {
    throw new TmsError(401, 'UNAUTHENTICATED', 'The token does not identify a client.');
  }

  const scopes = scopesOf(claims);
  const datasets = [...scopes].flatMap((scope) => {
    const name = DATASET_SCOPE.exec(scope)?.[1];
    return name === undefined ? [] : [name];
  });
  const dataset = datasets[0];
  if (dataset === undefined || datasets.length !== 1) {
    throw new TmsError(
      403,
      'DATASET_SCOPE_INVALID',
      'The token must carry exactly one dataset scope of the form tms/dataset.<name>.',
    );
  }
  return { actor, scopes, dataset };
}

export function requireScope(principal: Principal, scope: RouteScope): void {
  if (!principal.scopes.has(scope)) {
    throw new TmsError(403, 'SCOPE_MISSING', `The token lacks the scope ${scope}.`);
  }
}
