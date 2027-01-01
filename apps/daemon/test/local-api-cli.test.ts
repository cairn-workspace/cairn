import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { ENV_VARS } from '@cairn/shared';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { makeTestTempDir, releaseTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';
import { buildProgram } from '../src/cli.js';

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  process.exitCode = undefined;
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) releaseTestTempDir(dir);
  }
});

describe('cairn local-api CLI command', () => {
  test('registers local-api subcommand and sends requests using state files', async () => {
    const dir = makeTestTempDir('daemon-local-api-');
    tempDirs.push(dir);
    const token = 'daemon-cli-secret-token';

    let seenAuth: string | undefined;
    const server = createServer((req, res) => {
      seenAuth = req.headers.authorization;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ ok: true, teamId: 'team-cli', port: 4242 }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          server.closeAllConnections?.();
          server.close(() => resolve());
        }),
    );
    const port = (server.address() as AddressInfo).port;
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'url'), `http://127.0.0.1:${port}`);
    writeFileSync(join(dir, 'token'), token);

    const prevDir = process.env[ENV_VARS.localApiDir];
    process.env[ENV_VARS.localApiDir] = dir;
    cleanups.push(() => {
      if (prevDir === undefined) delete process.env[ENV_VARS.localApiDir];
      else process.env[ENV_VARS.localApiDir] = prevDir;
    });

    let stdout = '';
    vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array) => {
      stdout += String(chunk);
      return true;
    }) as typeof process.stdout.write);

    const program = buildProgram();
    expect(program.commands.some((cmd) => cmd.name() === 'local-api')).toBe(true);

    await program.parseAsync(['node', 'cairn', 'local-api', 'status', '--json']);
    expect(seenAuth).toBe(`Bearer ${token}`);
    expect(stdout).not.toContain(token);
    expect(JSON.parse(stdout)).toMatchObject({ ok: true, teamId: 'team-cli' });
    expect(process.exitCode ?? 0).toBe(0);
  });

  test('preserves -- separator in local-api so leading-dash positional text is forwarded verbatim', async () => {
    const dir = makeTestTempDir('daemon-local-api-dash-');
    tempDirs.push(dir);
    const token = 'daemon-cli-dash-token';

    const receivedBodies: Array<{ path: string; body: unknown }> = [];
    const server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const raw = Buffer.concat(chunks).toString('utf8');
      receivedBodies.push({ path: req.url ?? '', body: raw ? JSON.parse(raw) : null });
      res.setHeader('content-type', 'application/json');
      res.end(
        JSON.stringify({ ok: true, threadId: 't-dash', messageId: 'm-dash', replayed: false }),
      );
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          server.closeAllConnections?.();
          server.close(() => resolve());
        }),
    );
    const port = (server.address() as AddressInfo).port;
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'url'), `http://127.0.0.1:${port}`);
    writeFileSync(join(dir, 'token'), token);

    const prevDir = process.env[ENV_VARS.localApiDir];
    process.env[ENV_VARS.localApiDir] = dir;
    cleanups.push(() => {
      if (prevDir === undefined) delete process.env[ENV_VARS.localApiDir];
      else process.env[ENV_VARS.localApiDir] = prevDir;
    });

    let stdout = '';
    vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array) => {
      stdout += String(chunk);
      return true;
    }) as typeof process.stdout.write);

    const program = buildProgram();
    await program.parseAsync(['node', 'cairn', 'local-api', 'send', '--', '-leading-dash']);
    expect(process.exitCode ?? 0).toBe(0);
    expect(receivedBodies[0]).toEqual({
      path: '/v1/coordinator/messages',
      body: { text: '-leading-dash' },
    });
    expect(stdout).toContain('Queued message m-dash');
  });

  test('rejects invalid discover --timeout and empty session-search query', async () => {
    const makeQuietProgram = () => {
      const program = buildProgram()
        .exitOverride()
        .configureOutput({
          writeOut: () => {},
          writeErr: () => {},
        });
      for (const sub of program.commands) {
        sub.exitOverride().configureOutput({ writeOut: () => {}, writeErr: () => {} });
      }
      return program;
    };

    for (const badTimeout of ['abc', '0', '-1', '1500ms']) {
      const program = makeQuietProgram();
      await expect(
        program.parseAsync(['node', 'cairn', 'discover', '--timeout', badTimeout]),
      ).rejects.toThrow(/--timeout must be a positive integer/);
    }

    for (const emptyQuery of ['', '   ']) {
      const program = makeQuietProgram();
      await expect(
        program.parseAsync(['node', 'cairn', 'session-search', emptyQuery]),
      ).rejects.toThrow(/query must not be empty/);
    }
  });
});
