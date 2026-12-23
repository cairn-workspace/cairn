import { defineRouteMiddleware } from '@astrojs/starlight/route-data';
import { manual } from './manual.mjs';

export const onRequest = defineRouteMiddleware(({ locals, url }) => {
  const route = locals.starlightRoute;
  const { groups, features, guides } = manual(route.locale === 'zh-cn' ? 'zh' : 'en');
  const [start, ...rest] = groups;
  route.sidebar = [start, ...features, ...rest, guides].map(({ label, entries }) => ({
    type: 'group',
    label,
    collapsed: false,
    entries: entries.map((page) => ({
      type: 'link',
      ...page,
      isCurrent: page.href === url.pathname,
      attrs: {},
    })),
  }));
  const links = route.sidebar.flatMap((section) => section.entries);
  const index = links.findIndex((link) => link.isCurrent);
  route.pagination = index < 0 ? {} : { prev: links[index - 1], next: links[index + 1] };
});
