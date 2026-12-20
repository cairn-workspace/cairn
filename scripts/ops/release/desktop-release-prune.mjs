#!/usr/bin/env node
import { execFileSync } from 'node:child_process';

const PLATFORM_ASSET = {
  'darwin-aarch64': /^Cairn_(\d+\.\d+\.\d+)_aarch64\.(?:dmg|app\.tar\.gz(?:\.sig)?)$/,
  'darwin-x86_64': /^Cairn_(\d+\.\d+\.\d+)_x64\.(?:dmg|app\.tar\.gz(?:\.sig)?)$/,
  'windows-x86_64': /^Cairn_(\d+\.\d+\.\d+)_x64_en-US\.msi(?:\.zip)?(?:\.sig)?$/,
};

export function staleDesktopAssets(names, platform, keepVersion) {
  const pattern = PLATFORM_ASSET[platform];
  if (!pattern) throw new Error(`unknown desktop platform: ${platform}`);
  return names.filter((name) => {
    const match = pattern.exec(name);
    return match !== null && match[1] !== keepVersion;
  });
}

function gh(args) {
  return execFileSync('gh', args, { encoding: 'utf8' });
}

if (process.argv[1] && import.meta.filename === process.argv[1]) {
  const [tag, platform, version] = process.argv.slice(2);
  if (!tag || !platform || !version) {
    console.error('usage: desktop-release-prune.mjs <tag> <platform> <version>');
    process.exit(2);
  }
  const names = JSON.parse(gh(['release', 'view', tag, '--json', 'assets'])).assets.map(
    (asset) => asset.name,
  );
  for (const name of staleDesktopAssets(names, platform, version)) {
    gh(['release', 'delete-asset', tag, name, '--yes']);
    console.log(`pruned ${name}`);
  }
}
