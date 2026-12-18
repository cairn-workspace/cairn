import { EN } from '../../../web/src/i18n/en.js';
import { type TVars, translate } from '../../../web/src/i18n/translate.js';
import { lang } from '../shell/state.js';

export function t(source: string, vars?: TVars): string {
  return translate(lang(), EN, source, vars);
}
