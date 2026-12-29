import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import test from 'node:test';
import { AGENTS, COMMUNITY_AGENTS, renderAgents, renderCommunity } from '../lib/agents.mjs';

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

test('changing the system motion preference restarts the visible homepage animations', () => {
  const script = readFileSync(join(SITE_ROOT, 'src/home/home.js'), 'utf8');
  const sync = script.match(/function syncMotion\(\) \{([\s\S]*?)\n\}/);
  assert.ok(sync);
  assert.match(sync[1], /\bschedule\(\)/);
  assert.match(script, /reduced\.addEventListener\('change', syncMotion\)/);
});

test('the website pairs one handwritten agents mark with a bilingual signed invitation', () => {
  const template = readFileSync(join(SITE_ROOT, 'src/components/home-template.html'), 'utf8');
  const hero = template.split('<h1>')[1].split('</h1>')[0];
  const invitation = template.split('class="invitation"')[1].split('</h2>')[0];
  for (const [block, word] of [[hero, 'agents'], [invitation, 'Cairn']]) {
    assert.match(block, /lang="zh-CN"/);
    assert.match(block, /lang="en"/);
    assert.equal(block.split(`class="set-type">${word}</span>`).length, 2);
    assert.equal(block.split('class="letters ').length, 2);
  }
});

const homeTemplate = () =>
  readFileSync(join(SITE_ROOT, 'src/components/home-template.html'), 'utf8');

test('the features come before the agent list and each links to its guide', () => {
  const template = homeTemplate();
  assert.ok(template.indexOf('class="stories wrap"') < template.indexOf('id="agents"'));
  for (const id of ['parallel', 'routine', 'machines']) {
    const story = template.split(`<section class="story" id="${id}">`)[1].split('</section>')[0];
    const targets = story.match(/class="learn" href="([^"]+)" data-cn="([^"]+)"/);
    assert.ok(targets, id);
    for (const href of targets.slice(1)) {
      assert.ok(existsSync(join(SITE_ROOT, `src/content/docs${href.slice(0, -1)}.mdx`)), href);
    }
  }
});

test('every listed agent has its icon and no unused icon ships', async () => {
  const { HARNESS_BRAND_URIS } = await import('../../../apps/nsh/src/ui/harness-icons.ts');
  const catalog = renderAgents();
  const seats = catalog.split('<li ').slice(1);
  assert.equal(seats.length, AGENTS.length);
  assert.doesNotMatch(homeTemplate(), /<symbol id="a-/);
  AGENTS.forEach(({ id, name }, i) => {
    assert.ok(seats[i].includes(name), name);
    for (const theme of ['light', 'dark']) {
      assert.ok(seats[i].includes(HARNESS_BRAND_URIS[id][theme]), id + ' ' + theme);
    }
    const variants = new Set(Object.values(HARNESS_BRAND_URIS[id]));
    assert.equal(seats[i].split('<image ').length - 1, variants.size);
  });
  for (const { name } of COMMUNITY_AGENTS) {
    assert.ok(renderCommunity(true).includes(name), name);
    assert.ok(renderCommunity(false).includes(name), name);
  }
});

test('the number of working agents rises and falls while the message box stays readable', async () => {
  const { dispatch, KEPT, CROWD } = await import('./dispatch.js');
  const queue = dispatch(12, AGENTS.length);
  let changes = 0;
  let last = '';
  const seen = new Set();
  for (let ms = 0; ms < 60000; ms += 50) {
    queue.step(50);
    const working = queue.jobs().filter(({ phase }) => phase === 'sent' || phase === 'busy');
    assert.equal(working.length, queue.working());
    assert.ok(working.length <= Math.max(...CROWD));
    assert.equal(new Set(queue.jobs().map(({ desk }) => desk)).size, queue.jobs().length);
    assert.ok(queue.news().length <= KEPT);
    if (ms > 5000) seen.add(working.length);
    const ids = queue.news().map(({ id }) => id).join();
    if (ids !== last) changes++;
    last = ids;
  }
  assert.ok(Math.min(...seen) >= 3 && Math.min(...seen) <= 6, `lowest ${Math.min(...seen)}`);
  assert.ok(Math.max(...seen) >= 12, `highest ${Math.max(...seen)}`);
  assert.ok(seen.size >= 8, `${seen.size} different numbers`);
  assert.ok(changes <= 24, `${changes} message changes in a minute`);
});

test('a clicked agent takes one task at once and its message shows immediately', async () => {
  const { dispatch } = await import('./dispatch.js');
  const queue = dispatch(6, AGENTS.length);
  assert.ok(queue.send(3));
  assert.equal(queue.send(3), false);
  assert.equal(queue.news().at(-1).desk, 3);
  assert.equal(queue.jobs()[0].phase, 'sent');
  queue.step(1350);
  assert.equal(queue.jobs()[0].phase, 'busy');
});

test('a finished agent can take the next task right away', async () => {
  const { dispatch } = await import('./dispatch.js');
  const queue = dispatch(6, AGENTS.length);
  queue.send(3);
  queue.step(1350);
  queue.step(4300);
  assert.equal(queue.jobs().find(({ desk }) => desk === 3).phase, 'done');
  assert.ok(queue.send(3));
  assert.equal(queue.jobs().filter(({ desk }) => desk === 3).length, 1);
});

test('with motion off a clicked agent takes the task without a flight', async () => {
  const { dispatch } = await import('./dispatch.js');
  const queue = dispatch(6, AGENTS.length);
  queue.send(2, true);
  assert.deepEqual(
    queue.jobs().map(({ desk, phase }) => [desk, phase]),
    [[2, 'busy']],
  );
});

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

  const homeJs = readFileSync(join(SITE_ROOT, 'src/home/home.js'), 'utf8');
  assert.match(homeTemplate(), /About This Mac/);
  assert.match(homeJs, /if \(!chosen\) \{\s*e\.preventDefault\(\);\s*versions\(\);/);
});

test('every drawing is made of traceable strokes in the shared inks', async () => {
  const { scenes, computer, tick } = await import('../lib/pen.mjs');
  const drawings = [...Object.values(scenes()), computer(1), tick(1)];
  for (const drawing of drawings) {
    assert.doesNotMatch(drawing, /#[\da-f]{3,8}\b(?!")|NaN|undefined|<img|<text/i);
    for (const [stroke] of drawing.matchAll(/<path [^>]*>/g)) {
      assert.match(stroke, /class="(?:ink|ink body|pen|wash|gap)"/);
      assert.match(stroke, /pathLength="1"/);
    }
  }
  assert.equal(computer(4), computer(4));
  assert.notEqual(computer(4), computer(5));
});

test('a task draws a line to its agent and finishes with a tick', async () => {
  const { errand } = await import('./errand.js');
  const { line, head } = errand({ x: 600, y: 300 }, { x: 120, y: 420 }, 4);
  assert.match(line, /^M600\.0 300\.0C.* 120\.0 420\.0$/);
  assert.match(head, /L120\.0 420\.0L/);
  const styles = readFileSync(join(SITE_ROOT, 'src/styles/home.css'), 'utf8');
  assert.match(styles, /\.boss \.wash\{opacity:1;stroke-dashoffset:0\}/);
  assert.match(styles, /\.done \.tick path\{stroke-dashoffset:0\}/);
  assert.match(styles, /\.errands path\{stroke-dasharray:1 1\.1/);
});

test('the guides and project links close the page as one footer without unwritten entries', () => {
  const footer = homeTemplate().split('<footer id="guides">')[1].split('</footer>')[0];
  assert.ok(footer.includes('<div class="manual-directory"></div>'));
  assert.match(footer, /LICENSE[\s\S]*class="motion"/);
  const page = readFileSync(join(SITE_ROOT, 'src/components/Home.astro'), 'utf8');
  assert.doesNotMatch(page, /编写中|Coming soon/);
});

test('links stay in the text colour so pink only draws', () => {
  const styles = readFileSync(join(SITE_ROOT, 'src/styles/home.css'), 'utf8');
  const pink = [...styles.matchAll(/([^{}\n]+)\{[^{}]*[{;]?(?<![-\w])color:var\(--pen\)/g)].map(([, name]) => name.trim());
  assert.deepEqual(pink, ['.mark,.letters', '.boss .monitor>svg:not(.case)']);
});

test('the hero is one line of type over the handwritten agents, with a single set of rules', () => {
  const hero = homeTemplate().split('<h1>')[1].split('</h1>')[0];
  assert.doesNotMatch(hero, /class="(?:initial|rail)"/);
  const styles = readFileSync(join(SITE_ROOT, 'src/styles/home.css'), 'utf8');
  assert.doesNotMatch(styles, /data-art|data-type|\.stanza:first-child/);
  assert.equal(styles.match(/\.hero h1\{/g).length, 2);
});

test('the homepage window shows a still picture first and only then loads the app', async () => {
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

test('the homepage window loads once, and stops while it is paused', async () => {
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

test('download split button avoids mouse-click focus ring and dialog header lays out horizontally', () => {
  const styles = readFileSync(join(SITE_ROOT, 'src/styles/home.css'), 'utf8');
  assert.doesNotMatch(styles, /\.downloadPair:focus-within\{outline:2px solid var\(--ring\)/);
  assert.match(styles, /\.downloadPair:has\(a:focus-visible,button:focus-visible\)/);
  assert.match(styles, /\.dtop\{display:flex;align-items:center;justify-content:space-between/);
  const template = homeTemplate();
  assert.ok(template.includes('class="linux" href="/guides/'));
  assert.ok(template.includes('id="gatekeeper-tip"'));
  assert.ok(template.includes('id="arrival-device"'));
  const arrival = template.split('id="arrival-plane"')[1].split('</svg>')[0];
  assert.match(arrival, /<path /);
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

test('the marker keeps the shape it has in the app', async () => {
  const site = await import('./marker.js');
  const app = await import('../../../apps/nsh/src/lib/marker-stroke.ts');
  assert.equal(site.BLEED, app.STROKE_BLEED);
  for (const [width, height, seed] of [[108, 21, 1], [240, 28, 2], [40, 22, 3]])
    assert.deepEqual(site.strokeShape(width, height, seed), app.strokeShape(width, height, seed));
});

test('a marked phrase gets one stroke per line, centred on the text', async () => {
  const { strokeBoxes, strokePath } = await import('./marker.js');
  const lines = [
    { left: 130, top: 205, width: 90, height: 18 },
    { left: 30, top: 231, width: 60, height: 18 },
    { left: 90, top: 231, width: 0, height: 18 },
  ];
  const boxes = strokeBoxes(lines, { left: 30, top: 200 }, 15);
  assert.deepEqual(
    boxes.map(({ x, y, width }) => [x, y, width]),
    [[100, 3.5, 90], [0, 29.5, 60]],
  );
  assert.match(strokePath(90, 21, 1), /^M[\d. ]+(C[\d. -]+)+(L[\d. -]+)+(C[\d. -]+)+(L[\d. -]+)+Z$/);
});

test('only two phrases are marked, the same two in each language', () => {
  const marked = (lang) =>
    [...homeTemplate().matchAll(/<span lang="([^"]+)">((?:(?!<\/span>)[\s\S])*)<\/span>/g)]
      .filter(([, l]) => l === lang)
      .flatMap(([, , text]) => [...text.matchAll(/<mark>([^<]+)<\/mark>/g)].map(([, words]) => words));
  assert.deepEqual(marked('zh-CN'), ['告诉 Cairn', '需要你决定时才会问你']);
  assert.deepEqual(marked('en'), ['One chat', 'asks only when you need to decide']);
});

test('the Chinese homepage says 助手 for Cairn alone', () => {
  assert.equal(homeTemplate().match(/助手/g).length, 1);
});

test('hero download actions lead to one addressable inline Stable and Canary selector', () => {
  const template = homeTemplate();
  const hero = template.split('<section id="demo"')[0];
  assert.match(hero, /class="primary get"/);
  assert.match(hero, /data-open-channel="canary"/);
  assert.equal((template.match(/id="download"/g) ?? []).length, 1);
  const destination = template.split('<section id="download"')[1].split('</section>')[0];
  for (const id of ['versions','tab-stable','tab-canary','packages','terminal-install'])
    assert.ok(destination.includes(`id="${id}"`));
  assert.equal((template.match(/class="i bird"/g) ?? []).length, 2);
  assert.ok(template.includes('id="channel-tabs"'));
  assert.ok(template.includes('id="tab-stable"'));
  assert.ok(template.includes('id="tab-canary"'));
  assert.ok(template.includes('id="term-cmd-mac"'));
  assert.ok(!template.includes('id="term-cmd-win"'));
  assert.ok(template.includes('id="thanks-channel"'));
});

test('home and every reading route use the same navigation and search', () => {
  const component = (name) =>
    readFileSync(join(SITE_ROOT, 'src/components', name + '.astro'), 'utf8');
  for (const name of ['Home', 'DocsHeader']) {
    assert.match(component(name), /<SiteHeader\b/, name);
    assert.doesNotMatch(component(name), /<nav\b|<Search\b/);
  }
  assert.doesNotMatch(homeTemplate(), /<header\b/);
  assert.equal(component('SiteHeader').match(/<Search\b/g)?.length, 1);
});

test('the signature closes the page after an independent download section', () => {
  const template = homeTemplate();
  assert.ok(template.indexOf('id="download"') < template.indexOf('class="invitation"'));
  assert.doesNotMatch(template.split('id="start"')[1].split('</section>')[0], /id="versions"/);
});

test('scrolling moves the original lettering through the last pixel', () => {
  const ink = readFileSync(join(SITE_ROOT, 'src/home/ink.js'), 'utf8');
  assert.doesNotMatch(ink, /document\.body\.append\(svg\)|word\.style\.visibility = animate && p > 0/);
  assert.match(ink, /word\.style\.transform/);
});

test('navigation owns its underline and preserves the wordmark across pages', () => {
  const css = readFileSync(join(SITE_ROOT, 'src/styles/site-header.css'), 'utf8');
  assert.match(css, /#nav a\s*\{[^}]*text-decoration:\s*none/);
  assert.match(css, /view-transition-name:\s*cairn-word/);
});

test('every desktop download has a device illustration before and after release refresh', async () => {
  const { FALLBACK_PACKAGES, renderPackagesHtml } = await import('../lib/desktop-releases.mjs');
  const { buildPackagesMarkup } = await import('./downloads.js');
  const packages = FALLBACK_PACKAGES.map((pkg) => ({ ...pkg, available: true }));
  const html = renderPackagesHtml(packages);
  const refreshed = buildPackagesMarkup({
    release: { packages }, channel: 'stable', platform: '', detectedArch: '',
  });
  for (const pkg of packages) {
    for (const markup of [html, refreshed, homeTemplate()]) {
      assert.ok(markup.includes('device-' + pkg.system), pkg.system);
    }
  }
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
  assert.equal([...all.matchAll(/<symbol [^>]*fill="none"/g)].length, 14);
  const masks = decodeURIComponent(searchMasks());
  assert.ok(masks.includes('fill="none"'));
  for (const name of ['search', 'clear', 'file-text']) assert.ok(masks.includes(GLYPHS[name]), name);
  for (const name of ['search', 'download', 'globe', 'chevron-down', 'moon', 'sun']) {
    assert.ok(shared.includes(GLYPHS[name]), name);
  }
  for (const name of ['pause', 'play', 'bird', 'terminal', 'close', 'external-link', 'maximize', 'minimize']) {
    assert.ok(all.includes(GLYPHS[name]), name);
    assert.ok(!shared.includes('id="ui-' + name + '"'), name);
  }
});

test('the demo has a jump link and each seat shows its own work', async () => {
  assert.ok(homeTemplate().includes('href="#demo"'));
  assert.equal(renderAgents().split('class="work-line"').length - 1, AGENTS.length);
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

test('both languages explain the Worker and optional Helper without promising a helper per task', () => {
  const pitch = homeTemplate().split('class="pitch"')[1].split('class="boss"')[0];
  for (const lang of ['en', 'zh-CN']) {
    const text = pitch.split('lang="' + lang + '"').at(-1).split('</span>')[0];
    assert.match(text, /Worker.*Helper/);
    assert.match(text, /需要时|需要时才|when needed|if needed/i);
  }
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

test('the demo follows the download actions without a second desk scene', () => {
  const page = homeTemplate();
  const [hero, rest] = page.split('<section id="demo"');
  assert.ok(rest);
  assert.match(hero, /class="cta"/);
  assert.doesNotMatch(page, /desk-scene|see-demo|demo-cue/);
});

test('the closing sentence has one drawing and no competing actions or captions', () => {
  const closing = homeTemplate().split('<section id="start"')[1].split('</section>')[0];
  assert.equal(closing.match(/<svg\b/g)?.length, 1);
  assert.match(closing, /class="letters signature"/);
  assert.doesNotMatch(closing, /<(?:button|input|textarea|a|p)\b|tabindex|role=/);
});

test('desktop downloads reuse the desk objects independently of the selected build', () => {
  const template = homeTemplate();
  for (const [device, object] of [['mac-arm64', 'coffee'], ['win-x64', 'fern']]) {
    const drawing = template.split('id="device-' + device + '"')[1].split('</symbol>')[0];
    assert.ok(drawing.includes('href="#desk-' + object + '"'), device);
  }
});

test('search locks the viewport without giving the sticky header a second scroll container', () => {
  const css = readFileSync(join(SITE_ROOT, 'src/styles/home.css'), 'utf8');
  assert.match(css, /html:has\(dialog\[open\]\) body\{overflow:clip/);
});

test('only the coordinator keeps its monitor and the demo shortcut stays accessible', () => {
  assert.doesNotMatch(renderAgents(), /class="case"/);
  assert.doesNotMatch(homeTemplate(), /class="jump-demo"/);
  assert.match(homeTemplate(), /href="#demo"/);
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

test('a worker can request tests from a separate helper after dispatch', async () => {
  const { dispatch } = await import('./dispatch.js');
  for (const count of [1, 4, AGENTS.length]) {
    const queue = dispatch(12, count);
    let paired = false;
    for (let i = 0; i < 1000; i++) {
      queue.step(50);
      for (const job of queue.jobs()) {
        if (job.worker == null || job.phase === 'done') continue;
        const worker = queue.jobs().find((other) => other.id === job.worker);
        assert.equal(worker?.phase, 'busy');
        assert.notEqual(worker.desk, job.desk);
        assert.equal(worker.worker, undefined);
        assert.equal(job.task, 2);
        paired = true;
      }
    }
    assert.equal(paired, count > 1);
  }
});

test('a centred last row routes lines through first-row gaps at both breakpoints', async () => {
  const { columnGap } = await import('./errand.js');
  for (const columns of [4, 8]) {
    const first = { left: 10, width: 80 };
    const second = { left: 110, width: 80 };
    for (let col = 1; col < columns; col++) {
      const target = col * 100;
      assert.equal(columnGap(first, second, target, columns), target);
    }
    assert.equal(columnGap(first, second, 50, columns), 100);
    assert.equal(columnGap(first, second, columns * 100 - 50, columns), (columns - 1) * 100);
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
