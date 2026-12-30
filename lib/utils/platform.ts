import * as ecrAssets from 'aws-cdk-lib/aws-ecr-assets';
import * as ecs from 'aws-cdk-lib/aws-ecs';

/**
 * Every Fargate task of this stack runs on AWS Graviton (ARM64). The task definitions and the images have to agree, so both
 * take their architecture from here. The image build in `.github/workflows/*-build.yml` has to match it as well.
 */
export const RUNTIME_PLATFORM: ecs.RuntimePlatform = {
  cpuArchitecture: ecs.CpuArchitecture.ARM64,
  operatingSystemFamily: ecs.OperatingSystemFamily.LINUX,
};

export const IMAGE_PLATFORM = ecrAssets.Platform.LINUX_ARM64;
