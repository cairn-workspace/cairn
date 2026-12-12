import { readdir, readFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { Duplex } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import type { ComputerScreenRequest } from '@cairn/shared';
import {
  agentBrowserScopeOfScreen,
  agentBrowserSessionName,
} from '@cairn/shared/agent-browser-session';
import { WebSocket } from 'undici';

export interface ComputerScreenConnection {
  stream: Duplex;
  close(): void | Promise<void>;
}

const VIEW_LINES: ReadonlySet<string> = new Set(['ack', 'config']);
const CONTROL_LINES: ReadonlySet<string> = new Set([
  ...VIEW_LINES,
  'input_mouse',
  'input_keyboard',
  'input_touch',
]);
const RELAYED_TYPES: ReadonlySet<string> = new Set(['frame', 'status', 'url', 'tabs']);
const MAX_LINE_BYTES = 64 * 1024;
export const AGENT_BROWSER_CLOSED_LINE = '{"type":"cairn","state":"closed"}\n';

export function agentBrowserSocketDir(
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): string {
  const explicit = env.AGENT_BROWSER_SOCKET_DIR;
  if (explicit !== undefined && explicit !== '') return explicit;
  const runtime = env.XDG_RUNTIME_DIR;
  if (runtime !== undefined && runtime !== '') return join(runtime, 'agent-browser');
  return home !== '' ? join(home, '.agent-browser') : join(tmpdir(), 'agent-browser');
}

async function streamPort(socketDir: string, session: string): Promise<number | null> {
  const text = await readFile(join(socketDir, `${session}.stream`), 'utf8').catch(() => null);
  const port = text === null ? Number.NaN : Number(text.trim());
  return Number.isInteger(port) && port > 0 && port < 65_536 ? port : null;
}

async function daemonAlive(socketDir: string, session: string): Promise<boolean> {
  const text = await readFile(join(socketDir, `${session}.pid`), 'utf8').catch(() => null);
  const pid = text === null ? Number.NaN : Number(text.trim());
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

const CAIRN_SESSION = /^(cairn-[0-9a-f]{10})\.stream$/;

/**
 * The Cairn agent-browser sessions open on this computer: each live daemon keeps `<session>.pid` and its stream port
 * in `<session>.stream`, and removes both when it closes (on its one-hour idle timeout too), leaving only `.target`.
 * The runner reports these so the server shows a browser only while it is open.
 */
export async function openAgentBrowserSessions(
  socketDir: string = agentBrowserSocketDir(),
): Promise<string[]> {
  const names = await readdir(socketDir).catch(() => [] as string[]);
  const open: string[] = [];
  for (const name of names) {
    const session = CAIRN_SESSION.exec(name)?.[1];
    if (session === undefined) continue;
    if ((await streamPort(socketDir, session)) !== null && (await daemonAlive(socketDir, session)))
      open.push(session);
  }
  return open.sort();
}

function relayedLine(raw: string): string | null {
  try {
    const parsed = JSON.parse(raw) as { type?: unknown };
    return typeof parsed.type === 'string' && RELAYED_TYPES.has(parsed.type) ? raw : null;
  } catch {
    return null;
  }
}

function closedConnection(): ComputerScreenConnection {
  const stream = new Duplex({
    read() {},
    write(_chunk, _encoding, callback) {
      callback();
    },
  });
  stream.push(AGENT_BROWSER_CLOSED_LINE);
  stream.push(null);
  return { stream, close: () => void stream.destroy() };
}

export interface AgentBrowserSocket {
  addEventListener(
    type: 'open' | 'error' | 'close' | 'message',
    listener: (event: { data?: unknown }) => void,
    options?: { once?: boolean },
  ): void;
  send(data: string): void;
  close(): void;
}

export interface AgentBrowserScreenOptions {
  socketDir?: string;
  open?: (url: string) => AgentBrowserSocket;
}

export async function connectAgentBrowserScreen(
  request: Pick<ComputerScreenRequest, 'scopeKey' | 'kind'> & { signal: AbortSignal },
  options: AgentBrowserScreenOptions = {},
): Promise<ComputerScreenConnection> {
  const socketDir = options.socketDir ?? agentBrowserSocketDir();
  const open = options.open ?? ((url: string) => new WebSocket(url));
  if (request.kind === 'terminal') throw new Error('the agent browser has no terminal');
  if (request.signal.aborted) return closedConnection();
  const session = agentBrowserSessionName(agentBrowserScopeOfScreen(request.scopeKey));
  const port = await streamPort(socketDir, session);
  if (port === null || request.signal.aborted) return closedConnection();
  const allowed = request.kind === 'view' ? VIEW_LINES : CONTROL_LINES;
  const socket = open(`ws://127.0.0.1:${port}/?pacing=ack&maxFps=10`);
  let settleOpen!: (value: boolean) => void;
  const onAbortBeforeOpen = () => settleOpen(false);
  const opened = new Promise<boolean>((resolve) => {
    settleOpen = resolve;
    socket.addEventListener('open', () => resolve(true), { once: true });
    socket.addEventListener('error', () => resolve(false), { once: true });
    request.signal.addEventListener('abort', onAbortBeforeOpen, { once: true });
  });
  const didOpen = await opened;
  request.signal.removeEventListener('abort', onAbortBeforeOpen);
  if (!didOpen || request.signal.aborted) {
    socket.close();
    return closedConnection();
  }
  const decoder = new StringDecoder('utf8');
  let pending = '';
  let closed = false;
  const forwardLine = (line: string): boolean => {
    if (Buffer.byteLength(line, 'utf8') > MAX_LINE_BYTES) return false;
    try {
      const parsed = JSON.parse(line) as { type?: unknown };
      if (typeof parsed.type === 'string' && allowed.has(parsed.type) && !closed) {
        socket.send(line);
      }
    } catch {}
    return true;
  };
  const stream = new Duplex({
    read() {},
    write(chunk, _encoding, callback) {
      pending += Buffer.isBuffer(chunk) ? decoder.write(chunk) : String(chunk);
      let newline = pending.indexOf('\n');
      while (newline >= 0) {
        const line = pending.slice(0, newline);
        pending = pending.slice(newline + 1);
        if (!forwardLine(line)) {
          callback(new Error('agent browser input line too long'));
          return;
        }
        newline = pending.indexOf('\n');
      }
      if (Buffer.byteLength(pending, 'utf8') > MAX_LINE_BYTES) {
        callback(new Error('agent browser input line too long'));
        return;
      }
      callback();
    },
    final(callback) {
      pending += decoder.end();
      if (pending.length > 0 && !forwardLine(pending)) {
        callback(new Error('agent browser input line too long'));
        return;
      }
      pending = '';
      callback();
    },
  });
  const finishClosed = () => {
    if (closed) return;
    closed = true;
    request.signal.removeEventListener('abort', onAbortAfterOpen);
    if (!stream.destroyed) {
      stream.push(AGENT_BROWSER_CLOSED_LINE);
      stream.push(null);
    }
  };
  const onAbortAfterOpen = () => {
    if (closed) return;
    closed = true;
    try {
      socket.close();
    } catch {}
    stream.destroy();
  };
  request.signal.addEventListener('abort', onAbortAfterOpen, { once: true });
  socket.addEventListener('message', (event) => {
    if (closed || typeof event.data !== 'string') return;
    const line = relayedLine(event.data);
    if (line !== null && !stream.destroyed) stream.push(`${line}\n`);
  });
  socket.addEventListener('error', finishClosed, { once: true });
  socket.addEventListener('close', finishClosed, { once: true });
  return {
    stream,
    close: () => {
      closed = true;
      request.signal.removeEventListener('abort', onAbortAfterOpen);
      try {
        socket.close();
      } catch {}
      stream.destroy();
    },
  };
}
