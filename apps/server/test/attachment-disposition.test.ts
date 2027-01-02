import { describe, expect, it } from 'vitest';
import { attachmentDownloadDisposition } from '../src/lib/attachment-disposition.js';

describe('attachmentDownloadDisposition', () => {
  it('formats plain ASCII filenames with both filename and RFC 5987 filename*', () => {
    expect(attachmentDownloadDisposition('report-2027.pdf')).toBe(
      `attachment; filename="report-2027.pdf"; filename*=UTF-8''report-2027.pdf`,
    );
  });

  it('falls back to download for empty, whitespace-only, or control-only inputs', () => {
    const expected = `attachment; filename="download"; filename*=UTF-8''download`;
    expect(attachmentDownloadDisposition('')).toBe(expected);
    expect(attachmentDownloadDisposition('   \t\r\n  ')).toBe(expected);
    expect(attachmentDownloadDisposition('\u0000\u0007\u001f')).toBe(expected);
  });

  it('strips control characters to block header injection and sanitizes quotes and backslashes', () => {
    const result = attachmentDownloadDisposition('evil"\r\nX-Injected: 1\\path.txt');
    expect(result).not.toMatch(/[\r\n]/);
    expect(result).toBe(
      `attachment; filename="evil_X-Injected: 1_path.txt"; filename*=UTF-8''evil%22X-Injected%3A%201%5Cpath.txt`,
    );
  });

  it('percent-encodes RFC 5987 attribute characters in uppercase hex', () => {
    expect(attachmentDownloadDisposition("a'b(c)d*e.txt")).toBe(
      `attachment; filename="a'b(c)d*e.txt"; filename*=UTF-8''a%27b%28c%29d%2Ae.txt`,
    );
  });

  it('sanitizes non-ASCII filenames in quoted fallback while preserving UTF-8 in filename*', () => {
    const result = attachmentDownloadDisposition(' 报告 🚀.md ');
    expect(result).toBe(
      `attachment; filename="_ _.md"; filename*=UTF-8''%E6%8A%A5%E5%91%8A%20%F0%9F%9A%80.md`,
    );
  });

  it('replaces lone high and low surrogates with U+FFFD without throwing URIError', () => {
    const loneHigh = attachmentDownloadDisposition(`a\uD800b`);
    const loneLow = attachmentDownloadDisposition(`a\uDFFFb`);
    expect(loneHigh).toBe(`attachment; filename="a_b"; filename*=UTF-8''a%EF%BF%BDb`);
    expect(loneLow).toBe(`attachment; filename="a_b"; filename*=UTF-8''a%EF%BF%BDb`);
  });
});
