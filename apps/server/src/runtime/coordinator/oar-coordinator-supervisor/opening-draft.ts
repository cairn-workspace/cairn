const SHORT_OPENING_ZH_PREFIXES = [
  '先帮你',
  '没问题',
  '好的',
  '收到',
  '明白',
  '了解',
  '当然',
  '我来',
  '我先',
  '马上',
  '稍等',
  '正在',
  '让我',
  '帮你',
  '好',
  '嗯',
  '行',
] as const;

const SHORT_OPENING_ZH_TOKENS = [
  '确认一下',
  '处理一下',
  '核实一下',
  '试一下',
  '看一下',
  '查一下',
  '搜一下',
  '马上',
  '立刻',
  '正在',
  '帮你',
  '给您',
  '为你',
  '检查',
  '确认',
  '处理',
  '安排',
  '跟进',
  '试试',
  '看看',
  '查查',
  '我',
  '先',
  '来',
  '去',
  '查',
  '看',
  '找',
] as const;

const SHORT_OPENING_ZH_SEP_RE = /^[，,、。！!：:\s]+/u;
const SHORT_OPENING_ZH_TRAIL_RE = /^[，,、。！!：:….\s]*$/u;
const SHORT_OPENING_EN_RE =
  /^(?:sure|ok|okay|got it|understood|alright|all right|let me|i(?:'ll| will| am going to)|checking|looking|one moment|hang on|hold on|just a sec|on it)\b[^.!?\n]{0,45}[.!?:…\s]*$/i;

function matchesShortOpeningZh(text: string): boolean {
  const prefix = SHORT_OPENING_ZH_PREFIXES.find((candidate) => text.startsWith(candidate));
  if (prefix === undefined) return false;
  let pos = prefix.length;
  const sep = SHORT_OPENING_ZH_SEP_RE.exec(text.slice(pos));
  if (sep !== null) pos += sep[0].length;
  while (pos < text.length) {
    const rest = text.slice(pos);
    const token = SHORT_OPENING_ZH_TOKENS.find((candidate) => rest.startsWith(candidate));
    if (token === undefined) break;
    pos += token.length;
  }
  return SHORT_OPENING_ZH_TRAIL_RE.test(text.slice(pos));
}

export function isShortNonSubstantiveOpeningDraft(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length === 0 || trimmed.length > 60) return false;
  if (/[\r\n`]/.test(trimmed) || trimmed.includes('](')) return false;
  return matchesShortOpeningZh(trimmed) || SHORT_OPENING_EN_RE.test(trimmed);
}
