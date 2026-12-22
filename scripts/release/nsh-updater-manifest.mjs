import { createHash, sign as nodeSign, verify as nodeVerify } from 'node:crypto';
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';

const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;
const CHANNELS = new Set(['stable', 'beta', 'canary', 'preview']);
const PLATFORMS = new Set([
  'darwin-arm64',
  'darwin-x64',
  'linux-x64',
  'linux-arm64',
  'win32-x64',
  'win32-arm64',
]);

function compareSemver(a, b) {
  const ma = SEMVER_RE.exec(a);
  const mb = SEMVER_RE.exec(b);
  if (!ma || !mb) throw new Error(`invalid semver comparison: ${a} vs ${b}`);
  for (let i = 1; i <= 3; i += 1) {
    const diff = Number(ma[i]) - Number(mb[i]);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  const pa = ma[4] ?? '';
  const pb = mb[4] ?? '';
  if (pa === pb) return 0;
  if (pa === '') return 1;
  if (pb === '') return -1;
  return pa > pb ? 1 : -1;
}

function sha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function canonicalPayload(o) {
  return JSON.stringify({
    channel: o.channel,
    version: o.version,
    platform: o.platform,
    format: o.format,
    filename: o.filename,
    sha256: o.sha256.toLowerCase(),
    sizeBytes: o.sizeBytes,
    ...(o.fromVersion === undefined ? {} : { fromVersion: o.fromVersion }),
  });
}

function parseFlags(argv) {
  const flags = { deltas: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--allow-downgrade') flags.allowDowngrade = true;
    else if (arg === '--delta' && argv[i + 1] !== undefined) {
      flags.deltas.push(argv[i + 1]);
      i += 1;
    } else if (arg.startsWith('--') && argv[i + 1] !== undefined) {
      flags[arg.slice(2)] = argv[i + 1];
      i += 1;
    }
  }
  return flags;
}

function runGenerate(flags) {
  const { channel, version, platform, nshpkg: nshpkgPath } = flags;
  const baseUrl = (flags['base-url'] ?? '').replace(/\/+$/, '');
  const keyId = flags['key-id'];
  const privateKeyEnv = flags['private-key-env'] ?? 'CAIRN_NSH_UPDATER_PRIVATE_KEY';
  const outDir = flags['out-dir'];
  if (!CHANNELS.has(channel)) throw new Error(`unsupported channel: ${channel}`);
  if (!SEMVER_RE.test(version ?? '')) throw new Error(`invalid semver version: ${version}`);
  if (!PLATFORMS.has(platform)) throw new Error(`unsupported platform: ${platform}`);
  if (!nshpkgPath?.endsWith('.nshpkg')) throw new Error('invalid --nshpkg path');
  if (!baseUrl || !keyId || !outDir) throw new Error('missing --base-url, --key-id, or --out-dir');
  const privateKeyPem = (process.env[privateKeyEnv] ?? '').trim();
  if (!privateKeyPem) throw new Error(`missing signing key in env var ${privateKeyEnv}`);

  const fullFilename = basename(nshpkgPath);
  const fullSha = sha256Hex(readFileSync(nshpkgPath));
  const fullSize = statSync(nshpkgPath).size;
  const fullPayload = canonicalPayload({
    channel,
    version,
    platform,
    format: 'nshpkg',
    filename: fullFilename,
    sha256: fullSha,
    sizeBytes: fullSize,
  });
  const fullSig = nodeSign(null, Buffer.from(fullPayload, 'utf8'), privateKeyPem).toString(
    'base64',
  );

  const deltas = flags.deltas.map((spec) => {
    const sep = spec.indexOf(':');
    if (sep <= 0) throw new Error(`invalid --delta spec: ${spec}`);
    const fromVersion = spec.slice(0, sep);
    const deltaPath = spec.slice(sep + 1);
    if (!SEMVER_RE.test(fromVersion)) throw new Error(`invalid delta fromVersion: ${fromVersion}`);
    const filename = basename(deltaPath);
    const sha256 = sha256Hex(readFileSync(deltaPath));
    const sizeBytes = statSync(deltaPath).size;
    const payload = canonicalPayload({
      channel,
      version,
      platform,
      format: 'nsh-delta',
      filename,
      sha256,
      sizeBytes,
      fromVersion,
    });
    const sig = nodeSign(null, Buffer.from(payload, 'utf8'), privateKeyPem).toString('base64');
    return {
      format: 'nsh-delta',
      fromVersion,
      filename,
      url: `${baseUrl}/${filename}`,
      sizeBytes,
      sha256,
      signature: { algorithm: 'ed25519', keyId, value: sig },
    };
  });

  const manifest = {
    schemaVersion: 1,
    channel,
    version,
    publishedAt: flags['published-at'] ?? new Date().toISOString(),
    notes: flags.notes ?? '',
    codesign: { mode: 'ad-hoc-only', notarized: false, requiresDeveloperId: false },
    trialRollback: {
      enabled: true,
      healthCheckTimeoutMs: 30_000,
      maxBootFailures: 2,
      rollbackToVersion: null,
    },
    allowDowngrade: flags.allowDowngrade === true,
    platforms: {
      [platform]: {
        full: {
          format: 'nshpkg',
          filename: fullFilename,
          url: `${baseUrl}/${fullFilename}`,
          sizeBytes: fullSize,
          sha256: fullSha,
          signature: { algorithm: 'ed25519', keyId, value: fullSig },
        },
        deltas,
      },
    },
  };
  mkdirSync(outDir, { recursive: true });
  const channelPath = join(outDir, `nsh-latest-${channel}.json`);
  const platformPath = join(outDir, `nsh-latest-${channel}-${platform}.json`);
  const serialized = `${JSON.stringify(manifest, null, 2)}\n`;
  writeFileSync(channelPath, serialized);
  writeFileSync(platformPath, serialized);
  console.log(JSON.stringify({ ok: true, channelPath, platformPath }));
}

function runVerify(flags) {
  const { manifest: manifestPath, platform, artifact: artifactPath } = flags;
  const publicKeyFile = flags['public-key-file'];
  const currentVersion = flags['current-version'];
  if (!manifestPath || !platform || !artifactPath || !publicKeyFile || !currentVersion) {
    throw new Error('missing required verify flags');
  }
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const entry = manifest?.platforms?.[platform];
  if (!entry) {
    console.log(JSON.stringify({ ok: false, reason: 'unsupported-platform' }));
    process.exit(1);
  }
  const cmp = compareSemver(manifest.version, currentVersion);
  if (cmp === 0) {
    console.log(JSON.stringify({ ok: false, reason: 'up-to-date' }));
    process.exit(1);
  }
  if (cmp < 0 && flags.allowDowngrade !== true) {
    console.log(JSON.stringify({ ok: false, reason: 'downgrade-rejected' }));
    process.exit(1);
  }
  const artifact =
    cmp > 0
      ? (entry.deltas?.find((d) => d.fromVersion === currentVersion) ?? entry.full)
      : entry.full;
  if (!artifact?.signature?.value) {
    console.log(JSON.stringify({ ok: false, reason: 'missing-signature' }));
    process.exit(1);
  }
  const actualSha = sha256Hex(readFileSync(artifactPath));
  if (actualSha !== String(artifact.sha256).toLowerCase()) {
    console.log(JSON.stringify({ ok: false, reason: 'sha256-mismatch' }));
    process.exit(1);
  }
  const payload = canonicalPayload({
    channel: manifest.channel,
    version: manifest.version,
    platform,
    format: artifact.format,
    filename: artifact.filename,
    sha256: artifact.sha256,
    sizeBytes: artifact.sizeBytes,
    fromVersion: artifact.format === 'nsh-delta' ? artifact.fromVersion : undefined,
  });
  const valid = nodeVerify(
    null,
    Buffer.from(payload, 'utf8'),
    readFileSync(publicKeyFile, 'utf8'),
    Buffer.from(artifact.signature.value, 'base64'),
  );
  if (!valid) {
    console.log(JSON.stringify({ ok: false, reason: 'signature-invalid' }));
    process.exit(1);
  }
  console.log(JSON.stringify({ ok: true, filename: artifact.filename, sha256: actualSha }));
}

const [cmd, ...rest] = process.argv.slice(2);
const flags = parseFlags(rest);
if (cmd === 'generate') runGenerate(flags);
else if (cmd === 'verify') runVerify(flags);
else {
  console.error('usage: node scripts/release/nsh-updater-manifest.mjs <generate|verify> [flags]');
  process.exit(2);
}
