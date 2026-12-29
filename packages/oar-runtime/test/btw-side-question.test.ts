import type { AvailableInstallation, Runtime } from '@botiverse/oar';
import { describe, expect, test } from 'vitest';
import { planHarnessDegradations } from '../src/harnesses/harness-fallback.js';
import { askSideQuestion, supportsNativeSideQuestion } from '../src/index.js';

const INSTALLATION = {
  kind: 'available',
  via: 'executable',
  command: '/bin/fake',
  version: '2.1.350',
} as AvailableInstallation;

describe('/btw cache-safe zero-tool side-question planning', () => {
  test('never plans side_question as queued_turn when native sideQuestion is absent', () => {
    const plan = planHarnessDegradations({
      runtime: 'codex',
      declaration: { sideQuestion: false },
      session: { canSteer: true, canCompact: true },
      droppedOptions: [],
    });
    const entry = plan.find((item) => item.control === 'side_question');
    expect(entry).toEqual({
      control: 'side_question',
      mode: 'isolated_read_only',
      reason: 'no native side question; answered via cache-safe isolated read-only call',
    });
  });

  test('plans native prompt-cache zero-tool side_question when declared supported', () => {
    const plan = planHarnessDegradations({
      runtime: 'claude',
      declaration: { sideQuestion: true },
      session: { canSteer: true, canCompact: true },
      droppedOptions: [],
    });
    const entry = plan.find((item) => item.control === 'side_question');
    expect(entry?.mode).toBe('native');
  });

  test('supportsNativeSideQuestion checks runtime capability declaration accurately', async () => {
    const nativeRuntime: Partial<Runtime> = {
      id: 'claude',
      session: async () => {
        throw new Error('main session must not be opened for side questions');
      },
      sessionCapabilities: () => ({ sideQuestion: true }),
      sideQuestion: async (_inst, opts) => ({
        kind: 'ok',
        answer: `cached:${opts.question}`,
      }),
    };
    const noNativeRuntime: Partial<Runtime> = {
      id: 'codex',
      session: async () => {
        throw new Error('main session must not be opened for side questions');
      },
      sessionCapabilities: () => ({ sideQuestion: false }),
    };

    expect(supportsNativeSideQuestion(nativeRuntime as Runtime, INSTALLATION)).toBe(true);
    expect(supportsNativeSideQuestion(noNativeRuntime as Runtime, INSTALLATION)).toBe(false);

    const res = await askSideQuestion(nativeRuntime as Runtime, INSTALLATION, {
      sessionId: 'sess-native-1',
      cwd: '/tmp',
      question: 'which file owns auth?',
    });
    expect(res).toEqual({ kind: 'ok', answer: 'cached:which file owns auth?' });
  });
});
