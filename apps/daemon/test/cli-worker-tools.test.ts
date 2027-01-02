import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { ensureDeviceKey } from '@cairn/shared/runner-credential';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createOarHostTools,
  HostToolRejectedError,
  hostToolsRunnerCommand,
  nodeCliArgv,
  resolveDaemonMcpBridgeScript,
  workerToolTransport,
} from '../src/engine/cli-worker-tools.js';
import { statePaths } from '../src/machine/state.js';

describe('cli-worker-tools', () => {
  const dirs: string[] = [];

  afterEach(() => {
    vi.unstubAllGlobals();
    for (const dir of dirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('constructs HostToolRejectedError with status, detail, and code', () => {
    const err = new HostToolRejectedError(403, 'FORBIDDEN', 'denied');
    expect(err.name).toBe('HostToolRejectedError');
    expect(err.status).toBe(403);
    expect(err.code).toBe('FORBIDDEN');
  });

  it('resolves standalone cairn-oar-mcp-bridge.mjs for source and bundled daemon entrypoints and falls back for legacy cli.mjs', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'cairn-bridge-resolve-'));
    dirs.push(tmp);
    const bundledDir = join(tmp, 'bundled');
    const legacyDir = join(tmp, 'legacy');
    mkdirSync(bundledDir, { recursive: true });
    mkdirSync(legacyDir, { recursive: true });
    const bundledCli = join(bundledDir, 'cli.mjs');
    const bundledBridge = join(bundledDir, 'cairn-oar-mcp-bridge.mjs');
    writeFileSync(bundledCli, '#!/usr/bin/env node\n');
    writeFileSync(bundledBridge, '#!/usr/bin/env node\n');
    const legacyCli = join(legacyDir, 'cli.mjs');
    writeFileSync(legacyCli, '#!/usr/bin/env node\n');

    const sourceCli = resolve(import.meta.dirname, '../src/cli.ts');
    expect(resolveDaemonMcpBridgeScript(sourceCli)).toMatch(/cairn-oar-mcp-bridge\.mjs$/);
    expect(resolveDaemonMcpBridgeScript(bundledCli)).toBe(bundledBridge);
    expect(resolveDaemonMcpBridgeScript(legacyCli)).toBeUndefined();

    const originalArgv1 = process.argv[1];
    try {
      process.argv[1] = bundledCli;
      expect(hostToolsRunnerCommand().args).toEqual([bundledBridge, 'mcp-bridge']);
      process.argv[1] = legacyCli;
      expect(hostToolsRunnerCommand().args).toEqual(nodeCliArgv(legacyCli, ['mcp-bridge']));
      process.argv[1] = sourceCli;
      const cmd = hostToolsRunnerCommand();
      expect(cmd.command.length).toBeGreaterThan(0);
      expect(cmd.args).toContain('mcp-bridge');
      expect(cmd.args[0]).toMatch(/cairn-oar-mcp-bridge\.mjs$/);
      const scratchCwd = mkdtempSync(join(tmpdir(), 'cairn-bridge-cwd-'));
      dirs.push(scratchCwd);
      const stdout = execFileSync(cmd.command, [...cmd.args, '--help'], {
        cwd: scratchCwd,
        encoding: 'utf8',
      });
      expect(stdout).toContain('mcp-bridge');
    } finally {
      if (originalArgv1 === undefined) process.argv.splice(1, 1);
      else process.argv[1] = originalArgv1;
    }
  });

  it('forwards non-empty ask_user attachmentIds and omits empty or undefined attachmentIds', async () => {
    const home = mkdtempSync(join(tmpdir(), 'cairn-cli-tools-'));
    dirs.push(home);
    const paths = statePaths(home);
    writeFileSync(
      paths.machineJson,
      JSON.stringify({
        machineId: 'm-1',
        teamId: '01234567-89ab-4cde-8f01-23456789abcd',
        serverUrl: 'http://127.0.0.1:9999',
      }),
    );
    const bodies: Array<Record<string, unknown>> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        bodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
        return new Response(JSON.stringify({ answer: 'ok' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }),
    );

    const tools = createOarHostTools(
      { serverUrl: 'http://127.0.0.1:9999' } as Parameters<typeof createOarHostTools>[0],
      paths,
      {
        cwd: home,
        sessionId: 'sess-1',
        runEpoch: () => 1,
        isClosed: () => false,
        onSessionClosed: () => {},
      },
    );
    const askUser = tools.find((tool) => tool.name === 'ask_user');
    expect(askUser).toBeDefined();

    const baseQuestions = [{ header: 'Pick', question: 'Which?', options: [{ label: 'A' }] }];
    await askUser?.invoke({ requestId: 'req-1', questions: baseQuestions });
    await askUser?.invoke({ requestId: 'req-2', questions: baseQuestions, attachmentIds: [] });
    await askUser?.invoke({
      requestId: 'req-3',
      questions: baseQuestions,
      attachmentIds: ['att-1'],
    });

    await expect(
      askUser?.invoke({
        requestId: 'req-4',
        questions: [...baseQuestions, ...baseQuestions],
        attachmentIds: ['att-1', 'att-2'],
      }),
    ).rejects.toThrow('which file belongs to which question');

    expect(bodies).toHaveLength(3);
    expect('attachmentIds' in (bodies[0] ?? {})).toBe(false);
    expect('attachmentIds' in (bodies[1] ?? {})).toBe(false);
    expect(bodies[2]?.attachmentIds).toEqual(['att-1']);
  });

  it('uploads ask_user per-question and top-level files via oarAttachments with dedup and keeps attach_file working', async () => {
    const home = mkdtempSync(join(tmpdir(), 'cairn-cli-ask-files-'));
    dirs.push(home);
    const paths = statePaths(home);
    writeFileSync(
      paths.machineJson,
      JSON.stringify({
        machineId: 'm-1',
        teamId: '01234567-89ab-4cde-8f01-23456789abcd',
        serverUrl: 'http://127.0.0.1:9999',
      }),
    );
    writeFileSync(join(home, 'proto-a.html'), '<html><body>A</body></html>');
    writeFileSync(join(home, 'proto-b.html'), '<html><body>B</body></html>');
    writeFileSync(join(home, 'summary.md'), '# Summary');

    let nextId = 1;
    const uploadCalls: Array<Record<string, unknown>> = [];
    const questionCalls: Array<Record<string, unknown>> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        if (String(url).includes('/attachments')) {
          uploadCalls.push(body);
          const id = `att-${nextId++}`;
          return new Response(
            JSON.stringify({
              id,
              key: `team/${id}.html`,
              token: `![${String(body.fileName)}](attachment:team/${id}.html)`,
              sha256: 'deadbeef',
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        questionCalls.push(body);
        return new Response(JSON.stringify({ answer: 'A' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }),
    );

    const tools = createOarHostTools(
      { serverUrl: 'http://127.0.0.1:9999' } as Parameters<typeof createOarHostTools>[0],
      paths,
      {
        cwd: home,
        sessionId: 'sess-1',
        runEpoch: () => 1,
        isClosed: () => false,
        onSessionClosed: () => {},
      },
    );
    const askUser = tools.find((tool) => tool.name === 'ask_user');
    const attachFile = tools.find((tool) => tool.name === 'attach_file');
    expect(askUser).toBeDefined();
    expect(attachFile).toBeDefined();

    await askUser?.invoke({
      requestId: 'req-files-1',
      files: ['summary.md'],
      questions: [
        {
          header: 'Layout',
          question: 'Pick layout',
          options: [{ label: 'A' }],
          files: ['proto-a.html'],
        },
        {
          header: 'Colors',
          question: 'Pick colors',
          options: [{ label: 'B' }],
          files: ['proto-b.html', 'proto-a.html'],
        },
      ],
    });

    expect(uploadCalls).toHaveLength(3);
    expect(uploadCalls.map((c) => c.fileName)).toEqual([
      'summary.md',
      'proto-a.html',
      'proto-b.html',
    ]);
    expect(questionCalls).toHaveLength(1);
    expect(questionCalls[0]?.attachmentIds).toEqual(['att-1']);
    const qs = questionCalls[0]?.questions as Array<Record<string, unknown>>;
    expect(qs[0]?.attachmentIds).toEqual(['att-2']);
    expect('files' in (qs[0] ?? {})).toBe(false);
    expect(qs[1]?.attachmentIds).toEqual(['att-3', 'att-2']);
    expect('files' in (qs[1] ?? {})).toBe(false);

    const standalone = await attachFile?.invoke({ requestId: 'req-attach-1', path: 'summary.md' });
    expect(JSON.parse(String(standalone)).id).toBe('att-4');
  });

  it('routes watch cancel and create payloads for timer, pr, and webhook kinds with strict field trimming and type guards', async () => {
    const home = mkdtempSync(join(tmpdir(), 'cairn-cli-watch-'));
    dirs.push(home);
    const paths = statePaths(home);
    writeFileSync(
      paths.machineJson,
      JSON.stringify({
        machineId: 'm-1',
        teamId: '01234567-89ab-4cde-8f01-23456789abcd',
        serverUrl: 'http://127.0.0.1:9999',
      }),
    );
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        calls.push({ url, body });
        return new Response(JSON.stringify({ ok: true, id: `w-${calls.length}` }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }),
    );

    const tools = createOarHostTools(
      { serverUrl: 'http://127.0.0.1:9999' } as Parameters<typeof createOarHostTools>[0],
      paths,
      {
        cwd: home,
        sessionId: 'sess-watch',
        runEpoch: () => 2,
        isClosed: () => false,
        onSessionClosed: () => {},
      },
    );
    const watch = tools.find((tool) => tool.name === 'watch');
    expect(watch).toBeDefined();

    const cancelRes = await watch?.invoke({
      requestId: 'req-cancel-1',
      action: 'cancel',
      watchId: '  watch-42  ',
    });
    expect(JSON.parse(String(cancelRes))).toEqual({ ok: true, id: 'w-1' });
    expect(calls[0]?.body).toEqual({
      sessionId: 'sess-watch',
      runEpoch: 2,
      requestId: 'req-cancel-1',
      action: 'cancel',
      watchId: 'watch-42',
    });

    await watch?.invoke({
      requestId: 'req-cancel-2',
      action: 'cancel',
      watchId: 99,
    });
    expect(calls[1]?.body.watchId).toBe('');

    await watch?.invoke({
      requestId: 'req-bad-action',
      action: 123,
      kind: 456,
      note: '   ',
    });
    expect(calls[2]?.body).toEqual({
      sessionId: 'sess-watch',
      runEpoch: 2,
      requestId: 'req-bad-action',
      action: '',
      kind: '',
    });

    await watch?.invoke({
      requestId: 'req-timer-full',
      action: 'create',
      kind: 'timer',
      runAt: '2026-12-30T15:00:00Z',
      delaySeconds: 90,
      note: '  check deploy  ',
    });
    expect(calls[3]?.body).toEqual({
      sessionId: 'sess-watch',
      runEpoch: 2,
      requestId: 'req-timer-full',
      action: 'create',
      kind: 'timer',
      runAt: '2026-12-30T15:00:00Z',
      delaySeconds: 90,
      note: 'check deploy',
    });

    await watch?.invoke({
      requestId: 'req-timer-empty',
      action: 'create',
      kind: 'timer',
      delaySeconds: '90',
      note: 77,
    });
    expect(calls[4]?.body).toEqual({
      sessionId: 'sess-watch',
      runEpoch: 2,
      requestId: 'req-timer-empty',
      action: 'create',
      kind: 'timer',
    });

    await watch?.invoke({
      requestId: 'req-pr-full',
      action: 'create',
      kind: 'pr',
      prNumber: 8633,
      repo: '  cairn-workspace/cairn  ',
      events: ['checks_passed'],
      headSha: '  abc123  ',
      allowedAuthors: ['alice'],
      selfAuthors: ['bot'],
      maxWakes: 3,
      debounceMs: 5000,
    });
    expect(calls[5]?.body).toEqual({
      sessionId: 'sess-watch',
      runEpoch: 2,
      requestId: 'req-pr-full',
      action: 'create',
      kind: 'pr',
      prNumber: 8633,
      repo: 'cairn-workspace/cairn',
      events: ['checks_passed'],
      headSha: 'abc123',
      allowedAuthors: ['alice'],
      selfAuthors: ['bot'],
      maxWakes: 3,
      debounceMs: 5000,
    });

    await watch?.invoke({
      requestId: 'req-pr-minimal',
      action: 'create',
      kind: 'pr',
      prNumber: 8634,
      repo: '   ',
      headSha: '',
      maxWakes: '3',
      debounceMs: '5000',
    });
    expect(calls[6]?.body).toEqual({
      sessionId: 'sess-watch',
      runEpoch: 2,
      requestId: 'req-pr-minimal',
      action: 'create',
      kind: 'pr',
      prNumber: 8634,
    });

    await watch?.invoke({
      requestId: 'req-webhook-full',
      action: 'create',
      kind: 'webhook',
      timeoutSeconds: 600,
      filter: { status: 'ready' },
    });
    expect(calls[7]?.body).toEqual({
      sessionId: 'sess-watch',
      runEpoch: 2,
      requestId: 'req-webhook-full',
      action: 'create',
      kind: 'webhook',
      timeoutSeconds: 600,
      filter: { status: 'ready' },
    });

    await watch?.invoke({
      requestId: 'req-webhook-minimal',
      action: 'create',
      kind: 'webhook',
      timeoutSeconds: '600',
    });
    expect(calls[8]?.body).toEqual({
      sessionId: 'sess-watch',
      runEpoch: 2,
      requestId: 'req-webhook-minimal',
      action: 'create',
      kind: 'webhook',
    });

    await watch?.invoke({
      requestId: 'req-script-full',
      action: 'create',
      kind: 'script',
      command: '  test -f /tmp/ready && echo OK  ',
      intervalSeconds: 10,
      probeTimeoutSeconds: 5,
      timeoutSeconds: 120,
      expectStdoutRegex: '^OK$',
      maxConsecutiveErrors: 3,
      note: '  wake when file appears  ',
    });
    expect(calls[9]?.body).toEqual({
      sessionId: 'sess-watch',
      runEpoch: 2,
      requestId: 'req-script-full',
      action: 'create',
      kind: 'script',
      cwd: home,
      command: 'test -f /tmp/ready && echo OK',
      intervalSeconds: 10,
      probeTimeoutSeconds: 5,
      timeoutSeconds: 120,
      expectStdoutRegex: '^OK$',
      maxConsecutiveErrors: 3,
      note: 'wake when file appears',
    });
  });

  it('workerToolTransport falls back to machine pairing token when local device key is unbound', async () => {
    const home = mkdtempSync(join(tmpdir(), 'cairn-worker-transport-fallback-'));
    dirs.push(home);
    const paths = statePaths(home);
    ensureDeviceKey(home);
    const pairTok = 'a'.repeat(64);
    writeFileSync(
      paths.machineJson,
      JSON.stringify({
        machineId: 'm-unbound',
        teamId: '01234567-89ab-4cde-8f01-23456789abcd',
        serverUrl: 'http://127.0.0.1:9999',
        token: pairTok,
      }),
    );
    const authHeaders: string[] = [];
    const fetchMock: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith('/api/machine/credential/bind')) {
        return new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401 });
      }
      if (url.endsWith('/api/machine/credential/challenge')) {
        return new Response(JSON.stringify({ challenge: 'chal-1' }), { status: 200 });
      }
      if (url.endsWith('/api/machine/credential/token')) {
        return new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401 });
      }
      const auth = new Headers(init?.headers).get('authorization') ?? '';
      authHeaders.push(auth);
      if (auth === `Bearer ${pairTok}`) {
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401 });
    };
    const transport = workerToolTransport(
      { serverUrl: 'http://127.0.0.1:9999' } as Parameters<typeof workerToolTransport>[0],
      paths,
      fetchMock,
    );
    await expect(
      transport.post('/api/machine/oar/credential', { sessionId: 's-1' }),
    ).resolves.toEqual({ ok: true });
    expect(authHeaders).toEqual([`Bearer ${pairTok}`]);
  });

  it('workerToolTransport upgrades to minted access token when device key binds', async () => {
    const home = mkdtempSync(join(tmpdir(), 'cairn-worker-transport-bound-'));
    dirs.push(home);
    const paths = statePaths(home);
    ensureDeviceKey(home);
    const pairTok = 'b'.repeat(64);
    writeFileSync(
      paths.machineJson,
      JSON.stringify({
        machineId: 'm-bound',
        teamId: '01234567-89ab-4cde-8f01-23456789abcd',
        serverUrl: 'http://127.0.0.1:9999',
        token: pairTok,
      }),
    );
    const authHeaders: string[] = [];
    const fetchMock: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith('/api/machine/credential/bind')) {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (url.endsWith('/api/machine/credential/challenge')) {
        return new Response(JSON.stringify({ challenge: 'chal-1' }), { status: 200 });
      }
      if (url.endsWith('/api/machine/credential/token')) {
        return new Response(JSON.stringify({ token: 'cmt1.minted_tok', expiresInMs: 3_600_000 }), {
          status: 200,
        });
      }
      const auth = new Headers(init?.headers).get('authorization') ?? '';
      authHeaders.push(auth);
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };
    const transport = workerToolTransport(
      { serverUrl: 'http://127.0.0.1:9999' } as Parameters<typeof workerToolTransport>[0],
      paths,
      fetchMock,
    );
    await expect(
      transport.post('/api/machine/oar/credential', { sessionId: 's-2' }),
    ).resolves.toEqual({ ok: true });
    expect(authHeaders).toEqual(['Bearer cmt1.minted_tok']);
  });
});
