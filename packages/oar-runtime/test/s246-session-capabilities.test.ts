import type { AvailableInstallation, ContextBreakdown, Runtime } from '@botiverse/oar';
import { describe, expect, test } from 'vitest';
import { askSideQuestion, type OarRuntimeSession, OarWorkerControl } from '../src/index.js';

const INSTALLATION = {
  kind: 'available',
  via: 'executable',
  command: '/bin/fake',
  version: '1.0.0',
} as AvailableInstallation;

describe('s246 OAR session capabilities (compact, setModel, setEffort, contextBreakdown, sideQuestion)', () => {
  test('OarWorkerControl delegates compact, contextBreakdown, setModel, setEffort when supported', async () => {
    const breakdown: ContextBreakdown = {
      tokens: 12_000,
      contextWindow: 200_000,
      categories: [
        { name: 'System prompt', tokens: 3_000, kind: 'used' },
        { name: 'MCP tools', tokens: 4_000, kind: 'used' },
        { name: 'memory', tokens: 2_000, kind: 'used' },
        { name: 'Autocompact buffer', tokens: 3_000, kind: 'reserved' },
      ],
    };
    const currentSession: OarRuntimeSession = {
      id: 'sess-s246-1',
      rawEvents: () => () => {},
      prompt: async () => ({ kind: 'accepted' }),
      deliver: async () => ({ landed: 'queued', inputId: 'in-1', result: { kind: 'accepted' } }),
      abort: async () => ({ kind: 'accepted' }),
      dispose: async () => {},
      compact: async () => ({ kind: 'completed' }),
      contextBreakdown: async () => breakdown,
      setModel: async () => ({ kind: 'accepted' }),
      setEffort: async () => ({ kind: 'accepted' }),
    };

    const control = new OarWorkerControl();
    expect(await control.compact()).toEqual({
      kind: 'failed',
      reason: 'the live worker session does not support manual compaction',
    });
    expect(await control.contextBreakdown()).toBeNull();
    expect(await control.setModel('claude-opus-4-6')).toMatchObject({
      kind: 'rejected',
      code: 'unsupported',
    });
    expect(await control.setEffort('high')).toMatchObject({
      kind: 'rejected',
      code: 'unsupported',
    });

    control.attach(currentSession);
    expect(await control.compact()).toEqual({ kind: 'completed' });
    expect(await control.contextBreakdown()).toEqual(breakdown);
    expect(await control.setModel('claude-opus-4-6')).toEqual({ kind: 'accepted' });
    expect(await control.setEffort('high')).toEqual({ kind: 'accepted' });
  });

  test('askSideQuestion invokes runtime.sideQuestion when supported and degrades cleanly when missing', async () => {
    const withSide: Partial<Runtime> = {
      id: 'claude',
      session: async () => {
        throw new Error('unused');
      },
      sideQuestion: async (_inst: AvailableInstallation, opts: { question: string }) => ({
        kind: 'ok' as const,
        answer: `side:${opts.question}`,
      }),
    };

    const okRes = await askSideQuestion(withSide as Runtime, INSTALLATION, {
      sessionId: 'sess-s246-2',
      cwd: '/tmp',
      question: 'what is the current branch?',
    });
    expect(okRes).toEqual({ kind: 'ok', answer: 'side:what is the current branch?' });

    const withoutSide: Partial<Runtime> = {
      id: 'fake',
      session: async () => {
        throw new Error('unused');
      },
    };
    const unsupportedRes = await askSideQuestion(withoutSide as Runtime, INSTALLATION, {
      sessionId: 'sess-s246-2',
      cwd: '/tmp',
      question: 'what is the current branch?',
    });
    expect(unsupportedRes).toEqual({
      kind: 'failed',
      reason: 'runtime fake does not support native sideQuestion',
    });
  });
});
