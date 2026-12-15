import type { Page } from '@playwright/test';

export interface LowContrast {
  kind: 'text' | 'kbd' | 'disabled' | 'placeholder' | 'glyph';
  text: string;
  ratio: number;
  need: number;
}

export async function findLowContrast(page: Page, selector = 'body'): Promise<LowContrast[]> {
  // Contrast is a property of the settled frame: an overlay still fading in multiplies every ink's alpha.
  await page.waitForFunction(() =>
    document
      .getAnimations()
      .every((a) => a.timeline !== document.timeline || a.playState !== 'running' || !Number.isFinite(Number(a.effect?.getComputedTiming().endTime))),
  );
  return page.evaluate((selector) => {
    const root = document.querySelector(selector);
    if (root === null) throw new Error(`contrast target not found: ${selector}`);
    type Rgba = [number, number, number, number];
    const ctx = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
    if (!ctx) throw new Error('canvas 2d unavailable');
    const parse = (color: string): Rgba => {
      ctx.clearRect(0, 0, 1, 1);
      ctx.fillStyle = '#000';
      ctx.fillStyle = color;
      ctx.fillRect(0, 0, 1, 1);
      const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data;
      return [r, g, b, a / 255];
    };
    const blend = (top: Rgba, bottom: Rgba): Rgba => {
      const a = top[3];
      return [top[0] * a + bottom[0] * (1 - a), top[1] * a + bottom[1] * (1 - a), top[2] * a + bottom[2] * (1 - a), 1];
    };
    const luminance = ([r, g, b]: Rgba) => {
      const channel = (v: number) => {
        const s = v / 255;
        return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
      };
      return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
    };

    const found: LowContrast[] = [];
    const seen = new Set<string>();
    const check = (el: Element, color: string, kind: LowContrast['kind'], text: string) => {
      const box = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      if (box.width === 0 || box.height === 0 || style.visibility === 'hidden') return;
      let alpha = 1;
      const layers: Rgba[] = [];
      let opaque = false;
      for (let e: Element | null = el; e; e = e.parentElement) {
        alpha *= Number(getComputedStyle(e).opacity);
        if (opaque) continue;
        const layer = parse(getComputedStyle(e).backgroundColor);
        if (layer[3] > 0) layers.push(layer);
        opaque = layer[3] >= 1;
      }
      if (alpha === 0 || el.closest('.sr-only')) return;
      const under = layers.reduceRight<Rgba>((below, layer) => blend(layer, below), [255, 255, 255, 1]);
      const ink = parse(color);
      const [hi, lo] = [luminance(blend([ink[0], ink[1], ink[2], ink[3] * alpha], under)), luminance(under)].sort(
        (x, y) => y - x,
      );
      const ratio = (hi + 0.05) / (lo + 0.05);
      const size = Number.parseFloat(style.fontSize);
      const large = size >= 24 || (Number(style.fontWeight) >= 700 && size >= 18.66);
      const need = kind === 'disabled' || kind === 'glyph' || large ? 3 : 4.5;
      const key = `${kind}|${text}`;
      if (ratio < need && !seen.has(key)) {
        seen.add(key);
        found.push({ kind, text: text.slice(0, 40), ratio: Math.round(ratio * 100) / 100, need });
      }
    };

    for (const mark of root.querySelectorAll('[data-testid="provider-status-mark"][role="img"]')) {
      check(mark, getComputedStyle(mark).color, 'glyph', mark.getAttribute('aria-label') ?? 'Provider status');
    }
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const text = node.textContent?.trim();
      const el = node.parentElement;
      if (!text || !el || el.closest('script, style, svg, textarea, [data-compose-target]')) continue;
      const inKbd = el.closest('kbd') !== null;
      if (!inKbd && el.closest('[aria-hidden="true"]')) continue;
      const kind = inKbd ? 'kbd' : el.closest(':disabled, [aria-disabled="true"]') ? 'disabled' : 'text';
      check(el, getComputedStyle(el).color, kind, text);
    }
    for (const mirror of root.querySelectorAll('[data-testid="mention-highlight"]')) {
      for (const span of mirror.querySelectorAll('span')) {
        const text = span.textContent?.replace(/\u200b/g, '').trim();
        if (text) check(span, getComputedStyle(span).color, 'text', text);
      }
    }
    for (const el of root.querySelectorAll('input[placeholder], textarea[placeholder]')) {
      const placeholder = el.getAttribute('placeholder');
      if (placeholder) check(el, getComputedStyle(el, '::placeholder').color, 'placeholder', placeholder);
    }
    for (const field of root.querySelectorAll('[data-compose-target][aria-placeholder]')) {
      const placeholder = field.getAttribute('aria-placeholder');
      const shown = [...(field.parentElement?.querySelectorAll(':scope > span[aria-hidden="true"]') ?? [])].find(
        (span) => span.textContent === placeholder,
      );
      if (placeholder && shown) check(shown, getComputedStyle(shown).color, 'placeholder', placeholder);
    }
    return found;
  }, selector);
}
