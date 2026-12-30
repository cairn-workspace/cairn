import { z } from 'zod';

const RUNNER_OPTIONAL_CAPABILITY_KEYS = ['cua', 'voice', 'webFetch'] as const;

export type RunnerOptionalCapabilityKey = (typeof RUNNER_OPTIONAL_CAPABILITY_KEYS)[number];

export const runnerCapabilityTogglesSchema = z.object({
  cua: z.boolean().default(true),
  voice: z.boolean().default(true),
  webFetch: z.boolean().default(true),
});

export type RunnerCapabilityToggles = z.infer<typeof runnerCapabilityTogglesSchema>;

export const runnerCapabilityTogglesPatchSchema = z
  .object({
    cua: z.boolean().optional(),
    voice: z.boolean().optional(),
    webFetch: z.boolean().optional(),
  })
  .strict();

export type RunnerCapabilityTogglesPatch = z.infer<typeof runnerCapabilityTogglesPatchSchema>;

export const DEFAULT_RUNNER_CAPABILITY_TOGGLES: Readonly<RunnerCapabilityToggles> = Object.freeze({
  cua: true,
  voice: true,
  webFetch: true,
});

export interface RunnerCapabilitySnapshot {
  readonly toggles: RunnerCapabilityToggles;
  readonly loaded: readonly RunnerOptionalCapabilityKey[];
  readonly updatedAt: number | null;
}
