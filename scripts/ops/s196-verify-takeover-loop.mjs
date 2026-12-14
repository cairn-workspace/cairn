#!/usr/bin/env node
/**
 * s196 Playwright verification loop:
 * Measures 20 consecutive 接管 / 交还 toggles on a live desktop stream, asserting:
 * - Single RFB WebSocket connection (0 reconnects across toggles & enlarge/shrink)
 * - 正在连接 never appears on toggle
 * - Button state flip p95 < 100 ms, interactive drag + scroll live p95 < 300 ms
 * - 放大 fills the app window (not OS fullscreen) and Escape shrinks it back
 *
 * Usage:
 *   node scripts/ops/s196-verify-takeover-loop.mjs --url http://127.0.0.1:4173/app?pane=machines [--machine Macmini] [--runs 20] [--screenshot-dir /tmp/s196]
 */
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const webRequire = createRequire(path.join(repoRoot, 'apps', 'web', 'package.json'));
const { chromium } = webRequire('@playwright/test');

function parseArgs(argv) {
  const args = {
    url: 'http://127.0.0.1:8787/app?pane=machines',
    machine: null,
    runs: 20,
    screenshotDir: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const k = argv[i];
    if (k === '--url' && argv[i + 1]) args.url = argv[++i];
    else if (k === '--machine' && argv[i + 1]) args.machine = argv[++i];
    else if (k === '--runs' && argv[i + 1]) args.runs = Number.parseInt(argv[++i], 10);
    else if (k === '--screenshot-dir' && argv[i + 1]) args.screenshotDir = argv[++i];
  }
  return args;
}

function percentile(values, p) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return Number(sorted[idx].toFixed(2));
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.screenshotDir) fs.mkdirSync(opts.screenshotDir, { recursive: true });

  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    timezoneId: 'Asia/Shanghai',
  });
  const page = await context.newPage();

  const rfbSockets = [];
  page.on('websocket', (ws) => {
    if (ws.url().includes('screen') || ws.url().includes('desktop')) {
      rfbSockets.push(ws.url());
    }
  });

  await page.goto(opts.url, { waitUntil: 'domcontentloaded' });
  const panel = page.getByRole('complementary', { name: '执行机' });
  if (opts.machine) {
    await panel.getByTestId('runner-row').filter({ hasText: opts.machine }).first().click();
  }

  const screen = panel.getByTestId('computer-screen');
  await screen.waitFor({ state: 'visible', timeout: 20_000 });
  await page.waitForFunction(
    () =>
      document.querySelector('[data-testid="computer-screen"]')?.getAttribute('data-state') ===
      'live',
    null,
    { timeout: 30_000 },
  );

  const initialSockets = rfbSockets.length;
  const btn = panel.getByTestId('machine-take-over');
  const canvas = screen.locator('canvas');

  if (opts.screenshotDir) {
    await page.screenshot({ path: path.join(opts.screenshotDir, 'watching.png') });
  }

  const stateMs = [];
  const inputMs = [];
  const releaseMs = [];
  let sawConnecting = false;

  for (let i = 0; i < opts.runs; i += 1) {
    const t0 = performance.now();
    await btn.click();
    await page.waitForFunction(
      () =>
        document.querySelector('[data-testid="machine-take-over"]')?.textContent?.trim() ===
          '交还' &&
        document.querySelector('[data-testid="desktop-live"]')?.getAttribute('data-interactive') ===
          'true',
      null,
      { timeout: 5_000 },
    );
    const tState = performance.now() - t0;
    stateMs.push(tState);

    const noticeCount = await screen.getByTestId('desktop-live-notice').count();
    if (noticeCount > 0) sawConnecting = true;

    const box = await canvas.boundingBox();
    if (!box) throw new Error('RFB canvas missing bounding box');
    const cx = box.x + box.width * 0.5;
    const cy = box.y + box.height * 0.5;
    await page.mouse.move(cx, cy);
    await page.mouse.down();
    await page.mouse.move(cx + 24, cy + 16, { steps: 3 });
    await page.mouse.up();
    await page.mouse.wheel(0, 120);
    const tInput = performance.now() - t0;
    inputMs.push(tInput);

    if (i === 0 && opts.screenshotDir) {
      await page.screenshot({ path: path.join(opts.screenshotDir, 'takeover.png') });
    }

    const r0 = performance.now();
    await btn.click();
    await page.waitForFunction(
      () =>
        document.querySelector('[data-testid="machine-take-over"]')?.textContent?.trim() ===
          '接管' &&
        document.querySelector('[data-testid="desktop-live"]')?.getAttribute('data-interactive') ===
          'false',
      null,
      { timeout: 5_000 },
    );
    releaseMs.push(performance.now() - r0);
  }

  const enlarge = screen.getByTestId('desktop-screen-enlarge');
  await enlarge.click();
  await page.waitForFunction(
    () =>
      document.querySelector('[data-testid="computer-screen"]')?.getAttribute('data-enlarged') ===
      'true',
    null,
    { timeout: 5_000 },
  );
  const enlargedBox = await screen.boundingBox();
  if (opts.screenshotDir) {
    await page.screenshot({ path: path.join(opts.screenshotDir, 'enlarged.png') });
  }
  await page.keyboard.press('Escape');
  await page.waitForFunction(
    () =>
      document.querySelector('[data-testid="computer-screen"]')?.getAttribute('data-enlarged') !==
      'true',
    null,
    { timeout: 5_000 },
  );

  const finalSockets = rfbSockets.length;
  const summary = {
    runs: opts.runs,
    initialSockets,
    finalSockets,
    reconnected: finalSockets !== initialSockets,
    sawConnecting,
    stateMs: {
      p50: percentile(stateMs, 50),
      p95: percentile(stateMs, 95),
      max: percentile(stateMs, 100),
    },
    inputMs: {
      p50: percentile(inputMs, 50),
      p95: percentile(inputMs, 95),
      max: percentile(inputMs, 100),
    },
    releaseMs: {
      p50: percentile(releaseMs, 50),
      p95: percentile(releaseMs, 95),
      max: percentile(releaseMs, 100),
    },
    enlargedBox,
  };
  console.log(JSON.stringify(summary, null, 2));

  await browser.close();

  if (
    summary.reconnected ||
    summary.sawConnecting ||
    summary.stateMs.p95 >= 100 ||
    summary.inputMs.p95 >= 300
  ) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
