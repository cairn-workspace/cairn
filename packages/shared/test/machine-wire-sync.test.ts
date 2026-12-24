import { describe, expect, it } from 'vitest';
import {
  MACHINE_WIRE_EXTENSIONS,
  machineAttachmentResponseSchema,
  machineLocaleResponseSchema,
  machineSyncResponseSchema,
} from '../src/protocol/machine-wire-sync.js';

describe('machine-wire-sync', () => {
  it('validates locale, attachment, and sync responses', () => {
    expect(machineLocaleResponseSchema.parse({ locale: 'zh' })).toEqual({ locale: 'zh' });
    expect(
      machineAttachmentResponseSchema.parse({
        fileName: 'note.txt',
        mimeType: 'text/plain',
        sizeBytes: 4,
        contentBase64: 'dGVzdA==',
      }).fileName,
    ).toBe('note.txt');
    expect(
      machineSyncResponseSchema.parse({
        syncRevision: 'rev-1',
        skills: [],
        mcpServers: [],
      }).syncRevision,
    ).toBe('rev-1');
    expect(MACHINE_WIRE_EXTENSIONS.length).toBeGreaterThan(0);
  });
});
