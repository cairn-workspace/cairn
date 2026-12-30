import { z } from 'zod';

export const DELIVERABLES_MESSAGE_PREFIX = 'deliverables-';
export const infoReportMessageSchema = z.object({
  kind: z.literal('info-report'),
  attachmentId: z.string(),
  attachmentToken: z.string(),
  content: z.string(),
});

export type InfoReportMessage = z.infer<typeof infoReportMessageSchema>;
