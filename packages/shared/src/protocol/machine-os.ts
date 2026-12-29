import { z } from 'zod';

export const osDistributionSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9._-]+$/);

export const osVersionSchema = z
  .string()
  .min(1)
  .max(32)
  .regex(/^[A-Za-z0-9._-]+$/);

export function parseReportedOsIdentity(rec: Record<string, unknown>): {
  osDistribution?: string;
  osVersion?: string;
} {
  const osDistribution = osDistributionSchema.safeParse(rec.osDistribution);
  const osVersion = osVersionSchema.safeParse(rec.osVersion);
  return {
    ...(osDistribution.success ? { osDistribution: osDistribution.data } : {}),
    ...(osVersion.success ? { osVersion: osVersion.data } : {}),
  };
}
