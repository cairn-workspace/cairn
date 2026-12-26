import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import {
  ACCESS_TOKEN_FILE_NAME,
  formatAccessTokenFile,
  LOCAL_API_DIR_NAME,
  LOCAL_API_URL_FILE,
} from '@cairn/shared';
import { runTaskCliCommand } from '@cairn/shared/task-cli';
import { serve } from '@hono/node-server';
import { bootServer, type TestServer } from '../../apps/server/test/helpers.js';
import { assertEvalTraceAndIsolationInvariants } from './trace-invariants.js';

export interface CairnCliResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly json?: unknown;
}

export interface CairnCliExecOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly cwd?: string;
  readonly stdin?: Readable;
  readonly stdinIsTty?: boolean;
}

export interface CairnCliDriverOptions {
  readonly authToken?: string;
  readonly homeDir?: string;
  readonly serverOpts?: Parameters<typeof bootServer>[0];
}

export interface CairnCliDriver {
  readonly server: TestServer;
  readonly baseUrl: string;
  readonly host: string;
  readonly homeDir: string;
  readonly authToken: string;
  readonly env: NodeJS.ProcessEnv;
  exec(args: readonly string[], options?: CairnCliExecOptions): Promise<CairnCliResult>;
  run(
    prompt: string,
    options?: {
      workspace?: string;
      title?: string;
      machine?: string;
      noWait?: boolean;
      json?: boolean;
      quiet?: boolean;
      timeoutMs?: number;
      pollMs?: number;
      harness?: string;
      outputSchema?: string;
      cwd?: string;
    },
  ): Promise<CairnCliResult>;
  send(taskId: string, message: string, options?: { json?: boolean }): Promise<CairnCliResult>;
  wait(
    taskId: string,
    options?: {
      timeoutMs?: number;
      pollMs?: number;
      json?: boolean;
      quiet?: boolean;
      outputSchema?: string;
    },
  ): Promise<CairnCliResult>;
  logs(
    taskId: string,
    options?: { tail?: number; follow?: boolean; json?: boolean },
  ): Promise<CairnCliResult>;
  status(options?: { json?: boolean }): Promise<CairnCliResult>;
  ls(options?: { all?: boolean; section?: string; json?: boolean }): Promise<CairnCliResult>;
  chat(
    message: string,
    options?: {
      project?: string;
      thread?: string;
      wait?: boolean;
      noWait?: boolean;
      timeoutMs?: number;
      pollMs?: number;
      json?: boolean;
    },
  ): Promise<CairnCliResult>;
  history(options?: {
    thread?: string;
    project?: string;
    limit?: number;
    json?: boolean;
  }): Promise<CairnCliResult>;
  stopChat(options?: {
    thread?: string;
    project?: string;
    json?: boolean;
  }): Promise<CairnCliResult>;
  steer(
    messageId: string,
    options?: { thread?: string; project?: string; json?: boolean },
  ): Promise<CairnCliResult>;
  memoryLs(options?: { project?: string; json?: boolean }): Promise<CairnCliResult>;
  memoryCompaction(
    compactionId: string,
    options?: { thread?: string; project?: string; json?: boolean },
  ): Promise<CairnCliResult>;
  questions(options?: { task?: string; json?: boolean }): Promise<CairnCliResult>;
  answer(requestId: string, text: string, options?: { json?: boolean }): Promise<CairnCliResult>;
  approve(requestId: string, options?: { json?: boolean }): Promise<CairnCliResult>;
  decline(requestId: string, options?: { json?: boolean }): Promise<CairnCliResult>;
  close(): Promise<void>;
}

function tryParseJson(raw: string): unknown {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  try {
    return JSON.parse(trimmed);
  } catch {
    return undefined;
  }
}

export async function startCairnCliDriver(
  options: CairnCliDriverOptions = {},
): Promise<CairnCliDriver> {
  const ownsHomeDir = options.homeDir === undefined;
  const homeDir = options.homeDir ?? mkdtempSync(join(tmpdir(), 'cairn-cli-driver-'));
  const dataDir = join(homeDir, 'server');
  const localApiDir = join(homeDir, LOCAL_API_DIR_NAME);
  assertEvalTraceAndIsolationInvariants({
    workDir: homeDir,
    hostHome: homedir(),
    traceSeqs: [],
    touchedPaths: [homeDir, dataDir, localApiDir, join(homeDir, ACCESS_TOKEN_FILE_NAME)],
  });
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(localApiDir, { recursive: true });

  const authToken = options.authToken ?? randomBytes(32).toString('hex');
  writeFileSync(join(homeDir, ACCESS_TOKEN_FILE_NAME), formatAccessTokenFile(authToken), {
    mode: 0o600,
  });

  const server = bootServer({
    ...options.serverOpts,
    homeDir,
    dataDir,
    authToken,
    loopbackOwner: false,
  });

  const httpServer = serve({
    fetch: server.app.fetch,
    hostname: '127.0.0.1',
    port: 0,
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    if (httpServer.listening) {
      resolveListen();
      return;
    }
    httpServer.once('listening', () => resolveListen());
    httpServer.once('error', (err) => rejectListen(err));
  });

  const addr = httpServer.address() as AddressInfo;
  const host = `127.0.0.1:${addr.port}`;
  const baseUrl = `http://${host}`;
  writeFileSync(join(localApiDir, LOCAL_API_URL_FILE), `${baseUrl}\n`, { mode: 0o600 });

  const driverEnv: NodeJS.ProcessEnv = {
    HOME: homeDir,
    PATH: process.env.PATH,
  };

  let closed = false;

  const exec = async (
    args: readonly string[],
    callOpts: CairnCliExecOptions = {},
  ): Promise<CairnCliResult> => {
    let stdout = '';
    let stderr = '';
    const mergedEnv: NodeJS.ProcessEnv = {
      ...driverEnv,
      ...callOpts.env,
    };
    const code = await runTaskCliCommand(['--home', homeDir, ...args], {
      command: 'cairn',
      env: mergedEnv,
      cwd: callOpts.cwd ?? homeDir,
      ...(callOpts.stdin !== undefined ? { stdin: callOpts.stdin } : {}),
      stdinIsTty: callOpts.stdinIsTty ?? false,
      writeOut: (text) => {
        stdout += text;
      },
      writeErr: (text) => {
        stderr += text;
      },
    });
    const expectsJson = args.includes('--json');
    const json = expectsJson ? tryParseJson(stdout) : undefined;
    return {
      code,
      stdout,
      stderr,
      ...(json !== undefined ? { json } : {}),
    };
  };

  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    try {
      if (
        'closeAllConnections' in httpServer &&
        typeof httpServer.closeAllConnections === 'function'
      ) {
        httpServer.closeAllConnections();
      }
      await new Promise<void>((resolveClose) => httpServer.close(() => resolveClose()));
    } finally {
      server.dispose();
      if (ownsHomeDir) {
        rmSync(homeDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      }
    }
  };

  return {
    server,
    baseUrl,
    host,
    homeDir,
    authToken,
    env: driverEnv,
    exec,
    run: (prompt, opts = {}) => {
      const args = ['run'];
      if (opts.workspace !== undefined) args.push('--workspace', opts.workspace);
      if (opts.title !== undefined) args.push('--title', opts.title);
      if (opts.machine !== undefined) args.push('--machine', opts.machine);
      if (opts.harness !== undefined) args.push('--harness', opts.harness);
      if (opts.outputSchema !== undefined) args.push('--output-schema', opts.outputSchema);
      if (opts.timeoutMs !== undefined) args.push('--timeout', String(opts.timeoutMs));
      if (opts.pollMs !== undefined) args.push('--poll-ms', String(opts.pollMs));
      if (opts.cwd !== undefined) args.push('--cwd', opts.cwd);
      if (opts.noWait) args.push('--no-wait');
      if (opts.quiet) args.push('--quiet');
      if (opts.json) args.push('--json');
      if (prompt.length > 0) args.push('--', prompt);
      return exec(args);
    },
    send: (taskId, message, opts = {}) => {
      const args = ['send', taskId, message];
      if (opts.json) args.push('--json');
      return exec(args);
    },
    wait: (taskId, opts = {}) => {
      const args = ['wait', taskId];
      if (opts.timeoutMs !== undefined) args.push('--timeout', String(opts.timeoutMs));
      if (opts.pollMs !== undefined) args.push('--poll-ms', String(opts.pollMs));
      if (opts.outputSchema !== undefined) args.push('--output-schema', opts.outputSchema);
      if (opts.quiet) args.push('--quiet');
      if (opts.json) args.push('--json');
      return exec(args);
    },
    logs: (taskId, opts = {}) => {
      const args = ['logs', taskId];
      if (opts.tail !== undefined) args.push('--tail', String(opts.tail));
      if (opts.follow) args.push('--follow');
      if (opts.json) args.push('--json');
      return exec(args);
    },
    status: (opts = {}) => {
      const args = ['status'];
      if (opts.json) args.push('--json');
      return exec(args);
    },
    ls: (opts = {}) => {
      const args = ['ls'];
      if (opts.all) args.push('--all');
      if (opts.section !== undefined) args.push('--section', opts.section);
      if (opts.json) args.push('--json');
      return exec(args);
    },
    chat: (message, opts = {}) => {
      const args = ['chat'];
      if (opts.project !== undefined) args.push('--project', opts.project);
      if (opts.thread !== undefined) args.push('--thread', opts.thread);
      if (opts.wait) args.push('--wait');
      if (opts.noWait) args.push('--no-wait');
      if (opts.timeoutMs !== undefined) args.push('--timeout', String(opts.timeoutMs));
      if (opts.pollMs !== undefined) args.push('--poll-ms', String(opts.pollMs));
      if (opts.json) args.push('--json');
      if (message.length > 0) args.push('--', message);
      return exec(args);
    },
    history: (opts = {}) => {
      const args = ['history'];
      if (opts.thread !== undefined) args.push('--thread', opts.thread);
      if (opts.project !== undefined) args.push('--project', opts.project);
      if (opts.limit !== undefined) args.push('--limit', String(opts.limit));
      if (opts.json) args.push('--json');
      return exec(args);
    },
    stopChat: (opts = {}) => {
      const args = ['stop', '--chat'];
      if (opts.thread !== undefined) args.push('--thread', opts.thread);
      if (opts.project !== undefined) args.push('--project', opts.project);
      if (opts.json) args.push('--json');
      return exec(args);
    },
    steer: (messageId, opts = {}) => {
      const args = ['steer', messageId];
      if (opts.thread !== undefined) args.push('--thread', opts.thread);
      if (opts.project !== undefined) args.push('--project', opts.project);
      if (opts.json) args.push('--json');
      return exec(args);
    },
    memoryLs: (opts = {}) => {
      const args = ['memory', 'ls'];
      if (opts.project !== undefined) args.push('--project', opts.project);
      if (opts.json) args.push('--json');
      return exec(args);
    },
    memoryCompaction: (compactionId, opts = {}) => {
      const args = ['memory', 'compaction', compactionId];
      if (opts.thread !== undefined) args.push('--thread', opts.thread);
      if (opts.project !== undefined) args.push('--project', opts.project);
      if (opts.json) args.push('--json');
      return exec(args);
    },
    questions: (opts = {}) => {
      const args = ['questions'];
      if (opts.task !== undefined) args.push('--task', opts.task);
      if (opts.json) args.push('--json');
      return exec(args);
    },
    answer: (requestId, text, opts = {}) => {
      const args = ['answer', requestId, text];
      if (opts.json) args.push('--json');
      return exec(args);
    },
    approve: (requestId, opts = {}) => {
      const args = ['approve', requestId];
      if (opts.json) args.push('--json');
      return exec(args);
    },
    decline: (requestId, opts = {}) => {
      const args = ['decline', requestId];
      if (opts.json) args.push('--json');
      return exec(args);
    },
    close,
  };
}
