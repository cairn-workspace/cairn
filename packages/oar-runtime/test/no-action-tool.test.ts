import { describe, expect, it } from 'vitest';
import {
  createSharedNoActionNeededTool,
  NO_ACTION_REASONS,
  parseTurnEvidence,
  TURN_EVIDENCE_SCHEMA,
} from '../src/mcp/no-action-tool.js';

describe('no-action-tool', () => {
  it('validates parseTurnEvidence across undefined, string arrays, and invalid inputs', () => {
    expect(parseTurnEvidence(undefined)).toBeUndefined();
    expect(parseTurnEvidence([])).toEqual([]);
    expect(parseTurnEvidence(['exit=0', 'ok'])).toEqual(['exit=0', 'ok']);
    expect(() => parseTurnEvidence('not-an-array')).toThrow('evidence must be an array of strings');
    expect(() => parseTurnEvidence([123])).toThrow('evidence must be an array of strings');
    expect(() =>
      parseTurnEvidence(['ok', null], (message) => new TypeError(`custom:${message}`)),
    ).toThrow(TypeError);
  });

  it('creates always-loaded no_action_needed tool with custom audience and records valid calls', () => {
    const recorded: Array<{ reason: string; evidence?: readonly string[] | undefined }> = [];
    const tool = createSharedNoActionNeededTool(
      {
        record: (input) => {
          recorded.push(input);
          return { ok: true, reason: input.reason };
        },
        badRequest: (message) => new RangeError(message),
      },
      { audience: 'the team' },
    );

    expect(tool.name).toBe('no_action_needed');
    expect(tool.alwaysLoad).toBe(true);
    expect(tool.description).toContain('the team');
    expect(tool.inputSchema).toMatchObject({
      type: 'object',
      additionalProperties: false,
      required: ['reason'],
      properties: {
        reason: { type: 'string', enum: [...NO_ACTION_REASONS] },
        evidence: TURN_EVIDENCE_SCHEMA,
      },
    });

    for (const reason of NO_ACTION_REASONS) {
      expect(tool.invoke({ reason })).toEqual({ ok: true, reason });
    }
    expect(tool.invoke({ reason: 'nothing_new', evidence: ['checked-log'] })).toEqual({
      ok: true,
      reason: 'nothing_new',
    });
    expect(recorded.at(-1)).toEqual({ reason: 'nothing_new', evidence: ['checked-log'] });

    expect(() => tool.invoke({})).toThrow(RangeError);
    expect(() => tool.invoke({ reason: 'invalid_reason' })).toThrow(RangeError);
    expect(() => tool.invoke({ reason: 'nothing_new', evidence: 'bad' })).toThrow(RangeError);
  });
});
