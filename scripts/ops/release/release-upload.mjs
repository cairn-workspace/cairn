import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const DEFAULT_MAX_ATTEMPTS = 4;
const DEFAULT_BASE_DELAY_MS = 2_000;

const TRANSIENT_PATTERNS = [
  /\bHTTP\s+5\d\d\b/i,
  /\b50[0234]\b/,
  /\bHTTP\s+429\b/i,
  /\brate limit\b/i,
  /\bECONNRESET\b/i,
  /\bETIMEDOUT\b/i,
  /\bECONNREFUSED\b/i,
  /\bEAI_AGAIN\b/i,
  /\bsocket hang up\b/i,
  /\bunexpected EOF\b/i,
  /\bTLS handshake timeout\b/i,
  /\bcontext deadline exceeded\b/i,
];

export function isTransientReleaseUploadError(text) {
  const message = String(text ?? '');
  return TRANSIENT_PATTERNS.some((pattern) => pattern.test(message));
}

function errorText(err) {
  const parts = [];
  if (err && typeof err === 'object') {
    if ('stderr' in err && err.stderr != null) parts.push(String(err.stderr));
    if ('stdout' in err && err.stdout != null) parts.push(String(err.stdout));
    if ('message' in err && err.message != null) parts.push(String(err.message));
  } else if (err != null) {
    parts.push(String(err));
  }
  return parts.join('\n');
}

function defaultRunGh(args, cwd) {
  try {
    const out = execFileSync('gh', args, {
      cwd: cwd ?? process.cwd(),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (out) process.stdout.write(out);
  } catch (err) {
    if (err && typeof err === 'object') {
      if ('stdout' in err && err.stdout) process.stdout.write(String(err.stdout));
      if ('stderr' in err && err.stderr) process.stderr.write(String(err.stderr));
    }
    throw err;
  }
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function uploadReleaseAssetsWithRetry(options) {
  const tag = options.tag;
  const files = options.files ?? [];
  const cwd = options.cwd;
  const maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
  const baseDelayMs = options.baseDelayMs ?? DEFAULT_BASE_DELAY_MS;
  const runGh = options.runGh ?? defaultRunGh;
  const sleep = options.sleep ?? defaultSleep;

  if (!tag) throw new Error('release tag is required');
  if (!Array.isArray(files) || files.length === 0) {
    throw new Error('at least one asset file is required');
  }
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
    throw new Error(`maxAttempts must be a positive integer, got ${maxAttempts}`);
  }

  const args = ['release', 'upload', tag, ...files, '--clobber'];
  let lastError;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      runGh(args, cwd);
      return { attempts: attempt };
    } catch (err) {
      lastError = err;
      const details = errorText(err);
      if (attempt >= maxAttempts || !isTransientReleaseUploadError(details)) {
        throw err;
      }
      const delayMs = baseDelayMs * 2 ** (attempt - 1);
      process.stderr.write(
        `[release-upload] attempt ${attempt}/${maxAttempts} failed with transient error; retrying in ${delayMs}ms\n`,
      );
      await sleep(delayMs);
    }
  }

  throw lastError;
}

export function parseReleaseUploadArgs(argv) {
  let cwd;
  let maxAttempts = DEFAULT_MAX_ATTEMPTS;
  let baseDelayMs = DEFAULT_BASE_DELAY_MS;
  const positional = [];

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--cwd') {
      cwd = argv[++i];
    } else if (token === '--max-attempts') {
      maxAttempts = Number(argv[++i]);
    } else if (token === '--base-delay-ms') {
      baseDelayMs = Number(argv[++i]);
    } else {
      positional.push(token);
    }
  }

  const [tag, ...files] = positional;
  if (!tag || files.length === 0) {
    throw new Error(
      'Usage: node scripts/ops/release/release-upload.mjs [--cwd <dir>] [--max-attempts <n>] [--base-delay-ms <ms>] <tag> <file...>',
    );
  }

  return { cwd, maxAttempts, baseDelayMs, tag, files };
}

const isEntrypoint =
  process.argv[1] !== undefined &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));

if (isEntrypoint) {
  const parsed = parseReleaseUploadArgs(process.argv.slice(2));
  await uploadReleaseAssetsWithRetry(parsed);
}
