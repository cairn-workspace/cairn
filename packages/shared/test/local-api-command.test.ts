import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, describe, expect, test } from 'vitest';
import { makeTestTempDir, releaseTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';
import { runLocalApiCommand } from '../src/node/local-api-command.js';
import { ENV_VARS } from '../src/ui-tokens/brand.js';

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function tempDir(prefix: string): string {
  const dir = makeTestTempDir(prefix);
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) releaseTestTempDir(dir);
  }
});

async function startStubServer(
  handler: (req: IncomingMessage, body: string, res: ServerResponse) => void,
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
    req.on('end', () => {
      handler(req, Buffer.concat(chunks).toString('utf8'), res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

describe('runLocalApiCommand', () => {
  test('exits 5 when local-api state files are absent', async () => {
    const dir = tempDir('local-api-cmd-missing-');
    let out = '';
    let err = '';
    const code = await runLocalApiCommand(['status'], {
      command: 'cairn',
      env: { [ENV_VARS.localApiDir]: dir },
      writeOut: (t) => {
        out += t;
      },
      writeErr: (t) => {
        err += t;
      },
    });
    expect(code).toBe(5);
    expect(out).toBe('');
    expect(err).toContain('Local scripts API is not running');
    expect(err).not.toContain('Settings > Account');
    expect(err).toContain(`${ENV_VARS.localApi}=0`);
  });

  test('help flags and help subcommand print usage to stdout and exit 0 without a running server', async () => {
    const dir = tempDir('local-api-cmd-help-');
    for (const args of [['--help'], ['-h'], ['help'], ['status', '--help']]) {
      let out = '';
      let err = '';
      const code = await runLocalApiCommand(args, {
        command: 'cairn',
        env: { [ENV_VARS.localApiDir]: dir },
        writeOut: (t) => {
          out += t;
        },
        writeErr: (t) => {
          err += t;
        },
      });
      expect(code, args.join(' ')).toBe(0);
      expect(out, args.join(' ')).toContain('cairn local-api status [--json]');
      expect(err, args.join(' ')).toBe('');
    }
  });

  test('usage block names the command the caller invoked', async () => {
    let err = '';
    const code = await runLocalApiCommand([], {
      command: 'cairn-runner',
      env: {},
      writeOut: () => {},
      writeErr: (t) => {
        err += t;
      },
    });
    expect(code).toBe(2);
    expect(err).toContain('cairn-runner local-api status [--json]');
    expect(err).not.toMatch(/(^|\n)\s*cairn local-api/);
  });

  test('executes status, send, schedule-run, pending, answer, and respond without leaking token', async () => {
    const dir = tempDir('local-api-cmd-ok-');
    const token = 'super-secret-local-token-xyz';
    const seen: Array<{ method: string; url: string; auth: string | undefined; body: string }> = [];

    const stub = await startStubServer((req, body, res) => {
      seen.push({
        method: req.method ?? '',
        url: req.url ?? '',
        auth: req.headers.authorization,
        body,
      });
      res.setHeader('content-type', 'application/json');
      if (req.url === '/v1/status') {
        res.end(JSON.stringify({ ok: true, teamId: 'team-1', port: 12345 }));
        return;
      }
      if (req.url === '/v1/coordinator/messages') {
        res.statusCode = 202;
        res.end(JSON.stringify({ ok: true, threadId: 't-1', messageId: 'm-1', replayed: false }));
        return;
      }
      if (req.url === '/v1/schedules/sched-1/run') {
        res.statusCode = 202;
        res.end(JSON.stringify({ ok: true, schedule: { id: 'sched-1' } }));
        return;
      }
      if (req.url === '/v1/pending') {
        res.end(
          JSON.stringify({
            questions: [
              {
                requestId: 'ask-1',
                threadId: 't-1',
                projectId: null,
                parked: true,
                createdAt: 1,
                questions: [
                  {
                    header: 'Build',
                    question: 'Which target?',
                    options: [{ label: 'Debug', description: 'Debug' }],
                  },
                ],
              },
            ],
            approvals: [
              {
                requestId: 'prop-1',
                actionId: 'todo.delete',
                targetId: 'todo-1',
                threadId: 't-1',
                requiresPersonInApp: false,
                questions: [],
                expiresAt: 9999999999999,
                createdAt: 1,
              },
            ],
          }),
        );
        return;
      }
      if (req.url === '/v1/questions/ask-1/answer') {
        res.end(JSON.stringify({ ok: true, question: { requestId: 'ask-1', status: 'answered' } }));
        return;
      }
      if (req.url === '/v1/approvals/prop-1/respond') {
        res.end(JSON.stringify({ ok: true, status: 'executed' }));
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ error: 'not found' }));
    });
    cleanups.push(stub.close);

    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'url'), stub.url);
    writeFileSync(join(dir, 'token'), token);

    const run = async (args: string[], stdinText?: string) => {
      let out = '';
      let err = '';
      const code = await runLocalApiCommand(args, {
        command: 'cairn',
        env: { [ENV_VARS.localApiDir]: dir },
        stdin: stdinText !== undefined ? Readable.from([stdinText]) : undefined,
        writeOut: (t) => {
          out += t;
        },
        writeErr: (t) => {
          err += t;
        },
      });
      expect(out).not.toContain(token);
      expect(err).not.toContain(token);
      return { code, out, err };
    };

    const st = await run(['status', '--json']);
    expect(st.code).toBe(0);
    expect(JSON.parse(st.out)).toMatchObject({ ok: true, teamId: 'team-1' });

    const snd = await run(['send', '-', '--project', 'proj-1', '--id', 'c-1'], 'Hello from stdin');
    expect(snd.code).toBe(0);
    expect(JSON.parse(seen.at(-1)?.body ?? '{}')).toEqual({
      text: 'Hello from stdin',
      projectId: 'proj-1',
      clientMessageId: 'c-1',
    });

    const sch = await run(['schedule-run', 'sched-1']);
    expect(sch.code).toBe(0);

    const pnd = await run(['pending']);
    expect(pnd.code).toBe(0);
    expect(pnd.out).toContain('ask-1');
    expect(pnd.out).toContain('prop-1');

    const ans = await run(['answer', 'ask-1', 'debug']);
    expect(ans.code).toBe(0);
    expect(JSON.parse(seen.at(-1)?.body ?? '{}')).toEqual({
      answers: [{ header: 'Build', choices: ['Debug'] }],
    });

    const rsp = await run(['respond', 'prop-1', 'accept']);
    expect(rsp.code).toBe(0);
    expect(JSON.parse(seen.at(-1)?.body ?? '{}')).toEqual({ decision: 'accept' });

    for (const req of seen) {
      expect(req.auth).toBe(`Bearer ${token}`);
    }
  });

  test.each([['--help'], ['-h'], ['help'], ['status', '--help']])(
    'prints usage to stdout and exits 0 for %j without requiring a running server',
    async (...argv) => {
      const dir = tempDir('local-api-cmd-help-');
      let out = '';
      let err = '';
      const code = await runLocalApiCommand(argv, {
        command: 'cairn',
        env: { [ENV_VARS.localApiDir]: dir },
        writeOut: (t) => {
          out += t;
        },
        writeErr: (t) => {
          err += t;
        },
      });
      expect(code).toBe(0);
      expect(out).toContain('Usage:');
      expect(out).toContain('cairn local-api status');
      expect(err).toBe('');
    },
  );

  test.each([
    [['unknown-subcmd'], 'Usage:'],
    [['status', 'extra'], 'Usage:'],
    [['projects', 'extra'], 'Usage:'],
    [['schedules', 'extra'], 'Usage:'],
    [['pending', 'extra'], 'Usage:'],
    [['send'], 'Usage:'],
    [['send', 'a', 'b'], 'Usage:'],
    [['send', '   '], 'Message text is required.'],
    [['status', '--thread', 't-1'], 'Unknown option --thread for status.'],
    [['projects', '--tz=UTC'], 'Unknown option --tz for projects.'],
    [['status', '--unknown=1'], 'Unknown option --unknown.'],
    [['schedule-run'], 'Usage:'],
    [['answer'], 'Usage:'],
    [['answer', 'q-1'], 'Usage:'],
    [['respond', 'req-1'], 'Usage:'],
    [['respond', 'req-1', 'maybe'], 'Decision must be accept or decline.'],
  ])(
    'rejects invalid subcommand or arguments %j with exit 2 before probing local API connection',
    async (argv, expectedErr) => {
      const dir = tempDir('local-api-cmd-usage-');
      let out = '';
      let err = '';
      const code = await runLocalApiCommand(argv, {
        command: 'cairn',
        env: { [ENV_VARS.localApiDir]: dir },
        writeOut: (t) => {
          out += t;
        },
        writeErr: (t) => {
          err += t;
        },
      });
      expect(code).toBe(2);
      expect(out).toBe('');
      expect(err).toContain(expectedErr);
    },
  );

  test('rejects empty stdin on local-api send - with exit 2 before calling the API', async () => {
    const dir = tempDir('local-api-cmd-empty-stdin-');
    let out = '';
    let err = '';
    const code = await runLocalApiCommand(['send', '-'], {
      command: 'cairn',
      env: { [ENV_VARS.localApiDir]: dir },
      stdin: Readable.from(['   \n']),
      writeOut: (t) => {
        out += t;
      },
      writeErr: (t) => {
        err += t;
      },
    });
    expect(code).toBe(2);
    expect(out).toBe('');
    expect(err).toContain('Message text is required.');
  });

  test('supports --flag=value syntax for local-api send options', async () => {
    const dir = tempDir('local-api-cmd-equals-');
    const seenBodies: string[] = [];
    const stub = await startStubServer((_req, body, res) => {
      seenBodies.push(body);
      res.setHeader('content-type', 'application/json');
      res.end(
        JSON.stringify({
          ok: true,
          threadId: 'thread-eq',
          messageId: 'msg-eq',
          replayed: false,
        }),
      );
    });
    cleanups.push(stub.close);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'url'), stub.url);
    writeFileSync(join(dir, 'token'), 'tok-eq');

    let out = '';
    let err = '';
    const code = await runLocalApiCommand(
      ['send', '--thread=thread-eq', '--tz=UTC', 'hello', '--json'],
      {
        command: 'cairn',
        env: { [ENV_VARS.localApiDir]: dir },
        writeOut: (t) => {
          out += t;
        },
        writeErr: (t) => {
          err += t;
        },
      },
    );
    expect(code).toBe(0);
    expect(err).toBe('');
    expect(JSON.parse(out)).toMatchObject({ ok: true, threadId: 'thread-eq', messageId: 'msg-eq' });
    expect(JSON.parse(seenBodies[0] ?? '{}')).toEqual({
      text: 'hello',
      threadId: 'thread-eq',
      tz: 'UTC',
    });
  });

  test('emits structured JSON error to stdout on parse errors when --json is passed', async () => {
    const dir = tempDir('local-api-cmd-json-parse-err-');
    for (const argv of [
      ['status', '--bogus', '--json'],
      ['send', 'hi', '--thread', '--json'],
      ['send', 'hi', '--thread=', '--json'],
    ]) {
      let out = '';
      let err = '';
      const code = await runLocalApiCommand(argv, {
        command: 'cairn',
        env: { [ENV_VARS.localApiDir]: dir },
        writeOut: (t) => {
          out += t;
        },
        writeErr: (t) => {
          err += t;
        },
      });
      expect(code, argv.join(' ')).toBe(2);
      expect(err, argv.join(' ')).toBe('');
      const parsed = JSON.parse(out) as { ok: boolean; exitCode: number; error: string };
      expect(parsed.ok, argv.join(' ')).toBe(false);
      expect(parsed.exitCode, argv.join(' ')).toBe(2);
      expect(parsed.error.length, argv.join(' ')).toBeGreaterThan(0);
    }
  });

  test('prints plain usage to stdout for --help even when --json is also passed', async () => {
    const dir = tempDir('local-api-cmd-help-json-');
    let out = '';
    let err = '';
    const code = await runLocalApiCommand(['--help', '--json'], {
      command: 'cairn',
      env: { [ENV_VARS.localApiDir]: dir },
      writeOut: (t) => {
        out += t;
      },
      writeErr: (t) => {
        err += t;
      },
    });
    expect(code).toBe(0);
    expect(err).toBe('');
    expect(out).toContain('Usage:');
    expect(out).not.toContain('"error"');
  });

  test('rejects missing flag values before another flag and empty multi-question answers', async () => {
    const dir = tempDir('local-api-cmd-flag-val-');
    let err = '';
    const code = await runLocalApiCommand(['send', 'hi', '--project', '--tz', 'UTC'], {
      command: 'cairn',
      env: { [ENV_VARS.localApiDir]: dir },
      writeOut: () => {},
      writeErr: (t) => {
        err += t;
      },
    });
    expect(code).toBe(2);
    expect(err).toContain('--project requires a value.');

    const stub = await startStubServer((req, _body, res) => {
      res.setHeader('content-type', 'application/json');
      if (req.url === '/v1/pending') {
        res.end(
          JSON.stringify({
            questions: [
              {
                requestId: 'ask-multi',
                threadId: 't-1',
                projectId: null,
                parked: true,
                createdAt: 1,
                questions: [
                  { header: 'Q1', question: 'First?', options: [] },
                  { header: 'Q2', question: 'Second?', options: [] },
                ],
              },
            ],
            approvals: [],
          }),
        );
        return;
      }
      res.statusCode = 500;
      res.end(JSON.stringify({ error: 'should not submit empty answer' }));
    });
    cleanups.push(stub.close);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'url'), stub.url);
    writeFileSync(join(dir, 'token'), 'tok-multi');

    let ansErr = '';
    const ansCode = await runLocalApiCommand(['answer', 'ask-multi', 'ok', '   '], {
      command: 'cairn',
      env: { [ENV_VARS.localApiDir]: dir },
      writeOut: () => {},
      writeErr: (t) => {
        ansErr += t;
      },
    });
    expect(ansCode).toBe(2);
    expect(ansErr).toContain('cannot be empty');
  });

  test('rejects whitespace-only space-separated option values and blank resource IDs with EXIT.usage', async () => {
    const dir = tempDir('local-api-cmd-blank-inputs-');
    const cases: Array<{ argv: string[]; expectedError: string }> = [
      { argv: ['send', 'hi', '--thread', '   '], expectedError: '--thread requires a value.' },
      { argv: ['send', 'hi', '--project', '	'], expectedError: '--project requires a value.' },
      { argv: ['send', 'hi', '--id', ''], expectedError: '--id requires a value.' },
      { argv: ['send', 'hi', '--tz', '   '], expectedError: '--tz requires a value.' },
      { argv: ['schedule-run', '   '], expectedError: 'Usage:' },
      { argv: ['answer', '   ', 'yes'], expectedError: 'Usage:' },
      { argv: ['respond', '   ', 'accept'], expectedError: 'Usage:' },
    ];
    for (const { argv, expectedError } of cases) {
      let out = '';
      let err = '';
      const code = await runLocalApiCommand(argv, {
        command: 'cairn',
        env: { [ENV_VARS.localApiDir]: dir },
        writeOut: (t) => {
          out += t;
        },
        writeErr: (t) => {
          err += t;
        },
      });
      expect(code, argv.join(' ')).toBe(2);
      expect(out, argv.join(' ')).toBe('');
      expect(err, argv.join(' ')).toContain(expectedError);
    }
  });

  test('rejects blank or whitespace-only multiSelect answer entries with EXIT.usage', async () => {
    const dir = tempDir('local-api-cmd-multiselect-blank-');
    let submitted = false;
    const stub = await startStubServer((req, _body, res) => {
      res.setHeader('content-type', 'application/json');
      if (req.url === '/v1/pending') {
        res.end(
          JSON.stringify({
            questions: [
              {
                requestId: 'ask-ms',
                threadId: 't-1',
                projectId: null,
                parked: true,
                createdAt: 1,
                questions: [
                  {
                    header: 'Pick',
                    question: 'Choose options',
                    multiSelect: true,
                    options: [{ label: 'Alpha' }, { label: 'Beta' }],
                  },
                ],
              },
            ],
            approvals: [],
          }),
        );
        return;
      }
      submitted = true;
      res.end(JSON.stringify({ ok: true }));
    });
    cleanups.push(stub.close);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'url'), stub.url);
    writeFileSync(join(dir, 'token'), 'tok-ms');

    for (const argv of [
      ['answer', 'ask-ms', '   '],
      ['answer', 'ask-ms', 'Alpha', '   '],
    ]) {
      let err = '';
      const code = await runLocalApiCommand(argv, {
        command: 'cairn',
        env: { [ENV_VARS.localApiDir]: dir },
        writeOut: () => {},
        writeErr: (t) => {
          err += t;
        },
      });
      expect(code, argv.join(' ')).toBe(2);
      expect(err, argv.join(' ')).toContain('cannot be empty');
    }
    expect(submitted).toBe(false);
  });

  test('supports --origin, repeatable --attach, messages, and presence subcommands with strict validation', async () => {
    const dir = tempDir('local-api-cmd-parity-');
    const imgPath = join(dir, 'shot.png');
    const pngBytes = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64',
    );
    writeFileSync(imgPath, pngBytes);
    const seen: Array<{ method: string; url: string; body: Record<string, unknown> | null }> = [];
    const stub = await startStubServer((req, rawBody, res) => {
      seen.push({
        method: req.method ?? '',
        url: req.url ?? '',
        body: rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : null,
      });
      res.setHeader('content-type', 'application/json');
      if (req.url === '/v1/uploads') {
        res.statusCode = 201;
        res.end(
          JSON.stringify({
            ok: true,
            id: 'att-1',
            key: 'team-1/att-1.png',
            fileName: 'shot.png',
            mimeType: 'image/png',
            sizeBytes: pngBytes.length,
            token: '![shot.png](attachment:team-1/att-1.png)',
          }),
        );
        return;
      }
      if (req.url === '/v1/coordinator/messages' && req.method === 'POST') {
        res.statusCode = 202;
        res.end(JSON.stringify({ ok: true, threadId: 't-1', messageId: 'm-1', replayed: false }));
        return;
      }
      if (req.url?.startsWith('/v1/coordinator/messages') && req.method === 'GET') {
        res.end(
          JSON.stringify({
            threadId: 't-1',
            running: false,
            lastTurnError: null,
            messages: [
              {
                id: 'm-1',
                role: 'user',
                content: 'hi',
                projectId: null,
                origin: 'typed',
                createdAt: 1,
              },
            ],
          }),
        );
        return;
      }
      if (req.url === '/v1/presence') {
        res.end(JSON.stringify({ ok: true, accepted: true, state: 'away' }));
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ error: 'unexpected' }));
    });
    cleanups.push(stub.close);
    writeFileSync(join(dir, 'url'), stub.url);
    writeFileSync(join(dir, 'token'), 'tok-parity');

    const run = async (args: string[]) => {
      let out = '';
      let err = '';
      const code = await runLocalApiCommand(args, {
        command: 'cairn',
        env: { [ENV_VARS.localApiDir]: dir },
        writeOut: (t) => {
          out += t;
        },
        writeErr: (t) => {
          err += t;
        },
      });
      return { code, out, err };
    };

    const badOrigin = await run(['send', 'hi', '--origin', 'invalid']);
    expect(badOrigin.code).toBe(2);
    expect(badOrigin.err).toContain('typed or woken');

    const badLimit = await run(['messages', '--limit', '0']);
    expect(badLimit.code).toBe(2);

    const badPresence = await run(['presence', 'sleeping']);
    expect(badPresence.code).toBe(2);

    const sent = await run([
      'send',
      'check screenshot',
      '--origin',
      'typed',
      '--attach',
      imgPath,
      '--json',
    ]);
    expect(sent.code).toBe(0);
    expect(seen[0]?.url).toBe('/v1/uploads');
    expect(seen[0]?.body?.fileName).toBe('shot.png');
    expect(seen[1]?.url).toBe('/v1/coordinator/messages');
    expect(seen[1]?.body?.origin).toBe('typed');
    expect(String(seen[1]?.body?.text)).toContain('![shot.png](attachment:team-1/att-1.png)');

    const msgs = await run(['messages', '--thread', 't-1', '--limit', '10', '--json']);
    expect(msgs.code).toBe(0);
    expect(JSON.parse(msgs.out)).toMatchObject({ threadId: 't-1', running: false });
    expect(seen[2]?.url).toBe('/v1/coordinator/messages?threadId=t-1&limit=10');

    const away = await run(['presence', 'away', '--idle-sec', '2100', '--json']);
    expect(away.code).toBe(0);
    expect(seen[3]?.url).toBe('/v1/presence');
    expect(seen[3]?.body).toEqual({ state: 'away', idleSec: 2100 });
  });

  test('rejects empty or whitespace-only answer text before connecting (#9071)', async () => {
    const run = async (args: string[]) => {
      let out = '';
      let err = '';
      const code = await runLocalApiCommand(args, {
        command: 'cairn',
        env: { CAIRN_HOME: '/tmp/nonexistent-cairn-home-9071' },
        writeOut: (t) => {
          out += t;
        },
        writeErr: (t) => {
          err += t;
        },
      });
      return { code, out, err };
    };

    const empty = await run(['answer', 'q-1', '']);
    expect(empty.code).toBe(2);
    expect(empty.err).toContain('Answer cannot be empty');

    const spaces = await run(['answer', 'q-1', '   ', '	']);
    expect(spaces.code).toBe(2);
    expect(spaces.err).toContain('Answer cannot be empty');
  });
  test('reports invalid JSON on 200 non-JSON responses and handles null schedule prompt (#9115)', async () => {
    const server = createServer((req, res) => {
      if (req.url === '/v1/status') {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end('<html>proxy error</html>');
        return;
      }
      if (req.url === '/v1/projects') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('');
        return;
      }
      if (req.url === '/v1/schedules') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify([{ id: 's-1', kind: 'cron', enabled: true, prompt: null }]));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('unexpected address');
    const dir = tempDir('cairn-local-api-9115-');
    writeFileSync(join(dir, 'url'), `http://127.0.0.1:${addr.port}\n`);
    writeFileSync(join(dir, 'token'), 'tok-9115\n');

    const run = async (args: string[]) => {
      let out = '';
      let err = '';
      const code = await runLocalApiCommand(args, {
        command: 'cairn',
        env: { CAIRN_LOCAL_API_DIR: dir },
        writeOut: (t) => {
          out += t;
        },
        writeErr: (t) => {
          err += t;
        },
      });
      return { code, out, err };
    };

    try {
      const status = await run(['status']);
      expect(status.code).toBe(1);
      expect(status.err).toContain('Local scripts API returned invalid JSON.');
      expect(status.err).not.toContain('Cannot read properties');

      const projects = await run(['projects', '--json']);
      expect(projects.code).toBe(1);
      expect(JSON.parse(projects.out)).toMatchObject({
        ok: false,
        exitCode: 1,
        error: 'Local scripts API returned invalid JSON.',
      });

      const schedules = await run(['schedules']);
      expect(schedules.code).toBe(0);
      expect(schedules.out).toContain('s-1\tenabled\tcron\t');
    } finally {
      server.close();
    }
  });
});
