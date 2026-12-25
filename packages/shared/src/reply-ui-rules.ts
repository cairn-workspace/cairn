export type ReplyOutputFormat = 'reply-ui' | 'html-svg';

export interface ReplyOutputClassification {
  readonly format: ReplyOutputFormat;
  readonly reason: string;
}

export interface ReplyOutputEvalCase {
  readonly id: string;
  readonly prompt: string;
  readonly expected: ReplyOutputFormat;
}

const HTML_SVG_PATTERNS: ReadonlyArray<{ readonly re: RegExp; readonly reason: string }> = [
  {
    re: /\b(?:brand|project|app)\s+icon\b|\bexport\b.*\.(?:svg|png)\b|\bicon\s+pack\b/i,
    reason: 'standalone icon or exported SVG/PNG deliverable',
  },
  {
    re: /\b(?:glass\s+refraction|refract(?:s|ing)?|mix-blend-mode|blend\s+mode|feTurbulence|noise\s+texture|web\s+fonts?|3d\s+scene|webgl)\b/i,
    reason: 'browser-engine visual effect outside ReplyUi primitives',
  },
  {
    re: /\b(?:wallpaper\s+preview|multi-size\s+wallpaper|standalone.*prototype|multi-screen.*prototype|clickable\s+prototype|mini-?game|acceptance\s+report)\b/i,
    reason: 'standalone page, prototype, game, or acceptance report',
  },
];

export const REPLY_UI_OUTPUT_EVAL_CASES: readonly ReplyOutputEvalCase[] = [
  {
    id: 'brand-icon-glass-export',
    prompt: 'Design a brand app icon with glass refraction lighting and export final .svg and .png',
    expected: 'html-svg',
  },
  {
    id: 'wallpaper-preview',
    prompt: 'Create a multi-size wallpaper preview with subtle noise texture',
    expected: 'html-svg',
  },
  {
    id: 'standalone-prototype',
    prompt: 'Build a clickable prototype with several screens and an acceptance report',
    expected: 'html-svg',
  },
  {
    id: 'sunset-timezone-widget',
    prompt: 'Build a sunset and timezone interactive widget with a ValueSlider and Canvas 2D dial',
    expected: 'reply-ui',
  },
  {
    id: 'inline-calculator',
    prompt: 'Show a mortgage calculator with sliders and switches in the conversation',
    expected: 'reply-ui',
  },
  {
    id: 'inline-comparison-chart',
    prompt: 'Compare latency across three regions with a chart and table',
    expected: 'reply-ui',
  },
];

export function classifyReplyOutputFormat(prompt: string): ReplyOutputClassification {
  for (const rule of HTML_SVG_PATTERNS) {
    if (rule.re.test(prompt)) {
      return { format: 'html-svg', reason: rule.reason };
    }
  }
  return {
    format: 'reply-ui',
    reason: 'inline conversational widget, chart, table, or interactive control',
  };
}
