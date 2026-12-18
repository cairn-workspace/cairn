import { readdirSync, readFileSync } from 'node:fs';
import type { Browser, CDPSession, Page } from '@playwright/test';

declare global {
  interface Window {
    __keyLat?: number[];
  }
}

const listPids = () => readdirSync('/proc').filter((name) => /^\d+$/.test(name)).map(Number);

function statOf(pid: number): { ppid: number; ticks: number } | null {
  try {
    const raw = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const rest = raw.slice(raw.lastIndexOf(')') + 2).split(' ');
    return { ppid: Number(rest[1]), ticks: Number(rest[11]) + Number(rest[12]) };
  } catch {
    return null;
  }
}

export function processTree(root: number): number[] {
  const parent = new Map<number, number>();
  for (const pid of listPids()) {
    const stat = statOf(pid);
    if (stat !== null) parent.set(pid, stat.ppid);
  }
  const tree = new Set<number>([root]);
  for (let grew = true; grew; ) {
    grew = false;
    for (const [pid, ppid] of parent) if (tree.has(ppid) && !tree.has(pid)) (tree.add(pid), (grew = true));
  }
  return [...tree];
}

export function treeCpuSeconds(root: number): number {
  let ticks = 0;
  for (const pid of processTree(root)) ticks += statOf(pid)?.ticks ?? 0;
  return ticks / 100;
}

export function treePssMb(root: number): number {
  let kb = 0;
  for (const pid of processTree(root)) {
    try {
      const match = /Pss:\s+(\d+) kB/.exec(readFileSync(`/proc/${pid}/smaps_rollup`, 'utf8'));
      kb += Number(match?.[1] ?? 0);
    } catch {
      continue;
    }
  }
  return kb / 1024;
}

export async function cdp(page: Page): Promise<CDPSession> {
  const session = await page.context().newCDPSession(page);
  await session.send('Performance.enable');
  return session;
}

export async function taskSeconds(session: CDPSession): Promise<number> {
  const { metrics } = await session.send('Performance.getMetrics');
  return metrics.find((m) => m.name === 'TaskDuration')?.value ?? 0;
}

export async function heapMb(session: CDPSession): Promise<number> {
  await session.send('HeapProfiler.enable');
  await session.send('HeapProfiler.collectGarbage');
  const { metrics } = await session.send('Performance.getMetrics');
  return (metrics.find((m) => m.name === 'JSHeapUsedSize')?.value ?? 0) / 1048576;
}

export async function idleCpu(
  page: Page,
  session: CDPSession,
  pid: number,
  ms: number,
): Promise<{ treePercent: number; mainThreadPercent: number }> {
  const [cpu0, task0, wall0] = [treeCpuSeconds(pid), await taskSeconds(session), performance.now()];
  await page.waitForTimeout(ms);
  const [cpu1, task1, wall1] = [treeCpuSeconds(pid), await taskSeconds(session), performance.now()];
  const wall = (wall1 - wall0) / 1000;
  return { treePercent: ((cpu1 - cpu0) / wall) * 100, mainThreadPercent: ((task1 - task0) / wall) * 100 };
}

export const percentile = (values: number[], p: number): number => {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1)]!;
};

export async function typeAndMeasure(page: Page, selector: string, text: string, gapMs: number): Promise<number[]> {
  await page.evaluate((sel) => {
    const input = document.querySelector(sel) as HTMLElement;
    const lat: number[] = [];
    window.__keyLat = lat;
    input.addEventListener(
      'keydown',
      (event) => {
        const start = event.timeStamp;
        requestAnimationFrame(() => {
          const channel = new MessageChannel();
          channel.port1.onmessage = () => lat.push(performance.now() - start);
          channel.port2.postMessage(0);
        });
      },
      { capture: true },
    );
  }, selector);
  for (const ch of text) {
    await page.keyboard.type(ch);
    await page.waitForTimeout(gapMs);
  }
  await page.waitForTimeout(100);
  return page.evaluate(() => window.__keyLat ?? []);
}


interface TraceEvent {
  name: string;
}

export async function drawnQuadsPerFrame(browser: Browser, ms: number): Promise<{ frames: number; quadsPerFrame: number }> {
  const session = await browser.newBrowserCDPSession();
  const events: TraceEvent[] = [];
  session.on('Tracing.dataCollected', (chunk) => events.push(...(chunk.value as TraceEvent[])));
  const complete = new Promise((resolve) => session.once('Tracing.tracingComplete', resolve));
  await session.send('Tracing.start', { categories: 'viz', transferMode: 'ReportEvents' });
  await new Promise((resolve) => setTimeout(resolve, ms));
  await session.send('Tracing.end');
  await complete;
  await session.detach();
  const frames = events.filter((event) => event.name === 'Display::DrawAndSwap').length;
  const quads = events.filter((event) => event.name === 'SoftwareRenderer::DoDrawQuad').length;
  return { frames, quadsPerFrame: frames === 0 ? 0 : quads / frames };
}
