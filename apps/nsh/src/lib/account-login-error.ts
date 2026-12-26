export type ParsedAccountLoginError = {
  kind: "google-verify" | "generic";
  summary: string;
  actionUrl: string | null;
};

const HTTPS_URL_PATTERN = /https:\/\/[^\s"'<>()[\]{}\\]+/i;
const GOOGLE_VERIFY_PATTERN = /google requires account verification before using antigravity/i;
const TRAILING_PUNCTUATION = ".,;:";

function trimTrailingPunctuation(raw: string): string {
  let end = raw.length;
  while (end > 0 && TRAILING_PUNCTUATION.includes(raw.charAt(end - 1))) {
    end -= 1;
  }
  return raw.slice(0, end);
}

function extractHttpsUrl(text: string): string | null {
  const match = HTTPS_URL_PATTERN.exec(text);
  if (!match) return null;
  const candidate = trimTrailingPunctuation(match[0]);
  try {
    const parsed = new URL(candidate);
    return parsed.protocol === "https:" ? parsed.href : null;
  } catch {
    return null;
  }
}

export function parseAccountLoginError(raw: string): ParsedAccountLoginError {
  const trimmed = raw.trim();
  const actionUrl = extractHttpsUrl(trimmed);
  if (GOOGLE_VERIFY_PATTERN.test(trimmed)) {
    return { kind: "google-verify", summary: "", actionUrl };
  }
  if (!actionUrl) {
    return { kind: "generic", summary: trimmed, actionUrl: null };
  }
  const match = HTTPS_URL_PATTERN.exec(trimmed);
  const rawToken = match ? trimTrailingPunctuation(match[0]) : actionUrl;
  const cleaned = trimmed
    .replace(rawToken, "")
    .replace(actionUrl, "")
    .replace(/\s+/g, " ")
    .replace(/\s+([.,;:])/g, "$1")
    .trim();
  return { kind: "generic", summary: cleaned, actionUrl };
}
