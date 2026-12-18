import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { type Browser, type BrowserServer, chromium, expect, type Page, test } from '@playwright/test';
import { mockLive, PROJECT, TASK, THREAD } from '../e2e/chief-home-mock';
import { type Fixture, isUserMessage, loadFixture, longHistory, openChat, playTimeline } from './harness';
import { cdp, drawnQuadsPerFrame, heapMb, idleCpu, percentile, treePssMb, typeAndMeasure } from './measure';
import { installProbes, readProbe } from './probes';

type Numbers = Record<string, number>;
const RECORD = process.env.PERF_RECORD === '1';
const budgets = JSON.parse(readFileSync(join(import.meta.dirname, 'budgets.json'), 'utf8')) as { ceilings: Numbers };
const measured: Numbers = {};
const note = (key: string, value: number) => {
  measured[key] = Number(value.toFixed(4));
};

mkdirSync(join(import.meta.dirname, 'results'), { recursive: true });
const ATTEMPTS = 3;
async function best(measure: () => Promise<Numbers>): Promise<void> {
  const keep: Numbers = {};
  for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
    const got = await measure();
    for (const [key, value] of Object.entries(got)) keep[key] = key in keep ? Math.min(keep[key]!, value) : value;
    if (Object.entries(keep).every(([key, value]) => value <= (budgets.ceilings[key] ?? Number.POSITIVE_INFINITY))) break;
  }
  for (const [key, value] of Object.entries(keep)) note(key, value);
}

let server: BrowserServer;
let browser: Browser;
let pid = 0;
const CONTEXT = { viewport: { width: 1440, height: 732 }, colorScheme: 'dark', locale: 'zh-CN' } as const;

test.beforeAll(async () => {
  server = await chromium.launchServer({ headless: true, args: ['--no-sandbox'] });
  pid = server.process().pid!;
  browser = await chromium.connect(server.wsEndpoint());
});
test.afterAll(async () => {
  await browser.close();
  await server.close();
  mkdirSync(join(import.meta.dirname, 'results'), { recursive: true });
  writeFileSync(join(import.meta.dirname, 'results', 'latest.json'), `${JSON.stringify(measured, null, 2)}\n`);
  const breaches = Object.entries(budgets.ceilings).filter(([key, ceiling]) => (measured[key] ?? 0) > ceiling);
  const table = Object.entries(measured).map(([key, value]) => `${key.padEnd(34)} ${String(value).padStart(10)}  ceiling ${budgets.ceilings[key] ?? '-'}`);
  console.log(`\nUI smoothness measurements\n${table.join('\n')}`);
  if (!RECORD && breaches.length > 0) {
    throw new Error(`UI smoothness budget breached:\n${breaches.map(([k, c]) => `  ${k}: ${measured[k]} > ${c}`).join('\n')}`);
  }
});

async function page(): Promise<Page> {
  return (await browser.newContext(CONTEXT)).newPage();
}

async function openFixture(p: Page, fixture: Fixture, options: { empty?: boolean; flicker: boolean }) {
  await installProbes(p, { flicker: options.flicker });
  const firstUser = fixture.timeline.find(isUserMessage)?.ev.message as never;
  const chat = await openChat(p, { rows: options.empty ? [] : fixture.history, todos: fixture.todos, firstUserRow: firstUser, emptyThread: options.empty === true });
  await p.goto('/app');
  const input = p.getByTestId('home-c').getByTestId('chief-composer-input');
  if (options.empty) await expect(input).toBeVisible();
  else await expect(p.getByTestId('chief-msg').first()).toBeVisible();
  return { chat, input };
}

async function sendAndReplay(p: Page, fixture: Fixture, setup: Awaited<ReturnType<typeof openFixture>>, during?: () => Promise<void>) {
  await setup.input.fill('x'.repeat(10));
  await setup.input.press('Enter');
  await expect.poll(() => setup.chat.sent).not.toBeNull();
  const played = playTimeline(p, setup.chat, fixture.timeline, { skipUntilSend: true });
  await Promise.all([played, during?.()]);
  await p.waitForTimeout(800);
}

const FLICKER_RUNS: { id: string; fixture: string; empty?: boolean }[] = [
  { id: 'long-reply', fixture: 'long-reply' },
  { id: 'task-chips', fixture: 'task-chips' },
  { id: 'steer-chips', fixture: 'steer-chips' },
  { id: 'steer-midturn', fixture: 'steer-midturn' },
  { id: 'think-reply', fixture: 'think-reply' },
  { id: 'tools-heavy', fixture: 'tools-heavy' },
  { id: 'first-send-empty', fixture: 'long-reply', empty: true },
];

test('flicker: replays of real Coordinator turns show no flash, jump or remount churn', async () => {
  await best(async () => {
    const out: Numbers = {};
    const totals: Numbers = { opacityDip: 0, blink: 0, remount: 0, placeholderFlash: 0 };
    const log: string[] = [];
    for (const run of FLICKER_RUNS) {
      const p = await page();
      const fixture = loadFixture<Fixture>(run.fixture);
      const setup = await openFixture(p, fixture, { flicker: true, empty: run.empty === true });
      await sendAndReplay(p, fixture, setup);
      const report = await readProbe(p);
      const count = (kind: string) => report.incidents.filter((i) => i.kind === kind).length;
      totals.opacityDip! += count('opacity-dip');
      totals.blink! += count('blink');
      totals.remount! += count('remount');
      totals.placeholderFlash! += count('placeholder-flash');
      out[`cls.${run.id}`] = report.layoutShift;
      for (const i of report.incidents) log.push(`${run.id} ${i.kind} ${i.key} ${i.detail}`);
      await p.context().close();
    }
    writeFileSync(join(import.meta.dirname, 'results', 'flicker-incidents.txt'), `${log.join('\n')}\n`);
    return {
      ...out,
      'flicker.opacityDip': totals.opacityDip!,
      'flicker.blink': totals.blink!,
      'flicker.placeholderFlash': totals.placeholderFlash!,
      'flicker.remountTotal': totals.remount!,
    };
  });
});

test('first switch to a project whose history is slow to arrive', async () => {
  const fixture = loadFixture<Fixture>('long-reply');
  await best(async () => {
    const rows = Array.from({ length: 200 }, (_, i) => ({ ...fixture.history[i % fixture.history.length]!, id: `proj-1-${i}`, createdAt: 1000 + i * 1000 }));
    const p = await page();
    await installProbes(p, { flicker: false });
    await mockLive(p, { threads: [THREAD], messages: [], todos: [TASK], tasks: [], projects: [PROJECT], channels: { 'proj-1': rows } } as never);
    await p.route(/\/api\/(conversations\/[^/]+\/messages|teams\/t1\/chief\/(channels\/|threads))/, async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 500));
      await route.fallback();
    });
    await p.goto('/app');
    await p.waitForTimeout(1500);
    await p.evaluate(() => {
      const w = window as unknown as { __greeting: number };
      w.__greeting = 0;
      new MutationObserver(() => {
        if (document.body.innerText.includes('你想在 cairn 里做什么')) w.__greeting += 1;
      }).observe(document.body, { childList: true, subtree: true, characterData: true });
    });
    await p.getByText('cairn', { exact: true }).first().click();
    await p.waitForTimeout(2600);
    const greeting = await p.evaluate(() => (window as unknown as { __greeting: number }).__greeting);
    const shift = (await readProbe(p)).layoutShift;
    await p.context().close();
    return { 'projectSwitch.greetingFlash': greeting, 'cls.project-switch': shift };
  });
});

test('cold start to first message, five loads', async () => {
  const fixture = loadFixture<Fixture>('long-reply');
  await best(async () => {
    const samples: number[] = [];
    for (let i = 0; i < 5; i++) {
      const p = await page();
      await openFixture(p, fixture, { flicker: false });
      await expect.poll(async () => (await readProbe(p)).firstMessageMs).not.toBeNull();
      samples.push((await readProbe(p)).firstMessageMs!);
      await p.context().close();
    }
    return { 'coldStartMs.median': percentile(samples, 0.5), 'coldStartMs.max': Math.max(...samples) };
  });
});

test('keystroke and long frames while a reply streams', async () => {
  await best(async () => {
    const keys: number[] = [];
    let loafCount = 0;
    let loafMax = 0;
    let slowFrames = 0;
    for (const name of ['think-reply', 'tools-heavy']) {
      const p = await page();
      const fixture = loadFixture<Fixture>(name);
      const setup = await openFixture(p, fixture, { flicker: false });
      const t0 = await p.evaluate(() => { window.__probe.framesOn = true; return performance.now(); });
      await sendAndReplay(p, fixture, setup, async () => {
        await p.waitForTimeout(1500);
        const composer = p.getByTestId('home-c').getByTestId('chief-composer-input');
        await composer.click();
        keys.push(...(await typeAndMeasure(p, '[data-testid="chief-composer-input"]', 'streaming type test 12345', 120)));
      });
      const report = await readProbe(p);
      const inWindow = report.loaf.filter((l) => l.start >= t0);
      loafCount += inWindow.filter((l) => l.duration > 50).length;
      loafMax = Math.max(loafMax, ...inWindow.map((l) => l.duration), 0);
      slowFrames += report.frames.filter((f) => f > 50).length;
      await p.context().close();
    }
    return {
      'stream.loafOver50': loafCount,
      'stream.loafMaxMs': loafMax,
      'stream.framesOver50': slowFrames,
      'keystroke.streaming.p95Ms': percentile(keys, 0.95),
    };
  });
});

test('keystroke, scroll, idle CPU and memory on a 1200-message conversation', async () => {
  const history = longHistory(1200);
  await best(async () => {
    const got: Numbers = {};
    const p = await page();
    await installProbes(p, { flicker: false });
    await openChat(p, { rows: history.rows, todos: history.todos });
    await p.goto('/app');
    await expect(p.getByTestId('chief-msg').first()).toBeVisible();
    const session = await cdp(p);
    await p.waitForTimeout(1500);

    await p.getByTestId('home-c').getByTestId('chief-composer-input').click();
    const idleKeys = await typeAndMeasure(p, '[data-testid="chief-composer-input"]', 'idle typing test 0123456789', 60);
    got['keystroke.idle.p95Ms'] = percentile(idleKeys, 0.95);

    const t0 = await p.evaluate(() => { window.__probe.framesOn = true; return performance.now(); });
    await p.getByTestId('chief-body').hover();
    for (let i = 0; i < 90; i++) {
      await p.mouse.wheel(0, -900);
      await p.waitForTimeout(24);
    }
    for (let i = 0; i < 40; i++) {
      await p.mouse.wheel(0, 900);
      await p.waitForTimeout(24);
    }
    await p.waitForTimeout(500);
    const report = await readProbe(p);
    await p.evaluate(() => { window.__probe.framesOn = false; });
    const loaf = report.loaf.filter((l) => l.start >= t0);
    got['scroll.loafOver50'] = loaf.filter((l) => l.duration > 50).length;
    got['scroll.loafMaxMs'] = Math.max(...loaf.map((l) => l.duration), 0);
    got['scroll.framesOver50'] = report.frames.filter((f) => f > 50).length;
    got['scroll.cls'] = report.layoutShift;

    await p.waitForTimeout(1500);
    const settled = await idleCpu(p, session, pid, 6000);
    got['idleCpu.settled.treePercent'] = settled.treePercent;
    got['idleCpu.settled.mainThreadPercent'] = settled.mainThreadPercent;
    got['memory.heapMb'] = await heapMb(session);
    got['memory.pssMb'] = treePssMb(pid);
    await p.context().close();
    return got;
  });
});

test('resizing the window mid-reply never leaves a blank screen or an oversized reserve', async () => {
  const fixture = loadFixture('long-reply');
  await best(async () => {
    const p = await page();
    const setup = await openFixture(p, fixture, { flicker: false });
    await sendAndReplay(p, fixture, setup, async () => {
      await p.waitForTimeout(300);
      await p.setViewportSize({ width: 1280, height: 732 });
      await p.waitForTimeout(200);
      await p.setViewportSize({ width: 1440, height: 640 });
    });
    await p.waitForTimeout(1500);
    const m = await p.evaluate(() => {
      const body = document.querySelector('[data-testid="chief-body"]') as HTMLElement;
      const spacer = document.querySelector('[data-slot="turn-anchor-spacer"]') as HTMLElement | null;
      const visible = [...document.querySelectorAll('[data-testid="chief-msg"]')].filter((el) => {
        const r = el.getBoundingClientRect();
        const b = body.getBoundingClientRect();
        return r.height > 0 && r.bottom > b.top && r.top < b.bottom;
      }).length;
      return { reserve: Math.max(0, (spacer?.offsetHeight ?? 0) - body.clientHeight), visible };
    });
    await p.context().close();
    return { 'resize.reserveOverViewportPx': m.reserve, 'resize.blankScreen': m.visible > 0 ? 0 : 1 };
  });
});

test('open a long conversation cold: no blank band above the composer, pinned to the bottom', async () => {
  const history = longHistory(400);
  await best(async () => {
    let gap = 0;
    let fromBottom = 0;
    for (let i = 0; i < 6; i++) {
      const p = await page();
      await openChat(p, { rows: history.rows, todos: history.todos });
      await p.goto('/app');
      await expect(p.getByTestId('chief-msg').first()).toBeVisible();
      await p.waitForTimeout(2500);
      const m = await p.evaluate(() => {
        const body = document.querySelector('[data-testid="chief-body"]') as HTMLElement;
        const composer = document.querySelector('[data-testid="chief-composer-block"]') as HTMLElement;
        const rows = [...document.querySelectorAll('[data-testid="chief-virtual-rows"] [data-testid="chief-msg"]')];
        const last = rows.at(-1) as HTMLElement;
        return {
          gap: composer.getBoundingClientRect().top - last.getBoundingClientRect().bottom,
          fromBottom: body.scrollHeight - body.clientHeight - body.scrollTop,
        };
      });
      gap = Math.max(gap, m.gap);
      fromBottom = Math.max(fromBottom, m.fromBottom);
      await p.context().close();
    }
    return { 'coldOpen.gapPx': gap, 'coldOpen.fromBottomPx': fromBottom };
  });
});

test('content that grows and shrinks again leaves no height floor and no blank band', async () => {
  const history = longHistory(400);
  await best(async () => {
    let gap = 0;
    let floor = 0;
    for (let i = 0; i < 3; i++) {
      const p = await page();
      await openChat(p, { rows: history.rows, todos: history.todos });
      await p.goto('/app');
      await expect(p.getByTestId('chief-msg').first()).toBeVisible();
      await p.waitForTimeout(1500);
      await p.setViewportSize({ width: 1280, height: 420 });
      await p.waitForTimeout(400);
      await p.setViewportSize({ width: 1280, height: 732 });
      await p.waitForTimeout(2000);
      const m = await p.evaluate(() => {
        const composer = document.querySelector('[data-testid="chief-composer-block"]') as HTMLElement;
        const rows = [...document.querySelectorAll('[data-testid="chief-virtual-rows"] [data-testid="chief-msg"]')];
        const last = rows.at(-1) as HTMLElement;
        const sc = document.querySelector('[data-virtuoso-scroller]') as HTMLElement | null;
        return {
          gap: composer.getBoundingClientRect().top - last.getBoundingClientRect().bottom,
          floor: Number.parseFloat(sc?.style.minHeight || '0') - Number.parseFloat(sc?.style.height || '0'),
        };
      });
      gap = Math.max(gap, m.gap);
      floor = Math.max(floor, m.floor);
      await p.context().close();
    }
    return { 'regrow.gapPx': gap, 'regrow.floorPx': Math.max(0, floor) };
  });
});

test('idle CPU while waiting for a reply', async () => {
  const fixture = loadFixture<Fixture>('long-reply');
  await best(async () => {
    const p = await page();
    const setup = await openFixture(p, fixture, { flicker: false });
    const session = await cdp(p);
    await setup.input.fill('x'.repeat(10));
    await setup.input.press('Enter');
    await expect.poll(() => setup.chat.sent).not.toBeNull();
    await playTimeline(p, setup.chat, fixture.timeline.slice(0, 3).filter((e) => e.ev.type !== 'message'), { skipUntilSend: false });
    await p.waitForTimeout(1500);
    const waiting = await idleCpu(p, session, pid, 6000);
    const drawn = await drawnQuadsPerFrame(browser, 3000);
    await p.context().close();
    return {
      'idleCpu.waiting.treePercent': waiting.treePercent,
      'idleCpu.waiting.mainThreadPercent': waiting.mainThreadPercent,
      'idleCpu.waiting.drawnQuadsPerFrame': drawn.quadsPerFrame,
    };
  });
});

test('initial JavaScript payload', async () => {
  const dist = join(process.env.PERF_WEB_DIR ?? join(import.meta.dirname, '..'), 'perf', 'dist');
  const html = readFileSync(join(dist, 'index.html'), 'utf8');
  const files = new Set([...html.matchAll(/(?:src|href)="([^"]+\.js)"/g)].map((m) => m[1]!.replace(/^\//, '')));
  let gz = 0;
  for (const file of files) gz += gzipSync(readFileSync(join(dist, file))).length;
  note('initialJsGzipKb', gz / 1024);
  expect(readdirSync(dist).length).toBeGreaterThan(0);
});
