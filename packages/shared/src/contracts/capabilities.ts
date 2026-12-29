import { z } from 'zod';
import { thinkingLevelSchema } from '../models/thinking-levels.js';

export const capabilitiesResponseSchema = z.object({
  thinkingLevels: z.array(thinkingLevelSchema),
  githubOAuth: z.boolean(),
  githubDeviceInstallUrl: z.string().nullable(),
  nativeFolderPicker: z.boolean().optional(),
});
export type CapabilitiesResponse = z.infer<typeof capabilitiesResponseSchema>;
