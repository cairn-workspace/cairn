import { describe, expect, test } from 'vitest';
import { validateToolArguments } from '../src/mcp/mcp-host-helpers.js';

describe('validateToolArguments', () => {
  const messageTaskSchema = {
    type: 'object',
    properties: {
      taskId: { type: 'string' },
      text: { type: 'string' },
      mode: { type: 'string' },
    },
    required: ['taskId', 'text'],
    additionalProperties: false,
  };

  test('lists accepted arguments when a tool receives an undeclared argument', () => {
    const result = validateToolArguments('message_task', messageTaskSchema, {
      taskId: 'task-1',
      text: 'continue',
      message: 'extra',
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.message).toContain('tool message_task received undeclared argument message');
      expect(result.message).toContain(
        'accepted arguments: taskId (required), text (required), mode',
      );
    }
  });

  test('lists accepted arguments when a required argument is missing', () => {
    const result = validateToolArguments('message_task', messageTaskSchema, {
      taskId: 'task-1',
      message: 'continue',
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.message).toContain('tool message_task is missing required argument text');
      expect(result.message).toContain(
        'accepted arguments: taskId (required), text (required), mode',
      );
    }
  });

  test('lists accepted arguments when payload is not an object', () => {
    const result = validateToolArguments('message_task', messageTaskSchema, 'not-an-object');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.message).toContain('tool message_task requires an object arguments payload');
      expect(result.message).toContain(
        'accepted arguments: taskId (required), text (required), mode',
      );
    }
  });

  test('reports takes no arguments when a zero-argument tool receives an undeclared argument', () => {
    const zeroArgSchema = {
      type: 'object',
      properties: {},
      additionalProperties: false,
    };
    const result = validateToolArguments('ping', zeroArgSchema, { extra: true });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.message).toContain('tool ping received undeclared argument extra');
      expect(result.message).toContain('takes no arguments');
    }
  });

  test('accepts valid arguments without error', () => {
    const payload = { taskId: 'task-1', text: 'continue' };
    const result = validateToolArguments('message_task', messageTaskSchema, payload);
    expect(result).toEqual({ ok: true, arguments: payload });
  });
});
