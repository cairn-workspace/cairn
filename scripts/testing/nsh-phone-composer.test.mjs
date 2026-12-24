import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildPhoneModelMenu,
  resolvePhoneComposerLayout,
} from '../../apps/nsh/src/mobile/phone-composer.ts';

test('Coordinator and task share one slim single-row phone composer without context ring', () => {
  const coord = resolvePhoneComposerLayout({
    scope: 'coordinator',
    hasText: false,
    recording: false,
  });
  const task = resolvePhoneComposerLayout({ scope: 'task', hasText: true, recording: false });

  assert.equal(coord.rowCount, 1);
  assert.equal(task.rowCount, 1);
  assert.equal(coord.showContextRing, false);
  assert.equal(task.showContextRing, false);
  assert.equal(coord.plusWeight, 'light');
  assert.ok(coord.voiceButtonPt >= 44);
  assert.equal(coord.modelPickerStyle, 'icon_menu');
  assert.equal(coord.primaryTrailingAction, 'voice');
  assert.equal(task.primaryTrailingAction, 'send');
});

test('builds two-level native model menu (provider -> model) plus sibling reasoning effort submenu', () => {
  let pickedModel = null;
  let pickedEffort = null;
  const menu = buildPhoneModelMenu({
    providers: [
      {
        id: 'anthropic',
        label: 'Anthropic',
        models: [
          { id: 'claude-sonnet-4', label: 'Claude Sonnet 4' },
          { id: 'claude-opus-4', label: 'Claude Opus 4' },
        ],
      },
      {
        id: 'openai',
        label: 'OpenAI',
        models: [{ id: 'gpt-5', label: 'GPT-5' }],
      },
    ],
    selectedProviderId: 'anthropic',
    selectedModelId: 'claude-opus-4',
    reasoningEfforts: ['low', 'medium', 'high'],
    selectedReasoningEffort: 'high',
    onSelectModel: (p, m) => {
      pickedModel = `${p}/${m}`;
    },
    onSelectReasoningEffort: (e) => {
      pickedEffort = e;
    },
  });

  // 2 provider submenus + 1 separator + 1 reasoning effort submenu
  assert.equal(menu.length, 4);
  assert.equal(menu[0].kind, 'submenu');
  assert.equal(menu[0].label, 'Anthropic');
  assert.equal(menu[0].items[1].checked, true);
  assert.equal(menu[2].kind, 'separator');
  assert.equal(menu[3].kind, 'submenu');
  assert.equal(menu[3].items[2].checked, true);

  menu[1].items[0].onSelect?.();
  menu[3].items[0].onSelect?.();
  assert.equal(pickedModel, 'openai/gpt-5');
  assert.equal(pickedEffort, 'low');
});
