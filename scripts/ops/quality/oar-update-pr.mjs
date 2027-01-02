#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { auditOarCoverage, extractOarUniverse } from './oar-drift-audit.mjs';

const DEFAULT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const DEFAULT_MANIFEST_REL = 'scripts/ops/quality/oar-coverage-manifest.json';
const OAR_PACKAGE = '@botiverse/oar';
const BRANCH_PREFIX = 'chore/oar-update-';
const MIN_VERSION_AGE_MS = 24 * 60 * 60 * 1000;
const TRACKING_ISSUE = 6822;

export function isVersionMature(publishedAtMs, nowMs = Date.now(), minAgeMs = MIN_VERSION_AGE_MS) {
  if (typeof publishedAtMs !== 'number' || !Number.isFinite(publishedAtMs)) return false;
  return nowMs - publishedAtMs >= minAgeMs;
}

export async function fetchNpmPackageRelease(pkgName = OAR_PACKAGE, fetchImpl = globalThis.fetch) {
  const res = await fetchImpl(`https://registry.npmjs.org/${encodeURIComponent(pkgName)}`, {
    headers: { accept: 'application/json' },
  });
  if (!res.ok) throw new Error(`npm registry returned HTTP ${res.status} for ${pkgName}`);
  const data = await res.json();
  const version = typeof data?.['dist-tags']?.latest === 'string' ? data['dist-tags'].latest : null;
  if (!version) throw new Error(`missing dist-tags.latest for ${pkgName}`);
  const timeRaw = data?.time?.[version];
  const publishedAtMs = typeof timeRaw === 'string' ? Date.parse(timeRaw) : Number.NaN;
  return { version, publishedAtMs };
}

export function planOarUpdatePrAction({ targetVersion, openPrs = [] }) {
  const branch = `${BRANCH_PREFIX}${targetVersion}`;
  const existing = openPrs.find((pr) => pr.headRefName === branch) ?? null;
  const supersededPrNumbers = openPrs
    .filter(
      (pr) =>
        typeof pr.headRefName === 'string' &&
        pr.headRefName.startsWith(BRANCH_PREFIX) &&
        pr.headRefName !== branch,
    )
    .map((pr) => pr.number);
  if (existing) {
    return { branch, action: 'update', existingPrNumber: existing.number, supersededPrNumbers };
  }
  return { branch, action: 'create', existingPrNumber: null, supersededPrNumbers };
}

function cleanDocComment(raw) {
  if (!raw) return '';
  return raw
    .replace(/^\/\*\*/, '')
    .replace(/\*\/$/, '')
    .split('\n')
    .map((line) => line.replace(/^\s*\*?\s?/, '').trim())
    .filter(Boolean)
    .join(' ')
    .trim();
}

function findPrecedingJsDoc(source, index) {
  const before = source.slice(0, index);
  const match = /\/\*\*[\s\S]*?\*\/\s*$/.exec(before);
  return match ? cleanDocComment(match[0]) : '';
}

function collectDtsFiles(dir) {
  const out = [];
  if (!existsSync(dir)) return out;
  const walk = (cur) => {
    for (const entry of readdirSync(cur, { withFileTypes: true })) {
      const full = join(cur, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && entry.name.endsWith('.d.ts')) out.push(full);
    }
  };
  walk(dir);
  return out;
}

export function extractDtsSymbolMetadata(oarDir) {
  const map = new Map();
  for (const file of collectDtsFiles(join(oarDir, 'dist'))) {
    const src = readFileSync(file, 'utf8');
    const exportRe =
      /export\s+(?:declare\s+)?(?:async\s+)?(?:function|const|class|type|interface)\s+([A-Za-z0-9_$]+)[^\n;]*/g;
    for (let m = exportRe.exec(src); m !== null; m = exportRe.exec(src)) {
      const name = m[1];
      const typeText = m[0].replace(/\s+/g, ' ').trim();
      const docComment = findPrecedingJsDoc(src, m.index);
      for (const prefix of ['root-export', 'runtime', 'observe-fn']) {
        const key = `${prefix}:${name}`;
        if (!map.has(key)) map.set(key, { key, name, typeText, docComment });
      }
    }
    const ifaceRe = /export\s+interface\s+([A-Za-z0-9_$]+)[^{]*\{([\s\S]*?)\n\}/g;
    for (let m = ifaceRe.exec(src); m !== null; m = ifaceRe.exec(src)) {
      const ifaceName = m[1];
      const body = m[2];
      const bodyStart = m.index + m[0].indexOf('{') + 1;
      const memberRe = /^\s*(?:readonly\s+)?([A-Za-z0-9_$]+)(\??\s*(?:\([^)]*\))?\s*:\s*[^;\n]+)/gm;
      for (let fm = memberRe.exec(body); fm !== null; fm = memberRe.exec(body)) {
        const memberName = fm[1];
        const typeText = `${memberName}${fm[2].replace(/\s+/g, ' ').trim()}`;
        const docComment = findPrecedingJsDoc(src, bodyStart + fm.index);
        for (const key of [
          `reported:${ifaceName}.${memberName}`,
          `session-method:${memberName}`,
          `session-option:${memberName}`,
          `runtime-member:${memberName}`,
        ]) {
          if (!map.has(key)) map.set(key, { key, name: memberName, typeText, docComment });
        }
      }
    }
  }
  return map;
}

function collectWorkspacePackageJsons(rootDir) {
  const files = [];
  const rootPkg = join(rootDir, 'package.json');
  if (existsSync(rootPkg)) files.push(rootPkg);
  for (const parent of ['packages', 'apps']) {
    const parentDir = join(rootDir, parent);
    if (!existsSync(parentDir)) continue;
    for (const entry of readdirSync(parentDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const pkgPath = join(parentDir, entry.name, 'package.json');
      if (existsSync(pkgPath)) files.push(pkgPath);
    }
  }
  return files;
}

export function bumpOarVersionFiles(rootDir, fromVersion, toVersion) {
  const updatedPackages = [];
  for (const pkgPath of collectWorkspacePackageJsons(rootDir)) {
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
    let changed = false;
    for (const field of [
      'dependencies',
      'devDependencies',
      'peerDependencies',
      'optionalDependencies',
    ]) {
      if (pkg[field]?.[OAR_PACKAGE] && pkg[field][OAR_PACKAGE] !== toVersion) {
        pkg[field][OAR_PACKAGE] = toVersion;
        changed = true;
      }
    }
    if (changed) {
      writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`);
      updatedPackages.push(pkgPath);
    }
  }
  let updatedWorkspaceYaml = false;
  const wsPath = join(rootDir, 'pnpm-workspace.yaml');
  if (existsSync(wsPath)) {
    const wsRaw = readFileSync(wsPath, 'utf8');
    const wsNext = wsRaw
      .replaceAll(`${OAR_PACKAGE}@${fromVersion}`, `${OAR_PACKAGE}@${toVersion}`)
      .replaceAll(`@botiverse__oar@${fromVersion}.patch`, `@botiverse__oar@${toVersion}.patch`);
    if (wsNext !== wsRaw) {
      writeFileSync(wsPath, wsNext);
      updatedWorkspaceYaml = true;
    }
  }
  let renamedPatch = false;
  const oldPatch = join(rootDir, 'patches', `@botiverse__oar@${fromVersion}.patch`);
  const newPatch = join(rootDir, 'patches', `@botiverse__oar@${toVersion}.patch`);
  if (existsSync(oldPatch) && oldPatch !== newPatch) {
    renameSync(oldPatch, newPatch);
    renamedPatch = true;
  }
  return { updatedPackages, updatedWorkspaceYaml, renamedPatch };
}

export function buildOarUpdatePrBody({
  fromVersion,
  toVersion,
  patchApplied,
  checksPassed,
  failureOutput = '',
  unclassifiedItems = [],
  trackingIssue = TRACKING_ISSUE,
}) {
  const lines = [
    `Refs #${trackingIssue}`,
    'Refs #6810',
    '',
    `## OAR Upgrade: \`${OAR_PACKAGE}\` \`${fromVersion}\` -> \`${toVersion}\``,
    '',
    `- Patch apply & install (\`--ignore-scripts\`): ${patchApplied ? 'PASS' : 'FAIL'}`,
    `- OAR drift audit: ${checksPassed && unclassifiedItems.length === 0 ? 'PASS' : `FAIL (${unclassifiedItems.length} unclassified)`}`,
    '',
  ];
  if (unclassifiedItems.length > 0) {
    lines.push(`## New Unclassified OAR Items (${unclassifiedItems.length})`, '');
    lines.push(
      'Classify each item in `scripts/ops/quality/oar-coverage-manifest.json` as `used` (with read site) or `exempt` (with reason). While any item remains unclassified, `oar-drift-audit.mjs --strict` fails and blocks merge.',
      '',
    );
    for (const item of unclassifiedItems) {
      const typePart = item.typeText ? ` — \`${item.typeText}\`` : '';
      const docPart = item.docComment ? ` — ${item.docComment}` : '';
      lines.push(`- [ ] \`${item.key}\`${typePart}${docPart}`);
    }
    lines.push('');
  }
  if ((!patchApplied || !checksPassed) && failureOutput.trim().length > 0) {
    lines.push(
      '<details>',
      '<summary>Failing output</summary>',
      '',
      '```text',
      failureOutput.trim().slice(0, 6000),
      '```',
      '</details>',
      '',
    );
  }
  return lines.join('\n');
}

function defaultRunInstall(rootDir) {
  try {
    const out = execFileSync('pnpm', ['install', '--no-frozen-lockfile', '--ignore-scripts'], {
      cwd: rootDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { ok: true, output: out };
  } catch (err) {
    return {
      ok: false,
      output:
        `${String(err.stdout ?? '')}\n${String(err.stderr ?? '')}\n${err.message ?? ''}`.trim(),
    };
  }
}

export async function runOarUpdateWorkflow({
  rootDir = DEFAULT_ROOT,
  manifestPath = join(rootDir, DEFAULT_MANIFEST_REL),
  fromVersion,
  toVersion,
  publishedAtMs,
  nowMs = Date.now(),
  dryRun = false,
  skipBump = false,
  runInstall = () => defaultRunInstall(rootDir),
  runAudit = () => {
    const report = auditOarCoverage({ rootDir, manifestPath });
    return {
      ok: report.ok,
      unclassified: report.unclassified,
      output: JSON.stringify(report.totals),
    };
  },
  extractMetadata = (oarDir) => extractDtsSymbolMetadata(oarDir),
  oarDir = null,
}) {
  if (fromVersion === toVersion) return { status: 'up-to-date', fromVersion, toVersion };
  if (!isVersionMature(publishedAtMs, nowMs))
    return { status: 'waiting-cooldown', fromVersion, toVersion, publishedAtMs };
  if (!skipBump && !dryRun) bumpOarVersionFiles(rootDir, fromVersion, toVersion);
  const installResult = runInstall();
  const patchApplied = installResult.ok;
  let auditResult = { ok: false, unclassified: [], output: '' };
  let meta = new Map();
  try {
    auditResult = runAudit();
    meta = extractMetadata(oarDir ?? extractOarUniverse(rootDir).oarDir);
  } catch (err) {
    auditResult = {
      ok: false,
      unclassified: [],
      output: err instanceof Error ? err.message : String(err),
    };
  }
  const unclassifiedItems = (auditResult.unclassified ?? []).map((item) => {
    const found = meta.get(item.key);
    return { key: item.key, typeText: found?.typeText ?? '', docComment: found?.docComment ?? '' };
  });
  const checksPassed = patchApplied && auditResult.ok && unclassifiedItems.length === 0;
  const failureOutput = [
    !patchApplied ? installResult.output : '',
    !auditResult.ok ? auditResult.output : '',
  ]
    .filter(Boolean)
    .join('\n\n');
  const draft = !checksPassed;
  const labels = draft ? ['ready-for-agent'] : [];
  const title = `chore(oar): upgrade ${OAR_PACKAGE} ${fromVersion} -> ${toVersion}`;
  const body = buildOarUpdatePrBody({
    fromVersion,
    toVersion,
    patchApplied,
    checksPassed,
    failureOutput,
    unclassifiedItems,
  });
  return {
    status: 'ready-to-open',
    branch: `${BRANCH_PREFIX}${toVersion}`,
    title,
    body,
    draft,
    labels,
    patchApplied,
    auditOk: auditResult.ok,
    unclassifiedItems,
  };
}

const FALLBACK_ISSUE_PREFIX = '[OAR Upgrade]';

export function isPrCreateForbiddenError(err) {
  if (!err) return false;
  const text =
    typeof err === 'string'
      ? err
      : [err.stderr, err.stdout, err.message]
          .filter((part) => typeof part === 'string' && part.length > 0)
          .join('\n');
  return (
    /GitHub Actions is not permitted to create or approve pull requests/i.test(text) ||
    /not permitted to create.*pull requests/i.test(text)
  );
}

function defaultRunGh(args) {
  return execFileSync('gh', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function defaultRunGit(args) {
  return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function upsertFallbackUpgradeIssue(repo, plan, result, runGh) {
  const title = `${FALLBACK_ISSUE_PREFIX} ${result.title}`;
  const compareUrl = `https://github.com/${repo}/compare/main...${plan.branch}?expand=1`;
  const body = [
    `Branch \`${plan.branch}\` was pushed to \`${repo}\`, but GitHub Actions is not permitted to create pull requests in this repository.`,
    '',
    `- Open PR: ${compareUrl}`,
    '',
    result.body,
  ].join('\n');
  const existingIssues = JSON.parse(
    runGh([
      'issue',
      'list',
      '--repo',
      repo,
      '--state',
      'open',
      '--search',
      `${FALLBACK_ISSUE_PREFIX} in:title`,
      '--json',
      'number,title',
      '--limit',
      '20',
    ]),
  );
  const match = existingIssues.find(
    (issue) => typeof issue.title === 'string' && issue.title.startsWith(FALLBACK_ISSUE_PREFIX),
  );
  if (match) {
    runGh([
      'issue',
      'edit',
      String(match.number),
      '--repo',
      repo,
      '--title',
      title,
      '--body',
      body,
    ]);
    for (const label of result.labels) {
      runGh(['issue', 'edit', String(match.number), '--repo', repo, '--add-label', label]);
    }
    return match.number;
  }
  const createArgs = ['issue', 'create', '--repo', repo, '--title', title, '--body', body];
  for (const label of result.labels) createArgs.push('--label', label);
  const created = /(\d+)$/.exec(runGh(createArgs).trim());
  return created ? Number.parseInt(created[1], 10) : null;
}

function resolveRemoteBranchLease(branch, runGit) {
  const ref = `refs/heads/${branch}`;
  const raw = String(runGit(['ls-remote', '--heads', 'origin', ref]) || '').trim();
  if (!raw) return `--force-with-lease=${ref}:`;
  const remoteSha = raw.split(/\s+/)[0];
  if (!/^[0-9a-f]{40}$/i.test(remoteSha)) return '--force-with-lease';
  return `--force-with-lease=${ref}:${remoteSha}`;
}

export function syncPrToGitHub(repo, result, deps = {}) {
  const runGh = deps.runGh ?? defaultRunGh;
  const runGit = deps.runGit ?? defaultRunGit;
  const openPrs = JSON.parse(
    runGh([
      'pr',
      'list',
      '--repo',
      repo,
      '--state',
      'open',
      '--json',
      'number,headRefName,isDraft',
      '--limit',
      '100',
    ]),
  );
  const plan = planOarUpdatePrAction({
    targetVersion: result.branch.slice(BRANCH_PREFIX.length),
    openPrs,
  });
  runGit(['checkout', '-B', plan.branch]);
  runGit(['add', '-A']);
  if (runGit(['status', '--porcelain']).trim().length > 0) {
    runGit(['commit', '-m', result.title]);
  }
  const leaseArg = resolveRemoteBranchLease(plan.branch, runGit);
  runGit(['push', leaseArg, '-u', 'origin', plan.branch]);
  let prNumber = plan.existingPrNumber;
  let prCreateForbidden = false;
  let fallbackIssueNumber = null;
  if (plan.action === 'update' && prNumber !== null) {
    runGh([
      'pr',
      'edit',
      String(prNumber),
      '--repo',
      repo,
      '--title',
      result.title,
      '--body',
      result.body,
    ]);
    for (const label of result.labels) {
      runGh(['pr', 'edit', String(prNumber), '--repo', repo, '--add-label', label]);
    }
  } else {
    const args = [
      'pr',
      'create',
      '--repo',
      repo,
      '--head',
      plan.branch,
      '--base',
      'main',
      '--title',
      result.title,
      '--body',
      result.body,
    ];
    if (result.draft) args.push('--draft');
    for (const label of result.labels) args.push('--label', label);
    try {
      const match = /(\d+)$/.exec(runGh(args).trim());
      prNumber = match ? Number.parseInt(match[1], 10) : null;
    } catch (err) {
      if (!isPrCreateForbiddenError(err)) throw err;
      prCreateForbidden = true;
      fallbackIssueNumber = upsertFallbackUpgradeIssue(repo, plan, result, runGh);
    }
  }
  const replacementRef = prNumber
    ? `#${prNumber}`
    : fallbackIssueNumber
      ? `#${fallbackIssueNumber}`
      : plan.branch;
  for (const oldNum of plan.supersededPrNumbers) {
    runGh([
      'pr',
      'close',
      String(oldNum),
      '--repo',
      repo,
      '--comment',
      `Superseded by ${replacementRef} (${result.title}).`,
    ]);
  }
  return { prNumber, plan, prCreateForbidden, fallbackIssueNumber };
}

function parseCliArgs(argv) {
  const opts = {
    rootDir: DEFAULT_ROOT,
    repo: process.env.GITHUB_REPOSITORY ?? '',
    dryRun: false,
    toVersion: null,
    fromVersion: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--root' && argv[i + 1]) opts.rootDir = resolve(argv[++i]);
    else if (arg === '--repo' && argv[i + 1]) opts.repo = argv[++i];
    else if (arg === '--to-version' && argv[i + 1]) opts.toVersion = argv[++i];
    else if (arg === '--from-version' && argv[i + 1]) opts.fromVersion = argv[++i];
  }
  return opts;
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  const universe = extractOarUniverse(opts.rootDir);
  const fromVersion = opts.fromVersion ?? universe.installedVersion;
  let toVersion = opts.toVersion;
  let publishedAtMs = Date.now() - MIN_VERSION_AGE_MS - 1_000;
  if (!toVersion) {
    const release = await fetchNpmPackageRelease(OAR_PACKAGE);
    toVersion = release.version;
    publishedAtMs = release.publishedAtMs;
  }
  const result = await runOarUpdateWorkflow({
    rootDir: opts.rootDir,
    fromVersion,
    toVersion,
    publishedAtMs,
    dryRun: opts.dryRun,
    ...(opts.dryRun ? { runInstall: () => ({ ok: true, output: 'dry-run' }) } : {}),
  });
  if (opts.dryRun || result.status !== 'ready-to-open') {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }
  if (!opts.repo)
    throw new Error('--repo or GITHUB_REPOSITORY is required when not using --dry-run');
  const synced = syncPrToGitHub(opts.repo, result);
  process.stdout.write(`${JSON.stringify({ ...result, ...synced }, null, 2)}\n`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
}
