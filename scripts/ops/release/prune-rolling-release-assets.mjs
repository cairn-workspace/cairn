import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const ARCHIVE_VERSION_RE = /^Cairn-(\d+\.\d+\.\d+)-/;
const PROTECTED_NAMES = new Set(['latest.json', 'latest.json.sig']);

function parseVersion(version) {
  const parts = version.split('.').map((n) => Number.parseInt(n, 10));
  if (parts.length !== 3 || parts.some((n) => !Number.isFinite(n))) return null;
  return parts;
}

function compareVersionsDesc(a, b) {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  if (!pa || !pb) return b.localeCompare(a);
  for (let i = 0; i < 3; i += 1) {
    if (pa[i] !== pb[i]) return pb[i] - pa[i];
  }
  return 0;
}

export function extractAssetVersion(name) {
  const match = ARCHIVE_VERSION_RE.exec(name);
  return match ? match[1] : null;
}

export function collectPinnedVersionsFromManifest(manifest) {
  const pinned = new Set();
  if (!manifest || typeof manifest !== 'object') return pinned;
  if (typeof manifest.version === 'string' && parseVersion(manifest.version)) {
    pinned.add(manifest.version);
  }
  const platforms = manifest.platforms;
  if (platforms && typeof platforms === 'object') {
    for (const entry of Object.values(platforms)) {
      if (!entry || !Array.isArray(entry.deltas)) continue;
      for (const delta of entry.deltas) {
        if (delta && typeof delta.from === 'string' && parseVersion(delta.from)) {
          pinned.add(delta.from);
        }
      }
    }
  }
  return pinned;
}

export function selectAssetsToPrune(assets, options = {}) {
  const keep = Number.isInteger(options.keep) && options.keep >= 1 ? options.keep : 5;
  const pinned = new Set(options.pinnedVersions ?? []);
  const versions = new Set();
  for (const asset of assets) {
    if (!asset || typeof asset.name !== 'string' || PROTECTED_NAMES.has(asset.name)) continue;
    const version = extractAssetVersion(asset.name);
    if (version) versions.add(version);
  }
  const sorted = [...versions].sort(compareVersionsDesc);
  const keepSet = new Set(sorted.slice(0, keep));
  for (const version of pinned) keepSet.add(version);
  return assets.filter((asset) => {
    if (!asset || typeof asset.name !== 'string' || PROTECTED_NAMES.has(asset.name)) return false;
    const version = extractAssetVersion(asset.name);
    return version !== null && !keepSet.has(version);
  });
}

function parseArgs(argv) {
  const opts = { repo: '', tag: '', manifest: '', keep: 5, dryRun: false, pins: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--repo') opts.repo = argv[++i] ?? '';
    else if (arg === '--tag') opts.tag = argv[++i] ?? '';
    else if (arg === '--manifest') opts.manifest = argv[++i] ?? '';
    else if (arg === '--keep') opts.keep = Number.parseInt(argv[++i] ?? '5', 10);
    else if (arg === '--pin') opts.pins.push(argv[++i] ?? '');
    else if (arg === '--dry-run') opts.dryRun = true;
    else throw new Error(`unknown argument: ${arg}`);
  }
  if (!opts.repo || !opts.tag)
    throw new Error(
      'usage: --repo <owner/repo> --tag <tag> [--manifest <latest.json>] [--pin <ver>] [--keep <n>] [--dry-run]',
    );
  if (!Number.isInteger(opts.keep) || opts.keep < 1)
    throw new Error(`invalid --keep: ${opts.keep}`);
  return opts;
}

function fetchReleaseAssets(repo, tag) {
  const out = execFileSync(
    'gh',
    [
      'api',
      '--paginate',
      `repos/${repo}/releases/tags/${encodeURIComponent(tag)}`,
      '--jq',
      '.assets[] | {id, name}',
    ],
    { encoding: 'utf8' },
  );
  return out
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const pinned = new Set(opts.pins.filter(Boolean));
  if (opts.manifest) {
    const manifest = JSON.parse(readFileSync(opts.manifest, 'utf8'));
    for (const version of collectPinnedVersionsFromManifest(manifest)) pinned.add(version);
  }
  const assets = fetchReleaseAssets(opts.repo, opts.tag);
  const toPrune = selectAssetsToPrune(assets, { keep: opts.keep, pinnedVersions: pinned });
  console.log(
    `[prune-release] ${opts.tag}: ${assets.length} total, keep=${opts.keep}, pinned=[${[...pinned].sort(compareVersionsDesc).join(', ')}], prune=${toPrune.length}${opts.dryRun ? ' (dry-run)' : ''}`,
  );
  for (const asset of toPrune) {
    if (opts.dryRun) {
      console.log(`  would delete ${asset.name} (${asset.id})`);
      continue;
    }
    execFileSync('gh', ['api', '-X', 'DELETE', `repos/${opts.repo}/releases/assets/${asset.id}`], {
      stdio: 'inherit',
    });
    console.log(`  deleted ${asset.name} (${asset.id})`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
