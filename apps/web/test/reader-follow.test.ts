import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  FOLLOW_THRESHOLD,
  JUMP_THRESHOLD,
  ReaderFollowContext,
  whenHeightSettles,
} from '../src/components/chat/jump-to-latest.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const fakeNode = (scrollHeight: number) => ({ scrollHeight });

describe('consolidated scroll-follow & pure CSS scroll-fade (s235-d)', () => {
  it('retires standalone reader-follow.ts and JS use-scroll-fade.ts', () => {
    expect(existsSync(resolve(__dirname, '../src/coordinator/reader-follow.ts'))).toBe(false);
    expect(existsSync(resolve(__dirname, '../src/hooks/use-scroll-fade.ts'))).toBe(false);
    expect(FOLLOW_THRESHOLD).toBe(40);
    expect(JUMP_THRESHOLD).toBe(120);
    expect(ReaderFollowContext).toBeDefined();
  });
});

describe('whenHeightSettles', () => {
  let pending: FrameRequestCallback[] = [];
  const frame = () => {
    const cbs = pending;
    pending = [];
    for (const cb of cbs) cb(0);
  };

  afterEach(() => {
    vi.unstubAllGlobals();
    pending = [];
  });

  const stubFrames = () => {
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      pending.push(cb);
      return pending.length;
    });
  };

  it('waits for the height to actually change before counting settled frames', () => {
    stubFrames();
    const node = fakeNode(1000);
    let called = 0;
    whenHeightSettles(node, () => {
      called += 1;
    });
    for (let i = 0; i < 6; i += 1) frame();
    expect(called).toBe(0);
    node.scrollHeight = 400;
    for (let i = 0; i < 4; i += 1) frame();
    expect(called).toBe(1);
  });

  it('settles quickly once the new height holds still', () => {
    stubFrames();
    const node = fakeNode(1000);
    let called = 0;
    whenHeightSettles(node, () => {
      called += 1;
    });
    frame();
    node.scrollHeight = 400;
    for (let i = 0; i < 4; i += 1) frame();
    expect(called).toBe(1);
  });

  it('gives up at the frame cap when the height never changes', () => {
    stubFrames();
    const node = fakeNode(800);
    let called = 0;
    whenHeightSettles(node, () => {
      called += 1;
    });
    for (let i = 0; i < 119; i += 1) frame();
    expect(called).toBe(0);
    frame();
    expect(called).toBe(1);
  });
});
