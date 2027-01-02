import { type ChildProcess, spawn } from 'node:child_process';
import { createInterface, type Interface } from 'node:readline';
import { StringDecoder } from 'node:string_decoder';
import {
  augmentPathEnv,
  resolveAcpSpawnCommand,
  terminateChildProcessTree,
  terminatePosixProcessGroupIfAlive,
} from './platform.js';

export const ACP_RPC_ERROR_CODE = {
  methodNotFound: -32601,
  unanswerable: -32000,
  internalError: -32603,
} as const;

export interface AcpSpawnSpec {
  readonly command: string;
  readonly args?: readonly string[];
  readonly env?: Readonly<Record<string, string | null>>;
  readonly cwd: string;
}

export interface AcpRpcError {
  readonly code: number;
  readonly message: string;
  readonly data?: unknown;
}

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
  readonly spawnError?: string;
}

export interface AcpProcessHandlers {
  readonly onRequest?: (request: AcpIncomingRequest) => Promise<unknown> | unknown;
  readonly onNotification?: (notification: AcpIncomingNotification) => void;
  readonly onUnparseableLine?: (line: string, error: unknown) => void;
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

export function acpChildEnv(
  extra: Readonly<Record<string, string | null>> | undefined,
  baseEnv: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const merged: NodeJS.ProcessEnv = { ...baseEnv };
  augmentPathEnv(merged, platform);
  merged.NO_COLOR = '1';
  merged.FORCE_COLOR = '0';
  if (extra !== undefined) {
    for (const [key, value] of Object.entries(extra)) {
      if (value === null) {
        if (platform === 'win32') {
          const upper = key.toUpperCase();
          for (const existingKey of Object.keys(merged)) {
            if (existingKey.toUpperCase() === upper) delete merged[existingKey];
          }
        } else {
          delete merged[key];
        }
      } else {
        merged[key] = value;
      }
    }
  }
  return merged;
}

export class AcpProcess {
  readonly spec: AcpSpawnSpec;
  readonly pid: number | undefined;

  private readonly child: ChildProcess;
  private readonly handlers: AcpProcessHandlers;
  private readonly pending = new Map<string | number, PendingRequest>();
  private nextRequestId = 0;
  private closed = false;
  private stderrTail = '';
  private readonly stdoutLines: Interface | undefined;
  private lastExitInfo: AcpExitInfo | undefined;
  private exitInfo: AcpExitInfo | undefined;
  private exitResolved = false;
  private resolveExit!: (info: AcpExitInfo) => void;
  private readonly exitPromise: Promise<AcpExitInfo>;
  private disposePromise: Promise<AcpExitInfo> | undefined;

  constructor(spec: AcpSpawnSpec, handlers: AcpProcessHandlers = {}) {
    this.spec = spec;
    this.handlers = handlers;
    const env = acpChildEnv(spec.env);
    const resolved = resolveAcpSpawnCommand(spec.command, spec.args ?? [], { env });
    const spawnCommand = resolved?.command ?? spec.command;
    const spawnArgs = resolved ? [...resolved.args] : spec.args ? [...spec.args] : [];
    const useShell = resolved?.shell ?? false;
    this.child = spawn(spawnCommand, spawnArgs, {
      cwd: spec.cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      ...(useShell ? { shell: true } : {}),
      ...(process.platform !== 'win32' ? { detached: true } : {}),
    });
    this.pid = this.child.pid;

    const stdin = this.child.stdin;
    if (stdin) {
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
      this.stdoutLines = createInterface({ input: this.child.stdout });
      this.stdoutLines.on('line', (line) => this.handleLine(line));
    }

    this.exitPromise = new Promise<AcpExitInfo>((resolve) => {
      this.resolveExit = resolve;
      this.child.once('error', (error: Error) => {
        this.settleExit({ code: null, signal: null, spawnError: error.message });
      });
      this.child.once('exit', (code, signal) => {
        this.lastExitInfo = {
          code: typeof code === 'number' ? code : null,
          signal: signal ?? null,
        };
      });
      this.child.once('close', (code, signal) => {
        this.settleExit({
          code: typeof code === 'number' ? code : null,
          signal: signal ?? null,
        });
      });
    });
    this.exitPromise.then((info) => this.handlers.onClose?.(info));
  }

  private settleExit(info: AcpExitInfo): void {
    if (this.exitResolved) return;
    this.exitResolved = true;
    this.closed = true;
    this.exitInfo = info;
    this.stdoutLines?.close();
    this.rejectAllPending(
      `the ACP agent process closed before answering (code ${info.code ?? 'null'}${
        info.spawnError !== undefined ? `, ${info.spawnError}` : ''
      })`,
    );
    this.resolveExit(info);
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
    const writeSafely = (write: () => void): void => {
      try {
        write();
      } catch (err) {
        const code =
          typeof err === 'object' && err !== null && 'code' in err && typeof err.code === 'string'
            ? err.code
            : undefined;
        if (code !== 'EPIPE' && code !== 'ERR_STREAM_DESTROYED') {
          const msg = err instanceof Error ? err.message : String(err);
          console.warn(
            `[oar-runtime/acp-process] write agent response (${request.method}) failed: ${msg}`,
          );
        }
      }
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

  whenExited(): Promise<AcpExitInfo> {
    return this.exitPromise;
  }

  stderrTailForDiagnostics(): string {
    return this.stderrTail;
  }

  async dispose(graceMs = 3000): Promise<AcpExitInfo> {
    if (this.disposePromise !== undefined) return this.disposePromise;
    this.disposePromise = (async () => {
      if (this.exitResolved) {
        if (process.platform !== 'win32' && this.pid !== undefined && this.pid > 0) {
          await terminatePosixProcessGroupIfAlive(this.pid, graceMs);
        }
        return this.exitInfo ?? { code: null, signal: null };
      }
      await terminateChildProcessTree(this.child, graceMs, {
        isExited: () => this.exitResolved,
        onExited: this.exitPromise,
      });
      if (!this.exitResolved) {
        this.stdoutLines?.close();
        this.child.stdout?.destroy();
        this.child.stderr?.destroy();
        this.child.stdin?.destroy();
        this.settleExit(
          this.lastExitInfo ?? {
            code: typeof this.child.exitCode === 'number' ? this.child.exitCode : null,
            signal: this.child.signalCode ?? null,
          },
        );
      }
      if (process.platform !== 'win32' && this.pid !== undefined && this.pid > 0) {
        await terminatePosixProcessGroupIfAlive(this.pid, graceMs);
      }
      return this.exitInfo ?? { code: null, signal: null };
    })();
    return this.disposePromise;
  }
}
