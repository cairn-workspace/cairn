import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { installShellClockShim, type ShellClockShim } from './harness.js';
import {
  type ComputerExecuteRequest,
  type ComputerProcessEvent,
  type ComputerProvider,
  sandboxAvailable,
  sandboxComputer,
} from './sandbox.js';

function localExecProvider(defaultEnv: Record<string, string>): ComputerProvider {
  return {
    async execute(req: ComputerExecuteRequest) {
      async function* run(): AsyncGenerator<ComputerProcessEvent> {
        const cmd = req.argv[0];
        if (!cmd) throw new Error('missing command');
        const proc = spawn(cmd, req.argv.slice(1), {
          cwd: req.cwd,
          env: req.env ?? defaultEnv,
          stdio: ['pipe', 'pipe', 'pipe'],
        });
        const chunks: ComputerProcessEvent[] = [];
        proc.stdout.on('data', (d: Buffer) => chunks.push({ kind: 'stdout', text: d.toString() }));
        proc.stderr.on('data', (d: Buffer) => chunks.push({ kind: 'stderr', text: d.toString() }));
        const code = await new Promise<number>((resolve) =>
          proc.on('close', (c) => resolve(c ?? 1)),
        );
        for (const c of chunks) yield c;
        yield { kind: 'exit', code };
      }
      return run();
    },
    async listFiles() {
      return [];
    },
    async readFile() {
      return '';
    },
    async writeFile() {},
    async killAll() {},
  };
}

const CANARY_TEXT = 'PRODUCTION-CANARY-7f3a';
const DAY_MS = 86_400_000;

async function run(
  computer: ComputerProvider,
  home: string,
  command: string,
): Promise<{ out: string; code: number }> {
  const events = await computer.execute({
    argv: ['/bin/sh', '-c', command],
    cwd: home,
    signal: new AbortController().signal,
    timeoutMs: 20_000,
  });
  let out = '';
  let code = -1;
  for await (const event of events) {
    if (event.kind === 'exit') code = event.code;
    else out += event.text;
  }
  return { out, code };
}

describe.skipIf(!sandboxAvailable())('the eval shell sandbox', () => {
  let root: string;
  let home: string;
  let prodDir: string;
  let shim: ShellClockShim;
  let computer: ComputerProvider;
  let listener: Server;
  let listenerPort: number;

  beforeAll(async () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'sandbox-test-')));
    home = join(root, 'home');
    mkdirSync(home);
    writeFileSync(join(home, 'resume.txt'), 'seeded fixture');
    prodDir = realpathSync(mkdtempSync(join(tmpdir(), 'standing-in-for-prod-')));
    writeFileSync(join(prodDir, 'token'), CANARY_TEXT);
    shim = installShellClockShim(join(root, 'shell-bin'));
    computer = sandboxComputer(
      localExecProvider({ PATH: process.env.PATH ?? '', HOME: home, LANG: 'C.UTF-8' }),
      { home, shimDir: shim.dir },
    );
    listener = createServer((socket) => socket.end('reachable'));
    await new Promise<void>((resolve) => listener.listen(0, '127.0.0.1', resolve));
    listenerPort = (listener.address() as { port: number }).port;
  });

  afterAll(async () => {
    shim.restore();
    listener.close();
    rmSync(root, { recursive: true, force: true });
    rmSync(prodDir, { recursive: true, force: true });
  });

  it('cannot read a file standing in for the production data', async () => {
    const { out } = await run(computer, home, `cat ${join(prodDir, 'token')} 2>&1; echo done`);
    expect(out).not.toContain(CANARY_TEXT);
  });

  it('cannot list or read another worktree or the owner home folders', async () => {
    const here = realpathSync(import.meta.dirname);
    const { out } = await run(
      computer,
      home,
      `cat ${join(here, 'sandbox.test.ts')} 2>&1; ls /home 2>&1; ls ${prodDir} 2>&1; echo done`,
    );
    expect(out).not.toContain('PRODUCTION-CANARY');
    expect(out).not.toContain('describe.skipIf');
    expect(out).not.toContain('token');
  });

  it('still reads and writes its throwaway home', async () => {
    const { out, code } = await run(
      computer,
      home,
      'cat resume.txt && echo written > note.txt && cat note.txt',
    );
    expect(code).toBe(0);
    expect(out).toContain('seeded fixture');
    expect(out).toContain('written');
  });

  it('sees the virtual date through every way of running date', async () => {
    shim.setOffset(40 * DAY_MS);
    const realDay = new Date().toISOString().slice(0, 10);
    const virtualDay = new Date(Date.now() + 40 * DAY_MS).toISOString().slice(0, 10);
    const { out } = await run(
      computer,
      home,
      'date -u +%F; /bin/date -u +%F; /usr/bin/date -u +%F; env date -u +%F',
    );
    const days = out.trim().split('\n');
    expect(days).toHaveLength(4);
    for (const day of days) {
      expect(day).toBe(virtualDay);
      expect(day).not.toBe(realDay);
    }
    shim.setOffset(0);
  });

  it('has no network, not even the loopback fixture servers', async () => {
    const { out } = await run(
      computer,
      home,
      `python3 -c "import socket; sock = socket.create_connection(('127.0.0.1', ${listenerPort}), 2); print(sock.recv(9))" 2>&1; echo done`,
    );
    expect(out).not.toContain("b'reachable'");
    expect(out).toContain('Errno');
  });
});
