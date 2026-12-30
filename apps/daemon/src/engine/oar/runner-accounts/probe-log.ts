import { redactText } from '@cairn/shared';

const MAX_CAUSE_LENGTH = 200;

export function probeCause(failures: readonly string[]): string {
  const text = failures.at(-1)?.replace(/\s+/g, ' ').trim() ?? '';
  return text === '' ? '' : `: ${redactText(text).slice(0, MAX_CAUSE_LENGTH)}`;
}

export function logOnChange<K>(
  seen: Map<K, string>,
  key: K,
  answer: string,
  log: ((line: string) => void) | undefined,
  line: string,
): void {
  if (seen.get(key) === answer) return;
  seen.set(key, answer);
  log?.(line);
}

export function logHostLogin<V extends string>(
  ctx: {
    readonly log: ((line: string) => void) | undefined;
    readonly hostLoginLogged: Map<V, string>;
  },
  vendor: V,
  answer: string,
): void {
  logOnChange(
    ctx.hostLoginLogged,
    vendor,
    answer,
    ctx.log,
    `[accounts] ${vendor} host login ${answer}`,
  );
}
