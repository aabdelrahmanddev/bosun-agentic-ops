import { type ConnectionAuth, type ConnectionType, EnvironmentSchema } from '@bosun/contracts';
import { z } from 'zod';

/** The connector catalogue itself comes from the API (`listConnectors`); a tenant cannot add an endpoint. */

export const TYPE_FLOWS: Record<ConnectionType, string> = {
  tool_target: 'Actions and reads, through the gateway',
  document_source: 'Documents, into the context graph',
  structured_source: 'Tables, into the context graph',
};

export const AUTH_WORDS: Record<ConnectionAuth, string> = {
  oauth_consent: 'You approved access at the provider',
  oauth_client_credentials: 'A service credential, held in the vault',
  aws_iam: 'An AWS role; no stored secret',
};

/** What the person does to grant access, by how the credential is obtained. */
export const ACCESS_STEP: Record<ConnectionAuth, string> = {
  oauth_consent:
    'You will leave Bosun for a moment to approve access at the provider. The credential goes from the provider straight to the vault: it is never typed here, and no agent or workflow can read it.',
  oauth_client_credentials:
    'The platform registers the system on your gateway with the service credential your administrator placed in the vault. Nothing is typed here.',
  aws_iam: 'Access is an AWS role of your workspace. There is no secret to store.',
};

/**
 * A connection waiting for the provider's consent, kept in session storage across the redirect. When the
 * person comes back, the connection is created again, which is what turns it from pending to connected.
 */
const PendingConsentSchema = z.object({
  environment: EnvironmentSchema,
  connector: z.string().min(1).max(60),
  displayName: z.string().min(1).max(120),
});
export type PendingConsent = z.infer<typeof PendingConsentSchema>;

export const PENDING_CONSENT_KEY = 'bosun.pendingConsent';

export function rememberConsent(storage: Storage, pending: PendingConsent): void {
  storage.setItem(PENDING_CONSENT_KEY, JSON.stringify(pending));
}

/** The connection waiting for consent, if any, removed from storage so that it is completed only once. */
export function takePendingConsent(storage: Storage): PendingConsent | undefined {
  const raw = storage.getItem(PENDING_CONSENT_KEY);
  storage.removeItem(PENDING_CONSENT_KEY);
  if (raw === null) {
    return undefined;
  }
  try {
    const parsed = PendingConsentSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}
