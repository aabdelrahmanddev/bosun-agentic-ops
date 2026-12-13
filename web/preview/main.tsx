import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from '../src/app/App.tsx';
import { applyTheme, storedTheme } from '../src/app/theme.ts';
import type { AuthSession } from '../src/auth/session.ts';
import '../src/styles/base.css';
import '../src/screens/screens.css';
import './preview.css';
import { SAMPLE_MANIFEST } from './fixtures/workflow.ts';
import { createFixtureTransport } from './fixtureTransport.ts';

/**
 * The fixture preview (D-015): the same app, with recorded-shape data in place of the network and a
 * session that lives in memory. It exists to look at screens. It proves nothing about the platform.
 */
function previewSession(): AuthSession {
  let signedIn = true;
  return {
    getAccessToken: () => Promise.resolve(undefined),
    isSignedIn: () => Promise.resolve(signedIn),
    signIn: () => {
      signedIn = true;
      return Promise.resolve();
    },
    completeSignIn: () => Promise.resolve('/'),
    signOut: () => {
      signedIn = false;
      return Promise.resolve();
    },
  };
}

const auth = previewSession();
const transport = createFixtureTransport();
const sampleRunInput = (workflow: string) =>
  workflow === 'manifest-discrepancy' ? SAMPLE_MANIFEST : undefined;

applyTheme(storedTheme());

const container = document.getElementById('root');
if (container !== null) {
  createRoot(container).render(
    <StrictMode>
      <App auth={auth} transport={transport} stage="preview" sampleRunInput={sampleRunInput} />
      <p className="preview-marker">Preview data</p>
    </StrictMode>,
  );
}
