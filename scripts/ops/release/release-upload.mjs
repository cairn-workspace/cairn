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

const NOT_FOUND_PATTERNS = [/\brelease not found\b/i, /\bHTTP\s+404\b/i];

export function isTransientReleaseUploadError(text) {
  const message = String(text ?? '');
  return TRANSIENT_PATTERNS.some((pattern) => pattern.test(message));
}

function isReleaseNotFoundError(text) {
  const message = String(text ?? '');
  return NOT_FOUND_PATTERNS.some((pattern) => pattern.test(message));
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

async function runGhWithRetry(args, options) {
  const cwd = options.cwd;
  const maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
  const baseDelayMs = options.baseDelayMs ?? DEFAULT_BASE_DELAY_MS;
  const runGh = options.runGh ?? defaultRunGh;
  const sleep = options.sleep ?? defaultSleep;
  const label = options.label ?? 'release-upload';

  if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
    throw new Error(`maxAttempts must be a positive integer, got ${maxAttempts}`);
  }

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
        `[${label}] attempt ${attempt}/${maxAttempts} failed with transient error; retrying in ${delayMs}ms\n`,
      );
      await sleep(delayMs);
    }
  }

  throw lastError;
}

export async function uploadReleaseAssetsWithRetry(options) {
  const tag = options.tag;
  const files = options.files ?? [];
  const repo = options.repo;

  if (!tag) throw new Error('release tag is required');
  if (!Array.isArray(files) || files.length === 0) {
    throw new Error('at least one asset file is required');
  }

  const args = ['release', 'upload', tag, ...files];
  if (repo) args.push('--repo', repo);
  args.push('--clobber');

  return runGhWithRetry(args, { ...options, label: 'release-upload' });
}

export async function upsertReleaseWithRetry(options) {
  const tag = options.tag;
  const repo = options.repo;
  const target = options.target;
  const prerelease = Boolean(options.prerelease);
  const title = options.title;
  const notesFile = options.notesFile;

  if (!tag) throw new Error('release tag is required');
  if (!title) throw new Error('release title is required');
  if (!notesFile) throw new Error('release notesFile is required');

  const viewArgs = ['release', 'view', tag];
  if (repo) viewArgs.push('--repo', repo);

  let exists = true;
  try {
    await runGhWithRetry(viewArgs, { ...options, label: 'release-view' });
  } catch (err) {
    if (isReleaseNotFoundError(errorText(err))) {
      exists = false;
    } else {
      throw err;
    }
  }

  if (exists) {
    const editArgs = ['release', 'edit', tag];
    if (repo) editArgs.push('--repo', repo);
    if (prerelease) editArgs.push('--prerelease');
    editArgs.push('--title', title, '--notes-file', notesFile);
    const result = await runGhWithRetry(editArgs, { ...options, label: 'release-edit' });
    return { action: 'edit', attempts: result.attempts };
  }

  const createArgs = ['release', 'create', tag];
  if (repo) createArgs.push('--repo', repo);
  if (target) createArgs.push('--target', target);
  if (prerelease) createArgs.push('--prerelease');
  createArgs.push('--title', title, '--notes-file', notesFile);
  const result = await runGhWithRetry(createArgs, { ...options, label: 'release-create' });
  return { action: 'create', attempts: result.attempts };
}

export function parseReleaseUploadArgs(argv) {
  let cwd;
  let repo;
  let upsert = false;
  let tagFlag;
  let target;
  let prerelease = false;
  let title;
  let notesFile;
  let maxAttempts = DEFAULT_MAX_ATTEMPTS;
  let baseDelayMs = DEFAULT_BASE_DELAY_MS;
  const positional = [];

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--cwd') {
      cwd = argv[++i];
    } else if (token === '--repo') {
      repo = argv[++i];
    } else if (token === '--upsert') {
      upsert = true;
    } else if (token === '--tag') {
      tagFlag = argv[++i];
    } else if (token === '--target') {
      target = argv[++i];
    } else if (token === '--prerelease') {
      prerelease = true;
    } else if (token === '--title') {
      title = argv[++i];
    } else if (token === '--notes-file') {
      notesFile = argv[++i];
    } else if (token === '--max-attempts') {
      maxAttempts = Number(argv[++i]);
    } else if (token === '--base-delay-ms') {
      baseDelayMs = Number(argv[++i]);
    } else {
      positional.push(token);
    }
  }

  if (upsert) {
    const tag = tagFlag ?? positional[0];
    if (!tag || !title || !notesFile) {
      throw new Error(
        'Usage: node scripts/ops/release/release-upload.mjs --upsert [--repo <owner/repo>] --tag <tag> [--target <sha>] [--prerelease] --title <title> --notes-file <file>',
      );
    }
    return {
      mode: 'upsert',
      cwd,
      repo,
      tag,
      target,
      prerelease,
      title,
      notesFile,
      maxAttempts,
      baseDelayMs,
    };
  }

  const [tag, ...files] = positional;
  if (!tag || files.length === 0) {
    throw new Error(
      'Usage: node scripts/ops/release/release-upload.mjs [--cwd <dir>] [--repo <owner/repo>] [--max-attempts <n>] [--base-delay-ms <ms>] <tag> <file...>',
    );
  }

  return {
    cwd,
    ...(repo !== undefined ? { repo } : {}),
    maxAttempts,
    baseDelayMs,
    tag,
    files,
  };
}

const isEntrypoint =
  process.argv[1] !== undefined &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));

if (isEntrypoint) {
  const parsed = parseReleaseUploadArgs(process.argv.slice(2));
  if (parsed.mode === 'upsert') {
    await upsertReleaseWithRetry(parsed);
  } else {
    await uploadReleaseAssetsWithRetry(parsed);
  }
}
