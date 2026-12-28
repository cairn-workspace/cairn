#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const VERSION = 'v0.10.0';
const RETRYABLE_STATUSES = new Set([403, 429, 500, 502, 503, 504]);
const MAX_RETRY_DELAY_MS = 30_000;
const TARGETS = {
  'linux:x64': {
    archive: 'nsh-linux-x86_64.tar.gz',
    sha256: 'e3cf02629ba3efc781f76a60a29b7a85d89c5fba700dc868f346136f987e7f01',
  },
  'darwin:arm64': {
    archive: 'nsh-macos-arm64.tar.gz',
    sha256: '023f7b2d5c6fa2cc8d4bfe7e65810424234bdd0b3eb4f2f7d0f4dfec96026301',
  },
  'darwin:x64': {
    archive: 'nsh-macos-x86_64.tar.gz',
    sha256: 'e50753a0232b90156100cb08f211113f7cc736a37411e76653791b00cf420753',
  },
  'win32:x64': {
    archive: 'nsh-windows-x86_64.zip',
    sha256: '2afa06c3d2514c062a7b02d7acec1a3ff6bdd8a3187b9dc40cc804e23681c8d2',
  },
};

export function resolveNshTarget(platform = process.platform, arch = process.arch) {
  const key = `${platform}:${arch}`;
  const target = TARGETS[key];
  if (!target) {
    throw new Error(
      `install-nsh.mjs pins ${Object.keys(TARGETS).join(', ')}, not ${platform} ${arch}`,
    );
  }
  return {
    version: VERSION,
    archive: target.archive,
    sha256: target.sha256,
    url: `https://github.com/longbridge/nsh/releases/download/${VERSION}/${target.archive}`,
  };
}

function retryDelayMs(response, attempt, baseDelayMs) {
  const retryAfter = response?.headers?.get?.('retry-after');
  const parsedSeconds = retryAfter ? Number(retryAfter) : Number.NaN;
  if (Number.isFinite(parsedSeconds) && parsedSeconds >= 0) {
    return Math.min(MAX_RETRY_DELAY_MS, parsedSeconds * 1000);
  }
  return Math.min(MAX_RETRY_DELAY_MS, baseDelayMs * 2 ** (attempt - 1));
}

export async function downloadNshArchive(
  target,
  { fetchImpl = fetch, sleep = delay, env = process.env, maxAttempts = 5, baseDelayMs = 1500 } = {},
) {
  let token = env.GITHUB_TOKEN || env.GH_TOKEN || '';
  let lastError;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const headers = { 'user-agent': 'cairn-install-nsh' };
    if (token) headers.authorization = `Bearer ${token}`;
    let response;
    try {
      response = await fetchImpl(target.url, { headers });
    } catch (error) {
      lastError = error;
      if (attempt < maxAttempts) {
        await sleep(retryDelayMs(null, attempt, baseDelayMs));
        continue;
      }
      throw error;
    }
    if (response.ok) {
      const archive = Buffer.from(await response.arrayBuffer());
      const digest = createHash('sha256').update(archive).digest('hex');
      if (digest !== target.sha256) {
        throw new Error(`${target.archive} has sha256 ${digest}, expected ${target.sha256}`);
      }
      return archive;
    }
    lastError = new Error(`${target.url} answered ${response.status}`);
    if ((response.status === 401 || response.status === 403) && token) {
      token = '';
    }
    if (RETRYABLE_STATUSES.has(response.status) && attempt < maxAttempts) {
      await sleep(retryDelayMs(response, attempt, baseDelayMs));
      continue;
    }
    throw lastError;
  }
  throw lastError;
}

async function main() {
  const { values } = parseArgs({ options: { dest: { type: 'string' } } });
  if (!values.dest) throw new Error('usage: install-nsh.mjs --dest <dir>');
  const target = resolveNshTarget();
  const archive = await downloadNshArchive(target);

  const dest = resolve(values.dest);
  mkdirSync(dest, { recursive: true });
  const file = join(dest, target.archive);
  writeFileSync(file, archive);
  if (target.archive.endsWith('.zip')) {
    execFileSync(
      'pwsh',
      [
        '-NoProfile',
        '-Command',
        'Expand-Archive -LiteralPath $env:NSH_ARCHIVE -DestinationPath $env:NSH_DEST -Force',
      ],
      {
        stdio: ['ignore', 'inherit', 'inherit'],
        env: { ...process.env, NSH_ARCHIVE: file, NSH_DEST: dest },
      },
    );
  } else {
    execFileSync('tar', ['-xzf', file, '-C', dest], { stdio: ['ignore', 'inherit', 'inherit'] });
  }
  process.stdout.write(`${join(dest, 'nsh', 'bin')}\n`);
}

if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
) {
  await main();
}
