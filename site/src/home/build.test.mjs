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

test('the story and canvas accents adapt together without recoloring the hero', () => {
  const template = readFileSync(join(SITE_ROOT, 'src/components/home-template.html'), 'utf8');
  const styles = readFileSync(join(SITE_ROOT, 'src/styles/home.css'), 'utf8');
  const stories = template.split('class="stories wrap"')[1].split('class="faqs"')[0];
  const sky = readFileSync(join(SITE_ROOT, 'src/home/constellation.js'), 'utf8');
  for (const color of ['--sea', '--sunset', '--sky', '--marigold']) {
    assert.ok(stories.includes(`var(${color})`), color);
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
  for (const id of ['parallel', 'routine', 'remote']) {
    const story = template.split(`<section class="story" id="${id}">`)[1].split('</section>')[0];
    const targets = story.match(/class="learn" href="([^"]+)" data-cn="([^"]+)"/);
    assert.ok(targets, id);
    for (const href of targets.slice(1)) {
      assert.ok(existsSync(join(SITE_ROOT, `src/content/docs${href.slice(0, -1)}.mdx`)), href);
    }
  }
});

test('every listed agent has its icon and no unused icon ships', async () => {
  const { AGENTS, COMMUNITY_AGENTS, renderAgents } = await import('../lib/agents.mjs');
  const symbols = [...homeTemplate().matchAll(/<symbol id="a-([^"]+)"/g)].map(([, id]) => id);
  assert.deepEqual(AGENTS.map(({ icon }) => icon).sort(), symbols.sort());
  for (const { name } of [...AGENTS, ...COMMUNITY_AGENTS]) {
    assert.ok(renderAgents(true).includes(name), name);
    assert.ok(renderAgents(false).includes(name), name);
  }
});

test('the agents example shows parallel dispatch and no automatic quota relay', () => {
  const script = readFileSync(join(SITE_ROOT, 'src/home/home.js'), 'utf8');
  assert.doesNotMatch(script, /limit\.|额度用完|resumes at check|Planned|规划中/);
  assert.match(script, /You decide what to merge/);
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
