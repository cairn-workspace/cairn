import type { StreamRecord, TodoRecord } from '@cairn/shared';
import { describe, expect, test } from 'vitest';
import {
  extractExitCode,
  extractVerificationSummary,
  formatVerificationEvidenceLine,
  isVerificationCommand,
  VERIFICATION_CHECKS_MAX,
  VERIFICATION_COMMAND_MAX_CHARS,
} from '../src/services/oar/verification-evidence.js';
import { completedWakePrompt } from '../src/services/oar/worker-todo-sync-prompts.js';

function toolRecord(seq: number, payload: Record<string, unknown>, at = 1_000 + seq): StreamRecord {
  return {
    sessionId: 'sess-1',
    globalSeq: seq,
    runEpoch: 1,
    oarSeq: seq,
    at,
    kind: 'tool',
    payload,
  };
}

describe('verification evidence capture', () => {
  test('isVerificationCommand matches verification commands and skips ordinary shell commands', () => {
    expect(isVerificationCommand('pnpm test')).toBe(true);
    expect(isVerificationCommand('pnpm exec vitest run foo.test.ts')).toBe(true);
    expect(isVerificationCommand('pnpm typecheck && pnpm build')).toBe(true);
    expect(isVerificationCommand('node --test scripts/gates/eval-cli-only-gate.test.mjs')).toBe(
      true,
    );
    expect(isVerificationCommand('cargo test --workspace')).toBe(true);
    expect(isVerificationCommand('nsh check')).toBe(true);
    expect(isVerificationCommand('git status')).toBe(false);
    expect(isVerificationCommand('ls -la')).toBe(false);
    expect(isVerificationCommand('cat README.md')).toBe(false);
  });

  test('extractExitCode parses explicit codes and returns null when absent (never fabricates)', () => {
    expect(extractExitCode({ exitCode: 0 })).toBe(0);
    expect(extractExitCode({ exit_code: 2 })).toBe(2);
    expect(extractExitCode({ result: { exitCode: 1 } })).toBe(1);
    expect(extractExitCode({ output: 'Process exited with code 127' })).toBe(127);
    expect(extractExitCode({ output: 'EXIT_CODE=3' })).toBe(3);
    expect(extractExitCode({ output: 'all tests passed' })).toBe(null);
    expect(extractExitCode({ result: 'ok', output: 'done' })).toBe(null);
  });

  test('extractVerificationSummary pairs start/end, redacts secrets, clips to 160 chars, and caps at 20', () => {
    const fakeToken = ['sk', '1234567890abcdef1234567890'].join('-');
    const records: StreamRecord[] = [
      toolRecord(1, {
        callId: 'c1',
        stage: 'started',
        name: 'run_command',
        input: { command: `API_KEY=${fakeToken} pnpm test` },
      }),
      toolRecord(2, {
        callId: 'c1',
        stage: 'ended',
        name: 'run_command',
        exitCode: 0,
        output: 'ok',
      }),
      toolRecord(3, {
        callId: 'c2',
        stage: 'started',
        name: 'run_command',
        input: { command: `pnpm exec vitest run ${'a'.repeat(220)}.test.ts` },
      }),
      toolRecord(4, {
        callId: 'c2',
        stage: 'ended',
        name: 'run_command',
        exitCode: 1,
        output: 'failed',
      }),
      toolRecord(5, {
        callId: 'c3',
        stage: 'ended',
        name: 'run_command',
        input: { command: 'pnpm lint' },
        output: 'completed with no exit code reported',
      }),
      toolRecord(6, {
        callId: 'c4',
        stage: 'ended',
        name: 'run_command',
        input: { command: 'git status' },
        exitCode: 0,
      }),
    ];

    const summary = extractVerificationSummary(records);
    expect(summary.total).toBe(3);
    expect(summary.passed).toBe(1);
    expect(summary.failed).toBe(1);
    expect(summary.unknown).toBe(1);
    expect(summary.truncated).toBe(false);
    expect(summary.checks[0]?.command).not.toContain(fakeToken);
    expect(Array.from(summary.checks[1]?.command ?? '').length).toBeLessThanOrEqual(
      VERIFICATION_COMMAND_MAX_CHARS + 1,
    );
    expect(summary.checks[2]?.exitCode).toBe(null);

    const many: StreamRecord[] = [];
    for (let i = 0; i < 25; i += 1) {
      many.push(
        toolRecord(10 + i, {
          callId: `m-${i}`,
          stage: 'ended',
          name: 'run_command',
          input: { command: `pnpm test --shard=${i}` },
          exitCode: 0,
        }),
      );
    }
    const capped = extractVerificationSummary(many);
    expect(capped.truncated).toBe(true);
    expect(capped.checks).toHaveLength(VERIFICATION_CHECKS_MAX);
    expect(capped.total).toBe(VERIFICATION_CHECKS_MAX);
  });

  test('formatVerificationEvidenceLine and completedWakePrompt include objective evidence when present', () => {
    expect(formatVerificationEvidenceLine(null)).toBe(null);
    const summary = extractVerificationSummary([
      toolRecord(1, {
        callId: 'c1',
        stage: 'ended',
        name: 'run_command',
        input: { command: 'pnpm typecheck' },
        exitCode: 0,
      }),
    ]);
    const line = formatVerificationEvidenceLine(summary);
    expect(line).toContain('客观验证证据：共 1 条（通过 1，失败 0，未知 0）');
    expect(line).toContain('`pnpm typecheck` (exit 0)');

    const todo: TodoRecord = {
      id: 'todo-1',
      seqNum: 42,
      teamId: 'team-1',
      projectId: 'proj-1',
      title: 'Fix ledger',
      spec: 'Ensure messages are not clobbered',
      phase: 'done',
      phaseAt: 1_000,
      lastRunAt: 1_000,
      createdAt: 1_000,
      archivedAt: null,
      latestBuildId: 'sess-1',
      hasChanges: true,
      v: 1,
      origin: 'owner',
      parentTodoId: null,
      request: null,
    } as unknown as TodoRecord;
    const withEvidence = completedWakePrompt(
      todo,
      'done',
      [],
      [],
      'sess-1',
      null,
      null,
      null,
      summary,
    );
    expect(withEvidence).toContain('客观验证证据：共 1 条（通过 1，失败 0，未知 0）');

    const withoutEvidence = completedWakePrompt(todo, 'done', [], [], 'sess-1', null, null, null);
    expect(withoutEvidence).not.toContain('客观验证证据：');
  });
});
