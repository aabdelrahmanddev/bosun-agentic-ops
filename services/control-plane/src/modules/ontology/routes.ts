import { allRoutes, PLATFORM_ROLES } from '@bosun/contracts';
import type { Router } from '../../http/router.ts';
import type { OntologyService } from './service.ts';

const { owner, expert } = PLATFORM_ROLES;

export function ontologyRoutes(router: Router, ontology: OntologyService): void {
  router.route('listOntologyElements', { roles: 'any' }, async ({ auth, request }) => {
    const query = allRoutes.listOntologyElements.query.parse(request.query);
    return {
      elements: await ontology.list(auth, {
        ...(query.layer === undefined ? {} : { layer: query.layer }),
        ...(query.state === undefined ? {} : { state: query.state }),
      }),
    };
  });
  router.route('reviewOntologyElement', { roles: [owner, expert] }, async ({ auth, request }) => {
    const body = allRoutes.reviewOntologyElement.body.parse(request.body);
    return { element: await ontology.review(auth, body) };
  });
  router.route('listOntologyVersions', { roles: 'any' }, async ({ auth }) => ({
    versions: await ontology.versions(auth),
  }));
  router.route('publishOntologyVersion', { roles: [owner, expert] }, async ({ auth, request, signal }) => {
    allRoutes.publishOntologyVersion.body.parse(request.body ?? {});
    return { version: await ontology.publish(auth, signal) };
  });
  router.route('promoteOntologyVersion', { roles: [owner, expert] }, async ({ auth, request, signal }) => {
    const { version } = allRoutes.promoteOntologyVersion.params.parse(request.params);
    allRoutes.promoteOntologyVersion.body.parse(request.body ?? {});
    return { version: await ontology.promote(auth, version, signal) };
  });
  router.route('draftOntologyIncrement', { roles: [owner, expert] }, async ({ auth, request, signal }) => {
    const body = allRoutes.draftOntologyIncrement.body.parse(request.body);
    return ontology.draftIncrement(auth, body, signal);
  });
}
