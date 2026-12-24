#!/usr/bin/env node

import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const SEMVER_RE = /^\d+\.\d+\.\d+$/;
const CHANNEL_RE = /^[a-z0-9][a-z0-9-]*$/;
const REPO_RE = /^[\w.-]+\/[\w.-]+$/;
const SHA256_RE = /^[a-f0-9]{64}$/i;
const BUNDLE_ID_RE = /^[A-Za-z0-9.-]+$/;
const DEFAULT_BUNDLE_ID = 'dev.cairn.nsh';
const DEFAULT_MIN_OS_VERSION = '16.0';
const DEFAULT_TINT_COLOR = '#18181B';
const MAX_SOURCE_VERSIONS = 25;

export function nshAltStoreSourceUrl({ repo, channel }) {
  if (!REPO_RE.test(String(repo ?? ''))) throw new Error(`invalid repo: ${repo}`);
  if (!CHANNEL_RE.test(String(channel ?? ''))) throw new Error(`invalid channel: ${channel}`);
  return `https://github.com/${repo}/releases/download/nsh-${channel}/altstore-source.json`;
}

function validateHttpsUrl(raw, fieldName) {
  let parsed;
  try {
    parsed = new URL(String(raw ?? ''));
  } catch {
    throw new Error(`invalid ${fieldName}: ${raw}`);
  }
  if (parsed.protocol !== 'https:') {
    throw new Error(`${fieldName} must use https: ${raw}`);
  }
  return parsed.toString();
}

export function buildAltStoreSource(input, existing = null) {
  const version = String(input.version ?? '');
  if (!SEMVER_RE.test(version)) throw new Error(`invalid version: ${version}`);
  const buildNumber = Number(input.build);
  if (!Number.isInteger(buildNumber) || buildNumber < 1) {
    throw new Error(`invalid build: ${input.build}`);
  }
  const sourceURL = nshAltStoreSourceUrl({ repo: input.repo, channel: input.channel });
  const bundleIdentifier = String(input.bundleIdentifier ?? DEFAULT_BUNDLE_ID);
  if (!BUNDLE_ID_RE.test(bundleIdentifier)) {
    throw new Error(`invalid bundleIdentifier: ${bundleIdentifier}`);
  }
  const downloadURL = validateHttpsUrl(input.ipaUrl, 'ipaUrl');
  const size = Number(input.ipaSize);
  if (!Number.isInteger(size) || size < 1) {
    throw new Error(`invalid ipaSize: ${input.ipaSize}`);
  }
  const sha256 = String(input.ipaSha256 ?? '').toLowerCase();
  if (!SHA256_RE.test(sha256)) {
    throw new Error(`invalid ipaSha256: ${input.ipaSha256}`);
  }
  const date = String(input.date ?? new Date().toISOString());
  const minOSVersion = String(input.minOSVersion ?? DEFAULT_MIN_OS_VERSION);
  const localizedDescription = String(input.notes ?? '').trim() || `Cairn ${version}`;
  const iconURL = input.iconUrl
    ? validateHttpsUrl(input.iconUrl, 'iconUrl')
    : `https://raw.githubusercontent.com/${input.repo}/main/apps/nsh/assets/icon.png`;

  const nextEntry = {
    version,
    buildVersion: String(buildNumber),
    date,
    localizedDescription,
    downloadURL,
    size,
    sha256,
    minOSVersion,
  };

  const priorApp = Array.isArray(existing?.apps)
    ? existing.apps.find((entry) => entry?.bundleIdentifier === bundleIdentifier)
    : null;
  const priorVersions = Array.isArray(priorApp?.versions) ? priorApp.versions : [];
  const mergedVersions = [
    nextEntry,
    ...priorVersions.filter(
      (entry) =>
        !(
          entry?.version === nextEntry.version &&
          String(entry?.buildVersion) === nextEntry.buildVersion
        ),
    ),
  ].slice(0, MAX_SOURCE_VERSIONS);

  const channelTitle = input.channel === 'canary' ? 'Canary' : 'Preview';
  return {
    name: `Cairn (${channelTitle})`,
    identifier: `${bundleIdentifier}.${input.channel}`,
    subtitle: 'Cairn native workspace client for iOS',
    sourceURL,
    apps: [
      {
        name: 'Cairn',
        bundleIdentifier,
        developerName: 'Cairn Workspace',
        subtitle: 'Native workspace client',
        localizedDescription:
          'Connect to your Cairn workspaces, agents, and live machines from iOS.',
        iconURL,
        tintColor: DEFAULT_TINT_COLOR,
        versions: mergedVersions,
      },
    ],
  };
}

function main() {
  const { values } = parseArgs({
    options: {
      version: { type: 'string' },
      build: { type: 'string' },
      repo: { type: 'string' },
      channel: { type: 'string' },
      'bundle-id': { type: 'string', default: DEFAULT_BUNDLE_ID },
      'ipa-url': { type: 'string' },
      'ipa-size': { type: 'string' },
      'ipa-sha256': { type: 'string' },
      date: { type: 'string' },
      notes: { type: 'string', default: '' },
      'min-os': { type: 'string', default: DEFAULT_MIN_OS_VERSION },
      existing: { type: 'string' },
      out: { type: 'string' },
    },
  });
  for (const name of [
    'version',
    'build',
    'repo',
    'channel',
    'ipa-url',
    'ipa-size',
    'ipa-sha256',
    'out',
  ]) {
    if (!values[name]) throw new Error(`missing --${name}`);
  }
  const existing =
    values.existing && existsSync(values.existing)
      ? JSON.parse(readFileSync(values.existing, 'utf8'))
      : null;
  const source = buildAltStoreSource(
    {
      version: values.version,
      build: values.build,
      repo: values.repo,
      channel: values.channel,
      bundleIdentifier: values['bundle-id'],
      ipaUrl: values['ipa-url'],
      ipaSize: values['ipa-size'],
      ipaSha256: values['ipa-sha256'],
      date: values.date,
      notes: values.notes,
      minOSVersion: values['min-os'],
    },
    existing,
  );
  writeFileSync(values.out, `${JSON.stringify(source, null, 2)}\n`);
  console.log(
    JSON.stringify({
      ok: true,
      out: values.out,
      sourceURL: source.sourceURL,
      versions: source.apps[0].versions.length,
    }),
  );
}

if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
) {
  main();
}
