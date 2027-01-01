import { describe, expect, test } from 'vitest';
import { validateToolArguments } from '../src/mcp/mcp-host-helpers.js';

const SCHEMA = {
  type: 'object',
  properties: { taskId: { type: 'string' }, text: { type: 'string' }, mode: { type: 'string' } },
  required: ['taskId'],
  additionalProperties: false,
};

describe('a refused tool call says how to call the tool', () => {
  test('a wrong name is answered with every problem and the names the tool takes', () => {
    const result = validateToolArguments('message_task', SCHEMA, { message: 'go on' });
    expect(result).toEqual({
      ok: false,
      message:
        'tool message_task is missing required argument taskId and received undeclared argument message. Nothing was done. It takes: taskId (required), text, mode. Call it again with these names.',
    });
  });

  test('a tool without arguments says so, and a right call passes', () => {
    const none = { type: 'object', properties: {}, additionalProperties: false };
    expect(validateToolArguments('list', none, { all: true })).toMatchObject({
      ok: false,
      message: expect.stringContaining('It takes: no arguments.'),
    });
    expect(validateToolArguments('message_task', SCHEMA, { taskId: 't', text: 'go on' })).toEqual({
      ok: true,
      arguments: { taskId: 't', text: 'go on' },
    });
  });
});
