import { type MeResponse, type UserDisplay, UserDisplaySchema } from '@bosun/contracts';
import { z } from 'zod';
import type { Deps } from '../../deps.ts';
import type { AuthContext } from '../../http/auth.ts';
import { environmentsOf } from '../common.ts';

export class SessionService {
  readonly #deps: Deps;

  constructor(deps: Deps) {
    this.#deps = deps;
  }

  async me(auth: AuthContext): Promise<MeResponse> {
    const environments = await this.#deps.db.tenant(auth.tenant.tenantId, environmentsOf);
    return { tenant: auth.tenant, membership: auth.membership, environments };
  }

  /** Names for the ids other screens show. Ids outside the caller's tenant are not found and left out. */
  async resolveUsers(auth: AuthContext, ids: string): Promise<UserDisplay[]> {
    const wanted = [...new Set(ids.split(',').map((id) => id.trim()))]
      .filter((id) => id !== '')
      .slice(0, 100);
    const rows = await this.#deps.db.tenant(auth.tenant.tenantId, (sql) =>
      sql.many(
        z.object({ user_id: z.string(), display_name: z.string() }),
        'SELECT user_id, display_name FROM memberships WHERE user_id = ANY($1::text[]) ORDER BY user_id',
        [wanted],
      ),
    );
    return rows.map((row) => UserDisplaySchema.parse({ userId: row.user_id, displayName: row.display_name }));
  }
}
