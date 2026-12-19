import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REQUIRED_FILES = [
  'dist/index.mjs',
  'dist/rehearse-migrations.mjs',
  'dist/photon_rs_bg.wasm',
  'web/index.html',
  'drizzle/meta/_journal.json',
  'DEPLOYED_SHA',
];

function usage() {
  console.error(
    'usage: fetch-server-artifact.mjs --repo <owner/repo> --sha <40hex> --dest <dir> [--base-url <url>] [--platform <os-arch>] [--node-major <major>] [--timeout-ms <ms>]',
  );
  process.exit(2);
}

function parseArgs(argv) {
  const opts = {
    repo: undefined,
    sha: undefined,
    dest: undefined,
    baseUrl: undefined,
    platform: `${process.platform}-${process.arch}`,
    nodeMajor: process.versions.node.split('.')[0],
    timeoutMs: 120_000,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (!flag.startsWith('--') || value === undefined) usage();
    i += 1;
    if (flag === '--repo') opts.repo = value;
    else if (flag === '--sha') opts.sha = value;
    else if (flag === '--dest') opts.dest = value;
    else if (flag === '--base-url') opts.baseUrl = value;
    else if (flag === '--platform') opts.platform = value;
    else if (flag === '--node-major') opts.nodeMajor = value;
    else if (flag === '--timeout-ms') opts.timeoutMs = Number(value);
    else usage();
  }
  if (
    !/^[\w.-]+\/[\w.-]+$/.test(opts.repo ?? '') ||
    !/^[0-9a-f]{40}$/.test(opts.sha ?? '') ||
    !opts.dest ||
    !Number.isFinite(opts.timeoutMs) ||
    opts.timeoutMs <= 0
  ) {
    usage();
  }
  return opts;
}

async function readAsset(baseUrl, fileName, timeoutMs) {
  const normalizedBase = baseUrl.replace(/\/+$/, '');
  const target = `${normalizedBase}/${fileName}`;
  if (target.startsWith('file://')) {
    const filePath = fileURLToPath(target);
    if (!existsSync(filePath)) throw new Error(`missing prebuilt asset ${fileName}`);
    return readFileSync(filePath);
  }
  const response = await fetch(target, { signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok) {
    throw new Error(`prebuilt asset ${fileName} returned HTTP ${response.status}`);
  }
  return Buffer.from(await response.arrayBuffer());
}

function assertSafeArchiveEntries(archivePath) {
  const listing = execFileSync('tar', ['-tzf', archivePath], { encoding: 'utf8' });
  for (const raw of listing.split('\n')) {
    const entry = raw.trim();
    if (entry === '') continue;
    if (entry.startsWith('/') || entry.includes('\\')) {
      throw new Error(`unsafe archive entry: ${entry}`);
    }
    const normalized = entry.replace(/^\.\//, '');
    if (normalized === '..' || normalized.startsWith('../') || normalized.includes('/../')) {
      throw new Error(`archive traversal entry: ${entry}`);
    }
  }
}

export async function fetchServerArtifact(opts) {
  const baseUrl =
    opts.baseUrl && opts.baseUrl.trim() !== ''
      ? opts.baseUrl.trim()
      : `https://github.com/${opts.repo}/releases/download/server-artifacts`;
  const assetName = `cairn-server-${opts.sha.slice(0, 12)}-${opts.platform}-node${opts.nodeMajor}.tar.gz`;
  const dest = resolve(opts.dest);
  if (existsSync(dest)) throw new Error(`release already exists: ${dest}`);
  const temp = `${dest}.fetch-${process.pid}`;
  rmSync(temp, { recursive: true, force: true });
  mkdirSync(temp, { recursive: true });
  try {
    const shaBuf = await readAsset(
      baseUrl,
      `${assetName}.sha256`,
      Math.min(opts.timeoutMs, 15_000),
    );
    const digestToken = shaBuf.toString('utf8').trim().split(/\s+/)[0] ?? '';
    if (!/^[0-9a-f]{64}$/i.test(digestToken)) {
      throw new Error(`invalid sha256 file for ${assetName}`);
    }
    const expectedDigest = digestToken.toLowerCase();
    const archiveBuf = await readAsset(baseUrl, assetName, opts.timeoutMs);
    const actualDigest = createHash('sha256').update(archiveBuf).digest('hex');
    if (actualDigest !== expectedDigest) {
      throw new Error(`sha256 mismatch for ${assetName}`);
    }
    const archivePath = join(temp, assetName);
    writeFileSync(archivePath, archiveBuf);
    assertSafeArchiveEntries(archivePath);
    const staged = join(temp, 'release');
    mkdirSync(staged, { recursive: true });
    execFileSync('tar', ['-xzf', archivePath, '-C', staged]);
    for (const rel of REQUIRED_FILES) {
      if (!existsSync(join(staged, rel))) {
        throw new Error(`prebuilt release misses ${rel}`);
      }
    }
    const deployedSha = readFileSync(join(staged, 'DEPLOYED_SHA'), 'utf8').trim();
    if (deployedSha !== opts.sha) {
      throw new Error(`prebuilt DEPLOYED_SHA mismatch: expected ${opts.sha}, got ${deployedSha}`);
    }
    renameSync(staged, dest);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.filename === realpathSync(process.argv[1])) {
  try {
    await fetchServerArtifact(parseArgs(process.argv.slice(2)));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
