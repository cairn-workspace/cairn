import { describe, expect, it, vi } from 'vitest';
import {
  NoiseHttpTunnelClient,
  type NoiseHttpTunnelOptions,
  NoiseHttpTunnelServer,
} from '../src/node/e2ee-relay/http-tunnel.js';
import {
  generateStaticKeypair,
  NoiseNKInitiator,
  NoiseNKResponder,
  type NoiseTransportSession,
} from '../src/node/e2ee-relay/noise-nk.js';

function createNoiseSessionPair(): {
  clientSession: NoiseTransportSession;
  serverSession: NoiseTransportSession;
} {
  const responderStatic = generateStaticKeypair();
  const initiator = new NoiseNKInitiator(responderStatic.publicKey);
  const responder = new NoiseNKResponder(responderStatic);
  const msg1 = initiator.writeMessage1();
  responder.readMessage1(msg1);
  const msg2 = responder.writeMessage2();
  initiator.readMessage2(msg2);
  return { clientSession: initiator.split(), serverSession: responder.split() };
}

function createTunnelPair(
  handler: (req: Request) => Promise<Response>,
  clientOpts: NoiseHttpTunnelOptions = {},
  serverOpts: NoiseHttpTunnelOptions = {},
): {
  client: NoiseHttpTunnelClient;
  server: NoiseHttpTunnelServer;
  clientFrames: Uint8Array[];
  serverFrames: Uint8Array[];
} {
  const { clientSession, serverSession } = createNoiseSessionPair();
  const clientFrames: Uint8Array[] = [];
  const serverFrames: Uint8Array[] = [];
  let server!: NoiseHttpTunnelServer;
  let client!: NoiseHttpTunnelClient;

  client = new NoiseHttpTunnelClient(
    clientSession,
    (frame) => {
      clientFrames.push(frame);
      server.onFrame(frame);
    },
    clientOpts,
  );
  server = new NoiseHttpTunnelServer(
    serverSession,
    (frame) => {
      serverFrames.push(frame);
      client.onFrame(frame);
    },
    handler,
    serverOpts,
  );
  return { client, server, clientFrames, serverFrames };
}

describe('NoiseHttpTunnelClient and NoiseHttpTunnelServer', () => {
  it('round-trips GET, POST with multi-chunk (>48KB) bodies, headers, and 204 responses', async () => {
    const { client } = createTunnelPair(async (req) => {
      const url = new URL(req.url);
      if (url.pathname === '/empty') return new Response(null, { status: 204 });
      const body = await req.arrayBuffer();
      return new Response(body, {
        status: 201,
        headers: { 'x-echo-method': req.method, 'x-echo-hdr': req.headers.get('x-test') ?? '' },
      });
    });

    const res204 = await client.fetch('/empty');
    expect(res204.status).toBe(204);

    const large = new Uint8Array(110 * 1024);
    for (let i = 0; i < large.length; i++) large[i] = i % 251;
    const resPost = await client.fetch('echo', {
      method: 'POST',
      headers: { 'x-test': 'hello-noise' },
      body: large,
    });
    expect(resPost.status).toBe(201);
    expect(resPost.headers.get('x-echo-method')).toBe('POST');
    expect(resPost.headers.get('x-echo-hdr')).toBe('hello-noise');
    const echoed = new Uint8Array(await resPost.arrayBuffer());
    expect(echoed).toEqual(large);

    const strRes = await client.fetch('/str', { method: 'PUT', body: 'plain-text' });
    expect(await strRes.text()).toBe('plain-text');
  });

  it('propagates handler errors as rejected fetch promises', async () => {
    const { client } = createTunnelPair(async () => {
      throw new Error('upstream exploded');
    });
    await expect(client.fetch('/boom')).rejects.toThrow('handler_error: upstream exploded');
  });

  it('handles pre-aborted and in-flight client AbortSignal and aborts server request', async () => {
    let serverAborted = false;
    let markEntered: (() => void) | undefined;
    const entered = new Promise<void>((resolve) => {
      markEntered = resolve;
    });
    const { client } = createTunnelPair(
      (req) =>
        new Promise<Response>((_resolve, reject) => {
          markEntered?.();
          req.signal.addEventListener('abort', () => {
            serverAborted = true;
            reject(new Error('aborted'));
          });
        }),
    );

    const pre = new AbortController();
    pre.abort();
    await expect(client.fetch('/pre', { signal: pre.signal })).rejects.toThrow(
      'The operation was aborted',
    );

    const mid = new AbortController();
    const pending = client.fetch('/slow', { signal: mid.signal });
    await entered;
    mid.abort();
    await expect(pending).rejects.toThrow('The operation was aborted');
    expect(serverAborted).toBe(true);
  });

  it('cancels server stream when client response reader cancels', async () => {
    let serverAborted = false;
    const { client } = createTunnelPair(async (req) => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('chunk-1'));
          req.signal.addEventListener('abort', () => {
            serverAborted = true;
            try {
              controller.close();
            } catch {}
          });
        },
      });
      return new Response(stream, { status: 200 });
    });

    const res = await client.fetch('/stream');
    const reader = res.body?.getReader();
    expect(reader).toBeDefined();
    const first = await reader?.read();
    expect(new TextDecoder().decode(first?.value)).toBe('chunk-1');
    await reader?.cancel();
    expect(serverAborted).toBe(true);
  });

  it('signals rehandshake on replay errors and supports replaceSession rotation', async () => {
    const clientRehandshake = vi.fn();
    const serverRehandshake = vi.fn();
    const { client, server, clientFrames, serverFrames } = createTunnelPair(
      async () => new Response('ok'),
      { onRehandshakeRequired: clientRehandshake },
      { onRehandshakeRequired: serverRehandshake },
    );

    const res1 = await client.fetch('/ping');
    expect(await res1.text()).toBe('ok');

    const firstClientFrame = clientFrames[0];
    expect(firstClientFrame).toBeDefined();
    if (firstClientFrame) server.onFrame(firstClientFrame);
    expect(serverRehandshake).toHaveBeenCalledWith('replay_error');

    const firstServerFrame = serverFrames[0];
    expect(firstServerFrame).toBeDefined();
    if (firstServerFrame) client.onFrame(firstServerFrame);
    expect(clientRehandshake).toHaveBeenCalledWith('replay_error');

    const next = createNoiseSessionPair();
    client.replaceSession(next.clientSession);
    server.replaceSession(next.serverSession);

    const res2 = await client.fetch('/ping2');
    expect(await res2.text()).toBe('ok');
  });

  it('revokes tunnel idempotently, fails in-flight streams, and blocks future fetches', async () => {
    const clientRevoked = vi.fn();
    const serverRevoked = vi.fn();
    let serverAborted = false;
    let markEntered: (() => void) | undefined;
    const entered = new Promise<void>((resolve) => {
      markEntered = resolve;
    });
    const { client, server } = createTunnelPair(
      (req) =>
        new Promise<Response>(() => {
          markEntered?.();
          req.signal.addEventListener('abort', () => {
            serverAborted = true;
          });
        }),
      { onRevoked: clientRevoked },
      { onRevoked: serverRevoked },
    );

    const inFlight = client.fetch('/hang');
    await entered;
    server.revoke('device_removed');
    server.revoke('ignored_second');

    await expect(inFlight).rejects.toThrow('Noise tunnel revoked: device_removed');
    expect(serverAborted).toBe(true);
    expect(serverRevoked).toHaveBeenCalledTimes(1);
    expect(clientRevoked).toHaveBeenCalledWith('device_removed');

    await expect(client.fetch('/after')).rejects.toThrow('Noise tunnel revoked: device_removed');
  });
});
