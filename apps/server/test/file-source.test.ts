import { describe, expect, test } from 'vitest';
import {
  eligibleFileSource,
  type MessageFileSource,
  publicFileSourceRow,
  resolveFileSource,
  sameFileSource,
  workspaceFileLinksOf,
} from '../src/services/projects/file-source.js';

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
});
