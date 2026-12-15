import { type HarnessDriftEntry, OAR_MANAGED_HARNESSES } from '@cairn/shared';
import { describe, expect, it } from 'vitest';
import { EN } from '../src/i18n/en.js';
import { translate, type TFunc } from '../src/i18n/translate.js';

const en: TFunc = (key, vars) => translate('en', EN, key, vars);
const zh: TFunc = (key, vars) => translate('zh', EN, key, vars);

describe('harnessAlignmentDisplay in MachineRowView (s195)', () => {
  it('hides the retry-align button when all managed OAR harnesses match server state', async () => {
    const mod = (await import('../src/resources/machine-row.js')) as Record<string, unknown>;
    expect(typeof mod.harnessAlignmentDisplay).toBe('function');
    const harnessAlignmentDisplay = mod.harnessAlignmentDisplay as (
      harnessDrift: readonly HarnessDriftEntry[] | null | undefined,
      online: boolean,
      t: TFunc,
    ) => {
      status: { testId: string; tone: 'quiet' | 'error'; text: string } | null;
      retryAlignLabel: string | null;
    };

    const allMatched: HarnessDriftEntry[] = OAR_MANAGED_HARNESSES.map((h) => ({
      runtime: h.id,
      desiredVersion: '1.0.0',
      reportedVersion: '1.0.0',
      status: 'matched',
    }));

    const zhRes = harnessAlignmentDisplay(allMatched, true, zh);
    expect(zhRes.status).toEqual({
      testId: 'machine-harness-aligned',
      tone: 'quiet',
      text: '与服务器一致',
    });
    expect(zhRes.retryAlignLabel).toBeNull();

    const enRes = harnessAlignmentDisplay(allMatched, true, en);
    expect(enRes.status).toEqual({
      testId: 'machine-harness-aligned',
      tone: 'quiet',
      text: 'Matches server',
    });
    expect(enRes.retryAlignLabel).toBeNull();
  });

  it('surfaces 重试对齐 / Retry align and red diff copy whenever any OAR harness drifts or is missing', async () => {
    const mod = (await import('../src/resources/machine-row.js')) as Record<string, unknown>;
    expect(typeof mod.harnessAlignmentDisplay).toBe('function');
    const harnessAlignmentDisplay = mod.harnessAlignmentDisplay as (
      harnessDrift: readonly HarnessDriftEntry[] | null | undefined,
      online: boolean,
      t: TFunc,
    ) => {
      status: { testId: string; tone: 'quiet' | 'error'; text: string } | null;
      retryAlignLabel: string | null;
    };

    for (const h of OAR_MANAGED_HARNESSES) {
      const drifted: HarnessDriftEntry[] = [
        {
          runtime: h.id,
          desiredVersion: '2.0.0',
          reportedVersion: '1.9.0',
          status: 'version_mismatch',
        },
      ];
      const zhRes = harnessAlignmentDisplay(drifted, true, zh);
      expect(zhRes.status?.testId).toBe('machine-harness-drift');
      expect(zhRes.status?.tone).toBe('error');
      expect(zhRes.status?.text).toContain(`${h.id} 1.9.0 → 2.0.0`);
      expect(zhRes.retryAlignLabel).toBe('重试对齐');

      const enRes = harnessAlignmentDisplay(drifted, true, en);
      expect(enRes.status?.testId).toBe('machine-harness-drift');
      expect(enRes.status?.tone).toBe('error');
      expect(enRes.status?.text).toContain(`${h.id} 1.9.0 → 2.0.0`);
      expect(enRes.retryAlignLabel).toBe('Retry align');
    }

    const missing: HarnessDriftEntry[] = [
      {
        runtime: 'antigravity',
        desiredVersion: '1.5.30',
        status: 'missing',
      },
    ];
    const missingRes = harnessAlignmentDisplay(missing, true, zh);
    expect(missingRes.status?.testId).toBe('machine-harness-drift');
    expect(missingRes.status?.text).toContain('antigravity 1.5.30');
    expect(missingRes.retryAlignLabel).toBe('重试对齐');
  });

  it('returns null status and hides button when offline or when no desired state is configured', async () => {
    const mod = (await import('../src/resources/machine-row.js')) as Record<string, unknown>;
    const harnessAlignmentDisplay = mod.harnessAlignmentDisplay as (
      harnessDrift: readonly HarnessDriftEntry[] | null | undefined,
      online: boolean,
      t: TFunc,
    ) => {
      status: { testId: string; tone: 'quiet' | 'error'; text: string } | null;
      retryAlignLabel: string | null;
    };

    const drifted: HarnessDriftEntry[] = [
      {
        runtime: 'antigravity',
        desiredVersion: '1.5.30',
        reportedVersion: '1.5.29',
        status: 'version_mismatch',
      },
    ];
    expect(harnessAlignmentDisplay(drifted, false, zh)).toEqual({
      status: null,
      retryAlignLabel: null,
    });
    expect(harnessAlignmentDisplay([], true, zh)).toEqual({
      status: null,
      retryAlignLabel: null,
    });
    expect(harnessAlignmentDisplay(undefined, true, zh)).toEqual({
      status: null,
      retryAlignLabel: null,
    });
  });
});
