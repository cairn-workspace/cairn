import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const APP_CSS = readFileSync(resolve(import.meta.dirname, '../src/styles/app.css'), 'utf8');
const QUESTION_CARD = readFileSync(
  resolve(import.meta.dirname, '../src/coordinator/question-card.tsx'),
  'utf8',
);

describe('user-select scope contract (C40)', () => {
  it('defaults body and input placeholders to user-select: none', () => {
    expect(APP_CSS).toMatch(/::placeholder[^{]*\{[^}]*user-select:\s*none;/s);
    expect(APP_CSS).toMatch(/\bbody\s*\{[^}]*user-select:\s*none;/s);
  });

  it('opts editable fields and readable content primitives back into user-select: text', () => {
    expect(APP_CSS).toMatch(
      /input,\s*textarea,\s*\[contenteditable\]:not\(\[contenteditable="false"\]\)\s*\{[^}]*user-select:\s*text;/s,
    );
    for (const selector of [
      'pre',
      'code',
      '[data-slot="message-bubble"]',
      '[data-slot="reply-bubble"]',
      '.chat-md-block',
      '[data-testid="file-preview-text"]',
      '[data-testid="artifact-sheet"]',
      '[data-trace-command]',
      '.textLayer',
      '.artifact-docx',
    ]) {
      expect(APP_CSS).toContain(selector);
    }
    expect(APP_CSS).toMatch(
      /\[data-slot="message-bubble"\][^}]*user-select:\s*text;/s,
    );
  });

  it('protects touch press-menu bubbles and active panel resize from accidental selection', () => {
    expect(APP_CSS).toMatch(
      /@media\s*\(pointer:\s*coarse\)\s*\{[^}]*\[data-press-menu\]:not\(\[data-selecting\]\)[^}]*user-select:\s*none;/s,
    );
    expect(APP_CSS).toMatch(/html\.select-none\s+\*\s*\{[^}]*user-select:\s*none;/s);
  });

  it('does not re-enable text selection on interactive question option buttons', () => {
    expect(QUESTION_CARD).not.toContain('select-auto');
  });
});
