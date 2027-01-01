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

  test('auto-CLI rejects blank numeric flags and validates usage before requiring a running server', async () => {
    const customOps: readonly CairnApiOpDef[] = [
      {
        id: 'demo.count',
        domain: 'demo',
        action: 'count',
        method: 'POST',
        routeTemplate: '/api/demo/count',
        summary: 'Count demo items.',
        agentPolicy: { group: 'workspace-ops', risk: 'low' },
        params: {
          limit: { in: 'body', type: 'number', required: true, description: 'Item limit' },
        },
        buildPath: () => '/api/demo/count',
        buildBody: (input) => ({ limit: input.limit }),
      },
      {
        id: 'demo.get',
        domain: 'demo',
        action: 'get',
        method: 'GET',
        routeTemplate: '/api/demo/:id',
        summary: 'Get a demo item.',
        agentPolicy: { group: 'workspace-ops', risk: 'low' },
        params: {
          id: { in: 'path', type: 'string', required: true, description: 'Item ID' },
        },
        buildPath: (input) => `/api/demo/${encodeURIComponent(String(input.id))}`,
      },
    ];
    const offlineIo = () => {
      const out: string[] = [];
      const err: string[] = [];
      return {
        out,
        err,
        io: {
          command: 'cairn',
          env: { CAIRN_HOME: '/tmp/nonexistent-cairn-home-for-cli-usage-test' },
          writeOut: (text: string) => out.push(text),
          writeErr: (text: string) => err.push(text),
        },
      };
    };

    const blankNum = makeIo();
    const blankCode = await runTaskCliCommand(
      ['demo', 'count', '--limit=', '--json'],
      blankNum.io,
      { ops: customOps },
    );
    expect(blankCode).toBe(2);
    expect(JSON.parse(blankNum.out.join(''))).toMatchObject({
      ok: false,
      code: 'INVALID_NUMBER',
    });

    const spacesNum = makeIo();
    const spacesCode = await runTaskCliCommand(
      ['demo', 'count', '--limit', '   ', '--json'],
      spacesNum.io,
      { ops: customOps },
    );
    expect(spacesCode).toBe(2);
    expect(JSON.parse(spacesNum.out.join(''))).toMatchObject({
      ok: false,
      code: 'INVALID_NUMBER',
    });

    const missingAction = offlineIo();
    const missingActionCode = await runTaskCliCommand(['demo', '--json'], missingAction.io, {
      ops: customOps,
    });
    expect(missingActionCode).toBe(2);
    expect(JSON.parse(missingAction.out.join(''))).toMatchObject({
      ok: false,
      code: 'MISSING_ACTION',
    });

    const unknownAction = offlineIo();
    const unknownActionCode = await runTaskCliCommand(
      ['demo', 'bogus', '--json'],
      unknownAction.io,
      { ops: customOps },
    );
    expect(unknownActionCode).toBe(2);
    expect(JSON.parse(unknownAction.out.join(''))).toMatchObject({
      ok: false,
      code: 'UNKNOWN_ACTION',
    });

    const unknownOpt = offlineIo();
    const unknownOptCode = await runTaskCliCommand(
      ['demo', 'count', '--unknown-flag', '1', '--json'],
      unknownOpt.io,
      { ops: customOps },
    );
    expect(unknownOptCode).toBe(2);
    expect(JSON.parse(unknownOpt.out.join(''))).toMatchObject({
      ok: false,
      code: 'UNKNOWN_OPTION',
    });

    const extraPos = offlineIo();
    const extraPosCode = await runTaskCliCommand(
      ['demo', 'count', '--limit', '1', 'extra-arg', '--json'],
      extraPos.io,
      { ops: customOps },
    );
    expect(extraPosCode).toBe(2);
    expect(JSON.parse(extraPos.out.join(''))).toMatchObject({
      ok: false,
      code: 'UNEXPECTED_ARGUMENT',
    });

    const wsFlag = offlineIo();
    const wsFlagCode = await runTaskCliCommand(
      ['demo', 'get', '--id', '   ', '--json'],
      wsFlag.io,
      { ops: customOps },
    );
    expect(wsFlagCode).toBe(2);
    expect(JSON.parse(wsFlag.out.join(''))).toMatchObject({
      ok: false,
      code: 'MISSING_REQUIRED_OPTION',
    });

    const wsData = offlineIo();
    const wsDataCode = await runTaskCliCommand(
      ['demo', 'get', '--data', '{"id":"   "}', '--json'],
      wsData.io,
      { ops: customOps },
    );
    expect(wsDataCode).toBe(2);
    expect(JSON.parse(wsData.out.join(''))).toMatchObject({
      ok: false,
      code: 'MISSING_REQUIRED_OPTION',
    });
  });
});
