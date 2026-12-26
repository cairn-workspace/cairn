import { describe, expect, it } from 'vitest';
import {
  extractSpokenSummary,
  VOICE_CLOUD_TTS_PROVIDERS,
  voiceSynthesisRequestSchema,
} from '../src/index.js';

describe('extractSpokenSummary', () => {
  it('extracts 2-3 concise spoken sentences while preserving fullContentCard and stripping markdown, code blocks, and file paths', () => {
    const markdown = [
      '## Deployment Summary',
      '',
      'I fixed the reconnect loop in `apps/server/src/services/machines/transcribe-gateway.ts` and verified all 18 tests pass. The latency dropped from 420ms to 85ms on local runners! You can review the exact diff below. Here is a fourth sentence that should not be spoken aloud.',
      '',
      '```ts',
      'export const secret = "never read this code block aloud";',
      '```',
      '',
      'See [the full report](https://example.com/report) at `/Users/dev/cairn/report.md`.',
    ].join('\n');

    const result = extractSpokenSummary(markdown);
    expect(result.fullContentCard).toBe(markdown);
    expect(result.sentences.length).toBeGreaterThanOrEqual(2);
    expect(result.sentences.length).toBeLessThanOrEqual(3);
    expect(result.chunks).toEqual(result.sentences);
    expect(result.spokenText).not.toContain('```');
    expect(result.spokenText).not.toContain('never read this code block aloud');
    expect(result.spokenText).not.toContain(
      'apps/server/src/services/machines/transcribe-gateway.ts',
    );
    expect(result.spokenText).not.toContain('##');
    expect(result.spokenText).not.toContain('fourth sentence');
    expect(result.strippedBlocks).toBeGreaterThanOrEqual(1);
  });

  it('splits mixed Chinese and English sentences on CJK and Latin punctuation boundaries', () => {
    const markdown =
      '已完成 Coordinator 语音流式接口！首音延迟控制在 1 秒以内。详细代码和配置已附在下方卡片中；另外还有一条补充说明不需要朗读。';
    const result = extractSpokenSummary(markdown, { maxSentences: 3 });
    expect(result.sentences).toHaveLength(3);
    expect(result.sentences[0]).toContain('Coordinator');
    expect(result.spokenText).not.toContain('补充说明不需要朗读');
  });

  it('returns a concise spoken cue when the reply only contains code blocks and file paths', () => {
    const codeOnly = [
      '```bash',
      'pnpm --filter @cairn/server test',
      '```',
      '`/home/user/cairn/apps/server/src/index.ts`',
    ].join('\n');
    const result = extractSpokenSummary(codeOnly);
    expect(result.fullContentCard).toBe(codeOnly);
    expect(result.spokenText.length).toBeGreaterThan(0);
    expect(result.spokenText).not.toContain('pnpm');
    expect(result.spokenText).not.toContain('/home/user/cairn');
    expect(result.chunks.length).toBe(1);
  });

  it('defines free cloud BYOK providers and accepts runner-reported local model ids', () => {
    expect(VOICE_CLOUD_TTS_PROVIDERS).toEqual(['fish-audio', 'gemini']);
    const asked = { text: 'Hello from Cairn.', localModelId: 'matcha-zh-en' };
    expect(voiceSynthesisRequestSchema.parse(asked)).toMatchObject({
      ...asked,
      allowLocalFallback: true,
    });
    expect(voiceSynthesisRequestSchema.safeParse({ ...asked, localModelId: '../up' }).success).toBe(
      false,
    );
    expect(voiceSynthesisRequestSchema.parse({ text: 'Hello.', useSystem: true }).useSystem).toBe(
      true,
    );
  });
});
