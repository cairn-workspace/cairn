import type { Readable } from 'node:stream';
import { describe, expect, test } from 'vitest';
import {
  flagBool,
  flagStr,
  isTaskCliInvocation,
  parseTaskCliArgs,
  taskCliUsage,
} from '../src/node/task-cli/args.js';
import { TASK_CLI_EXIT } from '../src/node/task-cli/errors.js';
import { runTaskCliCommand } from '../src/node/task-cli/index.js';

interface RecordedRequest {
  method: string;
  path: string;
  body: unknown;
}

function makeMockFetch(handler: (req: RecordedRequest) => Response | Promise<Response>): {
  fetchImpl: typeof fetch;
  requests: RecordedRequest[];
} {
  const requests: RecordedRequest[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const rawUrl =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const parsed = new URL(rawUrl);
    const body =
      init?.body !== undefined && typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
    const req: RecordedRequest = {
      method: (init?.method ?? 'GET').toUpperCase(),
      path: `${parsed.pathname}${parsed.search}`,
      body,
    };
    requests.push(req);
    return handler(req);
  };
  return { fetchImpl, requests };
}

function jsonRes(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

async function runCli(
  args: string[],
  opts: { fetchImpl?: typeof fetch; stdin?: Readable; stdinIsTty?: boolean } = {},
) {
  let stdout = '';
  let stderr = '';
  const code = await runTaskCliCommand(args, {
    command: 'cairn',
    env: { CAIRN_TOKEN: 'tok_test' },
    ...(opts.fetchImpl !== undefined ? { fetchImpl: opts.fetchImpl } : {}),
    ...(opts.stdin !== undefined ? { stdin: opts.stdin } : {}),
    ...(opts.stdinIsTty !== undefined ? { stdinIsTty: opts.stdinIsTty } : {}),
    writeOut: (s) => {
      stdout += s;
    },
    writeErr: (s) => {
      stderr += s;
    },
  });
  return { code, stdout, stderr };
}

describe('task-cli parity args and usage', () => {
  test('recognizes steer and memory subcommands and new flags in usage', () => {
    const usage = taskCliUsage('cairn');
    expect(isTaskCliInvocation(['steer', 'msg_1'])).toBe(true);
    expect(isTaskCliInvocation(['memory', 'ls'])).toBe(true);
    expect(isTaskCliInvocation(['--host', '127.0.0.1:8787', 'memory', 'compaction', 'c1'])).toBe(
      true,
    );
    expect(usage).toContain('stop --chat');
    expect(usage).toContain('steer <messageId>');
    expect(usage).toContain('memory ls');
    expect(usage).toContain('memory compaction <compactionId>');
    expect(usage).toContain('--project <id>');
    expect(usage).toContain('--thread <id>');
    expect(usage).toContain('--wait');
    expect(usage).toContain('--poll-ms');

    const chatParsed = parseTaskCliArgs([
      'chat',
      '--project',
      'proj_1',
      '--wait',
      '--timeout',
      '5000',
      '--poll-ms',
      '25',
      'hello',
    ]);
    expect(chatParsed.subcommand).toBe('chat');
    expect(flagStr(chatParsed.flags, '--project')).toBe('proj_1');
    expect(flagBool(chatParsed.flags, '--wait')).toBe(true);
    expect(flagStr(chatParsed.flags, '--timeout')).toBe('5000');
    expect(flagStr(chatParsed.flags, '--poll-ms')).toBe('25');

    const stopParsed = parseTaskCliArgs(['stop', '--chat', '--thread', 'ct_9', '--json']);
    expect(stopParsed.subcommand).toBe('stop');
    expect(flagBool(stopParsed.flags, '--chat')).toBe(true);
    expect(flagStr(stopParsed.flags, '--thread')).toBe('ct_9');
  });

  test('rejects mutually exclusive and missing arguments with usage exit code 2', async () => {
    const bothTargets = await runCli([
      '--host',
      '127.0.0.1:8787',
      'chat',
      '--thread',
      't1',
      '--project',
      'p1',
      'hi',
      '--json',
    ]);
    expect(bothTargets.code).toBe(TASK_CLI_EXIT.usage);
    expect(JSON.parse(bothTargets.stdout).code).toBe('INVALID_OPTION');

    const bothWait = await runCli([
      '--host',
      '127.0.0.1:8787',
      'chat',
      '--wait',
      '--no-wait',
      'hi',
      '--json',
    ]);
    expect(bothWait.code).toBe(TASK_CLI_EXIT.usage);
    expect(JSON.parse(bothWait.stdout).code).toBe('INVALID_OPTION');

    const stopWithTask = await runCli([
      '--host',
      '127.0.0.1:8787',
      'stop',
      '--chat',
      'todo_1',
      '--json',
    ]);
    expect(stopWithTask.code).toBe(TASK_CLI_EXIT.usage);
    expect(JSON.parse(stopWithTask.stdout).code).toBe('INVALID_OPTION');

    const missingSteer = await runCli(['--host', '127.0.0.1:8787', 'steer', '--json']);
    expect(missingSteer.code).toBe(TASK_CLI_EXIT.usage);
    expect(JSON.parse(missingSteer.stdout).code).toBe('MISSING_MESSAGE_ID');

    const badMemory = await runCli(['--host', '127.0.0.1:8787', 'memory', 'bogus', '--json']);
    expect(badMemory.code).toBe(TASK_CLI_EXIT.usage);
    expect(JSON.parse(badMemory.stdout).code).toBe('INVALID_SUBCOMMAND');

    const missingCompaction = await runCli([
      '--host',
      '127.0.0.1:8787',
      'memory',
      'compaction',
      '--json',
    ]);
    expect(missingCompaction.code).toBe(TASK_CLI_EXIT.usage);
    expect(JSON.parse(missingCompaction.stdout).code).toBe('MISSING_COMPACTION_ID');
  });
});

describe('chat --project, --thread, --wait, and history parity', () => {
  test('chat --project opens project channel then posts message; chat --thread posts directly to thread', async () => {
    const { fetchImpl, requests } = makeMockFetch((req) => {
      if (req.method === 'GET' && req.path === '/api/instance') {
        return jsonRes({ instance: { id: 'team_1' } });
      }
      if (req.method === 'POST' && req.path === '/api/teams/team_1/chief/channels/proj_1') {
        return jsonRes({ id: 'ct_proj_1', projectId: 'proj_1' }, 201);
      }
      if (req.method === 'POST' && req.path === '/api/conversations/ct_proj_1/messages') {
        return jsonRes(
          { thread: { id: 'ct_proj_1' }, message: { id: 'm_p1', createdAt: 100 } },
          201,
        );
      }
      if (req.method === 'POST' && req.path === '/api/conversations/ct_direct/messages') {
        return jsonRes(
          { thread: { id: 'ct_direct' }, message: { id: 'm_d1', createdAt: 200 } },
          201,
        );
      }
      return jsonRes({ error: `unexpected ${req.method} ${req.path}` }, 404);
    });

    const projRes = await runCli(
      ['--host', '127.0.0.1:8787', 'chat', '--project', 'proj_1', 'hello project', '--json'],
      { fetchImpl },
    );
    expect(projRes.code, projRes.stderr).toBe(0);
    expect(JSON.parse(projRes.stdout)).toMatchObject({ ok: true, threadId: 'ct_proj_1' });
    expect(requests.map((r) => `${r.method} ${r.path}`)).toEqual([
      'GET /api/instance',
      'POST /api/teams/team_1/chief/channels/proj_1',
      'POST /api/conversations/ct_proj_1/messages',
    ]);
    expect(requests[2]?.body).toMatchObject({ content: 'hello project', projectId: 'proj_1' });

    requests.length = 0;
    const threadRes = await runCli(
      ['--host', '127.0.0.1:8787', 'chat', '--thread', 'ct_direct', 'direct msg', '--json'],
      { fetchImpl },
    );
    expect(threadRes.code, threadRes.stderr).toBe(0);
    expect(JSON.parse(threadRes.stdout)).toMatchObject({ ok: true, threadId: 'ct_direct' });
    expect(requests.map((r) => `${r.method} ${r.path}`)).toEqual([
      'GET /api/instance',
      'POST /api/conversations/ct_direct/messages',
    ]);
  });

  test('chat --wait polls until activeRun is null and returns assistant output and pending question cards', async () => {
    let polls = 0;
    const card = {
      kind: 'ask_user_question',
      requestId: 'req_q9',
      status: 'pending',
      questions: [{ header: 'Choice', question: 'Ship it?', options: [] }],
      answers: null,
      askedFor: [],
    };
    const { fetchImpl } = makeMockFetch((req) => {
      if (req.method === 'GET' && req.path === '/api/instance') {
        return jsonRes({ instance: { id: 'team_1' } });
      }
      if (req.method === 'POST' && req.path === '/api/teams/team_1/chief/threads') {
        return jsonRes(
          {
            thread: { id: 'ct_main', activeRun: { phase: 'chief' } },
            message: { id: 'm_u1', role: 'user', content: 'status?', createdAt: 10 },
          },
          201,
        );
      }
      if (req.method === 'GET' && req.path === '/api/teams/team_1/chief/threads/ct_main') {
        polls += 1;
        return jsonRes({
          id: 'ct_main',
          activeRun: polls < 2 ? { phase: 'chief' } : null,
        });
      }
      if (req.method === 'GET' && req.path === '/api/conversations/ct_main/messages?limit=100') {
        return jsonRes({
          messages: [
            { id: 'm_old', role: 'assistant', content: 'old reply', createdAt: 5 },
            { id: 'm_u1', role: 'user', content: 'status?', createdAt: 10 },
            { id: 'm_a1', role: 'assistant', content: 'All checks passed.', createdAt: 15 },
            { id: 'req_q9', role: 'assistant', content: JSON.stringify(card), createdAt: 16 },
          ],
        });
      }
      return jsonRes({ error: `unexpected ${req.method} ${req.path}` }, 404);
    });

    const waitRes = await runCli(
      [
        '--host',
        '127.0.0.1:8787',
        'chat',
        '--wait',
        '--poll-ms',
        '5',
        '--timeout',
        '2000',
        'status?',
        '--json',
      ],
      { fetchImpl },
    );
    expect(waitRes.code, waitRes.stderr).toBe(0);
    expect(polls).toBe(2);
    const body = JSON.parse(waitRes.stdout) as {
      ok: boolean;
      threadId: string;
      activeRun: unknown;
      output: string;
      pendingQuestions: Array<{ requestId: string; kind: string }>;
    };
    expect(body.ok).toBe(true);
    expect(body.threadId).toBe('ct_main');
    expect(body.activeRun).toBeNull();
    expect(body.output).toBe('All checks passed.');
    expect(body.pendingQuestions).toEqual([
      expect.objectContaining({ requestId: 'req_q9', kind: 'question' }),
    ]);
  });

  test('chat --wait exits with timeout code when activeRun never clears', async () => {
    const { fetchImpl } = makeMockFetch((req) => {
      if (req.method === 'GET' && req.path === '/api/instance') {
        return jsonRes({ instance: { id: 'team_1' } });
      }
      if (req.method === 'POST' && req.path === '/api/teams/team_1/chief/threads') {
        return jsonRes({ thread: { id: 'ct_busy' }, message: { id: 'm_1', createdAt: 10 } }, 201);
      }
      if (req.method === 'GET' && req.path === '/api/teams/team_1/chief/threads/ct_busy') {
        return jsonRes({ id: 'ct_busy', activeRun: { phase: 'chief' } });
      }
      return jsonRes({ error: `unexpected ${req.method} ${req.path}` }, 404);
    });

    const res = await runCli(
      [
        '--host',
        '127.0.0.1:8787',
        'chat',
        '--wait',
        '--poll-ms',
        '5',
        '--timeout',
        '25',
        'hang',
        '--json',
      ],
      { fetchImpl },
    );
    expect(res.code).toBe(TASK_CLI_EXIT.timeout);
    expect(JSON.parse(res.stdout).code).toBe('WAIT_TIMEOUT');
  });

  test('history supports --thread and --project', async () => {
    const { fetchImpl, requests } = makeMockFetch((req) => {
      if (req.method === 'GET' && req.path === '/api/instance') {
        return jsonRes({ instance: { id: 'team_1' } });
      }
      if (req.method === 'GET' && req.path === '/api/teams/team_1/chief/threads') {
        return jsonRes([
          { id: 'ct_main', projectId: null, updatedAt: 100 },
          { id: 'ct_proj', projectId: 'proj_7', updatedAt: 200 },
        ]);
      }
      if (req.method === 'GET' && req.path === '/api/conversations/ct_direct/messages?limit=5') {
        return jsonRes({ messages: [{ id: 'd1', role: 'assistant', content: 'direct' }] });
      }
      if (req.method === 'GET' && req.path === '/api/conversations/ct_proj/messages?limit=50') {
        return jsonRes({ messages: [{ id: 'p1', role: 'assistant', content: 'proj' }] });
      }
      return jsonRes({ error: `unexpected ${req.method} ${req.path}` }, 404);
    });

    const byThread = await runCli(
      ['--host', '127.0.0.1:8787', 'history', '--thread', 'ct_direct', '--limit', '5', '--json'],
      { fetchImpl },
    );
    expect(byThread.code, byThread.stderr).toBe(0);
    expect(JSON.parse(byThread.stdout)).toMatchObject({
      ok: true,
      threadId: 'ct_direct',
      messages: [{ id: 'd1' }],
    });
    expect(requests.some((r) => r.path.endsWith('/chief/threads'))).toBe(false);

    const byProject = await runCli(
      ['--host', '127.0.0.1:8787', 'history', '--project', 'proj_7', '--json'],
      { fetchImpl },
    );
    expect(byProject.code, byProject.stderr).toBe(0);
    expect(JSON.parse(byProject.stdout)).toMatchObject({
      ok: true,
      threadId: 'ct_proj',
      messages: [{ id: 'p1' }],
    });
  });
});

describe('stop --chat, steer, and memory commands', () => {
  test('stop --chat, steer, memory ls, and memory compaction hit exact UI routes', async () => {
    const { fetchImpl, requests } = makeMockFetch((req) => {
      if (req.method === 'GET' && req.path === '/api/instance') {
        return jsonRes({ instance: { id: 'team_1' } });
      }
      if (req.method === 'GET' && req.path === '/api/teams/team_1/chief/threads') {
        return jsonRes([
          { id: 'ct_main', projectId: null, updatedAt: 100 },
          { id: 'ct_proj', projectId: 'proj_2', updatedAt: 200 },
        ]);
      }
      if (req.method === 'POST' && req.path === '/api/teams/team_1/chief/threads/ct_proj/stop') {
        return jsonRes({ delegated: false });
      }
      if (
        req.method === 'POST' &&
        req.path === '/api/teams/team_1/chief/threads/ct_main/messages/msg_42/steer'
      ) {
        return jsonRes({ steered: true });
      }
      if (req.method === 'GET' && req.path === '/api/teams/team_1/memories') {
        return jsonRes([
          { id: 'mem_team', projectId: null, layer: 'core', title: 'Team rule' },
          { id: 'mem_proj', projectId: 'proj_2', layer: 'searchable', title: 'Proj rule' },
        ]);
      }
      if (
        req.method === 'GET' &&
        req.path === '/api/teams/team_1/chief/threads/ct_proj/compactions/cmp_1'
      ) {
        return jsonRes({
          markerId: 'cmp_1',
          empty: false,
          summary: { lead: 'Compacted summary', decisions: ['d1'], pending: [] },
        });
      }
      return jsonRes({ error: `unexpected ${req.method} ${req.path}` }, 404);
    });

    const stopRes = await runCli(
      ['--host', '127.0.0.1:8787', 'stop', '--chat', '--project', 'proj_2', '--json'],
      { fetchImpl },
    );
    expect(stopRes.code, stopRes.stderr).toBe(0);
    expect(JSON.parse(stopRes.stdout)).toMatchObject({ ok: true, threadId: 'ct_proj' });

    const steerRes = await runCli(['--host', '127.0.0.1:8787', 'steer', 'msg_42', '--json'], {
      fetchImpl,
    });
    expect(steerRes.code, steerRes.stderr).toBe(0);
    expect(JSON.parse(steerRes.stdout)).toMatchObject({
      ok: true,
      threadId: 'ct_main',
      messageId: 'msg_42',
      steered: true,
    });

    const memAll = await runCli(['--host', '127.0.0.1:8787', 'memory', 'ls', '--json'], {
      fetchImpl,
    });
    expect(memAll.code, memAll.stderr).toBe(0);
    expect(JSON.parse(memAll.stdout).memories).toHaveLength(2);

    const memProj = await runCli(
      ['--host', '127.0.0.1:8787', 'memory', 'ls', '--project', 'proj_2', '--json'],
      { fetchImpl },
    );
    expect(memProj.code, memProj.stderr).toBe(0);
    expect(JSON.parse(memProj.stdout).memories.map((m: { id: string }) => m.id)).toEqual([
      'mem_proj',
    ]);

    const cmpRes = await runCli(
      [
        '--host',
        '127.0.0.1:8787',
        'memory',
        'compaction',
        'cmp_1',
        '--project',
        'proj_2',
        '--json',
      ],
      { fetchImpl },
    );
    expect(cmpRes.code, cmpRes.stderr).toBe(0);
    expect(JSON.parse(cmpRes.stdout)).toMatchObject({
      ok: true,
      threadId: 'ct_proj',
      markerId: 'cmp_1',
      empty: false,
    });

    expect(requests.map((r) => `${r.method} ${r.path}`)).toContain(
      'POST /api/teams/team_1/chief/threads/ct_proj/stop',
    );
    expect(requests.map((r) => `${r.method} ${r.path}`)).toContain(
      'POST /api/teams/team_1/chief/threads/ct_main/messages/msg_42/steer',
    );
    expect(requests.map((r) => `${r.method} ${r.path}`)).toContain(
      'GET /api/teams/team_1/memories',
    );
    expect(requests.map((r) => `${r.method} ${r.path}`)).toContain(
      'GET /api/teams/team_1/chief/threads/ct_proj/compactions/cmp_1',
    );
  });
});
