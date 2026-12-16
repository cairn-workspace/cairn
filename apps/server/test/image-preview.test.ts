import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { PhotonImage } from '@silvia-odwyer/photon/photon_rs.js';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { attachment } from '../src/db/schema.js';
import { imagePreviewKeyOf, sweepAttachments } from '../src/services/attachment-gc.js';
import { ensurePhoton, normalizePreviewWidth } from '../src/services/image-preview.js';
import { bootServer, req } from './helpers.js';

function makePng(width: number, height: number): Uint8Array {
  ensurePhoton();
  const pixels = new Uint8Array(width * height * 4);
  for (let i = 0; i < pixels.length; i += 4) {
    pixels[i] = (i / 4) % 256;
    pixels[i + 1] = 120;
    pixels[i + 2] = 200;
    pixels[i + 3] = 255;
  }
  const img = new PhotonImage(pixels, width, height);
  try {
    return img.get_bytes();
  } finally {
    img.free();
  }
}

async function uploadPng(
  s: ReturnType<typeof bootServer>,
  bytes: Uint8Array,
): Promise<{ id: string; key: string; sizeBytes: number }> {
  const grantRes = await req(s.app, 'POST', '/api/uploads/grant', {
    kind: 'attachment',
    fileName: 'shot.png',
    mimeType: 'image/png',
    size: bytes.byteLength,
  });
  expect(grantRes.status).toBe(200);
  const g = (await grantRes.json()) as { uploadUrl: string; grant: string };
  const form = new FormData();
  form.set('grant', g.grant);
  form.set('file', new Blob([new Uint8Array(bytes)], { type: 'image/png' }), 'shot.png');
  const upRes = await s.app.request(`${g.uploadUrl}/upload`, { method: 'POST', body: form });
  expect(upRes.status).toBe(201);
  return (await upRes.json()) as { id: string; key: string; sizeBytes: number };
}

describe('image preview route and cache headers', () => {
  const disposables: Array<() => void> = [];
  afterEach(() => {
    for (const dispose of disposables.splice(0)) dispose();
  });

  test('normalizePreviewWidth snaps to 360 or 960 buckets', () => {
    expect(normalizePreviewWidth(undefined)).toBeNull();
    expect(normalizePreviewWidth('0')).toBeNull();
    expect(normalizePreviewWidth('-10')).toBeNull();
    expect(normalizePreviewWidth('360')).toBe(360);
    expect(normalizePreviewWidth('480')).toBe(360);
    expect(normalizePreviewWidth('960')).toBe(960);
    expect(normalizePreviewWidth('1440')).toBe(960);
  });

  test('serves immutable cache headers, generates cached resized JPEG previews, keeps ?download=1 original, and cleans up in GC', async () => {
    const s = bootServer({});
    disposables.push(() => s.dispose());
    const png = makePng(1200, 800);
    const uploaded = await uploadPng(s, png);

    const origRes = await s.app.request(`/api/attachments/${uploaded.id}`);
    expect(origRes.status).toBe(200);
    expect(origRes.headers.get('cache-control')).toBe('private, max-age=31536000, immutable');
    expect(origRes.headers.get('content-type')).toBe('image/png');
    expect((await origRes.arrayBuffer()).byteLength).toBe(png.byteLength);

    const previewRes = await s.app.request(`/api/attachments/${uploaded.id}?w=360`);
    expect(previewRes.status).toBe(200);
    expect(previewRes.headers.get('content-type')).toBe('image/jpeg');
    expect(previewRes.headers.get('cache-control')).toBe('private, max-age=31536000, immutable');
    const previewBytes = await previewRes.arrayBuffer();
    expect(previewBytes.byteLength).toBeGreaterThan(0);
    expect(previewBytes.byteLength).toBeLessThan(png.byteLength);

    const cachedPath = join(
      s.attachmentsDir,
      imagePreviewKeyOf({ id: uploaded.id, teamId: s.team.id }, 360),
    );
    expect(existsSync(cachedPath)).toBe(true);

    const dlRes = await s.app.request(`/api/attachments/${uploaded.id}?w=360&download=1`);
    expect(dlRes.status).toBe(200);
    expect(dlRes.headers.get('content-type')).toBe('image/png');
    expect((await dlRes.arrayBuffer()).byteLength).toBe(png.byteLength);

    s.db.update(attachment).set({ createdAt: 0 }).where(eq(attachment.id, uploaded.id)).run();
    sweepAttachments(
      {
        db: s.db,
        attachmentsDir: s.attachmentsDir,
        logger: { info: () => {}, debug: () => {} },
      },
      Date.now(),
    );
    expect(existsSync(cachedPath)).toBe(false);
  });
});
