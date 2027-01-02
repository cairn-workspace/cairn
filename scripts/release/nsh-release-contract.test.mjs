import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (path) => readFileSync(join(ROOT, path), 'utf8');

const RETIRED_PATHS = [
  'scripts/release/nsh-updater-manifest.mjs',
  'packages/shared/src/client-host/updater-manifest.ts',
  'packages/shared/src/node/client-host/updater-client.ts',
  'packages/shared/src/node/client-host/updater-publisher.ts',
  'packages/shared/test/client-host-updater-client.test.ts',
  'packages/shared/test/client-host-updater-manifest.test.ts',
  'packages/shared/test/client-host-updater-publisher.test.ts',
];

test('the nsh release publishes one signed updater manifest for macOS and Windows', () => {
  const workflow = read('.github/workflows/nsh-build.yml');
  assert.match(workflow, /nsh update-manifest/);
  assert.match(workflow, /latest\.json\.sig/);
  assert.match(workflow, /nsh_arch: arm64/);
  assert.match(workflow, /nsh_arch: x86_64/);
  assert.match(workflow, /build-windows:/);
  assert.match(workflow, /--target windows/);
  assert.doesNotMatch(workflow, /--target windows\s+--arch/);
  assert.match(workflow, /windows-x86_64/);
  assert.match(workflow, /package-manager-cache:\s*false/);
  assert.match(workflow, /nsh-stamp-release\.mjs/);
  assert.doesNotMatch(workflow, /nsh-updater-manifest\.mjs/);
  assert.doesNotMatch(workflow, /\.nshpkg/);
});

test('an installed app downloads only what changed since the published version', () => {
  const workflow = read('.github/workflows/nsh-build.yml');
  assert.match(workflow, /--previous "\$archive"/);
  assert.equal(workflow.split('dist/nsh-manifest/*.patch').length - 1, 2);
});

test('every platform ships its own server and Runner inside the app', () => {
  const workflow = read('.github/workflows/nsh-build.yml');
  assert.equal(workflow.split('stage-local-host.mjs').length - 1, 3, 'stage-local-host.mjs');
  assert.equal(
    workflow.split('nsh-bundle-local-host.mjs').length - 1,
    2,
    'nsh-bundle-local-host.mjs',
  );
});

test('a dry run builds the dispatched ref and a release builds the decided main tip', () => {
  const workflow = read('.github/workflows/nsh-build.yml');
  const dryRunRef = 'inputs.publish_release == false) && github.sha || needs.decide.outputs.sha';
  assert.equal(workflow.split(dryRunRef).length - 1, 8);
});

test('the app trusts one updater source with the release public key and an icon per platform', () => {
  const config = JSON.parse(read('apps/nsh/nsh.json'));
  assert.match(config.updater.publicKey, /^[A-Za-z0-9+/]{43}=$/);
  assert.match(config.updater.url, /\/releases\/download\/nsh-[a-z0-9-]+\/latest\.json$/);
  assert.equal(config.icon.macos, 'assets/icon.png');
  assert.equal(config.icon.windows, 'assets/icon.png');
  assert.equal(config.icon.linux, 'assets/icon.png');
});

test('the retired desktop-host updater chain is gone', () => {
  for (const path of RETIRED_PATHS) {
    assert.equal(existsSync(join(ROOT, path)), false, `${path} should be retired`);
  }
  assert.doesNotMatch(read('packages/shared/package.json'), /client-host\/updater/);
  assert.doesNotMatch(read('apps/daemon/src/machine/desktop-host/service.ts'), /\/host\/update/);
  assert.doesNotMatch(
    read('apps/daemon/src/machine/desktop-host/paths.ts'),
    /updaterStateFile|updatesDir/,
  );
});

test('nsh-canary batches hourly without cancelling in-flight macOS arm64 / Windows builds', () => {
  const workflow = read('.github/workflows/nsh-canary.yml');
  assert.match(workflow, /group:\s*nsh-canary\b/);
  assert.match(workflow, /cancel-in-progress:\s*false/);
  assert.match(workflow, /schedule:\s*\n\s*-\s*cron:\s*'([1-9]|[1-5]\d) \* \* \* \*'/);
  assert.doesNotMatch(workflow, /schedule:\s*\n\s*-\s*cron:\s*'0 \* \* \* \*'/);
  assert.match(workflow, /workflow_dispatch:/);
  assert.match(workflow, /NSH_CHANNEL:\s*canary/);
  assert.match(workflow, /nsh_arch:\s*arm64/);
  assert.doesNotMatch(workflow, /nsh_arch:\s*x86_64/);
  assert.doesNotMatch(workflow, /macos-15-intel/);
  assert.match(workflow, /build-windows:/);
  assert.match(workflow, /--target windows/);
  assert.doesNotMatch(workflow, /--target windows\s+--arch/);
  assert.match(workflow, /windows-x86_64/);
  assert.match(workflow, /--channel "\$NSH_CHANNEL"/);
  assert.match(workflow, /--previous "\$archive"/);
  assert.match(workflow, /nsh update-manifest/);
  assert.match(workflow, /latest\.json\.sig/);
  assert.match(workflow, /package-manager-cache:\s*false/);
  assert.match(workflow, /environment:\s*desktop-release/);
  assert.match(workflow, /test "\$#" = "2"/);
  assert.match(workflow, /"macos-aarch64"/);
  assert.doesNotMatch(workflow, /"macos-x86_64"/);
  assert.match(workflow, /"windows-x86_64"/);
  assert.equal(workflow.split('node scripts/release/stage-local-host.mjs').length - 1, 3);
  assert.equal(workflow.split('node scripts/release/nsh-bundle-local-host.mjs').length - 1, 2);
  assert.equal(workflow.split('dist/nsh-manifest/*.patch').length - 1, 2);
});

test('non-dispatch nsh releases always publish GitHub Release assets', () => {
  for (const path of ['.github/workflows/nsh-canary.yml', '.github/workflows/nsh-build.yml']) {
    const workflow = read(path);
    assert.doesNotMatch(
      workflow,
      /if:\s*\$\{\{\s*inputs\.publish_release\s*!=\s*false\s*\}\}/,
      path,
    );
    assert.match(
      workflow,
      /if:\s*\$\{\{\s*github\.event_name\s*!=\s*'workflow_dispatch'\s*\|\|\s*inputs\.publish_release\s*!=\s*false\s*\}\}/,
      path,
    );
  }
});

test('nsh release workflows capture and upload separate macOS arm64 and Windows screenshot artifacts', () => {
  const jobBlock = (workflow, name) => {
    const start = workflow.indexOf(`\n  ${name}:\n`);
    assert.notEqual(start, -1, `missing job ${name}`);
    const rest = workflow.slice(start + 1);
    const next = rest.slice(1).search(/\n {2}[a-z][a-z0-9-]*:\n/);
    return next === -1 ? rest : rest.slice(0, next + 1);
  };

  const canaryWorkflow = read('.github/workflows/nsh-canary.yml');
  assert.doesNotMatch(canaryWorkflow, /^ {2}screenshots-macos:/m);
  assert.doesNotMatch(canaryWorkflow, /^ {2}screenshots-windows:/m);
  assert.doesNotMatch(jobBlock(canaryWorkflow, 'build-macos'), /_release-screenshots\.test\.tsx/);
  assert.doesNotMatch(jobBlock(canaryWorkflow, 'build-windows'), /_release-screenshots\.test\.tsx/);
  assert.match(
    jobBlock(canaryWorkflow, 'release'),
    /needs:\s*\[decide, build-macos, build-windows, build-linux, verify-macos-upgrade, verify-windows-upgrade\]/,
  );
  const canaryShots = read('.github/workflows/nsh-canary-screenshots.yml');
  assert.match(canaryShots, /group:\s*nsh-canary-screenshots/);
  assert.match(canaryShots, /cancel-in-progress:\s*true/);
  assert.match(canaryShots, /workflow_run:[\s\S]*workflows:\s*\n\s*-\s*nsh-canary/);

  for (const [path, macArtifact, winArtifact, winBlocking, releaseNeeds] of [
    [
      '.github/workflows/nsh-canary-screenshots.yml',
      /name:\s*cairn-screenshots-canary-darwin-arm64/,
      /name:\s*cairn-screenshots-canary-windows-x86_64/,
      false,
      null,
    ],
    [
      '.github/workflows/nsh-build.yml',
      /name:\s*cairn-screenshots-\$\{\{\s*inputs\.channel \|\| 'stable'\s*\}\}-darwin-arm64/,
      /name:\s*cairn-screenshots-\$\{\{\s*inputs\.channel \|\| 'stable'\s*\}\}-windows-x86_64/,
      true,
      /needs:\s*\[decide, build-macos, build-windows, build-linux, verify-macos-upgrade, verify-windows-upgrade, screenshots-windows\]/,
    ],
  ]) {
    const workflow = read(path);
    const shotMac = jobBlock(workflow, 'screenshots-macos');
    const shotWin = jobBlock(workflow, 'screenshots-windows');
    if (releaseNeeds !== null) {
      const buildMac = jobBlock(workflow, 'build-macos');
      const buildWin = jobBlock(workflow, 'build-windows');
      assert.doesNotMatch(buildMac, /_release-screenshots\.test\.tsx/, path);
      assert.doesNotMatch(buildWin, /_release-screenshots\.test\.tsx/, path);
    }

    for (const block of [shotMac, shotWin]) {
      assert.match(block, /needs:\s*\[decide\]/, path);
      assert.match(block, /timeout-minutes:\s*60/, path);
    }
    assert.match(shotMac, /continue-on-error:\s*true/, path);
    if (winBlocking) {
      assert.doesNotMatch(shotWin, /continue-on-error:\s*true/, path);
    } else {
      assert.match(shotWin, /continue-on-error:\s*true/, path);
    }

    assert.match(shotMac, /nsh test scripts\/_release-screenshots\.test\.tsx --target macos/, path);
    assert.match(shotMac, macArtifact, path);
    assert.match(
      shotWin,
      /nsh test scripts\/_release-screenshots\.test\.tsx --target windows/,
      path,
    );
    assert.match(shotWin, winArtifact, path);

    if (releaseNeeds !== null) {
      assert.match(jobBlock(workflow, 'release'), releaseNeeds, path);
    }
    assert.doesNotMatch(workflow, /name:\s*cairn-nsh-.*screenshots-/, path);
  }
});

test('nsh release workflows cache apps/nsh/target and cargo build-dir for release and screenshot jobs', () => {
  for (const [path, expectedCount, writesCache] of [
    ['.github/workflows/nsh-canary.yml', 3, true],
    ['.github/workflows/nsh-canary-screenshots.yml', 2, false],
    ['.github/workflows/nsh-build.yml', 5, true],
  ]) {
    const workflow = read(path);
    if (writesCache) {
      assert.match(workflow, /actions\/cache@55cc8345863c7cc4c66a329aec7e433d2d1c52a9/, path);
    } else {
      assert.match(workflow, /actions\/cache\/restore@/, path);
    }
    assert.equal(workflow.split('apps/nsh/target').length - 1, expectedCount, path);
    assert.equal(workflow.split('~/.cargo/cairn-nsh-build').length - 1, expectedCount, path);
    assert.doesNotMatch(workflow, /apps\/nsh\/\.nsh\/rust\n/, path);
  }
});

test('nsh release workflows prune old rolling release assets after upload', () => {
  for (const path of ['.github/workflows/nsh-canary.yml', '.github/workflows/nsh-build.yml']) {
    const workflow = read(path);
    const uploadIdx = workflow.lastIndexOf('node scripts/ops/release/release-upload.mjs');
    const pruneIdx = workflow.lastIndexOf('scripts/ops/release/prune-rolling-release-assets.mjs');
    assert.notEqual(uploadIdx, -1, path);
    assert.notEqual(pruneIdx, -1, path);
    assert.ok(pruneIdx > uploadIdx, `${path} must prune after upload`);
    assert.match(workflow, /--keep 2/, path);
  }
});

test('every Mac release keeps one signing identity, so macOS keeps the permissions it was given', () => {
  for (const name of ['nsh-build', 'nsh-canary']) {
    const workflow = read(`.github/workflows/${name}.yml`);
    const imported = workflow.indexOf('import-signing-identity.sh');
    assert.ok(
      imported > 0 && imported < workflow.indexOf('nsh package apps/nsh --target macos'),
      name,
    );
    assert.match(workflow, /codesign -d -r- "\$APP_BUNDLE"/, name);
    assert.match(workflow, /delete-keychain/, name);
  }
});

test('Windows releases ship an Inno Setup per-user .exe installer alongside the updater .zip', () => {
  const iss = read('scripts/release/cairn-windows.iss');
  assert.match(iss, /^PrivilegesRequired=lowest$/m);
  assert.match(iss, /^DefaultDirName=\{autopf\}\\Cairn$/m);
  assert.match(iss, /^CloseApplications=yes$/m);
  assert.match(iss, /Root:\s*HKCU;\s*Subkey:\s*"Software\\Classes\\cairn"/);
  assert.match(iss, /ChineseSimplified\.isl/);
  assert.match(iss, /FileExists\(/);
  assert.match(iss, /#ifndef AppVersion/);
  assert.match(iss, /#ifndef SourceDir/);
  assert.match(iss, /#ifndef OutputDir/);
  assert.match(iss, /#ifndef OutputBaseFilename/);

  for (const path of ['.github/workflows/nsh-build.yml', '.github/workflows/nsh-canary.yml']) {
    const workflow = read(path);
    const buildWin = workflow.slice(workflow.indexOf('\n  build-windows:\n'));
    const bundleIdx = buildWin.indexOf('nsh-bundle-local-host.mjs dist/nsh-local-host "$PKG_OUT"');
    const isccIdx = buildWin.indexOf('cairn-windows.iss');
    assert.ok(
      bundleIdx !== -1 && isccIdx > bundleIdx,
      `${path} must compile installer after bundling local-host`,
    );
    assert.match(buildWin, /choco install innosetup --no-progress -y/, path);
    assert.match(buildWin, /dist\/nsh-release\/\*\.exe/, path);
    assert.match(buildWin, /dist\/nsh-release\/\*\.zip/, path);
    assert.match(
      buildWin,
      /sha256sum "\$\(basename "\$SETUP_FILE"\)" "\$\(basename "\$UPDATE_ARCHIVE"\)"/,
      path,
    );
  }
});

test('rolling nsh release workflows omit --target on gh release edit to avoid 403 when workflow files change on main', () => {
  for (const path of ['.github/workflows/nsh-canary.yml', '.github/workflows/nsh-build.yml']) {
    const workflow = readFileSync(join(ROOT, path), 'utf8');
    assert.match(
      workflow,
      /node scripts\/ops\/release\/release-upload\.mjs\s+\\\n\s+--upsert\b/,
      path,
    );
  }
  const helper = read('scripts/ops/release/release-upload.mjs');
  const editMatch = /const editArgs = \['release', 'edit'[\s\S]*?return \{ action: 'edit'/.exec(
    helper,
  );
  assert.ok(editMatch, 'expected release edit block in scripts/ops/release/release-upload.mjs');
  assert.doesNotMatch(
    editMatch[0],
    /--target\b/,
    'release-upload.mjs must not pass --target to gh release edit',
  );
});

test('the stable release workflow runs daily with a 24h soak and nsh.json declares both stable and canary feeds (#7492)', () => {
  const workflow = read('.github/workflows/nsh-build.yml');
  assert.match(workflow, /cron:\s*'0 4 \* \* \*'/);
  assert.match(workflow, /default:\s*stable/);
  assert.match(
    workflow,
    /MIN_AGE_HOURS:\s*\$\{\{\s*github\.event_name == 'schedule' && '24' \|\| '0'\s*\}\}/,
  );
  assert.doesNotMatch(workflow, /'nsh-preview'/);

  const config = JSON.parse(read('apps/nsh/nsh.json'));
  assert.equal(
    config.updater.url,
    'https://github.com/cairn-workspace/cairn/releases/download/nsh-stable/latest.json',
  );
  assert.equal(
    config.updater.channels.stable,
    'https://github.com/cairn-workspace/cairn/releases/download/nsh-stable/latest.json',
  );
  assert.equal(
    config.updater.channels['stable-mirror'],
    'https://dl.cairne.org/nsh-stable/latest.json',
  );
  assert.equal(
    config.updater.channels.canary,
    'https://github.com/cairn-workspace/cairn/releases/download/nsh-canary/latest.json',
  );
  assert.equal(
    config.updater.channels['canary-mirror'],
    'https://dl.cairne.org/nsh-canary/latest.json',
  );
});

test('nsh-release-contract.test.mjs is wired into verify-core in ci.yml', () => {
  const ci = read('.github/workflows/ci.yml');
  const start = ci.indexOf('\n  verify-core:\n');
  assert.notEqual(start, -1, 'missing verify-core job');
  const rest = ci.slice(start + 1);
  const next = rest.slice(1).search(/\n {2}[a-z][a-z0-9-]*:\n/);
  const verifyCore = next === -1 ? rest : rest.slice(0, next + 1);
  assert.ok(verifyCore.includes('scripts/release/nsh-release-contract.test.mjs'));
  assert.ok(verifyCore.includes('scripts/release/verify-macos-update-smoke.test.mjs'));
});

test('canary and stable workflows gate release on verify-macos-upgrade smoke on macos-latest', () => {
  for (const wf of ['.github/workflows/nsh-canary.yml', '.github/workflows/nsh-build.yml']) {
    const content = read(wf);
    const jobStart = content.indexOf('\n  verify-macos-upgrade:\n');
    assert.notEqual(jobStart, -1, `${wf} missing verify-macos-upgrade job`);
    const jobRest = content.slice(jobStart + 1);
    const nextJob = jobRest.slice(1).search(/\n {2}[a-z][a-z0-9-]*:\n/);
    const jobBlock = nextJob === -1 ? jobRest : jobRest.slice(0, nextJob + 1);
    assert.match(jobBlock, /runs-on:\s*macos-latest/, `${wf} must run on macos-latest`);
    assert.match(jobBlock, /scripts\/release\/verify-macos-update-smoke\.mjs/, wf);
    assert.doesNotMatch(jobBlock, /uses:\s*actions\/cache@/, `${wf} must not bloat repo cache`);
    const releaseStart = content.indexOf('\n  release:\n');
    const releaseNeeds = content.slice(releaseStart, releaseStart + 200);
    assert.match(
      releaseNeeds,
      /verify-macos-upgrade/,
      `${wf} release must depend on verify-macos-upgrade`,
    );
  }
});
