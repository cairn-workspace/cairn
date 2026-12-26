import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BROWSER_AUTH_HEADER } from '@cairn/shared';
import { parseRelayPairingLink } from '@cairn/shared/e2ee-relay';
import { NoiseHttpTunnelClient, NoiseNKInitiator } from '@cairn/shared/node';

const toBase64Url = (b: Uint8Array) => Buffer.from(b).toString('base64url');
const fromBase64Url = (s: string) => new Uint8Array(Buffer.from(s, 'base64url'));

import { afterEach, describe, expect, test } from 'vitest';
import {
  createE2eeRelayBridge,
  loadOrCreateRelayKeyPair,
  type RelaySocketLike,
  relayKeyPathOf,
  relayRoomIdOf,
} from '../src/services/machines/e2ee-relay-bridge.js';
import { bootServer } from './helpers.js';

const OWNER = 'owner-secret-token-7225';
const ownerHeaders = { authorization: `Bearer ${OWNER}` };
const disposables: Array<() => void> = [];

afterEach(() => {
  while (disposables.length > 0) disposables.pop()?.();
});

class MockRelaySocket implements RelaySocketLike {
  readyState = 1;
  private msgFns: Array<(d: Uint8Array) => void> = [];
  private closeFns: Array<(code: number, reason: string) => void> = [];
  constructor(private readonly onSend: (d: Uint8Array) => void) {}
  send(data: Uint8Array): void {
    if (this.readyState !== 1) throw new Error('socket closed');
    this.onSend(data);
  }
  close(code = 1000, reason = ''): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    for (const fn of this.closeFns) fn(code, reason);
  }
  onMessage(fn: (d: Uint8Array) => void): void {
    this.msgFns.push(fn);
  }
  onClose(fn: (code: number, reason: string) => void): void {
    this.closeFns.push(fn);
  }
  emitMessage(d: Uint8Array): void {
    if (this.readyState === 1) for (const fn of this.msgFns) fn(d);
  }
}

class InMemoryBlindRelay {
  hostSocket: MockRelaySocket | null = null;
  observedPayloads: Uint8Array[] = [];
  connectCount = 0;
  onHostFrame: ((frame: Uint8Array) => void) | null = null;

  createHostSocket = (): RelaySocketLike => {
    this.connectCount += 1;
    this.hostSocket = new MockRelaySocket((frame) => {
      this.observedPayloads.push(new Uint8Array(frame));
      this.onHostFrame?.(new Uint8Array(frame));
    });
    return this.hostSocket;
  };

  sendFromClient(frame: Uint8Array): void {
    this.observedPayloads.push(new Uint8Array(frame));
    this.hostSocket?.emitMessage(new Uint8Array(frame));
  }

  containsPlaintext(needle: string): boolean {
    const bytes = Buffer.from(needle, 'utf8');
    return this.observedPayloads.some((p) => Buffer.from(p).includes(bytes));
  }
}

function handshakeOverRelay(relay: InMemoryBlindRelay, pubB64: string): NoiseHttpTunnelClient {
  const initiator = new NoiseNKInitiator(fromBase64Url(pubB64));
  let reply: Uint8Array | null = null;
  relay.onHostFrame = (frame) => {
    reply = frame;
  };
  relay.sendFromClient(initiator.writeMessage1());
  expect(reply).not.toBeNull();
  initiator.readMessage2(reply!);
  const session = initiator.split();
  const client = new NoiseHttpTunnelClient(session, (wire) => relay.sendFromClient(wire));
  relay.onHostFrame = (frame) => client.onFrame(frame);
  return client;
}

describe('E2EE Noise_NK blind relay bridge', () => {
  test('persists responder keypair across restarts with 0600 permissions', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cairn-relay-key-'));
    disposables.push(() => rmSync(dir, { recursive: true, force: true }));
    const keyPath = relayKeyPathOf(dir);
    const first = loadOrCreateRelayKeyPair(keyPath);
    const second = loadOrCreateRelayKeyPair(keyPath);
    expect(toBase64Url(first.publicKey)).toBe(toBase64Url(second.publicKey));
    expect(toBase64Url(first.privateKey)).toBe(toBase64Url(second.privateKey));
    expect(statSync(keyPath).mode & 0o777).toBe(0o600);
  });

  test('POST /api/remote/pairing exposes responderPublicKey, roomId, pairingLink, and relayDisabled', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cairn-relay-pair-'));
    disposables.push(() => rmSync(dir, { recursive: true, force: true }));
    const prev = process.env.CAIRN_RELAY_URL;
    disposables.push(() => {
      if (prev === undefined) delete process.env.CAIRN_RELAY_URL;
      else process.env.CAIRN_RELAY_URL = prev;
    });
    process.env.CAIRN_RELAY_URL = 'wss://relay.cairne.org/v1';
    const s = bootServer({ authToken: OWNER });
    disposables.push(() => s.dispose());
    const roomId = relayRoomIdOf(s.ctx.remote!.environmentId);
    const bridge = createE2eeRelayBridge({
      relayUrl: 'wss://relay.cairne.org/v1',
      roomId,
      keyPair: loadOrCreateRelayKeyPair(relayKeyPathOf(dir)),
      handler: (req) => Promise.resolve(s.app.fetch(req)),
    });
    s.ctx.relayBridge = bridge;

    const resOn = await s.app.request('/api/remote/pairing', {
      method: 'POST',
      headers: ownerHeaders,
    });
    expect(resOn.status).toBe(201);
    const bodyOn = (await resOn.json()) as Record<string, unknown>;
    expect(bodyOn.roomId).toBe(roomId);
    expect(bodyOn.responderPublicKey).toBe(bridge.responderPublicKey);
    expect(parseRelayPairingLink(String(bodyOn.pairingLink ?? ''))).toEqual({
      relayUrl: 'wss://relay.cairne.org/v1',
      roomId,
      responderPublicKey: bridge.responderPublicKey,
      environmentId: bodyOn.environmentId,
      code: bodyOn.code,
    });

    process.env.CAIRN_RELAY_URL = 'off';
    const resOff = await s.app.request('/api/remote/pairing', {
      method: 'POST',
      headers: ownerHeaders,
    });
    const bodyOff = (await resOff.json()) as Record<string, unknown>;
    expect(bodyOff.relayUrl).toBeUndefined();
    expect(bodyOff.pairingLink).toBeUndefined();
    expect(bodyOff.relayDisabled).toBe(true);
  });

  test('tunnels HTTP, >65KB payload, and SSE over blind relay without plaintext leakage', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cairn-relay-e2e-'));
    disposables.push(() => rmSync(dir, { recursive: true, force: true }));
    const s = bootServer({ authToken: OWNER });
    disposables.push(() => s.dispose());
    const relay = new InMemoryBlindRelay();
    const bridge = createE2eeRelayBridge({
      relayUrl: 'wss://relay.cairne.org/v1',
      roomId: relayRoomIdOf(s.ctx.remote!.environmentId),
      keyPair: loadOrCreateRelayKeyPair(relayKeyPathOf(dir)),
      connectSocket: relay.createHostSocket,
      handler: async (req) => {
        const pathname = new URL(req.url).pathname;
        if (pathname === '/api/test/echo-large') {
          const text = await req.text();
          return Response.json({ bytes: text.length, tail: text.slice(-8) });
        }
        if (pathname === '/api/test/sse') {
          const enc = new TextEncoder();
          const stream = new ReadableStream<Uint8Array>({
            start(c) {
              c.enqueue(enc.encode('event: hello\ndata: {"seq":1}\n\n'));
              c.enqueue(enc.encode('event: delta\ndata: {"text":"secret-stream-chunk"}\n\n'));
              c.close();
            },
          });
          return new Response(stream, { headers: { 'content-type': 'text/event-stream' } });
        }
        return s.app.fetch(req);
      },
    });
    disposables.push(() => bridge.stop());
    bridge.start();

    const client = handshakeOverRelay(relay, bridge.responderPublicKey);
    const descRes = await client.fetch('/api/remote/descriptor', { headers: ownerHeaders });
    expect(descRes.status).toBe(200);
    expect(((await descRes.json()) as { environmentId: string }).environmentId).toBe(
      s.ctx.remote!.environmentId,
    );

    const largeRes = await client.fetch('/api/test/echo-large', {
      method: 'POST',
      headers: { ...ownerHeaders, 'content-type': 'text/plain' },
      body: 'Z'.repeat(80 * 1024),
    });
    expect(await largeRes.json()).toEqual({ bytes: 80 * 1024, tail: 'ZZZZZZZZ' });

    const sseRes = await client.fetch('/api/test/sse', { headers: ownerHeaders });
    expect(await sseRes.text()).toContain('secret-stream-chunk');
    expect(relay.containsPlaintext(OWNER)).toBe(false);
    expect(relay.containsPlaintext('/api/remote/descriptor')).toBe(false);
    expect(relay.containsPlaintext('secret-stream-chunk')).toBe(false);
    expect(relay.containsPlaintext('ZZZZZZZZ')).toBe(false);
  });

  test('recovers via re-handshake after replay error and 1013 close, and kicks on device revoke', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cairn-relay-recover-'));
    disposables.push(() => rmSync(dir, { recursive: true, force: true }));
    const s = bootServer({ authToken: OWNER });
    disposables.push(() => s.dispose());
    const relay = new InMemoryBlindRelay();
    let rehandshakes = 0;
    const bridge = createE2eeRelayBridge({
      relayUrl: 'wss://relay.cairne.org/v1',
      roomId: relayRoomIdOf(s.ctx.remote!.environmentId),
      keyPair: loadOrCreateRelayKeyPair(relayKeyPathOf(dir)),
      connectSocket: relay.createHostSocket,
      reconnectDelayMs: 5,
      onRehandshake: () => {
        rehandshakes += 1;
      },
      handler: (req) => Promise.resolve(s.app.fetch(req)),
    });
    disposables.push(() => bridge.stop());
    s.ctx.relayBridge = bridge;
    bridge.start();

    const firstClient = handshakeOverRelay(relay, bridge.responderPublicKey);
    const captured: Uint8Array[] = [];
    const origSend = relay.sendFromClient.bind(relay);
    relay.sendFromClient = (frame: Uint8Array) => {
      captured.push(new Uint8Array(frame));
      origSend(frame);
    };
    expect(
      (await firstClient.fetch('/api/remote/descriptor', { headers: ownerHeaders })).status,
    ).toBe(200);
    relay.sendFromClient = origSend;
    relay.sendFromClient(captured[0]!);
    expect(rehandshakes).toBe(1);

    const secondClient = handshakeOverRelay(relay, bridge.responderPublicKey);
    expect(
      (await secondClient.fetch('/api/remote/descriptor', { headers: ownerHeaders })).status,
    ).toBe(200);

    relay.hostSocket?.close(1013, 'Peer backpressure limit exceeded');
    await new Promise((r) => setTimeout(r, 25));
    expect(relay.connectCount).toBeGreaterThanOrEqual(2);

    const issued = (await (
      await s.app.request('/api/remote/pairing', { method: 'POST', headers: ownerHeaders })
    ).json()) as { code: string };
    const paired = (await (
      await s.app.request('/api/remote/pair', {
        method: 'POST',
        headers: { 'content-type': 'application/json', [BROWSER_AUTH_HEADER]: '1' },
        body: JSON.stringify({ code: issued.code, name: 'iPhone 16' }),
      })
    ).json()) as { deviceId: string; token: string };

    const thirdClient = handshakeOverRelay(relay, bridge.responderPublicKey);
    expect(
      (
        await thirdClient.fetch('/api/remote/descriptor', {
          headers: { authorization: `Bearer ${paired.token}` },
        })
      ).status,
    ).toBe(200);

    expect(
      (
        await s.app.request(`/api/remote/devices/${paired.deviceId}`, {
          method: 'DELETE',
          headers: ownerHeaders,
        })
      ).status,
    ).toBe(204);

    await expect(
      thirdClient.fetch('/api/remote/descriptor', {
        headers: { authorization: `Bearer ${paired.token}` },
      }),
    ).rejects.toThrow(/revoked/i);
  });
});
