import { StrictMode, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { fetchTransport } from './api/transport.ts';
import { App } from './app/App.tsx';
import { applyTheme, storedTheme } from './app/theme.ts';
import { loadRuntimeConfig, type RuntimeConfig } from './auth/config.ts';
import { createOidcSession } from './auth/session.ts';
import { ErrorNote, Skeleton } from './ui/States.tsx';
import './styles/base.css';
import './screens/screens.css';

type Boot =
  { status: 'loading' } | { status: 'failed'; error: unknown } | { status: 'ready'; config: RuntimeConfig };

/** Loads the stage's configuration, then starts the app against that stage's API and user pool. */
function Root() {
  const [boot, setBoot] = useState<Boot>({ status: 'loading' });
  const [attempt, setAttempt] = useState(0);

  // biome-ignore lint/correctness/useExhaustiveDependencies: `attempt` is the retry trigger.
  useEffect(() => {
    const controller = new AbortController();
    setBoot({ status: 'loading' });
    loadRuntimeConfig(controller.signal).then(
      (config) => setBoot({ status: 'ready', config }),
      (error: unknown) => {
        if (!controller.signal.aborted) {
          setBoot({ status: 'failed', error });
        }
      },
    );
    return () => controller.abort();
  }, [attempt]);

  if (boot.status === 'ready') {
    return <Started config={boot.config} />;
  }
  return (
    <main className="boot">
      <h1 className="sr-only">Bosun</h1>
      {boot.status === 'loading' ? (
        <Skeleton lines={3} />
      ) : (
        <ErrorNote
          what="Bosun could not start: its configuration could not be loaded."
          error={boot.error}
          onRetry={() => setAttempt((count) => count + 1)}
        />
      )}
    </main>
  );
}

function Started({ config }: { config: RuntimeConfig }) {
  const [parts] = useState(() => {
    const auth = createOidcSession(config, window.location.origin);
    return {
      auth,
      transport: fetchTransport({ baseUrl: config.apiBaseUrl, getAccessToken: auth.getAccessToken }),
    };
  });
  return <App auth={parts.auth} transport={parts.transport} stage={config.stage} />;
}

applyTheme(storedTheme());

const container = document.getElementById('root');
if (container !== null) {
  createRoot(container).render(
    <StrictMode>
      <Root />
    </StrictMode>,
  );
}
