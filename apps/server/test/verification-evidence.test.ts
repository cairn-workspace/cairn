import type { OarBufferedRecord } from '@cairn/oar-runtime';
import { runVerificationSummarySchema, type TodoRecord } from '@cairn/shared';
import { describe, expect, test } from 'vitest';
import {
  extractVerificationEvidence,
  formatVerificationEvidenceLines,
  hasNativeDeviceVisualVerification,
} from '../src/services/oar/verification-evidence.js';
import {
  completedWakePrompt,
  failedWakePrompt,
} from '../src/services/oar/worker-todo-sync-prompts.js';

function toolRecord(
  seq: number,
  payload: Record<string, unknown>,
  at = 1_700_000_000_000 + seq * 1000,
): OarBufferedRecord {
  return {
    globalSeq: seq,
    oarSeq: seq,
    runEpoch: 1,
    at,
    kind: 'tool',
    payload,
  };
}

describe('verification-evidence', () => {
  test('extracts objective verification commands and real exit codes while ignoring non-verification commands', () => {
    const records: OarBufferedRecord[] = [
      toolRecord(1, {
        callId: 'c0',
        name: 'bash',
        stage: 'started',
        arguments: { command: 'ls -la src/' },
      }),
      toolRecord(2, {
        callId: 'c0',
        name: 'bash',
        stage: 'ended',
        exitCode: 0,
        output: 'index.ts',
      }),
      toolRecord(3, {
        callId: 'c1',
        name: 'bash',
        stage: 'started',
        arguments: { command: 'pnpm vitest run test/auth.test.ts' },
      }),
      toolRecord(4, {
        callId: 'c1',
        name: 'bash',
        stage: 'ended',
        result: 'ok',
        output: { exitCode: 0, stdout: '12 passed' },
      }),
      toolRecord(5, {
        callId: 'c2',
        name: 'shell_exec',
        stage: 'started',
        arguments: { command: 'pnpm typecheck' },
      }),
      toolRecord(6, {
        callId: 'c2',
        name: 'shell_exec',
        stage: 'ended',
        result: 'failed',
        isError: true,
        output: 'error TS2322\nProcess exited with code 2',
      }),
    ];

    const summary = extractVerificationEvidence(records);
    expect(summary).toBeDefined();
    expect(() => runVerificationSummarySchema.parse(summary)).not.toThrow();
    expect(summary?.passedCount).toBe(1);
    expect(summary?.failedCount).toBe(1);
    expect(summary?.unknownCount).toBe(0);
    expect(
      summary?.checks.map((c) => ({ command: c.command, exitCode: c.exitCode, status: c.status })),
    ).toEqual([
      { command: 'pnpm vitest run test/auth.test.ts', exitCode: 0, status: 'passed' },
      { command: 'pnpm typecheck', exitCode: 2, status: 'failed' },
    ]);
  });

  test('never fabricates exit codes when stream omits numeric exitCode', () => {
    const records: OarBufferedRecord[] = [
      toolRecord(1, {
        callId: 'c1',
        name: 'bash',
        stage: 'started',
        arguments: { command: 'pnpm biome check src/' },
      }),
      toolRecord(2, {
        callId: 'c1',
        name: 'bash',
        stage: 'ended',
        result: 'ok',
        output: 'Checked 4 files.',
      }),
      toolRecord(3, {
        callId: 'c2',
        name: 'bash',
        stage: 'started',
        arguments: { command: 'cargo test --workspace' },
      }),
      toolRecord(4, {
        callId: 'c2',
        name: 'bash',
        stage: 'ended',
        isError: true,
        output: 'test result: FAILED.',
      }),
    ];

    const summary = extractVerificationEvidence(records);
    expect(summary?.checks[0]).toMatchObject({
      command: 'pnpm biome check src/',
      exitCode: null,
      status: 'unknown',
    });
    expect(summary?.checks[1]).toMatchObject({
      command: 'cargo test --workspace',
      exitCode: null,
      status: 'failed',
    });
    expect(summary?.passedCount).toBe(0);
    expect(summary?.failedCount).toBe(1);
    expect(summary?.unknownCount).toBe(1);
  });

  test('redacts secrets, clips commands to 160 chars, and caps at 20 checks', () => {
    const longFlags = Array.from({ length: 40 }, (_, i) => `--filter=suite-${i}`).join(' ');
    const secretCmd = `OPENAI_API_KEY=sk-proj-1234567890abcdefghijklmnop pnpm vitest run ${longFlags}`;
    const records: OarBufferedRecord[] = [
      toolRecord(1, {
        callId: 'secret',
        name: 'bash',
        stage: 'ended',
        arguments: { command: secretCmd },
        exitCode: 0,
      }),
    ];
    for (let i = 1; i <= 24; i += 1) {
      records.push(
        toolRecord(i + 1, {
          callId: `c-${i}`,
          name: 'bash',
          stage: 'ended',
          arguments: { command: `pytest tests/test_case_${i}.py` },
          exitCode: 0,
        }),
      );
    }

    const summary = extractVerificationEvidence(records);
    expect(summary?.checks).toHaveLength(20);
    expect(summary?.truncated).toBe(true);
    expect(summary?.checks[0]?.command).toBe('pytest tests/test_case_5.py');
    expect(summary?.checks[19]?.command).toBe('pytest tests/test_case_24.py');

    const single = extractVerificationEvidence([records[0]!]);
    const cmd = single?.checks[0]?.command ?? '';
    expect(cmd.length).toBeLessThanOrEqual(160);
    expect(cmd).not.toContain('sk-proj-1234567890abcdefghijklmnop');
  });

  test('formats verification summary lines into completedWakePrompt and failedWakePrompt', () => {
    const summary = extractVerificationEvidence([
      toolRecord(1, {
        callId: 'v1',
        name: 'bash',
        stage: 'ended',
        arguments: { command: 'pnpm typecheck' },
        exitCode: 0,
      }),
      toolRecord(2, {
        callId: 'v2',
        name: 'bash',
        stage: 'ended',
        arguments: { command: 'pnpm vitest run test/a.test.ts' },
        exitCode: 1,
      }),
    ]);

    const lines = formatVerificationEvidenceLines(summary);
    expect(lines.join('\n')).toContain('passed=1, failed=1, unknown=0');
    expect(lines.join('\n')).toContain('[exit=0] pnpm typecheck');
    expect(lines.join('\n')).toContain('[exit=1] pnpm vitest run test/a.test.ts');

    const todo = {
      id: 'todo-1',
      teamId: 'team-1',
      projectId: null,
      seqNum: 7,
      title: 'Fix auth bug',
      spec: 'Fix auth bug',
      phase: 'done',
      phaseAt: 1000,
      createdAt: 1000,
      updatedAt: 1000,
      hasChanges: false,
    } as never;

    const donePrompt = completedWakePrompt(
      todo,
      'Done.',
      [],
      [],
      'sess-1',
      null,
      null,
      null,
      summary,
    );
    expect(donePrompt).toContain('[exit=0] pnpm typecheck');

    const failPrompt = failedWakePrompt(todo, 'Tests failed', null, null, [], [], summary);
    expect(failPrompt).toContain('[exit=1] pnpm vitest run test/a.test.ts');
  });

  test('recognizes repo-local and external Mac mini/iOS native visual verification commands', () => {
    const headlessOnly = extractVerificationEvidence([
      toolRecord(1, {
        callId: 'h1',
        name: 'bash',
        stage: 'ended',
        arguments: { command: 'nsh test DialogUnifyAndScroll.test.tsx' },
        exitCode: 0,
      }),
    ]);
    expect(headlessOnly?.passedCount).toBe(1);
    expect(hasNativeDeviceVisualVerification(headlessOnly)).toBe(false);

    const nativeFailed = extractVerificationEvidence([
      toolRecord(2, {
        callId: 'm0',
        name: 'bash',
        stage: 'ended',
        arguments: {
          command:
            'node scripts/ops/verify/macmini-nsh-verify.mjs screenshot TaskThreadTab.test.tsx',
        },
        exitCode: 1,
      }),
    ]);
    expect(nativeFailed?.failedCount).toBe(1);
    expect(hasNativeDeviceVisualVerification(nativeFailed)).toBe(false);

    const nativePassed = extractVerificationEvidence([
      toolRecord(3, {
        callId: 'm1',
        name: 'bash',
        stage: 'ended',
        arguments: {
          command:
            'node scripts/ops/verify/macmini-nsh-verify.mjs screenshot DialogUnifyAndScroll.test.tsx',
        },
        exitCode: 0,
      }),
      toolRecord(4, {
        callId: 'm2',
        name: 'bash',
        stage: 'ended',
        arguments: {
          command: '$HOME/cairn-qa/macmini-nsh-record.sh 8019 DialogUnifyAndScroll.test.tsx',
        },
        exitCode: 0,
      }),
    ]);
    expect(nativePassed?.passedCount).toBe(2);
    expect(hasNativeDeviceVisualVerification(nativePassed)).toBe(true);
    expect(formatVerificationEvidenceLines(headlessOnly).join('\n')).not.toContain(
      'nativeVisual=yes',
    );
    expect(formatVerificationEvidenceLines(nativePassed).join('\n')).toContain('nativeVisual=yes');
    expect(formatVerificationEvidenceLines(nativePassed).join('\n')).toContain(
      '[exit=0] node scripts/ops/verify/macmini-nsh-verify.mjs screenshot DialogUnifyAndScroll.test.tsx',
    );
  });

  test('directs transient runtime crashes in failedWakePrompt to auto-retry without interrupting the owner', () => {
    const todo: TodoRecord = {
      id: 'todo-crash',
      teamId: 'team-1',
      projectId: 'proj-1',
      seqNum: 8,
      orderIndex: 0,
      title: 'Add pagination to orders endpoint',
      phase: 'failed',
      hasChanges: false,
      hasPlan: false,
      buildHistory: [],
      latestBuildId: 'sess-crash',
      lastRunAt: null,
      sourceTodo: null,
      createdBy: null,
      ownerId: null,
      sourceBuildId: null,
      sourceKind: null,
      sourceRef: null,
      output: 'code',
      mode: 'execute',
      owner: null,
      spec: 'Add pagination',
      phaseAt: 1,
      archivedAt: null,
      v: 1,
    };

    const runtimeCrashPrompt = failedWakePrompt(
      todo,
      'Runtime exited unexpectedly (exit code 137) before the task reported a result',
    );
    expect(runtimeCrashPrompt).toContain(
      'transient runtime/infrastructure interruption (runtime_exited)',
    );
    expect(runtimeCrashPrompt).toContain('message_task (todoId: "todo-crash")');
    expect(runtimeCrashPrompt).toContain('no_action_needed (reason "internal_only")');
    expect(runtimeCrashPrompt).not.toContain('whether they need to decide something');

    const ownerDecisionPrompt = failedWakePrompt(
      todo,
      'Cannot proceed without owner decision: use Redis or SQLite?',
    );
    expect(ownerDecisionPrompt).toContain('whether they need to decide something');
    expect(ownerDecisionPrompt).not.toContain('transient runtime/infrastructure interruption');

    const workspaceBusyPrompt = failedWakePrompt(
      todo,
      'Workspace is busy: another task holds this repository checkout',
    );
    expect(workspaceBusyPrompt).toContain('whether they need to decide something');
    expect(workspaceBusyPrompt).not.toContain('transient runtime/infrastructure interruption');
  });
});
