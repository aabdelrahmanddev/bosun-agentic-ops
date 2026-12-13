import type { RouteName } from '@bosun/contracts';
import { render } from '@testing-library/react';
import type { ReactNode } from 'react';
import { MemoryRouter } from 'react-router';
import { RouteCache } from '../src/api/cache.ts';
import { createApiClient } from '../src/api/client.ts';
import type { Transport, TransportRequest } from '../src/api/transport.ts';
import { type Services, ServicesContext } from '../src/app/services.ts';
import type { AuthSession } from '../src/auth/session.ts';
import { ToastProvider } from '../src/ui/Toast.tsx';

const session: AuthSession = {
  getAccessToken: () => Promise.resolve('test-token'),
  isSignedIn: () => Promise.resolve(true),
  signIn: () => Promise.resolve(),
  completeSignIn: () => Promise.resolve('/'),
  signOut: () => Promise.resolve(),
};

/** A transport that records what it is asked and answers from a table of bodies per route. */
export function recordingTransport(answers: Partial<Record<RouteName, unknown>>) {
  const requests: TransportRequest[] = [];
  const transport: Transport = {
    request: (request) => {
      requests.push(request);
      const body = answers[request.route];
      return Promise.resolve(
        body === undefined
          ? { status: 404, body: { error: { code: 'not_found', message: `No answer for ${request.route}` } } }
          : { status: 200, body },
      );
    },
  };
  return { transport, requests };
}

/** Renders a screen with what every screen expects around it: a router, the services and the toasts. */
export function renderWithServices(ui: ReactNode, transport: Transport, path = '/') {
  const api = createApiClient(transport);
  const services: Services = {
    api,
    cache: new RouteCache(api),
    auth: session,
    stage: 'test',
    environment: 'test',
    setEnvironment: () => undefined,
    signOut: () => undefined,
    sampleRunInput: undefined,
  };
  return render(
    <MemoryRouter initialEntries={[path]}>
      <ToastProvider>
        <ServicesContext.Provider value={services}>{ui}</ServicesContext.Provider>
      </ToastProvider>
    </MemoryRouter>,
  );
}
