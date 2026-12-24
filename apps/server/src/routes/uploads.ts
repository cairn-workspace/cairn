import { createReadStream, readFileSync, statSync } from 'node:fs';
import { Readable } from 'node:stream';
import { isInlineAttachment, isInlineImageAttachment, servedAttachmentMime } from '@cairn/shared';
import { type Context, Hono } from 'hono';
import { z } from 'zod';
import type { AppContext } from '../context.js';
import { attachmentDownloadDisposition } from '../lib/attachment-disposition.js';
import { HttpError } from '../lib/errors.js';
import {
  grantUpload as grantAttachmentUpload,
  readAttachment,
  requireAttachmentRow,
  uploadFile as uploadAttachmentFile,
} from '../services/conversations/attachments.js';
import {
  buildDocumentPreview,
  DocumentPreviewError,
} from '../services/conversations/document-preview.js';
import {
  normalizePreviewWidth,
  readOrCreateImagePreview,
} from '../services/conversations/image-preview.js';
import { assertDeviceActive } from '../services/machines/paired-devices.js';
import { formDataBody, zodJson } from './helpers.js';

function parseByteRange(header: string, size: number): { start: number; end: number } | null {
  if (size <= 0) return null;
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header.trim());
  if (!match) return null;
  const rawStart = match[1] ?? '';
  const rawEnd = match[2] ?? '';
  if (rawStart === '' && rawEnd === '') return null;
  if (rawStart === '') {
    const suffix = Number.parseInt(rawEnd, 10);
    if (!Number.isFinite(suffix) || suffix <= 0) return null;
    return { start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = Number.parseInt(rawStart, 10);
  if (!Number.isFinite(start) || start < 0 || start >= size) return null;
  if (rawEnd === '') return { start, end: size - 1 };
  const end = Number.parseInt(rawEnd, 10);
  if (!Number.isFinite(end) || end < start) return null;
  return { start, end: Math.min(end, size - 1) };
}

const grantBodySchema = z.object({
  kind: z.literal('attachment'),
  fileName: z.string(),
  mimeType: z.string(),
  size: z.number().int().nonnegative(),
  scope: z.enum(['spec', 'message']).optional(),
});

export function createUploadRoutes(ctx: AppContext) {
  const serveAttachment = async (c: Context) => {
    const id = c.req.param('id') ?? '';
    const download = c.req.query('download') === '1';
    const { row, absPath } = readAttachment(
      {
        db: ctx.db,
        secretBox: ctx.secretBox,
        attachmentsDir: ctx.attachmentsDir,
        userId: ctx.user.id,
        teamId: ctx.team.id,
      },
      id,
    );
    const previewWidth = download ? null : normalizePreviewWidth(c.req.query('w'));
    const preview =
      previewWidth !== null && isInlineImageAttachment(row.storageKey, row.mimeType)
        ? readOrCreateImagePreview(ctx.attachmentsDir, row, absPath, previewWidth)
        : null;
    const servedPath = preview?.absPath ?? absPath;
    let size: number;
    try {
      size = statSync(servedPath).size;
    } catch {
      throw new HttpError(410, 'attachment file is gone');
    }
    const inlineAllowed =
      row.scope === 'deliverable'
        ? isInlineImageAttachment(row.storageKey, row.mimeType) ||
          row.mimeType === 'application/pdf'
        : isInlineAttachment(row.storageKey, row.mimeType);
    const baseHeaders = {
      'content-type': preview?.contentType ?? servedAttachmentMime(row.storageKey),
      'accept-ranges': 'bytes',
      'cache-control': 'private, max-age=31536000, immutable',
      'x-content-type-options': 'nosniff',
      'content-security-policy': "sandbox; default-src 'none'",
      'content-disposition': download
        ? attachmentDownloadDisposition(row.fileName)
        : inlineAllowed
          ? 'inline'
          : 'attachment',
    };
    if (c.req.method === 'HEAD') {
      return new Response(null, {
        status: 200,
        headers: {
          ...baseHeaders,
          'content-length': String(size),
        },
      });
    }
    const rangeHeader = c.req.header('range');
    if (rangeHeader) {
      const parsed = parseByteRange(rangeHeader, size);
      if (parsed === null) {
        return new Response(null, {
          status: 416,
          headers: {
            'content-range': `bytes */${size}`,
            'accept-ranges': 'bytes',
          },
        });
      }
      const stream = Readable.toWeb(
        createReadStream(servedPath, { start: parsed.start, end: parsed.end }),
      ) as ReadableStream;
      return new Response(stream, {
        status: 206,
        headers: {
          ...baseHeaders,
          'content-range': `bytes ${parsed.start}-${parsed.end}/${size}`,
          'content-length': String(parsed.end - parsed.start + 1),
        },
      });
    }
    const stream = Readable.toWeb(createReadStream(servedPath)) as ReadableStream;
    return new Response(stream, {
      status: 200,
      headers: {
        ...baseHeaders,
        'content-length': String(size),
      },
    });
  };

  return new Hono()
    .post('/api/uploads/grant', zodJson(grantBodySchema), (c) => {
      const body = c.req.valid('json');
      const out = grantAttachmentUpload(
        {
          db: ctx.db,
          secretBox: ctx.secretBox,
          attachmentsDir: ctx.attachmentsDir,
          userId: ctx.user.id,
          teamId: ctx.team.id,
        },
        {
          fileName: body.fileName,
          mimeType: body.mimeType,
          size: body.size,
          scope: body.scope ?? 'message',
        },
      );
      return c.json(out, 200);
    })
    .post('/api/uploads/upload', async (c) => {
      const form = await formDataBody(c);
      const grant = form.get('grant');
      const file = form.get('file');
      if (typeof grant !== 'string' || grant === '') {
        throw new HttpError(401, 'grant missing');
      }
      if (!(file instanceof File)) {
        throw new HttpError(400, 'file missing');
      }
      const bytes = new Uint8Array(await file.arrayBuffer());
      assertDeviceActive(c);
      const out = uploadAttachmentFile(
        {
          db: ctx.db,
          secretBox: ctx.secretBox,
          attachmentsDir: ctx.attachmentsDir,
          userId: ctx.user.id,
          teamId: ctx.team.id,
        },
        {
          grant,
          fileBytes: bytes,
          fileMimeType: file.type || 'application/octet-stream',
          fileName: file.name || '',
        },
      );
      return c.json(out, 201);
    })
    .get('/api/attachments/:id', serveAttachment)
    .get('/api/attachments/:id/document-preview', (c) => {
      const { row, absPath } = readAttachment(
        {
          db: ctx.db,
          secretBox: ctx.secretBox,
          attachmentsDir: ctx.attachmentsDir,
          userId: ctx.user.id,
          teamId: ctx.team.id,
        },
        c.req.param('id'),
      );
      try {
        return c.json(buildDocumentPreview({ name: row.fileName, buffer: readFileSync(absPath) }));
      } catch (error) {
        if (error instanceof DocumentPreviewError)
          throw new HttpError(error.statusCode, error.message);
        throw error;
      }
    })
    .get('/api/attachments/:id/thumbnail', async (c) => {
      const row = requireAttachmentRow(ctx.db, ctx.team.id, c.req.param('id'));
      const image = (await ctx.pageThumbnails?.thumbnail(row)) ?? null;
      if (image === null) throw new HttpError(404, 'no thumbnail for this attachment');
      return new Response(new Uint8Array(image), {
        status: 200,
        headers: {
          'content-type': 'image/jpeg',
          'content-length': String(image.length),
          'cache-control': 'private, max-age=86400',
          'x-content-type-options': 'nosniff',
          'content-security-policy': "sandbox; default-src 'none'",
        },
      });
    });
}
