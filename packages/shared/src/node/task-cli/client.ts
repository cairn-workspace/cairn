import { request as httpRequest } from 'node:http';
import { TASK_CLI_EXIT, TaskCliError } from './errors.js';
import type { ResolvedTaskTarget } from './target.js';

const REQUEST_TIMEOUT_MS = 30_000;

export interface TaskCliClientOptions {
  readonly target: ResolvedTaskTarget;
  readonly fetchImpl?: typeof fetch;
}

function buildHeaders(
  target: ResolvedTaskTarget,
  hasBody: boolean,
  accept?: string,
): Record<string, string> {
  const headers: Record<string, string> = {};
  if (target.token !== null) headers.authorization = `Bearer ${target.token}`;
  if (hasBody) headers['content-type'] = 'application/json';
  if (accept !== undefined) headers.accept = accept;
  return headers;
}

function extractErrorMessage(raw: string, status: number): string {
  try {
    const parsed: unknown = raw ? JSON.parse(raw) : null;
    if (
      parsed !== null &&
      typeof parsed === 'object' &&
      'error' in parsed &&
      typeof (parsed as { error?: unknown }).error === 'string'
    ) {
      return (parsed as { error: string }).error;
    }
  } catch {
    return `HTTP ${status}`;
  }
  return `HTTP ${status}`;
}

async function socketRequest(
  socketPath: string,
  method: string,
  path: string,
  headers: Record<string, string>,
  body?: string,
): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ socketPath, method, path, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => {
        resolve({
          status: res.statusCode ?? 500,
          text: Buffer.concat(chunks).toString('utf8'),
        });
      });
    });
    req.setTimeout(REQUEST_TIMEOUT_MS, () => {
      req.destroy(new Error('socket request timeout'));
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

export type TaskHttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export interface TaskApiRawResponse {
  readonly status: number;
  readonly text: string;
}

export async function requestTaskApiRaw(
  opts: TaskCliClientOptions,
  method: TaskHttpMethod,
  path: string,
  body?: unknown,
): Promise<TaskApiRawResponse> {
  const headers = buildHeaders(opts.target, body !== undefined);
  const serializedBody = body === undefined ? undefined : JSON.stringify(body);
  let status: number;
  let raw: string;

  if (opts.target.transport === 'socket' && opts.target.socketPath !== undefined) {
    try {
      const res = await socketRequest(
        opts.target.socketPath,
        method,
        path,
        headers,
        serializedBody,
      );
      status = res.status;
      raw = res.text;
    } catch {
      throw new TaskCliError(
        `Could not reach Cairn server at ${opts.target.display}.`,
        TASK_CLI_EXIT.unreachable,
        'TARGET_UNREACHABLE',
      );
    }
  } else {
    const fetchFn = opts.fetchImpl ?? fetch;
    let response: Response;
    try {
      response = await fetchFn(`${opts.target.baseUrl}${path}`, {
        method,
        headers,
        ...(serializedBody === undefined ? {} : { body: serializedBody }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch {
      throw new TaskCliError(
        `Could not reach Cairn server at ${opts.target.display}.`,
        TASK_CLI_EXIT.unreachable,
        'TARGET_UNREACHABLE',
      );
    }
    status = response.status;
    raw = await response.text();
  }

  return { status, text: raw };
}

export function extractApiErrorMessage(raw: string, status: number): string {
  return extractErrorMessage(raw, status);
}

export async function requestTaskApi<T>(
  opts: TaskCliClientOptions,
  method: TaskHttpMethod,
  path: string,
  body?: unknown,
): Promise<T> {
  const { status, text: raw } = await requestTaskApiRaw(opts, method, path, body);

  if (status >= 200 && status < 300) {
    if (!raw) return undefined as T;
    try {
      return JSON.parse(raw) as T;
    } catch {
      throw new TaskCliError(
        'Server returned invalid JSON.',
        TASK_CLI_EXIT.failed,
        'INVALID_RESPONSE',
      );
    }
  }

  const message = extractErrorMessage(raw, status);
  if (status === 401) {
    throw new TaskCliError(message, TASK_CLI_EXIT.unreachable, 'UNAUTHORIZED');
  }
  throw new TaskCliError(message, TASK_CLI_EXIT.failed, `HTTP_${status}`);
}

export function taskApiTransport(opts: TaskCliClientOptions) {
  return <T = unknown>(method: TaskHttpMethod, path: string, body?: unknown): Promise<T> =>
    requestTaskApi<T>(opts, method, path, body);
}

export async function streamTaskSse(
  opts: TaskCliClientOptions,
  path: string,
  onEvent: (payload: unknown) => boolean | undefined,
  signal?: AbortSignal,
): Promise<void> {
  const fetchFn = opts.fetchImpl ?? fetch;
  const headers = buildHeaders(opts.target, false, 'text/event-stream');
  const controller = new AbortController();
  const onExternalAbort = () => controller.abort();
  if (signal !== undefined) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener('abort', onExternalAbort, { once: true });
  }
  let response: Response;
  try {
    response = await fetchFn(`${opts.target.baseUrl}${path}`, {
      method: 'GET',
      headers,
      signal: controller.signal,
    });
  } catch (error) {
    if (signal?.aborted) return;
    throw new TaskCliError(
      `Could not open event stream at ${opts.target.display}: ${error instanceof Error ? error.message : String(error)}`,
      TASK_CLI_EXIT.unreachable,
      'STREAM_UNREACHABLE',
    );
  }
  if (!response.ok || response.body === null) {
    const text = await response.text().catch(() => '');
    throw new TaskCliError(
      extractErrorMessage(text, response.status),
      response.status === 401 ? TASK_CLI_EXIT.unreachable : TASK_CLI_EXIT.failed,
      `HTTP_${response.status}`,
    );
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let splitIdx = buffer.indexOf('\n\n');
      while (splitIdx !== -1) {
        const block = buffer.slice(0, splitIdx);
        buffer = buffer.slice(splitIdx + 2);
        const dataLines = block
          .split('\n')
          .filter((line) => line.startsWith('data:'))
          .map((line) => line.slice(5).trimStart());
        if (dataLines.length > 0) {
          const rawData = dataLines.join('\n');
          let parsed: unknown = rawData;
          try {
            parsed = JSON.parse(rawData);
          } catch {
            parsed = { raw: rawData };
          }
          if (onEvent(parsed) === false) {
            controller.abort();
            await reader.cancel().catch(() => undefined);
            return;
          }
        }
        splitIdx = buffer.indexOf('\n\n');
      }
    }
  } finally {
    signal?.removeEventListener('abort', onExternalAbort);
    reader.releaseLock();
  }
}
