import { defineRouteMiddleware } from '@astrojs/starlight/route-data';
import siteConfig from '../../../packages/shared/src/ui-tokens/site-config.json' with { type: 'json' };
import { manual } from './manual.mjs';
import { shareCardHeadEntries } from './share-card.mjs';

const SHARE_META_KEYS = new Set(['og:image', 'og:image:width', 'og:image:height', 'twitter:image']);

export const onRequest = defineRouteMiddleware(({ locals, url }) => {
  const route = locals.starlightRoute;
  const { groups, features, architectureSections, guides } = manual(
    route.locale === 'zh-cn' ? 'zh' : 'en',
  );
  const [start, ...rest] = groups;
  route.sidebar = [start, ...features, ...rest, ...architectureSections, guides].map(
    ({ label, entries }, groupIndex) => {
      const mappedEntries = entries.map((page) => ({
        type: 'link',
        ...page,
        isCurrent: page.href === url.pathname,
        attrs: {},
      }));
      return {
        type: 'group',
        label,
        collapsed: groupIndex !== 0 && !mappedEntries.some((entry) => entry.isCurrent),
        entries: mappedEntries,
      };
    },
  );
  const links = route.sidebar.flatMap((section) => section.entries);
  const index = links.findIndex((link) => link.isCurrent);
  route.pagination = index < 0 ? {} : { prev: links[index - 1], next: links[index + 1] };
  route.head = [
    ...route.head.filter((entry) => {
      if (entry.tag !== 'meta' || !entry.attrs) return true;
      const key = entry.attrs.property ?? entry.attrs.name;
      return !SHARE_META_KEYS.has(key);
    }),
    ...shareCardHeadEntries(siteConfig.siteUrl, route.locale),
  ];
});
