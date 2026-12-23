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
  assert.match(markAstro, /packages\/shared\/src\/brand-mark/);

  const homeAstro = readFileSync(join(SITE_ROOT, 'src/components/Home.astro'), 'utf8');
  assert.match(homeAstro, /packages\/shared\/src\/styles\/tokens\.css\?raw/);
});

test('changing the system motion preference restarts the visible homepage animations', () => {
  const script = readFileSync(join(SITE_ROOT, 'src/home/home.js'), 'utf8');
  const sync = script.match(/function syncMotion\(\) \{([\s\S]*?)\n\}/);
  assert.ok(sync);
  assert.match(sync[1], /\bschedule\(\)/);
  assert.match(script, /reduced\.addEventListener\('change', syncMotion\)/);
});

test('the website pairs one shared agents mark with a bilingual signed canvas invitation', () => {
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

test('the agent wall and canvas accents adapt together without recoloring the hero', () => {
  const styles = readFileSync(join(SITE_ROOT, 'src/styles/home.css'), 'utf8');
  const wall = readFileSync(join(SITE_ROOT, 'src/home/desks.js'), 'utf8');
  const sky = readFileSync(join(SITE_ROOT, 'src/home/constellation.js'), 'utf8');
  for (const color of ['--sea', '--sunset', '--sky', '--marigold']) {
    assert.ok(wall.includes(`'${color}'`), color);
    assert.ok(sky.includes(`'${color}'`), color);
    assert.ok(styles.includes(`${color}:`), color);
  }
});

test('only nearby pixels respond to a mouse, while touch and paused scenes stay still', async (t) => {
  const { constellation } = await import('./constellation.js');
  const section = new EventTarget();
  const canvas = {
    clientWidth: 1088,
    clientHeight: 520,
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 1088, height: 520 }),
    closest: () => section,
    getContext: () => ({
      clearRect: (left, top, width, height) => {
        pixels = pixels.filter(
          ([x, y]) => x < left || x >= left + width || y < top || y >= top + height,
        );
      },
      fillRect: (x, y) => pixels.push([x, y]),
    }),
  };
  let paused = false;
  let pixels = [];
  const globals = {
    document: { documentElement: { classList: { contains: () => paused } } },
    ResizeObserver: class { observe() {} },
    getComputedStyle: () => ({ getPropertyValue: () => '#111' }),
  };
  for (const [key, value] of Object.entries(globals)) {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true });
    t.after(() => {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    });
  }
  function frame(pointerType, leave = false) {
    const draw = constellation(canvas);
    if (pointerType) {
      section.dispatchEvent(Object.assign(new Event('pointermove'), {
        pointerType, clientX: 1010, clientY: 224,
      }));
    }
    if (leave) section.dispatchEvent(new Event('pointerleave'));
    draw(125);
    return pixels;
  }
  const idle = frame();
  const hover = frame('mouse');
  assert.ok(hover.some(([x, y], i) => x !== idle[i]?.[0] || y !== idle[i]?.[1]));
  assert.deepEqual(hover.filter(([x]) => x < 110), idle.filter(([x]) => x < 110));
  assert.deepEqual(frame('mouse', true), idle);
  assert.deepEqual(frame('touch'), idle);
  paused = true;
  assert.deepEqual(frame('mouse'), idle);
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
  const { AGENTS, COMMUNITY_AGENTS, renderAgents, renderCommunity } = await import('../lib/agents.mjs');
  const symbols = [...homeTemplate().matchAll(/<symbol id="a-([^"]+)"/g)].map(([, id]) => id);
  assert.deepEqual(AGENTS.map(({ icon }) => icon).sort(), symbols.sort());
  for (const { name } of AGENTS) assert.ok(renderAgents().includes(name), name);
  for (const { name } of COMMUNITY_AGENTS) {
    assert.ok(renderCommunity(true).includes(name), name);
    assert.ok(renderCommunity(false).includes(name), name);
  }
});

test('the number of working agents rises and falls while the message box stays readable', async () => {
  const { dispatch, KEPT, CROWD } = await import('./dispatch.js');
  const queue = dispatch(12);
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
  const queue = dispatch(6);
  assert.ok(queue.send(3));
  assert.equal(queue.send(3), false);
  assert.equal(queue.news().at(-1).desk, 3);
  assert.equal(queue.jobs()[0].phase, 'sent');
  queue.step(1000);
  assert.equal(queue.jobs()[0].phase, 'busy');
});

test('a finished agent can take the next task right away', async () => {
  const { dispatch } = await import('./dispatch.js');
  const queue = dispatch(6);
  queue.send(3);
  queue.step(1000);
  queue.step(4300);
  assert.equal(queue.jobs().find(({ desk }) => desk === 3).phase, 'done');
  assert.ok(queue.send(3));
  assert.equal(queue.jobs().filter(({ desk }) => desk === 3).length, 1);
});

test('with motion off a clicked agent takes the task without a flight', async () => {
  const { dispatch } = await import('./dispatch.js');
  const queue = dispatch(6);
  queue.send(2, true);
  assert.deepEqual(
    queue.jobs().map(({ desk, phase }) => [desk, phase]),
    [[2, 'busy']],
  );
});

test('pages offer only the desktop packages the release ships', () => {
  const offenders = [];
  const visit = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const file = join(dir, entry.name);
      if (entry.isDirectory()) visit(file);
      else if (
        /mac-arm64\.dmg|x64\.dmg|desktop apps? for macOS, Windows(?: x64)? and Linux|macOS、Windows(?: x64)? ?[和、] ?Linux(?: x64)?(?: 都有桌面应用|）)/.test(
          readFileSync(file, 'utf8'),
        )
      )
        offenders.push(relative(SITE_ROOT, file));
    }
  };
  visit(join(SITE_ROOT, 'src/content/docs'));
  assert.deepEqual(offenders, []);
});

test('the pixel computer, clock and plane act out their job and gather toward the download button', async (t) => {
  const { constellation } = await import('./constellation.js');
  const section = new EventTarget();
  let pixels = [];
  const canvas = {
    clientWidth: 1088,
    clientHeight: 520,
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 1088, height: 520 }),
    closest: () => section,
    getContext: () => ({
      clearRect: (left, top, width, height) => {
        pixels = pixels.filter(
          ([x, y]) => x < left || x >= left + width || y < top || y >= top + height,
        );
      },
      fillRect: (x, y) => pixels.push([x, y]),
    }),
  };
  const globals = {
    document: { documentElement: { classList: { contains: () => false } } },
    ResizeObserver: class {
      observe() {}
    },
    getComputedStyle: () => ({ getPropertyValue: () => '#111' }),
  };
  for (const [key, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, key, { value, configurable: true });
    t.after(() => Reflect.deleteProperty(globalThis, key));
  }
  const spread = (points) =>
    points.reduce((sum, [x, y]) => sum + Math.hypot(x - 109, y - 52), 0) / points.length;
  const run = (hovering) => {
    const draw = constellation(canvas);
    const sizes = [];
    for (let i = 0; i < 110; i++) {
      if (hovering) {
        const move = Object.assign(new Event('pointermove'), {
          pointerType: 'mouse',
          clientX: 544,
          clientY: 300,
        });
        Object.defineProperty(move, 'target', { value: { closest: () => ({}) } });
        section.dispatchEvent(move);
      }
      draw(125);
      sizes.push(pixels.length);
    }
    return { sizes, spread: spread(pixels) };
  };
  const idle = run(false);
  assert.ok(Math.max(...idle.sizes) - Math.min(...idle.sizes) > 25);
  assert.ok(run(true).spread < idle.spread - 2);
});

test('the guides and project links close the page as one footer without unwritten entries', () => {
  const footer = homeTemplate().split('<footer id="guides">')[1].split('</footer>')[0];
  assert.ok(footer.includes('<div class="manual-directory"></div>'));
  assert.match(footer, /LICENSE[\s\S]*class="motion"/);
  const page = readFileSync(join(SITE_ROOT, 'src/components/Home.astro'), 'utf8');
  assert.doesNotMatch(page, /编写中|Coming soon/);
});

test('links stay in the text colour so green only signs the brand and finished work', () => {
  const styles = readFileSync(join(SITE_ROOT, 'src/styles/home.css'), 'utf8');
  const green = [...styles.matchAll(/([^{}\n]+)\{[^{}]*[{;]?\bcolor:var\(--sea\)/g)].map(([, name]) => name.trim());
  assert.deepEqual(green, ['.hero .letters,.signature', '.notes .done em']);
});

test('the hero is one line of type over the handwritten agents, with a single set of rules', () => {
  const hero = homeTemplate().split('<h1>')[1].split('</h1>')[0];
  assert.doesNotMatch(hero, /class="(?:initial|rail)"/);
  const styles = readFileSync(join(SITE_ROOT, 'src/styles/home.css'), 'utf8');
  assert.doesNotMatch(styles, /data-art|data-type|\.stanza:first-child/);
  assert.equal(styles.match(/\.hero h1\{/g).length, 2);
});

test('the simulated window plays one request through two tasks to a report, a question and the merge', async () => {
  const { BEATS, RESTING, scene } = await import('./scene.js');
  const { renderProduct } = await import('../lib/product.mjs');
  const play = scene();
  assert.equal(play.beat(), RESTING);
  play.start();
  const seen = [];
  for (const [name, lasts] of BEATS) {
    seen.push(BEATS[play.beat()][0]);
    assert.equal(seen.at(-1), name);
    play.step(lasts);
  }
  assert.equal(play.beat(), 0);
  for (const zh of [true, false]) {
    const page = renderProduct(zh);
    const steps = [...page.matchAll(/<p class="trace shimmer" data-from="(\d+)" data-to="(\d+)"/g)].map((m) => [+m[1], +m[2]]);
    const cards = +/class="team" data-from="(\d+)"/.exec(page)[1];
    assert.deepEqual(steps, [[1, 1], [2, 2]], 'thinking shows first, then the dispatching line, one at a time');
    assert.equal(cards, 3, 'the task cards come after both');
    const during = (name) => new RegExp(`class="${name}"[^>]*data-from="(\\d+)" data-to="(\\d+)"`).exec(page).slice(1).map((n) => BEATS[n][0]);
    assert.deepEqual(during('made'), ['asked', 'merged']);
    assert.deepEqual(during('opened'), ['reading', 'choosing']);
    assert.deepEqual(during('question'), ['asked', 'choosing']);
    assert.deepEqual(during('receipt'), ['merged', 'merged']);
    assert.match(page, new RegExp(`data-aim="merge"><small>1</small>${zh ? '合并到主干并验收上线' : 'Merge and check it live'}<`));
    assert.doesNotMatch(page, zh ? />交付</ : />Ship</);
    for (const id of ['claude', 'codex']) assert.ok(page.includes(`#a-${id}-acp`));
    assert.doesNotMatch(page, /<img|<button|<iframe|undefined/);
  }
  assert.doesNotMatch(renderProduct(false), /\p{Script=Han}/u);
});

test('a split request shows its tasks in the conversation, each in one row that updates in place', async () => {
  const { showing } = await import('./scene.js');
  const { renderProduct } = await import('../lib/product.mjs');
  for (const zh of [true, false]) {
    const team = renderProduct(zh).split('class="team"')[1].split('class="say"')[0];
    const rows = team.split('class="mate"').slice(1);
    assert.equal(rows.length, 2);
    for (const row of rows) {
      for (const tag of ['<small', '<span class="sign'])
        for (let beat = 3; beat <= 10; beat += 1) {
          const lines = [...row.matchAll(new RegExp(`${tag}[^>]*data-from="(\\d+)" data-to="(\\d+)"`, 'g'))];
          assert.equal(lines.filter(([, from, to]) => showing(+from, +to, beat)).length, 1, `${tag} at beat ${beat}`);
        }
    }
    assert.ok(rows[0].includes(zh ? '待确认 · 有改动' : 'Ready for review · has changes'));
    assert.deepEqual(rows.map((row) => /#a-(\w+)-acp/.exec(row)[1]), ['claude', 'codex']);
  }
});

test('download split button avoids mouse-click focus ring and dialog header lays out horizontally', () => {
  const styles = readFileSync(join(SITE_ROOT, 'src/styles/home.css'), 'utf8');
  assert.doesNotMatch(styles, /\.downloadPair:focus-within\{outline:2px solid var\(--ring\)/);
  assert.match(styles, /\.downloadPair:has\(a:focus-visible,button:focus-visible\)/);
  assert.match(styles, /\.dtop\{display:flex;align-items:center;justify-content:space-between/);
  const template = homeTemplate();
  assert.ok(template.includes('class="package-alt" data-install="source"'));
  assert.ok(template.includes('id="gatekeeper-tip"'));
  assert.ok(!template.includes('class="arrival"'));
});

test('homepage footer includes architecture and ADR links without duplicating sidebar groups', async () => {
  const { manual } = await import('../lib/manual.mjs');
  for (const lang of ['en', 'zh']) {
    const data = manual(lang);
    const footerHrefs = data.homeGroups.flatMap((g) => g.entries.map((e) => e.href));
    const sidebarHrefs = data.groups.flatMap((g) => g.entries.map((e) => e.href));
    const prefix = lang === 'zh' ? '/zh-cn/' : '/';
    assert.ok(footerHrefs.includes(`${prefix}docs/architecture/`));
    assert.ok(footerHrefs.includes(`${prefix}docs/adr/`));
    assert.ok(!sidebarHrefs.includes(`${prefix}docs/architecture/`));
    assert.ok(!sidebarHrefs.includes(`${prefix}docs/adr/`));
  }
});

test('docs sidebar collapses non-active groups except the first group', () => {
  const middleware = readFileSync(join(SITE_ROOT, 'src/lib/manual-sidebar.mjs'), 'utf8');
  assert.match(middleware, /collapsed:\s*groupIndex\s*!==\s*0\s*&&\s*!mappedEntries\.some/);
});

test('EditLink override points English architecture and ADR pages to docs/ source files', () => {
  const editLink = readFileSync(join(SITE_ROOT, 'src/components/EditLink.astro'), 'utf8');
  const pattern = /\/edit\/main\/site\/src\/content\/docs\/docs\/(architecture|adr)\/([^/]+)\.md$/;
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
    `${repo}/site/src/content/docs/docs/adr/0001-git-worktree-and-cow-over-layerfs.md`.replace(
      pattern,
      '/edit/main/docs/$1/$2.md',
    ),
    `${repo}/docs/adr/0001-git-worktree-and-cow-over-layerfs.md`,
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
