import { closeSync, existsSync, openSync, readdirSync, readSync, statSync } from 'node:fs';
import { join } from 'node:path';

const MAX_LOG_TAIL_BYTES = 256 * 1024;
const VERIFY_REQUIRED_PATTERN =
  /PERMISSION_DENIED\s*\(code\s*403\)\s*:\s*Verify your account to continue/i;
const VALIDATION_URL_PATTERN =
  /validation_url\\?"?\s*[:=]\s*\\?"?(https:\/\/[^\s"'<>()[\]{}\\]+)/gi;
const TRAILING_PUNCTUATION = '.,;:';

export interface AntigravityVerificationFailure {
  readonly message: string;
  readonly validationUrl?: string;
}

function cleanUrl(raw: string): string | undefined {
  let end = raw.length;
  while (end > 0 && TRAILING_PUNCTUATION.includes(raw.charAt(end - 1))) {
    end -= 1;
  }
  const candidate = raw.slice(0, end);
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'https:') return undefined;
    return parsed.href;
  } catch {
    return undefined;
  }
}

function readLogTail(filePath: string): string | null {
  let fd: number | undefined;
  try {
    const st = statSync(filePath);
    if (!st.isFile() || st.size === 0) return null;
    const length = Math.min(st.size, MAX_LOG_TAIL_BYTES);
    const offset = Math.max(0, st.size - length);
    fd = openSync(filePath, 'r');
    const buf = Buffer.alloc(length);
    const bytesRead = readSync(fd, buf, 0, length, offset);
    return buf.toString('utf8', 0, bytesRead);
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {}
    }
  }
}

function listCandidateLogFiles(storeDir: string): string[] {
  const cliDir = join(storeDir, 'antigravity-cli');
  const candidates: Array<{ path: string; mtimeMs: number }> = [];

  const rootLog = join(cliDir, 'cli.log');
  if (existsSync(rootLog)) {
    try {
      const st = statSync(rootLog);
      if (st.isFile()) candidates.push({ path: rootLog, mtimeMs: st.mtimeMs });
    } catch {}
  }

  const logDir = join(cliDir, 'log');
  if (existsSync(logDir)) {
    try {
      for (const name of readdirSync(logDir)) {
        if (!name.startsWith('cli-') || !name.endsWith('.log')) continue;
        const fullPath = join(logDir, name);
        try {
          const st = statSync(fullPath);
          if (st.isFile()) candidates.push({ path: fullPath, mtimeMs: st.mtimeMs });
        } catch {}
      }
    } catch {}
  }

  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs || b.path.localeCompare(a.path));
  return candidates.slice(0, 3).map((entry) => entry.path);
}

function parseVerificationFailure(text: string): AntigravityVerificationFailure | null {
  const match = VERIFY_REQUIRED_PATTERN.exec(text);
  if (match === null) return null;
  const near = text.slice(Math.max(0, match.index - 512), match.index + 4096);
  const urlMatches = [...near.matchAll(VALIDATION_URL_PATTERN)];
  const rawUrl = urlMatches[0]?.[1] ?? [...text.matchAll(VALIDATION_URL_PATTERN)].at(-1)?.[1];
  const validationUrl = rawUrl !== undefined ? cleanUrl(rawUrl) : undefined;
  const message =
    validationUrl !== undefined
      ? `Google requires account verification before using Antigravity. Open ${validationUrl} to verify your account, then try again.`
      : 'Google requires account verification before using Antigravity. Verify your Google account, then try again.';
  return validationUrl !== undefined ? { message, validationUrl } : { message };
}

export function findAntigravityVerificationFailure(
  storeDir: string,
  fallbackDetail?: string,
): AntigravityVerificationFailure | null {
  for (const logPath of listCandidateLogFiles(storeDir)) {
    const tail = readLogTail(logPath);
    if (tail === null) continue;
    const failure = parseVerificationFailure(tail);
    if (failure !== null) return failure;
  }
  if (fallbackDetail !== undefined && fallbackDetail.trim() !== '') {
    return parseVerificationFailure(fallbackDetail);
  }
  return null;
}
