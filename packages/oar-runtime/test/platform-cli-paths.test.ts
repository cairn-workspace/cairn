import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { managedRuntimeBinDirs, standardCliBinDirs } from '../src/harnesses/acp/platform.js';
import { ensureStandardCliPathsInEnv } from '../src/harnesses/managed-install.js';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('cross-platform CLI and managed runtime bin path discovery', () => {
  test('standardCliBinDirs covers macOS, Linux, and Windows CLI locations', () => {
    const darwinDirs = standardCliBinDirs('darwin', {}, '/Users/demo');
    expect(darwinDirs).toContain('/opt/homebrew/bin');
    expect(darwinDirs).toContain('/Users/demo/.local/bin');
    expect(darwinDirs).toContain('/Users/demo/.cargo/bin');
    expect(darwinDirs).toContain('/Users/demo/.antigravity/antigravity/bin');
    expect(darwinDirs).toContain('/Users/demo/.minimax-code/bin');
    expect(darwinDirs).toContain('/Users/demo/.qoder/bin');
    expect(darwinDirs).toContain('/Users/demo/.qoder-cn/entry');

    const linuxDirs = standardCliBinDirs('linux', {}, '/home/demo');
    expect(linuxDirs).toContain('/home/linuxbrew/.linuxbrew/bin');
    expect(linuxDirs).toContain('/home/demo/.local/bin');
    expect(linuxDirs).toContain('/home/demo/.cargo/bin');
    expect(linuxDirs).toContain('/home/demo/.antigravity/antigravity/bin');
    expect(linuxDirs).toContain('/home/demo/.minimax-code/bin');
    expect(linuxDirs).toContain('/home/demo/.qoder/bin');
    expect(linuxDirs).toContain('/home/demo/.qoder-cn/entry');
    expect(linuxDirs).toContain('/home/demo/.local/share/fnm/aliases/default/bin');

    const winDirs = standardCliBinDirs(
      'win32',
      {
        APPDATA: 'C:\\Users\\demo\\AppData\\Roaming',
        LOCALAPPDATA: 'C:\\Users\\demo\\AppData\\Local',
      },
      'C:\\Users\\demo',
    );
    expect(winDirs).toContain('C:\\Users\\demo\\AppData\\Roaming\\npm');
    expect(winDirs).toContain('C:\\Users\\demo\\.cargo\\bin');
    expect(winDirs).toContain('C:\\Users\\demo\\.antigravity\\antigravity\\bin');
    expect(winDirs).toContain('C:\\Users\\demo\\.minimax-code\\bin');
    expect(winDirs).toContain('C:\\Users\\demo\\.qoder\\bin');
  });

  test('managedRuntimeBinDirs and ensureStandardCliPathsInEnv include existing Cairn-managed runtime bins', () => {
    const cairnHome = mkdtempSync(join(tmpdir(), 'cairn-rt-paths-'));
    tempDirs.push(cairnHome);
    const codexBin = join(cairnHome, 'runtimes', 'codex', 'current', 'bin');
    const claudeBin = join(cairnHome, 'runtimes', 'claude', 'current', 'bin');
    mkdirSync(codexBin, { recursive: true });
    mkdirSync(claudeBin, { recursive: true });

    const found = managedRuntimeBinDirs(cairnHome);
    expect(found).toEqual([claudeBin, codexBin]);

    const env: NodeJS.ProcessEnv = { PATH: '/usr/bin' };
    const updated = ensureStandardCliPathsInEnv(env, {
      platform: 'linux',
      homeDir: '/home/demo',
      cairnHome,
    });
    expect(updated).toContain(claudeBin);
    expect(updated).toContain(codexBin);
    expect(env.PATH).toBe(updated);
  });
});
