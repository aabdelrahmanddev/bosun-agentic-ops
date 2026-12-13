import type { Environment, JsonObject } from '@bosun/contracts';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { BrowserRouter, Navigate, Route, Routes, useLocation, useNavigate } from 'react-router';
import { RouteCache } from '../api/cache.ts';
import { createApiClient } from '../api/client.ts';
import type { Transport } from '../api/transport.ts';
import { type AuthSession, CALLBACK_PATH } from '../auth/session.ts';
import { ApprovalScreen } from '../screens/approvals/ApprovalScreen.tsx';
import { ApprovalsInbox } from '../screens/approvals/ApprovalsInbox.tsx';
import { ConnectScreen } from '../screens/connect/ConnectScreen.tsx';
import { DescribeScreen } from '../screens/describe/DescribeScreen.tsx';
import { GovernScreen } from '../screens/govern/GovernScreen.tsx';
import { LearnScreen } from '../screens/learn/LearnScreen.tsx';
import { RunLogScreen } from '../screens/run/RunLogScreen.tsx';
import { RunsScreen } from '../screens/run/RunsScreen.tsx';
import { SignInScreen } from '../screens/sign-in/SignInScreen.tsx';
import { UnderstandScreen } from '../screens/understand/UnderstandScreen.tsx';
import { Page } from '../ui/Page.tsx';
import { EmptyState, ErrorNote, Skeleton } from '../ui/States.tsx';
import { ToastProvider } from '../ui/Toast.tsx';
import { useJourney } from './journey.ts';
import { Shell } from './Shell.tsx';
import { type Services, ServicesContext } from './services.ts';

export interface AppProps {
  auth: AuthSession;
  transport: Transport;
  /** `dev`, `demo`. */
  stage: string;
  /** Sample trigger data per workflow. Only the fixture preview passes one. */
  sampleRunInput?: (workflow: string) => JsonObject | undefined;
}

type SessionState =
  { status: 'checking' } | { status: 'out' } | { status: 'in' } | { status: 'failed'; error: unknown };

/** Opens the app at the first stage that is not completed yet. */
function Home() {
  const journey = useJourney();
  if (!journey.loaded) {
    return <Skeleton lines={4} />;
  }
  const next = journey.waypoints.find((waypoint) => !waypoint.done) ?? journey.waypoints[0];
  return <Navigate to={next?.to ?? '/connect'} replace />;
}

function NotFound() {
  return (
    <Page title="Not on the chart" lead="This address does not lead to a screen.">
      <EmptyState title="Nothing here">Use the course line above to go to a stage.</EmptyState>
    </Page>
  );
}

function Workspace({
  auth,
  transport,
  stage,
  sampleRunInput,
  onSignedOut,
}: AppProps & { onSignedOut: () => void }) {
  const [environment, setEnvironment] = useState<Environment>('test');
  const api = useMemo(
    () => createApiClient(transport, { onUnauthenticated: onSignedOut }),
    [transport, onSignedOut],
  );
  const cache = useMemo(() => new RouteCache(api), [api]);
  const signOut = useCallback(() => {
    void auth.signOut().then(onSignedOut);
  }, [auth, onSignedOut]);

  const services = useMemo<Services>(
    () => ({ api, cache, auth, stage, environment, setEnvironment, signOut, sampleRunInput }),
    [api, cache, auth, stage, environment, signOut, sampleRunInput],
  );

  return (
    <ServicesContext.Provider value={services}>
      <Routes>
        <Route element={<Shell />}>
          <Route index element={<Home />} />
          <Route path="connect" element={<ConnectScreen />} />
          <Route path="understand" element={<UnderstandScreen />} />
          <Route path="describe" element={<DescribeScreen />} />
          <Route path="describe/:name" element={<DescribeScreen />} />
          <Route path="govern" element={<GovernScreen />} />
          <Route path="run" element={<RunsScreen />} />
          <Route path="run/:runId" element={<RunLogScreen />} />
          <Route path="approvals" element={<ApprovalsInbox />} />
          <Route path="approvals/:approvalId" element={<ApprovalScreen />} />
          <Route path="learn" element={<LearnScreen />} />
          <Route path="learn/:runId" element={<LearnScreen />} />
          <Route path="*" element={<NotFound />} />
        </Route>
      </Routes>
    </ServicesContext.Provider>
  );
}

/** Decides between the sign-in screen and the workspace, and finishes the redirect back from sign-in. */
function Gate(props: AppProps) {
  const { auth } = props;
  const [session, setSession] = useState<SessionState>({ status: 'checking' });
  const { pathname, search } = useLocation();
  const navigate = useNavigate();
  const isCallback = pathname === CALLBACK_PATH;

  // The check runs once per load; later changes come from signing in or out.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `isCallback` and `navigate` are read once, at load.
  useEffect(() => {
    let current = true;
    const settle = (next: SessionState) => {
      if (current) {
        setSession(next);
      }
    };
    if (isCallback) {
      auth.completeSignIn().then(
        (returnTo) => {
          if (current) {
            void navigate(returnTo, { replace: true });
            setSession({ status: 'in' });
          }
        },
        (error: unknown) => settle({ status: 'failed', error }),
      );
    } else {
      auth.isSignedIn().then(
        (signedIn) => settle({ status: signedIn ? 'in' : 'out' }),
        (error: unknown) => settle({ status: 'failed', error }),
      );
    }
    return () => {
      current = false;
    };
  }, [auth]);

  const onSignedOut = useCallback(() => setSession({ status: 'out' }), []);
  const signIn = useCallback(() => {
    auth.signIn(isCallback ? '/' : `${pathname}${search}`).then(
      // The preview's session signs in without leaving the page; a real one never comes back here.
      () => auth.isSignedIn().then((signedIn) => (signedIn ? setSession({ status: 'in' }) : undefined)),
      (error: unknown) => setSession({ status: 'failed', error }),
    );
  }, [auth, isCallback, pathname, search]);

  if (session.status === 'in' && !isCallback) {
    return <Workspace {...props} onSignedOut={onSignedOut} />;
  }
  return (
    <SignInScreen
      checking={session.status === 'checking' || session.status === 'in'}
      onSignIn={signIn}
      problem={
        session.status === 'failed' ? (
          <ErrorNote what="Sign-in did not complete." error={session.error} />
        ) : undefined
      }
    />
  );
}

export function App(props: AppProps) {
  return (
    <BrowserRouter>
      <ToastProvider>
        <Gate {...props} />
      </ToastProvider>
    </BrowserRouter>
  );
}
