const SECRET_KEY_RE =
  /^(?:.*?(?:token|secret|password|apikey|api_key|authorization|cookie|cipher|keyhash|tokenhash))$/i;

const SECRET_PATTERNS = [
  [/(authorization\s*[:=]\s*)["']?(?:Bearer\s+)?[A-Za-z0-9._~+/=-]{4,}["']?/gi, '$1[REDACTED]'],
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{4,}/gi, 'Bearer [REDACTED]'],
  [/\b(set-cookie|cookie)(\s*:\s*)[^\n]*/gi, '$1$2[REDACTED]'],
  [
    /\b(cairn_auth|cairn_browser|CAIRN_TOKEN|CAIRN_AUTH|CAIRN_API_KEY)(\s*=\s*)("[^"]*"|'[^']*'|[^\s;&"']+)/g,
    '$1$2[REDACTED]',
  ],
  [/([?&](?:token|access_token|api_key|apikey|key|ticket)=)[^&\s"']+/gi, '$1[REDACTED]'],
  [
    /(\b(?:token|access_token|accessToken|api_key|apiKey|secret|password)\b)("?\s*[:=]\s*)(?!\[REDACTED\])(\[[^\]]*\]|"[^"]*"|'[^']*'|[^\s,;}=&]+)/gi,
    '$1$2[REDACTED]',
  ],
  [/\bcairn_[A-Za-z0-9_-]{8,}\b/g, 'cairn_[REDACTED]'],
  [/\b(?:sk|ghp|gho|github_pat)_[A-Za-z0-9_-]{8,}\b/g, '[REDACTED_KEY]'],
  [/\bsk-[A-Za-z0-9_-]{12,}\b/g, '[REDACTED_KEY]'],
];

export function redactSecrets(text) {
  let out = String(text ?? '');
  for (const [pattern, replacement] of SECRET_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

export function redactValue(text, secret) {
  const value = String(secret ?? '');
  if (value.length < 6) return redactSecrets(text);
  return redactSecrets(String(text ?? ''))
    .split(value)
    .join('[REDACTED]');
}

export function redactError(error) {
  if (error instanceof Error) {
    const copy = new Error(redactSecrets(error.message));
    copy.name = error.name;
    if (error.stack) copy.stack = redactSecrets(error.stack);
    if (error.cause !== undefined) copy.cause = redactError(error.cause);
    return copy;
  }
  return redactSecrets(String(error));
}

export function redactReport(value, seen = new WeakSet()) {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return redactSecrets(value);
  if (typeof value !== 'object') return value;
  if (seen.has(value)) return '[Circular]';
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => redactReport(item, seen));
    }
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      if (SECRET_KEY_RE.test(key) && item !== null && item !== undefined) {
        out[key] = '[REDACTED]';
      } else {
        out[key] = redactReport(item, seen);
      }
    }
    return out;
  } finally {
    seen.delete(value);
  }
}
