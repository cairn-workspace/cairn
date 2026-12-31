import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { CHANNEL_FRESHNESS_CONFIG, evaluateChannelFreshness } from './check-release-freshness.mjs';

const HOUR_MS = 60 * 60 * 1000;

test('evaluateChannelFreshness classifies ok, active_run, needs_heal, and hard_stale for canary and stable', () => {
  const nowMs = Date.parse('2026-12-31T08:00:00Z');
  const sha = 'a'.repeat(40);

  assert.equal(
    evaluateChannelFreshness({
      channel: 'canary',
      publishedSha: sha,
      firstUnpublishedCommitMs: null,
      nowMs,
      ...CHANNEL_FRESHNESS_CONFIG.canary,
    }).status,
    'ok',
  );

  assert.equal(
    evaluateChannelFreshness({
      channel: 'canary',
      publishedSha: sha,
      firstUnpublishedCommitMs: nowMs - 2 * HOUR_MS,
      nowMs,
      ...CHANNEL_FRESHNESS_CONFIG.canary,
    }).status,
    'ok',
  );

  assert.equal(
    evaluateChannelFreshness({
      channel: 'canary',
      publishedSha: sha,
      firstUnpublishedCommitMs: nowMs - 5 * HOUR_MS,
      activeRunCount: 1,
      nowMs,
      ...CHANNEL_FRESHNESS_CONFIG.canary,
    }).status,
    'active_run',
  );

  assert.equal(
    evaluateChannelFreshness({
      channel: 'canary',
      publishedSha: sha,
      firstUnpublishedCommitMs: nowMs - 5 * HOUR_MS,
      activeRunCount: 0,
      nowMs,
      ...CHANNEL_FRESHNESS_CONFIG.canary,
    }).status,
    'needs_heal',
  );

  assert.equal(
    evaluateChannelFreshness({
      channel: 'canary',
      publishedSha: sha,
      firstUnpublishedCommitMs: nowMs - 7 * HOUR_MS,
      activeRunCount: 0,
      nowMs,
      ...CHANNEL_FRESHNESS_CONFIG.canary,
    }).status,
    'hard_stale',
  );

  assert.equal(
    evaluateChannelFreshness({
      channel: 'stable',
      publishedSha: sha,
      firstUnpublishedCommitMs: nowMs - 29 * HOUR_MS,
      activeRunCount: 0,
      nowMs,
      ...CHANNEL_FRESHNESS_CONFIG.stable,
    }).status,
    'needs_heal',
  );

  assert.equal(
    evaluateChannelFreshness({
      channel: 'stable',
      publishedSha: sha,
      firstUnpublishedCommitMs: nowMs - 40 * HOUR_MS,
      activeRunCount: 0,
      nowMs,
      ...CHANNEL_FRESHNESS_CONFIG.stable,
    }).status,
    'hard_stale',
  );

  assert.equal(
    evaluateChannelFreshness({
      channel: 'stable',
      publishedSha: null,
      firstUnpublishedCommitMs: null,
      activeRunCount: 0,
      nowMs,
      ...CHANNEL_FRESHNESS_CONFIG.stable,
    }).status,
    'hard_stale',
  );
});

test('release-freshness.yml runs purely on GitHub Actions schedule with auto-heal and alerting', () => {
  const workflowPath = path.resolve(
    import.meta.dirname,
    '..',
    '..',
    '..',
    '.github',
    'workflows',
    'release-freshness.yml',
  );
  assert.equal(fs.existsSync(workflowPath), true);
  const yaml = fs.readFileSync(workflowPath, 'utf8');
  assert.match(yaml, /schedule:/);
  assert.match(yaml, /cron:/);
  assert.match(yaml, /actions:\s*write/);
  assert.match(yaml, /issues:\s*write/);
  assert.match(yaml, /check-release-freshness\.mjs/);
  assert.match(yaml, /--auto-heal/);
  assert.match(yaml, /--alert-issue/);
  assert.doesNotMatch(yaml, /self-hosted/);
});
