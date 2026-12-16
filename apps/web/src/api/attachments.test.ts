import { afterEach, describe, expect, it, vi } from 'vitest';
import { maybeCompressImageFile } from './attachments.js';

const originalCreateImageBitmap = globalThis.createImageBitmap;
const originalDocument = globalThis.document;

afterEach(() => {
  globalThis.createImageBitmap = originalCreateImageBitmap;
  globalThis.document = originalDocument;
  vi.restoreAllMocks();
});

function makeFile(name: string, type: string, size: number): File {
  return new File([new Uint8Array(size)], name, { type, lastModified: 1 });
}

describe('maybeCompressImageFile', () => {
  it('returns original for non-raster image types', async () => {
    const file = makeFile('a.gif', 'image/gif', 2 * 1024 * 1024);
    await expect(maybeCompressImageFile(file)).resolves.toBe(file);
  });

  it('returns original for small images', async () => {
    const file = makeFile('a.jpg', 'image/jpeg', 100 * 1024);
    await expect(maybeCompressImageFile(file)).resolves.toBe(file);
  });

  it('downscales and re-encodes large jpeg images', async () => {
    const close = vi.fn();
    globalThis.createImageBitmap = vi.fn(
      async () => ({ width: 4000, height: 3000, close }) as unknown as ImageBitmap,
    );
    const drawImage = vi.fn();
    const toBlob = vi.fn((cb: BlobCallback) =>
      cb(new Blob([new Uint8Array(900 * 1024)], { type: 'image/jpeg' })),
    );
    globalThis.document = {
      createElement: vi.fn(() => ({
        width: 0,
        height: 0,
        getContext: () => ({ drawImage }),
        toBlob,
      })),
    } as unknown as Document;

    const file = makeFile('photo.jpg', 'image/jpeg', 8 * 1024 * 1024);
    const out = await maybeCompressImageFile(file);

    expect(out).not.toBe(file);
    expect(out.name).toBe('photo.jpg');
    expect(out.type).toBe('image/jpeg');
    expect(out.size).toBe(900 * 1024);
    expect(globalThis.document.createElement).toHaveBeenCalledWith('canvas');
    expect(drawImage).toHaveBeenCalledTimes(1);
    const canvas = (globalThis.document.createElement as ReturnType<typeof vi.fn>).mock.results[0]
      ?.value as { width: number; height: number };
    expect(canvas.width).toBe(2560);
    expect(canvas.height).toBe(1920);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('keeps original when compressed output is not smaller', async () => {
    const close = vi.fn();
    globalThis.createImageBitmap = vi.fn(
      async () => ({ width: 4000, height: 3000, close }) as unknown as ImageBitmap,
    );
    const drawImage = vi.fn();
    const toBlob = vi.fn((cb: BlobCallback) =>
      cb(new Blob([new Uint8Array(9 * 1024 * 1024)], { type: 'image/jpeg' })),
    );
    globalThis.document = {
      createElement: vi.fn(() => ({
        width: 0,
        height: 0,
        getContext: () => ({ drawImage }),
        toBlob,
      })),
    } as unknown as Document;

    const file = makeFile('photo.jpg', 'image/jpeg', 8 * 1024 * 1024);
    const out = await maybeCompressImageFile(file);

    expect(out).toBe(file);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('keeps original when bitmap has zero dimensions or decoding fails', async () => {
    const close = vi.fn();
    globalThis.document = { createElement: vi.fn() } as unknown as Document;
    globalThis.createImageBitmap = vi.fn(
      async () => ({ width: 0, height: 100, close }) as unknown as ImageBitmap,
    );
    const file = makeFile('broken.jpg', 'image/jpeg', 2 * 1024 * 1024);
    await expect(maybeCompressImageFile(file)).resolves.toBe(file);
    expect(close).toHaveBeenCalledTimes(1);

    globalThis.createImageBitmap = vi.fn(async () => {
      throw new Error('decode failed');
    });
    await expect(maybeCompressImageFile(file)).resolves.toBe(file);
  });

  it('re-encodes oversized png without jpeg quality parameter', async () => {
    const close = vi.fn();
    globalThis.createImageBitmap = vi.fn(
      async () => ({ width: 1600, height: 1200, close }) as unknown as ImageBitmap,
    );
    const drawImage = vi.fn();
    const toBlob = vi.fn((cb: BlobCallback) =>
      cb(new Blob([new Uint8Array(600 * 1024)], { type: 'image/png' })),
    );
    globalThis.document = {
      createElement: vi.fn(() => ({
        width: 0,
        height: 0,
        getContext: () => ({ drawImage }),
        toBlob,
      })),
    } as unknown as Document;

    const file = makeFile('shot.png', 'image/png', 3 * 1024 * 1024);
    const out = await maybeCompressImageFile(file);

    expect(out).not.toBe(file);
    expect(out.type).toBe('image/png');
    expect(out.size).toBe(600 * 1024);
    expect(toBlob).toHaveBeenCalledWith(expect.any(Function), 'image/png', undefined);
    expect(close).toHaveBeenCalledTimes(1);
  });
});
