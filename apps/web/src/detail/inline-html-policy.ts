import { createContext } from 'react';
import { type ChatBlock, parseChatMarkdown } from '../lib/markdown.js';
import { attachmentDisplayExt } from './attachment-chip.js';

const HTML_EXTS = new Set(['html', 'htm']);

export function isHtmlAttachmentKey(key: string, name = ''): boolean {
  return HTML_EXTS.has(attachmentDisplayExt(key, name));
}

function collectHtmlAttachmentKeys(blocks: readonly ChatBlock[], out: string[]): void {
  for (const block of blocks) {
    if (block.kind === 'attachment') {
      if (isHtmlAttachmentKey(block.key, block.name)) {
        out.push(block.key);
      }
      continue;
    }
    if (block.kind === 'quote') {
      collectHtmlAttachmentKeys(block.blocks, out);
      continue;
    }
    if (block.kind === 'list' || block.kind === 'tasks') {
      for (const item of block.items) {
        collectHtmlAttachmentKeys(item.blocks, out);
      }
    }
  }
}

export function extractHtmlAttachmentKeys(markdown: string): string[] {
  if (!markdown.includes('attachment:')) return [];
  const out: string[] = [];
  collectHtmlAttachmentKeys(parseChatMarkdown(markdown), out);
  return out;
}

export interface InlineHtmlCandidate {
  id: string;
  markdown: string | undefined;
}

export interface InlineHtmlWinner {
  id: string;
  attachmentKey: string;
}

export function resolveLatestInlineHtml(
  candidates: readonly InlineHtmlCandidate[],
): InlineHtmlWinner | null {
  for (let i = candidates.length - 1; i >= 0; i -= 1) {
    const candidate = candidates[i];
    if (
      candidate === undefined ||
      candidate.markdown === undefined ||
      !candidate.markdown.includes('attachment:')
    ) {
      continue;
    }
    const keys = extractHtmlAttachmentKeys(candidate.markdown);
    if (keys.length === 0) continue;
    if (keys.length === 1) {
      const attachmentKey = keys[0];
      return attachmentKey === undefined ? null : { id: candidate.id, attachmentKey };
    }
    return null;
  }
  return null;
}

export const InlineHtmlKeyContext = createContext<string | null>(null);
