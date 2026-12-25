import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const FOLDER = 'local-host';
export const HELPER_APP_NAME = 'Cairn Helper.app';
export const HELPER_EXECUTABLE = 'Cairn Helper';
export const HELPER_BUNDLE_ID = 'com.xiechimon.cairn.helper';

const ICON = join(import.meta.dirname, '../../apps/nsh/assets/macos');

export function localHostFolder(app) {
  return app.endsWith('.app') ? join(app, 'Contents', 'Resources', FOLDER) : join(app, FOLDER);
}

export function helperAppPath(app) {
  return join(app, 'Contents', 'Helpers', HELPER_APP_NAME);
}

export function helperExecutablePath(app) {
  return join(helperAppPath(app), 'Contents', 'MacOS', HELPER_EXECUTABLE);
}

function helperInfoPlistXml() {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>CFBundleDevelopmentRegion</key>',
    '  <string>en</string>',
    '  <key>CFBundleDisplayName</key>',
    `  <string>${HELPER_EXECUTABLE}</string>`,
    '  <key>CFBundleExecutable</key>',
    `  <string>${HELPER_EXECUTABLE}</string>`,
    '  <key>CFBundleIconFile</key>',
    '  <string>AppIcon</string>',
    '  <key>CFBundleIconName</key>',
    '  <string>AppIcon</string>',
    '  <key>CFBundleIdentifier</key>',
    `  <string>${HELPER_BUNDLE_ID}</string>`,
    '  <key>CFBundleInfoDictionaryVersion</key>',
    '  <string>6.0</string>',
    '  <key>CFBundleName</key>',
    `  <string>${HELPER_EXECUTABLE}</string>`,
    '  <key>CFBundlePackageType</key>',
    '  <string>APPL</string>',
    '  <key>LSUIElement</key>',
    '  <true/>',
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
}

export function installHelperApp(app) {
  const stagedNode = join(localHostFolder(app), 'node');
  if (!existsSync(stagedNode)) return null;
  const helperApp = helperAppPath(app);
  const macosDir = join(helperApp, 'Contents', 'MacOS');
  const resourcesDir = join(helperApp, 'Contents', 'Resources');
  rmSync(helperApp, { recursive: true, force: true });
  mkdirSync(macosDir, { recursive: true });
  mkdirSync(resourcesDir, { recursive: true });
  const helperBin = helperExecutablePath(app);
  copyFileSync(stagedNode, helperBin);
  chmodSync(helperBin, 0o755);
  rmSync(stagedNode, { force: true });
  for (const name of ['AppIcon.icns', 'Assets.car']) {
    const src = join(ICON, name);
    if (existsSync(src)) copyFileSync(src, join(resourcesDir, name));
  }
  writeFileSync(join(helperApp, 'Contents', 'Info.plist'), helperInfoPlistXml(), 'utf8');
  return helperApp;
}

function onlyMatch(dir, matches, what) {
  const found = readdirSync(dir).filter(matches);
  if (found.length !== 1) {
    throw new Error(`expected one ${what} in ${dir}, found ${found.length}`);
  }
  return join(dir, found[0]);
}

export function findPackage(out) {
  const forWindows = (name) => /-windows-[^/]+\.zip$/.test(name);
  if (readdirSync(out).some(forWindows)) {
    const archive = onlyMatch(out, forWindows, 'update archive');
    const exe = (dir) => readdirSync(dir).some((name) => name.toLowerCase().endsWith('.exe'));
    const folders = readdirSync(out, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && exe(join(out, entry.name)))
      .map((entry) => join(out, entry.name));
    if (folders.length !== 1) {
      throw new Error(`expected one app folder in ${out}, found ${folders.length}`);
    }
    return { app: folders[0], archive };
  }
  const archive = onlyMatch(out, (name) => name.endsWith('.tar.gz'), 'update archive');
  return { app: onlyMatch(out, (name) => name.endsWith('.app'), '.app'), archive };
}

export function installIcon(app) {
  const contents = join(app, 'Contents');
  for (const name of ['Assets.car', 'AppIcon.icns']) {
    copyFileSync(join(ICON, name), join(contents, 'Resources', name));
  }
  for (const key of ['CFBundleIconName', 'CFBundleIconFile']) {
    const plist = join(contents, 'Info.plist');
    execFileSync('plutil', ['-replace', key, '-string', 'AppIcon', plist], { stdio: 'inherit' });
  }
}

const LANGUAGES = ['en', 'zh-Hans'];

export function installLanguages(app) {
  const contents = join(app, 'Contents');
  for (const language of LANGUAGES) {
    const folder = `${language}.lproj`;
    cpSync(join(ICON, folder), join(contents, 'Resources', folder), { recursive: true });
  }
  const plist = join(contents, 'Info.plist');
  execFileSync('plutil', [
    '-replace',
    'CFBundleLocalizations',
    '-json',
    JSON.stringify(LANGUAGES),
    plist,
  ]);
}

export function signingArguments(env) {
  const identity = env.CAIRN_MAC_SIGN_IDENTITY;
  if (!identity) return ['--sign', '-'];
  const keychain = env.CAIRN_MAC_SIGN_KEYCHAIN;
  return ['--sign', identity, ...(keychain ? ['--keychain', keychain] : [])];
}

function tar() {
  return process.platform === 'win32'
    ? join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe')
    : 'tar';
}

export function bundle(staged, out) {
  for (const part of ['server', 'runner']) {
    if (!existsSync(join(staged, part))) throw new Error(`${staged} has no ${part}`);
  }
  const { app, archive } = findPackage(out);
  const target = localHostFolder(app);
  rmSync(target, { recursive: true, force: true });
  cpSync(staged, target, { recursive: true });
  if (app.endsWith('.app')) {
    installIcon(app);
    installLanguages(app);
    const helperApp = installHelperApp(app);
    const sign = [
      '--force',
      ...signingArguments(process.env),
      '--timestamp=none',
      '--preserve-metadata=entitlements,flags',
    ];
    if (helperApp) {
      execFileSync(
        'codesign',
        ['--force', ...signingArguments(process.env), '--timestamp=none', helperApp],
        {
          stdio: 'inherit',
        },
      );
    }
    execFileSync('codesign', [...sign, app], { stdio: 'inherit' });
    execFileSync('codesign', ['--verify', '--deep', '--strict', app], { stdio: 'inherit' });
  }
  rmSync(archive);
  const format = archive.endsWith('.zip')
    ? ['-a', '-cf']
    : ['--options', 'gzip:compression-level=9', '-czf'];
  execFileSync(tar(), [...format, archive, '-C', dirname(app), basename(app)], {
    stdio: 'inherit',
    env: { ...process.env, COPYFILE_DISABLE: '1' },
  });
  return { app, archive };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const [staged, out] = process.argv.slice(2);
  if (!staged || !out) throw new Error('Usage: nsh-bundle-local-host.mjs <staged> <package-out>');
  const { app, archive } = bundle(resolve(staged), resolve(out));
  console.log(`bundled the local server into ${app} and ${archive}`);
}
