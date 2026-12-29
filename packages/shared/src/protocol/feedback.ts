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
