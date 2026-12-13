import type { Environment } from '@bosun/contracts';
import { createContext, useContext } from 'react';
import type { RouteCache } from '../api/cache.ts';
import type { ApiClient } from '../api/client.ts';
import type { AuthSession } from '../auth/session.ts';

/** What every screen can reach: the API, its cache, the session and the environment being looked at. */
export interface Services {
  api: ApiClient;
  cache: RouteCache;
  auth: AuthSession;
  /** `dev`, `demo`. */
  stage: string;
  environment: Environment;
  setEnvironment: (environment: Environment) => void;
  /** Ends the session and shows the sign-in screen. */
  signOut: () => void;
}

export const ServicesContext = createContext<Services | undefined>(undefined);

export function useServices(): Services {
  const services = useContext(ServicesContext);
  if (services === undefined) {
    throw new Error('useServices must be used inside the app.');
  }
  return services;
}
