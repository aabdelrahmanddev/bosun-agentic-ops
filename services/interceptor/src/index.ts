/**
 * The interceptors' entry points are `handlers/request.ts` and `handlers/response.ts`. The executor reuses
 * the ledger adapter and the tenant-session credentials from here, so there is one implementation of the
 * ledger's conditional writes and of the session tags the tenant-session role trusts.
 */
export { dynamoLedger } from './adapters/dynamo-ledger.ts';
export {
  type SessionCredentials,
  type SessionCredentialsProvider,
  tenantSessionCredentials,
} from './adapters/tenant-session.ts';
