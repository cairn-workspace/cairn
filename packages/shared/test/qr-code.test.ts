import { describe, expect, it } from 'vitest';
import { encodeQr, type QrMatrix, qrPathData } from '../src/ui-tokens/qr-code.js';

function reconstructFromPath(size: number, pathData: string): boolean[][] {
  const grid = Array.from({ length: size }, () => new Array<boolean>(size).fill(false));
  const pattern = /M(\d+) (\d+)h(\d+)v1h-(\d+)z/g;
  let match: RegExpExecArray | null = pattern.exec(pathData);
  while (match !== null) {
    const x = Number(match[1]);
    const y = Number(match[2]);
    const width = Number(match[3]);
    const back = Number(match[4]);
    expect(back).toBe(width);
    for (let dx = 0; dx < width; dx++) {
      const row = grid[y];
      if (row !== undefined) row[x + dx] = true;
    }
    match = pattern.exec(pathData);
  }
  return grid;
}

function assertFinderPattern(matrix: QrMatrix, top: number, left: number): void {
  for (let dy = 0; dy < 7; dy++) {
    for (let dx = 0; dx < 7; dx++) {
      const onOuter = dy === 0 || dy === 6 || dx === 0 || dx === 6;
      const inCore = dy >= 2 && dy <= 4 && dx >= 2 && dx <= 4;
      expect(matrix.modules[top + dy]?.[left + dx]).toBe(onOuter || inCore);
    }
  }
}

describe('encodeQr', () => {
  it('encodes empty and short payloads into version 1 matrices with valid function patterns', () => {
    for (const payload of ['', 'hi', 'https://cairn.dev']) {
      const matrix = encodeQr(payload);
      const expectedSize = payload.length <= 14 ? 21 : 25;
      expect(matrix.size).toBe(expectedSize);
      expect(matrix.modules).toHaveLength(expectedSize);
      for (const row of matrix.modules) expect(row).toHaveLength(expectedSize);

      assertFinderPattern(matrix, 0, 0);
      assertFinderPattern(matrix, 0, expectedSize - 7);
      assertFinderPattern(matrix, expectedSize - 7, 0);

      for (let i = 0; i < 8; i++) {
        expect(matrix.modules[7]?.[i]).toBe(false);
        expect(matrix.modules[i]?.[7]).toBe(false);
        expect(matrix.modules[7]?.[expectedSize - 1 - i]).toBe(false);
        expect(matrix.modules[expectedSize - 8]?.[i]).toBe(false);
      }

      for (let i = 8; i < expectedSize - 8; i++) {
        expect(matrix.modules[6]?.[i]).toBe(i % 2 === 0);
        expect(matrix.modules[i]?.[6]).toBe(i % 2 === 0);
      }

      expect(matrix.modules[expectedSize - 8]?.[8]).toBe(true);
    }
  });

  it('scales versions across capacity thresholds including UTF-8 byte counts and version 7-10', () => {
    expect(encodeQr('a'.repeat(14)).size).toBe(21);
    expect(encodeQr('a'.repeat(15)).size).toBe(25);
    expect(encodeQr('🎉'.repeat(4)).size).toBe(25);
    expect(encodeQr('a'.repeat(120)).size).toBe(45);
    expect(encodeQr('a'.repeat(213)).size).toBe(57);
  });

  it('throws RangeError when UTF-8 payload exceeds version 10 capacity', () => {
    expect(() => encodeQr('a'.repeat(214))).toThrow(RangeError);
    expect(() => encodeQr('a'.repeat(214))).toThrow(/does not fit a version 10 code/);
  });

  it('is deterministic and selects one of the 8 forced masks', () => {
    const payload = 'cairn-qr-mask-selection-check';
    const auto = encodeQr(payload);
    expect(encodeQr(payload)).toEqual(auto);

    const masks = Array.from({ length: 8 }, (_, mask) => encodeQr(payload, mask));
    const uniquePaths = new Set(masks.map((m) => qrPathData(m)));
    expect(uniquePaths.size).toBe(8);
    expect(uniquePaths.has(qrPathData(auto))).toBe(true);
  });

  it('throws when forcedMask is outside 0..7', () => {
    expect(() => encodeQr('abc', -1)).toThrow('no mask evaluated');
    expect(() => encodeQr('abc', 8)).toThrow('no mask evaluated');
  });
});

describe('qrPathData', () => {
  it('returns empty string for an all-light matrix and coalesces horizontal dark runs', () => {
    expect(
      qrPathData({
        size: 2,
        modules: [
          [false, false],
          [false, false],
        ],
      }),
    ).toBe('');

    const path = qrPathData({
      size: 4,
      modules: [
        [true, true, false, true],
        [false, true, true, true],
        [false, false, false, false],
        [true, false, true, false],
      ],
    });
    expect(path).toBe('M0 0h2v1h-2zM3 0h1v1h-1zM1 1h3v1h-3zM0 3h1v1h-1zM2 3h1v1h-1z');
  });

  it('round-trips every module of an encoded QR matrix', () => {
    const matrix = encodeQr('https://cairn.dev/connect?token=abc123');
    const path = qrPathData(matrix);
    expect(reconstructFromPath(matrix.size, path)).toEqual(matrix.modules);
  });
});
