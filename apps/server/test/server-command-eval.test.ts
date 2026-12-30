import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { runAsyncServerCommand, runServerCommand } from '../src/system/server-command.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function captureIo(env: NodeJS.ProcessEnv) {
  let stdout = '';
  let stderr = '';
  return {
    io: {
      env,
      writeOut: (text: string) => {
        stdout += text;
      },
      writeErr: (text: string) => {
        stderr += text;
      },
    },
    getStdout: () => stdout,
    getStderr: () => stderr,
  };
}

function writeFakeEvalScript(scriptPath: string, recordPath: string, exitCode: number): void {
  writeFileSync(
    scriptPath,
    [
      "import { writeFileSync } from 'node:fs';",
      `writeFileSync(${JSON.stringify(recordPath)}, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd() }));`,
      `process.exitCode = ${exitCode};`,
      '',
    ].join('\n'),
  );
}

describe('cairn eval subcommand', () => {
  test('forwards trailing args via CAIRN_EVAL_CLI and returns the child exit code', async () => {
    const dir = makeTempDir('cairn-eval-cmd-');
    const scriptPath = join(dir, 'fake-eval.ts');
    const recordPath = join(dir, 'recorded.json');
    writeFakeEvalScript(scriptPath, recordPath, 7);

    const { io, getStderr } = captureIo({ ...process.env, CAIRN_EVAL_CLI: scriptPath });
    const code = await runAsyncServerCommand(
      ['eval', 'run', '--suite', 'p0', '--ids', 'c1,c2', '--fallback-model', 'm2'],
      io,
    );

    expect(code, getStderr()).toBe(7);
    const recorded = JSON.parse(readFileSync(recordPath, 'utf8')) as {
      argv: string[];
      cwd: string;
    };
    expect(recorded.argv).toEqual([
      'run',
      '--suite',
      'p0',
      '--ids',
      'c1,c2',
      '--fallback-model',
      'm2',
    ]);
  });

  test('auto-discovers eval/cli/index.ts from parent checkout directory', () => {
    const checkout = makeTempDir('cairn-eval-checkout-');
    const subDir = join(checkout, 'apps', 'server');
    const evalDir = join(checkout, 'eval', 'cli');
    mkdirSync(subDir, { recursive: true });
    mkdirSync(evalDir, { recursive: true });
    symlinkSync(join(process.cwd(), 'node_modules'), join(checkout, 'node_modules'));
    const scriptPath = join(evalDir, 'index.ts');
    const recordPath = join(checkout, 'recorded.json');
    writeFakeEvalScript(scriptPath, recordPath, 0);

    const prevCwd = process.cwd();
    process.chdir(subDir);
    try {
      const env: NodeJS.ProcessEnv = { ...process.env };
      delete env.CAIRN_EVAL_CLI;
      const { io, getStderr } = captureIo(env);
      const code = runServerCommand(['eval', 'list'], io);
      expect(code, getStderr()).toBe(0);
      const recorded = JSON.parse(readFileSync(recordPath, 'utf8')) as {
        argv: string[];
        cwd: string;
      };
      expect(recorded.argv).toEqual(['list']);
      expect(recorded.cwd).toBe(realpathSync(checkout));
    } finally {
      process.chdir(prevCwd);
    }
  });

  test('returns exit code 1 with a clear error outside a Cairn checkout', async () => {
    const emptyDir = makeTempDir('cairn-eval-outside-');
    const prevCwd = process.cwd();
    process.chdir(emptyDir);
    try {
      const env: NodeJS.ProcessEnv = { ...process.env };
      delete env.CAIRN_EVAL_CLI;
      const { io, getStderr } = captureIo(env);
      const code = await runAsyncServerCommand(['eval', 'audit'], io);
      expect(code).toBe(1);
      expect(getStderr()).toContain('eval/cli/index.ts');
      expect(getStderr()).toContain('CAIRN_EVAL_CLI');
    } finally {
      process.chdir(prevCwd);
    }
  });

  test('returns exit code 1 when CAIRN_EVAL_CLI points to a missing file', () => {
    const emptyDir = makeTempDir('cairn-eval-missing-');
    const { io, getStderr } = captureIo({
      ...process.env,
      CAIRN_EVAL_CLI: join(emptyDir, 'does-not-exist.ts'),
    });
    const code = runServerCommand(['eval', 'list'], io);
    expect(code).toBe(1);
    expect(getStderr()).toContain('eval/cli/index.ts');
  });

  test('unknown server command usage text mentions eval', () => {
    const { io, getStderr } = captureIo({ ...process.env });
    const code = runServerCommand(['unknown-runner-cmd'], io);
    expect(code).toBe(1);
    expect(getStderr()).toContain('`eval`');
  });
});
