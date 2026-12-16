import { useMemo } from 'react';
import { useRoute } from '../api/hooks.ts';
import type { Waypoint } from '../ui/CourseLine.tsx';

/** The six stages of the product, in order. The navigation, the routes and the screens all follow this list. */
export const STAGES = [
  { id: 'connect', label: 'Connect', to: '/connect' },
  { id: 'understand', label: 'Understand', to: '/understand' },
  { id: 'describe', label: 'Describe', to: '/describe' },
  { id: 'govern', label: 'Govern', to: '/govern' },
  { id: 'run', label: 'Run', to: '/run' },
  { id: 'learn', label: 'Learn', to: '/learn' },
] as const;

export type StageId = (typeof STAGES)[number]['id'];

/** The stage a path belongs to: `/run/run_01…` is `run`. `undefined` off the course (the approvals inbox). */
export function stageOfPath(pathname: string): StageId | undefined {
  return STAGES.find((stage) => pathname === stage.to || pathname.startsWith(`${stage.to}/`))?.id;
}

/** How often the inbox count is refreshed, so an approver sees a request that another person's run raised. */
const INBOX_REFRESH_MS = 15_000;

export interface Journey {
  waypoints: readonly Waypoint[];
  /** Approval requests waiting for a decision. The one badge of the app. */
  pendingApprovals: number;
  /** False until every stage's state is known. */
  loaded: boolean;
}

/**
 * Where the tenant is on the course, from what exists: a stage is completed when its result is there. The
 * same calls feed the screens, so the line costs nothing extra once a screen has been opened.
 */
export function useJourney(): Journey {
  const connections = useRoute('listConnections', {});
  const ontology = useRoute('listOntologyVersions', {});
  const workflows = useRoute('listWorkflows', {});
  const variants = useRoute('listPolicyVariants', {});
  const completedRuns = useRoute('listRuns', { query: { status: 'completed', limit: 1 } });
  const improvements = useRoute('listImprovements', {});
  const approvals = useRoute(
    'listApprovals',
    { query: { state: 'pending' } },
    { refetchMs: INBOX_REFRESH_MS },
  );

  return useMemo(() => {
    const pendingApprovals = approvals.data?.approvals.length ?? 0;
    const done: Record<StageId, boolean | undefined> = {
      connect: connections.data?.connections.some((connection) => connection.status === 'connected'),
      understand: ontology.data === undefined ? undefined : ontology.data.versions.length > 0,
      describe: workflows.data?.workflows.some(
        (workflow) => workflow.live.test !== undefined || workflow.live.prod !== undefined,
      ),
      govern: variants.data === undefined ? undefined : variants.data.selections.length > 0,
      run: completedRuns.data === undefined ? undefined : completedRuns.data.runs.length > 0,
      learn: improvements.data?.proposals.some((proposal) => proposal.status !== 'proposed'),
    };
    return {
      waypoints: STAGES.map((stage) => ({
        ...stage,
        done: done[stage.id] === true,
        waiting: stage.id === 'run' && pendingApprovals > 0,
      })),
      pendingApprovals,
      loaded: Object.values(done).every((value) => value !== undefined),
    };
  }, [
    connections.data,
    ontology.data,
    workflows.data,
    variants.data,
    completedRuns.data,
    improvements.data,
    approvals.data,
  ]);
}
