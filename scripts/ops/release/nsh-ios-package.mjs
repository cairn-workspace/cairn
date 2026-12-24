import { execFileSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const SAFE_APP_NAME_RE = /^[A-Za-z0-9._-]+$/;

export function resolveIosArtifactName(version, signed = false) {
  if (typeof version !== 'string' || !SEMVER_RE.test(version)) {
    throw new Error(`Invalid version for iOS IPA artifact: ${String(version)}`);
  }
  const suffix = signed ? 'signed' : 'unsigned';
  return `Cairn-${version}-ios-${suffix}.ipa`;
}

export function stampIosVersion({ nshJsonPath, version, buildNumber }) {
  if (typeof version !== 'string' || !SEMVER_RE.test(version)) {
    throw new Error(`Invalid version: ${String(version)}`);
  }
  const num = Number(buildNumber);
  if (!Number.isInteger(num) || num <= 0) {
    throw new Error(`Invalid buildNumber (must be a positive integer): ${String(buildNumber)}`);
  }
  const parsed = JSON.parse(readFileSync(nshJsonPath, 'utf8'));
  const next = {
    ...parsed,
    version,
    ios: {
      ...(parsed.ios && typeof parsed.ios === 'object' ? parsed.ios : {}),
      buildNumber: String(num),
    },
  };
  writeFileSync(nshJsonPath, `${JSON.stringify(next, null, 2)}\n`);
  return next;
}

export function buildUnsignedIpa({ appBundleDir, outputDir, version, appName = 'Cairn' }) {
  if (!SAFE_APP_NAME_RE.test(appName)) {
    throw new Error(`Invalid appName: ${appName}`);
  }
  const srcApp = resolve(appBundleDir);
  if (!existsSync(join(srcApp, 'Info.plist'))) {
    throw new Error(`Missing Info.plist in iOS app bundle: ${srcApp}`);
  }
  const fileName = resolveIosArtifactName(version, false);
  const destDir = resolve(outputDir);
  mkdirSync(destDir, { recursive: true });
  const ipaPath = join(destDir, fileName);
  const staging = mkdtempSync(join(tmpdir(), 'cairn-ios-ipa-stage-'));
  try {
    const payloadApp = join(staging, 'Payload', `${appName}.app`);
    mkdirSync(join(staging, 'Payload'), { recursive: true });
    cpSync(srcApp, payloadApp, { recursive: true });
    rmSync(ipaPath, { force: true });
    try {
      execFileSync('zip', ['-qr', ipaPath, 'Payload'], { cwd: staging });
    } catch {
      execFileSync(
        'python3',
        [
          '-c',
          'import os, sys, zipfile; out, root = sys.argv[1], sys.argv[2]; z = zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED)\nfor dp, _, fs in os.walk(root):\n for f in fs:\n  p = os.path.join(dp, f); z.write(p, os.path.relpath(p, root))\nz.close()',
          ipaPath,
          staging,
        ],
      );
    }
    return { ipaPath, fileName };
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

function parseCliFlags(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg?.startsWith('--')) {
      out[arg.slice(2)] = argv[i + 1] ?? '';
      i += 1;
    }
  }
  return out;
}

function main() {
  const [subcmd, ...rest] = process.argv.slice(2);
  const flags = parseCliFlags(rest);
  if (subcmd === 'stamp') {
    const res = stampIosVersion({
      nshJsonPath: flags.manifest || 'apps/nsh/nsh.json',
      version: flags.version,
      buildNumber: Number(flags.build || '1'),
    });
    console.log(JSON.stringify({ ok: true, version: res.version, buildNumber: res.ios.buildNumber }));
    return;
  }
  if (subcmd === 'ipa') {
    const res = buildUnsignedIpa({
      appBundleDir: flags.app,
      outputDir: flags.out || 'dist/ios',
      version: flags.version,
      appName: flags.name || 'Cairn',
    });
    console.log(JSON.stringify({ ok: true, ...res }));
    return;
  }
  console.error('Usage: nsh-ios-package.mjs <stamp|ipa> [flags]');
  process.exit(1);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main();
}
