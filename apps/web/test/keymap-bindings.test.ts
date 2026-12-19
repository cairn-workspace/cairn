import { describe, expect, test } from 'vitest';
import { KEYMAP, type KeyBinding, type KeyCommandId } from '../src/keymap/bindings.js';

describe('KEYMAP page-level Escape bindings', () => {
  test('tasks.clearPicks yields to editable fields, open layers, and fullscreen like other page Escape commands', () => {
    const pageEscapeIds: readonly KeyCommandId[] = [
      'artifact.close',
      'artifact.closeHistory',
      'desktop.shrink',
      'task.back',
      'tasks.clearPicks',
    ];
    for (const id of pageEscapeIds) {
      const binding: KeyBinding = KEYMAP[id];
      expect(binding.keys, id).toEqual(['Escape']);
      expect(binding.when, id).toEqual(
        expect.arrayContaining(['!editable', '!layer', '!fullscreen']),
      );
      expect(binding.capture, id).toBe(true);
    }
  });

  test('coordinator.open, selection.reply, and selection.dismiss yield to open blocking layers', () => {
    const guardedIds: readonly KeyCommandId[] = [
      'coordinator.open',
      'selection.reply',
      'selection.dismiss',
    ];
    for (const id of guardedIds) {
      const binding: KeyBinding = KEYMAP[id];
      expect(binding.when, id).toEqual(expect.arrayContaining(['!editable', '!layer']));
    }
  });
});

describe('KEYMAP settings.open layer guard (#5826)', () => {
  test('settings.open yields to open modal layers while staying reachable from editable fields', () => {
    const binding: KeyBinding = KEYMAP['settings.open'];
    expect(binding.keys).toEqual(['Mod+,']);
    expect(binding.when).toContain('!layer');
    expect(binding.when).not.toContain('!editable');
  });
});
