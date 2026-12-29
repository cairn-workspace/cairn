import { describe, expect, test } from 'vitest';
import { createCairnApiClient } from '../src/protocol/client-api/client.js';
import { ARTIFACT_NOTE_API_OPS } from '../src/protocol/client-api/ops-artifacts.js';

function getOp(id: string) {
  const op = ARTIFACT_NOTE_API_OPS.find((entry) => entry.id === id);
  if (!op) throw new Error(`${id} missing from ARTIFACT_NOTE_API_OPS`);
  return op;
}

describe('ARTIFACT_NOTE_API_OPS HTML version ops contract', () => {
  test('artifacts.todoVersions defines uiOnly read-only contract and encodes path params', () => {
    const op = getOp('artifacts.todoVersions');
    expect(op.domain).toBe('artifacts');
    expect(op.action).toBe('todo-versions');
    expect(op.method).toBe('GET');
    expect(op.routeTemplate).toBe('/api/todos/:id/design/:fileName/versions');
    expect(op.uiOnly).toBe(true);
    expect(op.agentPolicy).toEqual({ group: 'workspace-ops', risk: 'low', readOnly: true });
    expect(op.params.todoId).toMatchObject({ in: 'path', type: 'string', required: true });
    expect(op.params.fileName).toMatchObject({ in: 'path', type: 'string', required: true });
    expect(op.buildPath({ todoId: 'todo 1', fileName: 'report v1.html' })).toBe(
      '/api/todos/todo%201/design/report%20v1.html/versions',
    );
  });

  test('artifacts.threadVersions defines uiOnly read-only contract and encodes path params', () => {
    const op = getOp('artifacts.threadVersions');
    expect(op.domain).toBe('artifacts');
    expect(op.action).toBe('thread-versions');
    expect(op.method).toBe('GET');
    expect(op.routeTemplate).toBe('/api/threads/:id/design/:fileName/versions');
    expect(op.uiOnly).toBe(true);
    expect(op.agentPolicy).toEqual({ group: 'workspace-ops', risk: 'low', readOnly: true });
    expect(op.params.threadId).toMatchObject({ in: 'path', type: 'string', required: true });
    expect(op.params.fileName).toMatchObject({ in: 'path', type: 'string', required: true });
    expect(op.buildPath({ threadId: 'thread 1', fileName: 'report v1.html' })).toBe(
      '/api/threads/thread%201/design/report%20v1.html/versions',
    );
  });

  test('artifacts.restoreTodoVersion defines uiOnly write contract and builds restore body', () => {
    const op = getOp('artifacts.restoreTodoVersion');
    expect(op.domain).toBe('artifacts');
    expect(op.action).toBe('restore-todo-version');
    expect(op.method).toBe('POST');
    expect(op.routeTemplate).toBe('/api/todos/:id/design/:fileName/versions');
    expect(op.uiOnly).toBe(true);
    expect(op.agentPolicy).toEqual({ group: 'workspace-ops', risk: 'low' });
    expect(op.params.todoId).toMatchObject({ in: 'path', type: 'string', required: true });
    expect(op.params.fileName).toMatchObject({ in: 'path', type: 'string', required: true });
    expect(op.params.restoredFromVersionId).toMatchObject({
      in: 'body',
      type: 'string',
      required: true,
    });
    expect(op.buildPath({ todoId: 'todo 1', fileName: 'report v1.html' })).toBe(
      '/api/todos/todo%201/design/report%20v1.html/versions',
    );
    expect(op.buildBody?.({ restoredFromVersionId: 'ver_1' })).toEqual({
      restoredFromVersionId: 'ver_1',
    });
  });

  test('artifacts.restoreThreadVersion defines uiOnly write contract and builds restore body', () => {
    const op = getOp('artifacts.restoreThreadVersion');
    expect(op.domain).toBe('artifacts');
    expect(op.action).toBe('restore-thread-version');
    expect(op.method).toBe('POST');
    expect(op.routeTemplate).toBe('/api/threads/:id/design/:fileName/versions');
    expect(op.uiOnly).toBe(true);
    expect(op.agentPolicy).toEqual({ group: 'workspace-ops', risk: 'low' });
    expect(op.params.threadId).toMatchObject({ in: 'path', type: 'string', required: true });
    expect(op.params.fileName).toMatchObject({ in: 'path', type: 'string', required: true });
    expect(op.params.restoredFromVersionId).toMatchObject({
      in: 'body',
      type: 'string',
      required: true,
    });
    expect(op.buildPath({ threadId: 'thread 1', fileName: 'report v1.html' })).toBe(
      '/api/threads/thread%201/design/report%20v1.html/versions',
    );
    expect(op.buildBody?.({ restoredFromVersionId: 'ver_2' })).toEqual({
      restoredFromVersionId: 'ver_2',
    });
  });

  test('createCairnApiClient wires HTML version ops to the expected method, path, and body', async () => {
    const calls: Array<{ method: string; path: string; body?: unknown }> = [];
    const api = createCairnApiClient(
      async <T = unknown>(method: string, path: string, body?: unknown) => {
        calls.push({ method, path, body });
        return { ok: true } as T;
      },
    );

    await api.artifacts.todoVersions('todo 1', 'report v1.html');
    await api.artifacts.threadVersions('thread 1', 'report v1.html');
    await api.artifacts.restoreTodoVersion('todo 1', 'report v1.html', 'ver_1');
    await api.artifacts.restoreThreadVersion('thread 1', 'report v1.html', 'ver_2');

    expect(calls).toEqual([
      {
        method: 'GET',
        path: '/api/todos/todo%201/design/report%20v1.html/versions',
        body: undefined,
      },
      {
        method: 'GET',
        path: '/api/threads/thread%201/design/report%20v1.html/versions',
        body: undefined,
      },
      {
        method: 'POST',
        path: '/api/todos/todo%201/design/report%20v1.html/versions',
        body: { restoredFromVersionId: 'ver_1' },
      },
      {
        method: 'POST',
        path: '/api/threads/thread%201/design/report%20v1.html/versions',
        body: { restoredFromVersionId: 'ver_2' },
      },
    ]);
  });
});
