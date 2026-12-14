import { describe, expect, test } from 'vitest';
import {
  type DesktopNotifyPayload,
  desktopNotificationOptions,
  desktopReleaseManifestSchema,
  desktopUpdateFrom,
  isDesktopNotifyPayload,
  isHotStampRunnerVersion,
  RUNNER_ARTIFACTS_TAG,
  resolveUpdateFeedBase,
  runnerReleaseManifestSchema,
  runnerUpdateFrom,
} from '../src/desktop-shell.js';
import {
  RUNNER_PROTOCOL_VERSION,
  runnerNeedsVersionUpdate,
} from '../src/records/machine-capabilities.js';
import { isServerVersionNewer } from '../src/server-version.js';

const SHA = 'ab'.repeat(32);

function manifest(version: string, archs: string[]) {
  return desktopReleaseManifestSchema.parse({
    version,
    files: Object.fromEntries(
      archs.map((arch) => [
        arch,
        { name: `Cairn-${version}-mac-${arch}.zip`, size: 130_000_000, sha256: SHA },
      ]),
    ),
  });
}

describe('desktopUpdateFrom', () => {
  test('a newer manifest yields the download for the running arch', () => {
    expect(desktopUpdateFrom(manifest('0.1.12', ['arm64', 'x64']), '0.1.9', 'arm64')).toEqual({
      version: '0.1.12',
      url: 'https://github.com/xiechimon/cairn/releases/download/desktop-v0.1.12/Cairn-0.1.12-mac-arm64.zip',
      size: 130_000_000,
      sha256: SHA,
    });
  });

  test('the running version or an older one is no update', () => {
    expect(desktopUpdateFrom(manifest('0.1.9', ['arm64']), '0.1.9', 'arm64')).toBeNull();
    expect(desktopUpdateFrom(manifest('0.1.9', ['arm64']), '0.1.10', 'arm64')).toBeNull();
  });

  test('a manifest without the running arch is no update', () => {
    expect(desktopUpdateFrom(manifest('0.2.0', ['x64']), '0.1.0', 'arm64')).toBeNull();
  });
});

describe('desktopReleaseManifestSchema', () => {
  test('rejects a non-semver version, a bad digest, a non-zip name and unknown keys', () => {
    const file = { name: 'Cairn-0.2.0-mac-arm64.zip', size: 1, sha256: SHA };
    expect(
      desktopReleaseManifestSchema.safeParse({ version: 'v0.2', files: { arm64: file } }).success,
    ).toBe(false);
    expect(
      desktopReleaseManifestSchema.safeParse({
        version: '0.2.0',
        files: { arm64: { ...file, sha256: 'abc' } },
      }).success,
    ).toBe(false);
    expect(
      desktopReleaseManifestSchema.safeParse({
        version: '0.2.0',
        files: { arm64: { ...file, name: '../evil.zip' } },
      }).success,
    ).toBe(false);
    expect(
      desktopReleaseManifestSchema.safeParse({
        version: '0.2.0',
        files: { arm64: file },
        url: 'https://x',
      }).success,
    ).toBe(false);
  });
});

describe('isDesktopNotifyPayload and desktopNotificationOptions', () => {
  const payload: DesktopNotifyPayload = {
    title: '需要你决定',
    body: '修一下按钮',
    href: '/app?thread=todo-x',
    tag: 'u1:todo-x',
  };

  test('validates payload shape, href, and optional dialog fallback', () => {
    expect(isDesktopNotifyPayload(payload)).toBe(true);
    expect(isDesktopNotifyPayload(null)).toBe(false);
    expect(isDesktopNotifyPayload('x')).toBe(false);
    expect(isDesktopNotifyPayload({ ...payload, title: '' })).toBe(false);
    expect(isDesktopNotifyPayload({ ...payload, title: 'x'.repeat(201) })).toBe(false);
    expect(isDesktopNotifyPayload({ ...payload, body: 'x'.repeat(501) })).toBe(false);
    expect(isDesktopNotifyPayload({ ...payload, tag: 'x'.repeat(101) })).toBe(false);
    expect(isDesktopNotifyPayload({ ...payload, href: 'https://evil.example' })).toBe(false);
    expect(isDesktopNotifyPayload({ ...payload, href: '/settings' })).toBe(false);
    expect(isDesktopNotifyPayload({ ...payload, href: '/app?chief=c1' })).toBe(true);

    const dialog = { title: 'Cairn 回滚了更新', detail: '失败记录在 /tmp/log。' };
    expect(isDesktopNotifyPayload({ ...payload, dialog })).toBe(true);
    expect(isDesktopNotifyPayload({ ...payload, dialog: 'x' })).toBe(false);
    expect(isDesktopNotifyPayload({ ...payload, dialog: { title: '', detail: 'd' } })).toBe(false);
    expect(
      isDesktopNotifyPayload({ ...payload, dialog: { title: 't', detail: 'x'.repeat(501) } }),
    ).toBe(false);
    expect(
      isDesktopNotifyPayload({ ...payload, dialog: { title: 'x'.repeat(201), detail: 'd' } }),
    ).toBe(false);
  });

  test('always uses the audible system default sound', () => {
    expect(desktopNotificationOptions(payload)).toEqual({
      title: '需要你决定',
      body: '修一下按钮',
      silent: false,
    });
  });
});

describe('runnerUpdateFrom and resolveUpdateFeedBase', () => {
  test('resolveUpdateFeedBase points runnerManifestUrl to runner-artifacts and provides desktopRunnerManifestUrl fallback', () => {
    expect(RUNNER_ARTIFACTS_TAG).toBe('runner-artifacts');
    expect(resolveUpdateFeedBase({})).toEqual({
      releasesBase: 'https://github.com/xiechimon/cairn/releases',
      desktopManifestUrl:
        'https://github.com/xiechimon/cairn/releases/latest/download/desktop-latest.json',
      runnerManifestUrl:
        'https://github.com/xiechimon/cairn/releases/download/runner-artifacts/runner-latest.json',
      desktopRunnerManifestUrl:
        'https://github.com/xiechimon/cairn/releases/latest/download/runner-latest.json',
    });
    expect(resolveUpdateFeedBase({ CAIRN_UPDATE_FEED_URL: 'https://mirror.example/rel/' })).toEqual(
      {
        releasesBase: 'https://mirror.example/rel',
        desktopManifestUrl: 'https://mirror.example/rel/latest/download/desktop-latest.json',
        runnerManifestUrl:
          'https://mirror.example/rel/download/runner-artifacts/runner-latest.json',
        desktopRunnerManifestUrl: 'https://mirror.example/rel/latest/download/runner-latest.json',
      },
    );
  });

  test('runnerReleaseManifestSchema accepts optional tag, sha, and publishedAt and rejects invalid values', () => {
    const file = {
      name: 'cairn-runner-0.1.900-linux-x64.tar.gz',
      size: 12_345,
      sha256: SHA,
    };
    expect(
      runnerReleaseManifestSchema.parse({
        version: '0.1.900',
        tag: 'runner-artifacts',
        sha: 'a'.repeat(40),
        publishedAt: '2026-12-02T12:00:00Z',
        files: { 'linux-x64': file },
      }),
    ).toMatchObject({
      version: '0.1.900',
      tag: 'runner-artifacts',
      sha: 'a'.repeat(40),
      publishedAt: '2026-12-02T12:00:00Z',
    });
    expect(
      runnerReleaseManifestSchema.safeParse({
        version: '0.1.900',
        tag: '',
        files: { 'linux-x64': file },
      }).success,
    ).toBe(false);
    expect(
      runnerReleaseManifestSchema.safeParse({
        version: '0.1.900',
        tag: '../evil',
        files: { 'linux-x64': file },
      }).success,
    ).toBe(false);
    expect(
      runnerReleaseManifestSchema.safeParse({
        version: '0.1.900',
        sha: 'not-a-sha',
        files: { 'linux-x64': file },
      }).success,
    ).toBe(false);
  });

  test('runnerUpdateFrom resolves download URL using manifest.tag when present and desktop-v fallback when omitted', () => {
    const file = {
      name: 'cairn-runner-0.1.900-darwin-arm64.tar.gz',
      size: 55_000,
      sha256: SHA,
    };
    const tagged = runnerReleaseManifestSchema.parse({
      version: '0.1.900',
      tag: 'runner-artifacts',
      sha: 'b'.repeat(40),
      files: { 'darwin-arm64': file },
    });
    expect(runnerUpdateFrom(tagged, '0.1.899', 'arm64', 'darwin')).toEqual({
      version: '0.1.900',
      url: 'https://github.com/xiechimon/cairn/releases/download/runner-artifacts/cairn-runner-0.1.900-darwin-arm64.tar.gz',
      size: 55_000,
      sha256: SHA,
      name: file.name,
    });

    const legacy = runnerReleaseManifestSchema.parse({
      version: '0.1.900',
      files: { 'darwin-arm64': file },
    });
    expect(runnerUpdateFrom(legacy, '0.1.899', 'arm64', 'darwin')).toEqual({
      version: '0.1.900',
      url: 'https://github.com/xiechimon/cairn/releases/download/desktop-v0.1.900/cairn-runner-0.1.900-darwin-arm64.tar.gz',
      size: 55_000,
      sha256: SHA,
      name: file.name,
    });
    expect(runnerUpdateFrom(tagged, '0.1.900', 'arm64', 'darwin')).toBeNull();
    expect(runnerUpdateFrom(tagged, '0.1.901', 'arm64', 'darwin')).toBeNull();
    expect(
      runnerUpdateFrom(tagged, '0.2.0-hot.20261214171008.g915cb6f', 'arm64', 'darwin'),
    ).toEqual({
      version: '0.1.900',
      url: 'https://github.com/xiechimon/cairn/releases/download/runner-artifacts/cairn-runner-0.1.900-darwin-arm64.tar.gz',
      size: 55_000,
      sha256: SHA,
      name: file.name,
    });
  });

  test('hot-stamp version helpers allow escaping 0.2.0-hot.* to 0.1.x while rejecting real downgrades', () => {
    expect(isHotStampRunnerVersion('0.2.0-hot.20261214171008.g915cb6f')).toBe(true);
    expect(isHotStampRunnerVersion('0.1.1306')).toBe(false);
    expect(isHotStampRunnerVersion('0.2.0')).toBe(false);
    expect(isHotStampRunnerVersion('invalid')).toBe(false);
    expect(isHotStampRunnerVersion(null)).toBe(false);
    expect(isHotStampRunnerVersion(undefined)).toBe(false);

    expect(isServerVersionNewer('0.1.1306', '0.2.0-hot.20261214171008.g915cb6f')).toBe(true);
    expect(isServerVersionNewer('0.2.0-hot.20261214171008.g915cb6f', '0.1.1306')).toBe(false);
    expect(
      isServerVersionNewer(
        '0.2.0-hot.20261214180000.g1111111',
        '0.2.0-hot.20261214171008.g915cb6f',
      ),
    ).toBe(true);
    expect(isServerVersionNewer('0.1.1306', '0.1.1307')).toBe(false);

    expect(
      runnerNeedsVersionUpdate(
        {
          runnerProtocolVersion: RUNNER_PROTOCOL_VERSION,
          runnerReleaseVersion: '0.2.0-hot.20261214171008.g915cb6f',
        },
        '0.1.900',
      ),
    ).toBe(true);
    expect(
      runnerNeedsVersionUpdate(
        {
          runnerProtocolVersion: RUNNER_PROTOCOL_VERSION,
          runnerReleaseVersion: '0.1.901',
        },
        '0.1.900',
      ),
    ).toBe(false);
    expect(
      runnerNeedsVersionUpdate(
        {
          runnerProtocolVersion: RUNNER_PROTOCOL_VERSION,
          runnerReleaseVersion: '0.2.0-hot.20261214171008.g915cb6f',
        },
        '0.2.0-hot.20261214180000.g1111111',
      ),
    ).toBe(true);
    expect(
      runnerNeedsVersionUpdate(
        {
          runnerProtocolVersion: RUNNER_PROTOCOL_VERSION,
          runnerReleaseVersion: '0.2.0-hot.20261214180000.g1111111',
        },
        '0.2.0-hot.20261214171008.g915cb6f',
      ),
    ).toBe(false);
  });
});
