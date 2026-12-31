import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import {
  adoptCredentialProfile,
  createCredentialProfile,
  readRegularCredentialFile,
  reapCredentialProfiles,
} from '../src/node/credential-profile.js';
import { processStartTime } from '../src/node/parent-watch.js';

const disposables: string[] = [];
const makeTempDir = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  disposables.push(dir);
  return dir;
};

afterEach(() => {
  while (disposables.length > 0) {
    const dir = disposables.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('readRegularCredentialFile', () => {
  test('returns null for missing paths, directories, and symlinks', () => {
    const dir = makeTempDir('cairn-cred-read-');
    const regular = join(dir, 'secret.json');
    const link = join(dir, 'secret-link.json');
    writeFileSync(regular, '{"token":"ok"}', 'utf8');
    symlinkSync(regular, link);

    expect(readRegularCredentialFile(join(dir, 'missing.json'))).toBeNull();
    expect(readRegularCredentialFile(dir)).toBeNull();
    expect(readRegularCredentialFile(link)).toBeNull();
    expect(readRegularCredentialFile(regular)).toBe('{"token":"ok"}');
  });

  test('enforces the 1_000_000 byte ceiling and singleLink option', () => {
    const dir = makeTempDir('cairn-cred-bounds-');
    const atLimit = join(dir, 'at-limit.txt');
    const overLimit = join(dir, 'over-limit.txt');
    const hardSource = join(dir, 'hard-a.txt');
    writeFileSync(atLimit, 'a'.repeat(1_000_000), 'utf8');
    writeFileSync(overLimit, 'b'.repeat(1_000_001), 'utf8');
    writeFileSync(hardSource, 'shared-secret', 'utf8');
    linkSync(hardSource, join(dir, 'hard-b.txt'));

    expect(readRegularCredentialFile(atLimit)?.length).toBe(1_000_000);
    expect(readRegularCredentialFile(overLimit)).toBeNull();
    expect(readRegularCredentialFile(hardSource)).toBe('shared-secret');
    expect(readRegularCredentialFile(hardSource, { singleLink: false })).toBe('shared-secret');
    expect(readRegularCredentialFile(hardSource, { singleLink: true })).toBeNull();
  });
});

describe.skipIf(process.platform === 'win32')('credential profiles', () => {
  test('creates private layout, enforces readCredential boundaries, and cleans up', () => {
    const appData = makeTempDir('cairn-cred-appdata-');
    const profile = createCredentialProfile(appData);
    const profileDir = dirname(profile.home);

    expect(profile.env).toEqual({
      HOME: profile.home,
      USERPROFILE: profile.home,
      XDG_CONFIG_HOME: join(profile.home, '.config'),
      XDG_DATA_HOME: join(profile.home, '.local', 'share'),
      XDG_CACHE_HOME: join(profile.home, '.cache'),
      XDG_STATE_HOME: join(profile.home, '.local', 'state'),
    });

    const owner = JSON.parse(readFileSync(join(profileDir, 'owner.json'), 'utf8')) as {
      pid: number;
      startTime: string;
      startTimeVersion: number;
    };
    expect(owner).toEqual({
      pid: process.pid,
      startTime: processStartTime(process.pid),
      startTimeVersion: 1,
    });

    const secretPath = join(profile.home, 'auth.json');
    const symlinkInside = join(profile.home, 'alias.json');
    const hardlinkBase = join(profile.home, 'hard1.json');
    writeFileSync(secretPath, '{"apiKey":"abc"}', 'utf8');
    symlinkSync(secretPath, symlinkInside);
    writeFileSync(hardlinkBase, '{"dup":true}', 'utf8');
    linkSync(hardlinkBase, join(profile.home, 'hard2.json'));

    expect(profile.readCredential(secretPath, true)).toBe('{"apiKey":"abc"}');
    expect(profile.readCredential(secretPath, false)).toBeNull();
    expect(profile.readCredential('auth.json', true)).toBeNull();
    expect(profile.readCredential(profile.home, true)).toBeNull();
    expect(profile.readCredential(join(profileDir, 'owner.json'), true)).toBeNull();
    expect(profile.readCredential(join(profile.home, '..', 'owner.json'), true)).toBeNull();
    expect(profile.readCredential(symlinkInside, true)).toBeNull();
    expect(profile.readCredential(hardlinkBase, true)).toBeNull();
    expect(profile.readCredential(join(profile.home, 'missing.json'), true)).toBeNull();

    profile.cleanup();
    expect(existsSync(profileDir)).toBe(false);
  });

  test('rejects non-private root, validates adoptCredentialProfile, and reaps stale profiles', () => {
    const permAppData = makeTempDir('cairn-cred-perm-');
    const badRoot = join(permAppData, 'credential-profiles');
    mkdirSync(badRoot, { mode: 0o755 });
    chmodSync(badRoot, 0o755);
    expect(() => createCredentialProfile(permAppData)).toThrow(
      'Credential profile directory is not private',
    );

    const appData = makeTempDir('cairn-cred-adopt-');
    const profile = createCredentialProfile(appData);
    const profileDir = dirname(profile.home);
    const root = dirname(profileDir);

    expect(() => adoptCredentialProfile(join(profileDir, 'not-home'), process.pid)).toThrow(
      'Invalid credential profile',
    );
    expect(() => adoptCredentialProfile(join(root, 'bad-name', 'home'), process.pid)).toThrow(
      'Invalid credential profile',
    );
    expect(() =>
      adoptCredentialProfile(
        join(appData, 'other-root', 'profile-123-abcdef', 'home'),
        process.pid,
      ),
    ).toThrow('Invalid credential profile');
    expect(() => adoptCredentialProfile(profile.home, process.pid + 1)).toThrow(
      'Invalid credential profile parent',
    );

    const adoptedCleanup = adoptCredentialProfile(profile.home, process.pid);
    expect(existsSync(join(profileDir, 'worker-owner.json'))).toBe(false);

    chmodSync(profile.home, 0o755);
    expect(() => adoptCredentialProfile(profile.home, process.pid)).toThrow(
      'Credential profile directory is not private',
    );
    chmodSync(profile.home, 0o700);

    writeFileSync(
      join(profileDir, 'owner.json'),
      JSON.stringify({ pid: process.pid, startTime: 'wrong-start', startTimeVersion: 1 }),
    );
    expect(() => adoptCredentialProfile(profile.home, process.pid)).toThrow(
      'Invalid credential profile parent',
    );
    writeFileSync(
      join(profileDir, 'owner.json'),
      JSON.stringify({
        pid: process.pid,
        startTime: processStartTime(process.pid),
        startTimeVersion: 99,
      }),
    );
    expect(() => adoptCredentialProfile(profile.home, process.pid)).toThrow(
      'Invalid credential profile parent',
    );

    const deadPidDir = join(root, 'profile-99999999-abc123');
    const reusedPidDir = join(root, `profile-${process.pid}-xyz789`);
    const detUnownedDir = join(root, 'antigravity-oauth-0123456789ab');
    const detLiveDir = join(root, 'antigravity-oauth-fedcba987654');
    const unrelatedDir = join(root, 'keep-me');
    const unrelatedFile = join(root, 'note.txt');

    mkdirSync(deadPidDir, { mode: 0o700 });
    mkdirSync(reusedPidDir, { mode: 0o700 });
    writeFileSync(
      join(reusedPidDir, 'owner.json'),
      JSON.stringify({ pid: process.pid, startTime: '0', startTimeVersion: 1 }),
      { mode: 0o600 },
    );
    mkdirSync(detUnownedDir, { mode: 0o700 });
    mkdirSync(detLiveDir, { mode: 0o700 });
    writeFileSync(
      join(detLiveDir, 'owner.json'),
      JSON.stringify({
        pid: process.pid,
        startTime: processStartTime(process.pid),
        startTimeVersion: 1,
      }),
      { mode: 0o600 },
    );
    mkdirSync(unrelatedDir, { mode: 0o700 });
    writeFileSync(unrelatedFile, 'keep', 'utf8');

    reapCredentialProfiles(appData);

    expect(existsSync(deadPidDir)).toBe(false);
    expect(existsSync(reusedPidDir)).toBe(false);
    expect(existsSync(detUnownedDir)).toBe(false);
    expect(existsSync(detLiveDir)).toBe(true);
    expect(existsSync(unrelatedDir)).toBe(true);
    expect(existsSync(unrelatedFile)).toBe(true);

    adoptedCleanup();
    expect(existsSync(profileDir)).toBe(false);
  });
});
