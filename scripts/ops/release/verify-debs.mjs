#!/usr/bin/env node

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync, unlinkSync } from 'node:fs';
import { resolve } from 'node:path';

const directory = process.argv[2];
if (!directory) {
  console.error('usage: verify-debs.mjs <cache-directory>');
  process.exit(2);
}

function decodeField(value) {
  if (!value || /%(?![0-9A-Fa-f]{2})/.test(value)) return null;
  return value.replace(/%([0-9A-Fa-f]{2})/g, (_, hex) =>
    String.fromCharCode(Number.parseInt(hex, 16)),
  );
}

function parseAptArchiveName(name) {
  if (!name.endsWith('.deb') || name.includes('/') || name.includes('\\')) return null;
  const parts = name.slice(0, -4).split('_');
  if (parts.length !== 3) return null;
  const [packageName, version, architecture] = parts.map(decodeField);
  if (!/^[a-z0-9][a-z0-9+.-]*$/.test(packageName ?? '')) return null;
  if (!/^[A-Za-z0-9][A-Za-z0-9.+:~-]*$/.test(version ?? '')) return null;
  if (!/^[a-z0-9][a-z0-9-]*$/.test(architecture ?? '')) return null;
  return { packageName, version };
}

function expectedArchive(packageName, version) {
  const env = { ...process.env, LC_ALL: 'C' };
  delete env.APT_CONFIG;
  const result = spawnSync(
    'apt-get',
    [
      '-o',
      'Debug::pkgAcquire::Auth=true',
      '-o',
      'Acquire::ForceHash=SHA256',
      'download',
      '--print-uris',
      `${packageName}=${version}`,
    ],
    {
      encoding: 'utf8',
      maxBuffer: 1024 * 1024,
      env,
    },
  );
  if (result.error || result.status !== 0) return null;
  const output = result.stdout.split('\n').filter(Boolean);
  if (output.length !== 1) return null;
  const archive = /^'([^']+)' (\S+) ([0-9]+) SHA256:([0-9a-f]{64})$/.exec(output[0]);
  if (!archive) return null;
  const authLines = result.stderr.split('\n').filter(Boolean);
  if (authLines.length === 0) return null;
  const trusted = [];
  for (const line of authLines) {
    const auth = /^Checking index: .+\(Trusted=([01])\)$/.exec(line);
    if (!auth) return null;
    trusted.push(auth[1]);
  }
  if (!trusted.includes('1') || trusted.includes('0')) return null;
  return { fileName: archive[2], size: BigInt(archive[3]), sha256: archive[4] };
}

function discard(path, name, reason) {
  try {
    unlinkSync(path);
  } catch {}
  console.error(`discarded ${JSON.stringify(name)}: ${reason}`);
}

let entries;
try {
  entries = readdirSync(directory, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  );
} catch (error) {
  console.error(`cannot read cache directory: ${error.message}`);
  process.exit(0);
}

for (const entry of entries) {
  if (!entry.name.endsWith('.deb')) continue;
  const path = resolve(directory, entry.name);
  if (!entry.isFile()) {
    if (entry.isSymbolicLink()) discard(path, entry.name, 'not a regular file');
    else console.error(`discarded ${JSON.stringify(entry.name)}: not a regular file`);
    continue;
  }
  const parsed = parseAptArchiveName(entry.name);
  if (!parsed) {
    discard(path, entry.name, 'not an apt archive cache filename');
    continue;
  }
  const expected = expectedArchive(parsed.packageName, parsed.version);
  if (!expected) {
    discard(path, entry.name, 'no trusted exact-version apt metadata');
    continue;
  }
  if (expected.fileName !== entry.name) {
    discard(path, entry.name, 'apt would use a different archive filename');
    continue;
  }
  let stat;
  try {
    stat = lstatSync(path);
  } catch {
    continue;
  }
  if (BigInt(stat.size) !== expected.size) {
    discard(path, entry.name, 'size mismatch');
    continue;
  }
  let sha256;
  try {
    sha256 = createHash('sha256').update(readFileSync(path)).digest('hex');
  } catch {
    discard(path, entry.name, 'unreadable');
    continue;
  }
  if (sha256 !== expected.sha256) {
    discard(path, entry.name, 'sha256 mismatch');
    continue;
  }
  console.log(path);
}
