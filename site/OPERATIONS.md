# Website search and analytics setup

## Deployment

The public site is `https://cairne.org` (single source of truth: `packages/shared/src/data/site-config.json`). Astro and Starlight build `site/dist`; `.github/workflows/site-deploy.yml` deploys that output to Cloudflare Pages project `cairn-site` after changes under `site/`, `apps/nsh/`, `scripts/site/` or `packages/shared/src/data/site-config.json` land on `main` (unless repository variable `CLOUDFLARE_PAGES_DEPLOY` is `off`).

The homepage window is the app's own `ProductScene` (`apps/nsh/SceneApp.tsx`), built with `node scripts/site/build-product-scene.mjs site/public/scene` before the site build. `site/public/img/window-*.webp` (homepage) and `docs/assets/readme/hero-*.webp` (README) are pictures of its first moment, shown until it runs, with reduced motion and with data saving: run `node scripts/site/capture-scene-screenshots.mjs` to regenerate both sets together whenever that moment changes.

## Changelog

`/changelog/` and `/zh-cn/changelog/` are `src/content/docs/changelog.mdx` and `src/content/docs/zh-cn/changelog.mdx`. When a build ships something a user notices, add it to both files under the date it shipped, newest first: say what the user can do now, not what the code does, and leave out internal work. `src/lib/changelog.test.mjs` fails when the two languages differ in dates or number of points.

## Google Search Console

DNS verification needs no site code or deployment, and covers both languages and every protocol under this hostname. The `cairne.org` DNS zone is in the connected Cloudflare account.

1. Open [Search Console](https://search.google.com/search-console/), sign in with the Google account that should own the property, and choose **Add property**.
2. Choose **Domain**, enter `cairne.org` without a scheme or path, and copy the complete TXT value Google generates, beginning `google-site-verification=`. This is an account-specific value; no placeholder in this repository will verify ownership.
3. Add a TXT record named `@` in the Cloudflare `cairne.org` zone while preserving existing Google Workspace MX/SPF/DKIM records.
4. Once DNS propagates, return to Google and choose **Verify**. Keep the record after success.
5. After verification, submit `https://cairne.org/sitemap-index.xml` under **Sitemaps** and inspect the homepage and an installation page. Submission does not guarantee indexing.

Official instructions: [Google ownership verification](https://support.google.com/webmasters/answer/9008080).

## Bing Webmaster Tools

1. Open [Bing Webmaster Tools](https://www.bing.com/webmasters/), sign in, and choose **Import** from Google Search Console.
2. Read the requested Google permissions, authorize only if acceptable, select the verified Cairn property, and import it. Bing's import can request ongoing Search Console access.
3. Check **Sitemaps** for `https://cairne.org/sitemap-index.xml`; add it if missing. Use **URL inspection** to test a real page.

Official instructions: [Bing site addition and verification](https://www4.bing.com/webmasters/help/add-and-verify-site-12184f8b).

## Cloudflare Web Analytics

The site uses free, cookieless [Cloudflare Web Analytics](https://developers.cloudflare.com/web-analytics/) configured for `cairne.org` with automatic injection disabled. The official deferred beacon comes from one shared component (`src/components/CloudflareBeacon.astro`) rendered by every custom page, plus Starlight's `head` configuration (`astro.config.mjs`), both reading `cloudflareAnalyticsToken` from `packages/shared/src/data/site-config.json`.

Keep automatic injection disabled to avoid loading the beacon twice. If a Content Security Policy is added, allow `https://static.cloudflareinsights.com` in `script-src` and `https://cloudflareinsights.com` in `connect-src`.

## Migrating domain, repo, or analytics later

Update `packages/shared/src/data/site-config.json`, update `site/public/robots.txt`, `site/public/llms.txt`, and `site/public/<indexNowKey>.txt`, then run `node --test scripts/gates/site-config-gate.test.mjs`. The contract test catches every drift across site outputs, READMEs, and the deploy workflow.
