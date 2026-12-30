const GOOGLE_OAUTH_ORIGIN = 'https://accounts.google.com';
const GOOGLE_OAUTH_PATHS = new Set(['/o/oauth2/auth', '/o/oauth2/v2/auth']);
const ANTIGRAVITY_CALLBACK_ORIGIN = 'https://antigravity.google';
const ANTIGRAVITY_CALLBACK_PATH = '/oauth-callback';
const ANTIGRAVITY_CALLBACK_REDIRECT = `${ANTIGRAVITY_CALLBACK_ORIGIN}${ANTIGRAVITY_CALLBACK_PATH}`;
const AUTH_URL_MAX_LENGTH = 4096;
const AUTH_CODE_MIN_LENGTH = 8;
const AUTH_CODE_MAX_LENGTH = 2048;

const GOOGLE_AUTH_URL_IN_TEXT =
  /https:\/\/accounts\.google\.com\/o\/oauth2\/(?:v2\/)?auth\?[^\s"'<>]+/g;

function hasDisallowedWhitespaceOrControl(value: string): boolean {
  for (const ch of value) {
    const code = ch.charCodeAt(0);
    if (code <= 0x20 || code === 0x7f) return true;
  }
  return false;
}

function isValidBareAuthCode(candidate: string): boolean {
  if (candidate.length < AUTH_CODE_MIN_LENGTH || candidate.length > AUTH_CODE_MAX_LENGTH) {
    return false;
  }
  if (hasDisallowedWhitespaceOrControl(candidate)) return false;
  if (/^[a-z][a-z0-9+.-]*:/i.test(candidate)) return false;
  return !candidate.includes('://');
}

export function validateAntigravityAuthUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > AUTH_URL_MAX_LENGTH ||
    hasDisallowedWhitespaceOrControl(trimmed)
  ) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (
    parsed.origin !== GOOGLE_OAUTH_ORIGIN ||
    parsed.port !== '' ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.hash !== '' ||
    !GOOGLE_OAUTH_PATHS.has(parsed.pathname)
  ) {
    return null;
  }
  if (
    parsed.searchParams.getAll('response_type').length !== 1 ||
    parsed.searchParams.get('response_type') !== 'code'
  ) {
    return null;
  }
  if (
    parsed.searchParams.getAll('redirect_uri').length !== 1 ||
    parsed.searchParams.get('redirect_uri') !== ANTIGRAVITY_CALLBACK_REDIRECT
  ) {
    return null;
  }
  const clientIds = parsed.searchParams.getAll('client_id');
  if (clientIds.length !== 1 || (clientIds[0] ?? '').trim() === '') return null;
  const states = parsed.searchParams.getAll('state');
  if (states.length !== 1 || (states[0] ?? '').trim() === '') return null;
  return parsed.toString();
}

export function extractAntigravityAuthUrlFromOutput(output: string): string | null {
  const matches = output.match(GOOGLE_AUTH_URL_IN_TEXT) ?? [];
  for (const candidate of matches) {
    const valid = validateAntigravityAuthUrl(candidate);
    if (valid !== null) return valid;
  }
  return null;
}

export function extractAntigravityAuthCode(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > AUTH_URL_MAX_LENGTH ||
    hasDisallowedWhitespaceOrControl(trimmed)
  ) {
    return null;
  }
  if (/^https?:\/\//i.test(trimmed)) {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      return null;
    }
    if (
      parsed.origin !== ANTIGRAVITY_CALLBACK_ORIGIN ||
      parsed.port !== '' ||
      parsed.username !== '' ||
      parsed.password !== '' ||
      parsed.pathname !== ANTIGRAVITY_CALLBACK_PATH
    ) {
      return null;
    }
    const code = parsed.searchParams.get('code')?.trim() ?? '';
    return isValidBareAuthCode(code) ? code : null;
  }
  return isValidBareAuthCode(trimmed) ? trimmed : null;
}
