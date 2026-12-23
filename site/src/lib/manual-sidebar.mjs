import { defineRouteMiddleware } from '@astrojs/starlight/route-data';
import { manual } from './manual.mjs';

export const onRequest = defineRouteMiddleware(({ locals, url }) => {
  const route = locals.starlightRoute;
  const { groups, features, architectureSections, guides } = manual(
    route.locale === 'zh-cn' ? 'zh' : 'en',
  );
  const [start, ...rest] = groups;
  route.sidebar = [start, ...features, ...rest, ...architectureSections, guides].map(
    ({ label, entries, collapsed = false }) => {
      const mappedEntries = entries.map((page) => ({
        type: 'link',
        ...page,
        isCurrent: page.href === url.pathname,
        attrs: {},
      }));
      return {
        type: 'group',
        label,
        collapsed: Boolean(collapsed) && !mappedEntries.some((entry) => entry.isCurrent),
        entries: mappedEntries,
      };
    },
  );
  const links = route.sidebar.flatMap((section) => section.entries);
  const index = links.findIndex((link) => link.isCurrent);
  route.pagination = index < 0 ? {} : { prev: links[index - 1], next: links[index + 1] };
});
