#!/usr/bin/env node
/**
 * s198 Playwright verification loop:
 * Verifies remote->local clipboard, local->remote CJK paste, Cmd->Ctrl shortcut mapping
 * on Linux targets, Cmd passthrough on Mac targets, and Cmd+Tab / Cmd+Q blocking
 * in the real Cairn web UI (`DesktopLiveView`) against a real verify stack.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { inflateSync } from 'node:zlib';
import { chromium } from '@playwright/test';

const requireFromWeb = createRequire(new URL('../../apps/web/package.json', import.meta.url));
const { WebSocketServer } = requireFromWeb('ws');

const { values: args } = parseArgs({
  options: {
    'web-url': { type: 'string' },
    'out-dir': { type: 'string', default: '/tmp/s198-verify' },
    target: { type: 'string', default: 'both' }, // linux | darwin | both
    video: { type: 'boolean', default: false },
  },
});

const outDir = path.resolve(args['out-dir']);
fs.mkdirSync(outDir, { recursive: true });

function readPortsJson() {
  const candidates = [
    path.resolve('.claude/verify-run/ports.json'),
    path.resolve('../../.claude/verify-run/ports.json'),
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) {
      return JSON.parse(fs.readFileSync(p, 'utf8'));
    }
  }
  return null;
}

const ports = readPortsJson();
const webUrl =
  args['web-url'] || (ports ? `http://127.0.0.1:${ports.webPort}` : 'http://127.0.0.1:5173');

async function startMockRfbWsServer({ targetOs }) {
  const events = {
    keys: [],
    cutTexts: [],
    extendedClipboards: [],
  };

  let activeWs = null;
  let server = null;

  const wss = new WebSocketServer({
    noServer: true,
    handleProtocols: (protocols) => (protocols.has('binary') ? 'binary' : false),
  });
  wss.on('connection', (ws) => {
    activeWs = ws;
    let phase = 'version';
    let buf = Buffer.alloc(0);
    let extCapsSent = false;
    const activeMods = new Set();

    const modName = (ks) => {
      if (ks === 0xffe1 || ks === 0xffe2) return 'shift';
      if (ks === 0xffe3 || ks === 0xffe4) return 'ctrl';
      if (ks === 0xffe9 || ks === 0xffea) return 'alt';
      if (ks === 0xffe7 || ks === 0xffe8 || ks === 0xffeb || ks === 0xffec) return 'cmd';
      return null;
    };

    const sendFrame = () => {
      // Raw 10x10 32bpp RGBA frame
      const w = 10;
      const h = 10;
      const hdr = Buffer.alloc(16);
      hdr.writeUInt8(0, 0);
      hdr.writeUInt16BE(1, 2);
      hdr.writeUInt16BE(w, 8);
      hdr.writeUInt16BE(h, 10);
      hdr.writeInt32BE(0, 12);
      const px = Buffer.alloc(w * h * 4, 0x24);
      ws.send(Buffer.concat([hdr, px]));
    };

    ws.send(Buffer.from('RFB 003.008\n', 'ascii'));

    ws.on('message', (chunk) => {
      buf = Buffer.concat([buf, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);
      for (;;) {
        if (phase === 'version') {
          if (buf.length < 12) return;
          buf = buf.subarray(12);
          ws.send(Buffer.from([1, 1]));
          phase = 'security';
          continue;
        }
        if (phase === 'security') {
          if (buf.length < 1) return;
          buf = buf.subarray(1);
          ws.send(Buffer.alloc(4));
          phase = 'init';
          continue;
        }
        if (phase === 'init') {
          if (buf.length < 1) return;
          buf = buf.subarray(1);
          const name = Buffer.from(`verify-${targetOs}`, 'utf8');
          const si = Buffer.alloc(24 + name.length);
          si.writeUInt16BE(10, 0);
          si.writeUInt16BE(10, 2);
          si.writeUInt8(32, 4);
          si.writeUInt8(24, 5);
          si.writeUInt8(0, 6);
          si.writeUInt8(1, 7);
          si.writeUInt16BE(255, 8);
          si.writeUInt16BE(255, 10);
          si.writeUInt16BE(255, 12);
          si.writeUInt8(16, 14);
          si.writeUInt8(8, 15);
          si.writeUInt8(0, 16);
          si.writeUInt32BE(name.length, 20);
          name.copy(si, 24);
          ws.send(si);
          phase = 'established';
          continue;
        }
        if (buf.length < 1) return;
        const t = buf.readUInt8(0);
        if (t === 0) {
          if (buf.length < 20) return;
          buf = buf.subarray(20);
        } else if (t === 2) {
          if (buf.length < 4) return;
          const cnt = buf.readUInt16BE(2);
          if (buf.length < 4 + cnt * 4) return;
          const list = [];
          for (let i = 0; i < cnt; i++) list.push(buf.readInt32BE(4 + i * 4));
          buf = buf.subarray(4 + cnt * 4);
          if (!extCapsSent && list.includes(-320)) {
            extCapsSent = true;
            const caps = Buffer.alloc(16);
            caps.writeUInt8(3, 0);
            caps.writeInt32BE(-8, 4);
            caps.writeUInt32BE(
              ((1 << 24) | (1 << 25) | (1 << 26) | (1 << 27) | (1 << 28) | 1) >>> 0,
              8,
            );
            caps.writeUInt32BE(1048576, 12);
            ws.send(caps);
          }
        } else if (t === 3) {
          if (buf.length < 10) return;
          buf = buf.subarray(10);
          sendFrame();
        } else if (t === 4) {
          if (buf.length < 8) return;
          const down = buf.readUInt8(1) !== 0;
          const keysym = buf.readUInt32BE(4);
          buf = buf.subarray(8);
          const m = modName(keysym);
          if (m) {
            if (down) activeMods.add(m);
            else activeMods.delete(m);
          } else if (down) {
            events.keys.push({
              mods: [...activeMods].sort(),
              keysym,
              char:
                keysym >= 0x20 && keysym <= 0x7e
                  ? String.fromCharCode(keysym)
                  : `0x${keysym.toString(16)}`,
            });
          }
        } else if (t === 5) {
          if (buf.length < 6) return;
          buf = buf.subarray(6);
        } else if (t === 6) {
          if (buf.length < 8) return;
          const len = buf.readInt32BE(4);
          const absLen = Math.abs(len);
          if (buf.length < 8 + absLen) return;
          if (len >= 0) {
            events.cutTexts.push(buf.subarray(8, 8 + absLen).toString('latin1'));
          } else {
            const flags = buf.readUInt32BE(8);
            const actions = flags & 0xff000000;
            if ((actions & (1 << 27)) !== 0) {
              const req = Buffer.alloc(12);
              req.writeUInt8(3, 0);
              req.writeInt32BE(-4, 4);
              req.writeUInt32BE(((1 << 25) | 1) >>> 0, 8);
              ws.send(req);
            } else if ((actions & (1 << 28)) !== 0) {
              const inf = inflateSync(buf.subarray(12, 8 + absLen));
              const sz = inf.readUInt32BE(0);
              const txt = inf
                .subarray(4, 4 + sz)
                .toString('utf8')
                .replace(/\0+$/, '');
              events.extendedClipboards.push(txt);
            }
          }
          buf = buf.subarray(8 + absLen);
        } else {
          console.error('[rfb] unknown msg', t);
          return;
        }
      }
    });
  });

  server = createServer((_req, res) => res.writeHead(404).end());
  server.on('upgrade', (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  return {
    port,
    events,
    sendServerCutText: (text) => {
      if (!activeWs) throw new Error('no active RFB ws');
      const data = Buffer.from(text, 'latin1');
      const pkt = Buffer.alloc(8 + data.length);
      pkt.writeUInt8(3, 0);
      pkt.writeUInt32BE(data.length, 4);
      data.copy(pkt, 8);
      activeWs.send(pkt);
    },
    close: async () => {
      wss.close();
      await new Promise((r) => server.close(r));
    },
  };
}

async function runTargetJourney(targetOs) {
  const rfb = await startMockRfbWsServer({ targetOs });
  const clipboardRequests = [];

  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({
    timezoneId: 'Asia/Shanghai',
    permissions: ['clipboard-read', 'clipboard-write'],
    viewport: { width: 1440, height: 900 },
    ...(args.video ? { recordVideo: { dir: outDir, size: { width: 1440, height: 900 } } } : {}),
  });

  // Emulate Mac viewer (navigator.platform = MacIntel) so we test Cmd->Ctrl on Linux and Cmd passthrough on Mac
  await context.addInitScript(() => {
    localStorage.setItem('cairn.firstRunSkipped', '1');
    Object.defineProperty(navigator, 'platform', { get: () => 'MacIntel' });
    Object.defineProperty(navigator, 'userAgentData', {
      get: () => ({ platform: 'macOS', mobile: false, brands: [] }),
    });
  });

  const page = await context.newPage();
  page.on('console', (m) => {
    if (m.type() === 'error' || m.type() === 'warning') console.error('[browser]', m.text());
  });
  page.on('response', (r) => {
    if (r.status() >= 400) console.error('[http]', r.status(), r.url());
  });

  // Route screen + control + clipboard APIs on the live web app to our live RFB server
  const machineName = targetOs === 'darwin' ? 'mac-mini' : 'tw-dev';
  const mockMachines = [
    {
      id: 'm1',
      name: machineName,
      online: true,
      kind: 'remote',
      runningSteps: 0,
      capabilities: {
        mcpServers: [],
        skills: [],
        osPlatform: targetOs,
        desktop: { ready: true, status: 'ready' },
      },
    },
  ];
  await page.route('**/api/bootstrap*', async (route) => {
    const u = new URL(route.request().url());
    if (u.pathname !== '/api/bootstrap') return route.fallback();
    const resp = await route.fetch();
    const data = await resp.json();
    data.machines = mockMachines;
    return route.fulfill({ response: resp, json: data });
  });
  await page.route('**/api/teams/*/machines**', async (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    return route.fulfill({
      json: {
        machines: [
          {
            id: 'm1',
            name: machineName,
            online: true,
            kind: 'remote',
            runningSteps: 0,
            capabilities: {
              mcpServers: [],
              skills: [],
              osPlatform: targetOs,
              desktop: { ready: true, status: 'ready' },
            },
          },
        ],
      },
    });
  });
  const handleComputers = async (route) => {
    const url = route.request().url();
    if (url.endsWith('/screen')) {
      return route.fulfill({
        status: 201,
        json: {
          path: `ws://127.0.0.1:${rfb.port}/ws-rfb-${targetOs}`,
          wsProtocols: ['binary'],
          kind: 'view',
          expiresAt: Date.now() + 60_000,
          generation: 1,
        },
      });
    }
    if (url.endsWith('/control')) {
      return route.fulfill({
        status: 201,
        json: { leaseId: 'lease-s198', computerId: 'comp-1', expiresAt: Date.now() + 60_000 },
      });
    }
    if (url.endsWith('/clipboard')) {
      clipboardRequests.push(route.request().postDataJSON());
      return route.fulfill({ json: { ok: true } });
    }
    return route.fulfill({
      json: {
        computers: [
          {
            id: 'comp-1',
            kind: 'desktop',
            scopeKey: 'desktop:m1',
            state: 'running',
            controlHolder: 'none',
            handoffReason: null,
            machine: { id: 'm1', name: machineName, online: true },
            activity: null,
          },
        ],
      },
    });
  };

  await page.route('**/api/computers**', handleComputers);
  await page.route('**/api/teams/*/computers**', handleComputers);
  await page.goto(`${webUrl}/app?pane=machines`, { waitUntil: 'domcontentloaded' });
  const skipBtn = page.getByTestId('first-run-skip');
  if (await skipBtn.isVisible({ timeout: 4000 }).catch(() => false)) {
    await skipBtn.click();
    await skipBtn.waitFor({ state: 'hidden', timeout: 5000 }).catch(() => {});
  }
  const screen = page.getByTestId('desktop-live-screen');
  await screen.waitFor({ state: 'visible', timeout: 15_000 }).catch(async (e) => {
    await page.screenshot({ path: path.join(outDir, 'debug-timeout.png') });
    console.error(
      'URL:',
      page.url(),
      'TEXT:',
      (await page.locator('body').innerText()).slice(0, 300),
    );
    throw e;
  });
  await page.waitForFunction(
    () =>
      document.querySelector('[data-testid="computer-screen"]')?.getAttribute('data-state') ===
      'live',
    { timeout: 15_000 },
  );

  const takeOverBtn = page.getByTestId('machine-take-over');
  if (await takeOverBtn.isVisible().catch(() => false)) {
    await takeOverBtn.click();
  }
  await page.waitForTimeout(300);
  await screen.locator('canvas').first().click();

  // 1. Remote -> Local clipboard sync
  rfb.sendServerCutText('remote-copied-s198');
  await page.waitForTimeout(150);
  const localAfterRemoteCopy = await page.evaluate(() => navigator.clipboard.readText());
  assert.equal(
    localAfterRemoteCopy,
    'remote-copied-s198',
    `[${targetOs}] remote->local clipboard failed`,
  );

  // 2. Local -> Remote CJK clipboard paste via Meta+v
  await page.evaluate(() => navigator.clipboard.writeText('你好世界 Cairn'));
  await page.keyboard.press('Meta+v');
  await page.waitForTimeout(200);
  assert.ok(
    rfb.events.extendedClipboards.includes('你好世界 Cairn') ||
      clipboardRequests.some((r) => r.text === '你好世界 Cairn'),
    `[${targetOs}] CJK paste did not reach remote`,
  );

  // 3. Cmd+A/C/V/Z & Cmd+Shift+Z & blocked Cmd+Tab / Cmd+Q
  rfb.events.keys.length = 0;
  await page.keyboard.press('Meta+a');
  await page.keyboard.press('Meta+c');
  await page.keyboard.press('Meta+z');
  await page.keyboard.press('Meta+Shift+z');
  // Dispatch blocked keys via synthetic KeyboardEvent on screen so Chromium doesn't intercept Tab/Q
  await page.evaluate(() => {
    const el = document.querySelector('[data-testid="desktop-live-screen"]');
    for (const [key, code] of [
      ['Tab', 'Tab'],
      ['q', 'KeyQ'],
    ]) {
      el?.dispatchEvent(
        new KeyboardEvent('keydown', { key, code, metaKey: true, bubbles: true, cancelable: true }),
      );
    }
  });
  await page.waitForTimeout(150);

  const expectedMod = targetOs === 'darwin' ? 'cmd' : 'ctrl';
  const chars = rfb.events.keys.map((k) => `${k.mods.join('+')}:${k.char.toLowerCase()}`);
  assert.ok(
    chars.includes(`${expectedMod}:a`),
    `[${targetOs}] missing ${expectedMod}:a in ${chars.join(',')}`,
  );
  assert.ok(
    chars.includes(`${expectedMod}:c`),
    `[${targetOs}] missing ${expectedMod}:c in ${chars.join(',')}`,
  );
  assert.ok(
    chars.includes(`${expectedMod}:z`),
    `[${targetOs}] missing ${expectedMod}:z in ${chars.join(',')}`,
  );
  assert.ok(
    !chars.some((c) => c.includes('Tab') || c.endsWith(':q')),
    `[${targetOs}] Cmd+Tab/Cmd+Q leaked: ${chars.join(',')}`,
  );

  await page.screenshot({ path: path.join(outDir, `after-${targetOs}.png`) });
  await context.close();
  await browser.close();
  await rfb.close();
  console.log(
    `PASS s198 playwright journey on ${targetOs} (${machineName}): keys=${chars.join(' ')}`,
  );
}

const targets = args.target === 'both' ? ['linux', 'darwin'] : [args.target];
for (const t of targets) {
  await runTargetJourney(t);
}
console.log('[s198 playwright verify] ALL TARGETS PASSED');
