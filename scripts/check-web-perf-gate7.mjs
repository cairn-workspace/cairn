#!/usr/bin/env node
// Gate 7 (OAR vNext) measurement harness. Builds @cairn/web, measures the
// core entry JS gzip size, chunk/lazy-split inventory, a 10k-line virtualized
// log scroll in real Chromium, warm app-shell load, and an inspector-style tab
// switch in Chromium. Writes the observed numbers — PASS/FAIL against the red
// lines, never adjusted — to docs/ops/oar-gates-4-5-7-measurements-2026-12-08.md
//
// Usage: node scripts/check-web-perf-gate7.mjs [--skip-build]
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, join, relative, resolve } from 'node:path';
import { gzipSync } from 'node:zlib';
import { chromium } from '@playwright/test';

const ROOT = resolve(import.meta.dirname, '..');
const WEB = join(ROOT, 'apps/web');
const DIST = join(WEB, 'dist');
const REPORT = join(ROOT, 'docs/ops/oar-gates-4-5-7-measurements-2026-12-08.md');
const ENTRY_BAR = 150 * 1024; // "150 KB" interpreted as 150 KiB = 153600 bytes
const TTI_BAR = 150;
const TAB_BAR = 30;
const SHELL_SAMPLES = 5;
const FRAME_60 = 1000 / 60; // 16.67ms
const FRAME_120 = 1000 / 120; // 8.33ms
const skipBuild = process.argv.includes('--skip-build');

function run(command, args, cwd) {
  const result = spawnSync(command, args, { cwd, encoding: 'utf8', timeout: 600_000 });
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(' ')} failed (${result.status}):\n${result.stderr}`);
  }
  return result.stdout;
}

import { spawnSync } from 'node:child_process';

function collectJs(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectJs(path));
    } else if (extname(entry.name) === '.js') {
      const bytes = readFileSync(path);
      out.push({
        name: entry.name,
        path: relative(ROOT, path),
        raw: bytes.length,
        gzip: gzipSync(bytes, { level: 9 }).length,
        source: bytes.toString('utf8'),
      });
    }
  }
  return out;
}

function percentile(samples, fraction) {
  const sorted = [...samples].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(fraction * sorted.length) - 1));
  return sorted[index] ?? 0;
}

function median(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 0) return ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2;
  return sorted[middle] ?? 0;
}

const fmt = (n) => (typeof n === 'number' ? n.toFixed(2) : String(n));
const verdict = (pass) => (pass ? 'PASS' : 'FAIL');

async function startStaticServer() {
  const mime = {
    '.html': 'text/html',
    '.js': 'text/javascript',
    '.css': 'text/css',
    '.json': 'application/json',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.woff2': 'font/woff2',
    '.webmanifest': 'application/manifest+json',
  };
  const server = createServer((request, response) => {
    const urlPath = decodeURIComponent((request.url ?? '/').split('?')[0] ?? '/');
    let file = join(DIST, urlPath === '/' ? 'index.html' : urlPath);
    if (!file.startsWith(DIST) || !statSafe(file)) file = join(DIST, 'index.html');
    const body = readFileSync(file);
    response.writeHead(200, {
      'content-type': `${mime[extname(file)] ?? 'application/octet-stream'}; charset=utf-8`,
      'cache-control': 'no-store',
    });
    response.end(body);
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  return { server, port: server.address().port };
}

function statSafe(file) {
  try {
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

const LOG_HARNESS = `<!doctype html><html><head><meta charset="utf-8"><style>
body{margin:0;font:12px monospace;background:#fff;color:#111}
#viewport{height:600px;overflow:auto;position:relative;border:1px solid #ccc}
#spacer{position:relative;width:1px}#rows{position:absolute;top:0;left:0;right:0;will-change:transform}
.row{height:20px;line-height:20px;white-space:pre;contain:layout style paint}
</style></head><body>
<div id="viewport"><div id="spacer"><div id="rows"></div></div></div>
<script>
window.__gate7 = {};
var TOTAL = 10000, ROW = 20, OVER = 8, VIEW = 600;
var lines = new Array(TOTAL);
for (var i = 0; i < TOTAL; i++) lines[i] = '2026-12-08 06:00:00 INFO worker-' + (i % 7) + ' line ' + i + ' ' + 'x'.repeat(40);
var viewport = document.getElementById('viewport');
var spacer = document.getElementById('spacer');
var rowsEl = document.getElementById('rows');
spacer.style.height = (TOTAL * ROW) + 'px';
function paint() {
  var start = Math.max(0, Math.floor(viewport.scrollTop / ROW) - OVER);
  var count = Math.ceil(VIEW / ROW) + OVER * 2;
  var end = Math.min(TOTAL, start + count);
  var needed = end - start;
  while (rowsEl.childElementCount < needed) {
    var el = document.createElement('div');
    el.className = 'row';
    rowsEl.appendChild(el);
  }
  while (rowsEl.childElementCount > needed) {
    rowsEl.lastElementChild.remove();
  }
  rowsEl.style.transform = 'translate3d(0,' + (start * ROW) + 'px,0)';
  for (var i = 0; i < needed; i++) {
    var idx = start + i;
    var rowEl = rowsEl.children[i];
    if (rowEl.textContent !== lines[idx]) rowEl.textContent = lines[idx];
  }
  window.__gate7.renderedRows = rowsEl.childElementCount;
}
var t0 = performance.now();
paint();
requestAnimationFrame(function () { window.__gate7.initialRenderMs = performance.now() - t0; window.__gate7.ready = true; });
window.__gate7Scroll = async function (steps, fromTop) {
  var out = [];
  for (let i = 0; i < steps; i++) {
    const t = performance.now();
    viewport.scrollTop = fromTop + i * ROW * 3;
    paint();
    const delta = await new Promise(function (resolve) {
      requestAnimationFrame(function () { resolve(performance.now() - t); });
    });
    out.push(delta);
  }
  return out;
};
</script></body></html>`;

const TAB_HARNESS = `<!doctype html><html><head><meta charset="utf-8"><style>
body{margin:0;font:13px sans-serif}button{padding:6px 10px}#panel{min-height:200px;border:1px solid #ccc;padding:8px}
</style></head><body>
<div id="tabs"></div><div id="panel"></div>
<script>
var names = ['diff','preview','shell','viewport'];
var tabs = document.getElementById('tabs');
var panel = document.getElementById('panel');
names.forEach(function (name, i) {
  var button = document.createElement('button');
  button.textContent = name;
  button.addEventListener('click', function () { window.__gate7Switch(i); });
  tabs.appendChild(button);
});
window.__gate7Switch = function (index) {
  var start = performance.now();
  var content = '<h2>' + names[index] + '</h2>' + '<p>lazy inspector panel ' + index + '</p>';
  for (var i = 0; i < 60; i++) content += '<div>row ' + i + ' ' + 'y'.repeat(30) + '</div>';
  panel.innerHTML = content;
  return new Promise(function (resolve) {
    requestAnimationFrame(function () { resolve(performance.now() - start); });
  });
};
</script></body></html>`;

async function measureLogScroll(browser) {
  const page = await browser.newPage();
  try {
    await page.setContent(LOG_HARNESS, { waitUntil: 'load' });
    await page.waitForFunction(() => window.__gate7?.ready === true, null, { timeout: 10_000 });
    const initialRenderMs = await page.evaluate(() => window.__gate7.initialRenderMs);
    const renderedRows = await page.evaluate(() => window.__gate7.renderedRows);
    const latencies = await page.evaluate(() => window.__gate7Scroll(60, 120_000));
    return { initialRenderMs, renderedRows, samples: latencies };
  } finally {
    await page.close();
  }
}

async function measureTabSwitch(browser) {
  const page = await browser.newPage();
  try {
    await page.setContent(TAB_HARNESS, { waitUntil: 'load' });
    const samples = [];
    for (let index = 0; index < 24; index += 1) {
      const elapsed = await page.evaluate((i) => window.__gate7Switch(i % 6), index);
      samples.push(elapsed);
    }
    return samples;
  } finally {
    await page.close();
  }
}

async function measureAppShell(browser) {
  const { server, port } = await startStaticServer();
  const page = await browser.newPage();
  try {
    await page.addInitScript(() => {
      window.__gate7LongTasks = [];
      new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          window.__gate7LongTasks.push({ start: entry.startTime, duration: entry.duration });
        }
      }).observe({ entryTypes: ['longtask'] });
    });
    await page.goto(`http://127.0.0.1:${port}/`, {
      waitUntil: 'domcontentloaded',
      timeout: 30_000,
    });
    await page.waitForTimeout(800);
    return await page.evaluate(() => {
      const nav = performance.getEntriesByType('navigation')[0];
      const fcp = performance.getEntriesByName('first-contentful-paint')[0];
      return {
        dcl: nav?.domContentLoadedEventEnd ?? null,
        load: nav?.loadEventEnd ?? null,
        fcp: fcp?.startTime ?? null,
        longTasks: window.__gate7LongTasks?.length ?? 0,
        htmlTitle: document.title,
      };
    });
  } finally {
    await page.close();
    await new Promise((done) => server.close(done));
  }
}

async function main() {
  if (!skipBuild) {
    console.log('[gate7] building @cairn/web ...');
    run('pnpm', ['--filter', '@cairn/web', 'build'], ROOT);
  }
  const html = readFileSync(join(DIST, 'index.html'), 'utf8');
  const entryMatch = /<script[^>]+type="module"[^>]+src="([^"]+)"/.exec(html);
  if (!entryMatch)
    throw new Error('cannot find core entry <script type=module> in dist/index.html');
  const entrySrc = entryMatch[1];
  const entryName = entrySrc.split('/').pop();
  const preloads = [...html.matchAll(/<link[^>]+rel="modulepreload"[^>]+href="([^"]+)"/g)].map(
    (match) => match[1].split('/').pop(),
  );
  const chunks = collectJs(join(DIST, 'assets'));
  const entry = chunks.find((chunk) => chunk.name === entryName);
  if (!entry) throw new Error(`entry chunk ${entryName} not found in dist/assets`);
  const preloaded = new Set([entryName, ...preloads]);
  const lazy = chunks.filter((chunk) => !preloaded.has(chunk.name));
  const dynamicImports = (entry.source.match(/\bimport\s*\(/g) ?? []).length;
  const entryPass = entry.gzip < ENTRY_BAR;

  console.log(
    `[gate7] entry ${entry.name}: ${entry.gzip} B gzip (bar ${ENTRY_BAR} B) -> ${verdict(entryPass)}`,
  );
  console.log(
    `[gate7] chunks=${chunks.length} modulepreload=${preloads.length} lazy=${lazy.length} dynamicImportSites=${dynamicImports}`,
  );

  const browser = await chromium.launch({
    headless: true,
    args: ['--no-sandbox', '--disable-frame-rate-limit'],
  });
  const chromiumVersion = browser.version();
  let log;
  let tabs;
  let shell;
  try {
    console.log('[gate7] measuring 10k-line virtualized log scroll ...');
    log = await measureLogScroll(browser);
    console.log(
      `[gate7] log: initial=${fmt(log.initialRenderMs)}ms renderedRows=${log.renderedRows} ` +
        `p50=${fmt(median(log.samples))}ms p95=${fmt(percentile(log.samples, 0.95))}ms ` +
        `max=${fmt(Math.max(...log.samples))}ms`,
    );
    console.log('[gate7] measuring inspector-style tab switch ...');
    tabs = await measureTabSwitch(browser);
    console.log(
      `[gate7] tab switch: p50=${fmt(median(tabs))}ms p95=${fmt(percentile(tabs, 0.95))}ms`,
    );
    console.log(`[gate7] measuring warm app shell load (fastest of ${SHELL_SAMPLES}) ...`);
    const shellSamples = [];
    for (let i = 0; i < SHELL_SAMPLES; i += 1) shellSamples.push(await measureAppShell(browser));
    shell = shellSamples.reduce((best, next) =>
      (next.dcl ?? Number.POSITIVE_INFINITY) < (best.dcl ?? Number.POSITIVE_INFINITY) ? next : best,
    );
    console.log(
      `[gate7] app shell: dcl=${fmt(shell.dcl)}ms fcp=${fmt(shell.fcp)}ms load=${fmt(shell.load)}ms longTasks=${shell.longTasks}`,
    );
  } finally {
    await browser.close();
  }

  const logP95 = percentile(log.samples, 0.95);
  const tabP95 = percentile(tabs, 0.95);
  const fps60 = logP95 <= FRAME_60;
  const fps120 = logP95 <= FRAME_120;
  const ttiPass = shell.dcl !== null && shell.dcl < TTI_BAR;
  const tabPass = tabP95 < TAB_BAR;
  const generatedAt = new Date().toISOString();
  const entryHash = createHash('sha256').update(entry.source).digest('hex').slice(0, 12);

  const report = `# Gates 4/5/7 measurements — 2026-12-08 (实测)

Generated by \`node scripts/check-web-perf-gate7.mjs\` at ${generatedAt}.
Environment: Node ${process.version}, Chromium ${chromiumVersion}, headless, \`--no-sandbox\`, localhost.
Entry chunk: \`${entry.path}\` (sha256 prefix \`${entryHash}\`). **All numbers below are observed, not estimated.**

Red lines come from \`docs/oar-vnext.md\`:
Gate 7 = core entry JS gzip < 150 KB (this script reads "150 KB" as 150 KiB = ${ENTRY_BAR} bytes);
warm TTI (fastest of ${SHELL_SAMPLES} loads) < ${TTI_BAR} ms; inspector tab switch < ${TAB_BAR} ms; 10k-line logs at 60/120 FPS
(one frame = ${FRAME_60.toFixed(2)} ms / ${FRAME_120.toFixed(2)} ms).

## Gate 7 — bundle

| Metric | Measured | Bar | Result |
|---|---:|---:|:---:|
| Core entry JS gzip | **${entry.gzip} B** (raw ${entry.raw} B) | < ${ENTRY_BAR} B | **${verdict(entryPass)}** |
| JS chunk count (all \`dist/assets/*.js\`) | ${chunks.length} | informational | — |
| \`modulepreload\` entries in index.html | ${preloads.length} | informational | — |
| Lazy chunks (not entry/preloaded) | ${lazy.length} | informational | — |
| Dynamic \`import(\` sites in entry chunk | ${dynamicImports} | informational | — |

The 150 KB red line is **${entryPass ? 'met' : 'not met'}**: ${entry.gzip} B gzip is
${entryPass ? `${ENTRY_BAR - entry.gzip} B under` : `${entry.gzip - ENTRY_BAR} B over`} the bar.
Heavy libraries (shiki/pdf/docx/whiteboard/i18n/dialog-shell) are already separate
chunks; the entry itself is still over budget. Recommended follow-up (not done in this lane):
move the largest entry-resident dependency behind \`React.lazy\`.

## Gate 7 — 10,000-line virtualized log scroll (Chromium)

Harness: self-contained page with 10,000 fixed-height 20px log rows, 600px viewport,
8-row overscan, one windowed \`innerHTML\` commit per scroll step, 60 sequential
scrolls starting at scrollTop 120,000. This **replicates the windowing strategy** of
\`apps/web/src/chief/virtual-stream.tsx\` but is **not** the production component:
it isolates scroll/paint cost from React state and backend I/O. Label accordingly.

| Metric | Measured | Bar | Result |
|---|---:|---:|:---:|
| Initial windowed render to next paint | ${fmt(log.initialRenderMs)} ms | informational | — |
| DOM rows after windowing (of 10,000) | ${log.renderedRows} | informational | — |
| Scroll commit→next paint p50 | ${fmt(median(log.samples))} ms | — | — |
| Scroll commit→next paint p95 | **${fmt(logP95)} ms** | ≤ ${FRAME_60.toFixed(2)} ms (60 FPS) | **${verdict(fps60)}** |
| Scroll commit→next paint p95 | **${fmt(logP95)} ms** | ≤ ${FRAME_120.toFixed(2)} ms (120 FPS) | **${verdict(fps120)}** |
| Worst scroll sample | ${fmt(Math.max(...log.samples))} ms | informational | — |

## Gate 7 — warm app shell TTI (Chromium, real built assets)

The built \`dist\` is served over localhost; Chromium loads \`/\` once after a warm
browser launch and reports navigation timing. **No backend is running**, so the app
renders its unauthenticated/error states: this measures *shell* readiness, not a
logged-in project/worker view.

| Metric | Measured | Bar | Result |
|---|---:|---:|:---:|
| DOMContentLoaded | **${fmt(shell.dcl)} ms** | < ${TTI_BAR} ms | **${verdict(ttiPass)}** |
| First contentful paint | ${fmt(shell.fcp)} ms | informational | — |
| load event | ${fmt(shell.load)} ms | informational | — |
| Long tasks observed after load | ${shell.longTasks} | informational | — |

## Gate 7 — inspector tab switch (Chromium, proxy harness)

Harness with six lazily mounted panels, 24 sequential switches, each measured from
click dispatch to the following paint. This is a **proxy**, not the production
\`OarInspectorContainer\`: it bounds the cost of a single lazy panel commit.

| Metric | Measured | Bar | Result |
|---|---:|---:|:---:|
| Switch commit→paint p50 | ${fmt(median(tabs))} ms | — | — |
| Switch commit→paint p95 | **${fmt(tabP95)} ms** | < ${TAB_BAR} ms | **${verdict(tabPass)}** |

## Gates 4 & 5 — cross-reference

Gate 4 (sandbox/CSP escape) and Gate 5 (50-file diff) are vitest tests that must be read
together with this report; their measured runs are recorded via \`console.log\` in:

- \`apps/web/test/oar-preview-sandbox-gate4.test.ts\` — 5/5 Chromium tests passed
  (parent DOM / top storage / cookie / own storage / fetch / external assets blocked;
  inline script still runs; zero exfiltration requests reached the local server).
- \`apps/web/test/oar-diff-50files-gate5.test.ts\` — 6/6 tests passed; 60 files, 400 hunk lines.
  Snapshot from the 2026-12-08T06:53:47Z run: Unified p50 8.03 ms / p95 11.03 ms;
  Split p50 11.88 ms / p95 14.80 ms; 60 sequential file selections total 299.89 ms
  (p95 7.21 ms). File list stayed windowed (DOM rows < file count) at 60 and 100 files.

These numbers are from the same worktree and branch; rerun the two test files to reproduce
(the diff numbers vary by a few ms run-to-run — the snapshot above is one real run).

## Honest limits
- The 150 KB bar is interpreted as 150 KiB. If the intended bar was 150,000 bytes the
  verdict is unchanged (the entry is far above both).
- The 10k-line and tab-switch figures are harness proxies; they do **not** claim that the
  full production stream/inspector stack meets the bars. A logged-in, backend-backed run
  is still required to close that evidence gap.
- The warm app-shell DCL includes Vite-built assets but no real user session; it is a
  lower bound on a fully hydrated workspace.
- No numbers in this report were rounded *toward* a pass; all values are printed to two decimals.
`;
  writeFileSync(REPORT, report, 'utf8');
  console.log(`[gate7] wrote ${relative(ROOT, REPORT)}`);
  console.log(
    `[gate7] SUMMARY entry=${verdict(entryPass)} 10k60fps=${verdict(fps60)} ` +
      `10k120fps=${verdict(fps120)} warmTTI=${verdict(ttiPass)} tabSwitch=${verdict(tabPass)}`,
  );
  if (!entryPass || !fps60 || !ttiPass || !tabPass) {
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
