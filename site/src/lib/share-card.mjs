export const SHARE_CARD_WIDTH = 1200;
export const SHARE_CARD_HEIGHT = 630;

function isChineseLocale(locale) {
  return typeof locale === 'string' && locale.toLowerCase().startsWith('zh');
}

export function shareCardImageUrl(siteUrl, locale) {
  const base = siteUrl.replace(/\/+$/, '');
  return `${base}/img/${isChineseLocale(locale) ? 'share-zh.png' : 'share-en.png'}`;
}

export function shareCardHeadEntries(siteUrl, locale) {
  const imageUrl = shareCardImageUrl(siteUrl, locale);
  return [
    { tag: 'meta', attrs: { property: 'og:image', content: imageUrl } },
    { tag: 'meta', attrs: { property: 'og:image:width', content: String(SHARE_CARD_WIDTH) } },
    { tag: 'meta', attrs: { property: 'og:image:height', content: String(SHARE_CARD_HEIGHT) } },
    { tag: 'meta', attrs: { name: 'twitter:image', content: imageUrl } },
  ];
}
