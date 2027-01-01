import { z } from 'zod';
import { epochMs, nonBlankText, recordId } from './common.js';
import {
  SCRIPT_PROBE_MAX_CONSECUTIVE_ERRORS,
  SCRIPT_PROBE_MAX_INTERVAL_SECONDS,
  SCRIPT_PROBE_MAX_PROBE_TIMEOUT_SECONDS,
  SCRIPT_PROBE_MIN_INTERVAL_SECONDS,
  SCRIPT_PROBE_MIN_PROBE_TIMEOUT_SECONDS,
  SCRIPT_PROBE_SUMMARY_MAX_CHARS,
} from './event-triggers.js';

export const machineScriptWatchStartEventSchema = z.object({
  type: z.literal('machine.watch.script.start'),
  watchId: recordId,
  command: z.string().min(1).max(4_000),
  cwd: z.string().min(1).max(4_096).optional(),
  intervalMs: z
    .number()
    .int()
    .min(SCRIPT_PROBE_MIN_INTERVAL_SECONDS * 1_000)
    .max(SCRIPT_PROBE_MAX_INTERVAL_SECONDS * 1_000),
  probeTimeoutMs: z
    .number()
    .int()
    .min(SCRIPT_PROBE_MIN_PROBE_TIMEOUT_SECONDS * 1_000)
    .max(SCRIPT_PROBE_MAX_PROBE_TIMEOUT_SECONDS * 1_000),
  deadlineAt: epochMs,
  expectStdoutRegex: z.string().min(1).max(200).optional(),
  maxConsecutiveErrors: z.number().int().min(1).max(SCRIPT_PROBE_MAX_CONSECUTIVE_ERRORS),
});
export type MachineScriptWatchStartEvent = z.infer<typeof machineScriptWatchStartEventSchema>;

export const machineScriptWatchStopEventSchema = z.object({
  type: z.literal('machine.watch.script.stop'),
  watchId: recordId,
});
export type MachineScriptWatchStopEvent = z.infer<typeof machineScriptWatchStopEventSchema>;

export const machineScriptWatchStreamEventSchemas = [
  machineScriptWatchStartEventSchema,
  machineScriptWatchStopEventSchema,
] as const;

export const scriptWatchOutcomeSchema = z.enum(['matched', 'timeout', 'probe_error']);
export type ScriptWatchOutcome = z.infer<typeof scriptWatchOutcomeSchema>;

export const machineScriptWatchEventBodySchema = z.strictObject({
  watchId: recordId,
  deliveryId: z.string().min(1).max(128),
  outcome: scriptWatchOutcomeSchema,
  probeCount: z.number().int().min(0),
  elapsedMs: z.number().int().min(0),
  exitCode: z.number().int().nullable(),
  summary: nonBlankText.max(SCRIPT_PROBE_SUMMARY_MAX_CHARS).nullable(),
  reason: nonBlankText.max(500).nullable(),
});
export type MachineScriptWatchEventBody = z.infer<typeof machineScriptWatchEventBodySchema>;
