import { afterEach, describe, expect, test } from 'vitest';
import {
  liveTextStore,
  MAX_HANDOFF_ENTRIES,
  MAX_LIVE_BUFFER_CHARS,
} from '../src/api/live-thinking.js';

const CONV_ID = 'conv-streaming-1h-test';

afterEach(() => {
  liveTextStore.clear(CONV_ID);
});

describe('liveTextStore bounded streaming buffer (#5741)', () => {
  test('caps per-conversation buffer at MAX_LIVE_BUFFER_CHARS and preserves tail text', () => {
    const chunk = 'x'.repeat(64 * 1024);
    const totalChunks = Math.ceil(MAX_LIVE_BUFFER_CHARS / chunk.length) + 4;
    for (let i = 0; i < totalChunks; i += 1) {
      liveTextStore.append(CONV_ID, chunk);
    }
    liveTextStore.append(CONV_ID, 'TAIL_MARKER');

    const stored = liveTextStore.get(CONV_ID);
    expect(stored.length).toBeLessThanOrEqual(MAX_LIVE_BUFFER_CHARS);
    expect(stored.endsWith('TAIL_MARKER')).toBe(true);
  });

  test('adjusts handoff prefixLen offsets when buffer trims from the front and caps handoff entries', () => {
    const chunk = 'a'.repeat(16 * 1024);
    for (let i = 0; i < MAX_HANDOFF_ENTRIES + 20; i += 1) {
      liveTextStore.append(CONV_ID, chunk);
      liveTextStore.noteSettled(CONV_ID, `msg-${i}`);
    }
    liveTextStore.append(CONV_ID, 'UNSETTLED_TAIL');

    const latestId = `msg-${MAX_HANDOFF_ENTRIES + 19}`;
    const visible = liveTextStore.getVisible(CONV_ID, new Set([latestId]));
    expect(visible).toBe('UNSETTLED_TAIL');

    liveTextStore.prune(CONV_ID, new Set([latestId]));
    expect(liveTextStore.get(CONV_ID)).toBe('UNSETTLED_TAIL');
  });
});
