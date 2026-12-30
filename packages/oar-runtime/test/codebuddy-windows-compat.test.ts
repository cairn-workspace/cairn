import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  applyLoginShellEnv,
  hasEnvKey,
  readEnvValue,
  SHELL_ENV_RESOLVED_VAR,
} from '@cairn/shared/shell-env';
import { describe, expect, test } from 'vitest';
import {
  buildHostToolsBridgeMcpServer,
  defaultRuntimeProbeTimeoutMs,
  ensureStandardCliPathsInEnv,
  hostToolsFallbackSocketPath,
  installManagedRuntime,
  type ManagedRuntimeLike,
  probeManagedRuntime,
  resolveCredentialStorePath,
  resolveOarHarnessRuntime,
  runtimeDefaultHomeDir,
} from '../src/index.js';
import { isWindowsNamedPipePath, resolveHostToolsSocketLocation } from '../src/mcp/mcp.js';
import { ownedByCairn, scanOutsideUsage } from '../src/usage/outside-usage.js';

describe('CodeBuddy Windows compatibility in @cairn/oar-runtime', () => {
  test('ensureStandardCliPathsInEnv handles mixed-case Path, semicolon delimiter, and Windows CLI directories', () => {
    const env: NodeJS.ProcessEnv = {
      Path: 'C:\\Windows\\System32;c:\\Users\\Alice\\scoop\\shims;C:\\Custom\\Bin',
      APPDATA: 'C:\\Users\\Alice\\AppData\\Roaming',
      LOCALAPPDATA: 'C:\\Users\\Alice\\AppData\\Local',
      PNPM_HOME: 'D:\\pnpm-home',
      VOLTA_HOME: 'D:\\Volta',
      ProgramFiles: 'C:\\Program Files',
      USERPROFILE: 'C:\\Users\\Alice',
    };

    const next = ensureStandardCliPathsInEnv(env, { platform: 'win32' });
    expect(next).toBe(env.PATH);
    expect('Path' in env).toBe(false);
    const entries = next.split(';');
    expect(entries).toContain('C:\\Users\\Alice\\AppData\\Roaming\\npm');
    expect(entries).toContain('D:\\pnpm-home');
    expect(entries).toContain('C:\\Users\\Alice\\AppData\\Local\\pnpm');
    expect(entries).toContain('D:\\Volta\\bin');
    expect(entries).toContain('C:\\Users\\Alice\\.local\\bin');
    expect(entries).toContain('C:\\Users\\Alice\\.bun\\bin');
    expect(entries).toContain('C:\\Program Files\\nodejs');
    const scoopMatches = entries.filter(
      (entry) => entry.toLowerCase() === 'c:\\users\\alice\\scoop\\shims',
    );
    expect(scoopMatches).toHaveLength(1);
  });

  test('applyLoginShellEnv cleans stale overlay dirs using semicolon and case-insensitive Path on Windows', async () => {
    const env: NodeJS.ProcessEnv = {
      Path: 'C:\\Program Files\\nodejs;C:\\Users\\Alice\\AppData\\Local\\Temp\\cairn-overlay-xyz;C:\\Users\\Alice\\AppData\\Roaming\\npm',
      [SHELL_ENV_RESOLVED_VAR]: '1',
    };

    await applyLoginShellEnv({ env, platform: 'win32' });
    expect('Path' in env).toBe(false);
    expect(env.PATH).toBe('C:\\Program Files\\nodejs;C:\\Users\\Alice\\AppData\\Roaming\\npm');
  });

  test('defaultRuntimeProbeTimeoutMs stays at or above 20s across platforms', () => {
    expect(defaultRuntimeProbeTimeoutMs('win32')).toBeGreaterThanOrEqual(20_000);
    expect(defaultRuntimeProbeTimeoutMs('linux')).toBeGreaterThanOrEqual(20_000);
    expect(defaultRuntimeProbeTimeoutMs('darwin')).toBeGreaterThanOrEqual(20_000);
  });

  test('readEnvValue and hasEnvKey perform case-insensitive lookups only on win32', () => {
    const env = { CodeBuddy_Config_Dir: 'C:\\Users\\Alice\\.codebuddy-work' };
    expect(readEnvValue(env, 'CODEBUDDY_CONFIG_DIR', 'win32')).toBe(
      'C:\\Users\\Alice\\.codebuddy-work',
    );
    expect(hasEnvKey(env, 'CODEBUDDY_CONFIG_DIR', 'win32')).toBe(true);
    expect(readEnvValue(env, 'CODEBUDDY_CONFIG_DIR', 'linux')).toBeUndefined();
    expect(hasEnvKey(env, 'CODEBUDDY_CONFIG_DIR', 'linux')).toBe(false);
  });

  test('probeManagedRuntime forwards win32 timeoutMs and isolates CodeBuddy single-flight cache by CODEBUDDY_CONFIG_DIR', async () => {
    const seenTimeouts: number[] = [];
    const authCalls: Array<{ dir?: string; timeoutMs?: number }> = [];
    const modelCalls: Array<{ dir?: string; timeoutMs?: number }> = [];

    const mockCodebuddy: ManagedRuntimeLike = {
      id: 'codebuddy',
      installation: async (opts) => {
        if (opts?.timeoutMs !== undefined) seenTimeouts.push(opts.timeoutMs);
        return {
          kind: 'available',
          via: 'executable',
          command: 'C:\\Users\\Alice\\AppData\\Roaming\\npm\\codebuddy.cmd',
          version: '2.190.0',
        };
      },
      authStatus: async (_inst, opts) => {
        const dir = readEnvValue(opts?.env ?? {}, 'CODEBUDDY_CONFIG_DIR', 'win32');
        if (opts?.timeoutMs !== undefined) {
          authCalls.push({ ...(dir !== undefined ? { dir } : {}), timeoutMs: opts.timeoutMs });
        }
        return {
          kind: 'logged_in',
          source: 'cli',
          account: {
            email: dir?.includes('acct-a') ? 'alice-a@example.com' : 'alice-b@example.com',
          },
        };
      },
      listModels: async (_inst, opts) => {
        const dir = readEnvValue(opts?.env ?? {}, 'CODEBUDDY_CONFIG_DIR', 'win32');
        if (opts?.timeoutMs !== undefined) {
          modelCalls.push({ ...(dir !== undefined ? { dir } : {}), timeoutMs: opts.timeoutMs });
        }
        return {
          kind: 'ok',
          models: [
            {
              id: dir?.includes('acct-a') ? 'hy4flash-free' : 'hy4std',
              displayName: dir?.includes('acct-a') ? 'Hy4 Flash' : 'Hy4 Std',
            },
          ],
        };
      },
    };

    const [entryA, entryB] = await Promise.all([
      probeManagedRuntime('codebuddy', {
        platform: 'win32',
        includeModels: true,
        env: { Path: 'C:\\Windows\\System32' },
        envForRuntime: () => ({ CodeBuddy_Config_Dir: 'C:\\cairn\\accounts\\codebuddy\\acct-a' }),
        runtimes: { codebuddy: mockCodebuddy },
      }),
      probeManagedRuntime('codebuddy', {
        platform: 'win32',
        includeModels: true,
        env: { Path: 'C:\\Windows\\System32' },
        envForRuntime: () => ({ CodeBuddy_Config_Dir: 'C:\\cairn\\accounts\\codebuddy\\acct-b' }),
        runtimes: { codebuddy: mockCodebuddy },
      }),
    ]);

    expect(seenTimeouts.every((ms) => ms === defaultRuntimeProbeTimeoutMs('win32'))).toBe(true);
    expect(entryA.installState).toBe('available');
    expect(entryA.authState).toBe('logged_in');
    expect(entryA.accountLabel).toBe('alice-a@example.com');
    expect(entryA.models?.map((m) => m.id)).toEqual(['hy4flash-free']);

    expect(entryB.accountLabel).toBe('alice-b@example.com');
    expect(entryB.models?.map((m) => m.id)).toEqual(['hy4std']);

    expect(authCalls).toHaveLength(2);
    expect(modelCalls).toHaveLength(2);
    expect(authCalls.every((c) => c.timeoutMs === defaultRuntimeProbeTimeoutMs('win32'))).toBe(
      true,
    );
    expect(modelCalls.every((c) => c.timeoutMs === defaultRuntimeProbeTimeoutMs('win32'))).toBe(
      true,
    );
  });

  test('installManagedRuntime skips macOS quarantine clearing on Windows and forwards timeoutMs', async () => {
    const installTimeouts: Array<number | undefined> = [];
    let xattrCalled = 0;

    const mockCodebuddy: ManagedRuntimeLike = {
      id: 'codebuddy',
      installation: async (opts) => {
        installTimeouts.push(opts?.timeoutMs);
        return {
          kind: 'available',
          via: 'executable',
          command: 'C:\\Users\\Alice\\AppData\\Roaming\\npm\\codebuddy.cmd',
          version: '2.190.0',
        };
      },
      install: async () => ({
        kind: 'installed',
        installation: {
          kind: 'available',
          via: 'executable',
          command: 'C:\\Users\\Alice\\AppData\\Roaming\\npm\\codebuddy.cmd',
          version: '2.190.0',
        },
        output: 'installed',
      }),
    };

    const outcome = await installManagedRuntime('codebuddy', {
      platform: 'win32',
      env: { Path: 'C:\\Windows\\System32' },
      runtimes: { codebuddy: mockCodebuddy },
      runXattr: () => {
        xattrCalled += 1;
      },
    });

    expect(outcome.ok).toBe(true);
    expect(xattrCalled).toBe(0);
    expect(installTimeouts.every((ms) => ms === defaultRuntimeProbeTimeoutMs('win32'))).toBe(true);
  });

  test('host-tools bridge uses Windows named pipes and accepts them in MCP server specs', () => {
    const fallback = hostToolsFallbackSocketPath('C:\\Users\\Alice\\repo', 'sess-win', 'win32');
    expect(fallback).toMatch(/^\\\\\.\\pipe\\cairn-mcp-[0-9a-f]{16}$/);

    const resolved = resolveHostToolsSocketLocation(
      'C:\\Users\\Alice\\.cairn\\sockets',
      'sess-win',
      'win32',
    );
    expect(resolved.socketDir).toBeUndefined();
    expect(isWindowsNamedPipePath(resolved.socketPath)).toBe(true);
    expect(isWindowsNamedPipePath('\\\\?\\pipe\\cairn-mcp-test')).toBe(true);
    expect(isWindowsNamedPipePath('/tmp/cairn.sock')).toBe(false);
    expect(isWindowsNamedPipePath('\\\\.\\pipe\\')).toBe(false);
    expect(isWindowsNamedPipePath('\\\\.\\pipe\\bad/name')).toBe(false);

    const mcp = buildHostToolsBridgeMcpServer({
      runnerCommand: 'C:\\Program Files\\nodejs\\node.exe',
      runnerArgs: ['C:\\cairn\\cli.mjs', 'mcp-bridge'],
      socketPath: resolved.socketPath,
    });
    expect('command' in mcp).toBe(true);
    if ('command' in mcp) {
      expect(mcp.command).toBe('C:\\Program Files\\nodejs\\node.exe');
      expect(mcp.args).toEqual([
        'C:\\cairn\\cli.mjs',
        'mcp-bridge',
        '--socket',
        resolved.socketPath,
      ]);
    }
  });

  test('resolveCredentialStorePath and runtimeDefaultHomeDir resolve CodeBuddy Windows stores case-insensitively', () => {
    const cbRuntime = resolveOarHarnessRuntime('codebuddy');
    const overrideDefault = runtimeDefaultHomeDir(
      cbRuntime,
      { CodeBuddy_Config_Dir: 'D:\\cb-work' },
      'C:\\Users\\Alice',
      'win32',
    );
    expect(overrideDefault).toBe('D:\\cb-work');

    const fallbackDefault = runtimeDefaultHomeDir(cbRuntime, {}, 'C:\\Users\\Alice', 'win32');
    expect(fallbackDefault).toBe('C:\\Users\\Alice\\.codebuddy');

    const firstStore = cbRuntime.credentials?.stores?.[0];
    if (firstStore !== undefined) {
      const resolvedStore = resolveCredentialStorePath(
        firstStore,
        { CodeBuddy_Config_Dir: 'D:\\cb-work' },
        'C:\\Users\\Alice',
        'win32',
      );
      expect(resolvedStore).not.toBeNull();
      expect(resolvedStore).toContain('D:\\cb-work');
    }
  });
});

describe('Outside usage cross-OS native path scan', () => {
  test('scans default and env-overridden roots once on native separators without double counting', async () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'cairn-ou-xos-')));
    const envKeys = [
      'XDG_DATA_HOME',
      'CODEX_HOME',
      'CLAUDE_CONFIG_DIR',
      'PI_CODING_AGENT_DIR',
    ] as const;
    const saved = new Map<string, string | undefined>(envKeys.map((k) => [k, process.env[k]]));
    const now = Date.now();
    const iso = new Date(now).toISOString();
    try {
      const xdg = join(home, 'xdg-data');
      const codexHome = join(home, 'custom-codex');
      const claudeDir = join(home, 'custom-claude');
      const piAgent = join(home, 'custom-pi-agent');
      process.env.XDG_DATA_HOME = xdg;
      process.env.CODEX_HOME = codexHome;
      process.env.CLAUDE_CONFIG_DIR = claudeDir;
      process.env.PI_CODING_AGENT_DIR = piAgent;

      const writeJsonl = (path: string, lines: unknown[]) => {
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, lines.map((l) => JSON.stringify(l)).join('\n'));
      };

      // Default Claude file plus env CLAUDE_CONFIG_DIR file sharing one message id.
      writeJsonl(join(home, '.claude', 'projects', 'p', 'a.jsonl'), [
        {
          type: 'assistant',
          timestamp: iso,
          cwd: join(home, 'proj'),
          sessionId: 's1',
          message: {
            id: 'msg-c-shared',
            model: 'claude-sonnet-5-5',
            usage: { input_tokens: 12, output_tokens: 4 },
          },
        },
        {
          type: 'assistant',
          timestamp: iso,
          cwd: join(home, 'proj'),
          sessionId: 's1',
          message: {
            id: 'msg-c-def',
            model: 'claude-sonnet-5-5',
            usage: { input_tokens: 5, output_tokens: 1 },
          },
        },
      ]);
      writeJsonl(join(claudeDir, 'projects', 'p', 'b.jsonl'), [
        {
          type: 'assistant',
          timestamp: iso,
          cwd: join(home, 'proj'),
          sessionId: 's2',
          message: {
            id: 'msg-c-shared',
            model: 'claude-sonnet-5-5',
            usage: { input_tokens: 12, output_tokens: 4 },
          },
        },
        {
          type: 'assistant',
          timestamp: iso,
          cwd: join(home, 'proj'),
          sessionId: 's2',
          message: {
            id: 'msg-c-env',
            model: 'claude-sonnet-5-5',
            usage: { input_tokens: 8, output_tokens: 2 },
          },
        },
      ]);

      // Codex in CODEX_HOME and default ~/.codex (distinct response ids).
      const codexRec = (rid: string, inp: number, out: number) => ({
        timestamp: iso,
        type: 'token_usage_record',
        payload: {
          response_id: rid,
          model: 'gpt-6',
          usage: { input_tokens: inp, cached_input_tokens: 0, output_tokens: out },
        },
      });
      writeJsonl(join(codexHome, 'sessions', 'r1.jsonl'), [
        {
          type: 'session_meta',
          timestamp: iso,
          payload: { id: 'cx-env', cwd: join(home, 'proj') },
        },
        codexRec('resp-cx-env', 30, 6),
      ]);
      writeJsonl(join(home, '.codex', 'sessions', 'r2.jsonl'), [
        {
          type: 'session_meta',
          timestamp: iso,
          payload: { id: 'cx-def', cwd: join(home, 'proj') },
        },
        codexRec('resp-cx-def', 10, 2),
      ]);

      // Pi under PI_CODING_AGENT_DIR/sessions.
      writeJsonl(join(piAgent, 'sessions', 'p', 'pi.jsonl'), [
        { type: 'session', version: 3, id: 'pi-cross', timestamp: iso, cwd: join(home, 'proj') },
        {
          type: 'message',
          id: 'pe1',
          timestamp: iso,
          message: {
            role: 'assistant',
            provider: 'anthropic',
            model: 'm',
            timestamp: now,
            usage: { input: 15, output: 3, cacheRead: 2, cacheWrite: 0, totalTokens: 20 },
          },
        },
      ]);

      // OpenCode under XDG_DATA_HOME/opencode.
      const ocDir = join(xdg, 'opencode');
      mkdirSync(ocDir, { recursive: true });
      const odb = new DatabaseSync(join(ocDir, 'opencode.db'));
      odb.exec(
        'CREATE TABLE session_v2 (id TEXT PRIMARY KEY, directory TEXT); CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT);',
      );
      odb
        .prepare('INSERT INTO session_v2 (id, directory) VALUES (?, ?)')
        .run('os1', join(home, 'proj'));
      odb
        .prepare(
          'INSERT INTO session_message (id, session_id, time_created, data) VALUES (?, ?, ?, ?)',
        )
        .run(
          'om-cross-1',
          'os1',
          now,
          JSON.stringify({
            model: { providerID: 'opencode', id: 'm1' },
            tokens: { input: 60, output: 5, cache: { read: 0, write: 0 } },
          }),
        );
      odb.close();

      const cachePath = join(home, 'cache.sqlite');
      for (let pass = 0; pass < 2; pass++) {
        const errs: string[] = [];
        const rows = await scanOutsideUsage(
          { userHome: home, since: now - 60_000, cairnDirs: [], cachePath },
          (tool, err) => errs.push(`${tool}:${String(err)}`),
        );
        expect(errs).toEqual([]);
        const tot = (t: string) =>
          rows
            .filter((r) => r.tool === t)
            .reduce((s, r) => s + r.input + r.output + r.cacheRead + r.cacheWrite, 0);
        expect(tot('claude')).toBe(12 + 4 + 5 + 1 + 8 + 2);
        expect(tot('codex')).toBe(36 + 12);
        expect(tot('pi')).toBe(20);
        expect(tot('opencode')).toBe(65);
      }

      // Cairn-owned workspace exclusion with native path separators and backslash form.
      expect(ownedByCairn(join(home, '.cairn', 'worktrees', 'w'), [])).toBe(true);
      expect(ownedByCairn('C:\\Users\\alice\\.cairn\\worktrees\\w', [])).toBe(true);
      expect(ownedByCairn(join(home, 'ordinary-project'), [home])).toBe(true);
      expect(ownedByCairn(join(home, 'sibling-outside'), [])).toBe(false);
    } finally {
      for (const [k, v] of saved) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });
});
