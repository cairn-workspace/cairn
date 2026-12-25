import { spawn } from 'node:child_process';

const SECURITY_COMMAND_TIMEOUT_MS = 3_000;
const MAX_SECURITY_OUTPUT_BYTES = 1024 * 1024;
const KEYCHAIN_ITEM_NOT_FOUND_PATTERN = /could not be found in the keychain|errSecItemNotFound/i;

export class SecurityCommandError extends Error {
  readonly exitCode: number | null;
  readonly stderr: string;
  readonly timedOut: boolean;

  constructor(
    message: string,
    details: {
      readonly exitCode: number | null;
      readonly stderr: string;
      readonly timedOut: boolean;
    },
  ) {
    super(message);
    this.name = 'SecurityCommandError';
    this.exitCode = details.exitCode;
    this.stderr = details.stderr;
    this.timedOut = details.timedOut;
  }
}

export function isKeychainItemNotFoundError(error: unknown): boolean {
  if (error instanceof SecurityCommandError) {
    if (error.timedOut) return false;
    if (error.exitCode === 44) return true;
    return KEYCHAIN_ITEM_NOT_FOUND_PATTERN.test(`${error.stderr}\n${error.message}`);
  }
  if (typeof error === 'object' && error !== null) {
    if ('timedOut' in error && error.timedOut === true) return false;
    if ('exitCode' in error && error.exitCode === 44) return true;
    if ('status' in error && error.status === 44) return true;
    if ('code' in error && error.code === 44) return true;
    const message = 'message' in error && typeof error.message === 'string' ? error.message : '';
    const stderr = 'stderr' in error && typeof error.stderr === 'string' ? error.stderr : '';
    return KEYCHAIN_ITEM_NOT_FOUND_PATTERN.test(`${stderr}\n${message}`);
  }
  if (typeof error === 'string') {
    return KEYCHAIN_ITEM_NOT_FOUND_PATTERN.test(error);
  }
  return false;
}

export function runSecurityProcess(
  binary: string,
  args: readonly string[],
  stdin?: string,
  timeoutMs = SECURITY_COMMAND_TIMEOUT_MS,
): Promise<string> {
  const hasInput = stdin !== undefined;
  return new Promise<string>((resolvePromise, rejectPromise) => {
    let settled = false;
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    const child = spawn(binary, [...args], {
      stdio: [hasInput ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    });
    const finishResolve = (output: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise(output);
    };
    const finishReject = (err: SecurityCommandError) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rejectPromise(err);
    };
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch (err) {
        console.warn('[mac-vnc-credentials] failed to kill timed-out security command', {
          binary,
          err: err instanceof Error ? err.message : String(err),
        });
      }
      finishReject(
        new SecurityCommandError(`${binary} timed out`, {
          exitCode: null,
          stderr: Buffer.concat(stderrChunks).toString('utf8'),
          timedOut: true,
        }),
      );
    }, timeoutMs);
    timer.unref?.();
    child.stdout?.on('data', (chunk: Buffer | string) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      stdoutBytes += buf.length;
      if (stdoutBytes > MAX_SECURITY_OUTPUT_BYTES) {
        try {
          child.kill('SIGKILL');
        } catch (err) {
          console.warn('[mac-vnc-credentials] failed to kill oversized security command', {
            binary,
            err: err instanceof Error ? err.message : String(err),
          });
        }
        finishReject(
          new SecurityCommandError(`${binary} exceeded stdout limit`, {
            exitCode: null,
            stderr: Buffer.concat(stderrChunks).toString('utf8'),
            timedOut: false,
          }),
        );
        return;
      }
      stdoutChunks.push(buf);
    });
    child.stderr?.on('data', (chunk: Buffer | string) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (stderrBytes + buf.length <= MAX_SECURITY_OUTPUT_BYTES) {
        stderrChunks.push(buf);
        stderrBytes += buf.length;
      }
    });
    if (hasInput) {
      child.stdin?.on('error', () => {});
      child.stdin?.end(stdin, 'utf8');
    }
    child.once('error', (err) => {
      finishReject(
        new SecurityCommandError(err.message || `${binary} spawn failed`, {
          exitCode: null,
          stderr: Buffer.concat(stderrChunks).toString('utf8'),
          timedOut: false,
        }),
      );
    });
    child.once('close', (code, signal) => {
      const stdout = Buffer.concat(stdoutChunks).toString('utf8');
      const stderr = Buffer.concat(stderrChunks).toString('utf8');
      if (code === 0 && signal === null) {
        finishResolve(stdout);
      } else {
        finishReject(
          new SecurityCommandError(
            stderr.trim() ||
              `${binary} exited with code ${code ?? 'null'} signal ${signal ?? 'null'}`,
            {
              exitCode: code,
              stderr,
              timedOut: false,
            },
          ),
        );
      }
    });
  });
}
