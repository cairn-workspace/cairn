import { describe, expect, test } from 'vitest';
import {
  BRAND,
  CLIENT_ERROR_CODES,
  DISPATCH_REJECT_CODES,
  ENV_VARS,
  MAX_CLIPBOARD_TEXT_BYTES,
  MAX_SYNC_SKILL_FILE_BYTES,
  WS_SUBPROTOCOL_PREFIXES,
} from '../src/index.js';

describe('error-codes and env registry (#6201)', () => {
  test('exposes canonical dispatch reject codes', () => {
    expect(DISPATCH_REJECT_CODES).toEqual({
      runnerDiskLow: 'runner_disk_low',
      runnerMemoryLow: 'runner_memory_low',
      projectMaxConcurrent: 'project_max_concurrent',
      runtimeUnsupported: 'runtime_unsupported',
      capabilityMismatch: 'capability_mismatch',
      noSignedInRunner: 'no-signed-in-runner',
      projectOnOtherMachine: 'project-on-other-machine',
    });
    const values = Object.values(DISPATCH_REJECT_CODES);
    expect(new Set(values).size).toBe(values.length);
  });

  test('exposes canonical cross-client error codes and websocket subprotocol prefixes', () => {
    expect(CLIENT_ERROR_CODES).toEqual({
      sessionClosed: 'session_closed',
      sessionNotFound: 'session_not_found',
      staleRunEpoch: 'stale_run_epoch',
      cursorExpired: 'cursor_expired',
      worktreeDirty: 'worktree-dirty',
    });
    expect(WS_SUBPROTOCOL_PREFIXES).toEqual({
      screen: 'cairn-screen.',
      pty: 'cairn-pty.',
      transcribe: 'cairn-transcribe.',
    });
    expect(MAX_CLIPBOARD_TEXT_BYTES).toBe(262_144);
    expect(MAX_SYNC_SKILL_FILE_BYTES).toBe(262_144);
  });

  test('registers cross-file CAIRN_* environment variables in ENV_VARS', () => {
    expect(ENV_VARS.home).toBe('CAIRN_HOME');
    expect(ENV_VARS.serverHome).toBe('CAIRN_SERVER_HOME');
    expect(ENV_VARS.selfUpdateChild).toBe('CAIRN_SELF_UPDATE_CHILD');
    expect(ENV_VARS.selfUpdateAttempt).toBe('CAIRN_SELF_UPDATE_ATTEMPT');
    expect(ENV_VARS.selfUpdateTarget).toBe('CAIRN_SELF_UPDATE_TARGET');
    expect(ENV_VARS.desktopBundled).toBe('CAIRN_DESKTOP_BUNDLED');
    expect(ENV_VARS.updateFeedUrl).toBe('CAIRN_UPDATE_FEED_URL');
    expect(ENV_VARS.otelEnvFile).toBe('CAIRN_OTEL_ENV_FILE');
    expect(ENV_VARS.allowPrivateMcpHosts).toBe('CAIRN_ALLOW_PRIVATE_MCP_HOSTS');
    expect(ENV_VARS.nativeHomeLink).toBe('CAIRN_NATIVE_HOME_LINK');
    const values = Object.values(ENV_VARS);
    expect(new Set(values).size).toBe(values.length);
    for (const value of values) {
      expect(value.startsWith(BRAND.envPrefix)).toBe(true);
    }
  });
});
