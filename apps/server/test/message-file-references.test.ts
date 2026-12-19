import { describe, expect, test } from 'vitest';
import { messageFileReferences } from '../src/services/conversations/message-file-references.js';

describe('messageFileReferences', () => {
  test('extracts valid workspace paths from links, images, inline code, and plain text with deduplication', () => {
    const markdown = [
      'See [server entry](apps/server/src/index.ts) and [external](https://example.com/foo.ts).',
      'Preview ![diagram](docs/arch/overview.png) and ![bad](../escape.png).',
      'Edit `apps/web/src/App.tsx` and `not a valid workspace path`.',
      'Also inspect packages/shared/src/index.ts and apps/server/src/index.ts again.',
    ].join('\n\n');

    expect(messageFileReferences(markdown)).toEqual([
      'apps/server/src/index.ts',
      'docs/arch/overview.png',
      'apps/web/src/App.tsx',
      'packages/shared/src/index.ts',
    ]);
  });

  test('ignores file paths inside fenced code blocks, html, definitions, linkReferences, and imageReferences', () => {
    const markdown = [
      '```ts\nconst ignored = "apps/server/src/ignored-code.ts";\n```',
      '<a href="apps/server/src/ignored-html.ts">click</a>',
      '[ref-link]: apps/server/src/ignored-def.ts',
      '[img-ref]: apps/server/src/ignored-img-def.png',
      'Reference [apps/server/src/ignored-linkref.ts][ref-link] and ![apps/server/src/ignored-imgref.png][img-ref].',
      'Keep only apps/server/src/kept-real.ts.',
    ].join('\n\n');

    expect(messageFileReferences(markdown)).toEqual(['apps/server/src/kept-real.ts']);
  });

  test('handles structured message content arrays and empty inputs', () => {
    expect(messageFileReferences('')).toEqual([]);
    expect(
      messageFileReferences([
        { type: 'text', text: 'Check `apps/daemon/src/index.ts` and apps/server/src/app.ts' },
      ]),
    ).toEqual(['apps/daemon/src/index.ts', 'apps/server/src/app.ts']);
  });

  test('ignores slash prose, branch/model names, and versions in plain text and inline code while keeping explicit links', () => {
    const markdown = [
      '「排查并修复“需要你回答”里误出现不该出现的卡片/跳过问题」已修好：图片/原型会先出现在主对话，已补自动化测试并做了浅色/深色实测截图。',
      'Also checked light/dark, `卡片/跳过`, `origin/main`, `scripts/deploy`, `v1.2`, and `text/plain`.',
      'Explicit link [deploy](scripts/deploy), [archive](archive.7z), and real file `apps/web/src/App.tsx` still link.',
    ].join('\n\n');

    expect(messageFileReferences(markdown)).toEqual([
      'scripts/deploy',
      'archive.7z',
      'apps/web/src/App.tsx',
    ]);
  });
});
