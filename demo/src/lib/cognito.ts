import {
  AdminCreateUserCommand,
  AdminGetUserCommand,
  AdminInitiateAuthCommand,
  type AdminInitiateAuthCommandOutput,
  AdminRespondToAuthChallengeCommand,
  AdminSetUserMFAPreferenceCommand,
  AdminSetUserPasswordCommand,
  AssociateSoftwareTokenCommand,
  type AuthenticationResultType,
  type CognitoIdentityProviderClient,
  VerifySoftwareTokenCommand,
} from '@aws-sdk/client-cognito-identity-provider';
import { errorName } from '../../../scripts/lib/common.ts';
import { within } from './aws.ts';
import { sleep } from './retry.ts';
import { TOTP_PERIOD_SECONDS, timeStep, totp } from './totp.ts';
import { type DemoUser, generatePassword, type UserCredentials } from './users.ts';

/**
 * Sign-in of the demo users without a browser, with MFA kept on: `AdminInitiateAuth` with
 * `ADMIN_USER_PASSWORD_AUTH` (enabled on the web client of `dev` and `demo` only, and callable only with AWS
 * credentials), answered with a TOTP code computed here. `demo seed` enrols each user's TOTP secret through
 * the same calls (`MFA_SETUP`, `AssociateSoftwareToken`, `VerifySoftwareToken`).
 */

export interface PoolRef {
  readonly cognito: CognitoIdentityProviderClient;
  readonly userPoolId: string;
  readonly clientId: string;
}

export interface Tokens {
  /** What the control plane verifies: an access token of the web client (`services/control-plane/src/http/auth.ts`). */
  readonly accessToken: string;
  readonly expiresAt: number;
}

const CALL_MS = 15_000;

/** Cognito asked for something other than the TOTP code: the user's enrolment is not what `demo seed` left. */
export class UnexpectedChallengeError extends Error {
  constructor(username: string, challenge: string | undefined) {
    super(
      `Signing in ${username} gave ${challenge ?? 'no challenge'}, not the TOTP challenge. Run make seed.`,
    );
    this.name = 'UnexpectedChallengeError';
  }
}

/** Answers that mean the stored password or TOTP secret no longer work, so `demo seed` replaces them. */
const STALE_CREDENTIALS = new Set([
  'NotAuthorizedException',
  'CodeMismatchException',
  'ExpiredCodeException',
  'PasswordResetRequiredException',
  'UnexpectedChallengeError',
]);

/**
 * Cognito accepts a TOTP code once. Two sign-ins of the same user within one 30-second step would reuse it,
 * so the second waits for the next step. Remembered per user name for the life of the process.
 */
const lastStepUsed = new Map<string, number>();

async function freshCode(username: string, secret: string, now: () => number): Promise<string> {
  let step = timeStep(now());
  const last = lastStepUsed.get(username);
  if (last !== undefined && step <= last) {
    const waitMs = (last + 1) * TOTP_PERIOD_SECONDS * 1000 - now() + 250;
    await sleep(Math.max(0, waitMs));
    step = timeStep(now());
  }
  lastStepUsed.set(username, step);
  return totp(secret, now());
}

function tokensOf(result: AuthenticationResultType | undefined, now: number): Tokens {
  if (result?.AccessToken === undefined) throw new Error('Cognito returned no access token.');
  return { accessToken: result.AccessToken, expiresAt: now + (result.ExpiresIn ?? 3600) * 1000 };
}

/** The user name Cognito expects in challenge answers (its internal id when users sign in by e-mail). */
function challengeUser(response: AdminInitiateAuthCommandOutput, fallback: string): string {
  return response.ChallengeParameters?.USER_ID_FOR_SRP ?? response.ChallengeParameters?.USERNAME ?? fallback;
}

async function startPasswordAuth(pool: PoolRef, username: string, password: string) {
  return pool.cognito.send(
    new AdminInitiateAuthCommand({
      UserPoolId: pool.userPoolId,
      ClientId: pool.clientId,
      AuthFlow: 'ADMIN_USER_PASSWORD_AUTH',
      AuthParameters: { USERNAME: username, PASSWORD: password },
    }),
    { abortSignal: within(CALL_MS) },
  );
}

/** Signs a user in with password and TOTP. One retry on the next time step if the code was refused. */
export async function signIn(pool: PoolRef, credentials: UserCredentials, now = Date.now): Promise<Tokens> {
  for (let attempt = 1; ; attempt += 1) {
    const started = await startPasswordAuth(pool, credentials.username, credentials.password);
    if (started.ChallengeName !== 'SOFTWARE_TOKEN_MFA') {
      throw new UnexpectedChallengeError(credentials.username, started.ChallengeName);
    }
    try {
      const answered = await pool.cognito.send(
        new AdminRespondToAuthChallengeCommand({
          UserPoolId: pool.userPoolId,
          ClientId: pool.clientId,
          ChallengeName: 'SOFTWARE_TOKEN_MFA',
          Session: started.Session,
          ChallengeResponses: {
            USERNAME: challengeUser(started, credentials.username),
            SOFTWARE_TOKEN_MFA_CODE: await freshCode(credentials.username, credentials.totpSecret, now),
          },
        }),
        { abortSignal: within(CALL_MS) },
      );
      return tokensOf(answered.AuthenticationResult, now());
    } catch (error) {
      const refused = ['CodeMismatchException', 'ExpiredCodeException'].includes(errorName(error));
      if (!refused || attempt >= 2) throw error;
    }
  }
}

/** Signed-in sessions of the demo users, renewed when they have less than five minutes left. */
export class SessionPool {
  private readonly sessions = new Map<string, Tokens>();
  private readonly pending = new Map<string, Promise<Tokens>>();

  constructor(
    private readonly pool: PoolRef,
    private readonly credentialsOf: (user: DemoUser) => Promise<UserCredentials>,
  ) {}

  async accessToken(user: DemoUser): Promise<string> {
    const current = this.sessions.get(user.key);
    if (current !== undefined && current.expiresAt - Date.now() > 5 * 60_000) return current.accessToken;
    // One sign-in per user at a time: two parallel calls would otherwise race for the same TOTP step.
    let running = this.pending.get(user.key);
    if (running === undefined) {
      running = this.credentialsOf(user).then((credentials) => signIn(this.pool, credentials));
      this.pending.set(user.key, running);
    }
    try {
      const tokens = await running;
      this.sessions.set(user.key, tokens);
      return tokens.accessToken;
    } finally {
      this.pending.delete(user.key);
    }
  }
}

// --- Enrolment (demo seed) ------------------------------------------------------------------------------

export interface EnrolledUser {
  readonly sub: string;
  readonly credentials: UserCredentials;
  readonly status: 'created' | 'repaired' | 'unchanged';
}

interface ExistingUser {
  readonly sub: string;
  readonly totpEnabled: boolean;
}

async function findUser(pool: PoolRef, email: string): Promise<ExistingUser | undefined> {
  try {
    const user = await pool.cognito.send(
      new AdminGetUserCommand({ UserPoolId: pool.userPoolId, Username: email }),
      {
        abortSignal: within(CALL_MS),
      },
    );
    const sub = user.UserAttributes?.find((attribute) => attribute.Name === 'sub')?.Value;
    if (sub === undefined) throw new Error(`Cognito returned no subject for ${email}.`);
    return { sub, totpEnabled: (user.UserMFASettingList ?? []).includes('SOFTWARE_TOKEN_MFA') };
  } catch (error) {
    if (errorName(error) === 'UserNotFoundException') return undefined;
    throw error;
  }
}

/** Sets a new password and enrols a new TOTP secret through the `MFA_SETUP` challenge. */
async function enrol(pool: PoolRef, user: DemoUser, existing: ExistingUser): Promise<UserCredentials> {
  const password = generatePassword();
  await pool.cognito.send(
    new AdminSetUserPasswordCommand({
      UserPoolId: pool.userPoolId,
      Username: user.email,
      Password: password,
      Permanent: true,
    }),
    { abortSignal: within(CALL_MS) },
  );
  if (existing.totpEnabled) {
    // A secret nobody holds any more is switched off, so that the next sign-in asks for a new one.
    await pool.cognito.send(
      new AdminSetUserMFAPreferenceCommand({
        UserPoolId: pool.userPoolId,
        Username: user.email,
        SoftwareTokenMfaSettings: { Enabled: false, PreferredMfa: false },
      }),
      { abortSignal: within(CALL_MS) },
    );
  }
  const started = await startPasswordAuth(pool, user.email, password);
  if (started.ChallengeName !== 'MFA_SETUP') {
    throw new Error(
      `Expected the MFA_SETUP challenge for ${user.email}, got ${started.ChallengeName ?? 'none'}.`,
    );
  }
  const associated = await pool.cognito.send(
    new AssociateSoftwareTokenCommand({ Session: started.Session }),
    {
      abortSignal: within(CALL_MS),
    },
  );
  const totpSecret = associated.SecretCode;
  if (totpSecret === undefined) throw new Error('Cognito returned no TOTP secret.');
  const verified = await pool.cognito.send(
    new VerifySoftwareTokenCommand({
      Session: associated.Session,
      UserCode: await freshCode(user.email, totpSecret, Date.now),
      FriendlyDeviceName: 'bosun-demo',
    }),
    { abortSignal: within(CALL_MS) },
  );
  if (verified.Status !== 'SUCCESS')
    throw new Error(`Cognito did not accept the TOTP code of ${user.email}.`);
  const answered = await pool.cognito.send(
    new AdminRespondToAuthChallengeCommand({
      UserPoolId: pool.userPoolId,
      ClientId: pool.clientId,
      ChallengeName: 'MFA_SETUP',
      Session: verified.Session,
      ChallengeResponses: { USERNAME: challengeUser(started, user.email) },
    }),
    { abortSignal: within(CALL_MS) },
  );
  tokensOf(answered.AuthenticationResult, Date.now());
  await pool.cognito.send(
    new AdminSetUserMFAPreferenceCommand({
      UserPoolId: pool.userPoolId,
      Username: user.email,
      SoftwareTokenMfaSettings: { Enabled: true, PreferredMfa: true },
    }),
    { abortSignal: within(CALL_MS) },
  );
  return { username: user.email, password, totpSecret };
}

/**
 * Makes sure the user exists, can sign in with the stored password and TOTP secret, and returns them.
 * Idempotent: a user that signs in with what is stored is left alone; anything else is repaired by a new
 * password and a new TOTP enrolment, which keeps the user's subject (and so its memberships).
 */
export async function ensureUser(
  pool: PoolRef,
  user: DemoUser,
  stored: UserCredentials | undefined,
): Promise<EnrolledUser> {
  let existing = await findUser(pool, user.email);
  if (existing !== undefined && stored !== undefined) {
    try {
      await signIn(pool, stored);
      return { sub: existing.sub, credentials: stored, status: 'unchanged' };
    } catch (error) {
      if (!STALE_CREDENTIALS.has(errorName(error))) throw error;
    }
  }
  const created = existing === undefined;
  if (existing === undefined) {
    await pool.cognito.send(
      new AdminCreateUserCommand({
        UserPoolId: pool.userPoolId,
        Username: user.email,
        UserAttributes: [
          { Name: 'email', Value: user.email },
          { Name: 'email_verified', Value: 'true' },
          { Name: 'name', Value: user.displayName },
        ],
        // No invitation: the address is synthetic, and the password is set below.
        MessageAction: 'SUPPRESS',
      }),
      { abortSignal: within(CALL_MS) },
    );
    existing = await findUser(pool, user.email);
    if (existing === undefined)
      throw new Error(`The user ${user.email} was created and cannot be read back.`);
  }
  const credentials = await enrol(pool, user, existing);
  return { sub: existing.sub, credentials, status: created ? 'created' : 'repaired' };
}
