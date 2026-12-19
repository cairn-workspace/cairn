import { describe, expect, test } from 'vitest';
import { serverDraftBinding } from '../src/coordinator/composer-binding.js';

describe('composer binding contract', () => {
  test('a read-only binding carries the draft and no setter', () => {
    const binding = serverDraftBinding('static text', undefined, true);
    expect(binding.draft).toBe('static text');
    expect(binding.setDraft).toBeUndefined();
    expect(binding.persisted).toBeUndefined();
  });

  test('an editable binding passes writes straight to its setter', () => {
    const written: string[] = [];
    const binding = serverDraftBinding('', (value) => written.push(value), false);
    binding.setDraft?.('hello');
    expect(written).toEqual(['hello']);
    expect(binding.persisted).toBeUndefined();
  });

  test('an editable binding over a saved draft says the draft survives a reload', () => {
    const binding = serverDraftBinding('half a sentence', () => {}, true);
    expect(binding.persisted).toBe(true);
  });
});
