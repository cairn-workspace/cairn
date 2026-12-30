import { connect as tlsConnect } from 'node:tls';
import { LAN_DIRECT_PROTOCOL_PREFIX } from '@cairn/shared';
import { WebSocket } from 'undici';
import { afterEach, describe, expect, test } from 'vitest';
import {
  discoverLanDirectHosts,
  isPrivateLanIpv4,
  type LanDirectServer,
  startLanDirectServer,
} from '../src/machine/desktop/lan-direct-server.js';

const servers: LanDirectServer[] = [];
const sockets: WebSocket[] = [];

afterEach(async () => {
  for (const ws of sockets.splice(0)) {
    try {
      ws.close();
    } catch {}
  }
  for (const srv of servers.splice(0)) {
    await srv.close();
  }
});

describe('lan-direct-server', () => {
  test('classifies RFC1918 private LAN IPv4 addresses and discovers hosts', () => {
    expect(isPrivateLanIpv4('192.168.1.42')).toBe(true);
    expect(isPrivateLanIpv4('10.0.0.15')).toBe(true);
    expect(isPrivateLanIpv4('172.16.5.9')).toBe(true);
    expect(isPrivateLanIpv4('172.31.255.1')).toBe(true);
    expect(isPrivateLanIpv4('172.32.0.1')).toBe(false);
    expect(isPrivateLanIpv4('127.0.0.1')).toBe(false);
    expect(isPrivateLanIpv4('8.8.8.8')).toBe(false);
    expect(isPrivateLanIpv4('192.168.1')).toBe(false);

    const hosts = discoverLanDirectHosts({
      interfaces: {
        en0: [
          {
            address: '192.168.1.50',
            netmask: '255.255.255.0',
            family: 'IPv4',
            mac: '00:11:22:33:44:55',
            internal: false,
            cidr: '192.168.1.50/24',
          },
          {
            address: '127.0.0.1',
            netmask: '255.0.0.0',
            family: 'IPv4',
            mac: '00:00:00:00:00:00',
            internal: true,
            cidr: '127.0.0.1/8',
          },
        ],
      },
      hostname: 'macmini.local',
    });
    expect(hosts).toEqual(['192.168.1.50', 'macmini.local']);
    expect(discoverLanDirectHosts({ interfaces: {}, hostname: 'localhost' })).toEqual([]);
  });

  test('authenticates one-time channel-bound token, negotiates binary, and rejects replay/invalid tokens', async () => {
    const server = await startLanDirectServer({
      bindHost: '127.0.0.1',
      hosts: ['127.0.0.1'],
    });
    servers.push(server);

    const token = 'a'.repeat(32);
    let connectedCount = 0;
    server.registerChannel({
      id: 'ch-1',
      token,
      onConnected: (ws) => {
        connectedCount += 1;
        ws.on('message', (data) => {
          ws.send(Buffer.concat([Buffer.from('echo:'), Buffer.from(data as Buffer)]));
        });
      },
    });

    await expect(
      new Promise<void>((resolve, reject) => {
        const bad = new WebSocket(`ws://127.0.0.1:${server.port}/cairn-lan-screen/ch-1`, [
          'binary',
          `${LAN_DIRECT_PROTOCOL_PREFIX}${'b'.repeat(32)}`,
        ]);
        sockets.push(bad);
        bad.addEventListener('open', () => reject(new Error('expected 401')));
        bad.addEventListener('error', () => resolve());
      }),
    ).resolves.toBeUndefined();

    const received = await new Promise<string>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${server.port}/cairn-lan-screen/ch-1`, [
        'binary',
        `${LAN_DIRECT_PROTOCOL_PREFIX}${token}`,
      ]);
      sockets.push(ws);
      ws.addEventListener('open', () => {
        expect(ws.protocol).toBe('binary');
        ws.send(Buffer.from('RFB 003.008\n'));
      });
      ws.addEventListener('message', async (ev) => {
        const raw =
          ev.data instanceof Blob
            ? Buffer.from(await ev.data.arrayBuffer())
            : Buffer.from(ev.data as ArrayBuffer);
        resolve(raw.toString('utf8'));
      });
      ws.addEventListener('error', () => reject(new Error('ws error')));
    });

    expect(received).toBe('echo:RFB 003.008\n');
    expect(connectedCount).toBe(1);

    await expect(
      new Promise<void>((resolve, reject) => {
        const replay = new WebSocket(`ws://127.0.0.1:${server.port}/cairn-lan-screen/ch-1`, [
          'binary',
          `${LAN_DIRECT_PROTOCOL_PREFIX}${token}`,
        ]);
        sockets.push(replay);
        replay.addEventListener('open', () => reject(new Error('expected replay rejection')));
        replay.addEventListener('error', () => resolve());
      }),
    ).resolves.toBeUndefined();
  });

  test('accepts encrypted wss:// connections on the same port while advertising ws without a trusted cert', async () => {
    const server = await startLanDirectServer({
      bindHost: '127.0.0.1',
      hosts: ['127.0.0.1'],
      disableTailscaleTls: true,
    });
    servers.push(server);

    const advertised = server.advertised();
    expect(advertised?.protocol).toBe('ws');
    expect(advertised?.hosts).toContain('127.0.0.1');

    const token = 'c'.repeat(32);
    server.registerChannel({
      id: 'ch-wss-1',
      token,
      onConnected: (ws) => {
        ws.on('message', (data) => {
          ws.send(Buffer.concat([Buffer.from('wss-echo:'), Buffer.from(data as Buffer)]));
        });
      },
    });

    const received = await new Promise<string>((resolve, reject) => {
      const sock = tlsConnect(
        {
          host: '127.0.0.1',
          port: server.port,
          rejectUnauthorized: false,
        },
        () => {
          const key = Buffer.from('dGhlIHNhbXBsZSBub25jZQ==').toString('base64');
          sock.write(
            [
              'GET /cairn-lan-screen/ch-wss-1 HTTP/1.1',
              `Host: 127.0.0.1:${server.port}`,
              'Upgrade: websocket',
              'Connection: Upgrade',
              `Sec-WebSocket-Key: ${key}`,
              'Sec-WebSocket-Version: 13',
              `Sec-WebSocket-Protocol: binary, ${LAN_DIRECT_PROTOCOL_PREFIX}${token}`,
              '',
              '',
            ].join('\r\n'),
          );
        },
      );
      let upgraded = false;
      let buf = Buffer.alloc(0);
      sock.on('data', (chunk: Buffer) => {
        buf = Buffer.concat([buf, chunk]);
        if (!upgraded) {
          const idx = buf.indexOf('\r\n\r\n');
          if (idx === -1) return;
          const head = buf.subarray(0, idx).toString('utf8');
          if (!head.includes('101 Switching Protocols')) {
            reject(new Error(`unexpected upgrade response: ${head}`));
            sock.destroy();
            return;
          }
          upgraded = true;
          buf = buf.subarray(idx + 4);
          const payload = Buffer.from('ping');
          const mask = Buffer.from([1, 2, 3, 4]);
          const masked = Buffer.alloc(payload.length);
          for (let i = 0; i < payload.length; i += 1) {
            masked[i] = (payload[i] ?? 0) ^ (mask[i % 4] ?? 0);
          }
          sock.write(Buffer.concat([Buffer.from([0x82, 0x80 | payload.length]), mask, masked]));
        }
        if (upgraded && buf.length >= 2) {
          const len = (buf[1] ?? 0) & 0x7f;
          if (buf.length >= 2 + len) {
            const msg = buf.subarray(2, 2 + len).toString('utf8');
            sock.destroy();
            resolve(msg);
          }
        }
      });
      sock.on('error', reject);
    });

    expect(received).toBe('wss-echo:ping');
  });
});
