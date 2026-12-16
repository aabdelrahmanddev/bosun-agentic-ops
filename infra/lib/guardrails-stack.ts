import { resourcePrefix } from '@bosun/contracts';
import { CfnOutput, Stack, type StackProps } from 'aws-cdk-lib';
import * as budgets from 'aws-cdk-lib/aws-budgets';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as subscriptions from 'aws-cdk-lib/aws-sns-subscriptions';
import type { Construct } from 'constructs';
import type { StageProps } from './shared.ts';

/**
 * The cost guardrail, deployed before anything that costs money: one monthly AWS Budgets cost budget for
 * the account and its alerts. Nothing else lives here, so the stack deploys in seconds and never fails for
 * a reason that has to do with the platform.
 *
 * The design's "hard stop at $85" (§13.2) is an alert here, not a budget action: a budget action that stops
 * resources needs an IAM role with deny rights over the account and, in the mode that does not act alone,
 * a manual approval. Stopping is `make destroy`, which the 85 % alert asks for.
 *
 * The budget covers the account this stack is in. A stage on three accounts (`demo`) needs the budget in
 * the organization's management account to see all three.
 */
export class GuardrailsStack extends Stack {
  readonly alertTopic: sns.Topic;

  constructor(scope: Construct, id: string, props: StackProps & StageProps) {
    super(scope, id, props);
    const { config } = props;
    const prefix = resourcePrefix(config.stage);

    // Not encrypted with a KMS key, on purpose. A budget alert holds the budget name, a threshold and an
    // amount, nothing confidential. AWS Budgets can publish to an encrypted topic only through a
    // customer-managed key whose policy names the service; a mistake there loses alerts without any error,
    // which is the worse failure for the one control that protects the budget.
    this.alertTopic = new sns.Topic(this, 'BudgetAlerts', {
      topicName: `${prefix}-budget-alerts`,
      displayName: `Bosun ${config.stage} budget alerts`,
      enforceSSL: true,
    });
    this.alertTopic.addSubscription(new subscriptions.EmailSubscription(config.ownerEmail));
    this.alertTopic.addToResourcePolicy(
      new iam.PolicyStatement({
        sid: 'BudgetsPublishes',
        principals: [new iam.ServicePrincipal('budgets.amazonaws.com')],
        actions: ['sns:Publish'],
        resources: [this.alertTopic.topicArn],
        conditions: {
          StringEquals: { 'aws:SourceAccount': this.account },
          ArnLike: { 'aws:SourceArn': `arn:aws:budgets::${this.account}:*` },
        },
      }),
    );

    // The owner is also a direct e-mail subscriber of each alert: an SNS e-mail subscription delivers
    // nothing until its confirmation link has been clicked, and a budget alert must not depend on that.
    const subscribers: budgets.CfnBudget.SubscriberProperty[] = [
      { subscriptionType: 'SNS', address: this.alertTopic.topicArn },
      { subscriptionType: 'EMAIL', address: config.ownerEmail },
    ];
    const alert = (
      notificationType: 'ACTUAL' | 'FORECASTED',
      threshold: number,
    ): budgets.CfnBudget.NotificationWithSubscribersProperty => ({
      notification: {
        notificationType,
        comparisonOperator: 'GREATER_THAN',
        threshold,
        thresholdType: 'PERCENTAGE',
      },
      subscribers,
    });

    new budgets.CfnBudget(this, 'MonthlyBudget', {
      budget: {
        budgetName: `${prefix}-monthly`,
        budgetType: 'COST',
        timeUnit: 'MONTHLY',
        budgetLimit: { amount: config.budget.monthlyUsd, unit: 'USD' },
      },
      notificationsWithSubscribers: [
        ...config.budget.actualAlertPct.map((pct) => alert('ACTUAL', pct)),
        ...config.budget.forecastAlertPct.map((pct) => alert('FORECASTED', pct)),
      ],
    });

    new CfnOutput(this, 'BudgetAlertTopicArn', { value: this.alertTopic.topicArn });
  }
}
