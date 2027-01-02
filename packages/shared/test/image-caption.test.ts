import { describe, expect, it } from 'vitest';
import {
  extractCaptionReplyText,
  IMAGE_CAPTION_CANDIDATE_LIMIT,
  rankImageCaptionModels,
} from '../src/protocol/image-caption.js';

describe('protocol/image-caption', () => {
  it('filters to image-capable models, ranks by preferred provider, input cost, and id, and caps at 3', () => {
    const models = [
      { id: 'text-only', provider: 'acme', input: ['text'], cost: { input: 0 } },
      { id: 'z-cheap', provider: 'other', input: ['text', 'image'], cost: { input: 1 } },
      { id: 'a-cheap', provider: 'other', input: ['image'], cost: { input: 1 } },
      { id: 'p-expensive', provider: 'acme', input: ['image'], cost: { input: 9 } },
      { id: 'p-cheap', provider: 'acme', input: ['image'], cost: { input: 2 } },
    ];

    const ranked = rankImageCaptionModels(models, 'acme');
    expect(ranked).toHaveLength(IMAGE_CAPTION_CANDIDATE_LIMIT);
    expect(ranked.map((m) => m.id)).toEqual(['p-cheap', 'p-expensive', 'a-cheap']);
  });

  it('extracts trimmed text blocks only when stopReason is stop', () => {
    expect(
      extractCaptionReplyText({
        stopReason: 'length',
        content: [{ type: 'text', text: 'cut off' }],
      }),
    ).toBeNull();
    expect(
      extractCaptionReplyText({
        stopReason: 'stop',
        content: [{ type: 'text', text: '   \n ' }],
      }),
    ).toBeNull();
    expect(
      extractCaptionReplyText({
        stopReason: 'stop',
        content: [
          { type: 'thinking', text: 'ignore' },
          { type: 'text', text: '  hello ' },
          { type: 'text', text: 'world  ' },
        ],
      }),
    ).toBe('hello world');
  });
});
