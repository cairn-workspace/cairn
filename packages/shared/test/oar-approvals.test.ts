import { describe, expect, it } from 'vitest';
import {
  oarApprovalActionInputSchema,
  oarApprovalActionSchema,
  oarApprovalAnswerResponseSchema,
  oarApprovalDecisionSchema,
  oarApprovalOptionSchema,
  oarApprovalPayloadSchema,
  oarApprovalSettledPayloadSchema,
} from '../src/contracts/oar-approvals.js';

describe('oar-approvals', () => {
  it('preserves unknown fields via passthrough on action input and validates typed fields', () => {
    expect(
      oarApprovalActionInputSchema.parse({
        command: 'pnpm test',
        path: '/repo',
        cwd: '/tmp/worktree',
        timeoutMs: 30_000,
      }),
    ).toEqual({
      command: 'pnpm test',
      path: '/repo',
      cwd: '/tmp/worktree',
      timeoutMs: 30_000,
    });

    expect(oarApprovalActionInputSchema.parse({})).toEqual({});
    expect(oarApprovalActionInputSchema.safeParse({ command: 42 }).success).toBe(false);
    expect(oarApprovalActionInputSchema.safeParse({ path: true }).success).toBe(false);
  });

  it('validates oarApprovalActionSchema and oarApprovalOptionSchema constraints', () => {
    expect(
      oarApprovalActionSchema.parse({
        title: 'Run shell command',
        kind: 'bash',
        toolCallId: 'tc-1',
        toolName: 'exec',
        input: { command: 'ls', extra: 1 },
      }),
    ).toEqual({
      title: 'Run shell command',
      kind: 'bash',
      toolCallId: 'tc-1',
      toolName: 'exec',
      input: { command: 'ls', extra: 1 },
    });

    expect(oarApprovalActionSchema.safeParse({ title: 'Missing kind' }).success).toBe(false);

    expect(
      oarApprovalOptionSchema.parse({
        optionId: 'opt-1',
        label: 'Allow once',
        kind: 'allow_once',
      }),
    ).toEqual({ optionId: 'opt-1', label: 'Allow once', kind: 'allow_once' });

    expect(
      oarApprovalOptionSchema.safeParse({ optionId: '', label: 'Allow', kind: 'allow_once' })
        .success,
    ).toBe(false);
    expect(
      oarApprovalOptionSchema.safeParse({ optionId: 'opt-1', label: '', kind: 'allow_once' })
        .success,
    ).toBe(false);
    expect(
      oarApprovalOptionSchema.safeParse({ optionId: 'opt-1', label: 'Allow', kind: '' }).success,
    ).toBe(false);
  });

  it('validates oarApprovalPayloadSchema with passthrough and non-empty options', () => {
    const validPayload = {
      requestId: 'req-1',
      action: { title: 'Write file', kind: 'fs' },
      options: [{ optionId: 'o1', label: 'Approve', kind: 'allow_once' }],
      extraMeta: { origin: 'worker' },
    };
    expect(oarApprovalPayloadSchema.parse(validPayload)).toEqual(validPayload);

    expect(oarApprovalPayloadSchema.safeParse({ ...validPayload, requestId: '' }).success).toBe(
      false,
    );
    expect(oarApprovalPayloadSchema.safeParse({ ...validPayload, options: [] }).success).toBe(
      false,
    );
  });

  it('validates oarApprovalSettledPayloadSchema and oarApprovalAnswerResponseSchema literals', () => {
    expect(
      oarApprovalSettledPayloadSchema.parse({
        stage: 'answered',
        requestId: 'req-1',
        answerLabel: 'Allow once',
      }),
    ).toEqual({ stage: 'answered', requestId: 'req-1', answerLabel: 'Allow once' });

    expect(
      oarApprovalSettledPayloadSchema.safeParse({
        stage: 'pending',
        requestId: 'req-1',
        answerLabel: 'Allow once',
      }).success,
    ).toBe(false);
    expect(
      oarApprovalSettledPayloadSchema.safeParse({
        stage: 'answered',
        requestId: '',
        answerLabel: 'Allow once',
      }).success,
    ).toBe(false);
    expect(
      oarApprovalSettledPayloadSchema.safeParse({
        stage: 'answered',
        requestId: 'req-1',
        answerLabel: '',
      }).success,
    ).toBe(false);

    expect(
      oarApprovalAnswerResponseSchema.parse({
        ok: true,
        requestId: 'req-1',
        answerLabel: 'Allow once',
      }),
    ).toEqual({ ok: true, requestId: 'req-1', answerLabel: 'Allow once' });

    expect(
      oarApprovalAnswerResponseSchema.safeParse({
        ok: false,
        requestId: 'req-1',
        answerLabel: 'Allow once',
      }).success,
    ).toBe(false);
    expect(
      oarApprovalAnswerResponseSchema.safeParse({
        ok: true,
        requestId: '',
        answerLabel: 'Allow once',
      }).success,
    ).toBe(false);
    expect(
      oarApprovalAnswerResponseSchema.safeParse({
        ok: true,
        requestId: 'req-1',
        answerLabel: '',
      }).success,
    ).toBe(false);
  });

  it('validates all discriminated union branches of oarApprovalDecisionSchema', () => {
    expect(oarApprovalDecisionSchema.parse({ kind: 'option', optionId: 'opt-1' })).toEqual({
      kind: 'option',
      optionId: 'opt-1',
    });
    expect(oarApprovalDecisionSchema.parse({ kind: 'allow_once' })).toEqual({
      kind: 'allow_once',
    });
    expect(oarApprovalDecisionSchema.parse({ kind: 'reject' })).toEqual({ kind: 'reject' });
    expect(oarApprovalDecisionSchema.parse({ kind: 'reject', reason: 'unsafe' })).toEqual({
      kind: 'reject',
      reason: 'unsafe',
    });
    expect(oarApprovalDecisionSchema.parse({ kind: 'cancel' })).toEqual({ kind: 'cancel' });

    expect(oarApprovalDecisionSchema.safeParse({ kind: 'option', optionId: '' }).success).toBe(
      false,
    );
    expect(oarApprovalDecisionSchema.safeParse({ kind: 'option' }).success).toBe(false);
    expect(oarApprovalDecisionSchema.safeParse({ kind: 'reject', reason: 123 }).success).toBe(
      false,
    );
    expect(oarApprovalDecisionSchema.safeParse({ kind: 'always' }).success).toBe(false);
  });
});
