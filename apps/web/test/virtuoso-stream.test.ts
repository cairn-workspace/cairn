import { createElement as h, startTransition, Suspense } from 'react';
import { flushSync } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { computeHeadShift, VirtuosoStream } from '../src/oar/virtuoso-stream.js';
import { installDom } from './mini-dom.js';

type StubProps = {
  firstItemIndex: number;
  totalCount: number;
  context: { onListElement?: (el: HTMLDivElement | null) => void };
};

const virtuosoStub = vi.hoisted(() => ({ onCommit: (_props: StubProps) => {} }));

vi.mock('react-virtuoso', async () => {
  const { forwardRef, useLayoutEffect } = await import('react');
  return {
    Virtuoso: forwardRef(function VirtuosoStub(props: StubProps, _ref) {
      useLayoutEffect(() => virtuosoStub.onCommit(props));
      return null;
    }),
  };
});

describe('VirtuosoStream head shift', () => {
  test('is 0 when keys are unchanged or appended at the tail', () => {
    expect(computeHeadShift(['a', 'b', 'c'], ['a', 'b', 'c'])).toBe(0);
    expect(computeHeadShift(['a', 'b', 'c'], ['a', 'b', 'c', 'd'])).toBe(0);
    expect(computeHeadShift([], ['a', 'b'])).toBe(0);
  });

  test('counts the keys an older page spliced in above the head', () => {
    expect(computeHeadShift(['u20', 'r20', 'u21'], ['u10', 'r10', 'u20', 'r20', 'u21'])).toBe(2);
    expect(computeHeadShift(['single'], ['old1', 'old2', 'old3', 'single'])).toBe(3);
  });

  test('counts the keys a sliding newest page dropped from the head as negative', () => {
    expect(computeHeadShift(['h1', 'h2', 'h3', 'u', 'r0'], ['h3', 'u', 'r0', 'r1', 'r2'])).toBe(-2);
  });

  test('aligns on the first shared key when the head reply is re-keyed to its own turn', () => {
    const questionLeft = {
      before: ['u152', 'u152:reply-0', 'u154', 'u154:reply-0'],
      after: ['a153', 'u154', 'u154:reply-0', 'u156'],
    };
    expect(computeHeadShift(questionLeft.before, questionLeft.after)).toBe(-1);
    const questionReturned = {
      before: ['a153', 'u154', 'u154:reply-0'],
      after: ['u150', 'u150:reply-0', 'u152', 'u152:reply-0', 'u154', 'u154:reply-0'],
    };
    expect(computeHeadShift(questionReturned.before, questionReturned.after)).toBe(3);
  });

  test('is 0 when the stream was replaced rather than shifted', () => {
    expect(computeHeadShift(['a', 'b'], ['x', 'a', 'y', 'b'])).toBe(0);
    expect(computeHeadShift(['a', 'b'], ['x', 'y', 'z'])).toBe(0);
  });
});

const ROW = 100;
const VIEWPORT = 600;

function fakeViewport(rows: number) {
  const listeners = new Map<string, Set<(event: object) => void>>();
  const viewport = {
    scrollTop: rows * ROW - VIEWPORT,
    scrollHeight: rows * ROW,
    clientHeight: VIEWPORT,
    getBoundingClientRect: () => ({ top: 0, bottom: VIEWPORT }),
    addEventListener: (type: string, listener: (event: object) => void) => {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)?.add(listener);
    },
    removeEventListener: (type: string, listener: (event: object) => void) => {
      listeners.get(type)?.delete(listener);
    },
    scrollTo: (options: { top?: number }) => {
      if (options.top !== undefined) viewport.scrollTop = options.top;
    },
    dispatch: (type: string, init: object = {}) => {
      for (const listener of listeners.get(type) ?? []) listener({ type, ...init });
    },
  };
  return viewport;
}

function fakeList(viewport: { scrollTop: number }, rows: number) {
  let firstItemIndex = 0;
  const row = (i: number) => ({
    getAttribute: (name: string) =>
      name === 'data-item-index' ? String(firstItemIndex + i) : null,
    getBoundingClientRect: () => ({
      top: i * ROW - viewport.scrollTop,
      bottom: (i + 1) * ROW - viewport.scrollTop,
    }),
  });
  const items = Array.from({ length: rows }, (_, i) => row(i));
  return {
    childElementCount: rows,
    parentElement: null,
    setFirstItemIndex: (index: number) => {
      firstItemIndex = index;
    },
    querySelectorAll: () => items,
    querySelector: (selector: string) =>
      items.find((item) => selector === `[data-item-index="${item.getAttribute('data-item-index')}"]`) ??
      null,
  };
}

describe('VirtuosoStream under a re-render React throws away', () => {
  let root: Root | null = null;

  afterEach(async () => {
    if (root) flushSync(() => root?.unmount());
    root = null;
    await new Promise((resolve) => setTimeout(resolve, 20));
    vi.unstubAllGlobals();
  });

  test('a scroll up made after a discarded re-render shifted the rows stays where the reader put it', async () => {
    const { host } = installDom();
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', false);
    vi.stubGlobal('requestAnimationFrame', () => 0);
    vi.stubGlobal('cancelAnimationFrame', () => {});
    const committed = Array.from({ length: 30 }, (_, i) => `row-${i}`);
    const refetchedWindow = committed.slice(1);
    const viewport = fakeViewport(committed.length);
    const list = fakeList(viewport, committed.length);
    const firstIndexes: number[] = [];
    virtuosoStub.onCommit = (props) => {
      firstIndexes.push(props.firstItemIndex);
      list.setFirstItemIndex(props.firstItemIndex);
      props.context.onListElement?.(list as unknown as HTMLDivElement);
    };
    const never = new Promise<never>(() => {});
    let suspended = false;
    function Gate({ hold }: { hold: boolean }) {
      if (hold) {
        suspended = true;
        throw never;
      }
      return null;
    }
    const tree = (keys: string[], followOutput: boolean, hold: boolean) => [
      h(VirtuosoStream, {
        key: 'stream',
        cacheKey: 'thread',
        keys,
        scrollParent: viewport as unknown as HTMLElement,
        followOutput,
        renderRow: () => null,
      }),
      h(Suspense, { key: 'gate', fallback: null }, h(Gate, { hold })),
    ];

    root = createRoot(host as unknown as HTMLElement);
    flushSync(() => root?.render(tree(committed, true, false)));
    const restingFirstIndex = firstIndexes.at(-1);

    startTransition(() => root?.render(tree(refetchedWindow, true, true)));
    await vi.waitFor(() => expect(suspended).toBe(true));

    viewport.dispatch('wheel', { deltaY: -700 });
    flushSync(() => root?.render(tree(committed, false, false)));
    expect.soft(firstIndexes.at(-1)).toBe(restingFirstIndex);

    const readerTop = viewport.scrollTop - 700;
    viewport.scrollTop = readerTop;
    viewport.dispatch('scroll');
    expect(viewport.scrollTop).toBe(readerTop);
  });
});
