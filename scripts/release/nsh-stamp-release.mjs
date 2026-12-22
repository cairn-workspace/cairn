#!/usr/bin/env node

import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const SEMVER_RE = /^\d+\.\d+\.\d+$/;
const CHANNEL_RE = /^[a-z0-9][a-z0-9-]*$/;
const REPO_RE = /^[\w.-]+\/[\w.-]+$/;

export function nshUpdaterManifestUrl({ repo, channel }) {
  if (!REPO_RE.test(String(repo ?? ''))) throw new Error(`invalid repo: ${repo}`);
  if (!CHANNEL_RE.test(String(channel ?? ''))) throw new Error(`invalid channel: ${channel}`);
  return `https://github.com/${repo}/releases/download/nsh-${channel}/latest.json`;
}

export function stampNshRelease(config, { version, build, repo, channel }) {
  if (!SEMVER_RE.test(String(version ?? ''))) throw new Error(`invalid version: ${version}`);
  const buildNumber = Number(build);
  if (!Number.isInteger(buildNumber) || buildNumber < 1) {
    throw new Error(`invalid build: ${build}`);
  }
  return {
    ...config,
    version: String(version),
    build: buildNumber,
    updater: { ...(config.updater ?? {}), url: nshUpdaterManifestUrl({ repo, channel }) },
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
  });
  writeFileSync(values.config, `${JSON.stringify(next, null, 2)}\n`);
  console.log(
    JSON.stringify({ ok: true, version: next.version, build: next.build, url: next.updater.url }),
  );
}

if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
) {
  main();
}
