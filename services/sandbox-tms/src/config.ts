import { z } from 'zod';

const ConfigSchema = z.object({
  TMS_DB_CLUSTER_ARN: z
    .string()
    .regex(/^arn:aws[a-z-]*:rds:[a-z0-9-]+:\d{12}:cluster:[A-Za-z0-9-]+$/, 'must be an Aurora cluster ARN'),
  TMS_DB_SECRET_ARN: z
    .string()
    .regex(
      /^arn:aws[a-z-]*:secretsmanager:[a-z0-9-]+:\d{12}:secret:.+$/,
      'must be a Secrets Manager secret ARN',
    ),
  TMS_DB_NAME: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,62}$/, 'must be a PostgreSQL database name'),
});

export interface Config {
  readonly clusterArn: string;
  readonly secretArn: string;
  readonly database: string;
  /** Taken from the cluster ARN so the Data API client can never be pointed at another Region by the environment. */
  readonly region: string;
}

export function loadConfig(env: Readonly<Record<string, string | undefined>>): Config {
  const parsed = ConfigSchema.safeParse(env);
  if (!parsed.success) {
    const problems = parsed.error.issues
      .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid sandbox TMS configuration: ${problems}`);
  }
  const region = parsed.data.TMS_DB_CLUSTER_ARN.split(':')[3];
  if (region === undefined) {
    throw new Error('Invalid sandbox TMS configuration: TMS_DB_CLUSTER_ARN has no Region');
  }
  return {
    clusterArn: parsed.data.TMS_DB_CLUSTER_ARN,
    secretArn: parsed.data.TMS_DB_SECRET_ARN,
    database: parsed.data.TMS_DB_NAME,
    region,
  };
}
