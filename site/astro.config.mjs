import starlight from '@astrojs/starlight';
import { defineConfig, passthroughImageService } from 'astro/config';
import siteConfig from '../packages/shared/src/data/site-config.json' with { type: 'json' };
import { inkCss } from './src/lib/ink.mjs';
import peleMermaidIntegration from './src/lib/pele-mermaid-integration.mjs';

export default defineConfig({
  site: siteConfig.siteUrl,
  redirects: {
    '/docs': '/docs/intro/',
    '/zh-cn/docs': '/zh-cn/docs/intro/',
    '/eval': '/',
    '/zh-cn/eval': '/zh-cn/',
  },
  image: { service: passthroughImageService() },
  integrations: [
    starlight({
      title: siteConfig.brandName,
      description:
        'An open-source personal assistant for people who write code. Start with the Mac desktop app; self-host on Linux or headless servers as the advanced path. Agents work on your own hardware with your own subscriptions and wait for your yes on anything irreversible.',
      favicon: '/logo.svg',
      defaultLocale: 'root',
      locales: {
        root: { label: 'English', lang: 'en' },
        'zh-cn': { label: '简体中文', lang: 'zh-CN' },
      },
      social: [{ icon: 'github', label: 'GitHub', href: siteConfig.githubRepoUrl }],
      editLink: { baseUrl: `${siteConfig.githubRepoUrl}/edit/main/site/` },
      sidebar: [],
      routeMiddleware: './src/lib/manual-sidebar.mjs',
      components: {
        EditLink: './src/components/EditLink.astro',
        Header: './src/components/DocsHeader.astro',
        SiteTitle: './src/components/SiteTitle.astro',
      },
      customCss: ['./src/styles/fonts.css', './src/styles/tokens.css', './src/styles/docs.css'],
      expressiveCode: {
        themes: ['github-dark-default', 'github-light-default'],
        useStarlightUiThemeColors: true,
        defaultProps: { frame: 'code' },
        styleOverrides: {
          borderRadius: '12px',
          borderColor: 'var(--line)',
          codeFontFamily: 'var(--font-mono)',
          uiFontFamily: 'var(--font-sans)',
          frames: { frameBoxShadowCssValue: 'none' },
        },
      },
      head: [
        { tag: 'style', content: inkCss },
        {
          tag: 'script',
          attrs: { type: 'application/ld+json' },
          content: JSON.stringify({
            '@context': 'https://schema.org',
            '@type': 'WebSite',
            name: siteConfig.brandName,
            alternateName: 'Cairn Agent Harness',
            url: `${siteConfig.siteUrl}/`,
            sameAs: [siteConfig.githubRepoUrl],
          }),
        },
        {
          tag: 'meta',
          attrs: { property: 'og:image', content: `${siteConfig.siteUrl}/img/share-card-en.png` },
        },
        { tag: 'meta', attrs: { name: 'twitter:card', content: 'summary_large_image' } },
        {
          tag: 'script',
          attrs: {
            defer: true,
            src: 'https://static.cloudflareinsights.com/beacon.min.js',
            'data-cf-beacon': JSON.stringify({ token: siteConfig.cloudflareAnalyticsToken }),
          },
        },
      ],
    }),
    peleMermaidIntegration(),
  ],
});
