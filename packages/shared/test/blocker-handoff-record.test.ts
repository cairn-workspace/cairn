import { describe, expect, it } from 'vitest';
import {
  blockerDeliverySchema,
  blockerHandoffEntrySchema,
  blockerHandoffSchema,
} from '../src/protocol/blocker-handoff-record.js';

describe('blocker-handoff-record', () => {
  it('validates blockerDeliverySchema discriminated union for pr and branch variants', () => {
    expect(
      blockerDeliverySchema.parse({
        kind: 'pr',
        number: 9146,
        url: 'https://github.com/cairn-workspace/cairn/pull/9146',
        title: 'Add tests',
      }),
    ).toEqual({
      kind: 'pr',
      number: 9146,
      url: 'https://github.com/cairn-workspace/cairn/pull/9146',
      title: 'Add tests',
    });

    expect(
      blockerDeliverySchema.parse({
        kind: 'pr',
        number: 1,
        url: null,
        title: null,
      }),
    ).toEqual({ kind: 'pr', number: 1, url: null, title: null });

    expect(
      blockerDeliverySchema.parse({
        kind: 'branch',
        branch: 'feat/handoff',
        head: 'abc1234',
      }),
    ).toEqual({ kind: 'branch', branch: 'feat/handoff', head: 'abc1234' });

    expect(
      blockerDeliverySchema.parse({
        kind: 'branch',
        branch: 'feat/handoff',
        head: null,
      }),
    ).toEqual({ kind: 'branch', branch: 'feat/handoff', head: null });

    for (const invalid of [
      { kind: 'pr', number: 1.5, url: null, title: null },
      { kind: 'branch', head: null },
      { kind: 'commit', sha: 'abc' },
    ]) {
      expect(blockerDeliverySchema.safeParse(invalid).success).toBe(false);
    }
  });

  it('validates blockerHandoffEntrySchema and blockerHandoffSchema including optional report and omittedFiles', () => {
    const entry = {
      todoId: 'todo-1',
      title: 'Blocked prerequisite',
      phase: 'needs_input' as const,
      delivery: null,
      changedFiles: ['packages/shared/src/index.ts'],
      omittedFiles: 0,
      summary: 'Waiting on schema approval',
      report: { attachmentId: 'att-1', content: 'Detailed handoff notes' },
    };

    expect(blockerHandoffEntrySchema.parse(entry)).toEqual(entry);
    expect(blockerHandoffSchema.parse({ blockers: [entry] })).toEqual({ blockers: [entry] });
    expect(blockerHandoffSchema.parse({ blockers: [] })).toEqual({ blockers: [] });

    expect(blockerHandoffEntrySchema.safeParse({ ...entry, omittedFiles: -1 }).success).toBe(false);
    expect(blockerHandoffEntrySchema.safeParse({ ...entry, phase: 'invalid-phase' }).success).toBe(
      false,
    );
    expect(
      blockerHandoffEntrySchema.safeParse({ ...entry, report: { attachmentId: 'att-1' } }).success,
    ).toBe(false);
  });
});
