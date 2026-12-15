import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { LAN_DIRECT_PROTOCOL_PREFIX } from '@cairn/shared';
import { expect, type Page, test } from '@playwright/test';
import { type WebSocket, WebSocketServer } from 'ws';
import { mockLive, THREAD } from './chief-home-mock.js';

const FB = { width: 320, height: 200 };
const PIXEL_FORMAT = [32, 24, 0, 1, 0, 255, 0, 255, 0, 255, 0, 8, 16, 0, 0, 0];

function u16(value: number): number[] {
  return [(value >> 8) & 0xff, value & 0xff];
}

function u32(value: number): number[] {
  return [(value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff];
}

function generateLocalCert(): { cert: string; key: string; dir: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's294-e2e-cert-'));
  const keyPath = path.join(dir, 'key.pem');
  const certPath = path.join(dir, 'cert.pem');
  const cnfPath = path.join(dir, 'openssl.cnf');
  fs.writeFileSync(
    cnfPath,
    [
      '[req]',
      'prompt = no',
      'default_md = sha256',
      'distinguished_name = dn',
      'x509_extensions = v3_req',
      '[dn]',
      'CN = 127.0.0.1',
      '[v3_req]',
      'basicConstraints = CA:FALSE',
      'keyUsage = digitalSignature, keyEncipherment',
      'extendedKeyUsage = serverAuth',
      'subjectAltName = IP:127.0.0.1, DNS:localhost, DNS:lan-direct.localhost',
      '',
    ].join('\n'),
  );
  execFileSync('openssl', [
    'req',
    '-x509',
    '-newkey',
    'ec',
    '-pkeyopt',
    'ec_paramgen_curve:prime256v1',
    '-nodes',
    '-days',
    '7',
    '-keyout',
    keyPath,
    '-out',
    certPath,
    '-config',
    cnfPath,
    '-extensions',
    'v3_req',
  ]);
  return {
    cert: fs.readFileSync(certPath, 'utf8'),
    key: fs.readFileSync(keyPath, 'utf8'),
    dir,
  };
}

interface RfbState {
  cursorX: number;
  cursorY: number;
  clicks: number;
  scrolls: number;
  keys: number;
}

function renderDesktopFrame(state: RfbState): Buffer {
  const pixels = Buffer.alloc(FB.width * FB.height * 4);
  for (let y = 0; y < FB.height; y += 1) {
    for (let x = 0; x < FB.width; x += 1) {
      const idx = (y * FB.width + x) * 4;
      let r = 24;
      let g = 34;
      let b = 52;
      if (y < 20) {
        r = 15;
        g = 23;
        b = 42;
      } else if (x >= 28 && x <= 292 && y >= 32 && y <= 176) {
        r = 248;
        g = 250;
        b = 252;
        const barY = 72 + ((state.scrolls * 10) % 60);
        if (x >= 44 && x <= 276 && y >= barY && y <= barY + 14) {
          r = state.clicks > 0 ? 16 : 37;
          g = state.clicks > 0 ? 185 : 99;
          b = state.clicks > 0 ? 129 : 235;
        }
        for (let k = 0; k < Math.min(state.keys, 12); k += 1) {
          const kx = 44 + k * 18;
          if (x >= kx && x <= kx + 12 && y >= 146 && y <= 160) {
            r = 24;
            g = 24;
            b = 27;
          }
        }
      }
      if (
        (Math.abs(x - state.cursorX) <= 5 && Math.abs(y - state.cursorY) <= 1) ||
        (Math.abs(y - state.cursorY) <= 5 && Math.abs(x - state.cursorX) <= 1)
      ) {
        r = 239;
        g = 68;
        b = 68;
      }
      pixels[idx] = r;
      pixels[idx + 1] = g;
      pixels[idx + 2] = b;
      pixels[idx + 3] = 255;
    }
  }
  const head = [0, 0, ...u16(1), ...u16(0), ...u16(0), ...u16(FB.width), ...u16(FB.height), ...u32(0)];
  return Buffer.concat([Buffer.from(head), pixels]);
}

function clientMessageLength(buf: Buffer): number | null {
  const type = buf[0];
  const known: Record<number, number> = { 0: 20, 3: 10, 4: 8, 5: 6 };
  if (type === undefined) return null;
  if (known[type] !== undefined) return buf.length >= known[type] ? known[type] : null;
  if (type === 2) return buf.length >= 4 ? 4 + 4 * buf.readUInt16BE(2) : null;
  if (type === 6) return buf.length >= 8 ? 8 + buf.readUInt32BE(4) : null;
  return buf.length;
}

interface RecordedInput {
  pointerMoves: Array<{ x: number; y: number; mask: number; ts: number }>;
  clicks: Array<{ x: number; y: number; mask: number; ts: number }>;
  scrolls: Array<{ x: number; y: number; mask: number; ts: number }>;
  keys: Array<{ down: boolean; keysym: number; ts: number }>;
  framesSent: number;
}

function attachRfbServer(ws: WebSocket, recorded: RecordedInput) {
  let stage: 'version' | 'security' | 'init' | 'normal' = 'version';
  let pending = Buffer.alloc(0);
  const state: RfbState = { cursorX: 160, cursorY: 100, clicks: 0, scrolls: 0, keys: 0 };
  let lastFrameAt = 0;

  const pushFrame = (force = false) => {
    const now = Date.now();
    if (!force && now - lastFrameAt < 16) return;
    lastFrameAt = now;
    recorded.framesSent += 1;
    ws.send(renderDesktopFrame(state));
  };

  ws.on('message', (message: Buffer) => {
    pending = Buffer.concat([pending, message]);
    for (;;) {
      if (stage === 'version') {
        if (pending.length < 12) return;
        pending = pending.subarray(12);
        stage = 'security';
        ws.send(Buffer.from([1, 1]));
      } else if (stage === 'security') {
        if (pending.length < 1) return;
        pending = pending.subarray(1);
        stage = 'init';
        ws.send(Buffer.from(u32(0)));
      } else if (stage === 'init') {
        if (pending.length < 1) return;
        pending = pending.subarray(1);
        stage = 'normal';
        const name = Buffer.from('Ians-Mac-mini.local');
        ws.send(Buffer.from([...u16(FB.width), ...u16(FB.height), ...PIXEL_FORMAT, ...u32(name.length), ...name]));
      } else {
        const length = clientMessageLength(pending);
        if (length === null) return;
        const msg = pending.subarray(0, length);
        const type = msg[0];
        pending = pending.subarray(length);
        if (type === 3) {
          pushFrame(recorded.framesSent === 0);
        } else if (type === 5 && msg.length >= 6) {
          const mask = msg[1] ?? 0;
          const x = msg.readUInt16BE(2);
          const y = msg.readUInt16BE(4);
          state.cursorX = x;
          state.cursorY = y;
          const ts = Date.now();
          if ((mask & 0x18) !== 0) {
            state.scrolls += 1;
            recorded.scrolls.push({ x, y, mask, ts });
          } else if ((mask & 0x07) !== 0) {
            state.clicks += 1;
            recorded.clicks.push({ x, y, mask, ts });
          } else {
            recorded.pointerMoves.push({ x, y, mask, ts });
          }
          pushFrame(true);
        } else if (type === 4 && msg.length >= 8) {
          const down = (msg[1] ?? 0) === 1;
          const keysym = msg.readUInt32BE(4);
          if (down) state.keys += 1;
          recorded.keys.push({ down, keysym, ts: Date.now() });
          pushFrame(true);
        }
      }
    }
  });

  ws.send(Buffer.from('RFB 003.008\n', 'ascii'));
}

async function startHttpsAppProxy(targetOrigin: string, tls: { cert: string; key: string }) {
  const target = new URL(targetOrigin);
  const server = https.createServer({ cert: tls.cert, key: tls.key }, (req, res) => {
    const proxyReq = http.request(
      {
        hostname: target.hostname,
        port: Number(target.port),
        path: req.url,
        method: req.method,
        headers: { ...req.headers, host: target.host },
      },
      (proxyRes) => {
        res.writeHead(proxyRes.statusCode ?? 200, proxyRes.headers);
        proxyRes.pipe(res);
      },
    );
    proxyReq.on('error', () => {
      res.writeHead(502);
      res.end();
    });
    req.pipe(proxyReq);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as AddressInfo).port;
  return {
    origin: `https://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

const runner = {
  id: 'm-mini',
  kind: 'remote',
  name: 'Ians-Mac-mini.local',
  online: true,
  capabilities: {
    mcpServers: [],
    skills: [],
    osPlatform: 'darwin',
    desktop: { ready: true },
  },
};

const desktopComputer = {
  id: 'comp-macmini',
  kind: 'desktop',
  scopeKey: 'desktop:m-mini',
  state: 'running',
  controlHolder: 'none',
  handoffReason: null,
  machine: { id: 'm-mini', name: 'Ians-Mac-mini.local', online: true },
  activity: null,
};

const panel = (page: Page) => page.getByRole('complementary', { name: '执行机' });

test.describe('s294 HTTPS -> WSS LAN direct & interactive takeover', () => {
  test('connects over encrypted wss:// from an https:// origin, handles move/click/scroll/key takeover, and falls back to relay only when unreachable', async ({
    browser,
    baseURL,
  }) => {
    const tls = generateLocalCert();
    const appOrigin = baseURL ?? 'http://127.0.0.1:4173';
    const httpsProxy = await startHttpsAppProxy(appOrigin, tls);

    const directToken = 'd'.repeat(32);
    const directRecorded: RecordedInput = {
      pointerMoves: [],
      clicks: [],
      scrolls: [],
      keys: [],
      framesSent: 0,
    };
    const directHttp = https.createServer({ cert: tls.cert, key: tls.key });
    const directWss = new WebSocketServer({
      server: directHttp,
      handleProtocols: (protocols) => (protocols.has('binary') ? 'binary' : false),
    });
    let directConnections = 0;
    directWss.on('connection', (ws, req) => {
      const protoHeader = String(req.headers['sec-websocket-protocol'] ?? '');
      expect(protoHeader).toContain(`${LAN_DIRECT_PROTOCOL_PREFIX}${directToken}`);
      directConnections += 1;
      attachRfbServer(ws, directRecorded);
    });
    await new Promise<void>((resolve) => directHttp.listen(0, '127.0.0.1', () => resolve()));
    const directPort = (directHttp.address() as AddressInfo).port;

    const relayRecorded: RecordedInput = {
      pointerMoves: [],
      clicks: [],
      scrolls: [],
      keys: [],
      framesSent: 0,
    };
    const relayHttp = https.createServer({ cert: tls.cert, key: tls.key });
    const relayWss = new WebSocketServer({
      server: relayHttp,
      handleProtocols: (protocols) => (protocols.has('binary') ? 'binary' : false),
    });
    let relayConnections = 0;
    relayWss.on('connection', (ws) => {
      relayConnections += 1;
      attachRfbServer(ws, relayRecorded);
    });
    await new Promise<void>((resolve) => relayHttp.listen(0, '127.0.0.1', () => resolve()));
    const relayPort = (relayHttp.address() as AddressInfo).port;

    const captureDir = process.env.S294_CAPTURE_DIR;
    const context = await browser.newContext({
      ignoreHTTPSErrors: true,
      viewport: { width: 1280, height: 800 },
      ...(captureDir
        ? { recordVideo: { dir: captureDir, size: { width: 1280, height: 800 } } }
        : {}),
    });

    try {
      const page = await context.newPage();
      let leaseSeq = 0;
      await mockLive(page, { threads: [THREAD], messages: [], machines: [runner] }, (reqPath, route, json) => {
        if (reqPath === '/api/computers' && route.request().method() === 'GET') {
          return json({ computers: [desktopComputer] });
        }
        if (reqPath === '/api/teams/t1/computers/comp-macmini/screen' && route.request().method() === 'POST') {
          return json({
            path: `wss://127.0.0.1:${relayPort}/api/computer-screen/ch-1`,
            wsProtocols: ['binary'],
            kind: 'view',
            expiresAt: Date.now() + 60_000,
            generation: 1,
            lanDirect: {
              protocol: 'wss',
              hosts: ['127.0.0.1', 'lan-direct.localhost'],
              port: directPort,
              path: '/cairn-lan-screen/ch-1',
              token: directToken,
              expiresAt: Date.now() + 60_000,
              generation: 1,
            },
          });
        }
        if (reqPath === '/api/teams/t1/computers/comp-macmini/control') {
          if (route.request().method() === 'POST') {
            leaseSeq += 1;
            return json({
              leaseId: `lease-${leaseSeq}`,
              holder: 'human',
              expiresAt: Date.now() + 60_000,
              controlFence: leaseSeq,
            });
          }
          return json({ released: true });
        }
        return undefined;
      });

      await page.goto(`${httpsProxy.origin}/app?pane=machines`);
      const liveView = panel(page).getByTestId('desktop-live');
      await expect(liveView).toHaveAttribute('data-status', 'live');
      await expect(liveView).toHaveAttribute('data-transport', 'lan-direct');
      expect(await page.evaluate(() => window.location.protocol)).toBe('https:');
      expect(directConnections).toBe(1);
      expect(relayConnections).toBe(0);

      await panel(page).getByTestId('desktop-screen-enlarge').click();
      const overlay = page.getByTestId('computer-screen');
      await expect(overlay).toHaveAttribute('data-enlarged', 'true');
      await overlay.getByRole('button', { name: '接管' }).click();
      await expect(overlay.getByTestId('desktop-live')).toHaveAttribute('data-interactive', 'true');

      const canvas = overlay.locator('canvas');
      const box = await canvas.boundingBox();
      expect(box).toBeTruthy();
      const cx = (box?.x ?? 0) + (box?.width ?? 0) / 2;
      const cy = (box?.y ?? 0) + (box?.height ?? 0) / 2;

      const t0 = Date.now();
      await page.mouse.move(cx - 40, cy - 20);
      await page.mouse.move(cx + 30, cy + 15, { steps: 4 });
      await page.mouse.click(cx + 30, cy + 15);
      await page.mouse.wheel(0, 120);
      await page.keyboard.type('hi');
      await page.keyboard.press('Enter');

      await expect
        .poll(() => ({
          moves: directRecorded.pointerMoves.length,
          clicks: directRecorded.clicks.length,
          scrolls: directRecorded.scrolls.length,
          keys: directRecorded.keys.length,
        }))
        .toEqual({
          moves: expect.any(Number),
          clicks: expect.any(Number),
          scrolls: expect.any(Number),
          keys: expect.any(Number),
        });

      await expect.poll(() => directRecorded.pointerMoves.length).toBeGreaterThanOrEqual(2);
      await expect.poll(() => directRecorded.clicks.length).toBeGreaterThanOrEqual(1);
      await expect.poll(() => directRecorded.scrolls.length).toBeGreaterThanOrEqual(1);
      await expect.poll(() => directRecorded.keys.length).toBeGreaterThanOrEqual(4);
      const elapsedMs = Date.now() - t0;
      expect(directRecorded.framesSent).toBeGreaterThanOrEqual(5);
      expect(relayConnections).toBe(0);

      if (captureDir) {
        await page.screenshot({ path: path.join(captureDir, 'after-https-wss-takeover.png') });
        fs.writeFileSync(
          path.join(captureDir, 'metrics.json'),
          JSON.stringify(
            {
              pageProtocol: 'https:',
              transport: 'lan-direct',
              directConnections,
              relayConnections,
              pointerMoves: directRecorded.pointerMoves.length,
              clicks: directRecorded.clicks.length,
              scrolls: directRecorded.scrolls.length,
              keys: directRecorded.keys.length,
              framesSent: directRecorded.framesSent,
              interactiveLoopMs: elapsedMs,
            },
            null,
            2,
          ),
        );
      }

      await page.close();

      const fallbackPage = await context.newPage();
      const closedPort = directPort + 111;
      await mockLive(
        fallbackPage,
        { threads: [THREAD], messages: [], machines: [runner] },
        (reqPath, route, json) => {
          if (reqPath === '/api/computers' && route.request().method() === 'GET') {
            return json({ computers: [desktopComputer] });
          }
          if (
            reqPath === '/api/teams/t1/computers/comp-macmini/screen' &&
            route.request().method() === 'POST'
          ) {
            return json({
              path: `wss://127.0.0.1:${relayPort}/api/computer-screen/ch-2`,
              wsProtocols: ['binary'],
              kind: 'view',
              expiresAt: Date.now() + 60_000,
              generation: 1,
              lanDirect: {
                protocol: 'wss',
                hosts: ['lan-direct.localhost'],
                port: closedPort,
                path: '/cairn-lan-screen/ch-2',
                token: directToken,
                expiresAt: Date.now() + 60_000,
                generation: 1,
              },
            });
          }
          return undefined;
        },
      );
      await fallbackPage.goto(`${httpsProxy.origin}/app?pane=machines`);
      const fallbackView = panel(fallbackPage).getByTestId('desktop-live');
      await expect(fallbackView).toHaveAttribute('data-status', 'live');
      await expect(fallbackView).toHaveAttribute('data-transport', 'relay');
      expect(relayConnections).toBe(1);
    } finally {
      await context.close();
      await new Promise<void>((resolve) => directWss.close(() => directHttp.close(() => resolve())));
      await new Promise<void>((resolve) => relayWss.close(() => relayHttp.close(() => resolve())));
      await httpsProxy.close();
      fs.rmSync(tls.dir, { recursive: true, force: true });
    }
  });
});
