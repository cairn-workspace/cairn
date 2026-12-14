import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { claudeRuntime, codexRuntime, devinRuntime, opencodeRuntime } from '@botiverse/oar';
import { describe, expect, it } from 'vitest';
import {
  copyRuntimeNativeCredentials,
  runtimeDefaultHomeDir,
  runtimePrimaryStoreFile,
  runtimeSecretEnvKeys,
} from '../src/credentials.js';

describe('OAR credentials helpers', () => {
  it('derives secret env keys from OAR runtime.credentials.env', () => {
    const keys = runtimeSecretEnvKeys(claudeRuntime);
    expect(keys).toContain('ANTHROPIC_API_KEY');
    expect(keys).toContain('ANTHROPIC_AUTH_TOKEN');
    expect(keys).toContain('CLAUDE_CODE_OAUTH_TOKEN');
    expect(keys).toContain('AWS_BEARER_TOKEN_BEDROCK');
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

  it('copies native credentials using OAR store declarations', () => {
    const root = mkdtempSync(join(tmpdir(), 'oar-creds-test-'));
    try {
      const srcDir = join(root, 'src-codex');
      const dstDir = join(root, 'dst-codex');
      mkdirSync(srcDir, { recursive: true });
      writeFileSync(join(srcDir, 'auth.json'), '{"token":"abc"}\n', 'utf8');

      copyRuntimeNativeCredentials(
        codexRuntime,
        { CODEX_HOME: srcDir },
        { CODEX_HOME: dstDir },
        root,
      );

      expect(readFileSync(join(dstDir, 'auth.json'), 'utf8')).toBe('{"token":"abc"}\n');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
