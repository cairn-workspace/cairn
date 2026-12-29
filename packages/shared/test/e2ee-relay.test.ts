import { describe, expect, it } from 'vitest';
import {
  generateStaticKeypair,
  MAX_FRAME_CHUNK_BYTES,
  NOISE_PROTOCOL_NAME,
  NoiseNKInitiator,
  NoiseNKResponder,
  NoiseReplayError,
} from '../src/node/e2ee-relay/noise-nk.js';
import {
  buildHostPairingLink,
  buildRelayPairingLink,
  parseHostPairingLink,
  parseRelayPairingLink,
  relayWireMessageSchema,
} from '../src/protocol/e2ee-relay/relay-protocol.js';
import {
  buildSshTunnelArgs,
  formatSshTunnelUri,
  parseSshTunnelUri,
} from '../src/protocol/e2ee-relay/ssh-tunnel.js';
import {
  compareEndpointPriority,
  type HostTransportEndpoint,
  raceTransports,
  TransportFailoverController,
} from '../src/protocol/e2ee-relay/transport-race.js';
import { remoteHostSchema } from '../src/protocol/host-switch-schema.js';

function mustFrame(frames: Uint8Array[], idx = 0): Uint8Array {
  const f = frames[idx];
  if (!f) throw new Error(`Expected frame at index ${idx}`);
  return f;
}

function mustBytes(value: Uint8Array | null): Uint8Array {
  if (!value) throw new Error('Expected decrypted bytes');
  return value;
}

function handshakePair() {
  const responderStatic = generateStaticKeypair();
  const initiator = new NoiseNKInitiator(responderStatic.publicKey);
  const responder = new NoiseNKResponder(responderStatic);
  const msg1 = initiator.writeMessage1(new TextEncoder().encode('hello-nk'));
  const recv1 = responder.readMessage1(msg1);
  const msg2 = responder.writeMessage2(new TextEncoder().encode('ack-nk'));
  const recv2 = initiator.readMessage2(msg2);
  return {
    responderStatic,
    recv1,
    recv2,
    clientSession: initiator.split(),
    serverSession: responder.split(),
  };
}

describe('Noise_NK_25519_ChaChaPoly_SHA256 E2EE Relay', () => {
  it('completes Noise_NK handshake and exchanges authenticated payloads', () => {
    expect(NOISE_PROTOCOL_NAME).toBe('Noise_NK_25519_ChaChaPoly_SHA256');
    const { recv1, recv2, clientSession, serverSession } = handshakePair();
    expect(new TextDecoder().decode(recv1)).toBe('hello-nk');
    expect(new TextDecoder().decode(recv2)).toBe('ack-nk');
    const frames = clientSession.encryptMessage(new TextEncoder().encode('secret-cmd'));
    expect(frames).toHaveLength(1);
    expect(new TextDecoder().decode(mustBytes(serverSession.decryptFrame(mustFrame(frames))))).toBe(
      'secret-cmd',
    );
    const reply = serverSession.encryptMessage(new TextEncoder().encode('secret-ack'));
    expect(new TextDecoder().decode(mustBytes(clientSession.decryptFrame(mustFrame(reply))))).toBe(
      'secret-ack',
    );
  });

  it('rejects handshake when initiator uses wrong responder static public key', () => {
    const responderStatic = generateStaticKeypair();
    const wrongStatic = generateStaticKeypair();
    const initiator = new NoiseNKInitiator(wrongStatic.publicKey);
    const responder = new NoiseNKResponder(responderStatic);
    const msg1 = initiator.writeMessage1(new TextEncoder().encode('hello'));
    expect(() => responder.readMessage1(msg1)).toThrow();
  });

  it('rejects replayed, duplicate, and out-of-order packets with 64-bit monotonic counter', () => {
    const { clientSession, serverSession } = handshakePair();
    const f0 = mustFrame(clientSession.encryptMessage(new TextEncoder().encode('m0')));
    const f1 = mustFrame(clientSession.encryptMessage(new TextEncoder().encode('m1')));
    const f2 = mustFrame(clientSession.encryptMessage(new TextEncoder().encode('m2')));
    expect(new TextDecoder().decode(mustBytes(serverSession.decryptFrame(f0)))).toBe('m0');
    expect(() => serverSession.decryptFrame(f0)).toThrow(NoiseReplayError);
    expect(new TextDecoder().decode(mustBytes(serverSession.decryptFrame(f2)))).toBe('m2');
    expect(() => serverSession.decryptFrame(f1)).toThrow(NoiseReplayError);
  });

  it('rejects tampered ciphertext without advancing receive counter', () => {
    const { clientSession, serverSession } = handshakePair();
    const f0 = mustFrame(clientSession.encryptMessage(new TextEncoder().encode('ok')));
    const bad = new Uint8Array(f0);
    const lastIdx = bad.length - 1;
    bad[lastIdx] = (bad[lastIdx] ?? 0) ^ 0xff;
    expect(() => serverSession.decryptFrame(bad)).toThrow();
    expect(new TextDecoder().decode(mustBytes(serverSession.decryptFrame(f0)))).toBe('ok');
  });

  it('chunks and reassembles payloads larger than 65KB cleanly', () => {
    expect(MAX_FRAME_CHUNK_BYTES).toBe(65_535);
    const { clientSession, serverSession } = handshakePair();
    const large = new Uint8Array(150_000);
    for (let i = 0; i < large.length; i += 1) large[i] = i % 251;
    const frames = clientSession.encryptMessage(large);
    expect(frames.length).toBe(3);
    let out: Uint8Array | null = null;
    for (let i = 0; i < frames.length; i += 1) {
      const dec = serverSession.decryptFrame(mustFrame(frames, i));
      if (i < frames.length - 1) expect(dec).toBeNull();
      else out = dec;
    }
    expect(Buffer.compare(Buffer.from(mustBytes(out)), Buffer.from(large))).toBe(0);
  });
});

describe('Blind Relay protocol & pairing link', () => {
  it('round-trips relay pairing links without private keys', () => {
    const pub = Buffer.from(generateStaticKeypair().publicKey).toString('base64url');
    const url = buildRelayPairingLink({
      relayUrl: 'wss://relay.cairn.example/v1',
      roomId: 'room_abc123',
      responderPublicKey: pub,
      environmentId: 'env_main',
      code: 'PAIR-1234',
    });
    expect(parseRelayPairingLink(url)).toEqual({
      relayUrl: 'wss://relay.cairn.example/v1',
      roomId: 'room_abc123',
      responderPublicKey: pub,
      environmentId: 'env_main',
      code: 'PAIR-1234',
    });
  });

  it('round-trips host pairing links with and without relayUrl', () => {
    const withRelay = buildHostPairingLink({
      url: 'https://devbox.tailnet.ts.net',
      code: 'PAIR-5678',
      environmentId: 'env_local',
      relayUrl: 'wss://relay.cairn.example/v1',
    });
    expect(parseHostPairingLink(withRelay)).toEqual({
      url: 'https://devbox.tailnet.ts.net',
      code: 'PAIR-5678',
      environmentId: 'env_local',
      relayUrl: 'wss://relay.cairn.example/v1',
    });

    const withoutRelay = buildHostPairingLink({
      url: 'http://192.168.1.10:8787',
      code: 'PAIR-9999',
      environmentId: 'env_lan',
    });
    expect(parseHostPairingLink(withoutRelay)).toEqual({
      url: 'http://192.168.1.10:8787',
      code: 'PAIR-9999',
      environmentId: 'env_lan',
    });

    expect(parseHostPairingLink('cairn://pair?url=javascript:alert(1)&code=x&env=e')).toBeNull();
    expect(
      parseHostPairingLink(
        'cairn://pair?url=https://a.example&code=x&env=e&relay=https://not-ws.example',
      ),
    ).toBeNull();
  });

  it('validates blind relay wire messages', () => {
    expect(
      relayWireMessageSchema.parse({
        type: 'relay_frame',
        roomId: 'room_abc123',
        payload: Buffer.from([1, 2, 3]).toString('base64url'),
      }).type,
    ).toBe('relay_frame');
    expect(() =>
      relayWireMessageSchema.parse({ type: 'relay_frame', roomId: '', payload: 'x' }),
    ).toThrow();
  });
});

describe('SSH tunnel transport URI & OpenSSH args', () => {
  it('parses ssh:// URI and builds safe OpenSSH forwarding args', () => {
    const parsed = parseSshTunnelUri(
      'ssh://alice@devbox.example.com:2222?serverPort=8787&localPort=18787',
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(formatSshTunnelUri(parsed.value)).toBe(
      'ssh://alice@devbox.example.com:2222?serverPort=8787&localPort=18787',
    );
    const args = buildSshTunnelArgs(parsed.value);
    expect(args).toContain('127.0.0.1:18787:127.0.0.1:8787');
    expect(args.at(-2)).toBe('--');
    expect(args.at(-1)).toBe('alice@devbox.example.com');
  });

  it('rejects option-injection hosts or users starting with a dash', () => {
    expect(parseSshTunnelUri('ssh://-oProxyCommand=id@example.com').ok).toBe(false);
    expect(parseSshTunnelUri('ssh://alice@-oProxyCommand=id').ok).toBe(false);
  });
});

describe('Multi-transport Happy-Eyeballs racing & failover', () => {
  const endpoints: HostTransportEndpoint[] = [
    { kind: 'relay', url: 'wss://relay.cairn.example/v1/rooms/r1', priority: 3 },
    { kind: 'tailnet', url: 'https://devbox.tailnet.ts.net', priority: 1 },
    { kind: 'lan', url: 'http://192.168.1.42:8787', priority: 0 },
  ];

  it('sorts endpoints by priority tier', () => {
    expect([...endpoints].sort(compareEndpointPriority).map((e) => e.kind)).toEqual([
      'lan',
      'tailnet',
      'relay',
    ]);
  });

  it('prefers LAN over faster Relay within grace window', async () => {
    const res = await raceTransports(
      endpoints,
      async (ep) => {
        const delay = ep.kind === 'relay' ? 10 : ep.kind === 'lan' ? 35 : 80;
        await new Promise((r) => setTimeout(r, delay));
        return { ok: true, latencyMs: delay };
      },
      { preferHigherPriorityGraceMs: 120, timeoutMs: 500 },
    );
    expect(res.ok && res.selected.kind).toBe('lan');
  });

  it('fails over cleanly across LAN -> Tailscale -> Relay -> LAN transitions', async () => {
    let net: 'wifi' | '5g-ts' | '5g-nat' = 'wifi';
    const ctrl = new TransportFailoverController(
      endpoints,
      async (ep) => {
        if (net === 'wifi') return { ok: true, latencyMs: ep.kind === 'lan' ? 15 : 40 };
        if (net === '5g-ts') {
          return ep.kind === 'lan'
            ? { ok: false, error: 'unreachable' }
            : { ok: true, latencyMs: ep.kind === 'tailnet' ? 35 : 20 };
        }
        return ep.kind === 'relay'
          ? { ok: true, latencyMs: 25 }
          : { ok: false, error: 'unreachable' };
      },
      { preferHigherPriorityGraceMs: 80, timeoutMs: 300 },
    );
    expect((await ctrl.connect()).selected?.kind).toBe('lan');
    net = '5g-ts';
    expect((await ctrl.handleNetworkTransition()).selected?.kind).toBe('tailnet');
    net = '5g-nat';
    expect((await ctrl.handleNetworkTransition()).selected?.kind).toBe('relay');
    net = 'wifi';
    expect((await ctrl.handleNetworkTransition()).selected?.kind).toBe('lan');
  });

  it('preserves backwards compatibility on remoteHostSchema with optional endpoints', () => {
    const legacy = remoteHostSchema.parse({
      id: 'remote-devbox',
      name: 'Devbox',
      url: 'https://devbox.tailnet.ts.net',
    });
    expect(legacy.endpoints).toBeUndefined();
    const multi = remoteHostSchema.parse({
      id: 'remote-devbox',
      name: 'Devbox',
      url: 'https://devbox.tailnet.ts.net',
      endpoints,
    });
    expect(multi.endpoints).toHaveLength(3);
  });

  it('rejects malformed ssh:// URIs, invalid users, and out-of-range ports', () => {
    expect(parseSshTunnelUri('https://devbox.local').ok).toBe(false);
    expect(parseSshTunnelUri('ssh://[invalid').ok).toBe(false);
    expect(parseSshTunnelUri('ssh://bad!user@devbox.local').ok).toBe(false);
    expect(parseSshTunnelUri('ssh://alice@devbox.local?serverPort=0').ok).toBe(false);
    expect(parseSshTunnelUri('ssh://alice@devbox.local?serverPort=70000').ok).toBe(false);
    const noUser = parseSshTunnelUri('ssh://devbox.local');
    expect(noUser.ok).toBe(true);
    if (noUser.ok) {
      expect(noUser.value.user).toBeUndefined();
      expect(noUser.value.host).toBe('devbox.local');
    }
  });
});
