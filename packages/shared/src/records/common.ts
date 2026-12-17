import { z } from 'zod';
import { PHASE_VALUES } from '../phase.js';

export const MAX_EPOCH_MS = 8_640_000_000_000_000;

export const epochMs = z.number().int();

export const dateRangeEpochMs = epochMs.min(-MAX_EPOCH_MS).max(MAX_EPOCH_MS);

export const nonBlankText = z.string().trim().min(1);

export const recordId = z.string();

export const phaseSchema = z.enum(PHASE_VALUES);
