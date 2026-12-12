import { afterEach, describe, expect, test, vi } from 'vitest';
import { copyTextWithFeedback, writeClipboard } from '../src/lib/clipboard.js';

type Listener = (event: unknown) => void;

function page(opts: {
  writeText?: (text: string) => Promise<void>;
  copyEvent: boolean;
  selectionCopy: boolean;
}) {
  const written: string[] = [];
  const listeners = new Set<Listener>();
  const attached = new Set<{ value: string; select: () => void }>();
  let selected: { value: string } | null = null;
  vi.stubGlobal('navigator', {
    clipboard:
      opts.writeText === undefined
        ? undefined
        : { writeText: (text: string) => opts.writeText?.(text) ?? Promise.resolve() },
  });
  vi.stubGlobal('document', {
    addEventListener: (_type: string, listener: Listener) => listeners.add(listener),
    removeEventListener: (_type: string, listener: Listener) => listeners.delete(listener),
    createElement: () => {
      const area = {
        value: '',
        style: {} as Record<string, string>,
        setAttribute: () => {},
        select: () => {
          selected = area;
        },
      };
      return area;
    },
    body: {
      appendChild: (node: { value: string; select: () => void }) => attached.add(node),
      removeChild: (node: { value: string; select: () => void }) => attached.delete(node),
    },
    execCommand: () => {
      if (selected !== null) {
        if (!opts.selectionCopy) return false;
        written.push((selected as { value: string }).value);
        return true;
      }
      if (!opts.copyEvent) return false;
      for (const listener of [...listeners]) {
        listener({
          clipboardData: { setData: (_format: string, text: string) => written.push(text) },
          preventDefault: () => {},
          stopImmediatePropagation: () => {},
        });
      }
      return true;
    },
  });
  return {
    written,
    listeners,
    attached: () => attached.size,
    resetSelection: () => {
      selected = null;
    },
  };
}

const refusal = () => Promise.reject(new Error('NotAllowedError: refused'));

afterEach(() => vi.unstubAllGlobals());

describe('copy when the browser refuses the async clipboard', () => {
  test('falls back to the copy event instead of reporting a failure', async () => {
    const p = page({ writeText: refusal, copyEvent: true, selectionCopy: false });
    const copied = vi.fn();
    const failed = vi.fn();
    copyTextWithFeedback('cairn connect', copied, failed);
    await vi.waitFor(() => expect(copied).toHaveBeenCalledOnce());
    expect(p.written).toEqual(['cairn connect']);
    expect(failed).not.toHaveBeenCalled();
    expect(p.listeners.size).toBe(0);
  });

  test('falls back to a real selection when the copy event never fires', async () => {
    const p = page({ writeText: refusal, copyEvent: false, selectionCopy: true });
    const copied = vi.fn();
    const failed = vi.fn();
    copyTextWithFeedback('cairn connect', copied, failed);
    await vi.waitFor(() => expect(copied).toHaveBeenCalledOnce());
    expect(p.written).toEqual(['cairn connect']);
    expect(failed).not.toHaveBeenCalled();
    expect(p.attached()).toBe(0);
  });

  test('writeClipboard reports success through the same chain', async () => {
    page({ writeText: refusal, copyEvent: false, selectionCopy: true });
    await expect(writeClipboard('again')).resolves.toBe(true);
  });

  test('still reports the original refusal when every path is refused', async () => {
    const error = new Error('NotAllowedError: refused');
    const p = page({
      writeText: () => Promise.reject(error),
      copyEvent: false,
      selectionCopy: false,
    });
    const copied = vi.fn();
    const failed = vi.fn();
    copyTextWithFeedback('cairn connect', copied, failed);
    await vi.waitFor(() => expect(failed).toHaveBeenCalledOnce());
    expect(failed).toHaveBeenCalledWith(error);
    expect(copied).not.toHaveBeenCalled();
    expect(p.attached()).toBe(0);
    expect(p.listeners.size).toBe(0);
  });
});
