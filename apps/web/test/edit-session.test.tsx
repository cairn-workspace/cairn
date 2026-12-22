import type { DesignVersionRecord } from '@cairn/shared';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  EDIT_IDLE_MS,
  EDIT_MAX_RETRIES,
  EDIT_RETRY_BASE_MS,
  EditSession,
} from '../src/board/artifact/edit-session.js';
import { type EditView, useEditSession } from '../src/board/artifact/use-edit-session.js';
import { createHostRoot, installDom } from './mini-dom.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeVersion(seq: number): DesignVersionRecord {
  return {
    id: `ver-${seq}`,
    todoId: 'todo-1',
    fileName: 'board.excalidraw',
    attachmentId: `att-${seq}`,
    seq,
    sizeBytes: 128,
    createdAt: 1_766_200_000_000 + seq * 1000,
    source: 'user',
    restoredFromSeq: null,
  };
}

const roots: Root[] = [];

afterEach(async () => {
  await act(async () => {
    while (roots.length > 0) roots.pop()?.unmount();
  });
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('EditSession retry and recovery', () => {
  test('retries with backoff after transient post failure and clears unsaved on success', async () => {
    vi.useFakeTimers();
    let calls = 0;
    const landed = vi.fn();
    const session = new EditSession({
      post: vi.fn(async () => {
        calls += 1;
        if (calls === 1) throw new Error('transient network error');
        return makeVersion(2);
      }),
      landed,
    });
    session.attach(() => '{"elements":[{"id":"a"}]}');

    session.changed();
    expect(session.unsaved).toBe(true);

    await vi.advanceTimersByTimeAsync(EDIT_IDLE_MS);
    expect(calls).toBe(1);
    expect(session.unsaved).toBe(true);
    expect(session.isAheadOf(999)).toBe(true);

    await vi.advanceTimersByTimeAsync(EDIT_RETRY_BASE_MS);
    expect(calls).toBe(2);
    expect(session.unsaved).toBe(false);
    expect(session.isAheadOf(2)).toBe(false);
    expect(session.isAheadOf(3)).toBe(false);
    expect(landed).toHaveBeenCalledTimes(1);
  });

  test('stops retrying after max retries and unblocks newer agent versions', async () => {
    vi.useFakeTimers();
    let calls = 0;
    const settled = vi.fn();
    const session = new EditSession({
      post: vi.fn(async () => {
        calls += 1;
        throw new Error('persistent failure');
      }),
      landed: vi.fn(),
      settled,
    });
    session.attach(() => '{"elements":[{"id":"b"}]}');

    session.changed();
    await vi.advanceTimersByTimeAsync(EDIT_IDLE_MS);
    expect(calls).toBe(1);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(calls).toBe(1 + EDIT_MAX_RETRIES);
    expect(session.unsaved).toBe(false);
    expect(session.isAheadOf(5)).toBe(false);
    expect(settled).toHaveBeenCalledTimes(1);

    session.changed();
    expect(session.unsaved).toBe(true);
  });

  test('dispose clears pending retry timers and does not reschedule on rejection', async () => {
    vi.useFakeTimers();
    let calls = 0;
    const session = new EditSession({
      post: vi.fn(async () => {
        calls += 1;
        throw new Error('offline');
      }),
      landed: vi.fn(),
    });
    session.attach(() => '{"elements":[{"id":"c"}]}');

    session.changed();
    await vi.advanceTimersByTimeAsync(EDIT_IDLE_MS);
    expect(calls).toBe(1);

    session.dispose();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(calls).toBe(2);
    expect(session.unsaved).toBe(false);
  });
});

describe('useEditSession keep-alive flush', () => {
  test('flushes immediately when active transitions from true to false before idle timeout', async () => {
    vi.useFakeTimers();
    const { host } = installDom();

    const post = vi.fn(async () => makeVersion(2));
    const landed = vi.fn(async () => undefined);
    const state: { view: EditView | null } = { view: null };

    function Harness({ active }: { active: boolean }) {
      state.view = useEditSession({
        editable: true,
        active,
        liveKey: 'att-1:board.excalidraw',
        shown: makeVersion(1),
        saver: { post, landed, busy: false },
      });
      return null;
    }

    const root = createHostRoot(host);
    roots.push(root);

    await act(async () => {
      root.render(<Harness active={true} />);
    });

    expect(state.view?.session).not.toBeNull();
    state.view?.session?.attach(() => '{"elements":[{"id":"stroke-1"}]}');
    state.view?.session?.changed();

    await vi.advanceTimersByTimeAsync(200);
    expect(post).toHaveBeenCalledTimes(0);

    await act(async () => {
      root.render(<Harness active={false} />);
    });

    expect(post).toHaveBeenCalledTimes(1);
    expect(post).toHaveBeenCalledWith({ content: '{"elements":[{"id":"stroke-1"}]}' });
  });
});
