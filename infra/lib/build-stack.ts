import { CfnOutput, Duration, Stack, type StackProps } from 'aws-cdk-lib';
import * as codebuild from 'aws-cdk-lib/aws-codebuild';
import * as ecr from 'aws-cdk-lib/aws-ecr';
import * as iam from 'aws-cdk-lib/aws-iam';
import type * as s3 from 'aws-cdk-lib/aws-s3';
import type { Construct } from 'constructs';
import {
  buildProjectName,
  buildSourceBucketName,
  DEFAULT_SOURCE_KEY,
  DOCKERFILES,
  ecrRepositoryName,
} from './names.ts';
import { acknowledge, logGroup, privateBucket, removalPolicy, type StageProps } from './shared.ts';

/**
 * One shell command that builds and pushes an image unless its tag is already in the repository. Tags are
 * immutable, so a build that pushed one image and then failed can simply be started again.
 */
function imageCommand(image: 'CONTROL_PLANE' | 'AGENT_HOST'): string {
  const reference = `"$${image}_REPOSITORY:$IMAGE_TAG"`;
  return [
    `if aws ecr describe-images --repository-name "$${image}_REPOSITORY_NAME" --image-ids imageTag="$IMAGE_TAG" > /dev/null 2>&1;`,
    `then echo "${image}: the tag $IMAGE_TAG exists, nothing to build";`,
    `else docker build --platform linux/arm64 -f "$${image}_DOCKERFILE" -t ${reference} . && docker push ${reference};`,
    'fi',
  ].join(' ');
}

/**
 * Builds the two container images in AWS (D-016): the control plane for ECS on Fargate and the agent host
 * for AgentCore Runtime. Both must be ARM64, and no Docker daemon exists on the machine that deploys.
 *
 * `scripts/deploy.ts` uploads a source archive, starts the project with `IMAGE_TAG` set to the archive's
 * hash, and reads the digests back. Tags are immutable, so a tag names one image for ever, and the stacks
 * refer to images by digest.
 */
export class BuildStack extends Stack {
  readonly repositories: Readonly<Record<keyof typeof DOCKERFILES, ecr.Repository>>;
  readonly sourceBucket: s3.Bucket;
  readonly project: codebuild.Project;

  constructor(
    scope: Construct,
    id: string,
    props: StackProps & StageProps & { readonly poolAccount: string },
  ) {
    super(scope, id, props);
    const { config, settings } = props;
    const stage = config.stage;

    const repository = (image: keyof typeof DOCKERFILES): ecr.Repository =>
      new ecr.Repository(this, `${image}-repository`, {
        repositoryName: ecrRepositoryName(stage, image),
        imageTagMutability: ecr.TagMutability.IMMUTABLE,
        imageScanOnPush: true,
        encryption: ecr.RepositoryEncryption.AES_256,
        lifecycleRules: [{ description: 'Keep the last 10 images', maxImageCount: 10 }],
        removalPolicy: removalPolicy(settings),
        emptyOnDelete: !settings.retainData,
      });
    this.repositories = {
      'control-plane': repository('control-plane'),
      'agent-host': repository('agent-host'),
    };

    // The agent host runs in the pool account. AgentCore Runtime pulls the image with the runtime's
    // execution role, so that account may pull this one repository, and nothing else.
    if (props.poolAccount !== this.account) {
      this.repositories['agent-host'].addToResourcePolicy(
        new iam.PolicyStatement({
          sid: 'PoolAccountPulls',
          principals: [new iam.AccountPrincipal(props.poolAccount)],
          actions: ['ecr:BatchGetImage', 'ecr:GetDownloadUrlForLayer', 'ecr:BatchCheckLayerAvailability'],
        }),
      );
    }

    this.sourceBucket = privateBucket(
      this,
      'SourceBucket',
      {
        bucketName: buildSourceBucketName(stage, this.account, this.region),
        versioned: true,
        lifecycleRules: [
          {
            id: 'ExpireSourceArchives',
            expiration: Duration.days(7),
            noncurrentVersionExpiration: Duration.days(1),
            abortIncompleteMultipartUploadAfter: Duration.days(1),
          },
        ],
      },
      settings,
    );
    acknowledge(
      this.sourceBucket,
      'AwsSolutions-S1',
      'The bucket holds source archives of this repository for at most seven days and is written by the deploy script only. Server access logs would need a second bucket in a stack whose purpose is to exist before everything else.',
    );

    const buildLogs = logGroup(this, 'BuildLogs', `/bosun/${stage}/image-build`, settings);
    const role = new iam.Role(this, 'BuildRole', {
      roleName: `${buildProjectName(stage)}-build`,
      assumedBy: new iam.ServicePrincipal('codebuild.amazonaws.com'),
      description: 'Builds the control-plane and agent-host images and pushes them to their repositories.',
    });

    const repositoryUri = (image: keyof typeof DOCKERFILES) => this.repositories[image].repositoryUri;
    this.project = new codebuild.Project(this, 'ImageBuild', {
      projectName: buildProjectName(stage),
      description: 'Builds the two ARM64 container images of the stage from a source archive.',
      role,
      source: codebuild.Source.s3({ bucket: this.sourceBucket, path: DEFAULT_SOURCE_KEY }),
      environment: {
        buildImage: codebuild.LinuxArmBuildImage.AMAZON_LINUX_2023_STANDARD_3_0,
        computeType: codebuild.ComputeType.SMALL,
        // `docker build` needs the Docker daemon of the build host.
        privileged: true,
        environmentVariables: {
          IMAGE_TAG: { value: 'unset' },
          REGISTRY: { value: `${this.account}.dkr.ecr.${this.region}.amazonaws.com` },
          CONTROL_PLANE_REPOSITORY: { value: repositoryUri('control-plane') },
          AGENT_HOST_REPOSITORY: { value: repositoryUri('agent-host') },
          CONTROL_PLANE_REPOSITORY_NAME: { value: this.repositories['control-plane'].repositoryName },
          AGENT_HOST_REPOSITORY_NAME: { value: this.repositories['agent-host'].repositoryName },
          CONTROL_PLANE_DOCKERFILE: { value: DOCKERFILES['control-plane'] },
          AGENT_HOST_DOCKERFILE: { value: DOCKERFILES['agent-host'] },
        },
      },
      timeout: Duration.minutes(30),
      logging: { cloudWatch: { logGroup: buildLogs } },
      buildSpec: codebuild.BuildSpec.fromObject({
        version: '0.2',
        phases: {
          pre_build: {
            commands: [
              'test "$IMAGE_TAG" != "unset"',
              'aws ecr get-login-password --region "$AWS_DEFAULT_REGION" | docker login --username AWS --password-stdin "$REGISTRY"',
            ],
          },
          build: { commands: [imageCommand('CONTROL_PLANE'), imageCommand('AGENT_HOST')] },
        },
      }),
    });
    for (const image of Object.keys(DOCKERFILES) as (keyof typeof DOCKERFILES)[]) {
      this.repositories[image].grantPush(role);
      // The build asks whether the tag exists before it builds.
      this.repositories[image].grant(role, 'ecr:DescribeImages');
    }

    // Privileged mode is what lets the build host run the Docker daemon that builds the images.
    acknowledge(
      this.project,
      'AwsSolutions-CB4',
      'The project produces no artifacts: its only outputs are images in ECR, which encrypts them, and logs.',
    );
    acknowledge(
      role,
      'AwsSolutions-IAM5',
      'Generated by CDK for the project: log streams of its one log group, report groups named after the project, the objects under the source prefix, and ecr:GetAuthorizationToken, which has no resource type and requires "*".',
    );

    new CfnOutput(this, 'BuildProjectName', { value: this.project.projectName });
    new CfnOutput(this, 'SourceBucketName', { value: this.sourceBucket.bucketName });
    new CfnOutput(this, 'ControlPlaneRepositoryUri', { value: repositoryUri('control-plane') });
    new CfnOutput(this, 'AgentHostRepositoryUri', { value: repositoryUri('agent-host') });
  }
}
