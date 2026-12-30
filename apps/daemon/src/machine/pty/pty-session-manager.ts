import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import xtermHeadless from '@xterm/headless';
import type { IDisposable, IPty } from 'node-pty';
import { ProcessTree } from '../process-tree.js';

const { Terminal: HeadlessTerminal } = xtermHeadless;
type HeadlessTerminalInstance = InstanceType<typeof HeadlessTerminal>;

export const PTY_TREE_ENV = 'CAIRN_PTY_TREE';
export const DEFAULT_PTY_WARM_IDLE_MS = 180_000;
export const MIN_PTY_WARM_IDLE_MS = 100;
export const MAX_PTY_WARM_IDLE_MS = 300_000;
export const MAX_PTY_REPLAY_BYTES = 64 * 1024;
export const DEFAULT_PTY_COLS = 120;
export const DEFAULT_PTY_ROWS = 32;

// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional ANSI terminal escape filter
const XTERM_AUTO_REPLIES = /\x1bP>\|[\s\S]*?\x1b\\|\x1b\[[?>][0-9;]*c|\x1b\[\??[0-9]+;[0-9]+R/g;
const ESC = String.fromCharCode(27);
const PTY_QUERY_PATTERN = new RegExp(`${ESC}\\[(?:0?c|>0?c|\\??6n|>0?q)`, 'g');
const PTY_QUERY_CARRY_PATTERN = new RegExp(`${ESC}(?:\\[(?:0|>0?|\\??6?)?)?$`);
const PENDING_QUERY_TTL_MS = 15_000;
const MAX_PENDING_QUERIES_PER_KIND = 8;

type TerminalQueryKind = 'da1' | 'da2' | 'dsr' | 'xtversion';

export interface PendingTerminalQueries {
  da1: number;
  da2: number;
  dsr: number;
  xtversion: number;
  carry: string;
  updatedAt: number;
}

export function createPendingTerminalQueries(): PendingTerminalQueries {
  return { da1: 0, da2: 0, dsr: 0, xtversion: 0, carry: '', updatedAt: 0 };
}

export function clearPendingTerminalQueries(pending: PendingTerminalQueries): void {
  pending.da1 = 0;
  pending.da2 = 0;
  pending.dsr = 0;
  pending.xtversion = 0;
  pending.carry = '';
  pending.updatedAt = 0;
}

function expirePendingQueries(pending: PendingTerminalQueries, now: number): void {
  if (pending.updatedAt > 0 && now - pending.updatedAt > PENDING_QUERY_TTL_MS) {
    pending.da1 = 0;
    pending.da2 = 0;
    pending.dsr = 0;
    pending.xtversion = 0;
    pending.updatedAt = 0;
  }
}

export function recordPtyOutputQueries(
  pending: PendingTerminalQueries,
  chunk: Buffer | string,
  now = Date.now(),
): void {
  const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
  if (text.length === 0) return;
  expirePendingQueries(pending, now);
  const combined = pending.carry + text;
  if (!combined.includes(ESC)) {
    pending.carry = '';
    return;
  }
  PTY_QUERY_PATTERN.lastIndex = 0;
  let matched = false;
  for (let m = PTY_QUERY_PATTERN.exec(combined); m !== null; m = PTY_QUERY_PATTERN.exec(combined)) {
    const seq = m[0];
    let kind: TerminalQueryKind;
    if (seq.endsWith('n')) kind = 'dsr';
    else if (seq.endsWith('q')) kind = 'xtversion';
    else if (seq.includes('>')) kind = 'da2';
    else kind = 'da1';
    if (pending[kind] < MAX_PENDING_QUERIES_PER_KIND) {
      pending[kind] += 1;
    }
    matched = true;
  }
  if (matched) pending.updatedAt = now;
  const carryMatch = PTY_QUERY_CARRY_PATTERN.exec(combined);
  pending.carry = carryMatch ? carryMatch[0] : '';
}

function replyKindOf(reply: string): TerminalQueryKind {
  if (reply.startsWith(`${ESC}P>|`)) return 'xtversion';
  if (reply.endsWith('R')) return 'dsr';
  if (reply.startsWith(`${ESC}[>`)) return 'da2';
  return 'da1';
}

export function sanitizePtyInput(
  chunk: Buffer | string,
  pending?: PendingTerminalQueries,
  now = Date.now(),
): Buffer {
  const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
  if (!text.includes(ESC)) {
    return typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
  }
  if (pending !== undefined) expirePendingQueries(pending, now);
  const filtered = text.replace(XTERM_AUTO_REPLIES, (match) => {
    if (pending === undefined) return '';
    const kind = replyKindOf(match);
    if (pending[kind] > 0) {
      pending[kind] -= 1;
      return match;
    }
    return '';
  });
  return Buffer.from(filtered, 'utf8');
}

type NodePtyModule = typeof import('node-pty');
let cachedNodePty: NodePtyModule | null = null;

async function loadNodePty(): Promise<NodePtyModule> {
  if (cachedNodePty !== null) return cachedNodePty;
  const mod = (await import('node-pty')) as NodePtyModule & { default?: NodePtyModule };
  cachedNodePty = typeof mod.spawn === 'function' ? mod : (mod.default ?? mod);
  return cachedNodePty;
}

function serializeHeadlessReplay(terminal: HeadlessTerminalInstance): Buffer {
  const buf = terminal.buffer.active;
  const lastRow = Math.min(buf.length - 1, buf.baseY + buf.cursorY);
  const parts: string[] = [];
  for (let i = 0; i <= lastRow; i += 1) {
    const line = buf.getLine(i);
    if (!line) continue;
    const text = line.translateToString(true);
    if (i > 0 && line.isWrapped && parts.length > 0) parts[parts.length - 1] += text;
    else parts.push(text);
  }
  while (parts.length > 0 && parts[parts.length - 1] === '') parts.pop();
  if (parts.length === 0) return Buffer.alloc(0);
  const encoded = Buffer.from(`${parts.join('\r\n')}\r\n`, 'utf8');
  return encoded.length > MAX_PTY_REPLAY_BYTES
    ? encoded.subarray(encoded.length - MAX_PTY_REPLAY_BYTES)
    : encoded;
}

const clampInt = (value: number, min: number, max: number): number =>
  Math.min(Math.max(Math.trunc(value), min), max);

const safely = (fn: () => void): void => {
  try {
    fn();
  } catch (err) {
    console.warn('[pty-session-manager] callback failed', {
      err: err instanceof Error ? err.message : String(err),
    });
  }
};

function buildPtyEnv(ptyId: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined) env[k] = v;
  }
  env[PTY_TREE_ENV] = ptyId;
  env.TERM = env.TERM || 'xterm-256color';
  env.COLORTERM = 'truecolor';
  env.LANG = env.LANG || 'en_US.UTF-8';
  return env;
}

function clearIdleTimer(session: ManagedPtySession): void {
  if (session.warmIdleTimer !== null) {
    clearTimeout(session.warmIdleTimer);
    session.warmIdleTimer = null;
  }
}

export interface PtyWebSocketLike {
  readonly readyState: number;
  send(data: string | Buffer | Uint8Array): void;
  close(code?: number, reason?: string): void;
}

export interface PtyAttachInput {
  readonly sessionKey: string;
  readonly cwd?: string | undefined;
  readonly cols?: number | undefined;
  readonly rows?: number | undefined;
  readonly warmIdleMs?: number | undefined;
}

export interface PtySessionManagerOptions {
  readonly defaultWorkspacesDir: string;
  readonly defaultWarmIdleMs?: number | undefined;
  readonly pythonBin?: string | undefined;
  readonly shellBin?: string | undefined;
  readonly shellArgs?: readonly string[] | undefined;
  readonly log?: ((line: string) => void) | undefined;
}

interface ManagedPtySession {
  readonly sessionKey: string;
  readonly ptyId: string;
  readonly shellPid: number;
  readonly pty: IPty;
  readonly headless: HeadlessTerminalInstance;
  readonly disposables: IDisposable[];
  readonly processTree: ProcessTree;
  warmIdleMs: number;
  warmIdleTimer: ReturnType<typeof setTimeout> | null;
  attachedSocket: PtyWebSocketLike | null;
  pendingQueries: PendingTerminalQueries;
  closing: Promise<void> | null;
  exited: boolean;
}

export class PtySessionManager {
  private readonly sessions = new Map<string, ManagedPtySession>();
  private readonly pendingAttaches = new Map<string, Promise<void>>();
  private readonly defaultWarmIdleMs: number;
  private disposed = false;

  constructor(private readonly options: PtySessionManagerOptions) {
    this.defaultWarmIdleMs = clampInt(
      options.defaultWarmIdleMs ?? DEFAULT_PTY_WARM_IDLE_MS,
      MIN_PTY_WARM_IDLE_MS,
      MAX_PTY_WARM_IDLE_MS,
    );
  }

  get activeCount(): number {
    return this.sessions.size;
  }

  hasSession(sessionKey: string): boolean {
    const s = this.sessions.get(sessionKey);
    return s !== undefined && !s.exited && s.closing === null;
  }

  shellPidOf(sessionKey: string): number | null {
    return this.sessions.get(sessionKey)?.shellPid ?? null;
  }

  private resolveCwd(requested: string | undefined, sessionKey: string): string {
    if (requested !== undefined && requested.trim() !== '') {
      const candidate = requested.trim() === '~' ? homedir() : resolve(requested.trim());
      if (existsSync(candidate)) return candidate;
    }
    const safeKey = sessionKey.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 96) || 'default';
    const fallback = resolve(join(this.options.defaultWorkspacesDir, `shell-${safeKey}`));
    mkdirSync(fallback, { recursive: true });
    return fallback;
  }

  private async spawnSession(input: PtyAttachInput): Promise<ManagedPtySession> {
    const nodePty = await loadNodePty();
    if (this.disposed) throw new Error('PTY session manager is disposed');
    const ptyId = `pty-${randomBytes(12).toString('hex')}`;
    const cols = clampInt(input.cols ?? DEFAULT_PTY_COLS, 10, 500);
    const rows = clampInt(input.rows ?? DEFAULT_PTY_ROWS, 4, 300);
    const cwd = this.resolveCwd(input.cwd, input.sessionKey);
    const shell =
      this.options.shellBin ??
      process.env.SHELL ??
      (process.platform === 'darwin' ? '/bin/zsh' : '/bin/bash');
    const shellArgs =
      this.options.shellArgs !== undefined
        ? [...this.options.shellArgs]
        : ['bash', 'zsh', 'sh', 'fish'].includes(basename(shell))
          ? ['-i']
          : [];

    const pty = nodePty.spawn(shell, shellArgs, {
      name: 'xterm-256color',
      cols,
      rows,
      cwd,
      env: buildPtyEnv(ptyId),
    });
    if (!Number.isFinite(pty.pid) || pty.pid <= 0) {
      throw new Error('Failed to spawn node-pty shell process');
    }

    const headless = new HeadlessTerminal({
      cols,
      rows,
      scrollback: 1000,
      allowProposedApi: true,
    });
    const processTree = new ProcessTree(pty.pid, { env: PTY_TREE_ENV, value: ptyId }, 400);
    void processTree.snapshot();

    const session: ManagedPtySession = {
      sessionKey: input.sessionKey,
      ptyId,
      shellPid: pty.pid,
      pty,
      headless,
      disposables: [],
      processTree,
      warmIdleMs: clampInt(
        input.warmIdleMs ?? this.defaultWarmIdleMs,
        MIN_PTY_WARM_IDLE_MS,
        MAX_PTY_WARM_IDLE_MS,
      ),
      warmIdleTimer: null,
      attachedSocket: null,
      pendingQueries: createPendingTerminalQueries(),
      closing: null,
      exited: false,
    };

    session.disposables.push(
      pty.onData((data) => {
        if (!session.exited && session.closing === null) {
          recordPtyOutputQueries(session.pendingQueries, data);
          session.headless.write(data);
        }
        const ws = session.attachedSocket;
        if (ws?.readyState === 1) safely(() => ws.send(Buffer.from(data, 'utf8')));
      }),
      pty.onExit(({ exitCode }) => {
        session.exited = true;
        clearIdleTimer(session);
        const ws = session.attachedSocket;
        session.attachedSocket = null;
        if (ws?.readyState === 1) {
          safely(() => {
            ws.send(JSON.stringify({ type: 'exit', code: exitCode ?? 0 }));
            ws.close(1000, 'shell_exited');
          });
        }
        if (this.sessions.get(session.sessionKey) === session) {
          void this.closeSession(session.sessionKey, 'process_exit');
        }
      }),
    );

    this.sessions.set(input.sessionKey, session);
    return session;
  }

  attach(input: PtyAttachInput, socket: PtyWebSocketLike) {
    if (this.disposed) return Promise.reject(new Error('PTY session manager is disposed'));
    const previous = this.pendingAttaches.get(input.sessionKey) ?? Promise.resolve();
    const current = previous.then(() => this.attachSerialized(input, socket));
    const settled = current.then(
      () => {},
      () => {},
    );
    this.pendingAttaches.set(input.sessionKey, settled);
    void settled.finally(() => {
      if (this.pendingAttaches.get(input.sessionKey) === settled) {
        this.pendingAttaches.delete(input.sessionKey);
      }
    });
    return current;
  }

  private async attachSerialized(input: PtyAttachInput, socket: PtyWebSocketLike) {
    if (this.disposed) throw new Error('PTY session manager is disposed');

    let session = this.sessions.get(input.sessionKey);
    let reattached = false;
    if (session && (session.exited || session.closing !== null)) {
      await session.closing?.catch(() => {});
      if (this.disposed) throw new Error('PTY session manager is disposed');
      session = this.sessions.get(input.sessionKey);
      if (session && (session.exited || session.closing !== null)) {
        session = undefined;
      }
    }

    if (session) {
      reattached = true;
      clearIdleTimer(session);
      if (input.warmIdleMs !== undefined) {
        session.warmIdleMs = clampInt(input.warmIdleMs, MIN_PTY_WARM_IDLE_MS, MAX_PTY_WARM_IDLE_MS);
      }
      if (session.attachedSocket && session.attachedSocket !== socket) {
        const prev = session.attachedSocket;
        session.attachedSocket = null;
        safely(() => prev.close(4001, 'replaced_by_new_attachment'));
      }
      if (input.cols !== undefined && input.rows !== undefined) {
        this.resizeSession(session, input.cols, input.rows);
      }
    } else {
      session = await this.spawnSession(input);
    }

    const liveSession = session;
    liveSession.attachedSocket = socket;

    if (socket.readyState === 1) {
      socket.send(
        JSON.stringify({
          type: 'ready',
          sessionKey: liveSession.sessionKey,
          shellPid: liveSession.shellPid,
          reattached,
          warmIdleMs: liveSession.warmIdleMs,
        }),
      );
      if (reattached) {
        clearPendingTerminalQueries(liveSession.pendingQueries);
        await new Promise<void>((done) => liveSession.headless.write('', done));
        const replay = serializeHeadlessReplay(liveSession.headless);
        if (replay.length > 0 && socket.readyState === 1) socket.send(replay);
      }
    }

    let explicitCloseRequested = false;
    const writeInput = (raw: Buffer | string) => {
      if (liveSession.exited || liveSession.closing !== null) return;
      const sanitized = sanitizePtyInput(raw, liveSession.pendingQueries);
      if (sanitized.length > 0) safely(() => liveSession.pty.write(sanitized.toString('utf8')));
    };

    const handleMessage = (data: Buffer | string, isBinary: boolean) => {
      if (liveSession.exited || liveSession.closing !== null) return;
      if (isBinary) {
        writeInput(typeof data === 'string' ? Buffer.from(data, 'utf8') : data);
        return;
      }
      const text = typeof data === 'string' ? data : data.toString('utf8');
      if (text.startsWith('{') && text.endsWith('}')) {
        try {
          const parsed = JSON.parse(text) as Record<string, unknown>;
          if (parsed.type === 'resize') {
            const cols = Number(parsed.cols);
            const rows = Number(parsed.rows);
            if (Number.isFinite(cols) && Number.isFinite(rows)) {
              this.resizeSession(liveSession, cols, rows);
            }
            return;
          }
          if (parsed.type === 'close') {
            explicitCloseRequested = true;
            void this.closeSession(liveSession.sessionKey, 'explicit_close');
            return;
          }
          if (parsed.type === 'input' && typeof parsed.data === 'string') {
            writeInput(parsed.data);
            return;
          }
          if (parsed.type === 'ping') {
            if (socket.readyState === 1) socket.send(JSON.stringify({ type: 'pong' }));
            return;
          }
        } catch {}
      }
      writeInput(text);
    };

    const handleDetach = () => {
      if (liveSession.attachedSocket !== socket) return;
      liveSession.attachedSocket = null;
      if (
        explicitCloseRequested ||
        liveSession.exited ||
        liveSession.closing !== null ||
        this.disposed
      ) {
        void this.closeSession(liveSession.sessionKey, 'detach_while_closing');
        return;
      }
      clearIdleTimer(liveSession);
      liveSession.warmIdleTimer = setTimeout(() => {
        liveSession.warmIdleTimer = null;
        void this.closeSession(liveSession.sessionKey, 'warm_idle_expired');
      }, liveSession.warmIdleMs);
      liveSession.warmIdleTimer.unref?.();
    };

    return { reattached, shellPid: liveSession.shellPid, handleMessage, handleDetach };
  }

  private resizeSession(session: ManagedPtySession, cols: number, rows: number): void {
    if (session.exited || session.closing !== null) return;
    const c = clampInt(cols, 10, 500);
    const r = clampInt(rows, 4, 300);
    safely(() => {
      session.pty.resize(c, r);
      session.headless.resize(c, r);
    });
  }

  async closeSession(sessionKey: string, _reason = 'closed'): Promise<boolean> {
    const session = this.sessions.get(sessionKey);
    if (!session) return false;
    if (session.closing !== null) {
      await session.closing;
      return true;
    }
    clearIdleTimer(session);
    const ws = session.attachedSocket;
    session.attachedSocket = null;
    if (ws?.readyState === 1) safely(() => ws.close(1000, 'pty_closed'));
    session.closing = (async () => {
      for (const d of session.disposables) safely(() => d.dispose());
      safely(() => session.pty.kill());
      await session.processTree.kill().catch(() => {});
      safely(() => session.headless.dispose());
      if (this.sessions.get(sessionKey) === session) this.sessions.delete(sessionKey);
    })();
    await session.closing;
    return true;
  }

  async detachAll(): Promise<void> {
    this.disposed = true;
    await Promise.all([...this.pendingAttaches.values()]);
    for (const session of this.sessions.values()) {
      clearIdleTimer(session);
      const ws = session.attachedSocket;
      session.attachedSocket = null;
      if (ws?.readyState === 1) safely(() => ws.close(1000, 'runner_swapping'));
      for (const d of session.disposables) safely(() => d.dispose());
      safely(() => session.headless.dispose());
    }
    this.sessions.clear();
  }

  async disposeAll(): Promise<void> {
    this.disposed = true;
    await Promise.all([...this.pendingAttaches.values()]);
    while (this.sessions.size > 0) {
      await Promise.all(
        [...this.sessions.keys()].map((key) => this.closeSession(key, 'runner_dispose')),
      );
    }
  }
}
