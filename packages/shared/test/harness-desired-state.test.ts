import { describe, expect, test } from 'vitest';
import {
  computeMachineHarnessDrift,
  driftedHarnesses,
  HARNESS_AUTO_UPDATE_DISABLE_ENV,
  harnessDriftForRuntime,
  normalizeHarnessVersion,
} from '../src/contracts/harness-desired-state.js';

const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);

describe('harness-desired-state', () => {
  test('exports expected auto-update disable environment variables and normalizes versions', () => {
    expect(HARNESS_AUTO_UPDATE_DISABLE_ENV).toEqual({
      AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
      OPENCODE_DISABLE_AUTOUPDATE: '1',
      DISABLE_AUTOUPDATER: '1',
      PI_SKIP_VERSION_CHECK: '1',
    });
    expect(normalizeHarnessVersion(' v1.2.3 ')).toBe('1.2.3');
    expect(normalizeHarnessVersion('V2.0.0')).toBe('2.0.0');
    expect(normalizeHarnessVersion('dev-main')).toBe('dev-main');
  });

  test('computeMachineHarnessDrift evaluates runtimes inventory, versions, and checksums', () => {
    expect(computeMachineHarnessDrift({}, null)).toEqual([]);
    expect(computeMachineHarnessDrift({}, undefined)).toEqual([]);

    const facts = {
      capabilities: {
        runtimes: [
          {
            runtime: 'claude' as const,
            installState: 'available',
            version: '1.0.0',
            verifiedVersion: 'v1.2.3',
            binSha256: SHA_A.toUpperCase(),
          },
          {
            runtime: 'codex' as const,
            installState: 'not_found',
            version: '0.5.0',
          },
          {
            runtime: 'devin' as const,
            installState: 'available',
            version: '2.0.0',
            binSha256: SHA_B,
          },
          {
            runtime: 'kimi' as const,
            installState: 'available',
          },
        ],
      },
    };

    const desired = {
      claude: { version: '1.2.3', checksum: SHA_A },
      codex: { version: '0.5.0' },
      devin: { version: '2.0.0', checksum: SHA_A },
      kimi: { version: '1.0.0' },
      opencode: undefined,
      not_a_runtime: { version: '1.0.0' },
    } as Record<string, { version: string; checksum?: string } | undefined>;

    const result = computeMachineHarnessDrift(facts, desired);
    expect(result).toEqual([
      {
        runtime: 'claude',
        desiredVersion: '1.2.3',
        desiredChecksum: SHA_A,
        reportedVersion: 'v1.2.3',
        reportedChecksum: SHA_A,
        status: 'matched',
      },
      {
        runtime: 'codex',
        desiredVersion: '0.5.0',
        reportedVersion: '0.5.0',
        status: 'missing',
      },
      {
        runtime: 'devin',
        desiredVersion: '2.0.0',
        desiredChecksum: SHA_A,
        reportedVersion: '2.0.0',
        reportedChecksum: SHA_B,
        status: 'checksum_mismatch',
      },
      {
        runtime: 'kimi',
        desiredVersion: '1.0.0',
        status: 'version_mismatch',
      },
    ]);

    const missingChecksum = computeMachineHarnessDrift(
      {
        capabilities: {
          runtimes: [
            {
              runtime: 'claude',
              installState: 'available',
              version: '1.2.3',
            },
          ],
        },
      },
      { claude: { version: '1.2.3', checksum: SHA_A } },
    );
    expect(missingChecksum[0]?.status).toBe('checksum_mismatch');
    expect(missingChecksum[0]?.reportedChecksum).toBeUndefined();
  });

  test('computeMachineHarnessDrift falls back to legacy capability fields when runtimes omit harness', () => {
    const legacyFacts = {
      capabilities: {
        antigravity: { installed: true, version: '3.1.0' },
        devin: { installed: true, version: '4.0.0' },
      },
      claudeCodeReport: { installed: true, version: '' },
    };

    const drift = computeMachineHarnessDrift(legacyFacts, {
      antigravity: { version: '3.1.0' },
      devin: { version: '4.1.0' },
      claude: { version: '1.0.0' },
      codex: { version: '1.0.0' },
    });

    expect(drift).toEqual([
      {
        runtime: 'antigravity',
        desiredVersion: '3.1.0',
        reportedVersion: '3.1.0',
        status: 'matched',
      },
      {
        runtime: 'devin',
        desiredVersion: '4.1.0',
        reportedVersion: '4.0.0',
        status: 'version_mismatch',
      },
      {
        runtime: 'claude',
        desiredVersion: '1.0.0',
        status: 'version_mismatch',
      },
      {
        runtime: 'codex',
        desiredVersion: '1.0.0',
        status: 'missing',
      },
    ]);
  });

  test('driftedHarnesses and harnessDriftForRuntime filter non-matched entries', () => {
    expect(driftedHarnesses(null)).toEqual([]);
    expect(harnessDriftForRuntime(null, 'claude')).toBe(null);

    const entries = computeMachineHarnessDrift(
      {
        capabilities: {
          runtimes: [
            { runtime: 'claude', installState: 'available', version: '1.0.0' },
            { runtime: 'codex', installState: 'available', version: '0.1.0' },
          ],
        },
      },
      {
        claude: { version: '1.0.0' },
        codex: { version: '0.2.0' },
      },
    );

    expect(driftedHarnesses(entries)).toEqual([
      {
        runtime: 'codex',
        desiredVersion: '0.2.0',
        reportedVersion: '0.1.0',
        status: 'version_mismatch',
      },
    ]);
    expect(harnessDriftForRuntime(entries, 'claude')).toBe(null);
    expect(harnessDriftForRuntime(entries, 'codex')?.status).toBe('version_mismatch');
    expect(harnessDriftForRuntime(entries, 'devin')).toBe(null);
  });
});
