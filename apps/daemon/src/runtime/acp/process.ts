import { type ChildProcess, spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { StringDecoder } from 'node:string_decoder';

/**
 * Zero-dep stdio JSON-RPC 2.0 client for ACP v1 agents (the ETA
 * `packages/eta-runtime-acp` pattern). One `AcpProcess` owns exactly one stdio
 * child: newline-delimited JSON-RPC framing over `child_process`, request
 * correlation, and a SIGTERM -> SIGKILL teardown that leaves no orphan
 * processes behind.
 *
 * Note: `@agentclientprotocol/sdk` is deliberately not imported here — the
 * biome seam gate reserves the ACP SDK for `apps/daemon/src/backend/`, so this
 * thin adapter speaks the ACP v1 wire format directly.
 */

// JSON-RPC 2.0 error codes used by this adapter (ACP-specific codes fall in the
// -32000 server-error range per the ACP spec).
export const ACP_RPC_ERROR_CODE = {
  /** The agent called a client method this adapter does not implement. */
  methodNotFound: -32601,
  /** The request was understood but cannot be served (e.g. `ask_user` needs a human). */
  unanswerable: -32000,
  /** Internal handler failure while answering an agent request. */
  internalError: -32603,
} as const;

export interface AcpSpawnSpec {
  readonly command: string;
  readonly args?: readonly string[];
  /** Extra environment variables layered over the daemon environment. */
  readonly env?: Readonly<Record<string, string>>;
  /** Working directory for the agent subprocess (the task worktree). */
  readonly cwd: string;
}

export interface AcpRpcError {
  readonly code: number;
  readonly message: string;
  readonly data?: unknown;
}

/** Rejected with this class when an agent-side request returns a JSON-RPC error or times out. */
export class AcpRequestRejectError extends Error {
  constructor(readonly rpc: AcpRpcError) {
    super(rpc.message);
    this.name = 'AcpRequestRejectError';
  }
}

export interface AcpIncomingRequest {
  readonly id: string | number;
  readonly method: string;
  readonly params: unknown;
}

export interface AcpIncomingNotification {
  readonly method: string;
  readonly params: unknown;
}

export interface AcpExitInfo {
  readonly code: number | null;
  readonly signal: string | null;
  /** Set when the child never started (e.g. ENOENT on `command`). */
  readonly spawnError?: string;
}

export interface AcpProcessHandlers {
  /** Agent -> client requests (`session/request_permission`, `fs/*`, extensions). */
  readonly onRequest?: (request: AcpIncomingRequest) => Promise<unknown> | unknown;
  /** Agent -> client notifications (`session/update` and friends). */
  readonly onNotification?: (notification: AcpIncomingNotification) => void;
  /** A stdout line was not valid JSON; the adapter records it honestly instead of crashing. */
  readonly onUnparseableLine?: (line: string, error: unknown) => void;
  /** The child process closed (exited or failed to spawn). */
  readonly onClose?: (info: AcpExitInfo) => void;
}

interface PendingRequest {
  resolve: (result: unknown) => void;
  reject: (error: AcpRequestRejectError) => void;
  timer: NodeJS.Timeout | undefined;
}

const STDERR_TAIL_LIMIT = 8 * 1024;

type IncomingMessage = {
  jsonrpc?: unknown;
  id?: unknown;
  method?: unknown;
  params?: unknown;
  result?: unknown;
  error?: unknown;
};

function rpcErrorOf(error: unknown): AcpRpcError {
  if (error instanceof AcpRequestRejectError) return error.rpc;
  return {
    code: ACP_RPC_ERROR_CODE.internalError,
    message: error instanceof Error ? error.message : String(error),
  };
}

function isRpcId(id: unknown): id is string | number {
  return typeof id === 'string' || typeof id === 'number';
}

function isResponse(message: IncomingMessage): boolean {
  return (
    isRpcId(message.id) &&
    (message.result !== undefined || (message.error !== undefined && message.error !== null))
  );
}

function isRequest(message: IncomingMessage): boolean {
  return typeof message.method === 'string' && isRpcId(message.id);
}

/**
 * Merge the daemon environment with the agent config env (config wins), so a
 * scenario flag in `~/.cairn/acp.json` reaches the agent subprocess.
 */
export function acpChildEnv(
  extra: Readonly<Record<string, string>> | undefined,
): NodeJS.ProcessEnv {
  return { ...process.env, NO_COLOR: '1', FORCE_COLOR: '0', ...extra };
}

export class AcpProcess {
  readonly spec: AcpSpawnSpec;
  /** OS process id of the agent subprocess, `undefined` if the spawn failed. */
  readonly pid: number | undefined;

  private readonly child: ChildProcess;
  private readonly handlers: AcpProcessHandlers;
  private readonly pending = new Map<string | number, PendingRequest>();
  private nextRequestId = 0;
  private closed = false;
  private stderrTail = '';
  private exitInfo: AcpExitInfo | undefined;
  private exitResolved = false;
  private readonly exitPromise: Promise<AcpExitInfo>;

  constructor(spec: AcpSpawnSpec, handlers: AcpProcessHandlers = {}) {
    this.spec = spec;
    this.handlers = handlers;
    this.child = spawn(spec.command, spec.args ? [...spec.args] : [], {
      cwd: spec.cwd,
      env: acpChildEnv(spec.env),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.pid = this.child.pid;

    const stdin = this.child.stdin;
    if (stdin) {
      // An agent that dies mid-write would otherwise crash the daemon with an
      // unhandled EPIPE; pending requests are rejected on close instead.
      stdin.on('error', () => {});
    }

    const stderr = this.child.stderr;
    if (stderr) {
      const stderrDecoder = new StringDecoder('utf8');
      stderr.on('data', (chunk: Buffer) => {
        this.stderrTail = (this.stderrTail + stderrDecoder.write(chunk)).slice(-STDERR_TAIL_LIMIT);
      });
      stderr.on('end', () => {
        const tail = stderrDecoder.end();
        if (tail !== '') {
          this.stderrTail = (this.stderrTail + tail).slice(-STDERR_TAIL_LIMIT);
        }
      });
    }

    if (this.child.stdout) {
      const lines = createInterface({ input: this.child.stdout });
      lines.on('line', (line) => this.handleLine(line));
    }

    this.exitPromise = new Promise<AcpExitInfo>((resolve) => {
      this.child.once('error', (error: Error) => {
        this.settleExit({ code: null, signal: null, spawnError: error.message }, resolve);
      });
      this.child.once('close', (code, signal) => {
        this.settleExit(
          { code: typeof code === 'number' ? code : null, signal: signal ?? null },
          resolve,
        );
      });
    });
    this.exitPromise.then((info) => this.handlers.onClose?.(info));
  }

  private settleExit(info: AcpExitInfo, resolve: (info: AcpExitInfo) => void): void {
    if (this.exitResolved) return;
    this.exitResolved = true;
    this.closed = true;
    this.exitInfo = info;
    this.rejectAllPending(
      `the ACP agent process closed before answering (code ${info.code ?? 'null'}${
        info.spawnError !== undefined ? `, ${info.spawnError}` : ''
      })`,
    );
    resolve(info);
  }

  private rejectAllPending(reason: string): void {
    for (const pending of this.pending.values()) {
      if (pending.timer !== undefined) clearTimeout(pending.timer);
      pending.reject(
        new AcpRequestRejectError({ code: ACP_RPC_ERROR_CODE.internalError, message: reason }),
      );
    }
    this.pending.clear();
  }

  private handleLine(line: string): void {
    if (line.trim() === '') return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch (error) {
      this.handlers.onUnparseableLine?.(line, error);
      return;
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      this.handlers.onUnparseableLine?.(line, new TypeError('JSON-RPC message must be an object'));
      return;
    }
    const message = parsed as IncomingMessage;
    if (isResponse(message)) {
      this.settlePending(message);
      return;
    }
    if (typeof message.method !== 'string') return;
    if (isRequest(message)) {
      void this.answerAgentRequest({
        id: message.id as string | number,
        method: message.method,
        params: message.params,
      });
      return;
    }
    this.handlers.onNotification?.({ method: message.method, params: message.params });
  }

  private settlePending(message: IncomingMessage): void {
    const key = message.id as string | number;
    const pending = this.pending.get(key);
    if (pending === undefined) return;
    this.pending.delete(key);
    if (pending.timer !== undefined) clearTimeout(pending.timer);
    if (message.error !== undefined && message.error !== null) {
      const error =
        typeof message.error === 'object'
          ? (message.error as { code?: unknown; message?: unknown; data?: unknown })
          : { message: String(message.error) };
      pending.reject(
        new AcpRequestRejectError({
          code: typeof error.code === 'number' ? error.code : ACP_RPC_ERROR_CODE.internalError,
          message:
            typeof error.message === 'string' ? error.message : 'the ACP agent returned an error',
          ...(error.data !== undefined ? { data: error.data } : {}),
        }),
      );
      return;
    }
    pending.resolve(message.result);
  }

  private async answerAgentRequest(request: AcpIncomingRequest): Promise<void> {
    // The child may die between receiving the request and writing the answer;
    // a failed response write must not surface as an unhandled rejection.
    const writeSafely = (write: () => void): void => {
      try {
        write();
      } catch {}
    };
    const handler = this.handlers.onRequest;
    if (handler === undefined) {
      writeSafely(() =>
        this.respondError(request.id, {
          code: ACP_RPC_ERROR_CODE.methodNotFound,
          message: `method not found: ${request.method}`,
        }),
      );
      return;
    }
    try {
      const result = await handler(request);
      writeSafely(() => this.respond(request.id, result));
    } catch (error) {
      writeSafely(() => this.respondError(request.id, rpcErrorOf(error)));
    }
  }

  private write(message: object): void {
    if (this.closed || this.child.stdin === null || this.child.stdin.destroyed) {
      throw new AcpRequestRejectError({
        code: ACP_RPC_ERROR_CODE.internalError,
        message: 'the ACP agent stdin is closed; the agent process is no longer running',
      });
    }
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  /** Send an agent-side request and await its response; no timeout by default. */
  sendRequest(method: string, params: unknown, timeoutMs?: number): Promise<unknown> {
    const id = ++this.nextRequestId;
    let pendingRef: PendingRequest | undefined;
    const promise = new Promise<unknown>((resolve, reject) => {
      const pending: PendingRequest = { resolve, reject, timer: undefined };
      pendingRef = pending;
      if (timeoutMs !== undefined) {
        pending.timer = setTimeout(() => {
          this.pending.delete(id);
          reject(
            new AcpRequestRejectError({
              code: ACP_RPC_ERROR_CODE.internalError,
              message: `the ACP agent did not answer ${method} within ${timeoutMs}ms`,
            }),
          );
        }, timeoutMs);
        pending.timer.unref?.();
      }
      this.pending.set(id, pending);
    });
    try {
      this.write({ jsonrpc: '2.0', id, method, params });
    } catch (error) {
      this.pending.delete(id);
      if (pendingRef?.timer !== undefined) clearTimeout(pendingRef.timer);
      pendingRef?.reject(
        error instanceof AcpRequestRejectError
          ? error
          : new AcpRequestRejectError(rpcErrorOf(error)),
      );
    }
    return promise;
  }

  async sendNotification(method: string, params: unknown): Promise<void> {
    this.write({ jsonrpc: '2.0', method, params });
  }

  respond(id: string | number, result: unknown): void {
    this.write({ jsonrpc: '2.0', id, result });
  }

  respondError(id: string | number, rpc: AcpRpcError): void {
    const payload: { jsonrpc: string; id: string | number; error: AcpRpcError } = {
      jsonrpc: '2.0',
      id,
      error: { code: rpc.code, message: rpc.message },
    };
    if (rpc.data !== undefined) payload.error = { ...payload.error, data: rpc.data };
    this.write(payload);
  }

  /** Resolves once the child exited (or failed to spawn); safe to await repeatedly. */
  whenExited(): Promise<AcpExitInfo> {
    return this.exitPromise;
  }

  /** Last 8KB of the agent's stderr, for failure diagnostics on the host stream. */
  stderrTailForDiagnostics(): string {
    return this.stderrTail;
  }

  /**
   * Clean teardown: drain stdin, SIGTERM, then SIGKILL after the grace period,
   * and await the exit so no orphan process survives the session.
   */
  async dispose(graceMs = 3000): Promise<AcpExitInfo> {
    if (!this.exitResolved) {
      this.child.stdin?.end();
      this.child.kill('SIGTERM');
      const escalate = setTimeout(() => {
        if (!this.exitResolved) this.child.kill('SIGKILL');
      }, graceMs);
      escalate.unref?.();
      try {
        await this.exitPromise;
      } finally {
        clearTimeout(escalate);
      }
    }
    return this.exitInfo ?? { code: null, signal: null };
  }
}
