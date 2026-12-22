import siteConfigJson from './data/site-config.json' with { type: 'json' };

export const SITE_CONFIG = siteConfigJson;
export const BRAND_NAME = SITE_CONFIG.brandName;
export const SITE_HOST = SITE_CONFIG.siteHost;
export const SITE_URL = SITE_CONFIG.siteUrl;
export const GITHUB_OWNER = SITE_CONFIG.githubOwner;
export const GITHUB_REPO = SITE_CONFIG.githubRepo;
export const GITHUB_REPO_SLUG = SITE_CONFIG.githubRepoSlug;
export const GITHUB_REPO_URL = SITE_CONFIG.githubRepoUrl;
export const DESKTOP_RELEASE_TAG = SITE_CONFIG.desktopReleaseTag;
export const CLOUDFLARE_PAGES_PROJECT = SITE_CONFIG.cloudflarePagesProject;
export const CLOUDFLARE_ANALYTICS_TOKEN = SITE_CONFIG.cloudflareAnalyticsToken;
export const INDEXNOW_HOST = SITE_CONFIG.siteHost;
export const INDEXNOW_KEY = SITE_CONFIG.indexNowKey;
export const SITEMAP_URL = `${SITE_CONFIG.siteUrl}/sitemap-index.xml`;
