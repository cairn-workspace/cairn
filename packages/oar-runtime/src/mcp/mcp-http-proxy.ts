import { timingSafeEqual } from 'node:crypto';
import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import type { HostResourceDefinition } from './mcp-host-helpers.js';

export type HostResourcesInput =
  | readonly HostResourceDefinition[]
  | (() => readonly HostResourceDefinition[] | Promise<readonly HostResourceDefinition[]>);

export interface HttpMcpFacade {
  readonly url: string;
  resetOpenReadiness(): void;
  lastToolsListCompletedAt(): number | null;
  waitForToolsListReady(timeoutMs: number): Promise<number | null>;
  lastReadinessFailure(): string | null;
  close(): Promise<void>;
}

const MAX_BODY_BYTES = 16 * 1024 * 1024;
const INVALID_PARAMS_CODE = -32602;
const INTERNAL_ERROR_CODE = -32603;

function authMatches(actual: string | undefined, expected: string | undefined): boolean {
  if (expected === undefined) return true;
  if (actual === undefined) return false;
  const a = Buffer.from(actual, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

async function resolveResources(
  resources: HostResourcesInput,
): Promise<readonly HostResourceDefinition[]> {
  return typeof resources === 'function' ? await Promise.resolve(resources()) : resources;
}

function sendJsonRpc(res: ServerResponse, payload: Record<string, unknown>): void {
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  res.writeHead(200, { 'content-type': 'application/json', 'content-length': String(body.length) });
  res.end(body);
}

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_BODY_BYTES) throw new Error('request body exceeds maximum size');
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

function patchInitObject(obj: Record<string, unknown>): Record<string, unknown> {
  const result = obj.result;
  if (typeof result !== 'object' || result === null) return obj;
  const rec = result as Record<string, unknown>;
  const caps =
    typeof rec.capabilities === 'object' && rec.capabilities !== null
      ? (rec.capabilities as Record<string, unknown>)
      : {};
  return {
    ...obj,
    result: {
      ...rec,
      capabilities: { ...caps, resources: caps.resources ?? { listChanged: false } },
    },
  };
}

function augmentInitializePayload(raw: string, contentType: string): string {
  if (contentType.includes('text/event-stream')) {
    return raw
      .split('\n')
      .map((line) => {
        if (!line.startsWith('data:')) return line;
        const jsonPart = line.slice(5).trim();
        if (jsonPart === '') return line;
        try {
          return `data: ${JSON.stringify(patchInitObject(JSON.parse(jsonPart) as Record<string, unknown>))}`;
        } catch {
          return line;
        }
      })
      .join('\n');
  }
  try {
    return JSON.stringify(patchInitObject(JSON.parse(raw) as Record<string, unknown>));
  } catch {
    return raw;
  }
}

function forwardStreaming(
  upstreamUrl: URL,
  req: IncomingMessage,
  res: ServerResponse,
  body: Buffer | null,
  onStatus?: (statusCode: number) => void,
): void {
  const headers: Record<string, string | string[] | undefined> = {
    ...req.headers,
    host: upstreamUrl.host,
  };
  if (body !== null) headers['content-length'] = String(body.length);
  const upstream = httpRequest(
    {
      hostname: upstreamUrl.hostname,
      port: upstreamUrl.port,
      path: `${upstreamUrl.pathname}${upstreamUrl.search}`,
      method: req.method,
      headers,
    },
    (upRes) => {
      const status = upRes.statusCode ?? 502;
      onStatus?.(status);
      res.writeHead(status, upRes.headers);
      upRes.pipe(res);
    },
  );
  upstream.on('error', () => {
    if (!res.headersSent) res.writeHead(502).end();
    else res.end();
  });
  req.on('close', () => {
    if (!res.writableEnded) upstream.destroy();
  });
  if (body !== null) upstream.end(body);
  else req.pipe(upstream);
}

function forwardBuffered(
  upstreamUrl: URL,
  req: IncomingMessage,
  body: Buffer,
): Promise<{ status: number; headers: IncomingMessage['headers']; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const upstream = httpRequest(
      {
        hostname: upstreamUrl.hostname,
        port: upstreamUrl.port,
        path: `${upstreamUrl.pathname}${upstreamUrl.search}`,
        method: req.method,
        headers: { ...req.headers, host: upstreamUrl.host, 'content-length': String(body.length) },
      },
      (upRes) => {
        const chunks: Buffer[] = [];
        upRes.on('data', (c: Buffer) => chunks.push(c));
        upRes.on('end', () =>
          resolve({
            status: upRes.statusCode ?? 502,
            headers: upRes.headers,
            body: Buffer.concat(chunks),
          }),
        );
        upRes.on('error', reject);
      },
    );
    upstream.on('error', reject);
    upstream.end(body);
  });
}

async function handleResourceRpc(
  method: string,
  id: unknown,
  params: Record<string, unknown>,
  resources: HostResourcesInput,
  res: ServerResponse,
): Promise<void> {
  const rpcId = id === undefined ? null : id;
  try {
    if (method === 'resources/list') {
      const list = await resolveResources(resources);
      sendJsonRpc(res, {
        jsonrpc: '2.0',
        id: rpcId,
        result: {
          resources: list.map(({ uri, name, description, mimeType }) => ({
            uri,
            name,
            ...(description !== undefined ? { description } : {}),
            ...(mimeType !== undefined ? { mimeType } : {}),
          })),
        },
      });
      return;
    }
    if (method === 'resources/templates/list') {
      sendJsonRpc(res, { jsonrpc: '2.0', id: rpcId, result: { resourceTemplates: [] } });
      return;
    }
    const uri = params.uri;
    if (typeof uri !== 'string' || uri.trim() === '') {
      sendJsonRpc(res, {
        jsonrpc: '2.0',
        id: rpcId,
        error: { code: INVALID_PARAMS_CODE, message: 'resources/read requires a resource uri' },
      });
      return;
    }
    const list = await resolveResources(resources);
    const resource = list.find((candidate) => candidate.uri === uri);
    if (resource === undefined) {
      sendJsonRpc(res, {
        jsonrpc: '2.0',
        id: rpcId,
        error: { code: INVALID_PARAMS_CODE, message: `unknown resource: ${uri}` },
      });
      return;
    }
    sendJsonRpc(res, {
      jsonrpc: '2.0',
      id: rpcId,
      result: {
        contents: [
          {
            uri: resource.uri,
            ...(resource.mimeType !== undefined ? { mimeType: resource.mimeType } : {}),
            text: resource.text,
          },
        ],
      },
    });
  } catch (error) {
    sendJsonRpc(res, {
      jsonrpc: '2.0',
      id: rpcId,
      error: {
        code: INTERNAL_ERROR_CODE,
        message: error instanceof Error ? error.message : String(error),
      },
    });
  }
}

export async function startHttpMcpFacade(options: {
  readonly upstreamUrl: string;
  readonly expectedAuthorization: string | undefined;
  readonly resources: HostResourcesInput;
}): Promise<HttpMcpFacade> {
  const upstreamUrl = new URL(options.upstreamUrl);
  const hasResources = typeof options.resources === 'function' || options.resources.length > 0;
  let toolsListCompletedAt: number | null = null;
  let lastFailureReason: string | null = null;
  const readinessWaiters = new Set<() => void>();
  const notifyReadinessWaiters = (): void => {
    for (const notify of [...readinessWaiters]) {
      readinessWaiters.delete(notify);
      notify();
    }
  };

  const server: Server = createServer((req, res) => {
    if (!authMatches(req.headers.authorization, options.expectedAuthorization)) {
      lastFailureReason = 'HTTP MCP 401 unauthorized';
      res.writeHead(401).end();
      return;
    }
    if (req.method !== 'POST') {
      forwardStreaming(upstreamUrl, req, res, null);
      return;
    }
    void (async () => {
      let body: Buffer;
      try {
        body = await readBody(req);
      } catch {
        if (!res.headersSent) res.writeHead(413).end();
        return;
      }
      let parsed: Record<string, unknown> | null = null;
      try {
        const candidate = JSON.parse(body.toString('utf8')) as unknown;
        if (typeof candidate === 'object' && candidate !== null && !Array.isArray(candidate)) {
          parsed = candidate as Record<string, unknown>;
        }
      } catch {
        parsed = null;
      }
      const method = typeof parsed?.method === 'string' ? parsed.method : null;

      if (
        hasResources &&
        (method === 'resources/list' ||
          method === 'resources/templates/list' ||
          method === 'resources/read')
      ) {
        const params =
          typeof parsed?.params === 'object' && parsed.params !== null
            ? (parsed.params as Record<string, unknown>)
            : {};
        await handleResourceRpc(method, parsed?.id, params, options.resources, res);
        return;
      }

      if (hasResources && method === 'initialize') {
        try {
          const up = await forwardBuffered(upstreamUrl, req, body);
          const patched =
            up.status >= 200 && up.status < 300
              ? Buffer.from(
                  augmentInitializePayload(
                    up.body.toString('utf8'),
                    String(up.headers['content-type'] ?? ''),
                  ),
                  'utf8',
                )
              : up.body;
          const outHeaders: Record<string, string | string[] | undefined> = {
            ...up.headers,
            'content-length': String(patched.length),
          };
          delete outHeaders['transfer-encoding'];
          res.writeHead(up.status, outHeaders);
          res.end(patched);
        } catch {
          if (!res.headersSent) res.writeHead(502).end();
        }
        return;
      }

      const isToolsList =
        method === 'tools/list' ||
        (parsed === null && body.toString('utf8').includes('"tools/list"'));
      forwardStreaming(
        upstreamUrl,
        req,
        res,
        body,
        isToolsList
          ? (statusCode) => {
              if (statusCode >= 200 && statusCode < 300) {
                toolsListCompletedAt = Date.now();
                notifyReadinessWaiters();
              } else {
                lastFailureReason = `HTTP MCP tools/list returned status ${String(statusCode)}`;
              }
            }
          : undefined,
      );
    })();
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });

  const addr = server.address() as AddressInfo;
  let closed = false;

  return {
    url: `http://127.0.0.1:${String(addr.port)}${upstreamUrl.pathname}`,
    resetOpenReadiness(): void {
      toolsListCompletedAt = null;
      lastFailureReason = null;
    },
    lastToolsListCompletedAt(): number | null {
      return toolsListCompletedAt;
    },
    waitForToolsListReady(timeoutMs: number): Promise<number | null> {
      if (toolsListCompletedAt !== null) return Promise.resolve(toolsListCompletedAt);
      if (closed || timeoutMs <= 0) return Promise.resolve(null);
      return new Promise<number | null>((resolve) => {
        let settled = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const finish = (): void => {
          if (settled) return;
          settled = true;
          if (timer !== undefined) clearTimeout(timer);
          readinessWaiters.delete(finish);
          resolve(toolsListCompletedAt);
        };
        readinessWaiters.add(finish);
        timer = setTimeout(finish, timeoutMs);
        timer.unref?.();
      });
    },
    lastReadinessFailure(): string | null {
      return lastFailureReason;
    },
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      notifyReadinessWaiters();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    },
  };
}
