import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { App } from 'aws-cdk-lib';
import { Platform } from 'aws-cdk-lib/aws-ecr-assets';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import { STAGES } from '../lib/config';
import { PlatformStack } from '../lib/platform-stack';

/**
 * cdk deploy -c stage=dev                       (defaults: eu-central-1, image built from the repository Dockerfile)
 * cdk deploy -c stage=prod -c imageUri=<ecr uri:tag> -c alarmEmail=ops@example.com -c cloudFrontPrefixListId=pl-...
 */
const app = new App();
const ctx = (k: string): string | undefined => app.node.tryGetContext(k) || undefined;
const stage = ctx('stage') ?? 'dev';
const config = STAGES[stage];
if (!config) throw new Error(`unknown stage "${stage}" (expected one of ${Object.keys(STAGES).join(', ')})`);

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const webDist = path.join(root, 'packages/web/dist');
const imageUri = ctx('imageUri');

new PlatformStack(app, `AgenticPlatform-${stage}`, {
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: ctx('region') ?? process.env.CDK_DEFAULT_REGION ?? 'eu-central-1' },
  description: `Agentic operations platform (${stage}): multi-tenant AI agents and workflow automation`,
  config,
  image: imageUri ? ecs.ContainerImage.fromRegistry(imageUri) : ecs.ContainerImage.fromAsset(root, { file: 'Dockerfile', platform: Platform.LINUX_ARM64 }),
  webDist: existsSync(path.join(webDist, 'index.html')) ? webDist : undefined,
  bedrockModelPattern: ctx('bedrockModelPattern'),
  bedrockSmallModelId: ctx('bedrockSmallModelId'),
  bedrockLargeModelId: ctx('bedrockLargeModelId'),
  auroraPostgresVersion: ctx('auroraPostgresVersion'),
  cloudFrontPrefixListId: ctx('cloudFrontPrefixListId'),
  webAclArn: ctx('webAclArn'),
  domainName: ctx('domainName'),
  certificateArn: ctx('certificateArn'),
  alarmEmail: ctx('alarmEmail'),
  extraCallbackUrls: ctx('extraCallbackUrls')?.split(','),
});
