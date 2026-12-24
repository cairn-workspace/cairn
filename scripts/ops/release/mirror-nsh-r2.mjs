#!/usr/bin/env node

import { execFile } from 'node:child_process';
import { existsSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const TAG_RE = /^[a-z0-9][a-z0-9._-]*$/i;
const BUCKET_RE = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
const RELEASE_ASSET_RE = /\.(dmg|tar\.gz|exe|zip|patch)$|^SHA256SUMS-.*\.txt$/;

export function normalizeMirrorBaseUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl ?? '').trim());
  } catch {
    throw new Error(`invalid mirror base URL: ${rawUrl}`);
  }
  if (parsed.protocol !== 'https:') {
    throw new Error(`mirror base URL must use https: ${rawUrl}`);
  }
  const normalizedPath = parsed.pathname.replace(/\/+$/, '');
  return `${parsed.origin}${normalizedPath}`;
}

function contentTypeFor(filename) {
  if (filename.endsWith('.json')) return 'application/json; charset=utf-8';
  if (filename.endsWith('.sig') || filename.endsWith('.txt')) return 'text/plain; charset=utf-8';
  if (filename.endsWith('.tar.gz')) return 'application/gzip';
  if (filename.endsWith('.zip')) return 'application/zip';
  return 'application/octet-stream';
}

function collectFiles(dir, filter) {
  if (!dir || !existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => filter(name))
    .sort()
    .map((name) => ({ name, localPath: join(dir, name) }))
    .filter((entry) => statSync(entry.localPath).isFile());
}

export function buildR2UploadPlan({ bucket, tag, releaseDir, manifestDir }) {
  if (!BUCKET_RE.test(String(bucket ?? ''))) {
    throw new Error(`invalid R2 bucket: ${bucket}`);
  }
  if (!TAG_RE.test(String(tag ?? ''))) {
    throw new Error(`invalid release tag: ${tag}`);
  }
  const latestPath = join(manifestDir, 'latest.json');
  const sigPath = join(manifestDir, 'latest.json.sig');
  if (!existsSync(latestPath) || statSync(latestPath).size === 0) {
    throw new Error(`missing or empty manifest: ${latestPath}`);
  }
  if (!existsSync(sigPath) || statSync(sigPath).size === 0) {
    throw new Error(`missing or empty Ed25519 signature file latest.json.sig: ${sigPath}`);
  }

  const releaseAssets = collectFiles(releaseDir, (name) => RELEASE_ASSET_RE.test(name));
  const patchAssets = collectFiles(manifestDir, (name) => name.endsWith('.patch'));

  const immutable = [...releaseAssets, ...patchAssets].map((entry) => ({
    bucket,
    key: `${tag}/${entry.name}`,
    localPath: entry.localPath,
    contentType: contentTypeFor(entry.name),
    cacheControl: 'public, max-age=31536000, immutable',
  }));

  const manifests = [
    {
      bucket,
      key: `${tag}/latest.json.sig`,
      localPath: sigPath,
      contentType: contentTypeFor('latest.json.sig'),
      cacheControl: 'public, no-cache, max-age=60',
    },
    {
      bucket,
      key: `${tag}/latest.json`,
      localPath: latestPath,
      contentType: contentTypeFor('latest.json'),
      cacheControl: 'public, no-cache, max-age=60',
    },
  ];

  return [...immutable, ...manifests];
}

async function defaultUploadObject(item, { endpoint }) {
  await execFileAsync('aws', [
    's3',
    'cp',
    item.localPath,
    `s3://${item.bucket}/${item.key}`,
    '--endpoint-url',
    endpoint,
    '--content-type',
    item.contentType,
    '--cache-control',
    item.cacheControl,
    '--no-progress',
  ]);
}

export async function mirrorNshReleaseToR2(
  { bucket, endpoint, tag, releaseDir, manifestDir },
  uploadObject = defaultUploadObject,
) {
  const normalizedEndpoint = normalizeMirrorBaseUrl(endpoint);
  const plan = buildR2UploadPlan({ bucket, tag, releaseDir, manifestDir });
  for (const item of plan) {
    await uploadObject(item, { endpoint: normalizedEndpoint });
  }
  return { uploadedCount: plan.length, keys: plan.map((item) => item.key) };
}

async function main() {
  const { values } = parseArgs({
    options: {
      bucket: { type: 'string' },
      endpoint: { type: 'string' },
      tag: { type: 'string' },
      'release-dir': { type: 'string', default: 'dist/nsh-release' },
      'manifest-dir': { type: 'string', default: 'dist/nsh-manifest-r2' },
    },
  });
  for (const name of ['bucket', 'endpoint', 'tag']) {
    if (!values[name]) throw new Error(`missing --${name}`);
  }
  const result = await mirrorNshReleaseToR2({
    bucket: values.bucket,
    endpoint: values.endpoint,
    tag: values.tag,
    releaseDir: values['release-dir'],
    manifestDir: values['manifest-dir'],
  });
  console.log(JSON.stringify({ ok: true, ...result }));
}

if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
) {
  await main();
}
