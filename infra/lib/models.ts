import type { StageConfig } from '@bosun/contracts';
import { Stack } from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import type { Construct } from 'constructs';

/**
 * IAM for invoking the stage's pinned models, and nothing else of Amazon Bedrock.
 *
 * A model id in the stage config is a cross-Region inference profile (`us.anthropic.claude-…`). Invoking
 * one needs two grants: the profile in this account and Region, and the foundation model in whichever
 * Region of the profile's geography AWS routes the request to. The second is limited to requests that
 * arrive through the profile, so the role cannot call the foundation model directly.
 */

/** The ids of every model the stage may call: both roles and their fallbacks, without duplicates. */
export function pinnedModelIds(models: StageConfig['models']): string[] {
  return [
    ...new Set([
      models.extract.modelId,
      models.extract.fallbackModelId,
      models.agent.modelId,
      models.agent.fallbackModelId,
    ]),
  ];
}

/** `us.anthropic.claude-haiku-5-5` → `anthropic.claude-haiku-5-5`: the foundation model behind a profile. */
export function foundationModelId(inferenceProfileId: string): string {
  const [geography, ...rest] = inferenceProfileId.split('.');
  if (geography === undefined || rest.length < 2) {
    throw new Error(
      `"${inferenceProfileId}" is not a cross-Region inference-profile id such as us.anthropic.…`,
    );
  }
  return rest.join('.');
}

export function systemInferenceProfileArn(scope: Construct, inferenceProfileId: string): string {
  const stack = Stack.of(scope);
  return `arn:aws:bedrock:${stack.region}:${stack.account}:inference-profile/${inferenceProfileId}`;
}

/**
 * Every application inference profile of the stack's account and Region. AWS names a profile's ARN by an id it
 * generates (`application-inference-profile/<id>`), not by the profile's name, so a role that serves the
 * profiles of every tenant (the pool's executor) cannot list them and needs this pattern.
 */
export function applicationInferenceProfilesOf(scope: Construct): string {
  const stack = Stack.of(scope);
  return `arn:aws:bedrock:${stack.region}:${stack.account}:application-inference-profile/*`;
}

export const APPLICATION_PROFILE_WILDCARD_REASON =
  'The executor serves every tenant and calls each one through its tenant environment application inference profile; AWS gives each profile an ARN with a generated id rather than its name, so the profiles are matched as application-inference-profile/* in this account and Region only, and the foundation-model grant is conditioned on those profiles.';

const INVOKE_ACTIONS = ['bedrock:InvokeModel', 'bedrock:InvokeModelWithResponseStream'];

/**
 * @param applicationProfileArns application inference profiles that copy the pinned models (§5.3); a call
 *   through one of them is allowed exactly like a call through the system profile.
 */
export function bedrockModelStatements(
  scope: Construct,
  models: StageConfig['models'],
  applicationProfileArns: readonly string[] = [],
): iam.PolicyStatement[] {
  const ids = pinnedModelIds(models);
  const profileArns = [...ids.map((id) => systemInferenceProfileArn(scope, id)), ...applicationProfileArns];
  return [
    new iam.PolicyStatement({
      sid: 'InvokePinnedModelProfiles',
      actions: INVOKE_ACTIONS,
      resources: profileArns,
    }),
    new iam.PolicyStatement({
      sid: 'InvokePinnedModelsThroughProfiles',
      actions: INVOKE_ACTIONS,
      // Region "*": the profile decides the Region per request. The suffix "*" covers the version part of
      // a foundation-model id (for example "-v1:0"), which the profile id does not carry.
      resources: ids.map((id) => `arn:aws:bedrock:*::foundation-model/${foundationModelId(id)}*`),
      conditions: { ArnLike: { 'bedrock:InferenceProfileArn': profileArns } },
    }),
  ];
}

export const MODEL_WILDCARD_REASON =
  'Invoking a cross-Region inference profile requires access to the foundation model in every Region of the profile, which AWS chooses per request, so the Region is "*". The model part names the pinned models only (the trailing "*" is the version suffix), and a condition limits the grant to calls made through the pinned profiles.';
