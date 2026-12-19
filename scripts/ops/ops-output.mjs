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
  if (cleanOut) parts.push(cleanOut);
  if (cleanErr) parts.push(cleanErr);
  const combined = parts.join('\n').trim();
  if (!combined) return '';
  if (combined.length <= maxChars) return combined;

  let tail;
  if (!cleanOut) {
    tail = cleanErr.slice(cleanErr.length - maxChars);
  } else if (!cleanErr) {
    tail = cleanOut.slice(cleanOut.length - maxChars);
  } else {
    const first = cleanOut.length >= cleanErr.length ? cleanOut : cleanErr;
    const second = cleanOut.length >= cleanErr.length ? cleanErr : cleanOut;
    const avail = Math.max(2, maxChars - 1);
    const half = Math.floor(avail / 2);
    const secondLen = Math.min(second.length, half);
    const firstLen = Math.min(first.length, avail - secondLen);
    tail = `${first.slice(first.length - firstLen)}\n${second.slice(second.length - secondLen)}`;
  }
  const omitted = combined.length - tail.length;
  const allUrls = extractGithubRunUrls(combined);
  const missingUrls = allUrls.filter((url) => !tail.includes(url));
  const headerLines = [`[...truncated ${omitted} leading chars; showing tail...]`];
  if (missingUrls.length > 0) {
    headerLines.push(`[ci-runs] ${missingUrls.join(' ')}`);
  }
  return `${headerLines.join('\n')}\n${tail}`;
}
