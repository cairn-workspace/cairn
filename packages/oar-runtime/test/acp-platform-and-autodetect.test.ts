import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  acpConfigPath,
  augmentPathEnv,
  loadAcpConfig,
  pathEnvKey,
  removeAcpAgent,
  resolveAcpSpawnCommand,
  resolveEffectiveAcpAgents,
  standardCliBinDirs,
  terminateChildProcessTree,
  unwrapWindowsShim,
  upsertAcpAgent,
} from '@cairn/oar-runtime/acp';
import { afterEach, describe, expect, test } from 'vitest';

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

describe('ACP platform helpers, Windows shim unwrapping, and Doubao auto-detection', () => {
  test('collects CLI bin directories and augments PATH across win32, darwin, and linux', () => {
    const winDirs = standardCliBinDirs(
      'win32',
      {
        APPDATA: 'C:\\Users\\alice\\AppData\\Roaming',
        LOCALAPPDATA: 'C:\\Users\\alice\\AppData\\Local',
      },
      'C:\\Users\\alice',
    );
    expect(winDirs).toContain('C:\\Users\\alice\\AppData\\Roaming\\npm');
    expect(winDirs).toContain('C:\\Users\\alice\\AppData\\Local\\Programs\\doubao');

    const macDirs = standardCliBinDirs('darwin', {}, '/Users/alice');
    expect(macDirs).toContain('/opt/homebrew/bin');
    expect(macDirs).toContain('/Users/alice/.local/bin');

    const linuxDirs = standardCliBinDirs('linux', {}, '/home/alice');
    expect(linuxDirs).toContain('/home/linuxbrew/.linuxbrew/bin');
    expect(linuxDirs).toContain('/home/alice/.local/bin');

    const winEnv: NodeJS.ProcessEnv = { Path: 'C:\\Windows\\System32' };
    expect(pathEnvKey(winEnv, 'win32')).toBe('Path');
    const augmented = augmentPathEnv(winEnv, 'win32', 'C:\\Users\\alice');
    expect(augmented.pathKey).toBe('Path');
    expect(augmented.pathValue).toContain('C:\\Windows\\System32');
    expect(augmented.pathValue).toContain('C:\\Users\\alice\\AppData\\Local\\Programs\\doubao');
    const second = augmentPathEnv(winEnv, 'win32', 'C:\\Users\\alice');
    expect(second.pathValue).toBe(augmented.pathValue);
  });

  test('unwraps Windows .cmd npm shims without invoking shell and resolves custom PATH executables', () => {
    const files: Record<string, string> = {
      'C:\\Users\\alice\\AppData\\Roaming\\npm\\doubao.cmd':
        '@ECHO off\r\n"%~dp0\\node.exe" "%~dp0\\node_modules\\doubao\\bin\\cli.js" %*\r\n',
      'C:\\Users\\alice\\AppData\\Roaming\\npm\\forwarded.cmd':
        '@IF EXIST "%~dp0\\node.exe" (\r\n  "%~dp0\\node.exe" "%~dp0\\node_modules\\cli\\index.mjs" %*\r\n)\r\n',
      'C:\\Users\\alice\\AppData\\Roaming\\npm\\native-wrapper.cmd':
        '@ECHO off\r\n"%~dp0\\bin\\doubao-native.exe" %*\r\n',
      'C:\\Users\\alice\\AppData\\Roaming\\npm\\alias.cmd': '@"%~dp0\\doubao.cmd" %*\r\n',
      'C:\\Users\\alice\\AppData\\Roaming\\npm\\script.ps1': '& "$basedir/node.exe" $args\r\n',
    };
    const exists = (p: string) =>
      p.toLowerCase() === 'c:\\users\\alice\\appdata\\roaming\\npm\\node.exe' ||
      Object.keys(files).some((k) => k.toLowerCase() === p.toLowerCase());
    const readText = (p: string) => {
      const hit = Object.keys(files).find((k) => k.toLowerCase() === p.toLowerCase());
      return hit !== undefined ? (files[hit] ?? null) : null;
    };

    const unwrappedJs = unwrapWindowsShim(
      'C:\\Users\\alice\\AppData\\Roaming\\npm\\doubao.cmd',
      readText,
      exists,
    );
    expect(unwrappedJs).toEqual({
      command: 'C:\\Users\\alice\\AppData\\Roaming\\npm\\node.exe',
      prefixArgs: ['C:\\Users\\alice\\AppData\\Roaming\\npm\\node_modules\\doubao\\bin\\cli.js'],
      useShell: false,
    });

    const unwrappedNative = unwrapWindowsShim(
      'C:\\Users\\alice\\AppData\\Roaming\\npm\\native-wrapper.cmd',
      readText,
      exists,
    );
    expect(unwrappedNative).toEqual({
      command: 'C:\\Users\\alice\\AppData\\Roaming\\npm\\bin\\doubao-native.exe',
      prefixArgs: [],
      useShell: false,
    });

    const forwarded = unwrapWindowsShim(
      'C:\\Users\\alice\\AppData\\Roaming\\npm\\alias.cmd',
      readText,
      exists,
    );
    expect(forwarded).toEqual(unwrappedJs);

    const ps1Fallback = unwrapWindowsShim(
      'C:\\Users\\alice\\AppData\\Roaming\\npm\\script.ps1',
      readText,
      exists,
    );
    expect(ps1Fallback.useShell).toBe(true);

    const resolvedWin = resolveAcpSpawnCommand('doubao', ['acp', 'serve'], {
      platform: 'win32',
      env: { Path: 'C:\\Users\\alice\\AppData\\Roaming\\npm' },
      isExecutableFile: exists,
      fileExists: exists,
      readShim: readText,
    });
    expect(resolvedWin).toEqual({
      command: 'C:\\Users\\alice\\AppData\\Roaming\\npm\\node.exe',
      args: [
        'C:\\Users\\alice\\AppData\\Roaming\\npm\\node_modules\\doubao\\bin\\cli.js',
        'acp',
        'serve',
      ],
      resolvedPath: 'C:\\Users\\alice\\AppData\\Roaming\\npm\\doubao.cmd',
      shell: false,
    });

    const dir = makeTempDir('cairn-acp-unix-bin-');
    const exePath = join(dir, 'doubao');
    writeFileSync(exePath, '#!/bin/sh\nexit 0\n');
    chmodSync(exePath, 0o755);
    const resolvedUnix = resolveAcpSpawnCommand('doubao', ['acp', 'serve'], {
      platform: 'linux',
      env: { PATH: dir },
      homeDir: dir,
    });
    expect(resolvedUnix).toEqual({
      command: exePath,
      args: ['acp', 'serve'],
      resolvedPath: exePath,
      shell: false,
    });
  });

  test('resolves effective ACP agents with Doubao auto-detection, config overrides, and disabled presets', async () => {
    const home = makeTempDir('cairn-acp-autodetect-');
    const userBin = join(home, 'user-bin');
    mkdirSync(userBin, { recursive: true });
    writeFileSync(join(userBin, 'doubao'), '#!/bin/sh\nexit 0\n');
    chmodSync(join(userBin, 'doubao'), 0o755);
    const binDir = join(home, '.local', 'bin');
    const configFile = acpConfigPath(home);

    expect(
      resolveEffectiveAcpAgents(loadAcpConfig(configFile), {
        platform: 'linux',
        env: { PATH: userBin },
        homeDir: home,
      }),
    ).toEqual([
      {
        id: 'doubao',
        name: '豆包 (Doubao)',
        command: join(userBin, 'doubao'),
        args: ['acp', 'serve'],
        source: 'auto',
      },
    ]);

    mkdirSync(binDir, { recursive: true });
    const doubaoBin = join(binDir, 'doubao');
    writeFileSync(doubaoBin, '#!/bin/sh\nexit 0\n');
    chmodSync(doubaoBin, 0o755);
    const detected = resolveEffectiveAcpAgents(loadAcpConfig(configFile), {
      platform: 'linux',
      env: { PATH: userBin },
      homeDir: home,
    });
    expect(detected).toEqual([
      {
        id: 'doubao',
        name: '豆包 (Doubao)',
        command: doubaoBin,
        args: ['acp', 'serve'],
        source: 'auto',
      },
    ]);

    upsertAcpAgent(configFile, {
      id: 'doubao',
      name: 'My Doubao',
      command: doubaoBin,
      args: ['acp', 'serve', '--custom'],
    });
    const overridden = resolveEffectiveAcpAgents(loadAcpConfig(configFile), {
      platform: 'linux',
      env: { PATH: binDir },
      homeDir: home,
    });
    expect(overridden).toEqual([
      {
        id: 'doubao',
        name: 'My Doubao',
        command: doubaoBin,
        args: ['acp', 'serve', '--custom'],
        source: 'config',
      },
    ]);

    removeAcpAgent(configFile, 'doubao');
    expect(loadAcpConfig(configFile).disabledPresetIds).toContain('doubao');
    const suppressed = resolveEffectiveAcpAgents(loadAcpConfig(configFile), {
      platform: 'linux',
      env: { PATH: binDir },
      homeDir: home,
    });
    expect(suppressed).toEqual([]);

    upsertAcpAgent(configFile, {
      id: 'doubao',
      name: 'Re-enabled Doubao',
      command: 'doubao',
      args: ['acp', 'serve'],
    });
    expect(loadAcpConfig(configFile).disabledPresetIds ?? []).not.toContain('doubao');

    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      stdio: 'ignore',
      detached: process.platform !== 'win32',
    });
    const onExited = once(child, 'exit');
    await terminateChildProcessTree(child, 1000, { platform: process.platform, onExited });
    expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
  });

  test('auto-detects Kiro CLI (kiro-cli acp) when installed in standard CLI directories', () => {
    const home = makeTempDir('cairn-kiro-autodetect-');
    const binDir = join(home, '.local', 'bin');
    mkdirSync(binDir, { recursive: true });
    const kiroBin = join(binDir, 'kiro-cli');
    writeFileSync(kiroBin, '#!/bin/sh\nexit 0\n');
    chmodSync(kiroBin, 0o755);
    const configFile = acpConfigPath(home);

    const detected = resolveEffectiveAcpAgents(loadAcpConfig(configFile), {
      platform: 'linux',
      env: { PATH: '' },
      homeDir: home,
    });
    expect(detected).toEqual([
      {
        id: 'kiro',
        name: 'Kiro CLI',
        command: 'kiro-cli',
        args: ['acp'],
        source: 'auto',
      },
    ]);

    removeAcpAgent(configFile, 'kiro');
    expect(loadAcpConfig(configFile).disabledPresetIds).toContain('kiro');
    expect(
      resolveEffectiveAcpAgents(loadAcpConfig(configFile), {
        platform: 'linux',
        env: { PATH: '' },
        homeDir: home,
      }),
    ).toEqual([]);
  });

  test.skipIf(process.platform === 'win32')(
    'escalates to SIGKILL on POSIX when opts.onExited is omitted and child ignores SIGTERM',
    async () => {
      const child = spawn(
        process.execPath,
        [
          '-e',
          "process.on('SIGTERM', () => {}); process.stdout.write('ready\\n'); setInterval(() => {}, 1000);",
        ],
        {
          stdio: ['ignore', 'pipe', 'ignore'],
          detached: true,
        },
      );
      try {
        await new Promise<void>((resolve, reject) => {
          let buf = '';
          child.stdout?.on('data', (chunk: Buffer) => {
            buf += chunk.toString('utf8');
            if (buf.includes('ready')) resolve();
          });
          child.once('error', reject);
          child.once('exit', () => reject(new Error('child exited before ready')));
        });
        await terminateChildProcessTree(child, 150, { platform: process.platform });
        expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
        expect(child.signalCode).toBe('SIGKILL');
      } finally {
        if (child.exitCode === null && child.signalCode === null && child.pid !== undefined) {
          try {
            process.kill(-child.pid, 'SIGKILL');
          } catch {}
        }
      }
    },
  );

  test('waits for child exit on win32 when opts.onExited is omitted', async () => {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      stdio: 'ignore',
    });
    let taskkillFinished = false;
    try {
      await terminateChildProcessTree(child, 1000, {
        platform: 'win32',
        runTaskkill: async () => {
          setTimeout(() => {
            taskkillFinished = true;
            child.kill('SIGKILL');
          }, 60);
        },
      });
      expect(taskkillFinished).toBe(true);
      expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
      }
    }
  });
});
