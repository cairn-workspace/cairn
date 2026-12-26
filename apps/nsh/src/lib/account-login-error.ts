interface ParsedAccountLoginFailure {
  readonly actionUrl: string | null;
  readonly verificationRequired: boolean;
  readonly summary: string;
}

const URL_PATTERN = /https?:\/\/[^\s<>"')\]}]+/i;
const VERIFICATION_PATTERN =
  /\b(?:verif(?:y|ication)|validate|challenge|confirm\s+your\s+account|complete\s+verification|appeal)\b/i;

function trimTrailingPunctuation(url: string): string {
  return url.replace(/[.,;:!?]+$/g, "");
}

export function parseAccountLoginFailure(raw: string | null | undefined): ParsedAccountLoginFailure {
  const normalized = (raw ?? "").replace(/\s+/g, " ").trim();
  const match = URL_PATTERN.exec(normalized);
  const actionUrl = match ? trimTrailingPunctuation(match[0]) : null;
  const verificationRequired = actionUrl !== null && VERIFICATION_PATTERN.test(normalized);
  const summary = normalized.length > 220 ? `${normalized.slice(0, 219).trimEnd()}…` : normalized;
  return { actionUrl, verificationRequired, summary };
}
