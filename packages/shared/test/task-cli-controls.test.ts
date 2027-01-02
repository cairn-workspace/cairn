import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, describe, expect, test } from 'vitest';
import {
  flagStr,
  isTaskCliInvocation,
  parseTaskCliArgs,
  taskCliUsage,
} from '../src/node/task-cli/args.js';
import { TASK_CLI_EXIT } from '../src/node/task-cli/errors.js';
import { runTaskCliCommand } from '../src/node/task-cli/index.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = join(tmpdir(), `${prefix}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`);
  mkdirSync(dir, { recursive: true });
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

interface RecordedRequest {
  method: string;
  path: string;
  body: unknown;
  auth: string | null;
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
    const headers = new Headers(init?.headers);
    const body =
      init?.body !== undefined && typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
    const req: RecordedRequest = {
      method: (init?.method ?? 'GET').toUpperCase(),
      path: `${parsed.pathname}${parsed.search}`,
      body,
      auth: headers.get('authorization'),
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
  opts: {
    fetchImpl?: typeof fetch;
    stdin?: Readable;
    stdinIsTty?: boolean;
    env?: NodeJS.ProcessEnv;
  } = {},
) {
  let stdout = '';
  let stderr = '';
  const code = await runTaskCliCommand(args, {
    command: 'cairn',
    env: opts.env ?? { CAIRN_TOKEN: 'tok_test' },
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

describe('task-cli complete controls arg parsing', () => {
  test('recognizes every new subcommand and documents it in usage', () => {
    const cmds = [
      'stop',
      'cancel',
      'retry',
      'archive',
      'questions',
      'answer',
      'approve',
      'decline',
      'artifacts',
      'helpers',
      'pr',
      'chat',
      'history',
      'api',
    ];
    const usage = taskCliUsage('cairn');
    for (const cmd of cmds) {
      expect(isTaskCliInvocation([cmd])).toBe(true);
      expect(isTaskCliInvocation(['--host', '127.0.0.1:8787', cmd])).toBe(true);
      expect(usage).toContain(cmd);
    }
  });

  test('parses structured run flags and new command flags', () => {
    const runParsed = parseTaskCliArgs([
      'run',
      '--model',
      'anthropic/claude-opus-4-6',
      '--effort',
      'high',
      '--harness',
      'claude-code',
      '--machine',
      'mach_1',
      '--helper-policy',
      'none',
      '--workspace',
      'proj_1',
      'fix bug',
    ]);
    expect(runParsed.subcommand).toBe('run');
    expect(flagStr(runParsed.flags, '--model')).toBe('anthropic/claude-opus-4-6');
    expect(flagStr(runParsed.flags, '--effort')).toBe('high');
    expect(flagStr(runParsed.flags, '--harness')).toBe('claude-code');
    expect(flagStr(runParsed.flags, '--machine')).toBe('mach_1');
    expect(flagStr(runParsed.flags, '--helper-policy')).toBe('none');

    const qParsed = parseTaskCliArgs(['questions', '--task', 'todo_9', '--json']);
    expect(qParsed.subcommand).toBe('questions');
    expect(flagStr(qParsed.flags, '--task')).toBe('todo_9');

    const histParsed = parseTaskCliArgs(['history', '--limit', '15', '--json']);
    expect(histParsed.subcommand).toBe('history');
    expect(flagStr(histParsed.flags, '--limit')).toBe('15');

    const apiParsed = parseTaskCliArgs(['api', 'POST', '/api/todos', '--data', '{"a":1}']);
    expect(apiParsed.subcommand).toBe('api');
    expect(flagStr(apiParsed.flags, '--data')).toBe('{"a":1}');
  });
});

describe('structured cairn run payload', () => {
  test('sends model, effort, harness, machineId, helperPolicy as structured fields without [harness:] spec hack', async () => {
    const { fetchImpl, requests } = makeMockFetch((req) => {
      if (req.method === 'POST' && req.path === '/api/projects/proj_1/todos') {
        return jsonRes({ id: 'todo_99', projectId: 'proj_1', title: 'Test', phase: 'queued' }, 201);
      }
      return jsonRes({ error: `unexpected ${req.method} ${req.path}` }, 404);
    });
    const res = await runCli(
      [
        '--host',
        '127.0.0.1:8787',
        'run',
        '--workspace',
        'proj_1',
        '--model',
        'anthropic/claude-sonnet-4-6',
        '--effort',
        'medium',
        '--harness',
        'claude-code',
        '--machine',
        'mach_abc',
        '--helper-policy',
        'none',
        '--no-wait',
        '--json',
        'Implement feature',
      ],
      { fetchImpl },
    );
    expect(res.code, res.stderr).toBe(0);
    const body = requests[0]?.body as Record<string, unknown>;
    expect(body).toMatchObject({
      spec: 'Implement feature',
      start: true,
      model: 'anthropic/claude-sonnet-4-6',
      effort: 'medium',
      harness: 'claude-code',
      machineId: 'mach_abc',
      helperPolicy: 'none',
    });
    expect(String(body.spec)).not.toContain('[harness:');
  });

  test('rejects invalid --helper-policy and --effort with usage exit code 2', async () => {
    const badPolicy = await runCli([
      '--host',
      '127.0.0.1:8787',
      'run',
      '--helper-policy',
      'bogus',
      '--json',
      'hello',
    ]);
    expect(badPolicy.code).toBe(TASK_CLI_EXIT.usage);
    expect(JSON.parse(badPolicy.stdout).code).toBe('INVALID_OPTION');

    const badEffort = await runCli([
      '--host',
      '127.0.0.1:8787',
      'run',
      '--effort',
      'extreme',
      '--json',
      'hello',
    ]);
    expect(badEffort.code).toBe(TASK_CLI_EXIT.usage);
    expect(JSON.parse(badEffort.stdout).code).toBe('INVALID_OPTION');
  });
});

describe('lifecycle commands', () => {
  test('stop, cancel, retry, and archive hit real endpoints and handle missing sessions', async () => {
    const { fetchImpl, requests } = makeMockFetch((req) => {
      if (req.method === 'GET' && req.path === '/api/todos/todo_1') {
        return jsonRes({
          id: 'todo_1',
          projectId: 'proj_1',
          title: 'Active',
          phase: 'building',
          oarSessionId: 'sess_1',
          latestBuildId: 'sess_1',
        });
      }
      if (req.method === 'GET' && req.path === '/api/todos/todo_empty') {
        return jsonRes({
          id: 'todo_empty',
          projectId: 'proj_1',
          title: 'Idle',
          phase: 'todo',
          oarSessionId: null,
          latestBuildId: null,
        });
      }
      if (req.method === 'POST' && req.path === '/api/oar/sessions/sess_1/stop') {
        return jsonRes({ ok: true, aborted: true, status: 'failed', sent: true });
      }
      if (req.method === 'PATCH' && req.path === '/api/todos/todo_1') {
        return jsonRes({ id: 'todo_1', projectId: 'proj_1', title: 'Active', phase: 'closed' });
      }
      if (req.method === 'POST' && req.path === '/api/todos/todo_1/orchestrate') {
        return jsonRes({ thread: { id: 'ct_1' }, message: { id: 'm_1' } }, 201);
      }
      if (req.method === 'POST' && req.path === '/api/todos/todo_1/archive') {
        return jsonRes({
          id: 'todo_1',
          projectId: 'proj_1',
          title: 'Active',
          phase: 'done',
          archivedAt: 123456,
        });
      }
      return jsonRes({ error: `unexpected ${req.method} ${req.path}` }, 404);
    });

    const stopRes = await runCli(['--host', '127.0.0.1:8787', 'stop', 'todo_1', '--json'], {
      fetchImpl,
    });
    expect(stopRes.code, stopRes.stderr).toBe(0);
    expect(JSON.parse(stopRes.stdout)).toMatchObject({
      ok: true,
      taskId: 'todo_1',
      sessionId: 'sess_1',
      aborted: true,
    });

    const stopEmpty = await runCli(['--host', '127.0.0.1:8787', 'stop', 'todo_empty', '--json'], {
      fetchImpl,
    });
    expect(stopEmpty.code).toBe(TASK_CLI_EXIT.failed);
    expect(JSON.parse(stopEmpty.stdout).code).toBe('NO_ACTIVE_SESSION');

    const cancelRes = await runCli(['--host', '127.0.0.1:8787', 'cancel', 'todo_1', '--json'], {
      fetchImpl,
    });
    expect(cancelRes.code, cancelRes.stderr).toBe(0);
    expect(JSON.parse(cancelRes.stdout)).toMatchObject({
      ok: true,
      taskId: 'todo_1',
      phase: 'closed',
    });
    const patchReq = requests.find((r) => r.method === 'PATCH' && r.path === '/api/todos/todo_1');
    expect(patchReq?.body).toEqual({ phase: 'closed' });

    const retryRes = await runCli(['--host', '127.0.0.1:8787', 'retry', 'todo_1', '--json'], {
      fetchImpl,
    });
    expect(retryRes.code, retryRes.stderr).toBe(0);
    expect(JSON.parse(retryRes.stdout)).toMatchObject({ ok: true, taskId: 'todo_1' });

    const archiveRes = await runCli(['--host', '127.0.0.1:8787', 'archive', 'todo_1', '--json'], {
      fetchImpl,
    });
    expect(archiveRes.code, archiveRes.stderr).toBe(0);
    expect(JSON.parse(archiveRes.stdout)).toMatchObject({
      ok: true,
      taskId: 'todo_1',
      archivedAt: 123456,
    });
  });
});

describe('questions and approvals commands', () => {
  test('questions lists/filters pending cards and answer/approve/decline dispatch exact payloads', async () => {
    const questionCard = {
      kind: 'ask_user_question',
      requestId: 'req_q1',
      status: 'pending',
      questions: [{ header: 'Env', question: 'Which environment?', options: [] }],
      answers: null,
      askedFor: ['oar-question-session:sess_1'],
      forwardedFrom: { todoId: 'todo_1', buildId: 'sess_1', requestId: 'wq_1' },
    };
    const approvalCard = {
      kind: 'ask_user_question',
      requestId: 'req_a1',
      status: 'pending',
      questions: [
        {
          header: 'Permission',
          question: 'Run deploy?',
          options: [
            { label: 'Allow once', decision: 'allow-once' },
            { label: 'Deny', decision: 'refuse' },
          ],
        },
      ],
      answers: null,
      askedFor: ['oar-session:sess_2'],
    };

    const { fetchImpl, requests } = makeMockFetch((req) => {
      if (req.method === 'GET' && req.path === '/api/instance') {
        return jsonRes({ instance: { id: 'team_1', name: 'Local' }, singleUser: true });
      }
      if (req.method === 'GET' && req.path === '/api/teams/team_1/chief/threads') {
        return jsonRes([{ id: 'ct_main', projectId: null }]);
      }
      if (req.method === 'GET' && req.path === '/api/todos/todo_1') {
        return jsonRes({ id: 'todo_1', projectId: 'proj_1', oarSessionId: 'sess_1' });
      }
      if (req.method === 'GET' && req.path.startsWith('/api/conversations/ct_main/messages')) {
        return jsonRes({
          messages: [
            {
              id: 'req_q1',
              role: 'assistant',
              content: JSON.stringify(questionCard),
              createdAt: 10,
            },
            {
              id: 'req_a1',
              role: 'assistant',
              content: JSON.stringify(approvalCard),
              createdAt: 20,
            },
          ],
        });
      }
      if (
        req.method === 'POST' &&
        req.path === '/api/teams/team_1/chief/threads/ct_main/questions/req_q1/answer'
      ) {
        return jsonRes({ ...questionCard, status: 'answered' });
      }
      if (
        req.method === 'POST' &&
        req.path === '/api/teams/team_1/chief/threads/ct_main/questions/req_a1/answer'
      ) {
        return jsonRes({ ...approvalCard, status: 'answered' });
      }
      if (
        req.method === 'POST' &&
        req.path === '/api/teams/team_1/chief/threads/ct_main/questions/req_q1/cancel'
      ) {
        return jsonRes({ ok: true });
      }
      return jsonRes({ error: `unexpected ${req.method} ${req.path}` }, 404);
    });

    const listAll = await runCli(['--host', '127.0.0.1:8787', 'questions', '--json'], {
      fetchImpl,
    });
    expect(listAll.code, listAll.stderr).toBe(0);
    const allParsed = JSON.parse(listAll.stdout) as {
      questions: Array<{ requestId: string; kind: string }>;
    };
    expect(allParsed.questions.map((q) => `${q.requestId}:${q.kind}`)).toEqual([
      'req_q1:question',
      'req_a1:approval',
    ]);

    const listFiltered = await runCli(
      ['--host', '127.0.0.1:8787', 'questions', '--task', 'todo_1', '--json'],
      { fetchImpl },
    );
    expect(listFiltered.code, listFiltered.stderr).toBe(0);
    expect(JSON.parse(listFiltered.stdout).questions).toHaveLength(1);
    expect(JSON.parse(listFiltered.stdout).questions[0].requestId).toBe('req_q1');

    const ansRes = await runCli(
      ['--host', '127.0.0.1:8787', 'answer', 'req_q1', 'staging', '--json'],
      { fetchImpl },
    );
    expect(ansRes.code, ansRes.stderr).toBe(0);
    const ansReq = requests.find((r) => r.path.endsWith('/questions/req_q1/answer'));
    expect(ansReq?.body).toEqual({ answers: [{ header: 'Env', text: 'staging' }] });

    const approveRes = await runCli(['--host', '127.0.0.1:8787', 'approve', 'req_a1', '--json'], {
      fetchImpl,
    });
    expect(approveRes.code, approveRes.stderr).toBe(0);
    const approveReq = requests.find((r) => r.path.endsWith('/questions/req_a1/answer'));
    expect(approveReq?.body).toEqual({
      answers: [{ header: 'Permission', choices: ['Allow once'] }],
    });

    const declineApproval = await runCli(
      ['--host', '127.0.0.1:8787', 'decline', 'req_a1', '--json'],
      { fetchImpl },
    );
    expect(declineApproval.code, declineApproval.stderr).toBe(0);
    const declineReqs = requests.filter((r) => r.path.endsWith('/questions/req_a1/answer'));
    expect(declineReqs[1]?.body).toEqual({
      answers: [{ header: 'Permission', choices: ['Deny'] }],
    });

    const declineQuestion = await runCli(
      ['--host', '127.0.0.1:8787', 'decline', 'req_q1', '--json'],
      { fetchImpl },
    );
    expect(declineQuestion.code, declineQuestion.stderr).toBe(0);
    expect(requests.some((r) => r.path.endsWith('/questions/req_q1/cancel'))).toBe(true);

    const missing = await runCli(['--host', '127.0.0.1:8787', 'approve', 'req_missing', '--json'], {
      fetchImpl,
    });
    expect(missing.code).toBe(TASK_CLI_EXIT.failed);
    expect(JSON.parse(missing.stdout).code).toBe('QUESTION_NOT_FOUND');
  });
});

describe('inspection and coordinator commands', () => {
  test('artifacts, helpers, pr, chat (with stdin), and history hit real endpoints', async () => {
    const { fetchImpl, requests } = makeMockFetch((req) => {
      if (req.method === 'GET' && req.path === '/api/instance') {
        return jsonRes({ instance: { id: 'team_1', name: 'Local' }, singleUser: true });
      }
      if (req.method === 'GET' && req.path === '/api/artifacts') {
        return jsonRes({
          entries: [
            {
              fileName: 'report.html',
              kind: 'html',
              attachmentId: 'att_1',
              sizeBytes: 1024,
              versionCount: 2,
              source: { type: 'task', todoId: 'todo_1', title: 'T1' },
            },
            {
              fileName: 'other.html',
              kind: 'html',
              attachmentId: 'att_2',
              sizeBytes: 512,
              versionCount: 1,
              source: { type: 'task', todoId: 'todo_2', title: 'T2' },
            },
          ],
        });
      }
      if (req.method === 'GET' && req.path === '/api/todos/todo_1/design') {
        return jsonRes({
          pages: [{ fileName: 'report.html', versionCount: 2 }],
          shareOrigin: null,
        });
      }
      if (req.method === 'GET' && req.path === '/api/todos/todo_1') {
        return jsonRes({
          id: 'todo_1',
          projectId: 'proj_1',
          title: 'T1',
          phase: 'done',
          oarSessionId: 'sess_parent',
          latestBuildId: 'sess_parent',
          ship: {
            state: 'shipped',
            target: 'main',
            headSha: 'abc123',
            prUrl: 'https://github.com/org/repo/pull/42',
          },
          mergeConflict: null,
          sourceKind: null,
          sourceRef: null,
        });
      }
      if (req.method === 'GET' && req.path.startsWith('/api/oar/sessions?kind=helper')) {
        return jsonRes({
          sessions: [
            {
              id: 'hlp_1',
              parentSessionId: 'sess_parent',
              kind: 'helper',
              status: 'completed',
              runtime: 'pi',
              workspaceMode: 'shared',
            },
            {
              id: 'hlp_other',
              parentSessionId: 'sess_other',
              kind: 'helper',
              status: 'running',
              runtime: 'pi',
              workspaceMode: 'inherit',
            },
          ],
        });
      }
      if (req.method === 'POST' && req.path === '/api/teams/team_1/chief/threads') {
        return jsonRes(
          { thread: { id: 'ct_main' }, message: { id: 'cm_1', content: req.body } },
          201,
        );
      }
      if (req.method === 'GET' && req.path === '/api/teams/team_1/chief/threads') {
        return jsonRes([
          { id: 'ct_proj', projectId: 'proj_1', updatedAt: 200 },
          { id: 'ct_main', projectId: null, updatedAt: 100 },
        ]);
      }
      if (req.method === 'GET' && req.path === '/api/conversations/ct_main/messages?limit=10') {
        return jsonRes({
          messages: [{ id: 'cm_1', role: 'user', content: 'hi', createdAt: 100 }],
        });
      }
      return jsonRes({ error: `unexpected ${req.method} ${req.path}` }, 404);
    });

    const artRes = await runCli(['--host', '127.0.0.1:8787', 'artifacts', 'todo_1', '--json'], {
      fetchImpl,
    });
    expect(artRes.code, artRes.stderr).toBe(0);
    const artJson = JSON.parse(artRes.stdout) as {
      entries: Array<{ fileName: string }>;
      pages: unknown[];
    };
    expect(artJson.entries.map((e) => e.fileName)).toEqual(['report.html']);
    expect(artJson.pages).toHaveLength(1);

    const hlpRes = await runCli(['--host', '127.0.0.1:8787', 'helpers', 'todo_1', '--json'], {
      fetchImpl,
    });
    expect(hlpRes.code, hlpRes.stderr).toBe(0);
    const hlpJson = JSON.parse(hlpRes.stdout) as { helpers: Array<{ id: string }> };
    expect(hlpJson.helpers.map((h) => h.id)).toEqual(['hlp_1']);

    const prRes = await runCli(['--host', '127.0.0.1:8787', 'pr', 'todo_1', '--json'], {
      fetchImpl,
    });
    expect(prRes.code, prRes.stderr).toBe(0);
    expect(JSON.parse(prRes.stdout)).toMatchObject({
      ok: true,
      taskId: 'todo_1',
      prUrl: 'https://github.com/org/repo/pull/42',
    });

    const chatRes = await runCli(['--host', '127.0.0.1:8787', 'chat', '-', '--json'], {
      fetchImpl,
      stdin: Readable.from(['hello coordinator from stdin\n']),
      stdinIsTty: false,
    });
    expect(chatRes.code, chatRes.stderr).toBe(0);
    expect(JSON.parse(chatRes.stdout)).toMatchObject({ ok: true, threadId: 'ct_main' });
    const chatReq = requests.find(
      (r) => r.method === 'POST' && r.path === '/api/teams/team_1/chief/threads',
    );
    expect((chatReq?.body as Record<string, unknown>)?.content).toBe(
      'hello coordinator from stdin',
    );

    const histRes = await runCli(
      ['--host', '127.0.0.1:8787', 'history', '--limit', '10', '--json'],
      { fetchImpl },
    );
    expect(histRes.code, histRes.stderr).toBe(0);
    expect(JSON.parse(histRes.stdout)).toMatchObject({
      ok: true,
      threadId: 'ct_main',
      messages: [{ id: 'cm_1', role: 'user', content: 'hi' }],
    });
  });
});

describe('cairn api universal escape hatch', () => {
  test('supports GET, POST inline JSON, POST @file, DELETE 204, auth header, and error exit codes', async () => {
    const dir = makeTempDir('cairn-api-');
    const payloadFile = join(dir, 'payload.json');
    writeFileSync(payloadFile, JSON.stringify({ title: 'From file' }));

    const { fetchImpl, requests } = makeMockFetch((req) => {
      if (req.method === 'GET' && req.path === '/api/todos') return jsonRes([{ id: 't1' }]);
      if (req.method === 'POST' && req.path === '/api/echo')
        return jsonRes({ received: req.body }, 201);
      if (req.method === 'DELETE' && req.path === '/api/todos/t1')
        return new Response(null, { status: 204 });
      if (req.path === '/api/unauth') return jsonRes({ error: 'Unauthorized' }, 401);
      if (req.path === '/api/missing') return jsonRes({ error: 'Not found' }, 404);
      return jsonRes({ error: 'unexpected' }, 500);
    });

    const getRes = await runCli(
      ['--host', '127.0.0.1:8787', 'api', 'get', '/api/todos', '--json'],
      {
        fetchImpl,
      },
    );
    expect(getRes.code, getRes.stderr).toBe(0);
    expect(JSON.parse(getRes.stdout)).toEqual([{ id: 't1' }]);
    expect(requests[0]?.auth).toBe('Bearer tok_test');

    const postInline = await runCli(
      ['--host', '127.0.0.1:8787', 'api', 'POST', '/api/echo', '--data', '{"x":7}', '--json'],
      { fetchImpl },
    );
    expect(postInline.code, postInline.stderr).toBe(0);
    expect(JSON.parse(postInline.stdout)).toEqual({ received: { x: 7 } });

    const postFile = await runCli(
      [
        '--host',
        '127.0.0.1:8787',
        'api',
        'POST',
        '/api/echo',
        '--data',
        `@${payloadFile}`,
        '--json',
      ],
      { fetchImpl },
    );
    expect(postFile.code, postFile.stderr).toBe(0);
    expect(JSON.parse(postFile.stdout)).toEqual({ received: { title: 'From file' } });

    const delRes = await runCli(['--host', '127.0.0.1:8787', 'api', 'DELETE', '/api/todos/t1'], {
      fetchImpl,
    });
    expect(delRes.code, delRes.stderr).toBe(0);

    const unauthRes = await runCli(['--host', '127.0.0.1:8787', 'api', 'GET', '/api/unauth'], {
      fetchImpl,
    });
    expect(unauthRes.code).toBe(TASK_CLI_EXIT.unreachable);

    const notFoundRes = await runCli(['--host', '127.0.0.1:8787', 'api', 'GET', '/api/missing'], {
      fetchImpl,
    });
    expect(notFoundRes.code).toBe(TASK_CLI_EXIT.failed);

    const badMethod = await runCli(['--host', '127.0.0.1:8787', 'api', 'TRACE', '/api/todos'], {
      fetchImpl,
    });
    expect(badMethod.code).toBe(TASK_CLI_EXIT.usage);

    const badPath = await runCli(['--host', '127.0.0.1:8787', 'api', 'GET', 'http://evil/x'], {
      fetchImpl,
    });
    expect(badPath.code).toBe(TASK_CLI_EXIT.usage);

    const badJson = await runCli(
      ['--host', '127.0.0.1:8787', 'api', 'POST', '/api/echo', '--data', '{nope'],
      { fetchImpl },
    );
    expect(badJson.code).toBe(TASK_CLI_EXIT.usage);
  });

  test('validates answer/approve/decline args and api GET --data or protocol-relative paths before network I/O', async () => {
    let fetchCalls = 0;
    const fetchImpl: typeof fetch = async () => {
      fetchCalls += 1;
      throw new Error('network unreachable');
    };

    const missingAnswerId = await runCli(['--host', '127.0.0.1:8787', 'answer', '--json'], {
      fetchImpl,
    });
    expect(missingAnswerId.code).toBe(TASK_CLI_EXIT.usage);
    expect(JSON.parse(missingAnswerId.stdout)).toMatchObject({ code: 'MISSING_REQUEST_ID' });

    const blankAnswerId = await runCli(
      ['--host', '127.0.0.1:8787', 'answer', '   ', 'yes', '--json'],
      {
        fetchImpl,
      },
    );
    expect(blankAnswerId.code).toBe(TASK_CLI_EXIT.usage);
    expect(JSON.parse(blankAnswerId.stdout)).toMatchObject({ code: 'MISSING_REQUEST_ID' });

    const blankAnswerText = await runCli(
      ['--host', '127.0.0.1:8787', 'answer', 'req-1', '   ', '--json'],
      { fetchImpl },
    );
    expect(blankAnswerText.code).toBe(TASK_CLI_EXIT.usage);
    expect(JSON.parse(blankAnswerText.stdout)).toMatchObject({ code: 'MISSING_ANSWER' });

    const missingApproveId = await runCli(['--host', '127.0.0.1:8787', 'approve', '--json'], {
      fetchImpl,
    });
    expect(missingApproveId.code).toBe(TASK_CLI_EXIT.usage);
    expect(JSON.parse(missingApproveId.stdout)).toMatchObject({ code: 'MISSING_REQUEST_ID' });

    const missingDeclineId = await runCli(
      ['--host', '127.0.0.1:8787', 'decline', '   ', '--json'],
      {
        fetchImpl,
      },
    );
    expect(missingDeclineId.code).toBe(TASK_CLI_EXIT.usage);
    expect(JSON.parse(missingDeclineId.stdout)).toMatchObject({ code: 'MISSING_REQUEST_ID' });

    const getWithData = await runCli(
      ['--host', '127.0.0.1:8787', 'api', 'GET', '/api/todos', '--data', '{"a":1}', '--json'],
      { fetchImpl },
    );
    expect(getWithData.code).toBe(TASK_CLI_EXIT.usage);
    expect(JSON.parse(getWithData.stdout)).toMatchObject({ code: 'INVALID_OPTION' });

    const protocolRelativePath = await runCli(
      ['--host', '127.0.0.1:8787', 'api', 'GET', '//evil.example/steal', '--json'],
      { fetchImpl },
    );
    expect(protocolRelativePath.code).toBe(TASK_CLI_EXIT.usage);
    expect(JSON.parse(protocolRelativePath.stdout)).toMatchObject({ code: 'INVALID_PATH' });

    expect(fetchCalls).toBe(0);
  });

  test('artifacts fails with HTTP_404 on nonexistent task IDs without fetching artifacts or design', async () => {
    const { fetchImpl, requests } = makeMockFetch((req) => {
      if (req.method === 'GET' && req.path === '/api/instance') {
        return jsonRes({ instance: { id: 'team_1', name: 'Local' }, singleUser: true });
      }
      if (
        req.method === 'GET' &&
        req.path.startsWith('/api/todos/') &&
        !req.path.endsWith('/design')
      ) {
        return jsonRes({ error: 'Not found' }, 404);
      }
      if (req.method === 'GET' && req.path === '/api/artifacts') {
        return jsonRes({ entries: [] });
      }
      if (req.method === 'GET' && req.path.endsWith('/design')) {
        return jsonRes({ pages: [], shareOrigin: null });
      }
      return jsonRes({ error: `unexpected ${req.method} ${req.path}` }, 404);
    });

    for (const id of ['missing-task-999', '../../../etc/passwd', '中文任务ID']) {
      const res = await runCli(['--host', '127.0.0.1:8787', 'artifacts', id, '--json'], {
        fetchImpl,
      });
      expect(res.code).toBe(TASK_CLI_EXIT.failed);
      expect(JSON.parse(res.stdout)).toMatchObject({ ok: false, code: 'HTTP_404' });
    }
    expect(requests.some((r) => r.path === '/api/artifacts')).toBe(false);
    expect(requests.some((r) => r.path.endsWith('/design'))).toBe(false);
  });
});
