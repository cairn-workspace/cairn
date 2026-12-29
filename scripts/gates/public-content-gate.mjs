import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { matchesGlob, resolve } from 'node:path';
import { mergeBase } from '../lib/diff-base.mjs';
import { evaluateGateScope, resolveRepoGateMin } from '../lib/gate-scope.mjs';

const allowlist = JSON.parse(
  readFileSync(new URL('./public-content-allowlist.json', import.meta.url), 'utf8'),
);
if (!Array.isArray(allowlist) || allowlist.some((path) => typeof path !== 'string' || !path))
  throw new Error('Invalid public-content path allowlist');

const percent = String.raw`\b\d+(?:\.\d+)?\s*%`;
const quota = String.raw`(?:\b(?:quota|(?:weekly|5[- ]hour)\s+window)\b|\u989d\u5ea6)`;
const adjacent = String.raw`[^\n;.!?%]{0,24}(?:\r?\n[^\n;.!?%]{0,24})?`;
const quotaPercent = new RegExp(
  `${quota}${adjacent}${percent}|${percent}${adjacent}${quota}`,
  'gi',
);
const label = String.raw`(?:^|[{"'\u0060,|])[ \t>*_-]*(?:(?:current|total|account|subscription|weekly)[ \t]+)?(?:usage|limit|remaining)[ \t"'\u0060*_]*[:=]`;
const labeledPercent = new RegExp(`${label}${adjacent}${percent}`, 'gim');
const provider = String.raw`\b(?:claude|codex|anthropic|openai|gemini)\b`;
const usage = String.raw`\b(?:usage|limit|remaining)\b`;
const providerPercent = new RegExp(
  `${provider}${adjacent}${usage}${adjacent}${percent}|${percent}${adjacent}${usage}${adjacent}${provider}`,
  'gi',
);
const reset =
  /\bresets?\s+(?:at\s+(?:\d{1,2}:\d{2}|\d{1,2}\s*(?:am|pm)\b|\d{4}-\d{2}-\d{2})|in\s+\d+(?:\.\d+)?\s*(?:s(?:ec(?:ond)?s?)?|m(?:in(?:ute)?s?)?|h(?:ours?|rs?)?|days?)\b)/gi;
const rateLimit =
  /\b(?:x-ratelimit-(?:remaining|limit|reset)\s*[:=]\s*\d|rate[- ]limit\s+(?:status\s*[:=]\s*(?:exceeded|exhausted|reached|limited|blocked|throttled|429)\b|(?:remaining|reset|used)\s*[:=]\s*\d|(?:exceeded|exhausted|reached)\b))/gi;
const identifier =
  /\b(?:team|project|machine|thread|build|trace|session)(?:[_ -]?id)?\b(?:["'`\s]*[:=]["'`\s]*|\s+["'`]?)([A-Za-z0-9_-]+)(?![A-Za-z0-9_-])/gi;
const idShape =
  /^(?:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|[0-7][0-9A-HJKMNP-TV-Z]{25}|[A-Za-z0-9_-]{21})$/i;
const codeSymbolShape = /^(?:[A-Z][a-z]{2,}){2,}$|^[a-z]{2,}(?:[A-Z][a-z]{2,})+$/;
const githubNodeId = /^(?:PRRT|PRR|PRRC|IC|PR|I|D|DC)_kwDO[A-Za-z0-9_-]+$/;
const publicRepositoryNodePrefix = '_kwDOUSKs6c';
const PII_HASH_PREFIX = 'cairn-pii-v1:';
const HEX_SHA256 = /^[0-9a-f]{64}$/;
const DEFAULT_PII_DIGESTS = new Set([
  '22f2727ff5aa093caa170141207b4c664892e28f7b24199dcc41333e3880f257',
  '4a81a1b20a0d1f435f71ecd516b8a0ad202bc35f936c9aaa9653330324d84d09',
  '51026b519a94c7aafa3ebe4dca961a08882bff6eaa26ad71326b6b69eb9bcc8e',
  '6c01d5163be6140cae46167404d93efac200b6cf9ea2262be812ff75751e9c08',
  '6c15e92847c53a0d4e3df11ae3edfa379c9489f2773d2187deb8f501044c8202',
  '74e1f98472f3acfbb21c72e888120ffc6746431817f43ca052df5d0c219e0d1d',
  '7b245adc59325e90186e2af08d4fe3dcec8b55870b5615dffcf575c59c729a6c',
  '8758d778115666c077654e1970024475d2eb6b7c27e84a7c649c6b4753ab403f',
  '89499044a897bee9596fd947f54325a69fb33ddcabcd8e6f1233de792840b844',
  '91d0950ad8af924873e6ee4f73e15774eec0322b381ec5dac6072b99db8af942',
  'ac0e5cffac7608bd314fb4f9954a7ed292c39e075faf40d286a2312f1cac220f',
  'b774323950d326074532fbfbba8d6844c97c388882c35b56c4c82dc31d3dd6d6',
  'bb3aa912974e15ca50f439270c43cbb2e632431d472c07e555a4e6b9905e4bc3',
  'c2960da58f6f9fc3f935dc39a722a6b31e55f8abee57ab74417da830b0baa488',
  'c7c82f19712f3427f4b3388f6f523014e15450e69341191ca57489d8e5799789',
  'c81483c2363c82e63eb430d4814129ea4db4979cb32273c56fc08b9683772db7',
  'db66587bf6a3b2f29f85cd00d5786320be33039b6a1013d4410e040ed86dbdf2',
  'e2905f045918e4b4305ad7c1370ab9a4960cb2e6d51bb9cb789c83a043c63182',
  'f732f56b61864c88bcb9ee625342bee397fcbe8c6c9eba7771b5ef7a2d6dd7bc',
  'f79811fb82582de324c04688f950d7d1eaa2ef37951b362e14b87d2c4fd5b4c1',
]);
const WORD_TOKEN = /[A-Za-z0-9_]+/g;
const ALPHA_WORD = /^[A-Za-z]+$/;
const EMAIL_CANDIDATE = /(?<![+\w.-])[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const DOMAIN_OR_HOST_CANDIDATE = /\b[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+\b/g;
const PATH_CANDIDATE = /\/(?:home|Users)\/[A-Za-z0-9._-]+(?=$|[/\s'"`):;,[\]])/g;
const IP_CANDIDATE = /\b\d{1,3}(?:\.\d{1,3}){3}\b/g;
const rules = [
  ['quota/usage', quotaPercent],
  ['quota/usage', labeledPercent],
  ['quota/usage', providerPercent],
  ['quota/usage', reset],
  ['quota/usage', rateLimit],
  ['identifier', identifier],
];

export function hashPiiCandidate(category, value) {
  const normalized = category === 'path' || category === 'ip' ? value : value.toLowerCase();
  return createHash('sha256').update(`${PII_HASH_PREFIX}${category}:${normalized}`).digest('hex');
}

function resolvePiiDigests(overrideDigests) {
  if (overrideDigests !== undefined) return new Set(overrideDigests);
  const extra = process.env.PUBLIC_CONTENT_EXTRA_PII_DIGESTS;
  if (!extra) return DEFAULT_PII_DIGESTS;
  const merged = new Set(DEFAULT_PII_DIGESTS);
  for (const entry of extra.split(',')) {
    const digest = entry.trim();
    if (HEX_SHA256.test(digest)) merged.add(digest);
  }
  return merged;
}

function collectPiiSpans(content, digests) {
  if (digests.size === 0) return [];
  const spans = [];
  const checked = new Map();
  const hasMatch = (category, value) => {
    const normalized = category === 'path' || category === 'ip' ? value : value.toLowerCase();
    const key = `${category}:${normalized}`;
    const cached = checked.get(key);
    if (cached !== undefined) return cached;
    const hit = digests.has(hashPiiCandidate(category, normalized));
    checked.set(key, hit);
    return hit;
  };
  let prev = null;
  for (const match of content.matchAll(WORD_TOKEN)) {
    const text = match[0];
    const start = match.index;
    if (
      prev &&
      prev.end + 1 === start &&
      content[prev.end] === ' ' &&
      prev.text.length <= 32 &&
      text.length <= 32 &&
      ALPHA_WORD.test(prev.text) &&
      ALPHA_WORD.test(text) &&
      hasMatch('name', `${prev.text} ${text}`)
    ) {
      spans.push({ index: prev.start, length: start + text.length - prev.start });
    }
    prev = { text, start, end: start + text.length };
  }
  for (const match of content.matchAll(EMAIL_CANDIDATE)) {
    if (hasMatch('email', match[0])) {
      spans.push({ index: match.index, length: match[0].length });
    }
  }
  for (const match of content.matchAll(DOMAIN_OR_HOST_CANDIDATE)) {
    const token = match[0].toLowerCase();
    let hit = hasMatch('hostname', token) || hasMatch('domain', token);
    if (!hit && token.includes('.')) {
      const parts = token.split('.');
      for (let i = 0; i < parts.length - 1; i += 1) {
        if (hasMatch('domain', `${parts[i]}.${parts[i + 1]}`)) {
          hit = true;
          break;
        }
      }
    }
    if (hit) spans.push({ index: match.index, length: match[0].length });
  }
  for (const match of content.matchAll(PATH_CANDIDATE)) {
    if (hasMatch('path', match[0])) {
      spans.push({ index: match.index, length: match[0].length });
    }
  }
  for (const match of content.matchAll(IP_CANDIDATE)) {
    if (hasMatch('ip', match[0])) {
      spans.push({ index: match.index, length: match[0].length });
    }
  }
  return spans;
}

const isAllowlisted = (path) => allowlist.some((pattern) => matchesGlob(path, pattern));

export function fileViolations(path, content, additions, options = {}) {
  if (content.includes('\0')) return [];
  const fixture = isAllowlisted(path);
  const starts = [0];
  for (
    let offset = content.indexOf('\n');
    offset !== -1;
    offset = content.indexOf('\n', offset + 1)
  )
    starts.push(offset + 1);
  const lineAt = (offset) => {
    let low = 0;
    let high = starts.length;
    while (low + 1 < high) {
      const middle = Math.floor((low + high) / 2);
      if (starts[middle] <= offset) low = middle;
      else high = middle;
    }
    return low + 1;
  };
  const hits = new Map();
  const recordLines = (kind, index, length) => {
    const first = lineAt(index);
    const last = lineAt(index + length - 1);
    const lines = Array.from({ length: last - first + 1 }, (_, i) => first + i);
    if (additions && !additions.every((added) => lines.some((line) => added.has(line)))) return;
    for (const line of lines) {
      if ((!additions || additions[0].has(line)) && !hits.has(line)) hits.set(line, { line, kind });
    }
  };
  for (const [kind, pattern] of rules) {
    if (fixture && kind === 'identifier') continue;
    for (const match of content.matchAll(pattern)) {
      if (kind === 'identifier') {
        const value = match[1];
        const nextChar = content[match.index + match[0].length];
        if (nextChar === '(') continue;
        const github = githubNodeId.test(value);
        if (github && value.startsWith(publicRepositoryNodePrefix, value.indexOf('_'))) continue;
        if (!github && (!idShape.test(value) || codeSymbolShape.test(value))) continue;
      }
      if (
        fixture &&
        pattern === rateLimit &&
        !/\d/.test(match[0]) &&
        !/status\s*[:=]/i.test(match[0])
      ) {
        continue;
      }
      if (/\n[ \t\r]*\n/.test(match[0])) continue;
      recordLines(kind, match.index, match[0].length);
    }
  }
  const digests = resolvePiiDigests(options.piiDigests);
  for (const span of collectPiiSpans(content, digests)) {
    recordLines('personal-pii', span.index, span.length);
  }
  return [...hits.values()].sort((a, b) => a.line - b.line);
}

export function pullRequestViolations({ title = '', body = '' } = {}, options = {}) {
  return [
    ['<pull request title, the squash commit subject>', title],
    ['<pull request description, the squash commit message>', body],
  ].flatMap(([path, text]) =>
    fileViolations(path, text, undefined, options).map((hit) => ({ path, ...hit })),
  );
}

const git = (...args) =>
  execFileSync('git', args, {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });

function scanSnapshot(commit, parents = []) {
  const ranges = !commit
    ? [['--cached']]
    : parents.length
      ? parents.map((parent) => [parent, commit])
      : [['--root', commit]];
  const command = commit ? ['diff-tree', '-r', '--no-commit-id'] : ['diff'];
  const baseOptions = ['--no-ext-diff', '--no-textconv', '--no-color', '--text'];
  const changedByParent = ranges.map((range) => {
    const tokens = git(
      ...command,
      ...baseOptions,
      '-M',
      '--name-status',
      '-z',
      '--diff-filter=ACMRT',
      ...range,
    )
      .split('\0')
      .filter(Boolean);
    const map = new Map();
    for (let i = 0; i < tokens.length; ) {
      const status = tokens[i++];
      if (status.startsWith('R')) {
        const oldPath = tokens[i++];
        const newPath = tokens[i++];
        map.set(newPath, oldPath);
      } else if (status.startsWith('C')) {
        i += 1;
        const newPath = tokens[i++];
        map.set(newPath, null);
      } else {
        const filePath = tokens[i++];
        map.set(filePath, null);
      }
    }
    return map;
  });
  const hits = [];
  for (const path of changedByParent[0].keys()) {
    if (!changedByParent.every((changed) => changed.has(path))) continue;
    const additions = ranges.map((range, i) => {
      const oldPath = changedByParent[i].get(path);
      const diffArgs =
        oldPath !== null && !(isAllowlisted(oldPath) && !isAllowlisted(path))
          ? ['-M', '-p', '--unified=0', ...range, '--', oldPath, path]
          : ['--no-renames', '-p', '--unified=0', ...range, '--', path];
      const patch = git(...command, ...baseOptions, ...diffArgs);
      const added = new Set();
      let line = 0;
      for (const text of patch.split('\n')) {
        const hunk = /^@@ .* \+(\d+)/.exec(text);
        if (hunk) line = Number(hunk[1]);
        else if (line && text.startsWith('+')) added.add(line++);
        else if (line && text.startsWith(' ')) line++;
      }
      return added;
    });
    if (additions.some((added) => !added.size)) continue;
    const content = git('show', commit ? `${commit}:${path}` : `:${path}`);
    for (const hit of fileViolations(path, content, additions))
      hits.push({ path, ...hit, ...(commit ? { commit } : {}) });
  }
  return hits;
}

export function scanDiff({ staged = false, base } = {}) {
  if (staged) return scanSnapshot();
  const ref = base && !/^0{40}$/.test(base) ? base : 'origin/main';
  const ancestor = mergeBase(process.cwd(), ref);
  if (!ancestor) throw new Error(`no merge-base between HEAD and ${ref}`);
  const commits = git('rev-list', '--reverse', '--parents', 'HEAD', `^${ancestor}`)
    .trim()
    .split('\n')
    .filter(Boolean);
  return commits.flatMap((entry) => {
    const [commit, ...parents] = entry.split(' ');
    const message = git('show', '--no-patch', '--no-notes', '--format=%B', commit);
    return [
      ...fileViolations('<commit message>', message).map((hit) => ({
        path: '<commit message>',
        commit,
        ...hit,
      })),
      ...scanSnapshot(commit, parents),
    ];
  });
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  try {
    const args = process.argv.slice(2);
    if (
      !(
        args.length === 0 ||
        (args.length === 1 && args[0] === '--staged') ||
        (args.length === 2 && args[0] === '--base' && args[1])
      )
    )
      throw new Error('Usage: public-content-gate.mjs [--staged | --base <ref>]');
    const trackedCount = git('ls-files', '-z').split('\0').filter(Boolean).length;
    const minTracked = resolveRepoGateMin({
      envVar: 'PUBLIC_CONTENT_MIN_FILES',
      repoMin: 500,
    });
    const scope = evaluateGateScope(
      'public-content-gate',
      trackedCount,
      minTracked,
      'tracked files',
    );
    console.log(scope.line);
    if (!scope.ok) {
      console.error(scope.error);
      process.exit(scope.code);
    }
    const hits = [
      ...pullRequestViolations({ title: process.env.PR_TITLE, body: process.env.PR_BODY }),
      ...scanDiff({
        staged: args[0] === '--staged',
        base: args[0] === '--base' ? args[1] : process.env.PREPUSH_BASE_SHA,
      }),
    ];
    for (const hit of hits)
      console.error(
        `${hit.commit ? `${hit.commit.slice(0, 12)} ` : ''}${JSON.stringify(hit.path)}:${hit.line}: public-content ${hit.kind} disclosure; remove private content or use an approved synthetic fixture path`,
      );
    console.log(`public-content-gate: ${hits.length} offending added line(s)`);
    if (hits.length)
      console.error(
        `[public-content-gate] See AGENTS.md; re-run \`node scripts/gates/public-content-gate.mjs\``,
      );
    process.exitCode = hits.length ? 1 : 0;
  } catch {
    console.error(
      'public-content-gate: scan failed; verify arguments, Git base and repository access',
    );
    process.exitCode = 2;
  }
}
