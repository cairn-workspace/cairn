#!/usr/bin/env node
// Captures every recipe in recipes.mjs at 1440 and 390, light and dark, runs the DOM audit on
// the surface root, writes <out>/results.json, then runs the coverage check.
//   node capture.mjs --out <dir> --base <fixture url> --dist <built web dist> [--only a,b] [--variants 1440-light,390-dark]
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { chromium } from '@playwright/test';
import { checkCoverage, printCoverage } from './coverage.mjs';
import { bootServer } from './live.mjs';
import { RECIPES, SERVERS } from './recipes.mjs';

const { values: args } = parseArgs({
  options: {
    out: { type: 'string' },
    base: { type: 'string', default: process.env.BASE ?? 'http://127.0.0.1:8399' },
    dist: { type: 'string' },
    only: { type: 'string' },
    variants: { type: 'string' },
  },
});
if (args.out === undefined) throw new Error('--out <inventory dir> is required');
const OUT = args.out;
mkdirSync(OUT, { recursive: true });
const AUDIT = readFileSync(new URL('./dom-audit.js', import.meta.url), 'utf8');

export const VARIANTS = [
  { key: '1440-light', suffix: '', width: 1440, height: 900, theme: 'light', touch: false },
  { key: '1440-dark', suffix: '--1440-dark', width: 1440, height: 900, theme: 'dark', touch: false },
  { key: '390-light', suffix: '--390-light', width: 390, height: 844, theme: 'light', touch: true },
  { key: '390-dark', suffix: '--390-dark', width: 390, height: 844, theme: 'dark', touch: true },
];
const variants = args.variants
  ? VARIANTS.filter((v) => args.variants.split(',').includes(v.key))
  : VARIANTS;
const only = args.only ? new Set(args.only.split(',')) : null;

const servers = new Map();
async function serverFor(name) {
  if (!servers.has(name)) {
    const profile = SERVERS[name];
    if (profile === undefined) throw new Error(`unknown server profile ${name}`);
    if (args.dist === undefined) throw new Error(`recipe needs a live server: pass --dist`);
    servers.set(
      name,
      (async () => {
        const server = await bootServer({ dist: args.dist, ...profile.boot });
        const ctx = (await profile.seed?.(server)) ?? {};
        return { server, ctx };
      })(),
    );
  }
  return servers.get(name);
}

async function newPage(browser, variant, recipe) {
  const ctx = await browser.newContext({
    viewport: { width: variant.width, height: variant.height },
    locale: 'zh-CN',
    timezoneId: 'Asia/Shanghai',
    colorScheme: variant.theme,
    deviceScaleFactor: 2,
    hasTouch: recipe.touch ?? variant.touch,
    isMobile: recipe.touch ?? variant.touch,
    reducedMotion: 'reduce',
    ...(recipe.userAgent ? { userAgent: recipe.userAgent } : {}),
  });
  await ctx.addInitScript((v) => localStorage.setItem('cairn-theme', v), variant.theme);
  await ctx.addInitScript(AUDIT);
  if (recipe.init) await ctx.addInitScript(recipe.init);
  const page = await ctx.newPage();
  page.setDefaultTimeout(8000);
  page.on('pageerror', (e) => console.error(`  pageerror ${recipe.id}:`, String(e).slice(0, 160)));
  return page;
}

async function auditRoot(page, root, file) {
  const rootLoc = page.locator(root).filter({ visible: true }).last();
  if ((await rootLoc.count()) === 0) return { error: `root ${root} not found` };
  const defects = await rootLoc.evaluate((el) => {
    let r = el;
    for (let i = 0; i < 4 && getComputedStyle(r).boxShadow === 'none' && r.parentElement && r.tagName !== 'BODY'; i++) r = r.parentElement;
    if (getComputedStyle(r).boxShadow === 'none') r = el;
    r.setAttribute('data-audit-root', '1');
    return window.__cairnAudit('[data-audit-root]');
  });
  const marked = page.locator('[data-audit-root]').first();
  const rootStyle = await marked.evaluate((el) => {
    const cs = getComputedStyle(el);
    return { radius: cs.borderRadius, shadow: cs.boxShadow, bg: cs.backgroundColor, w: el.getBoundingClientRect().width };
  });
  await marked.screenshot({ path: file.replace(/\.png$/, '-crop.png') }).catch(() => {});
  return { defects, rootStyle, rootBox: await marked.boundingBox() };
}

const results = [];
const browser = await chromium.launch({ args: ['--font-render-hinting=none'] });
try {
  for (const recipe of RECIPES) {
    if (only && !only.has(recipe.id)) continue;
    if (recipe.unreachable !== undefined) continue;
    const live = recipe.live ? await serverFor(recipe.live) : null;
    const base = live ? live.server.base : args.base;
    const url = typeof recipe.url === 'function' ? recipe.url(live?.ctx ?? {}) : recipe.url;
    for (const variant of variants) {
      if (recipe.variants && !recipe.variants.includes(variant.key)) continue;
      const page = await newPage(browser, variant, recipe);
      const file = join(OUT, `${recipe.id}${variant.suffix}.png`);
      const rec = {
        group: recipe.group,
        id: recipe.id,
        name: recipe.name,
        url,
        variant: variant.key,
        w: variant.width,
        theme: variant.theme,
        covers: recipe.covers,
        ...(recipe.live ? { server: recipe.live } : {}),
      };
      const stepCtx = { ...(live?.ctx ?? {}), variant, server: live?.server };
      try {
        if (recipe.before) await recipe.before(page, stepCtx);
        await page.goto(`${base}${url}`);
        await page.waitForTimeout(1300);
        if (recipe.steps) await recipe.steps(page, stepCtx);
        await page.waitForTimeout(500);
        await page.screenshot({ path: file });
        Object.assign(rec, await auditRoot(page, recipe.root, file));
      } catch (e) {
        rec.error = String(e.message || e).split('\n')[0].slice(0, 200);
        await page.screenshot({ path: file }).catch(() => {});
      }
      results.push(rec);
      console.log(`${recipe.id} ${variant.key}: ${rec.error ?? `${rec.defects?.length ?? 0} defects`}`);
      await page.context().close();
    }
  }
} finally {
  await browser.close();
  await Promise.all([...servers.values()].map(async (p) => (await p).server.dispose()));
}

const file = join(OUT, 'results.json');
const prev = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : [];
const key = (r) => `${r.id}@${r.variant ?? '1440-light'}`;
const fresh = new Set(results.map(key));
writeFileSync(file, JSON.stringify([...prev.filter((r) => !fresh.has(key(r))), ...results], null, 1));
mkdirSync(join(OUT, 'thumbs'), { recursive: true });
for (const r of results) {
  const suffix = VARIANTS.find((v) => v.key === r.variant).suffix;
  const crop = join(OUT, `${r.id}${suffix}-crop.png`);
  if (existsSync(crop))
    spawnSync('magick', [crop, '-resize', '640x640>', join(OUT, 'thumbs', `${r.id}${suffix}.png`)]);
}

const report = checkCoverage(OUT);
printCoverage(report);
process.exitCode = report.ok ? 0 : 1;
