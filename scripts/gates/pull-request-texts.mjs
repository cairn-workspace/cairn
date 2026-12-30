import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const ALL_ZEROS_RE = /^0+$/;
const NUL = String.fromCharCode(0);

function gh(args) {
  return execFileSync('gh', ['api', ...args], {
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function execGit(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

export function fetchPullRequestTexts({ repo, prNumber }) {
  const issue = `repos/${repo}/issues/${prNumber}`;
  const comments = gh(['--paginate', `${issue}/comments`, '--jq', '.[].body']);
  return {
    title: gh([issue, '--jq', '.title // ""']).trim(),
    body: gh([issue, '--jq', '.body // ""']),
    comments: comments.length > 0 ? [comments] : [],
  };
}

export function decodePrComments(raw) {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith('[')) {
    try {
      const list = JSON.parse(trimmed);
      if (Array.isArray(list)) {
        return list
          .map((item) =>
            typeof item === 'string' ? item : typeof item?.body === 'string' ? item.body : '',
          )
          .filter(Boolean);
      }
    } catch {
      return [raw];
    }
  }
  return [raw];
}

export function listGitChangedFiles(cwd, baseRef) {
  let range = baseRef ? `${baseRef}...HEAD` : 'HEAD~1...HEAD';
  if (!baseRef) {
    try {
      execGit(cwd, ['rev-parse', '--verify', 'origin/main']);
      range = 'origin/main...HEAD';
    } catch {
      range = 'HEAD~1...HEAD';
    }
  }
  const files = execGit(cwd, ['diff', '--name-only', '-z', range]).split(NUL).filter(Boolean);
  return { range, files };
}

export function parsePrGateArgs(argv, defaultRootDir, env = process.env) {
  const envBase = (env.PREPUSH_BASE_SHA ?? '').trim();
  const opts = {
    rootDir: defaultRootDir,
    baseRef: envBase && !ALL_ZEROS_RE.test(envBase) ? envBase : null,
    eventName: (env.GITHUB_EVENT_NAME ?? '').trim(),
    isDraft: (env.PR_DRAFT ?? '').trim().toLowerCase() === 'true',
    prTitle: env.PR_TITLE ?? '',
    prBody: env.PR_BODY ?? '',
    prBodyFile: null,
    prCommentsFile: null,
    repo: (env.GITHUB_REPOSITORY ?? '').trim(),
    prNumber: (env.PR_NUMBER ?? '').trim(),
  };

  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === '--root') opts.rootDir = resolve(argv[++i] ?? '');
    else if (flag === '--base') opts.baseRef = argv[++i] ?? null;
    else if (flag === '--event') opts.eventName = (argv[++i] ?? '').trim();
    else if (flag === '--draft') opts.isDraft = true;
    else if (flag === '--pr-title') opts.prTitle = argv[++i] ?? '';
    else if (flag === '--pr-body') opts.prBody = argv[++i] ?? '';
    else if (flag === '--pr-body-file') opts.prBodyFile = resolve(argv[++i] ?? '');
    else if (flag === '--pr-comments-file') opts.prCommentsFile = resolve(argv[++i] ?? '');
    else if (flag === '--repo') opts.repo = (argv[++i] ?? '').trim();
    else if (flag === '--pr-number') opts.prNumber = (argv[++i] ?? '').trim();
    else throw new Error(`Unknown argument: ${flag}`);
  }
  return opts;
}

export function loadPrTexts({
  prBody = '',
  prBodyFile = null,
  prCommentsFile = null,
  repo = '',
  prNumber = '',
  fetchTexts = fetchPullRequestTexts,
}) {
  let bodyText = prBodyFile ? readFileSync(prBodyFile, 'utf8') : prBody;
  let prComments = [];
  let fetchErr = null;
  if (prCommentsFile) {
    prComments = decodePrComments(readFileSync(prCommentsFile, 'utf8'));
  } else if (repo && prNumber) {
    try {
      const texts = fetchTexts({ repo, prNumber });
      bodyText = texts.body;
      prComments = texts.comments;
    } catch (err) {
      fetchErr = err;
    }
  }
  return { bodyText, prComments, fetchErr };
}
