const still = (lang, theme) =>
  `<picture class="for-${theme}"><source media="(max-width:740px)" srcset="/img/window-${lang}-${theme}-narrow.webp"><img src="/img/window-${lang}-${theme}.webp" alt="" decoding="async"></picture>`;

export function renderProduct(zh) {
  const lang = zh ? 'zh' : 'en';
  return `<div class="product-window" aria-hidden="true">${still(lang, 'light')}${still(lang, 'dark')}<iframe data-src="/scene/?lang=${lang}" title="Cairn" tabindex="-1"></iframe></div><button type="button" class="motion"></button>`;
}

const picture = (name) =>
  `<div class="scene">${['light', 'dark']
    .map(
      (theme) =>
        `<img class="for-${theme}" src="/img/${name}-${theme}.webp" width="1440" height="960" alt="" loading="lazy" decoding="async">`,
    )
    .join('')}</div>`;

export function renderPartials() {
  return { parallel: picture('parallel'), routine: picture('routine'), machines: picture('machines') };
}
