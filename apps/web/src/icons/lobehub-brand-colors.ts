import { type ComponentType, createElement, type SVGProps } from 'react';
import { LOBEHUB_MONO } from './lobehub-mono.js';

export type LobeMarkKey = keyof typeof LOBEHUB_MONO;

export const LOBEHUB_BRAND_FILLS: Record<LobeMarkKey, readonly string[]> = {
  anthropic: ['#D97757'],
  claude: ['#D97757'],
  'claude-code': ['#D97757'],
  openai: ['#10A37F'],
  openrouter: ['#6466F1'],
  devin: ['#12B886', '#22B8CF', '#5C7CFA'],
  antigravity: ['#4285F4'],
  google: ['#4285F4', '#34A853', '#FBBC05', '#EA4335'],
  gemini: ['#3186FF'],
  vertexai: [
    '#4285F4',
    '#669DF6',
    '#4285F4',
    '#1A73E8',
    '#1A73E8',
    '#4285F4',
    '#669DF6',
    '#669DF6',
  ],
  moonshot: ['#1A73FF'],
  opencode: ['#6366F1'],
  opencodego: ['#0EA5E9'],
  qwen: ['#615CED'],
  xiaomimimo: ['#FF6900'],
  deepseek: ['#4D6BFE'],
  minimax: ['#F23F5D'],
  mistral: ['#FA520F'],
  nvidia: ['#76B900'],
  zhipu: ['#3859FF'],
  cloudflare: ['#F38020', '#FAAE40'],
  huggingface: ['#FF9D00'],
  groq: ['#F55036'],
  fireworksai: ['#7C3AED'],
  togetherai: ['#0F6FFF', '#3B82F6', '#60A5FA'],
  cerebras: ['#F15A29', '#FF7A45'],
  baseten: ['#16A34A'],
  bedrock: ['#00A1C9'],
  antgroup: ['#1677FF'],
  'github-copilot': ['#6E40C9'],
  xai: ['#1D9BF0'],
  vercelaigateway: ['#0070F3'],
  microsoft: ['#F25022', '#7FBA00', '#00A4EF', '#FFB900'],
  mcp: ['#6366F1', '#8B5CF6'],
  apple: ['currentColor'],
  github: ['currentColor'],
  notion: ['currentColor'],
  hunyuan: ['#0053E0'],
  stepfun: ['currentColor'],
  longcat: ['currentColor'],
};

export function createColoredLobeMark(key: LobeMarkKey): ComponentType<SVGProps<SVGSVGElement>> {
  const mark = LOBEHUB_MONO[key];
  const fills = LOBEHUB_BRAND_FILLS[key];
  return function ColoredLobeMark({ width = 16, height = 16, ...props }: SVGProps<SVGSVGElement>) {
    return createElement(
      'svg',
      {
        'aria-hidden': 'true',
        viewBox: mark.viewBox,
        width,
        height,
        fillRule: 'evenodd',
        clipRule: 'evenodd',
        ...props,
      },
      mark.paths.map((d, i) =>
        createElement('path', {
          key: d,
          d,
          fill: fills[i] ?? fills[0] ?? 'currentColor',
        }),
      ),
    );
  };
}
