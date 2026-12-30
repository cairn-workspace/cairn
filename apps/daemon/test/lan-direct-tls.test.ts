import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { connect as tlsConnect } from 'node:tls';
import { LAN_DIRECT_PROTOCOL_PREFIX } from '@cairn/shared';
import { afterEach, describe, expect, test } from 'vitest';
import {
  type LanDirectServer,
  startLanDirectServer,
} from '../src/machine/desktop/lan-direct-server.js';
import {
  buildLanDirectTlsContexts,
  provisionLanDirectTls,
} from '../src/machine/desktop/lan-direct-tls.js';

const servers: LanDirectServer[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => s.close().catch(() => {})));
});

describe('s294 HTTPS/WSS LAN direct server', () => {
  test('advertises ws when only self-signed local cert exists, and wss when trusted Tailscale cert exists', async () => {
    const server = await startLanDirectServer({
      bindHost: '127.0.0.1',
      hosts: ['127.0.0.1'],
      disableTailscaleTls: true,
    });
    servers.push(server);

    const advertised = server.advertised();
    expect(advertised).toBeDefined();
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
          const frame = Buffer.concat([Buffer.from([0x82, 0x80 | payload.length]), mask, masked]);
          sock.write(frame);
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

  test('provisionLanDirectTls pairs Tailscale cert (when available) with local SAN cert', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 's294-tls-'));
    try {
      const material = await provisionLanDirectTls({
        hosts: ['192.168.1.42', 'macmini.local'],
        cacheDir: tmpDir,
        socketExists: async () => false,
        exec: async (file, args) => {
          if (file.endsWith('tailscale') && args.includes('status')) {
            return {
              stdout: JSON.stringify({
                CertDomains: ['mac-mini.tailac09a9.ts.net'],
                Self: { DNSName: 'mac-mini.tailac09a9.ts.net.' },
              }),
              stderr: '',
            };
          }
          if (file.endsWith('tailscale') && args.includes('cert')) {
            const { execFile } = await import('node:child_process');
            const { promisify } = await import('node:util');
            const certIdx = args.indexOf('--cert-file');
            const keyIdx = args.indexOf('--key-file');
            await promisify(execFile)(
              'openssl',
              [
                'req',
                '-x509',
                '-newkey',
                'ec',
                '-pkeyopt',
                'ec_paramgen_curve:prime256v1',
                '-nodes',
                '-keyout',
                args[keyIdx + 1]!,
                '-out',
                args[certIdx + 1]!,
                '-days',
                '1',
                '-subj',
                '/CN=mac-mini.tailac09a9.ts.net',
              ],
              { encoding: 'utf8' },
            );
            return { stdout: '', stderr: '' };
          }
          const { execFile } = await import('node:child_process');
          const { promisify } = await import('node:util');
          return await promisify(execFile)(file, [...args], { encoding: 'utf8' });
        },
      });
      expect(material.tailscaleDnsName).toBe('mac-mini.tailac09a9.ts.net');
      expect(material.tailscaleCert).toContain('BEGIN CERTIFICATE');
      expect(material.localCert).toContain('BEGIN CERTIFICATE');
      expect(material.localKey).toContain('BEGIN');

      const contexts = buildLanDirectTlsContexts(material);
      expect(contexts.defaultContext).toBeDefined();
      const sniResult = await new Promise<unknown>((resolve, reject) => {
        contexts.sniCallback('mac-mini.tailac09a9.ts.net', (err, ctx) => {
          if (err) reject(err);
          else resolve(ctx);
        });
      });
      expect(sniResult).toBeDefined();

      const localOnly = await provisionLanDirectTls({
        hosts: ['127.0.0.1'],
        cacheDir: tmpDir,
        disableTailscale: true,
      });
      expect(localOnly.tailscaleDnsName).toBeUndefined();
      expect(localOnly.tailscaleCert).toBeUndefined();
      const fallbackCtx = await new Promise<unknown>((resolve, reject) => {
        buildLanDirectTlsContexts(localOnly).sniCallback('unknown.local', (err, ctx) => {
          if (err) reject(err);
          else resolve(ctx);
        });
      });
      expect(fallbackCtx).toBeDefined();
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  test('probes alternate tailscaled socket (--socket=/var/run/tailscaled.sock) and uses >=60s cert timeout', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 's294-tls-sock-'));
    const calls: { file: string; args: readonly string[]; timeoutMs: number }[] = [];
    try {
      const material = await provisionLanDirectTls({
        hosts: ['192.168.31.51'],
        cacheDir: tmpDir,
        tailscaleSocketPaths: ['/var/run/tailscaled.sock'],
        socketExists: async (p) => p === '/var/run/tailscaled.sock',
        exec: async (file, args, timeoutMs) => {
          calls.push({ file, args, timeoutMs });
          const hasSock = args.includes('--socket=/var/run/tailscaled.sock');
          if (file.endsWith('tailscale') && args.includes('status')) {
            if (!hasSock) {
              throw new Error('dial unix /var/run/tailscaled.socket: no such file or directory');
            }
            return {
              stdout: JSON.stringify({
                CertDomains: ['mac-mini.tailac09a9.ts.net'],
                Self: { DNSName: 'mac-mini.tailac09a9.ts.net.' },
              }),
              stderr: '',
            };
          }
          if (file.endsWith('tailscale') && args.includes('cert')) {
            if (!hasSock) throw new Error('missing --socket on cert');
            const { execFile } = await import('node:child_process');
            const { promisify } = await import('node:util');
            const certIdx = args.indexOf('--cert-file');
            const keyIdx = args.indexOf('--key-file');
            await promisify(execFile)(
              'openssl',
              [
                'req',
                '-x509',
                '-newkey',
                'ec',
                '-pkeyopt',
                'ec_paramgen_curve:prime256v1',
                '-nodes',
                '-keyout',
                args[keyIdx + 1]!,
                '-out',
                args[certIdx + 1]!,
                '-days',
                '90',
                '-subj',
                '/CN=mac-mini.tailac09a9.ts.net',
              ],
              { encoding: 'utf8' },
            );
            return { stdout: '', stderr: '' };
          }
          const { execFile } = await import('node:child_process');
          const { promisify } = await import('node:util');
          return await promisify(execFile)(file, [...args], { encoding: 'utf8' });
        },
      });

      expect(material.tailscaleDnsName).toBe('mac-mini.tailac09a9.ts.net');
      expect(material.tailscaleCert).toContain('BEGIN CERTIFICATE');
      const certCall = calls.find((c) => c.args.includes('cert'));
      expect(certCall).toBeDefined();
      expect(certCall?.args).toContain('--socket=/var/run/tailscaled.sock');
      expect(certCall?.timeoutMs).toBeGreaterThanOrEqual(60_000);

      const server = await startLanDirectServer({
        bindHost: '127.0.0.1',
        hosts: ['192.168.31.51'],
        tls: material,
      });
      servers.push(server);
      const adv = server.advertised();
      expect(adv?.protocol).toBe('wss');
      expect(adv?.hosts[0]).toBe('mac-mini.tailac09a9.ts.net');
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});
