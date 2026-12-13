import { type ReactNode, useEffect } from 'react';
import { Button } from '../../ui/Button.tsx';
import './SignInScreen.css';

export interface SignInScreenProps {
  /** The session is being looked up; the button waits. */
  checking: boolean;
  onSignIn: () => void;
  /** Why the last attempt failed, if it did. */
  problem?: ReactNode;
}

const STAGES = ['Connect', 'Understand', 'Describe', 'Govern', 'Run', 'Learn'];

/** One sentence, one button. The password is typed at the identity provider, never here. */
export function SignInScreen({ checking, onSignIn, problem }: SignInScreenProps) {
  useEffect(() => {
    document.title = 'Sign in · Bosun';
  }, []);

  return (
    <main className="signin">
      <div className="signin__panel">
        <h1 className="signin__title">Bosun</h1>
        <p className="lead">
          Automate the tasks your company repeats, with agents that propose and controls that decide.
        </p>
        <ol className="signin__course" aria-label="The six stages">
          {STAGES.map((stage) => (
            <li key={stage}>{stage}</li>
          ))}
        </ol>
        {problem}
        <div>
          <Button variant="primary" onClick={onSignIn} busy={checking}>
            {checking ? 'Checking your session' : 'Sign in'}
          </Button>
        </div>
        <p className="small soft">You sign in with your company account. Bosun never sees your password.</p>
      </div>
    </main>
  );
}
