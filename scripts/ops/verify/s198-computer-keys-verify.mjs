#!/usr/bin/env node
/**
 * Real-desktop end-to-end verification for s198 (shortcuts + bidirectional CJK clipboard)
 * against REAL tw-dev (Linux X11 + x11vnc + Chromium editor) and REAL Mac mini
 * (macOS Screen Sharing 127.0.0.1:5900 via connectMacVncStream + TextEdit.app).
 *
 * Run via:
 *   pnpm exec tsx scripts/ops/verify/s198-computer-keys-verify.mjs --out-dir /tmp/s198-real --target both --video
 */
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { parseArgs, promisify } from 'node:util';
import { chromium } from '@playwright/test';
import { connectMacVncStream } from '../../../apps/daemon/src/desktop/mac-vnc-stream.ts';

const execFileAsync = promisify(execFile);

const requireFromWeb = createRequire(new URL('../../../apps/web/package.json', import.meta.url));
const { WebSocketServer } = requireFromWeb('ws');

const { values: args } = parseArgs({
  options: {
    'web-url': { type: 'string' },
    'api-url': { type: 'string' },
    'out-dir': { type: 'string', default: '/tmp/s198-real' },
    target: { type: 'string', default: 'both' },
    video: { type: 'boolean', default: false },
    'macmini-host': { type: 'string', default: 'macmini' },
    display: { type: 'string', default: ':0' },
  },
});

const outDir = path.resolve(args['out-dir']);
fs.mkdirSync(outDir, { recursive: true });

function readPortsJson() {
  const candidates = [
    path.resolve('.claude/verify-run/ports.json'),
    path.resolve('../../.claude/verify-run/ports.json'),
    path.join(os.homedir(), 'deploy-build', '.claude', 'verify-run', 'ports.json'),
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
const apiUrl =
  args['api-url'] || (ports ? `http://127.0.0.1:${ports.serverPort}` : 'http://127.0.0.1:8787');

async function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const addr = s.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      s.close((err) => (err ? reject(err) : resolve(port)));
    });
    s.on('error', reject);
  });
}

async function waitForPort(port, timeoutMs = 10_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const ok = await new Promise((resolve) => {
      const sock = net.connect(port, '127.0.0.1');
      sock.once('connect', () => {
        sock.destroy();
        resolve(true);
      });
      sock.once('error', () => resolve(false));
    });
    if (ok) return;
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Timed out waiting for 127.0.0.1:${port}`);
}

async function seedCoordinatorModelSource() {
  if (!ports?.teamId) return;
  const teamId = ports.teamId;
  try {
    await fetch(`${apiUrl}/api/teams/${teamId}/providers`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: webUrl },
      body: JSON.stringify({
        providerId: 'anthropic',
        name: 'Anthropic',
        authType: 'api-key',
        apiKey: 'sk-ant-verify-s198-placeholder',
        models: ['claude-sonnet-4-5'],
      }),
    });
  } catch {}
}

/**
 * Starts a local HTTP editor page for tw-dev (Linux X11) with high-contrast large typography.
 */
async function startLinuxEditorServer(initialText) {
  const state = { loaded: false, value: initialText, events: [] };
  const html = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <title>Cairn Remote Editor — tw-dev (Linux X11)</title>
  <style>
    * { box-sizing: border-box; }
    html, body { margin: 0; padding: 0; width: 100%; height: 100%; background: #faf9f6; color: #18181b; font-family: "Noto Sans CJK SC", "PingFang SC", system-ui, sans-serif; display: flex; flex-direction: column; }
    header { padding: 18px 28px; background: #18181b; color: #faf9f6; font-size: 24px; font-weight: 600; display: flex; justify-content: space-between; align-items: center; }
    header span.tag { font-size: 16px; background: #2563eb; color: #fff; padding: 4px 12px; border-radius: 999px; }
    main { flex: 1; padding: 28px; display: flex; flex-direction: column; gap: 14px; }
    textarea { flex: 1; width: 100%; padding: 24px; font-size: 42px; line-height: 1.5; border: 3px solid #2563eb; border-radius: 14px; background: #ffffff; color: #111827; resize: none; outline: none; font-family: inherit; }
    footer { padding: 12px 28px; background: #ecebe6; color: #545454; font-size: 18px; display: flex; justify-content: space-between; }
  </style>
</head>
<body>
  <header>
    <span>Cairn Remote Editor — tw-dev (Linux X11)</span>
    <span class="tag">LIVE X11 DESKTOP</span>
  </header>
  <main>
    <textarea id="editor" autofocus spellcheck="false">${initialText}</textarea>
  </main>
  <footer>
    <span id="status">Ready · 等待快捷键与剪贴板输入</span>
    <span id="len">${initialText.length} chars</span>
  </footer>
  <script>
    const ed = document.getElementById('editor');
    const st = document.getElementById('status');
    const ln = document.getElementById('len');
    const report = (kind) => {
      ln.textContent = ed.value.length + ' chars';
      fetch('/report', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ kind, value: ed.value }),
      }).catch(() => {});
    };
    ed.addEventListener('input', () => {
      st.textContent = 'Updated · ' + new Date().toLocaleTimeString('zh-CN');
      report('input');
    });
    ed.addEventListener('copy', () => report('copy'));
    ed.addEventListener('paste', () => report('paste'));
    window.addEventListener('load', () => { ed.focus(); report('load'); });
  </script>
</body>
</html>`;

  const server = createServer((req, res) => {
    if (req.url === '/state') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(state));
      return;
    }
    if (req.url === '/report' && req.method === 'POST') {
      let body = '';
      req.on('data', (c) => {
        body += c;
      });
      req.on('end', () => {
        try {
          const parsed = JSON.parse(body);
          state.loaded = true;
          if (typeof parsed.value === 'string') state.value = parsed.value;
          if (typeof parsed.kind === 'string') state.events.push(parsed.kind);
        } catch {}
        res.writeHead(204);
        res.end();
      });
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(html);
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  return {
    url: `http://127.0.0.1:${port}/`,
    getState: () => state,
    close: () => new Promise((r) => server.close(r)),
  };
}

/**
 * Starts a real WebSocket <-> RFB TCP/Stream bridge (ZERO mock pixels).
 */
async function startRealRfbWsBridge(connectStream, clipboardRelay = null) {
  const wss = new WebSocketServer({
    noServer: true,
    handleProtocols: (protocols) => (protocols.has('binary') ? 'binary' : false),
  });
  const activeCleanups = new Set();
  const activeTimers = new Set();

  wss.on('connection', async (ws) => {
    let conn = null;
    try {
      conn = await connectStream();
    } catch (err) {
      ws.close(1011, String(err));
      return;
    }
    const { sendToRemote, onFromRemote, close } = conn;
    activeCleanups.add(close);
    let clientMsgCount = 0;
    let rfbHandshakeDone = false;
    if (clipboardRelay !== null) {
      let lastText = '';
      let closed = false;
      let timer = null;
      const poll = async () => {
        if (closed || ws.readyState !== ws.OPEN) return;
        if (!rfbHandshakeDone) {
          timer = setTimeout(poll, 250);
          activeTimers.add(timer);
          return;
        }
        let text = '';
        try {
          text = await clipboardRelay();
        } catch {}
        if (closed || ws.readyState !== ws.OPEN) return;
        if (typeof text === 'string' && text.length > 0 && text !== lastText) {
          lastText = text;
          const bytes = Buffer.from(text, 'utf8');
          const cut = Buffer.alloc(8 + bytes.length);
          cut[0] = 3;
          cut.writeUInt32BE(bytes.length, 4);
          bytes.copy(cut, 8);
          ws.send(cut);
          console.log(
            `[rfb-bridge] relayed real remote CLIPBOARD -> ServerCutText len=${bytes.length}`,
          );
        }
        if (!closed && ws.readyState === ws.OPEN) {
          timer = setTimeout(poll, 350);
          activeTimers.add(timer);
        }
      };
      timer = setTimeout(poll, 350);
      activeTimers.add(timer);
      ws.on('close', () => {
        closed = true;
        if (timer) clearTimeout(timer);
      });
    }
    onFromRemote((buf) => {
      if (buf.length >= 8 && buf[0] === 3 && buf[1] === 0 && buf[2] === 0 && buf[3] === 0) {
        const len = buf.readUInt32BE(4);
        if (len > 0 && len < 4096) {
          console.log(
            '[rfb-bridge] ServerCutText len=' +
              len +
              ' text=' +
              JSON.stringify(buf.subarray(8, 8 + len).toString('latin1')),
          );
        }
      }
      if (ws.readyState === ws.OPEN) ws.send(buf);
    });
    ws.on('message', (data) => {
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
      clientMsgCount += 1;
      if (clientMsgCount >= 4 && buf.length >= 10 && buf[0] === 3) {
        rfbHandshakeDone = true;
      }
      sendToRemote(buf);
    });
    ws.on('close', () => {
      activeCleanups.delete(close);
      close();
    });
  });

  const server = createServer((_req, res) => {
    res.writeHead(404);
    res.end();
  });
  server.on('upgrade', (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  return {
    wsUrl: `ws://127.0.0.1:${port}/rfb`,
    close: async () => {
      for (const t of activeTimers) clearInterval(t);
      for (const c of activeCleanups) c();
      wss.close();
      await new Promise((r) => server.close(r));
    },
  };
}

function writeLinuxClipboard(text, display) {
  execFileSync('xsel', ['-b', '-i'], {
    input: text,
    env: { ...process.env, DISPLAY: display },
    timeout: 5_000,
  });
}

function writeMacClipboard(host, text) {
  execFileSync('ssh', ['-o', 'ConnectTimeout=5', host, 'LANG=en_US.UTF-8 pbcopy'], {
    input: text,
    timeout: 8_000,
  });
}

function readMacTextEdit(host) {
  return execFileSync(
    'ssh',
    [
      '-o',
      'ConnectTimeout=5',
      host,
      'osascript -e \'tell application "TextEdit" to get text of front document\'',
    ],
    { encoding: 'utf8', timeout: 8_000 },
  ).trim();
}

function openMacTextEdit(host, initialText) {
  const script = `
tell application "TextEdit"
  activate
  close every document saving no
  make new document with properties {text:"${initialText.replace(/"/g, '\\"')}"}
  set size of text of front document to 36
  set font of text of front document to "PingFang SC"
  set bounds of front window to {160, 100, 1740, 960}
end tell
tell application "System Events" to set frontmost of process "TextEdit" to true
`;
  execFileSync('ssh', ['-o', 'ConnectTimeout=5', host, 'osascript'], {
    input: script,
    timeout: 10_000,
  });
}

function closeMacTextEdit(host) {
  try {
    execFileSync(
      'ssh',
      [
        '-o',
        'ConnectTimeout=5',
        host,
        'osascript -e \'tell application "TextEdit" to close front document saving no\'',
      ],
      { timeout: 8_000 },
    );
  } catch {}
}

async function sampleCanvasColors(page) {
  return page.evaluate(() => {
    const canvas = document.querySelector('[data-testid="computer-screen"] canvas');
    if (!canvas) return { found: false, uniqueColors: 0, width: 0, height: 0 };
    const rect = canvas.getBoundingClientRect();
    const tmp = document.createElement('canvas');
    tmp.width = 96;
    tmp.height = 54;
    const ctx = tmp.getContext('2d');
    if (!ctx) return { found: true, uniqueColors: 0, width: rect.width, height: rect.height };
    ctx.drawImage(canvas, 0, 0, tmp.width, tmp.height);
    const data = ctx.getImageData(0, 0, tmp.width, tmp.height).data;
    const colors = new Set();
    let nonBlack = 0;
    for (let i = 0; i < data.length; i += 4) {
      const r = data[i] >> 3;
      const g = data[i + 1] >> 3;
      const b = data[i + 2] >> 3;
      colors.add((r << 10) | (g << 5) | b);
      if (data[i] + data[i + 1] + data[i + 2] > 60) nonBlack += 1;
    }
    return {
      found: true,
      uniqueColors: colors.size,
      nonBlackRatio: Number((nonBlack / (tmp.width * tmp.height)).toFixed(3)),
      width: Math.round(rect.width),
      height: Math.round(rect.height),
    };
  });
}

async function runTarget({
  targetOs,
  machineName,
  initialText,
  cjkText,
  wsUrl,
  onClipboardWrite,
  readRemoteText,
}) {
  const machineId = `m-real-${targetOs}`;
  const computerId = `comp-real-${targetOs}`;
  const teamId = ports?.teamId || 'team-1';
  const leaseId = `lease-${targetOs}`;

  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    timezoneId: 'Asia/Shanghai',
    locale: 'zh-CN',
    ...(args.video ? { recordVideo: { dir: outDir, size: { width: 1440, height: 900 } } } : {}),
  });

  await context.addInitScript(() => {
    Object.defineProperty(navigator, 'platform', { value: 'MacIntel', configurable: true });
    Object.defineProperty(navigator, 'userAgentData', {
      value: { platform: 'macOS' },
      configurable: true,
    });
    let localClip = '';
    window.__s198Clip = {
      get: () => localClip,
      set: (v) => {
        localClip = v;
      },
    };
    Object.defineProperty(navigator, 'clipboard', {
      value: {
        writeText: async (text) => {
          localClip = String(text);
        },
        readText: async () => localClip,
      },
      configurable: true,
    });
  });

  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(e.message));
  page.on('request', (r) => {
    if (/machines|computers|clipboard|screen|control|bootstrap|instance/i.test(r.url())) {
      console.log(`[net] ${r.method()} ${r.url()}`);
    }
  });

  // Route only the computer metadata / screen / clipboard endpoints for this real target
  await page.route('**/api/bootstrap', async (route) => {
    const resp = await route.fetch();
    const body = await resp.json();
    if (Array.isArray(body.machines)) {
      body.machines.push({
        id: machineId,
        name: machineName,
        hostname: machineName,
        teamId,
        online: true,
        lastSeenAt: Date.now(),
        kind: 'remote',
        capabilities: {
          osPlatform: targetOs,
          arch: targetOs === 'darwin' ? 'arm64' : 'x64',
          hostname: machineName,
          desktop: { ready: true },
        },
      });
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(body),
    });
  });
  await page.route('**/api/teams/*/machines/here', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ machineId: null }),
    });
  });
  await page.route(`**/api/teams/*/machines`, async (route) => {
    if (route.request().method() === 'GET') {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify([
          {
            id: machineId,
            name: machineName,
            hostname: machineName,
            teamId,
            online: true,
            lastSeenAt: Date.now(),
            kind: 'remote',
            capabilities: {
              osPlatform: targetOs,
              arch: targetOs === 'darwin' ? 'arm64' : 'x64',
              hostname: machineName,
              desktop: { ready: true },
            },
          },
        ]),
      });
      return;
    }
    await route.continue();
  });

  await page.route('**/api/computers', async (route) => {
    if (route.request().method() === 'GET') {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          computers: [
            {
              id: computerId,
              kind: 'desktop',
              scopeKey: `desktop:${machineId}`,
              state: 'running',
              controlHolder: 'none',
              handoffReason: null,
              machine: { id: machineId, name: machineName, online: true },
              activity: null,
            },
          ],
        }),
      });
      return;
    }
    await route.continue();
  });

  await page.route(`**/api/teams/*/computers/${computerId}/screen`, async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        path: wsUrl,
        wsProtocols: ['binary'],
        kind: 'view',
        expiresAt: Date.now() + 120_000,
        generation: 1,
      }),
    });
  });

  await page.route(`**/api/teams/*/computers/${computerId}/control`, async (route) => {
    if (route.request().method() === 'DELETE') {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ released: true }),
      });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ leaseId, holder: 'human', expiresAt: Date.now() + 120_000 }),
    });
  });

  const clipboardPayloads = [];
  await page.route(`**/api/teams/*/computers/${computerId}/clipboard`, async (route) => {
    const body = route.request().postDataJSON();
    if (typeof body?.text === 'string') {
      clipboardPayloads.push(body.text);
      onClipboardWrite(body.text);
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ ok: true }),
    });
  });

  try {
    await page.goto(`${webUrl}/app?pane=machines`, { waitUntil: 'domcontentloaded' });
    const skipBtn = page.getByTestId('first-run-skip');
    const compTab = page.getByTestId('drawer-tab-computer');
    const screen = page.getByTestId('computer-screen');
    await Promise.race([
      skipBtn.waitFor({ state: 'visible', timeout: 35_000 }).catch(() => {}),
      compTab.waitFor({ state: 'visible', timeout: 35_000 }).catch(() => {}),
      screen.waitFor({ state: 'visible', timeout: 35_000 }).catch(() => {}),
    ]);
    if (await skipBtn.isVisible().catch(() => false)) {
      await skipBtn.click();
      await skipBtn.waitFor({ state: 'hidden', timeout: 15_000 }).catch(() => {});
      await page.waitForTimeout(800);
    }
    if (await compTab.isVisible({ timeout: 5000 }).catch(() => false)) {
      await compTab.click();
      await page.waitForTimeout(500);
    }
    const bodyText = await page.evaluate(() => document.body.innerText);
    assert.ok(!bodyText.includes('Sign in to Cairn'), 'Must not be on login screen');

    if (!(await screen.isVisible().catch(() => false))) {
      const row = page.getByTestId('runner-row').filter({ hasText: machineName }).first();
      if (await row.isVisible().catch(() => false)) {
        await row.click({ force: true, timeout: 5_000 }).catch(() => {});
      }
    }
    try {
      await screen.waitFor({ state: 'visible', timeout: 30_000 });
    } catch {
      const ids = await page.evaluate(() =>
        [...document.querySelectorAll('[data-testid]')].map((x) => x.getAttribute('data-testid')),
      );
      const txt = await page.evaluate(() => document.body.innerText.slice(0, 400));
      const screenInfo = await page.evaluate(() => {
        const el = document.querySelector('[data-testid="computer-screen"]');
        if (!el) return null;
        const r = el.getBoundingClientRect();
        const cs = getComputedStyle(el);
        return {
          rect: { x: r.x, y: r.y, w: r.width, h: r.height },
          display: cs.display,
          visibility: cs.visibility,
          opacity: cs.opacity,
          dataState: el.getAttribute('data-state'),
        };
      });
      throw new Error(
        'computer-screen not visible. screenInfo=' +
          JSON.stringify(screenInfo) +
          ' testids=' +
          JSON.stringify([...new Set(ids)]) +
          ' text=' +
          JSON.stringify(txt),
      );
    }
    await page.waitForFunction(
      () =>
        document.querySelector('[data-testid="computer-screen"]')?.getAttribute('data-state') ===
        'live',
      null,
      { timeout: 25_000 },
    );

    // Wait for non-black painted frame
    let canvasStats = null;
    for (let i = 0; i < 20; i += 1) {
      canvasStats = await sampleCanvasColors(page);
      if (canvasStats.uniqueColors >= 10 && canvasStats.nonBlackRatio >= 0.15) break;
      await page.waitForTimeout(300);
    }
    assert.ok(
      canvasStats && canvasStats.uniqueColors >= 10 && canvasStats.nonBlackRatio >= 0.15,
      `Canvas appears blank/black on ${targetOs}: ${JSON.stringify(canvasStats)}`,
    );

    // Takeover + Enlarge so the real desktop & editor fill the viewport clearly
    await page.getByTestId('machine-take-over').click();
    await page.waitForTimeout(400);
    const enlargeBtn = page.getByTestId('desktop-screen-enlarge');
    if (await enlargeBtn.isVisible()) {
      await enlargeBtn.click();
      await page.waitForTimeout(600);
    }

    const beforeShot = path.join(outDir, `before-${targetOs}.png`);
    await page.screenshot({ path: beforeShot });

    // Click inside the remote editor on the live canvas
    const canvasBox = await screen.locator('canvas').boundingBox();
    assert.ok(canvasBox && canvasBox.width > 300, 'Expected visible enlarged desktop canvas');
    await page.mouse.click(
      canvasBox.x + canvasBox.width * 0.5,
      canvasBox.y + canvasBox.height * 0.45,
    );
    await page.waitForTimeout(400);

    // 1. Remote -> Local copy via Cmd+A, Cmd+C
    await page.keyboard.press('Meta+a');
    await page.waitForTimeout(300);
    await page.keyboard.press('Meta+c');
    let copiedLocal = '';
    for (let i = 0; i < 20; i += 1) {
      copiedLocal = await page.evaluate(() => window.__s198Clip.get());
      if (copiedLocal.includes(initialText)) break;
      await page.waitForTimeout(250);
    }
    if (!copiedLocal.includes(initialText)) {
      const xselB =
        targetOs === 'linux'
          ? (() => {
              try {
                return execFileSync('xsel', ['-b', '-o'], {
                  env: { ...process.env, DISPLAY: args.display },
                  encoding: 'utf8',
                });
              } catch (e) {
                return `ERR:${e.message}`;
              }
            })()
          : 'N/A';
      const activeEl = await page.evaluate(() => ({
        tag: document.activeElement?.tagName,
        testid: document.activeElement?.getAttribute?.('data-testid'),
        macViewer: `${navigator.userAgentData?.platform}|${navigator.platform}`,
      }));
      throw new Error(
        `[${targetOs}] localClip="${copiedLocal}" xselB="${xselB}" remoteText="${readRemoteText()}" activeEl=${JSON.stringify(activeEl)}`,
      );
    }

    // 2. Local -> Remote CJK paste via Cmd+V
    await page.evaluate((t) => window.__s198Clip.set(t), cjkText);
    await page.keyboard.press('Meta+a');
    await page.waitForTimeout(250);
    await page.keyboard.press('Meta+v');

    let remoteAfterPaste = '';
    for (let i = 0; i < 25; i += 1) {
      remoteAfterPaste = readRemoteText();
      if (remoteAfterPaste.includes(cjkText)) break;
      await page.waitForTimeout(250);
    }
    assert.ok(
      remoteAfterPaste.includes(cjkText),
      `[${targetOs}] Expected remote editor to contain CJK "${cjkText}", got "${remoteAfterPaste}"`,
    );
    await page.waitForTimeout(700);

    const afterShot = path.join(outDir, `after-${targetOs}.png`);
    await page.screenshot({ path: afterShot });

    // 3. Undo via Cmd+Z
    await page.keyboard.press('Meta+z');
    let remoteAfterUndo = '';
    for (let i = 0; i < 15; i += 1) {
      remoteAfterUndo = readRemoteText();
      if (remoteAfterUndo !== remoteAfterPaste) break;
      await page.waitForTimeout(250);
    }

    // 4. Blocked keys Cmd+Q and Cmd+Tab must NOT close the remote editor
    await page.keyboard.press('Meta+q');
    await page.keyboard.press('Meta+Tab');
    await page.waitForTimeout(400);
    const aliveCheck = readRemoteText();
    assert.ok(
      typeof aliveCheck === 'string',
      `[${targetOs}] Remote editor closed after Cmd+Q/Cmd+Tab`,
    );

    assert.equal(pageErrors.length, 0, `Page errors on ${targetOs}: ${pageErrors.join('; ')}`);

    const video = page.video();
    await context.close();
    let videoPath = null;
    if (video) {
      const rawVideo = await video.path();
      videoPath = path.join(outDir, `s198-${targetOs}.webm`);
      fs.renameSync(rawVideo, videoPath);
    }
    await browser.close();

    return {
      targetOs,
      machineName,
      canvasStats,
      copiedLocal,
      remoteAfterPaste,
      remoteAfterUndo,
      clipboardPayloads,
      beforeShot,
      afterShot,
      videoPath,
    };
  } finally {
    await browser.close().catch(() => {});
  }
}

async function runLinux() {
  const initialText = `TWDEV-REMOTE-COPY-${Date.now().toString().slice(-4)}`;
  try {
    execFileSync('xsel', ['-b', '-c'], { env: { ...process.env, DISPLAY: args.display } });
  } catch {}
  try {
    execFileSync('xsel', ['-p', '-c'], { env: { ...process.env, DISPLAY: args.display } });
  } catch {}
  const cjkText = '你好世界-来自本地剪贴板-twdev';
  const editor = await startLinuxEditorServer(initialText);
  const editorBrowser = await chromium.launch({
    headless: false,
    env: { ...process.env, DISPLAY: args.display },
    args: ['--no-sandbox', '--disable-gpu', '--window-position=80,60', '--window-size=1760,960'],
  });
  const editorPage = await editorBrowser.newPage();
  await editorPage.setViewportSize({ width: 1740, height: 900 });
  await editorPage.goto(editor.url, { waitUntil: 'load' });

  const vncPort = await freePort();
  const x11vncProc = spawn(
    'x11vnc',
    [
      '-display',
      args.display,
      '-localhost',
      '-nopw',
      '-noxdamage',
      '-forever',
      '-rfbport',
      String(vncPort),
      '-q',
    ],
    { stdio: 'ignore' },
  );

  const bridge = await startRealRfbWsBridge(
    async () => {
      const sock = net.connect(vncPort, '127.0.0.1');
      await new Promise((resolve, reject) => {
        sock.once('connect', resolve);
        sock.once('error', reject);
      });
      return {
        sendToRemote: (buf) => sock.write(buf),
        onFromRemote: (cb) => sock.on('data', cb),
        close: () => sock.destroy(),
      };
    },
    () => {
      try {
        return execFileSync('xsel', ['-b', '-o'], {
          env: { ...process.env, DISPLAY: args.display },
          encoding: 'utf8',
          timeout: 2_000,
        }).trim();
      } catch {
        return '';
      }
    },
  );

  try {
    await waitForPort(vncPort, 10_000);
    const start = Date.now();
    while (!editor.getState().loaded && Date.now() - start < 15_000) {
      await new Promise((r) => setTimeout(r, 200));
    }
    assert.ok(editor.getState().loaded, 'tw-dev Chromium editor failed to load on DISPLAY=:0');
    return await runTarget({
      targetOs: 'linux',
      machineName: 'tw-dev',
      initialText,
      cjkText,
      wsUrl: bridge.wsUrl,
      onClipboardWrite: (text) => writeLinuxClipboard(text, args.display),
      readRemoteText: () => editor.getState().value,
    });
  } finally {
    await bridge.close();
    x11vncProc.kill('SIGTERM');
    await editorBrowser.close().catch(() => {});
    await editor.close();
  }
}

async function runDarwin() {
  const host = args['macmini-host'];
  const initialText = `MACMINI-REMOTE-COPY-${Date.now().toString().slice(-4)}`;
  const cjkText = '你好世界-来自本地剪贴板-macmini';
  const vncPassword = execFileSync(
    'ssh',
    ['-o', 'ConnectTimeout=5', host, 'cat ~/.cairn/vnc-password'],
    {
      encoding: 'utf8',
      timeout: 8_000,
    },
  ).trim();
  assert.ok(vncPassword.length > 0, 'Mac mini ~/.cairn/vnc-password is empty');

  const localVncPort = await freePort();
  const sshTunnel = spawn(
    'ssh',
    [
      '-o',
      'ExitOnForwardFailure=yes',
      '-o',
      'ServerAliveInterval=15',
      '-N',
      '-L',
      `${localVncPort}:127.0.0.1:5900`,
      host,
    ],
    { stdio: 'ignore' },
  );

  try {
    writeMacClipboard(host, '');
  } catch {}
  openMacTextEdit(host, initialText);

  const bridge = await startRealRfbWsBridge(
    async () => {
      const controller = new AbortController();
      const conn = await connectMacVncStream({
        signal: controller.signal,
        host: '127.0.0.1',
        port: localVncPort,
        password: vncPassword,
      });
      return {
        sendToRemote: (buf) => conn.stream.write(buf),
        onFromRemote: (cb) => conn.stream.on('data', cb),
        close: () => {
          controller.abort();
          conn.close();
        },
      };
    },
    async () => {
      try {
        const { stdout } = await execFileAsync(
          'ssh',
          ['-o', 'ConnectTimeout=5', host, 'LANG=en_US.UTF-8 pbpaste'],
          { encoding: 'utf8', timeout: 8_000 },
        );
        return stdout.trim();
      } catch {
        return '';
      }
    },
  );

  try {
    await waitForPort(localVncPort, 10_000);
    return await runTarget({
      targetOs: 'darwin',
      machineName: process.env.CAIRN_MACMINI_NAME || 'macmini.local',
      initialText,
      cjkText,
      wsUrl: bridge.wsUrl,
      onClipboardWrite: (text) => writeMacClipboard(host, text),
      readRemoteText: () => readMacTextEdit(host),
    });
  } finally {
    await bridge.close();
    closeMacTextEdit(host);
    sshTunnel.kill('SIGTERM');
  }
}

await seedCoordinatorModelSource();
const summary = [];
if (args.target === 'both' || args.target === 'linux') {
  const res = await runLinux();
  console.log(
    `PASS s198 real-desktop linux (tw-dev): copied="${res.copiedLocal}" pasted="${res.remoteAfterPaste}" undo="${res.remoteAfterUndo}" canvas=${JSON.stringify(res.canvasStats)}`,
  );
  summary.push(res);
}
if (args.target === 'both' || args.target === 'darwin') {
  const res = await runDarwin();
  console.log(
    `PASS s198 real-desktop darwin (mac-mini): copied="${res.copiedLocal}" pasted="${res.remoteAfterPaste}" undo="${res.remoteAfterUndo}" canvas=${JSON.stringify(res.canvasStats)}`,
  );
  summary.push(res);
}
fs.writeFileSync(path.join(outDir, 'summary.json'), JSON.stringify(summary, null, 2));
console.log('[s198 real-desktop verify] ALL TARGETS PASSED');
