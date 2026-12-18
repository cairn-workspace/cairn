import { z } from 'zod';

export const desktopPerfReportSchema = z
  .object({
    client: z.literal('native'),
    appVersion: z.string().trim().min(1).max(40),
    nshVersion: z.string().trim().min(1).max(40),
    startMs: z.number().min(0).max(600_000),
    jsStallMaxMs: z.number().min(0).max(600_000),
    droppedMax: z.number().min(0).max(1),
    fpsMin: z.number().min(0).max(1000),
    memoryMaxBytes: z
      .number()
      .min(0)
      .max(64 * 1024 ** 3),
    memoryLastBytes: z
      .number()
      .min(0)
      .max(64 * 1024 ** 3),
    windowSec: z.number().int().min(1).max(86_400),
    webViewOpenSec: z.number().int().min(0).max(86_400),
  })
  .strict();
export type DesktopPerfReport = z.infer<typeof desktopPerfReportSchema>;

export const desktopPerfStatusSchema = z.object({ enabled: z.boolean() });
export type DesktopPerfStatus = z.infer<typeof desktopPerfStatusSchema>;
