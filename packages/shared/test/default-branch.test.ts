import { describe, expect, it } from 'vitest';
import {
  AES_256_GCM_ALGORITHM,
  AES_256_GCM_IV_BYTES,
  AES_256_GCM_KEY_BYTES,
  AES_256_GCM_TAG_BYTES,
  contentTypeByExtension,
  DEFAULT_GIT_BRANCH,
  imageExtensionByMime,
  mimeByExtension,
  resolveDefaultBranch,
} from '../src/index.js';

describe('default-branch and shared consolidation constants', () => {
  it('resolves the first non-empty trimmed branch or falls back to DEFAULT_GIT_BRANCH', () => {
    expect(DEFAULT_GIT_BRANCH).toBe('main');
    expect(resolveDefaultBranch(undefined, null, '   ')).toBe('main');
    expect(resolveDefaultBranch('', '  release  ', 'develop')).toBe('release');
  });

  it('resolves canonical MIME types, UTF-8 text charsets, and reverse image extensions', () => {
    expect(mimeByExtension('.png')).toBe('image/png');
    expect(mimeByExtension('woff2')).toBe('font/woff2');
    expect(mimeByExtension('mp4')).toBe('video/mp4');
    expect(mimeByExtension('unknownext')).toBeUndefined();
    expect(contentTypeByExtension('.html')).toBe('text/html; charset=utf-8');
    expect(contentTypeByExtension('.png')).toBe('image/png');
    expect(imageExtensionByMime('image/jpeg')).toBe('jpg');
    expect(imageExtensionByMime('image/vnd.microsoft.icon')).toBe('ico');
    expect(imageExtensionByMime('application/pdf')).toBeUndefined();
  });

  it('exposes standard AES-256-GCM parameters', () => {
    expect(AES_256_GCM_ALGORITHM).toBe('aes-256-gcm');
    expect(AES_256_GCM_KEY_BYTES).toBe(32);
    expect(AES_256_GCM_IV_BYTES).toBe(12);
    expect(AES_256_GCM_TAG_BYTES).toBe(16);
  });
});
