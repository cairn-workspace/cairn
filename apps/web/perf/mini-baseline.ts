import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { readFileSync, statSync } from 'node:fs';
import { extname, join } from 'node:path';
import { type Browser, type BrowserType, chromium, type Page, webkit } from '@playwright/test';
import { type Fixture, loadFixture, longHistory, openChat, playTimeline } from './harness';
import { installProbes, readProbe } from './probes';

const DIST = process.env.PERF_DIST ?? join(import.meta.dirname, 'dist');
const MIME: Record<string, string> = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2', '.webmanifest': 'application/manifest+json' };

const server = createServer((req, res) => {
  const path = decodeURIComponent((req.url ?? '/').split('?')[0]!);
  let file = join(DIST, path);
  try {
    if (!statSync(file).isFile()) throw new Error('dir');
  } catch {
    file = join(DIST, 'index.html');
  }
  res.writeHead(200, { 'content-type': MIME[extname(file)] ?? 'application/octet-stream' });
  res.end(readFileSync(file));
});
await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

const cpuByPid = (pids: number[]): Map<number, number> => {
  const out = new Map<number, number>();
  if (pids.length === 0) return out;
  let text = '';
  try {
    text = execFileSync('ps', ['-o', 'pid=,cputime=', '-p', pids.join(',')], { encoding: 'utf8' });
  } catch {
    return out;
  }
  for (const line of text.split('\n').filter(Boolean)) {
    const [pid, time] = line.trim().split(/\s+/);
    const [mm, ss] = time!.split(':');
    out.set(Number(pid), Number(mm) * 60 + Number(ss));
  }
  return out;
};
const cpuDelta = (pids: number[], before: Map<number, number>): number => {
  let sum = 0;
  for (const [pid, now] of cpuByPid(pids)) sum += now - (before.get(pid) ?? now);
  return sum;
};
const rssMb = (pids: number[]): number => {
  if (pids.length === 0) return 0;
  const out = execFileSync('ps', ['-o', 'rss=', '-p', pids.join(',')], { encoding: 'utf8' });
  return out.split('\n').filter(Boolean).reduce((s, l) => s + Number(l), 0) / 1024;
};
const allPids = (): Set<number> =>
  new Set(execFileSync('ps', ['-axo', 'pid=,comm='], { encoding: 'utf8' }).split('\n').filter((l) => /WebKit|MiniBrowser|Playwright|headless_shell|Chromium|chrome/i.test(l)).map((l) => Number(l.trim().split(/\s+/)[0])));

const median = (v: number[]) => [...v].sort((a, b) => a - b)[Math.floor(v.length / 2)] ?? 0;
const p95 = (v: number[]) => [...v].sort((a, b) => a - b)[Math.min(v.length - 1, Math.ceil(0.95 * v.length) - 1)] ?? 0;

async function typeKeys(page: Page, text: string, gap: number): Promise<number[]> {
  await page.evaluate(() => {
    const lat: number[] = [];
    window.__keyLat = lat;
    document.querySelector('[data-testid="chief-composer-input"]')!.addEventListener('keydown', (e) => {
      const start = e.timeStamp;
      requestAnimationFrame(() => {
        const c = new MessageChannel();
        c.port1.onmessage = () => lat.push(performance.now() - start);
        c.port2.postMessage(0);
      });
    }, { capture: true });
  });
  for (const ch of text) {
    await page.keyboard.type(ch);
    await page.waitForTimeout(gap);
  }
  await page.waitForTimeout(150);
  return page.evaluate(() => window.__keyLat ?? []);
}

async function run(name: string, type: BrowserType, runs: number) {
  const results: Record<string, number[]> = {};
  const add = (k: string, v: number) => (results[k] ??= []).push(Number(v.toFixed(3)));
  for (let r = 0; r < runs; r++) {
    const before = allPids();
    const browser: Browser = await type.launch({ headless: true });
    const mine = () => [...allPids()].filter((p) => !before.has(p));
    const open = async (flicker: boolean) => {
      const ctx = await browser.newContext({ viewport: { width: 1440, height: 732 }, colorScheme: 'dark', locale: 'zh-CN', baseURL: base });
      await ctx.addInitScript('globalThis.__name = (fn) => fn;');
      const p = await ctx.newPage();
      await installProbes(p, { flicker });
      return p;
    };
    const start = async (p: Page, fx: Fixture, rows = fx.history) => {
      const firstUser = fx.timeline.find((e) => e.ev.type === 'message')!.ev.message as never;
      const chat = await openChat(p, { rows, todos: fx.todos, firstUserRow: firstUser });
      const t = performance.now();
      await p.goto('/app');
      await p.getByTestId('chief-msg').first().waitFor();
      add('coldStartWallMs', performance.now() - t);
      return chat;
    };
    const fx = loadFixture<Fixture>('think-reply');
    {
      const p = await open(true);
      const chat = await start(p, fx);
      const input = p.getByTestId('home-c').getByTestId('chief-composer-input');
      await input.fill('x'.repeat(10));
      await input.press('Enter');
      while (chat.sent === null) await p.waitForTimeout(50);
      await playTimeline(p, chat, fx.timeline, { skipUntilSend: true });
      await p.waitForTimeout(800);
      const rep = await readProbe(p);
      for (const kind of ['opacity-dip', 'blink', 'remount', 'layout-shift']) add(`flicker.${kind}`, rep.incidents.filter((i) => i.kind === kind).length);
      add('cls', rep.layoutShift);
      await p.context().close();
    }
    {
      const p = await open(false);
      const chat = await start(p, fx);
      const input = p.getByTestId('home-c').getByTestId('chief-composer-input');
      await input.fill('x'.repeat(10));
      await input.press('Enter');
      while (chat.sent === null) await p.waitForTimeout(50);
      await p.evaluate(() => { window.__probe.framesOn = true; });
      const set1 = mine();
      const cpu0 = cpuByPid(set1);
      const w0 = performance.now();
      const keys: number[] = [];
      await Promise.all([
        playTimeline(p, chat, fx.timeline, { skipUntilSend: true }),
        (async () => { await p.waitForTimeout(1500); await input.click(); keys.push(...(await typeKeys(p, 'streaming type test 12345', 120))); })(),
      ]);
      add('stream.cpuPercentOfOneCore', (cpuDelta(set1, cpu0) / ((performance.now() - w0) / 1000)) * 100);
      await p.waitForTimeout(800);
      const rep = await readProbe(p);
      add('stream.framesOver50', rep.frames.filter((f) => f > 50).length);
      add('stream.frameP95Ms', p95(rep.frames));
      add('keystroke.streaming.p95Ms', p95(keys));
      await p.context().close();
    }
    {
      const p = await open(false);
      const hist = longHistory(1200);
      await openChat(p, { rows: hist.rows, todos: hist.todos });
      await p.goto('/app');
      await p.getByTestId('chief-msg').first().waitFor();
      await p.waitForTimeout(1500);
      await p.getByTestId('chief-body').hover();
      await p.evaluate(() => { window.__probe.framesOn = true; });
      for (let i = 0; i < 90; i++) { await p.mouse.wheel(0, -900); await p.waitForTimeout(24); }
      for (let i = 0; i < 40; i++) { await p.mouse.wheel(0, 900); await p.waitForTimeout(24); }
      await p.waitForTimeout(600);
      const rep = await readProbe(p);
      await p.evaluate(() => { window.__probe.framesOn = false; });
      add('scroll.framesOver50', rep.frames.filter((f) => f > 50).length);
      add('scroll.frameP95Ms', p95(rep.frames));
      await p.waitForTimeout(1500);
      const set2 = mine();
      const c0 = cpuByPid(set2);
      const w0 = performance.now();
      await p.waitForTimeout(6000);
      add('idleCpu.settled.percentOfOneCore', (cpuDelta(set2, c0) / ((performance.now() - w0) / 1000)) * 100);
      add('memory.rssMb', rssMb(mine()));
      await p.context().close();
    }
    {
      const p = await open(false);
      const lr = loadFixture<Fixture>('long-reply');
      const chat = await start(p, lr);
      const input = p.getByTestId('home-c').getByTestId('chief-composer-input');
      await input.fill('x'.repeat(10));
      await input.press('Enter');
      while (chat.sent === null) await p.waitForTimeout(50);
      await playTimeline(p, chat, lr.timeline.slice(0, 3).filter((e) => e.ev.type !== 'message'), { skipUntilSend: false });
      await p.waitForTimeout(1500);
      const set3 = mine();
      const c0 = cpuByPid(set3);
      const w0 = performance.now();
      await p.waitForTimeout(6000);
      add('idleCpu.waiting.percentOfOneCore', (cpuDelta(set3, c0) / ((performance.now() - w0) / 1000)) * 100);
      await p.context().close();
    }
    await browser.close();
  }
  console.log(`\n== ${name} (${runs} runs) ==`);
  for (const [k, v] of Object.entries(results)) console.log(`${k.padEnd(34)} median ${median(v).toFixed(2).padStart(9)}  min ${Math.min(...v).toFixed(2).padStart(9)}  max ${Math.max(...v).toFixed(2).padStart(9)}  runs ${JSON.stringify(v)}`);
}

const which = process.argv[2] ?? 'webkit';
await run(which, which === 'webkit' ? webkit : chromium, Number(process.argv[3] ?? 3));
server.close();
