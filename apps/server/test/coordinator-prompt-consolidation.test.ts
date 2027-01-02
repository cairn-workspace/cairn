import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import {
  coordinatorAccountsExhaustedMessage,
  formatCoordinatorColdStartHandoff,
  formatCoordinatorHandoffSummary,
  formatCoordinatorMemoryTail,
  formatCoordinatorTeamSkillsCatalog,
  formatCoordinatorToolsChangedNotice,
  withCoordinatorHandoff,
} from '../src/prompts/coordinator.js';
import { formatCoordinatorWakeTurnPrompt } from '../src/prompts/coordinator-wakes.js';
import {
  formatToolsChangedNotice,
  formatTurnPrompt,
  withHandoff,
} from '../src/runtime/coordinator/oar-coordinator-supervisor/prompts.js';

describe('coordinator prompt SSOT consolidation', () => {
  test('supervisor prompt helpers preserve byte-identical formatting from apps/server/src/prompts', () => {
    expect(
      coordinatorAccountsExhaustedMessage({
        kind: 'exhausted',
        retryAt: null,
        pausedAlternatives: false,
      }),
    ).toBe('Coordinator quota exhausted on every account');
    expect(
      coordinatorAccountsExhaustedMessage({
        kind: 'exhausted',
        retryAt: 1_800_000_000_000,
        pausedAlternatives: true,
      }),
    ).toContain(
      'Coordinator quota exhausted on the active account and the other accounts are paused; next usable at ',
    );

    expect(formatCoordinatorHandoffSummary([])).toBeNull();
    expect(formatCoordinatorHandoffSummary(['User: hi', 'Assistant: ok'])).toBe(
      '[Conversation handoff summary — prior turns before runtime session refresh]\nUser: hi\nAssistant: ok\n[End handoff summary]',
    );

    expect(
      formatCoordinatorColdStartHandoff({ state: null, earlier: null, summary: null }),
    ).toBeNull();
    expect(
      formatCoordinatorColdStartHandoff({
        state: 'tasks=1',
        earlier: 'prior summary',
        summary: '[Conversation handoff summary]',
      }),
    ).toBe(
      '[Coordinator state at handoff]\ntasks=1\n\n[Summary of the earlier conversation]\nprior summary\n\n[Conversation handoff summary]',
    );

    expect(withHandoff(null, 'hello')).toBe('hello');
    expect(withHandoff('HANDOFF', 'hello')).toBe(withCoordinatorHandoff('HANDOFF', 'hello'));
    expect(withHandoff('HANDOFF', 'hello')).toBe('HANDOFF\n\n[Current message]\nhello');

    expect(formatToolsChangedNotice(null, ['a'])).toBeNull();
    expect(formatToolsChangedNotice(['a'], ['a'])).toBeNull();
    expect(formatToolsChangedNotice(['a'], ['b'])).toBe(
      formatCoordinatorToolsChangedNotice(['a'], ['b']),
    );
    expect(formatToolsChangedNotice(['a'], ['b'])).toBe(
      '[Tools updated] Newly available (1): b; Removed (1): a. Rely on current tool definitions rather than earlier turns about missing capabilities.',
    );

    const manyTools = Array.from({ length: 14 }, (_, idx) => `t${idx}`);
    expect(formatCoordinatorToolsChangedNotice([], manyTools)).toContain(', ...');
    expect(formatCoordinatorToolsChangedNotice(manyTools, [])).toContain(', ...');

    expect(formatCoordinatorTeamSkillsCatalog([])).toBe('');
    expect(
      formatCoordinatorTeamSkillsCatalog([
        { id: 'deploy', summary: 'Deploy steps' },
        { id: 'bare', summary: '' },
      ]),
    ).toContain('- `skill://deploy/SKILL.md`: Deploy steps\n- `skill://bare/SKILL.md`');

    expect(formatCoordinatorMemoryTail([])).toBeNull();
    expect(
      formatCoordinatorMemoryTail([
        { title: 'Team Memory (MEMORY.md)', content: 'prefer concise' },
        { title: 'Project Memory (MEMORY.md)', content: '' },
      ]),
    ).toContain('(now empty or deleted — drop the session-start copy of this entry)');

    expect(formatTurnPrompt({ kind: 'user', prompt: 'ping' } as never)).toBe('ping');
    expect(formatTurnPrompt({ kind: 'ask_user_followup', prompt: 'yes' } as never)).toBe(
      '[ask_user_followup]\nyes',
    );
    expect(formatTurnPrompt({ kind: 'automation_wake', prompt: 'nightly green' } as never)).toBe(
      formatCoordinatorWakeTurnPrompt({ kind: 'automation_wake', prompt: 'nightly green' }),
    );
    expect(
      formatTurnPrompt({ kind: 'worker_completion', prompt: 'task finished' } as never),
    ).toContain('[worker_completion]\ntask finished\n');
  });

  test('oar-coordinator-supervisor/prompts.ts keeps zero inline prompt template literals', () => {
    const supervisorFile = readFileSync(
      join(import.meta.dirname, '../src/runtime/coordinator/oar-coordinator-supervisor/prompts.ts'),
      'utf8',
    );
    for (const forbiddenLiteral of [
      '[Conversation handoff summary',
      '[Coordinator state at handoff]',
      '[worker_completion]',
      '[automation_wake]',
      '[Tools updated]',
      '[Memory update —',
      'Coordinator quota exhausted on',
    ]) {
      expect(supervisorFile).not.toContain(forbiddenLiteral);
    }
  });
});
