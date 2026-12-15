import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { type MessageRow, mapChiefStream } from '../src/api/mappers.js';
import {
  createScrollRegionBatcher,
  type ScrollRegionElement,
} from '../src/hooks/use-scroll-region.js';

function fakeScrollElement(opts: {
  scrollWidth: number;
  clientWidth: number;
  log: string[];
  name: string;
}) {
  const attrs = new Map<string, string>();
  let sw = opts.scrollWidth;
  let cw = opts.clientWidth;
  const el = {
    isConnected: true,
    get scrollWidth() {
      opts.log.push(`read:${opts.name}`);
      return sw;
    },
    get clientWidth() {
      return cw;
    },
    setDimensions(nextSw: number, nextCw: number) {
      sw = nextSw;
      cw = nextCw;
    },
    setAttribute(key: string, value: string) {
      opts.log.push(`write:${opts.name}:${key}=${value}`);
      attrs.set(key, value);
    },
    removeAttribute(key: string) {
      opts.log.push(`remove:${opts.name}:${key}`);
      attrs.delete(key);
    },
    hasAttribute(key: string) {
      return attrs.has(key);
    },
    getAttribute(key: string) {
      return attrs.get(key) ?? null;
    },
  };
  return el satisfies ScrollRegionElement & { setDimensions: (sw: number, cw: number) => void };
}

function makeMessage(id: string, role: 'user' | 'assistant', content: string, createdAt: number): MessageRow {
  return {
    id,
    threadId: 't-chief',
    role,
    content,
    createdAt,
  } as MessageRow;
}

describe('s285 coordinator <-> project switch performance', () => {
  it('batches all scrollWidth reads before any attribute writes and suppresses no-op writes', () => {
    const log: string[] = [];
    let queuedCb: (() => void) | undefined;
    let cancelledId: number | null = null;
    let nextId = 1;
    const batcher = createScrollRegionBatcher(
      (cb) => {
        queuedCb = cb;
        return nextId++;
      },
      (id) => {
        cancelledId = id;
        queuedCb = undefined;
      },
    );

    const a = fakeScrollElement({ scrollWidth: 800, clientWidth: 400, log, name: 'a' });
    const b = fakeScrollElement({ scrollWidth: 300, clientWidth: 400, log, name: 'b' });
    const c = fakeScrollElement({ scrollWidth: 900, clientWidth: 400, log, name: 'c' });

    batcher.schedule(a, 'code block');
    batcher.schedule(b, 'table');
    batcher.schedule(c, 'code block');
    expect(queuedCb).toBeDefined();
    queuedCb?.();

    const firstWriteIdx = log.findIndex((entry) => entry.startsWith('write:') || entry.startsWith('remove:'));
    const lastReadIdx = log.findLastIndex((entry) => entry.startsWith('read:'));
    expect(firstWriteIdx).toBeGreaterThan(lastReadIdx);
    expect(a.getAttribute('tabindex')).toBe('0');
    expect(a.getAttribute('role')).toBe('region');
    expect(a.getAttribute('aria-label')).toBe('code block');
    expect(b.hasAttribute('tabindex')).toBe(false);
    expect(c.getAttribute('tabindex')).toBe('0');

    log.length = 0;
    batcher.schedule(a, 'code block');
    batcher.schedule(b, 'table');
    queuedCb?.();
    expect(log.filter((entry) => entry.startsWith('write:') || entry.startsWith('remove:'))).toEqual([]);

    log.length = 0;
    batcher.schedule(a, 'updated label');
    queuedCb?.();
    expect(log.filter((entry) => entry.startsWith('write:'))).toEqual(['write:a:aria-label=updated label']);

    log.length = 0;
    a.setDimensions(350, 400);
    batcher.schedule(a, 'updated label');
    queuedCb?.();
    expect(a.hasAttribute('tabindex')).toBe(false);
    expect(a.hasAttribute('role')).toBe(false);
    expect(a.hasAttribute('aria-label')).toBe(false);

    batcher.schedule(b, 'table');
    batcher.unschedule(b);
    expect(cancelledId).not.toBeNull();
  });

  it('memoizes collectChiefStream by immutable messages reference', () => {
    const messages: MessageRow[] = [
      makeMessage('u-1', 'user', 'Check rollout', 1_700_000_000_000),
      makeMessage('a-1', 'assistant', 'Rollout looks healthy.', 1_700_000_005_000),
    ];

    const first = mapChiefStream(messages);
    const second = mapChiefStream(messages);
    expect(second).toBe(first);

    const nextMessages: MessageRow[] = [
      ...messages,
      makeMessage('a-2', 'assistant', 'Second reply.', 1_700_000_010_000),
    ];
    const third = mapChiefStream(nextMessages);
    expect(third).not.toBe(first);
    expect(third.length).toBeGreaterThan(first.length);
    expect(mapChiefStream(messages)).toBe(first);
  });

  it('keeps ConversationBoundary mounted across project switches and coalesces VirtuosoStream snaps', () => {
    const webRoot = path.resolve(import.meta.dirname, '..');
    const homeSrc = fs.readFileSync(path.join(webRoot, 'src/board/home-c.tsx'), 'utf8');
    const virtuosoSrc = fs.readFileSync(path.join(webRoot, 'src/oar/virtuoso-stream.tsx'), 'utf8');
    const tasksSrc = fs.readFileSync(path.join(webRoot, 'src/board/tasks-panel.tsx'), 'utf8');

    expect(homeSrc).toContain('<ConversationBoundary resetKey={conversationResetKey}>');
    expect(homeSrc).not.toContain('<ConversationBoundary key={channelKey}');
    expect(virtuosoSrc).toContain('scheduleSnapOrAlign');
    expect(tasksSrc).toContain("useListFlip(listRef, flipSignature, projectId ?? 'all')");
  });
});
