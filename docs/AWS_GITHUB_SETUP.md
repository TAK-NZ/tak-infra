# AWS GitHub Actions Setup for TakInfra

This guide covers setting up GitHub Actions for the TakInfra repository, building on the base infrastructure already configured in BaseInfra.

## Prerequisites

**⚠️ Important:** Steps 1-2 from the [BaseInfra AWS GitHub Setup](https://github.com/TAK-NZ/base-infra/blob/main/docs/AWS_GITHUB_SETUP.md) must be completed first:
- Route 53 DNS setup
- GitHub OIDC Identity Provider and IAM roles

> **Note:** The organization variables and secrets configured in BaseInfra will be used for both environments.

## 3. GitHub Environment Setup for TakInfra

### 3.1 Create Environments

In your TakInfra GitHub repository, go to **Settings → Environments** and create:

1. **`production`** environment
   - **Protection rules:**
     - Required reviewers: Add team leads
     - Wait timer: 5 minutes
     - Deployment branches and tags: Select "Selected branches and tags"
       - Add rule: "v*" (for version tags like v1.0.0)

2. **`demo`** environment
   - **Protection rules:**
     - Deployment branches and tags: Select "Selected branches and tags"
       - Add rule: "main"
   - **Environment variables:**
     - `DEMO_TEST_DURATION`: `300` (wait time in seconds, default 5 minutes)

## 4. Branch Protection Setup

**Configure branch protection for `main`** to ensure only tested code is deployed:

1. Go to **Settings → Branches → Add rule**
2. **Branch name pattern**: `main`
3. **Enable these protections:**
   - ☑️ Require a pull request before merging
   - ☑️ Require status checks to pass before merging
     - ☑️ Require branches to be up to date before merging
     - ☑️ Status checks: Select "Test CDK code" after first workflow run

A pull request that changes only documentation (`docs/**` and Markdown files in the repository root) skips the
tests of "Test CDK code". The `build-test` check still reports, as skipped, and a skipped job counts as passed, so the
check can stay required. Do not add a `paths-ignore` filter to the `pull_request` trigger: the check would never
report and a documentation-only pull request could not be merged. The workflow runs the tests whenever it cannot tell.

## 5. Breaking Change Detection for TakInfra

### 5.1 What is blocked

`scripts/github/validate-changeset.sh` creates a CloudFormation change set for the stack and stops the deploy if
the change set **deletes any resource** (change action `Remove`). It runs in Demo Deployment and in Production
Deployment, before `cdk deploy`. Resource replacements are not checked.

The change set is made from the template that the deploy step uses, with the same profile, stack name, context and
image tag. Removals of `AWS::Lambda::Version` are ignored: CDK names that resource after the function's properties,
so a new function image or code removes one Version and adds another. A Version is an immutable snapshot and
holds no data.

If CloudFormation cannot create the change set at all (for example an early validation error), the script
prints a warning and skips the check. CloudFormation then enforces its own constraints during the deploy.

### 5.2 Accepting a deliberate delete

A delete passes only when its CloudFormation logical ID is listed in `.github/accepted-deletes.txt`. The
failing step prints the logical IDs it blocked. Add them, with a comment, in the same pull request that
removes the resource, so a reviewer sees both. Keep the entry until the change has reached Production (the
next `v*` tag), because Demo and Production can see different deletes, then remove it in a later PR.

There is no override in the commit message or in a workflow input. For an emergency, deploy by hand with the
break-glass procedure instead of the pipeline.

## 6. GitHub Actions Workflows

### 6.1 Workflow Architecture

### 6.2 Demo Deployment Workflow (`demo-deploy.yml`)

**Triggers:**
- Push to `main` branch
- Manual dispatch

**Jobs:**
1. **test**: Run CDK unit tests and linting
2. **build-images**: Build TAK server Docker images for demo environment
3. **deploy-demo**: Synthesize with the built image tag, validate the change set against the live Demo stack, deploy

Demo stays on the `dev-test` profile for the whole run. It is not switched to the prod profile and back, so the
TAK Server restarts once per deploy and not twice. The prod profile is covered by the CDK unit tests, and by
Production Deployment on a version tag. To try the prod profile on a live stack, deploy it by hand to Test.

Every CDK command in this workflow uses the same flags, defined once as `CDK_CONTEXT` at the top of the file
(`envType=dev-test`, `stackName`, `pkiKmsCaEnabled=false`, `letsEncryptMode=production`,
`useS3TAKServerConfigFile=true`), plus `usePreBuiltImages` and the built image tag. A unit test checks that
`pkiKmsCaEnabled=false` is in that set.

### 6.3 Production Deployment Workflow (`production-deploy.yml`)

**Triggers:**
- Version tags (`v*`)
- Manual dispatch

**Jobs:**
1. **test**: Run CDK unit tests
2. **build-images**: Build TAK server Docker images for production
3. **deploy-production**: Deploy to production with built images (requires approval)

### 6.4 Build Workflows

**Demo Build (`demo-build.yml`):**
- Called by Demo Deployment (every push to main); it has no push trigger of its own
- Uses `dev-test` context from cdk.json
- Builds TAK server image with tak-nz branding
- Pushes to demo ECR repository

**Production Build (`production-build.yml`):**
- Called by Production Deployment (version tags); it has no tag trigger of its own
- Uses `prod` context from cdk.json
- Builds TAK server image with production configuration
- Pushes to production ECR repository

### 6.5 Required Organization Secrets and Variables

The core organization secrets (`DEMO_AWS_ACCOUNT_ID`, `DEMO_AWS_ROLE_ARN`, `DEMO_AWS_REGION`,
`PROD_AWS_ACCOUNT_ID`, `PROD_AWS_ROLE_ARN`, `PROD_AWS_REGION`) and variables (`DEMO_STACK_NAME`,
`DEMO_TEST_DURATION`, `DEMO_R53_ZONE_NAME`) are configured once at the organization level in
[BaseInfra's setup guide](https://github.com/TAK-NZ/base-infra/blob/main/docs/AWS_GITHUB_SETUP.md#3-github-organization-setup-one-time-configuration)
and used by every layer, including this one.

This layer adds two optional variables for the production deploy (`production-deploy.yml`):

| Variable | Used for |
|---|---|
| `PROD_PKI_ALERT_EMAIL` | `--context pkiAlertEmail`: receives the certificate alert and critical messages (every Root CA signature, expiry warnings, failed rotations) |
| `PROD_PKI_INFO_EMAIL` | `--context pkiInfoEmail`: receives the informational messages (a rotation step happened) |

Without them the alarms still exist, but nobody gets the mail. The Demo stack is not set up for the first-boot PKI yet (`demo-deploy.yml`), so it has no equivalent.

## 7. Composite Actions

Location: `.github/actions/setup-cdk/action.yml`. Same purpose and benefits as
[BaseInfra's composite action](https://github.com/TAK-NZ/base-infra/blob/main/docs/AWS_GITHUB_SETUP.md#8-composite-actions) -
consolidates checkout, Node.js setup, AWS credentials, and dependency installation into one step.

## 8. Verification

Test the TakInfra setup:

1. **Demo Deployment:** Push to `main` branch - Should run the tests, build the image, validate the change set and deploy demo with the dev-test profile
2. **Production:** Create and push version tag (v1.0.0) - Should require approval before deployment

### 8.1 Deployment Flow

**Main Branch Push:**
```
Push to main → Tests + Build → Change set validation → Demo (dev-test profile)
```

**Version Tag Push:**
```
Tag v* → Tests + Build → Change set validation → Production (prod profile) [requires approval]
```

**Benefits:**
- Demo is stable: it is not switched between profiles, so the TAK Server restarts once per deploy
- Deletes are blocked in both environments unless a reviewed pull request accepts them
- Separation: Independent workflows for demo and production deployment

## 9. Troubleshooting

### 9.1 Common Workflow Issues

Generic workflow issues (missing secrets/variables, breaking-change validation, image build
failures, CDK synthesis errors, deployment timeouts, composite action errors) and their solutions
are covered in
[BaseInfra's troubleshooting table](https://github.com/TAK-NZ/base-infra/blob/main/docs/AWS_GITHUB_SETUP.md#10-troubleshooting) -
identical here. TakInfra adds one more:

| Issue | Symptoms | Solution |
|-------|----------|----------|
| **TAK Server Download** | S3 download errors | Verify BaseInfra S3 bucket exists and contains TAK server zip |

### 9.2 TAK Server Specific Issues

**Common TAK Server Problems:**

- **Version Mismatch:** Ensure TAK server version in cdk.json matches available zip file
- **Branding Issues:** Verify branding files exist in docker-container/branding/
- **Configuration Errors:** Check TAK server configuration in docker-container/scripts/
- **Certificate Issues:** Verify Let's Encrypt configuration for production

**Troubleshooting Steps:**

1. Check TAK server version in cdk.json
2. Verify stack status in CloudFormation console
3. Review stack events for specific error messages
4. Confirm ECR images are built and tagged correctly
5. Test database connectivity through AWS console
6. Check ECS service logs for container startup issues

### 9.3 Breaking Change Detection

A failed "Validate Change Set" step lists the resources the deploy would delete. If the delete is intended, add the
logical IDs to `.github/accepted-deletes.txt` in a pull request (see §5.2), review the change and plan for
downtime, then monitor the deployment and verify functionality.

### 9.4 Dependencies on BaseInfra and AuthInfra

**Required BaseInfra Resources:**
- VPC and networking (subnets, security groups)
- ECS cluster and service discovery
- KMS keys for encryption
- Route 53 hosted zones
- S3 buckets for CDK assets and TAK server images
- ECR repositories

**Required AuthInfra Resources:**
- PostgreSQL database cluster
- Redis cluster (for session management)
- Application Load Balancer (for OIDC integration)
- Secrets Manager secrets (for database credentials)

Ensure both BaseInfra and AuthInfra are deployed and stable before deploying TakInfra changes.