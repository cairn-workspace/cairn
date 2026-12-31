#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const DEFAULT_ROOT = resolve(import.meta.dirname, '../../..');
const NSH_RELEASE_URL = 'https://api.github.com/repos/longbridge/nsh/releases/latest';
const OAR_REGISTRY_URL = 'https://registry.npmjs.org/@botiverse/oar/latest';
export const DEFAULT_ISSUE_LABEL = 'dependencies';
const NSH_ASSETS = [
  'nsh-linux-x86_64.tar.gz',
  'nsh-macos-arm64.tar.gz',
  'nsh-macos-x86_64.tar.gz',
  'nsh-windows-x86_64.zip',
];

export function parseNshVersion(installScriptText) {
  const match = installScriptText.match(/const\s+VERSION\s*=\s*['"](v?[^'"]+)['"]/);
  if (!match) throw new Error('Could not parse VERSION from scripts/testing/install-nsh.mjs');
  return match[1].startsWith('v') ? match[1] : `v${match[1]}`;
}

export function parseOarVersion(packageJsonText) {
  const parsed = JSON.parse(packageJsonText);
  const raw =
    parsed?.dependencies?.['@botiverse/oar'] ?? parsed?.devDependencies?.['@botiverse/oar'];
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    throw new Error('Could not find @botiverse/oar version in package.json');
  }
  return raw.trim().replace(/^[\^~]/, '');
}

function normalizeSemver(version) {
  const cleaned = String(version ?? '')
    .trim()
    .replace(/^v/i, '')
    .split('-')[0];
  const parts = cleaned.split('.').map((part) => Number.parseInt(part, 10));
  if (parts.length < 3 || parts.some((n) => !Number.isFinite(n))) {
    throw new Error(`Invalid semver version: ${version}`);
  }
  return parts.slice(0, 3);
}

export function compareSemver(a, b) {
  const pa = normalizeSemver(a);
  const pb = normalizeSemver(b);
  for (let i = 0; i < 3; i += 1) {
    if (pa[i] !== pb[i]) return pa[i] > pb[i] ? 1 : -1;
  }
  return 0;
}

export function extractNshAssetDigests(release) {
  const assets = Array.isArray(release?.assets) ? release.assets : [];
  const sha256 = {};
  for (const name of NSH_ASSETS) {
    const asset = assets.find((item) => item?.name === name);
    const digest = typeof asset?.digest === 'string' ? asset.digest.replace(/^sha256:/i, '') : '';
    if (!/^[a-f0-9]{64}$/i.test(digest)) {
      throw new Error(`Missing or invalid sha256 digest for release asset ${name}`);
    }
    sha256[name] = digest.toLowerCase();
  }
  return sha256;
}

export function buildNotificationIssue({ dep, current, latest, url, summary, sha256 }) {
  const title = `[upstream-update] ${dep} ${current} -> ${latest}`;
  const lines = [
    `## Upstream Release Detected: \`${dep}\``,
    '',
    `- **Current pinned version**: \`${current}\``,
    `- **Latest upstream release**: \`${latest}\``,
    `- **Release URL**: ${url}`,
    '',
  ];
  if (sha256 && Object.keys(sha256).length > 0) {
    lines.push('### Verified SHA-256 Digests (`scripts/testing/install-nsh.mjs`)', '');
    lines.push('| Artifact | SHA-256 |', '|---|---|');
    for (const [asset, digest] of Object.entries(sha256)) {
      lines.push(`| \`${asset}\` | \`${digest}\` |`);
    }
    lines.push('');
  }
  if (summary) {
    lines.push('### Release Notes Excerpt', '', summary.trim().slice(0, 1200), '');
  }
  lines.push('---', '_Created automatically by `.github/workflows/upstream-release-watch.yml`._');
  return { title, body: lines.join('\n') };
}

function defaultGhRunner(args) {
  return execFileSync('gh', args, { encoding: 'utf8' });
}

function isMissingLabelError(error) {
  const detail = [error?.stderr, error?.message]
    .map((part) => (part == null ? '' : String(part)))
    .join('\n');
  return /could not add label/i.test(detail);
}

function createNotificationIssue(ghRunner, notification, issueLabel) {
  const baseArgs = ['issue', 'create', '--title', notification.title, '--body', notification.body];
  if (!issueLabel) {
    ghRunner(baseArgs);
    return;
  }
  try {
    ghRunner([...baseArgs, '--label', issueLabel]);
  } catch (error) {
    if (!isMissingLabelError(error)) throw error;
    ghRunner(baseArgs);
  }
}

export async function checkUpstreamReleases({
  root = DEFAULT_ROOT,
  fetchImpl = fetch,
  env = process.env,
  apply = false,
  overrideNshVersion,
  overrideOarVersion,
  issueLabel = DEFAULT_ISSUE_LABEL,
  ghRunner = defaultGhRunner,
} = {}) {
  const currentNsh =
    overrideNshVersion ??
    parseNshVersion(readFileSync(resolve(root, 'scripts/testing/install-nsh.mjs'), 'utf8'));
  const currentOar =
    overrideOarVersion ??
    parseOarVersion(readFileSync(resolve(root, 'packages/oar-runtime/package.json'), 'utf8'));

  const ghHeaders = {
    accept: 'application/vnd.github+json',
    'user-agent': 'cairn-upstream-release-watcher',
  };
  const token = env.GITHUB_TOKEN || env.GH_TOKEN || '';
  if (token) ghHeaders.authorization = `Bearer ${token}`;

  const [nshRes, oarRes] = await Promise.all([
    fetchImpl(NSH_RELEASE_URL, { headers: ghHeaders }),
    fetchImpl(OAR_REGISTRY_URL, { headers: { 'user-agent': 'cairn-upstream-release-watcher' } }),
  ]);
  if (!nshRes.ok) {
    throw new Error(`GitHub releases API for longbridge/nsh returned HTTP ${nshRes.status}`);
  }
  if (!oarRes.ok) {
    throw new Error(`npm registry for @botiverse/oar returned HTTP ${oarRes.status}`);
  }

  const nshRelease = await nshRes.json();
  const oarPkg = await oarRes.json();
  const latestNshRaw = typeof nshRelease?.tag_name === 'string' ? nshRelease.tag_name.trim() : '';
  const latestOar = typeof oarPkg?.version === 'string' ? oarPkg.version.trim() : '';
  if (!latestNshRaw) throw new Error('Missing tag_name in longbridge/nsh release response');
  if (!latestOar) throw new Error('Missing version in @botiverse/oar npm response');

  const latestNsh = latestNshRaw.startsWith('v') ? latestNshRaw : `v${latestNshRaw}`;
  const nshSha256 = extractNshAssetDigests(nshRelease);
  const nshUrl =
    typeof nshRelease?.html_url === 'string' && nshRelease.html_url
      ? nshRelease.html_url
      : `https://github.com/longbridge/nsh/releases/tag/${latestNsh}`;
  const oarUrl = `https://www.npmjs.com/package/@botiverse/oar/v/${latestOar}`;

  const checks = [
    {
      dep: 'longbridge/nsh',
      current: currentNsh,
      latest: latestNsh,
      url: nshUrl,
      summary: typeof nshRelease?.body === 'string' ? nshRelease.body : '',
      sha256: nshSha256,
    },
    {
      dep: '@botiverse/oar',
      current: currentOar,
      latest: latestOar,
      url: oarUrl,
      summary: typeof oarPkg?.description === 'string' ? oarPkg.description : '',
      sha256: undefined,
    },
  ];

  const results = [];
  for (const item of checks) {
    const updateAvailable = compareSemver(item.latest, item.current) > 0;
    const notification = updateAvailable ? buildNotificationIssue(item) : null;
    let action = updateAvailable ? 'would_create_issue' : 'up_to_date';
    let existingIssueNumber = null;

    if (updateAvailable && apply) {
      const searchQuery = `"[upstream-update] ${item.dep}" "${item.latest}" in:title`;
      const rawExisting = ghRunner([
        'issue',
        'list',
        '--state',
        'open',
        '--limit',
        '10',
        '--search',
        searchQuery,
        '--json',
        'number,title',
      ]);
      const existing = JSON.parse(rawExisting || '[]');
      const matched = Array.isArray(existing)
        ? existing.find((issue) => String(issue?.title ?? '').includes(item.latest))
        : undefined;
      if (matched) {
        action = 'skipped_duplicate_open_issue';
        existingIssueNumber = matched.number;
      } else {
        createNotificationIssue(ghRunner, notification, issueLabel);
        action = 'created_issue';
      }
    }

    results.push({
      dep: item.dep,
      current: item.current,
      latest: item.latest,
      url: item.url,
      updateAvailable,
      action,
      ...(existingIssueNumber !== null ? { existingIssueNumber } : {}),
      ...(item.sha256 ? { sha256: item.sha256 } : {}),
      ...(notification ? { issueTitle: notification.title, issueBody: notification.body } : {}),
    });
  }

  return {
    mode: apply ? 'apply' : 'dry-run',
    checkedAt: new Date().toISOString(),
    results,
  };
}

async function main() {
  const { values } = parseArgs({
    options: {
      apply: { type: 'boolean', default: false },
      'dry-run': { type: 'boolean', default: false },
      'override-nsh-version': { type: 'string' },
      'override-oar-version': { type: 'string' },
    },
  });
  const apply = Boolean(values.apply) && !values['dry-run'];
  const report = await checkUpstreamReleases({
    apply,
    overrideNshVersion: values['override-nsh-version'],
    overrideOarVersion: values['override-oar-version'],
  });
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
}

if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
) {
  await main();
}
