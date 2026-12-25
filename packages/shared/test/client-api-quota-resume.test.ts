import {
  CAIRN_API_OP_BY_ID,
  type CairnApiTransport,
  createCairnApiClient,
} from '@cairn/shared/client-api';
import { describe, expect, test } from 'vitest';

describe('todos.resume client-api op', () => {
  test('registers todos.resume and posts { resume } to /api/todos/:id/resume', async () => {
    const op = CAIRN_API_OP_BY_ID.get('todos.resume');
    expect(op).toBeDefined();
    expect(op?.method).toBe('POST');
    expect(op?.routeTemplate).toBe('/api/todos/:id/resume');

    const calls: Array<{ method: string; path: string; body: unknown }> = [];
    const transport: CairnApiTransport = async <T>(
      method: string,
      path: string,
      body?: unknown,
    ): Promise<T> => {
      calls.push({ method, path, body });
      return { userResumeAt: null } as T;
    };
    const client = createCairnApiClient(transport);

    const result = await client.todos.resume('todo-1', false);
    expect(result).toEqual({ userResumeAt: null });
    expect(calls[0]).toEqual({
      method: 'POST',
      path: '/api/todos/todo-1/resume',
      body: { resume: false },
    });

    const enabled = await client.todos.resume('todo-1', true);
    expect(enabled).toEqual({ userResumeAt: null });
    expect(calls[1]).toEqual({
      method: 'POST',
      path: '/api/todos/todo-1/resume',
      body: { resume: true },
    });
  });
});
