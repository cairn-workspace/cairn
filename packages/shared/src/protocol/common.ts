import { z } from 'zod';
import {
  PHASE_VALUES,
  SESSION_PROCESS_STATE_VALUES,
  TODO_LIFECYCLE_VALUES,
  TODO_WAIT_REASON_VALUES,
} from './phase.js';

export const MAX_EPOCH_MS = 8_640_000_000_000_000;

export const epochMs = z.number().int();

export const dateRangeEpochMs = epochMs.min(-MAX_EPOCH_MS).max(MAX_EPOCH_MS);

export const nonBlankText = z.string().trim().min(1);

export const recordId = z.string();

export const phaseSchema = z.enum(PHASE_VALUES);
export const todoLifecycleSchema = z.enum(TODO_LIFECYCLE_VALUES);
export const todoWaitReasonSchema = z.enum(TODO_WAIT_REASON_VALUES);
export const sessionProcessStateSchema = z.enum(SESSION_PROCESS_STATE_VALUES);

export const ROLE_NOTE_MAX = 280;
export const ROLE_TAG_MAX_LEN = 32;
export const ROLE_TAGS_MAX = 16;

export const roleNoteSchema = z
  .string()
  .trim()
  .max(ROLE_NOTE_MAX)
  .transform((value) => (value === '' ? null : value));

export const roleTagSchema = z
  .string()
  .trim()
  .min(1)
  .max(ROLE_TAG_MAX_LEN)
  .regex(/^\P{C}+$/u);

export const roleTagsSchema = z
  .array(roleTagSchema)
  .max(ROLE_TAGS_MAX)
  .transform((tags) => {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const tag of tags) {
      const key = tag.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(tag);
    }
    return out;
  });

export const messageArrivalSchema = z.enum(['interrupt', 'steer', 'queue']);
export type MessageArrival = z.infer<typeof messageArrivalSchema>;
