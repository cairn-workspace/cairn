import { describe, expect, test } from 'vitest';
import {
  generateStaticKeypair,
  NoiseHttpTunnelClient,
  NoiseHttpTunnelServer,
  NoiseNKInitiator,
  NoiseNKResponder,
  type NoiseTransportSession,
} from '../src/node/index.js';

function createHandshakePair(): {
  clientSession: NoiseTransportSession;
  serverSession: NoiseTransportSession;
} {
  const responderKeys = generateStaticKeypair();
  const initiator = new NoiseNKInitiator(responderKeys.publicKey);
  const responder = new NoiseNKResponder(responderKeys);
  const msg1 = initiator.writeMessage1();
  responder.readMessage1(msg1);
  const msg2 = responder.writeMessage2();
  initiator.readMessage2(msg2);
  return {
    clientSession: initiator.split(),
    serverSession: responder.split(),
  };
}

describe('Noise_NK multiplexed HTTP and SSE tunnel (#7225)', () => {
  test('carries concurrent HTTP requests inside opaque Noise_NK frames', async () => {
    const { clientSession, serverSession } = createHandshakePair();
    const wireFrames: Uint8Array[] = [];
    let client!: NoiseHttpTunnelClient;
    const server = new NoiseHttpTunnelServer(
      serverSession,
      (frame) => {
        wireFrames.push(frame);
        client.onFrame(frame);
      },
      async (req) => {
        const url = new URL(req.url);
        const body = req.method === 'POST' ? await req.text() : '';
        return new Response(JSON.stringify({ method: req.method, path: url.pathname, body }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    );
    client = new NoiseHttpTunnelClient(clientSession, (frame) => {
      wireFrames.push(frame);
      server.onFrame(frame);
    });

    const [resA, resB] = await Promise.all([
      client.fetch('/api/secret-alpha'),
      client.fetch('/api/secret-beta', { method: 'POST', body: 'top-secret-payload' }),
    ]);

    expect(resA.status).toBe(200);
    expect(await resA.json()).toEqual({ method: 'GET', path: '/api/secret-alpha', body: '' });
    expect(resB.status).toBe(200);
    expect(await resB.json()).toEqual({
      method: 'POST',
      path: '/api/secret-beta',
      body: 'top-secret-payload',
    });

    const allWireText = wireFrames.map((f) => Buffer.from(f).toString('utf8')).join('\n');
    expect(allWireText).not.toContain('secret-alpha');
    expect(allWireText).not.toContain('top-secret-payload');
  });

  test('streams SSE chunks incrementally and propagates stream cancellation', async () => {
    const { clientSession, serverSession } = createHandshakePair();
    let releaseSecondChunk!: () => void;
    const secondChunkGate = new Promise<void>((resolve) => {
      releaseSecondChunk = resolve;
    });
    let serverAborted = false;

    let client!: NoiseHttpTunnelClient;
    const server = new NoiseHttpTunnelServer(
      serverSession,
      (frame) => client.onFrame(frame),
      async (req) => {
        const encoder = new TextEncoder();
        const stream = new ReadableStream<Uint8Array>({
          async start(controller) {
            req.signal.addEventListener('abort', () => {
              serverAborted = true;
              try {
                controller.close();
              } catch {}
            });
            controller.enqueue(encoder.encode('data: chunk-1\n\n'));
            await secondChunkGate;
            if (!req.signal.aborted) {
              controller.enqueue(encoder.encode('data: chunk-2\n\n'));
              controller.close();
            }
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        });
      },
    );
    client = new NoiseHttpTunnelClient(clientSession, (frame) => server.onFrame(frame));

    const ac = new AbortController();
    const res = await client.fetch('/api/stream', { signal: ac.signal });
    const reader = res.body?.getReader();
    expect(reader).toBeDefined();
    const first = await reader?.read();
    expect(first).toBeDefined();
    expect(new TextDecoder().decode(first?.value)).toBe('data: chunk-1\n\n');

    ac.abort();
    releaseSecondChunk();
    await new Promise((r) => setTimeout(r, 20));
    expect(serverAborted).toBe(true);
  });

  test('transfers >150 KB binary payloads intact and recovers cleanly from NoiseReplayError via rehandshake', async () => {
    const { clientSession, serverSession } = createHandshakePair();
    const clientSentFrames: Uint8Array[] = [];
    const serverReasons: string[] = [];
    let client!: NoiseHttpTunnelClient;
    const server = new NoiseHttpTunnelServer(
      serverSession,
      (frame) => client.onFrame(frame),
      async (req) => {
        const bytes = new Uint8Array(await req.arrayBuffer());
        return new Response(bytes, { status: 200 });
      },
      {
        onRehandshakeRequired: (reason) => serverReasons.push(reason),
      },
    );
    client = new NoiseHttpTunnelClient(clientSession, (frame) => {
      clientSentFrames.push(frame);
      server.onFrame(frame);
    });

    const large = new Uint8Array(160_000);
    for (let i = 0; i < large.length; i += 1) large[i] = i % 251;
    const res = await client.fetch('/api/upload', { method: 'POST', body: large });
    const echoed = new Uint8Array(await res.arrayBuffer());
    expect(echoed.length).toBe(large.length);
    expect(Buffer.compare(Buffer.from(echoed), Buffer.from(large))).toBe(0);

    const firstFrame = clientSentFrames[0];
    expect(firstFrame).toBeDefined();
    if (firstFrame) server.onFrame(firstFrame);
    expect(serverReasons).toContain('replay_error');

    const fresh = createHandshakePair();
    client.replaceSession(fresh.clientSession);
    server.replaceSession(fresh.serverSession);
    const afterRes = await client.fetch('/api/after-rehandshake', { method: 'POST', body: 'ok' });
    expect(await afterRes.text()).toBe('ok');
  });

  test('revoke tears down in-flight requests and rejects subsequent traffic', async () => {
    const { clientSession, serverSession } = createHandshakePair();
    let client!: NoiseHttpTunnelClient;
    const server = new NoiseHttpTunnelServer(
      serverSession,
      (frame) => client.onFrame(frame),
      async () => new Promise<Response>(() => {}),
    );
    client = new NoiseHttpTunnelClient(clientSession, (frame) => server.onFrame(frame));

    const pending = client.fetch('/api/hang');
    server.revoke('device_revoked');
    await expect(pending).rejects.toThrow(/revoked/i);
    await expect(client.fetch('/api/after-revoke')).rejects.toThrow(/revoked/i);
  });
});
