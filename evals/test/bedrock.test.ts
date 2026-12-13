import { describe, expect, it } from 'vitest';
import { mapStopReason } from '../src/bedrock.ts';

describe('the Bedrock adapter', () => {
  it('maps Converse stop reasons as the host treats them', () => {
    expect(mapStopReason('end_turn')).toBe('end_turn');
    expect(mapStopReason('stop_sequence')).toBe('end_turn');
    expect(mapStopReason('tool_use')).toBe('tool_use');
    expect(mapStopReason('max_tokens')).toBe('max_tokens');
    expect(mapStopReason('guardrail_intervened')).toBe('refused');
    expect(mapStopReason('content_filtered')).toBe('refused');
    expect(mapStopReason('malformed_tool_use')).toBe('other');
    expect(mapStopReason(undefined)).toBe('other');
  });
});
