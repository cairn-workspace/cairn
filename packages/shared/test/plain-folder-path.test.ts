import { describe, expect, it } from 'vitest';
import { protectedFolderReason } from '../src/node/plain-folder-path.js';

describe('protectedFolderReason', () => {
  it('rejects relative paths and filesystem root (direct or via symlink)', () => {
    expect(protectedFolderReason('relative/path')).toBe(
      'the working folder must be an absolute path',
    );
    expect(
      protectedFolderReason('/', {
        homeDir: '/home/alice',
        platform: 'linux',
        exists: () => false,
        realpath: (p) => p,
      }),
    ).toBe('cannot use the filesystem root folder');
    expect(
      protectedFolderReason('/var/link-to-root', {
        homeDir: '/home/alice',
        platform: 'linux',
        exists: () => false,
        realpath: (p) => (p === '/var/link-to-root' ? '/' : p),
      }),
    ).toBe('cannot use the filesystem root folder');
  });

  it('rejects home and protected user folders across exact, symlink, and platform casing rules', () => {
    const linuxOpts = {
      homeDir: '/home/alice',
      platform: 'linux' as const,
      exists: (p: string) => p === '/home/alice' || p === '/home/alice/Desktop',
      realpath: (p: string) =>
        p === '/srv/home-link'
          ? '/home/alice'
          : p === '/srv/desktop-link'
            ? '/home/alice/Desktop'
            : p,
    };

    expect(protectedFolderReason('/home/alice', linuxOpts)).toBe('cannot use the home folder');
    expect(protectedFolderReason('/srv/home-link', linuxOpts)).toBe('cannot use the home folder');
    expect(protectedFolderReason('/home/alice/Desktop', linuxOpts)).toBe(
      'cannot use the Desktop folder',
    );
    expect(protectedFolderReason('/srv/desktop-link', linuxOpts)).toBe(
      'cannot use the Desktop folder',
    );
    expect(protectedFolderReason('/home/alice/Documents', linuxOpts)).toBe(
      'cannot use the Documents folder',
    );
    expect(protectedFolderReason('/home/alice/Downloads', linuxOpts)).toBe(
      'cannot use the Downloads folder',
    );
    expect(protectedFolderReason('/home/alice/desktop', linuxOpts)).toBeNull();
    expect(protectedFolderReason('/home/alice/projects/cairn', linuxOpts)).toBeNull();
    expect(protectedFolderReason('/home/alice/Desktop/subproject', linuxOpts)).toBeNull();

    const darwinOpts = {
      homeDir: '/Users/Alice',
      platform: 'darwin' as const,
      exists: () => false,
      realpath: (p: string) => p,
    };
    expect(protectedFolderReason('/users/alice', darwinOpts)).toBe('cannot use the home folder');
    expect(protectedFolderReason('/users/alice/downloads', darwinOpts)).toBe(
      'cannot use the Downloads folder',
    );
  });
});
