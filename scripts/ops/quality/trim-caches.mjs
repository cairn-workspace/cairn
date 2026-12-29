#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const MAIN_REF = 'refs/heads/main';
const QUEUE_REF = 'refs/heads/gh-readonly-queue/';
const PULL_REF = /^refs\/pull\/(\d+)\//;
const DEFAULT_MAX_TOTAL_BYTES = 6.5e9;

const DEDUP_PATTERNS = [
  /^(codeql-overlay-base-database-\d+-[0-9a-f]+-[a-z-]+?)-\d/,
  /^(nsh-screenshots-[^-]+-[^-]+)-/,
  /^(nsh-release-[^-]+-[^-]+)-/,
  /^(nsh-cross-os-[^-]+-[^-]+)-/,
  /^(playwright-(?:chromium|debs)-[^-]+)-/,
];

const PROTECTED_MAIN_PATTERNS = [
  /^(nsh-build-[^-]+)-/,
  /^(nsh-release-[^-]+-[^-]+)-/,
  /^(node-cache-[^-]+-[^-]+)/,
];

function matchGroup(key, patterns) {
  for (const pattern of patterns) {
    const match = pattern.exec(key);
    if (match) return match[1];
  }
  return null;
}

export function cachesToDelete(
  caches,
  { liveQueueRefs, openPulls, maxTotalBytes = DEFAULT_MAX_TOTAL_BYTES },
) {
  const newestFirst = [...caches].sort((a, b) => b.created_at.localeCompare(a.created_at));
  const kept = new Set();
  const protectedGroups = new Set();
  const doomed = new Set();
  const protectedCaches = new Set();

  for (const cache of newestFirst) {
    const { key, ref } = cache;
    if (ref.startsWith(QUEUE_REF)) {
      if (!liveQueueRefs.has(ref)) doomed.add(cache);
      continue;
    }
    const pull = PULL_REF.exec(ref);
    if (pull) {
      if (!openPulls.has(Number(pull[1]))) doomed.add(cache);
      continue;
    }
    const dedupGroup = matchGroup(key, DEDUP_PATTERNS);
    if (dedupGroup) {
      const groupKey = `${ref} ${dedupGroup}`;
      if (kept.has(groupKey)) {
        doomed.add(cache);
        continue;
      }
      kept.add(groupKey);
    }
    if (ref === MAIN_REF) {
      const protectedGroup = matchGroup(key, PROTECTED_MAIN_PATTERNS);
      if (protectedGroup && !protectedGroups.has(protectedGroup)) {
        protectedGroups.add(protectedGroup);
        protectedCaches.add(cache);
      }
    }
  }

  let remainingBytes = newestFirst
    .filter((cache) => !doomed.has(cache))
    .reduce((total, cache) => total + (cache.size_in_bytes ?? 0), 0);

  if (remainingBytes > maxTotalBytes) {
    for (let i = newestFirst.length - 1; i >= 0 && remainingBytes > maxTotalBytes; i -= 1) {
      const cache = newestFirst[i];
      if (doomed.has(cache) || protectedCaches.has(cache)) continue;
      doomed.add(cache);
      remainingBytes -= cache.size_in_bytes ?? 0;
    }
  }

  return newestFirst.filter((cache) => doomed.has(cache));
}

function api(path, filter) {
  const out = execFileSync('gh', ['api', '--paginate', path, '--jq', filter], {
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  return out.split('\n').filter(Boolean).map(JSON.parse);
}

function main() {
  const repo = `repos/${process.env.GITHUB_REPOSITORY}`;
  const remove = process.argv.includes('--delete');
  const caches = api(
    `${repo}/actions/caches?per_page=100`,
    '.actions_caches[] | {id, key, ref, created_at, size_in_bytes}',
  );
  const doomed = cachesToDelete(caches, {
    liveQueueRefs: new Set(
      api(`${repo}/git/matching-refs/heads/gh-readonly-queue/`, '.[] | .ref | tojson'),
    ),
    openPulls: new Set(api(`${repo}/pulls?state=open&per_page=100`, '.[] | .number')),
  });
  for (const { id, key, ref, size_in_bytes } of doomed) {
    console.log(
      `${remove ? 'delete' : 'would delete'} ${Math.round(size_in_bytes / 1e6)} MB ${ref} ${key}`,
    );
    if (remove) execFileSync('gh', ['api', '-X', 'DELETE', `${repo}/actions/caches/${id}`]);
  }
  const sum = (list) =>
    (list.reduce((total, one) => total + one.size_in_bytes, 0) / 1e9).toFixed(1);
  console.log(`${doomed.length} of ${caches.length} caches, ${sum(doomed)} of ${sum(caches)} GB`);
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) main();
