import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Browser } from '@playwright/test';

interface WidgetColors {
  ground: string;
  foreground: string;
  muted: string;
  tile: string;
  line: string;
  accent: string;
  accentForeground: string;
  series: readonly string[];
}

interface WidgetHost {
  readonly colors: Record<'light' | 'dark', WidgetColors>;
  readonly widgetDocument: (html: string, colors: WidgetColors, dark: boolean) => string;
}

const SERIES = ['slate', 'amber', 'moss', 'rose', 'plum', 'teal', 'gray'];

let cachedHost: Promise<WidgetHost> | undefined;

function loadWidgetHost(): Promise<WidgetHost> {
  if (cachedHost === undefined) {
    cachedHost = (async () => {
      const colorsUrl = new URL('../../../apps/nsh/src/lib/project-colors.ts', import.meta.url)
        .href;
      const widgetUrl = new URL('../../../apps/nsh/src/lib/widget.ts', import.meta.url).href;
      const { projectColorValue } = (await import(colorsUrl)) as {
        projectColorValue: (name: string, dark: boolean) => string | undefined;
      };
      const { widgetDocument } = (await import(widgetUrl)) as {
        widgetDocument: (html: string, colors: WidgetColors, dark: boolean) => string;
      };
      const series = (dark: boolean) =>
        SERIES.map((name) => projectColorValue(name, dark) ?? '#888');
      return {
        widgetDocument,
        colors: {
          light: {
            ground: '#ffffff',
            foreground: '#1d1d1f',
            muted: '#6e6e73',
            tile: '#f5f5f5',
            line: '#e6e6e6',
            accent: '#1d1d1f',
            accentForeground: '#ffffff',
            series: series(false),
          },
          dark: {
            ground: '#1a1a1b',
            foreground: '#ececec',
            muted: '#9b9b9f',
            tile: '#262627',
            line: '#333334',
            accent: '#ececec',
            accentForeground: '#1a1a1b',
            series: series(true),
          },
        },
      };
    })();
  }
  return cachedHost;
}

export type DrawingFault =
  | 'blank'
  | 'script-error'
  | 'network'
  | 'too-wide'
  | 'low-contrast'
  | 'text-size'
  | 'dead-control'
  | 'no-control';

export interface DrawingCheck {
  readonly faults: ReadonlyArray<{ readonly fault: DrawingFault; readonly detail: string }>;
  readonly text: string;
}

const WORDS = `const wordsOf = () => {
  const copy = document.body.cloneNode(true);
  copy.querySelectorAll('script,style').forEach((el) => el.remove());
  return [...copy.querySelectorAll('*')].map((el) => [...el.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent.trim()).join(' ')).filter(Boolean).join('\\n');
};`;

const MEASURE = `(() => {
  ${WORDS}
  const rgba = (value) => {
    const m = /rgba?\\(([^)]+)\\)/.exec(value);
    if (!m) return null;
    const p = m[1].split(/[,\\s/]+/).filter(Boolean).map(Number);
    return [p[0], p[1], p[2], p[3] === undefined ? 1 : p[3]];
  };
  const over = (a, b) => [0, 1, 2].map((i) => a[i] * a[3] + b[i] * (1 - a[3]));
  const lum = (c) => c.slice(0, 3).map((v) => v / 255).map((v) => v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)
    .reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);
  const base = rgba(getComputedStyle(document.body).backgroundColor);
  const faint = [];
  for (const el of document.body.querySelectorAll('*')) {
    if (el.closest('svg,script,style')) continue;
    const words = [...el.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent).join('').trim();
    const box = el.getBoundingClientRect();
    if (!words || !box.width || !box.height) continue;
    const chain = [];
    let image = false;
    for (let at = el; at && at !== document.body; at = at.parentElement) {
      const style = getComputedStyle(at);
      if (style.backgroundImage !== 'none' || style.position === 'absolute') image = true;
      const colour = rgba(style.backgroundColor);
      if (colour && colour[3] > 0) chain.unshift(colour);
    }
    const ink = rgba(getComputedStyle(el).color);
    if (image || !ink) continue;
    const ground = chain.reduce((below, colour) => over(colour, below), base);
    const [a, b] = [lum(over(ink, ground)), lum(ground)];
    const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
    if (ratio < 3) faint.push(words.slice(0, 16) + ' ' + ratio.toFixed(1));
  }
  const sizes = [...document.querySelectorAll('svg text')].filter((el) => el.textContent.trim() && el.getBoundingClientRect().width).map((el) => {
    const m = el.getScreenCTM();
    return [parseFloat(getComputedStyle(el).fontSize) * Math.sqrt(Math.abs(m.a * m.d - m.b * m.c)), el.textContent.trim().slice(0, 12)];
  }).filter(([size]) => size < 8.5 || size > 18).map(([size, words]) => words + ' ' + size.toFixed(1) + ' px');
  const pictured = [...document.querySelectorAll('svg,canvas')].some((el) => el.getBoundingClientRect().height > 12);
  return {
    height: document.body.getBoundingClientRect().height,
    wide: document.documentElement.scrollWidth - innerWidth,
    text: wordsOf(),
    pictured, faint, sizes,
  };
})()`;

const PRESS = `(() => {
  ${WORDS}
  const state = () => [...document.body.querySelectorAll('*')].filter((el) => !el.matches('script,style,input'))
    .map((el) => [...el.attributes].map((a) => a.name + a.value).join() + [...el.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent).join('')).join('|');
  const buttons = [...document.querySelectorAll('button:not([disabled]),[role=switch],[role=tab],summary,input[type=checkbox],input[type=radio]')].filter((el) => el.getBoundingClientRect().width);
  const ranges = [...document.querySelectorAll('input[type=range]')];
  let moved = 0;
  const words = [];
  for (const el of buttons) { const before = state(); el.click(); if (state() !== before) moved += 1; words.push(wordsOf()); }
  for (const el of ranges) {
    const before = state();
    el.value = String((Number(el.min || 0) + Number(el.max || 100)) / 2 + Number(el.step || 1));
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    if (state() !== before) moved += 1;
  }
  return { controls: buttons.length + ranges.length, moved, text: words.join('\\n') };
})()`;

export async function checkDrawing(
  browser: Browser,
  html: string,
  options: { readonly control?: boolean; readonly shot?: string } = {},
): Promise<DrawingCheck> {
  const faults: Array<{ fault: DrawingFault; detail: string }> = [];
  let text = '';
  for (const theme of ['light', 'dark'] as const) {
    for (const width of [720, 360]) {
      const at = `${theme} ${width}`;
      const context = await browser.newContext({
        viewport: { width, height: 700 },
        deviceScaleFactor: 2,
        reducedMotion: 'reduce',
      });
      try {
        const page = await context.newPage();
        page.on('pageerror', (error) =>
          faults.push({ fault: 'script-error', detail: `${at}: ${error.message}` }),
        );
        await page.route('**/*', async (route) => {
          faults.push({ fault: 'network', detail: `${at}: ${route.request().url().slice(0, 80)}` });
          await route.abort();
        });
        const host = await loadWidgetHost();
        await page.setContent(host.widgetDocument(html, host.colors[theme], theme === 'dark'), {
          waitUntil: 'load',
        });
        await page.waitForTimeout(150);
        const seen = (await page.evaluate(MEASURE)) as {
          height: number;
          wide: number;
          text: string;
          pictured: boolean;
          faint: string[];
          sizes: string[];
        };
        if (width === 720 && theme === 'light') text = seen.text;
        if (seen.height < 40 || (seen.text === '' && !seen.pictured))
          faults.push({ fault: 'blank', detail: `${at}: ${Math.round(seen.height)} px high` });
        if (seen.wide > 1) faults.push({ fault: 'too-wide', detail: `${at}: ${seen.wide} px` });
        if (seen.faint.length > 0)
          faults.push({
            fault: 'low-contrast',
            detail: `${at}: ${seen.faint.slice(0, 3).join('; ')}`,
          });
        if (seen.sizes.length > 0)
          faults.push({
            fault: 'text-size',
            detail: `${at}: ${seen.sizes.slice(0, 3).join('; ')}`,
          });
        if (options.shot !== undefined && (width === 720 || theme === 'light')) {
          mkdirSync(dirname(options.shot), { recursive: true });
          await page.screenshot({ path: `${options.shot}-${theme}-${width}.png`, fullPage: true });
        }
        if (theme === 'light' && width === 720) {
          const pressed = (await page.evaluate(PRESS)) as {
            controls: number;
            moved: number;
            text: string;
          };
          text += `\n${pressed.text}`;
          if (pressed.controls > 0 && pressed.moved === 0)
            faults.push({ fault: 'dead-control', detail: `${pressed.controls} do nothing` });
          if (options.control === true && pressed.controls === 0)
            faults.push({ fault: 'no-control', detail: 'nothing to operate' });
        }
      } finally {
        await context.close();
      }
    }
  }
  return { faults, text };
}
