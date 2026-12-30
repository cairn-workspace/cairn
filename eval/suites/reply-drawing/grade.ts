import { splitReplyWidgets } from '@cairn/shared';
import type { Browser } from '@playwright/test';
import type { DrawingCase } from './cases.js';
import { checkDrawing } from './render.js';

export interface DrawingGrade {
  readonly drew: boolean;
  readonly choice: 'right' | 'missed' | 'needless';
  readonly faults: readonly string[];
}

const UI_SOURCE = /^\s*(?:`{3,}|~{3,})\s*ui\b/m;
const SCRIPT_SOURCE = /\buseState\(/;

interface ReplyPart {
  readonly text?: string;
  readonly source?: string;
}

let cachedSplit: Promise<(reply: string) => ReplyPart[]> | undefined;

function loadSplit() {
  cachedSplit ??= import(
    new URL('../../../apps/nsh/src/lib/reply-ui/parse.ts', import.meta.url).href
  ).then((parse) => (parse as { splitUi: (reply: string) => ReplyPart[] }).splitUi);
  return cachedSplit;
}

export async function gradeReply(
  testCase: DrawingCase,
  reply: string,
  browser: Browser,
  shot?: string,
): Promise<DrawingGrade> {
  const pieces = splitReplyWidgets(reply);
  const drawings = pieces.flatMap((piece) => ('html' in piece ? [piece] : []));
  const parts = (await loadSplit())(reply);
  const components = parts.flatMap((part) => part.source ?? []);
  const drew = drawings.length > 0 || components.length > 0;
  const wanted = testCase.expect === 'drawing';
  const faults: string[] = UI_SOURCE.test(reply) ? ['ui-source-shown'] : [];
  if (parts.some((part) => SCRIPT_SOURCE.test(part.text ?? ''))) faults.push('script-source-shown');
  if (drawings.length > 2) faults.push(`too-many: ${drawings.length}`);
  let words = pieces.map((piece) => ('text' in piece ? piece.text : piece.title)).join('\n');
  for (const [index, drawing] of drawings.entries()) {
    if (!drawing.closed) faults.push('unfinished');
    const check = await checkDrawing(browser, drawing.html, {
      ...(testCase.control === true && index === 0 ? { control: true } : {}),
      ...(shot !== undefined ? { shot: index === 0 ? shot : `${shot}-${index + 1}` } : {}),
    });
    faults.push(...check.faults.map(({ fault, detail }) => `${fault}: ${detail}`));
    words += `\n${check.text}`;
  }
  for (const fact of testCase.facts ?? []) {
    if (!fact.test(words)) faults.push(`fact-missing: ${fact.source}`);
  }
  return {
    drew,
    choice: drew === wanted ? 'right' : wanted ? 'missed' : 'needless',
    faults,
  };
}
