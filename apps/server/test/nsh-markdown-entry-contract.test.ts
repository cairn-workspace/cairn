import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, test } from 'vitest';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');

describe('nsh conversation markdown single-source contract', () => {
  test('every conversation message entry routes through the single Markdown source', () => {
    const entries = [
      'apps/nsh/src/features/conversation/ConversationSurface.tsx',
      'apps/nsh/src/features/conversation/ConversationMessageParts.tsx',
      'apps/nsh/src/features/conversation/WorkTrace.tsx',
      'apps/nsh/src/features/conversation/TranscriptList.tsx',
      'apps/nsh/src/features/conversation/ReplyUi.tsx',
      'apps/nsh/src/features/shell/StageCoordinatorPortal.tsx',
      'apps/nsh/src/features/shell/WelcomeScene.tsx',
    ];
    for (const rel of entries) {
      const src = readFileSync(resolve(REPO_ROOT, rel), 'utf8');
      expect(src, `${rel} must not use raw <TextView>`).not.toMatch(/<TextView(?=\s|>|\/|$)/);
      expect(src, `${rel} must route through shared Markdown renderer`).toMatch(
        /AssistantReply|LiveReply|FindableText|MarkdownBody/,
      );
    }
  });
});
