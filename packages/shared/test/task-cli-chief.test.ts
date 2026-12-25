import { describe, expect, test } from 'vitest';
import { isTaskCliInvocation, parseTaskCliArgs, taskCliUsage } from '../src/node/task-cli/args.js';
import { runTaskCliCommand } from '../src/node/task-cli/index.js';
import { ASK_USER_QUESTION_KIND } from '../src/records/message.js';

interface RecordedRequest {
  method: string;
  path: string;
  query: string;
  body: unknown;
}

function makeMockFetch(handler: (req: RecordedRequest) => { status?: number; body: unknown }) {
  const requests: RecordedRequest[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url,
    );
    let body: unknown;
    if (typeof init?.body === 'string' && init.body.length > 0) {
      try {
        body = JSON.parse(init.body);
      } catch {
        body = init.body;
      }
    }
    const rec: RecordedRequest = {
      method: (init?.method ?? 'GET').toUpperCase(),
      path: url.pathname,
      query: url.search,
      body,
    };
    requests.push(rec);
    const out = handler(rec);
    return new Response(JSON.stringify(out.body), {
      status: out.status ?? 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
  return { fetchImpl, requests };
}

async function runCli(args: string[], fetchImpl: typeof fetch) {
  let stdout = '';
  let stderr = '';
  const code = await runTaskCliCommand(args, {
    command: 'cairn',
    env: { CAIRN_TOKEN: 'tok_test' },
    fetchImpl,
    writeOut: (s) => {
      stdout += s;
    },
    writeErr: (s) => {
      stderr += s;
    },
  });
  return { code, stdout, stderr };
}

describe('task-cli chief, steer, and memory parity', () => {
  test('parses steer, memory, --wait, --chat, --project, and --thread flags', () => {
    expect(isTaskCliInvocation(['steer', 'msg_1'])).toBe(true);
    expect(isTaskCliInvocation(['memory', 'ls'])).toBe(true);
    expect(taskCliUsage('cairn')).toContain('steer');
    expect(taskCliUsage('cairn')).toContain('memory');

    const chatParsed = parseTaskCliArgs([
      'chat',
      '--wait',
      '--project',
      'proj_1',
      '--thread',
      'ct_1',
      '--timeout',
      '5000',
      '--poll-ms',
      '50',
      'Hello',
    ]);
    expect(chatParsed.subcommand).toBe('chat');
    expect(chatParsed.flags.get('--wait')).toBe(true);
    expect(chatParsed.flags.get('--project')).toBe('proj_1');
    expect(chatParsed.flags.get('--thread')).toBe('ct_1');

    const stopParsed = parseTaskCliArgs(['stop', '--chat', '--project', 'proj_1', '--json']);
    expect(stopParsed.flags.get('--chat')).toBe(true);
    expect(stopParsed.flags.get('--project')).toBe('proj_1');
  });

  test('chat --project --wait polls until activeRun is null and returns assistant messages and pending questions', async () => {
    let pollCount = 0;
    const pendingCard = {
      kind: ASK_USER_QUESTION_KIND,
      requestId: 'req_chief_1',
      status: 'pending',
      questions: [{ header: 'Confirm', question: 'Ship it?', options: [{ label: 'Yes' }] }],
    };
    const { fetchImpl, requests } = makeMockFetch((req) => {
      if (req.method === 'GET' && req.path === '/api/instance')
        return { body: { instance: { id: 'team_1' } } };
      if (req.method === 'POST' && req.path === '/api/teams/team_1/chief/channels/proj_9') {
        return { status: 201, body: { id: 'ct_proj_9', projectId: 'proj_9' } };
      }
      if (req.method === 'POST' && req.path === '/api/teams/team_1/chief/threads') {
        return {
          status: 201,
          body: {
            thread: { id: 'ct_proj_9', projectId: 'proj_9' },
            message: { id: 'm_user_1', role: 'user', content: 'Deploy', createdAt: 100 },
          },
        };
      }
      if (req.method === 'GET' && req.path === '/api/teams/team_1/chief/threads/ct_proj_9') {
        pollCount += 1;
        return {
          body: {
            id: 'ct_proj_9',
            projectId: 'proj_9',
            activeRun: pollCount === 1 ? { phase: 'streaming' } : null,
            turnRunning: pollCount === 1,
          },
        };
      }
      if (req.method === 'GET' && req.path === '/api/conversations/ct_proj_9/messages') {
        return {
          body: {
            messages: [
              { id: 'm_old', role: 'assistant', content: 'Earlier', createdAt: 50 },
              { id: 'm_user_1', role: 'user', content: 'Deploy', createdAt: 100 },
              { id: 'm_asst_1', role: 'assistant', content: 'Ready.', createdAt: 110 },
              {
                id: 'm_card_1',
                role: 'assistant',
                content: JSON.stringify(pendingCard),
                createdAt: 120,
              },
            ],
          },
        };
      }
      return { status: 404, body: { error: `Unexpected ${req.method} ${req.path}` } };
    });

    const res = await runCli(
      [
        '--host',
        '127.0.0.1:8787',
        'chat',
        '--project',
        'proj_9',
        '--wait',
        '--poll-ms',
        '5',
        '--timeout',
        '2000',
        '--json',
        'Deploy',
      ],
      fetchImpl,
    );
    expect(res.code, res.stderr).toBe(0);
    expect(pollCount).toBe(2);
    const payload = JSON.parse(res.stdout) as {
      ok: boolean;
      threadId: string;
      waited: boolean;
      assistantMessages: Array<{ id: string }>;
      pendingQuestions: Array<{ requestId: string }>;
    };
    expect(payload.ok).toBe(true);
    expect(payload.threadId).toBe('ct_proj_9');
    expect(payload.waited).toBe(true);
    expect(payload.assistantMessages.map((m) => m.id)).toEqual(['m_asst_1']);
    expect(payload.pendingQuestions.map((q) => q.requestId)).toEqual(['req_chief_1']);
    expect(
      requests.some(
        (r) => r.method === 'POST' && r.path === '/api/teams/team_1/chief/channels/proj_9',
      ),
    ).toBe(true);
  });

  test('history --project, stop --chat, steer, memory ls, and memory compaction hit UI routes', async () => {
    const { fetchImpl, requests } = makeMockFetch((req) => {
      if (req.method === 'GET' && req.path === '/api/instance')
        return { body: { instance: { id: 'team_1' } } };
      if (req.method === 'GET' && req.path === '/api/teams/team_1/chief/threads') {
        return {
          body: [
            { id: 'ct_main', projectId: null, updatedAt: 10 },
            { id: 'ct_proj_2', projectId: 'proj_2', updatedAt: 20 },
          ],
        };
      }
      if (req.method === 'GET' && req.path === '/api/conversations/ct_proj_2/messages') {
        return { body: { messages: [{ id: 'm1', role: 'assistant', content: 'Project hi' }] } };
      }
      if (req.method === 'POST' && req.path === '/api/teams/team_1/chief/threads/ct_proj_2/stop') {
        return { body: { stopped: true } };
      }
      if (
        req.method === 'POST' &&
        req.path === '/api/teams/team_1/chief/threads/ct_main/messages/msg_42/steer'
      ) {
        return { body: { delivery: 'interrupt' } };
      }
      if (req.method === 'GET' && req.path === '/api/teams/team_1/memories') {
        return {
          body: [
            { id: 'mem_team', title: 'Team Note', projectId: null, layer: 'core' },
            { id: 'mem_p2', title: 'Proj 2 Note', projectId: 'proj_2', layer: 'searchable' },
          ],
        };
      }
      if (
        req.method === 'GET' &&
        req.path === '/api/teams/team_1/chief/threads/ct_main/compactions/cmp_7'
      ) {
        return { body: { id: 'cmp_7', summary: 'Compacted summary' } };
      }
      return { status: 404, body: { error: `Unexpected ${req.method} ${req.path}` } };
    });

    const hist = await runCli(
      ['--host', '127.0.0.1:8787', 'history', '--project', 'proj_2', '--json'],
      fetchImpl,
    );
    expect(hist.code, hist.stderr).toBe(0);
    expect(JSON.parse(hist.stdout)).toMatchObject({ ok: true, threadId: 'ct_proj_2' });

    const stopChat = await runCli(
      ['--host', '127.0.0.1:8787', 'stop', '--chat', '--project', 'proj_2', '--json'],
      fetchImpl,
    );
    expect(stopChat.code, stopChat.stderr).toBe(0);
    expect(JSON.parse(stopChat.stdout)).toMatchObject({ ok: true, threadId: 'ct_proj_2' });

    const steer = await runCli(
      ['--host', '127.0.0.1:8787', 'steer', 'msg_42', '--json'],
      fetchImpl,
    );
    expect(steer.code, steer.stderr).toBe(0);
    expect(JSON.parse(steer.stdout)).toMatchObject({
      ok: true,
      threadId: 'ct_main',
      messageId: 'msg_42',
    });

    const memProj = await runCli(
      ['--host', '127.0.0.1:8787', 'memory', 'ls', '--project', 'proj_2', '--json'],
      fetchImpl,
    );
    expect(memProj.code, memProj.stderr).toBe(0);
    expect(
      (JSON.parse(memProj.stdout) as { memories: Array<{ id: string }> }).memories.map((m) => m.id),
    ).toEqual(['mem_p2']);

    const comp = await runCli(
      ['--host', '127.0.0.1:8787', 'memory', 'compaction', 'cmp_7', '--json'],
      fetchImpl,
    );
    expect(comp.code, comp.stderr).toBe(0);
    expect(JSON.parse(comp.stdout)).toMatchObject({
      ok: true,
      threadId: 'ct_main',
      compactionId: 'cmp_7',
    });

    expect(
      requests.some(
        (r) =>
          r.method === 'POST' &&
          r.path === '/api/teams/team_1/chief/threads/ct_main/messages/msg_42/steer',
      ),
    ).toBe(true);
  });
});
