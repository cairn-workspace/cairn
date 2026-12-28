import {
  askUserAttachmentIdsSchema,
  askUserQuestionSchema,
  nonBlankText,
  oarWorkerDispatchRequestSchema,
  recordId,
} from '@cairn/shared';
import { z } from 'zod';

export const oarHostToolSessionBindingShape = {
  sessionId: z.string().min(1).max(256),
  runEpoch: z.number().int().positive(),
};

export const oarHostToolSecretBodySchema = z.object({
  ...oarHostToolSessionBindingShape,
  requestId: z.string().min(1).max(256),
  name: z.string().min(1).max(200),
});

export const oarSessionModelBodySchema = z.object({
  model: nonBlankText.optional(),
  effort: nonBlankText.optional(),
});

export const oarSideQuestionBodySchema = z.object({
  question: nonBlankText,
  model: nonBlankText.optional(),
});

export const oarWorkerDispatchBodySchema = oarWorkerDispatchRequestSchema.extend({
  projectId: recordId.optional(),
});

export const oarHostToolQuestionBodySchema = z.object({
  ...oarHostToolSessionBindingShape,
  requestId: z.string().min(1).max(256),
  questions: z.array(askUserQuestionSchema).min(1).max(4),
  provenance: z.string().max(200).optional(),
  askedFor: z.array(z.string().max(256)).max(20).optional(),
  attachmentIds: askUserAttachmentIdsSchema.optional(),
});

export const oarHostToolApprovalBodySchema = z.object({
  ...oarHostToolSessionBindingShape,
  requestId: z.string().min(1).max(256),
  text: z.string().max(2000).optional(),
  type: z.string().max(200).optional(),
});

export const oarHostToolAttachmentBodySchema = z.object({
  ...oarHostToolSessionBindingShape,
  requestId: z.string().min(1).max(256),
  fileName: z.string().min(1).max(512),
  caption: z.string().max(2000).optional(),
  contentBase64: z.string().min(1),
  threadId: recordId.optional(),
});

export const oarHostToolAttachmentReadBodySchema = z.object({
  sessionId: recordId,
  runEpoch: z.number().int().positive(),
  attachmentId: z.string().min(1).max(500),
});

export const oarHostToolMentionReadBodySchema = z.object({
  sessionId: recordId,
  runEpoch: z.number().int().positive(),
  kind: z.enum(['skill', 'project', 'machine', 'todo', 'app']).optional(),
  id: z.string().min(1).max(200).optional(),
  ref: z.string().min(1).max(300).optional(),
});

export const oarHostToolConnectorListBodySchema = z.object({
  ...oarHostToolSessionBindingShape,
});

export const oarHostToolConnectorCallBodySchema = z.object({
  ...oarHostToolSessionBindingShape,
  requestId: z.string().min(1).max(256),
  toolName: z.string().min(1).max(256),
  arguments: z.record(z.string(), z.unknown()).default({}),
});

export const coordinatorRecordsQuerySchema = z
  .object({
    afterSeq: z.coerce.number().int().min(0).optional(),
    beforeSeq: z.coerce.number().int().positive().optional(),
    limit: z.coerce.number().int().positive().max(1000).default(200),
  })
  .refine((query) => query.afterSeq === undefined || query.beforeSeq === undefined, {
    message: 'afterSeq and beforeSeq are exclusive windows',
    path: ['beforeSeq'],
  });
