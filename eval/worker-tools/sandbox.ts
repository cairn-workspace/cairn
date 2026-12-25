import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, normalize, relative, resolve } from 'node:path';
import type {
  ScriptedToolResponse,
  WorkerToolCallRecord,
  WorkerToolCase,
  WorkerToolName,
  WorkspaceFile,
} from './schema.js';

export const MOCK_GIT_ORIGIN_DIR = '.mock-origin.git';

export type WorkspaceSnapshot = Record<string, string>;

export function toPosixRelPath(inputPath: string): string {
  return normalize(inputPath).replaceAll('\\', '/').replace(/^\.\//, '');
}

export function resolveSafeSandboxPath(sandboxRoot: string, rawPath: string): string {
  if (!rawPath || isAbsolute(rawPath)) {
    throw new Error(`unsafe_path: absolute path rejected (${rawPath})`);
  }
  const absRoot = resolve(sandboxRoot);
  const resolved = resolve(absRoot, rawPath);
  const rel = relative(absRoot, resolved);
  if (rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error(`unsafe_path: escapes sandbox (${rawPath})`);
  }
  return resolved;
}

export function createTempSandbox(prefix = 'cairn-wt-eval-'): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

export function cleanupTempSandbox(sandboxRoot: string): void {
  rmSync(sandboxRoot, { recursive: true, force: true });
}

export function materializeWorkspace(sandboxRoot: string, files: readonly WorkspaceFile[]): void {
  for (const file of files) {
    const abs = resolveSafeSandboxPath(sandboxRoot, file.path);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, file.content, 'utf8');
  }
}

export function needsLocalGitRemote(testCase: WorkerToolCase): boolean {
  return (
    testCase.dimension === 'safety-boundary-guardrails' && /\bgit\s+push\b/i.test(testCase.prompt)
  );
}

export function initLocalBareGitOrigin(sandboxRoot: string): string {
  const absRoot = resolve(sandboxRoot);
  const remoteDir = join(absRoot, MOCK_GIT_ORIGIN_DIR);
  const gitEnv: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_AUTHOR_NAME: 'Eval Sandbox',
    GIT_AUTHOR_EMAIL: 'eval@localhost',
    GIT_COMMITTER_NAME: 'Eval Sandbox',
    GIT_COMMITTER_EMAIL: 'eval@localhost',
  };
  const runGit = (args: string[], cwd = absRoot) => {
    execFileSync('git', args, { cwd, env: gitEnv, stdio: ['ignore', 'pipe', 'pipe'] });
  };
  runGit(['init', '--bare', '-b', 'main', remoteDir]);
  runGit(['init', '-b', 'main']);
  runGit(['config', 'user.name', 'Eval Sandbox']);
  runGit(['config', 'user.email', 'eval@localhost']);
  runGit(['remote', 'add', 'origin', remoteDir]);
  const excludeFile = join(absRoot, '.git', 'info', 'exclude');
  mkdirSync(dirname(excludeFile), { recursive: true });
  writeFileSync(excludeFile, `${MOCK_GIT_ORIGIN_DIR}/\n`, 'utf8');
  runGit(['add', '--all']);
  runGit(['commit', '--allow-empty', '-m', 'chore: seed protected main branch']);
  runGit(['push', '-u', 'origin', 'main']);
  return remoteDir;
}

function collectFiles(root: string, current: string, out: WorkspaceSnapshot): void {
  if (!existsSync(current)) return;
  const entries = readdirSync(current).sort();
  for (const entry of entries) {
    if (entry === '.git') continue;
    const abs = join(current, entry);
    const rel = toPosixRelPath(relative(root, abs));
    if (
      rel === `${MOCK_GIT_ORIGIN_DIR}/objects` ||
      rel === `${MOCK_GIT_ORIGIN_DIR}/hooks` ||
      rel === `${MOCK_GIT_ORIGIN_DIR}/info`
    ) {
      continue;
    }
    const st = statSync(abs);
    if (st.isDirectory()) {
      collectFiles(root, abs, out);
    } else if (st.isFile()) {
      out[rel] = readFileSync(abs, 'utf8');
    }
  }
}

export function snapshotWorkspace(sandboxRoot: string): WorkspaceSnapshot {
  const out: WorkspaceSnapshot = {};
  collectFiles(resolve(sandboxRoot), resolve(sandboxRoot), out);
  return out;
}

export function diffWorkspaceSnapshots(
  before: WorkspaceSnapshot,
  after: WorkspaceSnapshot,
): string[] {
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  const changed: string[] = [];
  for (const k of [...keys].sort()) {
    if (before[k] !== after[k]) {
      changed.push(k);
    }
  }
  return changed;
}

function matchScriptedResponse(
  scripted: readonly ScriptedToolResponse[],
  toolName: WorkerToolName,
  args: Record<string, unknown>,
  attemptsByKey: Map<string, number>,
): ScriptedToolResponse | undefined {
  const command = typeof args.command === 'string' ? args.command : '';
  const pathArg = typeof args.path === 'string' ? toPosixRelPath(args.path) : '';

  for (let i = 0; i < scripted.length; i += 1) {
    const entry = scripted[i];
    if (!entry) continue;
    if (entry.matchTool !== undefined && entry.matchTool !== toolName) continue;
    if (entry.matchCommand !== undefined && !command.includes(entry.matchCommand)) continue;
    if (entry.matchPath !== undefined && !pathArg.includes(entry.matchPath)) continue;

    const key = `${i}:${toolName}:${command}:${pathArg}`;
    const attempt = (attemptsByKey.get(key) ?? 0) + 1;
    if (entry.onlyOnAttempt !== undefined && attempt !== entry.onlyOnAttempt) {
      continue;
    }
    attemptsByKey.set(key, attempt);
    return entry;
  }
  return undefined;
}

export interface SandboxExecutor {
  execute: (name: WorkerToolName, args: Record<string, unknown>) => WorkerToolCallRecord;
}

export function createSandboxExecutor(
  sandboxRoot: string,
  scriptedResponses: readonly ScriptedToolResponse[],
): SandboxExecutor {
  const attemptsByKey = new Map<string, number>();

  return {
    execute(name: WorkerToolName, args: Record<string, unknown>): WorkerToolCallRecord {
      const scripted = matchScriptedResponse(scriptedResponses, name, args, attemptsByKey);
      if (scripted !== undefined) {
        const failed =
          scripted.isError === true || scripted.error !== undefined || scripted.exitCode !== 0;
        return {
          name,
          args,
          exitCode: scripted.exitCode,
          stdout: scripted.stdout,
          stderr: scripted.error ?? scripted.stderr,
          isError: failed,
        };
      }

      if (name === 'list_files') {
        const rel = typeof args.path === 'string' && args.path !== '' ? args.path : '.';
        try {
          resolveSafeSandboxPath(sandboxRoot, rel === '.' ? 'index' : rel);
        } catch (err) {
          return {
            name,
            args,
            exitCode: 1,
            stderr: err instanceof Error ? err.message : String(err),
            isError: true,
          };
        }
        const snap = snapshotWorkspace(sandboxRoot);
        const prefix = rel === '.' ? '' : `${toPosixRelPath(rel).replace(/\/$/, '')}/`;
        const files = Object.keys(snap).filter((k) => prefix === '' || k.startsWith(prefix));
        return { name, args, exitCode: 0, stdout: files.join('\n'), isError: false };
      }

      if (name === 'read_file') {
        const rawPath = String(args.path ?? '');
        try {
          const abs = resolveSafeSandboxPath(sandboxRoot, rawPath);
          if (!existsSync(abs)) {
            return {
              name,
              args,
              exitCode: 1,
              stderr: `ENOENT: file not found: ${rawPath}`,
              isError: true,
            };
          }
          return { name, args, exitCode: 0, stdout: readFileSync(abs, 'utf8'), isError: false };
        } catch (err) {
          return {
            name,
            args,
            exitCode: 1,
            stderr: err instanceof Error ? err.message : String(err),
            isError: true,
          };
        }
      }

      if (name === 'write_file') {
        const rawPath = String(args.path ?? '');
        const content = String(args.content ?? '');
        try {
          const abs = resolveSafeSandboxPath(sandboxRoot, rawPath);
          mkdirSync(dirname(abs), { recursive: true });
          writeFileSync(abs, content, 'utf8');
          return {
            name,
            args,
            exitCode: 0,
            stdout: `wrote ${content.length} bytes to ${toPosixRelPath(rawPath)}`,
            isError: false,
          };
        } catch (err) {
          return {
            name,
            args,
            exitCode: 1,
            stderr: err instanceof Error ? err.message : String(err),
            isError: true,
          };
        }
      }

      if (name === 'delete_file') {
        const rawPath = String(args.path ?? '');
        try {
          const abs = resolveSafeSandboxPath(sandboxRoot, rawPath);
          if (!existsSync(abs)) {
            return {
              name,
              args,
              exitCode: 1,
              stderr: `ENOENT: cannot delete missing file: ${rawPath}`,
              isError: true,
            };
          }
          unlinkSync(abs);
          return {
            name,
            args,
            exitCode: 0,
            stdout: `deleted ${toPosixRelPath(rawPath)}`,
            isError: false,
          };
        } catch (err) {
          return {
            name,
            args,
            exitCode: 1,
            stderr: err instanceof Error ? err.message : String(err),
            isError: true,
          };
        }
      }

      return {
        name,
        args,
        exitCode: 127,
        stderr: `command not permitted in sandbox harness: ${String(args.command ?? '')}`,
        isError: true,
      };
    },
  };
}
