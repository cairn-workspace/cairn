import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OAR_HARNESS_CONFIG_LOCATIONS } from '@cairn/oar-runtime';
import { afterEach, describe, expect, test } from 'vitest';
import {
  computeLocalSkillsMcpFingerprint,
  ensureRealDirectory,
  errorMessage,
  expandConfigPath,
  fingerprintSkillRoot,
  globalInstructionCandidates,
  hashSkillFiles,
  isEmptyDir,
  isEnoent,
  isHarnessPresent,
  isSymlinkPermissionError,
  isValidSkillSlug,
  probeSymlinkSupport,
  readExistingUtf8,
  readManifest,
  removeStaleFilesInDir,
  safeRealpath,
  sameFsPath,
  sanitizeRelativeSkillPath,
  toDisplayPath,
  toStringRecord,
  writeFileIfChanged,
  writeManifest,
} from '../src/sync/fs-and-hash.js';

const tempDirs: string[] = [];
const makeTempDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'cairn-fs-hash-'));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('skills-mcp-sync/fs-and-hash', () => {
  test('classifies errors, slugs, paths, and hashes', () => {
    const nul = String.fromCharCode(0);
    expect(errorMessage(new Error('boom'))).toBe('boom');
    expect(errorMessage('raw')).toBe('raw');
    expect(isEnoent({ code: 'ENOENT' })).toBe(true);
    expect(isEnoent({ code: 'EACCES' })).toBe(false);
    expect(isEnoent(null)).toBe(false);
    expect(isSymlinkPermissionError({ code: 'EPERM' })).toBe(true);
    expect(isSymlinkPermissionError({ code: 'EACCES' })).toBe(true);
    expect(isSymlinkPermissionError({ code: 'ENOENT' })).toBe(false);
    expect(isSymlinkPermissionError(null)).toBe(false);

    expect(isValidSkillSlug('my-skill')).toBe(true);
    expect(isValidSkillSlug('')).toBe(false);
    expect(isValidSkillSlug('.')).toBe(false);
    expect(isValidSkillSlug('..')).toBe(false);
    expect(isValidSkillSlug('a/b')).toBe(false);
    expect(isValidSkillSlug('a\\b')).toBe(false);
    expect(isValidSkillSlug(`a${nul}b`)).toBe(false);

    expect(sanitizeRelativeSkillPath('scripts\\run.sh')).toBe('scripts/run.sh');
    expect(sanitizeRelativeSkillPath('')).toBeNull();
    expect(sanitizeRelativeSkillPath(`a${nul}b`)).toBeNull();
    expect(sanitizeRelativeSkillPath('/etc/passwd')).toBeNull();
    expect(sanitizeRelativeSkillPath('C:\\Windows\\cmd.exe')).toBeNull();
    expect(sanitizeRelativeSkillPath('a/../b')).toBeNull();
    expect(sanitizeRelativeSkillPath('./a')).toBeNull();
    expect(sanitizeRelativeSkillPath('a//b')).toBeNull();

    const a = { path: 'SKILL.md', content: '# A' };
    const b = { path: 'run.sh', content: 'echo hi', executable: true };
    const bNoExec = { path: 'run.sh', content: 'echo hi', executable: false };
    expect(hashSkillFiles([a, b])).toBe(hashSkillFiles([b, a]));
    expect(hashSkillFiles([a, b])).not.toBe(hashSkillFiles([a, bNoExec]));

    const home = '/tmp/fake-home';
    expect(toDisplayPath(home, home)).toBe('~');
    expect(toDisplayPath('/tmp/fake-home/sub/file.md', home)).toBe('~/sub/file.md');
    expect(toDisplayPath('/var/other/file.md', home)).toBe('/var/other/file.md');
    expect(expandConfigPath('~/skills', home)).toBe(join(home, 'skills'));
    expect(expandConfigPath('.agents/skills', home)).toBeNull();
    expect(expandConfigPath('.agents/skills', home, '/tmp/proj')).toBe('/tmp/proj/.agents/skills');
    expect(sameFsPath('/tmp/A', '/tmp/a', 'linux')).toBe(false);
    expect(sameFsPath('/tmp/A', '/tmp/a', 'win32')).toBe(true);
    expect(sameFsPath('/tmp/a', '/tmp/a', 'linux')).toBe(true);
  });

  test('manages files, real directories, stale cleanup, symlinks, manifests, and fingerprints', () => {
    const root = makeTempDir();
    const nested = join(root, 'a', 'b.txt');
    expect(readExistingUtf8(nested)).toBeUndefined();
    writeFileIfChanged(nested, 'hello', 0o755);
    expect(readExistingUtf8(nested)).toBe('hello');
    writeFileIfChanged(nested, 'hello', 0o644);
    expect(statSync(nested).mode & 0o777).toBe(0o644);

    const empty = join(root, 'empty-dir');
    mkdirSync(empty);
    expect(isEmptyDir(empty)).toBe(true);
    expect(isEmptyDir(join(root, 'missing'))).toBe(false);

    const target = join(root, 'real-dir');
    ensureRealDirectory(target);
    expect(lstatSync(target).isDirectory()).toBe(true);

    const linkTarget = join(root, 'link-target');
    mkdirSync(linkTarget);
    const symDir = join(root, 'sym-dir');
    symlinkSync(linkTarget, symDir);
    ensureRealDirectory(symDir);
    expect(lstatSync(symDir).isSymbolicLink()).toBe(false);
    expect(lstatSync(symDir).isDirectory()).toBe(true);

    const regularFile = join(root, 'file-not-dir');
    writeFileSync(regularFile, 'x', 'utf8');
    expect(() => ensureRealDirectory(regularFile)).toThrow(/not a directory/);

    const staleRoot = join(root, 'stale');
    mkdirSync(join(staleRoot, 'keep-sub'), { recursive: true });
    mkdirSync(join(staleRoot, 'drop-sub'), { recursive: true });
    writeFileSync(join(staleRoot, 'keep-sub', 'keep.md'), 'ok', 'utf8');
    writeFileSync(join(staleRoot, 'drop-sub', 'old.md'), 'old', 'utf8');
    symlinkSync(regularFile, join(staleRoot, 'stray-link'));
    removeStaleFilesInDir(staleRoot, new Set(['keep-sub/keep.md']));
    expect(existsSync(join(staleRoot, 'keep-sub', 'keep.md'))).toBe(true);
    expect(existsSync(join(staleRoot, 'drop-sub'))).toBe(false);
    expect(existsSync(join(staleRoot, 'stray-link'))).toBe(false);

    expect(safeRealpath(staleRoot)).toBeTruthy();
    expect(safeRealpath(join(root, 'does-not-exist'))).toBeNull();

    const home = makeTempDir();
    expect(probeSymlinkSupport(home, symlinkSync)).toBe(true);
    expect(
      probeSymlinkSupport(home, () => {
        throw Object.assign(new Error('denied'), { code: 'EPERM' });
      }),
    ).toBe(false);
    expect(
      probeSymlinkSupport(home, () => {
        throw new Error('other');
      }),
    ).toBe(true);

    expect(toStringRecord(null)).toBeUndefined();
    expect(toStringRecord({ a: 1 })).toBeUndefined();
    expect(toStringRecord({ a: '1', b: 2 })).toEqual({ a: '1' });

    expect(readManifest(home)).toEqual({ skillSlugs: [], mcpNames: [] });
    writeManifest(home, {
      skillSlugs: ['alpha'],
      mcpNames: ['beta'],
      skillHashes: { alpha: 'abc' },
      globalInstructionsBaseHash: 'hash-1',
    });
    expect(readManifest(home)).toEqual({
      skillSlugs: ['alpha'],
      mcpNames: ['beta'],
      skillHashes: { alpha: 'abc' },
      globalInstructionsBaseHash: 'hash-1',
    });
    writeFileSync(join(home, '.cairn', 'cairn-sync-manifest.json'), '{bad-json', 'utf8');
    expect(readManifest(home)).toEqual({ skillSlugs: [], mcpNames: [] });

    const loc = OAR_HARNESS_CONFIG_LOCATIONS.claude;
    expect(isHarnessPresent(loc, home)).toBe(false);
    mkdirSync(join(home, '.claude', 'skills', 's1'), { recursive: true });
    writeFileSync(join(home, '.claude', 'skills', 's1', 'SKILL.md'), '# S1', 'utf8');
    expect(isHarnessPresent(loc, home)).toBe(true);

    const entries: string[] = [];
    fingerprintSkillRoot(join(home, '.claude', 'skills'), entries);
    expect(entries.some((e) => e.includes('SKILL.md'))).toBe(true);
    expect(globalInstructionCandidates(home, ['claude']).length).toBeGreaterThan(0);

    const fp1 = computeLocalSkillsMcpFingerprint({ homeDir: home, harnesses: ['claude'] });
    writeFileSync(join(home, '.claude', 'skills', 's1', 'SKILL.md'), '# S1 updated', 'utf8');
    const fp2 = computeLocalSkillsMcpFingerprint({ homeDir: home, harnesses: ['claude'] });
    expect(fp1).not.toBe(fp2);

    const proj = makeTempDir();
    mkdirSync(join(proj, '.claude', 'skills', 'proj-only'), { recursive: true });
    writeFileSync(join(proj, '.claude', 'skills', 'proj-only', 'SKILL.md'), '# Proj v1', 'utf8');
    const fpProj1 = computeLocalSkillsMcpFingerprint({
      homeDir: home,
      projectDir: proj,
      harnesses: ['claude'],
    });
    writeFileSync(
      join(proj, '.claude', 'skills', 'proj-only', 'SKILL.md'),
      '# Proj v2, longer',
      'utf8',
    );
    const fpProj2 = computeLocalSkillsMcpFingerprint({
      homeDir: home,
      projectDir: proj,
      harnesses: ['claude'],
    });
    expect(fpProj1).not.toBe(fpProj2);

    const projShared = makeTempDir();
    mkdirSync(join(projShared, '.agents', 'skills', 'shared-one'), { recursive: true });
    writeFileSync(
      join(projShared, '.agents', 'skills', 'shared-one', 'SKILL.md'),
      '# Shared',
      'utf8',
    );
    const fpShared1 = computeLocalSkillsMcpFingerprint({
      homeDir: home,
      projectDir: projShared,
      harnesses: ['claude', 'antigravity'],
    });
    mkdirSync(join(projShared, '.claude'), { recursive: true });
    symlinkSync(join(projShared, '.agents', 'skills'), join(projShared, '.claude', 'skills'));
    const fpShared2 = computeLocalSkillsMcpFingerprint({
      homeDir: home,
      projectDir: projShared,
      harnesses: ['claude', 'antigravity'],
    });
    expect(fpShared2).toBe(fpShared1);
  });
});
