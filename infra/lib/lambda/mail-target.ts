import { createHash, createHmac } from 'node:crypto';
import { DemoToolInputs } from '@bosun/contracts';

/**
 * The `mail` gateway target: one tool, `sendEmail`, that sends a plain-text message through Amazon SES.
 *
 * It lives in `infra/` because it is a connector of the demonstration, not a service of the platform: the
 * gateway invokes it like any tenant system, after the policy engine and the request interceptor have
 * decided. It trusts nothing but its own configuration: the sender address is fixed by the deployment, and
 * the arguments are parsed with the schema of `mail___sendEmail` in `@bosun/contracts`.
 *
 * The request is signed here with Signature Version 4 instead of an SDK client, because the repository has
 * no SES client and this work package may not add a dependency.
 */

/** The part of the Lambda context a gateway target reads: AgentCore passes the tool name here. */
interface TargetContext {
  readonly clientContext?: { readonly custom?: Readonly<Record<string, string | undefined>> };
}

const TOOL = 'sendEmail';
const SERVICE = 'ses';

function required(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === '') throw new Error(`Missing environment variable ${name}.`);
  return value;
}

const sha256 = (data: string): string => createHash('sha256').update(data, 'utf8').digest('hex');
const hmac = (key: string | Buffer, data: string): Buffer =>
  createHmac('sha256', key).update(data, 'utf8').digest();

/** Headers of a signed JSON POST to an AWS service endpoint. */
export function signedHeaders(input: {
  readonly host: string;
  readonly path: string;
  readonly region: string;
  readonly body: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly sessionToken: string | undefined;
  readonly now: Date;
}): Record<string, string> {
  const amzDate = input.now.toISOString().replace(/[-:]|\.\d{3}/g, '');
  const date = amzDate.slice(0, 8);
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    host: input.host,
    'x-amz-date': amzDate,
    ...(input.sessionToken === undefined ? {} : { 'x-amz-security-token': input.sessionToken }),
  };
  const names = Object.keys(headers).sort();
  const canonicalRequest = [
    'POST',
    input.path,
    '',
    ...names.map((name) => `${name}:${headers[name] ?? ''}`),
    '',
    names.join(';'),
    sha256(input.body),
  ].join('\n');
  const scope = `${date}/${input.region}/${SERVICE}/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256(canonicalRequest)].join('\n');
  const signingKey = hmac(
    hmac(hmac(hmac(`AWS4${input.secretAccessKey}`, date), input.region), SERVICE),
    'aws4_request',
  );
  const signature = hmac(signingKey, stringToSign).toString('hex');
  return {
    ...headers,
    authorization: `AWS4-HMAC-SHA256 Credential=${input.accessKeyId}/${scope}, SignedHeaders=${names.join(';')}, Signature=${signature}`,
  };
}

export async function handler(event: unknown, context: TargetContext): Promise<{ messageId: string }> {
  // `<target>___<tool>`. A target with one tool still checks it: a schema change at the gateway must not
  // turn another tool name into a mail.
  const toolName = context.clientContext?.custom?.bedrockAgentCoreToolName;
  if (toolName !== undefined && toolName.split('___').at(-1) !== TOOL) {
    throw new Error(`Unknown tool "${toolName}".`);
  }
  const args = DemoToolInputs.mail___sendEmail.parse(event);

  const region = required('AWS_REGION');
  const host = `email.${region}.amazonaws.com`;
  const path = '/v2/email/outbound-emails';
  const body = JSON.stringify({
    FromEmailAddress: required('MAIL_FROM'),
    Destination: { ToAddresses: [args.to] },
    Content: {
      Simple: {
        Subject: { Data: args.subject, Charset: 'UTF-8' },
        Body: { Text: { Data: args.body, Charset: 'UTF-8' } },
      },
    },
  });
  const response = await fetch(`https://${host}${path}`, {
    method: 'POST',
    body,
    headers: signedHeaders({
      host,
      path,
      region,
      body,
      accessKeyId: required('AWS_ACCESS_KEY_ID'),
      secretAccessKey: required('AWS_SECRET_ACCESS_KEY'),
      sessionToken: process.env.AWS_SESSION_TOKEN,
      now: new Date(),
    }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) {
    // The status only: the response text of SES can repeat the recipient address, which is personal data.
    throw new Error(`Amazon SES refused the message with status ${response.status}.`);
  }
  const result: unknown = await response.json();
  const messageId =
    typeof result === 'object' &&
    result !== null &&
    'MessageId' in result &&
    typeof result.MessageId === 'string'
      ? result.MessageId
      : '';
  return { messageId };
}
