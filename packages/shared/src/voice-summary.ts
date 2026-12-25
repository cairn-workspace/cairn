import {
  VOICE_DEFAULT_MAX_SENTENCES,
  VOICE_DEFAULT_MAX_SPOKEN_CHARS,
  type VoiceSpokenSummary,
} from './protocol/voice-wire.js';

const CJK_RE = /[\u3400-\u9fff\uf900-\ufaff]/;
const FENCED_CODE_RE = /```[\s\S]*?```|~~~[\s\S]*?~~~/g;
const IMAGE_MD_RE = /!\[[^\]]*\]\([^)]*\)/g;
const LINK_MD_RE = /\[([^\]]+)\]\((?:[^)]+)\)/g;
const URL_RE = /https?:\/\/[^\s)>\]]+/g;
const FILE_PATH_RE =
  /(?:^|[\s(`'"[,])(?:~\/|\/|[A-Za-z0-9_.-]+\/)[A-Za-z0-9_.@/-]+\.[A-Za-z0-9]{1,10}(?=$|[\s)`'",.:;!?])/g;
const INLINE_CODE_RE = /`([^`\n]+)`/g;
const HTML_TAG_RE = /<\/?[a-zA-Z][^>]*>/g;
const TABLE_LINE_RE = /^\s*\|.*\|\s*$/;
const HEADING_LINE_RE = /^\s{0,3}#{1,6}\s+.*$/;
const HORIZONTAL_RULE_RE = /^\s{0,3}(?:[-*_]\s*){3,}$/;
const BLOCKQUOTE_PREFIX_RE = /^\s*>\s?/gm;
const TASK_CHECKBOX_RE = /^\s*(?:[-*+]|\d+[.)])\s+\[[ xX]\]\s+/gm;
const LIST_MARKER_RE = /^\s*(?:[-*+]|\d+[.)])\s+/gm;
const ZERO_WIDTH_RE = /[\u200B-\u200D\uFEFF]/g;
const ELLIPSIS_RE = /\.{3,}|…+/g;
const REPEATED_PUNCT_RE = /([!?！？])\1+/g;
const EMPHASIS_RE = /(\*\*|__|\*|_|~~)/g;

const SENTENCE_END_CHARS = new Set(['.', '!', '?', '。', '！', '？', '；']);

function splitLineIntoSentences(line: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let i = 0;
  while (i < line.length) {
    if (SENTENCE_END_CHARS.has(line[i] ?? '')) {
      while (i < line.length && SENTENCE_END_CHARS.has(line[i] ?? '')) i += 1;
      parts.push(line.slice(start, i));
      start = i;
    } else {
      i += 1;
    }
  }
  if (start < line.length) parts.push(line.slice(start));
  return parts.length > 0 ? parts : [line];
}

export interface ExtractSpokenSummaryOptions {
  readonly maxSentences?: number;
  readonly maxChars?: number;
}

function isLikelyPathOrCodeToken(token: string): boolean {
  const trimmed = token.trim();
  if (trimmed.length === 0) return true;
  if (trimmed.includes('/') || trimmed.includes('\\')) return true;
  if (/[{}()[\]=<>|;$]/.test(trimmed)) return true;
  if (trimmed.length > 36) return true;
  return false;
}

function cleanMarkdownForSpeech(markdown: string): { text: string; strippedBlocks: number } {
  let strippedBlocks = 0;

  let text = markdown.replace(FENCED_CODE_RE, () => {
    strippedBlocks += 1;
    return '\n';
  });

  text = text.replace(IMAGE_MD_RE, () => {
    strippedBlocks += 1;
    return ' ';
  });

  const keptLines: string[] = [];
  for (const line of text.split('\n')) {
    if (TABLE_LINE_RE.test(line) || HORIZONTAL_RULE_RE.test(line)) {
      strippedBlocks += 1;
      continue;
    }
    if (HEADING_LINE_RE.test(line)) {
      continue;
    }
    keptLines.push(line);
  }
  text = keptLines.join('\n');

  text = text.replace(LINK_MD_RE, '$1');
  text = text.replace(URL_RE, '');
  text = text.replace(INLINE_CODE_RE, (_, inner: string) =>
    isLikelyPathOrCodeToken(inner) ? '' : inner.trim(),
  );
  text = text.replace(FILE_PATH_RE, (match) => {
    const first = match[0] ?? '';
    return /[\s(`'"[,]/.test(first) ? first : '';
  });
  text = text.replace(HTML_TAG_RE, ' ');
  text = text.replace(BLOCKQUOTE_PREFIX_RE, '');
  text = text.replace(ZERO_WIDTH_RE, '');
  text = text.replace(TASK_CHECKBOX_RE, '');
  text = text.replace(LIST_MARKER_RE, '');
  text = text.replace(ELLIPSIS_RE, '. ');
  text = text.replace(REPEATED_PUNCT_RE, '$1');
  text = text.replace(EMPHASIS_RE, '');
  text = text.replace(/\b(?:in|at|from|to)\s+(?=(?:and|or|to|with|for|the|a|an)\b|[.,!?;:])/gi, '');
  text = text.replace(/\s+([,.;:!?])/g, '$1');
  text = text.replace(/[ \t]{2,}/g, ' ');
  text = text.replace(/\n{2,}/g, '\n');

  return { text: text.trim(), strippedBlocks };
}

export function splitSpokenSentences(cleanedText: string): string[] {
  const sentences: string[] = [];
  for (const rawLine of cleanedText.split('\n')) {
    const line = rawLine.trim();
    if (line.length === 0) continue;
    const matches = splitLineIntoSentences(line);
    for (const part of matches) {
      const normalized = part.replace(/\s+/g, ' ').trim();
      if (normalized.length > 0 && /[A-Za-z0-9\u3400-\u9fff]/.test(normalized)) {
        sentences.push(normalized);
      }
    }
  }
  return sentences;
}

export function extractSpokenSummary(
  markdown: string,
  options: ExtractSpokenSummaryOptions = {},
): VoiceSpokenSummary {
  const maxSentences = Math.max(
    1,
    Math.min(5, options.maxSentences ?? VOICE_DEFAULT_MAX_SENTENCES),
  );
  const maxChars = Math.max(60, Math.min(1200, options.maxChars ?? VOICE_DEFAULT_MAX_SPOKEN_CHARS));
  const { text: cleaned, strippedBlocks } = cleanMarkdownForSpeech(markdown);
  const allSentences = splitSpokenSentences(cleaned);

  if (allSentences.length === 0) {
    const fallbackCue = CJK_RE.test(markdown)
      ? '代码和详细内容已显示在屏幕上。'
      : "I've shared the code and details on screen.";
    return {
      spokenText: fallbackCue,
      sentences: [fallbackCue],
      chunks: [fallbackCue],
      fullContentCard: markdown,
      strippedBlocks,
    };
  }

  const selected: string[] = [];
  let charCount = 0;
  for (const sentence of allSentences) {
    if (selected.length >= maxSentences) break;
    if (selected.length > 0 && charCount + sentence.length + 1 > maxChars) break;
    selected.push(sentence);
    charCount += sentence.length + 1;
  }

  const joiner = selected.every((s) => CJK_RE.test(s)) ? '' : ' ';
  const spokenText = selected.join(joiner).trim();
  return {
    spokenText,
    sentences: selected,
    chunks: [...selected],
    fullContentCard: markdown,
    strippedBlocks,
  };
}
