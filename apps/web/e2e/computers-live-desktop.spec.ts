import type { AddressInfo } from 'node:net';
import { expect, type Page, test } from '@playwright/test';
import { type WebSocket, WebSocketServer } from 'ws';
import { mockLive, THREAD } from './chief-home-mock.js';

// A runner whose desktop is ready streams it live in the 电脑 tab (12-12): the page opens the computer-screen channel
// and draws the runner's RFB stream. These mocks play the server and the runner: the channel answer, then a real
// WebSocket server speaking minimal RFB 3.8 (no security, one solid frame), which the page's VNC client talks to as it
// would to x11vnc or the cua-driver stream through the relay.

const FB = { width: 64, height: 40 };

const runner = {
  id: 'm-tw',
  kind: 'remote',
  name: 'tw-dev',
  online: true,
  capabilities: { mcpServers: [], skills: [], osPlatform: 'linux', desktop: { ready: true } },
};

const desktopComputer = {
  id: 'comp-desk',
  kind: 'desktop',
  scopeKey: 'desktop:m-tw',
  state: 'running',
  controlHolder: 'none',
  handoffReason: null,
  machine: { id: 'm-tw', name: 'tw-dev', online: true },
  activity: null,
};

const panel = (page: Page) => page.getByRole('complementary', { name: '执行机' });
const screen = (page: Page) => panel(page).getByTestId('computer-screen');

function u16(value: number): number[] {
  return [(value >> 8) & 0xff, value & 0xff];
}

function u32(value: number): number[] {
  return [(value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff];
}

// 32 bpp, depth 24, little-endian true colour with red in the low byte: the format noVNC asks for itself.
const PIXEL_FORMAT = [32, 24, 0, 1, ...u16(255), ...u16(255), ...u16(255), 0, 8, 16, 0, 0, 0];

function serverInit(): Buffer {
  const name = Buffer.from('tw-dev');
  return Buffer.from([...u16(FB.width), ...u16(FB.height), ...PIXEL_FORMAT, ...u32(name.length), ...name]);
}

function solidFrame(): Buffer {
  const pixels = Buffer.alloc(FB.width * FB.height * 4);
  for (let i = 0; i < pixels.length; i += 4) {
    pixels[i] = 0x2a;
    pixels[i + 1] = 0x6f;
    pixels[i + 2] = 0xdb;
  }
  const head = [0, 0, ...u16(1), ...u16(0), ...u16(0), ...u16(FB.width), ...u16(FB.height), ...u32(0)];
  return Buffer.concat([Buffer.from(head), pixels]);
}

// Byte length of one client-to-server message at the head of `buf`, or null while it is incomplete.
function clientMessageLength(buf: Buffer): number | null {
  const type = buf[0];
  const known: Record<number, number> = { 0: 20, 3: 10, 4: 8, 5: 6 };
  if (type === undefined) return null;
  if (known[type] !== undefined) return buf.length >= known[type] ? known[type] : null;
  if (type === 2) return buf.length >= 4 ? 4 + 4 * buf.readUInt16BE(2) : null;
  if (type === 6) return buf.length >= 8 ? 8 + buf.readUInt32BE(4) : null;
  return buf.length;
}

// One RFB server session per WebSocket. `hold` keeps the handshake back until the test lets it go.
function playRfb(ws: WebSocket, hold: Promise<void>, pointerEvents: number[][]) {
  let stage: 'version' | 'security' | 'init' | 'normal' = 'version';
  let pending = Buffer.alloc(0);
  let framed = false;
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
        ws.send(serverInit());
      } else {
        const length = clientMessageLength(pending);
        if (length === null) return;
        const msg = pending.subarray(0, length);
        const type = msg[0];
        pending = pending.subarray(length);
        if (type === 3 && !framed) {
          framed = true;
          ws.send(solidFrame());
        } else if (type === 5 && msg.length >= 6) {
          pointerEvents.push([msg[1] ?? 0, msg.readUInt16BE(2), msg.readUInt16BE(4)]);
        }
      }
    }
  });
  void hold.then(() => ws.send(Buffer.from('RFB 003.008\n', 'ascii')));
}

async function setup(page: Page) {
  const sockets: WebSocket[] = [];
  const opened: unknown[] = [];
  const pointerEvents: number[][] = [];
  let release!: () => void;
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  let releaseAgain!: () => void;
  const holdAgain = new Promise<void>((resolve) => {
    releaseAgain = resolve;
  });
  const relay = new WebSocketServer({
    host: '127.0.0.1',
    port: 0,
    handleProtocols: (protocols) => (protocols.has('binary') ? 'binary' : false),
  });
  relay.on('connection', (ws) => {
    sockets.push(ws);
    // The first stream waits for `release`, every later one (a retry) for `releaseAgain`.
    playRfb(ws, sockets.length === 1 ? hold : holdAgain, pointerEvents);
  });
  await new Promise<void>((resolve) => relay.once('listening', () => resolve()));
  page.once('close', () => relay.close());
  const screenUrl = `ws://127.0.0.1:${(relay.address() as AddressInfo).port}/desktop-stream`;
  let leaseSeq = 0;
  await mockLive(page, { threads: [THREAD], messages: [], machines: [runner] }, (path, route, json) => {
    if (path === '/api/computers' && route.request().method() === 'GET') {
      return json({ computers: [desktopComputer] });
    }
    if (path === '/api/teams/t1/computers/comp-desk/screen' && route.request().method() === 'POST') {
      opened.push(route.request().postDataJSON());
      return json({
        path: screenUrl,
        wsProtocols: ['binary'],
        kind: 'view',
        expiresAt: Date.now() + 60_000,
        generation: 1,
      });
    }
    if (path === '/api/teams/t1/computers/comp-desk/control') {
      if (route.request().method() === 'POST') {
        leaseSeq += 1;
        return json({
          leaseId: `lease-${leaseSeq}`,
          holder: 'human',
          expiresAt: Date.now() + 60_000,
        });
      }
      if (route.request().method() === 'DELETE') {
        return json({ released: true });
      }
    }
    return undefined;
  });
  return { sockets, opened, pointerEvents, release, releaseAgain };
}

test('a ready desktop streams live: 正在连接 while the stream opens, then the runner’s screen with 接管', async ({
  page,
}) => {
  const env = await setup(page);
  await page.goto('/app?pane=machines');
  await expect(screen(page)).toHaveAttribute('data-state', 'connecting');
  await expect(screen(page).getByTestId('desktop-live-notice')).toHaveText('正在连接');
  await expect.poll(() => env.opened).toEqual([{ kind: 'view' }]);
  await expect(panel(page).getByTestId('machine-take-over')).toHaveCount(0);

  env.release();
  await expect(screen(page)).toHaveAttribute('data-state', 'live');
  const live = screen(page).getByRole('img', { name: 'tw-dev 的屏幕' });
  await expect(live).toBeVisible();
  await expect(live.locator('canvas')).toHaveJSProperty('width', FB.width);
  await expect(screen(page).getByTestId('desktop-live-notice')).toHaveCount(0);
  await expect(panel(page).getByTestId('machine-take-over')).toHaveText('接管');
  await expect(panel(page).getByTestId('computer-status')).toContainText('只看画面，Coordinator 照常工作');
});

test('a stream that drops says 连接已断开 over its last frame, and 重新连接 brings the desktop back', async ({ page }) => {
  const env = await setup(page);
  env.release();
  await page.goto('/app?pane=machines');
  await expect(screen(page)).toHaveAttribute('data-state', 'live');

  env.sockets[0]?.close();
  await expect(screen(page)).toHaveAttribute('data-state', 'lost');
  const notice = screen(page).getByTestId('desktop-live-notice');
  await expect(notice).toContainText('连接已断开');
  await expect(screen(page).getByTestId('desktop-live-last-frame')).toBeVisible();
  await expect(panel(page).getByTestId('machine-take-over')).toHaveCount(0);

  // 重新连接 opens the channel again at once and says 正在连接 until the runner answers.
  const before = env.opened.length;
  await notice.getByRole('button', { name: '重新连接' }).click();
  await expect(screen(page)).toHaveAttribute('data-state', 'connecting');
  await expect.poll(() => env.opened.length).toBeGreaterThan(before);
  env.releaseAgain();
  await expect(screen(page)).toHaveAttribute('data-state', 'live');
  await expect(panel(page).getByTestId('machine-take-over')).toHaveText('接管');
});

test('接管 and 交还 flip viewOnly in place on one RFB connection without reconnecting', async ({ page }) => {
  const env = await setup(page);
  env.release();
  await page.goto('/app?pane=machines');
  await expect(screen(page)).toHaveAttribute('data-state', 'live');
  expect(env.sockets).toHaveLength(1);
  expect(env.opened).toHaveLength(1);

  const btn = panel(page).getByTestId('machine-take-over');
  await btn.click();
  await expect(btn).toHaveText('交还');
  await expect(screen(page).getByTestId('desktop-live')).toHaveAttribute('data-interactive', 'true');
  await expect(screen(page).getByTestId('desktop-live-notice')).toHaveCount(0);
  expect(env.sockets).toHaveLength(1);
  expect(env.opened).toHaveLength(1);

  const canvas = screen(page).locator('canvas');
  const box = await canvas.boundingBox();
  expect(box).not.toBeNull();
  if (box) {
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * 0.75, box.y + box.height * 0.75);
    await page.mouse.up();
  }
  await expect.poll(() => env.pointerEvents.length).toBeGreaterThan(0);

  await btn.click();
  await expect(btn).toHaveText('接管');
  await expect(screen(page).getByTestId('desktop-live')).toHaveAttribute('data-interactive', 'false');
  await expect(screen(page).getByTestId('desktop-live-notice')).toHaveCount(0);
  expect(env.sockets).toHaveLength(1);
  expect(env.opened).toHaveLength(1);
});

test('放大 fills the app window without remounting and Escape shrinks it back', async ({ page }) => {
  const env = await setup(page);
  env.release();
  await page.goto('/app?pane=machines');
  await expect(screen(page)).toHaveAttribute('data-state', 'live');
  expect(env.sockets).toHaveLength(1);

  const enlarge = screen(page).getByTestId('desktop-screen-enlarge');
  await expect(enlarge).toHaveAttribute('aria-label', '放大');
  await enlarge.click();
  const overlay = page.getByTestId('computer-screen');
  await expect(overlay).toHaveAttribute('data-enlarged', 'true');
  await expect(overlay.getByTestId('desktop-screen-enlarge')).toHaveAttribute('aria-label', '缩小');
  const box = await overlay.boundingBox();
  const vp = page.viewportSize();
  expect(box && vp && box.width >= vp.width - 2 && box.height >= vp.height - 2).toBe(true);
  expect(env.sockets).toHaveLength(1);

  await page.keyboard.press('Escape');
  await expect(screen(page)).not.toHaveAttribute('data-enlarged', 'true');
  await expect(enlarge).toHaveAttribute('aria-label', '放大');
  expect(env.sockets).toHaveLength(1);
});

test('放大 renders above app-shell chrome and clears macOS traffic-light safe area', async ({ page }) => {
  const env = await setup(page);
  env.release();
  await page.addInitScript(() => window.localStorage.setItem('cairn.sidebar-collapsed', '1'));
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/app?pane=machines');
  await page.evaluate(() => {
    document.documentElement.setAttribute('data-shell', 'mac-desktop');
    document.documentElement.removeAttribute('data-fullscreen');
  });
  await expect(screen(page)).toHaveAttribute('data-state', 'live');

  await screen(page).getByTestId('desktop-screen-enlarge').click();
  const enlarged = page.getByTestId('computer-screen');
  await expect(enlarged).toHaveAttribute('data-enlarged', 'true');
  expect(env.sockets).toHaveLength(1);

  const audit = await page.evaluate(() => {
    const overlay = document.querySelector('[data-testid="computer-screen"][data-enlarged="true"]');
    const header = overlay?.querySelector('[data-testid="computer-name-row"]');
    const caption = overlay?.querySelector('[data-testid="computer-screen-caption"]');
    if (!overlay || !header || !caption) return null;
    const h = header.getBoundingClientRect();
    const c = caption.getBoundingClientRect();
    const hit = document.elementFromPoint(c.left + 8, c.top + c.height / 2);
    const rootStyle = getComputedStyle(document.documentElement);
    const safeTop = Number.parseFloat(rootStyle.getPropertyValue('--titlebar-inset-top')) || 0;
    const safeLeft = Number.parseFloat(rootStyle.getPropertyValue('--titlebar-inset-left')) || 0;
    return {
      captionInsideOverlay: hit !== null && overlay.contains(hit),
      headerTop: h.top,
      safeTop,
      safeLeft,
    };
  });
  expect(audit).not.toBeNull();
  expect(audit?.captionInsideOverlay).toBe(true);
  expect(audit?.headerTop).toBeGreaterThanOrEqual(audit?.safeTop ?? 40);
});

test('放大 renders via document.body portal and prevents sidebar/side-panel resize handles from leaking or dragging (s279)', async ({
  page,
}) => {
  const env = await setup(page);
  env.release();
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/app?pane=machines');
  await expect(screen(page)).toHaveAttribute('data-state', 'live');

  const sidebarHandle = page.getByTestId('sidebar-resize-handle');
  const sidePanelHandle = page.getByTestId('side-panel-resize');
  const sidebarBoxBefore = await page.locator('aside').first().boundingBox();
  const sidePanelBoxBefore = await panel(page).boundingBox();
  const sidebarHandleBox = await sidebarHandle.boundingBox();
  const sidePanelHandleBox = await sidePanelHandle.boundingBox();
  expect(sidebarBoxBefore && sidePanelBoxBefore && sidebarHandleBox && sidePanelHandleBox).toBeTruthy();

  await screen(page).getByTestId('desktop-screen-enlarge').click();
  const overlay = page.getByTestId('computer-screen');
  await expect(overlay).toHaveAttribute('data-enlarged', 'true');
  expect(env.sockets).toHaveLength(1);

  const portalCheck = await page.evaluate(() => {
    const el = document.querySelector('[data-testid="computer-screen"][data-enlarged="true"]');
    const inSidePanel = el?.closest('aside.side-panel') !== null;
    const directBodyPortal =
      el?.parentElement === document.body || el?.parentElement?.parentElement === document.body;
    return { inSidePanel, directBodyPortal };
  });
  expect(portalCheck.inSidePanel).toBe(false);
  expect(portalCheck.directBodyPortal).toBe(true);

  const points = [
    {
      name: 'sidebar-resize-handle',
      x: (sidebarHandleBox?.x ?? 0) + (sidebarHandleBox?.width ?? 0) / 2,
      y: (sidebarHandleBox?.y ?? 0) + (sidebarHandleBox?.height ?? 0) / 2,
    },
    {
      name: 'side-panel-resize',
      x: (sidePanelHandleBox?.x ?? 0) + (sidePanelHandleBox?.width ?? 0) / 2,
      y: (sidePanelHandleBox?.y ?? 0) + (sidePanelHandleBox?.height ?? 0) / 2,
    },
  ];

  for (const pt of points) {
    await page.mouse.move(pt.x, pt.y);
    const hitInfo = await page.evaluate(({ x, y }) => {
      const overlayEl = document.querySelector('[data-testid="computer-screen"][data-enlarged="true"]');
      const hit = document.elementFromPoint(x, y);
      const cursor = hit ? getComputedStyle(hit).cursor : '';
      return {
        insideOverlay: overlayEl !== null && hit !== null && overlayEl.contains(hit),
        hitTestId: hit?.getAttribute('data-testid') ?? null,
        cursor,
      };
    }, pt);
    expect(hitInfo.insideOverlay, `${pt.name} leaked through enlarged overlay`).toBe(true);
    expect(hitInfo.cursor, `${pt.name} exposed resize cursor`).not.toContain('resize');

    await page.mouse.down();
    await page.mouse.move(pt.x + 80, pt.y, { steps: 5 });
    await page.mouse.up();
  }

  await page.keyboard.press('Escape');
  await expect(overlay).not.toHaveAttribute('data-enlarged', 'true');
  const sidebarBoxAfter = await page.locator('aside').first().boundingBox();
  const sidePanelBoxAfter = await panel(page).boundingBox();
  expect(Math.abs((sidebarBoxAfter?.width ?? 0) - (sidebarBoxBefore?.width ?? 0))).toBeLessThanOrEqual(1);
  expect(Math.abs((sidePanelBoxAfter?.width ?? 0) - (sidePanelBoxBefore?.width ?? 0))).toBeLessThanOrEqual(1);
  expect(env.sockets).toHaveLength(1);
});
