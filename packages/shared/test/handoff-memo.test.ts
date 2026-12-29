import { describe, expect, test } from 'vitest';
import {
  formatHandoffMemoMarkdown,
  handoffMemoSchema,
  parseHandoffCommand,
} from '../src/protocol/handoff-memo.js';

describe('handoff-memo contract', () => {
  test('parses /handoff slash commands with optional focus and rejects non-commands', () => {
    expect(parseHandoffCommand('/handoff')).toEqual({ isHandoff: true, focus: null });
    expect(parseHandoffCommand('  /HANDOFF   finish OAuth migration  ')).toEqual({
      isHandoff: true,
      focus: 'finish OAuth migration',
    });
    expect(parseHandoffCommand('/handoff\ncontinue tests')).toEqual({
      isHandoff: true,
      focus: 'continue tests',
    });
    expect(parseHandoffCommand('/handoff/subpath')).toBeNull();
    expect(parseHandoffCommand('/handoff-now')).toBeNull();
    expect(parseHandoffCommand('please run /handoff later')).toBeNull();
    expect(parseHandoffCommand('normal message')).toBeNull();
  });

  test('validates structured memo schema and formats compact markdown with clickable backlink and todo links', () => {
    const memo = handoffMemoSchema.parse({
      version: 1,
      sourceThreadId: 'chief-src-123',
      sourceThreadTitle: 'Coordinator',
      sourceThreadHref: '/app?chief=chief-src-123',
      teamId: 'team-1',
      projectId: 'proj-1',
      goal: 'Finish OAuth token refresh migration',
      decisions: ['Use PKCE for native clients', 'Keep refresh tokens encrypted at rest'],
      keyFiles: ['apps/server/src/routes/auth.ts', 'packages/shared/src/auth.ts'],
      openTodos: [
        {
          id: 'todo-42',
          seqNum: 42,
          title: 'Add refresh token rotation tests',
          phase: 'todo',
          projectId: 'proj-1',
        },
      ],
      verificationStatus: 'pnpm typecheck passed; integration tests pending',
      createdAt: 1734768000000,
    });

    const md = formatHandoffMemoMarkdown(memo);
    expect(md).toContain('[Coordinator](/app?chief=chief-src-123)');
    expect(md).toContain('## Goal');
    expect(md).toContain('Finish OAuth token refresh migration');
    expect(md).toContain('## Decisions');
    expect(md).toContain('Use PKCE for native clients');
    expect(md).toContain('## Key Files');
    expect(md).toContain('`apps/server/src/routes/auth.ts`');
    expect(md).toContain('## Open Todos');
    expect(md).toContain('[Add refresh token rotation tests](todo:todo-42)');
    expect(md).toContain('## Verification Status');
    expect(md).toContain('pnpm typecheck passed; integration tests pending');
  });
});
