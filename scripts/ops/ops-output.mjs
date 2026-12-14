const ESC = String.fromCharCode(0x1b);
const BEL = String.fromCharCode(0x07);
const ANSI_OSC_RE = new RegExp(`${ESC}\\][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\\\)`, 'g');
const ANSI_CSI_RE = new RegExp(`${ESC}\\[[0-9;?]*[ -/]*[@-~]`, 'g');
const ANSI_SINGLE_RE = new RegExp(`${ESC}[@-Z\\\\-_]`, 'g');
const GITHUB_RUN_URL_RE = /https:\/\/github\.com\/[^\s"'<>]+\/actions\/runs\/\d+/g;

export const DEFAULT_FAILURE_TAIL_CHARS = 12_000;

export function stripAnsi(text) {
  if (!text) return '';
  return String(text).replace(ANSI_OSC_RE, '').replace(ANSI_CSI_RE, '').replace(ANSI_SINGLE_RE, '');
}

export function extractGithubRunUrls(text) {
  if (!text) return [];
  const matches = stripAnsi(text).match(GITHUB_RUN_URL_RE) ?? [];
  return [...new Set(matches)];
}

export function formatFailureOutput({
  stdout = '',
  stderr = '',
  maxChars = DEFAULT_FAILURE_TAIL_CHARS,
} = {}) {
  const cleanErr = stripAnsi(stderr).trim();
  const cleanOut = stripAnsi(stdout).trim();
  const parts = [];
  if (cleanErr) parts.push(cleanErr);
  if (cleanOut) parts.push(cleanOut);
  const combined = parts.join('\n').trim();
  if (!combined) return '';
  if (combined.length <= maxChars) return combined;

  const tail = combined.slice(combined.length - maxChars);
  const omitted = combined.length - maxChars;
  const allUrls = extractGithubRunUrls(combined);
  const missingUrls = allUrls.filter((url) => !tail.includes(url));
  const headerLines = [`[...truncated ${omitted} leading chars; showing tail...]`];
  if (missingUrls.length > 0) {
    headerLines.push(`[ci-runs] ${missingUrls.join(' ')}`);
  }
  return `${headerLines.join('\n')}\n${tail}`;
}
