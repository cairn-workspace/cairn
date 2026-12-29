import { z } from 'zod';
import { artifactKindSchema } from './artifact.js';

export const DESIGN_VIEWPORTS = ['desktop', 'tablet', 'mobile'] as const;
export const designViewportSchema = z.enum(DESIGN_VIEWPORTS);
export type DesignViewport = z.infer<typeof designViewportSchema>;

export const designVersionSourceSchema = z.enum(['agent', 'restore', 'user']);
export type DesignVersionSource = z.infer<typeof designVersionSourceSchema>;

export const designVersionRecordSchema = z.object({
  id: z.string(),
  todoId: z.string(),
  fileName: z.string(),
  seq: z.number().int().min(1),
  attachmentId: z.string(),
  sizeBytes: z.number().int().min(0),
  source: designVersionSourceSchema,
  restoredFromSeq: z.number().int().min(1).nullable(),
  createdAt: z.number().int(),
});
export type DesignVersionRecord = z.infer<typeof designVersionRecordSchema>;

export const designPageRecordSchema = z.object({
  fileName: z.string(),
  kind: artifactKindSchema,
  current: designVersionRecordSchema,
  versionCount: z.number().int().min(1),
  shareToken: z.string().nullable(),
});
export type DesignPageRecord = z.infer<typeof designPageRecordSchema>;

export const artifactSourceSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('task'), todoId: z.string(), title: z.string() }),
  z.object({ type: z.literal('chat'), threadId: z.string(), title: z.string() }),
]);
export type ArtifactSource = z.infer<typeof artifactSourceSchema>;

export const artifactListEntrySchema = z.object({
  scopeKey: z.string(),
  fileName: z.string(),
  kind: artifactKindSchema,
  attachmentId: z.string(),
  sizeBytes: z.number().int().min(0),
  versionCount: z.number().int().min(1),
  updatedAt: z.number().int(),
  projectId: z.string().nullable(),
  archived: z.boolean(),
  source: artifactSourceSchema,
});
export type ArtifactListEntry = z.infer<typeof artifactListEntrySchema>;

export function designPagePath(versionId: string): string {
  return `/api/design/versions/${encodeURIComponent(versionId)}/page`;
}
