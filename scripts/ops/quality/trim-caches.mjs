#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const CODEQL_BASE = /^(codeql-overlay-base-database-\d+-[0-9a-f]+-[a-z-]+?)-\d/;
const QUEUE_REF = 'refs/heads/gh-readonly-queue/';
const PULL_REF = /^refs\/pull\/(\d+)\//;

export function cachesToDelete(caches, { liveQueueRefs, openPulls }) {
  const newestFirst = [...caches].sort((a, b) => b.created_at.localeCompare(a.created_at));
  const kept = new Set();
  return newestFirst.filter(({ key, ref }) => {
    if (ref.startsWith(QUEUE_REF)) return !liveQueueRefs.has(ref);
    const pull = PULL_REF.exec(ref);
    if (pull) return !openPulls.has(Number(pull[1]));
    const base = CODEQL_BASE.exec(key);
    if (!base) return false;
    const group = `${ref} ${base[1]}`;
    if (kept.has(group)) return true;
    kept.add(group);
    return false;
  });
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
