import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';
import { enUSScene } from '../../apps/nsh/src/i18n/en-US/scene.ts';
import { zhCNScene } from '../../apps/nsh/src/i18n/zh-CN/scene.ts';
import { buildProductScene } from './build-product-scene.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const SITE_FONTS_DIR = join(REPO_ROOT, 'site/public/fonts');

const WIDE_VIEWPORT = { width: 1088, height: 660 };
const NARROW_VIEWPORT = { width: 358, height: 560 };

export const SCENE_SCREENSHOT_TARGETS = [
  {
    output: 'site/public/img/window-en-light.webp',
    lang: 'en',
    colorScheme: 'light',
    viewport: WIDE_VIEWPORT,
  },
  {
    output: 'site/public/img/window-en-dark.webp',
    lang: 'en',
    colorScheme: 'dark',
    viewport: WIDE_VIEWPORT,
  },
  {
    output: 'site/public/img/window-en-light-narrow.webp',
    lang: 'en',
    colorScheme: 'light',
    viewport: NARROW_VIEWPORT,
  },
  {
    output: 'site/public/img/window-en-dark-narrow.webp',
    lang: 'en',
    colorScheme: 'dark',
    viewport: NARROW_VIEWPORT,
  },
  {
    output: 'site/public/img/window-zh-light.webp',
    lang: 'zh',
    colorScheme: 'light',
    viewport: WIDE_VIEWPORT,
  },
  {
    output: 'site/public/img/window-zh-dark.webp',
    lang: 'zh',
    colorScheme: 'dark',
    viewport: WIDE_VIEWPORT,
  },
  {
    output: 'site/public/img/window-zh-light-narrow.webp',
    lang: 'zh',
    colorScheme: 'light',
    viewport: NARROW_VIEWPORT,
  },
  {
    output: 'site/public/img/window-zh-dark-narrow.webp',
    lang: 'zh',
    colorScheme: 'dark',
    viewport: NARROW_VIEWPORT,
  },
  {
    output: 'docs/assets/readme/hero-en-light.webp',
    lang: 'en',
    colorScheme: 'light',
    viewport: WIDE_VIEWPORT,
  },
  {
    output: 'docs/assets/readme/hero-en-dark.webp',
    lang: 'en',
    colorScheme: 'dark',
    viewport: WIDE_VIEWPORT,
  },
  {
    output: 'docs/assets/readme/hero-zh-light.webp',
    lang: 'zh',
    colorScheme: 'light',
    viewport: WIDE_VIEWPORT,
  },
  {
    output: 'docs/assets/readme/hero-zh-dark.webp',
    lang: 'zh',
    colorScheme: 'dark',
    viewport: WIDE_VIEWPORT,
  },
];

async function launchBrowser() {
  if (process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH) {
    return chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
  }
  try {
    return await chromium.launch({ channel: process.env.CI ? 'chrome' : undefined });
  } catch (err) {
    for (const candidate of [
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
      '/usr/bin/google-chrome',
    ]) {
      if (existsSync(candidate)) return chromium.launch({ executablePath: candidate });
    }
    throw err;
  }
}

async function encodePngToWebp(page, pngBuffer) {
  const pngBase64 = pngBuffer.toString('base64');
  const webpDataUrl = await page.evaluate(async (base64) => {
    const img = new Image();
    img.src = `data:image/png;base64,${base64}`;
    await img.decode();
    const canvas = document.createElement('canvas');
    canvas.width = img.naturalWidth;
    canvas.height = img.naturalHeight;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(img, 0, 0);
    return canvas.toDataURL('image/webp', 0.92);
  }, pngBase64);
  const comma = webpDataUrl.indexOf(',');
  return Buffer.from(webpDataUrl.slice(comma + 1), 'base64');
}

function hostHtml(lang) {
  return `<!doctype html><html><head><meta charset="utf-8"><style>html,body,iframe{margin:0;padding:0;width:100%;height:100%;border:0;display:block;overflow:hidden}</style></head><body><iframe id="scene" src="/scene/index.html?lang=${lang}"></iframe></body></html>`;
}

export async function captureSceneScreenshots({
  repoRoot = REPO_ROOT,
  targets = SCENE_SCREENSHOT_TARGETS,
} = {}) {
  const sceneDir = mkdtempSync(join(tmpdir(), 'cairn-scene-shot-'));
  try {
    buildProductScene(sceneDir);
    const browser = await launchBrowser();
    try {
      const cache = new Map();
      const encoderPage = await browser.newPage();

      for (const target of targets) {
        const key = `${target.lang}:${target.colorScheme}:${target.viewport.width}x${target.viewport.height}`;
        let webpBuffer = cache.get(key);
        if (!webpBuffer) {
          const context = await browser.newContext({
            viewport: target.viewport,
            deviceScaleFactor: 2,
            colorScheme: target.colorScheme,
            reducedMotion: 'no-preference',
          });
          try {
            const page = await context.newPage();
            await page.route('https://scene.test/**', (route) => {
              const url = new URL(route.request().url());
              const pathname = decodeURIComponent(url.pathname);
              if (pathname === '/' || pathname === '/host.html') {
                return route.fulfill({
                  contentType: 'text/html; charset=utf-8',
                  body: hostHtml(target.lang),
                });
              }
              if (pathname.startsWith('/scene/')) {
                const sceneFile = join(sceneDir, pathname.slice('/scene/'.length));
                if (existsSync(sceneFile)) return route.fulfill({ path: sceneFile });
              }
              if (pathname.startsWith('/fonts/')) {
                const fontFile = join(SITE_FONTS_DIR, pathname.slice('/fonts/'.length));
                if (existsSync(fontFile)) return route.fulfill({ path: fontFile });
              }
              return route.fulfill({ status: 404 });
            });
            await page.goto(`https://scene.test/?lang=${target.lang}`);
            const frame = page.frameLocator('#scene');
            const status = frame.locator('#status');
            await page.waitForFunction(() => {
              const iframe = document.querySelector('#scene');
              const shown = iframe?.contentDocument?.querySelector('#status');
              return Boolean(shown && (shown.hidden || shown.querySelector('button')));
            });
            if (await status.isVisible())
              throw new Error(`ProductScene failed to open: ${await status.innerText()}`);
            const brief = (target.lang === 'zh' ? zhCNScene : enUSScene)['scene.ask'];
            await frame.getByText(brief, { exact: true }).first().waitFor();
            await page.evaluate(async () => {
              const iframe = document.querySelector('#scene');
              iframe.contentWindow.postMessage({ scene: 'pause' }, location.origin);
              if (iframe?.contentDocument?.fonts) await iframe.contentDocument.fonts.ready;
              await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
            });
            const pngBuffer = await page.screenshot({ type: 'png' });
            webpBuffer = await encodePngToWebp(encoderPage, pngBuffer);
            cache.set(key, webpBuffer);
          } finally {
            await context.close();
          }
        }
        const dest = resolve(repoRoot, target.output);
        mkdirSync(dirname(dest), { recursive: true });
        writeFileSync(dest, webpBuffer);
        console.log(`Captured ${target.output} (${webpBuffer.length} bytes)`);
      }
    } finally {
      await browser.close();
    }
  } finally {
    rmSync(sceneDir, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await captureSceneScreenshots();
}
