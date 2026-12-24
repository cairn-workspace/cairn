import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createPhoneNav,
  shouldHideInnerSettingsBackLink,
} from '../../apps/nsh/src/mobile/phone-nav.ts';

test('opens machine, project, and automation as second-level pages under their settings section', () => {
  const nav = createPhoneNav({ kind: 'settings_root', title: '设置' });
  nav.push({ kind: 'settings_section', section: 'machines', title: '执行机' });
  nav.push({ kind: 'settings_machine', machineId: 'm-1', title: 'Mac Studio' });

  assert.equal(nav.depth(), 3);
  assert.deepEqual(nav.currentBarState(), {
    title: 'Mac Studio',
    backLabel: '执行机',
    canGoBack: true,
    hideInnerBackLink: true,
  });
  assert.equal(shouldHideInnerSettingsBackLink(nav.current()), true);

  // Left-edge swipe pops only one level: returns to machines section, not settings root
  const firstPop = nav.handleEdgeSwipeBack();
  assert.equal(firstPop.popped?.kind, 'settings_machine');
  assert.equal(nav.current().kind, 'settings_section');
  assert.deepEqual(nav.currentBarState(), {
    title: '执行机',
    backLabel: '设置',
    canGoBack: true,
    hideInnerBackLink: false,
  });

  // Second edge swipe returns to settings root
  const secondPop = nav.handleEdgeSwipeBack();
  assert.equal(secondPop.popped?.kind, 'settings_section');
  assert.equal(nav.current().kind, 'settings_root');
  assert.equal(nav.currentBarState().canGoBack, false);
});

test('supports project and automation detail pages with deduplicated push and title updates', () => {
  const nav = createPhoneNav({ kind: 'settings_root', title: '设置' });
  nav.push({ kind: 'settings_section', section: 'projects', title: '项目' });
  nav.push({ kind: 'settings_project', projectId: 'p-1', title: 'Cairn' });
  nav.push({ kind: 'settings_project', projectId: 'p-1', title: 'Cairn App' });

  assert.equal(nav.depth(), 3);
  assert.equal(nav.currentBarState().title, 'Cairn App');
  assert.equal(nav.currentBarState().backLabel, '项目');
  assert.equal(nav.currentBarState().hideInnerBackLink, true);

  nav.pop();
  nav.replaceTop({ kind: 'settings_section', section: 'automations', title: '自动化' });
  nav.push({ kind: 'settings_automation', automationId: 'a-1', title: 'Nightly QA' });
  assert.deepEqual(nav.currentBarState(), {
    title: 'Nightly QA',
    backLabel: '自动化',
    canGoBack: true,
    hideInnerBackLink: true,
  });
});

test('notifies listener when popping a detail page so store selection clears in lockstep', () => {
  const cleared = [];
  const nav = createPhoneNav({ kind: 'settings_root', title: '设置' }, {
    onPop: (popped) => cleared.push(popped),
  });
  nav.push({ kind: 'settings_section', section: 'machines', title: '执行机' });
  nav.push({ kind: 'settings_machine', machineId: 'm-9', title: 'Mini' });
  nav.handleEdgeSwipeBack();

  assert.equal(cleared.length, 1);
  assert.equal(cleared[0].kind, 'settings_machine');
  assert.equal(cleared[0].machineId, 'm-9');
});
