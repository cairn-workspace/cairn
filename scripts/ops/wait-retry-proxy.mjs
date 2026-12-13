import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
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
  if (!err) {
    return false;
  }
  if (typeof err.code === 'string' && RETRYABLE_ERROR_CODES.has(err.code)) {
    return true;
  }
  if (typeof err.message === 'string' && err.message.toLowerCase().includes('socket hang up')) {
    return true;
  }
  return false;
}

function parsePositiveInt(value, fallback) {
  if (value === undefined || value === '') {
    return fallback;
  }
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

function buildRawUpgradeRequest(req) {
  const lines = [`${req.method} ${req.url} HTTP/1.1`];
  let hasForwardedFor = false;
  let hasForwardedProto = false;

  for (let i = 0; i < req.rawHeaders.length; i += 2) {
    const name = req.rawHeaders[i];
    const value = req.rawHeaders[i + 1] ?? '';
    const lower = name.toLowerCase();
    if (lower === 'x-forwarded-for') {
      hasForwardedFor = true;
    } else if (lower === 'x-forwarded-proto') {
      hasForwardedProto = true;
    }
    lines.push(`${name}: ${value}`);
  }

  if (!hasForwardedFor && req.socket?.remoteAddress) {
    lines.push(`X-Forwarded-For: ${req.socket.remoteAddress}`);
  }
  if (!hasForwardedProto) {
    lines.push(`X-Forwarded-Proto: ${req.socket?.encrypted ? 'https' : 'http'}`);
  }

  return `${lines.join('\r\n')}\r\n\r\n`;
}

function sendServiceUnavailable(res) {
  if (res.headersSent || res.destroyed || res.writableEnded) {
    return;
  }
  const body = JSON.stringify({ error: 'upstream_unavailable' });
  res.writeHead(503, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

function hasNoRequestBody(req) {
  const method = (req.method ?? 'GET').toUpperCase();
  const hasTransferEncoding = req.headers['transfer-encoding'] !== undefined;
  const contentLengthHeader = req.headers['content-length'];
  const hasContentLength = contentLengthHeader !== undefined;

  if (hasTransferEncoding) {
    return false;
  }
  if (hasContentLength) {
    return Number.parseInt(contentLengthHeader, 10) === 0;
  }
  return method === 'GET' || method === 'HEAD' || method === 'OPTIONS' || method === 'TRACE';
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

  function forwardResponse(req, res, upstreamReq, upstreamRes, onCleanup) {
    const contentType = String(upstreamRes.headers['content-type'] ?? '');
    const transferEncoding = String(upstreamRes.headers['transfer-encoding'] ?? '');
    const isStreaming =
      contentType.includes('text/event-stream') || transferEncoding.includes('chunked');

    if (isStreaming) {
      req.socket?.setTimeout(0);
      res.socket?.setTimeout(0);
      upstreamRes.socket?.setTimeout(0);
    }

    res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
    res.flushHeaders();

    upstreamRes.on('error', () => {
      onCleanup();
      if (!res.destroyed) {
        res.destroy();
      }
    });

    upstreamRes.on('end', () => {
      onCleanup();
    });

    upstreamRes.pipe(res);

    res.on('close', () => {
      if (!res.writableFinished) {
        upstreamReq.destroy();
        upstreamRes.destroy();
      }
    });
  }

  function proxyBufferedRequest(req, res, bodyBuffer) {
    const deadline = Date.now() + config.retryTimeoutMs;
    const headers = buildForwardHeaders(req);
    let clientClosed = false;
    let retryTimer = null;
    let currentUpstreamReq = null;

    const cleanup = () => {
      if (retryTimer !== null) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
    };

    const onClientClose = () => {
      if (res.writableFinished) {
        return;
      }
      clientClosed = true;
      cleanup();
      if (currentUpstreamReq) {
        currentUpstreamReq.destroy();
        currentUpstreamReq = null;
      }
    };

    res.on('close', onClientClose);

    const attempt = () => {
      if (clientClosed || res.destroyed || res.writableEnded) {
        return;
      }

      let responseStarted = false;
      let settled = false;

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
        if (settled) {
          upstreamRes.destroy();
          return;
        }
        settled = true;
        responseStarted = true;

        if (clientClosed || res.destroyed) {
          upstreamRes.destroy();
          return;
        }

        forwardResponse(req, res, upstreamReq, upstreamRes, cleanup);
      });

      upstreamReq.on('error', (err) => {
        if (settled) {
          return;
        }
        settled = true;

        if (clientClosed || res.destroyed || res.writableEnded) {
          return;
        }

        if (!responseStarted && isRetryableError(err)) {
          const remainingMs = deadline - Date.now();
          if (remainingMs > 0) {
            const delayMs = Math.min(config.retryIntervalMs, remainingMs);
            retryTimer = setTimeout(() => {
              retryTimer = null;
              attempt();
            }, delayMs);
            return;
          }
        }

        if (!responseStarted) {
          sendServiceUnavailable(res);
        } else if (!res.destroyed) {
          res.destroy();
        }
      });

      if (bodyBuffer && bodyBuffer.length > 0) {
        upstreamReq.end(bodyBuffer);
      } else {
        upstreamReq.end();
      }
    };

    attempt();
  }

  function proxyStreamingRequest(req, res, initialChunks) {
    const headers = buildForwardHeaders(req);
    let responseStarted = false;

    const upstreamReq = http.request({
      host: config.upstreamHost,
      port: config.upstreamPort,
      method: req.method,
      path: req.url,
      headers,
      agent: false,
    });

    upstreamReq.on('response', (upstreamRes) => {
      responseStarted = true;
      if (res.destroyed) {
        upstreamRes.destroy();
        return;
      }
      forwardResponse(req, res, upstreamReq, upstreamRes, () => {});
    });

    upstreamReq.on('error', () => {
      if (!responseStarted) {
        sendServiceUnavailable(res);
      } else if (!res.destroyed) {
        res.destroy();
      }
    });

    res.on('close', () => {
      if (!res.writableFinished) {
        upstreamReq.destroy();
      }
    });

    for (const chunk of initialChunks) {
      upstreamReq.write(chunk);
    }
    req.pipe(upstreamReq);
  }

  function handleHttpRequest(req, res) {
    if (hasNoRequestBody(req)) {
      proxyBufferedRequest(req, res, null);
      return;
    }

    const declaredLength = Number.parseInt(req.headers['content-length'] ?? '', 10);
    if (Number.isFinite(declaredLength) && declaredLength > config.maxBufferBytes) {
      proxyStreamingRequest(req, res, []);
      return;
    }

    const chunks = [];
    let totalBytes = 0;
    let switchedToStream = false;
    let finished = false;

    const onData = (chunk) => {
      if (finished || switchedToStream) {
        return;
      }
      chunks.push(chunk);
      totalBytes += chunk.length;

      if (totalBytes > config.maxBufferBytes) {
        switchedToStream = true;
        req.pause();
        req.off('data', onData);
        req.off('end', onEnd);
        req.off('error', onError);
        proxyStreamingRequest(req, res, chunks);
        req.resume();
      }
    };

    const onEnd = () => {
      if (finished || switchedToStream) {
        return;
      }
      finished = true;
      const bodyBuffer = totalBytes > 0 ? Buffer.concat(chunks, totalBytes) : null;
      proxyBufferedRequest(req, res, bodyBuffer);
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
    socket.setTimeout(0);
    activeSockets.add(socket);

    let clientClosed = false;
    let retryTimer = null;
    let activeUpstream = null;

    const cleanupTimer = () => {
      if (retryTimer !== null) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
    };

    socket.on('close', () => {
      clientClosed = true;
      activeSockets.delete(socket);
      cleanupTimer();
      if (activeUpstream && !activeUpstream.destroyed) {
        activeUpstream.destroy();
      }
    });

    socket.on('error', () => {
      clientClosed = true;
      cleanupTimer();
      if (activeUpstream && !activeUpstream.destroyed) {
        activeUpstream.destroy();
      }
    });

    const failUpgrade = () => {
      cleanupTimer();
      if (!socket.destroyed && socket.writable) {
        socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n', () => {
          if (!socket.destroyed) {
            socket.destroy();
          }
        });
      } else if (!socket.destroyed) {
        socket.destroy();
      }
    };

    const attempt = () => {
      if (clientClosed || socket.destroyed) {
        return;
      }

      let connected = false;
      let settled = false;

      const upstreamSocket = net.connect({
        host: config.upstreamHost,
        port: config.upstreamPort,
      });

      activeUpstream = upstreamSocket;

      upstreamSocket.on('connect', () => {
        connected = true;
        settled = true;

        if (clientClosed || socket.destroyed) {
          upstreamSocket.destroy();
          return;
        }

        upstreamSocket.setTimeout(0);
        upstreamSocket.write(buildRawUpgradeRequest(req));
        if (head && head.length > 0) {
          upstreamSocket.write(head);
        }

        socket.pipe(upstreamSocket);
        upstreamSocket.pipe(socket);
      });

      upstreamSocket.on('error', (err) => {
        if (connected) {
          if (!socket.destroyed) {
            socket.destroy();
          }
          return;
        }
        if (settled) {
          return;
        }
        settled = true;

        if (clientClosed || socket.destroyed) {
          return;
        }

        if (isRetryableError(err)) {
          const remainingMs = deadline - Date.now();
          if (remainingMs > 0) {
            const delayMs = Math.min(config.retryIntervalMs, remainingMs);
            retryTimer = setTimeout(() => {
              retryTimer = null;
              attempt();
            }, delayMs);
            return;
          }
        }

        failUpgrade();
      });

      upstreamSocket.on('close', () => {
        if (connected && !socket.destroyed) {
          socket.destroy();
        }
      });
    };

    attempt();
  }

  const server = http.createServer(handleHttpRequest);
  server.requestTimeout = 0;
  server.on('upgrade', handleUpgrade);

  function listen(port = config.listenPort, host = config.listenHost) {
    return new Promise((resolve, reject) => {
      const onError = (err) => {
        server.off('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        server.off('error', onError);
        resolve(server.address());
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(port, host);
    });
  }

  function close() {
    return new Promise((resolve, reject) => {
      for (const socket of activeSockets) {
        if (!socket.destroyed) {
          socket.destroy();
        }
      }
      activeSockets.clear();
      server.close((err) => {
        if (err) {
          reject(err);
        } else {
          resolve();
        }
      });
      if (typeof server.closeIdleConnections === 'function') {
        server.closeIdleConnections();
      }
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
    if (shuttingDown) {
      return;
    }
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
