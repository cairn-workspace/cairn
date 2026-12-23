#!/usr/bin/env node
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';

const DEFAULT_TIMEOUT_MS = 20_000;
const MIN_CANVAS_UNIQUE_COLORS = 5;

function parseArgs(argv) {
  const opts = {
    url: '',
    out: '',
    selector: '',
    expectCanvas: '',
    action: '',
    allowUnauthenticated: false,
    timeoutMs: DEFAULT_TIMEOUT_MS,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--url' && argv[i + 1]) opts.url = argv[++i];
    else if (a === '--out' && argv[i + 1]) opts.out = argv[++i];
    else if (a === '--selector' && argv[i + 1]) opts.selector = argv[++i];
    else if (a === '--expect-canvas' && argv[i + 1]) opts.expectCanvas = argv[++i];
    else if (a === '--action' && argv[i + 1]) opts.action = argv[++i];
    else if (a === '--allow-unauthenticated') opts.allowUnauthenticated = true;
    else if (a === '--timeout-ms' && argv[i + 1])
      opts.timeoutMs = Number(argv[++i]) || DEFAULT_TIMEOUT_MS;
    else throw new Error(`Unknown or incomplete argument: ${a}`);
  }
  if (!opts.url) throw new Error('Missing required --url <http-url>');
  if (!opts.out) throw new Error('Missing required --out <png-path>');
  return opts;
}

function loadPlaywright() {
  const require = createRequire(import.meta.url);
  const candidates = [
    '@playwright/test',
    path.resolve(process.cwd(), 'node_modules', '@playwright', 'test'),
    path.join(os.homedir(), 'deploy-build', 'node_modules', '@playwright', 'test'),
  ];
  for (const id of candidates) {
    try {
      const mod = require(id);
      if (mod?.chromium) return mod.chromium;
    } catch {}
  }
  throw new Error('Could not resolve @playwright/test chromium');
}

async function sampleCanvasPixels(page, canvasSelector) {
  return page.evaluate((sel) => {
    const canvas = document.querySelector(sel);
    if (!canvas) return { found: false, reason: `Canvas not found: ${sel}` };
    const rect = canvas.getBoundingClientRect();
    if (!(rect.width > 0 && rect.height > 0)) {
      return {
        found: true,
        width: rect.width,
        height: rect.height,
        reason: `Canvas has zero bounding box: ${sel}`,
      };
    }
    const w = Math.max(1, canvas.width || Math.round(rect.width));
    const h = Math.max(1, canvas.height || Math.round(rect.height));
    const off = document.createElement('canvas');
    off.width = w;
    off.height = h;
    const ctx = off.getContext('2d');
    if (!ctx) return { found: true, reason: 'Could not acquire 2d context for canvas sampling' };
    ctx.drawImage(canvas, 0, 0, w, h);
    const data = ctx.getImageData(0, 0, w, h).data;
    const stepX = Math.max(1, Math.floor(w / 40));
    const stepY = Math.max(1, Math.floor(h / 40));
    const colors = new Set();
    const samples = [];
    for (let y = 0; y < h; y += stepY) {
      for (let x = 0; x < w; x += stepX) {
        const idx = (y * w + x) * 4;
        const r = data[idx];
        const g = data[idx + 1];
        const b = data[idx + 2];
        colors.add(`${r},${g},${b}`);
        samples.push(r, g, b);
      }
    }
    return {
      found: true,
      width: rect.width,
      height: rect.height,
      uniqueColors: colors.size,
      samples,
    };
  }, canvasSelector);
}

async function performAction(page, action, timeoutMs) {
  const colonIdx = action.indexOf(':');
  if (colonIdx <= 0) throw new Error(`Invalid --action format (expected kind:arg): ${action}`);
  const kind = action.slice(0, colonIdx);
  const arg = action.slice(colonIdx + 1);
  if (kind === 'click') {
    await page.locator(arg).first().click({ timeout: timeoutMs });
  } else if (kind === 'type') {
    await page.keyboard.type(arg);
  } else if (kind === 'key') {
    await page.keyboard.press(arg);
  } else {
    throw new Error(`Unsupported --action kind: ${kind}`);
  }
  await page.waitForTimeout(150);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const chromium = loadPlaywright();
  const browser = await chromium.launch({ headless: true });
  try {
    const context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      timezoneId: 'Asia/Shanghai',
    });
    const page = await context.newPage();
    await page.goto(opts.url, { waitUntil: 'domcontentloaded', timeout: opts.timeoutMs });
    await page.waitForLoadState('networkidle', { timeout: 2500 }).catch(() => {});
    await page.waitForTimeout(150);

    if (!opts.allowUnauthenticated) {
      const bodyText = await page.evaluate(() => document.body?.innerText || '');
      if (/Sign in to Cairn/i.test(bodyText)) {
        throw new Error('Rejected unauthenticated login screen ("Sign in to Cairn")');
      }
      if (/Connect a model source/i.test(bodyText)) {
        throw new Error('Rejected unauthenticated onboarding screen ("Connect a model source")');
      }
    }

    if (opts.selector) {
      const loc = page.locator(opts.selector).first();
      await loc.waitFor({ state: 'visible', timeout: opts.timeoutMs });
      const box = await loc.boundingBox();
      if (!box || box.width <= 0 || box.height <= 0) {
        throw new Error(`Target selector has non-visible bounding box: ${opts.selector}`);
      }
    }

    let beforeCanvas = null;
    if (opts.expectCanvas) {
      const canvasLoc = page.locator(opts.expectCanvas).first();
      await canvasLoc.waitFor({ state: 'visible', timeout: opts.timeoutMs });
      beforeCanvas = await sampleCanvasPixels(page, opts.expectCanvas);
      if (beforeCanvas.reason) throw new Error(beforeCanvas.reason);
      if (beforeCanvas.uniqueColors < MIN_CANVAS_UNIQUE_COLORS) {
        throw new Error(
          `Rejected monochrome/blank canvas (${beforeCanvas.uniqueColors} unique RGB colors < ${MIN_CANVAS_UNIQUE_COLORS})`,
        );
      }
    }

    let changedPixels = null;
    if (opts.action) {
      await performAction(page, opts.action, opts.timeoutMs);
      if (opts.expectCanvas && beforeCanvas) {
        const afterCanvas = await sampleCanvasPixels(page, opts.expectCanvas);
        if (afterCanvas.reason) throw new Error(afterCanvas.reason);
        let diff = 0;
        const len = Math.min(beforeCanvas.samples.length, afterCanvas.samples.length);
        for (let i = 0; i < len; i += 3) {
          if (
            beforeCanvas.samples[i] !== afterCanvas.samples[i] ||
            beforeCanvas.samples[i + 1] !== afterCanvas.samples[i + 1] ||
            beforeCanvas.samples[i + 2] !== afterCanvas.samples[i + 2]
          ) {
            diff += 1;
          }
        }
        changedPixels = diff;
        if (diff === 0) {
          throw new Error(
            `Rejected frozen canvas: 0 sampled pixels changed after action "${opts.action}"`,
          );
        }
      }
    }

    const outPath = path.resolve(opts.out);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    await page.screenshot({ path: outPath });

    console.log(
      JSON.stringify({
        ok: true,
        url: opts.url,
        out: outPath,
        uniqueColors: beforeCanvas?.uniqueColors ?? null,
        changedPixels,
      }),
    );
  } finally {
    await browser.close();
  }
}

main().catch((err) => {
  console.error(`[capture-review-shot] ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
