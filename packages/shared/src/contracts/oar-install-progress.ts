import { z } from 'zod';

export const oarRuntimeInstallProgressUnitSchema = z.enum(['bytes', 'packages', 'percent']);
export type OarRuntimeInstallProgressUnit = z.infer<typeof oarRuntimeInstallProgressUnitSchema>;

export const oarRuntimeInstallProgressPhaseSchema = z.enum([
  'started',
  'progress',
  'completed',
  'failed',
]);
export type OarRuntimeInstallProgressPhase = z.infer<typeof oarRuntimeInstallProgressPhaseSchema>;

export const oarRuntimeInstallProgressSchema = z.object({
  stageIndex: z.number().int().nonnegative(),
  totalStages: z.number().int().positive(),
  step: z.string().min(1).max(128),
  phase: oarRuntimeInstallProgressPhaseSchema,
  completed: z.number().nonnegative().optional(),
  total: z.number().nonnegative().optional(),
  unit: oarRuntimeInstallProgressUnitSchema.optional(),
  message: z.string().max(400).optional(),
});
export type OarRuntimeInstallProgress = z.infer<typeof oarRuntimeInstallProgressSchema>;
