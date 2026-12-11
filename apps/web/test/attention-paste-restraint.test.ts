import { describe, expect, test, vi } from 'vitest';
import { shouldSuppressForegroundNotification } from '../src/api/notification-display.js';
import {
  MAX_PASTE_THUMBNAIL_CHIPS,
  REMOTE_PASTE_CHUNK_BYTES,
  REMOTE_PASTE_CHUNK_TIMEOUT_MS,
  topRecentImageChips,
  uploadRemoteClipboardChunked,
} from '../src/overlay/attachment-paste.js';

describe('Area 4 (Web): Attention Keyboard Loop, Chunked Remote Paste & Foreground Suppression', () => {
  test('uploadRemoteClipboardChunked splits into ~700 KB chunks with 30s timeout and topRecentImageChips caps at 4', async () => {
    expect(REMOTE_PASTE_CHUNK_BYTES).toBe(700 * 1024);
    expect(REMOTE_PASTE_CHUNK_TIMEOUT_MS).toBe(30_000);
    expect(MAX_PASTE_THUMBNAIL_CHIPS).toBe(4);

    // 1.5 MB buffer -> 3 chunks (700 KB + 700 KB + ~136 KB)
    const bytes = new Uint8Array(1_500_000);
    const file = new File([bytes], 'screenshot.png', { type: 'image/png' });
    const receivedChunks: Array<{ index: number; total: number; size: number; hasSignal: boolean }> =
      [];

    const result = await uploadRemoteClipboardChunked({
      file,
      uploadChunk: async (chunk, signal) => {
        receivedChunks.push({
          index: chunk.chunkIndex,
          total: chunk.totalChunks,
          size: chunk.data.size,
          hasSignal: signal instanceof AbortSignal,
        });
        return { remotePath: `/tmp/cairn-paste/${chunk.uploadId}/screenshot.png` };
      },
    });

    expect(receivedChunks).toHaveLength(3);
    expect(receivedChunks[0]?.size).toBe(REMOTE_PASTE_CHUNK_BYTES);
    expect(receivedChunks[1]?.size).toBe(REMOTE_PASTE_CHUNK_BYTES);
    expect(receivedChunks[2]?.size).toBe(1_500_000 - REMOTE_PASTE_CHUNK_BYTES * 2);
    expect(receivedChunks.every((c) => c.hasSignal && c.total === 3)).toBe(true);
    expect(result.remotePath).toContain('screenshot.png');

    const chips = topRecentImageChips([
      { id: '1', mime: 'image/png' },
      { id: '2', mime: 'application/pdf' },
      { id: '3', mime: 'image/jpeg' },
      { id: '4', mime: 'image/webp' },
      { id: '5', mime: 'image/png' },
      { id: '6', mime: 'image/gif' },
    ]);
    expect(chips.map((c) => c.id)).toEqual(['3', '4', '5', '6']);
  });

  test('shouldSuppressForegroundNotification suppresses only when window is focused on that exact thread', () => {
    expect(
      shouldSuppressForegroundNotification({
        windowFocused: true,
        activeThreadId: 't-1',
        notificationEntityId: 't-1',
      }),
    ).toBe(true);
    expect(
      shouldSuppressForegroundNotification({
        windowFocused: true,
        activeThreadId: 't-1',
        notificationEntityId: 't-2',
      }),
    ).toBe(false);
    expect(
      shouldSuppressForegroundNotification({
        windowFocused: false,
        activeThreadId: 't-1',
        notificationEntityId: 't-1',
      }),
    ).toBe(false);
  });
});
