import http from 'node:http';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const RETRYABLE_ERROR_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'EPIPE',
  'ETIMEDOUT',
  'EHOSTUNREACH',
]);

const DEFAULT_OPTIONS = {
  listenHost: '0.0.0.0',
  listenPort: 8787,
  upstreamHost: '127.0.0.1',
  upstreamPort: 8786,
  retryTimeoutMs: 15000,
  retryIntervalMs: 50,
  maxBufferBytes: 16777216,
};

function isRetryableError(err) {
  if (!err) return false;
  if (typeof err.code === 'string' && RETRYABLE_ERROR_CODES.has(err.code)) return true;
  return typeof err.message === 'string' && err.message.toLowerCase().includes('socket hang up');
}

function parsePositiveInt(value, fallback) {
  if (value === undefined || value === '') return fallback;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

function buildForwardHeaders(req) {
  const headers = { ...req.headers };
  if (headers['x-forwarded-for'] === undefined && req.socket?.remoteAddress) {
    headers['x-forwarded-for'] = req.socket.remoteAddress;
  }
  if (headers['x-forwarded-proto'] === undefined) {
    headers['x-forwarded-proto'] = req.socket?.encrypted ? 'https' : 'http';
  }
  return headers;
}

function sendServiceUnavailable(res) {
  if (res.headersSent || res.destroyed || res.writableEnded) return;
  const body = JSON.stringify({ error: 'upstream_unavailable' });
  res.writeHead(503, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

function hasNoRequestBody(req) {
  const method = (req.method ?? 'GET').toUpperCase();
  if (req.headers['transfer-encoding'] !== undefined) return false;
  const contentLength = req.headers['content-length'];
  if (contentLength !== undefined) return Number.parseInt(contentLength, 10) === 0;
  return method === 'GET' || method === 'HEAD' || method === 'OPTIONS' || method === 'TRACE';
}

function formatUpgradeResponse(upstreamRes) {
  const statusLine = `HTTP/${upstreamRes.httpVersion || '1.1'} ${upstreamRes.statusCode ?? 101} ${upstreamRes.statusMessage || 'Switching Protocols'}`;
  const lines = [statusLine];
  for (let i = 0; i < upstreamRes.rawHeaders.length; i += 2) {
    lines.push(`${upstreamRes.rawHeaders[i]}: ${upstreamRes.rawHeaders[i + 1] ?? ''}`);
  }
  return `${lines.join('\r\n')}\r\n\r\n`;
}

export function createWaitRetryProxy(options = {}) {
  const config = {
    listenHost: options.listenHost ?? DEFAULT_OPTIONS.listenHost,
    listenPort: options.listenPort ?? DEFAULT_OPTIONS.listenPort,
    upstreamHost: options.upstreamHost ?? DEFAULT_OPTIONS.upstreamHost,
    upstreamPort: options.upstreamPort ?? DEFAULT_OPTIONS.upstreamPort,
    retryTimeoutMs: options.retryTimeoutMs ?? DEFAULT_OPTIONS.retryTimeoutMs,
    retryIntervalMs: options.retryIntervalMs ?? DEFAULT_OPTIONS.retryIntervalMs,
    maxBufferBytes: options.maxBufferBytes ?? DEFAULT_OPTIONS.maxBufferBytes,
  };

  const activeSockets = new Set();

  function forwardResponse(req, res, upstreamReq, upstreamRes) {
    const contentType = String(upstreamRes.headers['content-type'] ?? '');
    const transferEncoding = String(upstreamRes.headers['transfer-encoding'] ?? '');
    if (contentType.includes('text/event-stream') || transferEncoding.includes('chunked')) {
      req.socket?.setTimeout(0);
      res.socket?.setTimeout(0);
      upstreamRes.socket?.setTimeout(0);
    }
    res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
    res.flushHeaders();
    upstreamRes.on('error', () => {
      if (!res.destroyed) res.destroy();
    });
    upstreamRes.pipe(res);
    res.on('close', () => {
      if (!res.writableFinished) {
        upstreamReq.destroy();
        upstreamRes.destroy();
      }
    });
  }

  async function retryUpstream(deadline, isCancelled, tryOnce, onGiveUp) {
    while (!isCancelled()) {
      const outcome = await tryOnce();
      if (outcome.done) return;
      if (outcome.retryable) {
        const remainingMs = deadline - Date.now();
        if (remainingMs > 0) {
          await delay(Math.min(config.retryIntervalMs, remainingMs));
          continue;
        }
      }
      if (!isCancelled()) onGiveUp();
      return;
    }
  }

  function proxyBufferedRequest(req, res, bodyBuffer) {
    const deadline = Date.now() + config.retryTimeoutMs;
    const headers = buildForwardHeaders(req);
    let clientClosed = false;
    let currentUpstreamReq = null;

    res.on('close', () => {
      if (res.writableFinished) return;
      clientClosed = true;
      currentUpstreamReq?.destroy();
    });

    const isCancelled = () => clientClosed || res.destroyed || res.writableEnded;

    retryUpstream(
      deadline,
      isCancelled,
      () =>
        new Promise((resolve) => {
          let settled = false;
          const finish = (outcome) => {
            if (!settled) {
              settled = true;
              resolve(outcome);
            }
          };
          const upstreamReq = http.request({
            host: config.upstreamHost,
            port: config.upstreamPort,
            method: req.method,
            path: req.url,
            headers,
            agent: false,
          });
          currentUpstreamReq = upstreamReq;
          upstreamReq.on('response', (upstreamRes) => {
            if (settled || isCancelled()) {
              upstreamRes.destroy();
              return finish({ done: true });
            }
            forwardResponse(req, res, upstreamReq, upstreamRes);
            finish({ done: true });
          });
          upstreamReq.on('error', (err) => {
            finish({ done: false, retryable: isRetryableError(err) });
          });
          if (bodyBuffer?.length) upstreamReq.end(bodyBuffer);
          else upstreamReq.end();
        }),
      () => sendServiceUnavailable(res),
    );
  }

  function proxyStreamingRequest(req, res, initialChunks) {
    let responseStarted = false;
    const upstreamReq = http.request({
      host: config.upstreamHost,
      port: config.upstreamPort,
      method: req.method,
      path: req.url,
      headers: buildForwardHeaders(req),
      agent: false,
    });
    upstreamReq.on('response', (upstreamRes) => {
      responseStarted = true;
      if (res.destroyed) return upstreamRes.destroy();
      forwardResponse(req, res, upstreamReq, upstreamRes);
    });
    upstreamReq.on('error', () => {
      if (!responseStarted) sendServiceUnavailable(res);
      else if (!res.destroyed) res.destroy();
    });
    res.on('close', () => {
      if (!res.writableFinished) upstreamReq.destroy();
    });
    for (const chunk of initialChunks) upstreamReq.write(chunk);
    req.pipe(upstreamReq);
  }

  function handleHttpRequest(req, res) {
    if (hasNoRequestBody(req)) return proxyBufferedRequest(req, res, null);
    const declaredLength = Number.parseInt(req.headers['content-length'] ?? '', 10);
    if (Number.isFinite(declaredLength) && declaredLength > config.maxBufferBytes) {
      return proxyStreamingRequest(req, res, []);
    }
    const chunks = [];
    let totalBytes = 0;
    let switched = false;
    let finished = false;
    const onData = (chunk) => {
      if (finished || switched) return;
      chunks.push(chunk);
      totalBytes += chunk.length;
      if (totalBytes > config.maxBufferBytes) {
        switched = true;
        req.pause();
        req.off('data', onData);
        req.off('end', onEnd);
        req.off('error', onError);
        proxyStreamingRequest(req, res, chunks);
        req.resume();
      }
    };
    const onEnd = () => {
      if (finished || switched) return;
      finished = true;
      proxyBufferedRequest(req, res, totalBytes > 0 ? Buffer.concat(chunks, totalBytes) : null);
    };
    const onError = () => {
      finished = true;
    };
    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
  }

  function handleUpgrade(req, socket, head) {
    const deadline = Date.now() + config.retryTimeoutMs;
    const headers = buildForwardHeaders(req);
    socket.setTimeout(0);
    activeSockets.add(socket);

    let clientClosed = false;
    let activeUpstream = null;
    const onAbort = () => {
      clientClosed = true;
      activeSockets.delete(socket);
      activeUpstream?.destroy();
    };
    socket.on('close', onAbort);
    socket.on('error', onAbort);

    const isCancelled = () => clientClosed || socket.destroyed;

    retryUpstream(
      deadline,
      isCancelled,
      () =>
        new Promise((resolve) => {
          let settled = false;
          const finish = (outcome) => {
            if (!settled) {
              settled = true;
              resolve(outcome);
            }
          };
          const upstreamReq = http.request({
            host: config.upstreamHost,
            port: config.upstreamPort,
            method: req.method,
            path: req.url,
            headers,
            agent: false,
          });
          activeUpstream = upstreamReq;
          upstreamReq.on('upgrade', (upstreamRes, upstreamSocket, upstreamHead) => {
            if (isCancelled()) {
              upstreamSocket.destroy();
              return finish({ done: true });
            }
            activeUpstream = upstreamSocket;
            upstreamSocket.setTimeout(0);
            socket.write(formatUpgradeResponse(upstreamRes));
            if (head?.length) upstreamSocket.write(head);
            if (upstreamHead?.length) socket.write(upstreamHead);
            socket.pipe(upstreamSocket);
            upstreamSocket.pipe(socket);
            upstreamSocket.on('error', () => {
              if (!socket.destroyed) socket.destroy();
            });
            upstreamSocket.on('close', () => {
              if (!socket.destroyed) socket.destroy();
            });
            finish({ done: true });
          });
          upstreamReq.on('response', (upstreamRes) => {
            upstreamRes.resume();
            finish({ done: false, retryable: false });
          });
          upstreamReq.on('error', (err) => {
            finish({ done: false, retryable: isRetryableError(err) });
          });
          upstreamReq.end();
        }),
      () => {
        if (!socket.destroyed && socket.writable) {
          socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n', () => {
            if (!socket.destroyed) socket.destroy();
          });
        } else if (!socket.destroyed) {
          socket.destroy();
        }
      },
    );
  }

  const server = http.createServer(handleHttpRequest);
  server.requestTimeout = 0;
  server.on('upgrade', handleUpgrade);

  function listen(port = config.listenPort, host = config.listenHost) {
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => {
        server.off('error', reject);
        resolve(server.address());
      });
    });
  }

  function close() {
    return new Promise((resolve, reject) => {
      for (const socket of activeSockets) {
        if (!socket.destroyed) socket.destroy();
      }
      activeSockets.clear();
      server.close((err) => (err ? reject(err) : resolve()));
      server.closeIdleConnections?.();
    });
  }

  return { server, listen, close };
}

const isMain =
  process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  const proxy = createWaitRetryProxy({
    listenHost: process.env.CAIRN_PROXY_HOST || DEFAULT_OPTIONS.listenHost,
    listenPort: parsePositiveInt(process.env.CAIRN_PROXY_PORT, DEFAULT_OPTIONS.listenPort),
    upstreamHost: process.env.CAIRN_UPSTREAM_HOST || DEFAULT_OPTIONS.upstreamHost,
    upstreamPort: parsePositiveInt(process.env.CAIRN_UPSTREAM_PORT, DEFAULT_OPTIONS.upstreamPort),
    retryTimeoutMs: parsePositiveInt(
      process.env.CAIRN_PROXY_RETRY_TIMEOUT_MS,
      DEFAULT_OPTIONS.retryTimeoutMs,
    ),
    retryIntervalMs: parsePositiveInt(
      process.env.CAIRN_PROXY_RETRY_INTERVAL_MS,
      DEFAULT_OPTIONS.retryIntervalMs,
    ),
    maxBufferBytes: parsePositiveInt(
      process.env.CAIRN_PROXY_MAX_BUFFER_BYTES,
      DEFAULT_OPTIONS.maxBufferBytes,
    ),
  });

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    try {
      await proxy.close();
      process.exit(0);
    } catch {
      process.exit(1);
    }
  };

  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);

  proxy.listen().catch((err) => {
    process.stderr.write(`wait-retry-proxy failed to start: ${err.message}\n`);
    process.exit(1);
  });
}
