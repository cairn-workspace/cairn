import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PhotonImage } from '@silvia-odwyer/photon/photon_rs.js';
import { eq } from 'drizzle-orm';
import sharp from 'sharp';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { attachment } from '../src/db/schema.js';
import {
  imagePreviewKeyOf,
  sweepAttachmentBatches,
} from '../src/services/conversations/attachment-gc.js';
import {
  ensurePhoton,
  normalizePreviewWidth,
  readOrCreateImagePreview,
} from '../src/services/conversations/image-preview.js';
import { bootServer, req } from './helpers.js';

function sweepAttachments(deps: Parameters<typeof sweepAttachmentBatches>[0], now?: number) {
  const batches = sweepAttachmentBatches(deps, now);
  let result = batches.next();
  while (!result.done) result = batches.next();
  return result.value;
}

vi.mock('node:fs', async (original) => {
  const actual = await original<typeof import('node:fs')>();
  return { ...actual, readFileSync: vi.fn(actual.readFileSync) };
});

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

  test('ensurePhoton initializes photon WASM only once across repeated calls', () => {
    ensurePhoton();
    vi.mocked(readFileSync).mockClear();
    ensurePhoton();
    expect(readFileSync).not.toHaveBeenCalled();
  });

  test('skips resizing small JPEGs while still converting small PNGs to JPEG previews', async () => {
    const s = bootServer({});
    disposables.push(() => s.dispose());

    const smallJpg = await sharp({
      create: { width: 200, height: 150, channels: 3, background: '#2266aa' },
    })
      .jpeg({ quality: 80 })
      .toBuffer();
    const jpgPath = join(s.attachmentsDir, 'small.jpg');
    writeFileSync(jpgPath, smallJpg);
    expect(
      readOrCreateImagePreview(
        s.attachmentsDir,
        { id: 'att-small-jpg', teamId: s.team.id, storageKey: 'small.jpg', mimeType: 'image/jpeg' },
        jpgPath,
        360,
      ),
    ).toBeNull();

    const smallPng = await sharp({
      create: { width: 200, height: 150, channels: 3, background: '#2266aa' },
    })
      .png()
      .toBuffer();
    const pngPath = join(s.attachmentsDir, 'small.png');
    writeFileSync(pngPath, smallPng);
    const pngPreview = readOrCreateImagePreview(
      s.attachmentsDir,
      { id: 'att-small-png', teamId: s.team.id, storageKey: 'small.png', mimeType: 'image/png' },
      pngPath,
      360,
    );
    expect(pngPreview).not.toBeNull();
    expect(pngPreview?.contentType).toBe('image/jpeg');
  });

  test('applies EXIF orientation rotation before generating a preview', async () => {
    const s = bootServer({});
    disposables.push(() => s.dispose());

    const rotatedJpg = await sharp({
      create: { width: 600, height: 300, channels: 3, background: '#aa4422' },
    })
      .withMetadata({ orientation: 6 })
      .jpeg({ quality: 85 })
      .toBuffer();
    const srcPath = join(s.attachmentsDir, 'rotated.jpg');
    writeFileSync(srcPath, rotatedJpg);

    const preview = readOrCreateImagePreview(
      s.attachmentsDir,
      { id: 'att-rot', teamId: s.team.id, storageKey: 'rotated.jpg', mimeType: 'image/jpeg' },
      srcPath,
      360,
    );
    expect(preview).not.toBeNull();
    const meta = await sharp(preview!.absPath).metadata();
    expect(meta.height!).toBeGreaterThan(meta.width!);
  });

  test('returns null when a raster image exceeds MAX_SOURCE_PIXELS', async () => {
    const s = bootServer({});
    disposables.push(() => s.dispose());

    const hugePng = await sharp({
      create: { width: 8001, height: 5000, channels: 3, background: '#112233' },
    })
      .png()
      .toBuffer();
    const srcPath = join(s.attachmentsDir, 'huge.png');
    writeFileSync(srcPath, hugePng);

    expect(
      readOrCreateImagePreview(
        s.attachmentsDir,
        { id: 'att-huge', teamId: s.team.id, storageKey: 'huge.png', mimeType: 'image/png' },
        srcPath,
        360,
      ),
    ).toBeNull();
  });
});
