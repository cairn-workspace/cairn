import { SECRET_BOX_ENVELOPE_VERSION } from './secret-box.js';

const BEARER_START = 'Bearer\\s';
const GITHUB_START = '(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]{20}';
const API_KEY_START = 'sk-[A-Za-z0-9_-]{20}';
const ENVELOPE_START = `${SECRET_BOX_ENVELOPE_VERSION}:[A-Za-z0-9+/]{38}`;
const GOOGLE_ACCESS_START = 'ya29\\.[A-Za-z0-9._~-]{12}';
const GOOGLE_REFRESH_START = '1\\/\\/[A-Za-z0-9._~+/-]{16}';
// A task branch `cairn/task-<21-char record id>` ends in `sk-` plus 21 id characters; it is a name, not a key.
const TASK_BRANCH = '(?!(?<=cairn\\/ta)sk-[A-Za-z0-9_-]{21}(?![A-Za-z0-9_-]))';
const NEXT_SECRET = `(?!${BEARER_START}|${GITHUB_START}|${API_KEY_START}|${ENVELOPE_START}|${GOOGLE_ACCESS_START}|${GOOGLE_REFRESH_START})`;

const REDACTION_PATTERN = new RegExp(
  [
    '#token=[^\\s"\'<>\\\\]*',
    '(?<=[?&])token=[^\\s&"\'<>\\\\]*',
    '(?<=Authorization:[\\t ]*)Basic[\\t ]+[A-Za-z0-9+/]+=*',
    `Bearer\\s+[A-Za-z0-9._~+/-](?:${NEXT_SECRET}[A-Za-z0-9._~+/-])*=*`,
    `(?:gh[pousr]_|github_pat_)(?:${NEXT_SECRET}[A-Za-z0-9_]){20,}`,
    `${TASK_BRANCH}sk-(?:${NEXT_SECRET}[A-Za-z0-9_-]){20,}`,
    `${SECRET_BOX_ENVELOPE_VERSION}:(?:${NEXT_SECRET}[A-Za-z0-9+/]){38,}={0,2}`,
    `ya29\\.(?:${NEXT_SECRET}[A-Za-z0-9._~-]){12,}`,
    `1\\/\\/(?:${NEXT_SECRET}[A-Za-z0-9._~+/-]){16,}`,
    '(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]{20,}',
    `${TASK_BRANCH}sk-[A-Za-z0-9_-]{20,}`,
    'ya29\\.[A-Za-z0-9._~-]{12,}',
    '1\\/\\/[A-Za-z0-9._~+/-]{16,}',
    '(?<![A-Za-z0-9_-])(?:sk_|xai-|xox[abeoprs]-|xapp-|glpat-|rk_(?:live|test)_)[A-Za-z0-9._-]{8,}',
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

function uriEncoded(value: string): string | null {
  try {
    return encodeURIComponent(value);
  } catch {
    return null;
  }
}

function addSecretForms(
  target: Set<string>,
  values: Iterable<string>,
  options: { allowShort?: boolean } = {},
): void {
  for (const value of values) {
    if (!value || (!options.allowShort && value.length < MIN_REGISTERED_SECRET_LENGTH)) continue;
    for (const form of [value, JSON.stringify(value).slice(1, -1), uriEncoded(value)]) {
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

function urlHostRanges(value: string): Array<{ start: number; end: number }> {
  if (!value.includes('://')) return [];
  const ranges: Array<{ start: number; end: number }> = [];
  for (const match of value.matchAll(URL_HOST)) {
    const prefix = match[1] ?? '';
    const start = match.index + prefix.length;
    const end = start + (match[2]?.length ?? 0);
    if (end > start) ranges.push({ start, end });
  }
  return ranges;
}

function isInsideHost(
  ranges: readonly { start: number; end: number }[],
  start: number,
  end: number,
): boolean {
  return ranges.some((range) => start >= range.start && end <= range.end);
}

function endsWithPercentEscape(value: string, end: number): boolean {
  return PERCENT_ESCAPE_BEFORE.test(value.slice(Math.max(0, end - 3), end));
}

function isLinkUser(value: string, start: number, end: number): boolean {
  return value.charAt(end) === '@' && value.slice(Math.max(0, start - 3), start) === '://';
}

function isWholeRegisteredToken(value: string, start: number, end: number): boolean {
  if (isLinkUser(value, start, end)) return true;
  if (
    start > 0 &&
    POST_TOKEN_CHARACTER.test(value.charAt(start - 1)) &&
    !endsWithPercentEscape(value, start)
  ) {
    return false;
  }
  return SENTENCE_DOTS.test(POST_TOKEN_TAIL.exec(value.slice(end))?.[0] ?? '');
}

function redactRegisteredWholeTokens(text: string, onMatch: () => void): string {
  const pattern = registeredSecretPattern;
  if (!pattern) return text;
  const hosts = urlHostRanges(text);
  pattern.lastIndex = 0;
  return text.replace(pattern, (secret: string, offset: number) => {
    const end = offset + secret.length;
    if (isInsideHost(hosts, offset, end) || !isWholeRegisteredToken(text, offset, end)) {
      return secret;
    }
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
  const record = content as Record<string, unknown>;
  const isRedactedThinking = record.type === 'redacted_thinking';
  let changed = false;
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
  const redactString = (text: string) =>
    applySecretRules(text, secrets, () => {
      count += 1;
    });
  const visit = (value: unknown): unknown => {
    if (typeof value === 'string') return redactString(value);
    if (Array.isArray(value)) return value.map(visit);
    if (typeof value !== 'object' || value === null) return value;
    const entries = Object.entries(value).map(([key, child]) => {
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
  const value = visit(source);
  return { value, count };
}
