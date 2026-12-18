import type { Page } from '@playwright/test';

export interface FlickerIncident {
  kind: 'remount' | 'opacity-dip' | 'blink' | 'layout-shift' | 'placeholder-flash';
  at: number;
  key: string;
  detail: string;
}

export interface ProbeReport {
  incidents: FlickerIncident[];
  firstMessageMs: number | null;
  layoutShift: number;
  loaf: { start: number; duration: number; blocking: number }[];
  frames: number[];
}

declare global {
  interface Window {
    __probe: {
      incidents: FlickerIncident[];
      firstMessageMs: number | null;
      layoutShift: number;
      loaf: { start: number; duration: number; blocking: number }[];
      frames: number[];
      framesOn: boolean;
    };
  }
}

export async function installProbes(page: Page, options: { flicker: boolean }): Promise<void> {
  await page.addInitScript((flicker) => {
    const probe: Window['__probe'] = {
      incidents: [],
      firstMessageMs: null,
      layoutShift: 0,
      loaf: [],
      frames: [],
      framesOn: false,
    };
    window.__probe = probe;
    const observe = (type: string, cb: (entries: PerformanceEntry[]) => void) => {
      try {
        new PerformanceObserver((list) => cb(list.getEntries())).observe({ type, buffered: true });
      } catch {
        return;
      }
    };
    observe('long-animation-frame', (entries) => {
      for (const entry of entries) {
        const e = entry as PerformanceEntry & { blockingDuration?: number };
        probe.loaf.push({ start: e.startTime, duration: e.duration, blocking: e.blockingDuration ?? 0 });
      }
    });
    observe('layout-shift', (entries) => {
      for (const entry of entries) {
        const shift = entry as PerformanceEntry & {
          value: number;
          hadRecentInput: boolean;
          sources?: { node: Node | null }[];
        };
        if (shift.hadRecentInput) continue;
        probe.layoutShift += shift.value;
        if (flicker && shift.value >= 0.002) {
          const node = shift.sources?.[0]?.node;
          const el = node instanceof Element ? node : node?.parentElement;
          probe.incidents.push({
            kind: 'layout-shift',
            at: shift.startTime,
            key: el?.getAttribute('data-testid') ?? el?.getAttribute('data-message-id') ?? el?.tagName ?? '?',
            detail: shift.value.toFixed(4),
          });
        }
      }
    });
    const firstMsg = new MutationObserver(() => {
      if (document.querySelector('[data-testid="chief-msg"]') === null) return;
      firstMsg.disconnect();
      requestAnimationFrame(() =>
        requestAnimationFrame(() => {
          probe.firstMessageMs = performance.now();
        }),
      );
    });
    document.addEventListener('DOMContentLoaded', () => firstMsg.observe(document.documentElement, { childList: true, subtree: true }));

    const frameClock = () => {
      let last = performance.now();
      const tick = (now: number) => {
        if (probe.framesOn) probe.frames.push(now - last);
        last = now;
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    };
    if (!flicker) document.addEventListener('DOMContentLoaded', frameClock);
    if (!flicker) return;

    const REMOUNT_WINDOW_MS = 1000;
    const SELECTOR =
      '[data-message-id], [data-testid="chief-composer-input"], [data-testid="chief-msg"], [data-testid="chief-reply"], [data-testid="chief-streaming-text"], [data-testid="typing-dots"], [data-testid="chief-inline-tasks"], [data-testid="chief-task-started"], [data-testid="home-c"], [data-testid="chief-body"], header';
    const gone = new Map<string, number>();
    const goneRow = new Map<string, string | null>();
    const goneEl = new Map<string, Element>();
    const where = new Map<string, string>();
    const keyOf = (el: Element) => {
      const id = el.getAttribute('data-message-id');
      const tid = el.getAttribute('data-testid');
      if (id !== null) return `row:${id}`;
      if (tid === 'chief-streaming-text' || tid === 'typing-dots') return `${tid}`;
      return `${tid ?? el.tagName}|${(el.textContent ?? '').trim().slice(0, 40)}`;
    };
    const matching = (node: Node): Element[] =>
      node instanceof Element ? [...(node.matches(SELECTOR) ? [node] : []), ...node.querySelectorAll(SELECTOR)] : [];
    new MutationObserver((records) => {
      const now = performance.now();
      for (const record of records) {
        for (const node of record.removedNodes) for (const el of matching(node)) {
            gone.set(keyOf(el), now);
            goneEl.set(keyOf(el), el);
            goneRow.set(keyOf(el), (record.target as Element).closest?.('[data-message-id]')?.getAttribute('data-message-id') ?? null);
            where.set(keyOf(el), `${(record.previousSibling as Element | null)?.getAttribute?.('data-message-id')}|${(record.nextSibling as Element | null)?.getAttribute?.('data-message-id')}|${(record.target as Element).getAttribute?.('data-message-id') ?? (record.target as Element).getAttribute?.('data-testid') ?? (record.target as Element).tagName}`);
          }
        for (const node of record.addedNodes)
          for (const el of matching(node)) {
            const key = keyOf(el);
            const removedAt = gone.get(key);
            const rowId = goneRow.get(key);
            const oldRow = rowId == null ? null : document.querySelector(`[data-message-id="${CSS.escape(rowId)}"]`);
            const movedBelowReply = oldRow !== null && el.closest('[data-message-id]') !== oldRow && oldRow.querySelector(`[data-testid="${el.getAttribute('data-testid')}"]`) === null;
            if (removedAt !== undefined && now - removedAt <= REMOUNT_WINDOW_MS && el.isConnected && !movedBelowReply) {
              probe.incidents.push({ kind: 'remount', at: now, key, detail: `${Math.round(now - removedAt)}ms${goneEl.get(key) === el ? ' same-element' : ''} removedAt=${where.get(key)} addedIn=${(record.target as Element).getAttribute?.('data-message-id') ?? (record.target as Element).getAttribute?.('data-testid') ?? (record.target as Element).tagName} prev=${el.previousElementSibling?.getAttribute('data-message-id')}` });
              gone.delete(key);
            }
          }
      }
    }).observe(document, { childList: true, subtree: true });

    const PLACEHOLDER = '[data-slot="skeleton"], [data-testid*="skeleton"], [data-testid*="loading"], [aria-busy="true"]';
    const placeholderBorn = new Map<Element, number>();
    new MutationObserver((records) => {
      const now = performance.now();
      for (const record of records) {
        for (const node of record.addedNodes) {
          if (!(node instanceof Element)) continue;
          for (const el of [...(node.matches(PLACEHOLDER) ? [node] : []), ...node.querySelectorAll(PLACEHOLDER)]) {
            if (probe.firstMessageMs !== null) placeholderBorn.set(el, now);
          }
        }
        for (const node of record.removedNodes) {
          if (!(node instanceof Element)) continue;
          for (const el of [...(node.matches(PLACEHOLDER) ? [node] : []), ...node.querySelectorAll(PLACEHOLDER)]) {
            const born = placeholderBorn.get(el);
            if (born !== undefined && now - born < 600)
              probe.incidents.push({
                kind: 'placeholder-flash',
                at: now,
                key: el.getAttribute('data-testid') ?? el.getAttribute('data-slot') ?? el.tagName,
                detail: `${Math.round(now - born)}ms after content was visible`,
              });
          }
        }
      }
    }).observe(document, { childList: true, subtree: true });

    type Seen = { opacity: number; seenAt: number; scrollTop: number };
    const lastFrame = new Map<string, Seen>();
    const vanished = new Map<string, Seen & { gone: number }>();
    const effectiveOpacity = (el: Element) => {
      let opacity = 1;
      for (let node: Element | null = el; node !== null && node !== document.body; node = node.parentElement) {
        opacity *= Number(getComputedStyle(node).opacity);
        if (opacity < 0.02) return 0;
      }
      return opacity;
    };
    const sample = (now: number) => {
      const scroller = document.querySelector('[data-testid="chief-body"]');
      const scrollTop = scroller?.scrollTop ?? 0;
      const here = new Map<string, Seen>();
      for (const el of document.querySelectorAll('[data-message-id], [data-testid="typing-dots"], [data-testid="chief-streaming-text"]')) {
        const rect = el.getBoundingClientRect();
        if (rect.height === 0 || rect.bottom < 0 || rect.top > innerHeight) continue;
        const testId = el.getAttribute('data-testid');
        const singleton = testId === 'typing-dots' || testId === 'chief-streaming-text';
        const base = singleton ? testId : `row|${(el.textContent ?? '').trim().slice(0, 60)}`;
        let key = base;
        for (let n = 1; here.has(key); n++) key = `${base}#${n}`;
        here.set(key, { opacity: effectiveOpacity(el), seenAt: now, scrollTop });
      }
      for (const [key, cur] of here) {
        const prev = lastFrame.get(key);
        if (prev !== undefined && prev.opacity >= 0.95 && cur.opacity < 0.5)
          probe.incidents.push({ kind: 'opacity-dip', at: now, key, detail: `${prev.opacity.toFixed(2)}->${cur.opacity.toFixed(2)}` });
        const out = vanished.get(key);
        if (out !== undefined && cur.opacity >= 0.5) {
          vanished.delete(key);
          if (now - out.gone <= 500 && Math.abs(out.scrollTop - scrollTop) < 2)
            probe.incidents.push({ kind: 'blink', at: now, key, detail: `gone ${Math.round(now - out.gone)}ms` });
        }
      }
      for (const [key, prev] of lastFrame) {
        if (!here.has(key) && prev.opacity >= 0.95 && !vanished.has(key)) vanished.set(key, { ...prev, gone: now });
      }
      for (const [key, out] of vanished) if (now - out.gone > 500) vanished.delete(key);
      lastFrame.clear();
      for (const [key, seen] of here) lastFrame.set(key, seen);
    };
    const tick = (now: number) => {
      sample(now);
      requestAnimationFrame(tick);
    };
    document.addEventListener('DOMContentLoaded', () => requestAnimationFrame(tick));
  }, options.flicker);
}

export const readProbe = (page: Page): Promise<ProbeReport> => page.evaluate(() => ({ ...window.__probe }));
