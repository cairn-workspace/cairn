import { describe, expect, it } from 'vitest';
import {
  globalInstructionConflictSchema,
  MAX_GLOBAL_INSTRUCTIONS_BYTES,
  teamGlobalInstructionsRecordSchema,
  updateGlobalInstructionsBodySchema,
} from '../src/contracts/global-instructions.js';

describe('global-instructions', () => {
  it('exposes the 512 KB byte cap and enforces it on updateGlobalInstructionsBodySchema', () => {
    expect(MAX_GLOBAL_INSTRUCTIONS_BYTES).toBe(512_000);

    const exact = 'a'.repeat(MAX_GLOBAL_INSTRUCTIONS_BYTES);
    expect(updateGlobalInstructionsBodySchema.parse({ content: exact }).content.length).toBe(
      512_000,
    );
    expect(updateGlobalInstructionsBodySchema.parse({ content: '' })).toEqual({ content: '' });

    expect(
      updateGlobalInstructionsBodySchema.safeParse({
        content: 'a'.repeat(MAX_GLOBAL_INSTRUCTIONS_BYTES + 1),
      }).success,
    ).toBe(false);
    expect(updateGlobalInstructionsBodySchema.safeParse({ content: null }).success).toBe(false);
  });

  it('validates globalInstructionConflictSchema bounds, nullables, and required identifiers', () => {
    const validConflict = {
      id: 'conf-1',
      machineId: 'machine-1',
      machineName: 'Mac Studio',
      sourcePath: '/Users/dev/.cairn/AGENTS.md',
      content: '# Global rules',
      contentHash: 'sha256:abc123',
      baseHash: null,
      detectedAt: 1_700_000_000_000,
    };
    expect(globalInstructionConflictSchema.parse(validConflict)).toEqual(validConflict);

    expect(
      globalInstructionConflictSchema.parse({
        id: 'c'.repeat(128),
        machineId: 'm-1',
        machineName: 'n'.repeat(128),
        sourcePath: null,
        content: '',
        contentHash: 'h'.repeat(128),
        detectedAt: 0,
      }),
    ).toMatchObject({ id: 'c'.repeat(128), sourcePath: null });

    for (const invalid of [
      { ...validConflict, id: '' },
      { ...validConflict, id: 'c'.repeat(129) },
      { ...validConflict, machineId: 123 },
      { ...validConflict, machineName: '' },
      { ...validConflict, machineName: 'n'.repeat(129) },
      { ...validConflict, sourcePath: 'p'.repeat(1001) },
      { ...validConflict, content: 'x'.repeat(MAX_GLOBAL_INSTRUCTIONS_BYTES + 1) },
      { ...validConflict, contentHash: '' },
      { ...validConflict, contentHash: 'h'.repeat(129) },
      { ...validConflict, baseHash: 'b'.repeat(129) },
      { ...validConflict, detectedAt: 12.5 },
    ]) {
      expect(globalInstructionConflictSchema.safeParse(invalid).success).toBe(false);
    }
  });

  it('validates teamGlobalInstructionsRecordSchema with nullable fields and nested conflicts', () => {
    const emptyRecord = {
      teamId: 'team-1',
      content: null,
      contentHash: null,
      updatedAt: null,
      updatedByMachineId: null,
      conflicts: [],
    };
    expect(teamGlobalInstructionsRecordSchema.parse(emptyRecord)).toEqual(emptyRecord);

    const populatedRecord = {
      teamId: 'team-1',
      content: 'Always run tests.',
      contentHash: 'h'.repeat(128),
      updatedAt: 1_700_000_000_000,
      updatedByMachineId: 'machine-1',
      conflicts: [
        {
          id: 'conf-1',
          machineId: 'machine-2',
          machineName: 'Linux Box',
          content: 'Different rules',
          contentHash: 'sha256:def456',
          detectedAt: 1_700_000_000_500,
        },
      ],
    };
    expect(teamGlobalInstructionsRecordSchema.parse(populatedRecord)).toEqual(populatedRecord);

    for (const invalid of [
      { ...emptyRecord, teamId: 123 },
      { ...emptyRecord, content: 'x'.repeat(MAX_GLOBAL_INSTRUCTIONS_BYTES + 1) },
      { ...emptyRecord, contentHash: 'h'.repeat(129) },
      { ...emptyRecord, updatedAt: 12.5 },
      { ...emptyRecord, updatedByMachineId: 123 },
      { ...emptyRecord, conflicts: [{ id: '' }] },
    ]) {
      expect(teamGlobalInstructionsRecordSchema.safeParse(invalid).success).toBe(false);
    }
  });
});
