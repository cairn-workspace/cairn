import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LAN_DIRECT_PROTOCOL_PREFIX } from '@cairn/shared';
import { WebSocket } from 'undici';
import { afterEach, describe, expect, test } from 'vitest';
import {
  discoverLanDirectHosts,
  isPrivateLanIpv4,
  type LanDirectServer,
  startLanDirectServer,
} from '../src/machine/desktop/lan-direct-server.js';
import {
  clearLocalVncPassword,
  hasLocalVncPassword,
  loadLocalVncPassword,
  saveLocalVncPassword,
} from '../src/machine/desktop/mac-vnc-credentials.js';
import { resolveLocalVncPassword } from '../src/machine/desktop/mac-vnc-stream.js';

const tempDirs: string[] = [];
const servers: LanDirectServer[] = [];
const sockets: WebSocket[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cairn-s238-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const ws of sockets.splice(0)) {
    try {
      ws.close();
    } catch {}
  }
  for (const srv of servers.splice(0)) {
    await srv.close();
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('s238 encrypted VNC credential store', () => {
  test('saves encrypted with 0600 permissions, resolves automatically, and clears cleanly', async () => {
    const cairnHome = makeTempDir();
    const secret = 'MacVnc!2026#Secret';

    expect(await hasLocalVncPassword({ cairnHome })).toBe(false);
    expect(await resolveLocalVncPassword({ cairnHome, env: {} })).toBeUndefined();

    await saveLocalVncPassword({ cairnHome, password: secret });
    expect(await hasLocalVncPassword({ cairnHome })).toBe(true);
    expect(await loadLocalVncPassword({ cairnHome })).toBe(secret);
    expect(await resolveLocalVncPassword({ cairnHome, env: {} })).toBe(secret);

    const files = readdirSync(cairnHome);
    expect(files.length).toBeGreaterThanOrEqual(2);
    for (const file of files) {
      const fullPath = join(cairnHome, file);
      const raw = readFileSync(fullPath, 'utf8');
      expect(raw).not.toContain(secret);
      const mode = statSync(fullPath).mode & 0o777;
      expect(mode).toBe(0o600);
    }

    await clearLocalVncPassword({ cairnHome });
    expect(await hasLocalVncPassword({ cairnHome })).toBe(false);
    expect(await resolveLocalVncPassword({ cairnHome, env: {} })).toBeUndefined();
  });
});

describe('s238 LAN direct server', () => {
  test('classifies RFC1918 private LAN IPv4 addresses and discovers hosts', () => {
    expect(isPrivateLanIpv4('192.168.1.42')).toBe(true);
    expect(isPrivateLanIpv4('10.0.0.15')).toBe(true);
    expect(isPrivateLanIpv4('172.16.5.9')).toBe(true);
    expect(isPrivateLanIpv4('172.31.255.1')).toBe(true);
    expect(isPrivateLanIpv4('172.32.0.1')).toBe(false);
    expect(isPrivateLanIpv4('127.0.0.1')).toBe(false);
    expect(isPrivateLanIpv4('8.8.8.8')).toBe(false);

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
        ],
      },
      hostname: 'macmini.local',
    });
    expect(hosts).toContain('192.168.1.50');
    expect(hosts).toContain('macmini.local');
  });

  test('authenticates one-time channel-bound token, pipes frames, and rejects replay/invalid tokens', async () => {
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
});
