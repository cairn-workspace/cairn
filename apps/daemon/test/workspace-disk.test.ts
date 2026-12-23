import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { diskVolumeOf, workspaceDiskReading } from '../src/workspace-disk.js';

describe('the disk that holds the workspaces', () => {
  const dirs: string[] = [];

  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('reads free and total space, the volume and the folder, walking up when the folder does not exist yet', () => {
    const existingTmpDir = mkdtempSync(join(tmpdir(), 'cairn-workspace-disk-'));
    dirs.push(existingTmpDir);
    const workspaces = join(existingTmpDir, 'not-yet-created', 'workspaces');

    const reading = workspaceDiskReading(workspaces);

    expect(reading?.freeMb).toBeGreaterThan(0);
    expect(reading?.location?.totalMb).toBeGreaterThanOrEqual(
      reading?.freeMb ?? Number.POSITIVE_INFINITY,
    );
    expect(reading?.location?.volume).toBe(
      diskVolumeOf(existingTmpDir, process.platform, (path) => {
        try {
          return statSync(path).dev;
        } catch {
          return undefined;
        }
      }),
    );
    expect(reading?.location?.path).toBe(resolve(workspaces));
  });

  test('on Windows the volume is the drive letter or network share the folder is on', () => {
    const noDev = () => undefined;
    expect(
      diskVolumeOf(
        'C:\\Users\\ian\\AppData\\Roaming\\com.xiechimon.cairn\\workspaces',
        'win32',
        noDev,
      ),
    ).toBe('C:');
    expect(diskVolumeOf('d:\\cairn\\workspaces', 'win32', noDev)).toBe('D:');
    expect(diskVolumeOf('\\\\nas\\share\\cairn', 'win32', noDev)).toBe('\\\\nas\\share');
  });

  test('on Linux and macOS the volume is the mount point the folder is on; the Mac data volume reads as /', () => {
    const devs: Record<string, number> = {
      '/': 1,
      '/home': 2,
      '/home/ian': 2,
      '/home/ian/.cairn': 2,
      '/mnt/data': 3,
      '/mnt': 1,
      '/mnt/data/cairn': 3,
    };
    const devOf = (path: string) => devs[path];
    expect(diskVolumeOf('/home/ian/.cairn', 'linux', devOf)).toBe('/home');
    expect(diskVolumeOf('/mnt/data/cairn', 'linux', devOf)).toBe('/mnt/data');
    expect(diskVolumeOf('/', 'linux', devOf)).toBe('/');

    const mac: Record<string, number> = {
      '/': 1,
      '/System/Volumes/Data': 5,
      '/Users': 5,
      '/Users/alice': 5,
      '/Users/alice/.cairn': 5,
      '/Volumes': 1,
      '/Volumes/Work': 7,
      '/Volumes/Work/cairn': 7,
    };
    const macDev = (path: string) => mac[path];
    expect(diskVolumeOf('/Users/alice/.cairn', 'darwin', macDev)).toBe('/');
    expect(diskVolumeOf('/Volumes/Work/cairn', 'darwin', macDev)).toBe('/Volumes/Work');
  });
});
