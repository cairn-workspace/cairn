import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

function readRunnerProtocolVersion() {
  const source = readFileSync(
    new URL('../../../packages/shared/src/protocol/runner-protocol.ts', import.meta.url),
    'utf8',
  );
  const match = source.match(/export\s+const\s+RUNNER_PROTOCOL_VERSION\s*=\s*(\d+)\s*;/);
  if (!match) {
    throw new Error(
      'Could not read RUNNER_PROTOCOL_VERSION from packages/shared/src/protocol/runner-protocol.ts',
    );
  }
  return Number.parseInt(match[1], 10);
}

const RUNNER_PROTOCOL_VERSION = readRunnerProtocolVersion();

const ARCHS = ['arm64', 'x64'];
const RUNNER_ARCHIVES = [
  { key: 'darwin-arm64', ext: 'tar.gz' },
  { key: 'darwin-x64', ext: 'tar.gz' },
  { key: 'linux-x64', ext: 'tar.gz' },
  { key: 'win-x64', ext: 'zip' },
];

const rawArgs = process.argv.slice(2);
const positional = [];
let runnerOnly = false;
let runnerTag;
let runnerSha;
let publishedAt;

for (let i = 0; i < rawArgs.length; i += 1) {
  const arg = rawArgs[i];
  if (arg === '--runner-only') {
    runnerOnly = true;
  } else if (arg === '--tag' && rawArgs[i + 1] !== undefined) {
    runnerTag = rawArgs[i + 1];
    i += 1;
  } else if (arg === '--sha' && rawArgs[i + 1] !== undefined) {
    runnerSha = rawArgs[i + 1];
    i += 1;
  } else if (arg === '--published-at' && rawArgs[i + 1] !== undefined) {
    publishedAt = rawArgs[i + 1];
    i += 1;
  } else {
    positional.push(arg);
  }
}

const [version, releaseDir] = positional;
if (version === undefined || releaseDir === undefined) {
  console.error(
    'usage: node scripts/release-manifest.mjs <version> <release dir> [--runner-only] [--tag <tag>] [--sha <sha>] [--published-at <iso>]',
  );
  process.exit(2);
}

if (!runnerOnly) {
  const files = {};
  for (const arch of ARCHS) {
    const name = `Cairn-${version}-mac-${arch}.zip`;
    const path = join(releaseDir, name);
    if (!existsSync(path)) {
      if (arch === 'arm64') {
        throw new Error(`missing required desktop archive ${name}`);
      }
      continue;
    }
    const sha256 = createHash('sha256').update(readFileSync(path)).digest('hex');
    files[arch] = { name, size: statSync(path).size, sha256 };
  }
  const winName = `Cairn-${version}-win-x64.exe`;
  const winPath = join(releaseDir, winName);
  if (existsSync(winPath)) {
    const sha256 = createHash('sha256').update(readFileSync(winPath)).digest('hex');
    files['win-x64'] = { name: winName, size: statSync(winPath).size, sha256 };
  }
  const target = join(releaseDir, 'desktop-latest.json');
  writeFileSync(target, `${JSON.stringify({ version, files }, null, 2)}\n`);
  console.log(`wrote ${target}`);
}

const runnerFiles = {};
for (const entry of RUNNER_ARCHIVES) {
  const name = `cairn-runner-${version}-${entry.key}.${entry.ext}`;
  const path = join(releaseDir, name);
  if (!existsSync(path)) continue;
  const sha256 = createHash('sha256').update(readFileSync(path)).digest('hex');
  runnerFiles[entry.key] = { name, size: statSync(path).size, sha256 };
}

if (runnerOnly && Object.keys(runnerFiles).length === 0) {
  throw new Error(`missing runner archives for ${version} in ${releaseDir}`);
}

if (Object.keys(runnerFiles).length > 0) {
  const runnerTarget = join(releaseDir, 'runner-latest.json');
  const manifest = runnerOnly
    ? {
        version,
        protocol: RUNNER_PROTOCOL_VERSION,
        ...(runnerTag !== undefined ? { tag: runnerTag } : {}),
        ...(runnerSha !== undefined ? { sha: runnerSha } : {}),
        publishedAt: publishedAt ?? new Date().toISOString(),
        files: runnerFiles,
      }
    : { version, protocol: RUNNER_PROTOCOL_VERSION, files: runnerFiles };
  writeFileSync(runnerTarget, `${JSON.stringify(manifest, null, 2)}\n`);
  console.log(`wrote ${runnerTarget}`);
}
