import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach } from 'vitest';
import {
  installNetworkGuard,
  takeUnstubbedNetworkCalls,
} from '../../../scripts/testing/test-network-guard.mjs';
import { cleanupTestTempDirs } from '../../../scripts/testing/test-tmpdir.mjs';

installNetworkGuard({ suite: 'daemon' });
const isolatedUserHome = mkdtempSync(join(tmpdir(), 'cairn-daemon-user-home-'));
for (const key of ['HOME', 'USERPROFILE']) process.env[key] = isolatedUserHome;
for (const key of [
  'CLAUDE_CONFIG_DIR',
  'CODEX_HOME',
  'CODEBUDDY_CONFIG_DIR',
  'GEMINI_HOME',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_STATE_HOME',
]) {
  delete process.env[key];
}
process.env.CAIRN_AGENT_IMPORT_HOME = fileURLToPath(new URL('./no-agent-config', import.meta.url));

afterEach(() => {
  const calls = takeUnstubbedNetworkCalls();
  if (calls.length > 0) {
    throw new Error(`daemon test made unstubbed network calls:\n${calls.join('\n')}`);
  }
});

afterAll(() => {
  try {
    const calls = takeUnstubbedNetworkCalls();
    if (calls.length > 0) {
      throw new Error(`daemon test made unstubbed network calls:\n${calls.join('\n')}`);
    }
  } finally {
    rmSync(isolatedUserHome, { recursive: true, force: true });
    cleanupTestTempDirs();
  }
});
