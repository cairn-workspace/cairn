import { describe, expect, test } from 'vitest';
import { runTaskCliCommand } from '../src/node/task-cli/index.js';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('task-cli wait fast-fail on coordinator chief_turn_error', () => {
  test('fails fast when latest coordinator dispatch for awaited task has chief_turn_error', async () => {
    const fakeFetch: typeof fetch = async (input) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/api/todos/todo_stuck')) {
        return jsonResponse({
          id: 'todo_stuck',
          teamId: 'team_1',
          projectId: 'proj_1',
          title: 'stuck task',
          phase: 'todo',
          latestBuildId: null,
        });
      }
      if (url.endsWith('/api/teams/team_1/chief/threads')) {
        return jsonResponse([{ id: 'chief_1', projectId: null, updatedAt: 100 }]);
      }
      if (url.includes('/api/conversations/chief_1/messages')) {
        return jsonResponse({
          messages: [
            {
              id: 'msg_dispatch_1',
              role: 'user',
              content: 'Start task #1\n\nRequest: [#1](todo:todo_stuck) dispatch it',
              createdAt: 1000,
            },
            {
              id: 'chief-err-msg_dispatch_1',
              role: 'system',
              content: JSON.stringify({
                kind: 'chief_turn_error',
                message: 'Coordinator provider "doubao" is missing or unavailable',
                provider: 'doubao',
                model: 'person-deepseek-v4-1-flash-261017',
              }),
              createdAt: 1020,
            },
          ],
        });
      }
      return new Response('not found', { status: 404 });
    };

    let out = '';
    const started = Date.now();
    const code = await runTaskCliCommand(
      [
        '--host',
        '127.0.0.1:8787',
        'wait',
        'todo_stuck',
        '--timeout',
        '5000',
        '--poll-ms',
        '20',
        '--json',
      ],
      {
        command: 'cairn',
        env: {},
        fetchImpl: fakeFetch,
        writeOut: (chunk) => {
          out += chunk;
        },
        writeErr: () => {},
      },
    );
    const elapsedMs = Date.now() - started;

    expect(code).toBe(1);
    expect(elapsedMs).toBeLessThan(2000);
    const parsed = JSON.parse(out);
    expect(parsed.ok).toBe(false);
    expect(parsed.code).toBe('COORDINATOR_DISPATCH_FAILED');
    expect(parsed.error).toContain('Coordinator provider "doubao" is missing or unavailable');
    expect(parsed.details?.provider).toBe('doubao');
  });

  test('ignores sibling task chief_turn_error and succeeds when awaited sibling completes', async () => {
    let todoPolls = 0;
    const fakeFetch: typeof fetch = async (input) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/api/todos/todo_target')) {
        todoPolls += 1;
        return jsonResponse({
          id: 'todo_target',
          teamId: 'team_1',
          projectId: 'proj_1',
          title: 'healthy sibling',
          phase: todoPolls >= 2 ? 'done' : 'todo',
          latestBuildId: null,
        });
      }
      if (url.endsWith('/api/teams/team_1/chief/threads')) {
        return jsonResponse([{ id: 'chief_1', projectId: null, updatedAt: 100 }]);
      }
      if (url.includes('/api/conversations/chief_1/messages')) {
        return jsonResponse({
          messages: [
            {
              id: 'msg_sibling',
              role: 'user',
              content: 'Start task #1\n\n[#1](todo:todo_sibling)',
              createdAt: 1000,
            },
            {
              id: 'chief-err-msg_sibling',
              role: 'system',
              content: JSON.stringify({
                kind: 'chief_turn_error',
                message: 'Coordinator provider "doubao" is missing or unavailable',
              }),
              createdAt: 1010,
            },
            {
              id: 'msg_target',
              role: 'user',
              content: 'Start task #2\n\n[#2](todo:todo_target)',
              createdAt: 1020,
            },
          ],
        });
      }
      return new Response('not found', { status: 404 });
    };

    let out = '';
    const code = await runTaskCliCommand(
      [
        '--host',
        '127.0.0.1:8787',
        'wait',
        'todo_target',
        '--timeout',
        '2000',
        '--poll-ms',
        '10',
        '--json',
      ],
      {
        command: 'cairn',
        env: {},
        fetchImpl: fakeFetch,
        writeOut: (chunk) => {
          out += chunk;
        },
        writeErr: () => {},
      },
    );

    expect(code).toBe(0);
    const parsed = JSON.parse(out);
    expect(parsed.ok).toBe(true);
    expect(parsed.phase).toBe('done');
  });

  test('ignores superseded earlier failed dispatch when a newer dispatch attempt exists', async () => {
    let todoPolls = 0;
    const fakeFetch: typeof fetch = async (input) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/api/todos/todo_retry')) {
        todoPolls += 1;
        return jsonResponse({
          id: 'todo_retry',
          teamId: 'team_1',
          projectId: 'proj_1',
          title: 'retried task',
          phase: todoPolls >= 2 ? 'done' : 'todo',
          latestBuildId: null,
        });
      }
      if (url.endsWith('/api/teams/team_1/chief/threads')) {
        return jsonResponse([{ id: 'chief_1', projectId: null, updatedAt: 100 }]);
      }
      if (url.includes('/api/conversations/chief_1/messages')) {
        return jsonResponse({
          messages: [
            {
              id: 'msg_old',
              role: 'user',
              content: 'Start task #1\n\n[#1](todo:todo_retry)',
              createdAt: 1000,
            },
            {
              id: 'chief-err-msg_old',
              role: 'system',
              content: JSON.stringify({
                kind: 'chief_turn_error',
                message: 'Transient failure',
              }),
              createdAt: 1010,
            },
            {
              id: 'msg_new',
              role: 'user',
              content: 'Start task #1\n\n[#1](todo:todo_retry)',
              createdAt: 2000,
            },
          ],
        });
      }
      return new Response('not found', { status: 404 });
    };

    let out = '';
    const code = await runTaskCliCommand(
      [
        '--host',
        '127.0.0.1:8787',
        'wait',
        'todo_retry',
        '--timeout',
        '2000',
        '--poll-ms',
        '10',
        '--json',
      ],
      {
        command: 'cairn',
        env: {},
        fetchImpl: fakeFetch,
        writeOut: (chunk) => {
          out += chunk;
        },
        writeErr: () => {},
      },
    );

    expect(code).toBe(0);
    const parsed = JSON.parse(out);
    expect(parsed.ok).toBe(true);
    expect(parsed.phase).toBe('done');
  });

  test('degrades gracefully when chief endpoint returns 404 or malformed content', async () => {
    let todoPolls = 0;
    const fakeFetch: typeof fetch = async (input) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/api/todos/todo_graceful')) {
        todoPolls += 1;
        return jsonResponse({
          id: 'todo_graceful',
          teamId: 'team_1',
          projectId: 'proj_1',
          title: 'graceful task',
          phase: todoPolls >= 2 ? 'done' : 'todo',
          latestBuildId: null,
        });
      }
      return new Response('not found', { status: 404 });
    };

    let out = '';
    const code = await runTaskCliCommand(
      [
        '--host',
        '127.0.0.1:8787',
        'wait',
        'todo_graceful',
        '--timeout',
        '2000',
        '--poll-ms',
        '10',
        '--json',
      ],
      {
        command: 'cairn',
        env: {},
        fetchImpl: fakeFetch,
        writeOut: (chunk) => {
          out += chunk;
        },
        writeErr: () => {},
      },
    );

    expect(code).toBe(0);
    const parsed = JSON.parse(out);
    expect(parsed.ok).toBe(true);
    expect(parsed.phase).toBe('done');
  });
});
