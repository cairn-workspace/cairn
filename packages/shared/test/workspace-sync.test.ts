import { describe, expect, it } from 'vitest';
import {
  isSafeWorkspaceSyncPath,
  WIP_BUNDLE_MAX_BYTES,
  WORKSPACE_SYNC_MAX_FILE_BYTES,
  wipBundleMetaSchema,
  workspaceSyncFileEntrySchema,
} from '../src/protocol/workspace-sync.js';

describe('protocol/workspace-sync', () => {
  it('validates safe relative sync paths and rejects traversal, absolute, drive, and control paths', () => {
    expect(isSafeWorkspaceSyncPath('src/index.ts')).toBe(true);
    expect(isSafeWorkspaceSyncPath('.env.example')).toBe(true);
    expect(isSafeWorkspaceSyncPath('')).toBe(false);
    expect(isSafeWorkspaceSyncPath('a'.repeat(1025))).toBe(false);
    expect(isSafeWorkspaceSyncPath('/etc/passwd')).toBe(false);
    expect(isSafeWorkspaceSyncPath('src\\file.ts')).toBe(false);
    expect(isSafeWorkspaceSyncPath('C:/secret.txt')).toBe(false);
    expect(isSafeWorkspaceSyncPath('a/\0b')).toBe(false);
    expect(isSafeWorkspaceSyncPath('a//b')).toBe(false);
    expect(isSafeWorkspaceSyncPath('./a')).toBe(false);
    expect(isSafeWorkspaceSyncPath('a/../b')).toBe(false);
  });

  it('enforces strict schemas, digest/sha formats, and byte limits', () => {
    const validSha256 = 'a'.repeat(64);
    expect(
      workspaceSyncFileEntrySchema.safeParse({
        path: 'src/app.ts',
        sha256: validSha256,
        sizeBytes: WORKSPACE_SYNC_MAX_FILE_BYTES,
        mtimeMs: 123,
      }).success,
    ).toBe(true);
    expect(
      workspaceSyncFileEntrySchema.safeParse({
        path: 'src/app.ts',
        sha256: 'A'.repeat(64),
        sizeBytes: 10,
        mtimeMs: 123,
      }).success,
    ).toBe(false);
    expect(
      workspaceSyncFileEntrySchema.safeParse({
        path: 'src/app.ts',
        sha256: validSha256,
        sizeBytes: WORKSPACE_SYNC_MAX_FILE_BYTES + 1,
        mtimeMs: 123,
      }).success,
    ).toBe(false);
    expect(
      workspaceSyncFileEntrySchema.safeParse({
        path: 'src/app.ts',
        sha256: validSha256,
        sizeBytes: 10,
        mtimeMs: 123,
        extra: true,
      }).success,
    ).toBe(false);

    expect(
      wipBundleMetaSchema.safeParse({
        version: 1,
        updatedAt: 1000,
        updatedByMachineId: 'm1',
        headSha: 'f'.repeat(40),
        baseSha: null,
        hasWipCommit: true,
        bundleSizeBytes: WIP_BUNDLE_MAX_BYTES,
      }).success,
    ).toBe(true);
    expect(
      wipBundleMetaSchema.safeParse({
        version: 1,
        updatedAt: 1000,
        updatedByMachineId: null,
        headSha: 'short',
        baseSha: null,
        hasWipCommit: false,
        bundleSizeBytes: 0,
      }).success,
    ).toBe(false);
  });
});
