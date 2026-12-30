import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const read = (path) => readFileSync(new URL('../' + path, import.meta.url), 'utf8');

for (const [prefix, lang] of [
	['', 'en'],
	['zh-cn/', 'zh'],
]) {
	test('the brand and product have separate URLs in ' + lang, () => {
		assert.ok(read('pages/' + prefix + 'index.astro').includes('<Home lang="' + lang + '"'));
		assert.ok(read('pages/' + prefix + 'product.astro').includes('<Home lang="' + lang + '" product'));
	});
}

test('both pages use the project glyph and a static sea behind the canvas', () => {
	const home = read('components/Home.astro');
	assert.ok(home.includes('<Mark size={34}'));
	assert.ok(home.includes('id="ocean"'));
	for (const theme of ['day', 'night']) {
		assert.ok(read('styles/home.css').includes(theme + '.webp'));
	}
});

test('legacy links work on first load and on fragment changes in an open page', async () => {
	const { runInNewContext } = await import('node:vm');
	const { legacySections } = await import('./routes.js');
	const source = read('components/Home.astro')
		.split('define:vars={{ lang, route, legacySections }}>')[1]
		.split('</script>')[0];
	const product = read('components/Product.astro');
	for (const [hash, target] of Object.entries(legacySections)) {
		assert.ok(product.includes('id="' + target.slice(1) + '"'), hash);
		for (const lang of ['en', 'zh']) {
			const prefix = lang === 'zh' ? '/zh-cn/' : '/';
			const calls = [];
			const listeners = {};
			const location = { pathname: prefix, hash, search: '?theme=light', replace: (url) => calls.push(url) };
			const context = {
				location,
				lang,
				route: '',
				legacySections,
				URLSearchParams,
				navigator: { language: lang },
				document: { documentElement: { dataset: {}, classList: { toggle() {} } } },
				addEventListener: (event, fn) => {
					listeners[event] = fn;
				},
			};
			runInNewContext(source, context);
			assert.deepEqual(calls, [prefix + 'product/?theme=light' + target]);
			calls.length = 0;
			location.hash = '';
			runInNewContext(source, context);
			assert.deepEqual(calls, []);
			location.hash = hash;
			listeners.hashchange();
			assert.deepEqual(calls, [prefix + 'product/?theme=light' + target]);
			location.pathname = prefix + 'product/';
			location.hash = target;
			calls.length = 0;
			runInNewContext(source, { ...context, route: 'product/' });
			assert.deepEqual(calls, []);
		}
	}
});

test('paused pages display the theme poster even when WebGL has a stale frame', () => {
  const css = read('styles/home.css');
  for (const selector of ['canvas', '#scene']) {
    const rules = css.split('}').filter((rule) => rule.includes('.live') && rule.includes(selector));
    assert.equal(rules.length, 1);
    assert.ok(rules[0].includes('.live:not(.still) ' + selector), selector);
  }
  assert.match(css, /canvas\s*\{\s*opacity: 0/);
  assert.match(css, /\.day #scene\s*\{\s*background:\s*var\(--poster\)/);
});
