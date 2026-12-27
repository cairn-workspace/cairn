import { scenes } from './pen.mjs';

const still = (lang, theme) =>
  `<picture class="for-${theme}"><source media="(max-width:740px)" srcset="/img/window-${lang}-${theme}-narrow.webp"><img src="/img/window-${lang}-${theme}.webp" alt="" decoding="async"></picture>`;

export function renderProduct(zh) {
  const lang = zh ? 'zh' : 'en';
  return `<div class="product-window" aria-hidden="true">${still(lang, 'light')}${still(lang, 'dark')}<iframe data-src="/scene/?lang=${lang}" title="Cairn" tabindex="-1"></iframe></div><button type="button" class="motion"></button>`;
}

export function renderPartials() {
  return Object.fromEntries(
    Object.entries(scenes()).map(([name, drawing]) => [name, `<div class="scene">${drawing}</div>`]),
  );
}
