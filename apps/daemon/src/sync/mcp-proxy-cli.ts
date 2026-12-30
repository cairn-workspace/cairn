import process from 'node:process';
import type { Readable, Writable } from 'node:stream';
import { machineApiPath } from '@cairn/shared';
import { readDeviceKey } from '@cairn/shared/runner-credential';
import {
  isJSONRPCRequest,
  type JSONRPCMessage,
  ProtocolErrorCode,
} from '@modelcontextprotocol/server';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { loadDaemonConfig } from '../machine/config.js';
import { RunnerAccess } from '../machine/credential.js';
import { followTerminalProxy } from '../machine/proxy.js';
import { loadMachineJson, statePaths } from '../machine/state.js';

export interface StdioMcpProxyCliOptions {
  readonly slug: string;
  readonly home?: string;
  readonly input?: NodeJS.ReadableStream;
  readonly output?: NodeJS.WritableStream;
  readonly fetchImpl?: typeof fetch;
}

function messageOf(error: unknown): string {
  return error instanceof Error && error.message.trim() !== '' ? error.message : String(error);
}

function isJsonRpcMessage(value: unknown): value is JSONRPCMessage {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    (value as { jsonrpc?: unknown }).jsonrpc === '2.0'
  );
}

function extractMessages(raw: unknown): JSONRPCMessage[] {
  if (Array.isArray(raw)) {
    return raw.filter(isJsonRpcMessage);
  }
  return isJsonRpcMessage(raw) ? [raw] : [];
}

async function readSseJsonRpcMessages(
  response: Response,
  onMessage: (message: JSONRPCMessage) => Promise<void>,
): Promise<boolean> {
  if (!response.body) return false;
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let dataLines: string[] = [];
  let emittedAny = false;

  const flushEvent = async (): Promise<void> => {
    if (dataLines.length === 0) return;
    const payload = dataLines.join('\n').trim();
    dataLines = [];
    if (!payload || payload === '[DONE]') return;
    const parsed = JSON.parse(payload) as unknown;
    for (const msg of extractMessages(parsed)) {
      emittedAny = true;
      await onMessage(msg);
    }
  };

  const processLine = async (rawLine: string): Promise<void> => {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (line === '') {
      await flushEvent();
      return;
    }
    if (line.startsWith(':')) return;
    if (line.startsWith('data:')) {
      const value = line.slice(5);
      dataLines.push(value.startsWith(' ') ? value.slice(1) : value);
    }
  };

  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let newlineIdx = buffer.indexOf('\n');
      while (newlineIdx !== -1) {
        const line = buffer.slice(0, newlineIdx);
        buffer = buffer.slice(newlineIdx + 1);
        await processLine(line);
        newlineIdx = buffer.indexOf('\n');
      }
    }
    buffer += decoder.decode();
    if (buffer.length > 0) {
      await processLine(buffer);
    }
    await flushEvent();
  } finally {
    reader.releaseLock();
  }

  return emittedAny;
}

export async function runStdioMcpProxyCli(options: StdioMcpProxyCliOptions): Promise<void> {
  const slug = options.slug.trim();
  if (!slug) throw new Error('mcp-proxy requires a connector slug');

  const config = loadDaemonConfig(options.home !== undefined ? { home: options.home } : {});
  const paths = statePaths(config.home, config.workspacesDir);
  const machine = loadMachineJson(paths);
  if (machine === null) {
    throw new Error('the runner is not enrolled; missing machine.json');
  }

  followTerminalProxy(machine.serverUrl);
  const baseFetch = options.fetchImpl ?? fetch;
  const deviceKey = readDeviceKey(paths.home);
  let access: RunnerAccess | undefined;
  let fetchImpl: typeof fetch = baseFetch;
  let bearerToken = machine.token ?? '';
  if (deviceKey !== undefined) {
    access = new RunnerAccess({
      origin: machine.serverUrl,
      machineId: machine.machineId,
      key: deviceKey,
      fetchImpl: baseFetch,
    });
    bearerToken = access.bearerHint();
    fetchImpl = access.fetch(baseFetch);
  }

  const endpoint = new URL(machineApiPath.mcpProxy(slug), machine.serverUrl).toString();

  const input = (options.input ?? process.stdin) as Readable;
  const output = (options.output ?? process.stdout) as Writable;
  const transport = new StdioServerTransport(input, output);

  let mcpSessionId: string | undefined;
  let initPromise: Promise<void> | undefined;
  const inFlight = new Set<Promise<void>>();

  const sendErrorIfRequest = async (message: JSONRPCMessage, errMsg: string): Promise<void> => {
    if (!isJSONRPCRequest(message)) return;
    await transport
      .send({
        jsonrpc: '2.0',
        id: message.id,
        error: {
          code: ProtocolErrorCode.InternalError,
          message: errMsg,
        },
      })
      .catch(() => {});
  };

  const forwardMessage = async (message: JSONRPCMessage): Promise<void> => {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    };
    if (bearerToken !== '') {
      headers.authorization = `Bearer ${bearerToken}`;
    }
    if (mcpSessionId !== undefined) {
      headers['mcp-session-id'] = mcpSessionId;
    }

    const res = await fetchImpl(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(message),
    });

    const returnedSessionId = res.headers.get('mcp-session-id');
    if (returnedSessionId && returnedSessionId.trim() !== '') {
      mcpSessionId = returnedSessionId.trim();
    }

    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      await sendErrorIfRequest(
        message,
        `mcp-proxy HTTP ${res.status}: ${detail.slice(0, 500) || res.statusText}`,
      );
      return;
    }

    const contentType = (res.headers.get('content-type') ?? '').toLowerCase();
    if (contentType.includes('text/event-stream')) {
      const emitted = await readSseJsonRpcMessages(res, async (resp) => {
        await transport.send(resp);
      });
      if (!emitted && isJSONRPCRequest(message)) {
        await sendErrorIfRequest(message, 'mcp-proxy stream ended without JSON-RPC response');
      }
      return;
    }

    const rawText = await res.text();
    if (rawText.trim() === '') {
      if (isJSONRPCRequest(message)) {
        await sendErrorIfRequest(message, 'mcp-proxy returned empty response body');
      }
      return;
    }

    const parsed = JSON.parse(rawText) as unknown;
    const responses = extractMessages(parsed);
    if (responses.length === 0 && isJSONRPCRequest(message)) {
      await sendErrorIfRequest(message, 'mcp-proxy returned non-JSON-RPC payload');
      return;
    }
    for (const resp of responses) {
      await transport.send(resp);
    }
  };

  transport.onmessage = (message) => {
    const isInit = isJSONRPCRequest(message) && message.method === 'initialize';
    const run = async (): Promise<void> => {
      if (!isInit && initPromise !== undefined) {
        await initPromise.catch(() => {});
      }
      await forwardMessage(message);
    };

    const task = run()
      .catch(async (error) => {
        await sendErrorIfRequest(message, `mcp-proxy failed: ${messageOf(error)}`);
      })
      .finally(() => {
        inFlight.delete(task);
      });

    if (isInit) {
      initPromise = task;
    }
    inFlight.add(task);
  };

  transport.onerror = (error) => {
    output.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: null,
        error: {
          code: ProtocolErrorCode.ParseError,
          message: messageOf(error),
        },
      })}\n`,
    );
  };

  try {
    await transport.start();
    await new Promise<void>((resolve, reject) => {
      input.once('end', () => {
        void Promise.allSettled([...inFlight])
          .then(() => transport.close())
          .finally(resolve);
      });
      input.once('error', (error: Error) => {
        void transport.close().finally(() => reject(error));
      });
    });
  } finally {
    access?.stop();
  }
}
