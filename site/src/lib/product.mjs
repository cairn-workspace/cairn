import { scenes } from './pen.mjs';

export function productPictures(lang, { compact = true } = {}) {
  return ['light', 'dark']
    .map((theme) => {
      const src = `/img/window-${lang}-${theme}`;
      const narrow = compact
        ? `<source media="(max-width:740px)" srcset="${src}-narrow.webp">`
        : '';
      return `<picture class="for-${theme}">${narrow}<img src="${src}.webp" alt="" decoding="async"></picture>`;
    })
    .join('');
}

export function renderProduct(zh) {
  const lang = zh ? 'zh' : 'en';
  return `<div class="product-window" aria-hidden="true">${productPictures(lang)}<iframe data-src="/scene/?lang=${lang}" title="Cairn" tabindex="-1"></iframe></div><figcaption><span>${zh ? 'Cairn 桌面端演示' : 'Cairn desktop demo'}</span><button type="button" class="motion"><svg class="i" aria-hidden="true" viewBox="0 0 16 16"><use href="#ui-pause"/></svg><span></span></button></figcaption>`;
}

export function renderPartials() {
  return Object.fromEntries(
    Object.entries(scenes()).map(([name, drawing]) => [
      name,
      `<div class="scene">${drawing}</div>`,
    ]),
  );
}
