import { RemovalPolicy } from 'aws-cdk-lib';

/**
 * Per-stage sizing. "dev" is the cheapest footprint that still exercises the production topology (separate API and
 * worker services, Aurora Serverless v2, private subnets); "prod" adds redundancy and retention.
 * All values are starting points, not benchmarks: tune them from load tests (docs/05-engineering-documentation.md).
 */
export interface StageConfig {
  stage: string;
  /** NAT gateways (1 in dev to save cost; one per AZ in prod for AZ independence). */
  natGateways: number;
  /** Interface VPC endpoints for Secrets Manager, KMS, Bedrock Runtime, ECR, CloudWatch Logs. */
  interfaceEndpoints: boolean;
  auroraMinAcu: number;
  auroraMaxAcu: number;
  auroraReaders: number;
  backupRetentionDays: number;
  apiCpu: number;
  apiMemoryMiB: number;
  apiMinTasks: number;
  apiMaxTasks: number;
  workerCpu: number;
  workerMemoryMiB: number;
  workerMinTasks: number;
  workerMaxTasks: number;
  logRetentionDays: number;
  deletionProtection: boolean;
  removalPolicy: RemovalPolicy;
  /** Regions the Bedrock IAM policy allows foundation-model calls in (EU cross-Region inference destinations). */
  bedrockRegions: string[];
  /** Alarm when the oldest claimable work item has waited longer than this (seconds). */
  queueAgeAlarmSeconds: number;
}

/**
 * EU Regions an `eu.` cross-Region inference profile can route to. Prior knowledge (2026-12-08), not re-verified on
 * the Bedrock "supported Regions for inference profiles" page: check it before deploying and when adding a model.
 */
export const EU_BEDROCK_REGIONS = ['eu-central-1', 'eu-central-2', 'eu-west-1', 'eu-west-3', 'eu-north-1', 'eu-south-1', 'eu-south-2'];

export const STAGES: Record<string, StageConfig> = {
  dev: {
    stage: 'dev',
    natGateways: 1,
    interfaceEndpoints: false,
    auroraMinAcu: 0.5,
    auroraMaxAcu: 4,
    auroraReaders: 0,
    backupRetentionDays: 1,
    apiCpu: 512,
    apiMemoryMiB: 1024,
    apiMinTasks: 1,
    apiMaxTasks: 3,
    workerCpu: 512,
    workerMemoryMiB: 1024,
    workerMinTasks: 1,
    workerMaxTasks: 3,
    logRetentionDays: 14,
    deletionProtection: false,
    removalPolicy: RemovalPolicy.DESTROY,
    bedrockRegions: EU_BEDROCK_REGIONS,
    queueAgeAlarmSeconds: 300,
  },
  prod: {
    stage: 'prod',
    natGateways: 2,
    interfaceEndpoints: true,
    auroraMinAcu: 1,
    auroraMaxAcu: 32,
    auroraReaders: 1,
    backupRetentionDays: 14,
    apiCpu: 1024,
    apiMemoryMiB: 2048,
    apiMinTasks: 2,
    apiMaxTasks: 12,
    workerCpu: 1024,
    workerMemoryMiB: 2048,
    workerMinTasks: 2,
    workerMaxTasks: 20,
    logRetentionDays: 365,
    deletionProtection: true,
    removalPolicy: RemovalPolicy.RETAIN,
    bedrockRegions: EU_BEDROCK_REGIONS,
    queueAgeAlarmSeconds: 120,
  },
};
