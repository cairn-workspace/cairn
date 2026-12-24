import { WORKSPACE_FILE_CWD } from '@cairn/shared';
import { describe, expect, test } from 'vitest';
import { computerCall, machine } from '../src/db/schema.js';
import {
  eligibleFileSource,
  type MessageFileSource,
  nativeFileSource,
  publicFileSourceRow,
  resolveFileSource,
  runnerFileSource,
  sameFileSource,
  turnFileSource,
  workspaceFileLinksOf,
} from '../src/services/projects/file-source.js';
import { bootServer } from './helpers.js';

const VALID_WS_A = 'ws_token_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const VALID_WS_B = 'ws_token_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

describe('file-source provenance and authorization', () => {
  test('eligibleFileSource requires non-empty string machineId and workspace', () => {
    expect(
      eligibleFileSource({
        stepId: 'step-1',
        machineId: 'm-1',
        generation: 1000,
        workspace: VALID_WS_A,
      }),
    ).toBe(true);
    expect(eligibleFileSource(null)).toBe(false);
    expect(eligibleFileSource(undefined)).toBe(false);
    expect(
      eligibleFileSource({
        stepId: 'step-1',
        machineId: null,
        generation: 1000,
        workspace: VALID_WS_A,
      }),
    ).toBe(false);
    expect(
      eligibleFileSource({
        stepId: 'step-1',
        machineId: '',
        generation: 1000,
        workspace: VALID_WS_A,
      }),
    ).toBe(false);
    expect(
      eligibleFileSource({
        stepId: 'step-1',
        machineId: 'm-1',
        generation: 1000,
      }),
    ).toBe(false);
    expect(
      eligibleFileSource({
        stepId: 'step-1',
        machineId: 'm-1',
        generation: 1000,
        workspace: '',
      }),
    ).toBe(false);
  });

  test('workspaceFileLinksOf and publicFileSourceRow project links only for eligible assistant rows', () => {
    const source: MessageFileSource = {
      stepId: 'step-1',
      machineId: 'm-1',
      generation: 1000,
      workspace: VALID_WS_A,
    };
    const content = 'Updated src/app.ts and README.md';

    expect(workspaceFileLinksOf(source, content, 'assistant')).toEqual({
      workspaceFileLinks: true,
      workspaceFilePaths: ['src/app.ts', 'README.md'],
    });
    expect(workspaceFileLinksOf(source, content, 'user')).toEqual({});
    expect(workspaceFileLinksOf(source, content, 'system')).toEqual({});
    expect(workspaceFileLinksOf({ ...source, workspace: undefined }, content, 'assistant')).toEqual(
      {},
    );

    const projected = publicFileSourceRow({
      id: 'msg-1',
      role: 'assistant',
      content,
      fileSource: source,
      workspaceFileLinks: false,
      workspaceFilePaths: ['spoofed.txt'],
    });
    expect(projected).toEqual({
      id: 'msg-1',
      role: 'assistant',
      content,
      workspaceFileLinks: true,
      workspaceFilePaths: ['src/app.ts', 'README.md'],
    });
    expect('fileSource' in projected).toBe(false);

    const stripped = publicFileSourceRow({
      id: 'msg-2',
      role: 'user',
      content,
      fileSource: source,
      workspaceFileLinks: true,
      workspaceFilePaths: ['spoofed.txt'],
    });
    expect(stripped).toEqual({
      id: 'msg-2',
      role: 'user',
      content,
    });
    expect('fileSource' in stripped).toBe(false);
    expect('workspaceFileLinks' in stripped).toBe(false);
    expect('workspaceFilePaths' in stripped).toBe(false);
  });

  test('sameFileSource compares nullish and field-level equality strictly', () => {
    const base: MessageFileSource = {
      stepId: 'step-1',
      machineId: 'm-1',
      generation: 1000,
      workspace: VALID_WS_A,
    };

    expect(sameFileSource(null, null)).toBe(true);
    expect(sameFileSource(undefined, null)).toBe(true);
    expect(sameFileSource(null, undefined)).toBe(true);
    expect(sameFileSource(base, null)).toBe(false);
    expect(sameFileSource(null, base)).toBe(false);
    expect(sameFileSource(base, { ...base })).toBe(true);
    expect(sameFileSource(base, { ...base, stepId: 'step-2' })).toBe(false);
    expect(sameFileSource(base, { ...base, machineId: 'm-2' })).toBe(false);
    expect(sameFileSource(base, { ...base, generation: 2000 })).toBe(false);
    expect(sameFileSource(base, { ...base, workspace: VALID_WS_B })).toBe(false);
    expect(
      sameFileSource(
        { stepId: 'step-1', machineId: 'm-1', generation: 1000 },
        { stepId: 'step-1', machineId: 'm-1', generation: 1000, workspace: undefined },
      ),
    ).toBe(true);
  });

  test('resolveFileSource enforces monotonic authority across rewrites', () => {
    const base: MessageFileSource = {
      stepId: 'step-1',
      machineId: 'm-1',
      generation: 1000,
    };
    const refined: MessageFileSource = {
      ...base,
      workspace: VALID_WS_A,
    };

    expect(resolveFileSource(undefined, refined)).toEqual(refined);
    expect(resolveFileSource(undefined, undefined)).toBeNull();
    expect(resolveFileSource(undefined, null)).toBeNull();

    expect(resolveFileSource(null, refined)).toBeNull();
    expect(resolveFileSource(base, null)).toBeNull();
    expect(resolveFileSource(base, undefined)).toBeNull();

    expect(resolveFileSource({ ...base, generation: null }, refined)).toBeNull();
    expect(resolveFileSource(base, { ...refined, stepId: 'step-2' })).toBeNull();
    expect(resolveFileSource(base, { ...refined, generation: 2000 })).toBeNull();

    expect(resolveFileSource(base, refined)).toEqual(refined);
    expect(resolveFileSource({ ...base, machineId: null }, refined)).toEqual(refined);
    expect(resolveFileSource(base, { ...base, machineId: null })).toEqual({
      ...base,
      machineId: null,
    });
    expect(resolveFileSource(base, { ...refined, machineId: 'm-2' })).toBeNull();
  });

  test('runnerFileSource honours workspace only with matching claim generation and valid token', () => {
    expect(
      runnerFileSource(
        { id: 'step-1', claimedAt: 1000, machineId: null },
        { workspace: VALID_WS_A, generation: 1000 },
      ),
    ).toBeNull();

    expect(
      runnerFileSource(
        { id: 'step-1', claimedAt: 1000, machineId: 'm-1' },
        { workspace: VALID_WS_A, generation: 1000 },
      ),
    ).toEqual({
      stepId: 'step-1',
      machineId: 'm-1',
      generation: 1000,
      workspace: VALID_WS_A,
    });

    expect(
      runnerFileSource({ id: 'step-1', claimedAt: 1000, machineId: 'm-1' }, { generation: 1000 }),
    ).toEqual({
      stepId: 'step-1',
      machineId: 'm-1',
      generation: 1000,
    });

    expect(
      runnerFileSource(
        { id: 'step-1', claimedAt: 1000, machineId: 'm-1' },
        { workspace: VALID_WS_A },
      ),
    ).toEqual({
      stepId: 'step-1',
      machineId: 'm-1',
      generation: 1000,
    });

    expect(
      runnerFileSource(
        { id: 'step-1', claimedAt: null, machineId: 'm-1' },
        { workspace: VALID_WS_A, generation: 1000 },
      ),
    ).toEqual({
      stepId: 'step-1',
      machineId: 'm-1',
      generation: null,
    });

    expect(
      runnerFileSource(
        { id: 'step-1', claimedAt: 1000, machineId: 'm-1' },
        { workspace: VALID_WS_A, generation: 999 },
      ),
    ).toEqual({
      stepId: 'step-1',
      machineId: 'm-1',
      generation: 1000,
    });

    expect(
      runnerFileSource(
        { id: 'step-1', claimedAt: 1000, machineId: 'm-1' },
        { workspace: 'too-short', generation: 1000 },
      ),
    ).toEqual({
      stepId: 'step-1',
      machineId: 'm-1',
      generation: 1000,
    });
  });

  test('nativeFileSource and turnFileSource derive workspace provenance from done step-workspace shell calls', () => {
    const s = bootServer();
    s.db
      .insert(machine)
      .values([
        { id: 'm-1', teamId: s.team.id, name: 'runner-1' },
        { id: 'm-2', teamId: s.team.id, name: 'runner-2' },
      ])
      .run();

    const addCall = (input: {
      id: string;
      stepId: string;
      machineId: string;
      tool?: 'user_computer_shell';
      cwd?: string;
      state?: 'done' | 'dispatched';
      workspace?: string | null;
      createdAt?: number;
    }) => {
      s.db
        .insert(computerCall)
        .values({
          id: input.id,
          teamId: s.team.id,
          stepId: input.stepId,
          toolCallId: `tc-${input.id}`,
          machineId: input.machineId,
          tool: input.tool ?? 'user_computer_shell',
          replaySafe: true,
          params: { cwd: input.cwd ?? WORKSPACE_FILE_CWD },
          state: input.state ?? 'done',
          workspace: input.workspace === undefined ? VALID_WS_A : input.workspace,
          deadlineAt: 5000,
          createdAt: input.createdAt ?? 2000,
        })
        .run();
    };

    addCall({ id: 'c-unclaimed', stepId: 'step-unclaimed', machineId: 'm-1', createdAt: 2000 });
    expect(
      nativeFileSource(s.db, { id: 'step-unclaimed', claimedAt: null, machineId: null }),
    ).toEqual({
      stepId: 'step-unclaimed',
      machineId: null,
      generation: null,
    });

    expect(nativeFileSource(s.db, { id: 'step-empty', claimedAt: 1000, machineId: null })).toEqual({
      stepId: 'step-empty',
      machineId: null,
      generation: 1000,
    });

    addCall({ id: 'c-other-cwd', stepId: 'step-cwd', machineId: 'm-1', cwd: '/tmp/other' });
    expect(nativeFileSource(s.db, { id: 'step-cwd', claimedAt: 1000, machineId: null })).toEqual({
      stepId: 'step-cwd',
      machineId: null,
      generation: 1000,
    });

    addCall({
      id: 'c-old-gen',
      stepId: 'step-ok',
      machineId: 'm-2',
      workspace: VALID_WS_B,
      createdAt: 999,
    });
    addCall({
      id: 'c-dispatched',
      stepId: 'step-ok',
      machineId: 'm-2',
      state: 'dispatched',
      workspace: VALID_WS_B,
    });
    addCall({
      id: 'c-non-cwd',
      stepId: 'step-ok',
      machineId: 'm-2',
      cwd: '/tmp',
      workspace: VALID_WS_B,
    });
    addCall({
      id: 'c-ok-1',
      stepId: 'step-ok',
      machineId: 'm-1',
      workspace: VALID_WS_A,
      createdAt: 1000,
    });
    addCall({
      id: 'c-ok-2',
      stepId: 'step-ok',
      machineId: 'm-1',
      workspace: VALID_WS_A,
      createdAt: 1500,
    });
    expect(nativeFileSource(s.db, { id: 'step-ok', claimedAt: 1000, machineId: null })).toEqual({
      stepId: 'step-ok',
      machineId: 'm-1',
      generation: 1000,
      workspace: VALID_WS_A,
    });

    addCall({ id: 'c-null-ws', stepId: 'step-null-ws', machineId: 'm-1', workspace: null });
    expect(
      nativeFileSource(s.db, { id: 'step-null-ws', claimedAt: 1000, machineId: null }),
    ).toEqual({
      stepId: 'step-null-ws',
      machineId: null,
      generation: 1000,
    });

    addCall({ id: 'c-diff-m-1', stepId: 'step-diff-m', machineId: 'm-1', workspace: VALID_WS_A });
    addCall({ id: 'c-diff-m-2', stepId: 'step-diff-m', machineId: 'm-2', workspace: VALID_WS_A });
    expect(nativeFileSource(s.db, { id: 'step-diff-m', claimedAt: 1000, machineId: null })).toEqual(
      {
        stepId: 'step-diff-m',
        machineId: null,
        generation: 1000,
      },
    );

    addCall({ id: 'c-diff-w-1', stepId: 'step-diff-w', machineId: 'm-1', workspace: VALID_WS_A });
    addCall({ id: 'c-diff-w-2', stepId: 'step-diff-w', machineId: 'm-1', workspace: VALID_WS_B });
    expect(nativeFileSource(s.db, { id: 'step-diff-w', claimedAt: 1000, machineId: null })).toEqual(
      {
        stepId: 'step-diff-w',
        machineId: null,
        generation: 1000,
      },
    );

    expect(
      turnFileSource(s.db, { id: 'step-ok', claimedAt: 1000, machineId: null }, 'user'),
    ).toBeNull();
    expect(
      turnFileSource(s.db, { id: 'step-ok', claimedAt: 1000, machineId: null }, 'system'),
    ).toBeNull();
    expect(
      turnFileSource(s.db, { id: 'step-ok', claimedAt: 1000, machineId: null }, 'assistant'),
    ).toEqual({
      stepId: 'step-ok',
      machineId: 'm-1',
      generation: 1000,
      workspace: VALID_WS_A,
    });
    expect(
      turnFileSource(s.db, { id: 'step-runner', claimedAt: 1000, machineId: 'm-2' }, 'assistant', {
        workspace: VALID_WS_B,
        generation: 1000,
      }),
    ).toEqual({
      stepId: 'step-runner',
      machineId: 'm-2',
      generation: 1000,
      workspace: VALID_WS_B,
    });
  });
});
