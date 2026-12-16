import { allRoutes, PLATFORM_ROLES } from '@bosun/contracts';
import type { Router } from '../../http/router.ts';
import { CONNECTORS } from './catalogue.ts';
import type { ConnectionsService } from './service.ts';

const { owner, admin } = PLATFORM_ROLES;

export function connectionRoutes(router: Router, connections: ConnectionsService): void {
  router.route('listConnectors', { roles: 'any' }, async () => ({ connectors: [...CONNECTORS] }));
  router.route('listConnections', { roles: 'any' }, async ({ auth, request }) => {
    const { environment } = allRoutes.listConnections.query.parse(request.query);
    return { connections: await connections.list(auth, environment) };
  });
  router.route('createConnection', { roles: [owner, admin] }, async ({ auth, request, signal }) => {
    const body = allRoutes.createConnection.body.parse(request.body);
    return connections.create(auth, body, signal);
  });
  router.route('testConnection', { roles: [owner, admin] }, async ({ auth, request, signal }) => {
    const { connectionId } = allRoutes.testConnection.params.parse(request.params);
    const body = allRoutes.testConnection.body.parse(request.body);
    return connections.test(auth, connectionId, body, signal);
  });
  router.route('listTools', { roles: 'any' }, async ({ auth, request }) => {
    const { environment } = allRoutes.listTools.query.parse(request.query);
    return { tools: await connections.tools(auth, environment) };
  });
}
