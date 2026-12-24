import { existsSync } from 'node:fs';
import { join } from 'node:path';

export const HOMEPAGE_MEDIA_ASSETS = {
  promoVideo: 'media/promo.mp4',
  screenshots: [
    { id: 'parallel', light: 'img/parallel-light.webp', dark: 'img/parallel-dark.webp' },
    { id: 'routine', light: 'img/routine-light.webp', dark: 'img/routine-dark.webp' },
    { id: 'machines', light: 'img/machines-light.webp', dark: 'img/machines-dark.webp' },
  ],
};

export function resolveHomepageHeroMedia({ publicDir, lang, theme }) {
  const zh = lang === 'zh' || lang === 'zh-cn';
  const normalizedTheme = theme === 'dark' ? 'dark' : 'light';
  const poster = `/img/parallel-${normalizedTheme}.webp`;
  const quickstartHref = zh ? '/zh-cn/docs/quickstart/' : '/docs/quickstart/';
  const hasVideo = existsSync(join(publicDir, HOMEPAGE_MEDIA_ASSETS.promoVideo));

  if (hasVideo) {
    return {
      mode: 'video',
      src: `/${HOMEPAGE_MEDIA_ASSETS.promoVideo}`,
      poster,
      label: zh ? 'Cairn 30 秒真实产品演示' : 'Cairn 30-second product demo',
      quickstartHref,
    };
  }

  return {
    mode: 'simulated',
    src: null,
    poster,
    label: zh ? 'Cairn 桌面端实时演示' : 'Cairn native desktop preview',
    quickstartHref,
  };
}

export function auditHomepageMediaAssets(publicDir) {
  const missingScreenshots = [];
  for (const pair of HOMEPAGE_MEDIA_ASSETS.screenshots) {
    if (!existsSync(join(publicDir, pair.light))) missingScreenshots.push(pair.light);
    if (!existsSync(join(publicDir, pair.dark))) missingScreenshots.push(pair.dark);
  }
  return {
    hasPromoVideo: existsSync(join(publicDir, HOMEPAGE_MEDIA_ASSETS.promoVideo)),
    missingScreenshots,
  };
}
