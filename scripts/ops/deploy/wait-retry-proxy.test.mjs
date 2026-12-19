import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { test } from 'node:test';
import { createWaitRetryProxy } from './wait-retry-proxy.mjs';

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function listenServer(server, port = 0, host = '127.0.0.1') {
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

function closeServer(server) {
  return new Promise((resolve, reject) => {
    server.close((err) => {
      if (err) {
        reject(err);
      } else {
        resolve();
      }
    });
    if (typeof server.closeAllConnections === 'function') {
      server.closeAllConnections();
    }
  });
}

async function allocateUnusedPort() {
  const temp = net.createServer();
  await listenServer(temp, 0, '127.0.0.1');
  const address = temp.address();
  await closeServer(temp);
  return address.port;
}

function httpRequest({ port, method = 'GET', path = '/', headers = {}, body }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method,
        path,
        headers,
        agent: false,
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', reject);
    if (body !== undefined) {
      req.end(body);
    } else {
      req.end();
    }
  });
}

test('GET during upstream restart: 20/20 concurrent requests succeed after 300ms outage', async () => {
  const makeUpstream = () =>
    http.createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: true,
          url: req.url,
          forwardedFor: req.headers['x-forwarded-for'],
          forwardedProto: req.headers['x-forwarded-proto'],
        }),
      );
    });

  let upstream = makeUpstream();
  const { port: upstreamPort } = await listenServer(upstream);

  const proxy = createWaitRetryProxy({
    listenHost: '127.0.0.1',
    listenPort: 0,
    upstreamHost: '127.0.0.1',
    upstreamPort,
    retryTimeoutMs: 5000,
    retryIntervalMs: 25,
  });
  const { port: proxyPort } = await proxy.listen();

  try {
    await closeServer(upstream);

    const startedAt = Date.now();
    const requests = Array.from({ length: 20 }, (_, index) =>
      httpRequest({ port: proxyPort, path: `/health?req=${index}` }),
    );

    await delay(300);
    upstream = makeUpstream();
    await listenServer(upstream, upstreamPort);

    const responses = await Promise.all(requests);
    const elapsedMs = Date.now() - startedAt;

    assert.equal(responses.length, 20);
    for (let i = 0; i < responses.length; i += 1) {
      assert.equal(responses[i].statusCode, 200);
      const parsed = JSON.parse(responses[i].body);
      assert.equal(parsed.ok, true);
      assert.equal(parsed.url, `/health?req=${i}`);
      assert.equal(parsed.forwardedProto, 'http');
      assert.ok(parsed.forwardedFor);
    }
    assert.ok(
      elapsedMs > 150,
      `Expected requests to wait during outage (>150ms), got ${elapsedMs}ms`,
    );
  } finally {
    await proxy.close();
    await closeServer(upstream).catch(() => {});
  }
});

test('POST with JSON body during upstream restart preserves exact body and returns 200', async () => {
  const upstreamPort = await allocateUnusedPort();
  const proxy = createWaitRetryProxy({
    listenHost: '127.0.0.1',
    listenPort: 0,
    upstreamHost: '127.0.0.1',
    upstreamPort,
    retryTimeoutMs: 5000,
    retryIntervalMs: 25,
  });
  const { port: proxyPort } = await proxy.listen();

  let receivedBody = null;
  const upstream = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      receivedBody = Buffer.concat(chunks).toString('utf8');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ received: JSON.parse(receivedBody) }));
    });
  });

  try {
    const payload = {
      action: 'sync',
      items: [1, 2, 3],
      nested: { source: 'cairn-proxy-test', ok: true },
    };
    const serialized = JSON.stringify(payload);

    const responsePromise = httpRequest({
      port: proxyPort,
      method: 'POST',
      path: '/api/events',
      headers: {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(serialized),
      },
      body: serialized,
    });

    await delay(250);
    await listenServer(upstream, upstreamPort);

    const response = await responsePromise;
    assert.equal(response.statusCode, 200);
    assert.equal(receivedBody, serialized);
    assert.deepEqual(JSON.parse(response.body), { received: payload });
  } finally {
    await proxy.close();
    await closeServer(upstream).catch(() => {});
  }
});

test('SSE streaming passthrough delivers chunks incrementally before stream ends', async () => {
  let releaseSecondChunk;
  const secondChunkGate = new Promise((resolve) => {
    releaseSecondChunk = resolve;
  });

  const upstream = http.createServer(async (_req, res) => {
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
    });
    res.flushHeaders();
    res.write('data: event-1\n\n');
    await secondChunkGate;
    res.write('data: event-2\n\n');
    res.end();
  });

  const { port: upstreamPort } = await listenServer(upstream);
  const proxy = createWaitRetryProxy({
    listenHost: '127.0.0.1',
    listenPort: 0,
    upstreamHost: '127.0.0.1',
    upstreamPort,
    retryTimeoutMs: 5000,
    retryIntervalMs: 25,
  });
  const { port: proxyPort } = await proxy.listen();

  try {
    const result = await new Promise((resolve, reject) => {
      let receivedFirstBeforeEnd = false;
      let streamEnded = false;
      let fullText = '';

      const req = http.request(
        {
          host: '127.0.0.1',
          port: proxyPort,
          method: 'GET',
          path: '/sse',
          agent: false,
        },
        (res) => {
          assert.equal(res.statusCode, 200);
          assert.ok(res.headers['content-type'].includes('text/event-stream'));

          res.on('data', (chunk) => {
            fullText += chunk.toString('utf8');
            if (!receivedFirstBeforeEnd && fullText.includes('data: event-1')) {
              receivedFirstBeforeEnd = !streamEnded;
              releaseSecondChunk();
            }
          });

          res.on('end', () => {
            streamEnded = true;
            resolve({ receivedFirstBeforeEnd, fullText });
          });
        },
      );
      req.on('error', reject);
      req.end();
    });

    assert.equal(result.receivedFirstBeforeEnd, true);
    assert.ok(result.fullText.includes('data: event-1\n\n'));
    assert.ok(result.fullText.includes('data: event-2\n\n'));
  } finally {
    releaseSecondChunk();
    await proxy.close();
    await closeServer(upstream).catch(() => {});
  }
});

test('WebSocket / Upgrade during upstream restart returns 101 and echoes bidirectionally', async () => {
  const upstreamPort = await allocateUnusedPort();
  const proxy = createWaitRetryProxy({
    listenHost: '127.0.0.1',
    listenPort: 0,
    upstreamHost: '127.0.0.1',
    upstreamPort,
    retryTimeoutMs: 5000,
    retryIntervalMs: 25,
  });
  const { port: proxyPort } = await proxy.listen();

  const upstreamSockets = new Set();
  const upstream = http.createServer();
  upstream.on('upgrade', (_req, socket, head) => {
    upstreamSockets.add(socket);
    socket.on('close', () => upstreamSockets.delete(socket));
    const responseHeaders = [
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
    ].join('\r\n');
    socket.write(`${responseHeaders}\r\n\r\n`);
    if (head.length > 0) {
      socket.write(head);
    }
    socket.on('data', (chunk) => {
      socket.write(chunk);
    });
  });

  try {
    const client = net.connect({ host: '127.0.0.1', port: proxyPort });

    const upgradeAndEcho = new Promise((resolve, reject) => {
      let buffer = '';
      let upgraded = false;
      let echoed = '';

      client.on('error', reject);
      client.on('connect', () => {
        const requestHeaders = [
          'GET /ws HTTP/1.1',
          `Host: 127.0.0.1:${proxyPort}`,
          'Upgrade: websocket',
          'Connection: Upgrade',
          `Sec-WebSocket-Key: ${Buffer.from('the sample nonce').toString('base64')}`,
          'Sec-WebSocket-Version: 13',
        ].join('\r\n');
        client.write(`${requestHeaders}\r\n\r\n`);
      });

      client.on('data', (chunk) => {
        const text = chunk.toString('utf8');
        if (!upgraded) {
          buffer += text;
          const headerEnd = buffer.indexOf('\r\n\r\n');
          if (headerEnd !== -1) {
            upgraded = true;
            const headerBlock = buffer.slice(0, headerEnd);
            const remainder = buffer.slice(headerEnd + 4);
            assert.ok(headerBlock.startsWith('HTTP/1.1 101 Switching Protocols'));
            echoed += remainder;
            client.write('hello-bidirectional-echo');
          }
          return;
        }

        echoed += text;
        if (echoed.includes('hello-bidirectional-echo')) {
          client.end();
          resolve(echoed);
        }
      });
    });

    await delay(250);
    await listenServer(upstream, upstreamPort);

    const echoed = await upgradeAndEcho;
    assert.ok(echoed.includes('hello-bidirectional-echo'));
  } finally {
    for (const sock of upstreamSockets) {
      sock.destroy();
    }
    await proxy.close();
    await closeServer(upstream).catch(() => {});
  }
});

test('Timeout returns 503 when upstream stays down past retryTimeoutMs', async () => {
  const upstreamPort = await allocateUnusedPort();
  const proxy = createWaitRetryProxy({
    listenHost: '127.0.0.1',
    listenPort: 0,
    upstreamHost: '127.0.0.1',
    upstreamPort,
    retryTimeoutMs: 250,
    retryIntervalMs: 25,
  });
  const { port: proxyPort } = await proxy.listen();

  try {
    const response = await httpRequest({ port: proxyPort, path: '/health' });
    assert.equal(response.statusCode, 503);
    assert.deepEqual(JSON.parse(response.body), {
      error: 'upstream_unavailable',
    });
  } finally {
    await proxy.close();
  }
});
