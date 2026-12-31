export const FEEDBACK_RELAY_VERSION = 2 as const;

export const FEEDBACK_RELAY_CAPABILITIES = [
  'report-id-idempotency',
  'fingerprint-aggregation',
] as const;

const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const HEX_TOKEN_RE = /\b(?:0x)?[0-9a-f]{8,}\b/gi;
const WINDOWS_USER_PATH_RE = /\b[a-z]:\\[^\s"'`<>|]+/gi;
const POSIX_USER_PATH_RE = /(?:\/users|\/home|\/var\/folders|\/private\/var)\/[^\s"'`<>|]+/gi;
const LINE_COL_RE = /:\d+(?::\d+)?\b/g;
const ISO_TIME_RE = /\b\d{4}-\d{2}-\d{2}(?:[t ]\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?z?)?\b/gi;
const NUMBER_RE = /\b\d+\b/g;

export function normalizeForFeedbackFingerprint(raw: string): string {
  return raw
    .toLowerCase()
    .replace(UUID_RE, '<uuid>')
    .replace(ISO_TIME_RE, '<time>')
    .replace(WINDOWS_USER_PATH_RE, '<path>')
    .replace(POSIX_USER_PATH_RE, '<path>')
    .replace(LINE_COL_RE, ':<n>')
    .replace(HEX_TOKEN_RE, '<hex>')
    .replace(NUMBER_RE, '<n>')
    .replace(/\s+/g, ' ')
    .trim();
}

export async function sha256HexText(input: string): Promise<string> {
  const bytes = new TextEncoder().encode(input);
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
  const view = new Uint8Array(digest);
  let hex = '';
  for (const byte of view) hex += byte.toString(16).padStart(2, '0');
  return hex;
}

export async function computeFeedbackFingerprint(input: {
  message: string;
  errorSummary?: string | null;
}): Promise<string> {
  const summary =
    typeof input.errorSummary === 'string'
      ? normalizeForFeedbackFingerprint(input.errorSummary)
      : '';
  const firstLine =
    input.message
      .split(/\r?\n/)
      .map((line) => normalizeForFeedbackFingerprint(line))
      .find((line) => line !== '') ?? '';
  const basis = summary !== '' ? summary : firstLine || 'empty-report';
  return `fp_${(await sha256HexText(basis)).slice(0, 16)}`;
}

function cleanSegment(value: unknown, fallback: string): string {
  if (typeof value !== 'string') return fallback;
  const normalized = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-');
  // Linear scan instead of /^-+|-+$/g so long hyphen-heavy input cannot trigger polynomial backtracking.
  let start = 0;
  let end = normalized.length;
  while (start < end && normalized.charCodeAt(start) === 45) start += 1;
  while (end > start && normalized.charCodeAt(end - 1) === 45) end -= 1;
  const cleaned = normalized.slice(start, Math.min(end, start + 24));
  return cleaned === '' ? fallback : cleaned;
}

export function feedbackVariantKey(
  context?: {
    platform?: unknown;
    arch?: unknown;
  } | null,
): string {
  return `${cleanSegment(context?.platform, 'unknown')}-${cleanSegment(context?.arch, 'unknown')}`;
}

export function sanitizeFeedbackPii(raw: string, extraSecrets: readonly string[] = []): string {
  let out = String(raw ?? '');
  for (const secret of extraSecrets) {
    if (secret.length >= 6) {
      out = out.split(secret).join('[REDACTED]');
    }
  }
  return out
    .replace(/(https?:\/\/)[^\s/@"'`<>]+@/gi, '$1[REDACTED]@')
    .replace(
      /([#?&](?:pair|token|code|key|secret|access_token|refresh_token|auth)=)[^\s&#"'`]+/gi,
      '$1[REDACTED]',
    )
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]{8,}/gi, 'Bearer [REDACTED]')
    .replace(/\bBasic\s+[A-Za-z0-9+/=]{8,}/gi, 'Basic [REDACTED]')
    .replace(/\bcairn_session=[^;\s"'`]+/g, 'cairn_session=[REDACTED]')
    .replace(/((?:set-)?cookie:\s*)[^\r\n]+/gi, '$1[REDACTED]')
    .replace(
      /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----[\s\S]{0,16384}?-----END [A-Z0-9 ]{0,40}PRIVATE KEY-----/g,
      '[REDACTED]',
    )
    .replace(/\bcairn_dev_[A-Za-z0-9_-]+/g, '[REDACTED]')
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/g, '[REDACTED]')
    .replace(/\b(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]{12,}/g, '[REDACTED]')
    .replace(
      /(?!(?<=cairn\/ta)sk-[A-Za-z0-9_-]{21}(?![A-Za-z0-9_-]))\bsk-[A-Za-z0-9_-]{12,}/g,
      '[REDACTED]',
    )
    .replace(
      /(?<![A-Za-z0-9_-])(?:sk_|xai-|xox[abeoprs]-|xapp-|glpat-|(?:rk|tok)_(?:live|test)_|whsec_)[A-Za-z0-9._+/=-]{8,}/g,
      '[REDACTED]',
    )
    .replace(/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, '[REDACTED]')
    .replace(/\bAIza[A-Za-z0-9_-]{20,}/g, '[REDACTED]')
    .replace(/\bya29\.[A-Za-z0-9._~-]{12,}/g, '[REDACTED]')
    .replace(/\bGOCSPX-[A-Za-z0-9_-]{16,}/g, '[REDACTED]')
    .replace(/\b(?:npm|hf|gsk)_[A-Za-z0-9]{20,}/g, '[REDACTED]')
    .replace(
      /(?<![A-Za-z0-9_])(["']?)((?:access[_-]?|refresh[_-]?)?token|api[_-]?key|apikey|access[_-]?key|client[_-]?secret|secret(?:[_-]?key)?|password|passwd|x-api-key|authorization|(?:set-)?cookie)\1(?![A-Za-z0-9_])(\s*[:=]\s*)["']?[^\s"',;&}\r\n]+["']?/gi,
      '$1$2$1$3[REDACTED]',
    )
    .replace(
      /(?<![A-Za-z0-9._%+-])([A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+)\b/g,
      '[REDACTED_EMAIL]',
    )
    .replace(/\/private\/Users\/[^/\s"'`]+/g, '/private/Users/~')
    .replace(/\/Users\/[^/\s"'`]+/g, '/Users/~')
    .replace(/\/home\/[^/\s"'`]+/g, '/home/~')
    .replace(/([A-Za-z]:\\+Users\\+)[^\\\s"'`]+/gi, 'C:\\Users\\~')
    .replace(/([A-Za-z]:\/+Users\/+)[^/\s"'`]+/gi, '$1~');
}
