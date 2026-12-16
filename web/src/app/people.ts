import { useCallback, useMemo } from 'react';
import { useRoute } from '../api/hooks.ts';

export type PersonName = (id: string) => string;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** `resolveUsers` takes at most this many ids per call. */
const MAX_IDS = 100;

/** A person or caller as text when all that is known is the id: a user id is shortened, anything else is kept. */
export function fallbackName(id: string): string {
  return UUID.test(id) ? `user ${id.slice(0, 8)}` : id;
}

/**
 * Names for the user ids a screen shows. Pass the ids the screen holds; they are resolved with `resolveUsers`,
 * which answers only for members of the tenant. An id it does not know (a trigger endpoint, a person who left)
 * is shown by a short form of the id, never by a guess. The signed-in person is named from their own session.
 */
export function usePersonName(ids: readonly (string | undefined)[] = []): PersonName {
  const me = useRoute('me', {});
  const own = me.data?.membership;
  const ownId = own?.userId;
  const ownName = own?.displayName ?? own?.email;
  const wanted = useMemo(
    () =>
      [...new Set(ids)]
        .filter((id): id is string => id !== undefined && id !== ownId && UUID.test(id))
        .sort()
        .slice(0, MAX_IDS)
        .join(','),
    [ids, ownId],
  );
  const resolved = useRoute('resolveUsers', wanted === '' ? null : { query: { ids: wanted } });
  const users = resolved.data?.users;
  const names = useMemo(
    () => new Map<string, string>((users ?? []).map((user) => [user.userId, user.displayName])),
    [users],
  );
  return useCallback(
    (id: string) => {
      if (id === ownId && ownName !== undefined) {
        return ownName;
      }
      return names.get(id) ?? fallbackName(id);
    },
    [ownId, ownName, names],
  );
}
