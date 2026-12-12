import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';

const MAX_STDOUT_BUFFER_BYTES = 1024 * 1024;
const MAX_STDERR_CHARS = 64 * 1024;

export const ACP_PROBE_FORWARDED_ENV = [
  'HTTPS_PROXY',
  'HTTP_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'https_proxy',
  'http_proxy',
  'all_proxy',
  'no_proxy',
  'LANG',
  'TZ',
] as const;

export function acpProbeEnv(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  if (process.env.PATH !== undefined) env.PATH = process.env.PATH;
  for (const name of ACP_PROBE_FORWARDED_ENV) {
    const value = process.env[name];
    if (value !== undefined) env[name] = value;
  }
  return env;
}

export function collectLines(buffer: string): { lines: string[]; rest: string } {
  const lines: string[] = [];
  let rest = buffer;
  let index = rest.indexOf('\n');
  while (index >= 0) {
    lines.push(rest.slice(0, index));
    rest = rest.slice(index + 1);
    index = rest.indexOf('\n');
  }
  return { lines, rest };
}

export interface AcpJsonRpcMessage {
  id?: number;
  result?: unknown;
  error?: { code?: number; message?: string };
}

export function runAcpJsonRpcProbe<R>(options: {
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  initializeParams: unknown;
  timeoutResult: R;
  unavailableResult: R;
  failedResult: R;
  onErrorText: (text: string) => R;
  onMessage: (
    message: AcpJsonRpcMessage,
    controls: {
      write: (id: number, method: string, params: unknown) => void;
      finish: (result: R) => void;
    },
  ) => void;
}): Promise<R> {
  return new Promise((resolve) => {
    const child = spawn(options.command, options.args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let settled = false;
    let output = '';
    let buffer = '';
    const stdoutDecoder = new StringDecoder('utf8');
    const stderrDecoder = new StringDecoder('utf8');
    const finish = (result: R) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        child.kill('SIGKILL');
      } catch {}
      resolve(result);
    };
    const timer = setTimeout(() => finish(options.timeoutResult), options.timeoutMs);
    timer.unref?.();
    const write = (id: number, method: string, params: unknown) => {
      if (settled) return;
      try {
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      } catch {
        finish(options.failedResult);
      }
    };
    const dispatchLine = (line: string) => {
      if (settled || line.trim() === '') return;
      let parsed: AcpJsonRpcMessage;
      try {
        parsed = JSON.parse(line) as AcpJsonRpcMessage;
      } catch {
        return;
      }
      options.onMessage(parsed, { write, finish });
    };
    child.stdin.on('error', () => {
      finish(options.failedResult);
    });
    child.on('error', (error: NodeJS.ErrnoException) => {
      finish(error.code === 'ENOENT' ? options.unavailableResult : options.failedResult);
    });
    child.stdout.on('data', (chunk: Buffer) => {
      if (settled) return;
      const { lines, rest } = collectLines(buffer + stdoutDecoder.write(chunk));
      buffer = rest;
      for (const line of lines) {
        dispatchLine(line);
        if (settled) return;
      }
      if (Buffer.byteLength(buffer, 'utf8') > MAX_STDOUT_BUFFER_BYTES) {
        finish(options.failedResult);
      }
    });
    child.stderr.on('data', (chunk: Buffer) => {
      if (settled) return;
      const text = stderrDecoder.write(chunk);
      if (output.length < MAX_STDERR_CHARS) {
        output = (output + text).slice(0, MAX_STDERR_CHARS);
      }
    });
    child.on('close', (code) => {
      if (settled) return;
      const tailStdout = buffer + stdoutDecoder.end();
      buffer = '';
      for (const line of tailStdout.split('\n')) {
        dispatchLine(line);
        if (settled) return;
      }
      const tailStderr = stderrDecoder.end();
      if (tailStderr !== '' && output.length < MAX_STDERR_CHARS) {
        output = (output + tailStderr).slice(0, MAX_STDERR_CHARS);
      }
      finish(code === 0 ? options.failedResult : options.onErrorText(output));
    });
    write(1, 'initialize', options.initializeParams);
  });
}
