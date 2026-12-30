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
  return `<div class="product-window" aria-hidden="true">${productPictures(lang)}<iframe data-src="/scene/?lang=${lang}" title="Cairn" tabindex="-1"></iframe></div><figcaption>
  <span>${zh ? '演示 · 修复手机注册问题' : 'Demo · Fixing mobile sign-up'}</span>
  <div class="player-tools">
  <button type="button" class="motion"><svg class="i" aria-hidden="true" viewBox="0 0 16 16"><use href="#ui-pause"/></svg><span></span></button>
  <button id="enlarge" type="button" hidden aria-label="${zh ? '放大演示' : 'Expand demo'}" data-exit="${zh ? '退出全屏' : 'Exit full screen'}">
    <svg class="i" aria-hidden="true" viewBox="0 0 16 16"><use href="#ui-maximize"/></svg>
    <svg class="i" aria-hidden="true" viewBox="0 0 16 16"><use href="#ui-minimize"/></svg>
  </button>
  </div></figcaption>`;
}

export function renderPartials() {
  return Object.fromEntries(
    Object.entries(scenes()).map(([name, drawing]) => [
      name,
      `<div class="scene">${drawing}</div>`,
    ]),
  );
}
