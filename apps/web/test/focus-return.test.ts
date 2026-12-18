import { afterEach, describe, expect, test, vi } from 'vitest';
import { returnFocusAfterUnmount } from '../src/hooks/focus-return.js';

interface FakeEl {
  isConnected: boolean;
  focus: ReturnType<typeof vi.fn>;
}

function el(isConnected = true): FakeEl {
  return { isConnected, focus: vi.fn() };
}

function stage(active: unknown) {
  const body = {};
  vi.stubGlobal('document', { body, activeElement: active === 'body' ? body : active });
  vi.stubGlobal('requestAnimationFrame', (run: () => void) => run());
}

afterEach(() => vi.unstubAllGlobals());

describe('returnFocusAfterUnmount', () => {
  test('focus that fell to the page goes back to the trigger', () => {
    const trigger = el();
    stage('body');
    returnFocusAfterUnmount(() => trigger as unknown as HTMLElement);
    expect(trigger.focus).toHaveBeenCalledOnce();
  });

  test('focus that already moved to another control stays there', () => {
    const trigger = el();
    stage(el());
    returnFocusAfterUnmount(() => trigger as unknown as HTMLElement);
    expect(trigger.focus).not.toHaveBeenCalled();
  });

  test('a trigger that is gone is not focused', () => {
    const trigger = el(false);
    stage('body');
    returnFocusAfterUnmount(() => trigger as unknown as HTMLElement);
    expect(trigger.focus).not.toHaveBeenCalled();
  });
});
