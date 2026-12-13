import { useCallback } from 'react';
import { useRoute } from '../api/hooks.ts';

export type PersonName = (id: string) => string;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A person or caller as text when all that is known is the id: a user id is shortened, anything else is kept. */
export function fallbackName(id: string): string {
  return UUID.test(id) ? `user ${id.slice(0, 8)}` : id;
}

/**
 * Names for the user ids that records carry. The API has no route that resolves an id to a person, so only
 * the signed-in person gets their name; a colleague is shown by a short form of the id, never by a guess.
 */
export function usePersonName(): PersonName {
  const me = useRoute('me', {});
  const own = me.data?.membership;
  const ownId = own?.userId;
  const ownName = own?.displayName ?? own?.email;
  return useCallback(
    (id: string) => (id === ownId && ownName !== undefined ? ownName : fallbackName(id)),
    [ownId, ownName],
  );
}
