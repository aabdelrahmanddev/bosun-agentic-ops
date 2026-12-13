import { Match } from 'aws-cdk-lib/assertions';
import { describe, expect, it } from 'vitest';
import {
  DEPLOY_INPUTS,
  placeholderStage,
  property,
  resourcesOfType,
  synthesize,
  THREE_ACCOUNTS,
} from './helpers.ts';

describe('Guardrails stack', () => {
  const template = placeholderStage('dev').template('Bosun-dev-Guardrails');

  it('has a monthly cost budget of 100 USD', () => {
    template.hasResourceProperties('AWS::Budgets::Budget', {
      Budget: {
        BudgetName: 'bosun-dev-monthly',
        BudgetType: 'COST',
        TimeUnit: 'MONTHLY',
        BudgetLimit: { Amount: 100, Unit: 'USD' },
      },
    });
  });

  it('alerts at 60 % and 85 % of actual and 100 % of forecast spend', () => {
    const [[, budget] = []] = resourcesOfType(
      placeholderStage('dev').json('Bosun-dev-Guardrails'),
      'AWS::Budgets::Budget',
    );
    const notifications = property<
      {
        Notification: {
          NotificationType: string;
          Threshold: number;
          ThresholdType: string;
          ComparisonOperator: string;
        };
        Subscribers: { SubscriptionType: string }[];
      }[]
    >(budget, 'NotificationsWithSubscribers').map((entry) => ({
      type: entry.Notification.NotificationType,
      threshold: entry.Notification.Threshold,
      unit: entry.Notification.ThresholdType,
      operator: entry.Notification.ComparisonOperator,
      subscribers: entry.Subscribers.map((subscriber) => subscriber.SubscriptionType).sort(),
    }));
    const expected = (type: string, threshold: number) => ({
      type,
      threshold,
      unit: 'PERCENTAGE',
      operator: 'GREATER_THAN',
      subscribers: ['EMAIL', 'SNS'],
    });
    expect(notifications).toEqual([
      expected('ACTUAL', 60),
      expected('ACTUAL', 85),
      expected('FORECASTED', 100),
    ]);
  });

  it('sends alerts to a topic that only AWS Budgets may publish to, over TLS, with the owner subscribed', () => {
    template.resourceCountIs('AWS::SNS::Topic', 1);
    template.hasResourceProperties('AWS::SNS::Subscription', { Protocol: 'email' });
    template.hasResourceProperties('AWS::SNS::TopicPolicy', {
      PolicyDocument: {
        Statement: [
          Match.objectLike({ Effect: 'Deny', Condition: { Bool: { 'aws:SecureTransport': 'false' } } }),
          Match.objectLike({
            Effect: 'Allow',
            Principal: { Service: 'budgets.amazonaws.com' },
            Action: 'sns:Publish',
          }),
        ],
      },
    });
  });

  it('holds nothing else: no budget action and no role', () => {
    const types = new Set(
      Object.values(template.toJSON().Resources as Record<string, { Type: string }>).map((r) => r.Type),
    );
    types.delete('AWS::CDK::Metadata');
    expect([...types].sort()).toEqual([
      'AWS::Budgets::Budget',
      'AWS::SNS::Subscription',
      'AWS::SNS::Topic',
      'AWS::SNS::TopicPolicy',
    ]);
  });

  it('subscribes the owner address from the environment', () => {
    const real = synthesize('dev', THREE_ACCOUNTS, DEPLOY_INPUTS).template('Bosun-dev-Guardrails');
    real.hasResourceProperties('AWS::SNS::Subscription', { Endpoint: 'owner@example.com' });
  });
});
