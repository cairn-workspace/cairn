import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, describe, expect, test } from 'vitest';
import { executeAutoOpsSubcommand } from '../src/node/task-cli/auto-ops-command.js';
import { isTaskCliInvocation, runTaskCliCommand } from '../src/node/task-cli/index.js';
import { parseOutputSchema, validateAgainstSchema } from '../src/node/task-cli/schema.js';
import { resolveTaskTarget } from '../src/node/task-cli/target.js';
import type { CairnApiOpDef } from '../src/protocol/client-api/index.js';
import { formatServerConnectUrl, parseServerUrlFile } from '../src/tools/server-url-file.js';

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

describe('isTaskCliInvocation', () => {
  test('recognizes Paseo-aligned task commands with or without leading global target flags', () => {
    expect(isTaskCliInvocation(['run', 'hello'])).toBe(true);
    expect(isTaskCliInvocation(['--host', '127.0.0.1:8787', 'ls', '--json'])).toBe(true);
    expect(isTaskCliInvocation(['--home=/tmp/cairn', 'wait', 'todo_1'])).toBe(true);
    expect(isTaskCliInvocation(['logs', 'todo_1', '-f', '--json'])).toBe(true);
    expect(isTaskCliInvocation(['attach', 'todo_1'])).toBe(true);
    expect(isTaskCliInvocation(['send', 'todo_1', 'continue'])).toBe(true);
    expect(isTaskCliInvocation(['status', '--json'])).toBe(true);
    expect(isTaskCliInvocation(['open', '.'])).toBe(true);
    expect(isTaskCliInvocation(['start'])).toBe(false);
    expect(isTaskCliInvocation(['token'])).toBe(false);
    expect(isTaskCliInvocation([])).toBe(false);
  });
});

describe('resolveTaskTarget', () => {
  test('rejects conflicting --home and --host combinations with TARGET_AMBIGUOUS', () => {
    expect(() =>
      resolveTaskTarget({ homeFlag: '/tmp/a', hostFlag: '127.0.0.1:8787', env: {} }),
    ).toThrow(/TARGET_AMBIGUOUS/);
    expect(() =>
      resolveTaskTarget({ env: { CAIRN_HOME: '/tmp/a', CAIRN_HOST: '127.0.0.1:8787' } }),
    ).toThrow(/TARGET_AMBIGUOUS/);
    expect(() =>
      resolveTaskTarget({ homeFlag: '/tmp/a', env: { CAIRN_HOST: '127.0.0.1:8787' } }),
    ).toThrow(/TARGET_AMBIGUOUS/);
  });

  test('parses host:port, ws://, wss://, unix socket, Windows pipe, ssh://, and relay pairing URLs', () => {
    expect(resolveTaskTarget({ hostFlag: '127.0.0.1:8787', env: {} })).toMatchObject({
      transport: 'http',
      baseUrl: 'http://127.0.0.1:8787',
    });
    expect(resolveTaskTarget({ hostFlag: 'ws://10.0.0.5:9000/ws', env: {} })).toMatchObject({
      transport: 'http',
      baseUrl: 'http://10.0.0.5:9000',
    });
    expect(resolveTaskTarget({ hostFlag: 'wss://cairn.example.com', env: {} })).toMatchObject({
      transport: 'http',
      baseUrl: 'https://cairn.example.com',
    });
    expect(resolveTaskTarget({ hostFlag: 'unix:///tmp/cairn.sock', env: {} })).toMatchObject({
      transport: 'socket',
      socketPath: '/tmp/cairn.sock',
    });
    expect(resolveTaskTarget({ hostFlag: '\\\\.\\pipe\\cairn-server', env: {} })).toMatchObject({
      transport: 'socket',
      socketPath: '\\\\.\\pipe\\cairn-server',
    });
    expect(
      resolveTaskTarget({ hostFlag: 'ssh://alice@box.example.com:2222?serverPort=9191', env: {} }),
    ).toMatchObject({
      transport: 'ssh',
      ssh: { user: 'alice', host: 'box.example.com', port: 2222, serverPort: 9191 },
    });
    expect(
      resolveTaskTarget({
        hostFlag:
          'cairn://pair?server=https://relay.example.com&token=tok_pair_123&relayKey=pub_abc',
        env: {},
      }),
    ).toMatchObject({
      transport: 'http',
      baseUrl: 'https://relay.example.com',
      token: 'tok_pair_123',
      relayKey: 'pub_abc',
    });
  });

  test('ignores local-api/url and resolves server-url or default HTTP base (#9455)', () => {
    const dir = makeTempDir('cairn-target-9455');
    mkdirSync(join(dir, 'local-api'), { recursive: true });
    writeFileSync(join(dir, 'local-api', 'url'), 'http://127.0.0.1:54321\n');

    expect(resolveTaskTarget({ homeFlag: dir, env: {} })).toMatchObject({
      transport: 'http',
      baseUrl: 'http://127.0.0.1:8787',
    });

    writeFileSync(join(dir, 'server-url'), 'http://127.0.0.1:33557/\n');
    expect(resolveTaskTarget({ homeFlag: dir, env: {} })).toMatchObject({
      transport: 'http',
      baseUrl: 'http://127.0.0.1:33557',
    });

    expect(
      resolveTaskTarget({ homeFlag: dir, env: { CAIRN_SERVER: 'http://127.0.0.1:44444/' } }),
    ).toMatchObject({
      transport: 'http',
      baseUrl: 'http://127.0.0.1:44444',
    });
  });

  test('formatServerConnectUrl and parseServerUrlFile handle IPv4, wildcard, IPv6, and invalid values (#9455)', () => {
    expect(formatServerConnectUrl('127.0.0.1', 8787)).toBe('http://127.0.0.1:8787');
    expect(formatServerConnectUrl('0.0.0.0', 33557)).toBe('http://127.0.0.1:33557');
    expect(formatServerConnectUrl('', 8787)).toBe('http://127.0.0.1:8787');
    expect(formatServerConnectUrl('::', 8787)).toBe('http://[::1]:8787');
    expect(formatServerConnectUrl('::1', 8787)).toBe('http://[::1]:8787');
    expect(formatServerConnectUrl('fd00::1', 9000)).toBe('http://[fd00::1]:9000');

    expect(parseServerUrlFile('http://127.0.0.1:33557/\n')).toBe('http://127.0.0.1:33557');
    expect(parseServerUrlFile('https://cairn.local:8443/base/')).toBe(
      'https://cairn.local:8443/base',
    );
    expect(parseServerUrlFile('')).toBeNull();
    expect(parseServerUrlFile('not-a-url')).toBeNull();
    expect(parseServerUrlFile('ftp://127.0.0.1:21')).toBeNull();

    const dir = makeTempDir('cairn-target-invalid-9455');
    writeFileSync(join(dir, 'server-url'), 'not-a-valid-url\n');
    expect(resolveTaskTarget({ homeFlag: dir, env: {} })).toMatchObject({
      transport: 'http',
      baseUrl: 'http://127.0.0.1:8787',
    });
  });
});

describe('output-schema validation', () => {
  test('loads inline JSON and file path schemas and validates structured outputs', () => {
    const dir = makeTempDir('cairn-schema');
    const schemaPath = join(dir, 'result.schema.json');
    writeFileSync(
      schemaPath,
      JSON.stringify({
        type: 'object',
        required: ['verdict', 'score'],
        properties: {
          verdict: { enum: ['pass', 'fail'] },
          score: { type: 'number', minimum: 0, maximum: 100 },
        },
        additionalProperties: false,
      }),
    );
    const fromFile = parseOutputSchema(schemaPath);
    const ok = validateAgainstSchema(
      fromFile,
      'Result:\n```json\n{"verdict":"pass","score":95}\n```',
    );
    expect(ok.valid).toBe(true);
    expect(ok.parsed).toEqual({ verdict: 'pass', score: 95 });
    expect(validateAgainstSchema(fromFile, '{"verdict":"maybe","score":120}').valid).toBe(false);
    const inline = parseOutputSchema(
      '{"type":"object","required":["ok"],"properties":{"ok":{"type":"boolean"}}}',
    );
    expect(validateAgainstSchema(inline, '{"ok":true}').valid).toBe(true);
  });
});

describe('runTaskCliCommand unit flows', () => {
  test('rejects conflicting target flags with exit code 2 and TARGET_AMBIGUOUS', async () => {
    let out = '';
    const code = await runTaskCliCommand(
      ['--home', '/tmp/h', '--host', '127.0.0.1:8787', 'ls', '--json'],
      {
        command: 'cairn',
        env: {},
        writeOut: (s) => {
          out += s;
        },
        writeErr: () => {},
      },
    );
    expect(code).toBe(2);
    expect(JSON.parse(out).code).toBe('TARGET_AMBIGUOUS');
  });

  test('supports stdin piping for run --no-wait -q and strict NDJSON for logs --json', async () => {
    const capturedBodies: Array<Record<string, unknown>> = [];
    const fakeFetch: typeof fetch = async (input, init) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/api/projects/proj_1/todos') && init?.method === 'POST') {
        const parsedBody = JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>;
        capturedBodies.push(parsedBody);
        return new Response(
          JSON.stringify({
            id: 'todo_42',
            projectId: 'proj_1',
            title: parsedBody.title,
            phase: 'queued',
            conversationId: 'conv_42',
          }),
          { status: 201, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.endsWith('/api/todos/todo_42')) {
        return new Response(
          JSON.stringify({
            id: 'todo_42',
            projectId: 'proj_1',
            title: 'Review diff',
            phase: 'done',
            conversationId: 'conv_42',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.includes('/api/conversations/conv_42/messages')) {
        return new Response(
          JSON.stringify({
            messages: [
              { id: 'm1', role: 'user', content: 'diff', createdAt: 1000 },
              { id: 'm2', role: 'assistant', content: 'LGTM', createdAt: 2000 },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ error: `unexpected ${url}` }), { status: 404 });
    };

    let runOut = '';
    const runCode = await runTaskCliCommand(
      [
        '--host',
        '127.0.0.1:8787',
        'run',
        '--workspace',
        'proj_1',
        '--title',
        'Review diff',
        '--no-wait',
        '-q',
        'Summarize changes',
      ],
      {
        command: 'cairn',
        env: {},
        stdin: Readable.from(['diff --git a/a.ts b/a.ts\n+const x = 1;\n']),
        stdinIsTty: false,
        fetchImpl: fakeFetch,
        writeOut: (s) => {
          runOut += s;
        },
        writeErr: () => {},
      },
    );
    expect(runCode).toBe(0);
    expect(runOut.trim()).toBe('todo_42');
    expect(String(capturedBodies[0]?.spec ?? '')).toContain('Summarize changes');
    expect(String(capturedBodies[0]?.spec ?? '')).toContain('diff --git a/a.ts b/a.ts');

    let logsOut = '';
    let logsErr = '';
    const logsCode = await runTaskCliCommand(
      ['--host', '127.0.0.1:8787', 'logs', 'todo_42', '--tail', '1', '--json'],
      {
        command: 'cairn',
        env: {},
        fetchImpl: fakeFetch,
        writeOut: (s) => {
          logsOut += s;
        },
        writeErr: (s) => {
          logsErr += s;
        },
      },
    );
    expect(logsCode).toBe(0);
    const ndjsonLines = logsOut
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(ndjsonLines).toHaveLength(1);
    expect(ndjsonLines[0]).toMatchObject({ id: 'm2', role: 'assistant', content: 'LGTM' });
    expect(logsErr).toBe('');
  });

  test('ls --all returns both active and archived tasks deduplicated by id (#8237)', async () => {
    const requestedUrls: string[] = [];
    const fakeFetch: typeof fetch = async (input) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      requestedUrls.push(url);
      const parsed = new URL(url);
      if (parsed.pathname === '/api/todos' && parsed.searchParams.get('archived') === '1') {
        return new Response(
          JSON.stringify([
            {
              id: 'todo_dup',
              projectId: 'proj_1',
              title: 'Active and archived dup',
              phase: 'done',
            },
            { id: 'todo_arch', projectId: 'proj_1', title: 'Archived task', phase: 'done' },
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (parsed.pathname === '/api/todos') {
        return new Response(
          JSON.stringify([
            { id: 'todo_active', projectId: 'proj_1', title: 'Active task', phase: 'todo' },
            {
              id: 'todo_dup',
              projectId: 'proj_1',
              title: 'Active and archived dup',
              phase: 'todo',
            },
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response('not found', { status: 404 });
    };

    let allOut = '';
    const allCode = await runTaskCliCommand(
      ['--host', '127.0.0.1:8787', 'ls', '--all', '--section', 'inbox', '--json'],
      {
        command: 'cairn',
        env: {},
        fetchImpl: fakeFetch,
        writeOut: (s) => {
          allOut += s;
        },
        writeErr: () => {},
      },
    );
    expect(allCode).toBe(0);
    const allParsed = JSON.parse(allOut) as { tasks: Array<{ id: string }> };
    expect(allParsed.tasks.map((t) => t.id)).toEqual(['todo_active', 'todo_dup', 'todo_arch']);
    expect(
      requestedUrls.some(
        (u) => u.includes('/api/todos?section=inbox') && !u.includes('archived=1'),
      ),
    ).toBe(true);
    expect(requestedUrls.some((u) => u.includes('archived=1') && u.includes('section=inbox'))).toBe(
      true,
    );

    requestedUrls.length = 0;
    let activeOut = '';
    const activeCode = await runTaskCliCommand(['--host', '127.0.0.1:8787', 'ls', '--json'], {
      command: 'cairn',
      env: {},
      fetchImpl: fakeFetch,
      writeOut: (s) => {
        activeOut += s;
      },
      writeErr: () => {},
    });
    expect(activeCode).toBe(0);
    const activeParsed = JSON.parse(activeOut) as { tasks: Array<{ id: string }> };
    expect(activeParsed.tasks.map((t) => t.id)).toEqual(['todo_active', 'todo_dup']);
    expect(requestedUrls).toHaveLength(1);
    expect(requestedUrls[0]).not.toContain('archived=1');
  });

  test('emits structured JSON error envelope when --json is passed with a parse-time CLI error', async () => {
    let out = '';
    let err = '';
    const code = await runTaskCliCommand(['ls', '--bogus-flag', '--json'], {
      command: 'cairn',
      env: {},
      writeOut: (s) => {
        out += s;
      },
      writeErr: (s) => {
        err += s;
      },
    });
    expect(code).toBe(2);
    expect(err).toBe('');
    const parsed = JSON.parse(out) as {
      ok: boolean;
      exitCode: number;
      code: string;
      error: string;
    };
    expect(parsed.ok).toBe(false);
    expect(parsed.exitCode).toBe(2);
    expect(parsed.code).toBe('UNKNOWN_OPTION');
    expect(parsed.error).toContain('--bogus-flag');

    let plainOut = '';
    let plainErr = '';
    const plainCode = await runTaskCliCommand(['ls', '--bogus-flag', '--', '--json'], {
      command: 'cairn',
      env: {},
      writeOut: (s) => {
        plainOut += s;
      },
      writeErr: (s) => {
        plainErr += s;
      },
    });
    expect(plainCode).toBe(2);
    expect(plainOut).toBe('');
    expect(plainErr).toContain('--bogus-flag');
  });

  test('rejects flags that belong to other subcommands with usage exit code', async () => {
    const cases: Array<[string[], string]> = [
      [['ls', '--limit', '5'], '--limit'],
      [['ls', '--model', 'gpt-4'], '--model'],
      [['status', '--all'], '--all'],
      [['logs', 't1', '--limit', '10'], '--limit'],
      [['wait', 't1', '--all'], '--all'],
      [['stop', 't1', '--limit', '5'], '--limit'],
    ];
    for (const [argv, flag] of cases) {
      let out = '';
      let err = '';
      const code = await runTaskCliCommand(argv, {
        command: 'cairn',
        env: {},
        writeOut: (s) => {
          out += s;
        },
        writeErr: (s) => {
          err += s;
        },
      });
      expect(code).toBe(2);
      expect(out).toBe('');
      expect(err).toContain(flag);
      expect(err).toContain(argv[0]);
    }

    let jsonOut = '';
    let jsonErr = '';
    const jsonCode = await runTaskCliCommand(['ls', '--limit', 'abc', '--json'], {
      command: 'cairn',
      env: {},
      writeOut: (s) => {
        jsonOut += s;
      },
      writeErr: (s) => {
        jsonErr += s;
      },
    });
    expect(jsonCode).toBe(2);
    expect(jsonErr).toBe('');
    const parsed = JSON.parse(jsonOut) as {
      ok: boolean;
      exitCode: number;
      code: string;
      error: string;
    };
    expect(parsed.ok).toBe(false);
    expect(parsed.exitCode).toBe(2);
    expect(parsed.code).toBe('UNKNOWN_OPTION');
    expect(parsed.error).toContain('--limit');
  });

  test('validates --timeout, --poll-ms, and conflicting --wait/--no-wait before server calls in run and chat', async () => {
    let fetchCalls = 0;
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      fetchCalls += 1;
      throw new Error('server should not be contacted for invalid flags');
    }) as typeof fetch;
    try {
      const cases: Array<[string[], string]> = [
        [['run', 'hello', '--timeout', '0'], '--timeout'],
        [['run', 'hello', '--timeout', '-5'], '--timeout'],
        [['run', 'hello', '--timeout', 'abc'], '--timeout'],
        [['run', 'hello', '--poll-ms', '0'], '--poll-ms'],
        [['run', 'hello', '--no-wait', '--timeout', 'abc'], '--timeout'],
        [['run', 'hello', '--wait', '--no-wait'], '--no-wait'],
        [['chat', 'hello', '--timeout', '0'], '--timeout'],
        [['chat', 'hello', '--timeout', '-5'], '--timeout'],
        [['chat', 'hello', '--poll-ms', 'abc'], '--poll-ms'],
        [['chat', 'hello', '--no-wait', '--poll-ms', '0'], '--poll-ms'],
      ];
      for (const [argv, expectedText] of cases) {
        let out = '';
        let err = '';
        const code = await runTaskCliCommand(argv, {
          command: 'cairn',
          env: {},
          writeOut: (s) => {
            out += s;
          },
          writeErr: (s) => {
            err += s;
          },
        });
        expect(code).toBe(2);
        expect(out).toBe('');
        expect(err).toContain(expectedText);
        expect(fetchCalls).toBe(0);
      }
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  test('auto-CLI rejects blank numeric flags, validates usage lazily, and forwards fetchImpl', async () => {
    const ops: readonly CairnApiOpDef[] = [
      {
        id: 'demo.count',
        domain: 'demo',
        action: 'count',
        method: 'POST',
        routeTemplate: '/api/demo/count',
        agentPolicy: { group: 'workspace-ops', risk: 'low' },
        summary: 'Count demo items',
        params: {
          limit: { in: 'body', type: 'number', required: true, description: 'Item limit' },
        },
        buildPath: () => '/api/demo/count',
        buildBody: (input) => ({ limit: input.limit }),
      },
    ];
    const makeTestIo = (env: Record<string, string>, fetchImpl?: typeof fetch) => {
      let out = '';
      let err = '';
      return {
        getOut: () => out,
        getErr: () => err,
        io: {
          command: 'cairn',
          env,
          writeOut: (text: string) => {
            out += text;
          },
          writeErr: (text: string) => {
            err += text;
          },
          ...(fetchImpl !== undefined ? { fetchImpl } : {}),
        },
      };
    };

    const blankIo = makeTestIo({ CAIRN_HOME: '/tmp/nonexistent-cairn-home-for-task-cli-test' });
    const blankCode = await runTaskCliCommand(['demo', 'count', '--limit=', '--json'], blankIo.io, {
      ops,
    });
    expect(blankCode).toBe(2);
    expect(JSON.parse(blankIo.getOut())).toMatchObject({ ok: false, code: 'INVALID_NUMBER' });

    let calledUrl = '';
    let calledBody = '';
    const okFetch: typeof fetch = async (input, init) => {
      calledUrl = String(input);
      calledBody = typeof init?.body === 'string' ? init.body : '';
      return new Response(JSON.stringify({ ok: true, echoed: 7 }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };
    const okIo = makeTestIo({}, okFetch);
    const okCode = await runTaskCliCommand(
      ['--host', '127.0.0.1:8787', 'demo', 'count', '--limit', '7', '--json'],
      okIo.io,
      { ops },
    );
    expect(okCode).toBe(0);
    expect(calledUrl).toBe('http://127.0.0.1:8787/api/demo/count');
    expect(JSON.parse(calledBody)).toEqual({ limit: 7 });
    expect(JSON.parse(okIo.getOut())).toMatchObject({ ok: true, echoed: 7 });

    const directIo = makeTestIo({});
    const directCode = await executeAutoOpsSubcommand(
      'demo',
      ['count'],
      new Map<string, string | true>([
        ['--limit', '9'],
        ['--json', true],
      ]),
      {
        target: {
          transport: 'http',
          baseUrl: 'http://127.0.0.1:8787',
          display: 'http://127.0.0.1:8787',
          token: 'tok',
          homeDir: '/tmp/nonexistent-cairn-home-for-task-cli-test',
        },
        fetchImpl: okFetch,
      },
      directIo.io,
      { ops },
    );
    expect(directCode).toBe(0);
    expect(JSON.parse(calledBody)).toEqual({ limit: 9 });
  });
  test('rejects blank or whitespace IDs and --task filter before issuing server requests', async () => {
    const cases: ReadonlyArray<{ readonly argv: readonly string[]; readonly code: string }> = [
      { argv: ['wait', '   ', '--json'], code: 'MISSING_TASK_ID' },
      { argv: ['logs', '   ', '--json'], code: 'MISSING_TASK_ID' },
      { argv: ['attach', '   ', '--json'], code: 'MISSING_TASK_ID' },
      { argv: ['stop', '   ', '--json'], code: 'MISSING_TASK_ID' },
      { argv: ['send', '   ', 'hello', '--json'], code: 'MISSING_TASK_ID' },
      { argv: ['steer', '   ', '--json'], code: 'MISSING_MESSAGE_ID' },
      { argv: ['questions', '--task=', '--json'], code: 'INVALID_OPTION' },
      { argv: ['questions', '--task=   ', '--json'], code: 'INVALID_OPTION' },
      { argv: ['memory', 'compaction', '   ', '--json'], code: 'MISSING_COMPACTION_ID' },
    ];

    for (const entry of cases) {
      let out = '';
      let err = '';
      let fetched = false;
      const exitCode = await runTaskCliCommand(entry.argv, {
        command: 'cairn',
        env: { CAIRN_HOME: '/tmp/nonexistent-cairn-home-for-blank-id-test' },
        writeOut: (text: string) => {
          out += text;
        },
        writeErr: (text: string) => {
          err += text;
        },
        fetchImpl: async () => {
          fetched = true;
          throw new Error('unexpected network call');
        },
      });
      expect(exitCode, entry.argv.join(' ')).toBe(2);
      expect(fetched, entry.argv.join(' ')).toBe(false);
      expect(err, entry.argv.join(' ')).toBe('');
      expect(JSON.parse(out), entry.argv.join(' ')).toMatchObject({
        ok: false,
        exitCode: 2,
        code: entry.code,
      });
    }
  });

  test('trims compactionId and formats compaction summary lead or fallback', async () => {
    const requestedPaths: string[] = [];
    let summaryLead = '  Shipped CLI validation  ';
    const fetchImpl: typeof fetch = async (input) => {
      const url = new URL(typeof input === 'string' ? input : input.toString());
      requestedPaths.push(url.pathname);
      if (url.pathname === '/api/instance') {
        return new Response(JSON.stringify({ instance: { id: 'team_1' } }), { status: 200 });
      }
      if (url.pathname === '/api/teams/team_1/chief/threads') {
        return new Response(JSON.stringify([{ id: 'ct_main', projectId: null, updatedAt: 100 }]), {
          status: 200,
        });
      }
      if (url.pathname === '/api/teams/team_1/chief/threads/ct_main/compactions/cmp_42') {
        return new Response(
          JSON.stringify({
            markerId: 'cmp_42',
            empty: false,
            summary: { lead: summaryLead, decisions: ['d1'], pending: [] },
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ error: `unexpected ${url.pathname}` }), { status: 404 });
    };

    let outWithLead = '';
    const code1 = await runTaskCliCommand(
      ['--host', '127.0.0.1:8787', 'memory', 'compaction', '  cmp_42  '],
      {
        command: 'cairn',
        env: {},
        writeOut: (chunk) => {
          outWithLead += chunk;
        },
        writeErr: () => {},
        fetchImpl,
      },
    );
    expect(code1).toBe(0);
    expect(outWithLead).toBe('Shipped CLI validation (decisions=1, pending=0)\n');

    summaryLead = '   ';
    let outFallback = '';
    const code2 = await runTaskCliCommand(
      ['--host', '127.0.0.1:8787', 'memory', 'compaction', '  cmp_42  '],
      {
        command: 'cairn',
        env: {},
        writeOut: (chunk) => {
          outFallback += chunk;
        },
        writeErr: () => {},
        fetchImpl,
      },
    );
    expect(code2).toBe(0);
    expect(outFallback).toBe('Compaction cmp_42 (decisions=1, pending=0)\n');
    expect(requestedPaths).toContain('/api/teams/team_1/chief/threads/ct_main/compactions/cmp_42');
  });

  test('rejects unexpected extra positional arguments before target resolution', async () => {
    let fetchCalled = false;
    const cases: Array<readonly [readonly string[], string]> = [
      [['ls', 'active', '--json'], 'active'],
      [['cancel', 't1', 't2', '--json'], 't2'],
      [['wait', 't1', 't2', '--json'], 't2'],
      [['logs', 't1', 't2', '--json'], 't2'],
      [['api', 'GET', '/api/todos', 'extra', '--json'], 'extra'],
      [['memory', 'ls', 'extra', '--json'], 'extra'],
    ];
    for (const [argv, unexpected] of cases) {
      const out: string[] = [];
      const err: string[] = [];
      const code = await runTaskCliCommand(argv, {
        command: 'cairn',
        env: {},
        cwd: process.cwd(),
        fetchImpl: async () => {
          fetchCalled = true;
          return new Response('{}', { status: 200 });
        },
        writeOut: (t) => out.push(t),
        writeErr: (t) => err.push(t),
      });
      expect(code).toBe(2);
      expect(err.join('')).toBe('');
      expect(JSON.parse(out.join(''))).toMatchObject({
        ok: false,
        exitCode: 2,
        code: 'UNEXPECTED_ARGUMENT',
      });
      expect(JSON.parse(out.join('')).error).toContain(unexpected);
    }
    expect(fetchCalled).toBe(false);
  });

  test('wait settles on waiting_merge with exit 0, ok=true, and output-schema validation', async () => {
    const fakeFetch: typeof fetch = async (input) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/api/todos/todo_wm')) {
        return new Response(
          JSON.stringify({
            id: 'todo_wm',
            projectId: 'proj_1',
            title: 'Write output',
            phase: 'waiting_merge',
            latestBuildId: 'run_wm',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.includes('/api/conversations/run_wm/messages')) {
        return new Response(
          JSON.stringify({
            messages: [{ id: 'm1', role: 'assistant', content: '{"result":425}', createdAt: 1000 }],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response('not found', { status: 404 });
    };
    let out = '';
    const code = await runTaskCliCommand(
      [
        '--host',
        '127.0.0.1:8787',
        'wait',
        'todo_wm',
        '--timeout',
        '300',
        '--poll-ms',
        '20',
        '--output-schema',
        '{"type":"object","required":["result"],"properties":{"result":{"type":"number"}}}',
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
    expect(parsed.phase).toBe('waiting_merge');
    expect(parsed.structured).toEqual({ result: 425 });
  });

  test('wait settles on stopped with exit 1 and ok=false without timing out', async () => {
    const fakeFetch: typeof fetch = async (input) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/api/todos/todo_stopped')) {
        return new Response(
          JSON.stringify({
            id: 'todo_stopped',
            projectId: 'proj_1',
            title: 'Long sleep',
            phase: 'stopped',
            latestBuildId: null,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response('not found', { status: 404 });
    };
    let out = '';
    const code = await runTaskCliCommand(
      [
        '--host',
        '127.0.0.1:8787',
        'wait',
        'todo_stopped',
        '--timeout',
        '300',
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
    expect(code).toBe(1);
    const parsed = JSON.parse(out);
    expect(parsed.ok).toBe(false);
    expect(parsed.phase).toBe('stopped');
  });

  test('status excludes stopped tasks from active count', async () => {
    const fakeFetch: typeof fetch = async (input) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/api/instance')) {
        return new Response(JSON.stringify({ version: '0.1.0' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.endsWith('/api/todos')) {
        return new Response(
          JSON.stringify([
            { id: 't1', title: 'a', phase: 'building' },
            { id: 't2', title: 'b', phase: 'stopped' },
            { id: 't3', title: 'c', phase: 'done' },
            { id: 't4', title: 'd', phase: 'waiting_merge' },
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response('not found', { status: 404 });
    };
    let out = '';
    const code = await runTaskCliCommand(['--host', '127.0.0.1:8787', 'status', '--json'], {
      command: 'cairn',
      env: {},
      fetchImpl: fakeFetch,
      writeOut: (chunk) => {
        out += chunk;
      },
      writeErr: () => {},
    });
    expect(code).toBe(0);
    const parsed = JSON.parse(out);
    expect(parsed.tasks).toEqual({ total: 4, active: 2 });
  });
});
