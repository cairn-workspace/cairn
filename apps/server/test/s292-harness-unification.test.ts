import {
  isRunnerOnlyAccountVendor,
  OAR_MANAGED_HARNESSES,
  OAR_RUNNER_ACCOUNT_VENDORS,
  type OarManagedHarnessRuntime,
} from '@cairn/shared';
import { describe, expect, test } from 'vitest';
import { machineRuntimeAvailable } from '../src/services/machines/runtime-availability.js';
import { accountVendorOfHarnessRuntime } from '../src/services/providers/automatic-account-switch.js';
import {
  missingCapabilityItems,
  runnerVendorSignedIn,
  stepRuntimeFor,
} from '../src/services/tasks/dispatch-eligibility.js';

describe('s292: server harness unification across all 24 OAR_MANAGED_HARNESSES', () => {
  test('machineRuntimeAvailable recognizes all 24 harnesses uniformly via capabilities.runtimes[]', () => {
    const allHarnesses = OAR_MANAGED_HARNESSES.map((h) => h.id as OarManagedHarnessRuntime);
    expect(allHarnesses).toHaveLength(24);

    for (const runtime of allHarnesses) {
      const availableRow = {
        claudeCodeReport: null,
        capabilities: {
          runtimes: [
            {
              runtime,
              installState: 'available' as const,
              installable: true,
              authState: 'logged_in' as const,
              probedAt: 1,
            },
          ],
        },
      };
      expect(
        machineRuntimeAvailable(availableRow, runtime),
        `expected ${runtime} to be available when capabilities.runtimes reports available`,
      ).toBe(true);

      if (runtime !== 'pi') {
        const missingRow = {
          claudeCodeReport: { installed: true },
          capabilities: {
            runtimes: [
              {
                runtime,
                installState: 'not_found' as const,
                installable: true,
                authState: 'logged_out' as const,
                probedAt: 1,
              },
            ],
          },
        };
        expect(
          machineRuntimeAvailable(missingRow, runtime),
          `expected ${runtime} to be unavailable when capabilities.runtimes reports not_found`,
        ).toBe(false);
      }
    }
  });

  test('stepRuntimeFor maps every non-pi managed harness to itself (and claude -> claude-code)', () => {
    for (const harness of OAR_MANAGED_HARNESSES) {
      if (harness.id === 'pi') {
        expect(stepRuntimeFor('pi')).toBe('pi');
      } else if (harness.id === 'claude') {
        expect(stepRuntimeFor('claude')).toBe('claude-code');
        expect(stepRuntimeFor('claude-code')).toBe('claude-code');
      } else {
        expect(stepRuntimeFor(harness.id)).toBe(harness.id);
      }
    }
  });

  test('runnerVendorSignedIn requires imported capabilities.accounts and stays fail-closed for unimported or non-account harnesses', () => {
    for (const runtime of ['kimi', 'qwen', 'minimax-code', 'cursor'] as const) {
      expect(
        runnerVendorSignedIn(
          {
            claudeCodeReport: null,
            capabilities: {
              mcpServers: [],
              skills: [],
              accounts: {
                [runtime]: {
                  activeAccountId: `acct-${runtime}`,
                  accounts: [
                    { id: `acct-${runtime}`, label: runtime, state: 'signed-in', paused: false },
                  ],
                },
              },
              runtimes: [
                {
                  runtime,
                  installState: 'available',
                  installable: true,
                  authState: 'logged_in',
                  probedAt: 1,
                },
              ],
            },
          },
          runtime,
        ),
      ).toBe(true);
      expect(
        runnerVendorSignedIn(
          {
            claudeCodeReport: null,
            capabilities: {
              mcpServers: [],
              skills: [],
              runtimes: [
                {
                  runtime,
                  installState: 'available',
                  installable: true,
                  authState: 'logged_in',
                  probedAt: 1,
                },
              ],
            },
          },
          runtime,
        ),
      ).toBe(false);
    }
    expect(
      runnerVendorSignedIn(
        {
          claudeCodeReport: null,
          capabilities: {
            mcpServers: [],
            skills: [],
            runtimes: [
              {
                runtime: 'vibe',
                installState: 'available',
                installable: true,
                authState: 'logged_in',
                probedAt: 1,
              },
            ],
          },
        },
        'vibe',
      ),
    ).toBe(false);
  });

  test('missingCapabilityItems aggregates reported models from capabilities.runtimes[] across all harnesses', () => {
    const missing = missingCapabilityItems(
      {
        claudeCodeReport: null,
        capabilities: {
          mcpServers: [],
          skills: [],
          runtimes: [
            {
              runtime: 'kimi',
              installState: 'available',
              installable: true,
              authState: 'logged_in',
              models: [{ id: 'kimi-k2', name: 'Kimi K2' }],
              probedAt: 1,
            },
          ],
        },
      },
      { models: ['kimi-k2', 'missing-model'] },
    );
    expect(missing.models).toEqual(['missing-model']);
  });

  test('accountVendorOfHarnessRuntime aligns with OAR_RUNNER_ACCOUNT_VENDORS', () => {
    for (const vendor of OAR_RUNNER_ACCOUNT_VENDORS) {
      expect(accountVendorOfHarnessRuntime(vendor)).toBe(
        isRunnerOnlyAccountVendor(vendor) ? null : vendor,
      );
    }
    expect(accountVendorOfHarnessRuntime('claude-code')).toBe('claude');
    expect(accountVendorOfHarnessRuntime('kimi')).toBe('kimi');
    expect(accountVendorOfHarnessRuntime('vibe')).toBeNull();
  });
});
