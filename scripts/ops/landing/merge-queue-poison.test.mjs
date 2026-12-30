import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildPoisonEjectionComment,
  detectBotEjectedPoisonSha,
  extractFailingErrorLine,
  hasPoisonComment,
  poisonMarker,
} from './merge-queue-poison.mjs';

test('detectBotEjectedPoisonSha flags a PR ejected by github-merge-queue with no newer commit', () => {
  const pr = {
    number: 8483,
    headRefOid: '38cda7d2bcc9155b1a01b616b1323bcd43f51ecb',
    commits: {
      nodes: [
        {
          commit: {
            oid: '38cda7d2bcc9155b1a01b616b1323bcd43f51ecb',
            committedDate: '2026-12-30T04:08:45Z',
          },
        },
      ],
    },
    timelineItems: {
      nodes: [
        {
          __typename: 'RemovedFromMergeQueueEvent',
          createdAt: '2026-12-30T06:34:42Z',
          reason: 'failed_checks',
          actor: { login: 'github-merge-queue' },
        },
      ],
    },
  };
  const hit = detectBotEjectedPoisonSha(pr);
  assert.deepEqual(hit, {
    sha: '38cda7d2bcc9155b1a01b616b1323bcd43f51ecb',
    ejectedAt: '2026-12-30T06:34:42Z',
    reason: 'failed_checks',
    actor: 'github-merge-queue',
  });
});

test('detectBotEjectedPoisonSha clears when a newer commit or force-push landed after ejection', () => {
  const prNewCommit = {
    number: 8483,
    headRefOid: 'newsha1111111111111111111111111111111111',
    commits: {
      nodes: [
        {
          commit: {
            oid: 'newsha1111111111111111111111111111111111',
            committedDate: '2026-12-30T07:00:00Z',
          },
        },
      ],
    },
    timelineItems: {
      nodes: [
        {
          __typename: 'RemovedFromMergeQueueEvent',
          createdAt: '2026-12-30T06:34:42Z',
          reason: 'failed_checks',
          actor: { login: 'github-merge-queue[bot]' },
        },
      ],
    },
  };
  assert.equal(detectBotEjectedPoisonSha(prNewCommit), null);

  const prForcePush = {
    number: 8483,
    headRefOid: 'oldcommitdate111111111111111111111111111',
    commits: {
      nodes: [
        {
          commit: {
            oid: 'oldcommitdate111111111111111111111111111',
            committedDate: '2026-12-30T04:08:45Z',
          },
        },
      ],
    },
    timelineItems: {
      nodes: [
        {
          __typename: 'RemovedFromMergeQueueEvent',
          createdAt: '2026-12-30T06:34:42Z',
          reason: 'failed_checks',
          actor: { login: 'github-merge-queue' },
        },
        {
          __typename: 'HeadRefForcePushedEvent',
          createdAt: '2026-12-30T06:40:00Z',
        },
      ],
    },
  };
  assert.equal(detectBotEjectedPoisonSha(prForcePush), null);
});

test('detectBotEjectedPoisonSha ignores manual or human removals and handles missing timeline', () => {
  const prManual = {
    number: 8483,
    headRefOid: '38cda7d2bcc9155b1a01b616b1323bcd43f51ecb',
    commits: {
      nodes: [
        {
          commit: {
            oid: '38cda7d2bcc9155b1a01b616b1323bcd43f51ecb',
            committedDate: '2026-12-30T04:08:45Z',
          },
        },
      ],
    },
    timelineItems: {
      nodes: [
        {
          __typename: 'RemovedFromMergeQueueEvent',
          createdAt: '2026-12-30T06:34:42Z',
          reason: 'manual',
          actor: { login: 'xiechimon' },
        },
      ],
    },
  };
  assert.equal(detectBotEjectedPoisonSha(prManual), null);
  assert.equal(detectBotEjectedPoisonSha({ number: 1 }), null);
});

test('extractFailingErrorLine extracts exact error lines from gitleaks, vitest, and GitHub Actions logs', () => {
  const gitleaksLog = [
    '2026-12-30T06:34:01.000Z Run node scripts/ops/security/secret-scan.mjs',
    '2026-12-30T06:34:02.123Z \u001b[31mWRN\u001b[0m leaks found: 1',
    '2026-12-30T06:34:02.124Z ##[error]Process completed with exit code 1.',
  ].join('\n');
  assert.equal(extractFailingErrorLine(gitleaksLog), 'WRN leaks found: 1');

  const actionsErrorLog = [
    '2026-12-30T06:34:01.000Z ##[error]Secret scan failed: apps/server/test/feedback-outbox.test.ts:492',
    '2026-12-30T06:34:02.124Z ##[error]Process completed with exit code 1.',
  ].join('\n');
  assert.equal(
    extractFailingErrorLine(actionsErrorLog),
    'Secret scan failed: apps/server/test/feedback-outbox.test.ts:492',
  );

  assert.equal(extractFailingErrorLine(''), null);
});

test('buildPoisonEjectionComment embeds deduplication marker and exact failing error line', () => {
  const sha = '38cda7d2bcc9155b1a01b616b1323bcd43f51ecb';
  const body = buildPoisonEjectionComment({
    number: 8483,
    sha,
    reason: 'failed_checks',
    failedJob: 'verify-core',
    errorLine: 'WRN leaks found: 1',
    runUrl: 'https://github.com/cairn-workspace/cairn/actions/runs/123',
  });
  assert.ok(body.includes(poisonMarker(sha)));
  assert.ok(body.includes('verify-core'));
  assert.ok(body.includes('WRN leaks found: 1'));
  assert.equal(hasPoisonComment({ comments: { nodes: [{ body }] } }, sha), true);
  assert.equal(hasPoisonComment({ comments: { nodes: [{ body }] } }, 'other'), false);
});
