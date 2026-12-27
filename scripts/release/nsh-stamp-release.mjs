#!/usr/bin/env node

import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const SEMVER_RE = /^\d+\.\d+\.\d+$/;
const CHANNEL_RE = /^[a-z0-9][a-z0-9-]*$/;
const REPO_RE = /^[\w.-]+\/[\w.-]+$/;

export const DEFAULT_MIRROR_BASE_URL = 'https://dl.cairne.org';

export function nshUpdaterManifestUrl({ repo, channel }) {
  if (!REPO_RE.test(String(repo ?? ''))) throw new Error(`invalid repo: ${repo}`);
  if (!CHANNEL_RE.test(String(channel ?? ''))) throw new Error(`invalid channel: ${channel}`);
  return `https://github.com/${repo}/releases/download/nsh-${channel}/latest.json`;
}

export function nshUpdaterMirrorManifestUrl({ mirrorBaseUrl = DEFAULT_MIRROR_BASE_URL, channel }) {
  if (!CHANNEL_RE.test(String(channel ?? ''))) throw new Error(`invalid channel: ${channel}`);
  let parsed;
  try {
    parsed = new URL(String(mirrorBaseUrl ?? '').trim());
  } catch {
    throw new Error(`invalid mirror base URL: ${mirrorBaseUrl}`);
  }
  if (parsed.protocol !== 'https:') {
    throw new Error(`mirror base URL must use https: ${mirrorBaseUrl}`);
  }
  const basePath = parsed.pathname.replace(/\/+$/, '');
  return `${parsed.origin}${basePath}/nsh-${channel}/latest.json`;
}

export function stampNshRelease(
  config,
  { version, build, repo, channel, mirrorBaseUrl = DEFAULT_MIRROR_BASE_URL },
) {
  if (!SEMVER_RE.test(String(version ?? ''))) throw new Error(`invalid version: ${version}`);
  const buildNumber = Number(build);
  if (!Number.isInteger(buildNumber) || buildNumber < 1) {
    throw new Error(`invalid build: ${build}`);
  }
  const mirrorUrl = nshUpdaterMirrorManifestUrl({ mirrorBaseUrl, channel });
  return {
    ...config,
    version: String(version),
    build: buildNumber,
    updater: {
      ...(config.updater ?? {}),
      url: nshUpdaterManifestUrl({ repo, channel }),
      channels: {
        ...(config.updater?.channels ?? {}),
        mirror: mirrorUrl,
        stable: nshUpdaterManifestUrl({ repo, channel: 'stable' }),
        'stable-mirror': nshUpdaterMirrorManifestUrl({ mirrorBaseUrl, channel: 'stable' }),
        canary: nshUpdaterManifestUrl({ repo, channel: 'canary' }),
        'canary-mirror': nshUpdaterMirrorManifestUrl({ mirrorBaseUrl, channel: 'canary' }),
      },
    },
  };
}

function main() {
  const { values } = parseArgs({
    options: {
      config: { type: 'string', default: 'apps/nsh/nsh.json' },
      version: { type: 'string' },
      build: { type: 'string' },
      repo: { type: 'string' },
      channel: { type: 'string' },
      'mirror-base-url': { type: 'string', default: DEFAULT_MIRROR_BASE_URL },
    },
  });
  for (const name of ['version', 'build', 'repo', 'channel']) {
    if (!values[name]) throw new Error(`missing --${name}`);
  }
  const next = stampNshRelease(JSON.parse(readFileSync(values.config, 'utf8')), {
    version: values.version,
    build: values.build,
    repo: values.repo,
    channel: values.channel,
    mirrorBaseUrl: values['mirror-base-url'],
  });
  writeFileSync(values.config, `${JSON.stringify(next, null, 2)}\n`);
  console.log(
    JSON.stringify({
      ok: true,
      version: next.version,
      build: next.build,
      url: next.updater.url,
      mirrorUrl: next.updater.channels.mirror,
    }),
  );
}

if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
) {
  main();
}
