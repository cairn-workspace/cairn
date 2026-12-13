import type { InstallationSnapshot } from '@botiverse/oar';
import { describe, expect, it } from 'vitest';
import {
  checkInstallationSuggestedVersion,
  summarizeInstallation,
} from '../src/runtime/oar/sessionless.js';

describe('s156: suggested-versions advisory on installation summaries', () => {
  it('flags outdated runtime versions via @botiverse/oar/suggested-versions', () => {
    const outdatedSnapshot = {
      kind: 'available',
      via: 'executable',
      executable: '/usr/local/bin/claude',
      version: '0.1.0',
    } as unknown as InstallationSnapshot;

    const advice = checkInstallationSuggestedVersion('claude', outdatedSnapshot);
    expect(advice).not.toBeNull();
    expect(advice?.runtime).toBe('claude');
    expect(advice?.installedVersion).toBe('0.1.0');
    expect(advice?.suggestedMinVersion).toBeTruthy();
    expect(advice?.reason).toBeTruthy();

    const summary = summarizeInstallation(outdatedSnapshot, 'claude');
    expect(summary.kind).toBe('available');
    expect(summary.suggestedUpgrade).toEqual(advice);
  });

  it('omits suggestedUpgrade when version meets or exceeds floor or when unavailable', () => {
    const currentSnapshot = {
      kind: 'available',
      via: 'executable',
      executable: '/usr/local/bin/claude',
      version: '999.0.0',
    } as unknown as InstallationSnapshot;

    expect(checkInstallationSuggestedVersion('claude', currentSnapshot)).toBeNull();

    const current = summarizeInstallation(currentSnapshot, 'claude');
    expect(current.suggestedUpgrade).toBeUndefined();

    const missing = summarizeInstallation(
      { kind: 'not_found' } as unknown as InstallationSnapshot,
      'claude',
    );
    expect(missing.suggestedUpgrade).toBeUndefined();
  });
});
