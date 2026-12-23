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
  for (const step of ['stage-local-host.mjs', 'nsh-bundle-local-host.mjs']) {
    assert.equal(workflow.split(step).length - 1, 2, step);
  }
});

test('a dry run builds the dispatched ref and a release builds the decided main tip', () => {
  const workflow = read('.github/workflows/nsh-build.yml');
  const dryRunRef = 'inputs.publish_release == false) && github.sha || needs.decide.outputs.sha';
  assert.equal(workflow.split(dryRunRef).length - 1, 3);
});

test('the app trusts one updater source with the release public key and an icon per platform', () => {
  const config = JSON.parse(read('apps/nsh/nsh.json'));
  assert.match(config.updater.publicKey, /^[A-Za-z0-9+/]{43}=$/);
  assert.match(config.updater.url, /\/releases\/download\/nsh-[a-z0-9-]+\/latest\.json$/);
  assert.equal(config.icon.macos, 'assets/icon.png');
  assert.equal(config.icon.windows, 'assets/icon.png');
});

test('the retired desktop-host updater chain is gone', () => {
  for (const path of RETIRED_PATHS) {
    assert.equal(existsSync(join(ROOT, path)), false, `${path} should be retired`);
  }
  assert.doesNotMatch(read('packages/shared/package.json'), /client-host\/updater/);
  assert.doesNotMatch(read('apps/daemon/src/desktop-host/service.ts'), /\/host\/update/);
  assert.doesNotMatch(read('apps/daemon/src/desktop-host/paths.ts'), /updaterStateFile|updatesDir/);
});

test('the nsh canary workflow coalesces main pushes without cancelling in-flight builds for arm64 macOS and Windows', () => {
  const workflow = read('.github/workflows/nsh-canary.yml');
  assert.match(workflow, /group:\s*nsh-canary\b/);
  assert.match(workflow, /cancel-in-progress:\s*false/);
  assert.match(workflow, /push:\s*\n\s*branches:\s*\n\s*-\s*main\b/);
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
  assert.equal(workflow.split('node scripts/release/stage-local-host.mjs').length - 1, 2);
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
  const canary = read('.github/workflows/nsh-canary.yml');
  assert.match(canary, /nsh test scripts\/_release-screenshots\.test\.tsx --target macos/);
  assert.match(canary, /nsh test scripts\/_release-screenshots\.test\.tsx --target windows/);
  assert.match(canary, /name:\s*cairn-screenshots-canary-darwin-arm64/);
  assert.match(canary, /name:\s*cairn-screenshots-canary-windows-x86_64/);
  assert.doesNotMatch(canary, /name:\s*cairn-nsh-canary-screenshots-/);

  const build = read('.github/workflows/nsh-build.yml');
  assert.match(build, /if:\s*matrix\.platform == 'darwin-arm64'/);
  assert.match(build, /nsh test scripts\/_release-screenshots\.test\.tsx --target macos/);
  assert.match(build, /nsh test scripts\/_release-screenshots\.test\.tsx --target windows/);
  assert.match(
    build,
    /name:\s*cairn-screenshots-\$\{\{\s*inputs\.channel \|\| 'preview'\s*\}\}-\$\{\{\s*matrix\.platform\s*\}\}/,
  );
  assert.match(
    build,
    /name:\s*cairn-screenshots-\$\{\{\s*inputs\.channel \|\| 'preview'\s*\}\}-windows-x86_64/,
  );
  assert.doesNotMatch(build, /name:\s*cairn-nsh-.*screenshots-/);
});

test('nsh release workflows cache apps/nsh/.nsh/rust for dev-host screenshot builds', () => {
  for (const path of ['.github/workflows/nsh-canary.yml', '.github/workflows/nsh-build.yml']) {
    const workflow = read(path);
    assert.equal(workflow.split('apps/nsh/.nsh/rust\n').length - 1, 2, path);
  }
});
