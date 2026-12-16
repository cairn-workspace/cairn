import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  claudeRuntime,
  codexRuntime,
  devinRuntime,
  opencodeRuntime,
  type Runtime,
} from '@botiverse/oar';
import { describe, expect, it, vi } from 'vitest';
import {
  copyRuntimeNativeCredentials,
  probeAntigravityLocalEmail,
  probeAntigravityLocalPlan,
  resolveCredentialStorePath,
  runtimeDefaultHomeDir,
  runtimePrimaryStoreFile,
  runtimeSecretEnvKeys,
  runtimeStorePaths,
} from '../src/credentials.js';

function makeJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: 'none' })).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${header}.${body}.sig`;
}

describe('OAR credentials helpers', () => {
  it('derives deduplicated secret env keys from OAR runtime.credentials.env', () => {
    const keys = runtimeSecretEnvKeys(claudeRuntime);
    expect(keys).toContain('ANTHROPIC_API_KEY');
    expect(keys).toContain('ANTHROPIC_AUTH_TOKEN');
    expect(keys).toContain('CLAUDE_CODE_OAUTH_TOKEN');
    expect(keys).toContain('AWS_BEARER_TOKEN_BEDROCK');

    const custom: Pick<Runtime, 'credentials'> = {
      credentials: {
        env: [
          { name: 'PUBLIC_FLAG', secret: false, purpose: 'base_url' },
          { name: 'SECRET_A', secret: true, purpose: 'api_key' },
          { name: 'SECRET_A', secret: true, purpose: 'api_key' },
          { name: 'SECRET_B', secret: true, purpose: 'token' },
        ],
        stores: [],
      },
    };
    expect(runtimeSecretEnvKeys(custom)).toEqual(['SECRET_A', 'SECRET_B']);
  });

  it('resolves store paths across keychain, cwd, dot-home, and missing defaultDirectory', () => {
    expect(resolveCredentialStorePath({ kind: 'keychain' }, {}, '/home/test')).toBeNull();
    expect(
      resolveCredentialStorePath(
        {
          kind: 'file',
          relativeTo: 'cwd',
          defaultDirectory: '.',
          path: 'creds.json',
        },
        {},
        '/home/test',
      ),
    ).toBeNull();
    expect(
      resolveCredentialStorePath(
        {
          kind: 'file',
          defaultDirectory: '.',
          path: '.netrc',
        },
        {},
        '/home/test',
      ),
    ).toBe('/home/test/.netrc');
    expect(
      resolveCredentialStorePath(
        {
          kind: 'file',
          directoryEnv: 'MISSING_DIR_ENV',
        },
        {},
        '/home/test',
      ),
    ).toBeNull();
    expect(
      resolveCredentialStorePath(
        {
          kind: 'dir',
          defaultDirectory: '.config/tool',
        },
        {},
        '/home/test',
      ),
    ).toBe('/home/test/.config/tool');

    const paths = runtimeStorePaths(
      {
        credentials: {
          env: [],
          stores: [
            { kind: 'keychain' },
            {
              kind: 'file',
              defaultDirectory: '.tool',
              path: 'auth.json',
            },
          ],
        },
      },
      {},
      '/home/test',
    );
    expect(paths).toEqual(['/home/test/.tool/auth.json']);
  });

  it('resolves primary store files and default home dirs from OAR runtime.credentials.stores', () => {
    expect(runtimeDefaultHomeDir(claudeRuntime, {}, '/home/test')).toBe('/home/test/.claude');
    expect(
      runtimeDefaultHomeDir(claudeRuntime, { CLAUDE_CONFIG_DIR: '/custom/claude' }, '/home/test'),
    ).toBe('/custom/claude');
    expect(
      runtimePrimaryStoreFile(devinRuntime, { XDG_DATA_HOME: '/xdg/data' }, '/home/test'),
    ).toBe('/xdg/data/devin/credentials.toml');
    expect(
      runtimePrimaryStoreFile(opencodeRuntime, { XDG_DATA_HOME: '/xdg/data' }, '/home/test'),
    ).toBe('/xdg/data/opencode/auth.json');
  });

  it('copies native credential files and directories into nested target dirs', () => {
    const root = mkdtempSync(join(tmpdir(), 'oar-creds-test-'));
    try {
      const srcDir = join(root, 'src-codex');
      const dstDir = join(root, 'nested', 'dst-codex');
      mkdirSync(srcDir, { recursive: true });
      writeFileSync(join(srcDir, 'auth.json'), '{"token":"abc"}\n', 'utf8');

      copyRuntimeNativeCredentials(
        codexRuntime,
        { CODEX_HOME: srcDir },
        { CODEX_HOME: dstDir },
        root,
      );

      expect(readFileSync(join(dstDir, 'auth.json'), 'utf8')).toBe('{"token":"abc"}\n');

      const srcStoreDir = join(root, 'src-dir-store');
      const dstStoreDir = join(root, 'nested-dir', 'dst-dir-store');
      mkdirSync(join(srcStoreDir, 'sub'), { recursive: true });
      writeFileSync(join(srcStoreDir, 'sub', 'token.txt'), 'secret', 'utf8');

      const dirRuntime: Pick<Runtime, 'credentials'> = {
        credentials: {
          env: [],
          stores: [
            {
              kind: 'dir',
              directoryEnv: 'TOOL_DIR',
              defaultDirectory: '.tool',
            },
          ],
        },
      };
      copyRuntimeNativeCredentials(
        dirRuntime,
        { TOOL_DIR: srcStoreDir },
        { TOOL_DIR: dstStoreDir },
        root,
      );
      expect(readFileSync(join(dstStoreDir, 'sub', 'token.txt'), 'utf8')).toBe('secret');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('probes Antigravity local email from files with validation and fallback', () => {
    const root = mkdtempSync(join(tmpdir(), 'oar-agy-email-'));
    try {
      const cliDir = join(root, '.gemini', 'antigravity-cli');
      mkdirSync(cliDir, { recursive: true });

      writeFileSync(join(cliDir, 'antigravity-oauth-token-unified'), '["not-an-object"]', 'utf8');
      writeFileSync(
        join(cliDir, 'antigravity-oauth-token'),
        JSON.stringify({
          id_token_email: 123,
          email: 'x',
          id_token: 'not-a-jwt',
          token: { id_token: makeJwt({ email: 'user@example.com' }) },
        }),
        'utf8',
      );

      expect(
        probeAntigravityLocalEmail(
          { HOME: `  ${root}  ` },
          { platform: 'linux', allowDefaultKeychain: false },
        ),
      ).toBe('user@example.com');

      writeFileSync(join(cliDir, 'antigravity-oauth-token-unified'), '{"token":["arr"]}', 'utf8');
      writeFileSync(
        join(cliDir, 'antigravity-oauth-token'),
        JSON.stringify({ email: 'no-at-sign', id_token: 'hdr..sig' }),
        'utf8',
      );
      expect(probeAntigravityLocalEmail({ HOME: root }, { platform: 'linux' })).toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('probes Antigravity email from darwin keychain with base64 decoding and platform guards', () => {
    const root = mkdtempSync(join(tmpdir(), 'oar-agy-kc-'));
    try {
      const encoded = `go-keyring-base64:${Buffer.from(
        JSON.stringify({ email: 'kc@example.com' }),
        'utf8',
      ).toString('base64')}`;
      const reader = vi.fn((_service: string, account: string) => {
        if (account === 'antigravity-unified') return '   ';
        if (account === 'antigravity') return encoded;
        return undefined;
      });

      expect(
        probeAntigravityLocalEmail(
          { HOME: root },
          { platform: 'darwin', readMacKeychainSecret: reader },
        ),
      ).toBe('kc@example.com');
      expect(reader).toHaveBeenCalledTimes(2);

      const linuxReader = vi.fn(() => encoded);
      expect(
        probeAntigravityLocalEmail(
          { HOME: root },
          { platform: 'linux', readMacKeychainSecret: linuxReader },
        ),
      ).toBeUndefined();
      expect(linuxReader).not.toHaveBeenCalled();

      const arrayReader = vi.fn(() => '["not-object"]');
      expect(
        probeAntigravityLocalEmail(
          { HOME: root },
          { platform: 'darwin', readMacKeychainSecret: arrayReader },
        ),
      ).toBeUndefined();

      expect(
        probeAntigravityLocalEmail(
          { HOME: root === homedir() ? `${root}-other` : root },
          { platform: 'darwin', allowDefaultKeychain: false },
        ),
      ).toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('probes Antigravity local plan over ACP JSON-RPC and handles auth state and negative responses', async () => {
    const root = mkdtempSync(join(tmpdir(), 'oar-agy-plan-'));
    try {
      const cacheDir = join(root, '.gemini', 'antigravity-cli', 'cache');
      mkdirSync(cacheDir, { recursive: true });
      writeFileSync(
        join(cacheDir, 'acp-auth-state.json'),
        JSON.stringify({ methodId: 'oauth-business' }),
        'utf8',
      );

      const capturedFile = join(root, 'captured.json');
      const scriptPath = join(root, 'fake-agy.mjs');
      writeFileSync(
        scriptPath,
        [
          `#!${process.execPath}`,
          "import { writeFileSync } from 'node:fs';",
          "import { createInterface } from 'node:readline';",
          "const mode = process.env.FAKE_AGY_MODE ?? 'ok';",
          'const rl = createInterface({ input: process.stdin });',
          "rl.on('line', (line) => {",
          '  if (!line.trim()) return;',
          '  const msg = JSON.parse(line);',
          '  if (msg.id === 1) {',
          `    writeFileSync(${JSON.stringify(capturedFile)}, JSON.stringify({`,
          '      disableAutoUpdate: process.env.AGY_CLI_DISABLE_AUTO_UPDATE,',
          '      params: msg.params,',
          '    }));',
          "    process.stdout.write('\\n');",
          '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 99, result: {} }) + "\\n");',
          "    const tierCap = mode === 'no-tier-cap' ? false : true;",
          '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { agentCapabilities: { _meta: { antigravity: { tier: tierCap } } } } }) + "\\n");',
          '  } else if (msg.id === 2) {',
          "    const tierName = mode === 'empty-tier' ? '   ' : mode === 'non-string-tier' ? 42 : '  ' + String(msg.params?.methodId) + ':Pro  ';",
          '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 2, result: { _meta: { antigravity: { tier: { name: tierName } } } } }) + "\\n");',
          '  }',
          '});',
        ].join('\n'),
        { encoding: 'utf8', mode: 0o755 },
      );

      const plan = await probeAntigravityLocalPlan(
        scriptPath,
        { HOME: root },
        { timeoutMs: 2_000 },
      );
      expect(plan).toBe('oauth-business:Pro');

      const captured = JSON.parse(readFileSync(capturedFile, 'utf8')) as {
        disableAutoUpdate: string;
        params: { clientCapabilities: { fs: { readTextFile: boolean; writeTextFile: boolean } } };
      };
      expect(captured.disableAutoUpdate).toBe('true');
      expect(captured.params.clientCapabilities.fs).toEqual({
        readTextFile: false,
        writeTextFile: false,
      });

      expect(
        await probeAntigravityLocalPlan(
          scriptPath,
          { HOME: root, FAKE_AGY_MODE: 'no-tier-cap' },
          { timeoutMs: 2_000 },
        ),
      ).toBeUndefined();
      expect(
        await probeAntigravityLocalPlan(
          scriptPath,
          { HOME: root, FAKE_AGY_MODE: 'empty-tier' },
          { timeoutMs: 2_000 },
        ),
      ).toBeUndefined();
      expect(
        await probeAntigravityLocalPlan(
          scriptPath,
          { HOME: root, FAKE_AGY_MODE: 'non-string-tier' },
          { timeoutMs: 2_000 },
        ),
      ).toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
