import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createDownloadController, renderStatusHtml } from './downloads.js';
import { renderProduct } from '../lib/product.mjs';

const read = (file) => readFileSync(new URL(file, import.meta.url), 'utf8');
test('the homepage uses the native independent assignments for playback and stills', () => {
  for (const file of ['build-product-scene', 'capture-scene-screenshots'])
    assert.doesNotMatch(read('../../../scripts/site/' + file + '.mjs'), /registration-story/);
  assert.doesNotMatch(read('../components/home-template.html'), /分头解决同一个问题|regression test/);
});
test('each agent example opens its own deliverable', async () => {
  const { assignments, renderAssignments } = await import('../lib/assignments.mjs');
  for (const zh of [true, false]) {
    const html = renderAssignments(zh);
    assert.ok(assignments.length >= 3);
    assert.equal(new Set(assignments.map(a => a.id)).size, assignments.length);
    for (const {id} of assignments) {
      assert.ok(html.includes('aria-controls="result-' + id + '"'));
      assert.ok(html.includes('id="result-' + id + '"'));
    }
  }
});
test('playback starts only at the visible play control', () => {
  for (const zh of [true, false]) {
    const html = renderProduct(zh);
    assert.ok(html.indexOf('<figcaption') < html.indexOf('<iframe'));
    assert.ok(html.includes('id="play-demo"'));
  }
  assert.match(read('./home.js'), /demo.play\(playRequested &&/);
});
test('explicit language switch preserves a channel on either desktop', () => {
  for (const platform of ['mac', 'win', '']) {
    for (const channel of ['canary', 'stable']) {
      const ctrl = createDownloadController({platform, initialChannel:channel});
      assert.equal(ctrl.getState().channel, channel);
    }
  }
});
test('failed rolling releases offer a deliberate move to Stable',async () => {
  const control = createDownloadController({platform:'win', fetchImpl:async()=>({ok:false,status:403})});
  const state = await control.selectChannel('canary');
  assert.match(renderStatusHtml({...state, L:en=>en}), /data-switch-channel="stable"/);
});

test('each illustrated example has an initial result and a second view in each language', async () => {
  const { renderPartials } = await import('../lib/product.mjs');
  for (const zh of [false,true]) {
    for (const [key, html] of Object.entries(renderPartials(zh))) {
      assert.ok(html.includes('aria-controls="example-' + key + '"'));
      assert.ok(html.includes('id="example-' + key + '"'));
      assert.equal(html.match(/data-view=/g)?.length, 2);
    }
  }
});

test('an unavailable player keeps the poster and lets the visitor retry', async () => {
  const {productWindow} = await import('./window.js');
  let failed = false;
  const frame = {dataset:{src:'/scene/'},src:'',contentDocument:{querySelector:selector=>selector==='#status button'?{}:null},removeAttribute(){this.src=''}};
  const player = productWindow({querySelector:()=>frame},()=>{failed=true});
  player.play(true);
  assert.ok(failed);
  assert.equal(frame.src,'');
});

test('the subscription examples open the correct setup step for both languages',()=>{
  const template = read('../components/home-template.html');
  for (const hash of ['chatgpt-subscription','claude-and-other-subscriptions','provider-api-key','chatgpt-订阅','claude-和其他订阅','服务商-api-key'])
    assert.ok(template.includes('/docs/models/#'+hash));
});

test('an unreported Mac architecture keeps Intel alongside Apple silicon without auto-selecting it', async () => {
  const { packageFocus } = await import('./downloads.js');
  assert.equal(packageFocus('mac', '', null), 'mac');
  assert.equal(packageFocus('win', '', null), '');
  assert.equal(packageFocus('mac', 'x64', null), '');
  for (const system of ['mac-arm64','mac-x64','win-x64']) {
    const [os,arch] = system.split('-');
    assert.equal(packageFocus(os,arch,{system}),system);
  }
});
