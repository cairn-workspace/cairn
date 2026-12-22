import starlight from '@astrojs/starlight';
import { defineConfig, passthroughImageService } from 'astro/config';
import siteConfig from '../packages/shared/src/data/site-config.json' with { type: 'json' };

const docs = (slug) => ({ slug: `docs/${slug}` });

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
      favicon: '/img/cairn-icon-512.png',
      defaultLocale: 'root',
      locales: {
        root: { label: 'English', lang: 'en' },
        'zh-cn': { label: '简体中文', lang: 'zh-CN' },
      },
      social: [{ icon: 'github', label: 'GitHub', href: siteConfig.githubRepoUrl }],
      editLink: { baseUrl: `${siteConfig.githubRepoUrl}/edit/main/site/` },
      sidebar: [
        {
          label: 'Start here',
          translations: { 'zh-CN': '开始' },
          items: [docs('intro'), docs('install'), docs('models'), docs('runner'), docs('first-task')],
        },
        {
          label: 'Guides',
          translations: { 'zh-CN': '专题指南' },
          items: [
            { slug: 'guides' },
            { slug: 'guides/claude-code-subscribers' },
            { slug: 'guides/chatgpt-codex-subscribers' },
            { slug: 'guides/mac-mini-always-on-runner' },
            { slug: 'guides/multi-machine-linux-vps-runners' },
            { slug: 'guides/privacy-local-first-developers' },
          ],
        },
        {
          label: 'Help',
          translations: { 'zh-CN': '帮助' },
          items: [docs('faq')],
        },
      ],
      components: {
        SiteTitle: './src/components/SiteTitle.astro',
      },
      customCss: ['./src/styles/fonts.css', './src/styles/tokens.css', './src/styles/docs.css'],
      expressiveCode: {
        themes: ['github-light-default'],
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
        {
          tag: 'script',
          content:
            "document.documentElement.dataset.theme='light';try{localStorage.setItem('starlight-theme','light')}catch{}",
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
  ],
});
