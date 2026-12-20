import { z } from 'zod';

export const ARTIFACT_NOTE_BODY_MAX = 2000;

export const artifactNoteAnchorSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('element'),
    selector: z.string().max(2000),
    elementId: z.string().max(200),
    label: z.string().max(64),
    name: z.string().max(200),
    text: z.string().max(400),
    state: z.array(z.string().max(200)).max(8),
  }),
  z.object({
    kind: z.literal('point'),
    x: z.number().min(0).max(1),
    y: z.number().min(0).max(1),
  }),
]);
export type ArtifactNoteAnchor = z.infer<typeof artifactNoteAnchorSchema>;

export const artifactNoteRouteSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('question'),
    requestId: z.string().min(1).max(200),
    step: z.number().int().min(0).max(20),
  }),
  z.object({ kind: z.literal('composer') }),
]);
export type ArtifactNoteRoute = z.infer<typeof artifactNoteRouteSchema>;

export const artifactNoteCreateSchema = z.object({
  scopeKey: z.string().min(1).max(200),
  fileName: z.string().min(1).max(500),
  versionLabel: z.string().max(80).nullable(),
  n: z.number().int().min(1).max(10_000),
  anchor: artifactNoteAnchorSchema,
  body: z.string().trim().min(1).max(ARTIFACT_NOTE_BODY_MAX),
  token: z.string().min(1).max(4000),
  route: artifactNoteRouteSchema,
});
export type ArtifactNoteCreate = z.infer<typeof artifactNoteCreateSchema>;

export const artifactNoteStatusSchema = z.enum(['draft', 'sent', 'handled']);
export type ArtifactNoteStatus = z.infer<typeof artifactNoteStatusSchema>;

export const artifactNoteRecordSchema = artifactNoteCreateSchema.extend({
  id: z.string(),
  createdAt: z.number().int(),
  sentAt: z.number().int().nullable(),
  status: artifactNoteStatusSchema,
});
export type ArtifactNoteRecord = z.infer<typeof artifactNoteRecordSchema>;
