/**
 * Where alarm notifications go (docs/PARAMETERS.md, `alerting.topicArn`).
 *
 * The destination is not created by this stack: it is an SNS topic that something else owns (the landing zone, or base-infra),
 * given as an ARN. Unset, the alarms still exist (alarm state and history in the console) and notify nobody.
 */
const TOPIC_ARN = /^arn:aws[a-z-]*:sns:([a-z0-9-]+):(\d{12}):[A-Za-z0-9_-]{1,256}$/;

/**
 * Checks an alert topic ARN. A CloudWatch alarm can only notify an SNS topic in its own region, so the region of the ARN must
 * be the region of the stack (skipped when the stack region is not known at synth time).
 */
export function validateAlertTopicArn(arn: string, stackRegion: string | undefined): void {
  const match = TOPIC_ARN.exec(arn);
  if (!match) {
    throw new Error(`alerting.topicArn must be the ARN of an SNS topic (arn:aws:sns:<region>:<account>:<name>), got '${arn}'`);
  }
  if (stackRegion && !stackRegion.startsWith('${Token[') && match[1] !== stackRegion) {
    throw new Error(`alerting.topicArn is in ${match[1]}, but the stack is in ${stackRegion}: a CloudWatch alarm can only notify an SNS topic in its own region`);
  }
}
