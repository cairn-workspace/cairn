import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BoundGitCredentials } from '@cairn/shared';
import { describe, expect, test, vi } from 'vitest';
import { ensureDaemonShellEnv } from '../src/machine/shell-env.js';
import {
  HOOK_OUTPUT_CHAR_LIMIT,
  isHookExecutable,
  resolveHookCommand,
  runWorkspaceHook,
  WorkspaceHookError,
  workspaceHookErrorMessage,
} from '../src/workspace/hooks.js';
import { stubOutInheritedGitConfig } from './git-config-env.js';
import { testTempDir } from './test-temp-dir.js';

const CREDS: BoundGitCredentials = {
  username: 'x-access-token',
  password: 'step-token-secret',
  url: 'https://github.com/o/r.git',
};

function tmpRoot(): string {
  return testTempDir('cairn-hook-');
}

function writeHook(dir: string, name: string, body: string, opts: { exec?: boolean } = {}): string {
  const agentsDir = join(dir, '.agents');
  mkdirSync(agentsDir, { recursive: true });
  const path = join(agentsDir, name);
  writeFileSync(path, body);
  if (opts.exec !== false) chmodSync(path, 0o755);
  return path;
}

function writeHookNonExec(dir: string, name: string, body: string): string {
  return writeHook(dir, name, body, { exec: false });
}

function isGone(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return true;
  }
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(') ') + 2).startsWith('Z');
  } catch {
    return false;
  }
}

async function assertDead(pid: number): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline) {
    if (isGone(pid)) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`pid ${pid} still alive after group kill`);
}

describe('workspace hook primitive (#1149)', () => {
  test('failure mode 1: hook file missing → null (silent skip, zero processes, zero logs)', async () => {
    const root = tmpRoot();
    const log: string[] = [];
    const note = await runWorkspaceHook({
      cwd: root,
      name: 'setup',
      credentials: null,
      timeoutMs: 10_000,
      log: (l) => log.push(l),
    });
    expect(note).toBeNull();
    expect(log).toEqual([]);
  });

  test('failure mode 2: exit 0 → ok note, stdout captured', async () => {
    const root = tmpRoot();
    writeHook(root, 'setup', '#!/bin/sh\necho hello-setup-marker\n');
    const log: string[] = [];
    const note = await runWorkspaceHook({
      cwd: root,
      name: 'setup',
      credentials: null,
      timeoutMs: 30_000,
      log: (l) => log.push(l),
    });
    expect(note).not.toBeNull();
    expect(note!.name).toBe('setup');
    expect(note!.status).toBe('ok');
    expect(note!.exitCode).toBe(0);
    expect(note!.output).toContain('hello-setup-marker');
    expect(log.some((l) => l.startsWith('setup hook: running'))).toBe(true);
    expect(log.some((l) => l.includes('ok (') && l.startsWith('setup hook:'))).toBe(true);
  });

  test('failure mode 3: exit 1 → throws WorkspaceHookError, message carries the exit code and stderr tail', async () => {
    const root = tmpRoot();
    writeHook(root, 'setup', '#!/bin/sh\necho some-stdout\necho boom-setup-stderr >&2\nexit 1\n');
    const err = (await runWorkspaceHook({
      cwd: root,
      name: 'setup',
      credentials: null,
      timeoutMs: 30_000,
      log: () => {},
    }).catch((e: unknown) => e)) as WorkspaceHookError;
    expect(err).toBeInstanceOf(WorkspaceHookError);
    expect(err!.message).toContain('.agents/setup');
    expect(err!.message).toContain('exited 1');
    expect(err!.message).toContain('boom-setup-stderr');
    expect(err!.note.status).toBe('failed');
    expect(err!.note.exitCode).toBe(1);
    expect(err!.note.output).toContain('boom-setup-stderr');
  });

  test('failure mode 4: timeout → the whole process group is killed (hung grandchildren all die) + timeout-shaped error', async () => {
    const root = tmpRoot();
    const pidFile = join(root, 'grandchild-pid.txt');
    if (process.platform === 'win32') {
      writeHook(
        root,
        'setup',
        [
          '#!/usr/bin/env node',
          "const { spawn } = require('node:child_process');",
          "const { writeFileSync } = require('node:fs');",
          "const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], { stdio: 'ignore' });",
          `writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));`,
          'setTimeout(() => {}, 5000);',
        ].join('\n'),
      );
    } else {
      writeHook(root, 'setup', `#!/bin/sh\nsleep 5 &\necho $! > ${pidFile}\nwait\n`);
    }
    const started = Date.now();
    const err = (await runWorkspaceHook({
      cwd: root,
      name: 'setup',
      credentials: null,
      timeoutMs: 1_000,
      log: () => {},
    }).catch((e: unknown) => e)) as WorkspaceHookError;
    expect(err).toBeInstanceOf(WorkspaceHookError);
    expect(err!.message).toContain('timed out');
    expect(Date.now() - started).toBeLessThan(3_000);
    const grandchild = Number(readFileSync(pidFile, 'utf8').trim());
    expect(grandchild).toBeGreaterThan(0);
    await assertDead(grandchild);
  }, 15_000);

  test.runIf(process.platform !== 'win32')(
    'failure mode 5: non-executable file → clear error (no silent skip)',
    async () => {
      const root = tmpRoot();
      writeHookNonExec(root, 'setup', '#!/bin/sh\necho nope\n');
      const err = (await runWorkspaceHook({
        cwd: root,
        name: 'setup',
        credentials: null,
        timeoutMs: 10_000,
        log: () => {},
      }).catch((e: unknown) => e)) as WorkspaceHookError;
      expect(err).toBeInstanceOf(WorkspaceHookError);
      expect(err!.message).toContain('not executable');
      expect(err!.message).toContain('chmod +x');
    },
  );

  test('failure mode 5b: .agents/setup is a directory → clear error', async () => {
    const root = tmpRoot();
    mkdirSync(join(root, '.agents', 'setup'), { recursive: true });
    const err = (await runWorkspaceHook({
      cwd: root,
      name: 'setup',
      credentials: null,
      timeoutMs: 10_000,
      log: () => {},
    }).catch((e: unknown) => e)) as WorkspaceHookError;
    expect(err).toBeInstanceOf(WorkspaceHookError);
    expect(err!.message).toContain('not a regular file');
  });

  test('failure mode 6: output truncated at the limit (memory gate)', async () => {
    const root = tmpRoot();
    writeHook(root, 'setup', '#!/bin/sh\nhead -c 200000 /dev/zero | tr "\\0" "A"\n');
    const note = await runWorkspaceHook({
      cwd: root,
      name: 'setup',
      credentials: null,
      timeoutMs: 30_000,
      log: () => {},
    });
    expect(note).not.toBeNull();
    expect(note!.output.length).toBeLessThanOrEqual(HOOK_OUTPUT_CHAR_LIMIT);
    expect(note!.output.length).toBeGreaterThan(HOOK_OUTPUT_CHAR_LIMIT - 100);
    expect(note!.output).not.toContain('truncated');
  }, 30_000);

  test('failure mode 7: credentials non-null → GIT_CONFIG_* enters the hook env; null → no injection', async () => {
    const root = tmpRoot();
    // biome-ignore lint/suspicious/noTemplateCurlyInString: shell-script content embedded in a JS string; ${GIT_CONFIG_COUNT} is sh parameter expansion, not JS template
    writeHook(root, 'setup', '#!/bin/sh\necho "cred=${GIT_CONFIG_COUNT:-unset}"\n');
    stubOutInheritedGitConfig();
    let withCreds: Awaited<ReturnType<typeof runWorkspaceHook>>;
    let without: Awaited<ReturnType<typeof runWorkspaceHook>>;
    try {
      withCreds = await runWorkspaceHook({
        cwd: root,
        name: 'setup',
        credentials: CREDS,
        timeoutMs: 30_000,
        log: () => {},
      });
      // biome-ignore lint/suspicious/noTemplateCurlyInString: shell-script content embedded in a JS string; ${GIT_CONFIG_COUNT} is sh parameter expansion, not JS template
      writeHook(root, 'setup', '#!/bin/sh\necho "cred=${GIT_CONFIG_COUNT:-unset}"\n');
      without = await runWorkspaceHook({
        cwd: root,
        name: 'setup',
        credentials: null,
        timeoutMs: 30_000,
        log: () => {},
      });
    } finally {
      vi.unstubAllEnvs();
    }
    expect(withCreds!.output).toContain('cred=2');
    expect(without!.output).toContain('cred=unset');
  });

  test('failure mode 7b: the daemon’s own GIT_CONFIG_* does not reach hook children, only the step credential entries do', async () => {
    const root = tmpRoot();
    writeHook(
      root,
      'setup',
      // biome-ignore lint/suspicious/noTemplateCurlyInString: shell-script content embedded in a JS string; ${GIT_CONFIG_COUNT} is sh parameter expansion, not JS template
      '#!/bin/sh\necho "cred=${GIT_CONFIG_COUNT:-unset}"\necho "probe=$(git config --get cairn.probe)"\n',
    );
    stubOutInheritedGitConfig();
    vi.stubEnv('GIT_CONFIG_COUNT', '1');
    vi.stubEnv('GIT_CONFIG_KEY_0', 'cairn.probe');
    vi.stubEnv('GIT_CONFIG_VALUE_0', 'kept');
    let note: Awaited<ReturnType<typeof runWorkspaceHook>>;
    try {
      note = await runWorkspaceHook({
        cwd: root,
        name: 'setup',
        credentials: CREDS,
        timeoutMs: 30_000,
        log: () => {},
      });
    } finally {
      vi.unstubAllEnvs();
    }
    expect(note!.output).toContain('cred=2');
    expect(note!.output).toContain('probe=\n');
    expect(note!.output).not.toContain('probe=kept');
  });

  test('the resume name runs the same (the primitive is name-agnostic)', async () => {
    const root = tmpRoot();
    writeHook(root, 'resume', '#!/bin/sh\necho resume-ran\n');
    const note = await runWorkspaceHook({
      cwd: root,
      name: 'resume',
      credentials: null,
      timeoutMs: 30_000,
      log: () => {},
    });
    expect(note!.name).toBe('resume');
    expect(note!.output).toContain('resume-ran');
  });

  test.runIf(process.platform !== 'win32')(
    'login shell hydration exposes version-manager tools to .agents/setup when launchd PATH lacks them',
    async () => {
      const root = tmpRoot();
      const toolBin = join(root, 'fnm-bin');
      mkdirSync(toolBin, { recursive: true });
      const fakeTool = join(toolBin, 'cairn-fake-pnpm');
      writeFileSync(fakeTool, '#!/bin/sh\necho fake-pnpm-ready\n');
      chmodSync(fakeTool, 0o755);
      const fakeShell = join(root, 'fake-login-shell');
      writeFileSync(
        fakeShell,
        `#!/bin/sh
if [ "$1" = "-ilc" ]; then
  export PATH="${toolBin}:$PATH"
  /bin/sh -c "$2"
  exit $?
fi
exit 2
`,
      );
      chmodSync(fakeShell, 0o755);
      writeHook(root, 'setup', '#!/bin/sh\ncairn-fake-pnpm\n');
      const savedPath = process.env.PATH;
      const savedShell = process.env.SHELL;
      const savedResolved = process.env.CAIRN_SHELL_ENV_RESOLVED;
      const savedHome = process.env.HOME;
      process.env.PATH = '/usr/bin:/bin';
      process.env.SHELL = fakeShell;
      process.env.HOME = root;
      delete process.env.CAIRN_SHELL_ENV_RESOLVED;
      try {
        const before = (await runWorkspaceHook({
          cwd: root,
          name: 'setup',
          credentials: null,
          timeoutMs: 15_000,
          log: () => {},
        }).catch((error: unknown) => error)) as WorkspaceHookError;
        expect(before).toBeInstanceOf(WorkspaceHookError);
        expect(before.note.exitCode).toBe(127);

        const applied = await ensureDaemonShellEnv({
          isTty: false,
          cachePath: join(root, 'shell-cache.json'),
          userShell: fakeShell,
        });
        expect(applied).toBe(true);

        const after = await runWorkspaceHook({
          cwd: root,
          name: 'setup',
          credentials: null,
          timeoutMs: 15_000,
          log: () => {},
        });
        expect(after?.status).toBe('ok');
        expect(after?.exitCode).toBe(0);
        expect(after?.output).toContain('fake-pnpm-ready');
      } finally {
        if (savedPath === undefined) delete process.env.PATH;
        else process.env.PATH = savedPath;
        if (savedShell === undefined) delete process.env.SHELL;
        else process.env.SHELL = savedShell;
        if (savedResolved === undefined) delete process.env.CAIRN_SHELL_ENV_RESOLVED;
        else process.env.CAIRN_SHELL_ENV_RESOLVED = savedResolved;
        if (savedHome === undefined) delete process.env.HOME;
        else process.env.HOME = savedHome;
      }
    },
  );

  test('WorkspaceHookError attaches deterministic failureCode and missing tool metadata', async () => {
    const setupFailRoot = tmpRoot();
    writeHook(setupFailRoot, 'setup', '#!/bin/sh\necho "corepack EEXIST" >&2\nexit 1\n');
    const setupErr = (await runWorkspaceHook({
      cwd: setupFailRoot,
      name: 'setup',
      credentials: null,
      timeoutMs: 10_000,
      log: () => {},
    }).catch((e: unknown) => e)) as WorkspaceHookError;
    expect(setupErr).toBeInstanceOf(WorkspaceHookError);
    expect(setupErr.failureCode).toBe('setup_hook');
    expect(setupErr.message).not.toContain('missing command');

    const missingRoot = tmpRoot();
    writeHook(
      missingRoot,
      'setup',
      '#!/bin/sh\necho "line 6: pnpm: command not found" >&2\nexit 127\n',
    );
    const missingErr = (await runWorkspaceHook({
      cwd: missingRoot,
      name: 'setup',
      credentials: null,
      timeoutMs: 10_000,
      log: () => {},
    }).catch((e: unknown) => e)) as WorkspaceHookError;
    expect(missingErr).toBeInstanceOf(WorkspaceHookError);
    expect(missingErr.failureCode).toBe('missing_tool');
    expect(missingErr.missingCommand).toBe('pnpm');
    expect(missingErr.message).toContain('(missing command: pnpm)');

    const timeoutRoot = tmpRoot();
    writeHook(timeoutRoot, 'setup', '#!/bin/sh\nsleep 5\n');
    const timeoutErr = (await runWorkspaceHook({
      cwd: timeoutRoot,
      name: 'setup',
      credentials: null,
      timeoutMs: 300,
      log: () => {},
    }).catch((e: unknown) => e)) as WorkspaceHookError;
    expect(timeoutErr).toBeInstanceOf(WorkspaceHookError);
    expect(timeoutErr.failureCode).toBeUndefined();
    expect(timeoutErr.message).not.toContain('last output');
    expect(
      workspaceHookErrorMessage({
        name: 'setup',
        status: 'timeout',
        exitCode: null,
        output: 'still installing deps\n',
        totalChars: 22,
        ms: 5_000,
      }),
    ).toContain('— last output: still installing deps');
  }, 15_000);

  test.runIf(process.platform !== 'win32')(
    'signal-terminated hook without timeout is classified as failed, not timeout',
    async () => {
      const root = tmpRoot();
      writeHook(root, 'setup', '#!/bin/sh\nkill -KILL $$\n');
      const err = (await runWorkspaceHook({
        cwd: root,
        name: 'setup',
        credentials: null,
        timeoutMs: 10_000,
        log: () => {},
      }).catch((e: unknown) => e)) as WorkspaceHookError;
      expect(err).toBeInstanceOf(WorkspaceHookError);
      expect(err.note.status).toBe('failed');
      expect(err.note.exitCode).toBeNull();
    },
  );

  test('Windows hook resolution skips POSIX mode gate and resolves shebangs and batch scripts', () => {
    expect(isHookExecutable(0o644, 'win32')).toBe(true);
    expect(isHookExecutable(0o644, 'linux')).toBe(false);
    expect(isHookExecutable(0o755, 'linux')).toBe(true);

    expect(resolveHookCommand('/repo/.agents/setup', { platform: 'linux' })).toEqual({
      command: '/repo/.agents/setup',
      args: [],
    });

    const shExe = 'C:\\Program Files\\Git\\bin\\sh.exe';
    const nodeExe = 'C:\\Program Files\\nodejs\\node.exe';
    const comSpec = 'C:\\Windows\\System32\\cmd.exe';

    expect(
      resolveHookCommand('C:\\repo\\.agents\\setup', {
        platform: 'win32',
        firstLine: '#!/bin/sh',
        shPath: shExe,
        execPath: nodeExe,
        comSpec,
      }),
    ).toEqual({
      command: shExe,
      args: ['C:\\repo\\.agents\\setup'],
    });

    expect(
      resolveHookCommand('C:\\repo\\.agents\\setup', {
        platform: 'win32',
        firstLine: '#!/usr/bin/env bash',
        shPath: shExe,
        execPath: nodeExe,
        comSpec,
      }),
    ).toEqual({
      command: shExe,
      args: ['C:\\repo\\.agents\\setup'],
    });

    expect(
      resolveHookCommand('C:\\repo\\.agents\\setup', {
        platform: 'win32',
        firstLine: '#!/usr/bin/env node',
        shPath: shExe,
        execPath: nodeExe,
        comSpec,
      }),
    ).toEqual({
      command: nodeExe,
      args: ['C:\\repo\\.agents\\setup'],
    });

    expect(
      resolveHookCommand('C:\\repo\\.agents\\setup.cmd', {
        platform: 'win32',
        shPath: shExe,
        execPath: nodeExe,
        comSpec,
      }),
    ).toEqual({
      command: comSpec,
      args: ['/d', '/c', 'C:\\repo\\.agents\\setup.cmd'],
    });

    expect(
      resolveHookCommand('C:\\repo\\.agents\\setup', {
        platform: 'win32',
        firstLine: 'echo hi',
        shPath: null,
        execPath: nodeExe,
        comSpec,
      }),
    ).toEqual({
      command: comSpec,
      args: ['/d', '/c', 'C:\\repo\\.agents\\setup'],
    });
  });

  test('Windows hook resolution reads single-line shebang files without trailing newline and discovers Git sh.exe from env/PATH', () => {
    const root = tmpRoot();
    const noNewlineHook = writeHook(root, 'setup', '#!/usr/bin/env node');
    const nodeExe = 'C:\\Program Files\\nodejs\\node.exe';
    const shExe = 'C:\\Program Files\\Git\\bin\\sh.exe';
    const comSpec = 'C:\\Windows\\System32\\cmd.exe';

    expect(
      resolveHookCommand(noNewlineHook, {
        platform: 'win32',
        shPath: shExe,
        execPath: nodeExe,
        comSpec,
      }),
    ).toEqual({
      command: nodeExe,
      args: [noNewlineHook],
    });

    const localApp = join(root, 'local-app');
    const localGitSh = join(localApp, 'Programs', 'Git', 'bin', 'sh.exe');
    mkdirSync(join(localApp, 'Programs', 'Git', 'bin'), { recursive: true });
    writeFileSync(localGitSh, '');
    const shHook = writeHook(root, 'resume', '#!/bin/sh\necho ok\n');

    expect(
      resolveHookCommand(shHook, {
        platform: 'win32',
        execPath: nodeExe,
        comSpec,
        env: {
          ProgramW6432: '',
          ProgramFiles: '',
          'ProgramFiles(x86)': '',
          LocalAppData: localApp,
          PATH: '',
        },
      }),
    ).toEqual({
      command: localGitSh,
      args: [shHook],
    });

    const gitRoot = join(root, 'portable-git');
    const gitCmdDir = join(gitRoot, 'cmd');
    const gitBinDir = join(gitRoot, 'bin');
    mkdirSync(gitCmdDir, { recursive: true });
    mkdirSync(gitBinDir, { recursive: true });
    writeFileSync(join(gitCmdDir, 'git.exe'), '');
    const portableSh = join(gitBinDir, 'sh.exe');
    writeFileSync(portableSh, '');

    expect(
      resolveHookCommand(shHook, {
        platform: 'win32',
        execPath: nodeExe,
        comSpec,
        env: {
          ProgramW6432: '',
          ProgramFiles: '',
          'ProgramFiles(x86)': '',
          PATH: `; ${gitCmdDir}`,
        },
      }),
    ).toEqual({
      command: portableSh,
      args: [shHook],
    });
  });
});

describe.skipIf(process.platform === 'win32')(
  'runWorkspaceHook detached grandchild stdio (#5705)',
  () => {
    test('settles ok when hook exits 0 while a detached grandchild holds stdio open', async () => {
      const root = tmpRoot();
      const pidFile = join(root, 'grandchild.pid');
      const hookScript = `${[
        '#!/usr/bin/env node',
        'const { spawn } = require("node:child_process");',
        'const { writeFileSync } = require("node:fs");',
        'const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 10000)"], { detached: true, stdio: "inherit" });',
        `writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));`,
        'child.unref();',
        'console.log("hook-done");',
      ].join('\n')}\n`;
      writeHook(root, 'setup', hookScript);

      try {
        const outcome = await Promise.race([
          runWorkspaceHook({
            cwd: root,
            name: 'setup',
            credentials: null,
            timeoutMs: 400,
            log: () => {},
          }),
          new Promise<'HUNG'>((resolve) => setTimeout(() => resolve('HUNG'), 1500)),
        ]);
        expect(outcome).not.toBe('HUNG');
        expect(outcome).toMatchObject({ status: 'ok', exitCode: 0 });
        if (outcome && outcome !== 'HUNG') {
          expect(outcome.output).toContain('hook-done');
        }
      } finally {
        try {
          const pid = Number(readFileSync(pidFile, 'utf8').trim());
          if (Number.isInteger(pid) && pid > 0) process.kill(pid, 'SIGKILL');
        } catch {}
      }
    });

    test('settles with timeout when a hanging hook spawns a detached grandchild holding stdio open', async () => {
      const root = tmpRoot();
      const pidFile = join(root, 'grandchild-timeout.pid');
      const hookScript = `${[
        '#!/usr/bin/env node',
        'const { spawn } = require("node:child_process");',
        'const { writeFileSync } = require("node:fs");',
        'const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 10000)"], { detached: true, stdio: "inherit" });',
        `writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));`,
        'child.unref();',
        'setTimeout(() => {}, 10000);',
      ].join('\n')}\n`;
      writeHook(root, 'setup', hookScript);

      try {
        const outcome = await Promise.race([
          runWorkspaceHook({
            cwd: root,
            name: 'setup',
            credentials: null,
            timeoutMs: 250,
            log: () => {},
          }).then(
            (note) => ({ kind: 'ok' as const, note }),
            (err) => ({ kind: 'error' as const, err }),
          ),
          new Promise<{ kind: 'hung' }>((resolve) =>
            setTimeout(() => resolve({ kind: 'hung' }), 1500),
          ),
        ]);
        expect(outcome.kind).toBe('error');
        if (outcome.kind === 'error') {
          expect(outcome.err).toBeInstanceOf(WorkspaceHookError);
          expect((outcome.err as WorkspaceHookError).note.status).toBe('timeout');
        }
      } finally {
        try {
          const pid = Number(readFileSync(pidFile, 'utf8').trim());
          if (Number.isInteger(pid) && pid > 0) process.kill(pid, 'SIGKILL');
        } catch {}
      }
    });
  },
);
