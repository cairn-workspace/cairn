import { z } from 'zod';
import type { Locale } from '../i18n/server-notice.js';
import { fill } from '../i18n/ui/fill.js';
import { UI_SHARED } from '../i18n/ui/shared.js';
import {
  type ArtifactAnchor,
  artifactAnchorSchema,
  artifactKindSchema,
  describeAnchor,
} from './artifact.js';

export const DESIGN_LIMITS = {
  noteChars: 2000,
  textChars: 160,
  htmlHintChars: 180,
  selectorChars: 1000,
  labelChars: 80,
  elementIdChars: 200,
  styleValueChars: 120,
  commentsPerSend: 50,
  markBytes: 5 * 1024 * 1024,
} as const;

export const DESIGN_VIEWPORTS = ['desktop', 'tablet', 'mobile'] as const;
export const designViewportSchema = z.enum(DESIGN_VIEWPORTS);
export type DesignViewport = z.infer<typeof designViewportSchema>;

export const designVersionSourceSchema = z.enum(['agent', 'restore', 'user']);
export type DesignVersionSource = z.infer<typeof designVersionSourceSchema>;

export const designCommentStatusSchema = z.enum(['open', 'sent', 'resolved']);
export type DesignCommentStatus = z.infer<typeof designCommentStatusSchema>;

export const designRectSchema = z.object({
  x: z.number().finite(),
  y: z.number().finite(),
  width: z.number().finite().min(0),
  height: z.number().finite().min(0),
});
export type DesignRect = z.infer<typeof designRectSchema>;

export const DESIGN_STYLE_KEYS = [
  'color',
  'backgroundColor',
  'fontSize',
  'fontWeight',
  'fontFamily',
  'lineHeight',
] as const;
export const designStyleSchema = z
  .object(
    Object.fromEntries(
      DESIGN_STYLE_KEYS.map((key) => [
        key,
        z.string().max(DESIGN_LIMITS.styleValueChars).optional(),
      ]),
    ) as Record<(typeof DESIGN_STYLE_KEYS)[number], z.ZodOptional<z.ZodString>>,
  )
  .strict();
export type DesignStyle = z.infer<typeof designStyleSchema>;

export const designTargetSchema = z.object({
  elementId: z.string().max(DESIGN_LIMITS.elementIdChars),
  selector: z.string().max(DESIGN_LIMITS.selectorChars),
  label: z.string().max(DESIGN_LIMITS.labelChars),
  text: z.string().max(DESIGN_LIMITS.textChars),
  htmlHint: z.string().max(DESIGN_LIMITS.htmlHintChars),
  position: designRectSchema,
  style: designStyleSchema.nullable(),
});
export type DesignTarget = z.infer<typeof designTargetSchema>;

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
  openComments: z.number().int().min(0),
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

export const designCommentRecordSchema = designTargetSchema.extend({
  id: z.string(),
  todoId: z.string(),
  fileName: z.string(),
  versionId: z.string(),
  versionSeq: z.number().int().min(1),
  pin: z.number().int().min(1),
  viewport: designViewportSchema,
  note: z.string(),
  markAttachmentId: z.string().nullable(),
  status: designCommentStatusSchema,
  messageId: z.string().nullable(),
  anchor: artifactAnchorSchema.nullable(),
  sentAt: z.number().int().nullable(),
  handledSeq: z.number().int().min(1).nullable(),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
});
export type DesignCommentRecord = z.infer<typeof designCommentRecordSchema>;

const designCommentTargetSchema = designTargetSchema.extend({
  versionId: z.string().min(1),
  viewport: designViewportSchema,
  anchor: artifactAnchorSchema.nullable().optional(),
});

function hasTarget(v: { selector: string; anchor?: ArtifactAnchor | null | undefined }): boolean {
  return v.selector !== '' || (v.anchor ?? null) !== null;
}

export const designCommentRetargetSchema = designCommentTargetSchema.refine(
  hasTarget,
  'a comment needs an element or an anchor',
);
export type DesignCommentRetarget = z.infer<typeof designCommentRetargetSchema>;

export const designCommentCreateSchema = designCommentTargetSchema
  .extend({
    note: z.string().trim().min(1).max(DESIGN_LIMITS.noteChars),
    markAttachmentId: z.string().min(1).optional(),
  })
  .refine(hasTarget, 'a comment needs an element or an anchor');
export type DesignCommentCreate = z.infer<typeof designCommentCreateSchema>;

export const designCommentPatchSchema = z
  .object({
    note: z.string().trim().min(1).max(DESIGN_LIMITS.noteChars).optional(),
    status: z.enum(['open', 'resolved']).optional(),
    retarget: designCommentRetargetSchema.optional(),
  })
  .refine(
    (v) => [v.note, v.status, v.retarget].filter((x) => x !== undefined).length === 1,
    'change one thing at a time',
  );
export type DesignCommentPatch = z.infer<typeof designCommentPatchSchema>;

export const designCommentIdsSchema = z
  .array(z.string().min(1))
  .min(1)
  .max(DESIGN_LIMITS.commentsPerSend);

export const designShareRecordSchema = z.object({
  token: z.string(),
  path: z.string(),
  createdAt: z.number().int(),
});
export type DesignShareRecord = z.infer<typeof designShareRecordSchema>;

export function designPagePath(versionId: string): string {
  return `/api/design/versions/${encodeURIComponent(versionId)}/page`;
}

export function designSharePath(token: string): string {
  return `/s/${encodeURIComponent(token)}`;
}

function oneLine(value: string): string {
  return Array.from(value, (ch) => {
    const code = ch.charCodeAt(0);
    return code < 0x20 || code === 0x7f || code === 0x2028 || code === 0x2029 ? ' ' : ch;
  }).join('');
}

type BlockComment = Pick<
  DesignCommentRecord,
  | 'fileName'
  | 'versionSeq'
  | 'pin'
  | 'label'
  | 'elementId'
  | 'selector'
  | 'text'
  | 'note'
  | 'markAttachmentId'
  | 'anchor'
>;

function elementOf(c: BlockComment, locale: Locale): string {
  if (c.elementId !== '') return `${oneLine(c.label)}[data-od-id="${oneLine(c.elementId)}"]`;
  if (c.markAttachmentId !== null) return UI_SHARED['design.element.page_annotation'][locale];
  return oneLine(c.selector);
}

function targetOf(c: BlockComment, locale: Locale): string {
  if (c.anchor === null) return elementOf(c, locale);
  const where = describeAnchor(c.anchor, locale);
  return c.anchor.type === 'slide' && (c.elementId !== '' || c.selector !== '')
    ? `${where} · ${elementOf(c, locale)}`
    : where;
}

export function renderDesignCommentBlock(
  input: {
    todoRef: string;
    comments: readonly BlockComment[];
    markTokens?: ReadonlyMap<string, string>;
  },
  locale: Locale = 'zh',
): string {
  const lines = [fill(UI_SHARED['design.comment.header'][locale], { todoRef: input.todoRef })];
  for (const c of input.comments) {
    const text =
      c.text !== ''
        ? fill(UI_SHARED['design.comment.current_text'][locale], { text: oneLine(c.text) })
        : '';
    lines.push(
      fill(UI_SHARED['design.comment.line'][locale], {
        pin: c.pin,
        fileName: c.fileName,
        version: c.versionSeq,
        target: targetOf(c, locale),
        text,
        note: c.note,
      }),
    );
    const mark =
      c.markAttachmentId === null ? undefined : input.markTokens?.get(c.markAttachmentId);
    if (mark !== undefined) lines.push(UI_SHARED['design.comment.mark'][locale], mark);
  }
  return lines.join('\n');
}

const CIRCLED = '①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮⑯⑰⑱⑲⑳';

function pinMark(pin: number): string {
  return pin >= 1 && pin <= CIRCLED.length ? (CIRCLED[pin - 1] as string) : `(${pin})`;
}

export function renderArtifactCommentSummary(
  comments: readonly Pick<
    DesignCommentRecord,
    'fileName' | 'versionSeq' | 'pin' | 'text' | 'note'
  >[],
  locale: Locale = 'zh',
): string {
  const files = [
    ...new Set(
      comments.map((c) =>
        fill(UI_SHARED['design.comment.file_version'][locale], {
          fileName: c.fileName,
          version: c.versionSeq,
        }),
      ),
    ),
  ];
  const lines = [
    fill(UI_SHARED['design.comment.summary'][locale], {
      count: comments.length,
      files: files.join(UI_SHARED['design.list_separator'][locale]),
    }),
  ];
  for (const c of comments) {
    lines.push(`${pinMark(c.pin)} ${oneLine(c.note)}`);
    if (c.text !== '') {
      lines.push(fill(UI_SHARED['design.comment.summary_text'][locale], { text: oneLine(c.text) }));
    }
  }
  return lines.join('\n');
}
