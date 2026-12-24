import type { Locale } from './locale.js';
import { UI_CARDS } from './ui/cards.js';
import { UI_DAEMON } from './ui/daemon.js';
import { fill } from './ui/fill.js';
import { UI_HTTP } from './ui/http.js';
import { UI_MERGE_BLOCKERS } from './ui/merge-blockers.js';
import { UI_MISC } from './ui/misc.js';
import { UI_SHARED } from './ui/shared.js';
import { UI_TIMELINE } from './ui/timeline.js';
import type { UiVars } from './ui/types.js';

export { fill } from './ui/fill.js';
export type { UiText, UiVars } from './ui/types.js';

export const UI_TEXT = {
  ...UI_SHARED,
  ...UI_HTTP,
  ...UI_CARDS,
  ...UI_TIMELINE,
  ...UI_DAEMON,
  ...UI_MISC,
  ...UI_MERGE_BLOCKERS,
} as const;

export type UiKey = keyof typeof UI_TEXT;

export function uiText(locale: Locale, key: UiKey, vars?: UiVars): string {
  const entry = UI_TEXT[key];
  return fill(locale === 'zh' ? entry.zh : entry.en, vars);
}
