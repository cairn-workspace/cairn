import { scenes } from './pen.mjs';

const still = (lang, theme) =>
  `<picture class="for-${theme}"><source media="(max-width:740px)" srcset="/img/window-${lang}-${theme}-narrow.webp"><img src="/img/window-${lang}-${theme}.webp" alt="" decoding="async"></picture>`;

export function renderProduct(zh) {
  const lang = zh ? 'zh' : 'en';
  return `<div class="product-window" aria-hidden="true">${still(lang, 'light')}${still(lang, 'dark')}<iframe data-src="/scene/?lang=${lang}" title="Cairn" tabindex="-1"></iframe></div><figcaption><span>${zh ? 'Cairn 桌面端演示' : 'Cairn desktop demo'}</span><button type="button" class="motion"><svg class="i" aria-hidden="true" viewBox="0 0 16 16"><use href="#ui-pause"/></svg><span></span></button></figcaption>`;
}

export function renderPartials() {
  return Object.fromEntries(
    Object.entries(scenes()).map(([name, drawing]) => [name, `<div class="scene">${drawing}</div>`]),
  );
}
