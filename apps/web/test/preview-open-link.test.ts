import { expect, test, vi } from 'vitest';
import {
  handlePreviewOpenLinkMessage,
  PREVIEW_OPEN_LINK_TYPE,
  safePreviewOpenLinkUrl,
} from '../src/board/artifact/srcdoc.js';
import { buildPreviewSandboxShim } from '../src/board/artifact/srcdoc-html.js';

test('external artifact links are relayed to the host instead of opened inside the sandbox', () => {
  const shim = buildPreviewSandboxShim();
  expect(shim).toContain(`type: '${PREVIEW_OPEN_LINK_TYPE}'`);
  expect(shim).toContain('window.parent.postMessage');
  expect(shim).not.toContain('window.open(');
});

test('safePreviewOpenLinkUrl allows only http, https, and mailto URLs', () => {
  expect(safePreviewOpenLinkUrl('https://example.com/docs')).toBe('https://example.com/docs');
  expect(safePreviewOpenLinkUrl('http://localhost:3000/test')).toBe('http://localhost:3000/test');
  expect(safePreviewOpenLinkUrl('mailto:team@example.com')).toBe('mailto:team@example.com');
  expect(safePreviewOpenLinkUrl('javascript:alert(1)')).toBeNull();
  expect(safePreviewOpenLinkUrl('data:text/html,<script>alert(1)</script>')).toBeNull();
  expect(safePreviewOpenLinkUrl('blob:https://example.com/123')).toBeNull();
  expect(safePreviewOpenLinkUrl('not a url')).toBeNull();
  expect(safePreviewOpenLinkUrl(null)).toBeNull();
});

test('handlePreviewOpenLinkMessage opens safe links only from the matching iframe source', () => {
  const frame = {} as Window;
  const other = {} as Window;
  const openUrl = vi.fn();

  expect(
    handlePreviewOpenLinkMessage(
      { source: frame, data: { type: PREVIEW_OPEN_LINK_TYPE, url: 'https://example.com/ok' } },
      frame,
      openUrl,
    ),
  ).toBe(true);
  expect(openUrl).toHaveBeenCalledWith('https://example.com/ok');

  openUrl.mockClear();
  expect(
    handlePreviewOpenLinkMessage(
      { source: other, data: { type: PREVIEW_OPEN_LINK_TYPE, url: 'https://example.com/spoof' } },
      frame,
      openUrl,
    ),
  ).toBe(false);
  expect(
    handlePreviewOpenLinkMessage(
      { source: frame, data: { type: PREVIEW_OPEN_LINK_TYPE, url: 'javascript:alert(1)' } },
      frame,
      openUrl,
    ),
  ).toBe(false);
  expect(openUrl).not.toHaveBeenCalled();
});
