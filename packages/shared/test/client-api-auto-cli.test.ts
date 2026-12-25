import {
  buildOutgoingMessageBody,
  type CairnApiOpDef,
  createCairnApiClient,
} from '@cairn/shared/client-api';
import { runTaskCliCommand } from '@cairn/shared/task-cli';
import { describe, expect, test, vi } from 'vitest';

function makeIo() {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    io: {
      command: 'cairn',
      env: { CAIRN_HOST: 'http://127.0.0.1:8785', CAIRN_TOKEN: 'test-token' },
      writeOut: (text: string) => out.push(text),
      writeErr: (text: string) => err.push(text),
    },
  };
}

describe('single-source client-api and auto-derived CLI', () => {
  test('adding a new op to the registry automatically exposes cairn <domain> <action> with zero CLI edits', async () => {
    const customOps: readonly CairnApiOpDef[] = [
      {
        id: 'demo.echo',
        domain: 'demo',
        action: 'echo',
        method: 'POST',
        routeTemplate: '/api/teams/:id/demo/:itemId',
        summary: 'Echo demo payload.',
        agentPolicy: { group: 'workspace-ops', risk: 'low' },
        params: {
          teamId: {
            in: 'path',
            type: 'string',
            required: true,
            cliFlag: 'team',
            autoTeamId: true,
            description: 'Team ID',
          },
          itemId: {
            in: 'path',
            type: 'string',
            required: true,
            cliFlag: 'item',
            description: 'Item ID',
          },
          msg: { in: 'body', type: 'string', required: true, description: 'Message text' },
          count: { in: 'body', type: 'number', description: 'Repeat count' },
        },
        buildPath: (input) =>
          `/api/teams/${encodeURIComponent(String(input.teamId))}/demo/${encodeURIComponent(String(input.itemId))}`,
        buildBody: (input) => ({
          msg: input.msg,
          ...(input.count !== undefined ? { count: input.count } : {}),
        }),
      },
    ];

    const helpDomain = makeIo();
    expect(await runTaskCliCommand(['demo', '--help'], helpDomain.io, { ops: customOps })).toBe(0);
    expect(helpDomain.out.join('')).toContain('echo');
    expect(helpDomain.out.join('')).toContain('/api/teams/:id/demo/:itemId');

    const helpAction = makeIo();
    expect(
      await runTaskCliCommand(['demo', 'echo', '--help'], helpAction.io, { ops: customOps }),
    ).toBe(0);
    expect(helpAction.out.join('')).toContain('--item <string> (required)');
    expect(helpAction.out.join('')).toContain('--msg <string> (required)');

    const missing = makeIo();
    const fetchShouldNotRun = vi.fn(() => {
      throw new Error('fetch must not run when required flags are missing');
    });
    expect(
      await runTaskCliCommand(
        ['demo', 'echo', '--item', 'abc'],
        { ...missing.io, fetchImpl: fetchShouldNotRun },
        { ops: customOps },
      ),
    ).toBe(2);
    expect(fetchShouldNotRun).not.toHaveBeenCalled();
    expect(missing.err.join('')).toContain('--msg');

    const calls: Array<{ method: string; url: string; body?: unknown }> = [];
    const fetchImpl: typeof fetch = vi.fn(async (url, init) => {
      const parsedBody = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
      calls.push({
        method: init?.method ?? 'GET',
        url: String(url),
        body: parsedBody,
      });
      if (String(url).endsWith('/api/instance')) {
        return new Response(JSON.stringify({ instance: { id: 'team-auto' } }), { status: 200 });
      }
      return new Response(JSON.stringify({ echoed: true, received: parsedBody }), { status: 200 });
    });

    const invoke = makeIo();
    const code = await runTaskCliCommand(
      ['demo', 'echo', '--item', 'x1', '--msg', 'hello', '--count', '3', '--json'],
      { ...invoke.io, fetchImpl },
      { ops: customOps },
    );
    expect(code).toBe(0);
    expect(calls).toEqual([
      { method: 'GET', url: 'http://127.0.0.1:8785/api/instance', body: undefined },
      {
        method: 'POST',
        url: 'http://127.0.0.1:8785/api/teams/team-auto/demo/x1',
        body: { msg: 'hello', count: 3 },
      },
    ]);
    expect(JSON.parse(invoke.out.join(''))).toEqual({
      echoed: true,
      received: { msg: 'hello', count: 3 },
    });
  });

  test('buildOutgoingMessageBody and createCairnApiClient produce identical payloads for nsh and CLI', async () => {
    const captured: Array<{ method: string; path: string; body?: unknown }> = [];
    const api = createCairnApiClient(
      async <T = unknown>(method: string, path: string, body?: unknown) => {
        captured.push({ method, path, body });
        return { ok: true } as T;
      },
      { newClientMessageId: () => 'fixed-id', timeZone: () => 'Asia/Shanghai' },
    );

    const direct = buildOutgoingMessageBody(
      { content: 'ping', projectId: 'p1', arrival: 'steer' },
      { newClientMessageId: () => 'fixed-id', timeZone: () => 'Asia/Shanghai' },
    );
    await api.chief.start('t1', { content: 'ping', projectId: 'p1', arrival: 'steer' });
    await api.conversations.send('c1', { content: 'ping', projectId: 'p1', arrival: 'steer' });

    expect(captured).toEqual([
      { method: 'POST', path: '/api/teams/t1/chief/threads', body: direct },
      { method: 'POST', path: '/api/conversations/c1/messages', body: direct },
    ]);
  });
});
