import { describe, expect, it } from 'vitest';
import { PolicyKitError, renderTemplate } from '../src/index.ts';

const ARN = 'arn:aws:bedrock-agentcore:eu-west-1:111122223333:gateway/gw-1';

function codeOf(run: () => unknown): string | undefined {
  try {
    run();
  } catch (thrown) {
    return thrown instanceof PolicyKitError ? thrown.code : `not a PolicyKitError: ${String(thrown)}`;
  }
  return undefined;
}

describe('renderTemplate', () => {
  it('fills every occurrence of a placeholder', () => {
    const text = 'resource == AgentCore::Gateway::"{{gatewayArn}}" // {{ gatewayArn }}';
    expect(renderTemplate(text, { gatewayArn: ARN })).toBe(
      `resource == AgentCore::Gateway::"${ARN}" // ${ARN}`,
    );
  });

  it('refuses a placeholder that has no value', () => {
    expect(codeOf(() => renderTemplate('{{gatewayArn}} {{region}}', { gatewayArn: ARN }))).toBe('template');
  });

  it('refuses a value that no placeholder uses', () => {
    expect(codeOf(() => renderTemplate('{{gatewayArn}}', { gatewayArn: ARN, region: 'eu-west-1' }))).toBe(
      'template',
    );
  });

  it('refuses a value that could end the string literal it is placed in', () => {
    for (const value of ['a"b', 'a\\b', 'a\nb', '', 'a{{b}}']) {
      expect(codeOf(() => renderTemplate('{{gatewayArn}}', { gatewayArn: value }))).toBe('template');
    }
  });

  it('refuses a malformed placeholder and a brace pair that is left over', () => {
    expect(codeOf(() => renderTemplate('{{gateway-arn}}', {}))).toBe('template');
    expect(codeOf(() => renderTemplate('{{gatewayArn}', {}))).toBe('template');
  });

  it('does not read values from the prototype chain', () => {
    expect(codeOf(() => renderTemplate('{{toString}}', {}))).toBe('template');
  });
});
