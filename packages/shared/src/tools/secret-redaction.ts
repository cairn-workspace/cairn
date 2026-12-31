import type { RawEvent } from '@botiverse/oar';
import { REDACTION_RULES, redactRecord } from '@botiverse/oar/observe';
import { SECRET_BOX_ENVELOPE_VERSION } from './secret-box.js';

const TASK_BRANCH = '(?!(?<=cairn\\/ta)sk-[A-Za-z0-9_-]{21}(?![A-Za-z0-9_-]))';
const PREFIXED_RULES: ReadonlyArray<readonly [string, string, number, string, string]> = [
  ['(?:gh[pousr]_|github_pat_)', '[A-Za-z0-9_]', 20, '', ''],
  ['sk-', '[A-Za-z0-9_-]', 20, '(?<![A-Za-z])', ''],
  ['sk-', '[A-Za-z0-9_]', 20, `(?<=[A-Za-z])${TASK_BRANCH}`, ''],
  [`${SECRET_BOX_ENVELOPE_VERSION}:`, '[A-Za-z0-9+/]', 38, '', '={0,2}'],
  ['ya29\\.', '[A-Za-z0-9._~-]', 12, '', ''],
  ['1\\/\\/', '[A-Za-z0-9._~+/-]', 16, '', ''],
];
const NEXT_SECRET = `(?!${['Bearer\\s', ...PREFIXED_RULES.map(([p, c, n]) => `${p}${c}{${n}}`)].join('|')})`;

const REDACTION_PATTERN = new RegExp(
  [
    '#token=[^\\s"\'<>\\\\]*',
    '(?<=[?&])token=[^\\s&"\'<>\\\\]*',
    '(?<=Authorization:[\\t ]*)Basic[\\t ]+[A-Za-z0-9+/]+=*',
    `Bearer\\s+[A-Za-z0-9._~+/-](?:${NEXT_SECRET}[A-Za-z0-9._~+/-])*=*`,
    ...PREFIXED_RULES.map(
      ([p, c, n, guard, tail]) => `${guard}${p}(?:${NEXT_SECRET}${c}){${n},}${tail}`,
    ),
    ...PREFIXED_RULES.filter(([, , , , tail]) => tail === '').map(
      ([p, c, n, guard]) => `${guard}${p}${c}{${n},}`,
    ),
    '(?<![A-Za-z0-9_-])(?:sk_|xai-|xox[abeoprs]-|xapp-|glpat-|(?:rk|tok)_(?:live|test)_)[A-Za-z0-9._-]{8,}',
    '(?<![A-Za-z0-9_-])whsec_[A-Za-z0-9+/=._-]{8,}',
    '(?<![A-Za-z0-9_-])(?:AKIA|ASIA)[A-Z0-9]{16}(?![A-Z0-9])',
    '(?<![A-Za-z0-9_-])AIza[A-Za-z0-9_-]{30,}',
    '(?<![A-Za-z0-9_-])(?:npm|hf|gsk)_[A-Za-z0-9]{30,}',
    '(?<![A-Za-z0-9_-])GOCSPX-[A-Za-z0-9_-]{20,}',
    '(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{8,}\\.eyJ[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]*',
    '-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----[\\s\\S]{0,16384}?-----END [A-Z0-9 ]{0,40}PRIVATE KEY-----',
  ].join('|'),
  'gi',
);

const WEBHOOK_URL_SECRET =
  /(https:\/\/(?:hooks\.slack\.com\/(?:services|workflows|triggers)\/|(?:(?:canary|ptb)\.)?discord(?:app)?\.com\/api\/(?:v\d+\/)?webhooks\/))(?!\[REDACTED\])[^\s"'<>?#)\]]+/giu;

const MIN_REGISTERED_SECRET_LENGTH = 8;
const POST_TOKEN_CHARACTER = /[\p{L}\p{N}._~+@%-]/u;
const POST_TOKEN_TAIL = /^[\p{L}\p{N}._~+@-]*/u;
const PERCENT_ESCAPE_BEFORE = /%[0-9A-Fa-f]{2}$/u;
const SENTENCE_DOTS = /^\.*$/u;
const URL_HOST = /(?<![A-Za-z0-9+.-])(https?:\/\/(?:[^\s/?#@]*@)?)([\p{L}\p{N}.-]+)/giu;

const registeredSecrets = new Set<string>();
const secretGroups = new Map<string, Set<string>>();
let registeredSecretPattern: RegExp | null = null;

export interface SecretValueSet {
  values: Iterable<string>;
  allowShort?: boolean;
}

function addSecretForms(
  target: Set<string>,
  values: Iterable<string>,
  options: { allowShort?: boolean } = {},
): void {
  for (const value of values) {
    if (!value || (!options.allowShort && value.length < MIN_REGISTERED_SECRET_LENGTH)) continue;
    let encoded: string | null = null;
    try {
      encoded = encodeURIComponent(value);
    } catch {
      encoded = null;
    }
    for (const form of [value, JSON.stringify(value).slice(1, -1), encoded]) {
      if (form) target.add(form);
    }
  }
}

function rebuildRegisteredSecretPattern(): void {
  const secrets = new Set(registeredSecrets);
  for (const forms of secretGroups.values()) {
    for (const form of forms) secrets.add(form);
  }
  const alternatives = [...secrets]
    .sort((left, right) => right.length - left.length)
    .map((secret) => secret.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&'));
  registeredSecretPattern =
    alternatives.length === 0 ? null : new RegExp(alternatives.join('|'), 'gu');
}

export function registerSecretValue(value: string, options: { allowShort?: boolean } = {}): void {
  registerSecretValues([value], options);
}

export function registerSecretValues(
  values: Iterable<string>,
  options: { allowShort?: boolean } = {},
): void {
  const size = registeredSecrets.size;
  addSecretForms(registeredSecrets, values, options);
  if (registeredSecrets.size !== size) rebuildRegisteredSecretPattern();
}

export function replaceSecretValueGroup(group: string, sets: readonly SecretValueSet[]): void {
  const forms = new Set<string>();
  for (const set of sets) addSecretForms(forms, set.values, set);
  if (forms.size > 0) secretGroups.set(group, forms);
  else if (!secretGroups.delete(group)) return;
  rebuildRegisteredSecretPattern();
}

export function clearRegisteredSecretsForTest(): void {
  registeredSecrets.clear();
  secretGroups.clear();
  registeredSecretPattern = null;
}

function redactRegisteredWholeTokens(text: string, onMatch: () => void): string {
  const pattern = registeredSecretPattern;
  if (!pattern) return text;
  const hosts: Array<{ start: number; end: number }> = [];
  if (text.includes('://')) {
    for (const match of text.matchAll(URL_HOST)) {
      const start = match.index + (match[1]?.length ?? 0);
      const end = start + (match[2]?.length ?? 0);
      if (end > start) hosts.push({ start, end });
    }
  }
  pattern.lastIndex = 0;
  return text.replace(pattern, (secret: string, offset: number) => {
    const end = offset + secret.length;
    const inHost = hosts.some((range) => offset >= range.start && end <= range.end);
    const linkUser =
      text.charAt(end) === '@' && text.slice(Math.max(0, offset - 3), offset) === '://';
    const whole =
      linkUser ||
      (!(
        offset > 0 &&
        POST_TOKEN_CHARACTER.test(text.charAt(offset - 1)) &&
        !PERCENT_ESCAPE_BEFORE.test(text.slice(Math.max(0, offset - 3), offset))
      ) &&
        SENTENCE_DOTS.test(POST_TOKEN_TAIL.exec(text.slice(end))?.[0] ?? ''));
    if (inHost || !whole) return secret;
    onMatch();
    return '[REDACTED]';
  });
}

function applySecretRules(text: string, secrets: readonly string[], onMatch: () => void): string {
  for (const secret of secrets) {
    if (secret === '') continue;
    text = text.replaceAll(secret, () => {
      onMatch();
      return '[REDACTED]';
    });
  }
  text = text
    .replace(WEBHOOK_URL_SECRET, (_match, prefix: string) => {
      onMatch();
      return `${prefix}[REDACTED]`;
    })
    .replace(REDACTION_PATTERN, () => {
      onMatch();
      return '[REDACTED]';
    });
  return redactRegisteredWholeTokens(text, onMatch);
}

function isOarRedactableFrame(
  record: Record<string, unknown>,
): record is RawEvent & Record<string, unknown> {
  if (record.kind !== 'frame' || typeof record.body !== 'object' || record.body === null) {
    return false;
  }
  const type = (record.body as { type?: unknown }).type;
  return (
    typeof type === 'string' &&
    REDACTION_RULES.frameTypePrefixes.some((prefix) => type.startsWith(prefix))
  );
}

function applyOarRecordRedaction(
  record: Record<string, unknown>,
  onMatch: () => void,
): Record<string, unknown> {
  if (!isOarRedactableFrame(record)) return record;
  const redacted = redactRecord(record);
  if (redacted === record) return record;
  onMatch();
  return { ...redacted };
}

export function redactText(text: string, secrets: readonly string[] = []): string {
  return applySecretRules(text, secrets, () => {});
}

export function redactPostText(text: string): string {
  return applySecretRules(text, [], () => {});
}

const POST_SKIP_KEYS = new Set(['id', 'type', 'kind', 'signature']);

export function redactPostContent(content: unknown): unknown {
  if (typeof content === 'string') return redactPostText(content);
  if (Array.isArray(content)) {
    let changed = false;
    const next = content.map((item) => {
      const cleaned = redactPostContent(item);
      if (cleaned !== item) changed = true;
      return cleaned;
    });
    return changed ? next : content;
  }
  if (content === null || typeof content !== 'object') return content;
  let oarChanged = false;
  const record = applyOarRecordRedaction(content as Record<string, unknown>, () => {
    oarChanged = true;
  });
  const isRedactedThinking = record.type === 'redacted_thinking';
  let changed = oarChanged;
  const entries = Object.entries(record).map(([key, value]) => {
    if (POST_SKIP_KEYS.has(key) || (isRedactedThinking && key === 'data')) {
      return [key, value] as const;
    }
    const cleaned = redactPostContent(value);
    if (cleaned !== value) changed = true;
    return [key, cleaned] as const;
  });
  return changed ? Object.fromEntries(entries) : content;
}

export function redactSecrets(
  source: unknown,
  secrets: readonly string[] = [],
): { value: unknown; count: number } {
  let count = 0;
  const onMatch = () => {
    count += 1;
  };
  const redactString = (text: string) => applySecretRules(text, secrets, onMatch);
  const visit = (value: unknown): unknown => {
    if (typeof value === 'string') return redactString(value);
    if (Array.isArray(value)) return value.map(visit);
    if (typeof value !== 'object' || value === null) return value;
    const record = applyOarRecordRedaction(value as Record<string, unknown>, onMatch);
    const entries = Object.entries(record).map(([key, child]) => {
      if (/^(authorization|token|authToken)$/i.test(key) && child !== null) {
        count++;
        return [key, '[REDACTED]'] as const;
      }
      return [redactString(key), visit(child)] as const;
    });
    if (new Set(entries.map(([key]) => key)).size !== entries.length)
      throw new Error('Redacted object keys collide');
    return Object.fromEntries(entries);
  };
  return { value: visit(source), count };
}
