import { describe, expect, test } from 'vitest';
import { messageFileReferences } from '../src/services/message-file-references.js';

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
});
