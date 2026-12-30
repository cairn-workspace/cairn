import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import test from 'node:test';

const SITE_ROOT = resolve(import.meta.dirname, '../..');
const REPO_ROOT = resolve(SITE_ROOT, '..');
const SOURCE_EXTENSIONS = /\.(?:astro|css|html|js|jsx|mjs|ts|tsx)$/;

function walkSiteSources(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === '.astro') continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      walkSiteSources(full, out);
    } else if (SOURCE_EXTENSIONS.test(entry.name) && !entry.name.endsWith('.test.mjs')) {
      out.push(full);
    }
  }
  return out;
}

test('site/src has zero references to apps/web or @cairn/web', () => {
  const offenders = [];
  for (const file of walkSiteSources(join(SITE_ROOT, 'src'))) {
    const text = readFileSync(file, 'utf8');
    if (/(?:apps\/web|@cairn\/web)/.test(text)) {
      offenders.push(relative(REPO_ROOT, file));
    }
  }
  assert.deepEqual(offenders, []);
});

test('Mark.astro and Home.astro consume shared packages/shared sources', () => {
  const markAstro = readFileSync(join(SITE_ROOT, 'src/components/Mark.astro'), 'utf8');
  assert.match(markAstro, /packages\/shared\/src\/ui-tokens\/brand-mark/);

  const homeAstro = readFileSync(join(SITE_ROOT, 'src/components/Home.astro'), 'utf8');
  assert.match(homeAstro, /packages\/shared\/src\/ui-tokens\/tokens\.css\?raw/);
});

const homeTemplate = () =>
  readFileSync(join(SITE_ROOT, 'src/components/home-template.html'), 'utf8');

test('pages offer only the desktop packages the release ships', async () => {
  const { FALLBACK_PACKAGES } = await import('../lib/desktop-releases.mjs');
  const shipped = new Set(FALLBACK_PACKAGES.map((pkg) => pkg.system));
  assert.deepEqual([...shipped], ['mac-arm64', 'mac-x64', 'win-x64']);
  const disallowed = [
    /mac-arm64\.dmg/,
    /mac-x64\.dmg/,
    ...(shipped.has('mac-x64') ? [] : [/darwin-x64\.dmg/]),
    ...(shipped.has('linux-x64')
      ? []
      : [/desktop apps? for macOS, Windows(?: x64)? and Linux/, /macOS、Windows(?: x64)? ?[和、] ?Linux(?: x64)?(?: 都有桌面应用|）)/]),
  ];
  const offenders = [];
  const visit = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const file = join(dir, entry.name);
      if (entry.isDirectory()) visit(file);
      else {
        const text = readFileSync(file, 'utf8');
        if (disallowed.some((pattern) => pattern.test(text))) offenders.push(relative(SITE_ROOT, file));
      }
    }
  };
  visit(join(SITE_ROOT, 'src/content/docs'));
  assert.deepEqual(offenders, []);

  const introEn = readFileSync(join(SITE_ROOT, 'src/content/docs/docs/intro.mdx'), 'utf8');
  const introZh = readFileSync(join(SITE_ROOT, 'src/content/docs/zh-cn/docs/intro.mdx'), 'utf8');
  assert.match(introEn, /Apple silicon and Intel/);
  assert.match(introZh, /Apple 芯片和 Intel/);

  assert.match(homeTemplate(), /About This Mac/);
});

test('the product window shows a still picture first and only then loads the app', async () => {
  const { renderProduct } = await import('../lib/product.mjs');
  for (const zh of [false, true]) {
    const lang = zh ? 'zh' : 'en';
    const page = renderProduct(zh);
    assert.match(page, new RegExp(`<iframe data-src="/scene/\\?lang=${lang}"`));
    assert.doesNotMatch(page, /<iframe[^>]* src=/);
    assert.match(page, /<button type="button" class="motion">/);
    for (const [, src] of page.matchAll(/(?:src|srcset)="(\/img\/[^"]+)"/g))
      assert.ok(existsSync(join(SITE_ROOT, 'public', src)), src);
  }
});

test('the product window loads once, and stops while it is paused', async () => {
  const { productWindow } = await import('./window.js');
  const said = [];
  const motions = [];
  const inner = {
    querySelector: () => ({ hidden: true }),
    querySelectorAll: () => [],
    getAnimations: () => [{ playState: 'paused', play: () => motions.push('play'), pause: () => motions.push('pause') }],
  };
  const frame = {
    src: '',
    dataset: { src: '/scene/?lang=en' },
    contentDocument: inner,
    contentWindow: { postMessage: ({ scene }) => said.push(scene) },
  };
  const classes = new Set();
  const root = { querySelector: () => frame, classList: classes };
  globalThis.location ??= { origin: 'http://localhost' };
  const quiet = productWindow(root, { saveData: true });
  quiet.play(true);
  assert.equal(frame.src, '');
  const shown = productWindow(root);
  shown.play(false);
  assert.equal(frame.src, '');
  shown.play(true);
  assert.equal(frame.src, '/scene/?lang=en');
  assert.ok(classes.has('live'));
  shown.play(false);
  shown.play(false);
  assert.deepEqual(said, ['play', 'pause']);
  assert.deepEqual(motions, ['play', 'pause']);
});

test('the site build makes the window from the app before it builds the pages', () => {
  const deploy = readFileSync(join(REPO_ROOT, '.github/workflows/site-deploy.yml'), 'utf8');
  assert.match(deploy, /install-nsh\.mjs/);
  assert.ok(deploy.indexOf('build-product-scene.mjs') < deploy.indexOf('@cairn/site build'));
  assert.ok(deploy.includes("- 'apps/nsh/**'"));
});

test('homepage footer includes architecture links without duplicating sidebar groups', async () => {
  const { manual } = await import('../lib/manual.mjs');
  for (const lang of ['en', 'zh']) {
    const data = manual(lang);
    const footerHrefs = data.homeGroups.flatMap((g) => g.entries.map((e) => e.href));
    const sidebarHrefs = data.groups.flatMap((g) => g.entries.map((e) => e.href));
    const prefix = lang === 'zh' ? '/zh-cn/' : '/';
    assert.ok(footerHrefs.includes(`${prefix}docs/architecture/`));
    assert.ok(!sidebarHrefs.includes(`${prefix}docs/architecture/`));
  }
});

test('docs sidebar collapses non-active groups except the first group', () => {
  const middleware = readFileSync(join(SITE_ROOT, 'src/lib/manual-sidebar.mjs'), 'utf8');
  assert.match(middleware, /collapsed:\s*groupIndex\s*!==\s*0\s*&&\s*!mappedEntries\.some/);
});

test('EditLink override points English architecture pages to docs/ source files', () => {
  const editLink = readFileSync(join(SITE_ROOT, 'src/components/EditLink.astro'), 'utf8');
  const pattern = /\/edit\/main\/site\/src\/content\/docs\/docs\/(architecture)\/([^/]+)\.md$/;
  assert.ok(editLink.includes(pattern.source));
  assert.ok(editLink.includes("'/edit/main/docs/$1/$2.md'"));
  const repo = 'https://github.com/cairn-workspace/cairn/edit/main';
  assert.equal(
    `${repo}/site/src/content/docs/docs/architecture/01-system-overview.md`.replace(
      pattern,
      '/edit/main/docs/$1/$2.md',
    ),
    `${repo}/docs/architecture/01-system-overview.md`,
  );
  assert.equal(
    `${repo}/site/src/content/docs/zh-cn/docs/architecture/01-system-overview.md`.replace(
      pattern,
      '/edit/main/docs/$1/$2.md',
    ),
    `${repo}/site/src/content/docs/zh-cn/docs/architecture/01-system-overview.md`,
  );
  assert.equal(
    `${repo}/site/src/content/docs/docs/architecture/index.mdx`.replace(
      pattern,
      '/edit/main/docs/$1/$2.md',
    ),
    `${repo}/site/src/content/docs/docs/architecture/index.mdx`,
  );
});

test('the browser sees the navigation opt-in inline before the header stylesheet loads', async () => {
  const { inkCss } = await import('../lib/ink.mjs');
  assert.match(inkCss, /prefers-reduced-motion:no-preference.*@view-transition\{navigation:auto/);
});

test('every website control references a glyph from the native UI registry', async () => {
  const { GLYPHS } = await import('../../../apps/nsh/src/ui/glyph-registry.ts');
  const { controlSymbols, searchMasks } = await import('../lib/site-icons.mjs');
  const shared = controlSymbols(false);
  const all = controlSymbols(true);
  assert.equal([...all.matchAll(/<symbol [^>]*fill="none"/g)].length, 12);
  const masks = decodeURIComponent(searchMasks());
  assert.ok(masks.includes('fill="none"'));
  for (const name of ['search', 'clear', 'file-text']) assert.ok(masks.includes(GLYPHS[name]), name);
  for (const name of ['search', 'download', 'globe', 'chevron-down', 'moon', 'sun']) {
    assert.ok(shared.includes(GLYPHS[name]), name);
  }
  for (const name of ['pause', 'play', 'laptop', 'monitor', 'maximize', 'minimize']) {
    assert.ok(all.includes(GLYPHS[name]), name);
    assert.ok(!shared.includes('id="ui-' + name + '"'), name);
  }
});

test('Both channels offer Windows and Apple silicon with Intel Mac on Stable', async () => {
  const { FALLBACK_PACKAGES, renderPackagesHtml } = await import('../lib/desktop-releases.mjs');
  const { buildPackagesMarkup, createDownloadController } = await import('./downloads.js');
  const packages = FALLBACK_PACKAGES.map((pkg) => ({ ...pkg, available: true }));
  for (const channel of ['stable', 'canary']) {
    const release = { packages, available: true };
    const assets = ['darwin-arm64.dmg', 'darwin-x64.dmg', 'windows-x86_64-setup.exe'].map(suffix => ({
      name: 'Cairn-0.1.1-' + suffix,
      browser_download_url: 'https://example.com/' + suffix,
    }));
    const control = createDownloadController({ fetchImpl: async () => ({ ok: true, json: async () => ({ assets }) }) });
    await control.selectChannel(channel);
    const offered = channel === 'stable' ? ['mac-arm64', 'win-x64', 'mac-x64'] : ['mac-arm64', 'win-x64'];
    for (const { system } of packages) {
      assert.equal(!!control.getPackage(channel, system), offered.includes(system));
    }
    const markup = buildPackagesMarkup({ release, channel, L: (en) => en });
    assert.deepEqual([...markup.matchAll(/data-system="([^"]+)"/g)].map((m) => m[1]), offered);
    if (channel === 'stable') {
      assert.equal(renderPackagesHtml(packages), '<div id="packages">' + markup + '</div>');
      assert.match(markup, /class="intel-link[^"]*" data-system="mac-x64"/);
    } else assert.ok(markup.includes('data-switch-channel="stable"'));
  }
  assert.ok(homeTemplate().includes('device-win-x64'));
  for (const route of ['docs/remote-access/#set-up-a-phone', 'guides/run-cairn-headless-linux-server-docker/'])
    assert.ok(homeTemplate().includes('href="/' + route + '"'));
});

test('the Mac install guide directs both languages to the channel selector', () => {
  for (const lang of ['', 'zh-cn/']) {
    const source = readFileSync(join(SITE_ROOT, 'src/content/docs', lang, 'docs/install.mdx'), 'utf8');
    assert.ok(source.includes('/' + lang + '#download'));
    assert.match(source, /Canary/);
    assert.match(source, /### Windows[\s\S]*Canary[\s\S]*Stable[\s\S]*\.exe/);
  }
});

test('both installation guides have a direct Windows destination and the bug template', () => {
  for (const lang of ['', 'zh-cn/']) {
    const guide = readFileSync(join(SITE_ROOT, 'src/content/docs', lang, 'docs/install.mdx'), 'utf8');
    assert.match(guide, /^### Windows$/m);
    assert.match(guide, /issues\/new\?template=bug_report.md/);
  }
});

test('the demo host follows the parent theme and leaves unthemed capture pages alone', async () => {
  const { applyTheme } = await import('../../../scripts/site/scene-host.mjs');
  const calls = [];
  const player = { options: {}, setDark: (value) => calls.push(value) };
  applyTheme(player, undefined);
  assert.deepEqual(calls, []);
  for (const [theme, dark] of [['dark', true], ['light', false], ['dark', true]]) {
    applyTheme(player, theme);
    assert.equal(player.options.dark, dark);
    assert.equal(calls.at(-1), dark);
  }
});

test('the product demo can expand independently of the noninteractive app frame', async () => {
  const { renderProduct } = await import('../lib/product.mjs');
  const { controlSymbols } = await import('../lib/site-icons.mjs');
  for (const zh of [true, false]) {
    const caption = renderProduct(zh).split('</iframe>')[1];
    assert.match(caption, /id="enlarge"/);
    assert.ok(caption.includes(zh ? '放大演示' : 'Expand demo'));
    for (const name of ['maximize', 'minimize']) {
      assert.ok(controlSymbols(true).includes('id="ui-' + name + '"'));
      assert.ok(caption.includes('#ui-' + name));
    }
  }
});
