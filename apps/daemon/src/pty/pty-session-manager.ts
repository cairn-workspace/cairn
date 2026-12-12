import { type ChildProcess, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { Writable } from 'node:stream';
import { ProcessTree } from '../process-tree.js';

export const PTY_TREE_ENV = 'CAIRN_PTY_TREE';
export const DEFAULT_PTY_WARM_IDLE_MS = 180_000;
export const MIN_PTY_WARM_IDLE_MS = 100;
export const MAX_PTY_WARM_IDLE_MS = 300_000;
export const MAX_PTY_REPLAY_BYTES = 64 * 1024;
export const DEFAULT_PTY_COLS = 120;
export const DEFAULT_PTY_ROWS = 32;

// Paseo terminal.ts / getpaseo/paseo#8111 input hygiene: strip @xterm/xterm
// emulator-generated terminal inquiry responses (XTVERSION, DA1, DA2, DSR)
// so reattaching xterm never echoes control replies into the shell prompt.
// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional ANSI terminal escape filter
const XTERM_AUTO_REPLIES = /\x1bP>\|[\s\S]*?\x1b\\|\x1b\[[?>][0-9;]*c|\x1b\[[0-9]+;[0-9]+R/g;

export function sanitizePtyInput(chunk: Buffer | string): Buffer {
  const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
  if (!text.includes('\x1b')) {
    return typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
  }
  const cleaned = text.replace(XTERM_AUTO_REPLIES, '');
  return Buffer.from(cleaned, 'utf8');
}

const PYTHON_PTY_HELPER = `
import errno, fcntl, json, os, pty, select, signal, struct, sys, termios

cols = int(sys.argv[1]) if len(sys.argv) > 1 else 120
rows = int(sys.argv[2]) if len(sys.argv) > 2 else 32
cwd = sys.argv[3] if len(sys.argv) > 3 else os.getcwd()
shell = sys.argv[4] if len(sys.argv) > 4 else (os.environ.get("SHELL") or ("/bin/zsh" if sys.platform == "darwin" else "/bin/bash"))
extra_args = json.loads(sys.argv[5]) if len(sys.argv) > 5 and sys.argv[5] else None

master_fd, slave_fd = pty.openpty()

def set_winsize(fd, r, c):
    try:
        fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", max(1, r), max(1, c), 0, 0))
    except OSError:
        pass

set_winsize(master_fd, rows, cols)

pid = os.fork()
if pid == 0:
    os.close(master_fd)
    try:
        os.close(3)
    except OSError:
        pass
    os.setsid()
    try:
        fcntl.ioctl(slave_fd, termios.TIOCSCTTY, 0)
    except OSError:
        pass
    os.dup2(slave_fd, 0)
    os.dup2(slave_fd, 1)
    os.dup2(slave_fd, 2)
    if slave_fd > 2:
        os.close(slave_fd)
    try:
        os.chdir(cwd)
    except OSError:
        pass
    os.environ["TERM"] = os.environ.get("TERM") or "xterm-256color"
    os.environ["COLORTERM"] = "truecolor"
    os.environ.setdefault("LANG", "en_US.UTF-8")
    base = os.path.basename(shell)
    args = [shell] + list(extra_args) if extra_args is not None else ([shell, "-i"] if base in ("bash", "zsh", "sh", "fish") else [shell])
    os.execvp(shell, args)
    os._exit(127)

os.close(slave_fd)
sys.stderr.write(json.dumps({"shellPid": pid}) + "\\n")
sys.stderr.flush()

ctrl_fd = 3
try:
    os.set_blocking(ctrl_fd, False)
    has_ctrl = True
except OSError:
    has_ctrl = False

os.set_blocking(0, False)
os.set_blocking(master_fd, False)
ctrl_buf = b""
stdin_open = True

while True:
    rfds = [master_fd]
    if stdin_open:
        rfds.append(0)
    if has_ctrl:
        rfds.append(ctrl_fd)
    try:
        ready, _, _ = select.select(rfds, [], [], 0.2)
    except InterruptedError:
        continue
    except OSError:
        break

    if master_fd in ready:
        try:
            data = os.read(master_fd, 16384)
            if not data:
                break
            view = memoryview(data)
            written = 0
            while written < len(data):
                written += os.write(1, view[written:])
        except OSError as e:
            if e.errno in (errno.EIO, errno.EBADF):
                break
            if e.errno not in (errno.EAGAIN, errno.EWOULDBLOCK):
                break

    if 0 in ready:
        try:
            chunk = os.read(0, 16384)
            if not chunk:
                stdin_open = False
            else:
                view = memoryview(chunk)
                written = 0
                while written < len(chunk):
                    try:
                        written += os.write(master_fd, view[written:])
                    except OSError as e:
                        if e.errno in (errno.EAGAIN, errno.EWOULDBLOCK):
                            select.select([], [master_fd], [], 0.05)
                            continue
                        raise
        except OSError:
            stdin_open = False

    if has_ctrl and ctrl_fd in ready:
        try:
            cchunk = os.read(ctrl_fd, 4096)
            if not cchunk:
                has_ctrl = False
            else:
                ctrl_buf += cchunk
                while b"\\n" in ctrl_buf:
                    line, ctrl_buf = ctrl_buf.split(b"\\n", 1)
                    try:
                        msg = json.loads(line.decode("utf-8", "ignore"))
                        c = int(msg.get("cols", cols))
                        r = int(msg.get("rows", rows))
                        set_winsize(master_fd, r, c)
                        try:
                            pgrp = os.tcgetpgrp(master_fd)
                            if pgrp > 1:
                                os.killpg(pgrp, signal.SIGWINCH)
                        except OSError:
                            try:
                                os.kill(pid, signal.SIGWINCH)
                            except OSError:
                                pass
                    except Exception:
                        pass
        except OSError:
            has_ctrl = False

    try:
        wpid, status = os.waitpid(pid, os.WNOHANG)
        if wpid == pid:
            while True:
                try:
                    rem = os.read(master_fd, 16384)
                    if not rem:
                        break
                    os.write(1, rem)
                except OSError:
                    break
            code = os.WEXITSTATUS(status) if os.WIFEXITED(status) else (128 + os.WTERMSIG(status))
            os._exit(code)
    except ChildProcessError:
        break

try:
    os.close(master_fd)
except OSError:
    pass
try:
    _, status = os.waitpid(pid, 0)
    code = os.WEXITSTATUS(status) if os.WIFEXITED(status) else 0
    os._exit(code)
except Exception:
    os._exit(0)
`;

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

interface ManagedPtySession {
  readonly sessionKey: string;
  readonly ptyId: string;
  readonly bridgePid: number;
  shellPid: number;
  readonly child: ChildProcess;
  readonly ctrlStream: Writable | null;
  readonly processTree: ProcessTree;
  readonly replayChunks: Buffer[];
  replayBytes: number;
  warmIdleMs: number;
  warmIdleTimer: ReturnType<typeof setTimeout> | null;
  attachedSocket: PtyWebSocketLike | null;
  closing: Promise<void> | null;
  exited: boolean;
  readyPromise: Promise<void>;
}

export interface PtySessionManagerOptions {
  readonly defaultWorkspacesDir: string;
  readonly defaultWarmIdleMs?: number | undefined;
  readonly pythonBin?: string | undefined;
  readonly shellBin?: string | undefined;
  readonly shellArgs?: readonly string[] | undefined;
  readonly log?: ((line: string) => void) | undefined;
}

function clampWarmIdleMs(value: number | undefined, fallback: number): number {
  const raw = value ?? fallback;
  return Math.min(Math.max(Math.trunc(raw), MIN_PTY_WARM_IDLE_MS), MAX_PTY_WARM_IDLE_MS);
}

export class PtySessionManager {
  private readonly sessions = new Map<string, ManagedPtySession>();
  private readonly defaultWarmIdleMs: number;
  private disposed = false;

  constructor(private readonly options: PtySessionManagerOptions) {
    this.defaultWarmIdleMs = clampWarmIdleMs(options.defaultWarmIdleMs, DEFAULT_PTY_WARM_IDLE_MS);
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
      const candidate = resolve(requested.trim());
      if (existsSync(candidate)) return candidate;
    }
    const safeKey = sessionKey.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 96) || 'default';
    const fallback = resolve(join(this.options.defaultWorkspacesDir, `shell-${safeKey}`));
    mkdirSync(fallback, { recursive: true });
    return fallback;
  }

  private appendReplay(session: ManagedPtySession, chunk: Buffer): void {
    if (chunk.length === 0) return;
    const slice =
      chunk.length > MAX_PTY_REPLAY_BYTES
        ? chunk.subarray(chunk.length - MAX_PTY_REPLAY_BYTES)
        : Buffer.from(chunk);
    session.replayChunks.push(slice);
    session.replayBytes += slice.length;
    while (session.replayBytes > MAX_PTY_REPLAY_BYTES && session.replayChunks.length > 0) {
      const head = session.replayChunks[0];
      if (!head) break;
      const excess = session.replayBytes - MAX_PTY_REPLAY_BYTES;
      if (head.length <= excess) {
        session.replayChunks.shift();
        session.replayBytes -= head.length;
      } else {
        session.replayChunks[0] = head.subarray(excess);
        session.replayBytes -= excess;
      }
    }
  }

  private spawnSession(input: PtyAttachInput): ManagedPtySession {
    const ptyId = `pty-${randomBytes(12).toString('hex')}`;
    const cols = Math.max(10, Math.min(500, Math.trunc(input.cols ?? DEFAULT_PTY_COLS)));
    const rows = Math.max(4, Math.min(300, Math.trunc(input.rows ?? DEFAULT_PTY_ROWS)));
    const cwd = this.resolveCwd(input.cwd, input.sessionKey);
    const python = this.options.pythonBin ?? 'python3';
    const shell =
      this.options.shellBin ??
      process.env.SHELL ??
      (process.platform === 'darwin' ? '/bin/zsh' : '/bin/bash');

    const shellArgsJson =
      this.options.shellArgs !== undefined ? JSON.stringify(this.options.shellArgs) : '';

    const child = spawn(
      python,
      ['-u', '-c', PYTHON_PTY_HELPER, String(cols), String(rows), cwd, shell, shellArgsJson],
      {
        cwd,
        detached: true,
        stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
        env: {
          ...process.env,
          [PTY_TREE_ENV]: ptyId,
          TERM: 'xterm-256color',
          COLORTERM: 'truecolor',
        },
      },
    );

    const bridgePid = child.pid ?? -1;
    if (bridgePid <= 0) {
      throw new Error('Failed to spawn PTY bridge process');
    }

    const processTree = new ProcessTree(bridgePid, { env: PTY_TREE_ENV, value: ptyId }, 400);
    const ctrlStream = (child.stdio[3] as Writable | undefined) ?? null;

    let resolveReady!: () => void;
    const readyPromise = new Promise<void>((resolve) => {
      resolveReady = resolve;
    });

    const session: ManagedPtySession = {
      sessionKey: input.sessionKey,
      ptyId,
      bridgePid,
      shellPid: bridgePid,
      child,
      ctrlStream,
      processTree,
      replayChunks: [],
      replayBytes: 0,
      warmIdleMs: clampWarmIdleMs(input.warmIdleMs, this.defaultWarmIdleMs),
      warmIdleTimer: null,
      attachedSocket: null,
      closing: null,
      exited: false,
      readyPromise,
    };

    let stderrBuf = '';
    let announced = false;
    const readyFallback = setTimeout(() => {
      if (!announced) {
        announced = true;
        resolveReady();
      }
    }, 300);
    readyFallback.unref?.();

    child.stderr?.on('data', (chunk: Buffer) => {
      if (announced) return;
      stderrBuf += chunk.toString('utf8');
      const nl = stderrBuf.indexOf('\n');
      if (nl >= 0) {
        const firstLine = stderrBuf.slice(0, nl).trim();
        try {
          const parsed = JSON.parse(firstLine) as { shellPid?: unknown };
          if (typeof parsed.shellPid === 'number' && parsed.shellPid > 0) {
            session.shellPid = parsed.shellPid;
          }
        } catch {}
        announced = true;
        clearTimeout(readyFallback);
        void session.processTree.snapshot();
        resolveReady();
      }
    });

    child.stdout?.on('data', (chunk: Buffer) => {
      this.appendReplay(session, chunk);
      const ws = session.attachedSocket;
      if (ws && ws.readyState === 1) {
        try {
          ws.send(chunk);
        } catch {}
      }
    });

    child.once('exit', (code) => {
      session.exited = true;
      clearTimeout(readyFallback);
      if (!announced) {
        announced = true;
        resolveReady();
      }
      if (session.warmIdleTimer !== null) {
        clearTimeout(session.warmIdleTimer);
        session.warmIdleTimer = null;
      }
      const ws = session.attachedSocket;
      session.attachedSocket = null;
      if (ws && ws.readyState === 1) {
        try {
          ws.send(JSON.stringify({ type: 'exit', code: code ?? 0 }));
          ws.close(1000, 'shell_exited');
        } catch {}
      }
      void this.closeSession(session.sessionKey, 'process_exit');
    });

    child.once('error', (err) => {
      this.options.log?.(`PTY session ${session.sessionKey} spawn error: ${err.message}`);
      session.exited = true;
      if (!announced) {
        announced = true;
        resolveReady();
      }
      void this.closeSession(session.sessionKey, 'spawn_error');
    });

    this.sessions.set(input.sessionKey, session);
    return session;
  }

  async attach(
    input: PtyAttachInput,
    socket: PtyWebSocketLike,
  ): Promise<{
    readonly reattached: boolean;
    readonly shellPid: number;
    handleMessage: (data: Buffer | string, isBinary: boolean) => void;
    handleDetach: () => void;
  }> {
    if (this.disposed) throw new Error('PTY session manager is disposed');

    let session = this.sessions.get(input.sessionKey);
    let reattached = false;
    if (session && (session.exited || session.closing !== null)) {
      await session.closing?.catch(() => {});
      session = undefined;
    }

    if (session) {
      reattached = true;
      if (session.warmIdleTimer !== null) {
        clearTimeout(session.warmIdleTimer);
        session.warmIdleTimer = null;
      }
      if (input.warmIdleMs !== undefined) {
        session.warmIdleMs = clampWarmIdleMs(input.warmIdleMs, this.defaultWarmIdleMs);
      }
      const prev = session.attachedSocket;
      if (prev && prev !== socket) {
        session.attachedSocket = null;
        try {
          prev.close(4001, 'replaced_by_new_attachment');
        } catch {}
      }
      if (input.cols !== undefined && input.rows !== undefined) {
        this.resizeSession(session, input.cols, input.rows);
      }
    } else {
      session = this.spawnSession(input);
    }

    await session.readyPromise;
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
      if (reattached && liveSession.replayBytes > 0) {
        const replay = Buffer.concat(liveSession.replayChunks, liveSession.replayBytes);
        socket.send(replay);
      }
    }

    let explicitCloseRequested = false;

    const writeInput = (raw: Buffer | string) => {
      if (liveSession.exited || liveSession.closing !== null) return;
      const sanitized = sanitizePtyInput(raw);
      if (sanitized.length === 0) return;
      try {
        liveSession.child.stdin?.write(sanitized);
      } catch {}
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
        } catch {
          // Non-JSON text starting with '{' is forwarded as literal shell input
        }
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
      if (liveSession.warmIdleTimer !== null) {
        clearTimeout(liveSession.warmIdleTimer);
      }
      liveSession.warmIdleTimer = setTimeout(() => {
        liveSession.warmIdleTimer = null;
        void this.closeSession(liveSession.sessionKey, 'warm_idle_expired');
      }, liveSession.warmIdleMs);
      liveSession.warmIdleTimer.unref?.();
    };

    return {
      reattached,
      shellPid: liveSession.shellPid,
      handleMessage,
      handleDetach,
    };
  }

  private resizeSession(session: ManagedPtySession, cols: number, rows: number): void {
    if (!session.ctrlStream || session.exited) return;
    const c = Math.max(10, Math.min(500, Math.trunc(cols)));
    const r = Math.max(4, Math.min(300, Math.trunc(rows)));
    try {
      session.ctrlStream.write(`${JSON.stringify({ cols: c, rows: r })}\n`);
    } catch {}
  }

  async closeSession(sessionKey: string, _reason = 'closed'): Promise<boolean> {
    const session = this.sessions.get(sessionKey);
    if (!session) return false;
    if (session.closing !== null) {
      await session.closing;
      return true;
    }
    if (session.warmIdleTimer !== null) {
      clearTimeout(session.warmIdleTimer);
      session.warmIdleTimer = null;
    }
    const ws = session.attachedSocket;
    session.attachedSocket = null;
    if (ws && ws.readyState === 1) {
      try {
        ws.close(1000, 'pty_closed');
      } catch {}
    }
    session.closing = (async () => {
      try {
        session.child.stdin?.end();
        session.ctrlStream?.end();
      } catch {}
      await session.processTree.kill().catch(() => {});
      this.sessions.delete(sessionKey);
    })();
    await session.closing;
    return true;
  }

  async disposeAll(): Promise<void> {
    this.disposed = true;
    const keys = [...this.sessions.keys()];
    await Promise.all(keys.map((key) => this.closeSession(key, 'runner_dispose')));
  }
}
