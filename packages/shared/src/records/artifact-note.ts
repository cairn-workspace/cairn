import { z } from 'zod';

export const ARTIFACT_NOTE_BODY_MAX = 2000;

const PERCENT_SCALE = 100;

const artifactNoteAnchorBaseSchema = z.discriminatedUnion('kind', [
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
  z.object({
    kind: z.literal('region'),
    x: z.number().min(0).max(1),
    y: z.number().min(0).max(1),
    width: z.number().gt(0).max(1),
    height: z.number().gt(0).max(1),
  }),
  z.object({
    kind: z.literal('line-range'),
    startLine: z.number().int().min(1),
    endLine: z.number().int().min(1),
    excerpt: z.string().max(400).optional(),
  }),
]);

export const artifactNoteAnchorSchema = artifactNoteAnchorBaseSchema.superRefine((anchor, ctx) => {
  if (anchor.kind === 'line-range' && anchor.endLine < anchor.startLine) {
    ctx.addIssue({
      code: 'custom',
      path: ['endLine'],
      message: 'endLine must be greater than or equal to startLine',
    });
  }
});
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

export const artifactNoteUpdateSchema = z
  .object({
    body: z.string().trim().min(1).max(ARTIFACT_NOTE_BODY_MAX).optional(),
    anchor: artifactNoteAnchorSchema.optional(),
  })
  .refine((value) => value.body !== undefined || value.anchor !== undefined, {
    message: 'at least one of body or anchor is required',
  });
export type ArtifactNoteUpdate = z.infer<typeof artifactNoteUpdateSchema>;

export const artifactNoteStatusSchema = z.enum(['draft', 'sent', 'handled']);
export type ArtifactNoteStatus = z.infer<typeof artifactNoteStatusSchema>;

export const artifactNoteListQuerySchema = z.object({
  scopeKey: z.string().min(1).max(200).optional(),
  fileName: z.string().min(1).max(500).optional(),
  status: artifactNoteStatusSchema.optional(),
});
export type ArtifactNoteListQuery = z.infer<typeof artifactNoteListQuerySchema>;

export const artifactNoteRecordSchema = artifactNoteCreateSchema.extend({
  id: z.string(),
  createdAt: z.number().int(),
  sentAt: z.number().int().nullable(),
  status: artifactNoteStatusSchema,
});
export type ArtifactNoteRecord = z.infer<typeof artifactNoteRecordSchema>;

function toPercent(value: number): number {
  return Math.round(value * PERCENT_SCALE);
}

export function formatArtifactNoteAnchor(anchor: ArtifactNoteAnchor): string {
  switch (anchor.kind) {
    case 'region':
      return `[region ${toPercent(anchor.x)}%,${toPercent(anchor.y)}% ${toPercent(anchor.width)}%x${toPercent(anchor.height)}%]`;
    case 'line-range':
      return anchor.startLine === anchor.endLine
        ? `[line ${anchor.startLine}]`
        : `[lines ${anchor.startLine}-${anchor.endLine}]`;
    case 'point':
      return `[point ${toPercent(anchor.x)}%,${toPercent(anchor.y)}%]`;
    case 'element':
      return `[element ${anchor.label || anchor.selector}]`;
  }
}

export function formatArtifactNoteBundle(notes: readonly ArtifactNoteRecord[]): string {
  return [...notes]
    .sort((a, b) => a.n - b.n || a.createdAt - b.createdAt)
    .map((note) => {
      const versionPart = note.versionLabel ? ` (${note.versionLabel})` : '';
      return `${note.token}\n${note.fileName}${versionPart} ${formatArtifactNoteAnchor(note.anchor)}: ${note.body}`;
    })
    .join('\n\n');
}
