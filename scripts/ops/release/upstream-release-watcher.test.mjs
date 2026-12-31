import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildNotificationIssue,
  checkUpstreamReleases,
  compareSemver,
  extractNshAssetDigests,
  parseNshVersion,
  parseOarVersion,
} from './upstream-release-watcher.mjs';

const SAMPLE_SHA = {
  'nsh-linux-x86_64.tar.gz': '2458511b198e31e2c561a5ca4ac34bc84d0f4bcf3359eff6980d3c23385087b5',
  'nsh-macos-arm64.tar.gz': 'd9256eac09a4ace10a65efadf1b0251a7bd8da655676c7fa828d42bcad7ecbbd',
  'nsh-macos-x86_64.tar.gz': 'e55aea7dc651340f83a15d0a3e35955ccd40bd8e31e25bb5a3bed71bae8aa607',
  'nsh-windows-x86_64.zip': '1fd76c6694523373cdcc0e7fdc9c9c18d3e8d4e8bd88e7c925d0a51134435be6',
};

function makeRelease(tag = 'v0.11.1') {
  return {
    tag_name: tag,
    html_url: `https://github.com/longbridge/nsh/releases/tag/${tag}`,
    body: 'Fix duplicate Dock icon on macOS restart.',
    assets: Object.entries(SAMPLE_SHA).map(([name, digest]) => ({
      name,
      digest: `sha256:${digest}`,
    })),
  };
}

test('parses pinned NSH and OAR versions and compares semver cleanly', () => {
  assert.equal(parseNshVersion("const VERSION = 'v0.10.0';"), 'v0.10.0');
  assert.equal(parseNshVersion('const VERSION = "0.11.1";'), 'v0.11.1');
  assert.equal(
    parseOarVersion(JSON.stringify({ dependencies: { '@botiverse/oar': '^0.159.1' } })),
    '0.159.1',
  );
  assert.equal(compareSemver('v0.11.1', 'v0.10.0'), 1);
  assert.equal(compareSemver('0.159.1', '0.159.1'), 0);
  assert.equal(compareSemver('0.158.0', '0.159.1'), -1);
});

test('extractNshAssetDigests requires all four platform sha256 digests', () => {
  assert.deepEqual(extractNshAssetDigests(makeRelease()), SAMPLE_SHA);
  assert.throws(
    () => extractNshAssetDigests({ assets: [{ name: 'nsh-linux-x86_64.tar.gz', digest: '' }] }),
    /nsh-linux-x86_64\.tar\.gz/,
  );
});

test('checkUpstreamReleases reports updates in dry-run and deduplicates in apply mode', async () => {
  const fetchImpl = async (url) => {
    if (String(url).includes('longbridge/nsh')) {
      return new Response(JSON.stringify(makeRelease('v0.11.1')), { status: 200 });
    }
    return new Response(JSON.stringify({ version: '0.160.0', description: 'OAR runtime update' }), {
      status: 200,
    });
  };

  const dryRun = await checkUpstreamReleases({
    fetchImpl,
    env: {},
    apply: false,
    overrideNshVersion: 'v0.10.0',
    overrideOarVersion: '0.159.1',
  });
  assert.equal(dryRun.mode, 'dry-run');
  assert.equal(dryRun.results[0].updateAvailable, true);
  assert.equal(dryRun.results[0].action, 'would_create_issue');
  assert.equal(dryRun.results[1].updateAvailable, true);

  const ghCalls = [];
  const applied = await checkUpstreamReleases({
    fetchImpl,
    env: {},
    apply: true,
    overrideNshVersion: 'v0.10.0',
    overrideOarVersion: '0.159.1',
    ghRunner: (args) => {
      ghCalls.push(args);
      if (args[1] === 'list' && args.join(' ').includes('longbridge/nsh')) {
        return JSON.stringify([
          { number: 9999, title: '[upstream-update] longbridge/nsh v0.10.0 -> v0.11.1' },
        ]);
      }
      if (args[1] === 'list') return '[]';
      return 'https://github.com/cairn-workspace/cairn/issues/10000';
    },
  });
  assert.equal(applied.results[0].action, 'skipped_duplicate_open_issue');
  assert.equal(applied.results[0].existingIssueNumber, 9999);
  assert.equal(applied.results[1].action, 'created_issue');
  assert.equal(ghCalls.filter((args) => args[1] === 'create').length, 1);

  const issue = buildNotificationIssue({
    dep: 'longbridge/nsh',
    current: 'v0.10.0',
    latest: 'v0.11.1',
    url: 'https://example.com',
    summary: 'Notes',
    sha256: SAMPLE_SHA,
  });
  assert.match(issue.body, /2458511b198e31e2c561a5ca4ac34bc84d0f4bcf3359eff6980d3c23385087b5/);
});

test('checkUpstreamReleases fails closed on upstream HTTP errors', async () => {
  await assert.rejects(
    () =>
      checkUpstreamReleases({
        fetchImpl: async () => new Response('boom', { status: 502 }),
        env: {},
        overrideNshVersion: 'v0.10.0',
        overrideOarVersion: '0.159.1',
      }),
    /HTTP 502/,
  );
});

test('checkUpstreamReleases uses dependencies label and falls back if label is missing', async () => {
  const fetchImpl = async (url) => {
    if (String(url).includes('longbridge/nsh')) {
      return new Response(JSON.stringify(makeRelease('v0.12.0')), { status: 200 });
    }
    return new Response(JSON.stringify({ version: '0.159.1', description: 'same' }), {
      status: 200,
    });
  };

  const createdCalls = [];
  const res = await checkUpstreamReleases({
    fetchImpl,
    env: {},
    apply: true,
    overrideNshVersion: 'v0.11.1',
    overrideOarVersion: '0.159.1',
    ghRunner: (args) => {
      if (args[1] === 'list') return '[]';
      createdCalls.push(args);
      if (args.includes('--label')) {
        const err = new Error("Command failed: could not add label: 'dependencies' not found");
        err.stderr = "could not add label: 'dependencies' not found\n";
        throw err;
      }
      return 'https://github.com/cairn-workspace/cairn/issues/10001';
    },
  });

  assert.equal(res.results[0].action, 'created_issue');
  assert.equal(createdCalls.length, 2);
  assert.equal(createdCalls[0][createdCalls[0].indexOf('--label') + 1], 'dependencies');
  assert.equal(createdCalls[1].includes('--label'), false);
});

test('checkUpstreamReleases rethrows non-label gh issue create errors', async () => {
  const fetchImpl = async (url) => {
    if (String(url).includes('longbridge/nsh')) {
      return new Response(JSON.stringify(makeRelease('v0.12.0')), { status: 200 });
    }
    return new Response(JSON.stringify({ version: '0.159.1', description: 'same' }), {
      status: 200,
    });
  };

  await assert.rejects(
    () =>
      checkUpstreamReleases({
        fetchImpl,
        env: {},
        apply: true,
        overrideNshVersion: 'v0.11.1',
        overrideOarVersion: '0.159.1',
        ghRunner: (args) => {
          if (args[1] === 'list') return '[]';
          throw new Error('HTTP 500 Internal Server Error');
        },
      }),
    /HTTP 500/,
  );
});
