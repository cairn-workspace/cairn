import { z } from 'zod';

export const acpAgentConfigSchema = z.object({
  id: z.string().min(1).max(100),
  name: z.string().min(1).max(200),
  command: z.string().min(1).max(4096),
  args: z.array(z.string().max(4096)).max(100).optional(),
  env: z.record(z.string(), z.string()).optional(),
});
export type AcpAgentConfig = z.infer<typeof acpAgentConfigSchema>;

export const acpConfigSchema = z.object({
  agents: z.array(acpAgentConfigSchema).max(100),
  disabledPresetIds: z.array(z.string().min(1).max(100)).max(100).optional(),
});
export type AcpConfig = z.infer<typeof acpConfigSchema>;
